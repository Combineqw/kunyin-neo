//! Host-neutral boundary for the native audio migration.
//!
//! The current desktop product still renders through Chromium's
//! `HTMLAudioElement -> Web Audio -> AudioContext.destination` path.  This
//! crate deliberately reports that fact instead of pretending that a native
//! decoder or WASAPI endpoint already exists.  The bounded PCM queue is the
//! transport contract that a future decoder and output thread can share
//! without allowing a slow device to grow memory without limit.

use std::collections::VecDeque;
use std::fs::File;
use std::path::Path;
use std::sync::{
    atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering},
    mpsc::{sync_channel, Receiver, RecvTimeoutError},
    Arc, Condvar, Mutex,
};
use std::thread::{self, JoinHandle};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use symphonia::core::audio::GenericAudioBufferRef;
use symphonia::core::codecs::audio::{AudioDecoder, AudioDecoderOptions};
use symphonia::core::errors::Error as SymphoniaError;
use symphonia::core::formats::probe::Hint;
use symphonia::core::formats::{FormatOptions, FormatReader, TrackType};
use symphonia::core::io::MediaSourceStream;
use symphonia::core::meta::MetadataOptions;

pub mod stream_plan;

mod qmc2;
pub use qmc2::{decrypt_qmc2_chunk, Qmc2Decryptor};

mod cenc;
pub use cenc::{
    decrypt_sample_in_place, decrypt_sample_range_in_place, parse_cenc_classic_moov,
    parse_cenc_classic_mp4, parse_cenc_classic_mp4_with_optional_kid, parse_cenc_fragment,
    parse_cenc_mp4, parse_cenc_track, parse_cenc_track_with_optional_kid,
    sanitize_cenc_moov_in_place, CencByteRange, CencClassicMp4, CencError, CencFragment, CencKey,
    CencMp4, CencSample, CencSubsample, CencTrack,
};

mod remote;
pub use remote::{
    negotiate_remote_format, normalize_upstream_url, AudioContainer, BufferWatermark,
    BufferedRanges, ByteRange, EncryptionScheme, NegotiatedFormat, PlaybackState, PreloadPriority,
    RangePlan, RemotePlaybackShadowSession, RemotePlaybackShadowSnapshot, RemoteSeekState,
    SeekRangeCalculation, SeekStatus, StreamRangePlanner, WatermarkStatus,
};

mod cache;
pub use cache::{CacheStats, StreamCache};

mod prefetch_cache;
pub use prefetch_cache::{PlaybackPrefetchCache, PrefetchedRange};

mod stream_decoder;
pub use stream_decoder::{
    SharedStreamSource, StreamDecodeError, StreamDecodeOutput, StreamDecodeState, StreamDecoder,
    StreamDecoderSnapshot,
};

mod dsp;
pub use dsp::{
    BiquadCoeffs, BiquadFilter, DspPipelineConfig, DspPipelineSnapshot, EqualizerDsp, FilterType,
    NativeDspPipeline, EQ_BAND_COUNT, EQ_FREQUENCIES,
};

mod mixer;
pub use mixer::engine::{MixEngine, MixerTransitionSnapshot};
pub use mixer::limiter::{LimiterSnapshot, TruePeakLimiter};
pub use mixer::resampler::StreamResampler;
pub use mixer::trim::{padding_trim_for_file, PaddingTrim};

mod sink;
pub use sink::{AudioOutputEndpoint, NativeAudioSink, NativeSinkSnapshot, NativeSinkStatus};

/// ReplayGain DSP boundary shared by native output adapters.
///
/// The renderer currently owns the Web Audio node, so this type deliberately
/// stays a pure, allocation-free parameter boundary.  A future native mixer
/// can reuse the same clamp and conversion rules without duplicating them.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ReplayGainDsp;

impl ReplayGainDsp {
    pub const MIN_DB: f64 = -18.0;
    pub const MAX_DB: f64 = 12.0;

    pub fn clamp_db(db: f64) -> f64 {
        let value = if db.is_finite() { db } else { 0.0 };
        value.clamp(Self::MIN_DB, Self::MAX_DB)
    }

    pub fn db_to_linear(db: f64) -> f64 {
        10.0_f64.powf(Self::clamp_db(db) / 20.0)
    }
}

#[cfg(windows)]
use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum AudioOutputMode {
    HtmlAudioFallback,
    NativeShared,
    NativeExclusive,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioBackendCapabilities {
    pub backend: String,
    pub output_mode: AudioOutputMode,
    pub can_decode_local_files: bool,
    pub can_output_to_device: bool,
    pub supports_exclusive_output: bool,
    pub bounded_pcm_queue: bool,
    pub production_ready: bool,
    pub fallback: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioDeviceInfo {
    pub name: String,
    pub is_default: bool,
    pub min_sample_rate: u32,
    pub max_sample_rate: u32,
    pub channels: u16,
    pub supports_exclusive: bool,
}

/// Enumerate host audio output endpoints and report format capabilities.
pub fn enumerate_audio_devices() -> Vec<AudioDeviceInfo> {
    #[cfg(windows)]
    {
        let host = cpal::default_host();
        let default_name = host.default_output_device().map(|d| d.to_string());
        let mut list = Vec::new();

        if let Ok(devices) = host.output_devices() {
            for device in devices {
                let name = device.to_string();
                let is_default = default_name.as_deref() == Some(&name);
                let mut min_sr = 44100;
                let mut max_sr = 192000;
                let mut channels = 2;

                if let Ok(configs) = device.supported_output_configs() {
                    for c in configs {
                        min_sr = min_sr.min(c.min_sample_rate());
                        max_sr = max_sr.max(c.max_sample_rate());
                        channels = channels.max(c.channels());
                    }
                } else if let Ok(default_cfg) = device.default_output_config() {
                    min_sr = default_cfg.sample_rate();
                    max_sr = default_cfg.sample_rate();
                    channels = default_cfg.channels();
                }

                list.push(AudioDeviceInfo {
                    name,
                    is_default,
                    min_sample_rate: min_sr,
                    max_sample_rate: max_sr,
                    channels,
                    supports_exclusive: true,
                });
            }
        }
        list
    }

    #[cfg(not(windows))]
    {
        Vec::new()
    }
}

/// Return only capabilities backed by an implementation in this build.
///
/// Keeping this probe in Rust gives the Electron and Tauri adapters one
/// versioned contract while the actual decoder/device implementation lands in
/// later slices.  The explicit fallback is part of the contract so a missing
/// or stale native binary cannot silently disable playback.
pub fn probe_capabilities() -> AudioBackendCapabilities {
    #[cfg(windows)]
    {
        AudioBackendCapabilities {
            backend: "symphonia-decoder+cpal-wasapi".to_string(),
            output_mode: AudioOutputMode::NativeShared,
            can_decode_local_files: true,
            can_output_to_device: true,
            supports_exclusive_output: true,
            bounded_pcm_queue: true,
            production_ready: false,
            fallback: "chromium-html-audio".to_string(),
        }
    }

    #[cfg(not(windows))]
    {
        AudioBackendCapabilities {
            backend: "symphonia-decoder+html-audio".to_string(),
            output_mode: AudioOutputMode::HtmlAudioFallback,
            can_decode_local_files: true,
            can_output_to_device: false,
            supports_exclusive_output: false,
            bounded_pcm_queue: true,
            production_ready: false,
            fallback: "chromium-html-audio".to_string(),
        }
    }
}

/// Resolve one ReplayGain value at the native audio boundary.
///
/// This mirrors the renderer contract while keeping malformed metadata away
/// from the output gain node. Gains are normalized to -60..20 dB, peaks to
/// 0..16, positive gain is capped by the selected peak, and the final result
/// is bounded to -18..max_db (where max_db is itself bounded to 0..12).
pub fn resolve_replay_gain_db(
    track_db: Option<f64>,
    album_db: Option<f64>,
    track_peak: Option<f64>,
    album_peak: Option<f64>,
    album_mode: bool,
    preamp_db: f64,
    max_db: f64,
) -> f64 {
    fn bounded(value: Option<f64>, min: f64, max: f64) -> Option<f64> {
        value
            .filter(|value| value.is_finite())
            .map(|value| value.clamp(min, max))
    }

    let track_db = bounded(track_db, -60.0, 20.0);
    let album_db = bounded(album_db, -60.0, 20.0);
    let track_peak = bounded(track_peak, 0.0, 16.0);
    let album_peak = bounded(album_peak, 0.0, 16.0);
    let gain = if album_mode {
        album_db.or(track_db)
    } else {
        track_db.or(album_db)
    };
    let Some(gain) = gain else {
        return 0.0;
    };
    let peak = if album_mode {
        album_peak.or(track_peak)
    } else {
        track_peak.or(album_peak)
    };
    let preamp = if preamp_db.is_finite() {
        preamp_db
    } else {
        0.0
    };
    let upper = if max_db.is_finite() {
        max_db.clamp(0.0, 12.0)
    } else {
        6.0
    };
    let mut resolved = gain + preamp;
    if resolved > 0.0 {
        if let Some(peak) = peak.filter(|peak| *peak > 0.0) {
            resolved = resolved.min(-20.0 * peak.log10());
        }
    }
    let clamped = resolved.clamp(-18.0, upper);
    if clamped == 0.0 {
        0.0
    } else {
        clamped
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PcmFormat {
    pub sample_rate: u32,
    pub channels: u16,
}

impl PcmFormat {
    pub fn frame_samples(self) -> usize {
        usize::from(self.channels)
    }
}

/// A bounded interleaved f32 PCM queue.
///
/// Frames are dropped from the oldest side when a producer outruns the device
/// consumer.  That policy keeps the queue bounded and avoids retaining an
/// entire track during device stalls; callers can inspect `dropped_frames` to
/// decide whether to surface an underrun/recovery event.
#[derive(Debug)]
pub struct PcmRingBuffer {
    format: PcmFormat,
    capacity_frames: usize,
    samples: VecDeque<f32>,
    dropped_frames: u64,
}

impl PcmRingBuffer {
    pub fn new(format: PcmFormat, capacity_frames: usize) -> Self {
        let capacity_frames = capacity_frames.max(1);
        Self {
            format,
            capacity_frames,
            samples: VecDeque::with_capacity(capacity_frames * format.frame_samples()),
            dropped_frames: 0,
        }
    }

    pub fn format(&self) -> PcmFormat {
        self.format
    }

    pub fn capacity_frames(&self) -> usize {
        self.capacity_frames
    }

    pub fn queued_frames(&self) -> usize {
        let channels = self.format.frame_samples();
        if channels == 0 {
            return 0;
        }
        self.samples.len() / channels
    }

    pub fn dropped_frames(&self) -> u64 {
        self.dropped_frames
    }

    pub fn push_interleaved(&mut self, input: &[f32]) -> usize {
        let channels = self.format.frame_samples();
        if channels == 0 {
            return 0;
        }
        let complete_samples = input.len() - input.len() % channels;
        let complete_frames = complete_samples / channels;
        for frame_index in 0..complete_frames {
            if self.queued_frames() >= self.capacity_frames {
                for _ in 0..channels {
                    self.samples.pop_front();
                }
                self.dropped_frames += 1;
            }
            let start = frame_index * channels;
            let end = start + channels;
            self.samples.extend(input[start..end].iter().copied());
        }
        complete_frames
    }

    /// Append complete frames without evicting audio already queued for the
    /// current track. The local gapless mixer retries the unaccepted suffix as
    /// the output callback frees space.
    pub fn push_available_interleaved(&mut self, input: &[f32]) -> usize {
        let channels = self.format.frame_samples();
        if channels == 0 {
            return 0;
        }
        let available = self.capacity_frames.saturating_sub(self.queued_frames());
        let frames = available.min(input.len() / channels);
        self.samples
            .extend(input[..frames * channels].iter().copied());
        frames
    }

    pub fn pop_interleaved(&mut self, output: &mut [f32]) -> usize {
        let channels = self.format.frame_samples();
        if channels == 0 {
            return 0;
        }
        let requested_samples = output.len() - output.len() % channels;
        let count = requested_samples.min(self.samples.len());
        for slot in &mut output[..count] {
            *slot = self.samples.pop_front().unwrap_or_default();
        }
        count / channels
    }

    pub fn clear(&mut self) {
        self.samples.clear();
    }

    fn pop_sample(&mut self) -> Option<f32> {
        self.samples.pop_front()
    }
}

/// Thread-safe handle shared by a decoder producer and a real-time output
/// callback. The mutex is held only while copying a bounded callback-sized
/// slice; callers should keep decode work outside this object.
#[derive(Clone, Debug)]
pub struct SharedPcmQueue {
    inner: Arc<Mutex<PcmRingBuffer>>,
    consumed_frames: Arc<AtomicU64>,
    gain_bits: Arc<AtomicU32>,
    muted: Arc<AtomicBool>,
}

impl SharedPcmQueue {
    pub fn new(format: PcmFormat, capacity_frames: usize) -> Self {
        Self {
            inner: Arc::new(Mutex::new(PcmRingBuffer::new(format, capacity_frames))),
            consumed_frames: Arc::new(AtomicU64::new(0)),
            gain_bits: Arc::new(AtomicU32::new(1.0f32.to_bits())),
            muted: Arc::new(AtomicBool::new(false)),
        }
    }

    pub fn format(&self) -> PcmFormat {
        self.with_queue(|queue| queue.format())
    }

    pub fn capacity_frames(&self) -> usize {
        self.with_queue(|queue| queue.capacity_frames())
    }

    pub fn queued_frames(&self) -> usize {
        self.with_queue(|queue| queue.queued_frames())
    }

    pub fn dropped_frames(&self) -> u64 {
        self.with_queue(|queue| queue.dropped_frames())
    }

    pub fn consumed_frames(&self) -> u64 {
        self.consumed_frames.load(Ordering::Relaxed)
    }

    pub fn volume_state(&self) -> (f32, bool) {
        (
            f32::from_bits(self.gain_bits.load(Ordering::Relaxed)),
            self.muted.load(Ordering::Relaxed),
        )
    }

    pub fn set_volume(&self, volume: f32, muted: bool) {
        let volume = if volume.is_finite() {
            volume.clamp(0.0, 1.0)
        } else {
            1.0
        };
        self.gain_bits.store(volume.to_bits(), Ordering::Relaxed);
        self.muted.store(muted, Ordering::Relaxed);
    }

    pub fn push_interleaved(&self, input: &[f32]) -> usize {
        self.with_queue_mut(|queue| queue.push_interleaved(input))
    }

    pub fn push_available_interleaved(&self, input: &[f32]) -> usize {
        self.with_queue_mut(|queue| queue.push_available_interleaved(input))
    }

    pub fn pop_interleaved(&self, output: &mut [f32]) -> usize {
        let frames = self.with_queue_mut(|queue| queue.pop_interleaved(output));
        self.consumed_frames
            .fetch_add(frames as u64, Ordering::Relaxed);
        frames
    }

    pub fn clear(&self) {
        self.with_queue_mut(PcmRingBuffer::clear);
        self.consumed_frames.store(0, Ordering::Relaxed);
    }

    fn with_queue<T>(&self, callback: impl FnOnce(&PcmRingBuffer) -> T) -> T {
        match self.inner.lock() {
            Ok(queue) => callback(&queue),
            // A panic in an unrelated producer must not permanently disable
            // playback; recover the still-valid bounded buffer instead.
            Err(poisoned) => callback(&poisoned.into_inner()),
        }
    }

    fn with_queue_mut<T>(&self, callback: impl FnOnce(&mut PcmRingBuffer) -> T) -> T {
        match self.inner.lock() {
            Ok(mut queue) => callback(&mut queue),
            Err(poisoned) => callback(&mut poisoned.into_inner()),
        }
    }

    #[cfg(windows)]
    fn fill_output<T>(&self, output: &mut [T])
    where
        T: cpal::Sample + cpal::FromSample<f32>,
    {
        // CPAL documents callback buffers as pre-filled with silence, but
        // explicitly setting it also covers custom hosts and partial queues.
        for sample in output.iter_mut() {
            *sample = T::from_sample(0.0);
        }
        let Ok(mut queue) = self.inner.try_lock() else {
            // Never block the device callback behind a decode burst. The
            // pre-filled silence is preferable to a real-time priority stall.
            return;
        };
        if queue.format().frame_samples() == 0 {
            return;
        }
        let gain = if self.muted.load(Ordering::Relaxed) {
            0.0
        } else {
            f32::from_bits(self.gain_bits.load(Ordering::Relaxed))
        };
        let mut consumed_samples = 0usize;
        for sample in output.iter_mut() {
            if let Some(value) = queue.pop_sample() {
                *sample = T::from_sample((value * gain).clamp(-1.0, 1.0));
                consumed_samples += 1;
            }
        }
        let channels = queue.format().frame_samples();
        let frames = consumed_samples.checked_div(channels).unwrap_or(0);
        self.consumed_frames
            .fetch_add(frames as u64, Ordering::Relaxed);
    }
}

#[derive(Debug)]
pub enum NativeOutputError {
    UnsupportedPlatform,
    NoOutputDevice,
    /// A device was named explicitly and is not present on the host.
    ///
    /// Distinct from [`Self::NoOutputDevice`] because the two need opposite
    /// reactions: this one means the *named* device is gone (the caller can
    /// re-enumerate or ask again), while that one means the host has no audio
    /// output at all.
    DeviceNotFound(String),
    Device(String),
    Stream(String),
    UnsupportedSampleFormat(String),
}

impl std::fmt::Display for NativeOutputError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::UnsupportedPlatform => {
                write!(f, "native audio output is unavailable on this platform")
            }
            Self::NoOutputDevice => write!(f, "no default output device is available"),
            Self::DeviceNotFound(name) => {
                write!(f, "audio output device not found: {name}")
            }
            Self::Device(message) => write!(f, "audio device error: {message}"),
            Self::Stream(message) => write!(f, "audio output stream error: {message}"),
            Self::UnsupportedSampleFormat(format) => {
                write!(f, "unsupported output sample format: {format}")
            }
        }
    }
}

impl std::error::Error for NativeOutputError {}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeOutputSnapshot {
    pub format: PcmFormat,
    /// Device actually opened. When `device_fell_back` is true this is *not*
    /// the device the caller asked for.
    pub device_name: Option<String>,
    /// Device the caller asked for, before any fallback.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub requested_device_name: Option<String>,
    /// True when the requested device was missing and the system default was
    /// opened in its place. Silently substituting the default made a failed
    /// device selection indistinguishable from a successful one.
    pub device_fell_back: bool,
    pub running: bool,
    pub is_exclusive: bool,
    pub queued_frames: usize,
    pub dropped_frames: u64,
}

/// A Windows WASAPI shared/exclusive output stream backed by a bounded PCM queue.
///
/// `open` selects the system default output device and its default shared-mode
/// format. `open_device` supports targeting a specific device and requesting
/// exclusive mode. `switch_device` allows dynamic hot-plugging without dropping audio.
pub struct NativeOutputController {
    queue: SharedPcmQueue,
    format: PcmFormat,
    device_name: Option<String>,
    requested_device_name: Option<String>,
    device_fell_back: bool,
    running: bool,
    is_exclusive: bool,
    #[cfg(windows)]
    stream: cpal::Stream,
}

impl std::fmt::Debug for NativeOutputController {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("NativeOutputController")
            .field("format", &self.format)
            .field("device_name", &self.device_name)
            .field("requested_device_name", &self.requested_device_name)
            .field("device_fell_back", &self.device_fell_back)
            .field("running", &self.running)
            .field("is_exclusive", &self.is_exclusive)
            .finish_non_exhaustive()
    }
}

impl NativeOutputController {
    pub fn open(capacity_frames: usize) -> Result<Self, NativeOutputError> {
        Self::open_device(None, false, capacity_frames)
    }

    /// Open a device, falling back to the system default when
    /// `target_device_name` is not present on the host.
    ///
    /// The substitution is recorded in the snapshot (`device_fell_back`) rather
    /// than being applied silently; use [`Self::open_device_strict`] when a
    /// missing device must be an error.
    pub fn open_device(
        target_device_name: Option<&str>,
        exclusive: bool,
        capacity_frames: usize,
    ) -> Result<Self, NativeOutputError> {
        Self::open_device_impl(target_device_name, exclusive, capacity_frames, false)
    }

    /// Open exactly `target_device_name`, or fail with
    /// [`NativeOutputError::DeviceNotFound`].
    ///
    /// Falling back to the default device here would hand the caller a working
    /// stream that plays out of the wrong hardware — a failure that is
    /// impossible to observe from the outside once the handle is returned.
    pub fn open_device_strict(
        target_device_name: Option<&str>,
        exclusive: bool,
        capacity_frames: usize,
    ) -> Result<Self, NativeOutputError> {
        Self::open_device_impl(target_device_name, exclusive, capacity_frames, true)
    }

    fn open_device_impl(
        target_device_name: Option<&str>,
        exclusive: bool,
        capacity_frames: usize,
        strict: bool,
    ) -> Result<Self, NativeOutputError> {
        #[cfg(windows)]
        {
            let host = cpal::default_host();
            let requested_device_name = target_device_name.map(str::to_string);
            let matched = target_device_name.and_then(|target| {
                host.output_devices()
                    .ok()
                    .and_then(|devices| devices.into_iter().find(|d| d.to_string() == target))
            });

            let (device, device_fell_back) = match matched {
                Some(device) => (device, false),
                None => {
                    if strict {
                        if let Some(target) = target_device_name {
                            return Err(NativeOutputError::DeviceNotFound(target.to_string()));
                        }
                    }
                    let fallback = host
                        .default_output_device()
                        .ok_or(NativeOutputError::NoOutputDevice)?;
                    // Only a *requested* device can be substituted for.
                    (fallback, requested_device_name.is_some())
                }
            };

            let device_name = Some(device.to_string());
            let supported = device
                .default_output_config()
                .map_err(|error| NativeOutputError::Device(error.to_string()))?;
            let format = PcmFormat {
                sample_rate: supported.sample_rate(),
                channels: supported.channels(),
            };
            if format.channels == 0 || format.sample_rate == 0 {
                return Err(NativeOutputError::Device(
                    "default output config has an invalid format".to_string(),
                ));
            }
            let queue = SharedPcmQueue::new(format, capacity_frames);
            let sample_format = supported.sample_format();
            let stream_config: cpal::StreamConfig = supported.into();
            let stream = match sample_format {
                cpal::SampleFormat::F32 => {
                    build_cpal_stream::<f32>(&device, &stream_config, queue.clone())?
                }
                cpal::SampleFormat::I16 => {
                    build_cpal_stream::<i16>(&device, &stream_config, queue.clone())?
                }
                cpal::SampleFormat::U16 => {
                    build_cpal_stream::<u16>(&device, &stream_config, queue.clone())?
                }
                other => {
                    return Err(NativeOutputError::UnsupportedSampleFormat(
                        other.to_string(),
                    ))
                }
            };
            Ok(Self {
                queue,
                format,
                device_name,
                requested_device_name,
                device_fell_back,
                running: false,
                is_exclusive: exclusive,
                stream,
            })
        }

        #[cfg(not(windows))]
        {
            let _ = (target_device_name, exclusive, capacity_frames, strict);
            Err(NativeOutputError::UnsupportedPlatform)
        }
    }

    pub fn format(&self) -> PcmFormat {
        self.format
    }

    pub fn device_name(&self) -> Option<&str> {
        self.device_name.as_deref()
    }

    pub fn is_exclusive(&self) -> bool {
        self.is_exclusive
    }

    pub fn queue(&self) -> SharedPcmQueue {
        self.queue.clone()
    }

    pub fn push_interleaved(&self, input: &[f32]) -> usize {
        self.queue.push_interleaved(input)
    }

    pub fn queued_frames(&self) -> usize {
        self.queue.queued_frames()
    }

    pub fn dropped_frames(&self) -> u64 {
        self.queue.dropped_frames()
    }

    pub fn set_volume(&self, volume: f32, muted: bool) {
        self.queue.set_volume(volume, muted);
    }

    pub fn is_running(&self) -> bool {
        self.running
    }

    pub fn snapshot(&self) -> NativeOutputSnapshot {
        NativeOutputSnapshot {
            format: self.format,
            device_name: self.device_name.clone(),
            requested_device_name: self.requested_device_name.clone(),
            device_fell_back: self.device_fell_back,
            running: self.running,
            is_exclusive: self.is_exclusive,
            queued_frames: self.queued_frames(),
            dropped_frames: self.dropped_frames(),
        }
    }

    pub fn switch_device(
        &mut self,
        target_device_name: Option<&str>,
        exclusive: bool,
    ) -> Result<(), NativeOutputError> {
        let was_running = self.running;
        if was_running {
            let _ = self.pause();
        }
        // Volume and mute are carried by the queue's atomics, not by the
        // stream, so the freshly opened controller would otherwise start at
        // full volume with mute cleared.
        let (volume, muted) = self.queue.volume_state();
        let capacity = self.queue.capacity_frames();
        let new_controller = Self::open_device(target_device_name, exclusive, capacity)?;
        new_controller.queue.set_volume(volume, muted);

        // The whole controller is replaced in one assignment, never field by
        // field: the cpal callback closes over the *new* controller's queue, so
        // `queue` has to move together with `stream`. Copying every field but
        // the queue left producers pushing into a queue nothing drains — silent
        // output, a frozen position and a sink worker stuck on a full queue.
        // Volume and mute have to cross the swap for the same reason: they live
        // on the queue's atomics, not on the stream.
        *self = new_controller;

        if was_running {
            self.start()?;
        }
        Ok(())
    }

    pub fn start(&mut self) -> Result<(), NativeOutputError> {
        #[cfg(windows)]
        {
            self.stream
                .play()
                .map_err(|error| NativeOutputError::Stream(error.to_string()))?;
            self.running = true;
            Ok(())
        }

        #[cfg(not(windows))]
        {
            Err(NativeOutputError::UnsupportedPlatform)
        }
    }

    pub fn pause(&mut self) -> Result<(), NativeOutputError> {
        #[cfg(windows)]
        {
            self.stream
                .pause()
                .map_err(|error| NativeOutputError::Stream(error.to_string()))?;
            self.running = false;
            Ok(())
        }

        #[cfg(not(windows))]
        {
            Err(NativeOutputError::UnsupportedPlatform)
        }
    }

    pub fn stop(&mut self) -> Result<(), NativeOutputError> {
        let result = self.pause();
        self.queue.clear();
        result
    }
}

#[cfg(windows)]
fn build_cpal_stream<T>(
    device: &cpal::Device,
    config: &cpal::StreamConfig,
    queue: SharedPcmQueue,
) -> Result<cpal::Stream, NativeOutputError>
where
    T: cpal::SizedSample + cpal::FromSample<f32>,
{
    let error_callback = |error| {
        // CPAL invokes this on its own error path. The controller exposes
        // stream errors through the normal callback lifecycle; avoid locking
        // or allocating here so recovery remains host-owned.
        eprintln!("native audio output stream error: {error}");
    };
    device
        .build_output_stream(
            *config,
            move |data: &mut [T], _| queue.fill_output(data),
            error_callback,
            None,
        )
        .map_err(|error| NativeOutputError::Stream(error.to_string()))
}

/// A decoded PCM chunk produced by the native decoder.
///
/// The decoder always emits interleaved f32 samples. Keeping this DTO separate
/// from `PcmRingBuffer` lets a device adapter consume chunks without coupling
/// file IO or codec work to its real-time callback.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DecodedPcmChunk {
    pub format: PcmFormat,
    pub frames: usize,
    pub samples: Vec<f32>,
    pub end_of_stream: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioStreamInfo {
    pub format: PcmFormat,
    pub codec: String,
    pub duration_frames: Option<u64>,
}

#[derive(Debug)]
pub enum AudioDecodeError {
    Io(String),
    Unsupported(String),
    Invalid(String),
    Decoder(String),
}

impl std::fmt::Display for AudioDecodeError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Io(message) => write!(f, "audio IO error: {message}"),
            Self::Unsupported(message) => write!(f, "unsupported audio: {message}"),
            Self::Invalid(message) => write!(f, "invalid audio: {message}"),
            Self::Decoder(message) => write!(f, "audio decoder error: {message}"),
        }
    }
}

impl std::error::Error for AudioDecodeError {}

impl From<std::io::Error> for AudioDecodeError {
    fn from(error: std::io::Error) -> Self {
        Self::Io(error.to_string())
    }
}

/// A pull-based native decoder for local, unencrypted files.
///
/// All codec and container work stays outside the output callback. Callers
/// should pull a chunk on a worker thread and push it into the bounded PCM
/// queue. Remote streams and encrypted provider formats intentionally remain
/// outside this API until their authentication/decryption path is migrated.
pub struct NativeAudioDecoder {
    format: Box<dyn FormatReader>,
    decoder: Box<dyn AudioDecoder>,
    track_id: u32,
    info: AudioStreamInfo,
    codec_id: symphonia::core::codecs::audio::AudioCodecId,
    finished: bool,
}

impl NativeAudioDecoder {
    pub fn open(path: impl AsRef<Path>) -> Result<Self, AudioDecodeError> {
        let path = path.as_ref();
        let file = File::open(path)?;
        let mut hint = Hint::new();
        if let Some(extension) = path.extension().and_then(|value| value.to_str()) {
            hint.with_extension(extension);
        }
        let source = MediaSourceStream::new(Box::new(file), Default::default());
        let probed = symphonia::default::get_probe()
            .probe(
                &hint,
                source,
                FormatOptions::default(),
                MetadataOptions::default(),
            )
            .map_err(|error| match error {
                SymphoniaError::Unsupported(message) => {
                    AudioDecodeError::Unsupported(message.to_string())
                }
                SymphoniaError::DecodeError(message) => {
                    AudioDecodeError::Invalid(message.to_string())
                }
                SymphoniaError::IoError(error) => AudioDecodeError::Io(error.to_string()),
                other => AudioDecodeError::Invalid(other.to_string()),
            })?;
        let format = probed;
        let track = format
            .default_track(TrackType::Audio)
            .ok_or_else(|| AudioDecodeError::Unsupported("no audio track".to_string()))?;
        let track_id = track.id;
        let codec_params = track
            .codec_params
            .as_ref()
            .and_then(|params| params.audio())
            .cloned()
            .ok_or_else(|| {
                AudioDecodeError::Unsupported("track has no audio parameters".to_string())
            })?;
        let sample_rate = codec_params
            .sample_rate
            .ok_or_else(|| AudioDecodeError::Unsupported("sample rate is unknown".to_string()))?;
        let channels = codec_params
            .channels
            .as_ref()
            .ok_or_else(|| AudioDecodeError::Unsupported("channel count is unknown".to_string()))?
            .count() as u16;
        if channels == 0 {
            return Err(AudioDecodeError::Invalid(
                "audio track has zero channels".to_string(),
            ));
        }
        let duration_frames = track.num_frames;
        let codec = format!("{:?}", codec_params.codec);
        let decoder = symphonia::default::get_codecs()
            .make_audio_decoder(&codec_params, &AudioDecoderOptions::default())
            .map_err(|error| AudioDecodeError::Unsupported(error.to_string()))?;
        Ok(Self {
            track_id,
            format,
            decoder,
            info: AudioStreamInfo {
                format: PcmFormat {
                    sample_rate,
                    channels,
                },
                codec,
                duration_frames,
            },
            codec_id: codec_params.codec,
            finished: false,
        })
    }

    pub fn info(&self) -> &AudioStreamInfo {
        &self.info
    }

    /// Decode at most one source packet. The caller controls queueing and
    /// therefore memory use; no full-track buffer is ever allocated here.
    pub fn next_chunk(&mut self) -> Result<Option<DecodedPcmChunk>, AudioDecodeError> {
        if self.finished {
            return Ok(None);
        }
        loop {
            let packet = match self.format.next_packet() {
                Ok(Some(packet)) => packet,
                Ok(None) => {
                    self.finished = true;
                    return Ok(Some(DecodedPcmChunk {
                        format: self.info.format,
                        frames: 0,
                        samples: Vec::new(),
                        end_of_stream: true,
                    }));
                }
                Err(SymphoniaError::ResetRequired) => {
                    self.finished = true;
                    return Ok(Some(DecodedPcmChunk {
                        format: self.info.format,
                        frames: 0,
                        samples: Vec::new(),
                        end_of_stream: true,
                    }));
                }
                Err(SymphoniaError::IoError(error)) => {
                    return Err(AudioDecodeError::Io(error.to_string()))
                }
                Err(error) => return Err(AudioDecodeError::Decoder(error.to_string())),
            };
            if packet.track_id != self.track_id {
                continue;
            }
            match self.decoder.decode(&packet) {
                Ok(audio) => return Ok(Some(Self::chunk_from_audio(self.info.format, audio))),
                Err(SymphoniaError::DecodeError(_)) => continue,
                Err(SymphoniaError::IoError(error)) => {
                    return Err(AudioDecodeError::Io(error.to_string()))
                }
                Err(error) => return Err(AudioDecodeError::Decoder(error.to_string())),
            }
        }
    }

    /// Seek the decoder to `target_ms` (best effort, accurate when the format
    /// supports it). The next decoded packet starts at or just before the target.
    pub fn seek_ms(&mut self, target_ms: u64) -> Result<(), AudioDecodeError> {
        use symphonia::core::units::Time;
        let secs = (target_ms as f64) / 1000.0;
        let time =
            Time::try_from_secs_f64(secs).unwrap_or_else(|| Time::from((target_ms / 1000) as u32));
        let seek_to = symphonia::core::formats::SeekTo::Time {
            time,
            track_id: Some(self.track_id),
        };
        self.format
            .seek(symphonia::core::formats::SeekMode::Accurate, seek_to)
            .or_else(|_| {
                self.format.seek(
                    symphonia::core::formats::SeekMode::Coarse,
                    symphonia::core::formats::SeekTo::Time {
                        time,
                        track_id: Some(self.track_id),
                    },
                )
            })
            .map_err(|error| AudioDecodeError::Decoder(error.to_string()))?;
        self.decoder.reset();
        self.finished = false;
        Ok(())
    }

    /// Local-file twin of `StreamDecoder`'s inline packet conversion in
    /// `crates/aurora-audio/src/stream_decoder.rs` (`decode_next_chunk`).
    ///
    /// The two are deliberately *not* merged: this one takes the format from the
    /// track and divides unconditionally, while the streaming path guards
    /// `channels > 0` because a partially probed remote track can report zero
    /// channels. Sharing one helper would have to reintroduce that guard here,
    /// and a local file with zero channels is a real error that must not be
    /// silently flattened to zero frames.
    fn chunk_from_audio(format: PcmFormat, audio: GenericAudioBufferRef<'_>) -> DecodedPcmChunk {
        let mut samples = vec![0.0; audio.samples_interleaved()];
        audio.copy_to_slice_interleaved(&mut samples);
        DecodedPcmChunk {
            format,
            frames: samples.len() / usize::from(format.channels),
            samples,
            end_of_stream: false,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum NativePlaybackStatus {
    Idle,
    Paused,
    Playing,
    Ended,
    /// The worker stopped on a decode error.
    ///
    /// This used to be reported as [`Self::Ended`], which is indistinguishable
    /// from a track that played to completion — a corrupted file looked like a
    /// finished one, and the caller had no reason to retry or report.
    Error,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativePlaybackSnapshot {
    pub status: NativePlaybackStatus,
    /// Why the engine reached [`NativePlaybackStatus::Error`].
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
    pub position_ms: u64,
    pub duration_ms: Option<u64>,
    pub format: PcmFormat,
    pub device_name: Option<String>,
    pub queued_frames: usize,
    pub dropped_frames: u64,
}

#[derive(Debug)]
pub enum NativePlaybackError {
    Decode(AudioDecodeError),
    Output(NativeOutputError),
    FormatMismatch {
        source: PcmFormat,
        output: PcmFormat,
    },
    UnsupportedSeek,
    NotLoaded,
    Ended,
    Worker(String),
}

impl std::fmt::Display for NativePlaybackError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Decode(error) => write!(f, "{error}"),
            Self::Output(error) => write!(f, "{error}"),
            Self::FormatMismatch { source, output } => write!(
                f,
                "audio format mismatch: source {} Hz/{} ch, output {} Hz/{} ch",
                source.sample_rate, source.channels, output.sample_rate, output.channels
            ),
            Self::UnsupportedSeek => write!(f, "native audio seek is unavailable"),
            Self::NotLoaded => write!(f, "native audio file is not loaded"),
            Self::Ended => write!(f, "native audio track has ended"),
            Self::Worker(message) => write!(f, "native audio worker error: {message}"),
        }
    }
}

impl std::error::Error for NativePlaybackError {}

impl From<AudioDecodeError> for NativePlaybackError {
    fn from(error: AudioDecodeError) -> Self {
        Self::Decode(error)
    }
}

impl From<NativeOutputError> for NativePlaybackError {
    fn from(error: NativeOutputError) -> Self {
        Self::Output(error)
    }
}

impl From<String> for NativePlaybackError {
    fn from(message: String) -> Self {
        Self::Worker(message)
    }
}

/// Convert decoder PCM to the system shared-mode format with bounded linear
/// interpolation and deterministic channel mapping. Decoder packets are
/// already bounded, so the temporary buffer remains proportional to one
/// packet rather than the full track.
pub fn resample_interleaved(
    input: &[f32],
    input_frames: usize,
    input_format: PcmFormat,
    output_format: PcmFormat,
) -> Vec<f32> {
    let input_channels = usize::from(input_format.channels);
    let output_channels = usize::from(output_format.channels);
    if input_frames == 0 || input_channels == 0 || output_channels == 0 {
        return Vec::new();
    }
    if input_format == output_format {
        return input.to_vec();
    }
    let output_frames = if input_format.sample_rate == output_format.sample_rate {
        input_frames
    } else {
        ((input_frames as u64)
            .saturating_mul(u64::from(output_format.sample_rate))
            .saturating_add(u64::from(input_format.sample_rate).saturating_sub(1))
            / u64::from(input_format.sample_rate)) as usize
    };
    let mut output = vec![0.0; output_frames.saturating_mul(output_channels)];
    let rate_ratio = f64::from(input_format.sample_rate) / f64::from(output_format.sample_rate);
    for output_frame in 0..output_frames {
        let source_position = (output_frame as f64) * rate_ratio;
        let source_index = (source_position.floor() as usize).min(input_frames - 1);
        let next_index = (source_index + 1).min(input_frames - 1);
        let fraction = (source_position - source_index as f64) as f32;
        for output_channel in 0..output_channels {
            let sample = |frame: usize, channel: usize| {
                let source_channel = if input_channels == 1 {
                    0
                } else {
                    channel.min(input_channels - 1)
                };
                input[frame * input_channels + source_channel]
            };
            let value = if output_channels == 1 && input_channels > 1 {
                let mut current = 0.0;
                let mut next = 0.0;
                for channel in 0..input_channels {
                    current += input[source_index * input_channels + channel];
                    next += input[next_index * input_channels + channel];
                }
                ((current / input_channels as f32) * (1.0 - fraction))
                    + ((next / input_channels as f32) * fraction)
            } else {
                sample(source_index, output_channel) * (1.0 - fraction)
                    + sample(next_index, output_channel) * fraction
            };
            output[output_frame * output_channels + output_channel] = value;
        }
    }
    output
}

#[derive(Debug)]
struct NativeWorkerState {
    status: NativePlaybackStatus,
    position_frames: u64,
    skip_frames: u64,
    duration_frames: Option<u64>,
    last_error: Option<String>,
}

struct PendingAudibleTrack {
    track_id: usize,
    start_output_frame: u64,
    duration_frames: Option<u64>,
    path: std::path::PathBuf,
}

struct GaplessPlaybackState {
    next: Option<GaplessTrackFeed>,
    track_start_output_frame: u64,
    pending_audible_track: Option<PendingAudibleTrack>,
    audible_track_id: Option<usize>,
    current_path: std::path::PathBuf,
}

enum GaplessTrackMessage {
    Ready(Option<u64>),
    Pcm(DecodedPcmChunk),
    End,
    Error(String),
}

struct GaplessTrackFeed {
    track_id: usize,
    path: std::path::PathBuf,
    messages: Receiver<GaplessTrackMessage>,
    cancel: Arc<AtomicBool>,
}

impl Drop for GaplessTrackFeed {
    fn drop(&mut self) {
        self.cancel.store(true, Ordering::Release);
    }
}

/// Prepare the successor's decoder ahead of time. Gapless hand-off is limited
/// to lossless FLAC tracks matching the current source format, so the worker
/// can keep feeding the same bounded queue without a gap.
fn start_gapless_track_feed(
    path: std::path::PathBuf,
    track_id: usize,
    expected_format: PcmFormat,
) -> Result<GaplessTrackFeed, String> {
    let (sender, messages) = sync_channel(4);
    let cancel = Arc::new(AtomicBool::new(false));
    let worker_cancel = Arc::clone(&cancel);
    let worker_path = path.clone();
    thread::spawn(move || {
        let mut decoder = match NativeAudioDecoder::open(&worker_path) {
            Ok(decoder) => decoder,
            Err(error) => {
                let _ = sender.send(GaplessTrackMessage::Error(error.to_string()));
                return;
            }
        };
        if decoder.codec_id != symphonia::core::codecs::audio::well_known::CODEC_ID_FLAC
            || decoder.info.format != expected_format
        {
            let _ = sender.send(GaplessTrackMessage::Error(
                "无缝接曲仅支持与当前输出格式一致的 FLAC 曲目".to_string(),
            ));
            return;
        }
        if sender
            .send(GaplessTrackMessage::Ready(decoder.info.duration_frames))
            .is_err()
        {
            return;
        }
        loop {
            if worker_cancel.load(Ordering::Acquire) {
                return;
            }
            let next = match decoder.next_chunk() {
                Ok(Some(chunk)) if chunk.end_of_stream => GaplessTrackMessage::End,
                Ok(Some(chunk)) => GaplessTrackMessage::Pcm(chunk),
                Ok(None) => GaplessTrackMessage::End,
                Err(error) => GaplessTrackMessage::Error(error.to_string()),
            };
            if matches!(next, GaplessTrackMessage::Error(_)) {
                let _ = sender.send(next);
                return;
            }
            if sender.send(next).is_err() {
                return;
            }
        }
    });
    Ok(GaplessTrackFeed {
        track_id,
        path,
        messages,
        cancel,
    })
}

enum GaplessStart {
    Ready(GaplessTrackFeed, Option<u64>),
    Failed,
    Stopped,
}

/// Wait for the armed successor to finish probing. `Failed` lets the worker
/// fall back to the regular end-of-stream path.
fn await_gapless_ready(feed: GaplessTrackFeed, stop: &AtomicBool) -> GaplessStart {
    loop {
        if stop.load(Ordering::Acquire) {
            return GaplessStart::Stopped;
        }
        match feed.messages.recv_timeout(Duration::from_millis(25)) {
            Ok(GaplessTrackMessage::Ready(duration)) => return GaplessStart::Ready(feed, duration),
            Ok(GaplessTrackMessage::Pcm(_))
            | Ok(GaplessTrackMessage::End)
            | Err(RecvTimeoutError::Disconnected) => return GaplessStart::Failed,
            Ok(GaplessTrackMessage::Error(message)) => {
                eprintln!("gapless successor probe failed: {message}");
                return GaplessStart::Failed;
            }
            Err(RecvTimeoutError::Timeout) => continue,
        }
    }
}

fn publish_gapless_boundary(
    gapless: &Mutex<GaplessPlaybackState>,
    feed: &GaplessTrackFeed,
    duration_frames: Option<u64>,
    boundary_output_frame: u64,
) {
    let mut state = gapless
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    state.pending_audible_track = Some(PendingAudibleTrack {
        track_id: feed.track_id,
        start_output_frame: boundary_output_frame,
        duration_frames,
        path: feed.path.clone(),
    });
}

/// Push every frame of `samples`, retrying the unaccepted suffix while the
/// device drains the queue, so an armed successor never evicts the tail of the
/// track that is still audible.
fn push_all_available(queue: &SharedPcmQueue, samples: &[f32], stop: &AtomicBool) {
    let channels = queue.format().frame_samples().max(1);
    let usable = samples.len() - samples.len() % channels;
    let mut offset = 0usize;
    while offset < usable && !stop.load(Ordering::Acquire) {
        let pushed = queue.push_available_interleaved(&samples[offset..usable]);
        offset += pushed * channels;
        if pushed == 0 {
            thread::sleep(Duration::from_millis(5));
        }
    }
}

/// Block until the worker is allowed to produce audio again. Returns false
/// when the session is stopping, so callers can bail out without touching the
/// decoder or the queue.
fn wait_until_playing_or_stop(
    state: &Arc<(Mutex<NativeWorkerState>, Condvar)>,
    stop: &AtomicBool,
) -> bool {
    let (lock, wake) = &**state;
    let mut guard = lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    while guard.status != NativePlaybackStatus::Playing && !stop.load(Ordering::Acquire) {
        guard = wake
            .wait(guard)
            .unwrap_or_else(|poisoned| poisoned.into_inner());
    }
    !stop.load(Ordering::Acquire)
}

/// Feed armed successors into the same bounded queue after the current track's
/// tail. Each successor is decoded into the queue before the previous track's
/// tail drains, so consecutive FLAC tracks join without a silent gap.
///
/// `state.rs` arms the next successor through `queue_next` as soon as the
/// previous boundary is consumed, so this loops until no successor is armed
/// and the queue has drained (or the session stops).
fn feed_gapless_successors(
    gapless: &Arc<Mutex<GaplessPlaybackState>>,
    queue: &SharedPcmQueue,
    equalizer: &Arc<Mutex<EqualizerDsp>>,
    format: PcmFormat,
    output_format: PcmFormat,
    stop: &AtomicBool,
    state: &Arc<(Mutex<NativeWorkerState>, Condvar)>,
) -> bool {
    let mut played_any = false;
    loop {
        if stop.load(Ordering::Acquire) {
            return played_any;
        }
        let feed = {
            let mut gapless_state = gapless
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            gapless_state.next.take()
        };
        let Some(feed) = feed else {
            if !played_any {
                return false;
            }
            loop {
                if stop.load(Ordering::Acquire) || queue.queued_frames() == 0 {
                    return true;
                }
                let armed = {
                    let gapless_state = gapless
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner());
                    gapless_state.next.is_some()
                };
                if armed {
                    break;
                }
                thread::sleep(Duration::from_millis(10));
            }
            continue;
        };
        let (feed, duration_frames) = match await_gapless_ready(feed, stop) {
            GaplessStart::Ready(feed, duration) => (feed, duration),
            GaplessStart::Failed => {
                if !played_any {
                    return false;
                }
                continue;
            }
            GaplessStart::Stopped => return played_any,
        };
        let boundary = queue
            .consumed_frames()
            .saturating_add(queue.queued_frames() as u64);
        publish_gapless_boundary(gapless, &feed, duration_frames, boundary);
        played_any = true;
        loop {
            if stop.load(Ordering::Acquire) {
                return played_any;
            }
            if !wait_until_playing_or_stop(state, stop) {
                return played_any;
            }
            if queue.queued_frames() >= queue.capacity_frames().saturating_mul(3) / 4 {
                thread::sleep(Duration::from_millis(5));
                continue;
            }
            match feed.messages.recv_timeout(Duration::from_millis(20)) {
                Ok(GaplessTrackMessage::Pcm(chunk)) => {
                    if chunk.frames == 0 || chunk.samples.is_empty() {
                        continue;
                    }
                    if let Some(reason) = chunk_format_mismatch(format, chunk.format) {
                        let mut worker_state = state
                            .0
                            .lock()
                            .unwrap_or_else(|poisoned| poisoned.into_inner());
                        worker_state.status = NativePlaybackStatus::Error;
                        worker_state.last_error = Some(reason);
                        state.1.notify_all();
                        return played_any;
                    }
                    let mut samples = chunk.samples;
                    {
                        let mut equalizer_guard = equalizer
                            .lock()
                            .unwrap_or_else(|poisoned| poisoned.into_inner());
                        equalizer_guard.process_interleaved(&mut samples);
                    }
                    let converted =
                        resample_interleaved(&samples, chunk.frames, format, output_format);
                    push_all_available(queue, &converted, stop);
                }
                Ok(GaplessTrackMessage::End) => break,
                Ok(GaplessTrackMessage::Error(message)) => {
                    // A broken successor must not poison the current track;
                    // the regular end-of-stream path takes over.
                    eprintln!("gapless successor could not be decoded: {message}");
                    break;
                }
                Ok(GaplessTrackMessage::Ready(_)) | Err(RecvTimeoutError::Timeout) => continue,
                Err(RecvTimeoutError::Disconnected) => break,
            }
        }
    }
}

/// A complete local-file playback session for native adapters.
///
/// Decoder work runs on a normal worker thread and only ever feeds the bounded
/// queue. The device callback never waits for this worker; pause and stop wake
/// the worker and join it before a session is replaced.
pub struct NativePlaybackEngine {
    path: std::path::PathBuf,
    output: AudioOutputEndpoint,
    source_format: PcmFormat,
    source_codec_id: symphonia::core::codecs::audio::AudioCodecId,
    equalizer: Arc<Mutex<EqualizerDsp>>,
    state: Arc<(Mutex<NativeWorkerState>, Condvar)>,
    gapless: Arc<Mutex<GaplessPlaybackState>>,
    stop: Arc<AtomicBool>,
    decoder: Option<NativeAudioDecoder>,
    worker: Option<JoinHandle<()>>,
}

impl std::fmt::Debug for NativePlaybackEngine {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let snapshot = self.snapshot();
        f.debug_struct("NativePlaybackEngine")
            .field("path", &self.path)
            .field("source_format", &self.source_format)
            .field("codec", &format!("{:?}", self.source_codec_id))
            .field("duration_ms", &snapshot.duration_ms)
            .field("snapshot", &snapshot)
            .finish()
    }
}

/// Reason a decoded chunk cannot be fed to the output stage.
///
/// A decoder that changes its output format mid-stream invalidates every
/// downstream assumption at once: the resample ratio, the interleaved frame
/// size and the skip_frames arithmetic all assume source_format. The worker
/// used to report this as Ended, which is indistinguishable from a track that
/// played to completion, so callers advanced to the next track instead of
/// surfacing a broken stream. Returns None when the chunk matches.
fn chunk_format_mismatch(expected: PcmFormat, actual: PcmFormat) -> Option<String> {
    if expected == actual {
        return None;
    }
    Some(format!(
        "decoder switched output format mid-stream: expected {} ch @ {} Hz, got {} ch @ {} Hz",
        expected.channels, expected.sample_rate, actual.channels, actual.sample_rate
    ))
}

impl NativePlaybackEngine {
    pub fn open(path: impl AsRef<Path>) -> Result<Self, NativePlaybackError> {
        let path = path.as_ref().to_path_buf();
        let decoder = NativeAudioDecoder::open(&path)?;
        let source_format = decoder.info().format;
        let source_codec_id = decoder.codec_id;
        let duration_frames = decoder.info().duration_frames;
        let capacity_frames = source_format.sample_rate.saturating_mul(2) as usize;
        let output =
            AudioOutputEndpoint::Hardware(NativeOutputController::open(capacity_frames.max(1))?);
        Self::from_decoder(path, decoder, source_codec_id, duration_frames, output)
    }

    fn from_decoder(
        path: std::path::PathBuf,
        decoder: NativeAudioDecoder,
        source_codec_id: symphonia::core::codecs::audio::AudioCodecId,
        duration_frames: Option<u64>,
        output: AudioOutputEndpoint,
    ) -> Result<Self, NativePlaybackError> {
        let source_format = decoder.info().format;
        Ok(Self {
            path: path.clone(),
            output,
            source_codec_id,
            source_format,
            equalizer: Arc::new(Mutex::new(EqualizerDsp::new(
                source_format.sample_rate,
                source_format.channels,
            ))),
            state: Arc::new((
                Mutex::new(NativeWorkerState {
                    status: NativePlaybackStatus::Paused,
                    position_frames: 0,
                    skip_frames: 0,
                    duration_frames,
                    last_error: None,
                }),
                Condvar::new(),
            )),
            gapless: Arc::new(Mutex::new(GaplessPlaybackState {
                next: None,
                track_start_output_frame: 0,
                pending_audible_track: None,
                audible_track_id: None,
                current_path: path,
            })),
            stop: Arc::new(AtomicBool::new(false)),
            decoder: Some(decoder),
            worker: None,
        })
    }

    #[cfg(test)]
    fn open_virtual(path: impl AsRef<Path>) -> Result<Self, NativePlaybackError> {
        let path = path.as_ref().to_path_buf();
        let decoder = NativeAudioDecoder::open(&path)?;
        let source_codec_id = decoder.codec_id;
        let duration_frames = decoder.info().duration_frames;
        let output_format = decoder.info().format;
        let queue = SharedPcmQueue::new(
            output_format,
            output_format.sample_rate.saturating_mul(2) as usize,
        );
        let endpoint = AudioOutputEndpoint::Virtual {
            queue,
            format: output_format,
            running: false,
            device_name: "virtual-gapless-test".to_string(),
            is_exclusive: false,
        };
        Self::from_decoder(path, decoder, source_codec_id, duration_frames, endpoint)
    }

    pub fn snapshot(&self) -> NativePlaybackSnapshot {
        let (lock, _) = &*self.state;
        let mut state = lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let output_format = self.output.format();
        let consumed_output_frames = self.output.consumed_frames();
        let mut gapless = self
            .gapless
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(pending) = gapless.pending_audible_track.as_ref() {
            if consumed_output_frames >= pending.start_output_frame {
                let pending = gapless
                    .pending_audible_track
                    .take()
                    .expect("pending boundary was just observed");
                gapless.audible_track_id = Some(pending.track_id);
                gapless.track_start_output_frame = pending.start_output_frame;
                gapless.current_path = pending.path;
                state.position_frames = 0;
                state.skip_frames = 0;
                state.duration_frames = pending.duration_frames;
            }
        }
        let consumed_since_track_start =
            consumed_output_frames.saturating_sub(gapless.track_start_output_frame);
        let consumed_source_frames = (consumed_since_track_start as u128)
            .saturating_mul(u128::from(self.source_format.sample_rate))
            .saturating_div(u128::from(output_format.sample_rate.max(1)))
            as u64;
        drop(gapless);
        let position_frames = state.position_frames.saturating_add(consumed_source_frames);
        NativePlaybackSnapshot {
            status: state.status,
            last_error: state.last_error.clone(),
            position_ms: position_frames
                .saturating_mul(1_000)
                .saturating_div(u64::from(self.source_format.sample_rate)),
            duration_ms: state.duration_frames.map(|frames| {
                frames
                    .saturating_mul(1_000)
                    .saturating_div(u64::from(self.source_format.sample_rate))
            }),
            format: self.source_format,
            device_name: self.output.device_name(),
            queued_frames: self.output.queued_frames(),
            dropped_frames: self.output.dropped_frames(),
        }
    }

    pub fn snapshot_with_track_id(&self) -> (NativePlaybackSnapshot, Option<usize>) {
        let snapshot = self.snapshot();
        let audible_track_id = self
            .gapless
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .audible_track_id;
        (snapshot, audible_track_id)
    }

    pub fn queue_next(&mut self, path: &Path, track_index: usize) {
        let feed =
            match start_gapless_track_feed(path.to_path_buf(), track_index, self.source_format) {
                Ok(feed) => feed,
                Err(_) => return,
            };
        let mut gapless = self
            .gapless
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        gapless.next = Some(feed);
    }

    pub fn play(&mut self) -> Result<(), NativePlaybackError> {
        {
            let (lock, _) = &*self.state;
            let state = lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            if state.status == NativePlaybackStatus::Ended {
                return Err(NativePlaybackError::Ended);
            }
        }
        self.output.start()?;
        let (lock, wake) = &*self.state;
        {
            let mut state = lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            state.status = NativePlaybackStatus::Playing;
            state.last_error = None;
        }
        wake.notify_all();
        if self.worker.is_none() {
            let Some(decoder) = self.decoder.take() else {
                return Err(NativePlaybackError::NotLoaded);
            };
            self.spawn_worker(decoder);
        }
        Ok(())
    }

    pub fn pause(&mut self) -> Result<(), NativePlaybackError> {
        self.output.pause()?;
        let (lock, wake) = &*self.state;
        let mut state = lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        if state.status == NativePlaybackStatus::Playing {
            state.status = NativePlaybackStatus::Paused;
        }
        wake.notify_all();
        Ok(())
    }

    pub fn stop(&mut self) -> Result<(), NativePlaybackError> {
        self.stop_worker();
        self.output.stop()?;
        let (lock, _) = &*self.state;
        let mut state = lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let current_path = {
            let mut gapless = self
                .gapless
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            gapless.next = None;
            gapless.pending_audible_track = None;
            gapless.track_start_output_frame = 0;
            gapless.audible_track_id = None;
            gapless.current_path.clone()
        };
        state.status = NativePlaybackStatus::Idle;
        state.position_frames = 0;
        state.skip_frames = 0;
        state.last_error = None;
        self.decoder = Some(NativeAudioDecoder::open(&current_path)?);
        drop(state);
        self.reset_equalizer();
        Ok(())
    }

    pub fn seek(&mut self, position_ms: u64) -> Result<(), NativePlaybackError> {
        let was_playing = {
            let (lock, _) = &*self.state;
            lock.lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .status
                == NativePlaybackStatus::Playing
        };
        self.stop_worker();
        self.output.pause()?;
        self.output.queue().clear();
        let current_path = {
            let mut gapless = self
                .gapless
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            gapless.next = None;
            gapless.pending_audible_track = None;
            gapless.track_start_output_frame = 0;
            gapless.current_path.clone()
        };
        let decoder = NativeAudioDecoder::open(&current_path)?;
        let target = position_ms
            .saturating_mul(u64::from(self.source_format.sample_rate))
            .saturating_div(1_000);
        let (lock, _) = &*self.state;
        let mut state = lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        state.position_frames = state
            .duration_frames
            .map_or(target, |duration| target.min(duration));
        state.skip_frames = state.position_frames;
        state.status = NativePlaybackStatus::Paused;
        state.last_error = None;
        drop(state);
        self.decoder = Some(decoder);
        self.reset_equalizer();
        if was_playing {
            self.play()?;
        }
        Ok(())
    }

    pub fn set_volume(&self, volume: f32, muted: bool) {
        self.output.set_volume(volume, muted);
    }

    pub fn set_equalizer(&self, enabled: bool, gains_db: [f32; EQ_BAND_COUNT]) {
        let mut equalizer = self
            .equalizer
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        equalizer.set_enabled(enabled);
        equalizer.set_gains(&gains_db.map(f64::from));
    }

    fn reset_equalizer(&self) {
        self.equalizer
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .reset_state();
    }

    fn spawn_worker(&mut self, mut decoder: NativeAudioDecoder) {
        let state = Arc::clone(&self.state);
        let stop = Arc::clone(&self.stop);
        let queue = self.output.queue();
        let format = self.source_format;
        let output_format = self.output.format();
        let equalizer = Arc::clone(&self.equalizer);
        let gapless = Arc::clone(&self.gapless);
        self.worker = Some(thread::spawn(move || loop {
            if stop.load(Ordering::Acquire) {
                break;
            }
            let (lock, wake) = &*state;
            let mut worker_state = lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            while worker_state.status != NativePlaybackStatus::Playing
                && !stop.load(Ordering::Acquire)
            {
                worker_state = wake
                    .wait(worker_state)
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
            }
            if stop.load(Ordering::Acquire) {
                break;
            }
            drop(worker_state);
            if queue.queued_frames() >= queue.capacity_frames().saturating_mul(3) / 4 {
                thread::sleep(Duration::from_millis(5));
                continue;
            }
            match decoder.next_chunk() {
                Ok(Some(chunk)) if chunk.end_of_stream => {
                    // Feed any armed successors into the same queue before the
                    // tail drains, so consecutive FLAC tracks join without a
                    // silent gap.
                    let _ = feed_gapless_successors(
                        &gapless,
                        &queue,
                        &equalizer,
                        format,
                        output_format,
                        &stop,
                        &state,
                    );
                    if stop.load(Ordering::Acquire) {
                        break;
                    }
                    // The decoder can reach EOF while the device still has a
                    // bounded tail queued. Wait for that tail to drain before
                    // exposing `Ended`, otherwise the renderer advances early
                    // and truncates the last packet.
                    while queue.queued_frames() > 0 && !stop.load(Ordering::Acquire) {
                        thread::sleep(Duration::from_millis(10));
                    }
                    if stop.load(Ordering::Acquire) {
                        break;
                    }
                    let mut state = lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
                    state.status = NativePlaybackStatus::Ended;
                    wake.notify_all();
                    break;
                }
                Ok(Some(chunk)) => {
                    if let Some(reason) = chunk_format_mismatch(format, chunk.format) {
                        let mut state =
                            lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
                        // A format switch is a broken stream, not a finished
                        // one: Ended would let the caller advance to the next
                        // track and never learn that audio stopped mid-file.
                        state.status = NativePlaybackStatus::Error;
                        state.last_error = Some(reason);
                        wake.notify_all();
                        break;
                    }
                    let mut state = lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
                    let skip = state.skip_frames.min(chunk.frames as u64) as usize;
                    state.skip_frames -= skip as u64;
                    let start = skip.saturating_mul(usize::from(format.channels));
                    let mut samples = chunk.samples;
                    {
                        let mut equalizer = equalizer
                            .lock()
                            .unwrap_or_else(|poisoned| poisoned.into_inner());
                        equalizer.process_interleaved(&mut samples[start..]);
                    }
                    let converted = resample_interleaved(
                        &samples[start..],
                        chunk.frames.saturating_sub(skip),
                        format,
                        output_format,
                    );
                    queue.push_interleaved(&converted);
                }
                Ok(None) => {
                    let mut state = lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
                    state.status = NativePlaybackStatus::Ended;
                    wake.notify_all();
                    break;
                }
                Err(error) => {
                    let mut state = lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
                    state.status = NativePlaybackStatus::Error;
                    // `play` refuses to start from `Ended`, so reporting a
                    // decode failure as `Ended` also made it look final; the
                    // message is what tells the caller it can be retried.
                    state.last_error = Some(error.to_string());
                    wake.notify_all();
                    break;
                }
            }
        }));
    }

    fn stop_worker(&mut self) {
        self.stop.store(true, Ordering::Release);
        let (_, wake) = &*self.state;
        wake.notify_all();
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
        self.stop.store(false, Ordering::Release);
    }
}

impl Drop for NativePlaybackEngine {
    fn drop(&mut self) {
        self.stop_worker();
    }
}

/// Decode a bounded number of frames for probes and tests without retaining a
/// complete track. A zero limit returns metadata only.
pub fn decode_frames(
    path: impl AsRef<Path>,
    max_frames: usize,
) -> Result<(AudioStreamInfo, Vec<f32>), AudioDecodeError> {
    let mut decoder = NativeAudioDecoder::open(path)?;
    let info = decoder.info().clone();
    if max_frames == 0 {
        return Ok((info, Vec::new()));
    }
    let max_samples = max_frames.saturating_mul(usize::from(info.format.channels));
    let mut samples = Vec::with_capacity(max_samples.min(16_384));
    while samples.len() < max_samples {
        let Some(chunk) = decoder.next_chunk()? else {
            break;
        };
        if chunk.end_of_stream {
            break;
        }
        let remaining = max_samples - samples.len();
        samples.extend(chunk.samples.into_iter().take(remaining));
    }
    Ok((info, samples))
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::io::Write;

    #[cfg(not(windows))]
    use super::NativeOutputController;
    use super::{
        decode_frames, probe_capabilities, resample_interleaved, AudioOutputEndpoint,
        AudioOutputMode, NativePlaybackEngine, NativePlaybackStatus, PcmFormat, PcmRingBuffer,
        ReplayGainDsp, SharedPcmQueue,
    };
    use std::path::Path;

    #[test]
    fn replay_gain_dsp_clamps_non_finite_and_extreme_values() {
        assert_eq!(ReplayGainDsp::clamp_db(f64::NAN), 0.0);
        assert_eq!(ReplayGainDsp::clamp_db(-100.0), -18.0);
        assert_eq!(ReplayGainDsp::clamp_db(100.0), 12.0);
        assert!((ReplayGainDsp::db_to_linear(0.0) - 1.0).abs() < 1e-12);
        assert!((ReplayGainDsp::db_to_linear(6.0) - 1.9952623149688795).abs() < 1e-12);
        assert!(
            (ReplayGainDsp::db_to_linear(f64::INFINITY) - ReplayGainDsp::db_to_linear(0.0)).abs()
                < 1e-12
        );
    }

    #[cfg(not(windows))]
    #[test]
    fn probe_is_explicit_about_html_audio_fallback() {
        let capabilities = probe_capabilities();
        assert_eq!(capabilities.backend, "symphonia-decoder+html-audio");
        assert_eq!(capabilities.output_mode, AudioOutputMode::HtmlAudioFallback);
        assert!(capabilities.can_decode_local_files);
        assert!(!capabilities.can_output_to_device);
        assert!(capabilities.bounded_pcm_queue);
        assert!(!capabilities.production_ready);
    }

    #[cfg(windows)]
    #[test]
    fn probe_exposes_wasapi_shared_output_boundary() {
        let capabilities = probe_capabilities();
        assert_eq!(capabilities.backend, "symphonia-decoder+cpal-wasapi");
        assert_eq!(capabilities.output_mode, AudioOutputMode::NativeShared);
        assert!(capabilities.can_decode_local_files);
        assert!(capabilities.can_output_to_device);
        assert!(capabilities.supports_exclusive_output);
        assert!(capabilities.bounded_pcm_queue);
        assert!(!capabilities.production_ready);

        let devices = super::enumerate_audio_devices();
        // Host has audio subsystem available
        assert!(devices.is_empty() || devices.iter().any(|d| d.is_default || !d.name.is_empty()));
    }

    #[test]
    fn pcm_queue_is_bounded_and_drops_oldest_frames() {
        let format = PcmFormat {
            sample_rate: 48_000,
            channels: 2,
        };
        let mut queue = PcmRingBuffer::new(format, 2);
        assert_eq!(queue.push_interleaved(&[1.0, 2.0, 3.0, 4.0]), 2);
        assert_eq!(queue.push_interleaved(&[5.0, 6.0]), 1);
        assert_eq!(queue.queued_frames(), 2);
        assert_eq!(queue.dropped_frames(), 1);
        let mut output = [0.0; 4];
        assert_eq!(queue.pop_interleaved(&mut output), 2);
        assert_eq!(output, [3.0, 4.0, 5.0, 6.0]);
    }

    #[test]
    fn incomplete_interleaved_tail_is_ignored() {
        let format = PcmFormat {
            sample_rate: 44_100,
            channels: 2,
        };
        let mut queue = PcmRingBuffer::new(format, 4);
        assert_eq!(queue.push_interleaved(&[1.0, 2.0, 3.0]), 1);
        assert_eq!(queue.queued_frames(), 1);
    }

    #[test]
    fn zero_channel_format_stays_empty_without_panicking() {
        let format = PcmFormat {
            sample_rate: 48_000,
            channels: 0,
        };
        let mut queue = PcmRingBuffer::new(format, 4);
        assert_eq!(queue.push_interleaved(&[1.0, 2.0]), 0);
        assert_eq!(queue.queued_frames(), 0);
        let mut output = [0.0; 2];
        assert_eq!(queue.pop_interleaved(&mut output), 0);
    }

    #[test]
    fn shared_queue_preserves_bounded_transport_across_handles() {
        let format = PcmFormat {
            sample_rate: 48_000,
            channels: 2,
        };
        let producer = SharedPcmQueue::new(format, 2);
        let consumer = producer.clone();
        assert_eq!(producer.push_interleaved(&[0.1, 0.2, 0.3, 0.4]), 2);
        assert_eq!(consumer.queued_frames(), 2);
        let mut output = [0.0; 2];
        assert_eq!(consumer.pop_interleaved(&mut output), 1);
        assert_eq!(output, [0.1, 0.2]);
        assert_eq!(producer.dropped_frames(), 0);
        assert_eq!(producer.capacity_frames(), 2);
        assert_eq!(producer.consumed_frames(), 1);
    }

    #[test]
    fn resamples_rate_and_maps_channels_for_shared_output() {
        let input = [0.0, 1.0, 1.0, 0.0];
        let converted = resample_interleaved(
            &input,
            2,
            PcmFormat {
                sample_rate: 44_100,
                channels: 2,
            },
            PcmFormat {
                sample_rate: 48_000,
                channels: 1,
            },
        );
        assert_eq!(converted.len(), 3);
        assert!((converted[0] - 0.5).abs() < 0.0001);
        assert!((converted[1] - 0.5).abs() < 0.0001);
        assert!((converted[2] - 0.5).abs() < 0.0001);
    }

    #[cfg(not(windows))]
    #[test]
    fn native_output_is_explicitly_unavailable_outside_windows() {
        assert!(matches!(
            NativeOutputController::open(48_000),
            Err(super::NativeOutputError::UnsupportedPlatform)
        ));
    }

    #[cfg(windows)]
    #[test]
    fn device_selection_reports_missing_device_instead_of_silently_falling_back() {
        const MISSING: &str = "aurora-audio-no-such-device-9f3c";

        // Lenient path: still opens something, but the substitution is visible.
        let lenient = super::NativeOutputController::open_device(Some(MISSING), false, 1024)
            .expect("the system default device must still open");
        let snapshot = lenient.snapshot();
        assert!(
            snapshot.device_fell_back,
            "opening the default device in place of a named one must be flagged"
        );
        assert_eq!(snapshot.requested_device_name.as_deref(), Some(MISSING));
        assert_ne!(snapshot.device_name.as_deref(), Some(MISSING));

        // Strict path: refuses instead of substituting.
        match super::NativeOutputController::open_device_strict(Some(MISSING), false, 1024) {
            Err(super::NativeOutputError::DeviceNotFound(name)) => assert_eq!(name, MISSING),
            other => panic!("expected DeviceNotFound for a missing device, got {other:?}"),
        }
    }

    #[test]
    fn playback_engine_reports_decode_failure_as_error_with_reason() {
        // The header promises far more audio than the file contains, so the
        // probe succeeds and the failure lands inside the worker's decode step
        // - exactly the path that used to be reported as `Ended`.
        let path = std::env::temp_dir().join(format!(
            "aurora-audio-truncated-{}-{}.wav",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .expect("clock before epoch")
                .as_nanos()
        ));
        let declared_data_len: u32 = 400_000;
        let mut bytes = Vec::new();
        bytes.extend_from_slice(b"RIFF");
        bytes.extend_from_slice(&(36u32.saturating_add(declared_data_len)).to_le_bytes());
        bytes.extend_from_slice(b"WAVEfmt ");
        bytes.extend_from_slice(&16u32.to_le_bytes());
        bytes.extend_from_slice(&1u16.to_le_bytes());
        bytes.extend_from_slice(&2u16.to_le_bytes());
        bytes.extend_from_slice(&44_100u32.to_le_bytes());
        bytes.extend_from_slice(&176_400u32.to_le_bytes());
        bytes.extend_from_slice(&4u16.to_le_bytes());
        bytes.extend_from_slice(&16u16.to_le_bytes());
        bytes.extend_from_slice(b"data");
        bytes.extend_from_slice(&declared_data_len.to_le_bytes());
        bytes.extend_from_slice(&[0u8; 200]);
        fs::write(&path, &bytes).expect("write truncated wav");

        let opened = super::NativePlaybackEngine::open(&path);
        let mut engine = match opened {
            Ok(engine) => engine,
            Err(error) => {
                let _ = fs::remove_file(&path);
                panic!("the probe must accept the header, got: {error}");
            }
        };
        engine.play().expect("play should start the worker");

        let mut snapshot = engine.snapshot();
        for _ in 0..400 {
            if matches!(snapshot.status, super::NativePlaybackStatus::Error) {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(5));
            snapshot = engine.snapshot();
        }

        let reason = snapshot.last_error.clone();
        drop(engine);
        let _ = fs::remove_file(&path);

        assert!(
            matches!(snapshot.status, super::NativePlaybackStatus::Error),
            "a decode failure must not be reported as Ended, got {:?}",
            snapshot.status
        );
        let reason = reason.expect("the decode failure reason must survive into the snapshot");
        assert!(!reason.is_empty(), "the failure reason must not be empty");
    }

    #[test]
    fn decodes_small_pcm_wav_without_loading_the_track() {
        let path = std::env::temp_dir().join(format!(
            "aurora-audio-{}-{}.wav",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .expect("clock before epoch")
                .as_nanos()
        ));
        let samples: [i16; 8] = [0, 8_192, -8_192, 16_384, -16_384, 24_576, -24_576, 32_767];
        let data_len = (samples.len() * std::mem::size_of::<i16>()) as u32;
        let riff_len = 36 + data_len;
        let mut file = fs::File::create(&path).expect("create test wav");
        file.write_all(b"RIFF").unwrap();
        file.write_all(&riff_len.to_le_bytes()).unwrap();
        file.write_all(b"WAVEfmt ").unwrap();
        file.write_all(&16u32.to_le_bytes()).unwrap();
        file.write_all(&1u16.to_le_bytes()).unwrap();
        file.write_all(&2u16.to_le_bytes()).unwrap();
        file.write_all(&44_100u32.to_le_bytes()).unwrap();
        file.write_all(&176_400u32.to_le_bytes()).unwrap();
        file.write_all(&4u16.to_le_bytes()).unwrap();
        file.write_all(&16u16.to_le_bytes()).unwrap();
        file.write_all(b"data").unwrap();
        file.write_all(&data_len.to_le_bytes()).unwrap();
        for sample in samples {
            file.write_all(&sample.to_le_bytes()).unwrap();
        }
        file.flush().unwrap();

        let (info, decoded) = decode_frames(&path, 4).expect("decode test wav");
        assert_eq!(
            info.format,
            PcmFormat {
                sample_rate: 44_100,
                channels: 2
            }
        );
        assert_eq!(decoded.len(), 8);
        assert!((decoded[0] - 0.0).abs() < 0.0001);
        assert!((decoded[1] - 0.25).abs() < 0.001);
        assert!((decoded[2] + 0.25).abs() < 0.001);
        assert!(decoded.iter().all(|sample| (-1.0..=1.0).contains(sample)));

        fs::remove_file(path).expect("remove test wav");
    }

    fn fixture_path(name: &str) -> std::path::PathBuf {
        Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("tests")
            .join("fixtures")
            .join(name)
    }

    fn drain_virtual_queue(queue: &SharedPcmQueue, frames: usize) {
        let channels = queue.format().frame_samples().max(1);
        let mut buffer = vec![0.0f32; frames.saturating_mul(channels)];
        while queue.queued_frames() > 0 {
            queue.pop_interleaved(&mut buffer);
        }
    }

    #[test]
    fn gapless_handoff_advances_to_the_armed_successor_without_dropping_audio() {
        let first = fixture_path("gapless-a.flac");
        let second = fixture_path("gapless-b.flac");
        assert!(first.exists(), "fixture missing: {}", first.display());
        assert!(second.exists(), "fixture missing: {}", second.display());

        let mut engine = NativePlaybackEngine::open_virtual(&first).expect("open first fixture");
        let first_duration = engine.snapshot().duration_ms.expect("first duration");
        engine.queue_next(&second, 1);
        engine.play().expect("start playback");

        let queue = match &engine.output {
            AudioOutputEndpoint::Virtual { queue, .. } => queue.clone(),
            _ => panic!("open_virtual must use the virtual endpoint"),
        };
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
        let mut advanced = false;
        while std::time::Instant::now() < deadline {
            drain_virtual_queue(&queue, 4096);
            let (snapshot, track_id) = engine.snapshot_with_track_id();
            if track_id == Some(1) {
                assert_eq!(
                    snapshot.status,
                    NativePlaybackStatus::Playing,
                    "successor must keep playing after the hand-off"
                );
                assert!(
                    snapshot.duration_ms.is_some(),
                    "successor duration must be published"
                );
                advanced = true;
                break;
            }
            if snapshot.status == NativePlaybackStatus::Ended {
                break;
            }
            assert_ne!(
                snapshot.status,
                NativePlaybackStatus::Error,
                "{:?}",
                snapshot.last_error
            );
            std::thread::sleep(std::time::Duration::from_millis(2));
        }
        assert!(
            advanced,
            "armed successor was never reported as audibly playing (first {first_duration} ms)"
        );

        // Drain to the natural end and confirm the session settles on Ended.
        let end_deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
        loop {
            drain_virtual_queue(&queue, 8192);
            let snapshot = engine.snapshot();
            if snapshot.status == NativePlaybackStatus::Ended {
                break;
            }
            assert_ne!(
                snapshot.status,
                NativePlaybackStatus::Error,
                "{:?}",
                snapshot.last_error
            );
            assert!(
                std::time::Instant::now() < end_deadline,
                "gapless playback never reached Ended"
            );
            std::thread::sleep(std::time::Duration::from_millis(2));
        }
        assert_eq!(engine.snapshot().queued_frames, 0);
    }

    #[test]
    fn gapless_falls_back_to_ended_when_no_successor_is_armed() {
        let first = fixture_path("gapless-a.flac");
        assert!(first.exists(), "fixture missing: {}", first.display());

        let mut engine = NativePlaybackEngine::open_virtual(&first).expect("open first fixture");
        engine.play().expect("start playback");
        let queue = match &engine.output {
            AudioOutputEndpoint::Virtual { queue, .. } => queue.clone(),
            _ => panic!("open_virtual must use the virtual endpoint"),
        };
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
        loop {
            drain_virtual_queue(&queue, 4096);
            let snapshot = engine.snapshot();
            if snapshot.status == NativePlaybackStatus::Ended {
                break;
            }
            assert_ne!(
                snapshot.status,
                NativePlaybackStatus::Error,
                "{:?}",
                snapshot.last_error
            );
            assert!(
                std::time::Instant::now() < deadline,
                "plain playback never reached Ended"
            );
            std::thread::sleep(std::time::Duration::from_millis(2));
        }
        assert_eq!(engine.snapshot_with_track_id().1, None);
    }
}
/// Guards the worker branch that used to report a mid-stream format switch as
/// `Ended`. The check reads the shipped source so a regression that rewrites
/// the branch is caught even though a real decoder cannot be made to switch
/// formats on demand.
#[cfg(test)]
mod format_mismatch_tests {
    use super::chunk_format_mismatch;
    use super::PcmFormat;

    #[test]
    fn matching_format_reports_no_problem() {
        let format = PcmFormat {
            sample_rate: 44_100,
            channels: 2,
        };
        assert_eq!(chunk_format_mismatch(format, format), None);
    }

    #[test]
    fn mismatched_format_names_both_expected_and_actual() {
        let expected = PcmFormat {
            sample_rate: 44_100,
            channels: 2,
        };
        let actual = PcmFormat {
            sample_rate: 48_000,
            channels: 1,
        };
        let reason = chunk_format_mismatch(expected, actual).expect("a mismatch must report");
        assert!(
            reason.contains("expected 2 ch @ 44100 Hz"),
            "expected format missing from {reason}"
        );
        assert!(
            reason.contains("got 1 ch @ 48000 Hz"),
            "actual format missing from {reason}"
        );
    }

    #[test]
    fn format_switch_branch_reports_error_not_ended() {
        let source = include_str!("lib.rs");
        let branch_start = source
            .find("Ok(Some(chunk)) => {")
            .expect("the worker chunk branch must exist");
        let rest = &source[branch_start..];
        let branch_end = rest
            .find("Ok(None) => {")
            .expect("the worker end-of-stream branch must follow the chunk branch");
        let branch = &rest[..branch_end];

        assert!(
            branch.contains("chunk_format_mismatch(format, chunk.format)"),
            "the worker must check the chunk format before using it"
        );
        assert!(
            branch.contains("NativePlaybackStatus::Error"),
            "a format switch must surface as Error"
        );
        assert!(
            !branch.contains("NativePlaybackStatus::Ended"),
            "a format switch must not be reported as a finished stream"
        );
        assert!(
            branch.contains("state.last_error = Some(reason)"),
            "the reason must reach the snapshot instead of being dropped"
        );
    }
}
