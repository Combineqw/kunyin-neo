import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const root = process.env.M88_FIXTURE_ROOT ? path.resolve(process.env.M88_FIXTURE_ROOT) : process.cwd()
const appRoot = path.join(root, 'crates/aurora-app/src')
const provider = fs.readFileSync(path.join(appRoot, 'provider_search.rs'), 'utf8')
const lib = fs.readFileSync(path.join(appRoot, 'lib.rs'), 'utf8')
const state = fs.readFileSync(path.join(appRoot, 'state.rs'), 'utf8')
const window = fs.readFileSync(path.join(appRoot, 'window.rs'), 'utf8')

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

const kwResult = between(provider, 'pub struct KwSearchResult {', 'pub struct KwSearchResponse {', 'kw_result')
const kwSearch = slice(provider, 'pub fn search_kw(', 'search_kw')
const kwAgent = slice(provider, 'fn search_kw_with_agent(', 'search_kw_with_agent')
const kwUrl = slice(provider, 'fn kw_search_url(', 'kw_search_url')
const kwParser = slice(provider, 'fn parse_kw_search_response(', 'parse_kw_search_response')
const readBounded = slice(provider, 'fn read_bounded_text_for(', 'read_bounded_text_for')
const providerConstants = between(
  provider,
  'const KG_SEARCH_ENDPOINT',
  '#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]',
  'provider_constants',
)
const kwResponse = between(provider, 'pub struct KwSearchResponse {', 'pub fn search_kg(', 'kw_response')

const appState = between(state, 'pub struct AppState {', 'impl Default for AppState {', 'app_state')
const invalidateSearch = slice(state, 'fn invalidate_kw_search(', 'invalidate_kw_search')
const beginSearch = slice(state, 'pub fn begin_kw_search(', 'begin_kw_search')
const applySearch = slice(state, 'pub fn apply_kw_search_result(', 'apply_kw_search_result')

const searchWorker = slice(window, 'unsafe fn start_kw_search(', 'start_kw_search')
const finishSearch = slice(window, 'unsafe fn finish_kw_search(', 'finish_kw_search')
const kwPaint = slice(window, 'unsafe fn paint_kw_search_rows(', 'paint_kw_search_rows')
const paintWindow = slice(window, 'unsafe fn paint_window(', 'paint_window')
const wndProc = slice(window, 'unsafe extern "system" fn wnd_proc(', 'wnd_proc')
const handleClick = slice(window, 'unsafe fn handle_click(', 'handle_click')

const kwPlaybackBranch = clickBranch(
  handleClick,
  'if app.state.search_source_tab == SearchSourceTab::Kw {',
  'if app.state.search_source_tab == SearchSourceTab::Qq {',
  'begin_kw_playback(row_idx)',
  'kw_click_branch',
)
const kwPlaybackStart = handleClick.indexOf('begin_kw_playback(row_idx)')
const localQueueFallback = handleClick.indexOf('app.state.play_queue_at(songs, row_idx)', kwPlaybackStart)

// 每条切片必须命中一个该函数独有的 needle：非空切片也可能是错函数。
const sliceMarkers = [
  ['kw_result', kwResult, 'pub id: String'],
  ['search_kw', kwSearch, 'search_kw_with_agent(&agent'],
  ['search_kw_with_agent', kwAgent, 'build_network_headers("kw"'],
  ['kw_search_url', kwUrl, '.append_pair("uid", KW_UID)'],
  ['parse_kw_search_response', kwParser, 'aurora_core::provider::parse_kw_track'],
  ['read_bounded_text_for', readBounded, 'bytes.len() > MAX_RESPONSE_BYTES'],
  ['provider_constants', providerConstants, 'const KW_VERSION: &str = "kwplayer_ar_9.2.2.1";'],
  ['kw_response', kwResponse, 'pub has_next: bool'],
  ['app_state', appState, 'kw_search_results: Vec<KwSearchResult>'],
  ['invalidate_kw_search', invalidateSearch, 'kw_search_results.clear()'],
  ['begin_kw_search', beginSearch, 'self.kw_search_status = KwSearchStatus::Loading'],
  ['apply_kw_search_result', applySearch, 'generation != self.kw_search_generation'],
  ['start_kw_search', searchWorker, 'search_kw('],
  ['finish_kw_search', finishSearch, 'apply_kw_search_result('],
  ['paint_kw_search_rows', kwPaint, 'kw_search_results'],
  ['paint_window', paintWindow, /paint_kw_search_rows\(\s*mem_dc,/],
  ['wnd_proc', wndProc, 'WM_APP_KW_SEARCH_COMPLETE =>'],
  ['kw_click_branch', kwPlaybackBranch, 'begin_kw_playback(row_idx)'],
  ['handle_click', handleClick, 'begin_kw_playback(row_idx)'],
]
for (const [label, body, marker] of sliceMarkers) {
  if (body.length > 0 && !(marker instanceof RegExp ? marker.test(body) : body.includes(marker))) {
    drift.push(`slice marker missing: ${label} does not contain ${marker}`)
  }
}

const checks = [
  [
    'KW search client matches the KuWo contract and uses bounded timed HTTP with native parsing',
    /pub mod provider_search;/.test(lib) &&
      between(provider, 'const KW_SEARCH_ENDPOINT', 'const MAX_PAGE_SIZE', 'kw_endpoint').includes('search.kuwo.cn/r.s') &&
      providerConstants.includes('const KW_UID: &str = "794762570";') &&
      providerConstants.includes('const KW_VERSION: &str = "kwplayer_ar_9.2.2.1";') &&
      kwSearch.includes('.timeout_connect(Duration::from_secs(5))') &&
      kwSearch.includes('.timeout_read(Duration::from_secs(15))') &&
      kwSearch.includes('search_kw_with_agent(&agent') &&
      kwAgent.includes('build_network_headers("kw"') &&
      kwAgent.includes('read_bounded_text_for(response.into_reader(), "酷我")') &&
      kwAgent.includes('parse_kw_search_response(') &&
      readBounded.includes('.take((MAX_RESPONSE_BYTES + 1) as u64)') &&
      readBounded.includes('bytes.len() > MAX_RESPONSE_BYTES') &&
      kwUrl.includes('.append_pair("client", "kt")') &&
      kwUrl.includes('.append_pair("all", keyword)') &&
      kwUrl.includes('.append_pair("pn", &page.to_string())') &&
      kwUrl.includes('.append_pair("uid", KW_UID)') &&
      kwUrl.includes('.append_pair("ver", KW_VERSION)'),
  ],
  [
    'KuWo response handles pagination, malformed rows, and risk-control emptiness explicitly',
    kwParser.includes('filter_map(aurora_core::provider::parse_kw_track)') &&
      kwParser.includes('total > 0 && shown == 0') &&
      kwParser.includes('暂不可用') &&
      kwParser.includes('abslist') &&
      kwParser.includes('has_next'),
  ],
  [
    'KW results remain provider-owned metadata rather than simulated AppTrack files',
    kwResult.includes('pub id: String') &&
      kwResult.includes('pub quality_ids: Vec<String>') &&
      kwResponse.includes('pub has_next: bool') &&
      // 负向断言：KW 数据层整文件都不得出现本地文件轨形状。
      !/AppTrack|file_path/.test(provider),
  ],
  [
    'AppState owns independent KW results and rejects stale generation, query, or tab responses',
    appState.includes('kw_search_results: Vec<KwSearchResult>') &&
      appState.includes('kw_search_generation: u64') &&
      appState.includes('kw_search_status: KwSearchStatus') &&
      beginSearch.includes('kw_search_generation') &&
      beginSearch.includes('invalidate_kw_search()') &&
      invalidateSearch.includes('kw_search_generation') &&
      invalidateSearch.includes('kw_search_results.clear()') &&
      applySearch.includes('generation != self.kw_search_generation') &&
      /query\s*!=\s*self\.search_query\.trim\(\)/.test(applySearch) &&
      applySearch.includes('SearchSourceTab::Kw'),
  ],
  [
    'KuWo HTTP work runs off the UI thread and applies a dedicated completion event',
    searchWorker.includes('search_kw(') &&
      searchWorker.includes('thread::Builder') &&
      searchWorker.includes('.spawn(move ||') &&
      searchWorker.includes('WM_APP_KW_SEARCH_COMPLETE') &&
      wndProc.includes('WM_APP_KW_SEARCH_COMPLETE =>') &&
      finishSearch.includes('apply_kw_search_result('),
  ],
  [
    'KW tab has a dedicated result painter and loading, empty, and error states',
    wndProc.includes('WM_APP_KW_SEARCH_COMPLETE =>') &&
      kwPaint.includes('kw_search_results') &&
      beginSearch.includes('KwSearchStatus::Loading') &&
      applySearch.includes('KwSearchStatus::Error') &&
      /paint_kw_search_rows\(\s*mem_dc,/.test(paintWindow) &&
      paintWindow.includes('SearchSourceTab::Kw'),
  ],
  [
    'KuWo result rows enter remote playback and return before the local queue fallback',
    kwPlaybackStart >= 0 &&
      localQueueFallback > kwPlaybackStart &&
      kwPlaybackBranch.includes('begin_kw_playback(row_idx)') &&
      kwPlaybackBranch.includes('start_kw_playback(') &&
      kwPlaybackBranch.includes('finish_kw_playback(') &&
      /return;\s*\}$/.test(kwPlaybackBranch.trim()) &&
      !kwPlaybackBranch.includes('play_queue_at('),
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

if (process.env.M88_NEGATIVE_CONTROL_CHILD === '1') {
  console.log(`M88 Rust KW search: ${pass} passed, ${fail} failed`)
  process.exit(fail === 0 ? 0 : 1)
}

const negativeControls = [
  {
    name: 'a KW worker without the network search call',
    file: 'window.rs',
    mutate: (source) => source.replace('crate::provider_search::search_kw(', 'crate::provider_search::skip_kw_search('),
    expectedFailure: /FAIL KuWo HTTP work runs off the UI thread/,
  },
  {
    name: 'KuWo rows without their remote playback branch',
    file: 'window.rs',
    mutate: (source) => source.replace(kwPlaybackBranch, ''),
    expectedFailure: /FAIL KuWo result rows enter remote playback and return before the local queue fallback/,
  },
  {
    name: 'a renamed KW search entry point (anchor drift)',
    file: 'state.rs',
    mutate: (source) => source.replace('pub fn begin_kw_search(', 'pub fn begin_kw_search_v2('),
    expectedFailure: /FAIL anchor drift: begin_kw_search <- pub fn begin_kw_search\(/,
  },
]

for (const control of negativeControls) {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'm88-kw-search-nc-'))
  try {
    const fixtureApp = path.join(tempRoot, 'crates/aurora-app/src')
    fs.mkdirSync(fixtureApp, { recursive: true })
    const contents = {
      'provider_search.rs': provider,
      'lib.rs': lib,
      'state.rs': state,
      'window.rs': window,
    }
    const mutated = control.mutate(contents[control.file])
    assert.notEqual(mutated, contents[control.file], `negative control must change ${control.file}: ${control.name}`)
    contents[control.file] = mutated
    for (const [name, text] of Object.entries(contents)) {
      fs.writeFileSync(path.join(fixtureApp, name), text)
    }

    const child = spawnSync(process.execPath, [path.resolve('scripts/m88-rust-kw-search-tests.mjs')], {
      cwd: root,
      encoding: 'utf8',
      env: {
        ...process.env,
        M88_FIXTURE_ROOT: tempRoot,
        M88_NEGATIVE_CONTROL_CHILD: '1',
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

console.log(`M88 Rust KW search: ${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
