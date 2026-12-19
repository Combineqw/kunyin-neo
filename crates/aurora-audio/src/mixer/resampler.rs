//! Streaming polyphase windowed-sinc resampler used by the dual-deck mixer.
//!
//! Converts interleaved f32 PCM between arbitrary sample rates and channel
//! counts with phase continuity across chunks, so a source rate differing from
//! the device rate never needs a new output stream. Supports a variable tempo
//! factor (used by BeatAlign's gentle speed nudge).

use crate::PcmFormat;

const HALF_TAPS: usize = 16;
const TAPS: usize = HALF_TAPS * 2;
const BETA: f64 = 6.0;

fn sinc(x: f64) -> f64 {
    if x.abs() < 1e-9 {
        1.0
    } else {
        let pix = std::f64::consts::PI * x;
        pix.sin() / pix
    }
}

fn bessel_i0(x: f64) -> f64 {
    let mut sum = 1.0f64;
    let mut term = 1.0f64;
    let half_x = x / 2.0;
    for k in 1..=25 {
        term *= (half_x / k as f64) * (half_x / k as f64);
        sum += term;
        if term < 1e-14 * sum {
            break;
        }
    }
    sum
}

fn kaiser(distance_over_half: f64, beta: f64) -> f64 {
    let r = distance_over_half.abs();
    if r > 1.0 {
        return 0.0;
    }
    bessel_i0(beta * (1.0 - r * r).sqrt()) / bessel_i0(beta)
}

#[derive(Debug, Clone, Copy)]
enum ChannelPick {
    Single(usize),
    Average(usize),
}

/// Stream resampler: input format → output format with f64 phase accumulator.
#[derive(Debug, Clone)]
pub struct StreamResampler {
    input: PcmFormat,
    output: PcmFormat,
    /// Tempo factor: 1.0 = original speed, 0.5 = half speed, 2.0 = double speed.
    speed: f64,
    /// Fractional read position in input frames, relative to history frame 0.
    position: f64,
    /// Interleaved input history (input channel count) with HALF_TAPS zero frames primed in front.
    history: Vec<f32>,
    history_frames: usize,
    /// Anti-aliasing cut-off scaling (≤ 0.94).
    cutoff: f64,
    primed: bool,
    /// Number of real (non-padded) input frames appended so far.
    fed_frames: u64,
}

impl StreamResampler {
    pub fn new(input: PcmFormat, output: PcmFormat) -> Self {
        let in_rate = input.sample_rate.max(1) as f64;
        let out_rate = output.sample_rate.max(1) as f64;
        let cutoff = if out_rate < in_rate {
            (out_rate / in_rate) * 0.94
        } else {
            0.94
        };
        Self {
            input,
            output,
            speed: 1.0,
            position: 0.0,
            history: Vec::new(),
            history_frames: 0,
            cutoff,
            primed: false,
            fed_frames: 0,
        }
    }

    pub fn input_format(&self) -> PcmFormat {
        self.input
    }

    pub fn output_format(&self) -> PcmFormat {
        self.output
    }

    pub fn is_passthrough(&self) -> bool {
        self.input == self.output && (self.speed - 1.0).abs() < 1e-12
    }

    pub fn set_speed(&mut self, speed: f64) {
        self.speed = speed.clamp(0.5, 2.0);
    }

    pub fn speed(&self) -> f64 {
        self.speed
    }

    pub fn reset(&mut self) {
        self.position = 0.0;
        self.history.clear();
        self.history_frames = 0;
        self.primed = false;
        self.fed_frames = 0;
    }

    fn in_ch(&self) -> usize {
        usize::from(self.input.channels.max(1))
    }

    fn out_ch(&self) -> usize {
        usize::from(self.output.channels.max(1))
    }

    fn step(&self) -> f64 {
        (self.input.sample_rate.max(1) as f64) * self.speed
            / (self.output.sample_rate.max(1) as f64)
    }

    fn pick(&self, out_channel: usize) -> ChannelPick {
        let in_ch = self.in_ch();
        let out_ch = self.out_ch();
        if in_ch == out_ch {
            ChannelPick::Single(out_channel.min(in_ch - 1))
        } else if in_ch == 1 {
            ChannelPick::Single(0)
        } else if out_ch == 1 {
            ChannelPick::Average(in_ch)
        } else {
            ChannelPick::Single(out_channel.min(in_ch - 1))
        }
    }

    fn ensure_primed(&mut self) {
        if self.primed {
            return;
        }
        let in_ch = self.in_ch();
        self.history.clear();
        self.history
            .extend(std::iter::repeat_n(0.0f32, (HALF_TAPS - 1) * in_ch));
        self.history_frames = HALF_TAPS - 1;
        // First output frame is centred on input frame 0 (history frame HALF_TAPS-1).
        self.position = (HALF_TAPS - 1) as f64;
        self.primed = true;
    }

    fn append(&mut self, input: &[f32], input_frames: usize) {
        let in_ch = self.in_ch();
        let usable = input_frames.min(input.len() / in_ch);
        self.history.extend_from_slice(&input[..usable * in_ch]);
        self.history_frames += usable;
        self.fed_frames += usable as u64;
    }

    /// Produce output frames whose tap window lies fully inside the history.
    fn produce_available(&mut self, output: &mut Vec<f32>) {
        let in_ch = self.in_ch();
        let out_ch = self.out_ch();
        let step = self.step();
        let first = HALF_TAPS - 1;
        let cutoff = self.cutoff;
        // Precompute weights for the current fractional phase bucket lazily per frame.
        loop {
            let base = self.position.floor() as isize;
            let fraction = self.position - base as f64;
            if base < first as isize || (base as usize) + HALF_TAPS >= self.history_frames {
                break;
            }
            let base_u = base as usize;
            // weights for tap offsets k - first, relative to (base - first)
            let mut weights = [0.0f64; TAPS];
            let mut wsum = 0.0f64;
            for (k, w) in weights.iter_mut().enumerate() {
                let rel = fraction - (k as isize - first as isize) as f64;
                let value = cutoff * sinc(cutoff * rel) * kaiser(rel / HALF_TAPS as f64, BETA);
                *w = value;
                wsum += value;
            }
            let norm = if wsum.abs() > 1e-12 { 1.0 / wsum } else { 0.0 };
            let start_frame = base_u - first;
            for ch in 0..out_ch {
                let mut acc = 0.0f64;
                match self.pick(ch) {
                    ChannelPick::Single(c) => {
                        for (k, &w) in weights.iter().enumerate() {
                            let frame = start_frame + k;
                            acc += w * f64::from(self.history[frame * in_ch + c]);
                        }
                    }
                    ChannelPick::Average(n) => {
                        for (k, &w) in weights.iter().enumerate() {
                            let frame = start_frame + k;
                            let mut s = 0.0f64;
                            for c in 0..n {
                                s += f64::from(self.history[frame * in_ch + c]);
                            }
                            acc += w * s / n as f64;
                        }
                    }
                }
                output.push((acc * norm) as f32);
            }
            self.position += step;
        }
    }

    /// Compact history: drop frames before `floor(position) - (HALF_TAPS - 1)`.
    fn compact(&mut self) {
        let first = HALF_TAPS - 1;
        let base = self.position.floor() as isize;
        let keep_from = (base - first as isize).max(0) as usize;
        if keep_from > 0 {
            let in_ch = self.in_ch();
            let drop_frames = keep_from.min(self.history_frames);
            self.history.drain(..drop_frames * in_ch);
            self.history_frames -= drop_frames;
            self.position -= drop_frames as f64;
        }
    }

    /// Feed one decoded chunk; returns the resampled interleaved output.
    pub fn process(&mut self, input: &[f32], input_frames: usize) -> Vec<f32> {
        self.ensure_primed();
        let in_ch = self.in_ch();
        let usable = input_frames.min(input.len() / in_ch);
        if self.is_passthrough() {
            return input[..usable * in_ch].to_vec();
        }
        self.append(input, usable);
        let mut output = Vec::new();
        self.produce_available(&mut output);
        self.compact();
        output
    }

    /// Skip `frames` input frames ahead of the current read position (used to
    /// drop encoder padding or to enter at an audible head offset).
    pub fn skip_input_frames(&mut self, frames: u64) {
        self.ensure_primed();
        self.position += frames as f64;
        self.compact();
    }

    /// Flush the tail: zero-pad the end and emit the remaining output frames
    /// up to the last real input frame's centre.
    pub fn flush(&mut self) -> Vec<f32> {
        self.ensure_primed();
        if self.is_passthrough() {
            return Vec::new();
        }
        let in_ch = self.in_ch();
        // Pad HALF_TAPS zero frames at the end so full windows remain valid.
        self.history
            .extend(std::iter::repeat_n(0.0f32, HALF_TAPS * in_ch));
        self.history_frames += HALF_TAPS;
        let last_center = (HALF_TAPS - 1) as f64 + self.fed_frames as f64;
        let mut output = Vec::new();
        let step = self.step();
        // Emit while position <= last real input frame's centre.
        while self.position <= last_center {
            let before = output.len();
            self.produce_available(&mut output);
            if output.len() == before {
                break;
            }
        }
        self.position += step; // advance past the flushed end
        self.history.clear();
        self.history_frames = 0;
        self.position = 0.0;
        output
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sine(freq: f32, seconds: f32, sample_rate: u32, amplitude: f32) -> Vec<f32> {
        let frames = (seconds * sample_rate as f32) as usize;
        (0..frames)
            .map(|i| {
                amplitude
                    * (2.0 * std::f32::consts::PI * freq * i as f32 / sample_rate as f32).sin()
            })
            .collect()
    }

    #[test]
    fn upsamples_441_to_48k_with_correct_length_and_amplitude() {
        let input = sine(1000.0, 0.5, 44_100, 0.5);
        let mut resampler = StreamResampler::new(
            PcmFormat {
                sample_rate: 44_100,
                channels: 1,
            },
            PcmFormat {
                sample_rate: 48_000,
                channels: 1,
            },
        );
        let mut out = resampler.process(&input, input.len());
        out.extend(resampler.flush());
        let expected = (input.len() as f64 * 48_000.0 / 44_100.0) as usize;
        assert!(
            (out.len() as isize - expected as isize).abs() <= 4,
            "{} vs {}",
            out.len(),
            expected
        );
        // Skip filter edge transient.
        let steady = &out[64..out.len() - 64];
        let peak = steady.iter().fold(0.0f32, |m, v| m.max(v.abs()));
        assert!((peak - 0.5).abs() < 0.02, "peak {peak}");
    }

    #[test]
    fn streaming_in_chunks_matches_single_shot() {
        let input = sine(440.0, 0.3, 48_000, 0.4);
        let fmt_in = PcmFormat {
            sample_rate: 48_000,
            channels: 1,
        };
        let fmt_out = PcmFormat {
            sample_rate: 44_100,
            channels: 1,
        };
        let mut single = StreamResampler::new(fmt_in, fmt_out);
        let mut whole = single.process(&input, input.len());
        whole.extend(single.flush());
        let mut chunked = StreamResampler::new(fmt_in, fmt_out);
        let mut joined = Vec::new();
        for chunk in input.chunks(1152) {
            joined.extend(chunked.process(chunk, chunk.len()));
        }
        joined.extend(chunked.flush());
        // Allow the flush to differ by a frame or two; compare the common prefix.
        let common = whole.len().min(joined.len());
        let mut max_diff = 0.0f32;
        for i in 0..common {
            max_diff = max_diff.max((whole[i] - joined[i]).abs());
        }
        assert!(max_diff < 1e-3, "chunked resampler diverged: {max_diff}");
        assert!(
            (whole.len() as isize - joined.len() as isize).abs() <= 2,
            "{} vs {}",
            whole.len(),
            joined.len()
        );
    }

    #[test]
    fn maps_mono_to_stereo_and_stereo_to_mono() {
        let mono = sine(440.0, 0.05, 48_000, 0.5);
        let mut up = StreamResampler::new(
            PcmFormat {
                sample_rate: 48_000,
                channels: 1,
            },
            PcmFormat {
                sample_rate: 48_000,
                channels: 2,
            },
        );
        let stereo = up.process(&mono, mono.len());
        assert_eq!(stereo.len() % 2, 0);
        assert!((stereo[0] - stereo[1]).abs() < 1e-9);
        let mut down = StreamResampler::new(
            PcmFormat {
                sample_rate: 48_000,
                channels: 2,
            },
            PcmFormat {
                sample_rate: 48_000,
                channels: 1,
            },
        );
        let mono_back = down.process(&stereo, stereo.len() / 2);
        let peak = mono_back[32..].iter().fold(0.0f32, |m, v| m.max(v.abs()));
        assert!((peak - 0.5).abs() < 0.03, "peak {peak}");
    }

    #[test]
    fn speed_factor_shortens_or_extends_output() {
        let input = sine(440.0, 0.5, 48_000, 0.5);
        let fmt = PcmFormat {
            sample_rate: 48_000,
            channels: 1,
        };
        let mut fast = StreamResampler::new(fmt, fmt);
        fast.set_speed(1.03);
        let mut out = fast.process(&input, input.len());
        out.extend(fast.flush());
        let expected = input.len() as f64 / 1.03;
        assert!(
            (out.len() as f64 - expected).abs() < 3.0,
            "{} vs {}",
            out.len(),
            expected
        );
        let peak = out[8..out.len() - 8]
            .iter()
            .fold(0.0f32, |m, v| m.max(v.abs()));
        assert!((peak - 0.5).abs() < 0.04, "peak {peak}");
    }
}
