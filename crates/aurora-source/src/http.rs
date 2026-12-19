//! Custom HTTP resolver codec. Transport and final WHATWG normalization stay
//! with the host; this module never receives an endpoint or activation secret.

use serde_json::{json, value::RawValue, Map, Number, Value};
use std::collections::HashMap;

const MAX_RESPONSE_BYTES: usize = 1024 * 1024;
const MAX_TTL_ARRAY_DEPTH: usize = 128;
const INVALID_JSON: &str =
    "HTTP 解析接口未返回有效的 UTF-8 JSON；若这是 LX 脚本链接，请使用“通过 HTTPS 地址导入”";
const INVALID_RESPONSE: &str = "接口未返回有效的 code: 200 和 url";
const INVALID_URL: &str = "音源返回的播放地址无效";
const INVALID_ID: &str = "音源歌曲标识无效";
const INVALID_TTL: &str = "音源缓存时效无效";

pub fn build_request(item: &Value, quality: &str) -> Result<Value, String> {
    let source = item.get("type").and_then(Value::as_str).unwrap_or_default();
    let platform = match source {
        "kg" => "kugou",
        "kw" => "kuwo",
        "qq" | "qqc" => "qq",
        "wy" => "wyy",
        "joox" => "joox",
        _ => return Err("HTTP 音源不支持此平台".into()),
    };
    let music_id = match source {
        "kg" => item
            .get("hash")
            .and_then(Value::as_str)
            .ok_or(INVALID_ID)?
            .to_lowercase(),
        "qq" => item
            .get("mid")
            .and_then(Value::as_str)
            .ok_or(INVALID_ID)?
            .to_string(),
        "joox" => match item.get("mid") {
            None | Some(Value::Null) => identity(item.get("id"))?,
            Some(Value::String(mid)) => mid.clone(),
            _ => return Err(INVALID_ID.into()),
        },
        _ => identity(item.get("id"))?,
    };
    Ok(json!({"platform":platform,"musicId":music_id,"quality":quality}))
}

/// Validate, but return the original URL; the host applies URL.href once.
pub fn parse_response(bytes: &[u8], now_ms: f64) -> Result<Value, String> {
    if bytes.len() > MAX_RESPONSE_BYTES {
        return Err("音源响应超过 1 MiB 限制".into());
    }
    if !now_ms.is_finite() {
        return Err("音源缓存时间无效".into());
    }
    let text = std::str::from_utf8(bytes).map_err(|_| INVALID_JSON)?;
    // TextDecoder strips one BOM, then the existing host helper strips one more.
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    // RawValue preserves actual JSON types and legal numeric overflow without
    // enabling serde's globally ambiguous arbitrary_precision representation.
    let raw: Box<RawValue> = serde_json::from_str(text).map_err(|_| INVALID_JSON)?;
    let object: HashMap<String, Box<RawValue>> =
        serde_json::from_str(raw.get()).map_err(|_| INVALID_RESPONSE)?;
    let code = object.get("code").and_then(|raw| raw_number(raw));
    let address = object
        .get("url")
        .and_then(|raw| serde_json::from_str::<String>(raw.get()).ok())
        .filter(|s| !s.is_empty());
    if code != Some(200.0) || address.is_none() {
        return Err(INVALID_RESPONSE.into());
    }
    let address = address.ok_or(INVALID_RESPONSE)?;
    validate_audio_url(&address)?;
    let ttl = match object.get("_cacheTTL") {
        None => 600.0,
        Some(value) => to_number(value)?,
    };
    let expire = if ttl.is_finite() && ttl > 0.0 {
        now_ms + ttl.min(86400.0) * 1000.0
    } else {
        0.0
    };
    let mut result = Map::new();
    result.insert("playUrl".into(), Value::String(address));
    result.insert(
        "expire".into(),
        Value::Number(Number::from_f64(expire).ok_or(INVALID_TTL)?),
    );
    if let Some(ekey) = object
        .get("ekey")
        .and_then(|raw| serde_json::from_str::<String>(raw.get()).ok())
        .filter(|s| !s.is_empty() && *s != "null")
    {
        result.insert(
            "encryptionInfo".into(),
            json!({"isEncrypt":true,"ekey":ekey}),
        );
    }
    Ok(Value::Object(result))
}

fn identity(value: Option<&Value>) -> Result<String, String> {
    match value {
        Some(Value::String(text)) => Ok(text.clone()),
        Some(Value::Number(number)) => {
            let number = number_value(number);
            if !number.is_finite() {
                return Err(INVALID_ID.into());
            }
            if number == 0.0 {
                return Ok("0".into());
            }
            if number.abs() >= 1e21 || number.abs() < 1e-6 {
                let scientific = format!("{number:e}");
                let (mantissa, exponent) = scientific.split_once('e').ok_or(INVALID_ID)?;
                let exponent: i32 = exponent.parse().map_err(|_| INVALID_ID)?;
                Ok(format!("{mantissa}e{exponent:+}"))
            } else {
                Ok(number.to_string())
            }
        }
        _ => Err(INVALID_ID.into()),
    }
}

fn validate_audio_url(address: &str) -> Result<(), String> {
    if address.encode_utf16().count() > 8192 {
        return Err(INVALID_URL.into());
    }
    let url = url::Url::parse(address).map_err(|_| INVALID_URL)?;
    if !matches!(url.scheme(), "http" | "https")
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some_and(|s| !s.is_empty())
    {
        return Err(INVALID_URL.into());
    }
    Ok(())
}

fn number_value(number: &Number) -> f64 {
    number
        .as_f64()
        .unwrap_or_else(|| number.to_string().parse().unwrap_or(f64::NAN))
}

fn raw_number(raw: &RawValue) -> Option<f64> {
    let text = raw.get().trim();
    if !matches!(text.as_bytes().first(), Some(b'-' | b'0'..=b'9')) {
        return None;
    }
    text.parse().ok()
}

fn to_number(value: &RawValue) -> Result<f64, String> {
    let text = value.get().trim();
    Ok(match text.as_bytes().first() {
        Some(b'n') => 0.0,
        Some(b't') => 1.0,
        Some(b'f') => 0.0,
        Some(b'"') => {
            number_string(&serde_json::from_str::<String>(text).map_err(|_| INVALID_TTL)?)
        }
        Some(b'[') => {
            let values: Vec<Box<RawValue>> = serde_json::from_str(text).map_err(|_| INVALID_TTL)?;
            number_string(&array_string(&values, 1)?)
        }
        Some(b'{') => {
            check_object_primitive(value)?;
            f64::NAN
        }
        _ => raw_number(value).unwrap_or(f64::NAN),
    })
}

fn check_object_primitive(value: &RawValue) -> Result<(), String> {
    let object: HashMap<String, Box<RawValue>> =
        serde_json::from_str(value.get()).map_err(|_| INVALID_TTL)?;
    // JSON contains no callable own methods. Own toString masks the inherited
    // method, so ordinary ToPrimitive rejects as in JS.
    if object.contains_key("toString") {
        return Err(INVALID_TTL.into());
    }
    Ok(())
}

fn array_string(values: &[Box<RawValue>], depth: usize) -> Result<String, String> {
    if depth > MAX_TTL_ARRAY_DEPTH {
        return Err(INVALID_TTL.into());
    }
    let mut result = String::new();
    for (index, value) in values.iter().enumerate() {
        if index > 0 {
            result.push(',');
        }
        let text = value.get().trim();
        match text.as_bytes().first() {
            Some(b'n') => (),
            Some(b'"') => {
                result.push_str(&serde_json::from_str::<String>(text).map_err(|_| INVALID_TTL)?)
            }
            Some(b't') => result.push_str("true"),
            Some(b'f') => result.push_str("false"),
            Some(b'[') => {
                let nested: Vec<Box<RawValue>> =
                    serde_json::from_str(text).map_err(|_| INVALID_TTL)?;
                result.push_str(&array_string(&nested, depth + 1)?);
            }
            Some(b'{') => {
                check_object_primitive(value)?;
                result.push_str("[object Object]");
            }
            _ => {
                let value = raw_number(value).unwrap_or(f64::NAN);
                if value == f64::INFINITY {
                    result.push_str("Infinity");
                } else if value == f64::NEG_INFINITY {
                    result.push_str("-Infinity");
                } else {
                    result.push_str(&value.to_string());
                }
            }
        }
    }
    Ok(result)
}

fn js_whitespace(c: char) -> bool {
    matches!(c,'\u{0009}'..='\u{000d}'|'\u{0020}'|'\u{00a0}'|'\u{1680}'|
        '\u{2000}'..='\u{200a}'|'\u{2028}'|'\u{2029}'|'\u{202f}'|'\u{205f}'|'\u{3000}'|'\u{feff}')
}

fn number_string(text: &str) -> f64 {
    let text = text.trim_matches(js_whitespace);
    if text.is_empty() {
        return 0.0;
    }
    match text {
        "Infinity" | "+Infinity" => return f64::INFINITY,
        "-Infinity" => return f64::NEG_INFINITY,
        _ => (),
    }
    for (lower, upper, radix) in [("0x", "0X", 16), ("0o", "0O", 8), ("0b", "0B", 2)] {
        if let Some(digits) = text
            .strip_prefix(lower)
            .or_else(|| text.strip_prefix(upper))
        {
            return radix_number(digits, radix);
        }
    }
    if !decimal_string(text) {
        return f64::NAN;
    }
    text.parse().unwrap_or(f64::NAN)
}

fn decimal_string(text: &str) -> bool {
    let bytes = text.as_bytes();
    let mut index = usize::from(matches!(bytes.first(), Some(b'+' | b'-')));
    let start = index;
    while bytes.get(index).is_some_and(u8::is_ascii_digit) {
        index += 1;
    }
    let mut digits = index - start;
    if bytes.get(index) == Some(&b'.') {
        index += 1;
        let start = index;
        while bytes.get(index).is_some_and(u8::is_ascii_digit) {
            index += 1;
        }
        digits += index - start;
    }
    if digits == 0 {
        return false;
    }
    if matches!(bytes.get(index), Some(b'e' | b'E')) {
        index += 1;
        if matches!(bytes.get(index), Some(b'+' | b'-')) {
            index += 1;
        }
        let start = index;
        while bytes.get(index).is_some_and(u8::is_ascii_digit) {
            index += 1;
        }
        if index == start {
            return false;
        }
    }
    index == bytes.len()
}

fn radix_number(digits: &str, radix: u32) -> f64 {
    if digits.is_empty() || !digits.chars().all(|c| c.is_ascii() && c.is_digit(radix)) {
        return f64::NAN;
    }
    let digits = digits.trim_start_matches('0');
    if digits.is_empty() {
        return 0.0;
    }
    let width = radix.trailing_zeros() as usize;
    let first = (digits.as_bytes()[0] as char).to_digit(radix).unwrap_or(0);
    let first_width = (u32::BITS - first.leading_zeros()) as usize;
    let bits = first_width + (digits.len() - 1) * width;
    if bits > 1024 {
        return f64::INFINITY;
    }
    if bits == 1024 {
        // Number overflows at 2^1024 - 2^970 (54 leading one bits).
        let mut seen = 0;
        let mut all_ones = true;
        for (index, digit) in digits.chars().enumerate() {
            let digit = digit.to_digit(radix).unwrap_or(0);
            let count = if index == 0 { first_width } else { width };
            for bit in (0..count).rev() {
                all_ones &= digit & (1 << bit) != 0;
                seen += 1;
                if seen == 54 {
                    return if all_ones { f64::INFINITY } else { 86401.0 };
                }
            }
        }
    }
    if bits > 17 {
        return 86401.0;
    } // finite, already beyond the 24-hour cap
    u64::from_str_radix(digits, radix)
        .map(|n| n as f64)
        .unwrap_or(f64::NAN)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parsed(value: Value) -> Result<Value, String> {
        parse_response(&serde_json::to_vec(&value).unwrap(), 1234.5)
    }

    fn ttl(value: Value) -> f64 {
        parsed(json!({"code":200,"url":"https://example.invalid/a","_cacheTTL":value})).unwrap()
            ["expire"]
            .as_f64()
            .unwrap()
    }

    #[test]
    fn request_maps_all_six_platforms_without_private_fields() {
        for (source, platform, extras, expected) in [
            ("kg", "kugou", json!({"hash":"AbCdEf"}), "abcdef"),
            ("qq", "qq", json!({"mid":"qq-mid"}), "qq-mid"),
            ("kw", "kuwo", json!({}), "123"),
            ("wy", "wyy", json!({}), "123"),
            ("qqc", "qq", json!({}), "123"),
            ("joox", "joox", json!({"mid":"joox-mid"}), "joox-mid"),
        ] {
            let mut item = json!({"type":source,"id":123,"authst":"fixture-private"});
            item.as_object_mut()
                .unwrap()
                .extend(extras.as_object().unwrap().clone());
            assert_eq!(
                build_request(&item, "320k").unwrap(),
                json!({"platform":platform,"musicId":expected,"quality":"320k"})
            );
        }
    }

    #[test]
    fn request_joox_fallback_empty_mid_and_numeric_identity() {
        for mid in [None, Some(Value::Null)] {
            let mut item = json!({"type":"joox","id":0});
            if let Some(mid) = mid {
                item["mid"] = mid;
            }
            assert_eq!(build_request(&item, "flac").unwrap()["musicId"], "0");
        }
        assert_eq!(
            build_request(&json!({"type":"joox","mid":"","id":9}), "").unwrap()["musicId"],
            ""
        );
        for (id, expected) in [
            (1e21, "1e+21"),
            (1e-7, "1e-7"),
            (1e-6, "0.000001"),
            (-0.0, "0"),
        ] {
            assert_eq!(
                build_request(&json!({"type":"kw","id":id}), "128k").unwrap()["musicId"],
                expected
            );
        }
        for item in [
            json!({"type":"local","id":1}),
            json!({"type":"kg","id":1}),
            json!({"type":"qq","mid":0}),
            json!({"type":"kw","id":null}),
        ] {
            assert!(build_request(&item, "128k").is_err());
        }
    }

    #[test]
    fn ttl_preserves_number_coercion_for_json_values() {
        for (value, seconds) in [
            (Value::Null, 0.0),
            (json!(false), 0.0),
            (json!(true), 1.0),
            (json!(""), 0.0),
            (json!(" \u{feff}\u{3000}"), 0.0),
            (json!("0x258"), 600.0),
            (json!("0X258"), 600.0),
            (json!("0o1130"), 600.0),
            (json!("0b1001011000"), 600.0),
            (json!(["6e2"]), 600.0),
            (json!([[600]]), 600.0),
            (json!([null]), 0.0),
            (json!([[]]), 0.0),
            (json!([]), 0.0),
            (json!([1, 2]), 0.0),
            (json!({}), 0.0),
            (json!({"valueOf":1}), 0.0),
            (json!({"$serde_json::private::Number":"600"}), 0.0),
            (json!([{"$serde_json::private::Number":"600"}]), 0.0),
            (json!([[{"$serde_json::private::Number":"600"}]]), 0.0),
            (json!(".125"), 0.125),
            (json!("+3.5e1"), 35.0),
            (json!("35."), 35.0),
            (json!(-1), 0.0),
            (json!("Infinity"), 0.0),
            (json!("-Infinity"), 0.0),
            (json!("1e309"), 0.0),
            (json!("inf"), 0.0),
            (json!("+0x10"), 0.0),
            (json!("-0x10"), 0.0),
            (json!("1_000"), 0.0),
            (json!("0b2"), 0.0),
            (json!("\u{0085}600"), 0.0),
            (json!("\u{180e}600"), 0.0),
            (json!(999999), 86400.0),
        ] {
            let expected = if seconds > 0.0 {
                1234.5 + seconds * 1000.0
            } else {
                0.0
            };
            assert_eq!(ttl(value.clone()), expected, "{value}");
        }
    }

    #[test]
    fn ttl_default_fractional_and_json_numeric_overflow() {
        assert_eq!(
            parsed(json!({"code":200,"url":"https://example.invalid"})).unwrap()["expire"].as_f64(),
            Some(601234.5)
        );
        assert_eq!(ttl(json!(1.2345)), 2469.0);
        for raw in [
            r#"{"code":200.0,"url":"https://example.invalid","_cacheTTL":1e309}"#,
            r#"{"code":200,"url":"https://example.invalid","_cacheTTL":[1e309]}"#,
            r#"{"code":200,"url":"https://example.invalid","_cacheTTL":-1e309}"#,
        ] {
            assert_eq!(
                parse_response(raw.as_bytes(), 0.0).unwrap()["expire"].as_f64(),
                Some(0.0)
            );
        }
        for value in [
            json!({"toString":null}),
            json!([{"toString":0}]),
            json!([0,{"toString":"fixture-private"}]),
        ] {
            assert_eq!(
                parsed(json!({"code":200,"url":"https://example.invalid","_cacheTTL":value}))
                    .unwrap_err(),
                INVALID_TTL
            );
        }
    }

    #[test]
    fn ttl_radix_finite_cap_and_overflow_rounding() {
        assert_eq!(ttl(json!(format!("0x{}", "f".repeat(256)))), 0.0);
        assert_eq!(ttl(json!(format!("0x8{}", "0".repeat(255)))), 86401234.5);
        assert_eq!(ttl(json!(format!("0b1{}", "0".repeat(1024)))), 0.0);
        assert_eq!(
            ttl(json!(format!("0b{}{}", "1".repeat(54), "0".repeat(970)))),
            0.0
        );
        assert_eq!(
            ttl(json!(format!("0b{}0{}", "1".repeat(53), "1".repeat(970)))),
            86401234.5
        );
    }

    #[test]
    fn ttl_array_depth_is_bounded_before_native_stack_exhaustion() {
        for (depth, accepted) in [(128, true), (129, false), (5000, false)] {
            let raw = format!(
                r#"{{"code":200,"url":"https://example.invalid","_cacheTTL":{}600{}}}"#,
                "[".repeat(depth),
                "]".repeat(depth)
            );
            let result = parse_response(raw.as_bytes(), 1234.5);
            if accepted {
                assert_eq!(result.unwrap()["expire"].as_f64(), Some(601234.5));
            } else {
                assert_eq!(result.unwrap_err(), INVALID_TTL);
            }
        }
    }

    #[test]
    fn response_keeps_raw_url_and_ekey_and_omits_absent_encryption() {
        let raw = " HTTPS://EXAMPLE.invalid/中文?q=1 ";
        let result = parsed(json!({"code":200,"url":raw,"ekey":"fixture"})).unwrap();
        assert_eq!(result["playUrl"], raw);
        assert_eq!(
            result["encryptionInfo"],
            json!({"isEncrypt":true,"ekey":"fixture"})
        );
        for ekey in [
            Value::Null,
            json!(""),
            json!("null"),
            json!(true),
            json!(12),
        ] {
            assert!(
                parsed(json!({"code":200,"url":"http://example.invalid","ekey":ekey}))
                    .unwrap()
                    .get("encryptionInfo")
                    .is_none()
            );
        }
    }

    #[test]
    fn response_rejects_bad_schema_and_urls_without_echoing_values() {
        for value in [
            json!([]),
            json!({"code":"200","url":"https://example.invalid"}),
            json!({"code":200,"url":7}),
            json!({"code":201,"url":"https://example.invalid"}),
            json!({"code":{"$serde_json::private::Number":"200"},"url":"https://example.invalid"}),
        ] {
            assert_eq!(parsed(value).unwrap_err(), INVALID_RESPONSE);
        }
        for url in [
            "file:///fixture-private",
            "https://user:fixture-private@example.invalid",
            "",
            "not a URL",
        ] {
            let error = parsed(json!({"code":200,"url":url})).unwrap_err();
            assert!(!error.contains("fixture-private"));
            assert!(!error.contains("https://"));
        }
        assert!(parsed(json!({"code":200,"url":"https://:@example.invalid"})).is_ok());
    }

    #[test]
    fn response_enforces_utf16_url_length_not_utf8_bytes() {
        let prefix = "https://example.invalid/";
        let accepted = format!("{prefix}{}", "中".repeat(8192 - prefix.len()));
        assert!(parsed(json!({"code":200,"url":accepted})).is_ok());
        assert!(parsed(json!({"code":200,"url":format!("{accepted}x")})).is_err());
        let count = (8192 - prefix.len()) / 2;
        let emoji = format!(
            "{prefix}{}{}",
            "😀".repeat(count),
            "x".repeat((8192 - prefix.len()) % 2)
        );
        assert!(parsed(json!({"code":200,"url":emoji})).is_ok());
        assert!(parsed(json!({"code":200,"url":format!("{emoji}x")})).is_err());
    }

    #[test]
    fn response_byte_limit_utf8_bom_and_fixed_json_errors() {
        assert_eq!(
            parse_response(&vec![b' '; MAX_RESPONSE_BYTES + 1], 0.0).unwrap_err(),
            "音源响应超过 1 MiB 限制"
        );
        assert_eq!(parse_response(&[0xff], 0.0).unwrap_err(), INVALID_JSON);
        assert_eq!(
            parse_response(b"fixture-private", 0.0).unwrap_err(),
            INVALID_JSON
        );
        let valid = br#"{"code":200,"url":"https://example.invalid"}"#;
        for count in 0..=2 {
            let mut bytes = "\u{feff}".repeat(count).into_bytes();
            bytes.extend_from_slice(valid);
            assert!(parse_response(&bytes, 0.0).is_ok());
        }
        let mut bytes = "\u{feff}".repeat(3).into_bytes();
        bytes.extend_from_slice(valid);
        assert_eq!(parse_response(&bytes, 0.0).unwrap_err(), INVALID_JSON);
        let mut exact = valid.to_vec();
        exact.resize(MAX_RESPONSE_BYTES, b' ');
        assert!(parse_response(&exact, 0.0).is_ok());
        assert_eq!(
            parse_response(valid, f64::NAN).unwrap_err(),
            "音源缓存时间无效"
        );
    }
}
