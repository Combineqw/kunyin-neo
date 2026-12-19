//! True-peak look-ahead limiter with a hard ceiling at -0.3 dBFS.
//!
//! Uses a sliding-window maximum over the look-ahead buffer (so gain reduction
//! ramps in *before* a peak leaves the buffer) with a smooth release. A final
//! per-sample clamp guarantees the ceiling for every output sample.

use serde::{Deserialize, Serialize};

/// Ceiling in dBFS.
pub const LIMITER_CEILING_DB: f32 = -0.3;
/// Linear ceiling (-0.3 dBFS).
pub const LIMITER_CEILING_LINEAR: f32 = 0.966_051;
/// Look-ahead in frames (1 ms at 48 kHz).
pub const LOOKAHEAD_FRAMES: usize = 48;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LimiterSnapshot {
    pub ceiling_dbfs: f32,
    pub ceiling_linear: f32,
    /// Maximum absolute output sample observed since the last reset.
    pub observed_peak: f32,
    /// Deepest gain applied (linear; 1.0 = untouched).
    pub min_gain: f32,
    pub limited_frames: u64,
}

pub struct TruePeakLimiter {
    channels: usize,
    ceiling: f32,
    enabled: bool,
    /// Pending interleaved frames not yet emitted.
    pending: Vec<f32>,
    pending_frames: usize,
    gain: f32,
    release_step: f32,
    observed_peak: f32,
    min_gain: f32,
    limited_frames: u64,
}

impl TruePeakLimiter {
    pub fn new(channels: u16, enabled: bool) -> Self {
        let channels = usize::from(channels.max(1));
        Self {
            channels,
            ceiling: LIMITER_CEILING_LINEAR,
            enabled,
            pending: Vec::with_capacity(LOOKAHEAD_FRAMES * channels + 1024),
            pending_frames: 0,
            gain: 1.0,
            // ~60 ms release at 48 kHz → reaches unity in about 2880 frames.
            release_step: 1.0 / 2_880.0,
            observed_peak: 0.0,
            min_gain: 1.0,
            limited_frames: 0,
        }
    }

    pub fn set_enabled(&mut self, enabled: bool) {
        self.enabled = enabled;
    }

    pub fn reset(&mut self) {
        self.pending.clear();
        self.pending_frames = 0;
        self.gain = 1.0;
        self.observed_peak = 0.0;
        self.min_gain = 1.0;
        self.limited_frames = 0;
    }

    /// Frames currently held in the look-ahead buffer (the limiter's latency).
    pub fn pending_frames(&self) -> usize {
        if self.enabled {
            self.pending_frames
        } else {
            0
        }
    }

    pub fn snapshot(&self) -> LimiterSnapshot {
        LimiterSnapshot {
            ceiling_dbfs: LIMITER_CEILING_DB,
            ceiling_linear: self.ceiling,
            observed_peak: self.observed_peak,
            min_gain: self.min_gain,
            limited_frames: self.limited_frames,
        }
    }

    fn window_peak(&self) -> f32 {
        let ch = self.channels;
        let mut peak = 0.0f32;
        for s in self.pending[..self.pending_frames * ch].iter() {
            let a = s.abs();
            if a > peak {
                peak = a;
            }
        }
        peak
    }

    fn emit_one(&mut self, output: &mut Vec<f32>) {
        let ch = self.channels;
        let window_peak = self.window_peak();
        let desired = if window_peak > self.ceiling {
            self.ceiling / window_peak
        } else {
            1.0
        };
        if desired < self.gain {
            // Immediate attack: the look-ahead already gave us time to get here.
            self.gain = desired;
        } else {
            self.gain = (self.gain + self.release_step).min(desired);
        }
        if desired < 1.0 {
            self.limited_frames += 1;
        }
        if self.gain < self.min_gain {
            self.min_gain = self.gain;
        }
        for c in 0..ch {
            let scaled = self.pending[c] * self.gain;
            let clamped = scaled.clamp(-self.ceiling, self.ceiling);
            let a = clamped.abs();
            if a > self.observed_peak {
                self.observed_peak = a;
            }
            output.push(clamped);
        }
        self.pending.drain(..ch);
        self.pending_frames -= 1;
    }

    /// Process interleaved frames in place. With the limiter enabled the output
    /// is delayed by [`LOOKAHEAD_FRAMES`] frames; call [`Self::flush`] at the end
    /// of the stream to emit the remaining frames.
    pub fn process(&mut self, samples: &mut Vec<f32>) {
        let ch = self.channels;
        let frames_in = samples.len() / ch;
        if frames_in == 0 {
            return;
        }
        if !self.enabled {
            for &s in samples.iter() {
                if s.abs() > self.observed_peak {
                    self.observed_peak = s.abs();
                }
            }
            return;
        }
        self.pending.extend_from_slice(&samples[..frames_in * ch]);
        self.pending_frames += frames_in;
        // Fixed look-ahead latency: only frames that have a full window ahead of
        // them are emitted, so gain reduction always ramps in before the peak.
        let out_frames = self.pending_frames.saturating_sub(LOOKAHEAD_FRAMES);
        let mut output = Vec::with_capacity(out_frames * ch);
        for _ in 0..out_frames {
            self.emit_one(&mut output);
        }
        *samples = output;
    }

    /// The ceiling the limiter enforces (linear).
    pub fn ceiling(&self) -> f32 {
        self.ceiling
    }

    /// Emit the remaining look-ahead frames.
    pub fn flush(&mut self) -> Vec<f32> {
        if !self.enabled {
            return Vec::new();
        }
        let mut output = Vec::with_capacity(self.pending_frames * self.channels);
        while self.pending_frames > 0 {
            self.emit_one(&mut output);
        }
        self.gain = 1.0;
        output
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn full_scale_square_signal_never_exceeds_the_ceiling() {
        let mut limiter = TruePeakLimiter::new(2, true);
        let mut samples = Vec::new();
        for i in 0..48_000 {
            let v = if (i / 50) % 2 == 0 { 1.0 } else { -1.0 };
            samples.push(v);
            samples.push(v);
        }
        limiter.process(&mut samples);
        let mut tail = limiter.flush();
        samples.append(&mut tail);
        let peak = samples.iter().fold(0.0f32, |m, v| m.max(v.abs()));
        assert!(peak <= LIMITER_CEILING_LINEAR + 1e-5, "peak {peak}");
        let snap = limiter.snapshot();
        assert!(snap.limited_frames > 0, "limiter never engaged");
        assert!(snap.min_gain < 1.0);
    }

    #[test]
    fn quiet_signal_is_not_altered_beyond_the_lookahead_delay() {
        let mut limiter = TruePeakLimiter::new(1, true);
        let original: Vec<f32> = (0..2000).map(|i| 0.25 * (i as f32 * 0.05).sin()).collect();
        let mut samples = original.clone();
        limiter.process(&mut samples);
        let mut flushed = limiter.flush();
        samples.append(&mut flushed);
        assert_eq!(samples.len(), original.len());
        let mut max_diff = 0.0f32;
        for i in LOOKAHEAD_FRAMES..original.len() {
            max_diff = max_diff.max((samples[i] - original[i]).abs());
        }
        assert!(max_diff < 1e-6, "quiet signal altered: {max_diff}");
        assert_eq!(limiter.snapshot().limited_frames, 0);
    }

    #[test]
    fn summed_full_scale_sines_are_limited_to_the_ceiling() {
        let mut limiter = TruePeakLimiter::new(2, true);
        let mut samples = Vec::with_capacity(48_000 * 2);
        for i in 0..48_000 {
            let v = 2.0 * (2.0 * std::f32::consts::PI * 997.0 * i as f32 / 48_000.0).sin();
            samples.push(v);
            samples.push(v);
        }
        limiter.process(&mut samples);
        let mut tail = limiter.flush();
        samples.append(&mut tail);
        let peak = samples.iter().fold(0.0f32, |m, v| m.max(v.abs()));
        assert!(peak <= LIMITER_CEILING_LINEAR + 1e-5, "peak {peak}");
        assert!(peak > 0.8, "limiter over-attenuated: {peak}");
    }

    #[test]
    fn gain_reduction_ramps_in_ahead_of_the_peak() {
        let mut limiter = TruePeakLimiter::new(1, true);
        // 1000 quiet samples followed by a full-scale burst.
        let mut samples: Vec<f32> = vec![0.2; 1000];
        samples.extend(std::iter::repeat_n(1.0f32, 200));
        limiter.process(&mut samples);
        let mut tail = limiter.flush();
        samples.append(&mut tail);
        let peak = samples.iter().fold(0.0f32, |m, v| m.max(v.abs()));
        assert!(peak <= LIMITER_CEILING_LINEAR + 1e-5, "peak {peak}");
        // The last quiet frame before the burst (index 999) must already be reduced:
        // the look-ahead window at its emission time contained the first burst frame.
        let before = samples[1000 - LOOKAHEAD_FRAMES - 1].abs();
        assert!(
            before < 0.3,
            "attack did not ramp in ahead of the burst: {before}"
        );
    }
}
