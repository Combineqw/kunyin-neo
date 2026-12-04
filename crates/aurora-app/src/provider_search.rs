//! Online provider search clients for the native Rust app.

use std::{io::Read, time::Duration};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use ureq::Agent;
use url::form_urlencoded;

const KG_SEARCH_ENDPOINT: &str = "http://songsearch.kugou.com/song_search_v2";
const KW_SEARCH_ENDPOINT: &str = "http://search.kuwo.cn/r.s";
const MAX_PAGE_SIZE: usize = 100;
const MAX_RESPONSE_BYTES: usize = 2 * 1024 * 1024;
const KW_UID: &str = "794762570";
const KW_VERSION: &str = "kwplayer_ar_9.2.2.1";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KgSearchResult {
    pub id: String,
    pub hash: String,
    pub title: String,
    pub artist: String,
    pub album: String,
    pub duration_ms: u64,
    pub quality: String,
    pub quality_ids: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KgSearchResponse {
    pub results: Vec<KgSearchResult>,
    pub page: usize,
    pub size: usize,
    pub total: usize,
    pub has_next: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KwSearchResult {
    pub id: String,
    pub title: String,
    pub artist: String,
    pub album: String,
    pub duration_ms: u64,
    pub quality: String,
    pub quality_ids: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KwSearchResponse {
    pub results: Vec<KwSearchResult>,
    pub page: usize,
    pub size: usize,
    pub total: usize,
    pub has_next: bool,
}

pub fn search_kg(keyword: &str, page: usize, size: usize) -> Result<KgSearchResponse, String> {
    if size == 0 || size > MAX_PAGE_SIZE {
        return Err(format!("酷狗搜索页大小必须介于 1 和 {MAX_PAGE_SIZE} 之间"));
    }
    if keyword.trim().is_empty() {
        return Ok(KgSearchResponse {
            results: Vec::new(),
            page,
            size,
            total: 0,
            has_next: false,
        });
    }

    let agent = ureq::AgentBuilder::new()
        .timeout_connect(Duration::from_secs(5))
        .timeout_read(Duration::from_secs(15))
        .timeout_write(Duration::from_secs(5))
        .build();
    search_kg_with_agent(&agent, KG_SEARCH_ENDPOINT, keyword, page, size)
}

pub fn search_kw(keyword: &str, page: usize, size: usize) -> Result<KwSearchResponse, String> {
    if size == 0 || size > MAX_PAGE_SIZE {
        return Err(format!("酷我搜索页大小必须介于 1 和 {MAX_PAGE_SIZE} 之间"));
    }
    if keyword.trim().is_empty() {
        return Ok(KwSearchResponse {
            results: Vec::new(),
            page,
            size,
            total: 0,
            has_next: false,
        });
    }

    let agent = ureq::AgentBuilder::new()
        .timeout_connect(Duration::from_secs(5))
        .timeout_read(Duration::from_secs(15))
        .timeout_write(Duration::from_secs(5))
        .build();
    search_kw_with_agent(&agent, KW_SEARCH_ENDPOINT, keyword, page, size)
}

fn search_kg_with_agent(
    agent: &Agent,
    endpoint: &str,
    keyword: &str,
    page: usize,
    size: usize,
) -> Result<KgSearchResponse, String> {
    let url = kg_search_url(endpoint, keyword, page, size);
    let response = agent.get(&url).call().map_err(|error| match error {
        ureq::Error::Status(status, _) => format!("酷狗搜索返回 HTTP {status}"),
        other => format!("酷狗搜索请求失败：{other}"),
    })?;
    let body = read_bounded_text(response.into_reader())?;
    let json: Value =
        serde_json::from_str(&body).map_err(|error| format!("酷狗搜索响应 JSON 无效：{error}"))?;
    parse_kg_search_response(&json, page, size)
}

fn search_kw_with_agent(
    agent: &Agent,
    endpoint: &str,
    keyword: &str,
    page: usize,
    size: usize,
) -> Result<KwSearchResponse, String> {
    let url = kw_search_url(endpoint, keyword, page, size);
    let headers = aurora_core::network::build_network_headers("kw", &url, None, None);
    let mut request = agent.get(&url);
    for (name, value) in headers.headers {
        request = request.set(&name, &value);
    }
    let response = request.call().map_err(|error| match error {
        ureq::Error::Status(status, _) => format!("酷我搜索返回 HTTP {status}"),
        other => format!("酷我搜索请求失败：{other}"),
    })?;
    let body = read_bounded_text_for(response.into_reader(), "酷我")?;
    let json: Value =
        serde_json::from_str(&body).map_err(|error| format!("酷我搜索响应 JSON 无效：{error}"))?;
    parse_kw_search_response(&json, page, size)
}

fn read_bounded_text(reader: impl Read) -> Result<String, String> {
    read_bounded_text_for(reader, "酷狗")
}

fn read_bounded_text_for(reader: impl Read, provider: &str) -> Result<String, String> {
    let mut bytes = Vec::new();
    reader
        .take((MAX_RESPONSE_BYTES + 1) as u64)
        .read_to_end(&mut bytes)
        .map_err(|error| format!("读取{provider}搜索响应失败：{error}"))?;
    if bytes.len() > MAX_RESPONSE_BYTES {
        return Err(format!("{provider}搜索响应超过 {MAX_RESPONSE_BYTES} 字节"));
    }
    String::from_utf8(bytes).map_err(|error| format!("{provider}搜索响应不是有效文本：{error}"))
}

fn kg_search_url(endpoint: &str, keyword: &str, page: usize, size: usize) -> String {
    let query = form_urlencoded::Serializer::new(String::new())
        .append_pair("platform", "AndroidFilter")
        .append_pair("iscorrection", "1")
        .append_pair("keyword", keyword)
        .append_pair("hifiquality", "0")
        .append_pair("pagesize", &size.to_string())
        .append_pair("PrivilegeFilter", "0")
        .append_pair("page", &page.saturating_add(1).to_string())
        .finish();
    format!("{endpoint}?{query}")
}

fn kw_search_url(endpoint: &str, keyword: &str, page: usize, size: usize) -> String {
    let query = form_urlencoded::Serializer::new(String::new())
        .append_pair("client", "kt")
        .append_pair("all", keyword)
        .append_pair("pn", &page.to_string())
        .append_pair("rn", &size.to_string())
        .append_pair("uid", KW_UID)
        .append_pair("ver", KW_VERSION)
        .append_pair("vipver", "1")
        .append_pair("show_copyright_off", "1")
        .append_pair("newver", "1")
        .append_pair("ft", "music")
        .append_pair("cluster", "0")
        .append_pair("strategy", "2012")
        .append_pair("encoding", "utf8")
        .append_pair("rformat", "json")
        .append_pair("vermerge", "1")
        .append_pair("mobi", "1")
        .append_pair("issubtitle", "1")
        .finish();
    format!("{endpoint}?{query}")
}

fn parse_kg_search_response(
    value: &Value,
    page: usize,
    size: usize,
) -> Result<KgSearchResponse, String> {
    let data = value
        .get("data")
        .and_then(Value::as_object)
        .ok_or_else(|| "酷狗搜索响应缺少 data 对象".to_string())?;
    let lists = match data.get("lists") {
        Some(Value::Array(lists)) => lists,
        None => {
            return Ok(KgSearchResponse {
                results: Vec::new(),
                page,
                size,
                total: total_count(data.get("total")),
                has_next: false,
            })
        }
        Some(_) => return Err("酷狗搜索响应 data.lists 不是数组".to_string()),
    };

    let results = lists
        .iter()
        .filter_map(aurora_core::provider::parse_kg_track)
        .map(|track| KgSearchResult {
            id: track
                .get("audioId")
                .and_then(Value::as_str)
                .filter(|id| !id.is_empty())
                .map(str::to_string)
                .or_else(|| track.get("id").map(Value::to_string))
                .unwrap_or_default(),
            hash: text_field(&track, "hash"),
            title: text_field(&track, "title"),
            artist: text_field(&track, "artist"),
            album: text_field(&track, "album"),
            duration_ms: duration_field(&track),
            quality: quality_label(&track),
            quality_ids: quality_ids(&track),
        })
        .collect();
    let total = total_count(data.get("total"));
    let has_next = page.saturating_add(1).saturating_mul(size) < total;

    Ok(KgSearchResponse {
        results,
        page,
        size,
        total,
        has_next,
    })
}

fn parse_kw_search_response(
    value: &Value,
    page: usize,
    size: usize,
) -> Result<KwSearchResponse, String> {
    let response = value
        .as_object()
        .ok_or_else(|| "酷我搜索响应不是对象".to_string())?;
    let total = total_count(response.get("TOTAL"));
    let shown = total_count(response.get("SHOW"));
    if total > 0 && shown == 0 {
        return Err("酷我搜索结果暂不可用，请稍后重试".to_string());
    }

    let songs = match response.get("abslist") {
        Some(Value::Array(songs)) => songs.as_slice(),
        None if total == 0 => &[],
        None => return Err("酷我搜索响应缺少 abslist 数组".to_string()),
        Some(_) => return Err("酷我搜索响应 abslist 不是数组".to_string()),
    };
    let results = songs
        .iter()
        .filter_map(aurora_core::provider::parse_kw_track)
        .filter_map(|track| {
            let id = track.get("id")?.to_string();
            let qualities = track.get("qualities")?.as_object()?;
            let quality_ids = ["master", "atmos_plus", "atmos", "hires", "flac", "320k", "128k"]
                .into_iter()
                .filter(|key| qualities.contains_key(*key))
                .map(str::to_string)
                .collect::<Vec<_>>();
            let quality = quality_ids
                .first()
                .and_then(|key| qualities.get(key))
                .and_then(|item| item.get("name"))
                .and_then(Value::as_str)
                .unwrap_or("未知音质")
                .to_string();
            Some(KwSearchResult {
                id,
                title: text_field(&track, "title"),
                artist: text_field(&track, "artist"),
                album: text_field(&track, "album"),
                duration_ms: duration_field(&track),
                quality,
                quality_ids,
            })
        })
        .collect();
    let has_next = page.saturating_add(1).saturating_mul(size) < total;

    Ok(KwSearchResponse {
        results,
        page,
        size,
        total,
        has_next,
    })
}

fn total_count(value: Option<&Value>) -> usize {
    value
        .and_then(Value::as_u64)
        .or_else(|| {
            value
                .and_then(Value::as_str)
                .and_then(|text| text.parse().ok())
        })
        .and_then(|total| usize::try_from(total).ok())
        .unwrap_or(0)
}

fn text_field(value: &Value, key: &str) -> String {
    value
        .get(key)
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string()
}

fn duration_field(value: &Value) -> u64 {
    value
        .get("duration")
        .and_then(Value::as_u64)
        .or_else(|| {
            value
                .get("duration")
                .and_then(Value::as_f64)
                .filter(|duration| duration.is_finite() && *duration >= 0.0)
                .map(|duration| duration.round() as u64)
        })
        .unwrap_or(0)
}

fn quality_label(value: &Value) -> String {
    let qualities = value.get("qualities");
    [
        ("hires", "Hi-Res"),
        ("flac", "FLAC"),
        ("320k", "320K"),
        ("128k", "128K"),
    ]
    .into_iter()
    .find(|(key, _)| {
        qualities
            .and_then(|qualities| qualities.get(*key))
            .is_some()
    })
    .map(|(_, label)| label.to_string())
    .unwrap_or_else(|| "未知音质".to_string())
}

fn quality_ids(value: &Value) -> Vec<String> {
    let qualities = value.get("qualities");
    ["hires", "flac", "320k", "128k"]
        .into_iter()
        .filter(|key| qualities.and_then(|items| items.get(*key)).is_some())
        .map(str::to_string)
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader, Cursor, Write};
    use std::net::TcpListener;
    use std::thread;

    fn track_json() -> Value {
        serde_json::json!({
            "FileHash": "F1234567890ABCDEF",
            "FileSize": 3145728,
            "HQFileHash": "H1234567890ABCDEF",
            "HQFileSize": 8388608,
            "SongName": "七里香",
            "Suffix": " (Live)",
            "SingerName": "周杰伦",
            "AlbumName": "七里香",
            "AlbumID": 1001,
            "Duration": 299,
            "MixSongID": "10001"
        })
    }

    fn kw_track_json() -> Value {
        serde_json::json!({
            "MUSICRID": "MUSIC_12345",
            "N_MINFO": "level:p,bitrate:320,format:mp3,size:8.5MB;level:ff,bitrate:2000,format:flac,size:28.5MB",
            "SONGNAME": "七里香",
            "ARTIST": "周杰伦",
            "ALBUM": "七里香",
            "DURATION": "299",
            "allartistid": "336"
        })
    }

    #[test]
    fn search_url_matches_kg_contract_and_encodes_keyword() {
        let url = kg_search_url(KG_SEARCH_ENDPOINT, "周杰伦 晴天&live", 2, 20);
        let parsed = url::Url::parse(&url).expect("valid KG search URL");
        let query = parsed.query_pairs().collect::<Vec<_>>();
        assert_eq!(parsed.host_str(), Some("songsearch.kugou.com"));
        assert_eq!(query[0], ("platform".into(), "AndroidFilter".into()));
        assert_eq!(query[1], ("iscorrection".into(), "1".into()));
        assert_eq!(query[2], ("keyword".into(), "周杰伦 晴天&live".into()));
        assert_eq!(query[3], ("hifiquality".into(), "0".into()));
        assert_eq!(query[4], ("pagesize".into(), "20".into()));
        assert_eq!(query[5], ("PrivilegeFilter".into(), "0".into()));
        assert_eq!(query[6], ("page".into(), "3".into()));
    }

    #[test]
    fn kw_search_url_matches_provider_contract_and_encodes_keyword() {
        let url = kw_search_url(KW_SEARCH_ENDPOINT, "周杰伦 晴天&live", 2, 20);
        let parsed = url::Url::parse(&url).expect("valid KW search URL");
        let query = parsed.query_pairs().collect::<Vec<_>>();
        assert_eq!(parsed.host_str(), Some("search.kuwo.cn"));
        assert_eq!(query[0], ("client".into(), "kt".into()));
        assert_eq!(query[1], ("all".into(), "周杰伦 晴天&live".into()));
        assert_eq!(query[2], ("pn".into(), "2".into()));
        assert_eq!(query[3], ("rn".into(), "20".into()));
        assert_eq!(query[4], ("uid".into(), KW_UID.into()));
        assert_eq!(query[5], ("ver".into(), KW_VERSION.into()));
        for (key, value) in [
            ("vipver", "1"),
            ("show_copyright_off", "1"),
            ("newver", "1"),
            ("ft", "music"),
            ("cluster", "0"),
            ("strategy", "2012"),
            ("encoding", "utf8"),
            ("rformat", "json"),
            ("vermerge", "1"),
            ("mobi", "1"),
            ("issubtitle", "1"),
        ] {
            assert!(query.iter().any(|(actual_key, actual_value)| {
                actual_key == key && actual_value == value
            }));
        }
    }

    #[test]
    fn parses_kw_tracks_through_the_shared_provider_parser() {
        let response = serde_json::json!({
            "TOTAL": "41",
            "SHOW": 20,
            "abslist": [kw_track_json(), {"MUSICRID": "bad"}]
        });
        let parsed = parse_kw_search_response(&response, 1, 20).expect("valid KW response");
        assert_eq!(parsed.total, 41);
        assert!(parsed.has_next);
        assert_eq!(parsed.page, 1);
        assert_eq!(parsed.size, 20);
        assert_eq!(parsed.results.len(), 1);
        assert_eq!(parsed.results[0].id, "12345");
        assert_eq!(parsed.results[0].title, "七里香");
        assert_eq!(parsed.results[0].artist, "周杰伦");
        assert_eq!(parsed.results[0].album, "七里香");
        assert_eq!(parsed.results[0].duration_ms, 299_000);
        assert_eq!(parsed.results[0].quality, "无损音质 FLAC");
        assert_eq!(parsed.results[0].quality_ids, ["flac", "320k"]);
    }

    #[test]
    fn kw_risk_control_and_malformed_responses_are_visible_errors() {
        assert!(parse_kw_search_response(
            &serde_json::json!({"TOTAL": 300, "SHOW": 0, "abslist": []}),
            0,
            20,
        )
        .unwrap_err()
        .contains("暂不可用"));
        assert!(parse_kw_search_response(&Value::Null, 0, 20)
            .unwrap_err()
            .contains("不是对象"));
        assert!(parse_kw_search_response(&serde_json::json!({"TOTAL": 0}), 0, 20)
            .unwrap()
            .results
            .is_empty());
    }

    #[test]
    fn parses_provider_tracks_and_pagination_without_creating_playback_tracks() {
        let response = serde_json::json!({
            "data": {
                "total": "41",
                "lists": [track_json(), {"SongName": "invalid"}]
            }
        });
        let parsed = parse_kg_search_response(&response, 1, 20).expect("valid response");
        assert_eq!(parsed.total, 41);
        assert!(parsed.has_next);
        assert_eq!(parsed.page, 1);
        assert_eq!(parsed.size, 20);
        assert_eq!(parsed.results.len(), 1);
        assert_eq!(parsed.results[0].id, "10001");
        assert_eq!(parsed.results[0].hash, "F1234567890ABCDEF");
        assert_eq!(parsed.results[0].title, "七里香 (Live)");
        assert_eq!(parsed.results[0].artist, "周杰伦");
        assert_eq!(parsed.results[0].album, "七里香");
        assert_eq!(parsed.results[0].duration_ms, 299_000);
        assert_eq!(parsed.results[0].quality, "320K");
        assert_eq!(parsed.results[0].quality_ids, ["320k", "128k"]);
    }

    #[test]
    fn malformed_response_shape_is_reported() {
        assert!(parse_kg_search_response(&Value::Null, 0, 20)
            .unwrap_err()
            .contains("data"));
        assert!(
            parse_kg_search_response(&serde_json::json!({"data":{"lists":{}}}), 0, 20)
                .unwrap_err()
                .contains("lists")
        );
    }

    #[test]
    fn response_body_is_bounded_before_json_parsing() {
        assert_eq!(
            read_bounded_text(Cursor::new(b"{}".to_vec())).unwrap(),
            "{}"
        );
        let oversized = vec![b'x'; MAX_RESPONSE_BYTES + 1];
        assert!(read_bounded_text(Cursor::new(oversized))
            .unwrap_err()
            .contains("超过"));
        let oversized = vec![b'x'; MAX_RESPONSE_BYTES + 1];
        assert!(read_bounded_text_for(Cursor::new(oversized), "酷我")
            .unwrap_err()
            .contains("酷我搜索响应超过"));
    }

    #[test]
    fn localhost_http_response_uses_encoded_request_and_parses_body() {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind localhost stub");
        let endpoint = format!("http://{}/search", listener.local_addr().unwrap());
        let body = serde_json::json!({
            "data": {"total": 1, "lists": [track_json()]}
        })
        .to_string();
        let server_body = body.clone();
        let server = thread::spawn(move || {
            let (mut stream, _) = listener.accept().expect("accept HTTP request");
            let mut request_line = String::new();
            BufReader::new(stream.try_clone().expect("clone request stream"))
                .read_line(&mut request_line)
                .expect("read HTTP request line");
            write!(
                stream,
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                server_body.len(),
                server_body
            )
            .expect("write HTTP response");
            request_line
        });

        let agent = ureq::AgentBuilder::new()
            .timeout_connect(Duration::from_secs(1))
            .timeout_read(Duration::from_secs(1))
            .timeout_write(Duration::from_secs(1))
            .build();
        let result = search_kg_with_agent(&agent, &endpoint, "周杰伦 &", 0, 20)
            .expect("localhost response should parse");
        let request_line = server.join().expect("server thread");
        assert!(request_line.starts_with("GET /search?"));
        assert!(request_line.contains("keyword=%E5%91%A8%E6%9D%B0%E4%BC%A6+%26"));
        assert_eq!(result.results[0].title, "七里香 (Live)");
        assert!(!result.has_next);
    }

    #[test]
    fn localhost_kw_search_uses_native_headers_and_parses_response() {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind localhost stub");
        let endpoint = format!("http://{}/r.s", listener.local_addr().unwrap());
        let body = serde_json::json!({
            "TOTAL": "1",
            "SHOW": 1,
            "abslist": [kw_track_json()]
        })
        .to_string();
        let server_body = body.clone();
        let server = thread::spawn(move || {
            let (mut stream, _) = listener.accept().expect("accept HTTP request");
            let mut reader = BufReader::new(stream.try_clone().expect("clone request stream"));
            let mut request_line = String::new();
            reader.read_line(&mut request_line).expect("read request line");
            let mut headers = String::new();
            loop {
                let mut line = String::new();
                reader.read_line(&mut line).expect("read request header");
                if line == "\r\n" || line.is_empty() {
                    break;
                }
                headers.push_str(&line);
            }
            write!(
                stream,
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                server_body.len(),
                server_body
            )
            .expect("write HTTP response");
            (request_line, headers)
        });

        let agent = ureq::AgentBuilder::new()
            .timeout_connect(Duration::from_secs(1))
            .timeout_read(Duration::from_secs(1))
            .timeout_write(Duration::from_secs(1))
            .build();
        let result = search_kw_with_agent(&agent, &endpoint, "周杰伦 &", 0, 20)
            .expect("localhost response should parse");
        let (request_line, headers) = server.join().expect("server thread");
        assert!(request_line.starts_with("GET /r.s?"));
        assert!(request_line.contains("all=%E5%91%A8%E6%9D%B0%E4%BC%A6+%26"));
        assert!(headers.to_ascii_lowercase().contains("user-agent: kwplayer_ar_10.5.2.0_auto.apk"));
        assert!(headers.to_ascii_lowercase().contains("referer: https://www.kuwo.cn/"));
        assert_eq!(result.results[0].id, "12345");
        assert_eq!(result.results[0].title, "七里香");
        assert!(!result.has_next);
    }

    #[test]
    fn rejects_invalid_page_sizes_and_skips_empty_queries_without_network() {
        assert!(search_kg("曲目", 0, 0).is_err());
        assert!(search_kg("曲目", 0, MAX_PAGE_SIZE + 1).is_err());
        let empty = search_kg("  ", 4, 20).expect("empty query avoids network");
        assert!(empty.results.is_empty());
        assert_eq!(empty.page, 4);
        assert!(!empty.has_next);
        assert!(search_kw("曲目", 0, 0).is_err());
        assert!(search_kw("曲目", 0, MAX_PAGE_SIZE + 1).is_err());
        let empty = search_kw("  ", 4, 20).expect("empty query avoids network");
        assert!(empty.results.is_empty());
        assert_eq!(empty.page, 4);
        assert!(!empty.has_next);
    }
}
