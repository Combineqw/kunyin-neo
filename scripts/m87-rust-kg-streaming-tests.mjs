import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const root = process.env.M87_FIXTURE_ROOT ? path.resolve(process.env.M87_FIXTURE_ROOT) : process.cwd()
const appRoot = path.join(root, 'crates/aurora-app/src')
const state = fs.readFileSync(path.join(appRoot, 'state.rs'), 'utf8')
const window = fs.readFileSync(path.join(appRoot, 'window.rs'), 'utf8')
const remote = fs.readFileSync(path.join(appRoot, 'remote_audio.rs'), 'utf8')
const lib = fs.readFileSync(path.join(appRoot, 'lib.rs'), 'utf8')
const cargo = fs.readFileSync(path.join(root, 'crates/aurora-app/Cargo.toml'), 'utf8')

function between(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker)
  const end = source.indexOf(endMarker, start + startMarker.length)
  return start >= 0 && end > start ? source.slice(start, end) : ''
}

const playbackWorker = between(window, 'unsafe fn start_kg_playback(', 'unsafe fn start_kw_playback(')
const startPlayback = between(state, 'pub fn apply_kg_playback_started(', 'pub fn finish_kg_playback(')
const finishPlayback = between(state, 'pub fn finish_kg_playback(', 'pub fn play_queue_at(')
const currentPlayback = between(state, 'fn is_current_kg_playback(', 'pub fn apply_kg_playback_started(')
const streamImplementation = between(remote, 'pub fn stream_audio(', 'fn parse_resolve_response(')
const enqueueEvent = between(window, 'unsafe fn enqueue_kg_playback_event(', 'unsafe fn finish_kg_playback(')
const eventHandling = between(window, 'unsafe fn finish_kg_playback(', 'unsafe fn open_local_audio(')

const checks = [
  [
    'progressive KG worker opens the stream off-thread and applies its first ready event',
    playbackWorker.includes('thread::Builder') &&
      playbackWorker.includes('crate::remote_audio::stream_audio(') &&
      playbackWorker.includes('KgPlaybackEvent::Started') &&
      window.includes('WM_APP_KG_PLAYBACK_COMPLETE') &&
      eventHandling.includes('apply_kg_playback_started('),
  ],
  [
    'streaming starts after a bounded initial buffer while the response body is still arriving',
    /INITIAL_BUFFER_BYTES\s*:\s*u64\s*=\s*\d+\s*\*\s*1024/.test(remote) &&
      streamImplementation.includes('on_ready') &&
      streamImplementation.includes('write_chunk(total, &buffer[..count])') &&
      remote.includes('const MAX_AUDIO_BYTES: u64 = 256 * 1024 * 1024') &&
      streamImplementation.includes('validate_download_size(total, count as u64)') &&
      streamImplementation.includes('cancelled.load(Ordering::Acquire)'),
  ],
  [
    'clean EOF and body errors are reported through final playback state',
    streamImplementation.includes('set_total_length(total)') &&
      streamImplementation.includes('expected_length.is_some_and') &&
      playbackWorker.includes('KgPlaybackEvent::Finished') &&
      eventHandling.includes('finish_kg_playback('),
  ],
  [
    'active and stale stream events retain cancellation and generation guards',
    currentPlayback.includes('generation == self.kg_playback_generation') &&
      currentPlayback.includes('kg_playback_pending_id.as_deref() == Some(result_id)') &&
      currentPlayback.includes('cancel.load(Ordering::Acquire)') &&
      !startPlayback.includes('kg_playback_cancel = None') &&
      finishPlayback.includes('is_current_kg_playback(generation, result_id)') &&
      finishPlayback.includes('kg_playback_cancel = None'),
  ],
  [
    'failed window notification removes only the newest queued event for its generation',
    enqueueEvent.includes('PostMessageW(') &&
      enqueueEvent.includes('.rposition(|item| item.generation() == generation)') &&
      enqueueEvent.includes('pending.remove(index)'),
  ],
  [
    'remote playback remains isolated from the simulated local queue',
    startPlayback.includes('self.current_kg_track = Some(track.clone())') &&
      startPlayback.includes('self.queue.clear()') &&
      !/kg_search_results[\s\S]{0,260}play_queue_at/.test(window) &&
      /if self\.current_kg_track\.is_some\(\)\s*\|\|\s*self\.current_kw_track\.is_some\(\)\s*\{[\s\S]{0,180}在线曲目不属于本地播放队列/.test(state),
  ],
  [
    'HTTP fixture holds the response tail until the virtual sink has queued PCM',
    remote.includes('fn sink_decodes_audio_before_the_http_response_finishes()') &&
      remote.includes('release_tail_rx') &&
      remote.includes('.recv_timeout(Duration::from_secs(5))') &&
      remote.includes('sink.snapshot().queued_frames > 0'),
  ],
]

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

for (const [name, condition] of checks) check(name, condition)

if (process.env.M87_NEGATIVE_CONTROL_CHILD === '1') {
  console.log(`M87 Rust KG streaming: ${pass} passed, ${fail} failed`)
  process.exit(fail === 0 ? 0 : 1)
}

const negativeControls = [
  {
    name: 'worker without progressive streaming',
    mutateWindow: (source) => source.replace(
      'crate::remote_audio::stream_audio(',
      'crate::remote_audio::skip_stream_audio(',
    ),
    expectedFailure: /FAIL progressive KG worker opens the stream off-thread/,
  },
  {
    name: 'failed notification removing the earliest queued event',
    mutateWindow: (source) => {
      const marker = 'unsafe fn enqueue_kg_playback_event('
      const index = source.indexOf(marker)
      if (index < 0) return source
      return source.slice(0, index) + source.slice(index).replace(
        '.rposition(|item| item.generation() == generation)',
        '.position(|item| item.generation() == generation)',
      )
    },
    expectedFailure: /FAIL failed window notification removes only the newest queued event/,
  },
]

for (const control of negativeControls) {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'm87-kg-streaming-nc-'))
  try {
    const fixtureApp = path.join(tempRoot, 'crates/aurora-app/src')
    fs.mkdirSync(fixtureApp, { recursive: true })
    for (const [name, contents] of Object.entries({
      'state.rs': state,
      'window.rs': control.mutateWindow(window),
      'remote_audio.rs': remote,
      'lib.rs': lib,
    })) {
      if (name === 'window.rs') {
        assert.notEqual(contents, window, `negative control fixture was unchanged: ${control.name}`)
      }
      fs.writeFileSync(path.join(fixtureApp, name), contents)
    }
    fs.mkdirSync(path.join(tempRoot, 'crates/aurora-app'), { recursive: true })
    fs.writeFileSync(path.join(tempRoot, 'crates/aurora-app/Cargo.toml'), cargo)

    const child = spawnSync(process.execPath, [path.resolve('scripts/m87-rust-kg-streaming-tests.mjs')], {
      cwd: root,
      encoding: 'utf8',
      env: {
        ...process.env,
        M87_FIXTURE_ROOT: tempRoot,
        M87_NEGATIVE_CONTROL_CHILD: '1',
      },
    })
    assert.equal(child.status, 1, `negative control must fail: ${control.name}`)
    assert.match(child.stdout, control.expectedFailure)
    console.log(`  ok   negative control rejects ${control.name}`)
    pass += 1
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true })
  }
}

console.log(`M87 Rust KG streaming: ${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
