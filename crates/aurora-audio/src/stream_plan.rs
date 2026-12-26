//! Pure streaming-protocol planning for the `kunyin://` scheme (MR-06).
//!
//! Owns the stream registry LRU, Range resolution / local file response headers,
//! upstream request and retry decisions, response normalization, prefetch cache
//! eligibility, AV3A probe gating and Qishui CENC MP4 box / output-range planning.
//! Network sockets, `net.fetch`, filesystem streams, `protocol.handle` and native
//! decrypt session handles remain in the Electron host.

use std::collections::{HashMap, VecDeque};
use std::sync::{Mutex, OnceLock};

use serde_json::{json, Map, Value};

const MAX_REGISTRY_ENTRIES: usize = 64;
pub const DEFAULT_UPSTREAM_UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";
const PREFETCH_BLOCK_BYTES: i64 = 1024 * 1024;
const MAX_PREFETCH_BYTES: i64 = 16 * PREFETCH_BLOCK_BYTES;
const MAX_CENC_MOOV_BYTES: i64 = 16 * 1024 * 1024;
const MAX_CENC_TOP_LEVEL_BOXES: usize = 4096;
const MAX_CENC_RESPONSE_BYTES: i64 = 4 * 1024 * 1024;
const CENC_OUTPUT_CHUNK_BYTES: i64 = 256 * 1024;

fn local_mime(ext_with_dot_lower: &str) -> Option<&'static str> {
    match ext_with_dot_lower {
        ".mp3" => Some("audio/mpeg"),
        ".flac" => Some("audio/flac"),
        ".wav" => Some("audio/wav"),
        ".m4a" => Some("audio/mp4"),
        ".aac" => Some("audio/aac"),
        ".ogg" | ".opus" => Some("audio/ogg"),
        ".wma" => Some("audio/x-ms-wma"),
        ".ape" => Some("audio/x-ape"),
        _ => None,
    }
}

fn remote_mime(ext_with_dot_lower: &str) -> Option<&'static str> {
    match ext_with_dot_lower {
        ".mflac" => Some("audio/flac"),
        ".mgg" => Some("audio/mpeg"),
        other => local_mime(other),
    }
}

pub fn mime_from_url(url: &str) -> Option<&'static str> {
    // Minimal URL path extraction mirroring `new URL(url).pathname.toLowerCase()`:
    // take everything after scheme+authority up to ? or #.
    let after_scheme = url.split_once("://")?.1;
    let path_start = after_scheme.find('/').map(|i| i + 1);
    let path_end = after_scheme.find(['?', '#']).unwrap_or(after_scheme.len());
    let pathname = path_start
        .map(|start| after_scheme[start..path_end].to_ascii_lowercase())
        .unwrap_or_default();
    let dot = pathname.rfind('.')?;
    remote_mime(&pathname[dot..])
}

fn mime_for_file_path(path: &str) -> &'static str {
    let base = path
        .rsplit(['\\', '/'])
        .next()
        .unwrap_or(path)
        .to_ascii_lowercase();
    match base.rfind('.') {
        Some(idx) => local_mime(&base[idx..]).unwrap_or("application/octet-stream"),
        None => "application/octet-stream",
    }
}

/// Mirrors `resolveLocalRange(range, size)`:
/// JSON `{ "kind": "none" }` | `{ "kind": "unsatisfiable" }` | `{ "kind": "range", "start": s, "end": e }`.
pub fn parse_local_range(range: Option<&str>, size: i64) -> Value {
    let Some(raw) = range else {
        return json!({ "kind": "none" });
    };
    let trimmed = raw.trim();
    let Some(rest) = trimmed.strip_prefix("bytes=") else {
        return json!({ "kind": "none" });
    };
    // Exact JS /^bytes=(\d*)-(\d*)$/ on trimmed input
    let Some((left, right)) = rest.split_once('-') else {
        return json!({ "kind": "none" });
    };
    if right.contains('-')
        || !left.bytes().all(|b| b.is_ascii_digit())
        || !right.bytes().all(|b| b.is_ascii_digit())
    {
        return json!({ "kind": "none" });
    }
    if left.is_empty() && right.is_empty() {
        return json!({ "kind": "none" });
    }
    let (start, end) = if left.is_empty() {
        let n = parse_i64_prefix_digits(right).unwrap_or(0);
        ((size - n).max(0), size - 1)
    } else {
        let s = parse_i64_prefix_digits(left).unwrap_or(0);
        let e = if right.is_empty() {
            size - 1
        } else {
            parse_i64_prefix_digits(right).unwrap_or(0).min(size - 1)
        };
        (s, e)
    };
    if start >= size || end < start {
        return json!({ "kind": "unsatisfiable" });
    }
    json!({ "kind": "range", "start": start, "end": end })
}

fn parse_i64_prefix_digits(text: &str) -> Option<i64> {
    let digits: String = text.chars().take_while(|c| c.is_ascii_digit()).collect();
    digits.parse::<i64>().ok()
}

pub fn parse_range_start(range: Option<&str>) -> Option<i64> {
    let raw = range?;
    let trimmed = raw.trim();
    let rest = trimmed.strip_prefix("bytes=")?;
    if !rest.ends_with('-') {
        return None;
    }
    let left = &rest[..rest.len() - 1];
    if left.is_empty() || !left.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    left.parse::<i64>().ok()
}

pub fn local_file_plan(path: &str, exists: bool, size: i64, range: Option<&str>) -> Value {
    let mime = mime_for_file_path(path);
    if !exists {
        return json!({ "status": 404, "headers": {}, "kind": "none" });
    }
    let mut headers = Map::new();
    headers.insert("Access-Control-Allow-Origin".into(), json!("*"));
    headers.insert("Accept-Ranges".into(), json!("bytes"));
    headers.insert("Content-Type".into(), json!(mime));
    if size == 0 {
        if range.is_some() {
            headers.insert("Content-Range".into(), json!("bytes */0"));
            return json!({ "status": 416, "headers": headers, "kind": "none" });
        }
        headers.insert("Content-Length".into(), json!("0"));
        return json!({ "status": 200, "headers": headers, "kind": "none" });
    }
    let parsed = parse_local_range(range, size);
    match parsed.get("kind").and_then(Value::as_str).unwrap_or("none") {
        "unsatisfiable" => {
            headers.insert("Content-Range".into(), json!(format!("bytes */{size}")));
            json!({ "status": 416, "headers": headers, "kind": "none" })
        }
        "range" => {
            let start = parsed["start"].as_i64().unwrap_or(0);
            let end = parsed["end"].as_i64().unwrap_or(start);
            headers.insert(
                "Content-Range".into(),
                json!(format!("bytes {start}-{end}/{size}")),
            );
            headers.insert(
                "Content-Length".into(),
                json!((end - start + 1).to_string()),
            );
            json!({ "status": 206, "headers": headers, "kind": "stream", "start": start, "end": end })
        }
        _ => {
            let end = size - 1;
            headers.insert("Content-Length".into(), json!(size.to_string()));
            json!({ "status": 200, "headers": headers, "kind": "stream", "start": 0, "end": end })
        }
    }
}

// ───────────────────────── Registry LRU (stateful in Rust) ─────────────────────────

#[derive(Default)]
struct RegistryState {
    order: VecDeque<String>,
    specs: HashMap<String, Value>,
}

fn registry() -> &'static Mutex<RegistryState> {
    static CELL: OnceLock<Mutex<RegistryState>> = OnceLock::new();
    CELL.get_or_init(|| Mutex::new(RegistryState::default()))
}

fn registry_remove_locked(state: &mut RegistryState, token: &str) -> bool {
    state.specs.remove(token);
    if let Some(pos) = state.order.iter().position(|item| item == token) {
        state.order.remove(pos);
        true
    } else {
        false
    }
}

/// Register a spec under `token` with max 64 LRU entries. Returns evicted tokens
/// (so the host can release prefetch / shadow / CENC native sessions for them).
pub fn registry_register(input_json: &str) -> Result<String, String> {
    let value: Value = serde_json::from_str(input_json).map_err(|e| e.to_string())?;
    let token = value
        .get("token")
        .and_then(Value::as_str)
        .ok_or("token 不能为空")?
        .to_owned();
    let spec = value.get("spec").cloned().unwrap_or(Value::Null);
    let mut state = registry()
        .lock()
        .map_err(|_| "registry 锁异常".to_string())?;
    registry_remove_locked(&mut state, &token);
    let mut evicted = Vec::new();
    while state.order.len() >= MAX_REGISTRY_ENTRIES {
        if let Some(oldest) = state.order.pop_front() {
            state.specs.remove(&oldest);
            evicted.push(Value::String(oldest));
        } else {
            break;
        }
    }
    state.order.push_back(token.clone());
    state.specs.insert(token, spec);
    Ok(json!({ "evicted": evicted }).to_string())
}

pub fn registry_touch(token: &str) -> String {
    let Ok(mut state) = registry().lock() else {
        return "null".to_string();
    };
    let Some(spec) = state.specs.get(token).cloned() else {
        return "null".to_string();
    };
    registry_remove_locked(&mut state, token);
    state.order.push_back(token.to_owned());
    state.specs.insert(token.to_owned(), spec.clone());
    spec.to_string()
}

pub fn registry_clear_token(token: &str) -> bool {
    let Ok(mut state) = registry().lock() else {
        return false;
    };
    registry_remove_locked(&mut state, token)
}

/// Strip the ClearKey from the stored spec once the CENC session is open (or on close).
pub fn registry_clear_cenc_key(token: &str) -> bool {
    let Ok(mut state) = registry().lock() else {
        return false;
    };
    if let Some(Value::Object(map)) = state.specs.get_mut(token) {
        if let Some(Value::Object(cenc)) = map.get_mut("cenc") {
            cenc.remove("keyHex");
            return true;
        }
    }
    false
}

pub fn registry_has_token(token: &str) -> bool {
    registry()
        .lock()
        .map(|s| s.specs.contains_key(token))
        .unwrap_or(false)
}

pub fn registry_reset_for_tests() {
    if let Ok(mut state) = registry().lock() {
        state.order.clear();
        state.specs.clear();
    }
}

// ───────────────────────── Upstream request & response planning ─────────────────────────

fn is_cache_bypass_header_present(present_headers: &[String]) -> bool {
    const BYPASS: [&str; 6] = [
        "if-range",
        "if-match",
        "if-none-match",
        "if-modified-since",
        "if-unmodified-since",
        "cache-control",
    ];
    let lower: Vec<String> = present_headers
        .iter()
        .map(|h| h.to_ascii_lowercase())
        .collect();
    BYPASS.iter().any(|h| lower.iter().any(|item| item == h))
}

pub fn plan_upstream_request(input_json: &str) -> Result<String, String> {
    let input: Value = serde_json::from_str(input_json).map_err(|e| e.to_string())?;
    let range = input.get("range").and_then(Value::as_str);
    let spec_headers = input
        .get("headers")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    let present_headers: Vec<String> = input
        .get("presentHeaders")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str().map(str::to_owned))
                .collect()
        })
        .unwrap_or_default();
    let mut headers = Map::new();
    headers.insert("User-Agent".into(), json!(DEFAULT_UPSTREAM_UA));
    for (k, v) in spec_headers {
        headers.insert(k, v);
    }
    let upstream_start = parse_range_start(range);
    if let Some(raw_range) = range {
        headers.insert("Range".into(), json!(raw_range));
    }
    let method_get = input
        .get("methodIsGet")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let signal_ok = input.get("signalAborted").and_then(Value::as_bool) != Some(true);
    let can_prefetch = method_get && signal_ok && !is_cache_bypass_header_present(&present_headers);
    Ok(json!({
        "headers": headers,
        "upstreamStart": upstream_start,
        "canServeFromPrefetch": can_prefetch,
        "planShadowRange": upstream_start.is_some(),
        "shadowRangeStart": upstream_start
    })
    .to_string())
}

pub fn plan_retry(input_json: &str) -> Result<String, String> {
    let input: Value = serde_json::from_str(input_json).map_err(|e| e.to_string())?;
    let url = input.get("url").and_then(Value::as_str).unwrap_or("");
    let message = input.get("message").and_then(Value::as_str).unwrap_or("");
    let header_timeout = input
        .get("headerTimeout")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let signal_aborted = input
        .get("signalAborted")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let attempt = input.get("attempt").and_then(Value::as_u64).unwrap_or(0);
    if signal_aborted {
        return Ok(json!({ "action": "aborted", "status": 499 }).to_string());
    }
    let retryable = header_timeout
        || message.contains("ERR_NETWORK_CHANGED")
        || message.contains("ERR_CONNECTION_RESET")
        || message.contains("ERR_CONNECTION_CLOSED");
    if !retryable {
        return Ok(
            json!({ "action": "fail", "status": 502, "reason": "not_retryable" }).to_string(),
        );
    }
    if attempt == 0 {
        let retry_url = if header_timeout {
            upgrade_https(url).unwrap_or_else(|| url.to_owned())
        } else {
            url.to_owned()
        };
        return Ok(json!({
            "action": "retry",
            "retryUrl": retry_url,
            "clearDnsCache": header_timeout,
            "delayMs": 800
        })
        .to_string());
    }
    if header_timeout {
        Ok(json!({ "action": "fail", "status": 504, "reason": "header_timeout" }).to_string())
    } else {
        Ok(json!({ "action": "fail", "status": 502, "reason": "retry_failed" }).to_string())
    }
}

pub fn upgrade_https(raw: &str) -> Option<String> {
    let trimmed = raw.trim_start();
    let rest = trimmed.strip_prefix("http://")?;
    Some(format!("https://{rest}"))
}

pub fn normalize_upstream_url(raw: &str) -> String {
    let Some(rest) = raw.strip_prefix("http://") else {
        return raw.to_owned();
    };
    let host_part = rest.split(['/', '?', '#']).next().unwrap_or("");
    let hostname = host_part
        .split(':')
        .next()
        .unwrap_or("")
        .to_ascii_lowercase();
    if hostname == "music.tc.qq.com" || hostname.ends_with(".music.tc.qq.com") {
        return format!("https://{rest}");
    }
    raw.to_owned()
}

pub fn plan_upstream_response(input_json: &str) -> Result<String, String> {
    let input: Value = serde_json::from_str(input_json).map_err(|e| e.to_string())?;
    let status = input.get("status").and_then(Value::as_i64).unwrap_or(200);
    let has_body = input
        .get("hasBody")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let upstream_start = input.get("upstreamStart").and_then(Value::as_i64);
    if status >= 400 || !has_body {
        let out_status = if status >= 400 { status } else { 502 };
        return Ok(
            json!({ "proceed": false, "cancelBody": true, "status": out_status }).to_string(),
        );
    }
    let effective_start = if status == 200 {
        match upstream_start {
            Some(n) if n > 0 => Some(0),
            other => other,
        }
    } else {
        upstream_start
    };
    let has_cr = input
        .get("contentRange")
        .and_then(Value::as_str)
        .map(|s| !s.is_empty())
        .unwrap_or(false);
    let out_status = if status == 206 && !has_cr {
        200
    } else {
        status
    };
    let is_partial = out_status == 206;
    let cl = input
        .get("contentLength")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty());
    let result = json!({
        "proceed": true,
        "cancelBody": false,
        "status": out_status,
        "effectiveStart": effective_start,
        "replanRangeStart": if effective_start != upstream_start {
            json!(effective_start.unwrap_or(0))
        } else {
            Value::Null
        },
        "headers": {
            "Access-Control-Allow-Origin": "*",
            "Accept-Ranges": "bytes",
            "Content-Type": input
                .get("specContentType")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
                .or_else(|| {
                    mime_from_url(input.get("url").and_then(Value::as_str).unwrap_or(""))
                        .map(str::to_owned)
                })
                .or_else(|| {
                    input
                        .get("contentType")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                        .map(str::to_owned)
                })
                .unwrap_or_else(|| "audio/mpeg".to_owned()),
            "Content-Length": cl,
            "Content-Range": if has_cr && is_partial {
                input.get("contentRange").and_then(Value::as_str)
            } else {
                None
            }
        },
        "isPartial": is_partial,
        "parseSegmentTotal": if is_partial {
            json!(input.get("contentRange").and_then(Value::as_str))
        } else {
            Value::Null
        }
    });
    Ok(result.to_string())
}

/// Compact helper used when verifying prefetch segment alignment.
pub fn prefetch_segment_verified(resolved_json: &str, seg_start: i64, seg_end: i64) -> bool {
    let Ok(v) = serde_json::from_str::<Value>(resolved_json) else {
        return false;
    };
    match v.get("kind").and_then(Value::as_str) {
        Some("range") => {
            v.get("start").and_then(Value::as_i64) == Some(seg_start)
                && v.get("end").and_then(Value::as_i64) == Some(seg_end)
        }
        _ => false,
    }
}

pub fn should_use_prefetch_for_request(input_json: &str) -> bool {
    let Ok(input) = serde_json::from_str::<Value>(input_json) else {
        return false;
    };
    let method_ok = input.get("methodIsGet").and_then(Value::as_bool) == Some(true);
    let signal_ok = input.get("signalAborted").and_then(Value::as_bool) != Some(true);
    let present_headers: Vec<String> = input
        .get("presentHeaders")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str().map(str::to_owned))
                .collect()
        })
        .unwrap_or_default();
    method_ok && signal_ok && !is_cache_bypass_header_present(&present_headers)
}

pub fn prefetch_cache_eligible(input_json: &str) -> bool {
    let Ok(input) = serde_json::from_str::<Value>(input_json) else {
        return false;
    };
    if input.get("failed").and_then(Value::as_bool) == Some(true) {
        return false;
    }
    let strong_etag_ok = input
        .get("strongEtagOk")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let total = input.get("total").and_then(Value::as_i64).unwrap_or(0);
    let url_mismatch = input
        .get("responseUrlMismatch")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    if !strong_etag_ok
        || total <= PREFETCH_BLOCK_BYTES
        || total > MAX_PREFETCH_BYTES
        || url_mismatch
    {
        return false;
    }
    let encoding = input
        .get("contentEncoding")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_ascii_lowercase();
    if !encoding.is_empty() && encoding != "identity" {
        return false;
    }
    let cc = input
        .get("cacheControl")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_ascii_lowercase();
    if has_no_cache_directive(&cc) {
        return false;
    }
    let vary = input
        .get("vary")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_ascii_lowercase();
    if has_bad_vary(&vary) {
        return false;
    }
    if input
        .get("contentLengthMismatch")
        .and_then(Value::as_bool)
        .unwrap_or(false)
    {
        return false;
    }
    true
}

fn has_no_cache_directive(cc: &str) -> bool {
    // Upstream JS regex: /(?:^|,)\s*(?:no-store|no-cache|(?:s-maxage|max-age)\s*=\s*(?:0+|"0+"))\s*(?:=|,|$)/i
    for part in cc.split(',') {
        let token = part.trim();
        if token == "no-store" || token == "no-cache" {
            return true;
        }
        let after = token
            .strip_prefix("s-maxage")
            .or_else(|| token.strip_prefix("max-age"));
        if let Some(rest) = after {
            let eq = rest.trim_start();
            if let Some(val) = eq.strip_prefix('=') {
                let v = val.trim();
                let numeric_zero = !v.is_empty() && v.bytes().all(|b| b == b'0');
                let quoted_zero = v.starts_with('"')
                    && v.ends_with('"')
                    && v.len() >= 3
                    && v[1..v.len() - 1].bytes().all(|b| b == b'0');
                if numeric_zero || quoted_zero {
                    return true;
                }
            }
        }
    }
    false
}

fn has_bad_vary(vary: &str) -> bool {
    for part in vary.split(',') {
        let t = part.trim();
        if t == "*" || t == "range" || t == "if-range" {
            return true;
        }
    }
    false
}

pub fn requires_av3a_probe(url: &str, source: &str, quality: &str) -> bool {
    let Some(rest) = url
        .strip_prefix("https://")
        .or_else(|| url.strip_prefix("http://"))
    else {
        return false;
    };
    // host required (non-empty authority)
    if rest.split(['/', '?', '#']).next().unwrap_or("").is_empty() {
        return false;
    }
    if source == "wy" && (quality == "atmos" || quality == "atmos_plus") {
        return true;
    }
    let path_end = rest.find(['?', '#']).unwrap_or(rest.len());
    let authority_and_path = &rest[..path_end];
    let path = authority_and_path
        .find('/')
        .map(|i| authority_and_path[i..].to_ascii_lowercase())
        .unwrap_or_default();
    path.ends_with(".av3a")
}

// ───────────────────────── Qishui CENC session & chunk planning ─────────────────────────

pub fn is_valid_cenc_hex(value: &str) -> bool {
    value.len() == 32 && value.bytes().all(|b| b.is_ascii_hexdigit())
}

pub fn cenc_box_header(bytes: &[u8], offset: i64, file_size: i64) -> Result<Value, String> {
    if offset < 0 || offset + 8 > file_size || bytes.len() < 8 {
        return Err("CENC MP4 box header truncated".into());
    }
    let size32 = u32::from_be_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]) as u64;
    let box_type = String::from_utf8_lossy(&bytes[4..8]).into_owned();
    let (size, header_size): (i64, i64) = if size32 == 1 {
        if bytes.len() < 16 {
            return Err("CENC MP4 extended box header truncated".into());
        }
        let wide = u64::from_be_bytes([
            bytes[8], bytes[9], bytes[10], bytes[11], bytes[12], bytes[13], bytes[14], bytes[15],
        ]);
        if wide > 9_007_199_254_740_991_u64 {
            return Err("CENC MP4 box is too large".into());
        }
        (wide as i64, 16)
    } else if size32 == 0 {
        (file_size - offset, 8)
    } else {
        (size32 as i64, 8)
    };
    if size < header_size || offset + size > file_size {
        return Err("CENC MP4 box size is invalid".into());
    }
    Ok(json!({ "type": box_type, "size": size, "headerSize": header_size }))
}

/// Given the box-parsing cursor state, decide the next fetch range (or completion).
/// Input: `{ fileSize, offset, boxCount, mdatCount, hasMoov, needsExtendedHeader, knownBoxSize }`.
pub fn cenc_next_step(input_json: &str) -> Result<String, String> {
    let input: Value = serde_json::from_str(input_json).map_err(|e| e.to_string())?;
    let file_size = input.get("fileSize").and_then(Value::as_i64).unwrap_or(0);
    let offset = input.get("offset").and_then(Value::as_i64).unwrap_or(0);
    let box_count = input.get("boxCount").and_then(Value::as_i64).unwrap_or(0);
    let mdat_count = input.get("mdatCount").and_then(Value::as_i64).unwrap_or(0);
    let has_moov = input
        .get("hasMoov")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    if offset >= file_size {
        let complete = has_moov && mdat_count > 0;
        return Ok(json!({ "done": true, "complete": complete }).to_string());
    }
    if box_count + 1 > MAX_CENC_TOP_LEVEL_BOXES as i64 {
        return Err("CENC MP4 box 数量超过上限".into());
    }
    let needs_ext = input
        .get("needsExtendedHeader")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    if needs_ext {
        return Ok(json!({
            "done": false,
            "fetch": { "start": offset, "end": offset + 15, "purpose": "extendedHeader" },
            "nextBoxCount": box_count + 1
        })
        .to_string());
    }
    if input.get("knownBoxSize").and_then(Value::as_i64).is_some() {
        return Ok(json!({ "done": false, "needHeader": true }).to_string());
    }
    let start = offset;
    let end = offset + 7;
    Ok(json!({
        "done": false,
        "fetch": { "start": start, "end": end, "purpose": "boxHeader" },
        "nextBoxCount": box_count + 1,
        "incrementedBoxCount": true
    })
    .to_string())
}

/// Pure classification of a box once its header was read: what to fetch next for it.
pub fn cenc_box_action(input_json: &str) -> Result<String, String> {
    let input: Value = serde_json::from_str(input_json).map_err(|e| e.to_string())?;
    let box_type = input.get("type").and_then(Value::as_str).unwrap_or("");
    let size = input.get("size").and_then(Value::as_i64).unwrap_or(0);
    let offset = input.get("offset").and_then(Value::as_i64).unwrap_or(0);
    let header_size = input.get("headerSize").and_then(Value::as_i64).unwrap_or(8);
    let already_has_moov = input
        .get("alreadyHasMoov")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let next_offset = offset + size;
    match box_type {
        "moof" | "mfra" => Err("当前汽水 CENC 只支持非分片 MP4".into()),
        "mdat" => Ok(json!({ "action": "mdat", "mdat": { "offset": offset + header_size, "length": size - header_size }, "nextOffset": next_offset }).to_string()),
        "pssh" => Ok(json!({ "action": "pssh", "pssh": { "offset": offset, "length": size }, "nextOffset": next_offset }).to_string()),
        "moov" => {
            if already_has_moov {
                return Err("汽水音频包含多个 moov box".into());
            }
            if size > MAX_CENC_MOOV_BYTES {
                return Err("汽水 MP4 moov 超过 16 MiB 限制".into());
            }
            Ok(json!({
                "action": "moov",
                "moovOffset": offset,
                "fetch": { "start": offset, "end": offset + size - 1 },
                "nextOffset": next_offset
            })
            .to_string())
        }
        _ => Ok(json!({ "action": "skip", "nextOffset": next_offset }).to_string()),
    }
}

/// Compute one output chunk's input fetch span and moov/pssh patch instructions.
pub fn cenc_chunk_plan(input_json: &str) -> Result<String, String> {
    let input: Value = serde_json::from_str(input_json).map_err(|e| e.to_string())?;
    let output_offset = input
        .get("outputOffset")
        .and_then(Value::as_i64)
        .unwrap_or(0);
    let end = input.get("end").and_then(Value::as_i64).unwrap_or(0);
    if output_offset > end {
        return Ok(json!({ "done": true }).to_string());
    }
    let output_end = end.min(output_offset + CENC_OUTPUT_CHUNK_BYTES - 1);
    let samples = input
        .get("samples")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let mut input_start = output_offset;
    let mut input_end = output_end;
    for sample in &samples {
        let off = sample.get("offset").and_then(Value::as_f64).unwrap_or(-1.0);
        let len = sample.get("length").and_then(Value::as_f64).unwrap_or(0.0);
        if !off.is_finite()
            || off < 0.0
            || off.fract() != 0.0
            || !len.is_finite()
            || len <= 0.0
            || len > 1_048_576.0
            || (off + len).fract() != 0.0
        {
            return Err("汽水 CENC 样本索引无效".into());
        }
        let o = off as i64;
        let l = len as i64;
        if l > 1024 * 1024 || !((o + l) as f64).is_finite() {
            return Err("汽水 CENC 样本索引无效".into());
        }
        input_start = input_start.min(o);
        input_end = input_end.max(o + l - 1);
    }
    if input_end - input_start + 1 > MAX_CENC_RESPONSE_BYTES {
        return Err("汽水 CENC 单次解码范围超过 4 MiB".into());
    }
    let mut patches: Vec<Value> = Vec::new();
    let moov_offset = input.get("moovOffset").and_then(Value::as_i64).unwrap_or(0);
    let moov_len = input
        .get("moovClearLen")
        .and_then(Value::as_i64)
        .unwrap_or(0);
    if moov_len > 0 {
        let ov_start = output_offset.max(moov_offset);
        let ov_end = (output_end + 1).min(moov_offset + moov_len);
        if ov_start < ov_end {
            patches.push(json!({
                "kind": "moov",
                "dstOffset": ov_start - output_offset,
                "srcOffset": ov_start - moov_offset,
                "srcEnd": ov_end - moov_offset,
                "value": null
            }));
        }
    }
    if let Some(pssh_list) = input.get("psshRanges").and_then(Value::as_array) {
        for pssh in pssh_list {
            let p_off = pssh.get("offset").and_then(Value::as_i64).unwrap_or(0);
            let type_start = p_off + 4;
            let type_end = type_start + 4;
            let patch_start = output_offset.max(type_start);
            let patch_end = (output_end + 1).min(type_end);
            if patch_start < patch_end {
                patches.push(json!({
                    "kind": "pssh",
                    "dstOffset": patch_start - output_offset,
                    "srcOffset": patch_start - type_start,
                    "srcEnd": patch_end - type_start,
                    "value": "free"
                }));
            }
        }
    }
    Ok(json!({
        "done": false,
        "outputStart": output_offset,
        "outputEnd": output_end,
        "inputStart": input_start,
        "inputEnd": input_end,
        "hasSamples": !samples.is_empty(),
        "sliceStart": output_offset - input_start,
        "sliceEnd": output_end - input_start + 1,
        "nextOutputOffset": output_end + 1,
        "patches": patches
    })
    .to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn local_range_suffix_and_unsatisfiable() {
        assert_eq!(parse_local_range(None, 1000), json!({ "kind": "none" }));
        assert_eq!(
            parse_local_range(Some("bytes=-100"), 1000),
            json!({ "kind": "range", "start": 900, "end": 999 })
        );
        assert_eq!(
            parse_local_range(Some("bytes=-0"), 1000),
            json!({ "kind": "unsatisfiable" })
        );
        assert_eq!(
            parse_local_range(Some("bytes=900-100"), 1000),
            json!({ "kind": "unsatisfiable" })
        );
        assert_eq!(
            parse_local_range(Some("bytes=abc"), 1000),
            json!({ "kind": "none" })
        );
        let p = local_file_plan("/music/a.mp3", true, 1000, Some("bytes=0-99"));
        assert_eq!(p["status"], json!(206));
        assert_eq!(p["headers"]["Content-Range"], json!("bytes 0-99/1000"));
        let z = local_file_plan("/music/empty.mp3", true, 0, Some("bytes=0-"));
        assert_eq!(z["status"], json!(416));
    }

    #[test]
    fn upstream_request_and_retry_plan() {
        let req: Value = serde_json::from_str(
            &plan_upstream_request(
                &json!({
                    "range": "bytes=500-",
                    "headers": { "Referer": "https://y.qq.com" },
                    "presentHeaders": [],
                    "methodIsGet": true,
                    "signalAborted": false
                })
                .to_string(),
            )
            .unwrap(),
        )
        .unwrap();
        assert_eq!(req["upstreamStart"], json!(500));
        assert_eq!(req["canServeFromPrefetch"], json!(true));
        assert_eq!(req["headers"]["Range"], json!("bytes=500-"));

        let bypass: Value = serde_json::from_str(
            &plan_upstream_request(
                &json!({ "presentHeaders": ["If-Range"], "methodIsGet": true }).to_string(),
            )
            .unwrap(),
        )
        .unwrap();
        assert_eq!(bypass["canServeFromPrefetch"], json!(false));

        let retry: Value = serde_json::from_str(
            &plan_retry(r#"{"url":"http://music.tc.qq.com/a.mp3","headerTimeout":true}"#).unwrap(),
        )
        .unwrap();
        assert_eq!(retry["action"], "retry");
        assert_eq!(retry["retryUrl"], "https://music.tc.qq.com/a.mp3");
        assert_eq!(retry["clearDnsCache"], true);
        let giveup: Value = serde_json::from_str(
            &plan_retry(r#"{"url":"http://x","headerTimeout":true,"attempt":1}"#).unwrap(),
        )
        .unwrap();
        assert_eq!(giveup["status"], json!(504));
    }

    #[test]
    fn upstream_response_206_without_range_header_becomes_200() {
        let r: Value = serde_json::from_str(
            &plan_upstream_response(
                &json!({ "status": 206, "hasBody": true, "range": "bytes=100-", "upstreamStart": 100, "contentLength": "50", "contentRange": null }).to_string(),
            )
            .unwrap(),
        )
        .unwrap();
        assert_eq!(r["status"], json!(200));
        assert_eq!(r["isPartial"], json!(false));

        let r2: Value = serde_json::from_str(
            &plan_upstream_response(
                &json!({ "status": 200, "hasBody": true, "range": "bytes=100-", "upstreamStart": 100, "contentLength": "1000", "contentRange": null }).to_string(),
            )
            .unwrap(),
        )
        .unwrap();
        assert_eq!(r2["effectiveStart"], json!(0));
        assert_eq!(r2["replanRangeStart"], json!(0));
    }

    #[test]
    fn cenc_chunk_and_box_plans() {
        let p: Value = serde_json::from_str(
            &cenc_chunk_plan(
                &json!({
                    "outputOffset": 0, "end": 200,
                    "samples": [{"offset": 20, "length": 4}],
                    "moovOffset": 0, "moovClearLen": 50,
                    "psshRanges": [{"offset": 100, "length": 20}]
                })
                .to_string(),
            )
            .unwrap(),
        )
        .unwrap();
        assert_eq!(p["inputStart"], json!(0));
        assert_eq!(p["inputEnd"], json!(200));
        assert_eq!(p["patches"].as_array().unwrap().len(), 2);
        let bad =
            cenc_chunk_plan(r#"{"outputOffset":0,"end":200,"samples":[{"offset":-5,"length":4}]}"#);
        assert!(bad.is_err());
    }

    #[test]
    fn registry_lru_evicts_oldest_and_touch_protects() {
        registry_reset_for_tests();
        for i in 0..64 {
            let out = registry_register(
                &json!({ "token": format!("t{i}"), "spec": { "url": format!("https://x/{i}") } })
                    .to_string(),
            )
            .unwrap();
            assert_eq!(
                serde_json::from_str::<Value>(&out).unwrap()["evicted"],
                json!([])
            );
        }
        // Touch t0 so t1 becomes oldest
        assert!(registry_touch("t0") != "null");
        let out = registry_register(&json!({ "token": "t64", "spec": {} }).to_string()).unwrap();
        assert_eq!(
            serde_json::from_str::<Value>(&out).unwrap()["evicted"],
            json!(["t1"])
        );
        assert_eq!(registry_touch("t1"), "null");
        assert_ne!(registry_touch("t0"), "null");
        registry_reset_for_tests();
    }

    #[test]
    fn prefetch_and_av3a_gating() {
        assert!(prefetch_cache_eligible(
            &json!({ "strongEtagOk": true, "total": 4 * 1024 * 1024 }).to_string()
        ));
        assert!(!prefetch_cache_eligible(
            &json!({ "strongEtagOk": true, "total": 4 * 1024 * 1024, "cacheControl": "no-store" })
                .to_string()
        ));
        assert!(requires_av3a_probe(
            "https://cdn.example.com/x.av3a?q=1",
            "qq",
            "flac"
        ));
        assert!(requires_av3a_probe(
            "https://cdn.example.com/x.mflac",
            "wy",
            "atmos"
        ));
        assert!(!requires_av3a_probe(
            "https://cdn.example.com/x.mp3",
            "qq",
            "flac"
        ));
    }
}
