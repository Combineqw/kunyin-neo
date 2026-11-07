import fs from 'node:fs'
import path from 'node:path'

const root = process.env.M84_FIXTURE_ROOT ? path.resolve(process.env.M84_FIXTURE_ROOT) : process.cwd()
const state = fs.readFileSync(path.join(root, 'crates/aurora-app/src/state.rs'), 'utf8')
const audio = fs.readFileSync(path.join(root, 'crates/aurora-audio/src/lib.rs'), 'utf8')
const dsp = fs.readFileSync(path.join(root, 'crates/aurora-audio/src/dsp.rs'), 'utf8')

function between(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker)
  const end = source.indexOf(endMarker, start + startMarker.length)
  return start >= 0 && end > start ? source.slice(start, end) : ''
}

const playbackTrait = between(state, 'pub trait LocalPlaybackBackend: Send {', 'impl LocalPlaybackBackend for NativePlaybackEngine')
// 终点收在本文件下一个 impl 处：否则 NativeAudioSink 的 set_equalizer 也会被吞进来，
// 删掉 NativePlaybackEngine 那份仍绿。
const playbackImpl = between(state, 'impl LocalPlaybackBackend for NativePlaybackEngine {', 'impl LocalPlaybackBackend for NativeAudioSink')
const playbackStart = between(state, 'fn start_local_playback_in_queue_with_lyrics(', 'fn invalidate_kg_playback_request(')
const preset = between(state, 'pub fn apply_eq_preset(', 'pub fn set_search_tab(')
const engineImpl = between(audio, 'impl NativePlaybackEngine {', '\n}\n\nimpl Drop for NativePlaybackEngine')
const stopPlayback = between(engineImpl, 'pub fn stop(', 'pub fn seek(')
const seekPlayback = between(engineImpl, 'pub fn seek(', 'pub fn set_volume(')
const resetEqualizer = between(engineImpl, 'fn reset_equalizer(', 'fn spawn_worker(')
const worker = between(engineImpl, 'fn spawn_worker(', 'fn stop_worker(')
const pipelineTest = between(dsp, 'fn native_pipeline_applies_eq_to_interleaved_pcm_and_leaves_off_band_neutral()', '\n    #[test]')

let pass = 0
let fail = 0

function check(name, condition) {
  if (condition) {
    pass += 1
    console.log(`  ok   ${name}`)
  } else {
    fail += 1
    console.log(`  FAIL ${name}`)
  }
}

check(
  'native playback backend exposes live equalizer configuration',
  playbackTrait.includes('fn set_equalizer(&self, _enabled: bool, _bands: [f32; 10])') &&
    playbackImpl.includes('fn set_equalizer(&self, enabled: bool, bands: [f32; 10])') &&
    playbackImpl.includes('NativePlaybackEngine::set_equalizer(self, enabled, bands)'),
)
check(
  'native engine owns a ten-band EQ configuration update path',
  engineImpl.includes('pub fn set_equalizer(&self, enabled: bool, gains_db: [f32; EQ_BAND_COUNT])') &&
    audio.includes('equalizer: Arc<Mutex<EqualizerDsp>>') &&
    engineImpl.includes('equalizer.set_enabled(enabled)') &&
    engineImpl.includes('equalizer.set_gains(&gains_db.map(f64::from)'),
)
check(
  'decoded PCM is equalized before resampling and reaches the output queue',
  worker.includes('equalizer.process_interleaved(&mut samples[start..])') &&
    worker.indexOf('equalizer.process_interleaved(&mut samples[start..])') > -1 &&
    worker.indexOf('equalizer.process_interleaved(&mut samples[start..])') < worker.indexOf('resample_interleaved(') &&
    worker.includes('queue.push_interleaved(&converted)'),
)
check(
  'stop and seek reset equalizer delay state before decoder playback resumes',
  stopPlayback.includes('self.reset_equalizer()') &&
    seekPlayback.includes('self.reset_equalizer()') &&
    resetEqualizer.includes('.reset_state()'),
)
check(
  'new local playback receives the current equalizer settings before playback starts',
  playbackStart.includes('backend.set_equalizer(self.dsp.enabled, self.dsp.bands)') &&
    playbackStart.indexOf('backend.set_equalizer(') > -1 &&
    playbackStart.indexOf('backend.set_equalizer(') < playbackStart.indexOf('backend.play()'),
)
check(
  'changing a preset updates both its visual model and an active playback engine',
  preset.includes('self.eq_visualizer.apply_preset(preset)') &&
    preset.includes('self.dsp.bands = preset.gains()') &&
    preset.includes('self.local_playback.as_ref()') &&
    preset.includes('backend.set_equalizer(self.dsp.enabled, self.dsp.bands)'),
)
check(
  'PCM DSP test covers a target-frequency boost and a neutral off-band comparison',
  pipelineTest.includes('process_rms(1000.0, false)') &&
    pipelineTest.includes('process_rms(1000.0, true)') &&
    pipelineTest.includes('target_boosted / target_baseline > 1.7') &&
    pipelineTest.includes('process_rms(100.0, false)') &&
    pipelineTest.includes('(off_band_processed / off_band_baseline - 1.0).abs() < 0.01'),
)

console.log(`M84 Rust local equalizer: ${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
