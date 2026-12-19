//! Offline, low-cost head/tail analysis for local transition routing.
//!
//! Only the last ~25 s of the outgoing track and the first ~25 s of the incoming
//! track are inspected. Everything here is pure Rust on a background thread; no
//! cloud service, no audio callback involvement.

use rustfft::{num_complex::Complex32, FftPlanner};
use serde::{Deserialize, Serialize};
use std::f32::consts::PI;

/// Default analysis window (per side).
pub const DEFAULT_ANALYSIS_WINDOW_MS: u32 = 25_000;
/// Lowest / highest tempo considered when picking the beat rate.
pub const MIN_BPM: f32 = 60.0;
pub const MAX_BPM: f32 = 200.0;
/// Equal-power RMS at -50 dBFS (~0.003162).
pub const SILENCE_RMS: f32 = 0.003_162_277_7;

const FFT_SIZE: usize = 2048;
const HOP_SIZE: usize = 512;

/// Energy envelope of an analysed window, stored as one RMS (dBFS) value per hop.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EnergyEnvelope {
    pub hop_ms: f32,
    /// RMS level per hop in dBFS (-120 when silent).
    pub level_db: Vec<f32>,
}

/// Beat tracking result for one analysed window.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BeatInfo {
    /// Estimated tempo (beats per minute).
    pub bpm: f32,
    /// 0..1 confidence (peak prominence of the tempo autocorrelation * regularity).
    pub confidence: f32,
    /// Beat timestamps in milliseconds relative to the analysed window start.
    pub beats_ms: Vec<f32>,
}

/// Everything the router needs to know about one analysed side.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowAnalysis {
    /// Sample rate of the PCM that was analysed (mono, interleaved down-mix).
    pub sample_rate: u32,
    /// Duration of the analysed window in milliseconds.
    pub window_ms: f32,
    /// RMS of the whole window in dBFS.
    pub rms_db: f32,
    /// RMS of the loudest hop in dBFS (short-term max).
    pub peak_rms_db: f32,
    /// Equivalent loudness estimate (LUFS-like, K-weighting simplified), dBFS.
    pub lufs_est: f32,
    /// Energy envelope, one value per hop.
    pub envelope: EnergyEnvelope,
    pub beat: BeatInfo,
    /// 0..1 heuristic: how much mid-band (300-3400 Hz) periodic energy is present.
    pub vocal_activity: f32,
    /// Spectral flatness (0 = tonal, 1 = white noise) averaged over voiced frames.
    pub flatness: f32,
    /// Onset strength series (one value per hop), kept for diagnostics/tests.
    pub onset: Vec<f32>,
}

/// Mono down-mix of interleaved PCM.
pub fn to_mono(samples: &[f32], channels: usize) -> Vec<f32> {
    if channels <= 1 {
        return samples.to_vec();
    }
    let frames = samples.len() / channels;
    let mut mono = Vec::with_capacity(frames);
    for frame in 0..frames {
        let mut sum = 0.0f32;
        for ch in 0..channels {
            sum += samples[frame * channels + ch];
        }
        mono.push(sum / channels as f32);
    }
    mono
}

fn rms_db(samples: &[f32]) -> f32 {
    if samples.is_empty() {
        return -120.0;
    }
    let mut sum = 0.0f64;
    for &s in samples {
        sum += f64::from(s) * f64::from(s);
    }
    let rms = (sum / samples.len() as f64).sqrt() as f32;
    if rms <= 1e-6 {
        -120.0
    } else {
        (20.0 * rms.log10()).clamp(-120.0, 12.0)
    }
}

fn hann_window(size: usize) -> Vec<f32> {
    (0..size)
        .map(|i| 0.5 - 0.5 * (2.0 * PI * i as f32 / size as f32).cos())
        .collect()
}

/// K-weighting-like pre-emphasis used only for the local loudness estimate:
/// a high-pass around 60 Hz and a +4 dB high shelf above ~1.5 kHz (approximated
/// by a first-order difference mix). Kept deliberately simple and deterministic.
fn k_weighted(mono: &[f32], sample_rate: u32) -> Vec<f32> {
    let sr = sample_rate.max(8_000) as f32;
    let rc_hp = 1.0 / (2.0 * PI * 60.0);
    let dt = 1.0 / sr;
    let alpha = rc_hp / (rc_hp + dt);
    let mut out = Vec::with_capacity(mono.len());
    let mut prev_in = 0.0f32;
    let mut prev_out = 0.0f32;
    let mut shelf_state = 0.0f32;
    let shelf = 0.35f32; // ~+4.4 dB emphasis above ~1.5 kHz
    for &x in mono {
        let hp = alpha * (prev_out + x - prev_in);
        prev_in = x;
        prev_out = hp;
        shelf_state = hp + shelf * (hp - shelf_state);
        out.push(shelf_state);
    }
    out
}

fn lufs_estimate(mono: &[f32], sample_rate: u32) -> f32 {
    if mono.is_empty() {
        return -120.0;
    }
    let weighted = k_weighted(mono, sample_rate);
    // Mean square blocked in 400 ms segments, gated at -70 LUFS.
    let block = ((sample_rate as f32) * 0.4) as usize;
    let block = block.max(1);
    let mut sum_sq = 0.0f64;
    let mut counted = 0usize;
    for chunk in weighted.chunks(block) {
        if chunk.len() * 2 < block && counted > 0 {
            break;
        }
        let ms: f64 = chunk
            .iter()
            .map(|&s| f64::from(s) * f64::from(s))
            .sum::<f64>()
            / chunk.len() as f64;
        let l = -0.691 + 10.0 * ms.max(1e-12).log10();
        if l > -70.0 {
            sum_sq += ms;
            counted += 1;
        }
    }
    if counted == 0 {
        return -120.0;
    }
    let mean = sum_sq / counted as f64;
    (-0.691 + 10.0 * mean.max(1e-12).log10()) as f32
}

struct FrameSpectrum {
    /// Index of the frame start in samples.
    start: usize,
    magnitudes: Vec<f32>,
    mid_energy_ratio: f32,
    flatness: f32,
}

fn frame_spectra(mono: &[f32], sample_rate: u32) -> Vec<FrameSpectrum> {
    let window = hann_window(FFT_SIZE);
    let mut planner = FftPlanner::<f32>::new();
    let fft = planner.plan_fft_forward(FFT_SIZE);
    let mut frames = Vec::new();
    let mut start = 0usize;
    let mut buffer = vec![Complex32::new(0.0, 0.0); FFT_SIZE];
    let bin_hz = sample_rate as f32 / FFT_SIZE as f32;
    let nyquist_bins = FFT_SIZE / 2;
    while start + FFT_SIZE <= mono.len() {
        for i in 0..FFT_SIZE {
            buffer[i] = Complex32::new(mono[start + i] * window[i], 0.0);
        }
        fft.process(&mut buffer);
        let mut magnitudes = Vec::with_capacity(nyquist_bins);
        let mut total = 0.0f64;
        let mut mid = 0.0f64;
        let mut log_sum = 0.0f64;
        let mut nonzero = 0usize;
        for (bin, value) in buffer[..nyquist_bins].iter().enumerate() {
            let mag = value.norm();
            magnitudes.push(mag);
            let hz = bin as f32 * bin_hz;
            let power = f64::from(mag) * f64::from(mag);
            total += power;
            if (300.0..=3400.0).contains(&hz) {
                mid += power;
            }
            if power > 1e-12 {
                log_sum += power.ln();
                nonzero += 1;
            }
        }
        let mid_energy_ratio = if total > 1e-12 {
            (mid / total) as f32
        } else {
            0.0
        };
        let flatness = if nonzero > 0 && total > 1e-12 {
            let geo = (log_sum / nonzero as f64).exp();
            let arith = total / nonzero as f64;
            if arith > 0.0 {
                (geo / arith).clamp(0.0, 1.0) as f32
            } else {
                0.0
            }
        } else {
            0.0
        };
        frames.push(FrameSpectrum {
            start,
            magnitudes,
            mid_energy_ratio,
            flatness,
        });
        start += HOP_SIZE;
    }
    frames
}

fn onset_strength(frames: &[FrameSpectrum]) -> Vec<f32> {
    let mut onset = Vec::with_capacity(frames.len());
    let mut previous: Option<&[f32]> = None;
    for frame in frames {
        let flux = match previous {
            Some(prev) => {
                let mut sum = 0.0f32;
                for (cur, old) in frame.magnitudes.iter().zip(prev.iter()) {
                    // log-compressed spectral flux (only rises)
                    let d = (1.0 + cur).ln() - (1.0 + old).ln();
                    if d > 0.0 {
                        sum += d;
                    }
                }
                sum
            }
            None => 0.0,
        };
        onset.push(flux);
        previous = Some(&frame.magnitudes);
    }
    // Normalise to zero-mean-ish scale for stable autocorrelation.
    let mean = onset.iter().sum::<f32>() / onset.len().max(1) as f32;
    for value in &mut onset {
        *value = (*value - mean).max(0.0);
    }
    onset
}

/// Estimate the tempo from an onset strength series.
///
/// Returns (bpm, confidence). Uses autocorrelation over lags matching
/// [`MIN_BPM`, `MAX_BPM`], prefers the lowest plausible tempo when a harmonic
/// (double/half) ties, and measures confidence as the peak prominence relative
/// to the autocorrelation's mean level.
fn estimate_bpm(onset: &[f32], hop_seconds: f32) -> (f32, f32) {
    let n = onset.len();
    if n < 16 || hop_seconds <= 0.0 {
        return (0.0, 0.0);
    }
    let mean = onset.iter().sum::<f32>() / n as f32;
    let centered: Vec<f32> = onset.iter().map(|v| v - mean).collect();
    let energy: f32 = centered.iter().map(|v| v * v).sum();
    if energy <= 1e-9 {
        return (0.0, 0.0);
    }
    let min_bpm = MIN_BPM;
    let max_bpm = MAX_BPM;
    let max_lag = (((60.0 / min_bpm) / hop_seconds).ceil() as usize).min(n - 2);
    let min_lag = ((60.0 / max_bpm) / hop_seconds).floor().max(1.0) as usize;
    let mut acf = vec![0.0f32; max_lag + 1];
    for lag in min_lag.saturating_sub(1)..=max_lag {
        let mut sum = 0.0f32;
        for i in 0..(n - lag) {
            sum += centered[i] * centered[i + lag];
        }
        acf[lag] = sum / (n - lag) as f32;
    }
    // Smooth slightly to avoid single-lag noise.
    let smoothed: Vec<f32> = (0..=max_lag)
        .map(|lag| {
            let a = acf[lag.saturating_sub(1)];
            let b = acf[lag];
            let c = acf.get(lag + 1).copied().unwrap_or(b);
            (a + 2.0 * b + c) / 4.0
        })
        .collect();
    // Strongest autocorrelation peak, then the *shortest* lag that reaches a
    // near-maximal value: harmonics at 2x/3x the period also peak, and the
    // fundamental (fastest matching pulse) is the true beat period.
    let mut peak = f32::MIN;
    for &value in smoothed.iter().take(max_lag + 1).skip(min_lag) {
        if value > peak {
            peak = value;
        }
    }
    let mut best_lag = min_lag;
    let mut best = f32::MIN;
    if peak > 0.0 {
        for lag in min_lag..=max_lag {
            let value = smoothed[lag];
            // The global peak is often the half-time/harmonic peak; the true beat
            // period is the shortest local peak with a substantial share of it.
            if value < peak * 0.55 || value < 0.35 * (energy / n as f32) {
                continue;
            }
            // local maximum within +-2 lags
            let is_local_max = (lag.saturating_sub(2).max(min_lag)..=(lag + 2).min(max_lag))
                .all(|other| smoothed[other] <= value);
            if is_local_max {
                best_lag = lag;
                best = value;
                break;
            }
        }
    }
    if best <= f32::MIN {
        best = peak;
    }
    // Sub-lag refinement using neighbours.
    let left = smoothed[best_lag.saturating_sub(1)];
    let right = smoothed.get(best_lag + 1).copied().unwrap_or(left);
    let denom = left - 2.0 * best + right;
    let delta = if denom.abs() > 1e-9 {
        (0.5 * (left - right) / denom).clamp(-0.5, 0.5)
    } else {
        0.0
    };
    let refined_lag = best_lag as f32 + delta;
    let bpm = 60.0 / (refined_lag * hop_seconds);
    // Confidence: peak correlation normalised by zero-lag energy (proxy) and
    // by the mean autocorrelation level.
    let mean_acf = acf.iter().sum::<f32>() / acf.len().max(1) as f32;
    let zero = energy / n as f32;
    let prominence = ((best - mean_acf).max(0.0)) / zero.max(1e-9);
    let confidence = (prominence * 1.6).clamp(0.0, 1.0);
    (bpm.clamp(0.0, 400.0), confidence)
}

/// Build a beat grid: anchor at the first strong onset peak, then walk the
/// estimated period forwards and backwards. Each grid position is refined to
/// the actual attack time using a short-window energy-rise detector.
fn beat_grid(
    onset: &[f32],
    hop_seconds: f32,
    bpm: f32,
    mono: &[f32],
    sample_rate: u32,
) -> Vec<f32> {
    let n = onset.len();
    if n == 0 || bpm <= 0.0 || hop_seconds <= 0.0 || sample_rate == 0 {
        return Vec::new();
    }
    let period_seconds = 60.0 / bpm;
    let period_hops = period_seconds / hop_seconds;
    if period_hops < 1.0 {
        return Vec::new();
    }
    // Anchor: the first local maximum of the onset series that is at least 30% of
    // the strongest peak (so a loud hit later in the window cannot drag the grid).
    let max_onset = onset.iter().cloned().fold(0.0f32, f32::max);
    if max_onset <= 1e-6 {
        return Vec::new();
    }
    let threshold = max_onset * 0.3;
    let first_cut = ((period_hops * 4.0).ceil() as usize).min(n);
    let mut anchor_index = 0usize;
    for i in 1..first_cut.saturating_sub(1) {
        if onset[i] >= threshold && onset[i] >= onset[i - 1] && onset[i] >= onset[i + 1] {
            anchor_index = i;
            break;
        }
    }
    // Short-window energy rise detector for attack-time refinement (2.9 ms hop).
    let rise_hop = 64usize;
    let rise_hop_ms = rise_hop as f32 * 1000.0 / sample_rate as f32;
    let mut rise = vec![0.0f32; mono.len() / rise_hop + 1];
    let mut prev = 0.0f32;
    for (i, chunk) in mono.chunks(rise_hop).enumerate() {
        let e: f32 =
            chunk.iter().map(|&v| f64::from(v) * f64::from(v)).sum::<f64>() as f32 / chunk.len().max(1) as f32;
        rise[i] = (e - prev).max(0.0);
        prev = e;
    }
    let refine = |t_ms: f32| -> f32 {
        let center = (t_ms / rise_hop_ms).round() as isize;
        let radius = (60.0 / rise_hop_ms) as isize;
        let lo = (center - radius).max(0) as usize;
        let hi = ((center + radius) as usize).min(rise.len().saturating_sub(1));
        let mut best_i = lo;
        let mut best_v = -1.0f32;
        for (i, &v) in rise.iter().enumerate().take(hi + 1).skip(lo) {
            if v > best_v {
                best_v = v;
                best_i = i;
            }
        }
        if best_v <= 0.0 {
            t_ms
        } else {
            best_i as f32 * rise_hop_ms
        }
    };
    let anchor_ms = anchor_index as f32 * hop_seconds * 1000.0;
    let period_ms = period_seconds * 1000.0;
    let mut beats = Vec::new();
    // Walk backwards from the anchor while still inside the window.
    let mut k = 0i64;
    while anchor_ms + k as f32 * period_ms > 0.0 {
        k -= 1;
    }
    k += 1;
    loop {
        let raw = anchor_ms + k as f32 * period_ms;
        if raw >= n as f32 * hop_seconds * 1000.0 {
            break;
        }
        if raw >= 0.0 {
            let refined = refine(raw);
            if refined >= 0.0 && refined <= n as f32 * hop_seconds * 1000.0 {
                beats.push(refined);
            }
        }
        k += 1;
    }
    beats
}

/// Result of analysing one window (tail or head) of a track.
pub fn analyze_window(samples: &[f32], channels: usize, sample_rate: u32) -> WindowAnalysis {
    let mono = to_mono(samples, channels.max(1));
    let window_ms = if sample_rate > 0 {
        mono.len() as f32 * 1000.0 / sample_rate as f32
    } else {
        0.0
    };
    let hop_ms = HOP_SIZE as f32 * 1000.0 / sample_rate.max(1) as f32;
    let hop_seconds = hop_ms / 1000.0;
    // RMS envelope per hop.
    let mut level_db = Vec::new();
    let mut start = 0usize;
    while start < mono.len() {
        let end = (start + HOP_SIZE).min(mono.len());
        // Use a hop-sized window; if the tail is shorter it is still measured.
        level_db.push(rms_db(&mono[start..end]));
        start += HOP_SIZE;
    }
    if level_db.is_empty() {
        level_db.push(-120.0);
    }
    let frames = frame_spectra(&mono, sample_rate.max(1));
    let onset = if frames.is_empty() {
        vec![0.0; level_db.len()]
    } else {
        onset_strength(&frames)
    };
    let (bpm, confidence) = estimate_bpm(&onset, hop_seconds);
    let beats_ms = if confidence > 0.05 {
        beat_grid(&onset, hop_seconds, bpm, &mono, sample_rate)
    } else {
        Vec::new()
    };
    // Vocal activity heuristic: mid-band share weighted by how tonal the frames are.
    let (mut mid_sum, mut flat_sum, mut weight_sum) = (0.0f32, 0.0f32, 0.0f32);
    for frame in &frames {
        let frame_level = rms_db(&mono[frame.start..(frame.start + FFT_SIZE).min(mono.len())]);
        let w = if frame_level > -50.0 { 1.0 } else { 0.0 };
        mid_sum += frame.mid_energy_ratio * w;
        flat_sum += frame.flatness * w;
        weight_sum += w;
    }
    let (mid_avg, flat_avg) = if weight_sum > 0.0 {
        (mid_sum / weight_sum, flat_sum / weight_sum)
    } else {
        (0.0, 1.0)
    };
    // Speech/vocal tends to concentrate energy in 300-3400 Hz with lower flatness.
    let vocal_activity = ((mid_avg * 2.2) * (1.0 - flat_avg.min(0.6) / 0.6)).clamp(0.0, 1.0);
    let rms_db_all = rms_db(&mono);
    let peak_rms_db = level_db
        .iter()
        .cloned()
        .fold(-120.0f32, f32::max)
        .max(rms_db_all);
    let lufs_est = lufs_estimate(&mono, sample_rate.max(1));
    WindowAnalysis {
        sample_rate,
        window_ms,
        rms_db: rms_db_all,
        peak_rms_db,
        lufs_est,
        envelope: EnergyEnvelope { hop_ms, level_db },
        beat: BeatInfo {
            bpm,
            confidence,
            beats_ms,
        },
        vocal_activity,
        flatness: flat_avg,
        onset,
    }
}

/// RMS of a slice in dBFS (same formula as the envelope).
pub fn slice_rms_db(samples: &[f32]) -> f32 {
    rms_db(samples)
}

/// Leading silence length in milliseconds: number of leading samples whose hop
/// RMS is below `threshold_db`. Uses the analysis' own hop size.
pub fn leading_silence_ms(analysis: &WindowAnalysis) -> f32 {
    let mut count = 0usize;
    for &db in &analysis.envelope.level_db {
        if db < -50.0 {
            count += 1;
        } else {
            break;
        }
    }
    count as f32 * analysis.envelope.hop_ms
}

/// Trailing silence length in milliseconds.
pub fn trailing_silence_ms(analysis: &WindowAnalysis) -> f32 {
    let mut count = 0usize;
    for &db in analysis.envelope.level_db.iter().rev() {
        if db < -50.0 {
            count += 1;
        } else {
            break;
        }
    }
    count as f32 * analysis.envelope.hop_ms
}

#[cfg(test)]
mod tests {
    use super::*;

    fn click_track(bpm: f32, seconds: f32, sample_rate: u32, phase_ms: f32) -> Vec<f32> {
        let total = (seconds * sample_rate as f32) as usize;
        let mut samples = vec![0.0f32; total];
        let period = 60.0 / bpm;
        let mut t = phase_ms / 1000.0;
        while t < seconds {
            let start = (t * sample_rate as f32) as usize;
            // 2 kHz click burst of 8 ms with exponential decay
            let len = ((0.008 * sample_rate as f32) as usize).min(total.saturating_sub(start));
            for (i, slot) in samples[start..start + len].iter_mut().enumerate() {
                let env = (-(i as f32) / (0.002 * sample_rate as f32)).exp();
                *slot += 0.7 * env * (2.0 * PI * 2000.0 * i as f32 / sample_rate as f32).sin();
            }
            t += period;
        }
        samples
    }

    #[test]
    fn analyser_locates_known_tempos_and_beats() {
        for bpm in [100.0f32, 120.0, 128.0] {
            let samples = click_track(bpm, 12.0, 44_100, 37.0);
            let analysis = analyze_window(&samples, 1, 44_100);
            assert!(
                (analysis.beat.bpm - bpm).abs() < 1.5,
                "bpm {bpm} -> {}",
                analysis.beat.bpm
            );
            assert!(
                analysis.beat.confidence > 0.25,
                "click track confidence too low: {}",
                analysis.beat.confidence
            );
            let expected_period = 60_000.0 / bpm;
            for (index, beat) in analysis.beat.beats_ms.iter().enumerate() {
                let grid = 37.0 + index as f32 * expected_period;
                assert!(
                    (beat - grid).abs() < 15.0,
                    "beat {index} at {beat} ms vs grid {grid} ms (bpm {bpm})"
                );
            }
        }
    }

    #[test]
    fn analyser_marks_low_confidence_for_non_periodic_material() {
        // Steady tone with slow noise amplitude modulation: no beats.
        let sr = 44_100u32;
        let mut samples = vec![0.0f32; sr as usize * 6];
        let mut seed = 0x1234_5678u32;
        for (i, slot) in samples.iter_mut().enumerate() {
            seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            let noise = ((seed >> 8) as f32 / 16_777_216.0) - 0.5;
            *slot = 0.25 * (2.0 * PI * 440.0 * i as f32 / sr as f32).sin() + 0.08 * noise;
        }
        let analysis = analyze_window(&samples, 1, sr);
        assert!(
            analysis.beat.confidence < 0.45,
            "steady tone should not look rhythmic: {}",
            analysis.beat.confidence
        );
        assert!(
            analysis.flatness < 0.5,
            "tonal signal flatness: {}",
            analysis.flatness
        );
    }

    #[test]
    fn analyser_envelope_finds_silence_edges() {
        let sr = 44_100u32;
        // 1.0 s silence, 2.0 s tone, 1.5 s silence
        let mut samples = vec![0.0f32; sr as usize * 4 + sr as usize / 2];
        let start = sr as usize;
        let end = start + sr as usize * 2;
        for (i, slot) in samples[start..end].iter_mut().enumerate() {
            *slot = 0.4 * (2.0 * PI * 1000.0 * i as f32 / sr as f32).sin();
        }
        let analysis = analyze_window(&samples, 1, sr);
        let lead = leading_silence_ms(&analysis);
        let trail = trailing_silence_ms(&analysis);
        assert!((lead - 1000.0).abs() < 40.0, "lead silence {lead}");
        assert!((trail - 1500.0).abs() < 40.0, "trailing silence {trail}");
        assert!(
            analysis.rms_db > -30.0 && analysis.rms_db < 0.0,
            "rms {}",
            analysis.rms_db
        );
    }

    #[test]
    fn analyser_reports_higher_loudness_for_louder_signal() {
        let sr = 44_100u32;
        let quiet: Vec<f32> = (0..sr as usize * 2)
            .map(|i| 0.05 * (2.0 * PI * 500.0 * i as f32 / sr as f32).sin())
            .collect();
        let loud: Vec<f32> = (0..sr as usize * 2)
            .map(|i| 0.5 * (2.0 * PI * 500.0 * i as f32 / sr as f32).sin())
            .collect();
        let q = analyze_window(&quiet, 1, sr);
        let l = analyze_window(&loud, 1, sr);
        assert!(
            (l.lufs_est - q.lufs_est - 20.0).abs() < 1.0,
            "{} vs {}",
            l.lufs_est,
            q.lufs_est
        );
        assert!((l.rms_db - q.rms_db - 20.0).abs() < 1.0);
    }

    #[test]
    fn analyser_window_is_bounded_to_the_given_samples() {
        let sr = 48_000u32;
        let tone: Vec<f32> = (0..sr as usize)
            .map(|i| 0.3 * (2.0 * PI * 440.0 * i as f32 / sr as f32).sin())
            .collect();
        let analysis = analyze_window(&tone, 1, sr);
        assert!((analysis.window_ms - 1000.0).abs() < 1.0);
        assert!(!analysis.envelope.level_db.is_empty());
    }
}
