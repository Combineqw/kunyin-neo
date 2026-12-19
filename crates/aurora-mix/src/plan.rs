//! Transition planning data model shared by the offline analyzer, the router and
//! the audio engine. Pure data: no audio dependencies here.

use serde::{Deserialize, Serialize};

/// User-facing hand-off configuration (`Off` / `GaplessOnly` / `AutoMix`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub enum MixMode {
    /// Keep the legacy single-track behaviour (including the M107 same-format
    /// FLAC hand-off). No dual-deck engine is started.
    Off,
    /// Dual-deck engine, always plain zero-gap concatenation (no analysis, no mixes).
    GaplessOnly,
    /// Dual-deck engine with offline head/tail analysis and automatic strategy routing.
    #[default]
    AutoMix,
}

/// Transition engine configuration. Defaults are the production defaults.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct MixOptions {
    pub mode: MixMode,
    /// Upper bound for the audible overlap of a mix (SilenceTrim's micro fades excluded).
    pub max_transition_ms: u32,
    /// Allow the engine to gently change the tempo of the incoming deck during a
    /// BeatAlign transition and ramp it back to 1.0x afterwards.
    pub allow_tempo_adjust: bool,
    /// Compensate the loudness difference between the outgoing and incoming deck.
    pub loudness_balance: bool,
}

impl Default for MixOptions {
    fn default() -> Self {
        Self {
            mode: MixMode::AutoMix,
            max_transition_ms: 4_000,
            allow_tempo_adjust: true,
            loudness_balance: true,
        }
    }
}

impl MixOptions {
    pub fn off() -> Self {
        Self {
            mode: MixMode::Off,
            ..Self::default()
        }
    }

    pub fn gapless_only() -> Self {
        Self {
            mode: MixMode::GaplessOnly,
            ..Self::default()
        }
    }
}

/// ReplayGain tags as parsed from the file (same shape as the renderer type).
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ReplayGainTag {
    pub track_db: Option<f64>,
    pub album_db: Option<f64>,
    pub track_peak: Option<f64>,
    pub album_peak: Option<f64>,
}

/// Metadata supplied by the host for one queue item (used by routing + loudness).
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct TrackMixMeta {
    pub title: Option<String>,
    pub artist: Option<String>,
    pub album: Option<String>,
    pub album_artist: Option<String>,
    pub track_no: Option<u32>,
    pub duration_ms: Option<u64>,
    pub replay_gain: Option<ReplayGainTag>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum TransitionStrategy {
    Gapless,
    SilenceTrim,
    Crossfade,
    BeatAlign,
}

impl TransitionStrategy {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Gapless => "gapless",
            Self::SilenceTrim => "silenceTrim",
            Self::Crossfade => "crossfade",
            Self::BeatAlign => "beatAlign",
        }
    }
}

/// Per-track facts recorded in the structured transition log.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrackLogInfo {
    pub track_id: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bpm: Option<f32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub beat_confidence: Option<f32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rms_db: Option<f32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub lufs: Option<f32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub replay_gain_db: Option<f32>,
}

#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SilenceTrimLog {
    pub tail_trim_ms: f32,
    pub head_trim_ms: f32,
    pub threshold_dbfs: f32,
}

#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OverlapLog {
    /// Position in the outgoing track where the transition begins (ms).
    pub start_ms: f64,
    /// Position in the outgoing track where the outgoing deck stops (ms).
    pub end_ms: f64,
    pub duration_ms: f32,
    pub fade_in_ms: f32,
    pub fade_out_ms: f32,
}

#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppliedGainLog {
    pub gain_a_linear: f32,
    pub gain_b_linear: f32,
    pub tempo_adjust: bool,
    pub bass_swap: bool,
}

/// One structured decision record (JSON-friendly) produced per transition.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TransitionLogEntry {
    /// Wall-clock milliseconds since the Unix epoch when the plan was decided.
    pub decided_at_ms: u64,
    /// Unix milliseconds when the engine actually started the overlap (filled by the engine).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub started_at_ms: Option<u64>,
    pub strategy: String,
    pub mode: String,
    pub from: TrackLogInfo,
    pub to: TrackLogInfo,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub silence_trim: Option<SilenceTrimLog>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub overlap: Option<OverlapLog>,
    pub applied: AppliedGainLog,
    /// Offset (ms) from transition start where the audible/current track switches to B.
    pub audible_switch_offset_ms: f32,
    /// Free-form reason describing which rule picked the strategy.
    pub reason: String,
    /// "planned" while pending, "completed" / "cancelled" set by the engine.
    pub outcome: String,
}

/// Fully resolved transition for one outgoing/incoming pair.
#[derive(Debug, Clone, PartialEq)]
pub struct TransitionPlan {
    pub strategy: TransitionStrategy,
    /// Frames (at output rate) during which both decks are active (0 for pure Gapless).
    pub overlap_frames: u64,
    /// Rising equal-power envelope length for the incoming deck (output frames).
    pub fade_in_frames: u64,
    /// Falling equal-power envelope length for the outgoing deck (output frames).
    pub fade_out_frames: u64,
    /// Frames of the outgoing deck's tail to cut before its natural end.
    pub tail_cut_frames: u64,
    /// Frames of the incoming deck's head to skip before it becomes audible.
    pub head_skip_frames: u64,
    /// Incoming deck tempo factor during the aligned overlap (1.0 = unchanged).
    pub b_speed: f32,
    /// Apply the tempo factor (and its ramp back to 1.0 after the overlap).
    pub tempo_adjust: bool,
    /// Apply the bass-swap (high-pass on B / low-pass on A) filtering during the overlap.
    pub bass_swap: bool,
    /// Linear loudness-balance gains applied to the outgoing / incoming decks.
    pub gain_a: f32,
    pub gain_b: f32,
    /// Offset from transition start (frames) where the audible track switches to B.
    pub audible_switch_offset: u64,
    /// Frames B waits after the overlap starts before entering (BeatAlign phase alignment).
    pub b_entry_delay_frames: u64,
    /// After the overlap, frames used to ramp B's tempo back to 1.0x (0 when not adjusting).
    pub b_ramp_back_frames: u64,
    /// Structured log template for this decision.
    pub log: TransitionLogEntry,
}

impl TransitionPlan {
    /// Plain zero-gap plan: no overlap, no effects.
    pub fn gapless(log: TransitionLogEntry) -> Self {
        Self {
            strategy: TransitionStrategy::Gapless,
            overlap_frames: 0,
            fade_in_frames: 0,
            fade_out_frames: 0,
            tail_cut_frames: 0,
            head_skip_frames: 0,
            b_speed: 1.0,
            tempo_adjust: false,
            bass_swap: false,
            gain_a: 1.0,
            gain_b: 1.0,
            audible_switch_offset: 0,
            b_entry_delay_frames: 0,
            b_ramp_back_frames: 0,
            log,
        }
    }
}

/// Current Unix time in milliseconds (0 if the clock is unavailable).
pub fn unix_now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}
