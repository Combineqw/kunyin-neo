import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const root = process.env.M90_UI_FIXTURE_ROOT
  ? path.resolve(process.env.M90_UI_FIXTURE_ROOT)
  : process.cwd()
const appRoot = path.join(root, 'crates/aurora-app/src')
const state = fs.readFileSync(path.join(appRoot, 'state.rs'), 'utf8')
const window = fs.readFileSync(path.join(appRoot, 'window.rs'), 'utf8')
const remote = fs.readFileSync(path.join(appRoot, 'remote_audio.rs'), 'utf8')
const qqProvider = fs.readFileSync(path.join(appRoot, 'provider_qq.rs'), 'utf8')
const wyProvider = fs.readFileSync(path.join(appRoot, 'provider_wy.rs'), 'utf8')
const lib = fs.readFileSync(path.join(appRoot, 'lib.rs'), 'utf8')
const production = state + window

// 单函数切片：终点是「下一个任意签名的 fn」，不依赖下一个函数的具名标记。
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
  if (body.length === 0) drift.push('anchor drift: ' + label + ' <- ' + signature)
  return body
}

function between(source, startMarker, endMarker, label) {
  const start = source.indexOf(startMarker)
  const end = source.indexOf(endMarker, start + startMarker.length)
  const body = start >= 0 && end > start ? source.slice(start, end) : ''
  if (body.length === 0) drift.push('anchor drift: ' + label + ' <- ' + startMarker)
  return body
}

// 点击分支：Qq/Wy 在 handle_click 里各出现两次（tab 切换与结果行），
// 锚点必须带结果区独有的 begin_*_playback 调用，否则会切到 tab 分支。
function clickBranch(source, marker, endMarker, anchorNeedle, label) {
  const anchor = source.indexOf(anchorNeedle)
  if (anchor < 0) {
    drift.push('anchor drift: ' + label + ' <- ' + anchorNeedle)
    return ''
  }
  const start = source.lastIndexOf(marker, anchor)
  const end = source.indexOf(endMarker, anchor)
  const body = start >= 0 && end > anchor ? source.slice(start, end) : ''
  if (body.length === 0) drift.push('anchor drift: ' + label + ' <- ' + marker)
  return body
}

// ---- state.rs 切片
const appState = between(state, 'pub struct AppState {', 'impl Default for AppState {', 'app_state')
const hasRemote = slice(state, 'fn has_remote_track(', 'has_remote_track')
const invalidateRemote = slice(
  state,
  'fn invalidate_remote_playback_requests(',
  'invalidate_remote_playback_requests',
)
const clearErrors = slice(state, 'fn clear_remote_playback_errors(', 'clear_remote_playback_errors')
const beginQq = slice(state, 'pub fn begin_qq_playback(', 'begin_qq_playback')
const beginWy = slice(state, 'pub fn begin_wy_playback(', 'begin_wy_playback')
const applyQq = slice(state, 'pub fn apply_qq_playback_started(', 'apply_qq_playback_started')
const applyWy = slice(state, 'pub fn apply_wy_playback_started(', 'apply_wy_playback_started')
const finishQq = slice(state, 'pub fn finish_qq_playback(', 'finish_qq_playback')
const finishWy = slice(state, 'pub fn finish_wy_playback(', 'finish_wy_playback')
const queueGuard = slice(state, 'fn play_queue_index(', 'play_queue_index')
const nextTrack = slice(state, 'pub fn next_track(', 'next_track')
const previousTrack = slice(state, 'pub fn previous_track(', 'previous_track')
const togglePlayPause = slice(state, 'pub fn toggle_play_pause(', 'toggle_play_pause')
const stopPlayback = slice(state, 'pub fn stop_playback(', 'stop_playback')
const searchFn = slice(state, 'pub fn search(', 'search')
const stableQq = slice(state, 'fn stable_qq_track_id(', 'stable_qq_track_id')
const stableWy = slice(state, 'fn stable_wy_track_id(', 'stable_wy_track_id')
const invalidateQqSearch = slice(state, 'fn invalidate_qq_search(', 'invalidate_qq_search')
const invalidateWySearch = slice(state, 'fn invalidate_wy_search(', 'invalidate_wy_search')

// ---- window.rs 切片
const pendingQueues = between(
  window,
  'enum QqPlaybackEvent {',
  'static PENDING_AUTHST_RESULTS',
  'pending_playback_queues',
)
const messageConstants = between(
  window,
  'const WM_APP_QQ_PLAYBACK_COMPLETE',
  'const MAX_SEARCH_PASTE_UNITS',
  'playback_message_constants',
)
const startQq = slice(window, 'unsafe fn start_qq_playback(', 'start_qq_playback')
const startWy = slice(window, 'unsafe fn start_wy_playback(', 'start_wy_playback')
const enqueueQq = slice(window, 'unsafe fn enqueue_qq_playback_event(', 'enqueue_qq_playback_event')
const enqueueWy = slice(window, 'unsafe fn enqueue_wy_playback_event(', 'enqueue_wy_playback_event')
const finishQqWindow = slice(window, 'unsafe fn finish_qq_playback(', 'finish_qq_playback_window')
const finishWyWindow = slice(window, 'unsafe fn finish_wy_playback(', 'finish_wy_playback_window')
const wndProc = slice(window, 'unsafe extern "system" fn wnd_proc(', 'wnd_proc')
const handleClick = slice(window, 'unsafe fn handle_click(', 'handle_click')
const paintQq = slice(window, 'unsafe fn paint_qq_search_rows(', 'paint_qq_search_rows')
const paintWy = slice(window, 'unsafe fn paint_wy_search_rows(', 'paint_wy_search_rows')
const paintWindow = slice(window, 'unsafe fn paint_window(', 'paint_window')
const playerBar = between(
  window,
  'let curr_track = app.and_then(',
  // 不能拿整行 DrawTextW 当终点：该行 123 列，rustfmt 一拆行整段切片就变空。
  'to_wide(&artist_or_error).as_ptr()',
  'player_bar',
)

const qqClickBranch = clickBranch(
  handleClick,
  'if app.state.search_source_tab == SearchSourceTab::Qq {',
  'if app.state.search_source_tab == SearchSourceTab::Wy {',
  'begin_qq_playback(row_idx)',
  'qq_click_branch',
)
const wyClickBranch = clickBranch(
  handleClick,
  'if app.state.search_source_tab == SearchSourceTab::Wy {',
  '// Results rows',
  'begin_wy_playback(row_idx)',
  'wy_click_branch',
)
const searchFocusBranch = between(
  handleClick,
  'if app.state.search_source_tab == SearchSourceTab::Kg {',
  'InvalidateRect(hwnd, null(), 0);',
  'search_focus_branch',
)
const tabBranch = between(
  handleClick,
  '} else if (395..=470).contains(&x) {',
  'if app.state.search_source_tab == SearchSourceTab::Kg {',
  'search_tab_branch',
)
const destroyBranch = between(
  wndProc,
  'WM_DESTROY => {',
  'PostQuitMessage(0);',
  'destroy_branch',
)

// 每条切片必须命中一个该函数独有的 needle：非空切片也可能是错函数。
const sliceMarkers = [
  ['app_state', appState, 'qq_search_results: Vec<QqSearchResult>'],
  ['has_remote_track', hasRemote, 'self.current_wy_track.is_some()'],
  ['invalidate_remote_playback_requests', invalidateRemote, 'self.invalidate_wy_playback_request()'],
  ['clear_remote_playback_errors', clearErrors, 'self.wy_playback_error = None'],
  ['begin_qq_playback', beginQq, 'self.qq_search_results.get(index)'],
  ['begin_wy_playback', beginWy, 'self.wy_search_results.get(index)'],
  ['apply_qq_playback_started', applyQq, 'stable_qq_track_id'],
  ['apply_wy_playback_started', applyWy, 'stable_wy_track_id'],
  ['finish_qq_playback', finishQq, 'is_current_qq_playback'],
  ['finish_wy_playback', finishWy, 'is_current_wy_playback'],
  ['play_queue_index', queueGuard, '在线曲目不属于本地播放队列'],
  ['next_track', nextTrack, 'has_remote_track'],
  ['previous_track', previousTrack, 'has_remote_track'],
  ['toggle_play_pause', togglePlayPause, 'remote_ended'],
  ['stop_playback', stopPlayback, 'has_remote_track'],
  ['search', searchFn, 'invalidate_wy_search'],
  ['stable_qq_track_id', stableQq, '"qq".bytes()'],
  ['stable_wy_track_id', stableWy, '"wy".bytes()'],
  ['invalidate_qq_search', invalidateQqSearch, 'invalidate_qq_playback_request'],
  ['invalidate_wy_search', invalidateWySearch, 'invalidate_wy_playback_request'],
  ['pending_playback_queues', pendingQueues, 'PENDING_WY_PLAYBACKS'],
  ['playback_message_constants', messageConstants, 'WM_APP_WY_PLAYBACK_COMPLETE'],
  ['start_qq_playback', startQq, 'resolve_qq_url'],
  ['start_wy_playback', startWy, 'resolve_wy_url'],
  ['enqueue_qq_playback_event', enqueueQq, 'WM_APP_QQ_PLAYBACK_COMPLETE'],
  ['enqueue_wy_playback_event', enqueueWy, 'WM_APP_WY_PLAYBACK_COMPLETE'],
  ['finish_qq_playback_window', finishQqWindow, 'apply_qq_playback_started'],
  ['finish_wy_playback_window', finishWyWindow, 'apply_wy_playback_started'],
  ['wnd_proc', wndProc, 'WM_APP_QQ_PLAYBACK_COMPLETE =>'],
  ['handle_click', handleClick, 'begin_qq_playback(row_idx)'],
  ['paint_qq_search_rows', paintQq, 'qq_search_results'],
  ['paint_wy_search_rows', paintWy, 'wy_search_results'],
  ['paint_window', paintWindow, /paint_wy_search_rows\(\s*mem_dc,/],
  ['player_bar', playerBar, 'wy_playback_error'],
  ['qq_click_branch', qqClickBranch, 'begin_qq_playback(row_idx)'],
  ['wy_click_branch', wyClickBranch, 'begin_wy_playback(row_idx)'],
  ['search_focus_branch', searchFocusBranch, 'TIMER_ID_WY_SEARCH'],
  ['search_tab_branch', tabBranch, 'TIMER_ID_WY_SEARCH'],
  ['destroy_branch', destroyBranch, 'PENDING_WY_PLAYBACKS'],
]
for (const [label, body, marker] of sliceMarkers) {
  if (body.length > 0 && !(marker instanceof RegExp ? marker.test(body) : body.includes(marker))) {
    drift.push('slice marker missing: ' + label + ' does not contain ' + marker)
  }
}

const checks = [
  [
    'QQ and WY results own playback state beside the existing KG and KW fields',
    appState.includes('qq_playback_loading: bool') &&
      appState.includes('qq_playback_error: Option<String>') &&
      appState.includes('current_qq_track: Option<QqSearchResult>') &&
      appState.includes('wy_playback_loading: bool') &&
      appState.includes('wy_playback_error: Option<String>') &&
      appState.includes('current_wy_track: Option<WySearchResult>') &&
      state.includes('qq_playback_cancel: None') &&
      state.includes('wy_playback_cancel: None'),
  ],
  [
    'every remote source is cancelled before a new remote or local track starts',
    invalidateRemote.includes('self.invalidate_kg_playback_request()') &&
      invalidateRemote.includes('self.invalidate_kw_playback_request()') &&
      invalidateRemote.includes('self.invalidate_qq_playback_request()') &&
      invalidateRemote.includes('self.invalidate_wy_playback_request()') &&
      /current_qq_track\.is_some\(\)[\s\S]*current_wy_track\.is_some\(\)/.test(
        hasRemote,
      ),
  ],
  [
    'starting a QQ or WY playback drops the previous remote track and the local queue',
    beginQq.includes('self.queue.clear()') &&
      beginQq.includes('self.player_session.stop()') &&
      beginQq.includes('had_qq_track') &&
      beginQq.includes('had_wy_track') &&
      beginWy.includes('self.queue.clear()') &&
      beginWy.includes('self.player_session.stop()') &&
      beginWy.includes('had_qq_track') &&
      beginWy.includes('had_wy_track') &&
      beginQq.includes('clear_remote_playback_errors()') &&
      beginWy.includes('clear_remote_playback_errors()'),
  ],
  [
    'QQ playback requires a mid-shaped id and WY playback requires a numeric id',
    beginQq.includes('byte.is_ascii_alphanumeric()') &&
      beginQq.includes('QQ 音乐曲目缺少有效的播放标识') &&
      beginQq.includes('该 QQ 音乐曲目没有可用的播放音质') &&
      beginWy.includes('byte.is_ascii_digit()') &&
      beginWy.includes('网易云曲目缺少有效的数字 ID') &&
      beginWy.includes('该网易云曲目没有可用的播放音质'),
  ],
  [
    'QQ and WY streams replace every other remote track and own the sink id namespace',
    applyQq.includes('NativeAudioSink::new(') &&
      applyQq.includes('backend.play()') &&
      applyQq.includes('self.current_qq_track = Some(track.clone())') &&
      applyQq.includes('self.current_kg_track = None') &&
      applyQq.includes('self.current_wy_track = None') &&
      applyQq.includes('self.queue.clear()') &&
      applyQq.includes('format!("qq-{}", track.media_mid)') &&
      applyQq.includes('format!("qq:{}", track.id)') &&
      applyWy.includes('self.current_wy_track = Some(track.clone())') &&
      applyWy.includes('self.current_kg_track = None') &&
      applyWy.includes('self.current_qq_track = None') &&
      applyWy.includes('format!("wy-{}", track.id)') &&
      applyWy.includes('format!("wy:{}", track.id)'),
  ],
  [
    'a failed QQ or WY stream stops the sink and surfaces a Chinese error',
    finishQq.includes('is_current_qq_playback(generation, result_id)') &&
      finishQq.includes('self.qq_playback_error = Some(error.clone())') &&
      finishQq.includes('self.playback_error = Some(error)') &&
      finishWy.includes('is_current_wy_playback(generation, result_id)') &&
      finishWy.includes('self.wy_playback_error = Some(error.clone())') &&
      finishWy.includes('self.playback_error = Some(error)'),
  ],
  [
    'remote tracks are excluded from every local queue navigation path',
    queueGuard.includes('if self.has_remote_track() {') &&
      queueGuard.includes('在线曲目不属于本地播放队列') &&
      nextTrack.includes('if self.has_remote_track() {') &&
      previousTrack.includes('if self.has_remote_track() {') &&
      togglePlayPause.includes('let remote_ended =') &&
      togglePlayPause.includes('self.has_remote_track()') &&
      stopPlayback.includes('has_remote_track'),
  ],
  [
    'searching cancels an in-flight QQ or WY resolve but leaves a started stream alone',
    searchFn.includes('self.invalidate_qq_search();') &&
      searchFn.includes('self.invalidate_wy_search();') &&
      invalidateQqSearch.includes('if self.qq_playback_loading {') &&
      invalidateQqSearch.includes('self.invalidate_qq_playback_request();') &&
      invalidateWySearch.includes('if self.wy_playback_loading {') &&
      invalidateWySearch.includes('self.invalidate_wy_playback_request();'),
  ],
  [
    'QQ and WY track ids live in their own hash domains so they cannot collide with KuWo',
    stableQq.includes('"qq".bytes()') &&
      stableWy.includes('"wy".bytes()') &&
      !stableQq.includes('stable_kw_track_id') &&
      !stableWy.includes('stable_kw_track_id') &&
      stableQq.includes('(value & i64::MAX as u64).max(1) as i64') &&
      stableWy.includes('(value & i64::MAX as u64).max(1) as i64'),
  ],
  [
    'the window owns dedicated playback event queues and completion messages',
    pendingQueues.includes('enum QqPlaybackEvent') &&
      pendingQueues.includes('enum WyPlaybackEvent') &&
      pendingQueues.includes('PENDING_QQ_PLAYBACKS') &&
      pendingQueues.includes('PENDING_WY_PLAYBACKS') &&
      messageConstants.includes('const WM_APP_QQ_PLAYBACK_COMPLETE: u32 = 0x8009;') &&
      messageConstants.includes('const WM_APP_WY_PLAYBACK_COMPLETE: u32 = 0x800A;'),
  ],
  [
    'QQ and WY playback workers resolve URLs and stream off the UI thread',
    startQq.includes('thread::Builder::new()') &&
      startQq.includes('crate::remote_audio::resolve_qq_url(') &&
      startQq.includes('crate::remote_audio::stream_audio(') &&
      startQq.includes('QqPlaybackEvent::Started') &&
      startQq.includes('QqPlaybackEvent::Finished') &&
      startQq.includes('qq-remote-playback') &&
      startWy.includes('thread::Builder::new()') &&
      startWy.includes('crate::remote_audio::resolve_wy_url(') &&
      startWy.includes('crate::remote_audio::stream_audio(') &&
      startWy.includes('WyPlaybackEvent::Started') &&
      startWy.includes('WyPlaybackEvent::Finished') &&
      startWy.includes('wy-remote-playback'),
  ],
  [
    'a QQ or WY completion is delivered back through its own window message',
    enqueueQq.includes('PostMessageW(') &&
      enqueueQq.includes('WM_APP_QQ_PLAYBACK_COMPLETE') &&
      enqueueQq.includes('pending.remove(index)') &&
      enqueueWy.includes('PostMessageW(') &&
      enqueueWy.includes('WM_APP_WY_PLAYBACK_COMPLETE') &&
      enqueueWy.includes('pending.remove(index)') &&
      wndProc.includes('WM_APP_QQ_PLAYBACK_COMPLETE =>') &&
      wndProc.includes('WM_APP_WY_PLAYBACK_COMPLETE =>') &&
      finishQqWindow.includes('apply_qq_playback_started(') &&
      finishQqWindow.includes('finish_qq_playback(') &&
      finishWyWindow.includes('apply_wy_playback_started(') &&
      finishWyWindow.includes('finish_wy_playback('),
  ],
  [
    'QQ result rows enter remote playback instead of the local queue fallback',
    qqClickBranch.includes('begin_qq_playback(row_idx)') &&
      qqClickBranch.includes('start_qq_playback(') &&
      qqClickBranch.includes('finish_qq_playback(') &&
      !qqClickBranch.includes('play_queue_at(') &&
      /return;\s*\}$/.test(qqClickBranch.trim()) &&
      !/qq_search_results[\s\S]{0,260}play_queue_at/.test(window),
  ],
  [
    'WY result rows enter remote playback instead of the local queue fallback',
    wyClickBranch.includes('begin_wy_playback(row_idx)') &&
      wyClickBranch.includes('start_wy_playback(') &&
      wyClickBranch.includes('finish_wy_playback(') &&
      !wyClickBranch.includes('play_queue_at(') &&
      /return;\s*\}$/.test(wyClickBranch.trim()) &&
      !/wy_search_results[\s\S]{0,260}play_queue_at/.test(window),
  ],
  [
    'focusing the search box and switching tabs schedule the QQ and WY search timers',
    searchFocusBranch.includes('TIMER_ID_QQ_SEARCH') &&
      searchFocusBranch.includes('TIMER_ID_WY_SEARCH') &&
      /SearchSourceTab::Qq \{\s*KillTimer\(hwnd, TIMER_ID_QQ_SEARCH\);\s*SetTimer\(hwnd, TIMER_ID_QQ_SEARCH, 50, None\);/.test(
        searchFocusBranch,
      ) &&
      /SearchSourceTab::Wy \{\s*KillTimer\(hwnd, TIMER_ID_WY_SEARCH\);\s*SetTimer\(hwnd, TIMER_ID_WY_SEARCH, 50, None\);/.test(
        searchFocusBranch,
      ) &&
      /SearchSourceTab::Qq\);[\s\S]{0,420}SetTimer\(hwnd, TIMER_ID_QQ_SEARCH, 50, None\);/.test(
        tabBranch,
      ) &&
      /SearchSourceTab::Wy\);[\s\S]{0,420}SetTimer\(hwnd, TIMER_ID_WY_SEARCH, 50, None\);/.test(
        tabBranch,
      ),
  ],
  [
    'the window teardown kills every QQ and WY timer and drains their pending queues',
    destroyBranch.includes('KillTimer(hwnd, TIMER_ID_QQ_SEARCH);') &&
      destroyBranch.includes('KillTimer(hwnd, TIMER_ID_WY_SEARCH);') &&
      destroyBranch.includes('PENDING_QQ_SEARCHES') &&
      destroyBranch.includes('PENDING_WY_SEARCHES') &&
      destroyBranch.includes('PENDING_QQ_PLAYBACKS') &&
      destroyBranch.includes('PENDING_WY_PLAYBACKS'),
  ],
  [
    'QQ and WY tabs show resolve progress and errors where KG and KW already do',
    /qq_playback_loading \{[\s\S]{0,160}正在获取播放地址/.test(paintQq) &&
      paintQq.includes('app.state.qq_playback_error.as_deref()') &&
      paintQq.includes('rgb(255, 100, 92)') &&
      /wy_playback_loading \{[\s\S]{0,160}正在获取播放地址/.test(paintWy) &&
      paintWy.includes('app.state.wy_playback_error.as_deref()') &&
      paintWy.includes('rgb(255, 100, 92)'),
  ],
  [
    'the player bar surfaces QQ and WY resolve progress and errors',
    playerBar.includes('app.state.qq_playback_error.as_deref()') &&
      playerBar.includes('app.state.wy_playback_error.as_deref()') &&
      playerBar.includes('正在解析 QQ 音乐音频') &&
      playerBar.includes('正在解析网易云音频'),
  ],
  [
    'the providers keep their own client surface wired into the window',
    /pub mod provider_qq;/.test(lib) &&
      /pub mod provider_wy;/.test(lib) &&
      qqProvider.includes('pub fn search_qq(') &&
      wyProvider.includes('pub fn search_wy(') &&
      remote.includes('pub fn resolve_qq_url(') &&
      remote.includes('pub fn resolve_wy_url(') &&
      // state.rs 的 #[cfg(test)] 在文件末尾，切成两段分别检查；window.rs 没有该标记，必须整份检查。
      !state.split('#[cfg(test)]')[0].includes('unwrap()') &&
      !window.includes('unwrap()'),
  ],
]

let pass = 0
let fail = 0

function check(name, condition) {
  if (condition) {
    pass += 1
    console.log('  ok   ' + name)
  } else {
    fail += 1
    console.log('  FAIL ' + name)
  }
}

for (const [name, condition] of checks) check(name, condition)
for (const message of drift) {
  fail += 1
  console.log('  FAIL ' + message)
}

if (process.env.M90_UI_NEGATIVE_CONTROL_CHILD === '1') {
  console.log('M90 Rust QQ/WY UI playback: ' + pass + ' passed, ' + fail + ' failed')
  process.exit(fail === 0 ? 0 : 1)
}

const sources = {
  'state.rs': state,
  'window.rs': window,
  'remote_audio.rs': remote,
  'provider_qq.rs': qqProvider,
  'provider_wy.rs': wyProvider,
  'lib.rs': lib,
}

function runNegativeControl(label, mutations, expectedFailure) {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'm90-ui-playback-nc-'))
  try {
    const fixtureApp = path.join(tempRoot, 'crates/aurora-app/src')
    fs.mkdirSync(fixtureApp, { recursive: true })
    const contents = { ...sources }
    for (const [name, mutate] of Object.entries(mutations)) {
      const mutated = mutate(contents[name])
      assert.notEqual(mutated, contents[name], 'negative control must change ' + name + ': ' + label)
      contents[name] = mutated
    }
    for (const [name, text] of Object.entries(contents)) {
      fs.writeFileSync(path.join(fixtureApp, name), text)
    }
    const child = spawnSync(
      process.execPath,
      [path.resolve('scripts/m90-rust-qq-wy-ui-playback-tests.mjs')],
      {
        cwd: root,
        encoding: 'utf8',
        env: {
          ...process.env,
          M90_UI_FIXTURE_ROOT: tempRoot,
          M90_UI_NEGATIVE_CONTROL_CHILD: '1',
        },
      },
    )
    assert.equal(child.status, 1, 'negative control must fail the guard: ' + label)
    assert.match(child.stdout, expectedFailure)
    console.log('  ok   negative control rejects ' + label)
    pass += 1
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true })
  }
}

runNegativeControl(
  'QQ rows falling back into the local queue',
  {
    'window.rs': (source) =>
      source.replace(
        'app.state.begin_qq_playback(row_idx)',
        'app.state.begin_qq_playback_v2(row_idx)',
      ),
  },
  /FAIL anchor drift: qq_click_branch|FAIL QQ result rows enter remote playback/,
)

runNegativeControl(
  'a QQ playback completion applied through the WY state',
  {
    'window.rs': (source) =>
      source.replace(
        'app.state.apply_qq_playback_started(generation, &result_id, audio);',
        'app.state.apply_wy_playback_started(generation, &result_id, audio);',
      ),
  },
  /FAIL a QQ or WY completion is delivered/,
)

runNegativeControl(
  'a WY worker that resolves through the QQ signer',
  {
    'window.rs': (source) =>
      source.replace(
        'crate::remote_audio::resolve_wy_url(',
        'crate::remote_audio::resolve_qq_url(',
      ),
  },
  /FAIL slice marker missing: start_wy_playback|FAIL QQ and WY playback workers resolve URLs/,
)

runNegativeControl(
  'a remote guard that only knows the older two sources',
  { 'state.rs': (source) => source.replace('self.current_wy_track.is_some()', 'false') },
  /FAIL slice marker missing: has_remote_track|FAIL every remote source is cancelled/,
)

runNegativeControl(
  'a QQ tab that never schedules its own first search',
  {
    'window.rs': (source) =>
      source.replace(
        'SetTimer(hwnd, TIMER_ID_QQ_SEARCH, 50, None);',
        'SetTimer(hwnd, TIMER_ID_KG_SEARCH, 50, None);',
      ),
  },
  /FAIL focusing the search box and switching tabs/,
)

runNegativeControl(
  'a renamed QQ playback worker (anchor drift)',
  {
    'window.rs': (source) =>
      source.replace('unsafe fn start_qq_playback(', 'unsafe fn start_qq_playback_v2('),
  },
  /FAIL anchor drift: start_qq_playback <- unsafe fn start_qq_playback\(/,
)

console.log('M90 Rust QQ/WY UI playback: ' + pass + ' passed, ' + fail + ' failed')
process.exit(fail === 0 ? 0 : 1)
