use std::collections::HashMap;
use std::fs::{self, File};
use std::io::{self, Read};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use aurora_audio::StreamCache;
use napi::bindgen_prelude::AsyncTask;
use napi::{Env, Task};
use napi_derive::napi;

use crate::{stream_cache_in_use, stream_caches, MAX_STREAM_CACHES};

const MAX_LOCAL_TRACK_BYTES: u64 = 256 * 1024 * 1024;
const READ_CHUNK_BYTES: usize = 4 * 1024 * 1024;
const MIN_CACHE_BYTES: usize = 8 * 1024 * 1024;

type PendingLoads = HashMap<String, Arc<AtomicBool>>;

fn pending_loads() -> &'static Mutex<PendingLoads> {
    static LOADS: OnceLock<Mutex<PendingLoads>> = OnceLock::new();
    LOADS.get_or_init(|| Mutex::new(HashMap::new()))
}

pub struct LoadLocalAudio {
    cache_id: String,
    path: String,
    cancelled: Arc<AtomicBool>,
}

impl LoadLocalAudio {
    fn check_active(&self) -> napi::Result<()> {
        if self.cancelled.load(Ordering::Relaxed) {
            return Err(napi::Error::from_reason("local audio load cancelled"));
        }
        Ok(())
    }
}

impl Drop for LoadLocalAudio {
    fn drop(&mut self) {
        if let Ok(mut loads) = pending_loads().lock() {
            loads.remove(&self.cache_id);
        }
    }
}

impl Task for LoadLocalAudio {
    type Output = StreamCache;
    type JsValue = ();

    fn compute(&mut self) -> napi::Result<Self::Output> {
        self.check_active()?;
        let file_error = |error: io::Error| {
            if error.kind() == io::ErrorKind::NotFound {
                napi::Error::from_reason("文件不存在")
            } else {
                napi::Error::from_reason(error.to_string())
            }
        };
        let invalid_file = || napi::Error::from_reason("不是有效的音频文件");
        if !fs::metadata(&self.path).map_err(file_error)?.is_file() {
            return Err(invalid_file());
        }
        let mut file = File::open(&self.path).map_err(file_error)?;
        let metadata = file.metadata().map_err(file_error)?;
        if !metadata.is_file() {
            return Err(invalid_file());
        }
        let size = metadata.len();
        if size > MAX_LOCAL_TRACK_BYTES {
            return Err(napi::Error::from_reason(format!(
                "音频文件过大（{size} 字节，上限 {MAX_LOCAL_TRACK_BYTES}）"
            )));
        }

        let capacity = (size as usize).max(MIN_CACHE_BYTES);
        let mut cache = StreamCache::new(&self.cache_id, capacity, None);
        let mut buffer = vec![0; (size as usize).min(READ_CHUNK_BYTES)];
        let mut offset = 0;
        while offset < size {
            self.check_active()?;
            let count = ((size - offset) as usize).min(buffer.len());
            let chunk = &mut buffer[..count];
            file.read_exact(chunk).map_err(file_error)?;
            self.check_active()?;
            cache.write_chunk(offset, chunk).map_err(file_error)?;
            offset += count as u64;
        }
        cache.set_total_length(size);
        Ok(cache)
    }

    fn resolve(&mut self, _env: Env, cache: Self::Output) -> napi::Result<Self::JsValue> {
        // Publish only complete caches. The same lock orders publication and cancellation.
        let _loads = pending_loads()
            .lock()
            .map_err(|_| napi::Error::from_reason("local audio load lock poisoned"))?;
        self.check_active()?;
        let mut caches = stream_caches()
            .lock()
            .map_err(|_| napi::Error::from_reason("stream cache lock poisoned"))?;
        if caches.contains_key(&self.cache_id) {
            return Err(napi::Error::from_reason("stream cache already exists"));
        }
        if caches.len() >= MAX_STREAM_CACHES {
            caches.evict_one(stream_cache_in_use);
        }
        caches.insert(self.cache_id.clone(), Arc::new(Mutex::new(cache)));
        Ok(())
    }
}

/// Read a bounded local file and fill its stream cache on a libuv worker.
#[napi(ts_return_type = "Promise<void>")]
pub fn stream_cache_load_file(
    cache_id: String,
    path: String,
) -> napi::Result<AsyncTask<LoadLocalAudio>> {
    let mut loads = pending_loads()
        .lock()
        .map_err(|_| napi::Error::from_reason("local audio load lock poisoned"))?;
    if loads.contains_key(&cache_id) || loads.len() >= MAX_STREAM_CACHES {
        return Err(napi::Error::from_reason(
            "local audio load already pending or queue full",
        ));
    }
    let cancelled = Arc::new(AtomicBool::new(false));
    loads.insert(cache_id.clone(), Arc::clone(&cancelled));
    Ok(AsyncTask::new(LoadLocalAudio {
        cache_id,
        path,
        cancelled,
    }))
}

/// Cancel a pending local audio load before it publishes its cache.
#[napi]
pub fn stream_cache_cancel_file_load(cache_id: String) -> bool {
    pending_loads().lock().is_ok_and(|loads| {
        loads
            .get(&cache_id)
            .is_some_and(|cancelled| !cancelled.swap(true, Ordering::Relaxed))
    })
}
