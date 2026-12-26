//! LX Music song/list wire codec (Rust port of sync/codec.ts).
//!
//! Output JSON key order mirrors the TypeScript object literals exactly, and
//! `None` optional fields are omitted just like `JSON.stringify` drops keys whose
//! value is `undefined`.

use serde_json::{Map, Value};

use super::js::{
    is_js_space, is_safe_integer, js_to_number, js_to_string, js_trim, js_truthy, member,
    number_to_string, number_to_value, object_value, str_coerce,
};

const QUALITY_SPECS: [(&str, &str); 7] = [
    ("128k", "普通音质 128K"),
    ("320k", "高品音质 320K"),
    ("flac", "无损音质 FLAC"),
    ("hires", "无损音质 HiRes"),
    ("master", "臻品母带"),
    ("atmos", "臻品全景声"),
    ("atmos_plus", "臻品全景声 2.0"),
];

fn is_array_index_key(key: &str) -> Option<u32> {
    if key.is_empty() || !key.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    if key.len() > 1 && key.starts_with('0') {
        return None;
    }
    let value: u64 = key.parse().ok()?;
    if value < u64::from(u32::MAX) {
        Some(value as u32)
    } else {
        None
    }
}

/// `Object.entries(obj)` order: canonical integer-index keys first (ascending),
/// then remaining string keys in insertion order. Non-object/array values yield
/// an empty iterator over meaningful quality entries.
pub fn object_entries(value: Option<&Value>) -> Vec<(String, &Value)> {
    match value {
        Some(Value::Object(map)) => {
            let mut indexed: Vec<(u32, &String, &Value)> = Vec::new();
            let mut rest: Vec<(&String, &Value)> = Vec::new();
            for (k, v) in map.iter() {
                match is_array_index_key(k) {
                    Some(index) => indexed.push((index, k, v)),
                    None => rest.push((k, v)),
                }
            }
            indexed.sort_by_key(|entry| entry.0);
            indexed
                .into_iter()
                .map(|(_, k, v)| (k.clone(), v))
                .chain(rest.into_iter().map(|(k, v)| (k.clone(), v)))
                .collect()
        }
        Some(Value::Array(items)) => items
            .iter()
            .enumerate()
            .map(|(index, value)| (index.to_string(), value))
            .collect(),
        _ => Vec::new(),
    }
}

fn reoder_integer_keys(map: &mut Map<String, Value>) {
    if map.keys().all(|key| is_array_index_key(key).is_none()) {
        return;
    }
    let entries = std::mem::take(map);
    let mut pairs: Vec<(String, Value)> = entries.into_iter().collect();
    // JS object own-key order puts array indices first; stable sort keeps rest.
    pairs.sort_by_key(|(key, _)| {
        (
            is_array_index_key(key).is_none(),
            is_array_index_key(key).unwrap_or(0),
        )
    });
    for (key, value) in pairs {
        map.insert(key, value);
    }
}

fn canonicalize_value(value: &mut Value) {
    match value {
        Value::Object(map) => {
            for child in map.values_mut() {
                canonicalize_value(child);
            }
            reoder_integer_keys(map);
        }
        Value::Array(items) => {
            for child in items.iter_mut() {
                canonicalize_value(child);
            }
        }
        _ => {}
    }
}

fn parse_size_string(text: &str) -> f64 {
    let trimmed = js_trim(text);
    let chars: Vec<char> = trimmed.chars().collect();
    let mut start = None;
    for (index, ch) in chars.iter().enumerate() {
        if ch.is_ascii_digit() {
            start = Some(index);
            break;
        }
    }
    let Some(mut i) = start else {
        return 0.0;
    };
    let digits_start = i;
    while i < chars.len() && chars[i].is_ascii_digit() {
        i += 1;
    }
    if i < chars.len() && chars[i] == '.' && i + 1 < chars.len() && chars[i + 1].is_ascii_digit() {
        i += 1;
        while i < chars.len() && chars[i].is_ascii_digit() {
            i += 1;
        }
    }
    let number_text: String = chars[digits_start..i].iter().collect();
    while i < chars.len() && is_js_space(chars[i]) {
        i += 1;
    }
    let unit_start = i;
    while i < chars.len() && chars[i].is_ascii_alphabetic() {
        i += 1;
    }
    let unit: String = chars[unit_start..i]
        .iter()
        .map(|c| c.to_ascii_uppercase())
        .collect();
    let Ok(num) = number_text.parse::<f64>() else {
        return 0.0;
    };
    if !num.is_finite() {
        return 0.0;
    }
    let mul = match unit.as_str() {
        "KB" => 1024.0,
        "MB" => 1024.0 * 1024.0,
        "GB" => 1024.0 * 1024.0 * 1024.0,
        _ => 1.0,
    };
    (num * mul).trunc()
}

fn parse_interval(value: Option<&Value>) -> f64 {
    let Some(raw) = str_coerce(value) else {
        return 0.0;
    };
    if raw.is_empty() {
        return 0.0;
    }
    let parts: Vec<&str> = raw.split(':').collect();
    if parts.len() == 2 {
        return js_or_zero_num(js_number_text(parts[0])) * 60_000.0
            + js_or_zero_num(js_number_text(parts[1])) * 1000.0;
    }
    if parts.len() == 3 {
        let total = js_or_zero_num(js_number_text(parts[0])) * 3600.0
            + js_or_zero_num(js_number_text(parts[1])) * 60.0
            + js_or_zero_num(js_number_text(parts[2]));
        return total * 1000.0;
    }
    0.0
}

fn js_number_text(text: &str) -> f64 {
    super::js::js_number_from_text(text)
}

fn js_or_zero_num(number: f64) -> f64 {
    if number.is_nan() || number == 0.0 {
        0.0
    } else {
        number
    }
}

fn as_long(value: Option<&Value>) -> Option<Value> {
    match value {
        Some(Value::Number(number)) => {
            let n = number.as_f64().unwrap_or(f64::NAN);
            if is_safe_integer(n) {
                Some(number_to_value(n))
            } else {
                None
            }
        }
        Some(Value::String(text)) => {
            let s = js_trim(text);
            let digits = s.strip_prefix('-').unwrap_or(s);
            if digits.is_empty() || !digits.bytes().all(|b| b.is_ascii_digit()) {
                return None;
            }
            let n: f64 = s.parse().ok()?;
            if is_safe_integer(n) {
                Some(number_to_value(n))
            } else {
                None
            }
        }
        _ => None,
    }
}

fn as_id_string(value: Option<&Value>) -> Option<String> {
    match value {
        None | Some(Value::Null) => None,
        Some(Value::Number(number)) => {
            let s = number_to_string(number.as_f64().unwrap_or(0.0).trunc());
            if s != "0" {
                Some(s)
            } else {
                None
            }
        }
        Some(Value::String(text)) => {
            let s = js_trim(text);
            if s.is_empty() {
                None
            } else {
                Some(s.to_owned())
            }
        }
        _ => None,
    }
}

fn str_non_blank(value: Option<&Value>) -> Option<String> {
    str_coerce(value).filter(|s| !js_trim(s).is_empty())
}

fn quality_slot_id(key: &str) -> Option<&'static str> {
    match key {
        "128k" => Some("128k"),
        "320k" => Some("320k"),
        "flac" => Some("flac"),
        "flac24bit" | "hires" => Some("hires"),
        "master" => Some("master"),
        "atmos" => Some("atmos"),
        "atmos_plus" => Some("atmos_plus"),
        _ => None,
    }
}

fn quality_name(id: &str) -> &'static str {
    QUALITY_SPECS
        .iter()
        .find(|(key, _)| *key == id)
        .map(|(_, name)| *name)
        .unwrap_or("")
}

fn quality_bitrate(id: &str) -> Option<u32> {
    match id {
        "128k" => Some(128),
        "320k" => Some(320),
        "flac" => Some(2000),
        "hires" => Some(4000),
        "master" => Some(20900),
        _ => None,
    }
}

fn parse_qualities(meta: &Value, mode: &str) -> Map<String, Value> {
    let mut out = Map::new();
    let qs = member(meta, "_qualitys");
    if qs.is_none() {
        return out;
    }
    for (key, entry) in object_entries(qs) {
        if !entry.is_object() && !entry.is_array() {
            continue;
        }
        let mapped = quality_slot_id(&key);
        let Some(id) = mapped else { continue };
        let disp = str_coerce(member(entry, "size"));
        let size = match &disp {
            Some(text) if !text.is_empty() => parse_size_string(text),
            _ => 0.0,
        };
        let mut item = Vec::new();
        item.push(("id", Value::String(id.to_owned())));
        item.push(("name", Value::String(quality_name(id).to_owned())));
        item.push(("filesize", number_to_value(size)));
        if mode == "qq" {
            let media_mid = str_coerce(member(meta, "strMediaMid")).unwrap_or_default();
            item.push(("mediaInfo", Value::String(media_mid)));
        } else if mode == "kg" {
            if let Some(bitrate) = quality_bitrate(id) {
                item.push(("bitrate", Value::Number(bitrate.into())));
            }
            if let Some(hash) = str_non_blank(member(entry, "hash")) {
                item.push(("hash", Value::String(hash)));
            }
        }
        if let Some(disp) = disp {
            item.push(("displaySize", Value::String(disp)));
        }
        out.insert(id.to_owned(), object_value(item));
    }
    // JS out["hires"] overwrites the first-inserted position; IndexMap does the same.
    out
}

pub fn song_from_json_value(input: &Value) -> Option<Value> {
    let source = str_coerce(member(input, "source"))?;
    let title = str_coerce(member(input, "name"))?;
    if source.is_empty() {
        return None;
    }
    let artist = str_coerce(member(input, "singer")).unwrap_or_else(|| "Unknown".into());
    let duration = number_to_value(parse_interval(member(input, "interval")));
    let meta = member(input, "meta")?;
    if !meta.is_object() && !meta.is_array() {
        return None;
    }
    let album = Value::String(str_coerce(member(meta, "albumName")).unwrap_or_default());
    let cover = Value::String(str_coerce(member(meta, "picUrl")).unwrap_or_default());
    let album_id = as_id_string(member(meta, "albumId")).map(Value::String);

    match source.as_str() {
        "tx" => {
            let id = as_long(member(meta, "id"))?;
            let media_mid = str_coerce(member(meta, "strMediaMid")).unwrap_or_default();
            let qualities = Value::Object(parse_qualities(meta, "qq"));
            let mut fields = vec![
                ("type", Value::String("qq".into())),
                ("id", id),
                ("title", Value::String(title)),
                ("artist", Value::String(artist)),
                ("album", album),
                ("cover", cover),
                ("duration", duration),
                ("qualities", qualities),
                (
                    "mid",
                    Value::String(str_coerce(member(meta, "songId")).unwrap_or_default()),
                ),
                (
                    "albumMid",
                    Value::String(str_coerce(member(meta, "albumMid")).unwrap_or_default()),
                ),
                ("mediaMid", Value::String(media_mid)),
                ("vs", Value::Array(Vec::new())),
                ("sizeNew", Value::Array(Vec::new())),
            ];
            if let Some(album_id) = album_id {
                fields.push(("albumId", album_id));
            }
            Some(object_value(fields))
        }
        "kg" => {
            let id = as_long(member(meta, "songId"))?;
            let qs = member(meta, "_qualitys");
            let base_hash = str_non_blank(member(meta, "hash"))
                .or_else(|| {
                    let q128 = member_value(qs, "128k");
                    match q128 {
                        Some(value) if js_truthy(Some(value)) => str_coerce(member(value, "hash")),
                        _ => None,
                    }
                })
                .unwrap_or_default();
            if base_hash.is_empty() {
                return None;
            }
            let mut all_hashes: Vec<String> = Vec::new();
            for (_, value) in object_entries(qs) {
                let hash_member = member(value, "hash");
                if let Some(h) = str_coerce(hash_member) {
                    if !h.is_empty() && !all_hashes.contains(&h) {
                        all_hashes.push(h);
                    }
                }
            }
            if !all_hashes.contains(&base_hash) {
                all_hashes.push(base_hash.clone());
            }
            let all_hash_json = Value::Array(all_hashes.into_iter().map(Value::String).collect());
            let qualities = Value::Object(parse_qualities(meta, "kg"));
            let mut fields = vec![
                ("type", Value::String("kg".into())),
                ("id", id),
                ("title", Value::String(title)),
                ("artist", Value::String(artist)),
                ("album", album),
                ("cover", cover),
                ("duration", duration),
                ("qualities", qualities),
                ("mixsongmid", Value::Number(0.into())),
                ("hash", Value::String(base_hash)),
                ("allHash", all_hash_json),
                ("audioId", Value::String(String::new())),
            ];
            if let Some(album_id) = album_id {
                fields.push(("albumId", album_id));
            }
            Some(object_value(fields))
        }
        "wy" | "kw" => {
            let id = as_long(member(meta, "songId"))?;
            let qualities = Value::Object(parse_qualities(meta, "std"));
            let mut fields = vec![
                ("type", Value::String(source)),
                ("id", id),
                ("title", Value::String(title)),
                ("artist", Value::String(artist)),
                ("album", album),
                ("cover", cover),
                ("duration", duration),
                ("qualities", qualities),
            ];
            if let Some(album_id) = album_id {
                fields.push(("albumId", album_id));
            }
            Some(object_value(fields))
        }
        _ => None,
    }
}

fn member_value<'a>(value: Option<&'a Value>, key: &str) -> Option<&'a Value> {
    value.and_then(|v| member(v, key))
}

fn to_fixed_2(value: f64) -> String {
    if !value.is_finite() || value.abs() >= 1e21 {
        return number_to_string(value);
    }
    let negative = value < 0.0;
    let x = value.abs();
    // Exact decimal scaling of the IEEE-754 double |x| * 100 with ties away from zero.
    let bits = x.to_bits();
    let mantissa = (bits & ((1_u64 << 52) - 1)) | (if x >= 1.0 { 1_u64 << 52 } else { 0 });
    let exponent_bits = ((bits >> 52) & 0x7ff) as i32;
    // Subnormal doubles are far smaller than 0.005 -> round to 0.00.
    let shift = exponent_bits - 1023 - 52;
    let scaled = if x < 1e-4 {
        0_u128
    } else {
        let numerator = u128::from(mantissa) * 100_u128;
        if shift >= 0 {
            numerator.checked_shl(shift as u32).unwrap_or(u128::MAX)
        } else {
            let k = (-shift) as u32;
            if k >= 128 {
                0
            } else {
                let quotient = numerator >> k;
                let mask = (1_u128 << k) - 1;
                let remainder = numerator & mask;
                if remainder * 2 >= (1_u128 << k) {
                    quotient + 1
                } else {
                    quotient
                }
            }
        }
    };
    let int_part = scaled / 100;
    let frac_part = scaled % 100;
    let sign = if negative && scaled != 0 { "-" } else { "" };
    format!("{sign}{int_part}.{frac_part:02}")
}

fn size_label(bytes: f64) -> Option<String> {
    if bytes.is_nan() {
        return Some("NaN KB".into());
    }
    if bytes <= 0.0 {
        return None;
    }
    let mb = bytes / (1024.0 * 1024.0);
    let kb = bytes / 1024.0;
    if mb >= 1.0 {
        Some(format!("{} MB", to_fixed_2(mb)))
    } else {
        Some(format!("{} KB", to_fixed_2(kb)))
    }
}

fn format_interval(duration_ms: f64) -> String {
    let s = duration_ms / 1000.0;
    let s = if s.is_nan() { f64::NAN } else { s.trunc() };
    let mm = (s / 60.0).trunc();
    let ss = s % 60.0;
    let mm_text = number_to_string(mm);
    let ss_text = number_to_string(ss);
    let pad = |text: &str| {
        let count = text.chars().count();
        if count >= 2 {
            text.to_owned()
        } else {
            format!("{}{}", "0".repeat(2 - count), text)
        }
    };
    format!("{}:{}", pad(&mm_text), pad(&ss_text))
}

fn push_opt<'a>(fields: &mut Vec<(&'a str, Value)>, key: &'a str, value: Option<Value>) {
    if let Some(value) = value {
        fields.push((key, value));
    }
}

fn quality_entries(qualities: &Value) -> Vec<(String, String)> {
    let mut out = Vec::new();
    for (id, q) in object_entries(Some(qualities)) {
        let q_ref = &q;
        let trimmed = match member(q_ref, "displaySize").and_then(Value::as_str) {
            Some(text) => js_trim(text),
            None => "",
        };
        let label = if !trimmed.is_empty() {
            Some(trimmed.to_owned())
        } else {
            size_label(js_to_number(
                member(q_ref, "filesize").unwrap_or(&Value::Null),
            ))
        };
        let disp = label.filter(|s| !s.is_empty()).unwrap_or_default();
        out.push((id, disp));
    }
    out
}

fn push_album_id(meta: &mut Vec<(&str, Value)>, item: &Value) {
    if let Some(album_id) = member(item, "albumId") {
        if js_truthy(Some(album_id)) {
            meta.push(("albumId", album_id.clone()));
        }
    }
}

fn wire_root(
    lx_id: &str,
    title: Option<Value>,
    artist: Option<Value>,
    source: &str,
    duration_ms: f64,
    meta: Vec<(&str, Value)>,
) -> Value {
    let mut fields: Vec<(&str, Value)> = Vec::with_capacity(6);
    fields.push(("id", Value::String(lx_id.to_owned())));
    push_opt(&mut fields, "name", title);
    push_opt(&mut fields, "singer", artist);
    fields.push(("source", Value::String(source.to_owned())));
    fields.push(("interval", Value::String(format_interval(duration_ms))));
    fields.push(("meta", object_value(meta)));
    object_value(fields)
}

pub fn song_to_json_value(item: &Value) -> Value {
    let kind = member(item, "type").and_then(Value::as_str).unwrap_or("");
    let title = member(item, "title").cloned();
    let artist = member(item, "artist").cloned();
    let album = member(item, "album").cloned();
    let cover = member(item, "cover").cloned();
    let duration_value = js_to_number(member(item, "duration").unwrap_or(&Value::Null));
    let empty_qualities = Value::Object(Map::new());
    let qualities = member(item, "qualities").unwrap_or(&empty_qualities);
    let id_text = js_to_string(member(item, "id").unwrap_or(&Value::Null));

    match kind {
        "qq" => {
            let mid_val = member(item, "mid");
            let lx_id = format!(
                "tx_{}",
                match mid_val {
                    Some(m) if js_truthy(Some(m)) => js_to_string(m),
                    _ => id_text.clone(),
                }
            );
            let mut _qs = Map::new();
            let mut list = Vec::new();
            for (id, disp) in quality_entries(qualities) {
                let key = if id == "hires" { "flac24bit" } else { &id };
                _qs.insert(
                    key.to_owned(),
                    object_value(vec![("size", Value::String(disp.clone()))]),
                );
                list.push(object_value(vec![
                    ("size", Value::String(disp)),
                    ("type", Value::String(key.to_owned())),
                ]));
            }
            let mut meta = Vec::new();
            push_opt(&mut meta, "songId", member(item, "mid").cloned());
            push_opt(&mut meta, "strMediaMid", member(item, "mediaMid").cloned());
            push_opt(&mut meta, "albumMid", member(item, "albumMid").cloned());
            push_opt(&mut meta, "albumName", album);
            push_opt(&mut meta, "id", member(item, "id").cloned());
            push_opt(&mut meta, "picUrl", cover);
            meta.push(("_qualitys", Value::Object(_qs)));
            meta.push(("qualitys", Value::Array(list)));
            push_album_id(&mut meta, item);
            wire_root(&lx_id, title, artist, "tx", duration_value, meta)
        }
        "kg" => {
            let hash_text = js_to_string(member(item, "hash").unwrap_or(&Value::Null));
            let lx_id = format!("{id_text}_{hash_text}");
            let mut _qs = Map::new();
            let mut list = Vec::new();
            for (id, disp) in quality_entries(qualities) {
                let hash = member(qualities, &id).and_then(|q| member(q, "hash"));
                let mut entry = vec![("size", Value::String(disp.clone()))];
                let mut list_entry = vec![
                    ("size", Value::String(disp)),
                    ("type", Value::String(id.clone())),
                ];
                if let Some(h) = hash {
                    if js_truthy(Some(h)) {
                        entry.push(("hash", h.clone()));
                        list_entry.push(("hash", h.clone()));
                    }
                }
                _qs.insert(id, object_value(entry));
                list.push(object_value(list_entry));
            }
            let mut meta = Vec::new();
            push_opt(&mut meta, "songId", member(item, "id").cloned());
            push_opt(&mut meta, "hash", member(item, "hash").cloned());
            push_opt(&mut meta, "albumName", album);
            push_opt(&mut meta, "picUrl", cover);
            meta.push(("_qualitys", Value::Object(_qs)));
            meta.push(("qualitys", Value::Array(list)));
            push_album_id(&mut meta, item);
            wire_root(&lx_id, title, artist, "kg", duration_value, meta)
        }
        "wy" | "kw" => {
            let lx_id = format!("{kind}_{id_text}");
            let mut _qs = Map::new();
            let mut list = Vec::new();
            for (id, disp) in quality_entries(qualities) {
                let key = if id == "hires" { "flac24bit" } else { &id };
                _qs.insert(
                    key.to_owned(),
                    object_value(vec![("size", Value::String(disp.clone()))]),
                );
                list.push(object_value(vec![
                    ("size", Value::String(disp)),
                    ("type", Value::String(key.to_owned())),
                ]));
            }
            let mut meta = Vec::new();
            push_opt(&mut meta, "songId", member(item, "id").cloned());
            push_opt(&mut meta, "albumName", album);
            push_opt(&mut meta, "picUrl", cover);
            meta.push(("_qualitys", Value::Object(_qs)));
            meta.push(("qualitys", Value::Array(list)));
            push_album_id(&mut meta, item);
            wire_root(&lx_id, title, artist, kind, duration_value, meta)
        }
        _ => object_value(vec![]),
    }
}

pub fn song_to_json_canonical(item: &Value) -> Value {
    let mut value = song_to_json_value(item);
    canonicalize_value(&mut value);
    value
}

pub fn song_from_json_canonical(input: &Value) -> Option<Value> {
    let mut value = song_from_json_value(input)?;
    canonicalize_value(&mut value);
    Some(value)
}

pub fn song_from_json_str(json_text: &str) -> Result<Option<String>, String> {
    let value: Value = serde_json::from_str(json_text).map_err(|e| e.to_string())?;
    song_from_json_value(&value)
        .map(|v| serde_json::to_string(&v).map_err(|e| e.to_string()))
        .transpose()
}

pub fn song_to_json_str(json_text: &str) -> Result<String, String> {
    let value: Value = serde_json::from_str(json_text).map_err(|e| e.to_string())?;
    serde_json::to_string(&song_to_json_value(&value)).map_err(|e| e.to_string())
}
