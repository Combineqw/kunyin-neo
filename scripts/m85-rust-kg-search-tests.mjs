import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const root = process.env.M85_FIXTURE_ROOT ? path.resolve(process.env.M85_FIXTURE_ROOT) : process.cwd()
const appRoot = path.join(root, 'crates/aurora-app/src')
const provider = fs.readFileSync(path.join(appRoot, 'provider_search.rs'), 'utf8')
const lib = fs.readFileSync(path.join(appRoot, 'lib.rs'), 'utf8')
const state = fs.readFileSync(path.join(appRoot, 'state.rs'), 'utf8')
const window = fs.readFileSync(path.join(appRoot, 'window.rs'), 'utf8')

// 单函数切片：终点是"下一个任意签名的 fn"，不依赖下一个函数的具名标记，
// 因此新增/重命名管线函数不会把相邻函数的代码带进切片。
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

const kgEndpoint = between(provider, 'const KG_SEARCH_ENDPOINT', 'const KW_SEARCH_ENDPOINT', 'kg_endpoint')
const kgClient = slice(provider, 'pub fn search_kg(', 'kg_client')
const kgAgent = slice(provider, 'fn search_kg_with_agent(', 'kg_agent')
const kgUrl = slice(provider, 'fn kg_search_url(', 'kg_url')
const kgParser = slice(provider, 'fn parse_kg_search_response(', 'kg_parser')
const kgResult = between(provider, 'pub struct KgSearchResult {', 'pub struct KwSearchResult {', 'kg_result')
const kgResponse = between(provider, 'pub struct KgSearchResponse {', 'pub fn search_kg(', 'kg_response')

const appState = between(state, 'pub struct AppState {', 'impl Default for AppState {', 'app_state')
const beginKgSearch = slice(state, 'pub fn begin_kg_search(', 'begin_kg_search')
const applyKgSearch = slice(state, 'pub fn apply_kg_search_result(', 'apply_kg_search_result')

const startKgSearch = slice(window, 'unsafe fn start_kg_search(', 'start_kg_search')
const finishKgSearch = slice(window, 'unsafe fn finish_kg_search(', 'finish_kg_search')
const kgPaint = slice(window, 'unsafe fn paint_kg_search_rows(', 'paint_kg_search_rows')
const paintWindow = slice(window, 'unsafe fn paint_window(', 'paint_window')
const wndProc = slice(window, 'unsafe extern "system" fn wnd_proc(', 'wnd_proc')
const handleClick = slice(window, 'unsafe fn handle_click(', 'handle_click')

// 点击分支：Kg 在 handle_click 里出现两次（tab 切换与结果行），
// 所以锚点必须带结果区独有的 x >= 230 守卫，否则会切到 tab 分支。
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

const kgClickBranch = clickBranch(
  handleClick,
  'if app.state.search_source_tab == SearchSourceTab::Kg {',
  'if app.state.search_source_tab == SearchSourceTab::Kw {',
  'begin_kg_playback(row_idx)',
  'kg_click_branch',
)
const kwClickBranch = clickBranch(
  handleClick,
  'if app.state.search_source_tab == SearchSourceTab::Kw {',
  // 终点必须收在 QQ 分支之前：'// Results rows' 在 QQ/WY 分支之后 23816 字符处，
  // 会让 KW 切片同时含进 QQ 与 WY 两段（各带一个 return; 与 begin_*_playback）。
  'if app.state.search_source_tab == SearchSourceTab::Qq {',
  'begin_kw_playback(row_idx)',
  'kw_click_branch',
)

// 每条切片必须命中一个该函数独有的 needle：非空切片也可能是错函数。
const sliceMarkers = [
  ['kg_endpoint', kgEndpoint, 'songsearch.kugou.com/song_search_v2'],
  ['kg_client', kgClient, 'search_kg_with_agent(&agent'],
  ['kg_agent', kgAgent, 'read_bounded_text(response.into_reader())'],
  ['kg_url', kgUrl, '.append_pair("keyword", keyword)'],
  ['kg_parser', kgParser, 'aurora_core::provider::parse_kg_track'],
  ['kg_result', kgResult, 'pub hash: String'],
  ['kg_response', kgResponse, 'pub results: Vec<KgSearchResult>'],
  ['app_state', appState, 'kg_search_results: Vec<KgSearchResult>'],
  ['begin_kg_search', beginKgSearch, 'self.kg_search_status = KgSearchStatus::Loading'],
  ['apply_kg_search_result', applyKgSearch, 'generation != self.kg_search_generation'],
  ['start_kg_search', startKgSearch, 'search_kg('],
  ['finish_kg_search', finishKgSearch, 'apply_kg_search_result('],
  ['paint_kg_search_rows', kgPaint, 'app.state.kg_search_results'],
  ['paint_window', paintWindow, /paint_kg_search_rows\(\s*mem_dc,/],
  ['wnd_proc', wndProc, 'WM_APP_KG_SEARCH_COMPLETE =>'],
  ['kg_click_branch', kgClickBranch, 'begin_kg_playback(row_idx)'],
  ['kw_click_branch', kwClickBranch, 'begin_kw_playback(row_idx)'],
  ['handle_click', handleClick, 'begin_kg_playback(row_idx)'],
]
for (const [label, body, marker] of sliceMarkers) {
  if (body.length > 0 && !(marker instanceof RegExp ? marker.test(body) : body.includes(marker))) {
    drift.push(`slice marker missing: ${label} does not contain ${marker}`)
  }
}

const checks = [
  [
    'KG client is exported from the native app and uses the shared provider parser',
    /pub mod provider_search;/.test(lib) &&
      kgEndpoint.includes('songsearch.kugou.com/song_search_v2') &&
      kgClient.includes('.timeout_connect(Duration::from_secs(5))') &&
      kgClient.includes('.timeout_read(Duration::from_secs(15))') &&
      kgClient.includes('search_kg_with_agent(&agent') &&
      kgUrl.includes('.append_pair("keyword", keyword)') &&
      kgParser.includes('aurora_core::provider::parse_kg_track'),
  ],
  [
    'KG search results have a provider-owned type with no simulated local-file track shape',
    kgResult.includes('pub hash: String') &&
      kgResult.includes('pub quality_ids: Vec<String>') &&
      kgResponse.includes('pub results: Vec<KgSearchResult>') &&
      // 负向断言：KG 数据层整文件都不得出现本地文件轨形状。
      !/AppTrack|file_path/.test(provider),
  ],
  [
    'AppState keeps KG results separate and tracks each request generation',
    appState.includes('kg_search_results: Vec<KgSearchResult>') &&
      appState.includes('kg_search_generation: u64') &&
      beginKgSearch.includes('kg_search_generation') &&
      beginKgSearch.includes('kg_search_results.clear()'),
  ],
  [
    'late KG responses are rejected by request generation and query',
    applyKgSearch.includes('generation != self.kg_search_generation') &&
      /query\s*!=\s*self\.search_query\.trim\(\)/.test(applyKgSearch),
  ],
  [
    'KG HTTP work runs off the window thread and returns through a completion message',
    startKgSearch.includes('search_kg(') &&
      startKgSearch.includes('thread::Builder') &&
      startKgSearch.includes('.spawn(move ||') &&
      startKgSearch.includes('WM_APP_KG_SEARCH_COMPLETE') &&
      finishKgSearch.includes('apply_kg_search_result('),
  ],
  [
    'KG results render through a dedicated view with request status',
    wndProc.includes('WM_APP_KG_SEARCH_COMPLETE =>') &&
      kgPaint.includes('app.state.kg_search_results') &&
      beginKgSearch.includes('KgSearchStatus::Loading') &&
      applyKgSearch.includes('KgSearchStatus::Error') &&
      /paint_kg_search_rows\(\s*mem_dc,/.test(paintWindow),
  ],
  [
    'KG row clicks cannot reach the AppTrack simulated-playback queue',
    kgClickBranch.includes('begin_kg_playback(') &&
      kgClickBranch.includes('start_kg_playback(') &&
      kgClickBranch.includes('finish_kg_playback(') &&
      /return;/.test(kgClickBranch) &&
      !kgClickBranch.includes('play_queue_at(') &&
      // 负向断言：整文件层面 KG 结果也不得流进本地队列播放路径。
      !/kg_search_results[\s\S]{0,240}play_queue_at/.test(window),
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

if (process.env.M85_NEGATIVE_CONTROL_CHILD === '1') {
  console.log(`M85 Rust KG search: ${pass} passed, ${fail} failed`)
  process.exit(fail === 0 ? 0 : 1)
}

const sources = {
  'provider_search.rs': provider,
  'lib.rs': lib,
  'state.rs': state,
  'window.rs': window,
}

function runNegativeControl(label, mutations, expectedFailure) {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'm85-kg-search-nc-'))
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
      fs.writeFileSync(path.join(fixtureApp, name), text)
    }

    const child = spawnSync(process.execPath, [path.resolve('scripts/m85-rust-kg-search-tests.mjs')], {
      cwd: root,
      encoding: 'utf8',
      env: {
        ...process.env,
        M85_FIXTURE_ROOT: tempRoot,
        M85_NEGATIVE_CONTROL_CHILD: '1',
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
  'KG results stored as AppTrack',
  {
    'state.rs': (source) =>
      source.replace(/kg_search_results(\s*:\s*)Vec<KgSearchResult>/, 'kg_search_results$1Vec<AppTrack>'),
  },
  /FAIL AppState keeps KG results separate/,
)

runNegativeControl(
  'a KG client wired to the KuWo search worker',
  {
    'provider_search.rs': (source) => source.replace('search_kg_with_agent(&agent', 'search_kw_with_agent(&agent'),
  },
  /FAIL KG client is exported from the native app/,
)

runNegativeControl(
  'a renamed KG search entry point (anchor drift)',
  {
    'state.rs': (source) => source.replace('pub fn begin_kg_search(', 'pub fn begin_kg_search_v2('),
  },
  /FAIL anchor drift: begin_kg_search <- pub fn begin_kg_search\(/,
)

console.log(`M85 Rust KG search: ${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
