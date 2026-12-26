//! CDK / card-key verification response classification and self-query parsing
//! for MR-07 (F2). Network transport (`appApiPostJson`, `requestRaw`) stays in TS;
//! these pure functions own the accepted/rejected/unavailable decisions and exact
//! user-facing messages (masking the card key itself with `[卡密]`).

use serde_json::{json, Value};

const SERVER_REJECTED_MESSAGE: &str =
    "卡密服务器返回异常（HTTP 403）：服务端拒绝了本次校验请求，请更新客户端或稍后重试";

fn mask_card_key(message: &str, card_key: &str) -> String {
    let replaced = if card_key.is_empty() {
        message.to_owned()
    } else {
        message.replace(card_key, "[卡密]")
    };
    let trimmed = replaced.trim();
    trimmed.chars().take(160).collect()
}

/// Classify a 2xx `/app/checkAuth` response body (parsed JSON Value or Null).
pub fn classify_check_auth_success(body_json: &str, authst: &str) -> Result<String, String> {
    let body: Value = serde_json::from_str(body_json).map_err(|e| e.to_string())?;
    let is_obj = body.is_object();
    let valid_true = is_obj && body.get("valid").and_then(Value::as_bool) == Some(true);
    let valid_false = is_obj && body.get("valid").and_then(Value::as_bool) == Some(false);
    let msg = mask_card_key(
        body.get("message").and_then(Value::as_str).unwrap_or(""),
        authst,
    );
    if valid_true {
        let out_msg = if msg.is_empty() {
            "卡密激活成功"
        } else {
            &msg
        };
        return Ok(json!({ "status": "accepted", "message": out_msg }).to_string());
    }
    if valid_false {
        let out_msg = if msg.is_empty() {
            "卡密校验未通过"
        } else {
            &msg
        };
        return Ok(json!({ "status": "rejected", "message": out_msg }).to_string());
    }
    Ok(json!({ "status": "unavailable", "message": "卡密服务器返回异常，请稍后重试" }).to_string())
}

/// Classify an exception thrown by `appApiPostJson` (HTTP status + parsed body + name/message).
pub fn classify_check_auth_error(input_json: &str, authst: &str) -> Result<String, String> {
    let input: Value = serde_json::from_str(input_json).map_err(|e| e.to_string())?;
    let status = input.get("status").and_then(Value::as_i64);
    let name = input.get("name").and_then(Value::as_str).unwrap_or("");
    let detail = input.get("message").and_then(Value::as_str).unwrap_or("");
    let is_app_api_error = input
        .get("isAppApiError")
        .and_then(Value::as_bool)
        .unwrap_or(false)
        || name == "AppApiError";

    let body_obj = input.get("body").filter(|b| b.is_object());
    if let (Some(st), Some(obj)) = (status, body_obj) {
        let _ = st;
        if obj.get("valid").and_then(Value::as_bool) == Some(false) {
            let msg = mask_card_key(
                obj.get("message").and_then(Value::as_str).unwrap_or(""),
                authst,
            );
            return Ok(json!({
                "status": "rejected",
                "message": if msg.is_empty() { "卡密校验未通过" } else { &msg }
            })
            .to_string());
        }
    }
    if status == Some(401) || status == Some(403) {
        return Ok(
            json!({ "status": "unavailable", "message": SERVER_REJECTED_MESSAGE }).to_string(),
        );
    }
    if let Some(st) = status {
        if st == 429 {
            return Ok(json!({ "status": "unavailable", "message": format!("卡密验证请求过于频繁（HTTP {st}），请稍后重试") }).to_string());
        }
        if st >= 500 {
            return Ok(json!({ "status": "unavailable", "message": format!("卡密服务器暂时不可用（HTTP {st}），请稍后重试") }).to_string());
        }
        return Ok(json!({ "status": "unavailable", "message": format!("卡密服务器返回异常（HTTP {st}），请稍后重试") }).to_string());
    }
    let detail_lower = detail.to_ascii_lowercase();
    if name == "TimeoutError"
        || name == "AbortError"
        || detail_lower.contains("timeout")
        || detail_lower.contains("aborted")
    {
        return Ok(
            json!({ "status": "unavailable", "message": "卡密验证超时，请稍后重试" }).to_string(),
        );
    }
    if is_app_api_error {
        if detail.contains("安全会话建立失败") {
            return Ok(json!({ "status": "unavailable", "message": "无法连接卡密服务器，请检查网络或代理后重试" }).to_string());
        }
        let shown = if detail.is_empty() {
            "请稍后重试"
        } else {
            detail
        };
        return Ok(
            json!({ "status": "unavailable", "message": format!("卡密校验通道异常：{shown}") })
                .to_string(),
        );
    }
    Ok(
        json!({ "status": "unavailable", "message": "无法连接卡密服务器，请检查网络或代理后重试" })
            .to_string(),
    )
}

/// State transition after `validateAndSave` receives `check` ({ status, message }).
pub fn plan_validate_and_save(input_json: &str) -> Result<String, String> {
    let input: Value = serde_json::from_str(input_json).map_err(|e| e.to_string())?;
    let current_key = input
        .get("currentKey")
        .and_then(Value::as_str)
        .unwrap_or("");
    let current_valid = input
        .get("currentValid")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let current_msg = input
        .get("currentMessage")
        .and_then(Value::as_str)
        .unwrap_or("");
    let card = input.get("card").and_then(Value::as_str).unwrap_or("");
    let check = input.get("check").cloned().unwrap_or(Value::Null);
    let save_ok = input.get("saveOk").and_then(Value::as_bool).unwrap_or(true);
    let kind = check
        .get("status")
        .and_then(Value::as_str)
        .unwrap_or("unavailable");
    let message = check
        .get("message")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned();

    let invalid = |k: &str, valid: bool, m: &str, msg: &str, persist: bool| {
        json!({
            "ok": false,
            "state": { "authst": k, "isValid": valid, "message": m },
            "message": msg,
            "persist": persist
        })
        .to_string()
    };
    if kind != "accepted" {
        let state_msg = if kind == "rejected" && current_key == card {
            message.as_str()
        } else {
            current_msg
        };
        let next_valid = if kind == "rejected" && current_key == card {
            false
        } else {
            current_valid
        };
        return Ok(invalid(current_key, next_valid, state_msg, &message, false));
    }
    if !save_ok {
        return Ok(invalid(
            current_key,
            current_valid,
            current_msg,
            "无法保存卡密，请检查本地数据目录后重试",
            false,
        ));
    }
    Ok(json!({
        "ok": true,
        "state": { "authst": card, "isValid": true, "message": "" },
        "message": message,
        "persist": true
    })
    .to_string())
}

pub fn parse_cdk_query(status: i64, body_json: &str) -> Result<String, String> {
    let body: Value = serde_json::from_str(body_json).unwrap_or(Value::Null);
    let response = body.as_object();
    let info = body.get("data").and_then(Value::as_object);
    let response_code = response.and_then(|m| m.get("code")).and_then(Value::as_i64);
    if status != 200 || response_code != Some(200) || info.is_none() {
        let rejected = response_code == Some(status) && status != 200;
        let message = if rejected {
            response
                .and_then(|m| m.get("message"))
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .chars()
                .take(160)
                .collect::<String>()
        } else {
            String::new()
        };
        let msg = if message.is_empty() {
            "查询失败，请稍后重试"
        } else {
            &message
        };
        return Ok(json!({ "ok": false, "message": msg }).to_string());
    }
    let info = info.unwrap();
    let quota = info.get("quota").and_then(Value::as_object);
    let count =
        |v: Option<&Value>| -> i64 { v.and_then(Value::as_i64).filter(|n| *n >= 0).unwrap_or(0) };
    let text = |v: Option<&Value>| -> String { v.and_then(Value::as_str).unwrap_or("").to_owned() };
    let exceeded = quota
        .and_then(|q| q.get("exceeded"))
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let out = json!({
        "ok": true,
        "info": {
            "type": text(info.get("type")),
            "state": text(info.get("state")),
            "activatedAt": text(info.get("activatedAt")),
            "expiresAt": text(info.get("expiresAt")),
            "quota": {
                "limit": count(quota.and_then(|q| q.get("limit"))),
                "used": count(quota.and_then(|q| q.get("used"))),
                "periodDays": count(quota.and_then(|q| q.get("periodDays"))),
                "resetAt": text(quota.and_then(|q| q.get("resetAt"))),
                "exceeded": exceeded
            }
        }
    });
    Ok(out.to_string())
}
