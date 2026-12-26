//! Dual-deck real-gapless mixer engine.
//!
//! One constant output session: a single [`SharedPcmQueue`] feeds the device
//! callback for the lifetime of the sink. Two decks (A = current, B = incoming)
//! decode on their own threads into bounded f32 rings already resampled to the
//! output format, and [`MixEngine::pump`] sums them frame by frame through the
//! envelope / loudness / bass-swap / limiter chain.
//!
//! Coordinates: the "mixed frame" index counts frames handed to the limiter
//! since the engine was created. With the limiter enabled the output queue lags
//! the mixer by `LOOKAHEAD_FRAMES`; the audible frame is therefore
//! `consumed_frames + LOOKAHEAD_FRAMES`, which lines up recorded boundary
//! coordinates with what the device is actually playing.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::mpsc::{Receiver, Sender, TryRecvError};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::Duration;

use aurora_mix::{
    analyze_window, plan_transition, unix_now_ms, AppliedGainLog, MixMode, MixOptions,
    RouterConfig, RouterInput, TrackLogInfo, TrackMixMeta, TransitionLogEntry, TransitionPlan,
    TransitionStrategy, WindowAnalysis,
};

use super::limiter::{LimiterSnapshot, TruePeakLimiter};
use super::resampler::StreamResampler;
use super::trim::PaddingTrim;
use crate::dsp::{DspPipelineConfig, NativeDspPipeline};
use crate::{
    DecodedPcmChunk, NativeAudioDecoder, PcmFormat, SharedPcmQueue, StreamCache,
    StreamDecodeOutput, StreamDecoder,
};

/// Frames per deck ring (0.5 s at 48 kHz) — bounded so memory stays predictable.
/// Kept short so a tempo change (BeatAlign nudge / ramp back) is heard quickly
/// instead of sitting behind seconds of already-resampled audio.
pub const DECK_RING_FRAMES: usize = 24_000;
/// Frames mixed per pump call.
const MIX_CHUNK_FRAMES: usize = 1024;
/// Start preparing the successor once the outgoing track has roughly this much
/// time left (the 15–20 s look-ahead window).
pub const LOOKAHEAD_SECONDS: f64 = 16.0;
/// Analysis window per side (milliseconds).
pub const ANALYSIS_WINDOW_MS: u64 = 25_000;

/// Look-ahead trigger distance in output frames.
pub fn lookahead_frames(sample_rate: u32) -> u64 {
    (f64::from(sample_rate) * LOOKAHEAD_SECONDS).round() as u64
}

// ─────────────────────────────── ring & decks ───────────────────────────────

struct DeckRing {
    samples: Vec<f32>,
    head: usize,
    len_samples: usize,
    channels: usize,
}

impl DeckRing {
    fn new(capacity_frames: usize, channels: usize) -> Self {
        let channels = channels.max(1);
        Self {
            samples: vec![0.0; capacity_frames.max(1) * channels],
            head: 0,
            len_samples: 0,
            channels,
        }
    }

    fn frames(&self) -> usize {
        self.len_samples / self.channels
    }

    fn capacity_frames(&self) -> usize {
        self.samples.len() / self.channels
    }

    fn push(&mut self, interleaved: &[f32]) -> usize {
        let ch = self.channels;
        let frames = interleaved.len() / ch;
        let capacity = self.capacity_frames();
        let space = capacity - self.frames();
        let n = frames.min(space);
        let mut tail = (self.head + self.frames()) % capacity;
        for i in 0..n {
            let dst = tail * ch;
            self.samples[dst..dst + ch].copy_from_slice(&interleaved[i * ch..(i + 1) * ch]);
            tail = (tail + 1) % capacity;
        }
        self.len_samples += n * ch;
        n
    }

    /// Copy the front frame into `out[..channels]` without consuming it.
    fn peek_into(&self, out: &mut [f32]) {
        let ch = self.channels;
        let src = self.head * ch;
        out[..ch].copy_from_slice(&self.samples[src..src + ch]);
    }

    fn consume(&mut self, frames: usize) {
        let ch = self.channels;
        let capacity = self.capacity_frames();
        let n = frames.min(self.frames());
        self.head = (self.head + n) % capacity;
        self.len_samples -= n * ch;
    }
}

fn store_speed(slot: &AtomicU32, speed: f32) {
    slot.store(speed.clamp(0.5, 2.0).to_bits(), Ordering::Relaxed);
}

fn load_speed(slot: &AtomicU32) -> f32 {
    f32::from_bits(slot.load(Ordering::Relaxed)).clamp(0.5, 2.0)
}

struct Deck {
    ring: Arc<Mutex<DeckRing>>,
    end_of_stream: Arc<AtomicBool>,
    error: Arc<Mutex<Option<String>>>,
    stop: Arc<AtomicBool>,
    speed: Arc<AtomicU32>,
    thread: Option<JoinHandle<()>>,
}

impl Deck {
    fn stop_and_join(&mut self) {
        self.stop.store(true, Ordering::Release);
        if let Some(handle) = self.thread.take() {
            let _ = handle.join();
        }
    }
}

impl Drop for Deck {
    fn drop(&mut self) {
        self.stop_and_join();
    }
}

enum DeckSource {
    /// Stream from a shared cache through a Symphonia streaming decoder (`start_ms` seeks first).
    Stream {
        cache: Arc<Mutex<StreamCache>>,
        container_hint: Option<String>,
        mime_hint: Option<String>,
        start_ms: Option<u64>,
    },
    /// Decode a local file through [`NativeAudioDecoder`]. Kept for tests/diagnostics.
    #[allow(dead_code)]
    File {
        path: PathBuf,
        start_ms: Option<u64>,
    },
}

struct DeckSpec {
    output_format: PcmFormat,
    /// Source frames to drop at the head (encoder delay).
    source_head_skip: u64,
    /// Output-rate frames to drop after resampling (head silence).
    output_head_skip: u64,
}

fn spawn_deck(source: DeckSource, spec: DeckSpec) -> Deck {
    let out_ch = usize::from(spec.output_format.channels.max(1));
    let ring = Arc::new(Mutex::new(DeckRing::new(DECK_RING_FRAMES, out_ch)));
    let end_of_stream = Arc::new(AtomicBool::new(false));
    let error: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));
    let stop = Arc::new(AtomicBool::new(false));
    let speed = Arc::new(AtomicU32::new(1.0f32.to_bits()));
    let ring_c = Arc::clone(&ring);
    let eos_c = Arc::clone(&end_of_stream);
    let err_c = Arc::clone(&error);
    let stop_c = Arc::clone(&stop);
    let speed_c = Arc::clone(&speed);
    let output_format = spec.output_format;

    let thread = thread::spawn(move || {
        let mut resampler: Option<StreamResampler> = None;
        let mut source_head_skip = spec.source_head_skip;
        let mut output_head_skip = spec.output_head_skip;
        let mut first_format: Option<PcmFormat> = None;

        // Push resampled output to the ring; returns false when stopped.
        let push_output = |output: &[f32],
                           output_head_skip: &mut u64,
                           ring_c: &Arc<Mutex<DeckRing>>,
                           stop_c: &Arc<AtomicBool>|
         -> bool {
            let total_frames = output.len() / out_ch;
            let mut offset = 0usize;
            if *output_head_skip > 0 {
                let skip = (*output_head_skip).min(total_frames as u64) as usize;
                *output_head_skip -= skip as u64;
                offset = skip;
            }
            while offset < total_frames {
                if stop_c.load(Ordering::Acquire) {
                    return false;
                }
                let pushed = {
                    let mut guard = ring_c.lock().unwrap_or_else(|p| p.into_inner());
                    guard.push(&output[offset * out_ch..])
                };
                offset += pushed;
                if pushed == 0 {
                    thread::sleep(Duration::from_millis(2));
                }
            }
            true
        };

        let feed_chunk = |chunk: DecodedPcmChunk,
                          resampler: &mut Option<StreamResampler>,
                          source_head_skip: &mut u64,
                          output_head_skip: &mut u64,
                          first_format: &mut Option<PcmFormat>|
         -> bool {
            let fmt = chunk.format;
            if resampler.is_none() {
                *first_format = Some(fmt);
                let mut r = StreamResampler::new(fmt, output_format);
                r.set_speed(f64::from(load_speed(&speed_c)));
                *resampler = Some(r);
            }
            let ch = usize::from(fmt.channels.max(1));
            let mut samples: &[f32] = &chunk.samples;
            let mut frames = chunk.frames.min(samples.len() / ch);
            if *source_head_skip > 0 {
                let skip = ((*source_head_skip).min(frames as u64)) as usize;
                *source_head_skip -= skip as u64;
                samples = &samples[skip * ch..];
                frames -= skip;
            }
            if frames == 0 {
                return true;
            }
            let r = resampler.as_mut().expect("resampler initialised above");
            r.set_speed(f64::from(load_speed(&speed_c)));
            let out = r.process(&samples[..frames * ch], frames);
            if out.is_empty() {
                return true;
            }
            push_output(&out, output_head_skip, &ring_c, &stop_c)
        };

        let result: Result<(), String> = (|| {
            match source {
                DeckSource::File { path, start_ms } => {
                    let mut decoder = NativeAudioDecoder::open(&path).map_err(|e| e.to_string())?;
                    if let Some(ms) = start_ms {
                        if ms > 0 {
                            decoder.seek_ms(ms).map_err(|e| e.to_string())?;
                        }
                    }
                    loop {
                        if stop_c.load(Ordering::Acquire) {
                            return Ok(());
                        }
                        match decoder.next_chunk() {
                            Ok(Some(chunk)) if chunk.end_of_stream => break,
                            Ok(Some(chunk)) => {
                                if !feed_chunk(
                                    chunk,
                                    &mut resampler,
                                    &mut source_head_skip,
                                    &mut output_head_skip,
                                    &mut first_format,
                                ) {
                                    return Ok(());
                                }
                            }
                            Ok(None) => break,
                            Err(e) => return Err(e.to_string()),
                        }
                    }
                }
                DeckSource::Stream {
                    cache,
                    container_hint,
                    mime_hint,
                    start_ms,
                } => {
                    let mut decoder =
                        StreamDecoder::new("mix-deck", cache, container_hint, mime_hint);
                    if let Some(ms) = start_ms {
                        if ms > 0 {
                            decoder.try_probe().map_err(|e| e.to_string())?;
                            decoder.seek_ms(ms).map_err(|e| e.to_string())?;
                        }
                    }
                    loop {
                        if stop_c.load(Ordering::Acquire) {
                            return Ok(());
                        }
                        match decoder.decode_next_chunk() {
                            Ok(StreamDecodeOutput::Chunk(chunk)) => {
                                if !feed_chunk(
                                    chunk,
                                    &mut resampler,
                                    &mut source_head_skip,
                                    &mut output_head_skip,
                                    &mut first_format,
                                ) {
                                    return Ok(());
                                }
                            }
                            Ok(StreamDecodeOutput::NeedMoreData) => {
                                thread::sleep(Duration::from_millis(8));
                            }
                            Ok(StreamDecodeOutput::EndOfStream) => break,
                            Err(e) => return Err(e.to_string()),
                        }
                    }
                }
            }
            if let Some(r) = resampler.as_mut() {
                let tail = r.flush();
                if !tail.is_empty() {
                    let _ = push_output(&tail, &mut output_head_skip, &ring_c, &stop_c);
                }
            }
            Ok(())
        })();

        if let Err(message) = result {
            *err_c.lock().unwrap_or_else(|p| p.into_inner()) = Some(message);
        }
        eos_c.store(true, Ordering::Release);
    });

    Deck {
        ring,
        end_of_stream,
        error,
        stop,
        speed,
        thread: Some(thread),
    }
}

// ─────────────────────────── transition support ────────────────────────────

/// Snapshot of the armed / in-flight transition for the UI and tests.
#[derive(Debug, Clone, PartialEq, Default, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MixerTransitionSnapshot {
    pub strategy: String,
    pub progress: f32,
    /// "running" | "settling"
    pub state: String,
    pub from_track: usize,
    pub to_track: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Phase {
    Idle,
    Playing,
    Paused,
    Ended,
    Error,
}

#[derive(Debug, Clone)]
struct PendingSwitch {
    track_id: usize,
    /// Mixed-frame coordinate where the incoming track becomes audible.
    boundary_stream_frame: u64,
    duration_frames: Option<u64>,
    source_rate: u32,
}

/// Simple biquad (Direct Form II transposed, f64 state).
#[derive(Debug, Clone)]
pub struct Biquad {
    b0: f64,
    b1: f64,
    b2: f64,
    a1: f64,
    a2: f64,
    z1: f64,
    z2: f64,
}

impl Biquad {
    pub fn low_pass(freq: f64, sample_rate: f64, q: f64) -> Self {
        let w0 = 2.0 * std::f64::consts::PI * freq / sample_rate;
        let cos_w0 = w0.cos();
        let alpha = w0.sin() / (2.0 * q);
        let a0 = 1.0 + alpha;
        Self {
            b0: ((1.0 - cos_w0) / 2.0) / a0,
            b1: (1.0 - cos_w0) / a0,
            b2: ((1.0 - cos_w0) / 2.0) / a0,
            a1: (-2.0 * cos_w0) / a0,
            a2: (1.0 - alpha) / a0,
            z1: 0.0,
            z2: 0.0,
        }
    }

    pub fn high_pass(freq: f64, sample_rate: f64, q: f64) -> Self {
        let w0 = 2.0 * std::f64::consts::PI * freq / sample_rate;
        let cos_w0 = w0.cos();
        let alpha = w0.sin() / (2.0 * q);
        let a0 = 1.0 + alpha;
        Self {
            b0: ((1.0 + cos_w0) / 2.0) / a0,
            b1: (-(1.0 + cos_w0)) / a0,
            b2: ((1.0 + cos_w0) / 2.0) / a0,
            a1: (-2.0 * cos_w0) / a0,
            a2: (1.0 - alpha) / a0,
            z1: 0.0,
            z2: 0.0,
        }
    }

    #[inline]
    pub fn process(&mut self, x: f64) -> f64 {
        let y = self.b0 * x + self.z1;
        self.z1 = self.b1 * x - self.a1 * y + self.z2;
        self.z2 = self.b2 * x - self.a2 * y;
        y
    }
}

#[inline]
fn fade_in_gain(progress: f32) -> f32 {
    (progress.clamp(0.0, 1.0) * std::f32::consts::FRAC_PI_2).sin()
}

#[inline]
fn fade_out_gain(progress: f32) -> f32 {
    (progress.clamp(0.0, 1.0) * std::f32::consts::FRAC_PI_2).cos()
}

/// Per-frame equal-power gains for the overlap window at `local` frames from its
/// start. Returns (gain of deck A, gain of deck B) before master loudness gains.
fn overlap_gains(plan: &TransitionPlan, local: f32, overlap_len: f32) -> (f32, f32) {
    let entry_delay = plan.b_entry_delay_frames as f32;
    let fade_in = plan.fade_in_frames.max(1) as f32;
    let fade_out = plan.fade_out_frames.max(1) as f32;
    let a_start = (overlap_len - fade_out).max(0.0);
    let ga = if fade_out >= overlap_len || local >= a_start {
        let progress = if fade_out >= overlap_len {
            local / fade_out
        } else {
            (local - a_start) / fade_out
        };
        fade_out_gain(progress)
    } else {
        1.0
    };
    let gb = if local < entry_delay {
        0.0
    } else {
        fade_in_gain((local - entry_delay) / fade_in)
    };
    (ga, gb)
}

/// Successor armed by the host: everything the engine needs to prefetch and
/// plan the transition when the look-ahead window opens.
pub struct PendingArm {
    pub track_id: usize,
    /// Metadata of the outgoing and incoming tracks (routing + logs).
    pub a_meta: TrackMixMeta,
    pub b_meta: TrackMixMeta,
    pub cache: Arc<Mutex<StreamCache>>,
    pub container_hint: Option<String>,
    pub mime_hint: Option<String>,
    pub source_format: PcmFormat,
    /// Duration of the incoming track in output frames after trimming.
    pub duration_out: Option<u64>,
    pub padding: PaddingTrim,
    /// Local paths for offline head/tail analysis.
    pub a_path: Option<PathBuf>,
    pub b_path: Option<PathBuf>,
    /// Audible duration of A in milliseconds (tail window seek position).
    pub outgoing_duration_ms: Option<u64>,
}

struct PlannedNext {
    arm: PendingArm,
    plan: TransitionPlan,
}

/// The dual-deck mixing engine. Not internally synchronised; the owner holds it
/// behind a mutex and calls [`MixEngine::pump`] from the mix thread.
pub struct MixEngine {
    pub output_format: PcmFormat,
    pub options: MixOptions,
    pub router_config: RouterConfig,
    pub queue: SharedPcmQueue,
    phase: Phase,
    /// Source sample rate of the currently audible track.
    source_rate: u32,
    /// Duration (output frames) of the currently audible track.
    audible_duration_frames: Option<u64>,
    /// Duration (output frames) of the outgoing timeline; schedules the next transition.
    timeline_duration_frames: Option<u64>,
    /// Mixed-frame coordinate where the outgoing timeline began.
    timeline_base_frame: u64,
    /// Mixed-frame coordinate where the currently audible track began.
    audible_start_stream_frame: u64,
    audible_track_id: Option<usize>,
    deck_a: Option<Deck>,
    deck_b: Option<Deck>,
    /// Plan for the started successor (None while unarmed or still being computed).
    plan: Option<TransitionPlan>,
    /// Armed successor awaiting its look-ahead window / analysis.
    pending_arm: Option<PendingArm>,
    /// Successor-after-the-current-transition: while a transition is armed/in
    /// flight the host may already submit the track that follows the incoming
    /// one; it is promoted to `pending_arm` once the transition settles.
    queued_arm: Option<PendingArm>,
    /// Explicit transition plan supplied by the host/tests instead of the offline
    /// analysis router (one-shot, consumed by the next begin_planning).
    forced_plan: Option<TransitionPlan>,
    planner_tx: Option<Sender<PlannedNext>>,
    planner_rx: Option<Receiver<PlannedNext>>,
    next_track_id: Option<usize>,
    next_source_rate: u32,
    next_duration_frames: Option<u64>,
    /// Total frames pushed into the output queue.
    emitted_total: u64,
    in_transition: bool,
    overlap_start_frame: u64,
    overlap_end_frame: u64,
    /// SilenceTrim post-transition micro fade-in.
    post_fade_remaining: u64,
    post_fade_total: u64,
    /// BeatAlign tempo ramp back to 1.0x after the overlap.
    tempo_ramp_remaining: u64,
    tempo_ramp_total: u64,
    tempo_from: f32,
    pending_switches: std::collections::VecDeque<PendingSwitch>,
    limiter: TruePeakLimiter,
    dsp: NativeDspPipeline,
    /// Structured decision logs (oldest first).
    pub logs: Vec<TransitionLogEntry>,
    bass_filters: Option<(Vec<Biquad>, Vec<Biquad>)>,
    pub transitions_completed: u64,
    pub transitions_cancelled: u64,
    error_message: Option<String>,
    /// Limiter tail not yet accepted by the queue at end of stream.
    flush_tail: Vec<f32>,
    /// Current deck A source (for seek restarts).
    current_cache: Option<Arc<Mutex<StreamCache>>>,
    current_hints: (Option<String>, Option<String>),
    current_track_id: usize,
    current_padding: PaddingTrim,
    /// Offset added to the queue's consumed_frames so absolute coordinates stay
    /// monotonic across queue flushes (seek / stop).
    consumed_offset: u64,
    /// Source format of the currently open outgoing stream (for snapshots).
    source_format: Option<PcmFormat>,
}

impl MixEngine {
    pub fn new(output_format: PcmFormat, queue: SharedPcmQueue, options: MixOptions) -> Self {
        let channels = output_format.channels;
        let dsp = NativeDspPipeline::new(output_format, DspPipelineConfig::default());
        Self {
            output_format,
            options,
            router_config: RouterConfig::default(),
            queue,
            phase: Phase::Idle,
            source_rate: output_format.sample_rate,
            audible_duration_frames: None,
            timeline_duration_frames: None,
            timeline_base_frame: 0,
            audible_start_stream_frame: 0,
            audible_track_id: None,
            deck_a: None,
            deck_b: None,
            plan: None,
            pending_arm: None,
            queued_arm: None,
            forced_plan: None,
            planner_tx: None,
            planner_rx: None,
            next_track_id: None,
            next_source_rate: output_format.sample_rate,
            next_duration_frames: None,
            emitted_total: 0,
            in_transition: false,
            overlap_start_frame: 0,
            overlap_end_frame: 0,
            post_fade_remaining: 0,
            post_fade_total: 0,
            tempo_ramp_remaining: 0,
            tempo_ramp_total: 0,
            tempo_from: 1.0,
            pending_switches: std::collections::VecDeque::new(),
            limiter: TruePeakLimiter::new(channels, true),
            dsp,
            logs: Vec::new(),
            bass_filters: None,
            transitions_completed: 0,
            transitions_cancelled: 0,
            error_message: None,
            flush_tail: Vec::new(),
            current_cache: None,
            current_hints: (None, None),
            current_track_id: 0,
            current_padding: PaddingTrim::default(),
            consumed_offset: 0,
            source_format: None,
        }
    }

    // ───────────────────────────── basic state ─────────────────────────────

    pub fn phase_name(&self) -> &'static str {
        match self.phase {
            Phase::Idle => "idle",
            Phase::Playing => "playing",
            Phase::Paused => "paused",
            Phase::Ended => "ended",
            Phase::Error => "error",
        }
    }

    pub fn is_playing(&self) -> bool {
        self.phase == Phase::Playing
    }

    pub fn is_ended(&self) -> bool {
        self.phase == Phase::Ended
    }

    pub fn is_error(&self) -> bool {
        self.phase == Phase::Error
    }

    pub fn error_message(&self) -> Option<&str> {
        self.error_message.as_deref()
    }

    pub fn audible_track_id(&self) -> Option<usize> {
        self.audible_track_id
    }

    pub fn is_armed(&self) -> bool {
        self.pending_arm.is_some() || self.planner_rx.is_some() || self.deck_b.is_some()
    }

    pub fn transition_snapshot(&self) -> Option<MixerTransitionSnapshot> {
        let (strategy, state, progress) = if self.in_transition {
            let strategy = self
                .plan
                .as_ref()
                .map(|p| p.strategy.as_str().to_string())
                .unwrap_or_default();
            let total = self
                .overlap_end_frame
                .saturating_sub(self.overlap_start_frame)
                .max(1) as f32;
            let emitted = self.mixed_total().min(self.overlap_end_frame);
            let progress =
                (emitted.saturating_sub(self.overlap_start_frame) as f32 / total).clamp(0.0, 1.0);
            (strategy, "running".to_string(), progress)
        } else if self.tempo_ramp_total > 0 && self.tempo_ramp_remaining > 0 {
            let strategy = self
                .logs
                .last()
                .map(|l| l.strategy.clone())
                .unwrap_or_default();
            (strategy, "settling".to_string(), 1.0)
        } else {
            return None;
        };
        Some(MixerTransitionSnapshot {
            strategy,
            progress,
            state,
            from_track: self.audible_track_id.unwrap_or(0),
            to_track: self.next_track_id.unwrap_or(0),
        })
    }

    pub fn limiter_snapshot(&self) -> LimiterSnapshot {
        self.limiter.snapshot()
    }

    pub fn ceiling_dbfs() -> f32 {
        super::limiter::LIMITER_CEILING_DB
    }

    /// Frames fed to the limiter so far (cumulative mixed frames).
    fn mixed_total(&self) -> u64 {
        self.emitted_total + self.limiter.pending_frames() as u64
    }

    /// Frames already mixed inside the current pump call (not yet pushed).
    fn mixed_total_with(&self, done_in_pump: usize) -> u64 {
        self.mixed_total() + done_in_pump as u64
    }

    /// Audible stream coordinate: what the device has played plus the limiter's latency.
    fn audible_stream_frame(&self) -> u64 {
        // Limiter output frame k is mixed frame k (only delayed in wall-clock
        // time by its look-ahead), so device-consumed frames equal audible mixed frames.
        self.consumed_offset + self.queue.consumed_frames()
    }

    /// Position of the audible track in milliseconds. Timeline coordinates are
    /// OUTPUT frames, so they are divided by the OUTPUT rate (not the source rate).
    pub fn position_ms(&self) -> u64 {
        let frames = self
            .audible_stream_frame()
            .saturating_sub(self.audible_start_stream_frame);
        let rate = u64::from(self.output_format.sample_rate.max(1));
        frames.saturating_mul(1000) / rate
    }

    pub fn duration_ms(&self) -> Option<u64> {
        self.audible_duration_frames.map(|frames| {
            let rate = u64::from(self.output_format.sample_rate.max(1));
            frames.saturating_mul(1000) / rate
        })
    }

    /// Frames of the outgoing timeline still to be mixed.
    pub fn outgoing_remaining_frames(&self) -> Option<u64> {
        let duration = self.timeline_duration_frames?;
        Some(duration.saturating_sub(self.mixed_total().saturating_sub(self.timeline_base_frame)))
    }

    pub fn configure_dsp(&mut self, config: DspPipelineConfig) {
        self.dsp.configure(config);
    }

    pub fn dsp_snapshot(&self) -> crate::dsp::DspPipelineSnapshot {
        self.dsp.snapshot()
    }

    /// Follow an output device switch: push to the new device queue and adopt its format.
    pub fn retarget_output(&mut self, format: PcmFormat, queue: SharedPcmQueue) {
        self.output_format = format;
        self.queue = queue;
        self.dsp.set_format(format);
        self.limiter = TruePeakLimiter::new(format.channels, true);
    }

    /// Format of the stream currently loaded in deck A, when it has been probed.
    pub fn source_format(&self) -> Option<PcmFormat> {
        self.source_format
    }

    /// Replace the mixer options; a successor that is only armed (not yet
    /// planned or in flight) is re-planned with the new mode/limits, while an
    /// in-flight transition is left to finish.
    pub fn update_options(&mut self, options: MixOptions) {
        self.options = options;
        if self.deck_b.is_none() && !self.in_transition {
            if let Some(arm) = self.pending_arm.take() {
                // Re-arm so the next tick plans with the updated options.
                self.pending_arm = Some(arm);
            }
        }
    }

    /// Re-open the outgoing stream at `start_ms` after the queue was flushed by
    /// a seek. Everything armed or in flight is cancelled first.
    pub fn seek_restart(&mut self, start_ms: u64) -> Result<Option<PcmFormat>, String> {
        let Some(cache) = self.current_cache.clone() else {
            return Err("no stream to seek".to_string());
        };
        self.cancel_transition("seek");
        if let Some(mut deck) = self.deck_a.take() {
            deck.stop_and_join();
        }
        let (hint, mime) = self.current_hints.clone();
        let track_id = self.current_track_id;
        let padding = self.current_padding;
        let was_playing = self.phase == Phase::Playing;
        let format = self.open_stream(cache, hint, mime, track_id, padding, Some(start_ms))?;
        self.phase = if was_playing {
            Phase::Playing
        } else {
            Phase::Paused
        };
        Ok(format)
    }

    pub fn set_volume(&self, volume: f32, muted: bool) {
        self.queue.set_volume(volume, muted);
    }

    pub fn transition_logs_json(&self) -> String {
        serde_json::to_string(&self.logs).unwrap_or_else(|_| "[]".to_string())
    }

    pub fn active_strategy(&self) -> Option<TransitionStrategy> {
        self.plan.as_ref().map(|p| p.strategy)
    }

    pub fn last_log(&self) -> Option<&TransitionLogEntry> {
        self.logs.last()
    }

    /// Diagnostic summary line.
    pub fn drain_summary(&self) -> String {
        format!(
            "out={}@{} phase={} emitted={} consumed={} audible={:?} transition={}",
            self.output_format.sample_rate,
            self.output_format.channels,
            self.phase_name(),
            self.emitted_total,
            self.queue.consumed_frames(),
            self.audible_track_id,
            self.in_transition
        )
    }

    // ───────────────────────────── deck lifecycle ──────────────────────────

    /// Open deck A from a stream cache. Probes the format first so duration and
    /// source rate are known for look-ahead scheduling.
    pub fn open_stream(
        &mut self,
        cache: Arc<Mutex<StreamCache>>,
        container_hint: Option<String>,
        mime_hint: Option<String>,
        track_id: usize,
        padding: PaddingTrim,
        start_ms: Option<u64>,
    ) -> Result<Option<PcmFormat>, String> {
        // A fresh open (initial load or post-seek restart) starts from a clean
        // playback state: limiter look-ahead and post-transition effects are dropped
        // and the absolute coordinate anchor moves to the current mixed position.
        self.limiter.reset();
        self.flush_tail.clear();
        self.pending_switches.clear();
        self.in_transition = false;
        self.bass_filters = None;
        self.post_fade_remaining = 0;
        self.post_fade_total = 0;
        self.tempo_ramp_remaining = 0;
        self.tempo_ramp_total = 0;
        self.consumed_offset = self.emitted_total;
        let info = {
            let mut probe = StreamDecoder::new(
                "mix-probe",
                Arc::clone(&cache),
                container_hint.clone(),
                mime_hint.clone(),
            );
            probe.try_probe().map_err(|e| e.to_string())?
        };
        let format = info.as_ref().map(|i| i.format);
        let source_rate = format
            .map(|f| f.sample_rate)
            .unwrap_or(self.output_format.sample_rate);
        let total_out = info.as_ref().and_then(|i| i.duration_frames).map(|frames| {
            (frames as u128 * self.output_format.sample_rate as u128 / source_rate.max(1) as u128)
                as u64
        });
        let head_skip_out = start_ms
            .map(|ms| ms * self.output_format.sample_rate as u64 / 1000)
            .unwrap_or(0);
        // The engine timeline is in OUTPUT frames: convert the trimmed SOURCE
        // duration to output frames before using it as a timeline duration.
        let out_rate = u128::from(self.output_format.sample_rate.max(1));
        let src_rate = u128::from(source_rate.max(1));
        let duration_out = if padding.is_zero() {
            total_out.map(|total| total.saturating_sub(head_skip_out))
        } else {
            info.as_ref()
                .and_then(|i| i.duration_frames)
                .map(|frames| {
                    let trimmed = frames
                        .saturating_sub(padding.head_frames.saturating_add(padding.tail_frames));
                    (u128::from(trimmed) * out_rate / src_rate) as u64
                })
                .map(|frames| frames.saturating_sub(head_skip_out))
        };
        self.source_rate = source_rate;
        self.source_format = format;
        self.audible_duration_frames = duration_out;
        self.timeline_duration_frames = duration_out;
        let now = self.mixed_total();
        self.timeline_base_frame = now;
        // After a seek restart the audible position starts at the seek target.
        // After a seek restart the audible position starts at the seek target
        // (head_skip_out output frames before "now"); a fresh open has head_skip_out = 0.
        self.audible_start_stream_frame = now.saturating_sub(head_skip_out);
        self.current_track_id = track_id;
        self.current_padding = padding;
        self.current_cache = Some(Arc::clone(&cache));
        self.current_hints = (container_hint.clone(), mime_hint.clone());
        let deck = spawn_deck(
            DeckSource::Stream {
                cache,
                container_hint,
                mime_hint,
                start_ms,
            },
            DeckSpec {
                output_format: self.output_format,
                source_head_skip: padding.head_frames,
                // The seek itself positions the decoder; start_ms must not be skipped again.
                output_head_skip: 0,
            },
        );
        self.deck_a = Some(deck);
        self.audible_track_id = Some(track_id);
        self.phase = Phase::Paused;
        Ok(format)
    }

    pub fn play(&mut self) {
        if matches!(self.phase, Phase::Idle | Phase::Paused) {
            self.phase = Phase::Playing;
        }
    }

    pub fn pause(&mut self) {
        if self.phase == Phase::Playing {
            self.phase = Phase::Paused;
        }
    }

    /// Stop playback and drop both decks.
    pub fn stop(&mut self) {
        self.cancel_transition("stopped");
        if let Some(mut deck) = self.deck_a.take() {
            deck.stop_and_join();
        }
        self.phase = Phase::Idle;
        self.audible_track_id = None;
        self.audible_duration_frames = None;
        self.timeline_duration_frames = None;
        self.source_format = None;
        self.limiter.reset();
        self.pending_switches.clear();
        self.post_fade_remaining = 0;
        self.post_fade_total = 0;
        self.tempo_ramp_remaining = 0;
        self.tempo_ramp_total = 0;
        self.flush_tail.clear();
        self.consumed_offset = self.emitted_total;
    }

    /// Cancel the armed successor or the in-flight transition; deck A keeps playing.
    pub fn cancel_transition(&mut self, outcome: &str) {
        let mut cancelled = false;
        if let Some(plan) = self.plan.take() {
            let mut log = plan.log.clone();
            if log.outcome == "planned" || log.outcome == "running" {
                log.outcome = outcome.to_string();
                self.logs.push(log);
            }
            cancelled = true;
        }
        if self.in_transition || self.deck_b.is_some() || self.pending_arm.is_some() {
            cancelled = true;
        }
        if cancelled {
            self.transitions_cancelled += 1;
        }
        self.pending_arm = None;
        self.queued_arm = None;
        self.planner_rx = None;
        self.planner_tx = None;
        if let Some(mut deck) = self.deck_b.take() {
            deck.stop_and_join();
        }
        self.in_transition = false;
        self.bass_filters = None;
        self.post_fade_remaining = 0;
        self.post_fade_total = 0;
        self.tempo_ramp_remaining = 0;
        self.tempo_ramp_total = 0;
        self.pending_switches.clear();
        // The outgoing deck is never sped up, but make sure it runs at 1.0x.
        if let Some(deck) = self.deck_a.as_ref() {
            store_speed(&deck.speed, 1.0);
        }
        self.next_track_id = None;
        self.next_duration_frames = None;
    }

    /// After a seek the queue was flushed by the caller: anchor the outgoing
    /// timeline at the post-seek position and re-open deck A with deck B dropped.
    pub fn note_seek_position(&mut self, start_ms: u64) {
        let out_rate = self.output_format.sample_rate as u64;
        let skip_out = start_ms * out_rate / 1000;
        let now = self.mixed_total();
        self.timeline_base_frame = now;
        self.audible_start_stream_frame = now;
        self.timeline_duration_frames = self
            .audible_duration_frames
            .map(|total| total.saturating_add(skip_out));
        if self.timeline_duration_frames.is_none() {
            self.timeline_duration_frames = Some(skip_out);
        }
        // pending switches from a previous transition are already cleared by cancel.
    }

    // ───────────────────────────── arming/planning ─────────────────────────

    /// Arm the successor. In `GaplessOnly` (or without local paths) the plan is
    /// resolved immediately; in `AutoMix` the offline analysis runs on a planner
    /// thread once the look-ahead window opens.
    /// Arm the successor. If a transition is already armed/in flight (a successor
    /// deck B or plan exists), the new arm is the track that follows that
    /// transition and is queued until the transition settles; otherwise it
    /// replaces the idle pending arm.
    pub fn arm(&mut self, arm: PendingArm) {
        if self.has_transition_in_progress() {
            self.queued_arm = Some(arm);
            return;
        }
        self.pending_arm = Some(arm);
    }

    /// A successor deck / plan exists for the current outgoing timeline.
    fn has_transition_in_progress(&self) -> bool {
        self.deck_b.is_some() || self.plan.is_some() || self.planner_rx.is_some()
    }

    /// Drop one queued/armed successor (used by cancel before a replacement).
    pub fn clear_queued_arm(&mut self) {
        self.queued_arm = None;
    }

    /// Deliver a finished plan and start prefetching when the look-ahead window
    /// is reached. Called from the mix driver loop (and by tests after pumping).
    pub fn tick_successor(&mut self) {
        if let Some(rx) = self.planner_rx.as_ref() {
            match rx.try_recv() {
                Ok(planned) => {
                    self.planner_rx = None;
                    self.planner_tx = None;
                    self.start_successor(planned.arm, planned.plan);
                }
                Err(TryRecvError::Empty) => {}
                Err(TryRecvError::Disconnected) => {
                    self.planner_rx = None;
                    self.planner_tx = None;
                }
            }
        }
        if self.pending_arm.is_none()
            && !self.has_transition_in_progress()
            && !self.in_transition
            && self.queued_arm.is_some()
        {
            self.pending_arm = self.queued_arm.take();
        }
        let Some(arm) = self.pending_arm.take() else {
            return;
        };
        let out_rate = self.output_format.sample_rate;
        let window = lookahead_frames(out_rate) + 1_500;
        let remaining = self.outgoing_remaining_frames().unwrap_or(window);
        if remaining > window && !self.in_transition {
            self.pending_arm = Some(arm);
            return;
        }
        self.begin_planning(arm);
    }

    /// Supply the plan for the next armed successor (tests, or a host-side
    /// planner that already knows the transition). Takes precedence over the
    /// offline analysis router.
    pub fn arm_with_plan(&mut self, arm: PendingArm, plan: TransitionPlan) {
        self.forced_plan = Some(plan);
        self.arm(arm);
    }

    /// Test/diagnostic: arm a successor from a shared cache with an explicit plan.
    pub fn arm_cached_with_plan(
        &mut self,
        cache: Arc<Mutex<StreamCache>>,
        track_id: usize,
        source_format: PcmFormat,
        duration_out: Option<u64>,
        plan: TransitionPlan,
    ) {
        let arm = PendingArm {
            track_id,
            a_meta: TrackMixMeta::default(),
            b_meta: TrackMixMeta::default(),
            cache,
            container_hint: None,
            mime_hint: None,
            source_format,
            duration_out,
            padding: PaddingTrim::default(),
            a_path: None,
            b_path: None,
            outgoing_duration_ms: None,
        };
        self.forced_plan = Some(plan);
        self.arm(arm);
    }

    fn begin_planning(&mut self, arm: PendingArm) {
        if let Some(plan) = self.forced_plan.take() {
            self.start_successor(arm, plan);
            return;
        }
        let immediate_gapless =
            self.options.mode != MixMode::AutoMix || arm.b_path.is_none() || arm.a_path.is_none();
        if immediate_gapless {
            let reason = if self.options.mode == MixMode::AutoMix {
                "no-local-path"
            } else {
                "gapless-only-mode"
            };
            let log = self.plain_log(&arm, self.options.mode, reason);
            self.start_successor(arm, TransitionPlan::gapless(log));
            return;
        }
        let (tx, rx) = std::sync::mpsc::channel();
        self.planner_tx = Some(tx.clone());
        self.planner_rx = Some(rx);
        let options = self.options.clone();
        let config = self.router_config.clone();
        let output_rate = self.output_format.sample_rate;
        let outgoing_duration_ms = self
            .timeline_duration_frames
            .map(|frames| frames.saturating_mul(1000) / output_rate.max(1) as u64);
        let outgoing_duration_ms = match self.audible_duration_frames.is_some() {
            true => outgoing_duration_ms,
            false => None,
        };
        std::thread::spawn(move || {
            let plan = plan_for_arm(
                &arm,
                &options,
                &config,
                output_rate,
                outgoing_duration_ms.or(arm.outgoing_duration_ms),
            );
            let _ = tx.send(PlannedNext { arm, plan });
        });
    }

    fn plain_log(&self, arm: &PendingArm, mode: MixMode, reason: &str) -> TransitionLogEntry {
        TransitionLogEntry {
            decided_at_ms: unix_now_ms(),
            started_at_ms: None,
            strategy: "gapless".to_string(),
            mode: format!("{mode:?}"),
            from: TrackLogInfo {
                track_id: self.current_track_id,
                title: arm.a_meta.title.clone(),
                ..Default::default()
            },
            to: TrackLogInfo {
                track_id: arm.track_id,
                title: arm.b_meta.title.clone(),
                ..Default::default()
            },
            silence_trim: None,
            overlap: None,
            applied: AppliedGainLog {
                gain_a_linear: 1.0,
                gain_b_linear: 1.0,
                tempo_adjust: false,
                bass_swap: false,
            },
            audible_switch_offset_ms: 0.0,
            reason: reason.to_string(),
            outcome: "planned".to_string(),
        }
    }

    fn start_successor(&mut self, arm: PendingArm, plan: TransitionPlan) {
        if let Some(mut old) = self.deck_b.take() {
            old.stop_and_join();
        }
        let head_skip_out = plan.head_skip_frames;
        let deck = spawn_deck(
            DeckSource::Stream {
                cache: Arc::clone(&arm.cache),
                container_hint: arm.container_hint.clone(),
                mime_hint: arm.mime_hint.clone(),
                start_ms: None,
            },
            DeckSpec {
                output_format: self.output_format,
                source_head_skip: arm.padding.head_frames,
                output_head_skip: head_skip_out,
            },
        );
        if plan.tempo_adjust && plan.b_speed > 0.0 {
            store_speed(&deck.speed, plan.b_speed);
        }
        self.next_track_id = Some(arm.track_id);
        self.next_source_rate = arm.source_format.sample_rate;
        // arm.duration_out is already the trimmed duration in OUTPUT frames.
        self.next_duration_frames = arm
            .duration_out
            .map(|total| total.saturating_sub(head_skip_out));
        self.deck_b = Some(deck);
        self.plan = Some(plan);
    }

    /// True once deck B has produced at least `frames` frames or reached its end.
    pub fn successor_ready(&self, frames: u64) -> bool {
        match self.deck_b.as_ref() {
            Some(deck) => {
                deck.end_of_stream.load(Ordering::Acquire)
                    || deck
                        .ring
                        .lock()
                        .map(|g| g.frames() as u64 >= frames)
                        .unwrap_or(false)
            }
            None => false,
        }
    }

    pub fn deck_b_error(&self) -> Option<String> {
        self.deck_b
            .as_ref()
            .and_then(|d| d.error.lock().ok().and_then(|g| g.clone()))
    }

    fn take_error(&mut self) -> Option<String> {
        for deck in [self.deck_a.as_ref(), self.deck_b.as_ref()]
            .into_iter()
            .flatten()
        {
            if let Some(error) = deck.error.lock().ok().and_then(|g| g.clone()) {
                return Some(error);
            }
        }
        None
    }

    // ─────────────────────────────── pumping ───────────────────────────────

    /// Mix and push frames into the output queue. Returns frames pushed.
    pub fn pump(&mut self, max_frames: usize) -> usize {
        if self.phase != Phase::Playing {
            return 0;
        }
        if let Some(error) = self.take_error() {
            self.error_message = Some(error);
            self.phase = Phase::Error;
            return 0;
        }
        let ch = usize::from(self.output_format.channels.max(1));
        // Emit any pending limiter tail first (only present after the outgoing deck ended).
        if !self.flush_tail.is_empty() {
            let pushed = self.queue.push_available_interleaved(&self.flush_tail);
            if pushed > 0 {
                self.flush_tail.drain(..pushed * ch);
                self.emitted_total += pushed as u64;
            }
            if !self.flush_tail.is_empty() {
                return pushed;
            }
        }
        let capacity = self.queue.capacity_frames();
        let soft_limit = capacity.saturating_sub(capacity / 8);
        let queued = self.queue.queued_frames();
        if queued >= soft_limit {
            return 0;
        }
        let budget = (soft_limit - queued).min(max_frames).min(MIX_CHUNK_FRAMES);
        if budget == 0 {
            return 0;
        }
        let mut buffer = vec![0.0f32; budget * ch];
        let mixed = self.mix_frames(&mut buffer, budget);
        if mixed == 0 {
            self.maybe_finish_ended();
            return 0;
        }
        let mut limited = buffer[..mixed * ch].to_vec();
        self.limiter.process(&mut limited);
        // The master DSP stage (volume, ReplayGain, EQ) runs after the limiter.
        // Scale the whole chunk back into the limiter ceiling when that stage
        // boosts, so the *final* output peak never exceeds the ceiling (D-3).
        let ceiling = self.limiter.ceiling();
        self.dsp.process_interleaved(&mut limited);
        let mut final_peak = 0.0f32;
        for &v in &limited {
            let a = v.abs();
            if a > final_peak {
                final_peak = a;
            }
        }
        if final_peak > ceiling {
            let scale = ceiling / final_peak;
            for v in limited.iter_mut() {
                *v *= scale;
            }
        }
        let pushed = self.queue.push_available_interleaved(&limited);
        self.emitted_total += pushed as u64;
        pushed
    }

    fn maybe_finish_ended(&mut self) {
        let Some(deck_a) = self.deck_a.as_ref() else {
            return;
        };
        let a_eos = deck_a.end_of_stream.load(Ordering::Acquire);
        let a_empty = deck_a.ring.lock().map(|g| g.frames() == 0).unwrap_or(true);
        if !(a_eos && a_empty) || self.in_transition {
            return;
        }
        if self.deck_b.is_some() || self.pending_arm.is_some() || self.planner_rx.is_some() {
            // Successor still being prepared or waiting for its window: keep waiting.
            return;
        }
        if self.flush_tail.is_empty() && self.limiter.pending_frames() > 0 {
            let mut tail = self.limiter.flush();
            self.dsp.process_interleaved(&mut tail);
            let pushed = self.queue.push_available_interleaved(&tail);
            let ch = usize::from(self.output_format.channels.max(1));
            self.emitted_total += pushed as u64;
            self.flush_tail = tail[pushed * ch..].to_vec();
        }
        if !self.flush_tail.is_empty() || self.queue.queued_frames() > 0 {
            return;
        }
        if let Some(plan) = self.plan.take() {
            let mut log = plan.log;
            log.outcome = "unused".to_string();
            self.logs.push(log);
        }
        self.phase = Phase::Ended;
    }

    fn start_frame_of(&self, plan: &TransitionPlan) -> Option<u64> {
        let duration = self.timeline_duration_frames?;
        Some(duration.saturating_sub(plan.overlap_frames))
    }

    fn mix_frames(&mut self, out: &mut [f32], budget: usize) -> usize {
        let ch = usize::from(self.output_format.channels.max(1));
        let mut done = 0usize;
        while done < budget {
            if self.in_transition {
                let Some(plan) = self.plan.clone() else {
                    self.in_transition = false;
                    continue;
                };
                let now = self.mixed_total_with(done);
                if now >= self.overlap_end_frame {
                    self.finish_transition();
                    continue;
                }
                let n = ((budget - done) as u64).min(self.overlap_end_frame - now) as usize;
                let produced = self.mix_overlap(&plan, n, &mut out[done * ch..]);
                done += produced;
                if produced < n {
                    break;
                }
                continue;
            }
            let frames_available = self
                .deck_a
                .as_ref()
                .map(|d| d.ring.lock().map(|g| g.frames()).unwrap_or(0))
                .unwrap_or(0);
            let a_eos = self
                .deck_a
                .as_ref()
                .map(|d| d.end_of_stream.load(Ordering::Acquire))
                .unwrap_or(true);
            // Plan + prefetched deck B present: start the overlap exactly at its start frame.
            if let (Some(plan), Some(_)) = (self.plan.clone(), self.deck_b.as_ref()) {
                if let Some(start) = self.start_frame_of(&plan) {
                    let position = self
                        .mixed_total_with(done)
                        .saturating_sub(self.timeline_base_frame);
                    if position >= start {
                        self.begin_transition(&plan, done);
                        continue;
                    }
                    let allowed = (start - position) as usize;
                    let take = (budget - done).min(allowed);
                    if take == 0 {
                        self.begin_transition(&plan, done);
                        continue;
                    }
                    if frames_available == 0 {
                        if a_eos {
                            // Source ended slightly before its declared duration.
                            self.begin_transition(&plan, done);
                            continue;
                        }
                        break;
                    }
                    let n = take.min(frames_available);
                    self.mix_deck_a(out, done, n);
                    done += n;
                    continue;
                }
            }
            if frames_available == 0 {
                if a_eos {
                    if let (Some(plan), Some(_)) = (self.plan.clone(), self.deck_b.as_ref()) {
                        self.begin_transition(&plan, done);
                        continue;
                    }
                }
                break;
            }
            let n = (budget - done).min(frames_available);
            self.mix_deck_a(out, done, n);
            done += n;
        }
        done
    }

    /// Normal (single-track) mixing from deck A: post-fade and tempo ramp.
    fn mix_deck_a(&mut self, out: &mut [f32], done: usize, n: usize) {
        let ch = usize::from(self.output_format.channels.max(1));
        let Some(deck) = self.deck_a.as_ref() else {
            return;
        };
        {
            let mut guard = deck.ring.lock().unwrap_or_else(|p| p.into_inner());
            let mut frame = [0.0f32; 8];
            for i in 0..n {
                guard.peek_into(&mut frame[..ch]);
                let gain = if self.post_fade_remaining > 0 {
                    let progress = 1.0
                        - (self.post_fade_remaining as f32 / self.post_fade_total.max(1) as f32);
                    fade_in_gain(progress)
                } else {
                    1.0
                };
                for c in 0..ch {
                    out[(done + i) * ch + c] = frame[c] * gain;
                }
                guard.consume(1);
                if self.post_fade_remaining > 0 {
                    self.post_fade_remaining -= 1;
                }
            }
        }
        if self.tempo_ramp_remaining > 0 {
            let progress =
                1.0 - (self.tempo_ramp_remaining as f32 / self.tempo_ramp_total.max(1) as f32);
            let speed = self.tempo_from + (1.0 - self.tempo_from) * progress;
            store_speed(&deck.speed, speed);
            self.tempo_ramp_remaining = self.tempo_ramp_remaining.saturating_sub(n as u64);
            if self.tempo_ramp_remaining == 0 {
                store_speed(&deck.speed, 1.0);
            }
        }
    }

    fn begin_transition(&mut self, plan: &TransitionPlan, done_in_pump: usize) {
        let timeline_duration = self.timeline_duration_frames.unwrap_or(0);
        let start_abs = self
            .timeline_base_frame
            .saturating_add(timeline_duration.saturating_sub(plan.overlap_frames));
        let now = self.mixed_total_with(done_in_pump);
        // Unknown declared duration (or an early source EOF) anchors the window at "now".
        let start_abs = start_abs.max(now);
        self.overlap_start_frame = start_abs;
        self.overlap_end_frame = start_abs.saturating_add(plan.overlap_frames);
        self.in_transition = true;
        if let Some(log) = self.plan.as_mut().map(|p| &mut p.log) {
            log.started_at_ms = Some(unix_now_ms());
            log.outcome = "running".to_string();
        }
        if let Some(track_id) = self.next_track_id {
            let boundary = start_abs.saturating_add(plan.audible_switch_offset);
            self.pending_switches.push_back(PendingSwitch {
                track_id,
                boundary_stream_frame: boundary,
                duration_frames: self.next_duration_frames,
                source_rate: self.next_source_rate,
            });
        }
        if plan.bass_swap {
            let sr = f64::from(self.output_format.sample_rate.max(1));
            let ch = usize::from(self.output_format.channels.max(1));
            self.bass_filters = Some((
                (0..ch)
                    .map(|_| Biquad::low_pass(400.0, sr, 0.707))
                    .collect(),
                (0..ch)
                    .map(|_| Biquad::high_pass(400.0, sr, 0.707))
                    .collect(),
            ));
        } else {
            self.bass_filters = None;
        }
        if plan.overlap_frames == 0 {
            // Pure gapless: the incoming deck is promoted immediately, the output is contiguous.
            self.finish_transition();
        }
    }

    /// Equal-power / micro-fade overlap mix. Returns frames produced.
    fn mix_overlap(&mut self, plan: &TransitionPlan, n: usize, out: &mut [f32]) -> usize {
        let ch = usize::from(self.output_format.channels.max(1));
        let start = self.overlap_start_frame;
        let end = self.overlap_end_frame;
        let base = self.mixed_total();
        let overlap_len = end.saturating_sub(start).max(1) as f32;
        let mut gains_a = Vec::with_capacity(n);
        let mut gains_b = Vec::with_capacity(n);
        let mut needed_a = 0usize;
        let mut needed_b = 0usize;
        for i in 0..n {
            let t = base + i as u64;
            let local = t.saturating_sub(start) as f32;
            let (ga, gb) = overlap_gains(plan, local, overlap_len);
            if ga > 0.0 {
                needed_a += 1;
            }
            if gb > 0.0 {
                needed_b += 1;
            }
            gains_a.push(ga);
            gains_b.push(gb);
        }
        let a_eos = self
            .deck_a
            .as_ref()
            .map(|d| d.end_of_stream.load(Ordering::Acquire))
            .unwrap_or(true);
        let b_eos = self
            .deck_b
            .as_ref()
            .map(|d| d.end_of_stream.load(Ordering::Acquire))
            .unwrap_or(true);
        let mut frames = n;
        {
            let a_guard = self
                .deck_a
                .as_ref()
                .map(|d| d.ring.lock().unwrap_or_else(|p| p.into_inner()));
            let b_guard = self
                .deck_b
                .as_ref()
                .map(|d| d.ring.lock().unwrap_or_else(|p| p.into_inner()));
            let a_frames = a_guard.as_ref().map(|g| g.frames()).unwrap_or(0);
            let b_frames = b_guard.as_ref().map(|g| g.frames()).unwrap_or(0);
            if needed_a > a_frames && !a_eos {
                let mut count = 0usize;
                let mut used = 0usize;
                for (i, &ga) in gains_a.iter().enumerate() {
                    if ga > 0.0 {
                        used += 1;
                    }
                    if used > a_frames {
                        break;
                    }
                    count = i + 1;
                }
                frames = frames.min(count);
            }
            if needed_b > b_frames && !b_eos {
                let mut count = 0usize;
                let mut used = 0usize;
                for (i, &gb) in gains_b.iter().enumerate() {
                    if gb > 0.0 {
                        used += 1;
                    }
                    if used > b_frames {
                        break;
                    }
                    count = i + 1;
                }
                frames = frames.min(count);
            }
        }
        if frames == 0 {
            return 0;
        }
        let mut filters = self.bass_filters.take();
        {
            let mut a_guard = self
                .deck_a
                .as_ref()
                .map(|d| d.ring.lock().unwrap_or_else(|p| p.into_inner()));
            let mut b_guard = self
                .deck_b
                .as_ref()
                .map(|d| d.ring.lock().unwrap_or_else(|p| p.into_inner()));
            for i in 0..frames {
                let ga = gains_a[i];
                let gb = gains_b[i];
                let mut a_buf = [0.0f32; 8];
                let mut b_buf = [0.0f32; 8];
                if let Some(g) = a_guard.as_mut() {
                    if g.frames() > 0 {
                        g.peek_into(&mut a_buf[..ch]);
                        g.consume(1);
                    }
                }
                if let Some(g) = b_guard.as_mut() {
                    if g.frames() > 0 && gb > 0.0 {
                        g.peek_into(&mut b_buf[..ch]);
                        g.consume(1);
                    }
                }
                for c in 0..ch {
                    let mut av = f64::from(a_buf[c]);
                    let mut bv = f64::from(b_buf[c]);
                    if let Some((a_filters, b_filters)) = filters.as_mut() {
                        av = a_filters[c].process(av);
                        bv = b_filters[c].process(bv);
                    }
                    out[i * ch + c] =
                        (av as f32) * ga * plan.gain_a + (bv as f32) * gb * plan.gain_b;
                }
            }
        }
        self.bass_filters = filters;
        frames
    }

    fn finish_transition(&mut self) {
        if let Some(mut old) = self.deck_a.take() {
            old.stop_and_join();
        }
        let Some(new_a) = self.deck_b.take() else {
            self.in_transition = false;
            return;
        };
        let boundary = self
            .pending_switches
            .back()
            .map(|s| s.boundary_stream_frame)
            .unwrap_or(self.overlap_end_frame);
        let next_duration = self.next_duration_frames.take();
        self.timeline_base_frame = boundary;
        self.timeline_duration_frames = next_duration;
        self.source_rate = self.next_source_rate;
        if next_duration.is_some() {
            self.audible_duration_frames = next_duration;
        }
        self.deck_a = Some(new_a);
        self.in_transition = false;
        self.bass_filters = None;
        self.pending_arm = self.queued_arm.take();
        self.transitions_completed += 1;
        if let Some(plan) = self.plan.take() {
            let mut log = plan.log;
            log.outcome = "completed".to_string();
            self.logs.push(log);
            if plan.tempo_adjust && (plan.b_speed - 1.0).abs() > 1e-4 {
                self.tempo_from = plan.b_speed;
                self.tempo_ramp_total = plan.b_ramp_back_frames.max(1);
                self.tempo_ramp_remaining = self.tempo_ramp_total;
                if let Some(deck) = self.deck_a.as_ref() {
                    store_speed(&deck.speed, plan.b_speed);
                }
            } else if let Some(deck) = self.deck_a.as_ref() {
                store_speed(&deck.speed, 1.0);
            }
            if plan.strategy == TransitionStrategy::SilenceTrim && plan.fade_in_frames > 0 {
                self.post_fade_total = plan.fade_in_frames;
                self.post_fade_remaining = plan.fade_in_frames;
            } else {
                self.post_fade_total = 0;
                self.post_fade_remaining = 0;
            }
        }
    }

    /// Apply audible-switch boundaries based on the audible stream coordinate.
    fn update_audible_switch(&mut self) {
        let audible = self.audible_stream_frame();
        while let Some(front) = self.pending_switches.front() {
            if audible < front.boundary_stream_frame {
                break;
            }
            let switch = self.pending_switches.pop_front().expect("front checked");
            self.audible_track_id = Some(switch.track_id);
            self.audible_start_stream_frame = switch.boundary_stream_frame;
            self.source_rate = switch.source_rate;
            if switch.duration_frames.is_some() {
                self.audible_duration_frames = switch.duration_frames;
            }
            self.limiter.reset();
        }
    }

    /// Refresh time-based state; call before reading position/audible id.
    pub fn refresh_audible(&mut self) {
        self.update_audible_switch();
    }
}

/// Offline planning: decode the tail of A and the head of B from their files,
/// analyse both windows and route to a strategy. Runs on a background thread.
fn plan_for_arm(
    arm: &PendingArm,
    options: &MixOptions,
    config: &RouterConfig,
    output_rate: u32,
    outgoing_duration_ms: Option<u64>,
) -> TransitionPlan {
    let fallback = |reason: &str| {
        TransitionPlan::gapless(TransitionLogEntry {
            decided_at_ms: unix_now_ms(),
            strategy: "gapless".to_string(),
            mode: format!("{:?}", options.mode),
            from: TrackLogInfo {
                track_id: 0,
                title: arm.a_meta.title.clone(),
                ..Default::default()
            },
            to: TrackLogInfo {
                track_id: arm.track_id,
                title: arm.b_meta.title.clone(),
                ..Default::default()
            },
            reason: reason.to_string(),
            outcome: "planned".to_string(),
            ..Default::default()
        })
    };
    let Some(b_path) = arm.b_path.as_ref() else {
        return fallback("no-local-path");
    };
    let Some(a_path) = arm.a_path.as_ref() else {
        return fallback("no-local-path");
    };
    let window_ms = u64::from(aurora_mix::DEFAULT_ANALYSIS_WINDOW_MS).min(ANALYSIS_WINDOW_MS);
    let b_head = match decode_head_window(b_path, window_ms) {
        Ok(Some(analysis)) => analysis,
        _ => return fallback("no-analysis-fallback"),
    };
    let outgoing_ms = outgoing_duration_ms
        .or(arm.outgoing_duration_ms)
        .unwrap_or(0);
    let a_tail = match decode_tail_window(a_path, outgoing_ms, window_ms) {
        Ok(Some(analysis)) => Some(analysis),
        _ => None,
    };
    let input = RouterInput {
        options,
        config,
        output_sample_rate: output_rate,
        a_meta: &arm.a_meta,
        b_meta: &arm.b_meta,
        a_tail: a_tail.as_ref(),
        b_head: Some(&b_head),
        a_duration_ms: outgoing_ms,
        b_duration_ms: arm.b_meta.duration_ms.unwrap_or(0),
        a_tail_window_ms: a_tail.as_ref().map(|a| a.window_ms),
    };
    let mut plan = plan_transition(&input);
    // Stamp ids that the router does not know about.
    plan.log.from.track_id = 0;
    plan.log.to.track_id = arm.track_id;
    plan
}

/// Decode up to `window_ms` of a local file from the start.
fn decode_head_window(path: &Path, window_ms: u64) -> Result<Option<WindowAnalysis>, String> {
    let mut decoder = NativeAudioDecoder::open(path).map_err(|e| e.to_string())?;
    let format = decoder.info().format;
    let ch = usize::from(format.channels.max(1));
    let max_frames = (format.sample_rate as u64 * window_ms / 1000) as usize;
    let mut samples: Vec<f32> = Vec::with_capacity(max_frames.min(1_500_000) * ch);
    let mut frames_total = 0usize;
    loop {
        if frames_total >= max_frames {
            break;
        }
        match decoder.next_chunk() {
            Ok(Some(chunk)) if chunk.end_of_stream => break,
            Ok(Some(chunk)) => {
                let take = (max_frames - frames_total).min(chunk.frames);
                samples.extend_from_slice(&chunk.samples[..take * ch]);
                frames_total += take;
            }
            Ok(None) => break,
            Err(e) => return Err(e.to_string()),
        }
    }
    if frames_total == 0 {
        return Ok(None);
    }
    Ok(Some(analyze_window(&samples, ch, format.sample_rate)))
}

/// Decode the last `window_ms` of a local file.
fn decode_tail_window(
    path: &Path,
    duration_ms: u64,
    window_ms: u64,
) -> Result<Option<WindowAnalysis>, String> {
    let mut decoder = NativeAudioDecoder::open(path).map_err(|e| e.to_string())?;
    let format = decoder.info().format;
    let ch = usize::from(format.channels.max(1));
    let start_ms = duration_ms.saturating_sub(window_ms);
    if start_ms > 0 {
        decoder.seek_ms(start_ms).map_err(|e| e.to_string())?;
    }
    let max_frames = (format.sample_rate as u64 * window_ms / 1000) as usize;
    let mut samples: Vec<f32> = Vec::with_capacity(max_frames.min(1_500_000) * ch);
    let mut frames_total = 0usize;
    loop {
        if frames_total >= max_frames {
            break;
        }
        match decoder.next_chunk() {
            Ok(Some(chunk)) if chunk.end_of_stream => break,
            Ok(Some(chunk)) => {
                let take = (max_frames - frames_total).min(chunk.frames);
                samples.extend_from_slice(&chunk.samples[..take * ch]);
                frames_total += take;
            }
            Ok(None) => break,
            Err(e) => return Err(e.to_string()),
        }
    }
    if frames_total == 0 {
        return Ok(None);
    }
    Ok(Some(analyze_window(&samples, ch, format.sample_rate)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn equal_power_crossfade_envelope_keeps_power_constant() {
        let mut plan = TransitionPlan::gapless(TransitionLogEntry::default());
        plan.strategy = TransitionStrategy::Crossfade;
        plan.overlap_frames = 1000;
        plan.fade_in_frames = 1000;
        plan.fade_out_frames = 1000;
        plan.b_entry_delay_frames = 0;
        // Uncorrelated unit-power decks: ga^2 + gb^2 must stay 1 across the fade.
        for i in 0..=1000 {
            let local = i as f32;
            let (ga, gb) = overlap_gains(&plan, local, 1000.0);
            let power = ga * ga + gb * gb;
            assert!(
                (power - 1.0).abs() < 1e-4,
                "local {local}: ga={ga} gb={gb} power={power}"
            );
        }
        let (ga0, gb0) = overlap_gains(&plan, 0.0, 1000.0);
        assert!((ga0 - 1.0).abs() < 1e-6 && gb0.abs() < 1e-6);
        let (ga1, gb1) = overlap_gains(&plan, 1000.0, 1000.0);
        assert!(ga1.abs() < 1e-3 && (gb1 - 1.0).abs() < 1e-6);
        let (gam, gbm) = overlap_gains(&plan, 500.0, 1000.0);
        assert!((gam - std::f32::consts::FRAC_1_SQRT_2).abs() < 1e-3);
        assert!((gbm - std::f32::consts::FRAC_1_SQRT_2).abs() < 1e-3);
    }

    #[test]
    fn beat_align_entry_delay_holds_until_b_enters_then_rises() {
        let mut plan = TransitionPlan::gapless(TransitionLogEntry::default());
        plan.strategy = TransitionStrategy::BeatAlign;
        plan.overlap_frames = 2000;
        plan.fade_out_frames = 2000;
        plan.fade_in_frames = 1000;
        plan.b_entry_delay_frames = 1000;
        let (_, gb_before) = overlap_gains(&plan, 500.0, 2000.0);
        assert_eq!(gb_before, 0.0, "B must be silent before its entry delay");
        let (_, gb_start) = overlap_gains(&plan, 1000.0, 2000.0);
        assert!(gb_start.abs() < 1e-6);
        let (ga_before, _) = overlap_gains(&plan, 500.0, 2000.0);
        assert!(
            (ga_before - 0.9239).abs() < 1e-3,
            "A fades slowly from the start: {ga_before}"
        );
    }

    #[test]
    fn high_pass_and_low_pass_filters_attenuate_their_stop_bands() {
        let sr = 48_000.0;
        let n = 48_000usize;
        let run = |mut filt: Biquad, freq: f64| -> f64 {
            let mut power = 0.0f64;
            for i in 0..n {
                let x = (2.0 * std::f64::consts::PI * freq * i as f64 / sr).sin();
                let y = filt.process(x);
                if i > n / 10 {
                    power += y * y;
                }
            }
            power / (n - n / 10) as f64
        };
        // Each measurement uses its own filter instance (independent state).
        let lp_at_80 = run(Biquad::low_pass(400.0, sr, 0.707), 80.0);
        let lp_at_2000 = run(Biquad::low_pass(400.0, sr, 0.707), 2000.0);
        let hp_at_80 = run(Biquad::high_pass(400.0, sr, 0.707), 80.0);
        let hp_at_2000 = run(Biquad::high_pass(400.0, sr, 0.707), 2000.0);
        let lp_reject_db = 10.0 * (lp_at_2000 / lp_at_80).log10();
        let hp_reject_db = 10.0 * (hp_at_80 / hp_at_2000).log10();
        assert!(
            lp_reject_db < -12.0,
            "low-pass must attenuate 2 kHz by >= 12 dB relative to 80 Hz: {lp_reject_db} dB"
        );
        assert!(
            hp_reject_db < -12.0,
            "high-pass must attenuate 80 Hz by >= 12 dB relative to 2 kHz: {hp_reject_db} dB"
        );
    }
    // ── T3: mixing anti-clipping (limiter ceiling) at the engine level ──
    // Two full-scale decks (A: 1 kHz, B: 1.1 kHz at amplitude 1.0) crossfaded;
    // the summed output must never exceed -0.3 dBFS.

    fn test_queue(capacity_frames: usize) -> SharedPcmQueue {
        SharedPcmQueue::new(
            PcmFormat {
                sample_rate: 48_000,
                channels: 2,
            },
            capacity_frames,
        )
    }

    fn drain_queue_into(queue: &SharedPcmQueue, out: &mut Vec<f32>) {
        let ch = usize::from(queue.format().channels.max(1));
        let mut buf = vec![0.0f32; 8192 * ch];
        loop {
            let frames = queue.pop_interleaved(&mut buf);
            if frames == 0 {
                break;
            }
            out.extend_from_slice(&buf[..frames * ch]);
        }
    }

    #[test]
    fn t3_full_scale_crossfade_never_exceeds_minus_point_three_dbfs() {
        // Engine-level: single 48 kHz stereo WAV cache, B armed from a WAV cache switched in later.
        let a_bytes = wav_bytes_full_scale(48_000, 2, 1.2, 1000.0, 1.0);
        let b_bytes = wav_bytes_full_scale(48_000, 2, 1.2, 1100.0, 1.0);
        let a = cache_from("t3-a", &a_bytes);
        let b = cache_from("t3-b", &b_bytes);
        let format = PcmFormat {
            sample_rate: 48_000,
            channels: 2,
        };
        let queue = test_queue(96_000);
        let options = MixOptions {
            mode: MixMode::AutoMix,
            ..MixOptions::default()
        };
        let mut engine = MixEngine::new(format, queue.clone(), options);
        engine
            .open_stream(a, Some("wav".into()), None, 0, PaddingTrim::default(), None)
            .unwrap();
        engine.play();
        // Let the engine buffer a little, then arm B from a local path for analysis.
        let path_a = std::env::temp_dir().join(format!("kunyin-t3-a-{}.wav", std::process::id()));
        let path_b = std::env::temp_dir().join(format!("kunyin-t3-b-{}.wav", std::process::id()));
        std::fs::write(&path_a, &a_bytes).unwrap();
        std::fs::write(&path_b, &b_bytes).unwrap();
        // Explicit arm: both full-scale; force an equal-power crossfade plan.
        let mut plan = TransitionPlan::gapless(TransitionLogEntry {
            strategy: "crossfade".into(),
            outcome: "planned".into(),
            ..Default::default()
        });
        plan.strategy = TransitionStrategy::Crossfade;
        let overlap = 24_000u64; // 0.5 s
        plan.overlap_frames = overlap;
        plan.fade_in_frames = overlap;
        plan.fade_out_frames = overlap;
        plan.audible_switch_offset = overlap / 2;
        plan.b_entry_delay_frames = 0;
        plan.gain_a = 1.0;
        plan.gain_b = 1.0;
        engine.arm_cached_with_plan(b, 1, format, Some(57_600), plan);
        let mut pcm: Vec<f32> = Vec::new();
        let deadline = std::time::Instant::now() + Duration::from_secs(20);
        loop {
            engine.tick_successor();
            engine.tick_successor();
            let _ = engine.pump(1024);
            drain_queue_into(&queue, &mut pcm);
            engine.refresh_audible();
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
        engine.tick_successor();
        let _ = engine.pump(1024);
        drain_queue_into(&queue, &mut pcm);
        let _ = std::fs::remove_file(&path_a);
        let _ = std::fs::remove_file(&path_b);
        let peak = pcm.iter().fold(0.0f32, |m, v| m.max(v.abs()));
        let ceiling = 10.0f32.powf(-0.3 / 20.0);
        assert!(
            pcm.len() > 10_000,
            "not enough audio: {} samples",
            pcm.len()
        );
        assert!(
            peak <= ceiling + 1e-3,
            "peak {peak} exceeds ceiling {ceiling}"
        );
        assert_eq!(engine.transitions_completed, 1);
        assert_eq!(engine.audible_track_id(), Some(1));
        let snapshot = engine.limiter_snapshot();
        assert!(snapshot.limited_frames > 0, "limiter did not engage");
    }

    fn wav_bytes_full_scale(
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

    fn cache_from(id: &str, bytes: &[u8]) -> Arc<Mutex<StreamCache>> {
        let cache = Arc::new(Mutex::new(StreamCache::new(id, 16 * 1024 * 1024, None)));
        {
            let mut c = cache.lock().unwrap();
            c.set_total_length(bytes.len() as u64);
            c.write_chunk(0, bytes).unwrap();
        }
        cache
    }

    // ── T4: BeatAlign alignment precision (15 ms) with synthetic click tracks ──

    fn click_wav_bytes(
        sample_rate: u32,
        bpm: f32,
        seconds: f32,
        phase_ms: f32,
        click_freq: f32,
    ) -> Vec<u8> {
        let channels = 2u16;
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
        let mut samples = vec![0.0f32; frames];
        let period = 60.0 / bpm;
        let mut t = phase_ms / 1000.0;
        while t < seconds {
            let start = (t * sample_rate as f32) as usize;
            let len = ((0.010 * sample_rate as f32) as usize).min(frames.saturating_sub(start));
            for (i, slot) in samples[start..start + len].iter_mut().enumerate() {
                let env = (-(i as f32) / (0.0025 * sample_rate as f32)).exp();
                *slot += 0.7
                    * env
                    * (2.0 * std::f32::consts::PI * click_freq * i as f32 / sample_rate as f32)
                        .sin();
            }
            t += period;
        }
        for s in &samples {
            let v = (s.clamp(-1.0, 1.0) * i16::MAX as f32) as i16;
            for _ in 0..channels {
                bytes.extend_from_slice(&v.to_le_bytes());
            }
        }
        bytes
    }

    /// Detect click onset times (ms) in an interleaved stereo buffer by threshold
    /// Goertzel band power at `freq` over a window of interleaved stereo samples.
    fn goertzel_power(
        pcm: &[f32],
        start_frame: usize,
        frames: usize,
        freq: f32,
        sample_rate: u32,
    ) -> f32 {
        let n = frames.min(pcm.len() / 2 - start_frame) as f32;
        if n <= 1.0 {
            return 0.0;
        }
        let w = 2.0 * std::f32::consts::PI * freq / sample_rate as f32;
        let coeff = 2.0 * w.cos();
        let (mut s1, mut s2) = (0.0f32, 0.0f32);
        for i in 0..n as usize {
            let x = pcm[(start_frame + i) * 2];
            let s0 = x + coeff * s1 - s2;
            s2 = s1;
            s1 = s0;
        }
        (s1 * s1 + s2 * s2 - coeff * s1 * s2) / (n * n)
    }

    /// Onset detector for one frequency band: returns the first sample-time (ms) of
    /// each burst whose band power crosses `threshold`, with a `min_gap_ms` refractory.
    fn detect_band_onsets(
        pcm: &[f32],
        sample_rate: u32,
        band_hz: f32,
        min_gap_ms: f32,
        threshold: f32,
    ) -> Vec<f32> {
        let window = (0.012 * sample_rate as f32) as usize;
        let step = (0.001 * sample_rate as f32) as usize;
        let frames = pcm.len() / 2;
        let mut onsets = Vec::new();
        let mut last: Option<usize> = None;
        let min_gap = (min_gap_ms * sample_rate as f32 / 1000.0) as usize;
        let mut frame = 0usize;
        while frame + window < frames {
            if last.map(|l| frame >= l + min_gap).unwrap_or(true) {
                let power = goertzel_power(pcm, frame, window, band_hz, sample_rate);
                if power > threshold {
                    onsets.push(frame as f32 * 1000.0 / sample_rate as f32);
                    last = Some(frame);
                    frame += min_gap;
                    continue;
                }
            }
            frame += step;
        }
        onsets
    }

    #[test]
    fn t4_beat_align_lands_click_grid_within_15ms() {
        // A = 120 BPM @ 48k (2 kHz clicks every 500 ms from 0); B = 124 BPM @ 48k
        // (3 kHz clicks, first at 40 ms then every 483.87 ms). Plan: 2 s overlap
        // ending at A's 3 s end (start 1000 ms); B nudged to 120/124 speed so its
        // clicks land on A's 500 ms grid, then ramps back to 1.0x.
        let sr = 48_000u32;
        let a_bytes = click_wav_bytes(sr, 120.0, 3.0, 0.0, 2000.0);
        let b_bytes = click_wav_bytes(sr, 124.0, 4.0, 40.0, 3000.0);
        let format = PcmFormat {
            sample_rate: sr,
            channels: 2,
        };
        let queue = test_queue(96_000);
        let options = MixOptions {
            mode: MixMode::AutoMix,
            ..MixOptions::default()
        };
        let mut engine = MixEngine::new(format, queue.clone(), options);
        engine
            .open_stream(
                cache_from("t4-a", &a_bytes),
                Some("wav".into()),
                None,
                0,
                PaddingTrim::default(),
                None,
            )
            .unwrap();
        engine.play();
        let bpm_a = 120.0f32;
        let bpm_b = 124.0f32;
        let speed = bpm_a / bpm_b;
        let overlap_frames = (sr as u64) * 2;
        let period_b = 60_000.0 / bpm_b;
        // B click n=2 occurs in output time at (40 + 2*period_b)/speed ms after B enters.
        // Choose the entry delay so that this click lands on the local 1000 ms grid line.
        let t_out_2 = (40.0 + 2.0 * period_b) / speed;
        let entry_delay_ms = (1_000.0f32 - t_out_2).rem_euclid(500.0);
        let entry_delay_frames = (entry_delay_ms * sr as f32 / 1000.0).round() as u64;
        let fade_in_frames = overlap_frames - entry_delay_frames;
        let mut plan = TransitionPlan::gapless(TransitionLogEntry {
            strategy: "beatAlign".into(),
            outcome: "planned".into(),
            ..Default::default()
        });
        plan.strategy = TransitionStrategy::BeatAlign;
        plan.overlap_frames = overlap_frames;
        plan.b_entry_delay_frames = entry_delay_frames;
        plan.fade_in_frames = fade_in_frames;
        plan.fade_out_frames = overlap_frames;
        plan.b_speed = speed;
        plan.tempo_adjust = true;
        plan.bass_swap = false;
        plan.audible_switch_offset = entry_delay_frames;
        plan.b_ramp_back_frames = (sr as u64) / 2;
        plan.gain_a = 1.0;
        plan.gain_b = 1.0;
        engine.arm_cached_with_plan(
            cache_from("t4-b", &b_bytes),
            1,
            format,
            Some((4.0 * sr as f32) as u64),
            plan,
        );
        let mut pcm: Vec<f32> = Vec::new();
        let deadline = std::time::Instant::now() + Duration::from_secs(30);
        loop {
            engine.tick_successor();
            let _ = engine.pump(1024);
            drain_queue_into(&queue, &mut pcm);
            engine.refresh_audible();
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
        engine.tick_successor();
        let _ = engine.pump(1024);
        drain_queue_into(&queue, &mut pcm);
        assert_eq!(engine.transitions_completed, 1);
        // A's 2 kHz clicks and B's 3 kHz clicks live in distinct bands.
        let a_onsets = detect_band_onsets(&pcm, sr, 2000.0, 300.0, 0.0006);
        let b_onsets = detect_band_onsets(&pcm, sr, 3000.0, 300.0, 0.0006);
        let overlap_start_ms = 1000.0f32;
        let overlap_end_ms = overlap_start_ms + 2000.0;
        let b_in_overlap: Vec<f32> = b_onsets
            .iter()
            .cloned()
            .filter(|t| *t >= overlap_start_ms && *t <= overlap_end_ms)
            .collect();
        let a_in_overlap: Vec<f32> = a_onsets
            .iter()
            .cloned()
            .filter(|t| *t >= overlap_start_ms && *t < overlap_end_ms)
            .collect();
        assert!(
            a_in_overlap.len() >= 3,
            "expected at least 3 A clicks inside the overlap, got {:?}",
            a_in_overlap
        );
        assert!(
            b_in_overlap.len() >= 3,
            "expected at least 3 B clicks inside the overlap, got {:?} (all B: {:?})",
            b_in_overlap,
            b_onsets
        );
        // Every B click inside the overlap must land within 15 ms of A's 500 ms grid.
        let mut worst = 0.0f32;
        for t in &b_in_overlap {
            let rel = (t - overlap_start_ms) % 500.0;
            let err = rel.min(500.0 - rel);
            worst = worst.max(err);
        }
        assert!(
            worst <= 15.0,
            "B clicks off A's grid by {worst} ms: {:?} (A: {:?})",
            b_in_overlap,
            a_in_overlap
        );
        // After the overlap B runs at 1.0x (124 BPM): spacing ≈ 483.87 ms.
        let tail_b: Vec<f32> = b_onsets
            .iter()
            .cloned()
            .filter(|t| *t >= overlap_end_ms + 1_000.0)
            .collect();
        assert!(
            tail_b.len() >= 2,
            "expected B clicks after settling: {:?}",
            b_onsets
        );
        let spacing = tail_b[tail_b.len() - 1] - tail_b[tail_b.len() - 2];
        assert!(
            (spacing - 60_000.0 / 124.0).abs() < 12.0,
            "after the overlap B should run at 1.0x (spacing ≈ 483.9 ms), got {spacing} ms: {:?}",
            tail_b
        );
    }

    fn crossfade_plan_for(overlap_frames: u64) -> TransitionPlan {
        let mut plan = TransitionPlan::gapless(TransitionLogEntry {
            strategy: "crossfade".into(),
            outcome: "planned".into(),
            ..Default::default()
        });
        plan.strategy = TransitionStrategy::Crossfade;
        plan.overlap_frames = overlap_frames;
        plan.fade_in_frames = overlap_frames;
        plan.fade_out_frames = overlap_frames;
        plan.b_entry_delay_frames = 0;
        plan.audible_switch_offset = overlap_frames / 2;
        plan.gain_a = 1.0;
        plan.gain_b = 1.0;
        plan
    }

    fn run_engine_until(
        engine: &mut MixEngine,
        queue: &SharedPcmQueue,
        pcm: &mut Vec<f32>,
        min_frames: usize,
        max_ms: u64,
    ) {
        let deadline = std::time::Instant::now() + Duration::from_millis(max_ms);
        loop {
            engine.tick_successor();
            let _ = engine.pump(512);
            drain_queue_into(queue, pcm);
            engine.refresh_audible();
            if pcm.len() / 2 >= min_frames {
                break;
            }
            assert_ne!(engine.phase_name(), "error", "{:?}", engine.error_message());
            assert!(
                std::time::Instant::now() < deadline,
                "engine stalled: {}",
                engine.drain_summary()
            );
            thread::sleep(Duration::from_millis(1));
        }
    }

    #[test]
    fn t5_cancel_during_crossfade_drops_incoming_track_and_keeps_a_playing() {
        let sr = 48_000u32;
        let format = PcmFormat {
            sample_rate: sr,
            channels: 2,
        };
        let queue = test_queue(96_000);
        let options = MixOptions {
            mode: MixMode::AutoMix,
            ..MixOptions::default()
        };
        let mut engine = MixEngine::new(format, queue.clone(), options);
        let a_bytes = wav_bytes_full_scale(sr, 2, 2.0, 1000.0, 0.5);
        let b_bytes = wav_bytes_full_scale(sr, 2, 2.0, 2500.0, 0.5);
        engine
            .open_stream(
                cache_from("t5a-a", &a_bytes),
                Some("wav".into()),
                None,
                0,
                PaddingTrim::default(),
                None,
            )
            .unwrap();
        engine.play();
        // Crossfade window [1.0 s, 2.0 s): overlap 1.0 s ending at A's 2.0 s end.
        let overlap = sr as u64; // 48000 frames
        engine.arm_cached_with_plan(
            cache_from("t5a-b", &b_bytes),
            1,
            format,
            Some(2 * sr as u64),
            crossfade_plan_for(overlap),
        );
        let mut pcm: Vec<f32> = Vec::new();
        // Run until 0.25 s into the overlap (1.25 s output): B (2.5 kHz) is now clearly present
        // and the audible switch (overlap midpoint, 1.5 s) has not happened yet.
        run_engine_until(&mut engine, &queue, &mut pcm, 60_000, 20_000);
        assert_eq!(
            engine.transition_snapshot().map(|t| t.state),
            Some("running".to_string())
        );
        let mid_slice_start = pcm.len() / 2 - 4_800; // last 100 ms
        let power_b_mid = goertzel_power(&pcm, mid_slice_start, 4_800, 2500.0, sr);
        let power_a_mid = goertzel_power(&pcm, mid_slice_start, 4_800, 1000.0, sr);
        assert!(
            power_b_mid > power_a_mid * 0.01,
            "B should be audible mid-crossfade: b={power_b_mid} a={power_a_mid}"
        );
        assert_eq!(
            engine.audible_track_id(),
            Some(0),
            "switch happens at the midpoint of the overlap"
        );
        // Cancel mid-transition (what a seek / skip does in the sink).
        engine.cancel_transition("seek");
        assert!(engine.transition_snapshot().is_none());
        assert_eq!(engine.transitions_cancelled, 1);
        assert_eq!(
            engine.audible_track_id(),
            Some(0),
            "A stays the audible track after cancelling"
        );
        // Pump 0.3 s more: only A (1 kHz) may be emitted; the incoming 2.5 kHz track must be gone.
        let mut after: Vec<f32> = Vec::new();
        let deadline = std::time::Instant::now() + Duration::from_secs(10);
        while after.len() / 2 < (sr as usize * 3) / 10 {
            let _ = engine.pump(1024);
            drain_queue_into(&queue, &mut after);
            engine.refresh_audible();
            assert_ne!(engine.phase_name(), "error", "{:?}", engine.error_message());
            assert!(
                std::time::Instant::now() < deadline,
                "engine stalled after cancel"
            );
            thread::sleep(Duration::from_millis(1));
        }
        // Skip the first 100 ms (limiter look-ahead latency + tail of overlap already in flight).
        let check_start = (sr as usize) / 10;
        let check_frames = (sr as usize) / 8;
        let power_b_after = goertzel_power(&after, check_start, check_frames, 2500.0, sr);
        let power_a_after = goertzel_power(&after, check_start, check_frames, 1000.0, sr);
        assert!(
            power_a_after > 0.005,
            "A must keep playing after the cancel: {power_a_after}"
        );
        assert!(
            power_b_after < power_a_after * 0.005,
            "incoming track leaked after cancel: b={power_b_after} a={power_a_after}"
        );
        // Let A finish naturally: Ended with no transition completed and no errors.
        let mut rest: Vec<f32> = Vec::new();
        let deadline = std::time::Instant::now() + Duration::from_secs(10);
        loop {
            let _ = engine.pump(1024);
            drain_queue_into(&queue, &mut rest);
            engine.refresh_audible();
            if engine.phase_name() == "ended" {
                break;
            }
            assert_ne!(engine.phase_name(), "error", "{:?}", engine.error_message());
            assert!(
                std::time::Instant::now() < deadline,
                "engine never ended: {}",
                engine.drain_summary()
            );
            thread::sleep(Duration::from_millis(1));
        }
        assert_eq!(engine.transitions_completed, 0);
        assert_eq!(engine.audible_track_id(), Some(0));
    }

    #[test]
    fn t5_rearm_during_prefetch_replaces_target_and_skip_cancels_it() {
        let sr = 48_000u32;
        let format = PcmFormat {
            sample_rate: sr,
            channels: 2,
        };
        let queue = test_queue(96_000);
        let options = MixOptions {
            mode: MixMode::AutoMix,
            ..MixOptions::default()
        };
        let mut engine = MixEngine::new(format, queue.clone(), options);
        let a_bytes = wav_bytes_full_scale(sr, 2, 1.0, 1000.0, 0.4);
        let b_bytes = wav_bytes_full_scale(sr, 2, 1.0, 2500.0, 0.4);
        let c_bytes = wav_bytes_full_scale(sr, 2, 1.0, 3500.0, 0.4);
        engine
            .open_stream(
                cache_from("t5b-a", &a_bytes),
                Some("wav".into()),
                None,
                0,
                PaddingTrim::default(),
                None,
            )
            .unwrap();
        engine.play();
        // 1) Arm B, then immediately re-arm C before the look-ahead window: C must win.
        let b_cache = cache_from("t5b-b", &b_bytes);
        let c_cache = cache_from("t5b-c", &c_bytes);
        engine.arm_cached_with_plan(
            b_cache.clone(),
            1,
            format,
            Some(sr as u64),
            crossfade_plan_for(sr as u64 / 2),
        );
        engine.arm_cached_with_plan(
            c_cache.clone(),
            2,
            format,
            Some(sr as u64),
            crossfade_plan_for(sr as u64 / 2),
        );
        // 2) Then cancel everything (a skip / queueNext(null)).
        engine.cancel_transition("skip");
        assert!(engine.transition_snapshot().is_none());
        assert!(!engine.is_armed());
        // Run to the natural end: A alone, no transition, B/C never audible.
        let mut pcm: Vec<f32> = Vec::new();
        let deadline = std::time::Instant::now() + Duration::from_secs(10);
        loop {
            engine.tick_successor();
            let _ = engine.pump(1024);
            drain_queue_into(&queue, &mut pcm);
            engine.refresh_audible();
            if engine.phase_name() == "ended" {
                break;
            }
            assert_ne!(engine.phase_name(), "error", "{:?}", engine.error_message());
            assert!(
                std::time::Instant::now() < deadline,
                "engine never ended: {}",
                engine.drain_summary()
            );
            thread::sleep(Duration::from_millis(1));
        }
        assert_eq!(engine.transitions_completed, 0);
        assert_eq!(engine.transitions_cancelled, 1);
        let frames = pcm.len() / 2;
        // Only A's duration (1 s → 48000 frames ± limiter latency edge).
        assert!(
            frames.abs_diff(48_000) <= 200,
            "expected ~48000 frames, got {frames}"
        );
        let pb = goertzel_power(&pcm, 4_800, 16_000, 2500.0, sr);
        let pc = goertzel_power(&pcm, 4_800, 16_000, 3500.0, sr);
        assert!(
            pb < 1e-4 && pc < 1e-4,
            "cancelled successors leaked: b={pb} c={pc}"
        );
    }

    #[test]
    fn t5_seek_mid_crossfade_restarts_cleanly_at_target() {
        let sr = 48_000u32;
        let format = PcmFormat {
            sample_rate: sr,
            channels: 2,
        };
        let queue = test_queue(96_000);
        let options = MixOptions {
            mode: MixMode::AutoMix,
            ..MixOptions::default()
        };
        let mut engine = MixEngine::new(format, queue.clone(), options);
        let a_bytes = wav_bytes_full_scale(sr, 2, 2.0, 1000.0, 0.5);
        let b_bytes = wav_bytes_full_scale(sr, 2, 2.0, 2500.0, 0.5);
        engine
            .open_stream(
                cache_from("t5c-a", &a_bytes),
                Some("wav".into()),
                None,
                0,
                PaddingTrim::default(),
                None,
            )
            .unwrap();
        engine.play();
        engine.arm_cached_with_plan(
            cache_from("t5c-b", &b_bytes),
            1,
            format,
            Some(2 * sr as u64),
            crossfade_plan_for(sr as u64),
        );
        let mut pcm: Vec<f32> = Vec::new();
        run_engine_until(&mut engine, &queue, &mut pcm, 60_000, 20_000);
        assert!(engine.transition_snapshot().is_some());
        // Seek to 0.5 s while the crossfade is running (what seek_ms does on the mix path).
        engine.cancel_transition("seek");
        let _ = engine.pump(1024);
        drain_queue_into(&queue, &mut pcm);
        // The sink flushes the endpoint queue on seek; emulate that and restart the deck.
        let consumed_before = queue.consumed_frames();
        queue.clear();
        engine.seek_restart(500).unwrap();
        engine.play();
        // Position restarts at 500 ms (within a small tolerance for the limiter look-ahead).
        let snapshot_after = {
            engine.tick_successor();
            let deadline = std::time::Instant::now() + Duration::from_secs(10);
            let mut fresh: Vec<f32> = Vec::new();
            loop {
                let _ = engine.pump(1024);
                drain_queue_into(&queue, &mut fresh);
                engine.refresh_audible();
                if fresh.len() / 2 >= 4_800 {
                    break;
                }
                assert_ne!(engine.phase_name(), "error", "{:?}", engine.error_message());
                assert!(
                    std::time::Instant::now() < deadline,
                    "no audio after seek: {}",
                    engine.drain_summary()
                );
                thread::sleep(Duration::from_millis(1));
            }
            (fresh, engine.position_ms(), engine.audible_track_id())
        };
        let (fresh, position_ms, audible) = snapshot_after;
        assert_eq!(
            audible,
            Some(0),
            "after a seek the outgoing track is audible again"
        );
        // The position is measured from consumed frames: the 500 ms seek target plus whatever
        // has already been drained from the restarted deck (fresh frames).
        let fresh_ms = (fresh.len() / 2) as u64 * 1000 / u64::from(sr);
        assert!(
        position_ms >= 480 && position_ms <= 500 + fresh_ms + 60,
        "position should start at the 500 ms seek target plus drained audio ({fresh_ms} ms), got {position_ms}"
    );
        let power_a = goertzel_power(&fresh, 0, fresh.len() / 2, 1000.0, sr);
        let power_b = goertzel_power(&fresh, 0, fresh.len() / 2, 2500.0, sr);
        assert!(power_a > 0.005, "A audio missing after seek: {power_a}");
        assert!(
            power_b < power_a * 0.002,
            "old incoming track leaked after seek: b={power_b} a={power_a}"
        );
        // The new position must be < the old consumed position (it moved back to 500 ms).
        assert!(
            consumed_before > 60_000,
            "sanity: we were past 1.25 s before the seek"
        );
        // No armed successor remains; A plays to the end alone.
        let mut rest: Vec<f32> = Vec::new();
        let deadline = std::time::Instant::now() + Duration::from_secs(15);
        loop {
            engine.tick_successor();
            let _ = engine.pump(1024);
            drain_queue_into(&queue, &mut rest);
            engine.refresh_audible();
            if engine.phase_name() == "ended" {
                break;
            }
            assert_ne!(engine.phase_name(), "error", "{:?}", engine.error_message());
            assert!(
                std::time::Instant::now() < deadline,
                "engine never ended after seek: {}",
                engine.drain_summary()
            );
            thread::sleep(Duration::from_millis(1));
        }
        assert_eq!(engine.transitions_completed, 0);
        assert_eq!(engine.transitions_cancelled, 1);
        // Remaining A audio after the seek: ~1.5 s (2.0 − 0.5) → about 72000 frames ± edges.
        let rest_frames = fresh.len() / 2 + rest.len() / 2;
        assert!(
            // Decoder seek granularity (packet boundary) can leave up to ~25 ms extra.
            (rest_frames as i64 - 72_000).abs() <= 1_500,
            "expected about 72000 frames after the 500 ms seek, got {rest_frames}"
        );
        let leaked_b = goertzel_power(
            &rest,
            (rest.len() / 2).saturating_sub(9_600),
            9_600,
            2500.0,
            sr,
        );
        let tail_a = goertzel_power(
            &rest,
            (rest.len() / 2).saturating_sub(9_600),
            9_600,
            1000.0,
            sr,
        );
        assert!(
            leaked_b < tail_a * 0.002,
            "incoming track leaked into the restarted playback: b={leaked_b} a={tail_a}"
        );
    }
}
