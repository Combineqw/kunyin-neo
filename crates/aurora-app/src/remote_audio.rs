use std::io::Read;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use aurora_audio::StreamCache;
use serde_json::Value;
use ureq::{Agent, Response};
use url::Url;

const GET_URL_ENDPOINT: &str = "https://c.wwwweb.top/app/getUrl";
const MAX_RESOLVE_RESPONSE_BYTES: u64 = 1024 * 1024;
const MAX_AUDIO_BYTES: u64 = 256 * 1024 * 1024;
const CACHE_MEMORY_BYTES: usize = 8 * 1024 * 1024;
const DOWNLOAD_CHUNK_BYTES: usize = 32 * 1024;
const INITIAL_BUFFER_BYTES: u64 = 64 * 1024;

#[derive(Debug)]
pub struct ResolvedKugouUrl {
    pub url: Url,
    pub mime_hint: Option<String>,
    pub container_hint: Option<String>,
    pub quality_id: String,
    pub provider_label: &'static str,
}

pub type ResolvedRemoteUrl = ResolvedKugouUrl;

pub struct DownloadedAudio {
    pub cache: Arc<Mutex<StreamCache>>,
    pub mime_hint: Option<String>,
    pub container_hint: Option<String>,
    pub bytes: u64,
}

pub struct StreamingAudio {
    pub cache: Arc<Mutex<StreamCache>>,
    pub mime_hint: Option<String>,
    pub container_hint: Option<String>,
}

pub fn resolve_kugou_url(hash: &str, quality_id: &str) -> Result<ResolvedKugouUrl, String> {
    let hash = hash.trim();
    let quality_id = quality_id.trim();
    if hash.is_empty() || quality_id.is_empty() {
        return Err("酷狗歌曲 hash 和音质档不能为空".to_string());
    }

    let music_id = aurora_core::provider::extract_backend_music_id("kg", None, None, Some(hash));
    resolve_backend_url(
        GET_URL_ENDPOINT,
        "kugou",
        &music_id,
        quality_id,
        "",
        "kg",
        "酷狗",
    )
}

pub fn resolve_kuwo_url(
    music_id: &str,
    quality_id: &str,
    authst: &str,
) -> Result<ResolvedKugouUrl, String> {
    resolve_kuwo_url_at_endpoint(GET_URL_ENDPOINT, music_id, quality_id, authst)
}

fn resolve_kuwo_url_at_endpoint(
    endpoint: &str,
    music_id: &str,
    quality_id: &str,
    authst: &str,
) -> Result<ResolvedKugouUrl, String> {
    let music_id = music_id.trim();
    let quality_id = quality_id.trim();
    if music_id.is_empty() || !music_id.bytes().all(|byte| byte.is_ascii_digit()) {
        return Err("酷我歌曲 ID 无效".to_string());
    }
    if quality_id.is_empty() {
        return Err("酷我音质档不能为空".to_string());
    }
    if authst.len() > crate::credential_store::MAX_CREDENTIAL_BYTES {
        return Err("酷我凭证长度超出限制".to_string());
    }

    resolve_backend_url(endpoint, "kuwo", music_id, quality_id, authst, "kw", "酷我")
}

pub fn resolve_wy_url(
    music_id: &str,
    quality_id: &str,
    authst: &str,
) -> Result<ResolvedKugouUrl, String> {
    resolve_wy_url_at_endpoint(GET_URL_ENDPOINT, music_id, quality_id, authst)
}

fn resolve_wy_url_at_endpoint(
    endpoint: &str,
    music_id: &str,
    quality_id: &str,
    authst: &str,
) -> Result<ResolvedKugouUrl, String> {
    let music_id = music_id.trim();
    let quality_id = quality_id.trim();
    if music_id.is_empty() || !music_id.bytes().all(|byte| byte.is_ascii_digit()) {
        return Err("网易云歌曲 ID 无效".to_string());
    }
    if quality_id.is_empty() {
        return Err("网易云音质档不能为空".to_string());
    }
    if authst.len() > crate::credential_store::MAX_CREDENTIAL_BYTES {
        return Err("网易云凭证长度超出限制".to_string());
    }

    resolve_backend_url(
        endpoint,
        "wyy",
        music_id,
        quality_id,
        authst,
        "wy",
        "网易云",
    )
}

/// QQ 音乐高音质普遍返回 ekey 加密流，而 parse_remote_resolve_response 对
/// isEncrypt=true 或 ekey 非空一律拒绝，所以可播档位受限；这是已知限制，不是本函数的缺陷。
pub fn resolve_qq_url(
    music_id: &str,
    quality_id: &str,
    authst: &str,
) -> Result<ResolvedKugouUrl, String> {
    resolve_qq_url_at_endpoint(GET_URL_ENDPOINT, music_id, quality_id, authst)
}

fn resolve_qq_url_at_endpoint(
    endpoint: &str,
    music_id: &str,
    quality_id: &str,
    authst: &str,
) -> Result<ResolvedKugouUrl, String> {
    let music_id = music_id.trim();
    let quality_id = quality_id.trim();
    // QQ 的 mid 是字母数字混排（如 0039MnYb0qxYhV），不能用纯数字校验。
    if music_id.len() < 8
        || music_id.len() > 32
        || !music_id.bytes().all(|byte| byte.is_ascii_alphanumeric())
    {
        return Err("QQ 音乐歌曲 ID 无效".to_string());
    }
    if quality_id.is_empty() {
        return Err("QQ 音乐音质档不能为空".to_string());
    }
    if authst.len() > crate::credential_store::MAX_CREDENTIAL_BYTES {
        return Err("QQ 音乐凭证长度超出限制".to_string());
    }

    resolve_backend_url(endpoint, "qq", music_id, quality_id, authst, "qq", "QQ音乐")
}

fn resolve_backend_url(
    endpoint: &str,
    platform: &str,
    music_id: &str,
    quality_id: &str,
    authst: &str,
    source: &str,
    provider_label: &'static str,
) -> Result<ResolvedKugouUrl, String> {
    let agent = ureq::AgentBuilder::new()
        .timeout_connect(Duration::from_secs(5))
        .timeout_write(Duration::from_secs(10))
        .timeout_read(Duration::from_secs(10))
        .redirects(0)
        .build();
    #[derive(serde::Serialize)]
    struct GetUrlRequest<'a> {
        platform: &'a str,
        #[serde(rename = "musicId")]
        music_id: &'a str,
        quality: &'a str,
        authst: &'a str,
    }
    let request_body = GetUrlRequest {
        platform,
        music_id,
        quality: quality_id,
        authst,
    };
    let mut body = serde_json::to_vec(&request_body)
        .map_err(|_| format!("{provider_label}播放请求无法序列化"))?;
    let response_result = agent
        .post(endpoint)
        .set("Content-Type", "application/json")
        .set("Accept", "application/json")
        .send_bytes(&body);
    for byte in &mut body {
        unsafe { std::ptr::write_volatile(byte, 0) };
    }
    std::sync::atomic::compiler_fence(Ordering::SeqCst);
    let response = response_result.map_err(|_| format!("{provider_label}播放地址解析请求失败"))?;

    let response_body = read_limited(response.into_reader(), MAX_RESOLVE_RESPONSE_BYTES)?;
    let response_text = std::str::from_utf8(&response_body)
        .map_err(|_| format!("{provider_label}播放地址解析响应不是有效 UTF-8"))?;
    let parsed = parse_remote_resolve_response(response_text, quality_id, source, provider_label);
    if authst.is_empty() {
        parsed
    } else {
        parsed.map_err(|error| error.replace(authst, "[已隐藏]"))
    }
}

/// A user resolver receives only the requested public song identity and quality.
/// In particular it never receives the built-in provider activation credential.
pub(crate) fn resolve_custom_http_url(
    endpoint: &str,
    source: &str,
    music_id: &str,
    quality_id: &str,
    provider_label: &'static str,
) -> Result<ResolvedRemoteUrl, String> {
    crate::custom_sources::validate_endpoint(endpoint)?;
    let agent = ureq::AgentBuilder::new()
        .timeout(Duration::from_secs(12))
        .redirects(0)
        .build();
    post_custom_http(&agent, endpoint, source, music_id, quality_id, provider_label)
}

fn post_custom_http(
    agent: &Agent, endpoint: &str, source: &str, music_id: &str,
    quality_id: &str, provider_label: &'static str,
) -> Result<ResolvedRemoteUrl, String> {
    let platform = match source {
        "kg" => "kugou", "kw" => "kuwo", "qq" => "qq", "wy" => "wyy",
        _ => return Err("HTTP 音源不支持此平台".to_string()),
    };
    let body = serde_json::to_vec(&serde_json::json!({
        "platform": platform, "musicId": music_id, "quality": quality_id,
    })).map_err(|_| "HTTP 音源请求无法序列化".to_string())?;
    let response = agent.post(endpoint).set("Content-Type", "application/json")
        .set("Accept", "application/json").send_bytes(&body)
        .map_err(|_| "HTTP 音源解析请求失败或超时".to_string())?;
    if response.status() != 200 {
        return Err(format!("HTTP 音源返回状态 {}，需要 200", response.status()));
    }
    let bytes = read_limited(response.into_reader(), MAX_RESOLVE_RESPONSE_BYTES)?;
    let text = std::str::from_utf8(&bytes).map_err(|_| "HTTP 音源响应不是 UTF-8".to_string())?;
    parse_remote_resolve_response(text, quality_id, source, provider_label)
}

pub(crate) fn resolved_custom_url(
    address: &str, quality_id: &str, provider_label: &'static str,
) -> Result<ResolvedRemoteUrl, String> {
    let url = Url::parse(address).map_err(|_| "LX 音源返回的播放地址无效".to_string())?;
    validate_http_url(&url)?;
    Ok(ResolvedRemoteUrl {
        container_hint: infer_container(&url, None), url, mime_hint: None,
        quality_id: quality_id.to_string(), provider_label,
    })
}

pub fn download_audio(
    resolved: &ResolvedKugouUrl,
    cache_id: &str,
    cancelled: &AtomicBool,
) -> Result<DownloadedAudio, String> {
    let mut stream = None;
    stream_audio(resolved, cache_id, cancelled, |audio| {
        stream = Some(audio);
        Ok(())
    })?;
    let stream = stream.ok_or_else(|| "音频响应未提供可播放数据".to_string())?;
    let bytes = stream
        .cache
        .lock()
        .map_err(|_| "音频缓存状态不可用".to_string())?
        .total_length()
        .unwrap_or_default();

    Ok(DownloadedAudio {
        cache: stream.cache,
        mime_hint: stream.mime_hint,
        container_hint: stream.container_hint,
        bytes,
    })
}

pub fn stream_audio(
    resolved: &ResolvedKugouUrl,
    cache_id: &str,
    cancelled: &AtomicBool,
    on_ready: impl FnOnce(StreamingAudio) -> Result<(), String>,
) -> Result<(), String> {
    if cancelled.load(Ordering::Acquire) {
        return Err(format!("{}播放请求已取消", resolved.provider_label));
    }
    validate_http_url(&resolved.url)?;

    let agent = ureq::AgentBuilder::new()
        .timeout_connect(Duration::from_secs(8))
        .timeout_write(Duration::from_secs(10))
        .timeout_read(Duration::from_secs(20))
        .redirects(0)
        .build();
    let response = get_audio_response(&agent, &resolved.url, cancelled, resolved.provider_label)?;

    let final_url = Url::parse(response.get_url())
        .map_err(|error| format!("音频服务器返回了无效 URL：{error}"))?;
    validate_http_url(&final_url)?;
    validate_redirect(&resolved.url, &final_url)?;

    let expected_length = response
        .header("Content-Length")
        .map(|value| {
            value
                .parse::<u64>()
                .map_err(|_| "音频服务器返回了无效 Content-Length".to_string())
        })
        .transpose()?;
    if let Some(length) = expected_length {
        validate_download_size(0, length)?;
    }

    let mime_hint = response
        .header("Content-Type")
        .map(|value| {
            value
                .split(';')
                .next()
                .unwrap_or(value)
                .trim()
                .to_ascii_lowercase()
        })
        .filter(|value| !value.is_empty())
        .or_else(|| resolved.mime_hint.clone());
    let container_hint = infer_container(&final_url, mime_hint.as_deref())
        .or_else(|| resolved.container_hint.clone());
    let cache = Arc::new(Mutex::new(StreamCache::new(
        cache_id,
        CACHE_MEMORY_BYTES,
        None,
    )));
    if let Some(length) = expected_length {
        cache
            .lock()
            .map_err(|_| "音频缓存状态不可用".to_string())?
            .set_total_length(length);
    }

    let mut reader = response.into_reader();
    let mut buffer = [0u8; DOWNLOAD_CHUNK_BYTES];
    let mut total = 0u64;
    let mut on_ready = Some(on_ready);
    loop {
        if cancelled.load(Ordering::Acquire) {
            return Err(format!("{}播放请求已取消", resolved.provider_label));
        }
        let count = reader
            .read(&mut buffer)
            .map_err(|error| format!("读取{}音频失败：{error}", resolved.provider_label))?;
        if count == 0 {
            break;
        }
        if cancelled.load(Ordering::Acquire) {
            return Err(format!("{}播放请求已取消", resolved.provider_label));
        }
        validate_download_size(total, count as u64)?;
        {
            let mut stream_cache = cache.lock().map_err(|_| "音频缓存状态不可用".to_string())?;
            stream_cache
                .write_chunk(total, &buffer[..count])
                .map_err(|error| format!("写入音频缓存失败：{error}"))?;
        }
        total += count as u64;

        if on_ready.is_some() && (total >= INITIAL_BUFFER_BYTES || expected_length == Some(total)) {
            let notify_ready = on_ready
                .take()
                .ok_or_else(|| format!("{}播放缓冲状态不可用", resolved.provider_label))?;
            notify_ready(StreamingAudio {
                cache: Arc::clone(&cache),
                mime_hint: mime_hint.clone(),
                container_hint: container_hint.clone(),
            })?;
        }
    }
    if total == 0 {
        return Err("音频服务器返回了空文件".to_string());
    }
    if expected_length.is_some_and(|length| length != total) {
        return Err(format!(
            "音频下载长度不完整：Content-Length {}，实际收到 {} 字节",
            expected_length.unwrap_or_default(),
            total
        ));
    }
    cache
        .lock()
        .map_err(|_| "音频缓存状态不可用".to_string())?
        .set_total_length(total);

    if let Some(notify_ready) = on_ready {
        notify_ready(StreamingAudio {
            cache,
            mime_hint,
            container_hint,
        })?;
    }

    Ok(())
}

#[cfg(test)]
fn parse_resolve_response(
    response_json: &str,
    quality_id: &str,
) -> Result<ResolvedKugouUrl, String> {
    parse_remote_resolve_response(response_json, quality_id, "kg", "酷狗")
}

fn parse_remote_resolve_response(
    response_json: &str,
    quality_id: &str,
    source: &str,
    provider_label: &'static str,
) -> Result<ResolvedKugouUrl, String> {
    let parsed: Value = serde_json::from_str(response_json)
        .map_err(|error| format!("{provider_label}播放地址解析响应无效：{error}"))?;
    let normalized = aurora_core::provider::parse_media_info_response(
        source,
        quality_id,
        response_json,
        now_ms(),
    )
    .map_err(|error| format!("{provider_label}播放地址解析失败：{error}"))?;
    let normalized: Value = serde_json::from_str(&normalized)
        .map_err(|error| format!("{provider_label}播放地址解析结果无效：{error}"))?;
    if normalized.get("isSuccess").and_then(Value::as_bool) != Some(true) {
        let reason = normalized
            .get("rejectReason")
            .and_then(Value::as_str)
            .unwrap_or("获取播放地址失败");
        return Err(reason.to_string());
    }
    if normalized
        .get("encryptionInfo")
        .and_then(|value| value.get("isEncrypt"))
        .and_then(Value::as_bool)
        == Some(true)
    {
        return Err(format!(
            "该{provider_label}音源为加密流，当前 Rust 播放器暂不支持"
        ));
    }
    let url_value = normalized
        .get("playUrl")
        .and_then(Value::as_str)
        .filter(|value| !value.trim().is_empty())
        .ok_or_else(|| format!("{provider_label}播放地址为空"))?;
    let url =
        Url::parse(url_value).map_err(|error| format!("{provider_label}播放地址无效：{error}"))?;
    validate_http_url(&url)?;
    if parsed
        .get("ekey")
        .and_then(Value::as_str)
        .is_some_and(|key| !key.is_empty() && key != "null")
    {
        return Err(format!(
            "该{provider_label}音源为加密流，当前 Rust 播放器暂不支持"
        ));
    }

    Ok(ResolvedKugouUrl {
        container_hint: infer_container(&url, None),
        url,
        mime_hint: None,
        quality_id: quality_id.to_string(),
        provider_label,
    })
}

fn validate_http_url(url: &Url) -> Result<(), String> {
    if !matches!(url.scheme(), "http" | "https") || url.host_str().is_none() {
        return Err("音频地址只允许 HTTP 或 HTTPS URL".to_string());
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err("音频地址不能包含内嵌凭据".to_string());
    }
    Ok(())
}

fn validate_redirect(original: &Url, final_url: &Url) -> Result<(), String> {
    validate_http_url(final_url)?;
    if original.scheme() == "https" && final_url.scheme() != "https" {
        return Err("音频服务器将 HTTPS 请求重定向到了不安全的 HTTP 地址".to_string());
    }
    Ok(())
}

fn get_audio_response(
    agent: &Agent,
    initial_url: &Url,
    cancelled: &AtomicBool,
    provider_label: &str,
) -> Result<Response, String> {
    let mut current_url = initial_url.clone();
    for redirect_count in 0..=5 {
        if cancelled.load(Ordering::Acquire) {
            return Err(format!("{provider_label}播放请求已取消"));
        }
        validate_http_url(&current_url)?;
        let response = agent
            .get(current_url.as_str())
            .set("Accept", "audio/*,application/octet-stream;q=0.9,*/*;q=0.5")
            .call()
            .map_err(|error| format!("{provider_label}音频下载请求失败：{error}"))?;
        if cancelled.load(Ordering::Acquire) {
            return Err(format!("{provider_label}播放请求已取消"));
        }
        if !matches!(response.status(), 301 | 302 | 303 | 307 | 308) {
            return Ok(response);
        }
        if redirect_count == 5 {
            return Err("音频服务器重定向次数过多".to_string());
        }
        let location = response
            .header("Location")
            .ok_or_else(|| "音频服务器重定向缺少 Location".to_string())?;
        let next_url = current_url
            .join(location)
            .map_err(|error| format!("音频服务器重定向 URL 无效：{error}"))?;
        validate_redirect(&current_url, &next_url)?;
        current_url = next_url;
    }
    Err("音频服务器重定向次数过多".to_string())
}

fn validate_download_size(current: u64, incoming: u64) -> Result<(), String> {
    if incoming > MAX_AUDIO_BYTES || current.saturating_add(incoming) > MAX_AUDIO_BYTES {
        Err(format!(
            "音频文件超过 {} MiB 限制",
            MAX_AUDIO_BYTES / (1024 * 1024)
        ))
    } else {
        Ok(())
    }
}

fn read_limited(mut reader: impl Read, max_bytes: u64) -> Result<Vec<u8>, String> {
    let mut body = Vec::new();
    reader
        .by_ref()
        .take(max_bytes.saturating_add(1))
        .read_to_end(&mut body)
        .map_err(|error| format!("读取网络响应失败：{error}"))?;
    if body.len() as u64 > max_bytes {
        return Err(format!("网络响应超过 {} 字节限制", max_bytes));
    }
    Ok(body)
}

fn infer_container(url: &Url, mime: Option<&str>) -> Option<String> {
    let extension = Path::new(url.path())
        .extension()
        .and_then(|extension| extension.to_str())
        .map(str::to_ascii_lowercase);
    extension.or_else(|| match mime? {
        "audio/mpeg" | "audio/mp3" => Some("mp3".to_string()),
        "audio/flac" | "audio/x-flac" => Some("flac".to_string()),
        "audio/wav" | "audio/wave" | "audio/x-wav" => Some("wav".to_string()),
        "audio/ogg" | "application/ogg" => Some("ogg".to_string()),
        "audio/mp4" | "audio/x-m4a" => Some("m4a".to_string()),
        "audio/aac" => Some("aac".to_string()),
        _ => None,
    })
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

#[cfg(test)]
mod tests {
    use super::*;
    use aurora_audio::{DspPipelineConfig, NativeAudioSink};
    use serde_json::json;
    use std::io::{Cursor, Read, Write};
    use std::net::TcpListener;
    use std::sync::mpsc;
    use std::thread::{self, JoinHandle};
    use std::time::Instant;

    fn wav_bytes(frames: usize) -> Vec<u8> {
        let sample_rate = 48_000u32;
        let channels = 2u16;
        let bits_per_sample = 16u16;
        let data_len = frames * usize::from(channels) * usize::from(bits_per_sample / 8);
        let mut wav = Vec::with_capacity(44 + data_len);
        wav.extend_from_slice(b"RIFF");
        wav.extend_from_slice(&((36 + data_len) as u32).to_le_bytes());
        wav.extend_from_slice(b"WAVEfmt ");
        wav.extend_from_slice(&16u32.to_le_bytes());
        wav.extend_from_slice(&1u16.to_le_bytes());
        wav.extend_from_slice(&channels.to_le_bytes());
        wav.extend_from_slice(&sample_rate.to_le_bytes());
        wav.extend_from_slice(
            &(sample_rate * u32::from(channels) * u32::from(bits_per_sample / 8)).to_le_bytes(),
        );
        wav.extend_from_slice(&(channels * (bits_per_sample / 8)).to_le_bytes());
        wav.extend_from_slice(&bits_per_sample.to_le_bytes());
        wav.extend_from_slice(b"data");
        wav.extend_from_slice(&(data_len as u32).to_le_bytes());
        wav.resize(44 + data_len, 0x11);
        wav
    }

    fn serve_response(content_type: &str, body: Vec<u8>) -> Url {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let content_type = content_type.to_string();
        thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut request = [0u8; 2048];
            let _ = stream.read(&mut request);
            write!(
                stream,
                "HTTP/1.1 200 OK\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                body.len()
            )
            .unwrap();
            stream.write_all(&body).unwrap();
        });
        Url::parse(&format!("http://{address}/audio.wav")).unwrap()
    }

    fn serve_get_url_response(
        response_body: &'static str,
    ) -> (String, mpsc::Receiver<Vec<u8>>, JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let (request_tx, request_rx) = mpsc::channel();
        let server = thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(2)))
                .unwrap();
            let mut request = Vec::new();
            let mut chunk = [0u8; 1024];
            loop {
                let count = stream.read(&mut chunk).unwrap();
                if count == 0 {
                    break;
                }
                request.extend_from_slice(&chunk[..count]);
                let Some(header_end) = request.windows(4).position(|value| value == b"\r\n\r\n")
                else {
                    continue;
                };
                let header = String::from_utf8_lossy(&request[..header_end]);
                let content_length = header
                    .lines()
                    .find_map(|line| {
                        let (name, value) = line.split_once(':')?;
                        name.eq_ignore_ascii_case("content-length")
                            .then(|| value.trim().parse::<usize>().ok())
                            .flatten()
                    })
                    .unwrap_or_default();
                if request.len() >= header_end + 4 + content_length {
                    let body = request[header_end + 4..header_end + 4 + content_length].to_vec();
                    request_tx.send(body).unwrap();
                    write!(
                        stream,
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        response_body.len(),
                        response_body
                    )
                    .unwrap();
                    return;
                }
            }
            panic!("test request did not contain a complete JSON body");
        });
        (format!("http://{address}/app/getUrl"), request_rx, server)
    }

    fn serve_get_url_redirect(
        location: String,
    ) -> (String, mpsc::Receiver<Vec<u8>>, JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let (request_tx, request_rx) = mpsc::channel();
        let server = thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(2)))
                .unwrap();
            let mut request = Vec::new();
            let mut chunk = [0u8; 1024];
            loop {
                let count = stream.read(&mut chunk).unwrap();
                if count == 0 {
                    break;
                }
                request.extend_from_slice(&chunk[..count]);
                let Some(header_end) = request.windows(4).position(|value| value == b"\r\n\r\n")
                else {
                    continue;
                };
                let header = String::from_utf8_lossy(&request[..header_end]);
                let content_length = header
                    .lines()
                    .find_map(|line| {
                        let (name, value) = line.split_once(':')?;
                        name.eq_ignore_ascii_case("content-length")
                            .then(|| value.trim().parse::<usize>().ok())
                            .flatten()
                    })
                    .unwrap_or_default();
                if request.len() >= header_end + 4 + content_length {
                    let body = request[header_end + 4..header_end + 4 + content_length].to_vec();
                    request_tx.send(body).unwrap();
                    write!(
                        stream,
                        "HTTP/1.1 307 Temporary Redirect\r\nLocation: {location}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                    )
                    .unwrap();
                    return;
                }
            }
            panic!("test request did not contain a complete JSON body");
        });
        (format!("http://{address}/app/getUrl"), request_rx, server)
    }

    #[test]
    fn parses_successful_unencrypted_http_and_https_urls() {
        for url in [
            "https://cdn.example/song.flac",
            "http://cdn.example/song.mp3",
        ] {
            let body = json!({ "code": 200, "url": url, "_cacheTTL": 600 }).to_string();
            let parsed = parse_resolve_response(&body, "flac").unwrap();
            assert_eq!(parsed.url.as_str(), url);
            assert_eq!(parsed.quality_id, "flac");
        }
    }

    #[test]
    fn m95_custom_http_sends_public_fields_and_parses_actual_response() {
        for (source, platform) in [("kg","kugou"),("kw","kuwo"),("qq","qq"),("wy","wyy")] {
            let (endpoint, requests, server) = serve_get_url_response(
                r#"{"code":200,"url":"https://example.com/fixture.mp3"}"#,
            );
            let agent = ureq::AgentBuilder::new().redirects(0).timeout(Duration::from_secs(2)).build();
            let result = post_custom_http(&agent,&endpoint,source,"123","128k","测试平台").unwrap();
            let body: Value=serde_json::from_slice(&requests.recv_timeout(Duration::from_secs(2)).unwrap()).unwrap();
            assert_eq!(body,json!({"platform":platform,"musicId":"123","quality":"128k"}));
            assert!(body.get("authst").is_none());
            assert_eq!(result.url.as_str(),"https://example.com/fixture.mp3");
            server.join().unwrap();
        }
    }

    #[test]
    fn m95_custom_http_refuses_redirect_and_untrusted_endpoint() {
        assert!(resolve_custom_http_url("http://example.com/resolve","kw","123","128k","酷我").is_err());
        assert!(resolve_custom_http_url("https://name:password@example.com","kw","123","128k","酷我").is_err());
        let (endpoint, requests, server)=serve_get_url_redirect("http://127.0.0.1:1/never-follow".into());
        let agent=ureq::AgentBuilder::new().redirects(0).timeout(Duration::from_secs(2)).build();
        let error=post_custom_http(&agent,&endpoint,"kw","123","128k","酷我").unwrap_err();
        assert!(error.contains("307"));
        requests.recv_timeout(Duration::from_secs(2)).unwrap(); server.join().unwrap();
    }

    #[test]
    fn m95_custom_http_failure_and_encryption_are_not_silently_accepted() {
        for response in [r#"{"code":500,"msg":"fixture failure"}"#,
            r#"{"code":200,"url":"file:///private.mp3"}"#,
            r#"{"code":200,"url":"https://example.com/audio","ekey":"encrypted"}"#] {
            let (endpoint, requests, server)=serve_get_url_response(response);
            let agent=ureq::AgentBuilder::new().redirects(0).timeout(Duration::from_secs(2)).build();
            assert!(post_custom_http(&agent,&endpoint,"kw","123","128k","酷我").is_err());
            requests.recv_timeout(Duration::from_secs(2)).unwrap(); server.join().unwrap();
        }
    }

    #[test]
    fn rejects_empty_hash_and_quality_before_network_access() {
        assert!(resolve_kugou_url("", "flac").is_err());
        assert!(resolve_kugou_url("ABCD", " ").is_err());
        assert!(resolve_kuwo_url("", "flac", "").is_err());
        assert!(resolve_kuwo_url("12x", "flac", "").is_err());
        assert!(resolve_kuwo_url("123", " ", "").is_err());
    }

    #[test]
    fn kuwo_resolver_uses_the_shared_authst_size_limit() {
        let too_long = "x".repeat(crate::credential_store::MAX_CREDENTIAL_BYTES + 1);
        let error =
            resolve_kuwo_url_at_endpoint("not a URL", "123", "flac", &too_long).unwrap_err();
        assert!(error.contains("凭证长度超出限制"));

        let max_length = "x".repeat(crate::credential_store::MAX_CREDENTIAL_BYTES);
        let error =
            resolve_kuwo_url_at_endpoint("not a URL", "123", "flac", &max_length).unwrap_err();
        assert!(!error.contains("凭证长度超出限制"));
    }

    #[test]
    fn wy_resolver_rejects_invalid_ids_and_oversized_authst() {
        assert!(resolve_wy_url("", "flac", "").is_err());
        assert!(resolve_wy_url("509781655x", "flac", "").is_err());
        assert!(resolve_wy_url("50978165 5", "flac", "").is_err());
        assert!(resolve_wy_url("509781655", " ", "").is_err());

        let too_long = "x".repeat(crate::credential_store::MAX_CREDENTIAL_BYTES + 1);
        let error =
            resolve_wy_url_at_endpoint("not a URL", "509781655", "flac", &too_long).unwrap_err();
        assert!(error.contains("凭证长度超出限制"));

        let max_length = "x".repeat(crate::credential_store::MAX_CREDENTIAL_BYTES);
        let error =
            resolve_wy_url_at_endpoint("not a URL", "509781655", "flac", &max_length).unwrap_err();
        assert!(!error.contains("凭证长度超出限制"));
    }

    #[test]
    fn wy_resolver_sends_platform_id_quality_and_authst_without_logging_them() {
        let (endpoint, request_rx, server) =
            serve_get_url_response(r#"{"code":200,"url":"https://cdn.example/wy.flac"}"#);
        let resolved =
            resolve_wy_url_at_endpoint(&endpoint, "509781655", "flac", "test-authst-secret")
                .unwrap();
        assert_eq!(resolved.url.as_str(), "https://cdn.example/wy.flac");
        assert_eq!(resolved.quality_id, "flac");
        assert_eq!(resolved.provider_label, "网易云");

        let request: Value = serde_json::from_slice(&request_rx.recv().unwrap()).unwrap();
        assert_eq!(request["platform"], "wyy");
        assert_eq!(request["musicId"], "509781655");
        assert_eq!(request["quality"], "flac");
        assert_eq!(request["authst"], "test-authst-secret");
        server.join().unwrap();
    }

    #[test]
    fn qq_resolver_accepts_alphanumeric_mids_and_rejects_malformed_ones() {
        assert!(resolve_qq_url("", "flac", "").is_err());
        assert!(resolve_qq_url("   ", "flac", "").is_err());
        assert!(resolve_qq_url("0039MnY", "flac", "").is_err());
        assert!(resolve_qq_url(&"a".repeat(33), "flac", "").is_err());
        assert!(resolve_qq_url("0039MnYb0qxYhV-", "flac", "").is_err());
        assert!(resolve_qq_url("0039MnYb0qxYhV/", "flac", "").is_err());
        assert!(resolve_qq_url("0039MnYb0qxYh曲", "flac", "").is_err());
        assert!(resolve_qq_url("0039MnYb0qxYhV", " ", "").is_err());

        // 纯数字 mid 在 QQ 上同样合法，不能被字母数字校验误杀；用不可达端点避免测试触网。
        for mid in [
            "0039MnYb0qxYhV",
            "12345678",
            "abcdef1234567890",
            " 0039MnYb0qxYhV ",
        ] {
            let error = resolve_qq_url_at_endpoint("not a URL", mid, "flac", "").unwrap_err();
            assert!(!error.contains("ID 无效"));
            assert!(!error.contains("音质档不能为空"));
        }
    }

    #[test]
    fn qq_resolver_uses_the_shared_authst_size_limit() {
        let too_long = "x".repeat(crate::credential_store::MAX_CREDENTIAL_BYTES + 1);
        let error = resolve_qq_url_at_endpoint("not a URL", "0039MnYb0qxYhV", "flac", &too_long)
            .unwrap_err();
        assert!(error.contains("凭证长度超出限制"));

        let max_length = "x".repeat(crate::credential_store::MAX_CREDENTIAL_BYTES);
        let error = resolve_qq_url_at_endpoint("not a URL", "0039MnYb0qxYhV", "flac", &max_length)
            .unwrap_err();
        assert!(!error.contains("凭证长度超出限制"));
    }

    #[test]
    fn qq_resolver_sends_platform_id_quality_and_authst_without_logging_them() {
        let (endpoint, request_rx, server) =
            serve_get_url_response(r#"{"code":200,"url":"https://cdn.example/qq.flac"}"#);
        let resolved =
            resolve_qq_url_at_endpoint(&endpoint, "0039MnYb0qxYhV", "flac", "test-authst-secret")
                .unwrap();
        assert_eq!(resolved.url.as_str(), "https://cdn.example/qq.flac");
        assert_eq!(resolved.quality_id, "flac");
        assert_eq!(resolved.provider_label, "QQ音乐");

        let request: Value = serde_json::from_slice(&request_rx.recv().unwrap()).unwrap();
        assert_eq!(request["platform"], "qq");
        assert_eq!(request["musicId"], "0039MnYb0qxYhV");
        assert_eq!(request["quality"], "flac");
        assert_eq!(request["authst"], "test-authst-secret");
        server.join().unwrap();
    }

    #[test]
    fn qq_backend_errors_do_not_echo_authst() {
        let secret = "private-authst-value";
        let (endpoint, request_rx, server) = serve_get_url_response(
            r#"{"code":403,"message":"卡密验证失败: private-authst-value"}"#,
        );
        let error =
            resolve_qq_url_at_endpoint(&endpoint, "0039MnYb0qxYhV", "flac", secret).unwrap_err();
        assert!(error.contains("卡密验证失败"));
        assert!(!error.contains(secret));
        assert!(error.contains("[已隐藏]"));
        let request: Value = serde_json::from_slice(&request_rx.recv().unwrap()).unwrap();
        assert_eq!(request["platform"], "qq");
        assert_eq!(request["authst"], secret);
        server.join().unwrap();
    }

    #[test]
    fn kuwo_resolver_sends_platform_id_quality_and_authst_without_logging_them() {
        let (endpoint, request_rx, server) =
            serve_get_url_response(r#"{"code":200,"url":"https://cdn.example/kw.flac"}"#);
        let resolved =
            resolve_kuwo_url_at_endpoint(&endpoint, "123456", "flac", "test-authst-secret")
                .unwrap();
        assert_eq!(resolved.url.as_str(), "https://cdn.example/kw.flac");
        assert_eq!(resolved.quality_id, "flac");
        assert_eq!(resolved.provider_label, "酷我");

        let request: Value = serde_json::from_slice(&request_rx.recv().unwrap()).unwrap();
        assert_eq!(request["platform"], "kuwo");
        assert_eq!(request["musicId"], "123456");
        assert_eq!(request["quality"], "flac");
        assert_eq!(request["authst"], "test-authst-secret");
        server.join().unwrap();
    }

    #[test]
    fn kuwo_resolver_rejects_ekey_and_unsafe_urls() {
        for url in ["https://cdn.example/kw.flac", "http://cdn.example/kw.mp3"] {
            let response = json!({ "code": 200, "url": url }).to_string();
            let resolved = parse_remote_resolve_response(&response, "flac", "kw", "酷我")
                .expect("plain HTTP and HTTPS media URLs are supported");
            assert_eq!(resolved.url.as_str(), url);
            assert_eq!(resolved.provider_label, "酷我");
        }

        let encrypted =
            r#"{"code":200,"url":"https://cdn.example/kw.flac","ekey":"unverified-format"}"#;
        assert!(
            parse_remote_resolve_response(encrypted, "flac", "kw", "酷我")
                .unwrap_err()
                .contains("加密流")
        );

        let unsafe_url = r#"{"code":200,"url":"file:///C:/music.flac"}"#;
        assert!(parse_remote_resolve_response(unsafe_url, "flac", "kw", "酷我").is_err());

        let empty_url = r#"{"code":200,"url":""}"#;
        assert!(parse_remote_resolve_response(empty_url, "flac", "kw", "酷我").is_err());

        let rejected = r#"{"code":403,"message":"授权失败"}"#;
        assert!(parse_remote_resolve_response(rejected, "flac", "kw", "酷我").is_err());
    }

    #[test]
    fn kuwo_backend_errors_do_not_echo_authst() {
        let secret = "private-authst-value";
        let (endpoint, request_rx, server) =
            serve_get_url_response(r#"{"code":403,"message":"rejected private-authst-value"}"#);
        let error = resolve_kuwo_url_at_endpoint(&endpoint, "123456", "flac", secret).unwrap_err();
        assert!(!error.contains(secret));
        assert!(error.contains("[已隐藏]"));
        let request: Value = serde_json::from_slice(&request_rx.recv().unwrap()).unwrap();
        assert_eq!(request["authst"], secret);
        server.join().unwrap();
    }

    #[test]
    fn kuwo_resolver_does_not_forward_authst_across_redirects() {
        let redirect_listener = TcpListener::bind("127.0.0.1:0").unwrap();
        redirect_listener.set_nonblocking(true).unwrap();
        let redirect_address = redirect_listener.local_addr().unwrap();
        let (endpoint, request_rx, server) =
            serve_get_url_redirect(format!("http://{redirect_address}/capture"));

        let secret = "redirect-authst-secret";
        let error = resolve_kuwo_url_at_endpoint(&endpoint, "123456", "flac", secret).unwrap_err();
        assert!(!error.is_empty());
        assert!(!error.contains(secret));
        let request: Value = serde_json::from_slice(&request_rx.recv().unwrap()).unwrap();
        assert_eq!(request["authst"], secret);
        server.join().unwrap();

        assert!(matches!(
            redirect_listener.accept(),
            Err(error) if error.kind() == std::io::ErrorKind::WouldBlock
        ));
    }

    #[test]
    fn rejects_failed_or_empty_resolver_results() {
        let failed = r#"{"code":404,"message":"copyright restricted"}"#;
        assert!(parse_resolve_response(failed, "320k")
            .unwrap_err()
            .contains("copyright restricted"));

        let empty = r#"{"code":200,"url":""}"#;
        assert!(parse_resolve_response(empty, "320k").is_err());
    }

    #[test]
    fn rejects_unsafe_url_schemes_and_encrypted_streams() {
        let unsafe_url = r#"{"code":200,"url":"file:///C:/music.mp3"}"#;
        assert!(parse_resolve_response(unsafe_url, "320k").is_err());

        let encrypted = r#"{"code":200,"url":"https://cdn.example/song.flac","ekey":"secret"}"#;
        assert!(parse_resolve_response(encrypted, "flac")
            .unwrap_err()
            .contains("加密流"));
    }

    #[test]
    fn https_redirect_cannot_downgrade_to_http() {
        let original = Url::parse("https://cdn.example/audio.flac").unwrap();
        let downgraded = Url::parse("http://cdn.example/audio.flac").unwrap();
        let same_scheme = Url::parse("https://cdn.example/redirected.flac").unwrap();
        assert!(validate_redirect(&original, &downgraded).is_err());
        assert!(validate_redirect(&original, &same_scheme).is_ok());
    }

    #[test]
    fn rejects_downloads_that_exceed_the_cap_without_overflow() {
        assert!(validate_download_size(MAX_AUDIO_BYTES - 1, 1).is_ok());
        assert!(validate_download_size(MAX_AUDIO_BYTES, 1).is_err());
        assert!(validate_download_size(u64::MAX, 1).is_err());
    }

    #[test]
    fn downloads_into_a_complete_seekable_stream_cache() {
        let body = (0..=255).cycle().take(96 * 1024).collect::<Vec<_>>();
        let url = serve_response("audio/wav", body.clone());
        let resolved = ResolvedKugouUrl {
            url,
            mime_hint: None,
            container_hint: None,
            quality_id: "320k".to_string(),
            provider_label: "酷狗",
        };

        let downloaded = download_audio(&resolved, "test-download", &AtomicBool::new(false))
            .expect("local audio response should be cached");
        assert_eq!(downloaded.bytes, body.len() as u64);
        assert_eq!(downloaded.mime_hint.as_deref(), Some("audio/wav"));
        assert_eq!(downloaded.container_hint.as_deref(), Some("wav"));
        let cached = downloaded
            .cache
            .lock()
            .unwrap()
            .read_at(0, body.len())
            .unwrap()
            .expect("cache contains the complete response");
        assert_eq!(cached, body);
    }

    #[test]
    fn unknown_content_length_is_committed_only_after_clean_eof() {
        let body = (0..=255).cycle().take(96 * 1024).collect::<Vec<_>>();
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let server_body = body.clone();
        thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut request = [0u8; 2048];
            let _ = stream.read(&mut request);
            write!(
                stream,
                "HTTP/1.1 200 OK\r\nContent-Type: audio/wav\r\nConnection: close\r\n\r\n"
            )
            .unwrap();
            stream.write_all(&server_body).unwrap();
        });
        let resolved = ResolvedKugouUrl {
            url: Url::parse(&format!("http://{address}/unknown-length.wav")).unwrap(),
            mime_hint: None,
            container_hint: None,
            quality_id: "320k".to_string(),
            provider_label: "酷狗",
        };

        let downloaded = download_audio(&resolved, "test-unknown-length", &AtomicBool::new(false))
            .expect("close-delimited body should complete cleanly");
        assert_eq!(downloaded.bytes, body.len() as u64);
        let cache = downloaded.cache.lock().unwrap();
        assert_eq!(cache.total_length(), Some(body.len() as u64));
        assert_eq!(cache.stats().total_cached_bytes, body.len() as u64);
    }

    #[test]
    fn truncated_known_length_fails_instead_of_leaving_a_live_underflow() {
        let body = wav_bytes(48_000);
        let expected_len = body.len() as u64;
        let initial_len = INITIAL_BUFFER_BYTES as usize;
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let server_body = body[..initial_len].to_vec();
        thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut request = [0u8; 2048];
            let _ = stream.read(&mut request);
            write!(
                stream,
                "HTTP/1.1 200 OK\r\nContent-Type: audio/wav\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                expected_len
            )
            .unwrap();
            stream.write_all(&server_body).unwrap();
        });
        let resolved = ResolvedKugouUrl {
            url: Url::parse(&format!("http://{address}/truncated.wav")).unwrap(),
            mime_hint: None,
            container_hint: None,
            quality_id: "320k".to_string(),
            provider_label: "酷狗",
        };
        let mut ready = None;
        let error = stream_audio(
            &resolved,
            "test-truncated-stream",
            &AtomicBool::new(false),
            |audio| {
                ready = Some(audio);
                Ok(())
            },
        )
        .expect_err("truncated body must report a terminal failure");
        assert!(error.contains("音频") || error.contains("读取"));
        let cache = ready.expect("initial buffer should be available before the truncation");
        let cache = cache.cache.lock().unwrap();
        assert_eq!(cache.total_length(), Some(expected_len));
        assert!(cache.stats().total_cached_bytes < expected_len);
    }

    #[test]
    fn sink_decodes_audio_before_the_http_response_finishes() {
        let body = wav_bytes(48_000);
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let initial_len = INITIAL_BUFFER_BYTES as usize;
        assert!(body.len() > initial_len);
        let (release_tail_tx, release_tail_rx) = mpsc::channel();
        let (tail_waiting_tx, tail_waiting_rx) = mpsc::channel();
        let server = thread::spawn(move || {
            let (mut socket, _) = listener.accept().unwrap();
            let mut request = [0u8; 2048];
            let _ = socket.read(&mut request);
            write!(
                socket,
                "HTTP/1.1 200 OK\r\nContent-Type: audio/wav\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                body.len()
            )
            .unwrap();
            socket.write_all(&body[..initial_len]).unwrap();
            socket.flush().unwrap();
            tail_waiting_tx.send(()).unwrap();
            release_tail_rx
                .recv_timeout(Duration::from_secs(5))
                .unwrap();
            socket.write_all(&body[initial_len..]).unwrap();
        });

        let resolved = ResolvedKugouUrl {
            url: Url::parse(&format!("http://{address}/progressive.wav")).unwrap(),
            mime_hint: None,
            container_hint: None,
            quality_id: "320k".to_string(),
            provider_label: "酷狗",
        };
        let cancelled = Arc::new(AtomicBool::new(false));
        let worker_cancelled = Arc::clone(&cancelled);
        let (ready_tx, ready_rx) = mpsc::channel();
        let producer = thread::spawn(move || {
            stream_audio(&resolved, "test-progressive", &worker_cancelled, |audio| {
                ready_tx.send(audio).map_err(|error| error.to_string())
            })
        });

        let audio = ready_rx
            .recv_timeout(Duration::from_secs(3))
            .expect("initial buffer should be published before the tail is released");
        tail_waiting_rx
            .recv_timeout(Duration::from_secs(1))
            .expect("fixture server must be holding the response tail");
        let sink = NativeAudioSink::new(
            "test-progressive-sink",
            audio.cache,
            audio.container_hint,
            audio.mime_hint,
            Some(DspPipelineConfig::default()),
            true,
        );
        sink.play().unwrap();

        let start = Instant::now();
        while sink.snapshot().queued_frames == 0 && start.elapsed() < Duration::from_secs(3) {
            thread::sleep(Duration::from_millis(10));
        }
        assert!(
            sink.snapshot().queued_frames > 0,
            "virtual sink should receive PCM while the server still holds the tail"
        );

        release_tail_tx.send(()).unwrap();
        producer
            .join()
            .unwrap()
            .expect("remaining body should finish");
        server.join().unwrap();
    }

    #[test]
    fn follows_valid_redirects_manually_with_automatic_redirects_disabled() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        thread::spawn(move || {
            let (mut first, _) = listener.accept().unwrap();
            let mut request = [0u8; 2048];
            let _ = first.read(&mut request);
            write!(
                first,
                "HTTP/1.1 302 Found\r\nLocation: /final.wav\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            )
            .unwrap();

            let (mut second, _) = listener.accept().unwrap();
            let mut request = [0u8; 2048];
            let _ = second.read(&mut request);
            let body = b"data";
            write!(
                second,
                "HTTP/1.1 200 OK\r\nContent-Type: audio/wav\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                body.len()
            )
            .unwrap();
            second.write_all(body).unwrap();
        });
        let agent = ureq::AgentBuilder::new().redirects(0).build();
        let initial = Url::parse(&format!("http://{address}/initial.wav")).unwrap();
        let response =
            get_audio_response(&agent, &initial, &AtomicBool::new(false), "酷狗").unwrap();
        assert_eq!(response.status(), 200);
        assert!(response.get_url().ends_with("/final.wav"));
    }

    #[test]
    fn rejects_oversized_content_length_before_reading_audio() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut request = [0u8; 2048];
            let _ = stream.read(&mut request);
            write!(
                stream,
                "HTTP/1.1 200 OK\r\nContent-Type: audio/mpeg\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                MAX_AUDIO_BYTES + 1
            )
            .unwrap();
        });
        let resolved = ResolvedKugouUrl {
            url: Url::parse(&format!("http://{address}/oversized.mp3")).unwrap(),
            mime_hint: None,
            container_hint: None,
            quality_id: "128k".to_string(),
            provider_label: "酷狗",
        };
        let error = match download_audio(&resolved, "test-oversized", &AtomicBool::new(false)) {
            Ok(_) => panic!("oversized content length must fail before downloading"),
            Err(error) => error,
        };
        assert!(error.contains("超过"));
    }

    #[test]
    fn bounded_reader_rejects_oversized_resolver_body() {
        let bytes = vec![b'x'; 5];
        assert!(read_limited(Cursor::new(bytes), 4).is_err());
        assert_eq!(read_limited(Cursor::new(b"ok"), 2).unwrap(), b"ok");
    }

    #[test]
    fn cancellation_prevents_network_download() {
        let url = ResolvedKugouUrl {
            url: Url::parse("https://cdn.example/song.mp3").unwrap(),
            mime_hint: None,
            container_hint: Some("mp3".to_string()),
            quality_id: "320k".to_string(),
            provider_label: "酷狗",
        };
        let cancelled = AtomicBool::new(true);
        assert!(matches!(
            download_audio(&url, "cancelled", &cancelled),
            Err(error) if error.contains("取消")
        ));
    }
}
