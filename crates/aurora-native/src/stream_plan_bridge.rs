//! Node-API adapters for streaming protocol planning (`aurora-audio::stream_plan`, MR-06).

use aurora_audio::stream_plan as sp;
use napi::bindgen_prelude::Buffer;
use napi_derive::napi;

#[napi(js_name = "streamProtocolResolveLocalRange")]
pub fn stream_protocol_resolve_local_range(range: Option<String>, size: f64) -> String {
    sp::parse_local_range(range.as_deref(), size as i64).to_string()
}

#[napi(js_name = "streamProtocolLocalFilePlan")]
pub fn stream_protocol_local_file_plan(
    path: String,
    exists: bool,
    size: f64,
    range: Option<String>,
) -> String {
    sp::local_file_plan(&path, exists, size as i64, range.as_deref()).to_string()
}

#[napi(js_name = "streamProtocolRegistryRegister")]
pub fn stream_protocol_registry_register(input_json: String) -> napi::Result<String> {
    sp::registry_register(&input_json).map_err(napi::Error::from_reason)
}

#[napi(js_name = "streamProtocolRegistryTouch")]
pub fn stream_protocol_registry_touch(token: String) -> String {
    sp::registry_touch(&token)
}

#[napi(js_name = "streamProtocolRegistryClearToken")]
pub fn stream_protocol_registry_clear_token(token: String) -> bool {
    sp::registry_clear_token(&token)
}

#[napi(js_name = "streamProtocolRegistryClearCencKey")]
pub fn stream_protocol_registry_clear_cenc_key(token: String) -> bool {
    sp::registry_clear_cenc_key(&token)
}

#[napi(js_name = "streamProtocolRegistryResetForTests")]
pub fn stream_protocol_registry_reset_for_tests() {
    sp::registry_reset_for_tests();
}

#[napi(js_name = "streamProtocolPlanUpstreamRequest")]
pub fn stream_protocol_plan_upstream_request(input_json: String) -> napi::Result<String> {
    sp::plan_upstream_request(&input_json).map_err(napi::Error::from_reason)
}

#[napi(js_name = "streamProtocolPlanRetry")]
pub fn stream_protocol_plan_retry(input_json: String) -> napi::Result<String> {
    sp::plan_retry(&input_json).map_err(napi::Error::from_reason)
}

#[napi(js_name = "streamProtocolPlanUpstreamResponse")]
pub fn stream_protocol_plan_upstream_response(input_json: String) -> napi::Result<String> {
    sp::plan_upstream_response(&input_json).map_err(napi::Error::from_reason)
}

#[napi(js_name = "streamProtocolPrefetchEligible")]
pub fn stream_protocol_prefetch_eligible(input_json: String) -> bool {
    sp::prefetch_cache_eligible(&input_json)
}

#[napi(js_name = "streamProtocolRequiresAv3aProbe")]
pub fn stream_protocol_requires_av3a_probe(url: String, source: String, quality: String) -> bool {
    sp::requires_av3a_probe(&url, &source, &quality)
}

#[napi(js_name = "streamProtocolMimeFromUrl")]
pub fn stream_protocol_mime_from_url(url: String) -> Option<String> {
    sp::mime_from_url(&url).map(str::to_owned)
}

#[napi(js_name = "streamProtocolCencBoxHeader")]
pub fn stream_protocol_cenc_box_header(
    bytes: Buffer,
    offset: f64,
    file_size: f64,
) -> napi::Result<String> {
    sp::cenc_box_header(bytes.as_ref(), offset as i64, file_size as i64)
        .map(|v| v.to_string())
        .map_err(napi::Error::from_reason)
}

#[napi(js_name = "streamProtocolCencBoxAction")]
pub fn stream_protocol_cenc_box_action(input_json: String) -> napi::Result<String> {
    sp::cenc_box_action(&input_json).map_err(napi::Error::from_reason)
}

#[napi(js_name = "streamProtocolCencChunkPlan")]
pub fn stream_protocol_cenc_chunk_plan(input_json: String) -> napi::Result<String> {
    sp::cenc_chunk_plan(&input_json).map_err(napi::Error::from_reason)
}

#[napi(js_name = "streamProtocolIsValidCencHex")]
pub fn stream_protocol_is_valid_cenc_hex(value: String) -> bool {
    sp::is_valid_cenc_hex(&value)
}

#[napi(js_name = "streamProtocolCencNextStep")]
pub fn stream_protocol_cenc_next_step(input_json: String) -> napi::Result<String> {
    sp::cenc_next_step(&input_json).map_err(napi::Error::from_reason)
}
