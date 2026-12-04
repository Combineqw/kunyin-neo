import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const root = process.env.M89_FIXTURE_ROOT ? path.resolve(process.env.M89_FIXTURE_ROOT) : process.cwd()
const appRoot = path.join(root, 'crates/aurora-app/src')
const remote = fs.readFileSync(path.join(appRoot, 'remote_audio.rs'), 'utf8')
const state = fs.readFileSync(path.join(appRoot, 'state.rs'), 'utf8')
const window = fs.readFileSync(path.join(appRoot, 'window.rs'), 'utf8')
const credentials = fs.readFileSync(path.join(appRoot, 'credential_store.rs'), 'utf8')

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

// 点击分支：SearchSourceTab::Kw 在 handle_click 里出现三次，锚点必须带结果行独有的
// begin_kw_playback 调用，否则会切到 tab 切换分支。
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

const kwResolver = slice(remote, 'pub fn resolve_kuwo_url(', 'resolve_kuwo_url')
const kwAtEndpoint = slice(remote, 'fn resolve_kuwo_url_at_endpoint(', 'resolve_kuwo_url_at_endpoint')
const backend = slice(remote, 'fn resolve_backend_url(', 'resolve_backend_url')
const resolverParser = slice(remote, 'fn parse_remote_resolve_response(', 'parse_remote_resolve_response')

const kwBegin = slice(state, 'pub fn begin_kw_playback(', 'begin_kw_playback')
const kwApply = slice(state, 'pub fn apply_kw_playback_started(', 'apply_kw_playback_started')
const kwFinish = slice(state, 'pub fn finish_kw_playback(', 'finish_kw_playback')
const appendUnit = slice(state, 'pub fn append_authst_utf16_unit(', 'append_authst_utf16_unit')
const appendClipboard = slice(state, 'pub fn append_authst_clipboard_utf16(', 'append_authst_clipboard_utf16')
const clearInput = slice(state, 'pub fn clear_authst_input(', 'clear_authst_input')
const beginValidation = slice(state, 'pub fn begin_authst_validation(', 'begin_authst_validation')

const startKwPlayback = slice(window, 'unsafe fn start_kw_playback(', 'start_kw_playback')
const startAuthstValidation = slice(window, 'unsafe fn start_authst_validation(', 'start_authst_validation')
const paintWindow = slice(window, 'unsafe fn paint_window(', 'paint_window')
const wndProc = slice(window, 'unsafe extern "system" fn wnd_proc(', 'wnd_proc')
const handleClick = slice(window, 'unsafe fn handle_click(', 'handle_click')
const kwClickBranch = clickBranch(
  handleClick,
  'if app.state.search_source_tab == SearchSourceTab::Kw {',
  'if app.state.search_source_tab == SearchSourceTab::Qq {',
  'begin_kw_playback(row_idx)',
  'kw_click_branch',
)

const validateAt = slice(credentials, 'fn validate_authst_at_endpoint(', 'validate_authst_at_endpoint')
const credentialPath = slice(credentials, 'fn credential_path(', 'credential_path')
const loadAt = slice(credentials, 'fn load_at(', 'load_at')
const saveAt = slice(credentials, 'fn save_at(', 'save_at')
const clearAt = slice(credentials, 'fn clear_at(', 'clear_at')
const dpapiTransform = slice(credentials, 'fn transform(', 'dpapi_transform')
const loadAtFallback = slice(credentials, 'fn load_at(_path: &Path)', 'load_at_fallback')
const saveAtFallback = slice(credentials, 'fn save_at(_path: &Path', 'save_at_fallback')
const clearAtFallback = slice(credentials, 'fn clear_at(_path: &Path', 'clear_at_fallback')

// 每条切片必须命中一个该函数独有的 needle：非空切片也可能是错函数。
const sliceMarkers = [
  ['resolve_kuwo_url', kwResolver, 'resolve_kuwo_url_at_endpoint('],
  ['resolve_kuwo_url_at_endpoint', kwAtEndpoint, 'is_ascii_digit()'],
  ['resolve_backend_url', backend, '.send_bytes(&body)'],
  ['parse_remote_resolve_response', resolverParser, 'encryptionInfo'],
  ['begin_kw_playback', kwBegin, 'KwSearchResult'],
  ['apply_kw_playback_started', kwApply, 'NativeAudioSink::new('],
  ['finish_kw_playback', kwFinish, 'is_current_kw_playback('],
  ['append_authst_utf16_unit', appendUnit, 'MAX_CREDENTIAL_BYTES'],
  ['append_authst_clipboard_utf16', appendClipboard, 'wipe_authst(&mut pasted)'],
  ['clear_authst_input', clearInput, 'wipe_secret_string'],
  ['begin_authst_validation', beginValidation, '正在验证卡密'],
  ['start_kw_playback', startKwPlayback, 'resolve_kuwo_url('],
  ['start_authst_validation', startAuthstValidation, 'validate_and_save_authst('],
  ['paint_window', paintWindow, '"•".repeat'],
  ['wnd_proc', wndProc, 'WM_APP_AUTHST_COMPLETE =>'],
  ['handle_click', handleClick, 'begin_kw_playback(row_idx)'],
  ['kw_click_branch', kwClickBranch, 'begin_kw_playback(row_idx)'],
  ['validate_authst_at_endpoint', validateAt, 'MAX_VALIDATION_RESPONSE_BYTES'],
  ['credential_path', credentialPath, 'authst.bin'],
  ['load_at', loadAt, 'dpapi::unprotect(&encrypted)'],
  ['save_at', saveAt, 'dpapi::protect(value.as_bytes())'],
  ['clear_at', clearAt, 'remove_file(path)'],
  ['dpapi_transform', dpapiTransform, 'CryptProtectData'],
  ['load_at_fallback', loadAtFallback, 'CredentialStoreError::Unsupported'],
  ['save_at_fallback', saveAtFallback, 'CredentialStoreError::Unsupported'],
  ['clear_at_fallback', clearAtFallback, 'CredentialStoreError::Unsupported'],
]
for (const [label, body, marker] of sliceMarkers) {
  if (body.length > 0 && !body.includes(marker)) {
    drift.push(`slice marker missing: ${label} does not contain ${marker}`)
  }
}

const checks = [
  [
    'KuWo resolver validates numeric IDs and calls the shared getUrl backend with platform, quality, and authst',
    kwResolver.includes('resolve_kuwo_url_at_endpoint(') &&
      kwAtEndpoint.includes('bytes().all(|byte| byte.is_ascii_digit())') &&
      kwAtEndpoint.includes('crate::credential_store::MAX_CREDENTIAL_BYTES') &&
      kwAtEndpoint.includes('"kuwo"') &&
      backend.includes('platform,') &&
      backend.includes('music_id,') &&
      backend.includes('quality: quality_id,') &&
      backend.includes('authst,') &&
      backend.includes('.redirects(0)') &&
      backend.includes('.send_bytes(&body)'),
  ],
  [
    'getUrl request bytes containing authst are cleared and errors do not echo the credential',
    backend.includes('write_volatile(byte, 0)') &&
      backend.includes('compiler_fence') &&
      backend.includes('error.replace(authst, "[已隐藏]")'),
  ],
  [
    'Encrypted ekey responses fail closed instead of assuming QMC2 compatibility',
    resolverParser.includes('encryptionInfo') &&
      resolverParser.includes('isEncrypt') &&
      resolverParser.includes('加密流') &&
      resolverParser.includes('ekey'),
  ],
  [
    'KuWo rows create provider-owned remote playback state and reject stale completions',
    kwBegin.includes('KwSearchResult') &&
      kwBegin.includes('parse::<u64>()') &&
      kwBegin.includes('kw_playback_generation') &&
      kwBegin.includes('kw_playback_cancel') &&
      kwApply.includes('is_current_kw_playback(') &&
      kwApply.includes('NativeAudioSink::new(') &&
      kwFinish.includes('is_current_kw_playback(') &&
      kwFinish.includes('kw_playback_cancel = None'),
  ],
  [
    'Native window starts KuWo resolver and streams off the UI thread',
    startKwPlayback.includes('crate::credential_store::load_authst()') &&
      startKwPlayback.includes('crate::remote_audio::resolve_kuwo_url(') &&
      startKwPlayback.includes('value.as_str()') &&
      startKwPlayback.includes('thread::Builder') &&
      startKwPlayback.includes('stream_audio(') &&
      wndProc.includes('WM_APP_KW_PLAYBACK_COMPLETE =>') &&
      kwClickBranch.includes('begin_kw_playback(row_idx)') &&
      kwClickBranch.includes('start_kw_playback(') &&
      !kwClickBranch.includes('play_queue_at('),
  ],
  [
    'Credential validation and persistence use bounded requests and per-user DPAPI without plaintext fallback',
    validateAt.includes('authst.len() > MAX_CREDENTIAL_BYTES') &&
      validateAt.includes('.timeout_connect(Duration::from_secs(5))') &&
      validateAt.includes('.redirects(0)') &&
      validateAt.includes('.send_bytes(&body)') &&
      validateAt.includes('wipe_bytes(&mut body)') &&
      validateAt.includes('.take((MAX_VALIDATION_RESPONSE_BYTES + 1) as u64)') &&
      validateAt.includes('卡密验证服务响应超出限制') &&
      saveAt.includes('value.len() > MAX_CREDENTIAL_BYTES') &&
      saveAt.includes('dpapi::protect(value.as_bytes())') &&
      saveAt.includes('file.write_all(&encrypted)') &&
      !saveAt.includes('write_all(value.as_bytes())') &&
      loadAt.includes('MAX_CIPHERTEXT_BYTES') &&
      loadAt.includes('dpapi::unprotect(&encrypted)') &&
      credentialPath.includes('LOCALAPPDATA') &&
      credentialPath.includes('authst.bin') &&
      dpapiTransform.includes('CryptProtectData') &&
      dpapiTransform.includes('CryptUnprotectData') &&
      loadAtFallback.includes('CredentialStoreError::Unsupported') &&
      saveAtFallback.includes('CredentialStoreError::Unsupported') &&
      clearAtFallback.includes('CredentialStoreError::Unsupported'),
  ],
  [
    'Settings accepts masked authst input, validates and saves it, and supports clearing it',
    paintWindow.includes('authst_input_focused') &&
      paintWindow.includes('"•".repeat(app.state.authst_input.chars().count().min(64))') &&
      wndProc.includes('begin_authst_validation()') &&
      wndProc.includes('WM_APP_AUTHST_COMPLETE =>') &&
      beginValidation.includes('正在验证卡密') &&
      startAuthstValidation.includes('crate::credential_store::SecretString::new(candidate)') &&
      startAuthstValidation.includes('thread::Builder') &&
      startAuthstValidation.includes('validate_and_save_authst(candidate.as_str())') &&
      appendUnit.includes('crate::credential_store::MAX_CREDENTIAL_BYTES') &&
      appendClipboard.includes('crate::credential_store::MAX_CREDENTIAL_BYTES') &&
      handleClick.includes('app.state.clear_authst_input()') &&
      handleClick.includes('crate::credential_store::clear_authst()') &&
      clearInput.includes('wipe_secret_string(&mut self.authst_input)'),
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

if (process.env.M89_NEGATIVE_CONTROL_CHILD === '1') {
  console.log(`M89 Rust KuWo playback fixture: ${pass} passed, ${fail} failed`)
  process.exit(fail === 0 ? 0 : 1)
}

const negativeControls = [
  {
    name: 'a KuWo worker without the resolver call',
    file: 'window.rs',
    mutate: (source) => source.replace('crate::remote_audio::resolve_kuwo_url(', 'crate::remote_audio::skip_kuwo_url('),
    expectedFailure: /FAIL Native window starts KuWo resolver/,
  },
  {
    name: 'a renamed KuWo playback entry point (anchor drift)',
    file: 'state.rs',
    mutate: (source) => source.replace('pub fn begin_kw_playback(', 'pub fn begin_kw_playback_v2('),
    expectedFailure: /FAIL anchor drift: begin_kw_playback <- pub fn begin_kw_playback\(/,
  },
  {
    name: 'a getUrl request body that is not wiped',
    file: 'remote_audio.rs',
    mutate: (source) => source.replace('write_volatile(byte, 0)', 'write_volatile(byte, 1)'),
    expectedFailure: /FAIL getUrl request bytes containing authst are cleared/,
  },
]

for (const control of negativeControls) {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'm89-kw-playback-nc-'))
  try {
    const fixtureApp = path.join(tempRoot, 'crates/aurora-app/src')
    fs.mkdirSync(fixtureApp, { recursive: true })
    const contents = {
      'remote_audio.rs': remote,
      'state.rs': state,
      'window.rs': window,
      'credential_store.rs': credentials,
    }
    const mutated = control.mutate(contents[control.file])
    assert.notEqual(mutated, contents[control.file], `negative control must change ${control.file}: ${control.name}`)
    contents[control.file] = mutated
    for (const [name, text] of Object.entries(contents)) {
      fs.writeFileSync(path.join(fixtureApp, name), text)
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
    assert.equal(child.status, 1, `negative control must fail the guard: ${control.name}`)
    assert.match(child.stdout, control.expectedFailure)
    console.log(`  ok   negative control rejects ${control.name}`)
    pass += 1
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true })
  }
}

console.log(`M89 Rust KuWo playback: ${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
