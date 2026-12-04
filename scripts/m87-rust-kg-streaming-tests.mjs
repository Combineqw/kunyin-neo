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

// 单函数切片：终点是"下一个任意签名的 fn"，不依赖下一个函数的具名标记。
function fnBody(source, signature) {
  const start = source.indexOf(signature)
  if (start < 0) return ''
  const rest = source.slice(start + signature.length)
  const next = /\n(?: {4})?(?:pub(?:\([^)]*\))? )?(?:unsafe )?(?:extern "[^"]*" )?fn /.exec(rest)
  return next ? rest.slice(0, next.index) : rest
}

const drift = []

function slice(source, signature, label) {
  const body = fnBody(source, signature)
  if (body.length === 0) drift.push(`anchor drift: ${label} <- ${signature}`)
  return body
}

function between(source, startMarker, endMarker, label) {
  const start = source.indexOf(startMarker)
  const end = source.indexOf(endMarker, start + startMarker.length)
  const body = start >= 0 && end > start ? source.slice(start, end) : ''
  if (body.length === 0) drift.push(`anchor drift: ${label} <- ${startMarker}`)
  return body
}

const playbackWorker = slice(window, 'unsafe fn start_kg_playback(', 'start_kg_playback')
const startPlayback = slice(state, 'pub fn apply_kg_playback_started(', 'apply_kg_playback_started')
const finishPlayback = slice(state, 'pub fn finish_kg_playback(', 'finish_kg_playback_state')
const currentPlayback = slice(state, 'fn is_current_kg_playback(', 'is_current_kg_playback')
const queueGuard = slice(state, 'fn play_queue_index(', 'play_queue_index')
const streamImplementation = slice(remote, 'pub fn stream_audio(', 'stream_audio')
const enqueueEvent = slice(window, 'unsafe fn enqueue_kg_playback_event(', 'enqueue_kg_playback_event')
const eventHandling = slice(window, 'unsafe fn finish_kg_playback(', 'finish_kg_playback_window')
const wndProc = slice(window, 'unsafe extern "system" fn wnd_proc(', 'wnd_proc')
const remoteConstants = between(remote, 'const GET_URL_ENDPOINT', '#[derive(Debug)]', 'remote_constants')
const progressiveSinkTest = slice(
  remote,
  'fn sink_decodes_audio_before_the_http_response_finishes()',
  'sink_decodes_audio_before_the_http_response_finishes',
)

// 每条切片必须命中一个该函数独有的 needle：非空切片也可能是错函数。
const sliceMarkers = [
  ['start_kg_playback', playbackWorker, 'crate::remote_audio::stream_audio('],
  ['apply_kg_playback_started', startPlayback, 'NativeAudioSink::new('],
  ['finish_kg_playback_state', finishPlayback, 'is_current_kg_playback(generation, result_id)'],
  ['is_current_kg_playback', currentPlayback, 'generation == self.kg_playback_generation'],
  ['play_queue_index', queueGuard, '在线曲目不属于本地播放队列'],
  ['stream_audio', streamImplementation, 'write_chunk(total, &buffer[..count])'],
  ['enqueue_kg_playback_event', enqueueEvent, 'WM_APP_KG_PLAYBACK_COMPLETE'],
  ['finish_kg_playback_window', eventHandling, 'apply_kg_playback_started('],
  ['wnd_proc', wndProc, 'WM_APP_KG_PLAYBACK_COMPLETE =>'],
  ['remote_constants', remoteConstants, 'const INITIAL_BUFFER_BYTES: u64 = 64 * 1024;'],
  [
    'sink_decodes_audio_before_the_http_response_finishes',
    progressiveSinkTest,
    'sink.snapshot().queued_frames > 0',
  ],
]
for (const [label, body, marker] of sliceMarkers) {
  if (body.length > 0 && !body.includes(marker)) {
    drift.push(`slice marker missing: ${label} does not contain ${marker}`)
  }
}

const checks = [
  [
    'progressive KG worker opens the stream off-thread and applies its first ready event',
    playbackWorker.includes('thread::Builder') &&
      playbackWorker.includes('crate::remote_audio::stream_audio(') &&
      playbackWorker.includes('KgPlaybackEvent::Started') &&
      enqueueEvent.includes('WM_APP_KG_PLAYBACK_COMPLETE') &&
      wndProc.includes('WM_APP_KG_PLAYBACK_COMPLETE =>') &&
      eventHandling.includes('apply_kg_playback_started('),
  ],
  [
    'streaming starts after a bounded initial buffer while the response body is still arriving',
    remoteConstants.includes('const INITIAL_BUFFER_BYTES: u64 = 64 * 1024;') &&
      streamImplementation.includes('INITIAL_BUFFER_BYTES') &&
      streamImplementation.includes('on_ready') &&
      streamImplementation.includes('write_chunk(total, &buffer[..count])') &&
      remoteConstants.includes('const MAX_AUDIO_BYTES: u64 = 256 * 1024 * 1024;') &&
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
      // 启动路径不得先清取消令牌，否则旧的流任务会失去取消信号。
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
      /if self\.has_remote_track\(\)\s*\{/.test(queueGuard) &&
      queueGuard.includes('在线曲目不属于本地播放队列'),
  ],
  [
    'HTTP fixture holds the response tail until the virtual sink has queued PCM',
    progressiveSinkTest.length > 0 &&
      progressiveSinkTest.includes('release_tail_rx') &&
      progressiveSinkTest.includes('.recv_timeout(Duration::from_secs(5))') &&
      progressiveSinkTest.includes('sink.snapshot().queued_frames > 0'),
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

for (const message of drift) {
  fail += 1
  console.log(`  FAIL ${message}`)
}

for (const [name, condition] of checks) check(name, condition)

if (process.env.M87_NEGATIVE_CONTROL_CHILD === '1') {
  console.log(`M87 Rust KG streaming: ${pass} passed, ${fail} failed`)
  process.exit(fail === 0 ? 0 : 1)
}

const negativeControls = [
  {
    name: 'worker without progressive streaming',
    mutate: (source) => source.replace(
      'crate::remote_audio::stream_audio(',
      'crate::remote_audio::skip_stream_audio(',
    ),
    expectedFailure: /FAIL progressive KG worker opens the stream off-thread/,
  },
  {
    name: 'failed notification removing the earliest queued event',
    mutate: (source) => {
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
  {
    name: 'a renamed streaming worker (anchor drift)',
    mutate: (source) => source.replace('unsafe fn start_kg_playback(', 'unsafe fn start_kg_playback_v2('),
    expectedFailure: /FAIL anchor drift: start_kg_playback <- unsafe fn start_kg_playback\(/,
  },
]

for (const control of negativeControls) {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'm87-kg-streaming-nc-'))
  try {
    const fixtureApp = path.join(tempRoot, 'crates/aurora-app/src')
    fs.mkdirSync(fixtureApp, { recursive: true })
    const mutatedWindow = control.mutate(window)
    assert.notEqual(mutatedWindow, window, `negative control fixture was unchanged: ${control.name}`)
    for (const [name, contents] of Object.entries({
      'state.rs': state,
      'window.rs': mutatedWindow,
      'remote_audio.rs': remote,
      'lib.rs': lib,
    })) {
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
