//! LX sync RPC wire framing (port of sync/rpc.ts pure parts).

use serde_json::{Map, Value};

use super::js::object_value;

/// Encode a request frame. Returns `{"name":...,"frame":...}` where `frame` is
/// the JSON string to put on the wire.
pub fn build_request(method: &str, seq: i64, args_json: &str) -> Result<String, String> {
    let args: Value = serde_json::from_str(args_json).map_err(|e| e.to_string())?;
    let data = match args {
        Value::Array(items) => Value::Array(items),
        other => Value::Array(vec![other]),
    };
    let name = format!("{method}__{seq}");
    let path: Vec<Value> = method
        .split('.')
        .map(|part| Value::String(part.to_owned()))
        .collect();
    let frame = object_value(vec![
        ("name", Value::String(name.clone())),
        ("path", Value::Array(path)),
        ("data", data),
    ]);
    let frame_text = serde_json::to_string(&frame).map_err(|e| e.to_string())?;
    serde_json::to_string(&object_value(vec![
        ("name", Value::String(name)),
        ("frame", Value::String(frame_text)),
    ]))
    .map_err(|e| e.to_string())
}

/// Normalize handler input: `data == null ? [] : Array.isArray(data) ? data : [data]`.
pub fn normalize_args(data: Option<&Value>) -> Value {
    match data {
        None | Some(Value::Null) => Value::Array(Vec::new()),
        Some(Value::Array(items)) => Value::Array(items.clone()),
        Some(other) => Value::Array(vec![other.clone()]),
    }
}

pub fn encode_reply_ok(name: &str, result: Option<&Value>) -> Result<String, String> {
    let data = match result {
        None | Some(Value::Null) => Value::Null,
        Some(value) => value.clone(),
    };
    serde_json::to_string(&object_value(vec![
        ("name", Value::String(name.to_owned())),
        ("error", Value::Null),
        ("data", data),
    ]))
    .map_err(|e| e.to_string())
}

pub fn encode_reply_error(name: &str, err: &str) -> String {
    serde_json::to_string(&object_value(vec![
        ("name", Value::String(name.to_owned())),
        ("error", Value::String(err.to_owned())),
    ]))
    .unwrap_or_else(|_| "{\"name\":\"\",\"error\":\"encode error\"}".to_string())
}

/// Parse an incoming frame without consulting handlers. Output envelope:
/// - `{"kind":"ignore"}`
/// - `{"kind":"request","name":...,"method":...,"args":...}`
/// - `{"kind":"response","name":...,"error":string|null,"data":...}`
pub fn classify_incoming(text: &str) -> String {
    let parsed: Result<Value, _> = serde_json::from_str(text);
    let Ok(value) = parsed else {
        return "{\"kind\":\"ignore\"}".to_string();
    };
    let Some(map) = value.as_object() else {
        return "{\"kind\":\"ignore\"}".to_string();
    };
    let Some(name) = map.get("name").and_then(Value::as_str) else {
        return "{\"kind\":\"ignore\"}".to_string();
    };
    if name.is_empty() {
        return "{\"kind\":\"ignore\"}".to_string();
    }
    let path_nonempty = map
        .get("path")
        .and_then(Value::as_array)
        .filter(|list| !list.is_empty());
    let envelope = if let Some(path) = path_nonempty {
        let method = path
            .iter()
            .map(|item| match item {
                Value::Null => String::new(),
                other => super::js::js_to_string(other),
            })
            .collect::<Vec<_>>()
            .join(".");
        object_value(vec![
            ("kind", Value::String("request".into())),
            ("name", Value::String(name.to_owned())),
            ("method", Value::String(method)),
            ("args", normalize_args(map.get("data"))),
        ])
    } else {
        let error_text = match map.get("error") {
            Some(Value::String(text)) if !text.is_empty() => Some(text.clone()),
            _ => None,
        };
        let data = map.get("data").cloned().unwrap_or(Value::Null);
        object_value(vec![
            ("kind", Value::String("response".into())),
            ("name", Value::String(name.to_owned())),
            ("error", error_text.map_or(Value::Null, Value::String)),
            ("data", data),
        ])
    };
    serde_json::to_string(&envelope).unwrap_or_else(|_| "{\"kind\":\"ignore\"}".to_string())
}

pub fn parse_json_value(text: &str) -> Result<Value, String> {
    serde_json::from_str(text).map_err(|e| e.to_string())
}

pub fn value_to_json(value: &Value) -> String {
    serde_json::to_string(value).unwrap_or_else(|_| "null".to_string())
}

#[allow(dead_code)]
pub fn empty_map() -> Map<String, Value> {
    Map::new()
}
