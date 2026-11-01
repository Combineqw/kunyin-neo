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

function between(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker)
  const end = source.indexOf(endMarker, start + startMarker.length)
  return start >= 0 && end > start ? source.slice(start, end) : ''
}

const beginPlayback = between(state, 'pub fn begin_kg_playback(', 'fn is_current_kg_playback(')
const applyPlayback = between(state, 'pub fn apply_kg_playback_started(', 'pub fn finish_kg_playback(')
const playbackWorker = between(window, 'unsafe fn start_kg_playback(', 'unsafe fn finish_kg_playback(')
const finishPlayback = between(window, 'unsafe fn finish_kg_playback(', 'unsafe fn open_local_audio(')
const searchClick = between(window, 'AppRoute::Search => {', 'AppRoute::')
const kgResolver = between(remote, 'pub fn resolve_kugou_url(', 'pub fn resolve_kuwo_url(')
const sharedResolver = between(remote, 'fn resolve_backend_url(', 'pub fn download_audio(')

const checks = [
  [
    'remote playback module is exported and HTTPS TLS is enabled for ureq',
    /pub mod remote_audio;/.test(lib) && /ureq\s*=\s*\{[^}]*features\s*=\s*\[\s*"tls"/.test(cargo),
  ],
  [
    'resolver follows the getUrl Kugou contract and rejects unsupported encrypted URLs',
    remote.includes('https://c.wwwweb.top/app/getUrl') &&
      kgResolver.includes('resolve_backend_url(') &&
      kgResolver.includes('extract_backend_music_id') &&
      kgResolver.includes('"kugou"') &&
      kgResolver.includes('""') &&
      sharedResolver.includes('platform:') &&
      sharedResolver.includes('music_id:') &&
      sharedResolver.includes('quality:') &&
      sharedResolver.includes('authst:') &&
      sharedResolver.includes('parse_remote_resolve_response') &&
      remote.includes('validate_http_url') &&
      remote.includes('加密流'),
  ],
  [
    'audio responses are bounded, cached completely, and cancellation is honored',
    /MAX_AUDIO_BYTES\s*:\s*u64\s*=\s*256\s*\*\s*1024\s*\*\s*1024/.test(remote) &&
      remote.includes('.redirects(0)') &&
      remote.includes('validate_redirect(&current_url, &next_url)') &&
      remote.includes('validate_download_size(total, count as u64)') &&
      remote.includes('cancelled.load(Ordering::Acquire)') &&
      remote.includes('write_chunk(total, &buffer[..count])') &&
      remote.includes('set_total_length(total)'),
  ],
  [
    'KG playback requests reject missing metadata and stale completions',
    beginPlayback.includes('track.hash.trim().is_empty()') &&
      beginPlayback.includes('track.quality_ids.is_empty()') &&
      beginPlayback.includes('AtomicBool::new(false)') &&
      state.includes('fn is_current_kg_playback(') &&
      state.includes('is_current_kg_playback(generation, result_id)'),
  ],
  [
    'KG UI click resolves and downloads off-thread before applying the result',
    /unsafe fn start_kg_playback\(/.test(window) &&
      playbackWorker.includes('thread::Builder') &&
      playbackWorker.includes('resolve_kugou_url(') &&
      playbackWorker.includes('stream_audio(') &&
      playbackWorker.includes('KgPlaybackEvent::Started') &&
      playbackWorker.includes('KgPlaybackEvent::Finished') &&
      playbackWorker.includes('WM_APP_KG_PLAYBACK_COMPLETE') &&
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
      !/kg_search_results[\s\S]{0,260}play_queue_at/.test(window) &&
      /if self\.current_kg_track\.is_some\(\)\s*\|\|\s*self\.current_kw_track\.is_some\(\)\s*\{[\s\S]{0,180}在线曲目不属于本地播放队列/.test(state),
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

if (process.env.M86_NEGATIVE_CONTROL_CHILD === '1') {
  console.log(`M86 Rust KG playback: ${pass} passed, ${fail} failed`)
  process.exit(fail === 0 ? 0 : 1)
}

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'm86-kg-playback-nc-'))
try {
  const fixtureApp = path.join(tempRoot, 'crates/aurora-app/src')
  fs.mkdirSync(fixtureApp, { recursive: true })
  for (const [name, contents] of Object.entries({
    'state.rs': state,
    'window.rs': window,
    'remote_audio.rs': remote,
    'lib.rs': lib,
  })) {
    const fixture = name === 'window.rs'
      ? contents.replace('crate::remote_audio::resolve_kugou_url(', 'crate::remote_audio::skip_kugou_resolution(')
      : contents
    if (name === 'window.rs') {
      assert.ok(fixture !== contents, 'negative control must remove the KG URL resolver call')
    }
    fs.writeFileSync(path.join(fixtureApp, name), fixture)
  }
  fs.mkdirSync(path.join(tempRoot, 'crates/aurora-app'), { recursive: true })
  fs.writeFileSync(path.join(tempRoot, 'crates/aurora-app/Cargo.toml'), cargo)

  const child = spawnSync(process.execPath, [path.resolve('scripts/m86-rust-kg-playback-tests.mjs')], {
    cwd: root,
    encoding: 'utf8',
    env: {
      ...process.env,
      M86_FIXTURE_ROOT: tempRoot,
      M86_NEGATIVE_CONTROL_CHILD: '1',
    },
  })
  assert.equal(child.status, 1, 'negative control must fail after removing the resolver call')
  assert.match(child.stdout, /FAIL KG UI click resolves and downloads off-thread/)
  console.log('  ok   negative control rejects a playback worker without URL resolution')
  pass += 1
} finally {
  fs.rmSync(tempRoot, { recursive: true, force: true })
}

console.log(`M86 Rust KG playback: ${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
