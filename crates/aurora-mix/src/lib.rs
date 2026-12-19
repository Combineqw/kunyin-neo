//! `aurora-mix`: offline head/tail analysis and transition routing for the
//! local gapless / AutoMix playback engine (pure Rust, no platform dependencies).

pub mod analyze;
pub mod plan;
pub mod router;

pub use analyze::{
    analyze_window, leading_silence_ms, slice_rms_db, to_mono, trailing_silence_ms, BeatInfo,
    EnergyEnvelope, WindowAnalysis, DEFAULT_ANALYSIS_WINDOW_MS, MAX_BPM, MIN_BPM, SILENCE_RMS,
};
pub use plan::{
    unix_now_ms, AppliedGainLog, MixMode, MixOptions, OverlapLog, ReplayGainTag, SilenceTrimLog,
    TrackLogInfo, TrackMixMeta, TransitionLogEntry, TransitionPlan, TransitionStrategy,
};
pub use router::{album_continuous, plan_transition, RouterConfig, RouterInput};
