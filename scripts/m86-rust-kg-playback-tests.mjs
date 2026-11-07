import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const root = process.env.M86_FIXTURE_ROOT ? path.resolve(process.env.M86_FIXTURE_ROOT) : process.cwd()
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

// 点击分支：SearchSourceTab::Kg 在 handle_click 里出现两次（tab 切换与结果行），
// 锚点必须带结果区独有的 begin_kg_playback 调用，否则会切到 tab 分支。
function clickBranch(source, marker, endMarker, anchorNeedle, label) {
  const anchor = source.indexOf(anchorNeedle)
  if (anchor < 0) {
    drift.push(`anchor drift: ${label} <- ${anchorNeedle}`)
    return ''
  }
  const start = source.lastIndexOf(marker, anchor)
  const end = source.indexOf(endMarker, anchor)
  const body = start >= 0 && end > anchor ? source.slice(start, end) : ''
  if (body.length === 0) drift.push(`anchor drift: ${label} <- ${marker}`)
  return body
}

const beginPlayback = slice(state, 'pub fn begin_kg_playback(', 'begin_kg_playback')
const applyPlayback = slice(state, 'pub fn apply_kg_playback_started(', 'apply_kg_playback_started')
const finishPlaybackState = slice(state, 'pub fn finish_kg_playback(', 'finish_kg_playback_state')
const isCurrentPlayback = slice(state, 'fn is_current_kg_playback(', 'is_current_kg_playback')
// 队列守卫在 play_queue_index（play_queue_at 会先清空在线曲目再入队），切片要挂到守卫本体。
const queueGuard = slice(state, 'fn play_queue_index(', 'play_queue_index')

const playbackWorker = slice(window, 'unsafe fn start_kg_playback(', 'start_kg_playback')
const finishPlayback = slice(window, 'unsafe fn finish_kg_playback(', 'finish_kg_playback_window')
const enqueuePlaybackEvent = slice(window, 'unsafe fn enqueue_kg_playback_event(', 'enqueue_kg_playback_event')
const wndProc = slice(window, 'unsafe extern "system" fn wnd_proc(', 'wnd_proc')
const handleClick = slice(window, 'unsafe fn handle_click(', 'handle_click')
const searchClick = clickBranch(
  handleClick,
  'if app.state.search_source_tab == SearchSourceTab::Kg {',
  'if app.state.search_source_tab == SearchSourceTab::Kw {',
  'begin_kg_playback(row_idx)',
  'kg_click_branch',
)

const kgResolver = slice(remote, 'pub fn resolve_kugou_url(', 'resolve_kugou_url')
const sharedResolver = slice(remote, 'fn resolve_backend_url(', 'resolve_backend_url')
const resolveParser = slice(remote, 'fn parse_remote_resolve_response(', 'parse_remote_resolve_response')
const streamAudio = slice(remote, 'pub fn stream_audio(', 'stream_audio')
const getAudioResponse = slice(remote, 'fn get_audio_response(', 'get_audio_response')
const remoteConstants = between(remote, 'const GET_URL_ENDPOINT', '#[derive(Debug)]', 'remote_constants')

// 每条切片必须命中一个该函数独有的 needle：非空切片也可能是错函数。
const sliceMarkers = [
  ['begin_kg_playback', beginPlayback, 'track.hash.trim().is_empty()'],
  ['apply_kg_playback_started', applyPlayback, 'NativeAudioSink::new('],
  ['finish_kg_playback_state', finishPlaybackState, 'is_current_kg_playback(generation, result_id)'],
  ['is_current_kg_playback', isCurrentPlayback, 'generation == self.kg_playback_generation'],
  ['play_queue_index', queueGuard, '在线曲目不属于本地播放队列'],
  ['start_kg_playback', playbackWorker, 'resolve_kugou_url('],
  ['finish_kg_playback_window', finishPlayback, 'apply_kg_playback_started('],
  ['enqueue_kg_playback_event', enqueuePlaybackEvent, 'WM_APP_KG_PLAYBACK_COMPLETE'],
  ['wnd_proc', wndProc, 'WM_APP_KG_PLAYBACK_COMPLETE =>'],
  ['kg_click_branch', searchClick, 'begin_kg_playback(row_idx)'],
  ['resolve_kugou_url', kgResolver, 'extract_backend_music_id'],
  ['resolve_backend_url', sharedResolver, '.send_bytes(&body)'],
  ['parse_remote_resolve_response', resolveParser, 'encryptionInfo'],
  ['stream_audio', streamAudio, '.write_chunk(total, &buffer[..count])'],
  ['get_audio_response', getAudioResponse, 'validate_redirect(&current_url, &next_url)'],
  ['remote_constants', remoteConstants, 'const GET_URL_ENDPOINT: &str = "https://c.wwwweb.top/app/getUrl";'],
  ['handle_click', handleClick, 'begin_kg_playback(row_idx)'],
]
for (const [label, body, marker] of sliceMarkers) {
  if (body.length > 0 && !body.includes(marker)) {
    drift.push(`slice marker missing: ${label} does not contain ${marker}`)
  }
}

const checks = [
  [
    'remote playback module is exported and HTTPS TLS is enabled for ureq',
    /pub mod remote_audio;/.test(lib) && /ureq\s*=\s*\{[^}]*features\s*=\s*\[\s*"tls"/.test(cargo),
  ],
  [
    'resolver follows the getUrl Kugou contract and rejects unsupported encrypted URLs',
    remoteConstants.includes('const GET_URL_ENDPOINT: &str = "https://c.wwwweb.top/app/getUrl";') &&
      kgResolver.includes('resolve_backend_url(') &&
      kgResolver.includes('extract_backend_music_id') &&
      kgResolver.includes('"kugou"') &&
      kgResolver.includes('""') &&
      sharedResolver.includes('platform:') &&
      sharedResolver.includes('music_id:') &&
      sharedResolver.includes('quality:') &&
      sharedResolver.includes('authst:') &&
      sharedResolver.includes('parse_remote_resolve_response') &&
      resolveParser.includes('validate_http_url') &&
      resolveParser.includes('加密流'),
  ],
  [
    'audio responses are bounded, cached completely, and cancellation is honored',
    remoteConstants.includes('const MAX_AUDIO_BYTES: u64 = 256 * 1024 * 1024;') &&
      streamAudio.includes('.redirects(0)') &&
      streamAudio.includes('cancelled.load(Ordering::Acquire)') &&
      streamAudio.includes('validate_download_size(total, count as u64)') &&
      streamAudio.includes('write_chunk(total, &buffer[..count])') &&
      streamAudio.includes('set_total_length(total)') &&
      getAudioResponse.includes('agent\n            .get(') &&
      getAudioResponse.includes('validate_redirect(&current_url, &next_url)'),
  ],
  [
    'KG playback requests reject missing metadata and stale completions',
    beginPlayback.includes('track.hash.trim().is_empty()') &&
      beginPlayback.includes('track.quality_ids.is_empty()') &&
      beginPlayback.includes('AtomicBool::new(false)') &&
      beginPlayback.includes('kg_playback_generation') &&
      isCurrentPlayback.includes('generation == self.kg_playback_generation') &&
      isCurrentPlayback.includes('kg_playback_pending_id.as_deref() == Some(result_id)') &&
      finishPlaybackState.includes('is_current_kg_playback(generation, result_id)'),
  ],
  [
    'KG UI click resolves and downloads off-thread before applying the result',
    playbackWorker.length > 0 &&
      playbackWorker.includes('thread::Builder') &&
      playbackWorker.includes('resolve_kugou_url(') &&
      playbackWorker.includes('stream_audio(') &&
      playbackWorker.includes('KgPlaybackEvent::Started') &&
      playbackWorker.includes('KgPlaybackEvent::Finished') &&
      enqueuePlaybackEvent.includes('WM_APP_KG_PLAYBACK_COMPLETE') &&
      wndProc.includes('WM_APP_KG_PLAYBACK_COMPLETE =>') &&
      finishPlayback.includes('apply_kg_playback_started(') &&
      finishPlayback.includes('finish_kg_playback(') &&
      searchClick.includes('begin_kg_playback(row_idx)'),
  ],
  [
    'successful remote playback uses NativeAudioSink and cannot enter simulated queue navigation',
    applyPlayback.includes('NativeAudioSink::new(') &&
      applyPlayback.includes('backend.play()') &&
      applyPlayback.includes('self.current_kg_track = Some(track.clone())') &&
      applyPlayback.includes('self.queue.clear()') &&
      !searchClick.includes('play_queue_at(') &&
      !/kg_search_results[\s\S]{0,260}play_queue_at/.test(window) &&
      /if self\.has_remote_track\(\)\s*\{/.test(queueGuard) &&
      queueGuard.includes('在线曲目不属于本地播放队列'),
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

if (process.env.M86_NEGATIVE_CONTROL_CHILD === '1') {
  console.log(`M86 Rust KG playback: ${pass} passed, ${fail} failed`)
  process.exit(fail === 0 ? 0 : 1)
}

const sources = {
  'state.rs': state,
  'window.rs': window,
  'remote_audio.rs': remote,
  'lib.rs': lib,
  'Cargo.toml': cargo,
}

function runNegativeControl(label, mutations, expectedFailure) {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'm86-kg-playback-nc-'))
  try {
    const fixtureApp = path.join(tempRoot, 'crates/aurora-app/src')
    fs.mkdirSync(fixtureApp, { recursive: true })
    const contents = { ...sources }
    for (const [name, mutate] of Object.entries(mutations)) {
      const mutated = mutate(contents[name])
      assert.notEqual(mutated, contents[name], `negative control must change ${name}: ${label}`)
      contents[name] = mutated
    }
    for (const [name, text] of Object.entries(contents)) {
      fs.writeFileSync(
        name === 'Cargo.toml' ? path.join(tempRoot, 'crates/aurora-app/Cargo.toml') : path.join(fixtureApp, name),
        text,
      )
    }

    const child = spawnSync(process.execPath, [path.resolve('scripts/m86-rust-kg-playback-tests.mjs')], {
      cwd: root,
      encoding: 'utf8',
      env: {
        ...process.env,
        M86_FIXTURE_ROOT: tempRoot,
        M86_NEGATIVE_CONTROL_CHILD: '1',
      },
    })
    assert.equal(child.status, 1, `negative control must fail the guard: ${label}`)
    assert.match(child.stdout, expectedFailure)
    console.log(`  ok   negative control rejects ${label}`)
    pass += 1
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true })
  }
}

runNegativeControl(
  'a playback worker without URL resolution',
  { 'window.rs': (source) => source.replace('crate::remote_audio::resolve_kugou_url(', 'crate::remote_audio::skip_kugou_resolution(') },
  /FAIL KG UI click resolves and downloads off-thread/,
)

runNegativeControl(
  'a KG completion applied through the KuWo playback state',
  { 'window.rs': (source) => source.replace('app.state.apply_kg_playback_started(', 'app.state.apply_kw_playback_started(') },
  /FAIL KG UI click resolves and downloads off-thread/,
)

runNegativeControl(
  'a renamed KG playback worker (anchor drift)',
  { 'window.rs': (source) => source.replace('unsafe fn start_kg_playback(', 'unsafe fn start_kg_playback_v2(') },
  /FAIL anchor drift: start_kg_playback <- unsafe fn start_kg_playback\(/,
)

console.log(`M86 Rust KG playback: ${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
