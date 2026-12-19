use aurora_audio::{PlaybackPrefetchCache, PrefetchedRange};
use napi::bindgen_prelude::{Buffer, Uint8Array};
use napi_derive::napi;

#[napi]
pub struct AudioPrefetchCache {
    inner: PlaybackPrefetchCache,
}

#[napi]
impl AudioPrefetchCache {
    #[napi(constructor)]
    pub fn new(total: u32) -> napi::Result<Self> {
        let inner = PlaybackPrefetchCache::new(total)
            .ok_or_else(|| napi::Error::from_reason("Audio prefetch size is out of bounds"))?;
        Ok(Self { inner })
    }

    #[napi]
    pub fn has(&self, index: u32) -> bool {
        self.inner.has(index)
    }

    #[napi]
    pub fn put(&mut self, index: u32, bytes: Uint8Array) {
        self.inner.put(index, bytes.as_ref());
    }

    #[napi]
    pub fn complete(&self) -> bool {
        self.inner.complete()
    }

    #[napi]
    pub fn clear(&mut self) {
        self.inner.clear();
    }

    #[napi]
    pub fn next_missing(&self, offset: u32, in_flight: Vec<u32>) -> i32 {
        self.inner
            .next_missing(offset, &in_flight)
            .map_or(-1, |i| i as i32)
    }

    #[napi]
    pub fn read(&self, start: u32, end: u32) -> Option<AudioPrefetchRead> {
        Some(AudioPrefetchRead {
            inner: self.inner.read(start, end)?,
        })
    }
}

#[napi]
pub struct AudioPrefetchRead {
    inner: PrefetchedRange,
}

#[napi]
impl AudioPrefetchRead {
    #[napi]
    pub fn close(&mut self) {
        self.inner.clear();
    }

    #[napi]
    pub fn read_chunk(&mut self) -> Option<Buffer> {
        self.inner.next().map(Buffer::from)
    }
}
