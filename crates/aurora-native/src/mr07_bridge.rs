//! Node-API adapters for MR-07 updater state machine (F3) and CDK auth rules (F2).

use aurora_core::{auth, updater};
use napi_derive::napi;

fn releases_url() -> String {
    format!(
        "https://github.com/{}/releases",
        updater::DEFAULT_RELEASE_REPO
    )
}

#[napi(js_name = "updaterSelectUpdate")]
pub fn updater_select_update(
    releases_json: String,
    current: String,
    target: String,
) -> napi::Result<String> {
    let value: serde_json::Value = serde_json::from_str(&releases_json)
        .map_err(|e| napi::Error::from_reason(e.to_string()))?;
    updater::select_update(&value, &current, &target, &releases_url())
        .map(|v| v.to_string())
        .map_err(napi::Error::from_reason)
}

#[napi(js_name = "updaterInstallerFor")]
pub fn updater_installer_for(platform: String, arch: String, is_deb: bool) -> Option<String> {
    updater::installer_for(&platform, &arch, is_deb).map(str::to_owned)
}

#[napi(js_name = "updaterTransition")]
pub fn updater_transition(input_json: String) -> napi::Result<String> {
    updater::updater_transition(&input_json).map_err(napi::Error::from_reason)
}

#[napi(js_name = "updaterIsAllowedUrl")]
pub fn updater_is_allowed_url(
    candidate: String,
    release_url: String,
    download_url: String,
) -> bool {
    updater::is_allowed_updater_url(&candidate, &releases_url(), &release_url, &download_url)
}

#[napi(js_name = "updaterVerifyIntegrity")]
pub fn updater_verify_integrity(
    actual_size: f64,
    actual_sha256: String,
    expected_size: f64,
    expected_sha256: String,
) -> bool {
    updater::installer_integrity_ok(
        actual_size as u64,
        &actual_sha256,
        expected_size as u64,
        &expected_sha256,
    )
}

#[napi(js_name = "appStatusParseResponse")]
pub fn app_status_parse_response(input_json: String, now_ms: f64) -> napi::Result<String> {
    updater::parse_app_status_response(&input_json, now_ms as i64).map_err(napi::Error::from_reason)
}

#[napi(js_name = "appStatusShouldAutoShow")]
pub fn app_status_should_auto_show(status_json: String, dismissed_id: String) -> bool {
    updater::should_auto_show_app_status(&status_json, &dismissed_id)
}

#[napi(js_name = "appStatusIsSafeUrl")]
pub fn app_status_is_safe_url(raw: String) -> bool {
    updater::is_safe_notice_url(&raw)
}

#[napi(js_name = "authClassifyCheckSuccess")]
pub fn auth_classify_check_success(body_json: String, authst: String) -> napi::Result<String> {
    auth::classify_check_auth_success(&body_json, &authst).map_err(napi::Error::from_reason)
}

#[napi(js_name = "authClassifyCheckError")]
pub fn auth_classify_check_error(input_json: String, authst: String) -> napi::Result<String> {
    auth::classify_check_auth_error(&input_json, &authst).map_err(napi::Error::from_reason)
}

#[napi(js_name = "authPlanValidateAndSave")]
pub fn auth_plan_validate_and_save(input_json: String) -> napi::Result<String> {
    auth::plan_validate_and_save(&input_json).map_err(napi::Error::from_reason)
}

#[napi(js_name = "authParseCdkQuery")]
pub fn auth_parse_cdk_query(status: i64, body_json: String) -> napi::Result<String> {
    auth::parse_cdk_query(status, &body_json).map_err(napi::Error::from_reason)
}
