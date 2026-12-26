//! N-API adapter for the shared aurora-core library.

#![deny(clippy::unwrap_used)]

pub mod cenc;
pub mod download_bridge;
pub mod library_index;
pub mod library_write;
pub mod local_audio;
pub mod mr07_bridge;
pub mod play_history;
pub mod prefetch;
pub mod qs;
pub mod stream_plan_bridge;
pub mod sync_bridge;

use std::collections::HashMap;
use std::fs::{File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock, Weak};

use aurora_audio::{
    enumerate_audio_devices, negotiate_remote_format, probe_capabilities, resolve_replay_gain_db,
    DspPipelineConfig, NativeAudioSink, NativeDspPipeline, NativePlaybackEngine, NativeSinkStatus,
    PcmFormat, PlaybackState, Qmc2Decryptor, RemotePlaybackShadowSession, ReplayGainDsp,
    StreamCache, StreamDecodeOutput, StreamDecodeState, StreamDecoder,
};
use aurora_core::{
    download::{self, DownloadSession},
    lyric_rules, lyrics, matcher, metadata, miuix, network, provider, scan, settings_io, sync,
    theme, AuroraError,
};
use aurora_player::PlaybackSession;
use napi::bindgen_prelude::{AsyncTask, Buffer};
use napi::{Env, Task};
use napi_derive::napi;

const MAX_CENC_INIT_SEGMENT_BYTES: usize = 16 * 1024 * 1024;
const MAX_CENC_RANGE_BYTES: usize = 16 * 1024 * 1024;

pub struct CencSessionCreateTask {
    init_segment: Vec<u8>,
    key_id: Vec<u8>,
    key: Vec<u8>,
}

impl Task for CencSessionCreateTask {
    type Output = String;
    type JsValue = String;

    fn compute(&mut self) -> napi::Result<Self::Output> {
        cenc::create_session(&self.init_segment, &self.key_id, &self.key)
            .map_err(napi::Error::from_reason)
    }

    fn resolve(&mut self, _env: Env, session_id: String) -> napi::Result<Self::JsValue> {
        Ok(session_id)
    }
}

/// Parse a CENC-protected fragmented MP4 init segment and retain its ClearKey.
#[napi(js_name = "audioCencSessionCreate", ts_return_type = "Promise<string>")]
pub fn audio_cenc_session_create(
    init_segment: Buffer,
    key_id: Buffer,
    key: Buffer,
) -> napi::Result<AsyncTask<CencSessionCreateTask>> {
    if init_segment.len() > MAX_CENC_INIT_SEGMENT_BYTES {
        return Err(napi::Error::from_reason("CENC 初始化段超过 16 MiB 限制"));
    }
    if key_id.len() != 16 || key.len() != 16 {
        return Err(napi::Error::from_reason(
            "CENC KID 与 ClearKey 必须各为 16 字节",
        ));
    }
    Ok(AsyncTask::new(CencSessionCreateTask {
        init_segment: init_segment.to_vec(),
        key_id: key_id.to_vec(),
        key: key.to_vec(),
    }))
}

pub struct CencRangeDecryptTask {
    session_id: String,
    range_start: u64,
    bytes: Vec<u8>,
}

impl Task for CencRangeDecryptTask {
    type Output = Vec<u8>;
    type JsValue = Buffer;

    fn compute(&mut self) -> napi::Result<Self::Output> {
        cenc::decrypt_range(&self.session_id, self.range_start, &mut self.bytes)
            .map_err(napi::Error::from_reason)?;
        Ok(std::mem::take(&mut self.bytes))
    }

    fn resolve(&mut self, _env: Env, bytes: Self::Output) -> napi::Result<Self::JsValue> {
        Ok(Buffer::from(bytes))
    }
}

/// Decrypt complete CENC samples inside a fetched moof/mdat range on a worker.
#[napi(js_name = "audioCencDecryptRange", ts_return_type = "Promise<Buffer>")]
pub fn audio_cenc_decrypt_range(
    session_id: String,
    range_start: i64,
    bytes: Buffer,
) -> napi::Result<AsyncTask<CencRangeDecryptTask>> {
    if range_start < 0 || bytes.len() > MAX_CENC_RANGE_BYTES {
        return Err(napi::Error::from_reason("CENC 分片范围无效或超过 16 MiB"));
    }
    Ok(AsyncTask::new(CencRangeDecryptTask {
        session_id,
        range_start: range_start as u64,
        bytes: bytes.to_vec(),
    }))
}

/// Release a native CENC session after the current track is stopped.
#[napi(js_name = "audioCencSessionClose")]
pub fn audio_cenc_session_close(session_id: String) -> napi::Result<bool> {
    cenc::close_session(&session_id).map_err(napi::Error::from_reason)
}

const MAX_CENC_MDAT_RANGES: usize = 4096;
const MAX_CENC_MDAT_RANGES_JSON_BYTES: usize = 1024 * 1024;

pub struct CencClassicSessionCreateTask {
    moov: Vec<u8>,
    file_size: u64,
    mdat_ranges_json: String,
    expected_key_id: Option<Vec<u8>>,
    key: Vec<u8>,
}

impl Task for CencClassicSessionCreateTask {
    type Output = String;
    type JsValue = String;

    fn compute(&mut self) -> napi::Result<Self::Output> {
        let values: serde_json::Value = serde_json::from_str(&self.mdat_ranges_json)
            .map_err(|_| napi::Error::from_reason("CENC mdat 范围不是有效 JSON"))?;
        let ranges = values
            .as_array()
            .ok_or_else(|| napi::Error::from_reason("CENC mdat 范围必须为数组"))?;
        if ranges.len() > MAX_CENC_MDAT_RANGES {
            return Err(napi::Error::from_reason("CENC mdat 范围数量超过限制"));
        }
        let mut parsed = Vec::with_capacity(ranges.len());
        for range in ranges {
            let offset = range
                .get("offset")
                .and_then(serde_json::Value::as_u64)
                .ok_or_else(|| napi::Error::from_reason("CENC mdat 偏移无效"))?;
            let length = range
                .get("length")
                .and_then(serde_json::Value::as_u64)
                .ok_or_else(|| napi::Error::from_reason("CENC mdat 长度无效"))?;
            parsed.push(aurora_audio::CencByteRange { offset, length });
        }
        let key_id = self.expected_key_id.as_deref();
        cenc::create_classic_session(&self.moov, self.file_size, &parsed, key_id, &self.key)
            .map_err(napi::Error::from_reason)
    }

    fn resolve(&mut self, _env: Env, session_id: String) -> napi::Result<Self::JsValue> {
        Ok(session_id)
    }
}

/// Create a classic MP4 CENC session from a bounded moov range and mdat payload index.
#[napi(
    js_name = "audioCencClassicSessionCreate",
    ts_return_type = "Promise<string>"
)]
pub fn audio_cenc_classic_session_create(
    moov: Buffer,
    file_size: i64,
    mdat_payload_ranges_json: String,
    expected_key_id: Option<Buffer>,
    key: Buffer,
) -> napi::Result<AsyncTask<CencClassicSessionCreateTask>> {
    if file_size < 0 || moov.len() > MAX_CENC_INIT_SEGMENT_BYTES {
        return Err(napi::Error::from_reason(
            "CENC classic MP4 元数据范围无效或超过限制",
        ));
    }
    if mdat_payload_ranges_json.len() > MAX_CENC_MDAT_RANGES_JSON_BYTES {
        return Err(napi::Error::from_reason("CENC mdat 范围列表超过 1 MiB"));
    }
    if key.len() != 16
        || expected_key_id
            .as_ref()
            .is_some_and(|value| value.len() != 16)
    {
        return Err(napi::Error::from_reason(
            "CENC ClearKey 与可选 KID 必须各为 16 字节",
        ));
    }
    Ok(AsyncTask::new(CencClassicSessionCreateTask {
        moov: moov.to_vec(),
        file_size: file_size as u64,
        mdat_ranges_json: mdat_payload_ranges_json,
        expected_key_id: expected_key_id.map(|bytes| bytes.to_vec()),
        key: key.to_vec(),
    }))
}

/// Return classic CENC audio metadata. Key material and KID remain native-only.
#[napi(js_name = "audioCencClassicSessionInfo")]
pub fn audio_cenc_classic_session_info(session_id: String) -> napi::Result<String> {
    let info = cenc::classic_session_info(&session_id).map_err(napi::Error::from_reason)?;
    serde_json::to_string(&serde_json::json!({
        "sampleFormat": info.sample_format,
        "timeScale": info.time_scale,
        "sampleCount": info.sample_count,
        "durationTicks": info.duration_ticks
    }))
    .map_err(|_| napi::Error::from_reason("CENC 元数据无法序列化"))
}

/// List indexed classic samples that intersect an absolute byte range.
#[napi(js_name = "audioCencClassicSamplesForRange")]
pub fn audio_cenc_classic_samples_for_range(
    session_id: String,
    start: i64,
    length: i64,
) -> napi::Result<String> {
    if start < 0 || length < 0 || length > MAX_CENC_RANGE_BYTES as i64 {
        return Err(napi::Error::from_reason("CENC 样本查询范围无效"));
    }
    let samples = cenc::classic_samples_for_range(&session_id, start as u64, length as u64)
        .map_err(napi::Error::from_reason)?;
    let values = samples
        .into_iter()
        .map(|sample| {
            serde_json::json!({
                "sampleIndex": sample.sample_index,
                "offset": sample.offset,
                "length": sample.length,
                "decodeTimeTicks": sample.decode_time_ticks,
                "durationTicks": sample.duration_ticks
            })
        })
        .collect::<Vec<_>>();
    serde_json::to_string(&values).map_err(|_| napi::Error::from_reason("CENC 样本列表无法序列化"))
}

/// Clear the CENC-only metadata boxes in a same-sized classic MP4 moov.
#[napi(js_name = "audioCencClassicMoovClear")]
pub fn audio_cenc_classic_moov_clear(session_id: String, mut moov: Buffer) -> napi::Result<Buffer> {
    if moov.len() > MAX_CENC_INIT_SEGMENT_BYTES {
        return Err(napi::Error::from_reason("CENC moov 超过 16 MiB 限制"));
    }
    cenc::clear_classic_moov(&session_id, moov.as_mut()).map_err(napi::Error::from_reason)?;
    Ok(moov)
}

pub struct CencClassicRangeDecryptTask {
    session_id: String,
    range_start: u64,
    bytes: Vec<u8>,
    sample_index: Option<u64>,
}

impl Task for CencClassicRangeDecryptTask {
    type Output = Vec<u8>;
    type JsValue = Buffer;

    fn compute(&mut self) -> napi::Result<Self::Output> {
        if let Some(sample_index) = self.sample_index {
            cenc::decrypt_classic_sample(&self.session_id, sample_index, &mut self.bytes)
                .map_err(napi::Error::from_reason)?;
        } else {
            cenc::decrypt_classic_range(&self.session_id, self.range_start, &mut self.bytes)
                .map_err(napi::Error::from_reason)?;
        }
        Ok(std::mem::take(&mut self.bytes))
    }

    fn resolve(&mut self, _env: Env, bytes: Self::Output) -> napi::Result<Self::JsValue> {
        Ok(Buffer::from(bytes))
    }
}

/// Decrypt every complete classic CENC sample in a padded byte range.
#[napi(
    js_name = "audioCencClassicRangeDecrypt",
    ts_return_type = "Promise<Buffer>"
)]
pub fn audio_cenc_classic_range_decrypt(
    session_id: String,
    range_start: i64,
    bytes: Buffer,
) -> napi::Result<AsyncTask<CencClassicRangeDecryptTask>> {
    if range_start < 0 || bytes.len() > MAX_CENC_RANGE_BYTES {
        return Err(napi::Error::from_reason(
            "CENC classic 解密范围无效或超过 16 MiB",
        ));
    }
    Ok(AsyncTask::new(CencClassicRangeDecryptTask {
        session_id,
        range_start: range_start as u64,
        bytes: bytes.to_vec(),
        sample_index: None,
    }))
}

/// Decrypt one full indexed classic CENC sample on a worker thread.
#[napi(
    js_name = "audioCencClassicSampleDecrypt",
    ts_return_type = "Promise<Buffer>"
)]
pub fn audio_cenc_classic_sample_decrypt(
    session_id: String,
    sample_index: i64,
    bytes: Buffer,
) -> napi::Result<AsyncTask<CencClassicRangeDecryptTask>> {
    if sample_index < 0 || bytes.len() > MAX_CENC_RANGE_BYTES {
        return Err(napi::Error::from_reason("CENC classic 样本解密参数无效"));
    }
    Ok(AsyncTask::new(CencClassicRangeDecryptTask {
        session_id,
        range_start: 0,
        bytes: bytes.to_vec(),
        sample_index: Some(sample_index as u64),
    }))
}

pub struct CencClassicFileClearTask {
    input_path: String,
    output_path: String,
    key_hex: String,
    expected_kid_hex: Option<String>,
}

impl Task for CencClassicFileClearTask {
    type Output = String;
    type JsValue = String;

    fn compute(&mut self) -> napi::Result<Self::Output> {
        let info = cenc::clear_classic_mp4_file(
            &self.input_path,
            &self.output_path,
            &self.key_hex,
            self.expected_kid_hex.as_deref(),
        )
        .map_err(napi::Error::from_reason)?;
        serde_json::to_string(&serde_json::json!({
            "sampleFormat": info.sample_format,
            "timeScale": info.time_scale,
            "sampleCount": info.sample_count,
            "durationTicks": info.duration_ticks
        }))
        .map_err(|_| napi::Error::from_reason("CENC 文件元数据无法序列化"))
    }

    fn resolve(&mut self, _env: Env, metadata_json: String) -> napi::Result<Self::JsValue> {
        Ok(metadata_json)
    }
}

/// Produce a clear AAC/FLAC MP4 with bounded-memory copying and sample decryption.
#[napi(
    js_name = "audioCencClassicFileClear",
    ts_return_type = "Promise<string>"
)]
pub fn audio_cenc_classic_file_clear(
    input_path: String,
    output_path: String,
    key_hex: String,
    expected_kid_hex: Option<String>,
) -> napi::Result<AsyncTask<CencClassicFileClearTask>> {
    if input_path.len() > 32_768
        || output_path.len() > 32_768
        || key_hex.len() > 128
        || expected_kid_hex.as_ref().is_some_and(|kid| kid.len() > 128)
    {
        return Err(napi::Error::from_reason("CENC 文件清除参数超过限制"));
    }
    Ok(AsyncTask::new(CencClassicFileClearTask {
        input_path,
        output_path,
        key_hex,
        expected_kid_hex,
    }))
}
/// Source scripts and HTTPS requests run on a libuv worker, not Electron's
/// JavaScript/main thread. The QuickJS runtime itself never crosses threads.
pub struct LxSourceInspectTask {
    script: String,
}

impl Task for LxSourceInspectTask {
    type Output = String;
    type JsValue = String;

    fn compute(&mut self) -> napi::Result<Self::Output> {
        let info = aurora_source::inspect_script(&self.script).map_err(napi::Error::from_reason)?;
        serde_json::to_string(&info).map_err(|error| napi::Error::from_reason(error.to_string()))
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> napi::Result<Self::JsValue> {
        Ok(output)
    }
}

pub struct LxSourceResolveTask {
    script: String,
    source: String,
    music_info_json: String,
    quality: String,
}

impl Task for LxSourceResolveTask {
    type Output = String;
    type JsValue = String;

    fn compute(&mut self) -> napi::Result<Self::Output> {
        if self.music_info_json.len() > aurora_source::MAX_SCRIPT_BYTES {
            return Err(napi::Error::from_reason("LX 歌曲信息超过 1 MiB 限制"));
        }
        let music_info: serde_json::Value = serde_json::from_str(&self.music_info_json)
            .map_err(|_| napi::Error::from_reason("LX 歌曲信息不是有效的 JSON"))?;
        aurora_source::resolve_script(&self.script, &self.source, &music_info, &self.quality)
            .map_err(napi::Error::from_reason)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> napi::Result<Self::JsValue> {
        Ok(output)
    }
}

/// Inspect the actual LX initialization handshake; network is disabled.
#[napi(js_name = "lxSourceInspect", ts_return_type = "Promise<string>")]
pub fn lx_source_inspect(script: String) -> AsyncTask<LxSourceInspectTask> {
    AsyncTask::new(LxSourceInspectTask { script })
}

/// Resolve one bounded LX musicUrl request on a worker thread.
#[napi(js_name = "lxSourceResolve", ts_return_type = "Promise<string>")]
pub fn lx_source_resolve(
    script: String,
    source: String,
    music_info_json: String,
    quality: String,
) -> AsyncTask<LxSourceResolveTask> {
    AsyncTask::new(LxSourceResolveTask {
        script,
        source,
        music_info_json,
        quality,
    })
}

/// Parse a complete JOOX search payload on a worker rather than crossing the
/// JavaScript/native boundary for each item in its aggregation arrays.
pub struct JooxSearchPageTask {
    response_json: String,
    page: f64,
    size: f64,
}

impl Task for JooxSearchPageTask {
    type Output = String;
    type JsValue = String;

    fn compute(&mut self) -> napi::Result<Self::Output> {
        aurora_core::joox::parse_search_page_json(&self.response_json, self.page, self.size)
            .map_err(napi::Error::from_reason)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> napi::Result<Self::JsValue> {
        Ok(output)
    }
}

#[napi(js_name = "providerParseJooxTrack")]
pub fn provider_parse_joox_track(item_json: String) -> napi::Result<String> {
    if item_json.len() > 8 * 1024 * 1024 {
        return Err(napi::Error::from_reason("JOOX 响应超过 8 MiB 限制"));
    }
    aurora_core::joox::parse_track_json(&item_json).map_err(napi::Error::from_reason)
}

pub struct ProviderTrackBatchTask {
    source: String,
    rows_json: String,
}

impl Task for ProviderTrackBatchTask {
    type Output = String;
    type JsValue = String;

    fn compute(&mut self) -> napi::Result<String> {
        provider::parse_track_batch(&self.source, &self.rows_json).map_err(napi::Error::from_reason)
    }

    fn resolve(&mut self, _env: Env, output: String) -> napi::Result<String> {
        Ok(output)
    }
}

#[napi(
    js_name = "providerParseTrackBatch",
    ts_return_type = "Promise<string>"
)]
pub fn provider_parse_track_batch(
    source: String,
    rows_json: String,
) -> napi::Result<AsyncTask<ProviderTrackBatchTask>> {
    if rows_json.len() > 8 * 1024 * 1024 {
        return Err(napi::Error::from_reason("搜索结果超过 8 MiB 限制"));
    }
    Ok(AsyncTask::new(ProviderTrackBatchTask { source, rows_json }))
}

pub struct ProviderCatalogBatchTask {
    source: String,
    kind: String,
    rows_json: String,
}

impl Task for ProviderCatalogBatchTask {
    type Output = String;
    type JsValue = String;

    fn compute(&mut self) -> napi::Result<String> {
        provider::parse_catalog_batch(&self.source, &self.kind, &self.rows_json)
            .map_err(napi::Error::from_reason)
    }

    fn resolve(&mut self, _env: Env, output: String) -> napi::Result<String> {
        Ok(output)
    }
}

#[napi(
    js_name = "providerParseCatalogBatch",
    ts_return_type = "Promise<string>"
)]
pub fn provider_parse_catalog_batch(
    source: String,
    kind: String,
    rows_json: String,
) -> napi::Result<AsyncTask<ProviderCatalogBatchTask>> {
    if rows_json.len() > 8 * 1024 * 1024 {
        return Err(napi::Error::from_reason("目录结果超过 8 MiB 限制"));
    }
    Ok(AsyncTask::new(ProviderCatalogBatchTask {
        source,
        kind,
        rows_json,
    }))
}

#[napi(
    js_name = "providerParseJooxSearchPage",
    ts_return_type = "Promise<string>"
)]
pub fn provider_parse_joox_search_page(
    response_json: String,
    page: f64,
    size: f64,
) -> napi::Result<AsyncTask<JooxSearchPageTask>> {
    if response_json.len() > 8 * 1024 * 1024 {
        return Err(napi::Error::from_reason("JOOX 响应超过 8 MiB 限制"));
    }
    Ok(AsyncTask::new(JooxSearchPageTask {
        response_json,
        page,
        size,
    }))
}

/// The host retains HTTP/proxy ownership; the shared codec never receives authst.
#[napi(js_name = "customSourceBuildHttpRequest")]
pub fn custom_source_build_http_request(
    item_json: String,
    quality: String,
) -> napi::Result<String> {
    if item_json.len() > aurora_source::MAX_SCRIPT_BYTES {
        return Err(napi::Error::from_reason("HTTP 音源歌曲信息超过 1 MiB 限制"));
    }
    let item: serde_json::Value = serde_json::from_str(&item_json)
        .map_err(|_| napi::Error::from_reason("HTTP 音源歌曲信息不是有效的 JSON"))?;
    let request =
        aurora_source::http::build_request(&item, &quality).map_err(napi::Error::from_reason)?;
    serde_json::to_string(&request).map_err(|_| napi::Error::from_reason("HTTP 音源请求无法序列化"))
}

pub struct CustomHttpResponseTask {
    bytes: Vec<u8>,
    now_ms: f64,
}

impl Task for CustomHttpResponseTask {
    type Output = String;
    type JsValue = String;

    fn compute(&mut self) -> napi::Result<Self::Output> {
        let response = aurora_source::http::parse_response(&self.bytes, self.now_ms)
            .map_err(napi::Error::from_reason)?;
        serde_json::to_string(&response)
            .map_err(|_| napi::Error::from_reason("HTTP 音源响应无法序列化"))
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> napi::Result<Self::JsValue> {
        Ok(output)
    }
}

/// Decode bounded raw bytes on a worker. Validation failures reject and must
/// not be treated by hosts as an unavailable-native compatibility fallback.
#[napi(
    js_name = "customSourceParseHttpResponse",
    ts_return_type = "Promise<string>"
)]
pub fn custom_source_parse_http_response(
    bytes: Buffer,
    now_ms: f64,
) -> napi::Result<AsyncTask<CustomHttpResponseTask>> {
    if bytes.len() > aurora_source::MAX_SCRIPT_BYTES {
        return Err(napi::Error::from_reason("音源响应超过 1 MiB 限制"));
    }
    Ok(AsyncTask::new(CustomHttpResponseTask {
        bytes: bytes.to_vec(),
        now_ms,
    }))
}

static PLAYBACK_SESSION: OnceLock<Mutex<PlaybackSession>> = OnceLock::new();
static NATIVE_AUDIO: OnceLock<Mutex<Option<NativePlaybackEngine>>> = OnceLock::new();
/// 单槽 QMC2 解密器缓存：key 文件路径 + 已建好的解密器。
type Qmc2DecryptorSlot = Mutex<Option<(String, Arc<Qmc2Decryptor>)>>;
static QMC2_DECRYPTOR: OnceLock<Qmc2DecryptorSlot> = OnceLock::new();
static QMC2_STREAMS: OnceLock<Mutex<HashMap<u64, Arc<Qmc2Decryptor>>>> = OnceLock::new();
static NEXT_QMC2_STREAM_ID: OnceLock<Mutex<u64>> = OnceLock::new();
static REMOTE_SHADOW_SESSIONS: OnceLock<Mutex<SeqTable<String, RemotePlaybackShadowSession>>> =
    OnceLock::new();
static STREAM_CACHES: OnceLock<Mutex<SeqTable<String, Arc<Mutex<StreamCache>>>>> = OnceLock::new();
static STREAM_DECODERS: OnceLock<Mutex<SeqTable<String, StreamDecoder>>> = OnceLock::new();
static DSP_PIPELINES: OnceLock<Mutex<SeqTable<String, NativeDspPipeline>>> = OnceLock::new();
static AUDIO_SINKS: OnceLock<Mutex<SeqTable<String, Arc<NativeAudioSink>>>> = OnceLock::new();
/// 下载会话的共享句柄。
///
/// 外层 `Arc` 让 `download_write` 只在全局 map 锁里做一次 clone，出锁后再锁会话，
/// 磁盘写不再把其它下载和 commit/abort 一起串行化。
/// 内层 `Option` 是为了让 commit/abort 在「从 map 原子摘走」之后还能把会话按值
/// take 出来（`DownloadSession::commit(self)` 消费所有权），并且这个 take 会先等到
/// 正在进行的并发 write 结束，不会丢掉最后一块数据。
type DownloadHandle = Arc<Mutex<Option<DownloadSession>>>;
static DOWNLOADS: OnceLock<Mutex<HashMap<u64, DownloadHandle>>> = OnceLock::new();
static NEXT_DOWNLOAD_ID: OnceLock<Mutex<u64>> = OnceLock::new();
const MAX_QMC2_STREAMS: usize = 64;
const MAX_REMOTE_SHADOW_SESSIONS: usize = 64;
const MAX_STREAM_CACHES: usize = 32;
const MAX_STREAM_DECODERS: usize = 16;
const MAX_DSP_PIPELINES: usize = 16;
const MAX_AUDIO_SINKS: usize = 16;
const MAX_DOWNLOAD_SESSIONS: usize = 64;

/// Monotonic creation counter shared by every [`SeqTable`].
static NEXT_CREATED_SEQ: AtomicU64 = AtomicU64::new(1);

/// A `HashMap` that also remembers the order its keys were created in.
///
/// The bounded handle maps used to evict the first key a `HashMap` yields,
/// which is *hash* order: `RandomState` reseeds per process, so the victim
/// was arbitrary and different on every launch. With `MAX_AUDIO_SINKS` at 16 a
/// normal playlist
/// reached the cap quickly, and the arbitrary victim was often the sink that
/// was currently playing while idle entries survived. Recording an explicit
/// creation sequence makes the victim deterministic (oldest first) and lets
/// eviction skip entries a caller is still using.
struct SeqTable<K, V> {
    entries: HashMap<K, V>,
    created: HashMap<K, u64>,
}

impl<K: Eq + std::hash::Hash + Clone, V> SeqTable<K, V> {
    fn new() -> Self {
        Self {
            entries: HashMap::new(),
            created: HashMap::new(),
        }
    }

    fn len(&self) -> usize {
        self.entries.len()
    }

    fn contains_key(&self, key: &K) -> bool {
        self.entries.contains_key(key)
    }

    fn get(&self, key: &K) -> Option<&V> {
        self.entries.get(key)
    }

    fn get_mut(&mut self, key: &K) -> Option<&mut V> {
        self.entries.get_mut(key)
    }

    /// Insert `value`, giving it a creation sequence the first time this key
    /// appears. Re-inserting an existing key keeps its original position so a
    /// re-created handle cannot jump the queue ahead of older residents.
    fn insert(&mut self, key: K, value: V) {
        if !self.entries.contains_key(&key) {
            let seq = NEXT_CREATED_SEQ.fetch_add(1, Ordering::Relaxed);
            self.created.insert(key.clone(), seq);
        }
        self.entries.insert(key, value);
    }

    fn remove(&mut self, key: &K) -> Option<V> {
        self.created.remove(key);
        self.entries.remove(key)
    }

    /// Remove one entry, oldest first, skipping anything `in_use` reports busy.
    ///
    /// The candidate list is sorted by creation sequence, so the victim never
    /// depends on hash order. Only when *every* resident is in use does it fall
    /// back to the earliest created one, which is the least destructive choice
    /// still available.
    fn evict_one(&mut self, in_use: impl Fn(&V) -> bool) {
        let mut order: Vec<(u64, K)> = self
            .created
            .iter()
            .map(|(key, seq)| (*seq, key.clone()))
            .collect();
        order.sort_by_key(|(seq, _)| *seq);
        for (_, key) in &order {
            let busy = self.entries.get(key).map(&in_use).unwrap_or(false);
            if !busy {
                let _ = self.remove(key);
                return;
            }
        }
        if let Some((_, key)) = order.first() {
            let _ = self.remove(key);
        }
    }
}

/// A shadow session is in use while it is still streaming: dropping one that
/// is buffering or playing would tear down audio the renderer is consuming.
/// `Ready`/`Paused`/`Ended`/`Idle` entries hold no playback path.
fn shadow_session_in_use(session: &RemotePlaybackShadowSession) -> bool {
    matches!(
        session.state,
        PlaybackState::Buffering | PlaybackState::Playing
    )
}

/// A cache is in use while anything still holds a handle to it, while a writer
/// is inside it right now (`try_lock` failing), or once a reader has consumed
/// part of it. Evicting such a cache would drop buffered audio a decoder is
/// mid-read on.
fn stream_cache_in_use(cache: &Arc<Mutex<StreamCache>>) -> bool {
    if Arc::strong_count(cache) > 1 {
        return true;
    }
    match cache.try_lock() {
        Ok(guard) => guard.current_cursor() > 0,
        Err(_) => true,
    }
}

/// A decoder is in use while it is actively decoding or parked waiting for the
/// cache to refill; both mean a playback path still owns its cursor.
fn stream_decoder_in_use(decoder: &StreamDecoder) -> bool {
    matches!(
        decoder.state(),
        StreamDecodeState::Decoding | StreamDecodeState::Underflow
    )
}

/// DSP pipelines are never in use *between* calls: every entry point holds the
/// map lock for the whole transform, so an eviction can never overlap a
/// pipeline that is mid-call. Reported as never busy rather than pretending to
/// a state the adapter cannot observe.
fn dsp_pipeline_in_use(_pipeline: &NativeDspPipeline) -> bool {
    false
}

/// A sink is in use while its worker is playing or buffering.
fn audio_sink_in_use(sink: &Arc<NativeAudioSink>) -> bool {
    matches!(
        sink.snapshot().status,
        NativeSinkStatus::Playing | NativeSinkStatus::Buffering
    )
}

fn dsp_pipelines() -> &'static Mutex<SeqTable<String, NativeDspPipeline>> {
    DSP_PIPELINES.get_or_init(|| Mutex::new(SeqTable::new()))
}

fn audio_sinks() -> &'static Mutex<SeqTable<String, Arc<NativeAudioSink>>> {
    AUDIO_SINKS.get_or_init(|| Mutex::new(SeqTable::new()))
}

fn stream_caches() -> &'static Mutex<SeqTable<String, Arc<Mutex<StreamCache>>>> {
    STREAM_CACHES.get_or_init(|| Mutex::new(SeqTable::new()))
}

fn stream_decoders() -> &'static Mutex<SeqTable<String, StreamDecoder>> {
    STREAM_DECODERS.get_or_init(|| Mutex::new(SeqTable::new()))
}

fn downloads() -> &'static Mutex<HashMap<u64, DownloadHandle>> {
    DOWNLOADS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn next_download_id() -> napi::Result<u64> {
    // 先取一份占用快照再拿 id 锁：两把锁的获取顺序全程只有这一种，
    // 不会出现「持 id 锁等 map 锁」与「持 map 锁等 id 锁」互等。
    let occupied: Vec<u64> = downloads()
        .lock()
        .map_err(|_| napi::Error::from_reason("download lock poisoned"))?
        .keys()
        .copied()
        .collect();
    let mut next = NEXT_DOWNLOAD_ID
        .get_or_init(|| Mutex::new(1))
        .lock()
        .map_err(|_| napi::Error::from_reason("download id lock poisoned"))?;
    // 回绕后直接给出 1 会撞上仍在使用的会话：两个下载共用同一个 id，
    // 后者的 write 会写进前者的 .tmp，commit 也会把前者的文件改名走。
    // 所以回绕之后必须跳过已占用的 id，占满到找不到空位才报错。
    let mut candidate = *next;
    for _ in 0..=occupied.len() {
        if candidate == 0 {
            candidate = 1;
        }
        if !occupied.contains(&candidate) {
            *next = candidate.wrapping_add(1);
            return Ok(candidate);
        }
        candidate = candidate.wrapping_add(1);
    }
    Err(napi::Error::from_reason(
        "download session id 已全部占用，找不到空闲的下载会话 id",
    ))
}

fn next_qmc2_stream_id() -> napi::Result<u64> {
    let mut next = NEXT_QMC2_STREAM_ID
        .get_or_init(|| Mutex::new(1))
        .lock()
        .map_err(|_| napi::Error::from_reason("QMC2 stream id lock poisoned"))?;
    let id = *next;
    *next = next.checked_add(1).unwrap_or(1);
    Ok(id)
}
const QMC2_FILE_CHUNK_SIZE: usize = 256 * 1024;

fn playback_session() -> &'static Mutex<PlaybackSession> {
    PLAYBACK_SESSION.get_or_init(|| Mutex::new(PlaybackSession::default()))
}

fn native_audio_session() -> &'static Mutex<Option<NativePlaybackEngine>> {
    NATIVE_AUDIO.get_or_init(|| Mutex::new(None))
}

fn remote_shadow_sessions() -> &'static Mutex<SeqTable<String, RemotePlaybackShadowSession>> {
    REMOTE_SHADOW_SESSIONS.get_or_init(|| Mutex::new(SeqTable::new()))
}

fn native_audio_json(
    update: impl FnOnce(&mut Option<NativePlaybackEngine>) -> Result<(), String>,
) -> napi::Result<String> {
    let mut session = native_audio_session()
        .lock()
        .map_err(|_| napi::Error::from_reason("native audio session lock poisoned"))?;
    update(&mut session).map_err(napi::Error::from_reason)?;
    serde_json::to_string(&session.as_ref().map(NativePlaybackEngine::snapshot))
        .map_err(|error| napi::Error::from_reason(error.to_string()))
}

fn playback_json(update: impl FnOnce(&mut PlaybackSession)) -> napi::Result<String> {
    let mut session = playback_session()
        .lock()
        .map_err(|_| napi::Error::from_reason("playback session lock poisoned"))?;
    update(&mut session);
    serde_json::to_string(&session.snapshot())
        .map_err(|error| napi::Error::from_reason(error.to_string()))
}

#[napi]
pub fn playback_snapshot() -> napi::Result<String> {
    playback_json(|_| {})
}

#[napi]
pub fn playback_load(track_id: String, duration_ms: i64) -> napi::Result<String> {
    playback_json(|session| {
        session.load(track_id, duration_ms.max(0) as u64);
    })
}

#[napi]
pub fn playback_play() -> napi::Result<String> {
    playback_json(|session| {
        session.play();
    })
}

#[napi]
pub fn playback_pause() -> napi::Result<String> {
    playback_json(|session| {
        session.pause();
    })
}

#[napi]
pub fn playback_seek(position_ms: i64) -> napi::Result<String> {
    playback_json(|session| {
        session.seek(position_ms.max(0) as u64);
    })
}

#[napi]
pub fn playback_tick(elapsed_ms: i64) -> napi::Result<String> {
    playback_json(|session| {
        session.tick(elapsed_ms.max(0) as u64);
    })
}

#[napi]
pub fn playback_stop() -> napi::Result<String> {
    playback_json(|session| {
        session.stop();
    })
}

/// Return the implemented native-audio boundary and its explicit fallback.
/// The Electron player remains on HTMLAudio until a decoder/output backend is
/// attached to this contract.
#[napi]
pub fn audio_backend_capabilities() -> napi::Result<String> {
    serde_json::to_string(&probe_capabilities())
        .map_err(|error| napi::Error::from_reason(error.to_string()))
}

/// Convert a ReplayGain dB value through the Rust DSP boundary.
///
/// This is intentionally a parameter-level call rather than a per-buffer IPC
/// path. The renderer keeps its existing GainNode until native mixing is
/// attached, while native output adapters can share the exact clamp rules.
#[napi]
pub fn audio_replay_gain_linear(db: f64) -> f64 {
    ReplayGainDsp::db_to_linear(db)
}

/// Resolve one track/album ReplayGain value with peak protection in Rust.
/// The renderer can compare this result with its existing pure TypeScript
/// resolver before a future native mixer consumes the value directly.
#[napi]
pub fn audio_replay_gain_db(
    track_db: Option<f64>,
    album_db: Option<f64>,
    track_peak: Option<f64>,
    album_peak: Option<f64>,
    album_mode: bool,
    preamp_db: f64,
    max_db: f64,
) -> f64 {
    resolve_replay_gain_db(
        track_db, album_db, track_peak, album_peak, album_mode, preamp_db, max_db,
    )
}

/// Return the deterministic Rust-owned theme motion profile. The renderer
/// consumes the JSON only to apply CSS variables and final compositing.
///
/// `requested_fps` and `display_refresh_hz` are optional to preserve the
/// two-argument ABI used by older Electron builds. A request of zero selects
/// static mode; omitted values use native automatic pacing.
#[napi]
pub fn theme_motion_profile(
    theme_id: String,
    reduced_motion: bool,
    requested_fps: Option<f64>,
    display_refresh_hz: Option<f64>,
) -> napi::Result<String> {
    let requested_fps = requested_fps.map(|value| value as f32);
    let display_refresh_hz = display_refresh_hz.map(|value| value as f32);
    serde_json::to_string(&theme::motion_profile_with_fps(
        &theme_id,
        reduced_motion,
        requested_fps,
        display_refresh_hz,
    ))
    .map_err(|error| napi::Error::from_reason(error.to_string()))
}

/// Compute Miuix-style design tokens (palette roles, component metrics, spring motion)
/// from a JSON request. The renderer projects the result into `--mx-*` CSS variables.
#[napi(js_name = "uiMiuixTokens")]
pub fn ui_miuix_tokens(request_json: String) -> napi::Result<String> {
    miuix::tokens_json(&request_json).map_err(napi::Error::from_reason)
}

/// Strip noise (and optionally credit) lines from a lyric track using the compiled lyric rules.
/// Empty `rules_json` selects the built-in default rule set (same as upstream v1.1.4 defaults).
#[napi(js_name = "lyricRulesStripMeta")]
pub fn lyric_rules_strip_meta(
    rules_json: String,
    lrc: String,
    drop_credits: bool,
) -> napi::Result<String> {
    let rules = if rules_json.trim().is_empty() {
        lyric_rules::compile_default_rules()
    } else {
        lyric_rules::compile_rules_json(&rules_json).map_err(napi::Error::from_reason)?
    };
    Ok(rules.strip_meta_lines(&lrc, drop_credits))
}

/// Clean a translation/romanization track: strip noise + credit lines, blank placeholder lines,
/// and return an empty string when nothing of substance remains.
#[napi(js_name = "lyricRulesCleanAnnotation")]
pub fn lyric_rules_clean_annotation(rules_json: String, text: String) -> napi::Result<String> {
    let rules = if rules_json.trim().is_empty() {
        lyric_rules::compile_default_rules()
    } else {
        lyric_rules::compile_rules_json(&rules_json).map_err(napi::Error::from_reason)?
    };
    Ok(rules.clean_annotation_track(&text))
}

/// Blank placeholder lines (e.g. `//` in QQ trans) while keeping their time tags.
#[napi(js_name = "lyricRulesStripPlaceholders")]
pub fn lyric_rules_strip_placeholders(rules_json: String, text: String) -> napi::Result<String> {
    let rules = if rules_json.trim().is_empty() {
        lyric_rules::compile_default_rules()
    } else {
        lyric_rules::compile_rules_json(&rules_json).map_err(napi::Error::from_reason)?
    };
    Ok(rules.strip_placeholder_lines(&text))
}

/// Return the built-in default rule set as JSON (same shape as `/app/lyricRules` `data`).
#[napi(js_name = "lyricRulesDefaultJson")]
pub fn lyric_rules_default_json() -> napi::Result<String> {
    serde_json::to_string(&lyric_rules::default_rule_set())
        .map_err(|e| napi::Error::from_reason(e.to_string()))
}

/// Validate a remote rules document and report how many regex patterns compiled / were skipped.
#[napi(js_name = "lyricRulesInspect")]
pub fn lyric_rules_inspect(rules_json: String) -> napi::Result<String> {
    let compiled =
        lyric_rules::compile_rules_json(&rules_json).map_err(napi::Error::from_reason)?;
    serde_json::to_string(&serde_json::json!({
        "cleanFuzzy": compiled.clean_fuzzy_rules.len(),
        "cleanExact": compiled.clean_exact_rules.len(),
        "creatorFuzzy": compiled.creator_fuzzy_rules.len(),
        "creatorExact": compiled.creator_exact_rules.len(),
        "noise": compiled.noise_patterns.len(),
        "credit": compiled.credit_patterns.len(),
        "creditPrefix": compiled.credit_prefix_patterns.len(),
        "placeholder": compiled.placeholder_patterns.len(),
        "skipped": compiled.skipped.iter().map(|e| e.pattern.clone()).collect::<Vec<_>>()
    }))
    .map_err(|e| napi::Error::from_reason(e.to_string()))
}

#[napi]
pub fn native_audio_start_file(path: String) -> napi::Result<String> {
    let mut session = native_audio_session()
        .lock()
        .map_err(|_| napi::Error::from_reason("native audio session lock poisoned"))?;
    if let Some(previous) = session.as_mut() {
        previous
            .stop()
            .map_err(|error| napi::Error::from_reason(error.to_string()))?;
    }
    let engine = NativePlaybackEngine::open(path)
        .map_err(|error| napi::Error::from_reason(error.to_string()))?;
    *session = Some(engine);
    serde_json::to_string(&session.as_ref().map(NativePlaybackEngine::snapshot))
        .map_err(|error| napi::Error::from_reason(error.to_string()))
}

#[napi]
pub fn native_audio_play() -> napi::Result<String> {
    native_audio_json(|session| {
        session
            .as_mut()
            .ok_or_else(|| "native audio file is not loaded".to_string())?
            .play()
            .map_err(|error| error.to_string())
    })
}

#[napi]
pub fn native_audio_pause() -> napi::Result<String> {
    native_audio_json(|session| {
        session
            .as_mut()
            .ok_or_else(|| "native audio file is not loaded".to_string())?
            .pause()
            .map_err(|error| error.to_string())
    })
}

#[napi]
pub fn native_audio_set_volume(volume: f64, muted: bool) -> napi::Result<String> {
    native_audio_json(|session| {
        if let Some(engine) = session.as_ref() {
            engine.set_volume(volume as f32, muted);
        }
        Ok(())
    })
}

#[napi]
pub fn native_audio_seek(position_ms: i64) -> napi::Result<String> {
    native_audio_json(|session| {
        session
            .as_mut()
            .ok_or_else(|| "native audio file is not loaded".to_string())?
            .seek(position_ms.max(0) as u64)
            .map_err(|error| error.to_string())
    })
}

#[napi]
pub fn native_audio_stop() -> napi::Result<String> {
    native_audio_json(|session| {
        if let Some(engine) = session.as_mut() {
            engine.stop().map_err(|error| error.to_string())?;
        }
        *session = None;
        Ok(())
    })
}

#[napi]
pub fn native_audio_snapshot() -> napi::Result<String> {
    let session = native_audio_session()
        .lock()
        .map_err(|_| napi::Error::from_reason("native audio session lock poisoned"))?;
    serde_json::to_string(&session.as_ref().map(NativePlaybackEngine::snapshot))
        .map_err(|error| napi::Error::from_reason(error.to_string()))
}

/// Best-effort native QMC2 chunk decryption for the Electron stream protocol.
/// The caller supplies the encrypted file offset so HTTP Range responses can
/// be decrypted independently.  Invalid keys return an error and the host
/// keeps its TypeScript decryptor fallback.
#[napi]
pub fn audio_decrypt_qmc2_chunk(
    ekey: String,
    file_offset: i64,
    chunk: Buffer,
) -> napi::Result<Buffer> {
    if file_offset < 0 {
        return Err(napi::Error::from_reason("negative encrypted stream offset"));
    }
    let cache = QMC2_DECRYPTOR.get_or_init(|| Mutex::new(None));
    let decryptor = {
        let mut guard = cache
            .lock()
            .map_err(|_| napi::Error::from_reason("QMC2 decryptor lock poisoned"))?;
        if let Some((cached_ekey, decryptor)) = guard.as_ref() {
            if cached_ekey == &ekey {
                Arc::clone(decryptor)
            } else {
                let decryptor = Arc::new(
                    Qmc2Decryptor::from_ekey(&ekey)
                        .ok_or_else(|| napi::Error::from_reason("invalid QMC2 ekey"))?,
                );
                *guard = Some((ekey, Arc::clone(&decryptor)));
                decryptor
            }
        } else {
            let decryptor = Arc::new(
                Qmc2Decryptor::from_ekey(&ekey)
                    .ok_or_else(|| napi::Error::from_reason("invalid QMC2 ekey"))?,
            );
            *guard = Some((ekey, Arc::clone(&decryptor)));
            decryptor
        }
    };
    Ok(Buffer::from(decryptor.decrypt(&chunk, file_offset as u64)))
}

/// Create a bounded-lifetime QMC2 stream session for one HTTP Range response.
/// The ekey is parsed once; subsequent chunks only carry the session id and
/// absolute encrypted offset, avoiding repeated key marshaling and cache locks.
#[napi]
pub fn audio_stream_create(ekey: String) -> napi::Result<i64> {
    let decryptor = Arc::new(
        Qmc2Decryptor::from_ekey(&ekey)
            .ok_or_else(|| napi::Error::from_reason("invalid QMC2 ekey"))?,
    );
    let streams = QMC2_STREAMS.get_or_init(|| Mutex::new(HashMap::new()));
    let mut guard = streams
        .lock()
        .map_err(|_| napi::Error::from_reason("QMC2 stream lock poisoned"))?;
    if guard.len() >= MAX_QMC2_STREAMS {
        return Err(napi::Error::from_reason("too many QMC2 stream sessions"));
    }
    let id = next_qmc2_stream_id()?;
    guard.insert(id, decryptor);
    Ok(id as i64)
}

/// Decrypt one chunk through a previously created QMC2 stream session.
#[napi]
pub fn audio_stream_decrypt(id: i64, file_offset: i64, chunk: Buffer) -> napi::Result<Buffer> {
    if id <= 0 || file_offset < 0 {
        return Err(napi::Error::from_reason("invalid QMC2 stream arguments"));
    }
    let streams = QMC2_STREAMS.get_or_init(|| Mutex::new(HashMap::new()));
    let decryptor = streams
        .lock()
        .map_err(|_| napi::Error::from_reason("QMC2 stream lock poisoned"))?
        .get(&(id as u64))
        .cloned()
        .ok_or_else(|| napi::Error::from_reason("QMC2 stream session not found"))?;
    Ok(Buffer::from(decryptor.decrypt(&chunk, file_offset as u64)))
}

/// Release a QMC2 stream session after the corresponding HTTP response ends.
#[napi]
pub fn audio_stream_close(id: i64) -> bool {
    if id <= 0 {
        return false;
    }
    QMC2_STREAMS
        .get_or_init(|| Mutex::new(HashMap::new()))
        .lock()
        .map(|mut streams| streams.remove(&(id as u64)).is_some())
        .unwrap_or(false)
}

/// Negotiate remote stream format (MIME, container, encryption, and normalized URL).
///
/// This pure, host-neutral calculation provides the exact same contract as the
/// Electron protocol handler while avoiding repeated JS regex/string operations.
#[napi]
pub fn remote_stream_negotiate_format(
    url: String,
    content_type_hint: Option<String>,
    upstream_content_type: Option<String>,
    ekey: Option<String>,
) -> napi::Result<String> {
    let result = negotiate_remote_format(
        &url,
        content_type_hint.as_deref(),
        upstream_content_type.as_deref(),
        ekey.as_deref(),
    );
    serde_json::to_string(&result).map_err(|err| napi::Error::from_reason(err.to_string()))
}

/// Create or reset a testable shadow playback session for one remote stream.
///
/// The shadow session tracks format negotiation, buffer watermarks, and seek
/// state without taking over Chromium HTMLAudio decoding or Web Audio rendering.
#[napi]
pub fn remote_playback_shadow_create(
    session_id: String,
    url: String,
    content_type_hint: Option<String>,
    ekey: Option<String>,
    duration_ms: i64,
) -> napi::Result<String> {
    let mut sessions = remote_shadow_sessions()
        .lock()
        .map_err(|_| napi::Error::from_reason("remote shadow session lock poisoned"))?;
    if sessions.len() >= MAX_REMOTE_SHADOW_SESSIONS && !sessions.contains_key(&session_id) {
        // Oldest-first, and never a handle that is still in use: dropping
        // one of those would cut audio that is playing right now.
        sessions.evict_one(shadow_session_in_use);
    }
    let session = RemotePlaybackShadowSession::new(
        &session_id,
        &url,
        content_type_hint.as_deref(),
        ekey.as_deref(),
        duration_ms.max(0) as u64,
    );
    let snapshot = session.snapshot();
    sessions.insert(session_id, session);
    serde_json::to_string(&snapshot).map_err(|err| napi::Error::from_reason(err.to_string()))
}

/// Update shadow session with upstream HTTP response metadata.
#[napi]
pub fn remote_playback_shadow_update_response(
    session_id: String,
    status_code: u32,
    content_length: Option<i64>,
    content_range: Option<String>,
    upstream_content_type: Option<String>,
) -> napi::Result<Option<String>> {
    let mut sessions = remote_shadow_sessions()
        .lock()
        .map_err(|_| napi::Error::from_reason("remote shadow session lock poisoned"))?;
    let Some(session) = sessions.get_mut(&session_id) else {
        return Ok(None);
    };
    let snapshot = session.update_response(
        status_code as u16,
        content_length.filter(|cl| *cl > 0).map(|cl| cl as u64),
        content_range.as_deref(),
        upstream_content_type.as_deref(),
    );
    serde_json::to_string(&snapshot)
        .map(Some)
        .map_err(|err| napi::Error::from_reason(err.to_string()))
}

/// Update shadow session with received chunk byte offset and length.
#[napi]
pub fn remote_playback_shadow_receive_chunk(
    session_id: String,
    offset: i64,
    length: i64,
) -> napi::Result<Option<String>> {
    if offset < 0 || length <= 0 {
        return Ok(None);
    }
    let mut sessions = remote_shadow_sessions()
        .lock()
        .map_err(|_| napi::Error::from_reason("remote shadow session lock poisoned"))?;
    let Some(session) = sessions.get_mut(&session_id) else {
        return Ok(None);
    };
    let snapshot = session.receive_chunk(offset as u64, length as u64);
    serde_json::to_string(&snapshot)
        .map(Some)
        .map_err(|err| napi::Error::from_reason(err.to_string()))
}

/// Record seek intent in the shadow session and update watermark/seek state.
#[napi]
pub fn remote_playback_shadow_seek(
    session_id: String,
    target_ms: i64,
    duration_ms: i64,
) -> napi::Result<Option<String>> {
    let mut sessions = remote_shadow_sessions()
        .lock()
        .map_err(|_| napi::Error::from_reason("remote shadow session lock poisoned"))?;
    let Some(session) = sessions.get_mut(&session_id) else {
        return Ok(None);
    };
    let snapshot = session.seek(target_ms.max(0) as u64, duration_ms.max(0) as u64);
    serde_json::to_string(&snapshot)
        .map(Some)
        .map_err(|err| napi::Error::from_reason(err.to_string()))
}

/// Record play/pause intent in the shadow session.
#[napi]
pub fn remote_playback_shadow_set_play_state(
    session_id: String,
    playing: bool,
) -> napi::Result<Option<String>> {
    let mut sessions = remote_shadow_sessions()
        .lock()
        .map_err(|_| napi::Error::from_reason("remote shadow session lock poisoned"))?;
    let Some(session) = sessions.get_mut(&session_id) else {
        return Ok(None);
    };
    let snapshot = session.set_play_state(playing);
    serde_json::to_string(&snapshot)
        .map(Some)
        .map_err(|err| napi::Error::from_reason(err.to_string()))
}

/// Query current snapshot of a remote shadow playback session.
#[napi]
pub fn remote_playback_shadow_snapshot(session_id: String) -> napi::Result<Option<String>> {
    let sessions = remote_shadow_sessions()
        .lock()
        .map_err(|_| napi::Error::from_reason("remote shadow session lock poisoned"))?;
    let Some(session) = sessions.get(&session_id) else {
        return Ok(None);
    };
    serde_json::to_string(&session.snapshot())
        .map(Some)
        .map_err(|err| napi::Error::from_reason(err.to_string()))
}

/// Close and remove a remote shadow playback session.
#[napi]
pub fn remote_playback_shadow_close(session_id: String) -> bool {
    remote_shadow_sessions()
        .lock()
        .map(|mut sessions| sessions.remove(&session_id).is_some())
        .unwrap_or(false)
}

/// Plan next chunk HTTP Range request for a remote shadow playback session.
#[napi]
pub fn remote_stream_plan_range(
    session_id: String,
    current_offset: Option<i64>,
    chunk_size: Option<i64>,
) -> napi::Result<Option<String>> {
    let mut sessions = remote_shadow_sessions()
        .lock()
        .map_err(|_| napi::Error::from_reason("remote shadow session lock poisoned"))?;
    let Some(session) = sessions.get_mut(&session_id) else {
        return Ok(None);
    };
    if let Some(offset) = current_offset.filter(|o| *o >= 0) {
        session.buffer.current_offset = offset as u64;
    }
    let plan = session.plan_next_chunk(chunk_size.filter(|s| *s > 0).map(|s| s as u64));
    match plan {
        Some(p) => serde_json::to_string(&p)
            .map(Some)
            .map_err(|err| napi::Error::from_reason(err.to_string())),
        None => Ok(None),
    }
}

/// Query list of currently buffered byte ranges for a remote shadow session.
#[napi]
pub fn remote_stream_get_buffered_ranges(session_id: String) -> napi::Result<Option<String>> {
    let sessions = remote_shadow_sessions()
        .lock()
        .map_err(|_| napi::Error::from_reason("remote shadow session lock poisoned"))?;
    let Some(session) = sessions.get(&session_id) else {
        return Ok(None);
    };
    let ranges = session.get_buffered_ranges();
    serde_json::to_string(&ranges)
        .map(Some)
        .map_err(|err| napi::Error::from_reason(err.to_string()))
}

/// Fast check whether a specific byte offset is already buffered.
#[napi]
pub fn remote_stream_is_offset_buffered(session_id: String, offset: i64) -> napi::Result<bool> {
    if offset < 0 {
        return Ok(false);
    }
    let sessions = remote_shadow_sessions()
        .lock()
        .map_err(|_| napi::Error::from_reason("remote shadow session lock poisoned"))?;
    let Some(session) = sessions.get(&session_id) else {
        return Ok(false);
    };
    Ok(session.is_offset_cached(offset as u64))
}

/// Calculate block-aligned byte range for a target seek timestamp.
#[napi]
pub fn remote_stream_calculate_seek_range(
    session_id: String,
    target_ms: i64,
    duration_ms: i64,
    align_bytes: Option<i64>,
) -> napi::Result<Option<String>> {
    let mut sessions = remote_shadow_sessions()
        .lock()
        .map_err(|_| napi::Error::from_reason("remote shadow session lock poisoned"))?;
    let Some(session) = sessions.get_mut(&session_id) else {
        return Ok(None);
    };
    if duration_ms > 0 {
        session.duration_ms = duration_ms as u64;
    }
    let calc = session.calculate_seek_range(
        target_ms.max(0) as u64,
        align_bytes.filter(|a| *a > 0).map(|a| a as u64),
    );
    serde_json::to_string(&calc)
        .map(Some)
        .map_err(|err| napi::Error::from_reason(err.to_string()))
}

/// Create or initialize a bounded two-tier stream cache.
#[napi]
pub fn stream_cache_create(
    cache_id: String,
    max_memory_bytes: Option<i64>,
    temp_dir: Option<String>,
) -> napi::Result<String> {
    let mut caches = stream_caches()
        .lock()
        .map_err(|_| napi::Error::from_reason("stream cache lock poisoned"))?;

    if caches.len() >= MAX_STREAM_CACHES && !caches.contains_key(&cache_id) {
        // Oldest-first, and never a handle that is still in use: dropping
        // one of those would cut audio that is playing right now.
        caches.evict_one(stream_cache_in_use);
    }

    let max_mem = max_memory_bytes
        .filter(|m| *m > 0)
        .map(|m| m as usize)
        .unwrap_or(8 * 1024 * 1024); // default 8 MiB
    let dir = temp_dir.map(std::path::PathBuf::from);

    let cache = Arc::new(Mutex::new(StreamCache::new(&cache_id, max_mem, dir)));
    let stats = cache
        .lock()
        .map_err(|_| napi::Error::from_reason("stream cache lock poisoned"))?
        .stats();
    caches.insert(cache_id, cache);

    serde_json::to_string(&stats).map_err(|err| napi::Error::from_reason(err.to_string()))
}

/// Write a stream chunk at offset into the stream cache.
#[napi]
pub fn stream_cache_write_chunk(cache_id: String, offset: i64, chunk: Buffer) -> napi::Result<i64> {
    if offset < 0 {
        return Err(napi::Error::from_reason("offset cannot be negative"));
    }
    let caches = stream_caches()
        .lock()
        .map_err(|_| napi::Error::from_reason("stream cache lock poisoned"))?;
    let cache = caches
        .get(&cache_id)
        .ok_or_else(|| napi::Error::from_reason("stream cache not found"))?;

    let mut guard = cache
        .lock()
        .map_err(|_| napi::Error::from_reason("stream cache lock poisoned"))?;
    let bytes_written = guard
        .write_chunk(offset as u64, &chunk)
        .map_err(|err| napi::Error::from_reason(err.to_string()))?;
    Ok(bytes_written as i64)
}

/// One owned block targeting the original cache instance.
pub struct StreamCacheWriteTask {
    cache: Weak<Mutex<StreamCache>>,
    offset: u64,
    data: Vec<u8>,
}

impl Task for StreamCacheWriteTask {
    type Output = i64;
    type JsValue = i64;

    fn compute(&mut self) -> napi::Result<Self::Output> {
        let cache = self
            .cache
            .upgrade()
            .ok_or_else(|| napi::Error::from_reason("stream cache closed"))?;
        let written = cache
            .lock()
            .map_err(|_| napi::Error::from_reason("stream cache lock poisoned"))?
            .write_chunk(self.offset, &self.data)
            .map_err(|error| napi::Error::from_reason(error.to_string()))?;
        Ok(written as i64)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> napi::Result<Self::JsValue> {
        Ok(output)
    }
}

/// Write a bounded remote block on a worker without holding the registry lock during I/O.
#[napi(ts_return_type = "Promise<number>")]
pub fn stream_cache_write_chunk_async(
    cache_id: String,
    offset: i64,
    chunk: Buffer,
) -> napi::Result<AsyncTask<StreamCacheWriteTask>> {
    if offset < 0 || chunk.len() > 256 * 1024 {
        return Err(napi::Error::from_reason(
            "invalid remote stream cache block",
        ));
    }
    let cache = stream_caches()
        .lock()
        .map_err(|_| napi::Error::from_reason("stream cache lock poisoned"))?
        .get(&cache_id)
        .map(Arc::downgrade)
        .ok_or_else(|| napi::Error::from_reason("stream cache not found"))?;
    Ok(AsyncTask::new(StreamCacheWriteTask {
        cache,
        offset: offset as u64,
        data: chunk.to_vec(),
    }))
}

/// Read cached stream bytes at specific offset.
#[napi]
pub fn stream_cache_read(
    cache_id: String,
    offset: i64,
    max_len: i64,
) -> napi::Result<Option<Buffer>> {
    if offset < 0 || max_len <= 0 {
        return Ok(None);
    }
    let caches = stream_caches()
        .lock()
        .map_err(|_| napi::Error::from_reason("stream cache lock poisoned"))?;
    let cache = caches
        .get(&cache_id)
        .ok_or_else(|| napi::Error::from_reason("stream cache not found"))?;

    let mut guard = cache
        .lock()
        .map_err(|_| napi::Error::from_reason("stream cache lock poisoned"))?;
    let maybe_data = guard
        .read_at(offset as u64, max_len as usize)
        .map_err(|err| napi::Error::from_reason(err.to_string()))?;

    Ok(maybe_data.map(Buffer::from))
}

/// Query stats snapshot of a stream cache.
#[napi]
pub fn stream_cache_stats(cache_id: String) -> napi::Result<Option<String>> {
    let caches = stream_caches()
        .lock()
        .map_err(|_| napi::Error::from_reason("stream cache lock poisoned"))?;
    let Some(cache) = caches.get(&cache_id) else {
        return Ok(None);
    };
    let guard = cache
        .lock()
        .map_err(|_| napi::Error::from_reason("stream cache lock poisoned"))?;
    serde_json::to_string(&guard.stats())
        .map(Some)
        .map_err(|err| napi::Error::from_reason(err.to_string()))
}

/// Size the next range using the cache's current decoder position.
#[napi]
pub fn stream_cache_next_online_read_size(
    cache_id: String,
    offset: i64,
    max_length: u32,
) -> napi::Result<u32> {
    let offset = u64::try_from(offset)
        .map_err(|_| napi::Error::from_reason("stream offset out of range"))?;
    let cache = stream_caches()
        .lock()
        .map_err(|_| napi::Error::from_reason("stream cache lock poisoned"))?
        .get(&cache_id)
        .cloned()
        .ok_or_else(|| napi::Error::from_reason("stream cache not found"))?;
    let cache = cache
        .lock()
        .map_err(|_| napi::Error::from_reason("stream cache lock poisoned"))?;
    Ok(cache.next_online_read_size(offset, max_length))
}

/// Set known total stream length (from Content-Length or on stream end).
#[napi]
pub fn stream_cache_set_total_length(cache_id: String, total_length: i64) -> napi::Result<bool> {
    if total_length < 0 {
        return Err(napi::Error::from_reason("total length cannot be negative"));
    }
    let caches = stream_caches()
        .lock()
        .map_err(|_| napi::Error::from_reason("stream cache lock poisoned"))?;
    let cache = caches
        .get(&cache_id)
        .ok_or_else(|| napi::Error::from_reason("stream cache not found"))?;

    let mut guard = cache
        .lock()
        .map_err(|_| napi::Error::from_reason("stream cache lock poisoned"))?;
    guard.set_total_length(total_length as u64);
    Ok(true)
}

/// Close and destroy a stream cache, freeing RAM and cleaning temp files.
#[napi]
pub fn stream_cache_close(cache_id: String) -> bool {
    stream_caches()
        .lock()
        .map(|mut caches| caches.remove(&cache_id).is_some())
        .unwrap_or(false)
}

/// Create a stream decoder associated with an existing stream cache.
#[napi]
pub fn stream_decoder_create(
    decoder_id: String,
    cache_id: String,
    container_hint: Option<String>,
    mime_hint: Option<String>,
) -> napi::Result<String> {
    let cache = {
        let caches = stream_caches()
            .lock()
            .map_err(|_| napi::Error::from_reason("stream cache lock poisoned"))?;
        caches
            .get(&cache_id)
            .cloned()
            .ok_or_else(|| napi::Error::from_reason("associated stream cache not found"))?
    };

    let mut decoders = stream_decoders()
        .lock()
        .map_err(|_| napi::Error::from_reason("stream decoder lock poisoned"))?;

    if decoders.len() >= MAX_STREAM_DECODERS && !decoders.contains_key(&decoder_id) {
        // Oldest-first, and never a handle that is still in use: dropping
        // one of those would cut audio that is playing right now.
        decoders.evict_one(stream_decoder_in_use);
    }

    let decoder = StreamDecoder::new(&decoder_id, cache, container_hint, mime_hint);
    let snapshot = decoder.snapshot();
    decoders.insert(decoder_id, decoder);

    serde_json::to_string(&snapshot).map_err(|err| napi::Error::from_reason(err.to_string()))
}

/// Attempt to probe metadata of the audio stream.
#[napi]
pub fn stream_decoder_probe(decoder_id: String) -> napi::Result<Option<String>> {
    let mut decoders = stream_decoders()
        .lock()
        .map_err(|_| napi::Error::from_reason("stream decoder lock poisoned"))?;
    let decoder = decoders
        .get_mut(&decoder_id)
        .ok_or_else(|| napi::Error::from_reason("stream decoder not found"))?;

    let info = decoder
        .try_probe()
        .map_err(|err| napi::Error::from_reason(err.to_string()))?;

    match info {
        Some(info) => serde_json::to_string(&info)
            .map(Some)
            .map_err(|err| napi::Error::from_reason(err.to_string())),
        None => Ok(None),
    }
}

/// Step decoding by at most one packet or chunk.
#[napi]
pub fn stream_decoder_step(decoder_id: String) -> napi::Result<String> {
    let mut decoders = stream_decoders()
        .lock()
        .map_err(|_| napi::Error::from_reason("stream decoder lock poisoned"))?;
    let decoder = decoders
        .get_mut(&decoder_id)
        .ok_or_else(|| napi::Error::from_reason("stream decoder not found"))?;

    let output = decoder
        .decode_next_chunk()
        .map_err(|err| napi::Error::from_reason(err.to_string()))?;

    let snap = decoder.snapshot();
    let res = match output {
        StreamDecodeOutput::Chunk(chunk) => serde_json::json!({
            "status": "chunk",
            "frames": chunk.frames,
            "endOfStream": false,
            "underflow": false,
            "positionMs": snap.position_ms,
        }),
        StreamDecodeOutput::NeedMoreData => serde_json::json!({
            "status": "needMoreData",
            "frames": 0,
            "endOfStream": false,
            "underflow": true,
            "positionMs": snap.position_ms,
        }),
        StreamDecodeOutput::EndOfStream => serde_json::json!({
            "status": "endOfStream",
            "frames": 0,
            "endOfStream": true,
            "underflow": false,
            "positionMs": snap.position_ms,
        }),
    };

    Ok(res.to_string())
}

/// Seek stream decoder to target time in milliseconds.
#[napi]
pub fn stream_decoder_seek(decoder_id: String, target_ms: i64) -> napi::Result<String> {
    if target_ms < 0 {
        return Err(napi::Error::from_reason("target_ms cannot be negative"));
    }
    let mut decoders = stream_decoders()
        .lock()
        .map_err(|_| napi::Error::from_reason("stream decoder lock poisoned"))?;
    let decoder = decoders
        .get_mut(&decoder_id)
        .ok_or_else(|| napi::Error::from_reason("stream decoder not found"))?;

    decoder
        .seek_ms(target_ms as u64)
        .map_err(|err| napi::Error::from_reason(err.to_string()))?;

    serde_json::to_string(&decoder.snapshot())
        .map_err(|err| napi::Error::from_reason(err.to_string()))
}

/// Retrieve snapshot of stream decoder.
#[napi]
pub fn stream_decoder_snapshot(decoder_id: String) -> napi::Result<Option<String>> {
    let decoders = stream_decoders()
        .lock()
        .map_err(|_| napi::Error::from_reason("stream decoder lock poisoned"))?;
    let Some(decoder) = decoders.get(&decoder_id) else {
        return Ok(None);
    };
    serde_json::to_string(&decoder.snapshot())
        .map(Some)
        .map_err(|err| napi::Error::from_reason(err.to_string()))
}

/// Close and destroy a stream decoder.
#[napi]
pub fn stream_decoder_close(decoder_id: String) -> bool {
    stream_decoders()
        .lock()
        .map(|mut decoders| decoders.remove(&decoder_id).is_some())
        .unwrap_or(false)
}

/// Create a native DSP pipeline (10-Band EQ, ReplayGain, Gain Ramp, Soft Limiter).
#[napi]
pub fn dsp_pipeline_create(
    pipeline_id: String,
    sample_rate: i64,
    channels: i64,
    config_json: Option<String>,
) -> napi::Result<String> {
    if sample_rate <= 0 || channels <= 0 {
        return Err(napi::Error::from_reason(
            "sample_rate and channels must be positive",
        ));
    }
    let config = if let Some(json_str) = config_json {
        serde_json::from_str::<DspPipelineConfig>(&json_str)
            .map_err(|err| napi::Error::from_reason(format!("invalid DSP config JSON: {err}")))?
    } else {
        DspPipelineConfig::default()
    };

    let format = PcmFormat {
        sample_rate: sample_rate as u32,
        channels: channels as u16,
    };

    let mut pipelines = dsp_pipelines()
        .lock()
        .map_err(|_| napi::Error::from_reason("dsp pipeline lock poisoned"))?;

    if pipelines.len() >= MAX_DSP_PIPELINES && !pipelines.contains_key(&pipeline_id) {
        // Oldest-first, and never a handle that is still in use: dropping
        // one of those would cut audio that is playing right now.
        pipelines.evict_one(dsp_pipeline_in_use);
    }

    let pipeline = NativeDspPipeline::new(format, config);
    let snapshot = pipeline.snapshot();
    pipelines.insert(pipeline_id, pipeline);

    serde_json::to_string(&snapshot).map_err(|err| napi::Error::from_reason(err.to_string()))
}

/// Update configuration for an existing DSP pipeline.
#[napi]
pub fn dsp_pipeline_configure(pipeline_id: String, config_json: String) -> napi::Result<String> {
    let config = serde_json::from_str::<DspPipelineConfig>(&config_json)
        .map_err(|err| napi::Error::from_reason(format!("invalid DSP config JSON: {err}")))?;

    let mut pipelines = dsp_pipelines()
        .lock()
        .map_err(|_| napi::Error::from_reason("dsp pipeline lock poisoned"))?;
    let pipeline = pipelines
        .get_mut(&pipeline_id)
        .ok_or_else(|| napi::Error::from_reason("dsp pipeline not found"))?;

    pipeline.configure(config);
    serde_json::to_string(&pipeline.snapshot())
        .map_err(|err| napi::Error::from_reason(err.to_string()))
}

/// In-place process interleaved PCM f32 chunk buffer through the DSP pipeline.
#[napi]
pub fn dsp_pipeline_process(
    pipeline_id: String,
    mut chunk: Buffer,
) -> napi::Result<Option<Buffer>> {
    let bytes: &mut [u8] = chunk.as_mut();
    if bytes.is_empty() {
        return Ok(Some(chunk));
    }
    if !bytes.len().is_multiple_of(4) {
        return Err(napi::Error::from_reason(
            "chunk buffer size must be a multiple of 4 bytes (f32)",
        ));
    }

    let mut pipelines = dsp_pipelines()
        .lock()
        .map_err(|_| napi::Error::from_reason("dsp pipeline lock poisoned"))?;
    let pipeline = pipelines
        .get_mut(&pipeline_id)
        .ok_or_else(|| napi::Error::from_reason("dsp pipeline not found"))?;

    let (prefix, samples, suffix) = unsafe { bytes.align_to_mut::<f32>() };
    if prefix.is_empty() && suffix.is_empty() {
        pipeline.process_interleaved(samples);
    } else {
        let mut sample_vec: Vec<f32> = bytes
            .as_chunks::<4>()
            .0
            .iter()
            .map(|c| f32::from_le_bytes(*c))
            .collect();
        pipeline.process_interleaved(&mut sample_vec);
        for (i, sample) in sample_vec.iter().enumerate() {
            let b = sample.to_le_bytes();
            bytes[i * 4..i * 4 + 4].copy_from_slice(&b);
        }
    }

    Ok(Some(chunk))
}

/// Reset internal state (biquad delay line and peak stats) of the DSP pipeline.
#[napi]
pub fn dsp_pipeline_reset(pipeline_id: String) -> napi::Result<bool> {
    let mut pipelines = dsp_pipelines()
        .lock()
        .map_err(|_| napi::Error::from_reason("dsp pipeline lock poisoned"))?;
    let pipeline = pipelines
        .get_mut(&pipeline_id)
        .ok_or_else(|| napi::Error::from_reason("dsp pipeline not found"))?;

    pipeline.reset();
    Ok(true)
}

/// Query snapshot status of a DSP pipeline.
#[napi]
pub fn dsp_pipeline_snapshot(pipeline_id: String) -> napi::Result<Option<String>> {
    let pipelines = dsp_pipelines()
        .lock()
        .map_err(|_| napi::Error::from_reason("dsp pipeline lock poisoned"))?;
    let Some(pipeline) = pipelines.get(&pipeline_id) else {
        return Ok(None);
    };
    serde_json::to_string(&pipeline.snapshot())
        .map(Some)
        .map_err(|err| napi::Error::from_reason(err.to_string()))
}

/// Close and destroy a DSP pipeline.
#[napi]
pub fn dsp_pipeline_close(pipeline_id: String) -> bool {
    dsp_pipelines()
        .lock()
        .map(|mut pipelines| pipelines.remove(&pipeline_id).is_some())
        .unwrap_or(false)
}

/// Create an end-to-end native streaming audio sink (Decoder -> Resampler -> Native DSP -> Output/WASAPI).
#[napi]
pub fn audio_sink_create(
    sink_id: String,
    cache_id: String,
    container_hint: Option<String>,
    mime_hint: Option<String>,
    dsp_config_json: Option<String>,
    force_virtual: Option<bool>,
) -> napi::Result<String> {
    let cache = {
        let caches = stream_caches()
            .lock()
            .map_err(|_| napi::Error::from_reason("stream cache lock poisoned"))?;
        caches
            .get(&cache_id)
            .cloned()
            .ok_or_else(|| napi::Error::from_reason("associated stream cache not found"))?
    };

    let dsp_config = if let Some(json_str) = dsp_config_json {
        Some(
            serde_json::from_str::<DspPipelineConfig>(&json_str).map_err(|err| {
                napi::Error::from_reason(format!("invalid DSP config JSON: {err}"))
            })?,
        )
    } else {
        None
    };

    let mut sinks = audio_sinks()
        .lock()
        .map_err(|_| napi::Error::from_reason("audio sink lock poisoned"))?;

    if sinks.len() >= MAX_AUDIO_SINKS && !sinks.contains_key(&sink_id) {
        // Oldest-first, and never a handle that is still in use: dropping
        // one of those would cut audio that is playing right now.
        sinks.evict_one(audio_sink_in_use);
    }

    let sink = Arc::new(NativeAudioSink::new(
        &sink_id,
        cache,
        container_hint,
        mime_hint,
        dsp_config,
        force_virtual.unwrap_or(false),
    ));
    let snapshot = sink.snapshot();
    sinks.insert(sink_id, sink);

    serde_json::to_string(&snapshot).map_err(|err| napi::Error::from_reason(err.to_string()))
}

/// Start or resume native audio playback pump.
#[napi]
pub fn audio_sink_play(sink_id: String) -> napi::Result<bool> {
    let sinks = audio_sinks()
        .lock()
        .map_err(|_| napi::Error::from_reason("audio sink lock poisoned"))?;
    let sink = sinks
        .get(&sink_id)
        .ok_or_else(|| napi::Error::from_reason("audio sink not found"))?;

    sink.play().map_err(napi::Error::from_reason)?;
    Ok(true)
}

/// Pause native audio playback pump.
#[napi]
pub fn audio_sink_pause(sink_id: String) -> napi::Result<bool> {
    let sinks = audio_sinks()
        .lock()
        .map_err(|_| napi::Error::from_reason("audio sink lock poisoned"))?;
    let sink = sinks
        .get(&sink_id)
        .ok_or_else(|| napi::Error::from_reason("audio sink not found"))?;

    sink.pause().map_err(napi::Error::from_reason)?;
    Ok(true)
}

/// Stop native audio playback pump and flush buffers.
#[napi]
pub fn audio_sink_stop(sink_id: String) -> napi::Result<bool> {
    let sinks = audio_sinks()
        .lock()
        .map_err(|_| napi::Error::from_reason("audio sink lock poisoned"))?;
    let sink = sinks
        .get(&sink_id)
        .ok_or_else(|| napi::Error::from_reason("audio sink not found"))?;

    sink.stop().map_err(napi::Error::from_reason)?;
    Ok(true)
}

/// Seek native audio sink to target time in milliseconds.
#[napi]
pub fn audio_sink_seek(sink_id: String, target_ms: i64) -> napi::Result<bool> {
    if target_ms < 0 {
        return Err(napi::Error::from_reason("target_ms cannot be negative"));
    }
    let sinks = audio_sinks()
        .lock()
        .map_err(|_| napi::Error::from_reason("audio sink lock poisoned"))?;
    let sink = sinks
        .get(&sink_id)
        .ok_or_else(|| napi::Error::from_reason("audio sink not found"))?;

    sink.seek_ms(target_ms as u64)
        .map_err(napi::Error::from_reason)?;
    Ok(true)
}

/// Adjust master volume and mute state for native audio sink.
#[napi]
pub fn audio_sink_set_volume(sink_id: String, volume: f64, muted: bool) -> napi::Result<bool> {
    let sinks = audio_sinks()
        .lock()
        .map_err(|_| napi::Error::from_reason("audio sink lock poisoned"))?;
    let sink = sinks
        .get(&sink_id)
        .ok_or_else(|| napi::Error::from_reason("audio sink not found"))?;

    sink.set_volume(volume as f32, muted);
    Ok(true)
}

/// Dynamically update DSP effect parameters (10-Band EQ, ReplayGain, Soft Limiter).
#[napi]
pub fn audio_sink_configure_dsp(sink_id: String, dsp_config_json: String) -> napi::Result<String> {
    let config = serde_json::from_str::<DspPipelineConfig>(&dsp_config_json)
        .map_err(|err| napi::Error::from_reason(format!("invalid DSP config JSON: {err}")))?;

    let sinks = audio_sinks()
        .lock()
        .map_err(|_| napi::Error::from_reason("audio sink lock poisoned"))?;
    let sink = sinks
        .get(&sink_id)
        .ok_or_else(|| napi::Error::from_reason("audio sink not found"))?;

    sink.configure_dsp(config);
    serde_json::to_string(&sink.snapshot()).map_err(|err| napi::Error::from_reason(err.to_string()))
}

/// Retrieve snapshot and real-time playback metrics of native audio sink.
#[napi]
pub fn audio_sink_snapshot(sink_id: String) -> napi::Result<Option<String>> {
    let sinks = audio_sinks()
        .lock()
        .map_err(|_| napi::Error::from_reason("audio sink lock poisoned"))?;
    let Some(sink) = sinks.get(&sink_id) else {
        return Ok(None);
    };
    serde_json::to_string(&sink.snapshot())
        .map(Some)
        .map_err(|err| napi::Error::from_reason(err.to_string()))
}

/// Arm the next track for gapless hand-off at the current track's EOF.
///
/// `next_cache_id` is a `StreamCache` already filled with the successor's
/// bytes. Returns false when the sink or cache is missing or the successor is
/// not a compatible lossless FLAC stream (the caller keeps the normal
/// ended-then-next behavior).
#[napi]
pub fn audio_sink_queue_next(
    sink_id: String,
    next_cache_id: String,
    next_track_id: u32,
) -> napi::Result<bool> {
    let sinks = audio_sinks()
        .lock()
        .map_err(|_| napi::Error::from_reason("audio sink lock poisoned"))?;
    let Some(sink) = sinks.get(&sink_id) else {
        return Ok(false);
    };
    let cache = {
        let caches = stream_caches()
            .lock()
            .map_err(|_| napi::Error::from_reason("stream cache lock poisoned"))?;
        caches.get(&next_cache_id).cloned()
    };
    let Some(cache) = cache else {
        return Ok(false);
    };
    match sink.queue_next(cache, next_track_id as usize) {
        Ok(()) => Ok(true),
        Err(error) => {
            eprintln!("gapless queue_next rejected: {error}");
            Ok(false)
        }
    }
}

/// Consume up to `frames` from a virtual sink's queue (diagnostics/tests; a
/// hardware sink is driven by CPAL and returns 0).
#[napi]
pub fn audio_sink_drain_virtual(sink_id: String, frames: u32) -> u32 {
    audio_sinks()
        .lock()
        .ok()
        .and_then(|sinks| {
            sinks
                .get(&sink_id)
                .map(|sink| sink.drain_virtual_frames(frames as usize) as u32)
        })
        .unwrap_or(0)
}

/// Drop any armed gapless successor without touching the playing track.
#[napi]
pub fn audio_sink_clear_queue_next(sink_id: String) -> bool {
    audio_sinks()
        .lock()
        .ok()
        .and_then(|sinks| sinks.get(&sink_id).map(|sink| sink.clear_queue_next()))
        .map(|()| true)
        .unwrap_or(false)
}

/// Arm the next track with optional metadata JSON (AutoMix / analysis / logs).
/// Falls back to the legacy FLAC-only arming when the mix engine is off.
#[napi]
pub fn audio_sink_queue_next_with_meta(
    sink_id: String,
    next_cache_id: String,
    next_track_id: u32,
    meta_json: Option<String>,
) -> napi::Result<bool> {
    let sinks = audio_sinks()
        .lock()
        .map_err(|_| napi::Error::from_reason("audio sink lock poisoned"))?;
    let Some(sink) = sinks.get(&sink_id) else {
        return Ok(false);
    };
    let cache = {
        let caches = stream_caches()
            .lock()
            .map_err(|_| napi::Error::from_reason("stream cache lock poisoned"))?;
        caches.get(&next_cache_id).cloned()
    };
    let Some(cache) = cache else {
        return Ok(false);
    };
    match sink.arm_next_track(cache, next_track_id as usize, meta_json.as_deref()) {
        Ok(()) => Ok(true),
        Err(error) => {
            eprintln!("automix arm rejected: {error}");
            Ok(false)
        }
    }
}

/// Configure the dual-deck gapless / AutoMix engine of a sink.
/// `options_json`: { mode: "off"|"gaplessOnly"|"autoMix", maxTransitionMs, allowTempoAdjust, loudnessBalance }.
#[napi]
pub fn audio_sink_set_mix_options(sink_id: String, options_json: String) -> napi::Result<bool> {
    let sinks = audio_sinks()
        .lock()
        .map_err(|_| napi::Error::from_reason("audio sink lock poisoned"))?;
    let Some(sink) = sinks.get(&sink_id) else {
        return Ok(false);
    };
    let options: aurora_mix::MixOptions = serde_json::from_str(&options_json)
        .map_err(|err| napi::Error::from_reason(format!("invalid mix options JSON: {err}")))?;
    sink.set_mix_options(options);
    Ok(true)
}

/// Cancel the armed successor / in-flight transition only; deck A keeps playing.
#[napi]
pub fn audio_sink_cancel_transition(sink_id: String) -> bool {
    audio_sinks()
        .lock()
        .ok()
        .and_then(|sinks| sinks.get(&sink_id).map(|sink| sink.cancel_mix_transition()))
        .unwrap_or(false)
}

/// Structured transition decision log as a JSON array string.
#[napi]
pub fn audio_sink_transition_log(sink_id: String) -> String {
    audio_sinks()
        .lock()
        .ok()
        .and_then(|sinks| sinks.get(&sink_id).map(|sink| sink.transition_logs_json()))
        .unwrap_or_else(|| "[]".to_string())
}

/// Close and destroy native audio sink session.
#[napi]
pub fn audio_sink_close(sink_id: String) -> bool {
    audio_sinks()
        .lock()
        .map(|mut sinks| sinks.remove(&sink_id).is_some())
        .unwrap_or(false)
}

/// Enumerate host audio output devices and their supported format parameters.
#[napi]
pub fn audio_devices_enumerate() -> napi::Result<String> {
    serde_json::to_string(&enumerate_audio_devices())
        .map_err(|err| napi::Error::from_reason(err.to_string()))
}

/// Seamlessly switch native audio sink to a different output device or toggle exclusive mode.
#[napi]
pub fn audio_sink_switch_device(
    sink_id: String,
    device_name: Option<String>,
    exclusive: Option<bool>,
) -> napi::Result<bool> {
    let sinks = audio_sinks()
        .lock()
        .map_err(|_| napi::Error::from_reason("audio sink lock poisoned"))?;
    let sink = sinks
        .get(&sink_id)
        .ok_or_else(|| napi::Error::from_reason("audio sink not found"))?;

    sink.switch_device(device_name.as_deref(), exclusive.unwrap_or(false))
        .map_err(napi::Error::from_reason)?;
    Ok(true)
}

/// Start a bounded temporary-file download transaction.
#[napi]
pub fn download_create(temp_path: String, final_path: String, max_bytes: i64) -> napi::Result<i64> {
    // 上限检查放在建会话之前：DownloadSession::create 会立刻打开并截断临时文件，
    // 先建后拒等于把一个已打开的句柄和一份 .tmp 丢在盘上。
    // 这里也不许静默淘汰旧会话 —— 淘汰就是在用户不知情时删掉他的 .tmp。
    {
        let sessions = downloads()
            .lock()
            .map_err(|_| napi::Error::from_reason("download lock poisoned"))?;
        if sessions.len() >= MAX_DOWNLOAD_SESSIONS {
            return Err(napi::Error::from_reason(format!(
                "下载会话已达上限（{}），可能有会话未被释放",
                MAX_DOWNLOAD_SESSIONS
            )));
        }
    }
    let id = next_download_id()?;
    let session = DownloadSession::create(
        Path::new(&temp_path),
        Path::new(&final_path),
        max_bytes.max(0) as u64,
    )
    .map_err(to_napi_error)?;
    let mut sessions = downloads()
        .lock()
        .map_err(|_| napi::Error::from_reason("download lock poisoned"))?;
    // 并发 create 可能同时通过上面的预检，插入前在锁内再判一次；
    // 落选的一方要 abort 自己的会话，否则这份 .tmp 没人认领。
    if sessions.len() >= MAX_DOWNLOAD_SESSIONS {
        drop(sessions);
        let _ = session.abort();
        return Err(napi::Error::from_reason(format!(
            "下载会话已达上限（{}），可能有会话未被释放",
            MAX_DOWNLOAD_SESSIONS
        )));
    }
    sessions.insert(id, Arc::new(Mutex::new(Some(session))));
    Ok(id as i64)
}

#[napi]
pub fn download_write(id: i64, chunk: Buffer) -> napi::Result<String> {
    if id <= 0 {
        return Err(napi::Error::from_reason("invalid download id"));
    }
    // 全局 map 锁里只做一次 Arc::clone，出锁之后再锁单个会话：
    // write_chunk 是 file.write_all + 3 次 hasher update，原来整段都在全局锁里，
    // 多任务并发下载时所有写被串行化，commit/abort 也要一起排队。
    let handle = {
        let sessions = downloads()
            .lock()
            .map_err(|_| napi::Error::from_reason("download lock poisoned"))?;
        sessions.get(&(id as u64)).map(Arc::clone)
    }
    .ok_or_else(|| napi::Error::from_reason("download session not found"))?;
    // 同一 id 的并发 write 在这里串行；commit/abort 摘走句柄后这里会拿到 None，
    // 与「摘走之后旧 id 再 write 报 not found」的语义一致。
    let mut guard = handle
        .lock()
        .map_err(|_| napi::Error::from_reason("download session lock poisoned"))?;
    let session = guard
        .as_mut()
        .ok_or_else(|| napi::Error::from_reason("download session not found"))?;
    let progress = session.write_chunk(&chunk).map_err(to_napi_error)?;
    serde_json::to_string(&progress).map_err(|error| napi::Error::from_reason(error.to_string()))
}

#[napi]
pub fn download_commit(id: i64) -> napi::Result<String> {
    if id <= 0 {
        return Err(napi::Error::from_reason("invalid download id"));
    }
    // 原子摘走：摘走之后旧 id 的 write 只能拿到 not found。
    let handle = downloads()
        .lock()
        .map_err(|_| napi::Error::from_reason("download lock poisoned"))?
        .remove(&(id as u64))
        .ok_or_else(|| napi::Error::from_reason("download session not found"))?;
    // 出 map 锁之后才锁会话：正在进行的 write 会先写完再让出，最后一块数据不会丢。
    let mut guard = handle
        .lock()
        .map_err(|_| napi::Error::from_reason("download session lock poisoned"))?;
    let session = guard
        .take()
        .ok_or_else(|| napi::Error::from_reason("download session not found"))?;
    let progress = session.commit().map_err(to_napi_error)?;
    serde_json::to_string(&progress).map_err(|error| napi::Error::from_reason(error.to_string()))
}

#[napi]
pub fn download_abort(id: i64) -> napi::Result<bool> {
    if id <= 0 {
        return Ok(false);
    }
    let handle = downloads()
        .lock()
        .map_err(|_| napi::Error::from_reason("download lock poisoned"))?
        .remove(&(id as u64));
    let handle = match handle {
        Some(handle) => handle,
        None => return Ok(false),
    };
    // 与 commit 同样先出 map 锁再锁会话，避免持锁顺序反转。
    let mut guard = handle
        .lock()
        .map_err(|_| napi::Error::from_reason("download session lock poisoned"))?;
    match guard.take() {
        Some(session) => session.abort().map(|()| true).map_err(to_napi_error),
        None => Ok(false),
    }
}

/// Decrypt a downloaded QMC2 file with a bounded native buffer.
///
/// 解密结果先写到同目录临时文件，容器校验通过之后才 rename 覆盖原文件。
/// 原地改写（打开原文件 read+write 再逐块覆盖）没有回滚点：中途失败或进程被杀，
/// 用户的原始 .mflac 就是半解密的垃圾，且不可回滚。
/// 失败一律返回 false 而不是抛错 —— 调用方 src/main/modules/download/manager.ts:558
/// 用返回值决定是否走 TS 回退路径；抛错会让整个下载任务失败，而原文件其实完好。
#[napi]
pub fn audio_decrypt_qmc2_file(path: String, ekey: String) -> napi::Result<bool> {
    let cache = QMC2_DECRYPTOR.get_or_init(|| Mutex::new(None));
    let decryptor = {
        let mut guard = cache
            .lock()
            .map_err(|_| napi::Error::from_reason("QMC2 decryptor lock poisoned"))?;
        if let Some((cached_ekey, decryptor)) = guard.as_ref() {
            if cached_ekey == &ekey {
                Arc::clone(decryptor)
            } else {
                let decryptor = Arc::new(
                    Qmc2Decryptor::from_ekey(&ekey)
                        .ok_or_else(|| napi::Error::from_reason("invalid QMC2 ekey"))?,
                );
                *guard = Some((ekey, Arc::clone(&decryptor)));
                decryptor
            }
        } else {
            let decryptor = Arc::new(
                Qmc2Decryptor::from_ekey(&ekey)
                    .ok_or_else(|| napi::Error::from_reason("invalid QMC2 ekey"))?,
            );
            *guard = Some((ekey, Arc::clone(&decryptor)));
            decryptor
        }
    };

    let final_path = PathBuf::from(&path);
    // 任一步失败都返回 false：临时文件由 replace_file_atomically 的 guard 删掉，
    // 原文件一个字节都不动，TS 回退路径还能再试一次。
    let outcome = download::replace_file_atomically(
        &final_path,
        |file| {
            let mut source = OpenOptions::new()
                .read(true)
                .open(&final_path)
                .map_err(|error| {
                    AuroraError::download(&final_path, format!("打开 QMC2 文件失败：{error}"))
                })?;
            let file_len = source
                .metadata()
                .map_err(|error| {
                    AuroraError::download(&final_path, format!("读取 QMC2 文件大小失败：{error}"))
                })?
                .len();
            let mut buffer = vec![0_u8; QMC2_FILE_CHUNK_SIZE];
            let mut offset = 0_u64;
            while offset < file_len {
                let count = (file_len - offset).min(buffer.len() as u64) as usize;
                source.read_exact(&mut buffer[..count]).map_err(|error| {
                    AuroraError::download(&final_path, format!("读取 QMC2 文件失败：{error}"))
                })?;
                // 每块按绝对偏移解密，map 与 RC4 两种流才能和 HTTP 路径对齐。
                let plain = decryptor.decrypt(&buffer[..count], offset);
                file.write_all(&plain).map_err(|error| {
                    AuroraError::download(&final_path, format!("写入解密结果失败：{error}"))
                })?;
                offset += count as u64;
            }
            Ok(())
        },
        |temp_path| {
            let mut head = [0_u8; 4];
            let read = File::open(temp_path)
                .and_then(|mut file| file.read(&mut head))
                .map_err(|error| {
                    AuroraError::download(&final_path, format!("读取解密结果失败：{error}"))
                })?;
            if download::looks_like_audio_head(&head[..read]) {
                Ok(())
            } else {
                Err(AuroraError::download(
                    &final_path,
                    "解密结果不是可识别的音频容器（ekey 可能不正确），已保留原始文件",
                ))
            }
        },
    );
    Ok(outcome.is_ok())
}

fn to_napi_error(error: AuroraError) -> napi::Error {
    napi::Error::from_reason(error.to_string())
}

/// Preserve the JSON-string API consumed by the Electron bridge and shadow tests.
#[napi]
pub fn scan_directory(dir: String) -> napi::Result<String> {
    scan::scan_dir_json(Path::new(&dir)).map_err(to_napi_error)
}

#[napi]
pub fn parse_track(path: String) -> napi::Result<String> {
    scan::parse_track_json(Path::new(&path)).map_err(to_napi_error)
}

/// Read-only Rust metadata bridge. The JSON envelope is `null` for unsupported
/// extensions and a camelCase partial object for recognized audio files.
#[napi]
pub fn read_audio_tags(path: String) -> napi::Result<String> {
    metadata::read_audio_tags_json(Path::new(&path)).map_err(to_napi_error)
}

/// Write the supplied camelCase metadata JSON through the shared Rust tag
/// writer.  The boolean result preserves the core writer's fallback signal
/// for containers whose primary tag type cannot be written by Lofty.
#[napi]
pub fn write_audio_tags(path: String, metadata_json: String) -> napi::Result<bool> {
    metadata::write_audio_tags_json(Path::new(&path), &metadata_json).map_err(to_napi_error)
}

#[napi]
pub fn scan_lyrics(dir: String) -> napi::Result<String> {
    lyrics::scan_lyrics_json(Path::new(&dir)).map_err(to_napi_error)
}

#[napi]
pub fn read_settings(path: String) -> napi::Result<String> {
    settings_io::read_settings_json(Path::new(&path)).map_err(to_napi_error)
}

/// Atomically persist a complete settings JSON document through the shared
/// Rust core.  The Electron caller keeps its existing Node fallback when the
/// optional native module is unavailable or rejects the payload.
#[napi]
pub fn write_settings(path: String, settings_json: String) -> napi::Result<bool> {
    settings_io::write_settings_json(Path::new(&path), &settings_json)
        .map(|()| true)
        .map_err(to_napi_error)
}

#[napi]
pub fn settings_roundtrip(
    source: String,
    sandbox_path: String,
    key_path: String,
    new_value: String,
) -> napi::Result<String> {
    settings_io::roundtrip(
        Path::new(&source),
        Path::new(&sandbox_path),
        &key_path,
        &new_value,
    )
    .map_err(to_napi_error)
}

#[napi]
pub fn native_version() -> String {
    env!("CARGO_PKG_VERSION").to_string()
}

/// Normalize an LX sync server URL while preserving the TypeScript fallback
/// when the optional native module is unavailable.
#[napi]
pub fn sync_normalize_base_url(url: String) -> napi::Result<String> {
    sync::normalize_base_url(&url).map_err(to_napi_error)
}

/// Validate and canonicalize a persisted LX sync session JSON document.
/// `null` means that the session is absent or malformed.
#[napi]
pub fn sync_validate_session(session_json: String) -> napi::Result<String> {
    let value = sync::session_json(&session_json).map_err(to_napi_error)?;
    Ok(value.unwrap_or_else(|| "null".to_string()))
}

/// Parse one QQ Music provider song through the shared Rust mapping.
/// The Electron caller keeps its TypeScript parser when this optional binding
/// is unavailable or rejects malformed input.
#[napi]
pub fn provider_parse_qq_track(item_json: String) -> napi::Result<String> {
    provider::parse_qq_track_json(&item_json).map_err(to_napi_error)
}

/// Parse one Netease Cloud Music provider item through the shared Rust mapping.
#[napi]
pub fn provider_parse_wy_track(item_json: String) -> napi::Result<String> {
    provider::parse_wy_track_json(&item_json).map_err(to_napi_error)
}

/// Parse one KuGou Music provider item through the shared Rust mapping.
#[napi]
pub fn provider_parse_kg_track(item_json: String) -> napi::Result<String> {
    provider::parse_kg_track_json(&item_json).map_err(to_napi_error)
}

/// Parse one KuWo Music provider item through the shared Rust mapping.
#[napi]
pub fn provider_parse_kw_track(item_json: String) -> napi::Result<String> {
    provider::parse_kw_track_json(&item_json).map_err(to_napi_error)
}

/// Calculate KuGou MD5 signature from JSON params map and optional body.
#[napi]
pub fn provider_kg_sign(params_json: String, body: String) -> napi::Result<String> {
    let params: std::collections::BTreeMap<String, String> = serde_json::from_str(&params_json)
        .map_err(|e| napi::Error::from_reason(format!("invalid params JSON: {e}")))?;
    Ok(provider::kg_sign(&params, &body))
}

/// Extract backend musicId according to platform rules.
#[napi]
pub fn provider_extract_backend_music_id(
    platform: String,
    id: Option<String>,
    mid: Option<String>,
    hash: Option<String>,
) -> napi::Result<String> {
    Ok(provider::extract_backend_music_id(
        &platform,
        id.as_deref(),
        mid.as_deref(),
        hash.as_deref(),
    ))
}

/// Select optimal audio quality matching user preferences.
#[napi]
pub fn provider_select_optimal_quality(
    available_qualities: Vec<String>,
    preferred_quality: String,
) -> napi::Result<String> {
    let refs: Vec<&str> = available_qualities.iter().map(|s| s.as_str()).collect();
    Ok(provider::select_optimal_quality(&refs, &preferred_quality).to_string())
}

/// Parse backend getUrl JSON response into MediaInfoResult structure.
#[napi]
pub fn provider_parse_media_info_response(
    source: String,
    quality_id: String,
    response_json: String,
    now_ms: i64,
) -> napi::Result<String> {
    let now = now_ms.max(0) as u64;
    provider::parse_media_info_response(&source, &quality_id, &response_json, now)
        .map_err(to_napi_error)
}

/// Parse raw remote playlist entry JSON into standard format.
#[napi]
pub fn provider_parse_playlist_entry(source: String, entry_json: String) -> napi::Result<String> {
    provider::parse_playlist_entry_json(&source, &entry_json).map_err(to_napi_error)
}

/// Parse raw remote album entry JSON into standard format.
#[napi]
pub fn provider_parse_album_entry(source: String, entry_json: String) -> napi::Result<String> {
    provider::parse_album_entry_json(&source, &entry_json).map_err(to_napi_error)
}

/// Parse raw remote artist entry JSON into standard format.
#[napi]
pub fn provider_parse_artist_entry(source: String, entry_json: String) -> napi::Result<String> {
    provider::parse_artist_entry_json(&source, &entry_json).map_err(to_napi_error)
}

/// Parse LRC content into lines array JSON.
#[napi]
pub fn lyrics_parse_lrc(content: String) -> napi::Result<String> {
    let lines = lyrics::parse_lrc(&content);
    serde_json::to_string(&lines).map_err(|e| napi::Error::from_reason(e.to_string()))
}

/// Find active lyric line and calculate internal progress and surrounding lines.
#[napi]
pub fn lyrics_find_active_line(lines_json: String, time_ms: i64) -> napi::Result<Option<String>> {
    let lines: Vec<lyrics::LyricLine> = serde_json::from_str(&lines_json)
        .map_err(|e| napi::Error::from_reason(format!("invalid lines json: {e}")))?;
    let time = time_ms.max(0) as u64;
    let result = lyrics::find_active_line(&lines, time);
    match result {
        Some(m) => serde_json::to_string(&m)
            .map(Some)
            .map_err(|e| napi::Error::from_reason(e.to_string())),
        None => Ok(None),
    }
}

/// Calculate desktop lyric window appearance parameters.
#[napi]
pub fn desktop_lyric_compute_appearance(
    bg_opacity: f64,
    text_opacity: f64,
    font_weight: u32,
    shadow_opacity: f64,
    stroke_width: u32,
) -> napi::Result<String> {
    let appearance = lyrics::compute_desktop_lyric_appearance(
        bg_opacity,
        text_opacity,
        font_weight,
        shadow_opacity,
        stroke_width,
    );
    serde_json::to_string(&appearance).map_err(|e| napi::Error::from_reason(e.to_string()))
}

/// Calculate mini player window appearance parameters.
#[napi]
pub fn mini_player_compute_appearance(opacity_percent: f64) -> napi::Result<String> {
    let appearance = lyrics::compute_mini_player_appearance(opacity_percent);
    serde_json::to_string(&appearance).map_err(|e| napi::Error::from_reason(e.to_string()))
}

/// Generate optimized network headers for online music streams and lyrics.
#[napi]
pub fn network_build_headers(
    provider: String,
    target_url: String,
    range_start: Option<i64>,
    range_end: Option<i64>,
) -> napi::Result<String> {
    let start = range_start.map(|s| s.max(0) as u64);
    let end = range_end.map(|e| e.max(0) as u64);
    let headers = network::build_network_headers(&provider, &target_url, start, end);
    serde_json::to_string(&headers).map_err(|e| napi::Error::from_reason(e.to_string()))
}

#[napi(object)]
pub struct NativeContentRange {
    pub start: f64,
    pub end: f64,
    pub total: f64,
}

/// Parse inclusive offsets from a bounded partial-response header.
#[napi]
pub fn network_parse_content_range(header: String) -> Option<NativeContentRange> {
    network::parse_content_range(&header).map(|range| NativeContentRange {
        start: range.start as f64,
        end: range.end as f64,
        total: range.total as f64,
    })
}

/// Plan network stream chunk ranges.
#[napi]
pub fn network_plan_stream_range(
    start_byte: i64,
    total_bytes: i64,
    chunk_size: i64,
) -> napi::Result<String> {
    let plan = network::plan_stream_range(
        start_byte.max(0) as u64,
        total_bytes,
        chunk_size.max(64 * 1024) as u64,
    );
    serde_json::to_string(&plan).map_err(|e| napi::Error::from_reason(e.to_string()))
}

/// Validate and normalize network proxy setting.
#[napi]
pub fn network_validate_proxy(enable: bool, host: String, port: i32) -> napi::Result<String> {
    let res = network::validate_and_normalize_proxy(enable, &host, port).map_err(to_napi_error)?;
    Ok(res.unwrap_or_default())
}

/// Parse full LRC content into syllable lines array with word-level timestamps.
#[napi]
pub fn lyrics_parse_syllables(lrc_text: String) -> napi::Result<String> {
    let lines = lyrics::parse_syllables_lrc(&lrc_text);
    serde_json::to_string(&lines).map_err(|e| napi::Error::from_reason(e.to_string()))
}

/// Compute real-time karaoke syllable progress within a line.
#[napi]
pub fn lyrics_compute_syllable_progress(line_json: String, time_ms: i64) -> napi::Result<String> {
    let line: lyrics::SyllableLine = serde_json::from_str(&line_json)
        .map_err(|e| napi::Error::from_reason(format!("invalid syllable line json: {e}")))?;
    let time = time_ms.max(0) as u64;
    let progress = lyrics::compute_syllable_progress(&line, time);
    serde_json::to_string(&progress).map_err(|e| napi::Error::from_reason(e.to_string()))
}

/// Render structured desktop lyric frame with progress, color palette, and typography.
///
/// `weight` / `shadow_opacity` / `stroke_width` 以前在这里写死 600 / 0.72 / 2，
/// 渲染层想改字重、阴影或描边就只能改 Rust 重编译，等于这三个值对 JS 不可见。
/// 现在由调用方传：默认语义仍是 600（CSS font-weight 常规档）、
/// 0.72（阴影不透明度 0..1）、2（描边像素 0..12），越界值由
/// `compute_desktop_lyric_appearance` 统一 clamp。
// 12 个参数就是 JS 侧 lyricsRenderDesktopFrame(...) 的实参表，#[napi] 按位置逐一映射；
// 改成对象或结构体会直接改掉渲染层的调用契约。
#[allow(clippy::too_many_arguments)]
#[napi]
pub fn lyrics_render_desktop_frame(
    main_line: String,
    sub_line: Option<String>,
    progress: f64,
    active_color: String,
    normal_color: String,
    bg_opacity: f64,
    text_opacity: f64,
    font_size: u32,
    is_playing: bool,
    weight: u32,
    shadow_opacity: f64,
    stroke_width: u32,
) -> napi::Result<String> {
    let appearance = lyrics::compute_desktop_lyric_appearance(
        bg_opacity,
        text_opacity,
        weight,
        shadow_opacity,
        stroke_width,
    );
    let frame = lyrics::render_desktop_lyric_frame(
        &main_line,
        sub_line.as_deref(),
        progress,
        &active_color,
        &normal_color,
        &appearance,
        font_size,
        is_playing,
    );
    serde_json::to_string(&frame).map_err(|e| napi::Error::from_reason(e.to_string()))
}

/// Normalize music text using Rust unicode-aware normalizer.
#[napi]
pub fn matcher_normalize_music_text(text: String) -> napi::Result<String> {
    Ok(matcher::normalize_music_text(&text))
}

/// Check if two artist strings match (equality or containment).
#[napi]
pub fn matcher_artists_match(left: String, right: String) -> napi::Result<bool> {
    Ok(matcher::artists_match(&left, &right))
}

/// Select a single unambiguous enrichment candidate from a list.
#[napi]
pub fn matcher_select_enrichment_candidate(
    tags_json: String,
    duration_ms: i64,
    candidates_json: String,
) -> napi::Result<Option<String>> {
    let tags: matcher::MatchTags = serde_json::from_str(&tags_json)
        .map_err(|e| napi::Error::from_reason(format!("invalid tags JSON: {e}")))?;
    let candidates: Vec<serde_json::Value> = serde_json::from_str(&candidates_json)
        .map_err(|e| napi::Error::from_reason(format!("invalid candidates JSON: {e}")))?;
    let dur = duration_ms.max(0) as u64;
    let res = matcher::select_enrichment_candidate(&tags, dur, &candidates);
    match res {
        Some(item) => serde_json::to_string(&item)
            .map(Some)
            .map_err(|e| napi::Error::from_reason(e.to_string())),
        None => Ok(None),
    }
}

/// Compute fuzzy match score between local track tags and an online candidate.
#[napi]
pub fn matcher_score_music_match(
    tag_title: String,
    tag_artist: String,
    tag_duration_ms: i64,
    candidate_title: String,
    candidate_artist: String,
    candidate_duration_ms: i64,
) -> napi::Result<f64> {
    let t_dur = tag_duration_ms.max(0) as u64;
    let c_dur = candidate_duration_ms.max(0) as u64;
    Ok(matcher::score_music_match(
        &tag_title,
        &tag_artist,
        t_dur,
        &candidate_title,
        &candidate_artist,
        c_dur,
    ))
}

/// Rank online candidates by relevance score against local track tags.
#[napi]
pub fn matcher_rank_candidates(
    tags_json: String,
    duration_ms: i64,
    candidates_json: String,
) -> napi::Result<String> {
    let tags: matcher::MatchTags = serde_json::from_str(&tags_json)
        .map_err(|e| napi::Error::from_reason(format!("invalid tags JSON: {e}")))?;
    let candidates: Vec<serde_json::Value> = serde_json::from_str(&candidates_json)
        .map_err(|e| napi::Error::from_reason(format!("invalid candidates JSON: {e}")))?;
    let dur = duration_ms.max(0) as u64;
    let ranked = matcher::rank_enrichment_candidates(&tags, dur, &candidates);
    serde_json::to_string(&ranked).map_err(|e| napi::Error::from_reason(e.to_string()))
}

/// Sniff real container audio extension from file header (.ogg, .flac, .mp3).
#[napi]
pub fn download_sniff_audio_extension(file_path: String) -> napi::Result<Option<String>> {
    Ok(download::sniff_audio_extension_file(Path::new(&file_path)))
}

/// Parse FLAC sample rate and bit depth tag from STREAMINFO header (e.g. [16Bit-44.1kHz]).
#[napi]
pub fn download_parse_flac_quality_tag(file_path: String) -> napi::Result<Option<String>> {
    Ok(download::parse_flac_streaminfo_tag_file(Path::new(
        &file_path,
    )))
}

/// Normalize download title for cross-source alternative candidate search.
#[napi]
pub fn download_normalize_title(title: String) -> napi::Result<String> {
    Ok(download::normalize_download_title(&title))
}

/// Search alternative candidates for first matching title.
#[napi]
pub fn download_select_alternative_candidate(
    target_title: String,
    candidates_json: String,
) -> napi::Result<Option<String>> {
    Ok(download::select_alternative_candidate(
        &target_title,
        &candidates_json,
    ))
}
#[cfg(test)]
mod tests {
    use super::*;
    use std::thread;
    use std::time::Duration;

    fn seq_table(keys: &[&str]) -> SeqTable<String, &'static str> {
        let mut table = SeqTable::new();
        for key in keys {
            table.insert((*key).to_string(), "idle");
        }
        table
    }

    fn keys_of(table: &SeqTable<String, &'static str>) -> Vec<String> {
        let mut keys: Vec<String> = table.entries.keys().cloned().collect();
        keys.sort();
        keys
    }

    #[test]
    fn seq_table_evicts_oldest_first_not_hash_order() {
        let mut table = seq_table(&["d", "a", "c", "b"]);
        // Creation order is d, a, c, b; hash order for these keys is arbitrary
        // and differs between runs, which is exactly the bug this replaces.
        table.evict_one(|_| false);
        assert!(!table.contains_key(&"d".to_string()));
        assert_eq!(table.len(), 3);

        table.evict_one(|_| false);
        assert!(!table.contains_key(&"a".to_string()));
        assert_eq!(keys_of(&table), vec!["b".to_string(), "c".to_string()]);
    }

    #[test]
    fn seq_table_keeps_creation_position_when_a_key_is_reinserted() {
        let mut table = seq_table(&["first", "second"]);
        table.insert("first".to_string(), "idle");
        table.evict_one(|_| false);
        // Re-inserting must not make an old handle look newly created.
        assert!(!table.contains_key(&"first".to_string()));
        assert!(table.contains_key(&"second".to_string()));
    }

    #[test]
    fn seq_table_skips_entries_that_are_in_use() {
        let mut table = seq_table(&["oldest", "middle", "newest"]);
        table.insert("oldest".to_string(), "busy");
        table.evict_one(|value| *value == "busy");
        // The busy entry is skipped; the next-oldest idle one goes instead.
        assert!(table.contains_key(&"oldest".to_string()));
        assert!(!table.contains_key(&"middle".to_string()));
        assert!(table.contains_key(&"newest".to_string()));
    }

    #[test]
    fn seq_table_evicts_earliest_created_when_every_entry_is_in_use() {
        let mut table = seq_table(&["a", "b", "c"]);
        table.evict_one(|_| true);
        // Forced eviction still has to be deterministic.
        assert!(!table.contains_key(&"a".to_string()));
        assert!(table.contains_key(&"b".to_string()));
        assert!(table.contains_key(&"c".to_string()));
    }

    fn build_wav_bytes(sample_count: usize) -> Vec<u8> {
        let data_len = sample_count * 2;
        let riff_len = 36 + data_len;
        let mut bytes = Vec::with_capacity(44 + data_len);

        bytes.extend_from_slice(b"RIFF");
        bytes.extend_from_slice(&(riff_len as u32).to_le_bytes());
        bytes.extend_from_slice(b"WAVEfmt ");
        bytes.extend_from_slice(&16u32.to_le_bytes());
        bytes.extend_from_slice(&1u16.to_le_bytes());
        bytes.extend_from_slice(&2u16.to_le_bytes());
        bytes.extend_from_slice(&44100u32.to_le_bytes());
        bytes.extend_from_slice(&176400u32.to_le_bytes());
        bytes.extend_from_slice(&4u16.to_le_bytes());
        bytes.extend_from_slice(&16u16.to_le_bytes());
        bytes.extend_from_slice(b"data");
        bytes.extend_from_slice(&(data_len as u32).to_le_bytes());

        for i in 0..sample_count {
            let sample = ((i as f64 / 20.0).sin() * 12000.0) as i16;
            bytes.extend_from_slice(&sample.to_le_bytes());
        }

        bytes
    }

    /// Block until `sink_id` reports `Playing`, so the eviction below races no
    /// thread. The clip is long enough that playback cannot finish first.
    fn wait_until_playing(sink_id: &str) {
        for _ in 0..300 {
            let status = {
                let sinks = audio_sinks().lock().expect("audio sink map lock");
                sinks.get(&sink_id.to_string()).map(|s| s.snapshot().status)
            };
            if status == Some(NativeSinkStatus::Playing) {
                return;
            }
            thread::sleep(Duration::from_millis(10));
        }
        panic!("sink {sink_id} never reached Playing");
    }

    #[test]
    fn audio_sink_eviction_never_evicts_the_sink_that_is_playing() {
        // Six seconds of 44.1 kHz stereo: far longer than the poll below, so a
        // sink observed `Playing` is still playing when the eviction runs.
        let wav_data = build_wav_bytes(44_100 * 2 * 6);
        let cache_id = "evict-test-cache";
        let mut cache = StreamCache::new(cache_id, 8 * 1024 * 1024, None);
        cache.set_total_length(wav_data.len() as u64);
        cache
            .write_chunk(0, &wav_data)
            .expect("cache write must succeed");
        {
            let mut caches = stream_caches().lock().expect("cache map lock");
            caches.insert(cache_id.to_string(), Arc::new(Mutex::new(cache)));
        }

        for index in 0..MAX_AUDIO_SINKS {
            let sink_id = format!("evict-{index}");
            audio_sink_create(
                sink_id,
                cache_id.to_string(),
                Some("wav".to_string()),
                Some("audio/wav".to_string()),
                None,
                Some(true),
            )
            .expect("sink creation must succeed");
        }

        // The oldest entry is the one the hash-order eviction used to reach
        // first. Start it playing, then overflow the table.
        audio_sink_play("evict-0".to_string()).expect("play must succeed");
        wait_until_playing("evict-0");

        audio_sink_create(
            "evict-overflow".to_string(),
            cache_id.to_string(),
            Some("wav".to_string()),
            Some("audio/wav".to_string()),
            None,
            Some(true),
        )
        .expect("overflowing sink creation must succeed");

        let sinks = audio_sinks().lock().expect("audio sink map lock");
        assert_eq!(sinks.len(), MAX_AUDIO_SINKS);
        let playing = sinks
            .get(&"evict-0".to_string())
            .expect("the playing sink must survive eviction");
        assert_eq!(playing.snapshot().status, NativeSinkStatus::Playing);
        assert!(sinks.contains_key(&"evict-overflow".to_string()));
        // The victim is the oldest *idle* handle, never the playing one.
        assert!(!sinks.contains_key(&"evict-1".to_string()));
    }
}
