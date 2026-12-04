//! Native Audio Sink & Stream Pump: Symphonia Decoder -> Resampler -> Native DSP -> WASAPI/PCM Queue.
//!
//! Connects native stream caching, format decoding, multi-band DSP audio effects,
//! and the Windows audio endpoint into an end-to-end native playback pipeline.

use std::sync::{
    atomic::{AtomicBool, AtomicU64, Ordering},
    Arc, Condvar, Mutex,
};
use std::thread::{self, JoinHandle};
use std::time::Duration;

use serde::{Deserialize, Serialize};

use crate::{
    dsp::{DspPipelineConfig, DspPipelineSnapshot, NativeDspPipeline},
    resample_interleaved, NativeOutputController, PcmFormat, SharedPcmQueue, StreamCache,
    StreamDecodeOutput, StreamDecoder,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum NativeSinkStatus {
    Idle,
    Buffering,
    Playing,
    Paused,
    Ended,
    Error,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeSinkSnapshot {
    pub sink_id: String,
    pub status: NativeSinkStatus,
    pub position_ms: u64,
    pub duration_ms: Option<u64>,
    pub source_format: Option<PcmFormat>,
    pub output_format: PcmFormat,
    pub queued_frames: usize,
    pub consumed_frames: u64,
    pub dropped_frames: u64,
    pub device_name: Option<String>,
    pub dsp: DspPipelineSnapshot,
    pub underflow_count: u64,
    pub is_virtual: bool,
    pub is_exclusive: bool,
    /// Why the sink entered [`NativeSinkStatus::Error`].
    ///
    /// Without this the status enum is the only record of a failure and the
    /// decoder's message is dropped on the floor, leaving the caller with an
    /// unfalsifiable "error" and no way to act on it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
}

pub enum AudioOutputEndpoint {
    Hardware(NativeOutputController),
    Virtual {
        queue: SharedPcmQueue,
        format: PcmFormat,
        running: bool,
        device_name: String,
        is_exclusive: bool,
    },
}

impl AudioOutputEndpoint {
    pub fn hardware_or_virtual(
        format: PcmFormat,
        capacity_frames: usize,
        force_virtual: bool,
    ) -> Self {
        if !force_virtual {
            if let Ok(controller) = NativeOutputController::open(capacity_frames) {
                return Self::Hardware(controller);
            }
        }
        let queue = SharedPcmQueue::new(format, capacity_frames);
        Self::Virtual {
            queue,
            format,
            running: false,
            device_name: "virtual-aurora-sink".to_string(),
            is_exclusive: false,
        }
    }

    pub fn format(&self) -> PcmFormat {
        match self {
            Self::Hardware(c) => c.format(),
            Self::Virtual { format, .. } => *format,
        }
    }

    pub fn device_name(&self) -> Option<String> {
        match self {
            Self::Hardware(c) => c.device_name().map(str::to_string),
            Self::Virtual { device_name, .. } => Some(device_name.clone()),
        }
    }

    pub fn is_virtual(&self) -> bool {
        matches!(self, Self::Virtual { .. })
    }

    pub fn is_exclusive(&self) -> bool {
        match self {
            Self::Hardware(c) => c.is_exclusive(),
            Self::Virtual { is_exclusive, .. } => *is_exclusive,
        }
    }

    pub fn switch_device(
        &mut self,
        target_device: Option<&str>,
        exclusive: bool,
    ) -> Result<(), String> {
        match self {
            Self::Hardware(c) => c
                .switch_device(target_device, exclusive)
                .map_err(|e| e.to_string()),
            Self::Virtual {
                device_name,
                is_exclusive,
                ..
            } => {
                *device_name = target_device
                    .unwrap_or("virtual-aurora-sink")
                    .to_string();
                *is_exclusive = exclusive;
                Ok(())
            }
        }
    }

    pub fn start(&mut self) -> Result<(), String> {
        match self {
            Self::Hardware(c) => c.start().map_err(|e| e.to_string()),
            Self::Virtual { running, .. } => {
                *running = true;
                Ok(())
            }
        }
    }

    pub fn pause(&mut self) -> Result<(), String> {
        match self {
            Self::Hardware(c) => c.pause().map_err(|e| e.to_string()),
            Self::Virtual { running, .. } => {
                *running = false;
                Ok(())
            }
        }
    }

    pub fn stop(&mut self) -> Result<(), String> {
        match self {
            Self::Hardware(c) => c.stop().map_err(|e| e.to_string()),
            Self::Virtual { running, queue, .. } => {
                *running = false;
                queue.clear();
                Ok(())
            }
        }
    }

    pub fn push_interleaved(&self, samples: &[f32]) -> usize {
        match self {
            Self::Hardware(c) => c.push_interleaved(samples),
            Self::Virtual { queue, .. } => queue.push_interleaved(samples),
        }
    }

    pub fn queued_frames(&self) -> usize {
        match self {
            Self::Hardware(c) => c.queued_frames(),
            Self::Virtual { queue, .. } => queue.queued_frames(),
        }
    }

    pub fn capacity_frames(&self) -> usize {
        match self {
            Self::Hardware(c) => c.queue().capacity_frames(),
            Self::Virtual { queue, .. } => queue.capacity_frames(),
        }
    }

    pub fn dropped_frames(&self) -> u64 {
        match self {
            Self::Hardware(c) => c.dropped_frames(),
            Self::Virtual { queue, .. } => queue.dropped_frames(),
        }
    }

    pub fn consumed_frames(&self) -> u64 {
        match self {
            Self::Hardware(c) => c.queue().consumed_frames(),
            Self::Virtual { queue, .. } => queue.consumed_frames(),
        }
    }

    pub fn clear_queue(&self) {
        match self {
            Self::Hardware(c) => c.queue().clear(),
            Self::Virtual { queue, .. } => queue.clear(),
        }
    }

    pub fn set_volume(&self, volume: f32, muted: bool) {
        match self {
            Self::Hardware(c) => c.set_volume(volume, muted),
            Self::Virtual { queue, .. } => queue.set_volume(volume, muted),
        }
    }
}

#[derive(Debug)]
struct SinkInternalState {
    status: NativeSinkStatus,
    position_frames: u64,
    source_format: Option<PcmFormat>,
    duration_frames: Option<u64>,
    last_error: Option<String>,
}

/// End-to-end native streaming audio sink:
/// StreamCache -> StreamDecoder -> Resampler -> NativeDspPipeline -> Output Endpoint.
pub struct NativeAudioSink {
    sink_id: String,
    cache: Arc<Mutex<StreamCache>>,
    decoder: Arc<Mutex<StreamDecoder>>,
    dsp: Arc<Mutex<NativeDspPipeline>>,
    endpoint: Arc<Mutex<AudioOutputEndpoint>>,
    state: Arc<(Mutex<SinkInternalState>, Condvar)>,
    stop: Arc<AtomicBool>,
    underflow_count: Arc<AtomicU64>,
    /// Bumped by every seek. The worker samples it before decoding and drops
    /// any chunk whose sample is stale, so samples decoded from the old
    /// position can never be appended to the queue a seek just flushed.
    seek_generation: Arc<AtomicU64>,
    #[cfg(test)]
    before_eof_commit: Arc<Mutex<Option<Box<dyn FnOnce() + Send>>>>,
    worker: Option<JoinHandle<()>>,
}

/// True when a seek landed after `sampled` was read.
///
/// Single source of truth for the check the decode worker performs; keeping it
/// a free function lets the tests exercise the exact predicate the worker uses
/// instead of a copy of it.
fn seek_invalidated(seek_generation: &AtomicU64, sampled: u64) -> bool {
    seek_generation.load(Ordering::Acquire) != sampled
}

/// Consecutive decode failures the worker tolerates before it stops.
///
/// The worker parks as soon as it reports a decode failure, and every
/// `play()` wakes it for one more attempt, so a caller retrying against a
/// stream that can never decode kept the loop alive indefinitely: each
/// attempt rewrote `last_error` with a newer message and the snapshot never
/// settled on the reason playback actually gave up. The counter is cleared by
/// every successfully decoded chunk, so it only ever counts an unbroken run of
/// failures, and reaching the cap ends the worker for good.
const MAX_CONSECUTIVE_DECODE_ERRORS: u32 = 8;

impl NativeAudioSink {
    pub fn new(
        sink_id: impl Into<String>,
        cache: Arc<Mutex<StreamCache>>,
        container_hint: Option<String>,
        mime_hint: Option<String>,
        dsp_config: Option<DspPipelineConfig>,
        force_virtual: bool,
    ) -> Self {
        let sink_id = sink_id.into();
        let decoder = StreamDecoder::new(&sink_id, Arc::clone(&cache), container_hint, mime_hint);

        // Standard default output format: 48kHz stereo, 2 seconds buffer
        let default_output_format = PcmFormat {
            sample_rate: 48000,
            channels: 2,
        };
        let capacity_frames = default_output_format.sample_rate as usize * 2;
        let endpoint = AudioOutputEndpoint::hardware_or_virtual(
            default_output_format,
            capacity_frames,
            force_virtual,
        );

        let output_format = endpoint.format();
        let dsp_config = dsp_config.unwrap_or_default();
        let dsp = NativeDspPipeline::new(output_format, dsp_config);

        let state = Arc::new((
            Mutex::new(SinkInternalState {
                status: NativeSinkStatus::Idle,
                position_frames: 0,
                source_format: None,
                duration_frames: None,
                last_error: None,
            }),
            Condvar::new(),
        ));
        let stop = Arc::new(AtomicBool::new(false));
        let underflow_count = Arc::new(AtomicU64::new(0));
        let seek_generation = Arc::new(AtomicU64::new(0));

        let decoder_arc = Arc::new(Mutex::new(decoder));
        let dsp_arc = Arc::new(Mutex::new(dsp));
        let endpoint_arc = Arc::new(Mutex::new(endpoint));

        let mut sink = Self {
            sink_id,
            cache,
            decoder: decoder_arc,
            dsp: dsp_arc,
            endpoint: endpoint_arc,
            state,
            stop,
            underflow_count,
            seek_generation,
            #[cfg(test)]
            before_eof_commit: Arc::new(Mutex::new(None)),
            worker: None,
        };

        sink.spawn_worker();
        sink
    }

    pub fn sink_id(&self) -> &str {
        &self.sink_id
    }

    pub fn cache(&self) -> Arc<Mutex<StreamCache>> {
        Arc::clone(&self.cache)
    }

    pub fn play(&self) -> Result<(), String> {
        {
            let mut endpoint = self
                .endpoint
                .lock()
                .map_err(|_| "endpoint lock poisoned".to_string())?;
            endpoint.start()?;
        }
        let (lock, wake) = &*self.state;
        {
            let mut state = lock.lock().map_err(|_| "state lock poisoned".to_string())?;
            if state.status == NativeSinkStatus::Ended {
                return Err("playback has ended, seek to replay".to_string());
            }
            state.status = NativeSinkStatus::Playing;
            state.last_error = None;
        }
        wake.notify_all();
        Ok(())
    }

    pub fn pause(&self) -> Result<(), String> {
        {
            let mut endpoint = self
                .endpoint
                .lock()
                .map_err(|_| "endpoint lock poisoned".to_string())?;
            endpoint.pause()?;
        }
        let (lock, wake) = &*self.state;
        {
            let mut state = lock.lock().map_err(|_| "state lock poisoned".to_string())?;
            if state.status == NativeSinkStatus::Playing || state.status == NativeSinkStatus::Buffering {
                state.status = NativeSinkStatus::Paused;
            }
        }
        wake.notify_all();
        Ok(())
    }

    pub fn stop(&self) -> Result<(), String> {
        {
            let mut endpoint = self
                .endpoint
                .lock()
                .map_err(|_| "endpoint lock poisoned".to_string())?;
            endpoint.stop()?;
        }
        {
            let mut dsp = self.dsp.lock().map_err(|_| "dsp lock poisoned".to_string())?;
            dsp.reset();
        }
        let (lock, wake) = &*self.state;
        {
            let mut state = lock.lock().map_err(|_| "state lock poisoned".to_string())?;
            state.status = NativeSinkStatus::Idle;
            state.position_frames = 0;
            state.last_error = None;
        }
        wake.notify_all();
        Ok(())
    }

    pub fn seek_ms(&self, target_ms: u64) -> Result<(), String> {
        // Invalidate in-flight decode work *first*. The worker may already hold
        // a chunk decoded from the old position; bumping the generation before
        // the flush below makes it drop that chunk instead of pushing it into
        // the freshly cleared queue, which is what made a seek leave up to one
        // packet of pre-seek audio playing (and polluted the reset DSP state).
        {
            // Serialize invalidation with the EOF status commit. An atomic
            // generation check alone leaves a check-to-write window in which
            // an old EOF can overwrite the playback state of a new seek.
            let (lock, _) = &*self.state;
            let _state = lock.lock().map_err(|_| "state lock poisoned".to_string())?;
            self.seek_generation.fetch_add(1, Ordering::AcqRel);
        }

        // Pause output queue & flush
        {
            let endpoint = self
                .endpoint
                .lock()
                .map_err(|_| "endpoint lock poisoned".to_string())?;
            endpoint.clear_queue();
        }
        // Seek stream decoder
        {
            let mut decoder = self
                .decoder
                .lock()
                .map_err(|_| "decoder lock poisoned".to_string())?;
            decoder
                .seek_ms(target_ms)
                .map_err(|err| format!("decoder seek error: {err}"))?;
        }
        // Reset DSP delays
        {
            let mut dsp = self.dsp.lock().map_err(|_| "dsp lock poisoned".to_string())?;
            dsp.reset();
        }
        // Update position
        let (lock, wake) = &*self.state;
        {
            let mut state = lock.lock().map_err(|_| "state lock poisoned".to_string())?;
            let sample_rate = state
                .source_format
                .map(|f| f.sample_rate)
                .unwrap_or(48000) as u64;
            state.position_frames = (target_ms * sample_rate) / 1000;
            // A successful seek leaves the old position behind, so the reason
            // a previous attempt failed must not survive it: play and stop
            // already clear this field, and without it the snapshot kept
            // reporting a failure for audio the caller had just moved away
            // from.
            state.last_error = None;
            // A seek is the replay path the play gate promises. `Ended` used to
            // be a one-way door — only stop() cleared it — so play() kept
            // answering "seek to replay" for a seek that could never leave
            // `Ended`. Land on Paused, not Playing: play() keeps its gate, the
            // caller still has to ask for playback. Every other state is left
            // alone, so seeking during playback never pauses the stream.
            if state.status == NativeSinkStatus::Ended {
                state.status = NativeSinkStatus::Paused;
            }
        }
        wake.notify_all();
        Ok(())
    }

    pub fn set_volume(&self, volume: f32, muted: bool) {
        if let Ok(mut dsp) = self.dsp.lock() {
            let mut cfg = dsp.snapshot().config;
            cfg.volume = volume;
            cfg.muted = muted;
            dsp.configure(cfg);
        }
        if let Ok(endpoint) = self.endpoint.lock() {
            endpoint.set_volume(volume, muted);
        }
    }

    pub fn configure_dsp(&self, config: DspPipelineConfig) {
        if let Ok(mut dsp) = self.dsp.lock() {
            dsp.configure(config);
        }
    }

    pub fn switch_device(&self, target_device: Option<&str>, exclusive: bool) -> Result<(), String> {
        let mut endpoint = self
            .endpoint
            .lock()
            .map_err(|_| "endpoint lock poisoned".to_string())?;
        endpoint.switch_device(target_device, exclusive)?;
        let output_format = endpoint.format();
        if let Ok(mut dsp) = self.dsp.lock() {
            dsp.set_format(output_format);
        }
        Ok(())
    }

    pub fn snapshot(&self) -> NativeSinkSnapshot {
        let (lock, _) = &*self.state;
        let state = lock
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());

        let endpoint = self
            .endpoint
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());

        let output_format = endpoint.format();
        let queued_frames = endpoint.queued_frames();
        let consumed_frames = endpoint.consumed_frames();
        let dropped_frames = endpoint.dropped_frames();
        let device_name = endpoint.device_name();
        let is_virtual = endpoint.is_virtual();
        let is_exclusive = endpoint.is_exclusive();

        let source_rate = state
            .source_format
            .map(|f| f.sample_rate)
            .unwrap_or(output_format.sample_rate);
        let consumed_source = (consumed_frames as u128)
            .saturating_mul(u128::from(source_rate))
            .saturating_div(u128::from(output_format.sample_rate.max(1))) as u64;
        let total_frames = state.position_frames.saturating_add(consumed_source);
        let position_ms = if source_rate > 0 {
            (total_frames * 1000) / (source_rate as u64)
        } else {
            0
        };

        let duration_ms = state.duration_frames.and_then(|df| {
            if source_rate > 0 {
                Some((df * 1000) / (source_rate as u64))
            } else {
                None
            }
        });

        let dsp_snap = self
            .dsp
            .lock()
            .map(|d| d.snapshot())
            .unwrap_or_else(|_| DspPipelineSnapshot {
                format: output_format,
                config: DspPipelineConfig::default(),
                eq_active: false,
                current_gain_linear: 1.0,
                replay_gain_linear: 1.0,
                peak_level: 0.0,
            });

        NativeSinkSnapshot {
            sink_id: self.sink_id.clone(),
            status: state.status,
            position_ms,
            duration_ms,
            source_format: state.source_format,
            output_format,
            queued_frames,
            consumed_frames,
            dropped_frames,
            device_name,
            dsp: dsp_snap,
            underflow_count: self.underflow_count.load(Ordering::Relaxed),
            is_virtual,
            is_exclusive,
            last_error: state.last_error.clone(),
        }
    }

    fn spawn_worker(&mut self) {
        let state = Arc::clone(&self.state);
        let stop = Arc::clone(&self.stop);
        let decoder_arc = Arc::clone(&self.decoder);
        let dsp_arc = Arc::clone(&self.dsp);
        let endpoint_arc = Arc::clone(&self.endpoint);
        let underflow_count = Arc::clone(&self.underflow_count);
        let seek_generation = Arc::clone(&self.seek_generation);
        #[cfg(test)]
        let before_eof_commit = Arc::clone(&self.before_eof_commit);

        self.worker = Some(thread::spawn(move || {
            let (lock, wake) = &*state;
            // Consecutive failures only: any decoded chunk proves the stream
            // is still readable and resets the run.
            let mut consecutive_decode_errors: u32 = 0;

            while !stop.load(Ordering::Acquire) {
                // Check play status
                {
                    let mut guard = lock.lock().unwrap_or_else(|p| p.into_inner());
                    while guard.status != NativeSinkStatus::Playing
                        && guard.status != NativeSinkStatus::Buffering
                        && !stop.load(Ordering::Acquire)
                    {
                        guard = wake.wait(guard).unwrap_or_else(|p| p.into_inner());
                    }
                }
                if stop.load(Ordering::Acquire) {
                    break;
                }

                // Check output queue capacity to prevent overrun / CPU spin
                let (queued, capacity, output_format) = {
                    let ep = endpoint_arc.lock().unwrap_or_else(|p| p.into_inner());
                    (ep.queued_frames(), ep.capacity_frames(), ep.format())
                };

                if queued >= (capacity * 3) / 4 {
                    thread::sleep(Duration::from_millis(5));
                    continue;
                }

                // Sample the seek generation *before* decoding: if a seek
                // lands while the decoder is busy, the resulting chunk belongs
                // to the old position and must be discarded.
                let generation = seek_generation.load(Ordering::Acquire);

                // Step decode. The probed duration is read inside this same
                // lock: snapshot() derives durationMs from state.duration_frames
                // and nothing ever wrote that field, so every sink reported a
                // null duration and the UI had to fall back on track metadata
                // (0 for untagged or downloaded files). Reading it here keeps a
                // single lock order (decoder -> state) instead of nesting them.
                let (decode_step, decoded_duration_frames) = {
                    let mut dec = decoder_arc.lock().unwrap_or_else(|p| p.into_inner());
                    let step = dec.decode_next_chunk();
                    let duration_frames = dec.info().and_then(|info| info.duration_frames);
                    (step, duration_frames)
                };

                match decode_step {
                    Ok(StreamDecodeOutput::Chunk(chunk)) => {
                        // Real progress: the failure run is over.
                        consecutive_decode_errors = 0;
                        if seek_invalidated(&seek_generation, generation) {
                            // A seek flushed the queue after this chunk was
                            // decoded. Drop it: pushing it would re-introduce
                            // pre-seek audio and feed the reset DSP with stale
                            // samples.
                            continue;
                        }

                        // Successfully received decoded chunk
                        {
                            let mut guard = lock.lock().unwrap_or_else(|p| p.into_inner());
                            if guard.source_format.is_none() {
                                guard.source_format = Some(chunk.format);
                            }
                            if guard.duration_frames.is_none() {
                                guard.duration_frames = decoded_duration_frames;
                            }
                            if guard.status == NativeSinkStatus::Buffering {
                                guard.status = NativeSinkStatus::Playing;
                            }
                        }

                        // Resample if necessary
                        let source_format = chunk.format;
                        let mut samples_to_process = if source_format == output_format {
                            chunk.samples
                        } else {
                            resample_interleaved(
                                &chunk.samples,
                                chunk.frames,
                                source_format,
                                output_format,
                            )
                        };

                        // DSP Stage (10-Band EQ -> ReplayGain -> Smooth Ramp -> Soft Limiter)
                        {
                            let mut dsp = dsp_arc.lock().unwrap_or_else(|p| p.into_inner());
                            dsp.set_format(output_format);
                            dsp.process_interleaved(&mut samples_to_process);
                        }

                        // Push into endpoint queue
                        {
                            let ep = endpoint_arc.lock().unwrap_or_else(|p| p.into_inner());
                            ep.push_interleaved(&samples_to_process);
                        }
                    }
                    Ok(StreamDecodeOutput::NeedMoreData) => {
                        // Network underflow: wait for more data to arrive into StreamCache
                        underflow_count.fetch_add(1, Ordering::Relaxed);
                        {
                            let mut guard = lock.lock().unwrap_or_else(|p| p.into_inner());
                            if guard.status == NativeSinkStatus::Playing {
                                guard.status = NativeSinkStatus::Buffering;
                            }
                        }
                        thread::sleep(Duration::from_millis(8));
                    }
                    Ok(StreamDecodeOutput::EndOfStream) => {
                        // Wait for endpoint queued frames to drain
                        while !stop.load(Ordering::Acquire)
                            && !seek_invalidated(&seek_generation, generation)
                        {
                            let remaining = {
                                let ep = endpoint_arc.lock().unwrap_or_else(|p| p.into_inner());
                                ep.queued_frames()
                            };
                            if remaining == 0 {
                                break;
                            }
                            thread::sleep(Duration::from_millis(10));
                        }
                        if stop.load(Ordering::Acquire) {
                            break;
                        }

                        #[cfg(test)]
                        {
                            let hook = before_eof_commit
                                .lock()
                                .unwrap_or_else(|p| p.into_inner())
                                .take();
                            if let Some(hook) = hook {
                                hook();
                            }
                        }

                        let mut guard = lock.lock().unwrap_or_else(|p| p.into_inner());
                        if seek_invalidated(&seek_generation, generation) {
                            // A seek owns the next decoder position. Its
                            // invalidation uses this same state lock, so the
                            // check and Ended write are one serialized commit.
                            continue;
                        }
                        guard.status = NativeSinkStatus::Ended;
                        wake.notify_all();
                    }
                    Err(error) => {
                        consecutive_decode_errors =
                            consecutive_decode_errors.saturating_add(1);
                        let mut guard = lock.lock().unwrap_or_else(|p| p.into_inner());
                        guard.status = NativeSinkStatus::Error;
                        // Keep the reason: `Error` alone tells the caller that
                        // something broke but not what, and the decoder's text
                        // is the only place that detail exists.
                        guard.last_error = Some(error.to_string());
                        wake.notify_all();
                        if consecutive_decode_errors >= MAX_CONSECUTIVE_DECODE_ERRORS {
                            // Stop retrying instead of rewriting the same
                            // status forever. `last_error` already holds the
                            // message of the final attempt, so the reason
                            // playback gave up survives the exit.
                            break;
                        }
                        thread::sleep(Duration::from_millis(15));
                    }
                }
            }
        }));
    }
}

impl Drop for NativeAudioSink {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Release);
        let (_, wake) = &*self.state;
        wake.notify_all();
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn build_wav_bytes(sample_count: usize) -> Vec<u8> {
        let data_len = sample_count * 2;
        let riff_len = 36 + data_len;
        let mut bytes = Vec::with_capacity(44 + data_len);

        bytes.extend_from_slice(b"RIFF");
        bytes.extend_from_slice(&(riff_len as u32).to_le_bytes());
        bytes.extend_from_slice(b"WAVEfmt ");
        bytes.extend_from_slice(&16u32.to_le_bytes());
        bytes.extend_from_slice(&1u16.to_le_bytes()); // PCM
        bytes.extend_from_slice(&2u16.to_le_bytes()); // stereo
        bytes.extend_from_slice(&44100u32.to_le_bytes()); // 44.1 kHz
        bytes.extend_from_slice(&176400u32.to_le_bytes()); // byte rate
        bytes.extend_from_slice(&4u16.to_le_bytes()); // block align
        bytes.extend_from_slice(&16u16.to_le_bytes()); // 16 bits
        bytes.extend_from_slice(b"data");
        bytes.extend_from_slice(&(data_len as u32).to_le_bytes());

        for i in 0..sample_count {
            let sample = ((i as f64 / 20.0).sin() * 12000.0) as i16;
            bytes.extend_from_slice(&sample.to_le_bytes());
        }

        bytes
    }

    #[test]
    fn audio_sink_lifecycle_and_virtual_pump_playback() {
        let wav_data = build_wav_bytes(800);
        let cache = Arc::new(Mutex::new(StreamCache::new("test-sink-cache", 1024 * 1024, None)));
        {
            let mut c = cache.lock().unwrap();
            c.set_total_length(wav_data.len() as u64);
            c.write_chunk(0, &wav_data).unwrap();
        }

        let sink = NativeAudioSink::new(
            "test-sink-1",
            cache,
            Some("wav".to_string()),
            Some("audio/wav".to_string()),
            None,
            true, // force_virtual for isolated test
        );

        let snap1 = sink.snapshot();
        assert_eq!(snap1.status, NativeSinkStatus::Idle);
        assert!(snap1.is_virtual);

        sink.play().unwrap();

        // Let the background pump thread process the chunk
        thread::sleep(Duration::from_millis(50));

        let snap2 = sink.snapshot();
        assert!(
            snap2.status == NativeSinkStatus::Playing || snap2.status == NativeSinkStatus::Ended
        );
        assert!(snap2.queued_frames > 0 || snap2.status == NativeSinkStatus::Ended);

        sink.pause().unwrap();
        let snap3 = sink.snapshot();
        assert_eq!(snap3.status, NativeSinkStatus::Paused);

        sink.seek_ms(0).unwrap();
        let snap4 = sink.snapshot();
        assert_eq!(snap4.position_ms, 0);

        sink.stop().unwrap();
        let snap5 = sink.snapshot();
        assert_eq!(snap5.status, NativeSinkStatus::Idle);

        // Verify device switching & exclusive flag
        sink.switch_device(Some("dac-exclusive-device"), true)
            .unwrap();
        let snap6 = sink.snapshot();
        assert_eq!(snap6.device_name.as_deref(), Some("dac-exclusive-device"));
        assert!(snap6.is_exclusive);
    }

    #[test]
    fn seek_generation_invalidates_chunks_decoded_before_the_seek() {
        let wav_data = build_wav_bytes(800);
        let cache = Arc::new(Mutex::new(StreamCache::new(
            "test-seek-generation",
            1024 * 1024,
            None,
        )));
        {
            let mut c = cache.lock().unwrap();
            c.set_total_length(wav_data.len() as u64);
            c.write_chunk(0, &wav_data).unwrap();
        }

        let sink = NativeAudioSink::new(
            "test-seek-generation",
            cache,
            Some("wav".to_string()),
            None,
            None,
            true,
        );
        sink.play().unwrap();
        thread::sleep(Duration::from_millis(30));

        // A chunk decoded before any seek is current, never stale.
        let sampled = sink.seek_generation.load(Ordering::Acquire);
        assert!(!seek_invalidated(&sink.seek_generation, sampled));

        // The worker only accepts a seek once it has probed the container.
        let mut attempts = 0;
        loop {
            match sink.seek_ms(0) {
                Ok(()) => break,
                Err(error) => {
                    attempts += 1;
                    assert!(attempts < 100, "seek never became available: {error}");
                    thread::sleep(Duration::from_millis(5));
                }
            }
        }

        // The seek bumped the generation, so the chunk the worker may have been
        // holding at that moment is now recognisably stale and gets dropped.
        assert!(seek_invalidated(&sink.seek_generation, sampled));
        assert_eq!(sink.snapshot().position_ms, 0);
    }

    fn m94_virtual_wav_sink(id: &str) -> NativeAudioSink {
        let wav_data = build_wav_bytes(800);
        let cache = Arc::new(Mutex::new(StreamCache::new(id, 1024 * 1024, None)));
        {
            let mut cache = cache.lock().unwrap();
            cache.set_total_length(wav_data.len() as u64);
            cache.write_chunk(0, &wav_data).unwrap();
        }
        NativeAudioSink::new(id, cache, Some("wav".to_string()), None, None, true)
    }

    fn m94_consume_virtual_audio(sink: &NativeAudioSink) {
        let endpoint = sink.endpoint.lock().unwrap();
        match &*endpoint {
            AudioOutputEndpoint::Virtual { queue, .. } => {
                queue.pop_interleaved(&mut [0.0; 8192]);
            }
            AudioOutputEndpoint::Hardware(_) => panic!("test must not use a real device"),
        }
    }

    #[test]
    fn m94_seek_after_eof_drain_discards_the_old_ended_commit() {
        use std::sync::mpsc;
        use std::time::Instant;

        let sink = m94_virtual_wav_sink("m94-eof-seek");
        let (ready_tx, ready_rx) = mpsc::sync_channel(1);
        let (resume_tx, resume_rx) = mpsc::sync_channel(1);
        *sink.before_eof_commit.lock().unwrap() = Some(Box::new(move || {
            ready_tx.send(()).unwrap();
            resume_rx.recv_timeout(Duration::from_secs(5)).unwrap();
        }));
        sink.play().unwrap();

        // Consume real decoded WAV frames until the worker has received EOF
        // and drained the old queue, then park it immediately before commit.
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            if ready_rx.try_recv().is_ok() {
                break;
            }
            assert!(Instant::now() < deadline, "worker never reached drained EOF");
            m94_consume_virtual_audio(&sink);
            thread::sleep(Duration::from_millis(1));
        }
        assert_eq!(sink.snapshot().queued_frames, 0);

        // This is a real seek against the already-probed decoder, not a
        // synthetic status/generation edit. The old EOF must not end replay.
        sink.seek_ms(0).unwrap();
        sink.play().unwrap();
        resume_tx.send(()).unwrap();

        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            let snapshot = sink.snapshot();
            assert_ne!(snapshot.status, NativeSinkStatus::Ended, "old EOF ended the new seek");
            assert_ne!(snapshot.status, NativeSinkStatus::Error, "{:?}", snapshot.last_error);
            if snapshot.queued_frames > 0 {
                assert_eq!(snapshot.status, NativeSinkStatus::Playing);
                assert!(snapshot.is_virtual);
                break;
            }
            assert!(Instant::now() < deadline, "new seek never decoded replay audio");
            thread::sleep(Duration::from_millis(1));
        }
    }

    #[test]
    fn m94_eof_without_seek_still_ends_after_drain() {
        use std::time::Instant;

        let sink = m94_virtual_wav_sink("m94-eof-normal");
        assert_eq!(sink.snapshot().consumed_frames, 0);
        sink.play().unwrap();
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            let snapshot = sink.snapshot();
            if snapshot.status == NativeSinkStatus::Ended {
                assert_eq!(snapshot.queued_frames, 0);
                assert!(snapshot.consumed_frames > 0);
                assert!(snapshot.is_virtual);
                break;
            }
            assert_ne!(snapshot.status, NativeSinkStatus::Error, "{:?}", snapshot.last_error);
            assert!(Instant::now() < deadline, "normal EOF never reached Ended");
            m94_consume_virtual_audio(&sink);
            thread::sleep(Duration::from_millis(1));
        }
    }

    #[test]
    fn sink_error_status_keeps_the_decoder_message() {
        // Not a container at all, with a known total length so the probe is
        // allowed to fail loudly instead of asking for more data.
        let garbage = vec![0x5Au8; 512];
        let cache = Arc::new(Mutex::new(StreamCache::new(
            "test-sink-error",
            1024 * 1024,
            None,
        )));
        {
            let mut c = cache.lock().unwrap();
            c.set_total_length(garbage.len() as u64);
            c.write_chunk(0, &garbage).unwrap();
        }

        let sink = NativeAudioSink::new("test-sink-error", cache, None, None, None, true);
        sink.play().unwrap();

        let mut snapshot = sink.snapshot();
        for _ in 0..200 {
            if snapshot.status == NativeSinkStatus::Error {
                break;
            }
            thread::sleep(Duration::from_millis(5));
            snapshot = sink.snapshot();
        }

        assert_eq!(
            snapshot.status,
            NativeSinkStatus::Error,
            "a failed probe must surface as Error, not as Ended"
        );
        let message = snapshot
            .last_error
            .as_deref()
            .expect("the failure reason must survive into the snapshot");
        assert!(
            !message.is_empty(),
            "the failure reason must not be an empty string"
        );

        // Starting over clears the stale reason.
        sink.stop().unwrap();
        let after_stop = sink.snapshot();
        assert_eq!(after_stop.status, NativeSinkStatus::Idle);
        assert!(after_stop.last_error.is_none());
    }

    /// A worker that can never decode anything used to retry forever, so a
    /// snapshot taken later showed whatever the most recent attempt said and
    /// the thread was still burning CPU. Once the failure run hits the
    /// threshold the worker exits: the proof is that a subsequent `play()` is
    /// no longer overwritten by a retry that sets `Error` again.
    #[test]
    fn repeated_decode_failures_stop_the_worker() {
        let cache = Arc::new(Mutex::new(StreamCache::new(
            "test-decode-failure-stop",
            1024 * 1024,
            None,
        )));
        {
            let mut c = cache.lock().unwrap();
            // Not a container the decoder can probe, so every attempt fails.
            c.set_total_length(64);
            c.write_chunk(0, &[0xAAu8; 64]).unwrap();
        }

        let sink = NativeAudioSink::new(
            "test-decode-failure-stop",
            cache,
            Some("wav".to_string()),
            Some("audio/wav".to_string()),
            None,
            true,
        );

        // A failed attempt parks the worker again, so one `play()` buys exactly
        // one attempt: the run needs the full threshold to reach the cap.
        for attempt in 1..=MAX_CONSECUTIVE_DECODE_ERRORS {
            sink.play().expect("play must start an attempt");
            let mut observed_error = false;
            for _ in 0..300 {
                if sink.snapshot().status == NativeSinkStatus::Error {
                    observed_error = true;
                    break;
                }
                thread::sleep(Duration::from_millis(5));
            }
            assert!(
                observed_error,
                "attempt {attempt} must report the decode failure"
            );
        }

        let after_cap = sink.snapshot();
        assert_eq!(after_cap.status, NativeSinkStatus::Error);
        let message = after_cap
            .last_error
            .expect("the final failure reason must be kept");
        assert!(!message.is_empty(), "the kept reason must not be empty");

        // The worker is gone, so nothing rewrites the status any more.
        sink.play().expect("play after the cap must still be accepted");
        thread::sleep(Duration::from_millis(200));
        assert_eq!(
            sink.snapshot().status,
            NativeSinkStatus::Playing,
            "the worker must stop retrying once the failure run hits the threshold"
        );
    }

    /// A seek moves the caller to different audio, so the reason the previous
    /// position failed must not survive it. `play` and `stop` already clear the
    /// field; this is the seek path.
    #[test]
    fn successful_seek_clears_the_previous_failure_reason() {
        let wav_data = build_wav_bytes(800);
        let cache = Arc::new(Mutex::new(StreamCache::new(
            "test-seek-clears-error",
            1024 * 1024,
            None,
        )));
        {
            let mut c = cache.lock().unwrap();
            c.set_total_length(wav_data.len() as u64);
            c.write_chunk(0, &wav_data).unwrap();
        }

        let sink = NativeAudioSink::new(
            "test-seek-clears-error",
            cache,
            Some("wav".to_string()),
            None,
            None,
            true,
        );
        sink.play().unwrap();

        // The worker only accepts a seek once it has probed the container.
        let mut attempts = 0;
        loop {
            match sink.seek_ms(0) {
                Ok(()) => break,
                Err(error) => {
                    attempts += 1;
                    assert!(attempts < 100, "seek never became available: {error}");
                    thread::sleep(Duration::from_millis(5));
                }
            }
        }

        {
            let (lock, _) = &*sink.state;
            let mut state = lock.lock().unwrap();
            state.last_error = Some("stale failure from the previous position".to_string());
        }
        assert!(sink.snapshot().last_error.is_some());

        sink.seek_ms(0).unwrap();
        assert!(
            sink.snapshot().last_error.is_none(),
            "a successful seek must clear the reason a previous attempt failed"
        );
    }
}
