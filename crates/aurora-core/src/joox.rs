//! JOOX payload parsing. HTTP, credentials, and scheduling remain host-owned.
//!
//! The compatibility boundary is JSON data from the provider. In particular,
//! strings use Node's forgiving base64 rules rather than a strict decoder.

use serde_json::{json, Map, Number, Value};

const MAX_INPUT_BYTES: usize = 8 * 1024 * 1024;
const MAX_DECODED_BYTES: usize = 1024 * 1024;
const MAX_BASE64_UNITS: usize = MAX_DECODED_BYTES.div_ceil(3) * 4;

const QUALITIES: [(&str, &str, &str); 6] = [
    ("128", "128k", "普通音质 128K"),
    ("320", "320k", "高品音质 320K"),
    ("flac", "flac", "无损音质 FLAC"),
    ("hires", "hires", "无损音质 HiRes"),
    ("master_tape", "master", "臻品母带"),
    ("stereo_atmos", "atmos", "臻品全景声"),
];

fn field<'a>(value: &'a Value, key: &str) -> Option<&'a Value> {
    match value {
        Value::Object(object) => object.get(key),
        Value::Array(values) => key
            .parse::<usize>()
            .ok()
            .and_then(|index| values.get(index)),
        _ => None,
    }
}

fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(value) => *value,
        Value::Number(value) => value.as_f64().is_some_and(|number| number != 0.0),
        Value::String(value) => !value.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

fn string(value: &Value) -> String {
    match value {
        Value::Null => "null".into(),
        Value::Bool(value) => value.to_string(),
        Value::Number(value) => {
            let number = value.as_f64().unwrap_or(0.0);
            if number == 0.0 {
                "0".into()
            } else if number.fract() == 0.0 && number.abs() < 1e21 {
                format!("{number:.0}")
            } else {
                value.to_string()
            }
        }
        Value::String(value) => value.clone(),
        Value::Array(values) => values
            .iter()
            .map(|value| {
                if value.is_null() {
                    String::new()
                } else {
                    string(value)
                }
            })
            .collect::<Vec<_>>()
            .join(","),
        Value::Object(_) => "[object Object]".into(),
    }
}

fn js_space(character: char) -> bool {
    matches!(
        character,
        '\u{0009}'..='\u{000d}'
            | '\u{0020}'
            | '\u{00a0}'
            | '\u{1680}'
            | '\u{2000}'..='\u{200a}'
            | '\u{2028}'
            | '\u{2029}'
            | '\u{202f}'
            | '\u{205f}'
            | '\u{3000}'
            | '\u{feff}'
    )
}

// Number accepts unsigned 0x/0o/0b integers. Keep the first 53 significant bits
// and round the remainder once, including ties, rather than accumulating f64
// digits and rounding repeatedly for long provider IDs.
fn radix_number(digits: &str, radix: u32, width: usize) -> Option<f64> {
    if digits.is_empty() {
        return None;
    }
    let mut bits = Vec::with_capacity(digits.len().saturating_mul(width));
    for character in digits.chars() {
        let digit = character.to_digit(radix)?;
        for shift in (0..width).rev() {
            bits.push((digit >> shift) & 1);
        }
    }
    let Some(first) = bits.iter().position(|bit| *bit != 0) else {
        return Some(0.0);
    };
    let bits = &bits[first..];
    let mut head = 0_u64;
    for bit in bits.iter().take(53) {
        head = (head << 1) | u64::from(*bit);
    }
    if bits.len() <= 53 {
        return Some(head as f64);
    }
    if bits[53] == 1 && (head & 1 == 1 || bits[54..].contains(&1)) {
        head += 1;
    }
    let exponent = bits.len() - 53;
    if exponent > 1024 {
        return Some(f64::INFINITY);
    }
    Some(head as f64 * 2_f64.powi(exponent as i32))
}

fn number_text(value: &str) -> Option<f64> {
    let value = value.trim_matches(js_space);
    if value.is_empty() {
        return Some(0.0);
    }
    if value.starts_with("0x") || value.starts_with("0X") {
        return radix_number(&value[2..], 16, 4);
    }
    if value.starts_with("0o") || value.starts_with("0O") {
        return radix_number(&value[2..], 8, 3);
    }
    if value.starts_with("0b") || value.starts_with("0B") {
        return radix_number(&value[2..], 2, 1);
    }
    // Rust's float parser accepts ASCII whitespace only after trimming; the JS
    // whitespace set above deliberately excludes U+0085, unlike str::trim().
    value.parse::<f64>().ok()
}

fn number(value: Option<&Value>, default: f64) -> f64 {
    let parsed = match value {
        None | Some(Value::Null) => return default,
        Some(Value::Bool(value)) => Some(u8::from(*value) as f64),
        Some(Value::Number(value)) => value.as_f64(),
        Some(Value::String(value)) => number_text(value),
        Some(Value::Array(value)) => number_text(&string(&Value::Array(value.clone()))),
        Some(Value::Object(_)) => None,
    };
    parsed.filter(|value| value.is_finite()).unwrap_or(default)
}

fn number_json(value: f64) -> Value {
    if value == 0.0 {
        return Value::Number(Number::from(0));
    }
    if value.is_finite()
        && value.fract() == 0.0
        && value >= i64::MIN as f64
        && value < i64::MAX as f64
    {
        return Value::Number(Number::from(value as i64));
    }
    Number::from_f64(value)
        .map(Value::Number)
        .unwrap_or(Value::Null)
}

fn byte(value: &Value) -> u8 {
    let value = number(Some(value), 0.0).trunc();
    value.rem_euclid(256.0) as u8
}

fn buffer_array(value: &Value) -> Option<Vec<u8>> {
    match value {
        Value::Array(values) if values.len() <= MAX_DECODED_BYTES => {
            Some(values.iter().map(byte).collect())
        }
        Value::Array(_) => None,
        Value::Object(object) => {
            if let Some(length) = object.get("length") {
                // Node treats a non-number length as an empty array-like input.
                let length = length.as_f64().unwrap_or(0.0).max(0.0).trunc() as usize;
                if length > MAX_DECODED_BYTES {
                    return None;
                }
                let mut bytes = Vec::with_capacity(length.min(4096));
                for index in 0..length {
                    bytes.push(object.get(&index.to_string()).map(byte).unwrap_or(0));
                }
                return Some(bytes);
            }
            if object.get("type").and_then(Value::as_str) == Some("Buffer") {
                return object
                    .get("data")
                    .and_then(Value::as_array)
                    .filter(|values| values.len() <= MAX_DECODED_BYTES)
                    .map(|values| values.iter().map(byte).collect());
            }
            None
        }
        _ => None,
    }
}

fn base64_bytes(value: &str) -> Option<Vec<u8>> {
    if value.encode_utf16().count() > MAX_BASE64_UNITS {
        return None;
    }
    let mut bytes = Vec::with_capacity(value.len().saturating_mul(3) / 4);
    let mut pending = 0_u32;
    let mut count = 0;
    // Buffer's UTF-16 path uses the low byte of each code unit. Thus U+0141
    // behaves as 'A', and the high surrogate of many emoji behaves as '='.
    for unit in value.encode_utf16() {
        let character = unit as u8;
        let digit = match character {
            b'A'..=b'Z' => character - b'A',
            b'a'..=b'z' => character - b'a' + 26,
            b'0'..=b'9' => character - b'0' + 52,
            b'+' | b'-' => 62,
            b'/' | b'_' => 63,
            b'=' => break,
            _ => continue,
        };
        pending = (pending << 6) | u32::from(digit);
        count += 6;
        if count >= 8 {
            count -= 8;
            bytes.push((pending >> count) as u8);
            if bytes.len() > MAX_DECODED_BYTES {
                return None;
            }
            pending &= (1 << count) - 1;
        }
    }
    Some(bytes)
}

fn decode_base64(value: Option<&Value>) -> Value {
    let Some(value) = value else {
        return Value::String(String::new());
    };
    if !truthy(value) {
        return Value::String(String::new());
    }
    let bytes = match value {
        Value::String(value) => base64_bytes(value),
        other => buffer_array(other),
    };
    match bytes {
        Some(bytes) => Value::String(String::from_utf8_lossy(&bytes).into_owned()),
        // Preserve the old catch { return s } for JSON types Buffer rejects.
        None => value.clone(),
    }
}

fn parse_track(value: &Value) -> Value {
    if !truthy(value) {
        return Value::Null;
    }
    let id = number(field(value, "songid"), 0.0);
    let mid = field(value, "songmid").filter(|value| truthy(value));
    if id == 0.0 || mid.is_none() {
        return Value::Null;
    }
    let singer_names: Vec<Value> = field(value, "singerInfo")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .map(|singer| decode_base64(field(singer, "singername")))
        .filter(truthy)
        .collect();
    let artist = if singer_names.is_empty() {
        decode_base64(field(value, "singername"))
    } else {
        Value::String(
            singer_names
                .iter()
                .map(string)
                .collect::<Vec<_>>()
                .join("、"),
        )
    };
    let kbps = field(value, "kbps_map")
        .filter(|value| !value.is_null())
        .map(string)
        .and_then(|value| serde_json::from_str::<Value>(&value).ok())
        .unwrap_or(Value::Null);
    let mut qualities = Map::new();
    for (api, id, name) in QUALITIES {
        let size = number(field(&kbps, api), 0.0);
        if size > 0.0 {
            qualities.insert(
                id.into(),
                json!({"id": id, "name": name, "filesize": number_json(size)}),
            );
        }
    }
    json!({
        "type": "joox",
        "id": number_json(id),
        "title": decode_base64(field(value, "songname")),
        "artist": artist,
        "album": decode_base64(field(value, "albumname")),
        "cover": field(value, "album_url").filter(|value| !value.is_null()).cloned().unwrap_or(Value::String(String::new())),
        "duration": number_json(number(field(value, "playtime"), 0.0) * 1000.0),
        "qualities": qualities,
        "mid": mid.cloned().unwrap_or(Value::Null)
    })
}

pub fn parse_track_json(input: &str) -> Result<String, String> {
    if input.len() > MAX_INPUT_BYTES {
        return Err("JOOX 响应超过 8 MiB 限制".into());
    }
    let value: Value = serde_json::from_str(input).map_err(|error| error.to_string())?;
    serde_json::to_string(&parse_track(&value)).map_err(|error| error.to_string())
}

pub fn parse_search_page_json(input: &str, page: f64, size: f64) -> Result<String, String> {
    if input.len() > MAX_INPUT_BYTES {
        return Err("JOOX 响应超过 8 MiB 限制".into());
    }
    let value: Value = serde_json::from_str(input).map_err(|error| error.to_string())?;
    let sum = number(field(&value, "sum"), 0.0);
    let mut result = Vec::new();
    let aggregations = field(&value, "song_aggregation_list").and_then(Value::as_array);
    if let Some(aggregations) = aggregations {
        for aggregation in aggregations {
            let Some(items) = field(aggregation, "item_list").and_then(Value::as_array) else {
                continue;
            };
            for item in items {
                let parsed = field(item, "song_info")
                    .map(parse_track)
                    .unwrap_or(Value::Null);
                if !parsed.is_null() {
                    result.push(parsed);
                }
            }
        }
    }
    let has_next = aggregations.is_some_and(|items| !items.is_empty())
        && page * size + (result.len() as f64) < sum;
    serde_json::to_string(&json!({
        "source": "joox", "hasNext": has_next,
        "page": number_json(page), "size": number_json(size), "result": result
    }))
    .map_err(|error| error.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn song() -> Value {
        json!({"songid": "42", "songmid": "jx-42", "songname": "5Lit5paH", "albumname": "U291bmQ=", "singername": "QXJ0aXN0", "playtime": "187.5", "kbps_map": "{\"128\":100,\"320\":\"200\",\"flac\":300,\"hires\":400,\"master_tape\":500,\"stereo_atmos\":600}"})
    }

    #[test]
    fn track_maps_all_six_qualities_and_metadata() {
        let parsed = parse_track(&song());
        assert_eq!(parsed["title"], "中文");
        assert_eq!(parsed["artist"], "Artist");
        assert_eq!(parsed["album"], "Sound");
        assert_eq!(parsed["duration"], 187500);
        assert_eq!(parsed["qualities"].as_object().unwrap().len(), 6);
        assert_eq!(parsed["qualities"]["atmos"]["filesize"], 600);
        assert!(parsed.get("singers").is_none());
    }

    #[test]
    fn forgiving_base64_matches_node_examples() {
        for (input, expected) in [
            ("SGV!sbG8", "Hello"),
            ("SGVsbG8", "Hello"),
            ("SGVsbG8=trailer", "Hello"),
            ("_w", "�"),
            ("Y", ""),
            ("wyg=", "�("),
            ("5L it\n5paH", "中文"),
            ("SGVsbG8Ł", "Hello\0"),
            ("SGVsbG8😄", "Hello"),
        ] {
            assert_eq!(decode_base64(Some(&json!(input))), expected, "{input}");
        }
    }

    #[test]
    fn json_buffer_inputs_keep_node_fallback_semantics() {
        assert_eq!(
            decode_base64(Some(&json!([65, 256, -1, 1.9, "66", null]))),
            "A\0�\u{1}B\0"
        );
        assert_eq!(
            decode_base64(Some(&json!({"length":2,"0":65,"1":66}))),
            "AB"
        );
        assert_eq!(decode_base64(Some(&json!({"length":"2","0":65}))), "");
        assert_eq!(
            decode_base64(Some(&json!({"type":"Buffer","data":[65,255]}))),
            "A�"
        );
        assert_eq!(decode_base64(Some(&json!(123))), 123);
    }

    #[test]
    fn numbers_keep_js_radices_whitespace_and_array_coercion() {
        for (value, expected) in [
            (json!("0x10"), 16.0),
            (json!("0b101"), 5.0),
            (json!("0o10"), 8.0),
            (json!("\u{feff} 3 \u{feff}"), 3.0),
            (json!([null]), 0.0),
            (json!([[true]]), 0.0),
            (json!(["12"]), 12.0),
            (json!("\u{85}12"), 0.0),
            (json!("0x20000000000001"), 9007199254740992.0),
            (json!("0x20000000000003"), 9007199254740996.0),
        ] {
            assert_eq!(number(Some(&value), 0.0), expected, "{value}");
        }
    }

    #[test]
    fn null_kbps_cannot_discard_a_valid_track() {
        for kbps in [
            json!("null"),
            json!("false"),
            json!("3"),
            json!("[]"),
            json!(null),
            json!("bad"),
        ] {
            let mut item = song();
            item["kbps_map"] = kbps;
            let parsed = parse_track(&item);
            assert_eq!(parsed["id"], 42);
            assert_eq!(parsed["qualities"], json!({}));
        }
    }

    #[test]
    fn aggregation_preserves_order_duplicates_and_result_count_pagination() {
        let first = song();
        let mut second = song();
        second["songid"] = json!(43);
        second["kbps_map"] = json!("null");
        let input = json!({"sum":4,"song_aggregation_list":[null,{"item_list":false},{"item_list":[null,{"song_info":first},{"song_info":{}},{"song_info":second}]},{"item_list":[{"song_info":first}]}]});
        let parsed: Value =
            serde_json::from_str(&parse_search_page_json(&input.to_string(), 0.0, 20.0).unwrap())
                .unwrap();
        assert_eq!(
            parsed["result"]
                .as_array()
                .unwrap()
                .iter()
                .map(|item| item["id"].as_i64().unwrap())
                .collect::<Vec<_>>(),
            vec![42, 43, 42]
        );
        assert_eq!(parsed["hasNext"], true);
        let next: Value =
            serde_json::from_str(&parse_search_page_json(&input.to_string(), 1.0, 20.0).unwrap())
                .unwrap();
        assert_eq!(next["hasNext"], false);
    }

    #[test]
    fn malformed_payloads_are_empty_but_invalid_json_is_an_error() {
        for input in ["null", "false", "[]", "{}", "{\"sum\":100}"] {
            assert_eq!(parse_track_json(input).unwrap(), "null");
            let page: Value =
                serde_json::from_str(&parse_search_page_json(input, 2.0, 20.0).unwrap()).unwrap();
            assert_eq!(
                page,
                json!({"source":"joox","hasNext":false,"page":2,"size":20,"result":[]})
            );
        }
        assert!(parse_track_json("{").is_err());
        assert!(parse_search_page_json("{", 0.0, 20.0).is_err());
    }

    #[test]
    fn forged_lengths_and_oversized_decodes_return_the_original_json_value() {
        for value in [
            json!({"length": 1e100}),
            json!({"length": 1048577}),
            json!({"length": "999999999999"}),
        ] {
            let decoded = decode_base64(Some(&value));
            if value["length"].is_string() {
                assert_eq!(decoded, "");
            } else {
                assert_eq!(decoded, value);
            }
        }
        let oversized = Value::String("A".repeat(MAX_BASE64_UNITS + 1));
        assert_eq!(decode_base64(Some(&oversized)), oversized);
        let boundary = Value::String("A".repeat(MAX_BASE64_UNITS));
        assert_eq!(
            decode_base64(Some(&boundary)),
            boundary,
            "actual decode would exceed 1 MiB by two bytes"
        );
    }

    #[test]
    fn json_input_is_bounded_before_parsing() {
        let oversized = " ".repeat(MAX_INPUT_BYTES + 1);
        assert_eq!(
            parse_track_json(&oversized).unwrap_err(),
            "JOOX 响应超过 8 MiB 限制"
        );
        assert_eq!(
            parse_search_page_json(&oversized, 0.0, 20.0).unwrap_err(),
            "JOOX 响应超过 8 MiB 限制"
        );
    }
}
