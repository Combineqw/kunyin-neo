import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const root = process.env.M89_FIXTURE_ROOT ? path.resolve(process.env.M89_FIXTURE_ROOT) : process.cwd()
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8')
const remote = read('crates/aurora-app/src/remote_audio.rs')
const state = read('crates/aurora-app/src/state.rs')
const window = read('crates/aurora-app/src/window.rs')
const credentials = read('crates/aurora-app/src/credential_store.rs')

function between(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker)
  const end = source.indexOf(endMarker, start + startMarker.length)
  return start >= 0 && end > start ? source.slice(start, end) : ''
}

const resolver = between(remote, 'pub fn resolve_kuwo_url(', 'fn resolve_backend_url(')
const backend = between(remote, 'fn resolve_backend_url(', 'pub fn download_audio(')
const kwState = between(state, 'pub fn begin_kw_playback(', 'fn is_current_kg_playback(')
const kwClick = window.includes('begin_kw_playback(row_idx)') && window.includes('start_kw_playback(')

const checks = [
  [
    'KuWo resolver validates numeric IDs and calls the shared getUrl backend with platform, quality, and authst',
    resolver.includes('resolve_kuwo_url_at_endpoint') &&
      resolver.includes('bytes().all(|byte| byte.is_ascii_digit())') &&
      resolver.includes('crate::credential_store::MAX_CREDENTIAL_BYTES') &&
      resolver.includes('"kuwo"') &&
      backend.includes('platform:') &&
      backend.includes('music_id:') && backend.includes('quality:') &&
      backend.includes('authst:') &&
      backend.includes('.redirects(0)') &&
      backend.includes('.send_bytes(&body)'),
  ],
  [
    'getUrl request bytes containing authst are cleared and errors do not echo the credential',
    backend.includes('write_volatile(byte, 0)') &&
      backend.includes('compiler_fence') &&
      remote.includes('error.replace(authst, "[已隐藏]")'),
  ],
  [
    'Encrypted ekey responses fail closed instead of assuming QMC2 compatibility',
    remote.includes('encryptionInfo') &&
      remote.includes('加密流') &&
      remote.includes('ekey'),
  ],
  [
    'KuWo rows create provider-owned remote playback state and reject stale completions',
    kwState.includes('KwSearchResult') &&
      kwState.includes('parse::<u64>()') &&
      kwState.includes('kw_playback_generation') &&
      kwState.includes('kw_playback_cancel') &&
      state.includes('pub fn apply_kw_playback_started(') &&
      state.includes('pub fn finish_kw_playback('),
  ],
  [
    'Native window starts KuWo resolver and streams off the UI thread',
    window.includes('unsafe fn start_kw_playback(') &&
      window.includes('crate::credential_store::load_authst()') &&
      window.includes('crate::remote_audio::resolve_kuwo_url(') &&
      window.includes('value.as_str()') &&
      window.includes('thread::Builder') &&
      kwClick,
  ],
  [
    'Credential validation and persistence use bounded requests and per-user DPAPI without plaintext fallback',
    credentials.includes('validate_authst(') &&
      credentials.includes('pub(crate) const MAX_CREDENTIAL_BYTES') &&
      credentials.includes('MAX_VALIDATION_RESPONSE_BYTES') &&
      credentials.includes('CryptProtectData') &&
      credentials.includes('CryptUnprotectData') &&
      credentials.includes('CredentialStoreError::Unsupported'),
  ],
  [
    'Settings accepts masked authst input, validates and saves it, and supports clearing it',
    window.includes('authst_input_focused') &&
      window.includes('authst_input.chars().count()') &&
      window.includes('begin_authst_validation()') &&
      window.includes('start_authst_validation(') &&
      window.includes('validate_and_save_authst(candidate.as_str())') &&
      state.includes('crate::credential_store::MAX_CREDENTIAL_BYTES') &&
      window.includes('clear_authst()'),
  ],
]

let failures = 0
for (const [name, passed] of checks) {
  if (!passed) failures += 1
  console.log(`  ${passed ? 'ok' : 'FAIL'} ${name}`)
}

if (process.env.M89_NEGATIVE_CONTROL_CHILD === '1') {
  console.log(`M89 Rust KuWo playback fixture: ${checks.length - failures} passed, ${failures} failed`)
  process.exit(failures === 0 ? 0 : 1)
}

assert.equal(failures, 0)

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'm89-kw-playback-nc-'))
try {
  const fixtureApp = path.join(tempRoot, 'crates/aurora-app/src')
  fs.mkdirSync(fixtureApp, { recursive: true })
  const fixtureWindow = window.replace(
    'crate::remote_audio::resolve_kuwo_url(',
    'crate::remote_audio::skip_kuwo_url(',
  )
  assert.notEqual(fixtureWindow, window, 'negative control must remove the KuWo resolver call')
  for (const [name, contents] of Object.entries({
    'remote_audio.rs': remote,
    'state.rs': state,
    'window.rs': fixtureWindow,
    'credential_store.rs': credentials,
  })) {
    fs.writeFileSync(path.join(fixtureApp, name), contents)
  }

  const child = spawnSync(process.execPath, [path.resolve('scripts/m89-rust-kw-playback-tests.mjs')], {
    cwd: root,
    encoding: 'utf8',
    env: {
      ...process.env,
      M89_FIXTURE_ROOT: tempRoot,
      M89_NEGATIVE_CONTROL_CHILD: '1',
    },
  })
  assert.equal(child.status, 1, 'negative control must fail after removing the KuWo resolver call')
  assert.match(child.stdout, /FAIL Native window starts KuWo resolver/)
  console.log('  ok Native window guard rejects a KuWo worker without the resolver call')
} finally {
  fs.rmSync(tempRoot, { recursive: true, force: true })
}
console.log(`M89 Rust KuWo playback: ${checks.length + 1} passed, 0 failed`)
