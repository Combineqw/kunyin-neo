//! Rust-owned normalization of complete Qishui track pages.
//!
//! The Electron host still owns the HTTP request and response envelope. It can
//! pass the raw track array here once per page instead of walking every row in
//! JavaScript. The output intentionally matches `QsMusicItem`'s camelCase DTO.

use std::collections::HashMap;

use serde_json::{Map, Number, Value};
use sha2::{Digest, Sha256};

pub const MAX_PAGE_BYTES: usize = 8 * 1024 * 1024;
pub const MAX_PAGE_ROWS: usize = 1_000;

fn member<'a>(value: &'a Value, key: &str) -> Option<&'a Value> {
    value.as_object()?.get(key)
}

fn record(value: &Value) -> bool {
    value.is_object()
}

fn js_text(value: Option<&Value>) -> String {
    match value {
        Some(Value::String(value)) => value.clone(),
        Some(Value::Number(value)) => value.to_string(),
        _ => String::new(),
    }
}

fn field_text(value: &Value, key: &str) -> String {
    js_text(member(value, key))
}

fn js_number(value: Option<&Value>) -> f64 {
    let Some(value) = value else {
        return 0.0;
    };
    let number = match value {
        Value::Number(value) => value.as_f64().unwrap_or(0.0),
        Value::String(value) => {
            let trimmed = value.trim();
            if trimmed.is_empty() {
                0.0
            } else {
                trimmed.parse::<f64>().unwrap_or(0.0)
            }
        }
        // The TypeScript parser first restricts values to strings and numbers
        // before calling Number(), so booleans, arrays, objects, and null map
        // to the empty string and then to zero.
        Value::Null | Value::Bool(_) | Value::Array(_) | Value::Object(_) => 0.0,
    };
    if number.is_finite() {
        number
    } else {
        0.0
    }
}

fn number_value(value: f64) -> Value {
    if value.is_finite()
        && value.fract() == 0.0
        && (i64::MIN as f64..=i64::MAX as f64).contains(&value)
    {
        return Value::Number(Number::from(value as i64));
    }
    Number::from_f64(value)
        .map(Value::Number)
        .unwrap_or_else(|| Value::Number(Number::from(0)))
}

fn js_timestamp(value: Option<&Value>) -> Option<String> {
    let release = js_number(value);
    if release <= 0.0 {
        return None;
    }
    let milliseconds = if release > 1e10 {
        release
    } else {
        release * 1000.0
    };
    Some(number_value(milliseconds).as_number()?.to_string())
}

fn safe_track_id(track_id: &str) -> u64 {
    let digest = Sha256::digest(track_id.as_bytes());
    digest[..6]
        .iter()
        .fold(0u64, |number, byte| (number << 8) | u64::from(*byte))
}

fn image_url(value: Option<&Value>, size: u32) -> Option<String> {
    let url = value.filter(|value| record(value))?;
    let urls = member(url, "urls")?.as_array()?;
    let base = urls
        .iter()
        .map(|value| js_text(Some(value)))
        .find(|value| !value.is_empty())?;
    if member(url, "need_complete_url") == Some(&Value::Bool(true)) || !base.ends_with('/') {
        return Some(base);
    }
    let uri = field_text(url, "uri");
    if uri.is_empty() {
        return None;
    }
    let template = field_text(url, "template_prefix");
    if !template.is_empty() {
        Some(format!("{base}{uri}~{template}-resize:{size}:{size}.jpg"))
    } else {
        Some(format!("{base}{uri}~c5_{size}x{size}.jpg"))
    }
}

fn quality_label(id: &str) -> &'static str {
    match id {
        "128k" => "普通音质 128K",
        "320k" => "高品音质 320K",
        "flac" => "无损音质 FLAC",
        "hires" => "无损音质 HiRes",
        "atmos" => "空间音频",
        _ => "",
    }
}

fn parse_qualities(track: &Value) -> Map<String, Value> {
    let mut raw = HashMap::<String, (f64, Option<f64>)>::new();
    if let Some(entries) = member(track, "bit_rates").and_then(Value::as_array) {
        for entry in entries.iter().filter(|entry| record(entry)) {
            let key = field_text(entry, "quality").to_lowercase();
            if key.is_empty() {
                continue;
            }
            let bit_rate = js_number(member(entry, "br"));
            let bitrate = (bit_rate > 0.0).then(|| (bit_rate / 1000.0).trunc());
            raw.insert(key, (js_number(member(entry, "size")), bitrate));
        }
    }

    let mappings: [(&str, &[&str]); 5] = [
        ("128k", &["higher", "medium"]),
        ("320k", &["highest"]),
        ("flac", &["lossless"]),
        ("hires", &["hi_res"]),
        ("atmos", &["spatial"]),
    ];
    let mut qualities = Map::new();
    for (id, keys) in mappings {
        let found = keys.iter().find_map(|key| raw.get(*key));
        if let Some((filesize, bitrate)) = found {
            let mut quality = Map::new();
            quality.insert("id".into(), Value::String(id.to_owned()));
            quality.insert("name".into(), Value::String(quality_label(id).to_owned()));
            quality.insert("filesize".into(), number_value(*filesize));
            if let Some(bitrate) = bitrate {
                quality.insert("bitrate".into(), number_value(*bitrate));
            }
            qualities.insert(id.to_owned(), Value::Object(quality));
        }
    }
    if qualities.is_empty() {
        for id in ["128k", "320k"] {
            qualities.insert(
                id.to_owned(),
                serde_json::json!({
                    "id": id,
                    "name": quality_label(id),
                    "filesize": 0
                }),
            );
        }
    }
    qualities
}

fn parse_singer(value: &Value) -> Option<Value> {
    if !record(value) {
        return None;
    }
    let name = field_text(value, "name");
    if name.is_empty() {
        return None;
    }
    let singer_id = field_text(value, "id");
    let mut singer = Map::new();
    singer.insert("name".into(), Value::String(name));
    if let Some(headimg) = image_url(member(value, "url_avatar"), 400) {
        singer.insert("headimg".into(), Value::String(headimg));
    }
    singer.insert(
        "singerId".into(),
        number_value(if singer_id.is_empty() {
            0.0
        } else {
            js_number(Some(&Value::String(singer_id.clone())))
        }),
    );
    if !singer_id.is_empty() {
        singer.insert("extra".into(), Value::String(singer_id));
    }
    Some(Value::Object(singer))
}

/// Parse a track item into the Electron `QsMusicItem` DTO. Invalid rows are skipped.
pub fn parse_track(value: &Value) -> Option<Value> {
    if !record(value) {
        return None;
    }
    let track_id = field_text(value, "id");
    let title = field_text(value, "name");
    if track_id.is_empty()
        || !track_id.bytes().all(|byte| byte.is_ascii_digit())
        || title.is_empty()
    {
        return None;
    }

    let singers = member(value, "artists")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(parse_singer)
        .collect::<Vec<_>>();
    let singer_names = singers
        .iter()
        .filter_map(|singer| singer.get("name").and_then(Value::as_str))
        .collect::<Vec<_>>();
    let album = member(value, "album").filter(|value| record(value));
    let cover = image_url(album.and_then(|album| member(album, "url_cover")), 800)
        .or_else(|| image_url(member(value, "url_cover"), 800))
        .unwrap_or_default();
    let album_id = album
        .map(|album| field_text(album, "id"))
        .unwrap_or_default();
    let album_name = album
        .map(|album| field_text(album, "name"))
        .unwrap_or_default();
    let mut item = Map::new();
    item.insert("type".into(), Value::String("qs".into()));
    item.insert(
        "id".into(),
        Value::Number(Number::from(safe_track_id(&track_id))),
    );
    item.insert("trackId".into(), Value::String(track_id));
    item.insert("title".into(), Value::String(title));
    item.insert(
        "artist".into(),
        Value::String(if singer_names.is_empty() {
            "Unknown".to_owned()
        } else {
            singer_names.join("、")
        }),
    );
    item.insert("album".into(), Value::String(album_name));
    item.insert("cover".into(), Value::String(cover));
    item.insert(
        "duration".into(),
        number_value(js_number(member(value, "duration"))),
    );
    item.insert("qualities".into(), Value::Object(parse_qualities(value)));
    if !album_id.is_empty() {
        item.insert("albumId".into(), Value::String(album_id));
    }
    if !singers.is_empty() {
        item.insert("singers".into(), Value::Array(singers));
    }
    let vid = field_text(value, "vid");
    if !vid.is_empty() {
        item.insert("vid".into(), Value::String(vid));
    }
    Some(Value::Object(item))
}

/// Map a Qishui album to the shared album catalog DTO.
pub fn parse_album(value: &Value) -> Option<Value> {
    if !record(value) {
        return None;
    }
    let id = field_text(value, "id");
    let name = field_text(value, "name");
    if id.is_empty() || name.is_empty() {
        return None;
    }
    let artists = member(value, "artists")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter(|artist| record(artist))
        .collect::<Vec<_>>();
    let artist_names = artists
        .iter()
        .map(|artist| field_text(artist, "name"))
        .filter(|name| !name.is_empty())
        .collect::<Vec<_>>();

    let mut album = Map::new();
    album.insert("source".into(), Value::String("qs".into()));
    album.insert("id".into(), Value::String(id));
    album.insert("name".into(), Value::String(name));
    if let Some(cover) = image_url(member(value, "url_cover"), 800) {
        album.insert("cover".into(), Value::String(cover));
    }
    if !artist_names.is_empty() {
        album.insert("artist".into(), Value::String(artist_names.join("、")));
    }
    if let Some(first_artist) = artists.first() {
        let artist_id = field_text(first_artist, "id");
        if !artist_id.is_empty() {
            album.insert("artistId".into(), Value::String(artist_id));
        }
    }
    if let Some(publish_time) = js_timestamp(member(value, "release_date")) {
        album.insert("publishTime".into(), Value::String(publish_time));
    }
    for (output, input) in [
        ("company", "company"),
        ("subType", "type"),
        ("description", "intro"),
    ] {
        let text = field_text(value, input);
        if !text.is_empty() {
            album.insert(output.into(), Value::String(text));
        }
    }
    album.insert(
        "total".into(),
        number_value(js_number(member(value, "count_tracks"))),
    );
    Some(Value::Object(album))
}

/// Map a Qishui artist to the shared artist catalog DTO.
pub fn parse_artist(value: &Value) -> Option<Value> {
    if !record(value) {
        return None;
    }
    let id = field_text(value, "id");
    let name = field_text(value, "name");
    if id.is_empty() || name.is_empty() {
        return None;
    }
    let mut artist = Map::new();
    artist.insert("source".into(), Value::String("qs".into()));
    artist.insert("id".into(), Value::String(id));
    artist.insert("name".into(), Value::String(name));
    if let Some(cover) = image_url(member(value, "url_avatar"), 600) {
        artist.insert("cover".into(), Value::String(cover));
    }
    artist.insert(
        "albumCount".into(),
        number_value(js_number(member(value, "count_albums"))),
    );
    artist.insert(
        "songCount".into(),
        number_value(js_number(member(value, "count_tracks"))),
    );
    let fans_count = member(value, "stats").and_then(|stats| member(stats, "count_collected"));
    artist.insert("fansCount".into(), number_value(js_number(fans_count)));
    let description = member(value, "artist_profile").and_then(|profile| member(profile, "intro"));
    let description = js_text(description);
    if !description.is_empty() {
        artist.insert("description".into(), Value::String(description));
    }
    Some(Value::Object(artist))
}

/// Map a Qishui playlist to the shared playlist catalog DTO.
pub fn parse_playlist(value: &Value) -> Option<Value> {
    if !record(value) {
        return None;
    }
    let id = field_text(value, "id");
    let title = field_text(value, "title");
    let name = if title.is_empty() {
        field_text(value, "public_title")
    } else {
        title
    };
    if id.is_empty() || name.is_empty() {
        return None;
    }
    let mut playlist = Map::new();
    playlist.insert("source".into(), Value::String("qs".into()));
    playlist.insert("id".into(), Value::String(id));
    playlist.insert("name".into(), Value::String(name));
    if let Some(cover) = image_url(member(value, "url_cover"), 800) {
        playlist.insert("cover".into(), Value::String(cover));
    }
    let description = field_text(value, "desc");
    if !description.is_empty() {
        playlist.insert("description".into(), Value::String(description));
    }
    let creator = member(value, "owner")
        .map(|owner| field_text(owner, "nickname"))
        .unwrap_or_default();
    if !creator.is_empty() {
        playlist.insert("creator".into(), Value::String(creator));
    }
    let play_count = member(value, "stats").and_then(|stats| member(stats, "count_played"));
    playlist.insert("playCount".into(), number_value(js_number(play_count)));
    playlist.insert(
        "total".into(),
        number_value(js_number(member(value, "count_tracks"))),
    );
    Some(Value::Object(playlist))
}

/// Parse a bounded page of catalog entries. Invalid records are skipped.
pub fn parse_catalog_batch(kind: &str, rows_json: &str) -> Result<String, String> {
    if rows_json.len() > MAX_PAGE_BYTES {
        return Err("汽水音乐目录页超过 8 MiB 限制".into());
    }
    let rows: Vec<Value> = serde_json::from_str(rows_json).map_err(|error| error.to_string())?;
    if rows.len() > MAX_PAGE_ROWS {
        return Err("汽水音乐目录页超过 1000 条限制".into());
    }
    let parse = match kind {
        "album" => parse_album,
        "artist" => parse_artist,
        "playlist" => parse_playlist,
        _ => return Err("不支持的汽水音乐目录类型".into()),
    };
    let result = rows.iter().filter_map(parse).collect::<Vec<_>>();
    serde_json::to_string(&result).map_err(|error| error.to_string())
}

/// Parse a bounded raw page of Qishui track records in one native call.
///
/// The output preserves page order and emits `null` for rows rejected by the
/// TypeScript-compatible item validator so the host can compact them without
/// changing which source records were invalid.
pub fn parse_track_batch(rows_json: &str) -> Result<String, String> {
    if rows_json.len() > MAX_PAGE_BYTES {
        return Err("汽水音乐歌曲页超过 8 MiB 限制".into());
    }
    let rows: Vec<Value> = serde_json::from_str(rows_json).map_err(|error| error.to_string())?;
    if rows.len() > MAX_PAGE_ROWS {
        return Err("汽水音乐歌曲页超过 1000 首限制".into());
    }
    let result = rows.iter().map(parse_track).collect::<Vec<_>>();
    serde_json::to_string(&result).map_err(|error| error.to_string())
}

#[cfg(test)]
mod tests {
    use serde_json::{json, Value};

    use super::{
        js_number, parse_album, parse_artist, parse_catalog_batch, parse_playlist, parse_track,
        parse_track_batch, safe_track_id, MAX_PAGE_BYTES, MAX_PAGE_ROWS,
    };

    fn track(id: &str) -> Value {
        json!({
            "id": id,
            "name": "汽水测试曲目",
            "duration": 205000,
            "artists": [{
                "id": "1234567890123456789",
                "name": "测试歌手",
                "url_avatar": { "urls": ["https://img.test/artist.jpg"] }
            }],
            "album": {
                "id": "1234567890123456790",
                "name": "测试专辑",
                "url_cover": {
                    "urls": ["https://img.test/"],
                    "uri": "cover/album",
                    "template_prefix": "c1"
                }
            },
            "bit_rates": [
                { "quality": "higher", "size": 1000, "br": 128000 },
                { "quality": "highest", "size": 3000, "br": 320000 },
                { "quality": "lossless", "size": 9000, "br": 1411000 },
                { "quality": "hi_res", "size": 14000, "br": 3000000 },
                { "quality": "spatial", "size": 16000, "br": 6000000 }
            ],
            "vid": "video-1"
        })
    }

    #[test]
    fn maps_complete_track_and_quality_page_to_qs_music_item_shape() {
        let item = parse_track(&track("72623859790382856")).unwrap();
        assert_eq!(item["type"], "qs");
        assert_eq!(item["trackId"], "72623859790382856");
        assert_eq!(item["id"], safe_track_id("72623859790382856"));
        assert!(item["id"].as_u64().unwrap() < 2_u64.pow(48));
        assert_eq!(item["title"], "汽水测试曲目");
        assert_eq!(item["artist"], "测试歌手");
        assert_eq!(item["album"], "测试专辑");
        assert_eq!(
            item["cover"],
            "https://img.test/cover/album~c1-resize:800:800.jpg"
        );
        assert_eq!(item["singers"][0]["headimg"], "https://img.test/artist.jpg");
        assert_eq!(item["singers"][0]["extra"], "1234567890123456789");
        let singer_id_number = "1234567890123456789".parse::<f64>().unwrap();
        assert_eq!(
            item["singers"][0]["singerId"].as_f64(),
            Some(singer_id_number)
        );
        assert_eq!(item["qualities"]["128k"]["name"], "普通音质 128K");
        assert_eq!(item["qualities"]["128k"]["bitrate"], 128);
        assert_eq!(item["qualities"]["hires"]["bitrate"], 3000);
        assert_eq!(item["qualities"]["atmos"]["name"], "空间音频");
        assert_eq!(item["albumId"], "1234567890123456790");
        assert_eq!(item["duration"], 205000);
        assert_eq!(item["vid"], "video-1");
    }

    #[test]
    fn preserves_distinct_snowflakes_that_round_to_the_same_javascript_number() {
        let first = "9007199254740992";
        let second = "9007199254740993";
        assert_eq!(
            first.parse::<f64>().unwrap(),
            second.parse::<f64>().unwrap()
        );
        assert_ne!(safe_track_id(first), safe_track_id(second));
        assert_eq!(parse_track(&track(first)).unwrap()["trackId"], first);
        assert_eq!(parse_track(&track(second)).unwrap()["trackId"], second);
    }

    #[test]
    fn skips_invalid_rows_and_keeps_fallback_quality_shape() {
        assert!(parse_track(&json!({ "id": "not-numeric", "name": "Bad" })).is_none());
        assert!(parse_track(&json!({ "id": "1", "name": "" })).is_none());
        assert!(parse_track(&json!(null)).is_none());
        let mut minimal = track("1");
        minimal.as_object_mut().unwrap().remove("bit_rates");
        let item = parse_track(&minimal).unwrap();
        assert_eq!(item["qualities"]["128k"]["filesize"], 0);
        assert_eq!(item["qualities"]["320k"]["name"], "高品音质 320K");
    }

    #[test]
    fn bounds_json_page_size_and_input_bytes() {
        assert!(parse_track_batch(&format!(
            "{}",
            json!(vec![json!({"id":"1","name":"ok"}); MAX_PAGE_ROWS + 1])
        ))
        .is_err());
        assert!(parse_track_batch(&" ".repeat(MAX_PAGE_BYTES + 1)).is_err());
        let output = parse_track_batch(&json!([track("1"), { "id": "bad" }]).to_string()).unwrap();
        let parsed: Value = serde_json::from_str(&output).unwrap();
        assert_eq!(parsed[0]["trackId"], "1");
        assert!(parsed[1].is_null());
    }

    #[test]
    fn maps_album_artist_and_playlist_catalog_records() {
        let album = json!({
            "id": "9007199254740993",
            "name": "专辑名称",
            "release_date": 1730000000_i64,
            "count_tracks": "12",
            "company": "唱片公司",
            "type": "录音室专辑",
            "intro": "专辑简介",
            "artists": [{ "id": "9007199254740994", "name": "歌手甲" }, { "name": "歌手乙" }],
            "url_cover": { "urls": ["https://img.test/"], "uri": "album", "template_prefix": "c1" }
        });
        let parsed_album = parse_album(&album).unwrap();
        assert_eq!(parsed_album["source"], "qs");
        assert_eq!(parsed_album["id"], "9007199254740993");
        assert_eq!(parsed_album["artist"], "歌手甲、歌手乙");
        assert_eq!(parsed_album["artistId"], "9007199254740994");
        assert_eq!(parsed_album["publishTime"], "1730000000000");
        assert_eq!(
            parsed_album["cover"],
            "https://img.test/album~c1-resize:800:800.jpg"
        );
        assert_eq!(parsed_album["total"], 12);

        let artist = json!({
            "id": "9007199254740994",
            "name": "歌手甲",
            "count_albums": 6,
            "count_tracks": 42,
            "stats": { "count_collected": 1234 },
            "artist_profile": { "intro": "歌手简介" },
            "url_avatar": { "urls": ["https://img.test/artist.jpg"] }
        });
        let parsed_artist = parse_artist(&artist).unwrap();
        assert_eq!(parsed_artist["source"], "qs");
        assert_eq!(parsed_artist["cover"], "https://img.test/artist.jpg");
        assert_eq!(parsed_artist["albumCount"], 6);
        assert_eq!(parsed_artist["songCount"], 42);
        assert_eq!(parsed_artist["fansCount"], 1234);
        assert_eq!(parsed_artist["description"], "歌手简介");

        let playlist = json!({
            "id": "9007199254740995",
            "public_title": "公开歌单",
            "count_tracks": 18,
            "desc": "歌单简介",
            "owner": { "nickname": "创建者" },
            "stats": { "count_played": 27 },
            "url_cover": { "urls": ["https://img.test/playlist.jpg"] }
        });
        let parsed_playlist = parse_playlist(&playlist).unwrap();
        assert_eq!(parsed_playlist["source"], "qs");
        assert_eq!(parsed_playlist["name"], "公开歌单");
        assert_eq!(parsed_playlist["creator"], "创建者");
        assert_eq!(parsed_playlist["playCount"], 27);
        assert_eq!(parsed_playlist["total"], 18);
    }

    #[test]
    fn catalog_batch_skips_invalid_entries_and_rejects_bad_kind_or_bounds() {
        let rows = json!([
            { "id": "1", "name": "有效专辑", "count_tracks": 3 },
            { "id": "2" },
            null
        ]);
        let output = parse_catalog_batch("album", &rows.to_string()).unwrap();
        let parsed: Value = serde_json::from_str(&output).unwrap();
        assert_eq!(parsed.as_array().unwrap().len(), 1);
        assert_eq!(parsed[0]["name"], "有效专辑");
        assert!(parse_catalog_batch("track", "[]").is_err());
        assert!(parse_catalog_batch("album", &" ".repeat(MAX_PAGE_BYTES + 1)).is_err());
        assert!(parse_catalog_batch(
            "artist",
            &json!(vec![json!({"id":"1","name":"artist"}); MAX_PAGE_ROWS + 1]).to_string()
        )
        .is_err());
    }

    #[test]
    fn number_conversion_matches_the_typescript_qs_parser_for_non_scalars() {
        assert_eq!(js_number(Some(&json!(true))), 0.0);
        assert_eq!(js_number(Some(&json!([7]))), 0.0);
        assert_eq!(js_number(Some(&json!({ "value": 7 }))), 0.0);
        assert_eq!(js_number(Some(&json!(" 12.5 "))), 12.5);
    }
}
