//! Minimal ECMAScript coercion helpers shared by the sync codec and list planner.
//!
//! JSON objects come in through `serde_json` with `preserve_order` enabled so
//! key insertion order (which feeds `JSON.stringify` → MD5) survives intact.

use serde_json::{Map, Number, Value};

const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;

pub fn is_js_space(character: char) -> bool {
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

pub fn js_trim(value: &str) -> &str {
    value.trim_matches(is_js_space)
}

pub fn js_truthy(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) => false,
        Some(Value::Bool(value)) => *value,
        Some(Value::Number(value)) => value.as_f64().is_some_and(|number| number != 0.0),
        Some(Value::String(value)) => !value.is_empty(),
        Some(Value::Array(_) | Value::Object(_)) => true,
    }
}

/// `typeof v === 'object' && v !== null` (arrays included, matching JS).
pub fn js_is_object(value: Option<&Value>) -> bool {
    matches!(value, Some(Value::Object(_) | Value::Array(_)))
}

/// Object or array field lookup on plain JSON (`o[k]` for objects, numeric index for arrays).
pub fn member<'a>(value: &'a Value, key: &str) -> Option<&'a Value> {
    match value {
        Value::Object(map) => map.get(key),
        _ => None,
    }
}

/// `str(v)` in codec.ts: string passthrough, number/bool → String(v), else null.
pub fn str_coerce(value: Option<&Value>) -> Option<String> {
    match value {
        None | Some(Value::Null) => None,
        Some(Value::String(text)) => Some(text.clone()),
        Some(Value::Number(number)) => Some(number_to_string(number.as_f64().unwrap_or(0.0))),
        Some(Value::Bool(flag)) => Some(if *flag { "true".into() } else { "false".into() }),
        Some(Value::Array(_) | Value::Object(_)) => None,
    }
}

fn array_join_string(values: &[Value]) -> String {
    values
        .iter()
        .map(|item| match item {
            Value::Null => String::new(),
            Value::Array(nested) => array_join_string(nested),
            other => js_to_string(other),
        })
        .collect::<Vec<_>>()
        .join(",")
}

/// `String(v)` for plain JSON values.
pub fn js_to_string(value: &Value) -> String {
    match value {
        Value::Null => "null".into(),
        Value::Bool(flag) => if *flag { "true" } else { "false" }.into(),
        Value::Number(number) => number_to_string(number.as_f64().unwrap_or(0.0)),
        Value::String(text) => text.clone(),
        Value::Array(values) => array_join_string(values),
        Value::Object(_) => "[object Object]".into(),
    }
}

fn radix_number(digits: &str, radix: u32, width: usize) -> f64 {
    if digits.is_empty() || !digits.chars().all(|c| c.is_digit(radix)) {
        return f64::NAN;
    }
    let mut bits = Vec::with_capacity(digits.len().saturating_mul(width));
    for character in digits.chars() {
        let digit = character.to_digit(radix).unwrap_or(0);
        for shift in (0..width).rev() {
            bits.push((digit >> shift) & 1);
        }
    }
    let Some(first) = bits.iter().position(|bit| *bit != 0) else {
        return 0.0;
    };
    let bits = &bits[first..];
    let mut head = 0_u64;
    for bit in bits.iter().take(53) {
        head = (head << 1) | u64::from(*bit);
    }
    if bits.len() <= 53 {
        return head as f64;
    }
    if bits[53] == 1 && (head & 1 == 1 || bits[54..].contains(&1)) {
        head += 1;
    }
    let exponent = bits.len() - 53;
    if exponent > 1024 {
        return f64::INFINITY;
    }
    head as f64 * 2_f64.powi(exponent as i32)
}

fn decimal_float_text(value: &str) -> Option<f64> {
    // Rust's parser accepts "inf"/"NaN" spellings that JS `Number` rejects; only
    // accept JS DecimalDigits / Infinity forms here.
    if !value
        .bytes()
        .all(|b| b.is_ascii_digit() || matches!(b, b'.' | b'e' | b'E' | b'+' | b'-'))
    {
        return None;
    }
    value.parse::<f64>().ok()
}

pub fn js_number_from_text(text: &str) -> f64 {
    let trimmed = js_trim(text);
    if trimmed.is_empty() {
        return 0.0;
    }
    if trimmed == "Infinity" || trimmed == "+Infinity" {
        return f64::INFINITY;
    }
    if trimmed == "-Infinity" {
        return f64::NEG_INFINITY;
    }
    let bytes = trimmed.as_bytes();
    if bytes.len() >= 2 && bytes[0] == b'0' {
        match bytes[1] {
            b'x' | b'X' => return radix_number(&trimmed[2..], 16, 4),
            b'o' | b'O' => return radix_number(&trimmed[2..], 8, 3),
            b'b' | b'B' => return radix_number(&trimmed[2..], 2, 1),
            _ => {}
        }
    }
    decimal_float_text(trimmed).unwrap_or(f64::NAN)
}

/// JS `Number(value)` over JSON-representable values (NaN / ±Infinity are finite in JSON input).
pub fn js_to_number(value: &Value) -> f64 {
    match value {
        Value::Null => 0.0,
        Value::Bool(flag) => u8::from(*flag) as f64,
        Value::Number(number) => number.as_f64().unwrap_or(f64::NAN),
        Value::String(text) => js_number_from_text(text),
        Value::Array(values) => js_number_from_text(&array_join_string(values)),
        Value::Object(_) => f64::NAN,
    }
}

pub fn js_or_zero(value: f64) -> f64 {
    if value.is_nan() || value == 0.0 {
        0.0
    } else {
        value
    }
}

pub fn is_safe_integer(number: f64) -> bool {
    number.is_finite() && number.fract() == 0.0 && number.abs() <= MAX_SAFE_INTEGER
}

/// `Number::toString(10)` (shortest round-trip digits, ECMAScript fixed/exponential cutoffs).
pub fn number_to_string(number: f64) -> String {
    if number.is_nan() {
        return "NaN".into();
    }
    if number.is_infinite() {
        return if number > 0.0 {
            "Infinity"
        } else {
            "-Infinity"
        }
        .into();
    }
    if number == 0.0 {
        return "0".into();
    }
    let sign = if number < 0.0 { "-" } else { "" };
    let scientific = format!("{:e}", number.abs());
    let (mantissa, exponent_text) = scientific
        .split_once('e')
        .unwrap_or((scientific.as_str(), "0"));
    let exponent: i32 = exponent_text.parse().unwrap_or(0);
    let digits: String = mantissa.chars().filter(|c| *c != '.').collect();
    let k = digits.len() as i32;
    let n = exponent + 1;

    if k <= n && n <= 21 {
        let zeros = "0".repeat((n - k) as usize);
        return format!("{sign}{digits}{zeros}");
    }
    if 0 < n && n <= 21 {
        let point = n as usize;
        return format!("{sign}{}.{}", &digits[..point], &digits[point..]);
    }
    if -6 < n && n <= 0 {
        let zeros = "0".repeat((-n) as usize);
        return format!("{sign}0.{zeros}{digits}");
    }
    let exponent_value = n - 1;
    let exp_sign = if exponent_value >= 0 { "+" } else { "-" };
    let tail = if k > 1 {
        format!(".{}", &digits[1..])
    } else {
        String::new()
    };
    format!(
        "{sign}{}{tail}e{exp_sign}{}",
        &digits[..1],
        exponent_value.abs()
    )
}

pub fn number_to_value(number: f64) -> Value {
    if number == 0.0 {
        return Value::Number(Number::from(0));
    }
    if number.is_finite()
        && number.fract() == 0.0
        && number >= i64::MIN as f64
        && number < i64::MAX as f64
    {
        return Value::Number(Number::from(number as i64));
    }
    Number::from_f64(number)
        .map(Value::Number)
        .unwrap_or(Value::Null)
}

pub fn map_with(entries: Vec<(&str, Value)>) -> Map<String, Value> {
    let mut map = Map::new();
    for (key, value) in entries {
        map.insert(key.to_owned(), value);
    }
    map
}

pub fn object_value(entries: Vec<(&str, Value)>) -> Value {
    Value::Object(map_with(entries))
}
