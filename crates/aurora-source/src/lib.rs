//! A bounded, in-process LX Music URL-script compatibility subset.
//!
//! No Node runtime, filesystem, module loader or process APIs are exposed. Each
//! inspection/resolution gets a fresh QuickJS runtime. This implements the LX
//! musicUrl handshake, HTTPS request callbacks and common buffer/hash helpers;
//! it deliberately does not claim the complete LX desktop API.

pub mod http;

use std::io::Read;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use base64::Engine;
use rquickjs::{function::Func, Context, Ctx, Runtime};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

pub const MAX_SCRIPT_BYTES: usize = 1024 * 1024;
const MAX_HTTP_BYTES: usize = 1024 * 1024;
const MAX_BUFFER_BYTES: usize = 1024 * 1024;
const MAX_REQUESTS: usize = 8;
const MAX_JOBS: usize = 4096;
const MEMORY_LIMIT: usize = 32 * 1024 * 1024;
const INSPECT_BUDGET: Duration = Duration::from_millis(750);
const RESOLVE_BUDGET: Duration = Duration::from_secs(12);

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct LxSourceInfo {
    pub name: String,
    pub version: String,
    pub description: String,
    pub author: String,
    /// Application platform IDs; LX's `tx` is normalized to `qq`.
    pub sources: Vec<String>,
}

/// Inspect the actual initialization handshake, without allowing network access.
pub fn inspect_script(script: &str) -> Result<LxSourceInfo, String> {
    let mut info = parse_metadata(script)?;
    let init = run_script(script, &info, None, INSPECT_BUDGET, None)?;
    info.sources = supported_sources(&init)?;
    Ok(info)
}

/// Resolve one musicUrl request. `music_info` is the LX-shaped musicInfo object.
/// HTTPS calls run on the caller's worker thread, never the Win32 UI thread.
pub fn resolve_script(
    script: &str,
    source: &str,
    music_info: &Value,
    quality: &str,
) -> Result<String, String> {
    let info = parse_metadata(script)?;
    let source = match source {
        "qq" | "tx" => "tx",
        "kg" => "kg",
        "kw" => "kw",
        "wy" => "wy",
        _ => return Err("LX 音源不支持这个平台".to_string()),
    };
    let quality = match quality {
        "hires" | "hi-res" | "flac24bit" => "flac24bit",
        "128k" | "320k" | "flac" => quality,
        _ => return Err("LX 音源不支持这个音质档".to_string()),
    };
    let request = json!({
        "source": source,
        "action": "musicUrl",
        "info": { "musicInfo": music_info, "type": quality }
    });
    if request.to_string().len() > MAX_SCRIPT_BYTES {
        return Err("LX 歌曲信息超出大小限制".to_string());
    }
    let result = run_script(script, &info, Some(&request), RESOLVE_BUDGET, None)?;
    let url = result.as_str().ok_or("LX 音源没有返回音乐地址字符串")?;
    validate_https_url(url)?;
    Ok(url.to_string())
}

fn parse_metadata(script: &str) -> Result<LxSourceInfo, String> {
    if script.is_empty() || script.len() > MAX_SCRIPT_BYTES {
        return Err("LX 脚本为空或超过 1 MiB 限制".to_string());
    }
    let script = script.trim_start_matches('\u{feff}').trim_start();
    let header = script
        .strip_prefix("/*")
        .and_then(|text| text.split_once("*/").map(|(header, _)| header))
        .ok_or("无效的 LX 脚本：缺少文件头部元信息注释")?;
    let mut info = LxSourceInfo {
        name: String::new(),
        version: String::new(),
        description: String::new(),
        author: String::new(),
        sources: Vec::new(),
    };
    for line in header.lines() {
        let line = line.trim().trim_start_matches('*').trim();
        let Some((key, value)) = line.split_once(char::is_whitespace) else {
            continue;
        };
        let value: String = value.trim().chars().take(256).collect();
        match key {
            "@name" => info.name = value,
            "@version" => info.version = value,
            "@description" => info.description = value,
            "@author" => info.author = value,
            _ => {}
        }
    }
    if info.name.trim().is_empty() {
        return Err("LX 脚本头部缺少 @name".to_string());
    }
    Ok(info)
}

fn supported_sources(init: &Value) -> Result<Vec<String>, String> {
    let sources = init
        .get("sources")
        .and_then(Value::as_object)
        .ok_or("LX 脚本未通过 lx.send(inited) 声明音源能力")?;
    let mut supported = Vec::new();
    for (lx, app) in [("kg", "kg"), ("kw", "kw"), ("tx", "qq"), ("wy", "wy")] {
        let Some(config) = sources.get(lx) else {
            continue;
        };
        if config.get("type").and_then(Value::as_str) == Some("music")
            && config
                .get("actions")
                .and_then(Value::as_array)
                .is_some_and(|actions| actions.iter().any(|action| action == "musicUrl"))
            && config
                .get("qualitys")
                .and_then(Value::as_array)
                .is_some_and(|qualities| {
                    qualities.iter().any(|quality| {
                        matches!(
                            quality.as_str(),
                            Some("128k" | "320k" | "flac" | "flac24bit")
                        )
                    })
                })
        {
            supported.push(app.to_string());
        }
    }
    if supported.is_empty() {
        return Err("LX 脚本没有声明支持的音乐平台或 musicUrl 音质".to_string());
    }
    Ok(supported)
}

type HttpFixture = Arc<dyn Fn(&str) -> Result<Value, String> + Send + Sync>;

fn run_script(
    script: &str,
    info: &LxSourceInfo,
    request: Option<&Value>,
    budget: Duration,
    fixture: Option<HttpFixture>,
) -> Result<Value, String> {
    let deadline = Instant::now() + budget;
    let runtime = Runtime::new().map_err(|_| "LX 脚本引擎初始化失败")?;
    runtime.set_memory_limit(MEMORY_LIMIT);
    runtime.set_max_stack_size(256 * 1024);
    runtime.set_interrupt_handler(Some(Box::new(move || Instant::now() >= deadline)));
    let context = Context::full(&runtime).map_err(|_| "LX 脚本上下文初始化失败")?;
    let allow_network = request.is_some();
    let requests = Arc::new(AtomicUsize::new(0));
    context.with(|ctx| -> Result<(), String> {
        let http = Func::from(move |input: String| -> String {
            let result = if !allow_network {
                Err("导入检查期间不允许联网；请使用可离线初始化的 LX 脚本".to_string())
            } else if requests.fetch_add(1, Ordering::Relaxed) >= MAX_REQUESTS {
                Err("LX 脚本请求次数超出限制".to_string())
            } else if let Some(fixture) = fixture.as_ref() {
                fixture(&input)
            } else {
                http_request(&input, deadline)
            };
            envelope(result)
        });
        ctx.globals()
            .set("__lx_host_http", http)
            .map_err(|error| js_error(&ctx, error))?;
        ctx.globals()
            .set("__lx_host_buffer", Func::from(buffer_operation))
            .map_err(|error| js_error(&ctx, error))?;
        ctx.globals()
            .set("__lx_host_hash", Func::from(hash_operation))
            .map_err(|error| js_error(&ctx, error))?;
        ctx.globals()
            .set(
                "__lx_script_info",
                serde_json::to_string(&json!({
                    "name": info.name, "version": info.version, "description": info.description,
                    "author": info.author, "rawScript": script,
                }))
                .map_err(|_| "LX 元信息序列化失败")?,
            )
            .map_err(|error| js_error(&ctx, error))?;
        ctx.eval::<(), _>(BOOTSTRAP)
            .map_err(|error| js_error(&ctx, error))?;
        ctx.eval::<(), _>(script.trim_start_matches('\u{feff}'))
            .map_err(|error| js_error(&ctx, error))?;
        Ok(())
    })?;
    drain_jobs(&runtime, deadline)?;
    let init: Value = context.with(|ctx| {
        let has_handler: bool = ctx
            .eval("typeof globalThis.__lx_state.handler === 'function'")
            .map_err(|error| js_error(&ctx, error))?;
        if !has_handler {
            return Err("LX 脚本未注册 request 处理器".to_string());
        }
        let text: String = ctx
            .eval("JSON.stringify(globalThis.__lx_state.init)")
            .map_err(|error| js_error(&ctx, error))?;
        serde_json::from_str(&text).map_err(|_| "LX 初始化状态无效".to_string())
    })?;
    supported_sources(&init)?;
    let Some(request) = request else {
        return Ok(init);
    };
    context.with(|ctx| -> Result<(), String> {
        ctx.globals().set("__lx_request_json", request.to_string()).map_err(|error| js_error(&ctx, error))?;
        ctx.eval::<(), _>(r#"
            (() => {
              const request = JSON.parse(__lx_request_json);
              const state = globalThis.__lx_state;
              const capability = state.init.sources[request.source];
              if (!capability || !capability.actions.includes('musicUrl') || !capability.qualitys.includes(request.info.type))
                throw new Error('所选 LX 音源不支持这个平台或音质');
              if (typeof state.handler !== 'function') throw new Error('LX 脚本未注册 request 处理器');
              Promise.resolve().then(() => state.handler(request)).then(value => {
                state.result = value; state.done = true;
              }, error => { state.error = String(error && error.message || error); state.done = true; });
            })();
        "#).map_err(|error| js_error(&ctx, error))?;
        Ok(())
    })?;
    drain_jobs(&runtime, deadline)?;
    context.with(|ctx| {
        let text: String = ctx.eval(r#"JSON.stringify({ done: __lx_state.done, result: __lx_state.result, error: __lx_state.error })"#)
            .map_err(|error| js_error(&ctx, error))?;
        let state: Value = serde_json::from_str(&text).map_err(|_| "LX 响应状态无效")?;
        if let Some(error) = state.get("error").and_then(Value::as_str) {
            return Err(format!("LX 音源解析失败：{}", error.chars().take(256).collect::<String>()));
        }
        if state.get("done") != Some(&Value::Bool(true)) {
            return Err("LX 音源没有完成响应（不支持依赖定时器或外部事件的请求）".to_string());
        }
        let result = state.get("result").cloned().unwrap_or(Value::Null);
        let url = result.as_str().ok_or("LX 音源必须返回 HTTPS 地址字符串")?;
        validate_https_url(url)?;
        Ok(result)
    })
}

fn drain_jobs(runtime: &Runtime, deadline: Instant) -> Result<(), String> {
    for _ in 0..MAX_JOBS {
        if Instant::now() >= deadline {
            return Err("LX 脚本执行超时".to_string());
        }
        match runtime.execute_pending_job() {
            Ok(false) => return Ok(()),
            Ok(true) => {}
            Err(_) => return Err("LX 脚本异步任务失败或超出运行预算".to_string()),
        }
    }
    Err("LX 脚本异步任务次数超出限制".to_string())
}

fn js_error(ctx: &Ctx<'_>, error: rquickjs::Error) -> String {
    if matches!(error, rquickjs::Error::Exception) {
        let caught = ctx.catch();
        if let Some(exception) = caught.as_exception() {
            if let Some(message) = exception.message() {
                return format!(
                    "LX 脚本错误：{}",
                    message.chars().take(256).collect::<String>()
                );
            }
        }
    }
    format!("LX 脚本错误或超出运行预算：{error}")
}

fn envelope(result: Result<Value, String>) -> String {
    match result {
        Ok(value) => json!({ "ok": true, "value": value }).to_string(),
        Err(error) => json!({ "ok": false, "error": error }).to_string(),
    }
}

fn validate_https_url(url: &str) -> Result<url::Url, String> {
    if url.len() > 4096 || url.chars().any(char::is_control) {
        return Err("LX 地址过长或含有控制字符".to_string());
    }
    let parsed = url::Url::parse(url).map_err(|_| "LX 音源地址无效")?;
    if parsed.scheme() != "https"
        || parsed.host_str().is_none()
        || !parsed.username().is_empty()
        || parsed.password().is_some()
    {
        return Err("LX 音源只允许不含用户名密码的 HTTPS 地址".to_string());
    }
    Ok(parsed)
}

fn http_request(input: &str, deadline: Instant) -> Result<Value, String> {
    if input.len() > MAX_HTTP_BYTES {
        return Err("LX 请求过大".to_string());
    }
    let input: Value = serde_json::from_str(input).map_err(|_| "LX 请求参数无效")?;
    let url = input
        .get("url")
        .and_then(Value::as_str)
        .ok_or("LX 请求缺少地址")?;
    validate_https_url(url)?;
    let options = &input["options"];
    let method = options
        .get("method")
        .and_then(Value::as_str)
        .unwrap_or("GET")
        .to_ascii_uppercase();
    if !matches!(
        method.as_str(),
        "GET" | "HEAD" | "POST" | "PUT" | "PATCH" | "DELETE" | "OPTIONS"
    ) {
        return Err("LX 请求方法不受支持".to_string());
    }
    let remaining = deadline
        .checked_duration_since(Instant::now())
        .ok_or("LX 请求已超时")?;
    let timeout = Duration::from_millis(
        options
            .get("timeout")
            .and_then(Value::as_u64)
            .unwrap_or(5000)
            .clamp(1, 5000),
    )
    .min(remaining);
    let agent = ureq::AgentBuilder::new()
        .redirects(0)
        .timeout(timeout)
        .build();
    let mut request = agent.request(&method, url).set("Accept", "*/*");
    if let Some(headers) = options.get("headers").and_then(Value::as_object) {
        if headers.len() > 64 {
            return Err("LX 请求头过多".to_string());
        }
        for (key, value) in headers {
            let value = value.as_str().ok_or("LX 请求头必须是字符串")?;
            if key.len() > 128
                || value.len() > 8192
                || key.chars().any(|ch| ch.is_control() || ch.is_whitespace())
                || value.chars().any(char::is_control)
                || matches!(
                    key.to_ascii_lowercase().as_str(),
                    "host"
                        | "content-length"
                        | "connection"
                        | "transfer-encoding"
                        | "proxy-authorization"
                        | "proxy-connection"
                )
            {
                return Err("LX 请求头无效或不受支持".to_string());
            }
            request = request.set(key, value);
        }
    }
    let body = if let Some(form) = options.get("form").filter(|value| !value.is_null()) {
        let form = form.as_object().ok_or("LX form 必须是对象")?;
        let mut encoded = url::form_urlencoded::Serializer::new(String::new());
        for (key, value) in form {
            encoded.append_pair(key, &scalar_form_value(value)?);
        }
        request = request.set("Content-Type", "application/x-www-form-urlencoded");
        Some(encoded.finish())
    } else if let Some(form) = options.get("formData").filter(|value| !value.is_null()) {
        let form = form.as_object().ok_or("LX formData 必须是普通字段对象")?;
        let boundary = format!("----KunyinLx{}", std::process::id());
        let mut body = String::new();
        for (key, value) in form {
            if key.chars().any(|ch| ch.is_control() || ch == '"') {
                return Err("LX formData 字段名无效".to_string());
            }
            body.push_str(&format!(
                "--{boundary}\r\nContent-Disposition: form-data; name=\"{key}\"\r\n\r\n{}\r\n",
                scalar_form_value(value)?
            ));
        }
        body.push_str(&format!("--{boundary}--\r\n"));
        request = request.set(
            "Content-Type",
            &format!("multipart/form-data; boundary={boundary}"),
        );
        Some(body)
    } else {
        options
            .get("body")
            .filter(|value| !value.is_null())
            .map(|value| match value {
                Value::String(text) => text.clone(),
                other => {
                    request = request.clone().set("Content-Type", "application/json");
                    other.to_string()
                }
            })
    };
    if body
        .as_ref()
        .is_some_and(|body| body.len() > MAX_HTTP_BYTES)
    {
        return Err("LX 请求体过大".to_string());
    }
    let response = match body {
        Some(body) => request.send_string(&body),
        None => request.call(),
    };
    let response = match response {
        Ok(response) | Err(ureq::Error::Status(_, response)) => response,
        Err(_) => return Err("LX HTTPS 请求失败或超时".to_string()),
    };
    if (300..400).contains(&response.status()) {
        return Err("LX 音源请求不允许重定向".to_string());
    }
    let status = response.status();
    let status_text = response.status_text().to_string();
    let headers: serde_json::Map<String, Value> = response
        .headers_names()
        .into_iter()
        .filter_map(|name| response.header(&name).map(|value| (name, json!(value))))
        .collect();
    let mut bytes = Vec::new();
    response
        .into_reader()
        .take((MAX_HTTP_BYTES + 1) as u64)
        .read_to_end(&mut bytes)
        .map_err(|_| "LX 响应读取失败或超时")?;
    if bytes.len() > MAX_HTTP_BYTES {
        return Err("LX 响应超过 1 MiB 限制".to_string());
    }
    let text = String::from_utf8_lossy(&bytes).into_owned();
    Ok(
        json!({ "statusCode": status, "statusMessage": status_text, "headers": headers,
        "raw": bytes, "body": serde_json::from_str::<Value>(&text).unwrap_or(Value::String(text)) }),
    )
}

fn scalar_form_value(value: &Value) -> Result<String, String> {
    match value {
        Value::String(text) => Ok(text.clone()),
        Value::Number(_) | Value::Bool(_) => Ok(value.to_string()),
        Value::Null => Ok(String::new()),
        _ => Err("LX 表单暂不支持文件或嵌套对象".to_string()),
    }
}

fn buffer_operation(operation: String, data: String, encoding: String) -> String {
    envelope((|| {
        if data.len() > MAX_BUFFER_BYTES * 5 {
            return Err("LX buffer 超出限制".to_string());
        }
        if operation == "from" {
            let bytes = match encoding.to_ascii_lowercase().as_str() {
                "utf8" | "utf-8" | "" => data.into_bytes(),
                "base64" => base64::engine::general_purpose::STANDARD
                    .decode(data)
                    .map_err(|_| "LX base64 数据无效")?,
                "hex" => {
                    if !data.len().is_multiple_of(2) {
                        return Err("LX hex 数据无效".to_string());
                    }
                    data.as_bytes()
                        .as_chunks::<2>()
                        .0
                        .iter()
                        .map(|pair| {
                            std::str::from_utf8(pair)
                                .ok()
                                .and_then(|pair| u8::from_str_radix(pair, 16).ok())
                                .ok_or("LX hex 数据无效".to_string())
                        })
                        .collect::<Result<Vec<u8>, String>>()?
                }
                "binary" | "latin1" => data.chars().map(|ch| ch as u32 as u8).collect(),
                _ => return Err("LX buffer 编码不受支持".to_string()),
            };
            if bytes.len() > MAX_BUFFER_BYTES {
                return Err("LX buffer 超出限制".to_string());
            }
            Ok(json!(bytes))
        } else {
            let bytes: Vec<u8> = serde_json::from_str(&data).map_err(|_| "LX buffer 数据无效")?;
            if bytes.len() > MAX_BUFFER_BYTES {
                return Err("LX buffer 超出限制".to_string());
            }
            Ok(json!(match encoding.to_ascii_lowercase().as_str() {
                "utf8" | "utf-8" | "" => String::from_utf8_lossy(&bytes).into_owned(),
                "base64" => base64::engine::general_purpose::STANDARD.encode(bytes),
                "hex" => bytes.iter().map(|byte| format!("{byte:02x}")).collect(),
                "binary" | "latin1" => bytes.iter().map(|byte| char::from(*byte)).collect(),
                _ => return Err("LX buffer 编码不受支持".to_string()),
            }))
        }
    })())
}

fn hash_operation(algorithm: String, data: String) -> String {
    envelope((|| {
        if data.len() > MAX_BUFFER_BYTES * 5 {
            return Err("LX hash 数据超出限制".to_string());
        }
        let bytes: Vec<u8> = serde_json::from_str(&data).map_err(|_| "LX hash 数据无效")?;
        if bytes.len() > MAX_BUFFER_BYTES {
            return Err("LX hash 数据超出限制".to_string());
        }
        let digest = match algorithm.as_str() {
            "md5" => format!("{:x}", md5::compute(bytes)),
            "sha256" => ring::digest::digest(&ring::digest::SHA256, &bytes)
                .as_ref()
                .iter()
                .map(|byte| format!("{byte:02x}"))
                .collect(),
            _ => return Err("LX hash 算法不受支持".to_string()),
        };
        Ok(json!(digest))
    })())
}

const BOOTSTRAP: &str = r#"
(() => {
  'use strict';
  const hostHttp = globalThis.__lx_host_http;
  const hostBuffer = globalThis.__lx_host_buffer;
  const hostHash = globalThis.__lx_host_hash;
  const scriptInfo = JSON.parse(globalThis.__lx_script_info);
  delete globalThis.__lx_host_http;
  delete globalThis.__lx_host_buffer;
  delete globalThis.__lx_host_hash;
  delete globalThis.__lx_script_info;
  const unwrap = text => { const result = JSON.parse(text); if (!result.ok) throw new Error(result.error); return result.value; };
  const state = { init: null, handler: null, done: false };
  Object.defineProperty(globalThis, '__lx_state', { value: state });
  class LxBuffer extends Uint8Array {
    static from(value, encoding = 'utf8') {
      if (typeof value === 'string') return new LxBuffer(unwrap(hostBuffer('from', value, encoding)));
      if (value instanceof ArrayBuffer) return new LxBuffer(value);
      if (value && value.type === 'Buffer' && Array.isArray(value.data)) value = value.data;
      if (value == null || typeof value.length !== 'number' || value.length > 1048576) throw new Error('LX buffer 数据无效或过大');
      return new LxBuffer(value);
    }
    toString(encoding = 'utf8') { return unwrap(hostBuffer('toString', JSON.stringify(Array.from(this)), encoding)); }
    static concat(values) {
      const size = values.reduce((size, value) => size + value.length, 0);
      if (size > 1048576) throw new Error('LX buffer 超出限制');
      const out = new LxBuffer(size); let offset = 0;
      for (const value of values) { out.set(value, offset); offset += value.length; }
      return out;
    }
    static alloc(size, fill = 0) { if (!Number.isInteger(size) || size < 0 || size > 1048576) throw new Error('LX buffer 超出限制'); return new LxBuffer(size).fill(fill); }
    static isBuffer(value) { return value instanceof LxBuffer; }
  }
  const bytes = value => typeof value === 'string' ? LxBuffer.from(value) : LxBuffer.from(value);
  const unsupported = name => () => { throw new Error('当前 LX 兼容子集不支持 ' + name); };
  const names = Object.freeze({ request: 'request', inited: 'inited', updateAlert: 'updateAlert' });
  const lx = {
    EVENT_NAMES: names, version: '2.0.0', env: 'desktop',
    currentScriptInfo: Object.freeze(scriptInfo),
    on(name, handler) { if (name !== names.request || typeof handler !== 'function') return Promise.reject(new Error('不支持的 LX 事件')); state.handler = handler; return Promise.resolve(); },
    send(name, info) {
      if (name === names.inited) {
        if (state.init !== null) return Promise.reject(new Error('LX 脚本已经初始化'));
        if (!info || !info.sources || typeof info.sources !== 'object') return Promise.reject(new Error('LX 初始化缺少 sources'));
        state.init = JSON.parse(JSON.stringify(info)); return Promise.resolve();
      }
      if (name === names.updateAlert) return Promise.reject(new Error('LX updateAlert 暂不支持；请手动导入新版脚本'));
      return Promise.reject(new Error('不支持的 LX 事件'));
    },
    request(url, options, callback) {
      if (typeof options === 'function') { callback = options; options = {}; }
      if (typeof callback !== 'function') throw new Error('LX request 缺少回调');
      let cancelled = false;
      Promise.resolve().then(() => {
        if (cancelled) return;
        let response;
        try {
          response = unwrap(hostHttp(JSON.stringify({ url, options: options || {} })));
          response.raw = LxBuffer.from(response.raw); response.bytes = response.raw.length;
        } catch (error) { if (!cancelled) callback(error, null, null); return; }
        if (!cancelled) callback(null, response, response.body);
      });
      return () => { cancelled = true; };
    },
    utils: {
      buffer: { from: (...args) => LxBuffer.from(...args), bufToString: (value, encoding) => LxBuffer.from(value, 'binary').toString(encoding) },
      crypto: {
        md5: value => unwrap(hostHash('md5', JSON.stringify(Array.from(bytes(value))))),
        sha256: value => unwrap(hostHash('sha256', JSON.stringify(Array.from(bytes(value))))),
        aesEncrypt: unsupported('crypto.aesEncrypt'), rsaEncrypt: unsupported('crypto.rsaEncrypt'), randomBytes: unsupported('crypto.randomBytes'),
      },
      zlib: { inflate: unsupported('zlib.inflate'), deflate: unsupported('zlib.deflate') },
    },
  };
  Object.freeze(lx.utils.buffer); Object.freeze(lx.utils.crypto); Object.freeze(lx.utils.zlib); Object.freeze(lx.utils);
  Object.defineProperty(globalThis, 'lx', { value: Object.freeze(lx), writable: false });
  Object.defineProperty(globalThis, 'Buffer', { value: LxBuffer });
  globalThis.console = Object.freeze({ log() {}, warn() {}, error() {}, info() {}, debug() {} });
  globalThis.atob = value => LxBuffer.from(value, 'base64').toString('binary');
  globalThis.btoa = value => LxBuffer.from(value, 'binary').toString('base64');
  globalThis.TextEncoder = class { encode(value) { return LxBuffer.from(String(value)); } };
  globalThis.TextDecoder = class { constructor(encoding = 'utf8') { this.encoding = encoding; } decode(value) { return LxBuffer.from(value).toString(this.encoding); } };
})();
"#;

#[cfg(test)]
mod tests {
    use super::*;

    fn script(handler: &str) -> String {
        format!(
            r#"/**
 * @name 本地测试音源
 * @version 1.2.3
 * @description 不含第三方接口的测试
 * @author fixture
 */
 lx.on(lx.EVENT_NAMES.request, {handler});
 lx.send(lx.EVENT_NAMES.inited, {{ sources: {{
   tx: {{ type: 'music', actions: ['musicUrl'], qualitys: ['128k','320k','flac','flac24bit'] }},
   kg: {{ type: 'music', actions: ['musicUrl'], qualitys: ['128k'] }}
 }} }});
"#
        )
    }

    #[test]
    fn lx_script_inspection_executes_handshake_and_normalizes_tx() {
        let info =
            inspect_script(&script("async () => 'https://example.invalid/test.mp3'")).unwrap();
        assert_eq!(info.name, "本地测试音源");
        assert_eq!(info.version, "1.2.3");
        assert_eq!(info.sources, ["kg", "qq"]);
    }

    #[test]
    fn lx_script_executes_promises_and_music_info() {
        let script = script("async ({source,action,info}) => { await Promise.resolve(); if(source !== 'tx' || action !== 'musicUrl' || info.musicInfo.songmid !== 'mid123' || info.type !== 'flac24bit') throw Error('request mismatch'); return 'https://example.invalid/music.flac'; }");
        let url = resolve_script(&script, "qq", &json!({"songmid":"mid123"}), "hires").unwrap();
        assert_eq!(url, "https://example.invalid/music.flac");
    }

    #[test]
    fn lx_script_buffer_and_hash_helpers_are_real() {
        let script = script("async () => { const b=lx.utils.buffer.from('测试'); if(b.toString('hex') !== 'e6b58be8af95' || lx.utils.buffer.from(b.toString('base64'),'base64').toString() !== '测试') throw Error('buffer'); if(lx.utils.crypto.md5('abc') !== '900150983cd24fb0d6963f7d28e17f72') throw Error('md5'); if(lx.utils.crypto.sha256('abc') !== 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad') throw Error('sha256'); return 'https://example.invalid/ok'; }");
        assert!(resolve_script(&script, "qq", &json!({}), "128k").is_ok());
    }

    #[test]
    fn lx_script_request_callbacks_and_preflight_cancel_execute() {
        let script = script("() => new Promise((resolve,reject) => { const cancel=lx.request('https://cancel.invalid',{},()=>reject(Error('cancel failed'))); cancel(); lx.request('https://example.invalid/resolve',{method:'POST',form:{id:42}},(err,resp,body) => { if(err) return reject(err); if(resp.statusCode!==200 || resp.raw.toString() !== '{\"url\":\"https://example.invalid/audio\"}') return reject(Error('response mismatch')); resolve(body.url); }); })");
        let calls = Arc::new(AtomicUsize::new(0));
        let calls_for_fixture = calls.clone();
        let fixture: HttpFixture = Arc::new(move |request| {
            calls_for_fixture.fetch_add(1, Ordering::Relaxed);
            let request: Value = serde_json::from_str(request).unwrap();
            assert_eq!(request["url"], "https://example.invalid/resolve");
            assert_eq!(request["options"]["form"]["id"], 42);
            let raw = br#"{"url":"https://example.invalid/audio"}"#.to_vec();
            Ok(
                json!({"statusCode":200,"statusMessage":"OK","headers":{},"raw":raw,"body":{"url":"https://example.invalid/audio"}}),
            )
        });
        let request =
            json!({"source":"tx","action":"musicUrl","info":{"musicInfo":{},"type":"128k"}});
        let result = run_script(
            &script,
            &parse_metadata(&script).unwrap(),
            Some(&request),
            RESOLVE_BUDGET,
            Some(fixture),
        )
        .unwrap();
        assert_eq!(result, "https://example.invalid/audio");
        assert_eq!(calls.load(Ordering::Relaxed), 1);
    }

    #[test]
    fn lx_script_refuses_network_during_import() {
        let script = "/** @name network init */\nlx.request('https://example.invalid',{},(err)=>{ if(err) throw err; lx.send('inited',{sources:{tx:{type:'music',actions:['musicUrl'],qualitys:['128k']}}}); });";
        assert!(inspect_script(script).is_err());
    }

    #[test]
    fn lx_script_rejects_invalid_or_unsafe_results() {
        for result in [
            "http://example.invalid/audio",
            "file:///C:/secret",
            "https://user:secret@example.invalid/audio",
            "javascript:alert(1)",
            "not a url",
        ] {
            let handler = format!("async () => {}", serde_json::to_string(result).unwrap());
            assert!(resolve_script(&script(&handler), "qq", &json!({}), "128k").is_err());
        }
        assert!(resolve_script(
            &script("async () => ({url:'https://example.invalid'})"),
            "qq",
            &json!({}),
            "128k"
        )
        .is_err());
        assert!(resolve_script(
            &script("async () => 'https://example.invalid'"),
            "wy",
            &json!({}),
            "128k"
        )
        .is_err());
    }

    #[test]
    fn lx_script_has_no_node_or_filesystem_apis() {
        let script = script("async () => { if(typeof require !== 'undefined' || typeof process !== 'undefined' || typeof std !== 'undefined' || typeof os !== 'undefined') throw Error('host API escaped'); return 'https://example.invalid/ok'; }");
        assert!(resolve_script(&script, "qq", &json!({}), "128k").is_ok());
    }

    #[test]
    fn lx_script_limits_size_cpu_memory_and_jobs() {
        assert!(inspect_script(&"x".repeat(MAX_SCRIPT_BYTES + 1)).is_err());
        let start = Instant::now();
        assert!(inspect_script("/** @name loop */ while(true) {}").is_err());
        assert!(start.elapsed() < Duration::from_secs(5));
        assert!(inspect_script(
            "/** @name oom */ const arrays=[]; while(true) arrays.push(new Uint8Array(1024*1024));"
        )
        .is_err());
        assert!(inspect_script(
            "/** @name jobs */ function loop(){Promise.resolve().then(loop)} loop();"
        )
        .is_err());
    }

    #[test]
    fn lx_script_limits_request_count_and_handler_cpu() {
        let script = script("async () => { for(let i=0;i<9;i++) await new Promise((resolve,reject)=>lx.request('https://example.invalid',{},(err)=>err?reject(err):resolve())); return 'https://example.invalid/audio'; }");
        let fixture: HttpFixture =
            Arc::new(|_| Ok(json!({"statusCode":200,"headers":{},"raw":[],"body":"ok"})));
        let request =
            json!({"source":"tx","action":"musicUrl","info":{"musicInfo":{},"type":"128k"}});
        assert!(run_script(
            &script,
            &parse_metadata(&script).unwrap(),
            Some(&request),
            RESOLVE_BUDGET,
            Some(fixture)
        )
        .unwrap_err()
        .contains("次数"));
        let script = self::script("async () => { while(true){} }");
        assert!(run_script(
            &script,
            &parse_metadata(&script).unwrap(),
            Some(&request),
            Duration::from_millis(50),
            None
        )
        .is_err());
    }

    #[test]
    fn lx_http_rejects_unsafe_request_before_network() {
        for url in [
            "http://127.0.0.1/test",
            "file:///C:/secret",
            "https://user:secret@example.invalid",
        ] {
            assert!(http_request(
                &json!({"url":url,"options":{}}).to_string(),
                Instant::now() + Duration::from_secs(1)
            )
            .is_err());
        }
    }
}
