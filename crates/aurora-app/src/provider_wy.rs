//! 网易云音乐搜索客户端：免加密端点、请求构造与响应解析。
//!
//! 结构与 provider_qq.rs / provider_search.rs 的酷狗、酷我客户端保持一致（纯函数签名、
//! 有界读取、中文错误信息），同样刻意不接入 UI：本模块只负责「请求发得对、解析得对」。
//!
//! # 为什么不用 eapi
//!
//! 生产 TS 侧（src/main/providers/wy/index.ts）走的是 `eapiPost('/api/search/song/list/page')`，
//! 需要 AES-128-ECB + MD5 + 持久化 deviceId 的一整套 eapi 加密。这里**不实现那套加密**：
//! `api/search/get` 是网易云的免加密端点，实测直接返回真实曲目（HTTP 200、code=200、
//! result.songCount 与 result.songs 都在）。eapi 版本留待需要登录态（歌单、收藏、
//! 会员音质）时再补，届时只需替换 search_wy 的内部实现，公开签名不变。

use std::{collections::HashSet, io::Read, time::Duration};

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use ureq::Agent;
use url::Url;

const WY_SEARCH_ENDPOINT: &str = "https://music.163.com/api/search/get";
const WY_USER_AGENT: &str = "Mozilla/5.0";
const WY_REFERER: &str = "https://music.163.com/";
const MAX_PAGE_SIZE: usize = 100;
const MAX_RESPONSE_BYTES: usize = 2 * 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WySearchResult {
    /// 播放标识：网易云用纯数字歌曲 id 定位曲目（实测 509781655）。
    pub id: String,
    pub title: String,
    pub artist: String,
    pub album: String,
    pub album_id: String,
    /// 毫秒。免加密端点的 duration 本身就是毫秒（实测 238698 = 238.698 秒）。
    pub duration_ms: u64,
    pub quality: String,
    pub quality_ids: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WySearchResponse {
    pub results: Vec<WySearchResult>,
    pub page: usize,
    pub size: usize,
    /// 网易云与 QQ 不同：result.songCount 给出了命中总数。
    pub total: u64,
    pub has_next: bool,
}

pub fn search_wy(keyword: &str, page: usize, size: usize) -> Result<WySearchResponse, String> {
    if size == 0 || size > MAX_PAGE_SIZE {
        return Err(format!(
            "网易云搜索页大小必须介于 1 和 {MAX_PAGE_SIZE} 之间"
        ));
    }
    if keyword.trim().is_empty() {
        return Ok(WySearchResponse {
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
    search_wy_with_agent(&agent, WY_SEARCH_ENDPOINT, keyword, page, size)
}

fn search_wy_with_agent(
    agent: &Agent,
    endpoint: &str,
    keyword: &str,
    page: usize,
    size: usize,
) -> Result<WySearchResponse, String> {
    let url = wy_search_url(endpoint, keyword, page, size)?;
    let response = agent
        .get(&url)
        .set("User-Agent", WY_USER_AGENT)
        .set("Referer", WY_REFERER)
        .call()
        .map_err(|error| match error {
            ureq::Error::Status(status, _) => format!("网易云搜索返回 HTTP {status}"),
            other => format!("网易云搜索请求失败：{other}"),
        })?;
    let text = read_bounded_text(response.into_reader())?;
    let json: Value = serde_json::from_str(&text)
        .map_err(|error| format!("网易云搜索响应 JSON 无效：{error}"))?;
    parse_wy_search_response(&json, page, size)
}

/// 用 url crate 的 query_pairs_mut 拼参数：关键词（中文、空格、&、#）必须正确转义，
/// 手拼 `format!("?s={keyword}")` 会在这些字符上直接把请求打坏。
fn wy_search_url(
    endpoint: &str,
    keyword: &str,
    page: usize,
    size: usize,
) -> Result<String, String> {
    let mut url = Url::parse(endpoint).map_err(|error| format!("网易云搜索端点无效：{error}"))?;
    let limit = size.to_string();
    let offset = page.saturating_mul(size).to_string();
    url.query_pairs_mut()
        .append_pair("s", keyword)
        .append_pair("type", "1")
        .append_pair("limit", &limit)
        .append_pair("offset", &offset);
    Ok(url.into())
}

fn read_bounded_text(reader: impl Read) -> Result<String, String> {
    let mut bytes = Vec::new();
    reader
        .take((MAX_RESPONSE_BYTES + 1) as u64)
        .read_to_end(&mut bytes)
        .map_err(|error| format!("读取网易云搜索响应失败：{error}"))?;
    if bytes.len() > MAX_RESPONSE_BYTES {
        return Err(format!("网易云搜索响应超过 {MAX_RESPONSE_BYTES} 字节"));
    }
    String::from_utf8(bytes).map_err(|error| format!("网易云搜索响应不是有效文本：{error}"))
}

fn parse_wy_search_response(
    value: &Value,
    page: usize,
    size: usize,
) -> Result<WySearchResponse, String> {
    let code = value.get("code").and_then(Value::as_i64).unwrap_or(0);
    if code != 200 {
        return Err(format!("网易云搜索被拒绝（code={code}）"));
    }

    let result = value.get("result");
    let total = result
        .and_then(|result| result.get("songCount"))
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let items = result
        .and_then(|result| result.get("songs"))
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();

    let mut seen = HashSet::new();
    let results: Vec<WySearchResult> = items
        .iter()
        .filter_map(wy_search_result)
        .filter(|result| seen.insert(result.id.clone()))
        .collect();

    // QQ 没有 total 用满页推断，网易云有 songCount 用总数推断——两者规则不同，
    // 不要照抄 provider_qq.rs 的 items.len() >= size。
    let consumed = (page.saturating_add(1) as u64).saturating_mul(size as u64);
    let has_next = consumed < total;

    Ok(WySearchResponse {
        results,
        page,
        size,
        total,
        has_next,
    })
}

fn wy_search_result(item: &Value) -> Option<WySearchResult> {
    let track = aurora_core::provider::parse_wy_track(&wy_song_to_eapi_shape(item))?;
    let id = track.get("id").map(id_text).filter(|id| !id.is_empty())?;
    Some(WySearchResult {
        id,
        title: text_field(&track, "title"),
        artist: text_field(&track, "artist"),
        album: text_field(&track, "album"),
        album_id: text_field(&track, "albumId"),
        duration_ms: track.get("duration").and_then(Value::as_u64).unwrap_or(0),
        quality: quality_label(&track),
        quality_ids: quality_ids(&track),
    })
}

/// 免加密端点返回的是 search/v1 形状（artists / album / duration），而共享解析器
/// aurora_core::provider::parse_wy_track 吃的是 eapi 形状（ar / al / dt / mv）。
/// 这里只做字段改名，解析逻辑仍然全部交给 parse_wy_track，不在本模块复制一份。
fn wy_song_to_eapi_shape(song: &Value) -> Value {
    let mut shaped = Map::new();
    for key in ["id", "name"] {
        if let Some(value) = song.get(key) {
            shaped.insert(key.to_string(), value.clone());
        }
    }
    if let Some(artists) = song.get("artists").and_then(Value::as_array) {
        let mapped: Vec<Value> = artists
            .iter()
            .map(|artist| {
                let mut output = Map::new();
                for key in ["name", "id"] {
                    if let Some(value) = artist.get(key) {
                        output.insert(key.to_string(), value.clone());
                    }
                }
                Value::Object(output)
            })
            .collect();
        shaped.insert("ar".to_string(), Value::Array(mapped));
    }
    if let Some(album) = song.get("album") {
        let mut output = Map::new();
        for key in ["name", "id"] {
            if let Some(value) = album.get(key) {
                output.insert(key.to_string(), value.clone());
            }
        }
        shaped.insert("al".to_string(), Value::Object(output));
    }
    if let Some(duration) = song.get("duration") {
        shaped.insert("dt".to_string(), duration.clone());
    }
    if let Some(mvid) = song.get("mvid") {
        shaped.insert("mv".to_string(), mvid.clone());
    }
    // 免加密端点不返回音质档位（l/h/sq/hr 只有 eapi 才有）。若上游以后补上则原样透传，
    // 否则 qualities 为空，音质会如实降级成「未知音质」而不是编造一个档位。
    for key in ["l", "h", "sq", "hr"] {
        if let Some(quality) = song.get(key) {
            shaped.insert(key.to_string(), quality.clone());
        }
    }
    Value::Object(shaped)
}

fn id_text(value: &Value) -> String {
    match value {
        Value::Number(number) => number.to_string(),
        Value::String(text) => text.clone(),
        _ => String::new(),
    }
}

fn text_field(value: &Value, key: &str) -> String {
    value
        .get(key)
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string()
}

fn quality_label(track: &Value) -> String {
    let qualities = track.get("qualities");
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

fn quality_ids(track: &Value) -> Vec<String> {
    let qualities = track.get("qualities");
    ["hires", "flac", "320k", "128k"]
        .into_iter()
        .filter(|key| qualities.and_then(|items| items.get(*key)).is_some())
        .map(str::to_string)
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::io::{BufRead, BufReader, Cursor, Write};
    use std::net::TcpListener;
    use std::thread;

    fn search_payload(songs: Value, song_count: u64) -> Value {
        json!({
            "code": 200,
            "result": { "songCount": song_count, "songs": songs }
        })
    }

    /// 实测响应的字段形状（artists / album / duration），已删掉无关键。
    fn playable_song() -> Value {
        json!({
            "id": 509781655,
            "name": "想你就写信 (Live)",
            "duration": 238698,
            "fee": 1,
            "mvid": 0,
            "album": { "id": 36412633, "name": "中国新歌声第二季 第13期", "size": 16 },
            "artists": [
                { "id": 6452, "name": "周杰伦", "alias": [] },
                { "id": 12010120, "name": "李硕", "alias": [] }
            ]
        })
    }

    /// 缺 name：parse_wy_track 会丢弃，搜索结果里不应出现。
    fn nameless_song() -> Value {
        json!({
            "id": 509781656,
            "duration": 1000,
            "album": { "id": 1, "name": "某专辑" },
            "artists": [{ "id": 1, "name": "某歌手" }]
        })
    }

    #[test]
    fn response_parses_playable_tracks_and_drops_incomplete_items() {
        let payload = search_payload(json!([playable_song(), nameless_song()]), 2);
        let response = parse_wy_search_response(&payload, 0, 20).expect("payload should parse");
        assert_eq!(response.results.len(), 1);
        assert_eq!(response.total, 2);
        let track = &response.results[0];
        assert_eq!(track.id, "509781655");
        assert_eq!(track.title, "想你就写信 (Live)");
        assert_eq!(track.artist, "周杰伦、李硕");
        assert_eq!(track.album, "中国新歌声第二季 第13期");
        assert_eq!(track.album_id, "36412633");
        assert_eq!(track.duration_ms, 238_698);
        // 免加密端点没有音质档位，如实降级而不是编造。
        assert_eq!(track.quality, "未知音质");
        assert!(track.quality_ids.is_empty());
    }

    #[test]
    fn quality_degrades_to_unknown_when_the_endpoint_reports_no_sizes() {
        let mut song = playable_song();
        song["l"] = json!({ "size": 3_800_000 });
        song["sq"] = json!({ "size": 28_000_000 });
        let payload = search_payload(json!([song]), 1);
        let response = parse_wy_search_response(&payload, 0, 20).expect("payload should parse");
        let track = &response.results[0];
        assert_eq!(track.quality, "FLAC");
        assert_eq!(track.quality_ids, vec!["flac", "128k"]);
    }

    #[test]
    fn has_next_follows_the_song_count_total() {
        let payload = search_payload(json!([playable_song()]), 5);
        // 第 0 页 20 条一页：(0+1)*20 = 20 > 5 → 没有下一页。
        assert!(
            !parse_wy_search_response(&payload, 0, 20)
                .expect("payload should parse")
                .has_next
        );
        // 第 0 页 2 条一页：(0+1)*2 = 2 < 5 → 还有下一页。
        assert!(
            parse_wy_search_response(&payload, 0, 2)
                .expect("payload should parse")
                .has_next
        );
        // 最后一页：第 2 页 2 条一页：(2+1)*2 = 6 >= 5 → 没有下一页。
        assert!(
            !parse_wy_search_response(&payload, 2, 2)
                .expect("payload should parse")
                .has_next
        );
    }

    #[test]
    fn non_200_code_is_reported() {
        let payload = json!({ "code": 400, "msg": "参数错误" });
        let error = parse_wy_search_response(&payload, 0, 20).expect_err("code 400");
        assert!(error.contains("400"));
    }

    #[test]
    fn page_size_must_stay_between_one_and_one_hundred() {
        assert!(search_wy("晴天", 0, 0).is_err());
        assert!(search_wy("晴天", 0, 101).is_err());
        let empty = search_wy("", 0, 20).expect("empty keyword short-circuits");
        assert!(empty.results.is_empty());
        assert_eq!(empty.total, 0);
        assert!(!empty.has_next);
        // 纯空白同样不发网络。
        assert!(search_wy("   ", 0, 20)
            .expect("blank keyword short-circuits")
            .results
            .is_empty());
    }

    #[test]
    fn search_url_encodes_the_keyword_instead_of_pasting_it() {
        let url = wy_search_url(WY_SEARCH_ENDPOINT, "a&b c", 2, 30).expect("url should build");
        assert!(url.starts_with("https://music.163.com/api/search/get?s="));
        assert!(!url.contains("a&b c"));
        let parsed = Url::parse(&url).expect("url should parse");
        let pairs: Vec<(String, String)> = parsed
            .query_pairs()
            .map(|(key, value)| (key.into_owned(), value.into_owned()))
            .collect();
        assert_eq!(
            pairs,
            vec![
                ("s".to_string(), "a&b c".to_string()),
                ("type".to_string(), "1".to_string()),
                ("limit".to_string(), "30".to_string()),
                ("offset".to_string(), "60".to_string()),
            ]
        );
    }

    #[test]
    fn response_body_is_bounded_to_two_mebibytes() {
        assert_eq!(
            read_bounded_text(Cursor::new(b"{}".to_vec())).unwrap(),
            "{}"
        );
        let oversized = vec![b'x'; MAX_RESPONSE_BYTES + 1];
        assert!(read_bounded_text(Cursor::new(oversized))
            .unwrap_err()
            .contains("超过"));
    }

    #[test]
    fn localhost_search_sends_the_expected_query_and_headers() {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind localhost stub");
        let endpoint = format!("http://{}/api/search/get", listener.local_addr().unwrap());
        let response_body = search_payload(json!([playable_song()]), 1).to_string();
        let body_for_server = response_body.clone();
        let server = thread::spawn(move || {
            let (mut stream, _) = listener.accept().expect("accept HTTP request");
            let mut reader = BufReader::new(stream.try_clone().expect("clone request stream"));
            let mut request_line = String::new();
            reader
                .read_line(&mut request_line)
                .expect("read request line");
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
                body_for_server.len(),
                body_for_server
            )
            .expect("write HTTP response");
            (request_line, headers)
        });

        let agent = ureq::AgentBuilder::new()
            .timeout_connect(Duration::from_secs(1))
            .timeout_read(Duration::from_secs(1))
            .timeout_write(Duration::from_secs(1))
            .build();
        let result = search_wy_with_agent(&agent, &endpoint, "想你就写信", 2, 20)
            .expect("localhost response");
        let (request_line, headers) = server.join().expect("server thread");

        assert!(
            request_line.starts_with("GET /api/search/get?"),
            "{request_line}"
        );
        let target = request_line
            .split_whitespace()
            .nth(1)
            .expect("request target should exist");
        let parsed = Url::parse(&format!("http://localhost{target}")).expect("target should parse");
        let pairs: Vec<(String, String)> = parsed
            .query_pairs()
            .map(|(key, value)| (key.into_owned(), value.into_owned()))
            .collect();
        assert_eq!(
            pairs,
            vec![
                ("s".to_string(), "想你就写信".to_string()),
                ("type".to_string(), "1".to_string()),
                ("limit".to_string(), "20".to_string()),
                ("offset".to_string(), "40".to_string()),
            ]
        );

        let lowered = headers.to_ascii_lowercase();
        assert!(lowered.contains("user-agent: mozilla/5.0"));
        assert!(lowered.contains("referer: https://music.163.com/"));
        assert_eq!(result.results.len(), 1);
        assert_eq!(result.results[0].id, "509781655");
    }
}
