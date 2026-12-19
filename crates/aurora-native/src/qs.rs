//! Native whole-page Qishui track mapping.

use napi::bindgen_prelude::AsyncTask;
use napi::{Env, Task};
use napi_derive::napi;

pub struct QishuiTrackBatchTask {
    rows_json: String,
}

impl Task for QishuiTrackBatchTask {
    type Output = String;
    type JsValue = String;

    fn compute(&mut self) -> napi::Result<Self::Output> {
        aurora_core::qs::parse_track_batch(&self.rows_json).map_err(napi::Error::from_reason)
    }

    fn resolve(&mut self, _env: Env, rows_json: String) -> napi::Result<Self::JsValue> {
        Ok(rows_json)
    }
}

/// Map one bounded Qishui track page in a Rust worker thread.
#[napi(
    js_name = "providerParseQsTrackBatch",
    ts_return_type = "Promise<string>"
)]
pub fn provider_parse_qs_track_batch(rows_json: String) -> AsyncTask<QishuiTrackBatchTask> {
    AsyncTask::new(QishuiTrackBatchTask { rows_json })
}

pub struct QishuiCatalogBatchTask {
    kind: String,
    rows_json: String,
}

impl Task for QishuiCatalogBatchTask {
    type Output = String;
    type JsValue = String;

    fn compute(&mut self) -> napi::Result<Self::Output> {
        aurora_core::qs::parse_catalog_batch(&self.kind, &self.rows_json)
            .map_err(napi::Error::from_reason)
    }

    fn resolve(&mut self, _env: Env, rows_json: String) -> napi::Result<Self::JsValue> {
        Ok(rows_json)
    }
}

/// Map one bounded Qishui album, artist, or playlist page in a Rust worker thread.
#[napi(
    js_name = "providerParseQsCatalogBatch",
    ts_return_type = "Promise<string>"
)]
pub fn provider_parse_qs_catalog_batch(
    kind: String,
    rows_json: String,
) -> napi::Result<AsyncTask<QishuiCatalogBatchTask>> {
    if rows_json.len() > aurora_core::qs::MAX_PAGE_BYTES {
        return Err(napi::Error::from_reason("汽水音乐目录页超过 8 MiB 限制"));
    }
    Ok(AsyncTask::new(QishuiCatalogBatchTask { kind, rows_json }))
}
