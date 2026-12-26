//! Node-API adapters for LX sync codec, crypto, RPC and list planning (MR-04).

use aurora_core::sync::{codec, crypto, list, rpc};
use napi::bindgen_prelude::Buffer;
use napi_derive::napi;

#[napi(js_name = "syncSongFromJson")]
pub fn sync_song_from_json(input_json: String) -> napi::Result<String> {
    match codec::song_from_json_str(&input_json) {
        Ok(Some(value)) => Ok(value),
        Ok(None) => Ok("null".to_string()),
        Err(error) => Err(napi::Error::from_reason(error)),
    }
}

#[napi(js_name = "syncSongToJson")]
pub fn sync_song_to_json(input_json: String) -> napi::Result<String> {
    codec::song_to_json_str(&input_json).map_err(napi::Error::from_reason)
}

#[napi(js_name = "syncDeriveAesKey")]
pub fn sync_derive_aes_key(password: String) -> String {
    crypto::derive_aes_key(&password)
}

#[napi(js_name = "syncAesEncrypt")]
pub fn sync_aes_encrypt(plain: String, key_b64: String) -> napi::Result<String> {
    crypto::aes_encrypt(&plain, &key_b64).map_err(napi::Error::from_reason)
}

#[napi(js_name = "syncAesDecrypt")]
pub fn sync_aes_decrypt(cipher_b64: String, key_b64: String) -> napi::Result<String> {
    crypto::aes_decrypt(&cipher_b64, &key_b64).map_err(napi::Error::from_reason)
}

#[napi(js_name = "syncMd5OfListData")]
pub fn sync_md5_of_list_data(json_text: String) -> String {
    crypto::md5_of_json_text(&json_text)
}

#[napi(js_name = "syncCompressMsg")]
pub fn sync_compress_msg(msg: String) -> napi::Result<String> {
    crypto::compress_msg(&msg).map_err(napi::Error::from_reason)
}

#[napi(js_name = "syncDecompressMsg")]
pub fn sync_decompress_msg(msg: String) -> napi::Result<String> {
    crypto::decompress_msg(&msg).map_err(napi::Error::from_reason)
}

#[napi(js_name = "syncDecompressGzipBytes")]
pub fn sync_decompress_gzip_bytes(data: Buffer) -> napi::Result<String> {
    crypto::decompress_gzip_bytes(data.as_ref()).map_err(napi::Error::from_reason)
}

#[napi(js_name = "syncIsGzipBytes")]
pub fn sync_is_gzip_bytes(data: Buffer) -> bool {
    crypto::is_gzip_bytes(data.as_ref())
}

#[napi(js_name = "syncBuildListData")]
pub fn sync_build_list_data(input_json: String) -> napi::Result<String> {
    list::build_list_data_json(&input_json).map_err(napi::Error::from_reason)
}

#[napi(js_name = "syncPlanListData")]
pub fn sync_plan_list_data(input_json: String) -> napi::Result<String> {
    list::plan_list_data_json(&input_json).map_err(napi::Error::from_reason)
}

#[napi(js_name = "syncPlanSyncAction")]
pub fn sync_plan_sync_action(input_json: String) -> napi::Result<String> {
    list::plan_sync_action_json(&input_json).map_err(napi::Error::from_reason)
}

#[napi(js_name = "syncRpcBuildRequest")]
pub fn sync_rpc_build_request(method: String, seq: i64, args_json: String) -> napi::Result<String> {
    rpc::build_request(&method, seq, &args_json).map_err(napi::Error::from_reason)
}

#[napi(js_name = "syncRpcClassifyIncoming")]
pub fn sync_rpc_classify_incoming(text: String) -> String {
    rpc::classify_incoming(&text)
}

#[napi(js_name = "syncRpcEncodeReplyOk")]
pub fn sync_rpc_encode_reply_ok(name: String, result_json: String) -> napi::Result<String> {
    let value = if result_json.trim().is_empty() {
        None
    } else {
        match rpc::parse_json_value(&result_json) {
            Ok(v) => Some(v),
            Err(error) => return Err(napi::Error::from_reason(error)),
        }
    };
    rpc::encode_reply_ok(&name, value.as_ref()).map_err(napi::Error::from_reason)
}

#[napi(js_name = "syncRpcEncodeReplyError")]
pub fn sync_rpc_encode_reply_error(name: String, err: String) -> String {
    rpc::encode_reply_error(&name, &err)
}
