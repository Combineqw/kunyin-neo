//! Updater release selection, state-machine decisions, URL allowlists and
//! `/app/getAppStatus` (notice / ban / festival free-mode) rules for MR-07 (F3).

use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};

pub const DEFAULT_RELEASE_REPO: &str = "Combineqw/kunyin-neo";

fn js_trim(value: &str) -> &str {
    value.trim_matches(|c: char| c.is_whitespace())
}

fn trim_owned(value: Option<&Value>) -> String {
    value
        .and_then(Value::as_str)
        .map(js_trim)
        .unwrap_or("")
        .to_owned()
}

pub fn installer_for(platform: &str, arch: &str, is_deb: bool) -> Option<&'static str> {
    match (platform, arch) {
        ("win32", "x64") => Some("nsis"),
        ("darwin", "arm64") => Some("dmg"),
        ("linux", "x64") => Some(if is_deb { "deb" } else { "AppImage" }),
        _ => None,
    }
}

pub fn installer_name(version: &str, target: &str) -> String {
    match target {
        "nsis" => format!("kunyin-desktop-{version}-setup.exe"),
        "deb" => format!("kunyin-desktop_{version}_amd64.deb"),
        other => format!("kunyin-desktop-{version}.{other}"),
    }
}

pub fn changelog(body: Option<&Value>) -> String {
    let text = body.and_then(Value::as_str).unwrap_or("");
    let mut lines = text.split('\n');
    let mut collecting = false;
    let mut out: Vec<&str> = Vec::new();
    for raw in lines.by_ref() {
        let line = raw.trim_end_matches('\r');
        if !collecting {
            if line.starts_with("## ") && line.contains("更新内容") {
                collecting = true;
            }
            continue;
        }
        if line.starts_with("## ") && line.contains("下载与校验") {
            break;
        }
        out.push(line);
    }
    if collecting {
        js_trim(&out.join("\n")).to_owned()
    } else {
        js_trim(text).to_owned()
    }
}

fn split_numeric_parts(version: &str) -> (Vec<u64>, bool) {
    let stripped = version.trim_start_matches('v').trim_start_matches('V');
    let plus_removed = stripped.split('+').next().unwrap_or(stripped);
    let mut pieces = plus_removed.split('-');
    let core = pieces.next().unwrap_or("");
    let has_pre = pieces.next().is_some();
    let nums = core
        .split('.')
        .map(|seg| {
            let digits: String = seg.chars().take_while(|c| c.is_ascii_digit()).collect();
            digits.parse::<u64>().unwrap_or(0)
        })
        .collect();
    (nums, has_pre)
}

pub fn is_newer(version: &str, current: &str) -> bool {
    let (a, _) = split_numeric_parts(version);
    let (b, pre) = split_numeric_parts(current);
    let n = a.len().max(b.len());
    for i in 0..n {
        let x = *a.get(i).unwrap_or(&0);
        let y = *b.get(i).unwrap_or(&0);
        if x != y {
            return x > y;
        }
    }
    pre
}

fn is_release_tag(tag: &str) -> Option<String> {
    let rest = tag.strip_prefix("desktop-v")?;
    let parts: Vec<&str> = rest.split('.').collect();
    if parts.len() != 3 {
        return None;
    }
    if parts
        .iter()
        .any(|p| p.is_empty() || !p.bytes().all(|b| b.is_ascii_digit()))
    {
        return None;
    }
    // Reject leading zeros with multi-digit (JS regex \d+ allows them, so accept numeric)
    Some(parts.join("."))
}

pub fn select_update(
    releases: &Value,
    current: &str,
    target: &str,
    releases_url: &str,
) -> Result<Value, String> {
    let list = releases
        .as_array()
        .ok_or_else(|| "GitHub 更新清单格式无效".to_string())?;
    let mut best: Option<(String, Value)> = None;
    for release in list {
        let tag = release
            .get("tag_name")
            .and_then(Value::as_str)
            .ok_or_else(|| "GitHub 更新清单缺少版本标签".to_string())?;
        let draft = release
            .get("draft")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let prerelease = release
            .get("prerelease")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        if draft || prerelease {
            continue;
        }
        let Some(version) = is_release_tag(tag) else {
            continue;
        };
        let baseline = best.as_ref().map(|(v, _)| v.as_str()).unwrap_or(current);
        if !is_newer(&version, baseline) {
            continue;
        }
        let assets = release
            .get("assets")
            .and_then(Value::as_array)
            .ok_or_else(|| "GitHub 更新清单缺少安装包列表".to_string())?;
        let file_name = installer_name(&version, target);
        let found = assets.iter().find(|item| {
            item.get("name").and_then(Value::as_str) == Some(file_name.as_str())
                && item.get("state").and_then(Value::as_str) == Some("uploaded")
        });
        let Some(asset) = found else { continue };
        let digest = asset.get("digest").and_then(Value::as_str).unwrap_or("");
        let sha256 = digest
            .strip_prefix("sha256:")
            .filter(|s| {
                s.len() == 64
                    && s.bytes()
                        .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
            })
            .ok_or_else(|| "GitHub 安装包缺少有效的大小或 SHA-256 校验值".to_string())?;
        let size = asset.get("size").and_then(Value::as_f64).unwrap_or(0.0);
        if size <= 0.0 || size.fract() != 0.0 || size > 9_007_199_254_740_991.0 {
            return Err("GitHub 安装包缺少有效的大小或 SHA-256 校验值".into());
        }
        let info = json!({
            "version": version,
            "logs": changelog(release.get("body")),
            "releaseUrl": format!("{releases_url}/tag/desktop-v{version}"),
            "downUrl": format!("{releases_url}/download/desktop-v{version}/{file_name}"),
            "fileName": file_name,
            "size": size as i64,
            "sha256": sha256
        });
        best = Some((version, info));
    }
    Ok(best.map(|(_, v)| v).unwrap_or(Value::Null))
}

/// Pure state-machine transition for the updater's `state` object.
/// Returns the next `state` and an `event` description for the renderer bridge.
pub fn updater_transition(input_json: &str) -> Result<String, String> {
    let input: Value = serde_json::from_str(input_json).map_err(|e| e.to_string())?;
    let state = input.get("state").cloned().unwrap_or_else(|| json!({}));
    let action = input.get("action").and_then(Value::as_str).unwrap_or("");
    match action {
        "checking" => {
            let silent = input.get("silent").and_then(Value::as_bool).unwrap_or(false);
            let mut next = state;
            if !silent {
                next["status"] = json!("checking");
                next["error"] = json!("");
            }
            Ok(json!({ "state": next, "event": { "type": "checking", "silent": silent } }).to_string())
        }
        "checkResult" => {
            let silent = input.get("silent").and_then(Value::as_bool).unwrap_or(false);
            let info = input.get("info").cloned().unwrap_or(Value::Null);
            let has_info = !info.is_null();
            let prev_status = state.get("status").and_then(Value::as_str).unwrap_or("");
            let prev_sha = state.pointer("/info/sha256").and_then(Value::as_str).unwrap_or("");
            let file_exists = input.get("previousFileExists").and_then(Value::as_bool).unwrap_or(false);
            let new_sha = info.get("sha256").and_then(Value::as_str).unwrap_or("");
            if has_info && prev_status == "downloaded" && !prev_sha.is_empty() && prev_sha == new_sha && file_exists {
                let mut next = state.clone();
                next["info"] = info.clone();
                return Ok(json!({
                    "state": next,
                    "event": { "type": "downloaded", "info": info, "filePath": next.get("filePath").cloned().unwrap_or(json!("")) }
                })
                .to_string());
            }
            let next = json!({
                "status": if has_info { "available" } else { "not-available" },
                "info": info,
                "percent": 0,
                "downloadedBytes": 0,
                "totalBytes": 0,
                "filePath": "",
                "error": ""
            });
            let evt = if has_info {
                json!({ "type": "available", "info": next["info"], "silent": silent })
            } else {
                json!({ "type": "not-available", "silent": silent })
            };
            Ok(json!({ "state": next, "event": evt }).to_string())
        }
        "checkError" => {
            let silent = input.get("silent").and_then(Value::as_bool).unwrap_or(false);
            let message = input.get("message").and_then(Value::as_str).unwrap_or("").to_owned();
            let mut next = state.clone();
            if !silent {
                next["status"] = json!("error");
                next["error"] = json!(message);
            }
            Ok(json!({ "state": next, "event": { "type": "error", "message": message, "silent": silent } }).to_string())
        }
        "progress" => {
            let downloaded = input.get("downloadedBytes").and_then(Value::as_f64).unwrap_or(0.0);
            let total = input.get("totalBytes").and_then(Value::as_f64).unwrap_or(0.0);
            let percent = if total > 0.0 { ((downloaded / total) * 100.0).min(100.0) } else { 0.0 };
            let mut next = state;
            next["status"] = json!("downloading");
            next["percent"] = json!(percent);
            next["downloadedBytes"] = json!(downloaded);
            next["totalBytes"] = json!(total);
            Ok(json!({
                "state": next,
                "event": { "type": "progress", "percent": percent, "downloadedBytes": downloaded, "totalBytes": total }
            })
            .to_string())
        }
        "downloaded" => {
            let info = input.get("info").cloned().unwrap_or(Value::Null);
            let file_path = input.get("filePath").and_then(Value::as_str).unwrap_or("");
            let size = info.get("size").and_then(Value::as_f64).unwrap_or(0.0);
            let next = json!({
                "status": "downloaded",
                "info": info,
                "percent": 100,
                "downloadedBytes": size,
                "totalBytes": size,
                "filePath": file_path,
                "error": ""
            });
            Ok(json!({
                "state": next,
                "event": { "type": "downloaded", "info": next["info"], "filePath": file_path }
            })
            .to_string())
        }
        "cancelled" => {
            let info = state.get("info").cloned().unwrap_or(Value::Null);
            let next = json!({
                "status": "available", "info": info, "percent": 0, "downloadedBytes": 0,
                "totalBytes": 0, "filePath": "", "error": ""
            });
            Ok(json!({ "state": next, "event": { "type": "cancelled", "info": info } }).to_string())
        }
        "downloadError" => {
            let message = input.get("message").and_then(Value::as_str).unwrap_or("");
            let full = format!("下载失败：{message}");
            let mut next = state;
            next["status"] = json!("error");
            next["percent"] = json!(0);
            next["filePath"] = json!("");
            next["error"] = json!(full);
            Ok(json!({ "state": next, "event": { "type": "error", "message": full } }).to_string())
        }
        "downloadErrorNoInfo" => {
            Ok(json!({ "state": state, "event": { "type": "error", "message": "暂无可下载的更新信息" } }).to_string())
        }
        _ => Ok(json!({ "state": state, "event": Value::Null }).to_string()),
    }
}

pub fn is_allowed_updater_url(
    candidate: &str,
    releases_url: &str,
    release_url: &str,
    download_url: &str,
) -> bool {
    let trimmed = js_trim(candidate);
    trimmed == releases_url
        || (!release_url.is_empty() && trimmed == release_url)
        || (!download_url.is_empty() && trimmed == download_url)
}

pub fn installer_integrity_ok(
    actual_size: u64,
    actual_sha256_hex: &str,
    expected_size: u64,
    expected_sha256_hex: &str,
) -> bool {
    actual_size == expected_size && actual_sha256_hex.eq_ignore_ascii_case(expected_sha256_hex)
}

// ───────────────────────── App status / notice / festival free mode ─────────────────────────

pub fn compute_notice_id(content: &str, uri: &str, button_text: &str) -> String {
    let arr = json!([content, uri, button_text]).to_string();
    format!("{:x}", Sha256::digest(arr.as_bytes()))
}

pub fn parse_app_status_response(input_json: &str, now_ms: i64) -> Result<String, String> {
    let raw: Value = serde_json::from_str(input_json).map_err(|e| e.to_string())?;
    let code_ok = match raw.get("code") {
        Some(Value::String(s)) => s == "200",
        Some(Value::Number(n)) => n.as_i64() == Some(200) || n.as_f64() == Some(200.0),
        _ => false,
    };
    if !code_ok {
        return Ok("null".to_string());
    }
    let Some(data) = raw.get("data").and_then(Value::as_object) else {
        return Ok("null".to_string());
    };
    let banned = data.get("banned").and_then(Value::as_bool).unwrap_or(false);
    let ban_message = trim_owned(data.get("ban_message"));
    let mut notice: Value = Value::Null;
    if let Some(obj) = data.get("notice").and_then(Value::as_object) {
        let content = trim_owned(obj.get("content"));
        if !content.is_empty() {
            notice = json!({
                "content": content,
                "uri": trim_owned(obj.get("uri")),
                "buttonText": trim_owned(obj.get("button_text"))
            });
        }
    }
    let notice_id = if notice.is_null() {
        String::new()
    } else {
        compute_notice_id(
            notice["content"].as_str().unwrap_or(""),
            notice["uri"].as_str().unwrap_or(""),
            notice["buttonText"].as_str().unwrap_or(""),
        )
    };
    let mut free_mode =
        json!({ "active": false, "title": "", "description": "", "startAt": "", "endAt": "" });
    if let Some(fm) = data.get("free_mode").and_then(Value::as_object) {
        if fm.get("active").and_then(Value::as_bool) == Some(true) {
            free_mode = json!({
                "active": true,
                "title": trim_owned(fm.get("title")),
                "description": trim_owned(fm.get("description")),
                "startAt": trim_owned(fm.get("start_at")),
                "endAt": trim_owned(fm.get("end_at"))
            });
        }
    }
    let out = json!({
        "banned": banned,
        "banMessage": ban_message,
        "notice": notice,
        "noticeId": notice_id,
        "freeMode": free_mode,
        "fetchedAt": now_ms
    });
    Ok(out.to_string())
}

pub fn should_auto_show_app_status(status_json: &str, dismissed_id: &str) -> bool {
    let Ok(s) = serde_json::from_str::<Value>(status_json) else {
        return false;
    };
    if s.get("banned").and_then(Value::as_bool) == Some(true) {
        return true;
    }
    let id = s.get("noticeId").and_then(Value::as_str).unwrap_or("");
    s.get("notice").map(|n| !n.is_null()).unwrap_or(false) && !id.is_empty() && id != dismissed_id
}

pub fn is_safe_notice_url(raw: &str) -> bool {
    let t = js_trim(raw);
    let lower = t.to_ascii_lowercase();
    let rest = if let Some(r) = lower.strip_prefix("https://") {
        r
    } else if let Some(r) = lower.strip_prefix("http://") {
        r
    } else {
        return false;
    };
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    !authority.is_empty() && !authority.contains('@')
}

#[allow(dead_code)]
fn _keep_map_used(m: &Map<String, Value>) -> usize {
    m.len()
}
#[cfg(test)]
mod updater_and_auth_tests {
    use crate::auth::*;
    use crate::updater::*;
    use serde_json::json;

    #[test]
    fn release_selection_and_semver() {
        assert_eq!(installer_for("win32", "x64", false), Some("nsis"));
        assert_eq!(
            installer_name("1.2.3", "nsis"),
            "kunyin-desktop-1.2.3-setup.exe"
        );
        assert!(is_newer("1.2.0", "1.2.0-alpha.13"));
        assert!(!is_newer("1.1.4", "1.1.4"));
        let list = json!([
            { "tag_name": "desktop-v1.1.4", "prerelease": false, "draft": false, "body": "## 📋 更新内容\n\n修bug\n\n## 📦 下载与校验\n...", "assets": [{ "name": "kunyin-desktop-1.1.4-setup.exe", "state": "uploaded", "size": 123, "digest": "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef" }] },
            { "tag_name": "desktop-v2.0.0-beta", "prerelease": true, "draft": false, "assets": [] }
        ]);
        let picked =
            select_update(&list, "1.1.2", "nsis", "https://github.com/a/b/releases").unwrap();
        assert_eq!(picked["version"], "1.1.4");
        assert_eq!(picked["logs"], "修bug");
    }

    #[test]
    fn updater_state_machine_transitions() {
        let start = json!({ "status": "idle", "info": null, "percent": 0, "downloadedBytes": 0, "totalBytes": 0, "filePath": "", "error": "" });
        let out: Value = serde_json::from_str(&updater_transition(&json!({ "state": start, "action": "progress", "downloadedBytes": 50, "totalBytes": 200 }).to_string()).unwrap()).unwrap();
        assert_eq!(out["state"]["percent"], json!(25.0));
        let dl: Value = serde_json::from_str(&updater_transition(&json!({ "state": out["state"], "action": "downloaded", "info": { "size": 200 }, "filePath": "/tmp/a.exe" }).to_string()).unwrap()).unwrap();
        assert_eq!(dl["state"]["status"], "downloaded");
        assert_eq!(dl["state"]["percent"], json!(100));
        assert!(is_allowed_updater_url(
            "https://github.com/a/b/releases",
            "https://github.com/a/b/releases",
            "",
            ""
        ));
        assert!(!is_allowed_updater_url(
            "https://evil.test",
            "https://github.com/a/b/releases",
            "",
            ""
        ));
    }

    #[test]
    fn app_status_parse_and_notice_policy() {
        let body = json!({ "code": "200", "data": { "banned": true, "ban_message": "停用", "notice": { "content": "公告", "uri": "https://a.test", "button_text": " 详情 " }, "free_mode": { "active": true, "title": "春节免费" } } }).to_string();
        let s: Value =
            serde_json::from_str(&parse_app_status_response(&body, 1000).unwrap()).unwrap();
        assert_eq!(s["banned"], true);
        assert_eq!(s["notice"]["buttonText"], "详情");
        assert_eq!(s["freeMode"]["title"], "春节免费");
        assert!(should_auto_show_app_status(&s.to_string(), ""));
        assert!(is_safe_notice_url("https://a.test/path"));
        assert!(!is_safe_notice_url("javascript:alert(1)"));
        assert!(!is_safe_notice_url("https://user:pass@a.test"));
    }

    #[test]
    fn cdk_check_auth_and_query_and_transition() {
        let ok = classify_check_auth_success(
            r#"{"valid":true,"message":"  已激活 SECRET-KEY  "}"#,
            "SECRET-KEY",
        )
        .unwrap();
        assert!(ok.contains("已激活 [卡密]"));
        assert!(ok.contains("accepted"));
        let err = classify_check_auth_error(
            r#"{"status":403,"body":{"valid":false,"message":"卡密无效 SECRET"}}"#,
            "SECRET",
        )
        .unwrap();
        assert!(err.contains("rejected"));
        let err2 = classify_check_auth_error(r#"{"status":502}"#, "k").unwrap();
        assert!(err2.contains("暂时不可用"));

        let plan: Value = serde_json::from_str(
            &plan_validate_and_save(
                &json!({
                    "currentKey": "k1", "currentValid": true, "currentMessage": "", "card": "k2",
                    "check": { "status": "rejected", "message": "无效" }, "saveOk": true
                })
                .to_string(),
            )
            .unwrap(),
        )
        .unwrap();
        assert_eq!(plan["ok"], false);
        assert_eq!(plan["state"]["isValid"], true);

        let q: Value = serde_json::from_str(
            &parse_cdk_query(
                200,
                r#"{"code":200,"data":{"type":"月卡","quota":{"limit":"10","used":-2}}}"#,
            )
            .unwrap(),
        )
        .unwrap();
        assert_eq!(q["info"]["quota"]["limit"], json!(0));
        assert_eq!(q["info"]["type"], "月卡");
    }
}
