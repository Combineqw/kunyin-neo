//! Native Audio Sink & Stream Pump: Symphonia Decoder -> Resampler -> Native DSP -> WASAPI/PCM Queue.
//!
//! Connects native stream caching, format decoding, multi-band DSP audio effects,
//! and the Windows audio endpoint into an end-to-end native playback pipeline.

use std::collections::VecDeque;
use std::sync::{
    atomic::{AtomicBool, AtomicU64, Ordering},
    Arc, Condvar, Mutex,
};
use std::thread::{self, JoinHandle};
use std::time::Duration;

use serde::{Deserialize, Serialize};

use std::path::PathBuf;

use aurora_mix::{MixMode, MixOptions, TrackMixMeta, TransitionLogEntry};

use crate::mixer::engine::{MixEngine, MixerTransitionSnapshot, PendingArm};
use crate::mixer::trim::{padding_trim_for_file, PaddingTrim};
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
    /// Which queued track is currently audible (None until the first gapless hand-off).
    pub audible_track_id: Option<usize>,
    /// True while a successor track is armed for a gapless hand-off.
    pub next_armed: bool,
    /// In-flight (or settling) AutoMix transition, when the dual-deck engine is active.
    #[serde(default)]
    pub transition: Option<MixerTransitionSnapshot>,
    /// Deepest sample peak the limiter let through since the current track started (dBFS).
    #[serde(default)]
    pub limited_peak_db: Option<f32>,
    /// Completed transitions since the sink was created.
    #[serde(default)]
    pub transitions_completed: u64,
    /// Cancelled transitions since the sink was created.
    #[serde(default)]
    pub transitions_cancelled: u64,
    /// Dual-deck AutoMix engine active (mode != Off).
    #[serde(default)]
    pub mix_active: bool,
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
                *device_name = target_device.unwrap_or("virtual-aurora-sink").to_string();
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

    pub fn queue(&self) -> SharedPcmQueue {
        match self {
            Self::Hardware(c) => c.queue(),
            Self::Virtual { queue, .. } => queue.clone(),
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
    /// Consumed endpoint frames accounted for before `position_frames` began.
    consumed_base_frames: u64,
    source_format: Option<PcmFormat>,
    duration_frames: Option<u64>,
    last_error: Option<String>,
    audible_track_id: Option<usize>,
    pending_boundaries: VecDeque<PendingBoundary>,
}

#[derive(Debug, Clone)]
struct PendingBoundary {
    track_id: usize,
    boundary_output_frame: u64,
    duration_frames: Option<u64>,
}

/// Optional metadata supplied with an armed successor (from the host item).
#[derive(Debug, Clone, Default, serde::Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct TrackMetaInput {
    title: Option<String>,
    artist: Option<String>,
    album: Option<String>,
    album_artist: Option<String>,
    track_no: Option<u32>,
    duration_ms: Option<u64>,
    replay_gain: Option<ReplayGainInput>,
    a_path: Option<String>,
    b_path: Option<String>,
    a_title: Option<String>,
    a_album: Option<String>,
    a_album_artist: Option<String>,
    a_track_no: Option<u32>,
    a_duration_ms: Option<u64>,
    a_replay_gain: Option<ReplayGainInput>,
    container_hint: Option<String>,
    mime_hint: Option<String>,
}

#[derive(Debug, Clone, Default, serde::Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct ReplayGainInput {
    track_db: Option<f64>,
    album_db: Option<f64>,
    track_peak: Option<f64>,
    album_peak: Option<f64>,
}

impl From<ReplayGainInput> for aurora_mix::ReplayGainTag {
    fn from(value: ReplayGainInput) -> Self {
        Self {
            track_db: value.track_db,
            album_db: value.album_db,
            track_peak: value.track_peak,
            album_peak: value.album_peak,
        }
    }
}

/// Successor track armed for a gapless hand-off at the current track's EOF.
struct PendingNextTrack {
    decoder: StreamDecoder,
    track_id: usize,
    /// Cache kept alongside the probed decoder so the AutoMix engine can arm
    /// the successor without re-probing (set by arm_next_track paths only).
    #[allow(dead_code)]
    cache: Option<Arc<Mutex<StreamCache>>>,
}

/// Test hook invoked right before the worker commits the EOF status.
#[cfg(test)]
type BeforeEofCommit = Arc<Mutex<Option<Box<dyn FnOnce() + Send>>>>;

/// End-to-end native streaming audio sink:
/// StreamCache -> StreamDecoder -> Resampler -> NativeDspPipeline -> Output Endpoint.
pub struct NativeAudioSink {
    sink_id: String,
    cache: Arc<Mutex<StreamCache>>,
    decoder: Arc<Mutex<StreamDecoder>>,
    dsp: Arc<Mutex<NativeDspPipeline>>,
    endpoint: Arc<Mutex<AudioOutputEndpoint>>,
    state: Arc<(Mutex<SinkInternalState>, Condvar)>,
    pending_next: Arc<Mutex<Option<PendingNextTrack>>>,
    stop: Arc<AtomicBool>,
    underflow_count: Arc<AtomicU64>,
    /// Bumped by every seek. The worker samples it before decoding and drops
    /// any chunk whose sample is stale, so samples decoded from the old
    /// position can never be appended to the queue a seek just flushed.
    seek_generation: Arc<AtomicU64>,
    #[cfg(test)]
    before_eof_commit: BeforeEofCommit,
    worker: Option<JoinHandle<()>>,
    /// Dual-deck gapless/AutoMix engine. `Some` while the mix mode is not Off;
    /// the legacy single-decoder worker above then only waits (it is superseded
    /// by the mix thread started in `spawn_worker`).
    mix: Arc<Mutex<Option<MixEngine>>>,
    mix_options: Arc<Mutex<MixOptions>>,
    /// Hints used to re-open deck A (probe the stream cache) when the mix engine starts.
    mix_container_hint: Option<String>,
    mix_mime_hint: Option<String>,
    /// Thread pumping the dual-deck engine into the endpoint queue (when mode != Off).
    mix_driver: Option<JoinHandle<()>>,
    /// Shared with the legacy decode worker: true while the dual-deck engine
    /// owns the output queue so the legacy worker stays parked.
    mix_active_flag: Arc<AtomicBool>,
}

/// True when a seek landed after `sampled` was read.
///
/// Single source of truth for the check the decode worker performs; keeping it
/// a free function lets the tests exercise the exact predicate the worker uses
/// instead of a copy of it.
fn seek_invalidated(seek_generation: &AtomicU64, sampled: u64) -> bool {
    seek_generation.load(Ordering::Acquire) != sampled
}

/// Swap the worker to the armed successor at EOF, recording the audible
/// boundary. Returns true when the hand-off happened and the worker should keep
/// decoding into the same queue; false means the caller follows the normal
/// drain-then-Ended path.
fn try_gapless_handoff(
    pending_next: &Arc<Mutex<Option<PendingNextTrack>>>,
    state: &Arc<(Mutex<SinkInternalState>, Condvar)>,
    decoder: &Arc<Mutex<StreamDecoder>>,
    endpoint: &Arc<Mutex<AudioOutputEndpoint>>,
    seek_generation: &AtomicU64,
    generation: u64,
) -> bool {
    if seek_invalidated(seek_generation, generation) {
        return false;
    }
    let Some(next) = pending_next
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .take()
    else {
        return false;
    };
    let current_format = {
        let guard = state.0.lock().unwrap_or_else(|p| p.into_inner());
        guard.source_format
    };
    let next_format = next.decoder.info().map(|info| info.format);
    if next_format.is_none() || next_format != current_format {
        return false;
    }
    let (consumed, queued) = {
        let ep = endpoint.lock().unwrap_or_else(|p| p.into_inner());
        (ep.consumed_frames(), ep.queued_frames() as u64)
    };
    let boundary_output_frame = consumed.saturating_add(queued);
    let duration_frames = next.decoder.info().and_then(|i| i.duration_frames);
    {
        let mut guard = state.0.lock().unwrap_or_else(|p| p.into_inner());
        guard.pending_boundaries.push_back(PendingBoundary {
            track_id: next.track_id,
            boundary_output_frame,
            duration_frames,
        });
    }
    let mut dec = decoder.lock().unwrap_or_else(|p| p.into_inner());
    *dec = next.decoder;
    true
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
        let decoder = StreamDecoder::new(
            &sink_id,
            Arc::clone(&cache),
            container_hint.clone(),
            mime_hint.clone(),
        );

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
                consumed_base_frames: 0,
                source_format: None,
                duration_frames: None,
                last_error: None,
                audible_track_id: None,
                pending_boundaries: VecDeque::new(),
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
            pending_next: Arc::new(Mutex::new(None)),
            stop,
            underflow_count,
            seek_generation,
            #[cfg(test)]
            before_eof_commit: Arc::new(Mutex::new(None)),
            worker: None,
            mix: Arc::new(Mutex::new(None)),
            mix_options: Arc::new(Mutex::new(MixOptions::off())),
            mix_container_hint: container_hint,
            mix_mime_hint: mime_hint,
            mix_driver: None,
            mix_active_flag: Arc::new(AtomicBool::new(false)),
        };

        sink.spawn_worker();
        sink.spawn_mix_driver();
        sink
    }

    pub fn sink_id(&self) -> &str {
        &self.sink_id
    }

    pub fn cache(&self) -> Arc<Mutex<StreamCache>> {
        Arc::clone(&self.cache)
    }

    /// Enable/reset the dual-deck AutoMix engine. `options.mode == Off` turns
    /// it back to the legacy single-decoder path (dropping any armed successor).
    pub fn set_mix_options(&self, options: MixOptions) {
        if let Ok(mut guard) = self.mix_options.lock() {
            *guard = options.clone();
        }
        let mut mix = self.mix.lock().unwrap_or_else(|p| p.into_inner());
        if options.mode == MixMode::Off {
            if let Some(engine) = mix.take() {
                drop(engine);
            }
            self.mix_active_flag.store(false, Ordering::Release);
            return;
        }
        if let Some(engine) = mix.as_mut() {
            engine.update_options(options);
            return;
        }
        // Lazily activate the dual-deck engine on the sink's stream cache.
        let (format, queue) = {
            let endpoint = self
                .endpoint
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            (endpoint.format(), endpoint.queue())
        };
        let mut engine = MixEngine::new(format, queue, options);
        let opened = engine.open_stream(
            Arc::clone(&self.cache),
            self.mix_container_hint.clone(),
            self.mix_mime_hint.clone(),
            0,
            PaddingTrim::default(),
            None,
        );
        if opened.is_err() {
            // Leave the legacy path untouched when the stream cannot be probed yet.
            return;
        }
        let status = self
            .state
            .0
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .status;
        if status == NativeSinkStatus::Playing {
            engine.play();
        }
        *mix = Some(engine);
        // The legacy decode worker parks on this flag; give it a moment to observe
        // it, then flush anything it already queued so only engine output plays.
        self.mix_active_flag.store(true, Ordering::Release);
        drop(mix);
        thread::sleep(Duration::from_millis(12));
        if let Ok(endpoint) = self.endpoint.lock() {
            endpoint.clear_queue();
        }
    }

    pub fn mix_options(&self) -> MixOptions {
        self.mix_options
            .lock()
            .map(|guard| guard.clone())
            .unwrap_or_default()
    }

    /// True when the dual-deck engine is currently running (mode != Off).
    pub fn mix_active(&self) -> bool {
        self.mix
            .lock()
            .map(|guard| guard.is_some())
            .unwrap_or(false)
    }

    /// Arm a successor with metadata for the AutoMix engine. Falls back to the
    /// legacy FLAC-only hand-off when the mix engine is not running (mode Off).
    pub fn arm_next_track(
        &self,
        cache: Arc<Mutex<StreamCache>>,
        track_id: usize,
        meta_json: Option<&str>,
    ) -> Result<(), String> {
        let options = self.mix_options();
        if options.mode == MixMode::Off {
            return self.queue_next(cache, track_id);
        }
        let input: TrackMetaInput = meta_json
            .and_then(|json| serde_json::from_str(json).ok())
            .unwrap_or_default();
        // Probe the successor (any codec Symphonia decodes) to learn its format.
        let mut probe = StreamDecoder::new(
            format!("{}#next-{track_id}", self.sink_id),
            Arc::clone(&cache),
            input.container_hint.clone(),
            input.mime_hint.clone(),
        );
        let probed = probe
            .try_probe()
            .map_err(|error| format!("无法探测下一首曲目：{error}"))?;
        let Some(info) = probed else {
            return Err("下一首尚未缓冲完成".to_string());
        };
        let fmt = info.format;
        let duration_source = info.duration_frames;
        drop(probe);
        let padding = input
            .b_path
            .as_deref()
            .map(|path| padding_trim_for_file(std::path::Path::new(path)))
            .unwrap_or_default();
        let mut mix = self.mix.lock().unwrap_or_else(|p| p.into_inner());
        let Some(engine) = mix.as_mut() else {
            // Engine not running: fall back to the legacy path.
            drop(mix);
            return self.queue_next(cache, track_id);
        };
        let output_rate = engine.output_format.sample_rate as u128;
        let duration_out = duration_source
            .map(|frames| (frames as u128 * output_rate / fmt.sample_rate.max(1) as u128) as u64);
        engine.arm(PendingArm {
            track_id,
            a_meta: TrackMixMeta {
                title: input.a_title.clone(),
                artist: None,
                album: input.a_album.clone(),
                album_artist: input.a_album_artist.clone(),
                track_no: input.a_track_no,
                duration_ms: input.a_duration_ms,
                replay_gain: input.a_replay_gain.clone().map(Into::into),
            },
            b_meta: TrackMixMeta {
                title: input.title.clone(),
                artist: input.artist.clone(),
                album: input.album.clone(),
                album_artist: input.album_artist.clone(),
                track_no: input.track_no,
                duration_ms: input.duration_ms,
                replay_gain: input.replay_gain.clone().map(Into::into),
            },
            cache,
            container_hint: input.container_hint.clone(),
            mime_hint: input.mime_hint.clone(),
            source_format: fmt,
            duration_out,
            padding,
            a_path: input.a_path.clone().map(PathBuf::from),
            b_path: input.b_path.clone().map(PathBuf::from),
            outgoing_duration_ms: input.a_duration_ms,
        });
        Ok(())
    }

    /// Update mix knobs (max transition, tempo, loudness) without a reset.
    pub fn update_mix_options(&self, options: MixOptions) {
        if let Ok(mut guard) = self.mix_options.lock() {
            *guard = options.clone();
        }
        let mut mix = self.mix.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(engine) = mix.as_mut() {
            engine.update_options(options);
        }
    }

    /// Cancel the armed successor / in-flight transition only (deck A keeps playing).
    pub fn cancel_mix_transition(&self) -> bool {
        if let Ok(mut pending) = self.pending_next.lock() {
            *pending = None;
        }
        let mut mix = self.mix.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(engine) = mix.as_mut() {
            engine.cancel_transition("cancelled");
        }
        true
    }

    /// Structured transition decision log (JSON array).
    pub fn transition_logs_json(&self) -> String {
        let logs: Vec<TransitionLogEntry> = {
            let mix = self.mix.lock().unwrap_or_else(|p| p.into_inner());
            mix.as_ref()
                .map(|engine| engine.logs.clone())
                .unwrap_or_default()
        };
        serde_json::to_string(&logs).unwrap_or_else(|_| "[]".to_string())
    }

    /// Arm a successor track for gapless hand-off at the current track's EOF.
    /// With the dual-deck engine running (mode != Off) the successor can be any
    /// codec Symphonia decodes (resampled to the output format); in Off mode the
    /// legacy lossless-FLAC/same-format rule applies.
    pub fn queue_next(
        &self,
        cache: Arc<Mutex<StreamCache>>,
        track_id: usize,
    ) -> Result<(), String> {
        let mut mix = self.mix.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(engine) = mix.as_mut() {
            let mut probe = StreamDecoder::new(
                format!("{}#next-{track_id}", self.sink_id),
                Arc::clone(&cache),
                None,
                None,
            );
            let probed = probe
                .try_probe()
                .map_err(|error| format!("无法探测下一首曲目：{error}"))?;
            let Some(info) = probed else {
                return Err("下一首尚未缓冲完成".to_string());
            };
            let fmt = info.format;
            let duration_source = info.duration_frames;
            drop(probe);
            let output_rate = engine.output_format.sample_rate as u128;
            let duration_out = duration_source.map(|frames| {
                (frames as u128 * output_rate / fmt.sample_rate.max(1) as u128) as u64
            });
            engine.arm(PendingArm {
                track_id,
                a_meta: TrackMixMeta::default(),
                b_meta: TrackMixMeta::default(),
                cache,
                container_hint: None,
                mime_hint: None,
                source_format: fmt,
                duration_out,
                padding: PaddingTrim::default(),
                a_path: None,
                b_path: None,
                outgoing_duration_ms: None,
            });
            return Ok(());
        }
        drop(mix);
        let current_format = {
            let guard = self
                .decoder
                .lock()
                .map_err(|_| "decoder lock poisoned".to_string())?;
            guard.info().map(|info| info.format)
        };
        let mut decoder = StreamDecoder::new(
            format!("{}#next-{track_id}", self.sink_id),
            cache,
            Some("flac".to_string()),
            Some("audio/flac".to_string()),
        );
        let probed = decoder
            .try_probe()
            .map_err(|error| format!("无法探测下一首 FLAC：{error}"))?;
        if !decoder.is_lossless_flac() {
            return Err("无缝接曲仅支持 FLAC 曲目".to_string());
        }
        let Some(info) = probed else {
            return Err("下一首 FLAC 尚未缓冲完成".to_string());
        };
        if let Some(current) = current_format {
            if info.format != current {
                return Err("下一首与当前曲目的声道/采样率不一致，无法无缝接曲".to_string());
            }
        }
        let mut pending = self
            .pending_next
            .lock()
            .map_err(|_| "pending next lock poisoned".to_string())?;
        *pending = Some(PendingNextTrack {
            decoder,
            track_id,
            cache: None,
        });
        Ok(())
    }

    /// Drop any armed successor without touching the playing track.
    pub fn clear_queue_next(&self) {
        if let Ok(mut pending) = self.pending_next.lock() {
            *pending = None;
        }
        let mut mix = self.mix.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(engine) = mix.as_mut() {
            engine.cancel_transition("cancelled");
        }
    }

    /// Consume up to `frames` from a virtual endpoint's queue, mimicking a
    /// device callback. Used by N-API diagnostics and tests; hardware
    /// endpoints are driven by CPAL and are left untouched.
    pub fn drain_virtual_frames(&self, frames: usize) -> usize {
        let endpoint = self
            .endpoint
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        match &*endpoint {
            AudioOutputEndpoint::Virtual { queue, .. } => {
                let channels = queue.format().frame_samples().max(1);
                let mut consumed = 0;
                while consumed < frames {
                    let take = (frames - consumed).min(4096);
                    let mut chunk = vec![0.0f32; take * channels];
                    let popped = queue.pop_interleaved(&mut chunk);
                    consumed += popped;
                    if popped == 0 {
                        break;
                    }
                }
                consumed
            }
            AudioOutputEndpoint::Hardware(_) => 0,
        }
    }

    pub fn play(&self) -> Result<(), String> {
        {
            let mut endpoint = self
                .endpoint
                .lock()
                .map_err(|_| "endpoint lock poisoned".to_string())?;
            endpoint.start()?;
        }
        if self.mix_control_play() {
            return Ok(());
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
            if state.status == NativeSinkStatus::Playing
                || state.status == NativeSinkStatus::Buffering
            {
                state.status = NativeSinkStatus::Paused;
            }
        }
        self.mix_control_pause();
        wake.notify_all();
        Ok(())
    }

    pub fn stop(&self) -> Result<(), String> {
        self.clear_queue_next();
        self.mix_control_stop();
        {
            let mut endpoint = self
                .endpoint
                .lock()
                .map_err(|_| "endpoint lock poisoned".to_string())?;
            endpoint.stop()?;
        }
        {
            let mut dsp = self
                .dsp
                .lock()
                .map_err(|_| "dsp lock poisoned".to_string())?;
            dsp.reset();
        }
        let (lock, wake) = &*self.state;
        {
            let mut state = lock.lock().map_err(|_| "state lock poisoned".to_string())?;
            state.status = NativeSinkStatus::Idle;
            state.position_frames = 0;
            state.consumed_base_frames = 0;
            state.pending_boundaries.clear();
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
        // Any armed successor was positioned against the old playback state;
        // the caller re-arms after seeking.
        self.clear_queue_next();
        if self.mix_active() {
            return self.seek_mix_and_reset(target_ms);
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
            let mut dsp = self
                .dsp
                .lock()
                .map_err(|_| "dsp lock poisoned".to_string())?;
            dsp.reset();
        }
        // Update position
        let (lock, wake) = &*self.state;
        {
            let mut state = lock.lock().map_err(|_| "state lock poisoned".to_string())?;
            let sample_rate = state.source_format.map(|f| f.sample_rate).unwrap_or(48000) as u64;
            state.position_frames = (target_ms * sample_rate) / 1000;
            state.consumed_base_frames = 0;
            state.pending_boundaries.clear();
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
        if let Ok(mut mix) = self.mix.lock() {
            if let Some(engine) = mix.as_mut() {
                engine.set_volume(volume, muted);
                let mut cfg = engine.dsp_snapshot().config;
                cfg.volume = volume;
                cfg.muted = muted;
                engine.configure_dsp(cfg);
            }
        }
    }

    pub fn configure_dsp(&self, config: DspPipelineConfig) {
        if let Ok(mut dsp) = self.dsp.lock() {
            dsp.configure(config.clone());
        }
        if let Ok(mut mix) = self.mix.lock() {
            if let Some(engine) = mix.as_mut() {
                engine.configure_dsp(config);
            }
        }
    }

    pub fn switch_device(
        &self,
        target_device: Option<&str>,
        exclusive: bool,
    ) -> Result<(), String> {
        let mut endpoint = self
            .endpoint
            .lock()
            .map_err(|_| "endpoint lock poisoned".to_string())?;
        endpoint.switch_device(target_device, exclusive)?;
        let output_format = endpoint.format();
        let queue = endpoint.queue();
        drop(endpoint);
        if let Ok(mut dsp) = self.dsp.lock() {
            dsp.set_format(output_format);
        }
        if let Ok(mut mix) = self.mix.lock() {
            if let Some(engine) = mix.as_mut() {
                engine.retarget_output(output_format, queue);
            }
        }
        Ok(())
    }

    pub fn snapshot(&self) -> NativeSinkSnapshot {
        if let Some(snapshot) = self.mix_snapshot() {
            return snapshot;
        }
        let (lock, _) = &*self.state;
        let mut state = lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner());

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

        // Commit queued gapless boundaries only after the endpoint consumed
        // everything queued before each swap, so position/duration/track id
        // switch at the exact moment the successor becomes audible.
        while let Some(front) = state.pending_boundaries.front().cloned() {
            if consumed_frames < front.boundary_output_frame {
                break;
            }
            state.pending_boundaries.pop_front();
            state.audible_track_id = Some(front.track_id);
            state.position_frames = 0;
            state.consumed_base_frames = front.boundary_output_frame;
            state.duration_frames = front.duration_frames;
        }

        let source_rate = state
            .source_format
            .map(|f| f.sample_rate)
            .unwrap_or(output_format.sample_rate);
        let consumed_source = (consumed_frames.saturating_sub(state.consumed_base_frames) as u128)
            .saturating_mul(u128::from(source_rate))
            .saturating_div(u128::from(output_format.sample_rate.max(1)))
            as u64;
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

        let dsp_snap =
            self.dsp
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
            audible_track_id: state.audible_track_id,
            next_armed: self
                .pending_next
                .lock()
                .map(|pending| pending.is_some())
                .unwrap_or(false),
            transition: None,
            limited_peak_db: None,
            transitions_completed: 0,
            transitions_cancelled: 0,
            mix_active: false,
            last_error: state.last_error.clone(),
        }
    }

    /// Snapshot produced by the dual-deck engine while it is active.
    fn mix_snapshot(&self) -> Option<NativeSinkSnapshot> {
        let mix = self.mix.lock().ok()?;
        let engine = mix.as_ref()?;
        let endpoint = self
            .endpoint
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let muted_guard = engine;
        let status = match muted_guard.phase_name() {
            "idle" => NativeSinkStatus::Idle,
            "paused" => NativeSinkStatus::Paused,
            "playing" => NativeSinkStatus::Playing,
            "ended" => NativeSinkStatus::Ended,
            _ => NativeSinkStatus::Error,
        };
        let limiter = muted_guard.limiter_snapshot();
        let limited_peak_db = if limiter.observed_peak > 0.0 {
            Some(20.0 * limiter.observed_peak.log10())
        } else {
            None
        };
        Some(NativeSinkSnapshot {
            sink_id: self.sink_id.clone(),
            status,
            position_ms: muted_guard.position_ms(),
            duration_ms: muted_guard.duration_ms(),
            source_format: muted_guard.source_format(),
            output_format: endpoint.format(),
            queued_frames: endpoint.queued_frames(),
            consumed_frames: endpoint.consumed_frames(),
            dropped_frames: endpoint.dropped_frames(),
            device_name: endpoint.device_name(),
            dsp: muted_guard.dsp_snapshot(),
            underflow_count: self.underflow_count.load(Ordering::Relaxed),
            is_virtual: endpoint.is_virtual(),
            is_exclusive: endpoint.is_exclusive(),
            audible_track_id: muted_guard.audible_track_id(),
            next_armed: muted_guard.is_armed(),
            transition: muted_guard.transition_snapshot(),
            limited_peak_db,
            transitions_completed: muted_guard.transitions_completed,
            transitions_cancelled: muted_guard.transitions_cancelled,
            mix_active: true,
            last_error: muted_guard.error_message().map(str::to_string),
        })
    }

    /// Forward play to the mix engine; returns true when the engine is active.
    fn mix_control_play(&self) -> bool {
        let Ok(mut mix) = self.mix.lock() else {
            return false;
        };
        let Some(engine) = mix.as_mut() else {
            return false;
        };
        engine.play();
        true
    }

    fn mix_control_pause(&self) {
        if let Ok(mut mix) = self.mix.lock() {
            if let Some(engine) = mix.as_mut() {
                engine.pause();
            }
        }
    }

    fn mix_control_stop(&self) {
        if let Ok(mut mix) = self.mix.lock() {
            if let Some(engine) = mix.as_mut() {
                engine.stop();
            }
        }
    }

    /// Seek while the dual-deck engine is active: flush the queue, restart deck A
    /// at the target, drop any armed successor / in-flight transition.
    fn seek_mix_and_reset(&self, target_ms: u64) -> Result<(), String> {
        {
            let endpoint = self
                .endpoint
                .lock()
                .map_err(|_| "endpoint lock poisoned".to_string())?;
            endpoint.clear_queue();
        }
        let mut mix = self.mix.lock().unwrap_or_else(|p| p.into_inner());
        let result = match mix.as_mut() {
            Some(engine) => engine.seek_restart(target_ms).map(|_| ()),
            None => Ok(()),
        };
        drop(mix);
        if let Ok(mut dsp) = self.dsp.lock() {
            dsp.reset();
        }
        let (lock, wake) = &*self.state;
        {
            let mut state = lock.lock().map_err(|_| "state lock poisoned".to_string())?;
            let sample_rate = state.source_format.map(|f| f.sample_rate).unwrap_or(48000) as u64;
            state.position_frames = (target_ms * sample_rate) / 1000;
            state.consumed_base_frames = 0;
            state.pending_boundaries.clear();
            state.last_error = None;
            if state.status == NativeSinkStatus::Ended {
                state.status = NativeSinkStatus::Paused;
            }
        }
        wake.notify_all();
        result
    }

    /// Mix driver thread: pumps the dual-deck engine into the endpoint queue and
    /// mirrors its state into `SinkInternalState` (status/last_error) for the
    /// legacy waiters. Parked while the mix engine is not active.
    fn spawn_mix_driver(&mut self) {
        let mix = Arc::clone(&self.mix);
        let stop = Arc::clone(&self.stop);
        let state = Arc::clone(&self.state);
        let endpoint = Arc::clone(&self.endpoint);
        self.mix_driver = Some(thread::spawn(move || {
            while !stop.load(Ordering::Acquire) {
                let mut did_work = false;
                {
                    let mut guard = mix.lock().unwrap_or_else(|p| p.into_inner());
                    if let Some(engine) = guard.as_mut() {
                        engine.refresh_audible();
                        engine.tick_successor();
                        let pushed = engine.pump(4096);
                        did_work = pushed > 0;
                        // Mirror the phase into the shared sink state so legacy
                        // observers (audio_sink_in_use, status readers) see it.
                        let (lock, wake) = &*state;
                        let mut sink_state = lock.lock().unwrap_or_else(|p| p.into_inner());
                        let next = match engine.phase_name() {
                            "idle" => NativeSinkStatus::Idle,
                            "paused" => NativeSinkStatus::Paused,
                            "playing" => NativeSinkStatus::Playing,
                            "ended" => NativeSinkStatus::Ended,
                            _ => NativeSinkStatus::Error,
                        };
                        if sink_state.status != next
                            && !(sink_state.status == NativeSinkStatus::Buffering
                                && next == NativeSinkStatus::Playing)
                        {
                            sink_state.status = next;
                            wake.notify_all();
                        }
                        if let Some(err) = engine.error_message() {
                            if sink_state.last_error.as_deref() != Some(err) {
                                sink_state.last_error = Some(err.to_string());
                            }
                        }
                    }
                }
                if !did_work {
                    thread::sleep(Duration::from_millis(2));
                }
                let _ = &endpoint;
            }
        }));
    }

    fn spawn_worker(&mut self) {
        let state = Arc::clone(&self.state);
        let stop = Arc::clone(&self.stop);
        let decoder_arc = Arc::clone(&self.decoder);
        let dsp_arc = Arc::clone(&self.dsp);
        let endpoint_arc = Arc::clone(&self.endpoint);
        let underflow_count = Arc::clone(&self.underflow_count);
        let seek_generation = Arc::clone(&self.seek_generation);
        let pending_next_arc = Arc::clone(&self.pending_next);
        let mix_active_flag = Arc::clone(&self.mix_active_flag);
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
                if mix_active_flag.load(Ordering::Acquire) {
                    thread::sleep(Duration::from_millis(5));
                    continue;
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

                // Step decode; read duration under the same lock (lock order decoder -> state).
                let (decode_step, decoded_duration_frames) = {
                    let mut dec = decoder_arc.lock().unwrap_or_else(|p| p.into_inner());
                    let step = dec.decode_next_chunk();
                    let duration_frames = dec.info().and_then(|info| info.duration_frames);
                    (step, duration_frames)
                };

                match decode_step {
                    Ok(StreamDecodeOutput::Chunk(chunk)) => {
                        consecutive_decode_errors = 0; // real progress ends the failure run
                        if seek_invalidated(&seek_generation, generation) {
                            // A seek flushed the queue after this chunk was
                            // decoded. Drop it: pushing it would re-introduce
                            // pre-seek audio and feed the reset DSP with stale
                            // samples.
                            continue;
                        }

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
                        // An armed successor continues into the same queue
                        // without waiting for the tail to drain.
                        if try_gapless_handoff(
                            &pending_next_arc,
                            &state,
                            &decoder_arc,
                            &endpoint_arc,
                            &seek_generation,
                            generation,
                        ) {
                            continue;
                        }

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
                        consecutive_decode_errors = consecutive_decode_errors.saturating_add(1);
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
        if let Some(driver) = self.mix_driver.take() {
            let _ = driver.join();
        }
        // Drop the engine (joins its deck threads) after the driver stopped pumping.
        if let Ok(mut mix) = self.mix.lock() {
            *mix = None;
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
        let cache = Arc::new(Mutex::new(StreamCache::new(
            "test-sink-cache",
            1024 * 1024,
            None,
        )));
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
            assert!(
                Instant::now() < deadline,
                "worker never reached drained EOF"
            );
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
            assert_ne!(
                snapshot.status,
                NativeSinkStatus::Ended,
                "old EOF ended the new seek"
            );
            assert_ne!(
                snapshot.status,
                NativeSinkStatus::Error,
                "{:?}",
                snapshot.last_error
            );
            if snapshot.queued_frames > 0 {
                assert_eq!(snapshot.status, NativeSinkStatus::Playing);
                assert!(snapshot.is_virtual);
                break;
            }
            assert!(
                Instant::now() < deadline,
                "new seek never decoded replay audio"
            );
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
            assert_ne!(
                snapshot.status,
                NativeSinkStatus::Error,
                "{:?}",
                snapshot.last_error
            );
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
        sink.play()
            .expect("play after the cap must still be accepted");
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

    fn gapless_fixture_cache(id: &str, name: &str) -> Arc<Mutex<StreamCache>> {
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("tests")
            .join("fixtures")
            .join(name);
        let bytes = std::fs::read(&path).unwrap_or_else(|e| panic!("read {}: {e}", path.display()));
        let cache = Arc::new(Mutex::new(StreamCache::new(id, 1024 * 1024, None)));
        {
            let mut c = cache.lock().unwrap();
            c.set_total_length(bytes.len() as u64);
            c.write_chunk(0, &bytes).unwrap();
        }
        cache
    }

    fn drain_virtual_queue(sink: &NativeAudioSink) {
        let endpoint = sink.endpoint.lock().unwrap();
        match &*endpoint {
            AudioOutputEndpoint::Virtual { queue, .. } => {
                // Bounded per call (like a device callback): draining until the queue is
                // empty lets a fast worker behind the drain outpace the snapshot check.
                let mut buf = vec![0.0f32; 8192];
                let mut remaining = queue.queued_frames().min(2048);
                while remaining > 0 {
                    let frames = queue.pop_interleaved(&mut buf[..remaining * 2]);
                    if frames == 0 {
                        break;
                    }
                    remaining -= frames;
                }
            }
            AudioOutputEndpoint::Hardware(_) => panic!("test must not use a real device"),
        }
    }

    #[test]
    fn gapless_sink_hands_off_to_the_armed_successor_at_eof() {
        let first = gapless_fixture_cache("gapless-sink-a", "gapless-a.flac");
        let second = gapless_fixture_cache("gapless-sink-b", "gapless-b.flac");
        let sink = NativeAudioSink::new(
            "gapless-sink",
            first,
            Some("flac".to_string()),
            Some("audio/flac".to_string()),
            None,
            true,
        );
        // Arm the successor before playback starts, like Electron does right
        // after PLAYER_STREAM returns native: true.
        sink.queue_next(second, 1).expect("arm successor FLAC");
        assert!(sink.snapshot().next_armed);
        sink.play().unwrap();

        let deadline = std::time::Instant::now() + Duration::from_secs(10);
        let mut handed_off = false;
        while std::time::Instant::now() < deadline {
            drain_virtual_queue(&sink);
            let snapshot = sink.snapshot();
            if snapshot.audible_track_id == Some(1) {
                assert!(
                    snapshot.duration_ms.is_some(),
                    "successor duration must be published across the boundary"
                );
                assert!(
                    snapshot.position_ms < snapshot.duration_ms.unwrap_or(u64::MAX),
                    "successor position must restart near zero"
                );
                handed_off = true;
                break;
            }
            assert_ne!(
                snapshot.status,
                NativeSinkStatus::Error,
                "{:?}",
                snapshot.last_error
            );
            if snapshot.status == NativeSinkStatus::Ended {
                break;
            }
            thread::sleep(Duration::from_millis(2));
        }
        assert!(handed_off, "armed successor never became audible");

        // Drain to the natural end and confirm the sink settles on Ended.
        let end_deadline = std::time::Instant::now() + Duration::from_secs(10);
        loop {
            drain_virtual_queue(&sink);
            let snapshot = sink.snapshot();
            if snapshot.status == NativeSinkStatus::Ended {
                assert_eq!(snapshot.queued_frames, 0);
                break;
            }
            assert_ne!(
                snapshot.status,
                NativeSinkStatus::Error,
                "{:?}",
                snapshot.last_error
            );
            assert!(
                std::time::Instant::now() < end_deadline,
                "gapless sink never reached Ended"
            );
            thread::sleep(Duration::from_millis(2));
        }
    }

    #[test]
    fn gapless_sink_rejects_a_successor_with_a_different_format() {
        let first = gapless_fixture_cache("gapless-sink-c", "gapless-a.flac");
        let wav = Arc::new(Mutex::new(StreamCache::new(
            "gapless-sink-d",
            1024 * 1024,
            None,
        )));
        {
            let mut c = wav.lock().unwrap();
            let bytes = build_wav_bytes(800);
            c.set_total_length(bytes.len() as u64);
            c.write_chunk(0, &bytes).unwrap();
        }
        let sink = NativeAudioSink::new(
            "gapless-sink-reject",
            first,
            Some("flac".to_string()),
            None,
            None,
            true,
        );
        // A non-FLAC successor is rejected and the sink keeps single-track behavior.
        assert!(sink.queue_next(wav, 2).is_err());
        assert!(!sink.snapshot().next_armed);
    }

    // ───────────────────────── AutoMix acceptance tests (T1–T5) ─────────────────────────
    #[allow(unused_imports)]
    use aurora_mix::MixMode as TnMixMode;

    use std::sync::{Arc, Mutex};
    use std::time::{Duration, Instant};

    fn flac_fixture_bytes(name: &str) -> Vec<u8> {
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("tests")
            .join("fixtures")
            .join(name);
        std::fs::read(&path).unwrap_or_else(|e| panic!("read {}: {e}", path.display()))
    }

    fn small_wav_bytes(
        sample_rate: u32,
        channels: u16,
        seconds: f32,
        freq: f32,
        amplitude: f32,
    ) -> Vec<u8> {
        let frames = (seconds * sample_rate as f32) as usize;
        let data_len = frames * usize::from(channels) * 2;
        let mut bytes = Vec::with_capacity(44 + data_len);
        bytes.extend_from_slice(b"RIFF");
        bytes.extend_from_slice(&((36 + data_len) as u32).to_le_bytes());
        bytes.extend_from_slice(b"WAVEfmt ");
        bytes.extend_from_slice(&16u32.to_le_bytes());
        bytes.extend_from_slice(&1u16.to_le_bytes());
        bytes.extend_from_slice(&channels.to_le_bytes());
        bytes.extend_from_slice(&sample_rate.to_le_bytes());
        bytes.extend_from_slice(&(sample_rate * u32::from(channels) * 2).to_le_bytes());
        bytes.extend_from_slice(&(channels * 2).to_le_bytes());
        bytes.extend_from_slice(&16u16.to_le_bytes());
        bytes.extend_from_slice(b"data");
        bytes.extend_from_slice(&(data_len as u32).to_le_bytes());
        for i in 0..frames {
            let v = amplitude
                * (2.0 * std::f32::consts::PI * freq * i as f32 / sample_rate as f32).sin();
            let s = (v.clamp(-1.0, 1.0) * i16::MAX as f32) as i16;
            for _ in 0..channels {
                bytes.extend_from_slice(&s.to_le_bytes());
            }
        }
        bytes
    }

    fn cache_from_bytes(id: &str, bytes: &[u8]) -> Arc<Mutex<StreamCache>> {
        let cache = Arc::new(Mutex::new(StreamCache::new(id, 16 * 1024 * 1024, None)));
        {
            let mut c = cache.lock().unwrap();
            c.set_total_length(bytes.len() as u64);
            c.write_chunk(0, bytes).unwrap();
        }
        cache
    }

    /// Drain the virtual endpoint queue into `out` (interleaved f32 at the sink's output format).
    fn drain_virtual(sink: &NativeAudioSink, out: &mut Vec<f32>) {
        let endpoint = sink.endpoint.lock().unwrap();
        match &*endpoint {
            AudioOutputEndpoint::Virtual { queue, .. } => {
                let channels = queue.format().frame_samples().max(1);
                let mut buf = vec![0.0f32; 8192 * channels];
                loop {
                    let frames = queue.pop_interleaved(&mut buf);
                    if frames == 0 {
                        break;
                    }
                    out.extend_from_slice(&buf[..frames * channels]);
                }
            }
            AudioOutputEndpoint::Hardware(_) => panic!("test must use the virtual endpoint"),
        }
    }

    fn test_options(mode: MixMode) -> MixOptions {
        MixOptions {
            mode,
            max_transition_ms: 4_000,
            allow_tempo_adjust: true,
            loudness_balance: true,
        }
    }

    /// T1: true gapless — a continuous sine cut in the middle must be reproduced
    /// without any missing/duplicated sample or click at the seam.
    #[test]
    fn t1_true_gapless_seam_has_no_dropped_or_duplicated_samples() {
        // Two same-format FLAC fixtures (gapless-a: 440 Hz, 0.25 s; gapless-b: 660 Hz, 0.25 s).
        let a = cache_from_bytes("t1-a", &flac_fixture_bytes("gapless-a.flac"));
        let b = cache_from_bytes("t1-b", &flac_fixture_bytes("gapless-b.flac"));
        let sink = NativeAudioSink::new("t1-sink", a, Some("flac".into()), None, None, true);
        sink.set_mix_options(test_options(MixMode::GaplessOnly));
        assert!(sink.mix_active());
        sink.play().unwrap();
        // Arm the successor immediately (the "queued right after PLAYER_STREAM" path).
        sink.queue_next(b, 1).expect("arm");
        let mut pcm: Vec<f32> = Vec::new();
        let deadline = Instant::now() + Duration::from_secs(20);
        loop {
            drain_virtual(&sink, &mut pcm);
            let snap = sink.snapshot();
            if snap.status == NativeSinkStatus::Ended {
                break;
            }
            assert_ne!(
                snap.status,
                NativeSinkStatus::Error,
                "{:?}",
                snap.last_error
            );
            assert!(
                Instant::now() < deadline,
                "sink never ended: {}",
                snap.status as u8
            );
            thread::sleep(Duration::from_millis(1));
        }
        drain_virtual(&sink, &mut pcm);
        // Output format is 48 kHz stereo. Each fixture is 0.25 s → 11025 src frames @44100
        // → 12000 output frames (+/- resampler flush edge). Two tracks ≈ 24000 frames.
        let frames = pcm.len() / 2;
        let expected = 24_000usize;
        assert!(
            frames.abs_diff(expected) <= 120,
            "expected about {expected} output frames, got {frames}"
        );
        let snap = sink.snapshot();
        assert_eq!(
            snap.audible_track_id,
            Some(1),
            "track id must have advanced"
        );
        assert!(snap.transitions_completed >= 1);
        // Zero-gap seam: no silent hole between the two tracks. Look at short-window RMS
        // around the nominal seam (frame ~12000): no window may be silent.
        let max_abs = pcm.iter().fold(0.0f32, |m, v| m.max(v.abs()));
        assert!(max_abs > 0.05, "no audio produced");
        let mut silent_runs = 0usize;
        let mut run = 0usize;
        for frame in 0..frames {
            let mag = pcm[frame * 2].abs().max(pcm[frame * 2 + 1].abs());
            if mag < 1e-4 {
                run += 1;
                if run > 16 {
                    silent_runs += 1;
                }
            } else {
                run = 0;
            }
        }
        assert_eq!(silent_runs, 0, "gapless seam contains a silent gap");
        // Click detector: the largest sample-to-sample jump should stay within what a
        // 660 Hz sine at unit amplitude implies (2*pi*660/48000 ≈ 0.0864 per sample).
        let mut max_jump = 0.0f32;
        for frame in 1..frames {
            let d = (pcm[frame * 2] - pcm[(frame - 1) * 2]).abs();
            max_jump = max_jump.max(d);
        }
        assert!(
            max_jump < 0.25,
            "click at seam: max adjacent jump {max_jump}"
        );
        // The log must record a gapless decision with a gapless-only reason.
        let logs = sink.transition_logs_json();
        assert!(logs.contains("\"gapless\""), "logs: {logs}");
        assert!(logs.contains("\"completed\""), "logs: {logs}");
    }

    /// Regression for the coordinate bug CUA found on 192 kHz output devices:
    /// the timeline is counted in OUTPUT frames, so position/duration must be
    /// divided by the OUTPUT rate. A 44.1 kHz clip on a 192 kHz endpoint once
    /// reported 4.35x too long / too fast. Virtual endpoint drained by the test
    /// (no wall clock): we compare engine.position_ms()/duration_ms() with the
    /// consumed output frames converted at the OUTPUT rate.
    #[test]
    fn t1b_high_output_rate_positions_and_duration_use_output_rate() {
        let out_rate = 192_000u32;
        let format = PcmFormat {
            sample_rate: out_rate,
            channels: 2,
        };
        let queue = SharedPcmQueue::new(format, out_rate as usize * 2);
        let mut engine = MixEngine::new(format, queue.clone(), MixOptions::default());
        let a = cache_from_bytes("t1b-a", &small_wav_bytes(44_100, 2, 0.5, 440.0, 0.5));
        let opened = engine
            .open_stream(a, Some("wav".into()), None, 0, PaddingTrim::default(), None)
            .unwrap();
        assert_eq!(
            opened,
            Some(PcmFormat {
                sample_rate: 44_100,
                channels: 2
            })
        );
        // Duration must be the clip's real length (500 ms), not 500 * 192000/44100.
        let d = engine.duration_ms().expect("duration while playing");
        assert!(
            (d as i64 - 500).abs() <= 30,
            "duration on a 192 kHz endpoint should be ~500 ms, got {d} ms"
        );
        engine.play();
        let mut pcm: Vec<f32> = Vec::new();
        let mut checked_mid = false;
        let deadline = std::time::Instant::now() + Duration::from_secs(10);
        loop {
            engine.tick_successor();
            while engine.pump(1024) > 0 {}
            let mut buf = vec![0.0f32; 8192 * 2];
            loop {
                let frames = queue.pop_interleaved(&mut buf);
                if frames == 0 {
                    break;
                }
                pcm.extend_from_slice(&buf[..frames * 2]);
            }
            engine.refresh_audible();
            // Mid-flight check once some output exists: position_ms must equal
            // consumed output frames converted at the OUTPUT rate (within one pump chunk).
            if !checked_mid && pcm.len() / 2 > 4_096 && engine.phase_name() == "playing" {
                let expected = queue.consumed_frames() * 1000 / u64::from(out_rate);
                let actual = engine.position_ms();
                let tolerance = 1024 * 1000 / u64::from(out_rate) + 5;
                assert!(
                    actual.abs_diff(expected) <= tolerance,
                    "position on a 192 kHz endpoint: got {actual} ms, expected ~{expected} ms (consumed {} output frames)",
                    queue.consumed_frames()
                );
                checked_mid = true;
            }
            if engine.phase_name() == "ended" {
                break;
            }
            assert_ne!(engine.phase_name(), "error", "{:?}", engine.error_message());
            assert!(
                std::time::Instant::now() < deadline,
                "engine stuck: {}",
                engine.drain_summary()
            );
            thread::sleep(Duration::from_millis(1));
        }
        assert!(checked_mid, "never observed a mid-flight position");
        let peak = pcm.iter().fold(0.0f32, |m, v| m.max(v.abs()));
        assert!(peak > 0.05, "no audio at 192 kHz: {peak}");
        // Total output frames should be ~0.5 s at 192 kHz (96 000 ± edges).
        let frames = pcm.len() / 2;
        assert!(
            (frames as i64 - 96_000).abs() <= 1_500,
            "expected ~96000 output frames at 192 kHz for a 0.5 s clip, got {frames}"
        );
    }

    /// T2: cross-sample-rate hand-off — 44.1 kHz FLAC followed by a 48 kHz WAV must
    /// keep the same output stream/sink alive, resample, and report correct durations.
    #[test]
    fn t2_cross_sample_rate_successor_keeps_one_stream_and_correct_duration() {
        let a = cache_from_bytes("t2-a", &flac_fixture_bytes("gapless-a.flac"));
        // 0.5 s 880 Hz stereo 48 kHz WAV.
        let wav = small_wav_bytes(48_000, 2, 0.5, 880.0, 0.4);
        let b = cache_from_bytes("t2-b", &wav);
        let sink = NativeAudioSink::new("t2-sink", a, Some("flac".into()), None, None, true);
        sink.set_mix_options(test_options(MixMode::GaplessOnly));
        sink.play().unwrap();
        let before_snapshot = sink.snapshot();
        sink.queue_next(b, 1)
            .expect("any codec accepted by the mix engine");
        let mut pcm: Vec<f32> = Vec::new();
        let deadline = Instant::now() + Duration::from_secs(20);
        loop {
            drain_virtual(&sink, &mut pcm);
            let snap = sink.snapshot();
            if snap.status == NativeSinkStatus::Ended {
                break;
            }
            assert_ne!(
                snap.status,
                NativeSinkStatus::Error,
                "{:?}",
                snap.last_error
            );
            assert!(Instant::now() < deadline, "sink never ended");
            thread::sleep(Duration::from_millis(1));
        }
        drain_virtual(&sink, &mut pcm);
        let frames = pcm.len() / 2;
        // 0.25 s (12000 out frames) + 0.5 s @48k (24000 out frames) = 36000 ± edge.
        let expected = 36_000usize;
        assert!(
            frames.abs_diff(expected) <= 160,
            "expected about {expected} frames across the rate change, got {frames}"
        );
        let snap = sink.snapshot();
        assert_eq!(snap.audible_track_id, Some(1));
        assert_eq!(snap.is_virtual, before_snapshot.is_virtual);
        assert_ne!(snap.sink_id, "");
        let peak = pcm.iter().fold(0.0f32, |m, v| m.max(v.abs()));
        assert!(peak > 0.1 && peak <= 1.0, "peak {peak}");
        // No click at the rate-change seam: adjacent jump bound for 880 Hz @48 kHz.
        let mut max_jump = 0.0f32;
        for frame in 1..frames {
            max_jump = max_jump.max((pcm[frame * 2] - pcm[(frame - 1) * 2]).abs());
        }
        assert!(max_jump < 0.5, "click across rate change: {max_jump}");
        assert!(snap.transitions_completed >= 1);
        // Duration of the incoming (48 kHz, 0.5 s) track must be reported as ~500 ms,
        // not scaled by the output/source rate ratio.
        let d = snap.duration_ms.expect("duration after hand-off");
        assert!(
            (d as i64 - 500).abs() <= 5,
            "incoming track duration should be 500 ms, got {d} ms"
        );
    }
}
