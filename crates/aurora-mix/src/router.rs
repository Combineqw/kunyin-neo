//! Transition router: turns metadata + offline window analyses into a concrete
//! [`TransitionPlan`] (Gapless / SilenceTrim / Crossfade / BeatAlign).

use crate::analyze::{leading_silence_ms, trailing_silence_ms, WindowAnalysis, SILENCE_RMS};
use crate::plan::{
    unix_now_ms, AppliedGainLog, MixMode, MixOptions, OverlapLog, SilenceTrimLog, TrackLogInfo,
    TrackMixMeta, TransitionLogEntry, TransitionPlan, TransitionStrategy,
};
use serde::{Deserialize, Serialize};

/// Tunable thresholds (centralised so listening tests can adjust them).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct RouterConfig {
    /// Beats per minute difference (relative) above which beat alignment is not attempted.
    pub max_beat_align_tempo_diff: f32,
    /// Relative tempo difference still considered "gentle" for a speed nudge during BeatAlign.
    pub max_tempo_adjust_diff: f32,
    /// Minimum confidence for both sides before trusting the beat grid.
    pub beat_confidence_threshold: f32,
    /// Minimum mixable region (ms) for an overlap; shorter tails use SilenceTrim.
    pub min_overlap_ms: f32,
    /// Default crossfade overlap (ms) when energy envelopes give no better hint.
    pub default_crossfade_ms: f32,
    /// Silence trim threshold in dBFS.
    pub silence_threshold_dbfs: f32,
    /// Micro fade duration for SilenceTrim (ms), clamped to 5..15 ms.
    pub micro_fade_ms: f32,
    /// Speech/vocal heuristic threshold above which a non-rhythmic pair uses SilenceTrim.
    pub speech_vocal_activity_threshold: f32,
    /// Energy continuity threshold (dB) for the Gapless "live/DJ mix" rule.
    pub energy_continuity_db: f32,
    /// Maximum loudness-balance correction (dB, positive or negative).
    pub max_loudness_correction_db: f32,
}

impl Default for RouterConfig {
    fn default() -> Self {
        Self {
            max_beat_align_tempo_diff: 0.06,
            max_tempo_adjust_diff: 0.06,
            beat_confidence_threshold: 0.5,
            min_overlap_ms: 1_200.0,
            default_crossfade_ms: 2_400.0,
            silence_threshold_dbfs: -50.0,
            micro_fade_ms: 8.0,
            speech_vocal_activity_threshold: 0.6,
            energy_continuity_db: 3.0,
            max_loudness_correction_db: 12.0,
        }
    }
}

/// Everything the router needs for one adjacent pair.
#[derive(Debug, Clone)]
pub struct RouterInput<'a> {
    pub options: &'a MixOptions,
    pub config: &'a RouterConfig,
    pub output_sample_rate: u32,
    pub a_meta: &'a TrackMixMeta,
    pub b_meta: &'a TrackMixMeta,
    /// Analysis of the outgoing track's tail window (last ~25 s).
    pub a_tail: Option<&'a WindowAnalysis>,
    /// Analysis of the incoming track's head window (first ~25 s).
    pub b_head: Option<&'a WindowAnalysis>,
    /// Effective audible duration of A (ms) used when no tail window analysis is available.
    pub a_duration_ms: u64,
    /// Effective audible duration of B (ms).
    pub b_duration_ms: u64,
    /// Length of the analysed tail window (ms) if known.
    pub a_tail_window_ms: Option<f32>,
}

impl<'a> RouterInput<'a> {
    /// Convenience: can the host attempt a simple gapless concat (no analysis at all)?
    pub fn album_continuous(&self) -> bool {
        album_continuous(self.a_meta, self.b_meta)
    }
}

/// Same album (non-empty title, same album artist when both present) and
/// consecutive track numbers.
pub fn album_continuous(a: &TrackMixMeta, b: &TrackMixMeta) -> bool {
    let (Some(album_a), Some(album_b)) = (a.album.as_deref(), b.album.as_deref()) else {
        return false;
    };
    let album_a = album_a.trim();
    let album_b = album_b.trim();
    if album_a.is_empty() || album_b.is_empty() || !album_a.eq_ignore_ascii_case(album_b) {
        return false;
    }
    match (a.album_artist.as_deref(), b.album_artist.as_deref()) {
        (Some(aa), Some(ba))
            if !aa.trim().is_empty()
                && !ba.trim().is_empty()
                && !aa.trim().eq_ignore_ascii_case(ba.trim()) =>
        {
            return false;
        }
        _ => {}
    }
    match (a.track_no, b.track_no) {
        (Some(na), Some(nb)) => nb == na.saturating_add(1),
        _ => false,
    }
}

/// Loudness proxy in "higher = louder" terms: ReplayGain tags are stored as the
/// *gain to apply* (a quiet track carries a positive gain), so the proxy is the
/// negated gain; without tags the measured window LUFS estimate is used.
fn meta_loudness_db(meta: &TrackMixMeta, analysis_lufs: Option<f32>) -> Option<f32> {
    if let Some(rg) = &meta.replay_gain {
        if let Some(track) = rg.track_db.filter(|v| v.is_finite()) {
            return Some(-(track as f32));
        }
        if let Some(album) = rg.album_db.filter(|v| v.is_finite()) {
            return Some(-(album as f32));
        }
    }
    analysis_lufs
}

fn track_log(
    track_id: usize,
    meta: &TrackMixMeta,
    analysis: Option<&WindowAnalysis>,
) -> TrackLogInfo {
    TrackLogInfo {
        track_id,
        title: meta.title.clone(),
        bpm: analysis.map(|a| a.beat.bpm),
        beat_confidence: analysis.map(|a| a.beat.confidence),
        rms_db: analysis.map(|a| a.rms_db),
        lufs: analysis.map(|a| a.lufs_est),
        replay_gain_db: meta
            .replay_gain
            .as_ref()
            .and_then(|rg| rg.track_db.or(rg.album_db))
            .map(|v| v as f32),
    }
}

fn ms_to_frames(ms: f32, sample_rate: u32) -> u64 {
    ((ms.max(0.0) as f64) * f64::from(sample_rate.max(1)) / 1000.0).round() as u64
}

fn frames_to_ms(frames: u64, sample_rate: u32) -> f32 {
    frames as f32 * 1000.0 / sample_rate.max(1) as f32
}

/// Decide and resolve the transition plan for one outgoing/incoming pair.
pub fn plan_transition(input: &RouterInput<'_>) -> TransitionPlan {
    let now = unix_now_ms();
    let sr = input.output_sample_rate.max(1);
    let from = track_log(0, input.a_meta, input.a_tail);
    let to = track_log(1, input.b_meta, input.b_head);
    let make_log = |strategy: TransitionStrategy, mode: MixMode, reason: &str| TransitionLogEntry {
        decided_at_ms: now,
        started_at_ms: None,
        strategy: strategy.as_str().to_string(),
        mode: format!("{mode:?}"),
        from: from.clone(),
        to: to.clone(),
        silence_trim: None,
        overlap: None,
        applied: AppliedGainLog::default(),
        audible_switch_offset_ms: 0.0,
        reason: reason.to_string(),
        outcome: "planned".to_string(),
    };

    // 1. GaplessOnly: never analyse, always zero-gap.
    if input.options.mode == MixMode::GaplessOnly {
        let log = make_log(
            TransitionStrategy::Gapless,
            MixMode::GaplessOnly,
            "gapless-only-mode",
        );
        return TransitionPlan::gapless(log);
    }
    if input.options.mode == MixMode::Off {
        let log = make_log(TransitionStrategy::Gapless, MixMode::Off, "off-mode");
        return TransitionPlan::gapless(log);
    }

    // 2. Album-continuous pair (same album + consecutive track numbers) → Gapless.
    if album_continuous(input.a_meta, input.b_meta) {
        let log = make_log(
            TransitionStrategy::Gapless,
            MixMode::AutoMix,
            "album-continuous",
        );
        return TransitionPlan::gapless(log);
    }

    // Without both analyses the router cannot judge energy or rhythm: fall back
    // to a plain zero-gap hand-off (safe, never wrong-sounding).
    let (Some(a_tail), Some(b_head)) = (input.a_tail, input.b_head) else {
        let log = make_log(
            TransitionStrategy::Gapless,
            MixMode::AutoMix,
            "no-analysis-fallback",
        );
        return TransitionPlan::gapless(log);
    };
    let cfg = input.config;
    let max_transition_ms = input.options.max_transition_ms.max(200) as f32;

    // Effective audible end of A within its tail window and audible head start of B.
    let a_tail_trail_ms = trailing_silence_ms(a_tail).min(a_tail.window_ms);
    let a_audible_end_ms = (a_tail.window_ms - a_tail_trail_ms).max(0.0);
    let a_head_lead_ms = leading_silence_ms(b_head).min(b_head.window_ms);
    let b_audible_from_ms = a_head_lead_ms;
    // Mixable region: how much of A's audible tail can overlap with B's audible head.
    let mixable_ms = a_audible_end_ms.min(b_head.window_ms - b_audible_from_ms);
    let a_silent_tail = a_tail.peak_rms_db < cfg.silence_threshold_dbfs;
    let b_silent_head = b_head.peak_rms_db < cfg.silence_threshold_dbfs;

    let conf_a = a_tail.beat.confidence;
    let conf_b = b_head.beat.confidence;
    let bpm_a = a_tail.beat.bpm;
    let bpm_b = b_head.beat.bpm;
    let conf_threshold = cfg.beat_confidence_threshold;
    let both_rhythmic =
        conf_a >= conf_threshold && conf_b >= conf_threshold && bpm_a > 0.0 && bpm_b > 0.0;
    let tempo_diff = if bpm_a > 0.0 && bpm_b > 0.0 {
        (bpm_a - bpm_b).abs() / bpm_a
    } else {
        f32::INFINITY
    };
    let speech_like = !both_rhythmic
        && (a_tail.vocal_activity >= cfg.speech_vocal_activity_threshold
            || b_head.vocal_activity >= cfg.speech_vocal_activity_threshold);

    // Loudness balance (applied to every strategy; pure Gapless keeps 1.0).
    let loudness = |strategy: TransitionStrategy| -> (f32, f32, AppliedGainLog) {
        if !input.options.loudness_balance || strategy == TransitionStrategy::Gapless {
            return (
                1.0,
                1.0,
                AppliedGainLog {
                    gain_a_linear: 1.0,
                    gain_b_linear: 1.0,
                    tempo_adjust: false,
                    bass_swap: false,
                },
            );
        }
        let la = meta_loudness_db(input.a_meta, Some(a_tail.lufs_est));
        let lb = meta_loudness_db(input.b_meta, Some(b_head.lufs_est));
        // la/lb are louder-is-higher proxies: boost B when A is louder.
        let correction_db = match (la, lb) {
            (Some(a), Some(b)) => (a - b).clamp(
                -cfg.max_loudness_correction_db,
                cfg.max_loudness_correction_db,
            ),
            _ => 0.0,
        };
        let gain_b = 10.0f32.powf(correction_db / 20.0);
        (
            1.0,
            gain_b,
            AppliedGainLog {
                gain_a_linear: 1.0,
                gain_b_linear: gain_b,
                tempo_adjust: false,
                bass_swap: false,
            },
        )
    };

    // 3. Gapless rule ②: energy continuity across the seam (live / DJ mix).
    // Tail neither decays toward silence nor does the head ramp up from silence,
    // and their end/start levels match within the threshold.
    // Only applies when the pair is not beat-alignable: two rhythmic tracks with a
    // compatible tempo are routed to BeatAlign instead (a live DJ mix aligns beats).
    if !both_rhythmic && !a_silent_tail && !b_silent_head {
        let end_a = tail_segment(rms_window(
            a_tail,
            a_audible_end_ms - 1_000.0,
            a_audible_end_ms,
        ));
        let before_a = rms_window(
            a_tail,
            a_audible_end_ms - 3_000.0,
            a_audible_end_ms - 1_000.0,
        );
        let start_b = rms_window(b_head, b_audible_from_ms, b_audible_from_ms + 1_000.0);
        let after_b = rms_window(
            b_head,
            b_audible_from_ms + 1_000.0,
            b_audible_from_ms + 3_000.0,
        );
        let a_not_decaying =
            end_a.is_none() || before_a.is_none() || (end_a.unwrap() - before_a.unwrap()) > -2.0;
        let b_not_ramping =
            start_b.is_none() || after_b.is_none() || (start_b.unwrap() - after_b.unwrap()) > -2.0;
        if let (Some(ea), Some(sb)) = (end_a, start_b) {
            // Continuous live/DJ material is loud across the whole tail/head and
            // its local level sits close to the window average; a steady tone or
            // a fully decaying track does not satisfy the level-consistency part.
            let steady = (ea - a_tail.rms_db).abs() <= 1.5
                && (sb - b_head.rms_db).abs() <= 1.5
                && a_tail.rms_db > -40.0
                && b_head.rms_db > -40.0;
            let continuous = steady
                && (ea - sb).abs() <= cfg.energy_continuity_db
                && a_not_decaying
                && b_not_ramping;
            if continuous {
                let log = make_log(
                    TransitionStrategy::Gapless,
                    MixMode::AutoMix,
                    "energy-continuous",
                );
                return TransitionPlan::gapless(log);
            }
        }
    }

    // 4. SilenceTrim: too short a mixable region, speech/podcast-like material,
    // or an ambience with no rhythm that clearly has silence edges to cut.
    let trim_tail_frames = ms_to_frames(a_tail_trail_ms.min(a_audible_end_ms), sr);
    let trim_head_frames = ms_to_frames(a_head_lead_ms, sr);
    let micro_fade = cfg.micro_fade_ms.clamp(5.0, 15.0);
    let micro_fade_frames = ms_to_frames(micro_fade, sr).max(1);
    let silencetrim_reason = if mixable_ms < cfg.min_overlap_ms {
        Some("mixable-region-too-short")
    } else if speech_like {
        Some("speech-like")
    } else if !both_rhythmic
        && (a_tail.peak_rms_db - a_tail.rms_db) > 12.0
        && (b_head.peak_rms_db - b_head.rms_db) > 12.0
        && a_tail.vocal_activity < 0.2
        && b_head.vocal_activity < 0.2
    {
        // Mostly-silent ambience with faint peaks and no vocal/rhythm structure.
        Some("ambient-with-silence")
    } else {
        None
    };
    if let Some(reason) = silencetrim_reason {
        let (gain_a, gain_b, applied) = loudness(TransitionStrategy::SilenceTrim);
        let mut log = make_log(TransitionStrategy::SilenceTrim, MixMode::AutoMix, reason);
        log.silence_trim = Some(SilenceTrimLog {
            tail_trim_ms: frames_to_ms(trim_tail_frames, sr),
            head_trim_ms: frames_to_ms(trim_head_frames, sr),
            threshold_dbfs: cfg.silence_threshold_dbfs,
        });
        log.overlap = Some(OverlapLog {
            start_ms: f64::from(a_audible_end_ms) - f64::from(micro_fade),
            end_ms: f64::from(a_audible_end_ms),
            duration_ms: micro_fade,
            fade_in_ms: micro_fade,
            fade_out_ms: micro_fade,
        });
        log.applied = applied;
        log.audible_switch_offset_ms = micro_fade;
        // The micro-fade window overlays the tail end of A's audible content:
        // A fades out across it, B enters right after it and gets its own
        // post-transition micro fade-in.
        return TransitionPlan {
            strategy: TransitionStrategy::SilenceTrim,
            overlap_frames: micro_fade_frames,
            b_entry_delay_frames: micro_fade_frames,
            fade_in_frames: micro_fade_frames,
            fade_out_frames: micro_fade_frames,
            tail_cut_frames: trim_tail_frames,
            head_skip_frames: trim_head_frames,
            b_speed: 1.0,
            tempo_adjust: false,
            bass_swap: false,
            gain_a,
            gain_b,
            audible_switch_offset: micro_fade_frames,
            b_ramp_back_frames: 0,
            log,
        };
    }

    // 5. BeatAlign: both rhythmic and within the safe tempo range.
    if both_rhythmic && tempo_diff <= cfg.max_beat_align_tempo_diff {
        let ratio = bpm_a / bpm_b; // B playback speed so its tempo matches A
        let can_nudge = input.options.allow_tempo_adjust
            && (ratio - 1.0).abs() <= cfg.max_tempo_adjust_diff
            && (ratio - 1.0).abs() > 1e-4;
        // Without a tempo nudge, only accept an essentially identical tempo (phase-only alignment).
        if input.options.allow_tempo_adjust || (ratio - 1.0).abs() <= 0.01 {
            let b_speed = if can_nudge { ratio } else { 1.0 };
            if let Some(plan) = beat_align_plan(
                input,
                a_tail,
                b_head,
                a_audible_end_ms,
                b_audible_from_ms,
                b_speed,
                can_nudge,
                max_transition_ms,
                &loudness(TransitionStrategy::BeatAlign),
                &make_log(
                    TransitionStrategy::BeatAlign,
                    MixMode::AutoMix,
                    if can_nudge {
                        "rhythmic-tempo-nudged"
                    } else {
                        "rhythmic-phase-aligned"
                    },
                ),
            ) {
                return plan;
            }
        }
    }

    // 6. Crossfade: everything else (low confidence or tempo out of range).
    let reason = if !both_rhythmic {
        "low-beat-confidence"
    } else {
        "tempo-out-of-range"
    };
    crossfade_plan(
        input,
        a_tail,
        b_head,
        a_audible_end_ms,
        b_audible_from_ms,
        max_transition_ms,
        &loudness(TransitionStrategy::Crossfade),
        &make_log(TransitionStrategy::Crossfade, MixMode::AutoMix, reason),
    )
}

/// RMS (dBFS) of a window analysis between two absolute positions (ms relative
/// to the analysed window start). Returns None when the span is outside the window.
fn rms_window(analysis: &WindowAnalysis, from_ms: f32, to_ms: f32) -> Option<f32> {
    let hop = analysis.envelope.hop_ms.max(0.001);
    let levels = &analysis.envelope.level_db;
    let total = levels.len() as f32 * hop;
    let from = from_ms.max(0.0);
    let to = to_ms.min(total);
    if to - from < hop * 2.0 {
        return None;
    }
    let first = (from / hop).floor() as usize;
    let last = ((to / hop).ceil() as usize).min(levels.len());
    if last <= first + 1 {
        return None;
    }
    let slice = &levels[first..last];
    let mean_power: f32 = slice
        .iter()
        .map(|&db| {
            if db <= -119.0 {
                0.0
            } else {
                10.0f32.powf(db / 10.0)
            }
        })
        .sum::<f32>()
        / slice.len() as f32;
    if mean_power <= 1e-12 {
        Some(-120.0)
    } else {
        Some(10.0 * mean_power.log10())
    }
}

fn tail_segment(value: Option<f32>) -> Option<f32> {
    value.filter(|v| *v > -119.0)
}

#[allow(clippy::too_many_arguments)]
fn beat_align_plan(
    input: &RouterInput<'_>,
    a_tail: &WindowAnalysis,
    b_head: &WindowAnalysis,
    a_audible_end_ms: f32,
    b_audible_from_ms: f32,
    b_speed: f32,
    tempo_adjust: bool,
    max_transition_ms: f32,
    loudness: &(f32, f32, AppliedGainLog),
    base_log: &TransitionLogEntry,
) -> Option<TransitionPlan> {
    let sr = input.output_sample_rate.max(1);
    let bpm_a = a_tail.beat.bpm;
    let bpm_b = b_head.beat.bpm;
    if bpm_a <= 0.0
        || bpm_b <= 0.0
        || a_tail.beat.beats_ms.is_empty()
        || b_head.beat.beats_ms.is_empty()
    {
        return None;
    }
    let speed = if tempo_adjust { b_speed } else { 1.0 };
    // Output-time beat period of A (ms).
    let period_out_ms = 60_000.0 / bpm_a;
    let bar_ms = period_out_ms * 4.0;
    let natural_end_frames = ms_to_frames(a_audible_end_ms, sr);
    let a_beats_frames: Vec<u64> = a_tail
        .beat
        .beats_ms
        .iter()
        .map(|ms| ms_to_frames(*ms, sr))
        .collect();
    // Candidate transition starts: A beats that are phrase boundaries (every 4th
    // beat from the first grid beat) with a preference for lower-energy windows
    // (proxy for lower vocal density: quieter beat neighbourhoods).
    let min_overlap_frames = ms_to_frames(period_out_ms.max(500.0), sr).max(1);
    let max_overlap_frames =
        ms_to_frames(max_transition_ms.min(bar_ms.max(period_out_ms * 2.0)), sr)
            .min(ms_to_frames(max_transition_ms, sr))
            .max(min_overlap_frames);
    let mut candidates: Vec<(u64, u64)> = Vec::new(); // (start_frame, overlap_frames)
    for (index, &beat) in a_beats_frames.iter().enumerate() {
        if index % 4 != 0 {
            continue;
        }
        if beat >= natural_end_frames {
            continue;
        }
        let overlap = natural_end_frames - beat;
        if overlap >= min_overlap_frames && overlap <= max_overlap_frames {
            candidates.push((beat, overlap));
        }
    }
    // Fallback: snap to any beat closest to natural_end - one bar.
    if candidates.is_empty() {
        let target = natural_end_frames.saturating_sub(ms_to_frames(bar_ms, sr));
        let mut best: Option<(u64, u64, u64)> = None;
        for &beat in &a_beats_frames {
            if beat >= natural_end_frames {
                continue;
            }
            let overlap = natural_end_frames - beat;
            if overlap < min_overlap_frames || overlap > max_overlap_frames {
                continue;
            }
            let distance = beat.abs_diff(target);
            if best.map(|(_, _, d)| distance < d).unwrap_or(true) {
                best = Some((beat, overlap, distance));
            }
        }
        if let Some((beat, overlap, _)) = best {
            candidates.push((beat, overlap));
        }
    }
    if candidates.is_empty() {
        return None;
    }
    // Prefer phrase-boundary candidates with the lowest local energy (quieter
    // neighbourhood ~ lower vocal density). Ties keep the earlier candidate.
    let mut chosen = candidates[0];
    let mut chosen_level = f32::MAX;
    for &(start, overlap) in &candidates {
        let start_ms = frames_to_ms(start, sr);
        let end_ms = frames_to_ms(start + overlap, sr);
        let level = rms_window(a_tail, start_ms, end_ms).unwrap_or(0.0);
        if level < chosen_level - 0.25 {
            chosen_level = level;
            chosen = (start, overlap);
        }
    }
    let (start_frame, overlap_frames) = chosen;
    // Align B's beat grid: first B beat after the audible head start, expressed
    // in output-relative milliseconds at the nudge speed.
    let head_ms = b_audible_from_ms;
    let b_first_beat_rel_ms = b_head
        .beat
        .beats_ms
        .iter()
        .map(|ms| (ms - head_ms) / speed)
        .find(|rel| *rel >= -1.0)
        .unwrap_or(0.0)
        .max(0.0);
    let period_out_frames = period_out_ms * sr as f32 / 1000.0;
    // The aligned beat: A's first grid beat at/after the overlap start.
    let a_next_beat = a_beats_frames
        .iter()
        .copied()
        .find(|&b| b >= start_frame)
        .unwrap_or(start_frame);
    let delta_frames = (a_next_beat - start_frame) as f32;
    let b_first_rel_frames = b_first_beat_rel_ms * sr as f32 / 1000.0;
    // Delay B's entry so its first beat lands on A's beat grid.
    let raw_delay = delta_frames - b_first_rel_frames;
    let delay = raw_delay.rem_euclid(period_out_frames);
    let entry_delay_frames = delay.round() as u64;
    if entry_delay_frames >= overlap_frames {
        return None;
    }
    let (gain_a, gain_b, mut applied) = loudness.clone();
    applied.tempo_adjust = tempo_adjust;
    applied.bass_swap = true;
    let overlap_ms = frames_to_ms(overlap_frames, sr);
    let mut log = base_log.clone();
    log.overlap = Some(OverlapLog {
        start_ms: f64::from(frames_to_ms(start_frame, sr)),
        end_ms: f64::from(frames_to_ms(start_frame + overlap_frames, sr)),
        duration_ms: overlap_ms,
        fade_in_ms: overlap_ms,
        fade_out_ms: overlap_ms,
    });
    log.applied = applied.clone();
    log.audible_switch_offset_ms = frames_to_ms(entry_delay_frames, sr) + overlap_ms / 2.0;
    Some(TransitionPlan {
        strategy: TransitionStrategy::BeatAlign,
        overlap_frames,
        fade_in_frames: overlap_frames - entry_delay_frames,
        fade_out_frames: overlap_frames,
        tail_cut_frames: 0,
        head_skip_frames: ms_to_frames(head_ms, sr),
        b_speed: speed,
        tempo_adjust,
        bass_swap: true,
        gain_a,
        gain_b,
        audible_switch_offset: entry_delay_frames + (overlap_frames - entry_delay_frames) / 2,
        b_entry_delay_frames: entry_delay_frames,
        b_ramp_back_frames: if tempo_adjust {
            ms_to_frames(500.0, sr)
        } else {
            0
        },
        log,
    })
}

#[allow(clippy::too_many_arguments)]
fn crossfade_plan(
    input: &RouterInput<'_>,
    a_tail: &WindowAnalysis,
    b_head: &WindowAnalysis,
    a_audible_end_ms: f32,
    b_audible_from_ms: f32,
    max_transition_ms: f32,
    loudness: &(f32, f32, AppliedGainLog),
    base_log: &TransitionLogEntry,
) -> TransitionPlan {
    let sr = input.output_sample_rate.max(1);
    let cfg = input.config;
    let natural_end_frames = ms_to_frames(a_audible_end_ms, sr);
    let mixable_frames = (natural_end_frames)
        .min(ms_to_frames(b_head.window_ms - b_audible_from_ms, sr))
        .max(1);
    // Energy-envelope hint: start the overlap where the outgoing tail has
    // clearly decayed from its local peak (if the envelope shows such a decay),
    // otherwise use the default crossfade length.
    let mut overlap_ms = cfg.default_crossfade_ms.min(max_transition_ms);
    let levels = &a_tail.envelope.level_db;
    let hop = a_tail.envelope.hop_ms.max(0.001);
    if !levels.is_empty() {
        let end_index = ((a_audible_end_ms / hop).ceil() as usize).min(levels.len());
        let scan_from = ((a_audible_end_ms - max_transition_ms * 2.0).max(0.0) / hop) as usize;
        if end_index > scan_from + 4 {
            let peak = levels[scan_from..end_index]
                .iter()
                .cloned()
                .fold(f32::MIN, f32::max);
            if let Some(offset) = levels[scan_from..end_index]
                .iter()
                .position(|&db| db <= peak - 6.0)
            {
                let decay_start_ms = (scan_from + offset) as f32 * hop;
                let decay_len = (a_audible_end_ms - decay_start_ms).max(cfg.min_overlap_ms / 2.0);
                // Prefer a fade that covers the decay but stays within the limits.
                overlap_ms = decay_len.clamp(
                    cfg.min_overlap_ms.min(max_transition_ms),
                    cfg.default_crossfade_ms.min(max_transition_ms),
                );
            }
        }
    }
    overlap_ms = overlap_ms.min(max_transition_ms).max(50.0);
    let mut overlap_frames = ms_to_frames(overlap_ms, sr).min(mixable_frames).max(1);
    if overlap_frames > mixable_frames {
        overlap_frames = mixable_frames;
    }
    let (gain_a, gain_b, applied) = loudness.clone();
    let overlap_ms_final = frames_to_ms(overlap_frames, sr);
    let start_frames = natural_end_frames.saturating_sub(overlap_frames);
    let mut log = base_log.clone();
    log.overlap = Some(OverlapLog {
        start_ms: f64::from(frames_to_ms(start_frames, sr)),
        end_ms: f64::from(frames_to_ms(natural_end_frames, sr)),
        duration_ms: overlap_ms_final,
        fade_in_ms: overlap_ms_final,
        fade_out_ms: overlap_ms_final,
    });
    log.applied = applied.clone();
    log.audible_switch_offset_ms = overlap_ms_final / 2.0;
    TransitionPlan {
        strategy: TransitionStrategy::Crossfade,
        overlap_frames,
        fade_in_frames: overlap_frames,
        fade_out_frames: overlap_frames,
        tail_cut_frames: 0,
        head_skip_frames: ms_to_frames(b_audible_from_ms, sr),
        b_speed: 1.0,
        tempo_adjust: false,
        bass_swap: false,
        gain_a,
        gain_b,
        audible_switch_offset: overlap_frames / 2,
        b_entry_delay_frames: 0,
        b_ramp_back_frames: 0,
        log,
    }
}

/// RMS linear value corresponding to `dbfs`.
pub fn dbfs_to_linear(dbfs: f32) -> f32 {
    10.0f32.powf(dbfs / 20.0)
}

/// True when the configured silence threshold is below the constant used by the analyzer.
pub fn silence_threshold_linear() -> f32 {
    SILENCE_RMS
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::analyze::analyze_window;
    use std::f32::consts::PI;

    fn click_track(bpm: f32, seconds: f32, sr: u32, phase_ms: f32) -> Vec<f32> {
        let total = (seconds * sr as f32) as usize;
        let mut samples = vec![0.0f32; total];
        let period = 60.0 / bpm;
        let mut t = phase_ms / 1000.0;
        while t < seconds {
            let start = (t * sr as f32) as usize;
            let len = ((0.008 * sr as f32) as usize).min(total.saturating_sub(start));
            for (i, slot) in samples[start..start + len].iter_mut().enumerate() {
                let env = (-(i as f32) / (0.002 * sr as f32)).exp();
                *slot += 0.7 * env * (2.0 * PI * 2000.0 * i as f32 / sr as f32).sin();
            }
            t += period;
        }
        samples
    }

    fn tone(
        freq: f32,
        seconds: f32,
        sr: u32,
        amplitude: f32,
        fade_tail_s: f32,
        fade_head_s: f32,
    ) -> Vec<f32> {
        let total = (seconds * sr as f32) as usize;
        let mut samples: Vec<f32> = (0..total)
            .map(|i| amplitude * (2.0 * PI * freq * i as f32 / sr as f32).sin())
            .collect();
        let head = (fade_head_s * sr as f32) as usize;
        let tail = (fade_tail_s * sr as f32) as usize;
        for (i, slot) in samples.iter_mut().take(head.min(total)).enumerate() {
            *slot *= i as f32 / head.max(1) as f32;
        }
        for (i, slot) in samples.iter_mut().rev().take(tail.min(total)).enumerate() {
            *slot *= i as f32 / tail.max(1) as f32;
        }
        samples
    }

    fn base_input<'a>(
        options: &'a MixOptions,
        config: &'a RouterConfig,
        a_tail: Option<&'a WindowAnalysis>,
        b_head: Option<&'a WindowAnalysis>,
        a_meta: &'a TrackMixMeta,
        b_meta: &'a TrackMixMeta,
    ) -> RouterInput<'a> {
        RouterInput {
            options,
            config,
            output_sample_rate: 48_000,
            a_meta,
            b_meta,
            a_tail,
            b_head,
            a_duration_ms: 180_000,
            b_duration_ms: 180_000,
            a_tail_window_ms: a_tail.map(|a| a.window_ms),
        }
    }

    #[test]
    fn album_continuous_pair_routes_to_gapless() {
        let options = MixOptions::default();
        let config = RouterConfig::default();
        let a_meta = TrackMixMeta {
            album: Some("Album".into()),
            album_artist: Some("Artist".into()),
            track_no: Some(3),
            ..Default::default()
        };
        let b_meta = TrackMixMeta {
            album: Some("Album".into()),
            album_artist: Some("Artist".into()),
            track_no: Some(4),
            ..Default::default()
        };
        let plan = plan_transition(&base_input(&options, &config, None, None, &a_meta, &b_meta));
        assert_eq!(plan.strategy, TransitionStrategy::Gapless);
        assert_eq!(plan.overlap_frames, 0);
        assert!(plan.log.reason.contains("album-continuous"));
    }

    #[test]
    fn rhythmic_pair_within_range_routes_to_beat_align_and_out_of_range_to_crossfade() {
        let options = MixOptions::default();
        let config = RouterConfig::default();
        let sr = 48_000;
        let a = click_track(120.0, 12.0, sr, 0.0);
        let b_close = click_track(124.0, 12.0, sr, 80.0);
        let b_far = click_track(150.0, 12.0, sr, 80.0);
        let a_tail = analyze_window(&a, 1, sr);
        let b_head_close = analyze_window(&b_close, 1, sr);
        let b_head_far = analyze_window(&b_far, 1, sr);
        let meta = TrackMixMeta::default();
        let plan = plan_transition(&base_input(
            &options,
            &config,
            Some(&a_tail),
            Some(&b_head_close),
            &meta,
            &meta,
        ));
        assert_eq!(
            plan.strategy,
            TransitionStrategy::BeatAlign,
            "{:?}",
            plan.log.reason
        );
        assert!(plan.tempo_adjust);
        assert!(
            (plan.b_speed - 120.0 / 124.0).abs() < 0.01,
            "speed {}",
            plan.b_speed
        );
        assert!(plan.bass_swap);
        assert!(plan.overlap_frames > 0);
        let plan_far = plan_transition(&base_input(
            &options,
            &config,
            Some(&a_tail),
            Some(&b_head_far),
            &meta,
            &meta,
        ));
        assert_eq!(
            plan_far.strategy,
            TransitionStrategy::Crossfade,
            "{:?}",
            plan_far.log.reason
        );
        assert_eq!(plan_far.b_speed, 1.0);
        assert!(!plan_far.bass_swap);
    }

    #[test]
    fn steady_or_speech_like_material_routes_to_silence_trim_or_crossfade() {
        let options = MixOptions::default();
        let config = RouterConfig::default();
        let sr = 48_000;
        // Short mixable region: 12 s tail window where the last 11.5 s are silent.
        let mut a_samples = tone(220.0, 12.0, sr, 0.3, 0.0, 0.0);
        for slot in a_samples.iter_mut().skip((0.4 * sr as f32) as usize) {
            *slot = 0.0;
        }
        let a_tail = analyze_window(&a_samples, 1, sr);
        let b_head = analyze_window(&tone(330.0, 12.0, sr, 0.3, 0.0, 0.0), 1, sr);
        let meta = TrackMixMeta::default();
        let plan = plan_transition(&base_input(
            &options,
            &config,
            Some(&a_tail),
            Some(&b_head),
            &meta,
            &meta,
        ));
        assert_eq!(
            plan.strategy,
            TransitionStrategy::SilenceTrim,
            "{:?}",
            plan.log.reason
        );
        assert!(plan.tail_cut_frames > 0);
        assert!(plan.fade_in_frames > 0 && plan.fade_in_frames <= ms_to_frames(15.0, sr));
        assert!(plan.log.silence_trim.is_some());
    }

    #[test]
    fn gapless_only_mode_skips_analysis_entirely() {
        let options = MixOptions::gapless_only();
        let config = RouterConfig::default();
        let sr = 48_000;
        let a = analyze_window(&click_track(120.0, 12.0, sr, 0.0), 1, sr);
        let b = analyze_window(&click_track(121.0, 12.0, sr, 0.0), 1, sr);
        let meta = TrackMixMeta::default();
        let plan = plan_transition(&base_input(
            &options,
            &config,
            Some(&a),
            Some(&b),
            &meta,
            &meta,
        ));
        assert_eq!(plan.strategy, TransitionStrategy::Gapless);
        assert_eq!(plan.overlap_frames, 0);
        assert_eq!(plan.log.reason, "gapless-only-mode");
    }

    #[test]
    fn loudness_balance_uses_replay_gain_tags_when_present() {
        let options = MixOptions::default();
        let config = RouterConfig::default();
        let sr = 48_000;
        let a = analyze_window(&click_track(120.0, 12.0, sr, 0.0), 1, sr);
        let b = analyze_window(&click_track(121.0, 12.0, sr, 0.0), 1, sr);
        let a_meta = TrackMixMeta {
            replay_gain: Some(crate::plan::ReplayGainTag {
                track_db: Some(-4.0),
                ..Default::default()
            }),
            ..Default::default()
        };
        let b_meta = TrackMixMeta {
            replay_gain: Some(crate::plan::ReplayGainTag {
                track_db: Some(-10.0),
                ..Default::default()
            }),
            ..Default::default()
        };
        let plan = plan_transition(&base_input(
            &options,
            &config,
            Some(&a),
            Some(&b),
            &a_meta,
            &b_meta,
        ));
        // ReplayGain tags are the gain to apply: -10 dB for B versus -4 dB for A
        // means B is 6 dB louder than A, so the incoming deck is turned down by
        // 6 dB (0.5012x) to match the outgoing one.
        assert!((plan.gain_b - 0.5011872).abs() < 0.01, "gain_b {}", plan.gain_b);
        let no_balance = MixOptions {
            loudness_balance: false,
            ..MixOptions::default()
        };
        let plan_off = plan_transition(&base_input(
            &no_balance,
            &config,
            Some(&a),
            Some(&b),
            &a_meta,
            &b_meta,
        ));
        assert_eq!(plan_off.gain_b, 1.0);
    }

    #[test]
    fn energy_continuous_tail_and_head_route_to_gapless() {
        let options = MixOptions::default();
        let config = RouterConfig::default();
        let sr = 48_000;
        // Flat-energy noise-like texture with no silence edges and no rhythm.
        let a = tone(220.0, 12.0, sr, 0.3, 0.0, 0.0);
        let b = tone(220.0, 12.0, sr, 0.3, 0.0, 0.0);
        let a_tail = analyze_window(&a, 1, sr);
        let b_head = analyze_window(&b, 1, sr);
        let meta = TrackMixMeta::default();
        let plan = plan_transition(&base_input(
            &options,
            &config,
            Some(&a_tail),
            Some(&b_head),
            &meta,
            &meta,
        ));
        assert_eq!(
            plan.strategy,
            TransitionStrategy::Gapless,
            "{:?}",
            plan.log.reason
        );
        assert_eq!(plan.log.reason, "energy-continuous");
    }
}
