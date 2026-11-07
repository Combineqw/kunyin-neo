//! QQ 音乐搜索客户端：zzc 签名、musics.fcg 请求与响应解析。
//!
//! 结构与 provider_search.rs 的酷狗/酷我客户端保持一致（纯函数签名、有界读取、
//! 中文错误信息），但刻意不接入 UI：本模块只负责「签得对、解析得对」。

use std::{
    collections::HashSet,
    io::Read,
    sync::atomic::{AtomicU64, Ordering},
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use base64::Engine as _;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use ureq::Agent;

const QQ_SEARCH_ENDPOINT: &str = "https://u6.y.qq.com/cgi-bin/musics.fcg";
const QQ_USER_AGENT: &str = "QQMusic/2104583050";
const QQ_REFERER: &str = "https://y.qq.com/";
const QQ_GUID: &str = "1F70E520B2EAA7D25E11760783C53CA9";
const QQ_SERVICE_KEY: &str = "music.search.SearchCgiService";
const MAX_PAGE_SIZE: usize = 100;
const MAX_RESPONSE_BYTES: usize = 2 * 1024 * 1024;

/// part1 的索引表与上游 TS（src/main/providers/qq/sign.ts）逐字一致。
///
/// 索引 40 越界：sha1 hex 只有 40 个字符（下标 0..39），hash[40] 在 JS 里是
/// undefined，join('') 会把它拼成空串，所以 part1 实际只有 7 个字符。
/// 这与上游 lx-music-desktop 的行为一致，服务端接受，**不要**把 40 改成 39。
const PART_1_INDEXES: [usize; 8] = [23, 14, 6, 36, 16, 40, 7, 19];
const PART_2_INDEXES: [usize; 8] = [16, 1, 32, 12, 19, 27, 8, 5];
const SCRAMBLE_VALUES: [u8; 20] = [
    89, 39, 179, 150, 218, 82, 58, 252, 177, 52, 186, 123, 120, 64, 242, 133, 143, 161, 121, 179,
];

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QqSearchResult {
    /// 播放标识：QQ 音乐用 mid 定位曲目，与酷我的 MUSIC_ id 同义。
    pub id: String,
    pub title: String,
    pub artist: String,
    pub album: String,
    pub album_mid: String,
    /// 封面：core 已按 albumMid 拼好（缺失时退回首位歌手头像），这里原样透传。
    pub cover: String,
    pub media_mid: String,
    pub duration_ms: u64,
    pub quality: String,
    pub quality_ids: Vec<String>,
    /// file.size_new：臻品母带 / 全景声 / 全景声 2.0 的文件大小，供后续播放选档。
    pub size_new: Vec<u64>,
    pub mvid: Option<String>,
}

/// QQ 搜索响应没有总数字段，翻页只由 data.meta.nextpage 驱动，故不含 total。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QqSearchResponse {
    pub results: Vec<QqSearchResult>,
    pub page: usize,
    pub size: usize,
    pub has_next: bool,
}

/// 生成 QQ 音乐 musics.fcg 的 zzc 签名。
///
/// 签名必须对**实际发送的 body 文本**计算：调用方先序列化一次，签它，再发它。
pub fn zzc_sign(text: &str) -> String {
    let (part1, part2, b64_part) = zzc_parts(text);
    format!("zzc{part1}{b64_part}{part2}").to_lowercase()
}

pub fn search_qq(keyword: &str, page: usize, size: usize) -> Result<QqSearchResponse, String> {
    if size == 0 || size > MAX_PAGE_SIZE {
        return Err(format!(
            "QQ 音乐搜索页大小必须介于 1 和 {MAX_PAGE_SIZE} 之间"
        ));
    }
    if keyword.trim().is_empty() {
        return Ok(QqSearchResponse {
            results: Vec::new(),
            page,
            size,
            has_next: false,
        });
    }

    let agent = ureq::AgentBuilder::new()
        .timeout_connect(Duration::from_secs(5))
        .timeout_read(Duration::from_secs(15))
        .timeout_write(Duration::from_secs(5))
        .build();
    search_qq_with_agent(&agent, QQ_SEARCH_ENDPOINT, keyword, page, size)
}

fn search_qq_with_agent(
    agent: &Agent,
    endpoint: &str,
    keyword: &str,
    page: usize,
    size: usize,
) -> Result<QqSearchResponse, String> {
    // 只序列化一次：sign 与 body 必须是同一份字节。
    let body = qq_search_body(keyword, page, size);
    let url = format!("{endpoint}?sign={}", zzc_sign(&body));
    let response = agent
        .post(&url)
        .set("User-Agent", QQ_USER_AGENT)
        .set("Content-Type", "application/json")
        .set("Referer", QQ_REFERER)
        .send_string(&body)
        .map_err(|error| match error {
            ureq::Error::Status(status, _) => format!("QQ 音乐搜索返回 HTTP {status}"),
            other => format!("QQ 音乐搜索请求失败：{other}"),
        })?;
    let text = read_bounded_text(response.into_reader())?;
    let json: Value = serde_json::from_str(&text)
        .map_err(|error| format!("QQ 音乐搜索响应 JSON 无效：{error}"))?;
    parse_qq_search_response(&json, page, size)
}

fn qq_search_body(keyword: &str, page: usize, size: usize) -> String {
    let service = json!({
        "method": "DoSearchForQQMusicDesktop",
        "module": QQ_SERVICE_KEY,
        "param": {
            "grp": 1,
            "num_per_page": size,
            // 键名必须是 page_num：实测服务端会静默忽略 pagenum（第 2 页仍返回第 1 页的
            // 同一批 mid，meta.curpage 停在 1），只有 page_num 才真正翻页，改回去就会退化成
            // 「翻页原地踏步」。
            "page_num": page.saturating_add(1),
            "query": keyword,
            "remoteplace": "txt.newclient.top",
            "search_type": 0,
            "searchid": qq_search_id(),
        }
    });
    let mut payload = json!({
        "comm": {
            "ct": 19,
            "cv": 2151,
            "uin": "0",
            "format": "json",
            "tmeAppID": "qqmusic",
            "guid": QQ_GUID,
        }
    });
    if let Some(map) = payload.as_object_mut() {
        map.insert(QQ_SERVICE_KEY.to_string(), service);
    }
    payload.to_string()
}

/// searchid 的格式与 TS 的 pcSearchId() 一致：32 位大写 hex 加 5 位数字。
/// TS 用 randomUUID()，这里用时钟 + 进程内序号，避免为一个请求引入随机数依赖。
fn qq_search_id() -> String {
    static SEQUENCE: AtomicU64 = AtomicU64::new(0);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_nanos())
        .unwrap_or(0);
    let sequence = SEQUENCE.fetch_add(1, Ordering::Relaxed);
    let high = (nanos >> 64) as u64;
    let low = nanos as u64;
    format!("{high:016X}{low:016X}{:05}", sequence % 100_000)
}

fn read_bounded_text(reader: impl Read) -> Result<String, String> {
    let mut bytes = Vec::new();
    reader
        .take((MAX_RESPONSE_BYTES + 1) as u64)
        .read_to_end(&mut bytes)
        .map_err(|error| format!("读取 QQ 音乐搜索响应失败：{error}"))?;
    if bytes.len() > MAX_RESPONSE_BYTES {
        return Err(format!("QQ 音乐搜索响应超过 {MAX_RESPONSE_BYTES} 字节"));
    }
    String::from_utf8(bytes).map_err(|error| format!("QQ 音乐搜索响应不是有效文本：{error}"))
}

fn parse_qq_search_response(
    value: &Value,
    page: usize,
    size: usize,
) -> Result<QqSearchResponse, String> {
    let service = value.get(QQ_SERVICE_KEY);
    let code = value.get("code").and_then(Value::as_i64).unwrap_or(0);
    let service_code = service
        .and_then(|service| service.get("code"))
        .and_then(Value::as_i64)
        .unwrap_or(0);
    if code != 0 || service_code != 0 {
        return Err(format!(
            "QQ 音乐搜索被拒绝（code={code}, svc.code={service_code}）"
        ));
    }

    let data = service
        .and_then(|service| service.get("data"))
        .or_else(|| value.get("req").and_then(|req| req.get("data")));

    let items = data
        .and_then(|data| data.get("body"))
        .and_then(|body| {
            body.get("song")
                .and_then(|song| song.get("list"))
                .or_else(|| body.get("item_song"))
        })
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();

    let mut seen = HashSet::new();
    let results: Vec<QqSearchResult> = items
        .iter()
        .filter_map(aurora_core::provider::parse_qq_track)
        .filter_map(|track| to_search_result(&track))
        .filter(|result| seen.insert(result.id.clone()))
        .collect();

    // QQ 的响应没有总数，但 data.meta.nextpage 是服务端算好的下一页页码：
    // 末页与越界页都返回 -1（page_num=34,size=30 → nextpage=-1），所以判据是
    // nextpage > page，缺省按 -1 处理。不要退回「本页条数是否填满一页」的推断：
    // 末页恰好满页时会多报一页，越界页返回 0 条时又会漏判。
    let next_page = data
        .and_then(|data| data.get("meta"))
        .and_then(|meta| meta.get("nextpage"))
        .and_then(Value::as_i64)
        .unwrap_or(-1);
    let has_next = next_page > 0 && (next_page as u64) > page as u64;

    Ok(QqSearchResponse {
        results,
        page,
        size,
        has_next,
    })
}

fn to_search_result(track: &Value) -> Option<QqSearchResult> {
    let mid = track
        .get("mid")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    if mid.is_empty() {
        return None;
    }
    Some(QqSearchResult {
        id: mid,
        title: text_field(track, "title"),
        artist: text_field(track, "artist"),
        album: text_field(track, "album"),
        album_mid: text_field(track, "albumMid"),
        cover: text_field(track, "cover"),
        media_mid: text_field(track, "mediaMid"),
        duration_ms: track.get("duration").and_then(Value::as_u64).unwrap_or(0),
        quality: quality_label(track),
        quality_ids: quality_ids(track),
        size_new: size_new_field(track),
        mvid: track
            .get("mvid")
            .and_then(Value::as_str)
            .filter(|vid| !vid.is_empty())
            .map(str::to_string),
    })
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
    // 与 quality_ids 同序（高→低）。前三档的文字必须与 aurora-core 的 add_special 名称
    // 逐字节一致，否则同一首歌在搜索结果里和播放器里会显示成两个不同的音质名。
    [
        ("master", "臻品母带"),
        ("atmos_plus", "臻品全景声 2.0"),
        ("atmos", "臻品全景声"),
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
    // 这个数组同时是「有哪些档」和「先试哪一档」：window.rs 按数组顺序逐个取址，
    // 用第一个解析成功的结果。所以顺序必须高→低，且与 provider_search.rs 的 kw 一致。
    [
        "master",
        "atmos_plus",
        "atmos",
        "hires",
        "flac",
        "320k",
        "128k",
    ]
    .into_iter()
    .filter(|key| qualities.and_then(|items| items.get(*key)).is_some())
    .map(str::to_string)
    .collect()
}

fn size_new_field(track: &Value) -> Vec<u64> {
    track
        .get("sizeNew")
        .and_then(Value::as_array)
        .map(|sizes| {
            sizes
                .iter()
                .map(|size| size.as_u64().unwrap_or(0))
                .collect()
        })
        .unwrap_or_default()
}

fn sha1_hex(text: &str) -> String {
    // ring 把 SHA1 归为 legacy（SHA1_FOR_LEGACY_USE_ONLY）：QQ 的 zzc 协议本身
    // 就以 SHA1 为准，这里不是当安全哈希用，故使用 legacy 常量是正确用法。
    let digest = ring::digest::digest(&ring::digest::SHA1_FOR_LEGACY_USE_ONLY, text.as_bytes());
    digest
        .as_ref()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

fn pick(hash: &str, indexes: &[usize]) -> String {
    // 与 JS 的 hash[i] 语义对齐：越界取不到字符时直接跳过（join('') 拼空串）。
    indexes
        .iter()
        .filter_map(|index| hash.as_bytes().get(*index))
        .map(|byte| *byte as char)
        .collect()
}

fn zzc_parts(text: &str) -> (String, String, String) {
    let hash = sha1_hex(text);
    let part1 = pick(&hash, &PART_1_INDEXES);
    let part2 = pick(&hash, &PART_2_INDEXES);
    let mut scrambled = [0u8; SCRAMBLE_VALUES.len()];
    for (index, slot) in scrambled.iter_mut().enumerate() {
        let pair = hash.get(index * 2..index * 2 + 2).unwrap_or("00");
        let byte = u8::from_str_radix(pair, 16).unwrap_or(0);
        *slot = SCRAMBLE_VALUES[index] ^ byte;
    }
    let encoded = BASE64_STANDARD.encode(scrambled);
    // base64 结果里删掉反斜杠 / 斜杠 / 加号 / 等号四种字符（与 TS 的字符类一致）。
    let b64_part: String = encoded
        .chars()
        .filter(|character| !matches!(character, '\\' | '/' | '+' | '='))
        .collect();
    (part1, part2, b64_part)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader, Cursor, Write};
    use std::net::TcpListener;
    use std::thread;

    fn search_payload_with_next_page(list: Value, next_page: i64) -> Value {
        json!({
            "code": 0,
            (QQ_SERVICE_KEY): {
                "code": 0,
                "data": {
                    "meta": { "curpage": 1, "nextpage": next_page },
                    "body": { "song": { "list": list } }
                }
            }
        })
    }

    fn search_payload(list: Value) -> Value {
        search_payload_with_next_page(list, 2)
    }

    fn playable_track() -> Value {
        json!({
            "id": 97773,
            "mid": "0039MnYb0qxYhV",
            "name": "晴天",
            "title": "晴天",
            "interval": 299,
            "singer": [{ "id": 4558, "mid": "0025NhlN2yWrP4", "name": "周杰伦" }],
            "album": { "id": 1, "mid": "0024bjiL2aocxT", "name": "叶惠美" },
            "file": {
                "media_mid": "002A6j2q1tdUUP",
                "size_128mp3": 4789176,
                "size_320mp3": 11972641,
                "size_flac": 36226753,
                "size_hires": 0,
                "size_new": [0, 0, 0]
            },
            "mv": { "vid": "01234" }
        })
    }

    /// 臻品三档齐全的曲目：size_new 三项都大于 0，vs[3]/vs[4] 非空，
    /// 对应 core 的 add_special(master,size_new[0],vs[3]) / (atmos,size_new[1],vs[4]) /
    /// (atmos_plus,size_new[2],vs[4])。
    fn special_track() -> Value {
        json!({
            "id": 97775,
            "mid": "0042rlGx2WHBrG",
            "name": "臻品曲目",
            "title": "臻品曲目",
            "interval": 200,
            "singer": [{ "id": 4558, "mid": "0025NhlN2yWrP4", "name": "周杰伦" }],
            "album": { "id": 3, "mid": "0024bjiL2aocxT", "name": "叶惠美" },
            "file": {
                "media_mid": "002A6j2q1tdUUP",
                "size_128mp3": 4789176,
                "size_320mp3": 11972641,
                "size_flac": 36226753,
                "size_hires": 0,
                "size_new": [52000000, 61000000, 72000000]
            },
            "vs": [null, null, null, "v3", "v4"]
        })
    }

    fn fileless_track() -> Value {
        json!({
            "id": 97774,
            "mid": "0039MnYb0qxYhW",
            "name": "无文件曲目",
            "title": "无文件曲目",
            "interval": 100,
            "singer": [{ "id": 1, "mid": "aaa", "name": "某歌手" }],
            "album": { "id": 2, "mid": "bbb", "name": "某专辑" }
        })
    }

    #[test]
    fn zzc_sign_matches_typescript_oracle() {
        // oracle 来自已在生产里跑通的 TS 实现（src/main/providers/qq/sign.ts）。
        let compact = zzc_sign("{\"a\":1}");
        let hello = zzc_sign("hello");
        assert_eq!(compact, "zzc7746109xq501htmv4ipz7c8owlxfpihjm1fd695c7");
        assert_eq!(hello, "zzcfa14dde89n1iwax0l5rimr0qwjexceiov4daaee8d6");
        // {"a":1} 的 base64 段里有一个斜杠或加号被删掉，故比 hello 少 1 个字符。
        assert_eq!(compact.len(), 44);
        assert_eq!(hello.len(), 45);
        println!("zzc_sign({{\"a\":1}}) = {compact} (len {})", compact.len());
        println!("zzc_sign(hello) = {hello} (len {})", hello.len());
    }

    #[test]
    fn zzc_sign_keeps_the_out_of_range_index_40() {
        let hash = sha1_hex("hello");
        assert_eq!(hash.len(), 40);
        let (part1, part2, _) = zzc_parts("hello");
        // 索引 40 取不到字符被跳过，所以 part1 只有 7 个字符（不是 8）。
        assert_eq!(part1.len(), 7);
        assert_eq!(part1, pick(&hash, &PART_1_INDEXES));
        assert_eq!(part2.len(), 8);
        assert!(PART_1_INDEXES.contains(&40));
    }

    #[test]
    fn search_body_carries_the_signed_payload_shape() {
        let body = qq_search_body("晴天", 2, 20);
        let parsed: Value = serde_json::from_str(&body).expect("body should be valid JSON");
        let param = &parsed[QQ_SERVICE_KEY]["param"];
        assert_eq!(param["num_per_page"], 20);
        // 服务端只认 page_num；pagenum 会被静默忽略，两者同时出现等于没翻页。
        assert_eq!(param["page_num"], 3);
        assert!(param.get("pagenum").is_none());
        assert_eq!(param["query"], "晴天");
        assert_eq!(param["search_type"], 0);
        assert_eq!(param["remoteplace"], "txt.newclient.top");
        assert_eq!(parsed["comm"]["ct"], 19);
        assert_eq!(parsed["comm"]["guid"], QQ_GUID);
        let search_id = param["searchid"]
            .as_str()
            .expect("searchid should be a string");
        assert_eq!(search_id.len(), 37);
        assert!(search_id[..32].chars().all(|c| c.is_ascii_hexdigit()));
        assert!(search_id[..32].chars().all(|c| !c.is_ascii_lowercase()));
        assert!(search_id[32..].chars().all(|c| c.is_ascii_digit()));
        // 签名对同一份 body 稳定。
        assert_eq!(zzc_sign(&body), zzc_sign(&body));
    }

    #[test]
    fn response_parses_playable_tracks_and_drops_fileless_items() {
        let payload = search_payload(json!([playable_track(), fileless_track()]));
        let response = parse_qq_search_response(&payload, 0, 20).expect("payload should parse");
        assert_eq!(response.results.len(), 1);
        let track = &response.results[0];
        assert_eq!(track.id, "0039MnYb0qxYhV");
        assert_eq!(track.title, "晴天");
        assert_eq!(track.artist, "周杰伦");
        assert_eq!(track.album, "叶惠美");
        assert_eq!(track.album_mid, "0024bjiL2aocxT");
        // 封面由 core 按 albumMid 拼好，app 层只做透传，不能自己再拼一次。
        assert_eq!(
            track.cover,
            "https://y.gtimg.cn/music/photo_new/T002R800x800M0000024bjiL2aocxT.jpg"
        );
        assert_eq!(track.media_mid, "002A6j2q1tdUUP");
        assert_eq!(track.duration_ms, 299_000);
        assert_eq!(track.quality, "FLAC");
        assert_eq!(track.quality_ids, vec!["flac", "320k", "128k"]);
        assert_eq!(track.size_new, vec![0, 0, 0]);
        assert_eq!(track.mvid.as_deref(), Some("01234"));
    }

    #[test]
    fn special_tiers_are_listed_high_to_low_in_playback_order() {
        let payload = search_payload(json!([special_track()]));
        let response = parse_qq_search_response(&payload, 0, 20).expect("payload should parse");
        let track = &response.results[0];
        // 顺序即播放优先级：window.rs 按数组顺序取第一个能解析成功的档。
        assert_eq!(
            track.quality_ids,
            vec!["master", "atmos_plus", "atmos", "flac", "320k", "128k"]
        );
        assert_eq!(track.quality, "臻品母带");
        assert_eq!(track.size_new, vec![52_000_000, 61_000_000, 72_000_000]);
    }

    #[test]
    fn special_tiers_only_appear_when_the_parser_emitted_them() {
        // size_new 全 0 且没有 vs：core 不会产出臻品三档，app 层也不能凭空补上。
        let payload = search_payload(json!([playable_track()]));
        let response = parse_qq_search_response(&payload, 0, 20).expect("payload should parse");
        let track = &response.results[0];
        assert_eq!(track.quality_ids, vec!["flac", "320k", "128k"]);
        assert_eq!(track.quality, "FLAC");
    }

    #[test]
    fn has_next_follows_meta_nextpage() {
        let full = search_payload(json!([playable_track(), fileless_track()]));
        // nextpage=2 > page=0 → 还有下一页。
        assert!(
            parse_qq_search_response(&full, 0, 20)
                .expect("payload should parse")
                .has_next
        );
        // nextpage=2 不大于 page=2 → 没有下一页（与是否满页无关）。
        assert!(
            !parse_qq_search_response(&full, 2, 20)
                .expect("payload should parse")
                .has_next
        );
    }

    #[test]
    fn has_next_is_false_on_the_last_page_even_when_it_is_full() {
        // 末页恰好满页：nextpage=-1 才是权威判据，满页不能推出还有下一页。
        let last = search_payload_with_next_page(json!([playable_track(), fileless_track()]), -1);
        assert!(
            !parse_qq_search_response(&last, 33, 2)
                .expect("payload should parse")
                .has_next
        );
        // meta 缺失时按 -1 处理，同样是 false。
        let missing = json!({
            "code": 0,
            (QQ_SERVICE_KEY): {
                "code": 0,
                "data": { "body": { "song": { "list": [playable_track()] } } }
            }
        });
        assert!(
            !parse_qq_search_response(&missing, 0, 1)
                .expect("payload should parse")
                .has_next
        );
    }

    #[test]
    fn non_zero_provider_code_is_reported() {
        let payload = json!({
            "code": 0,
            (QQ_SERVICE_KEY): { "code": 2001, "data": { "body": { "song": { "list": [] } } } }
        });
        let error = parse_qq_search_response(&payload, 0, 20).expect_err("risk control");
        assert!(error.contains("2001"));
    }

    #[test]
    fn page_size_must_stay_between_one_and_one_hundred() {
        assert!(search_qq("晴天", 0, 0).is_err());
        assert!(search_qq("晴天", 0, 101).is_err());
        assert!(search_qq("", 0, 20)
            .expect("empty keyword short-circuits")
            .results
            .is_empty());
    }

    #[test]
    fn localhost_search_signs_the_exact_body_bytes_it_posts() {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind localhost stub");
        let endpoint = format!(
            "http://{}/cgi-bin/musics.fcg",
            listener.local_addr().unwrap()
        );
        let server_body = search_payload(json!([playable_track()])).to_string();
        let response_body = server_body.clone();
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
            let length = headers
                .lines()
                .find_map(|line| {
                    line.to_ascii_lowercase()
                        .strip_prefix("content-length:")
                        .map(str::trim)
                        .and_then(|value| value.parse::<usize>().ok())
                })
                .expect("content length header");
            let mut body = vec![0u8; length];
            reader.read_exact(&mut body).expect("read request body");
            write!(
                stream,
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                response_body.len(),
                response_body
            )
            .expect("write HTTP response");
            (
                request_line,
                headers,
                String::from_utf8(body).expect("utf8 body"),
            )
        });

        let agent = ureq::AgentBuilder::new()
            .timeout_connect(Duration::from_secs(1))
            .timeout_read(Duration::from_secs(1))
            .timeout_write(Duration::from_secs(1))
            .build();
        let result =
            search_qq_with_agent(&agent, &endpoint, "晴天", 0, 20).expect("localhost response");
        let (request_line, headers, sent_body) = server.join().expect("server thread");

        assert!(request_line.starts_with("POST /cgi-bin/musics.fcg?sign=zzc"));
        // 关键断言：URL 里的 sign 必须等于对「实际发出的 body 字节」重算的签名。
        assert_eq!(
            request_line,
            format!(
                "POST /cgi-bin/musics.fcg?sign={} HTTP/1.1\r\n",
                zzc_sign(&sent_body)
            )
        );
        let lowered = headers.to_ascii_lowercase();
        assert!(lowered.contains("user-agent: qqmusic/2104583050"));
        assert!(lowered.contains("content-type: application/json"));
        assert!(lowered.contains("referer: https://y.qq.com/"));
        assert_eq!(result.results.len(), 1);
        assert_eq!(result.results[0].id, "0039MnYb0qxYhV");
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
}
