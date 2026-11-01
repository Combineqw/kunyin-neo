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

function between(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker)
  const end = source.indexOf(endMarker, start + startMarker.length)
  return start >= 0 && end > start ? source.slice(start, end) : ''
}

const kwResult = between(provider, 'pub struct KwSearchResult {', 'pub struct KwSearchResponse {')
const kwSearch = between(provider, 'pub fn search_kw(', 'fn search_kg_with_agent(')
const kwUrl = between(provider, 'fn kw_search_url(', 'fn parse_kg_search_response(')
const kwParser = between(provider, 'fn parse_kw_search_response(', 'fn total_count(')
const invalidateSearch = between(state, 'fn invalidate_kw_search(', 'pub fn begin_kw_search(')
const beginSearch = between(state, 'pub fn begin_kw_search(', 'pub fn apply_kw_search_result(')
const applySearch = between(state, 'pub fn apply_kw_search_result(', '\n    pub fn ')
const searchWorker = between(window, 'unsafe fn start_kw_search(', 'unsafe fn finish_kw_search(')
const finishSearch = between(window, 'unsafe fn finish_kw_search(', 'unsafe fn start_kg_playback(')
const kwPaint = between(window, 'unsafe fn paint_kw_search_rows(', 'unsafe fn paint_window(')
const searchClick = between(window, 'AppRoute::Search => {', 'AppRoute::Library => {')
const kwPlaybackMarker = 'if app.state.search_source_tab == SearchSourceTab::Kw {'
const kwPlaybackStart = searchClick.indexOf(kwPlaybackMarker)
const kwPlaybackBranch = between(searchClick, kwPlaybackMarker, '// Results rows')
const localQueueFallback = searchClick.indexOf('app.state.play_queue_at(songs, row_idx)', kwPlaybackStart)

const checks = [
  [
    'KW search client matches the KuWo contract and uses bounded timed HTTP with native parsing',
    /pub mod provider_search;/.test(lib) &&
      provider.includes('pub fn search_kw(') &&
      provider.includes('search.kuwo.cn/r.s') &&
      provider.includes('aurora_core::provider::parse_kw_track') &&
      provider.includes('build_network_headers("kw"') &&
      kwSearch.includes('.timeout_connect(Duration::from_secs(5))') &&
      kwSearch.includes('.timeout_read(Duration::from_secs(15))') &&
      kwUrl.includes('.append_pair("client", "kt")') &&
      kwUrl.includes('.append_pair("all", keyword)') &&
      kwUrl.includes('.append_pair("pn", &page.to_string())') &&
      kwUrl.includes('.append_pair("uid", KW_UID)') &&
      kwUrl.includes('.append_pair("ver", KW_VERSION)') &&
      provider.includes('const KW_UID: &str = "794762570"') &&
      provider.includes('const KW_VERSION: &str = "kwplayer_ar_9.2.2.1"') &&
      provider.includes('read_bounded_text_for(response.into_reader(), "酷我")') &&
      provider.includes('.take((MAX_RESPONSE_BYTES + 1) as u64)') &&
      provider.includes('bytes.len() > MAX_RESPONSE_BYTES') &&
      provider.includes('MAX_RESPONSE_BYTES'),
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
      /pub struct KwSearchResponse\s*\{/.test(provider) &&
      !/AppTrack|file_path/.test(provider),
  ],
  [
    'AppState owns independent KW results and rejects stale generation, query, or tab responses',
    /kw_search_results\s*:\s*Vec<KwSearchResult>/.test(state) &&
      /kw_search_generation\s*:\s*u64/.test(state) &&
      /kw_search_status\s*:\s*KwSearchStatus/.test(state) &&
      beginSearch.includes('kw_search_generation') &&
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
      finishSearch.includes('apply_kw_search_result('),
  ],
  [
    'KW tab has a dedicated result painter and loading, empty, and error states',
    window.includes('WM_APP_KW_SEARCH_COMPLETE') &&
      kwPaint.includes('kw_search_results') &&
      /KwSearchStatus::Loading/.test(state) &&
      /KwSearchStatus::Error/.test(state) &&
      window.includes('paint_kw_search_rows(mem_dc,') &&
      window.includes('SearchSourceTab::Kw'),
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

for (const [name, condition] of checks) check(name, condition)

if (process.env.M88_NEGATIVE_CONTROL_CHILD === '1') {
  console.log(`M88 Rust KW search: ${pass} passed, ${fail} failed`)
  process.exit(fail === 0 ? 0 : 1)
}

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'm88-kw-search-nc-'))
try {
  const fixtureApp = path.join(tempRoot, 'crates/aurora-app/src')
  fs.mkdirSync(fixtureApp, { recursive: true })
  const fixtureWindow = window.replace(
    'crate::provider_search::search_kw(',
    'crate::provider_search::skip_kw_search(',
  )
  assert.notEqual(fixtureWindow, window, 'negative control must remove the KW network search call')
  for (const [name, contents] of Object.entries({
    'provider_search.rs': provider,
    'lib.rs': lib,
    'state.rs': state,
    'window.rs': fixtureWindow,
  })) {
    fs.writeFileSync(path.join(fixtureApp, name), contents)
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
  assert.equal(child.status, 1, 'negative control must fail after removing the KW worker search call')
  assert.match(child.stdout, /FAIL KuWo HTTP work runs off the UI thread/)
  console.log('  ok   negative control rejects a KW worker without the network search call')
  pass += 1

  const fixtureKwBranchRemoved = window.replace(kwPlaybackBranch, '')
  assert.notEqual(fixtureKwBranchRemoved, window, 'negative control must remove the KuWo playback branch')
  fs.writeFileSync(path.join(fixtureApp, 'window.rs'), fixtureKwBranchRemoved)
  const playbackChild = spawnSync(
    process.execPath,
    [path.resolve('scripts/m88-rust-kw-search-tests.mjs')],
    {
      cwd: root,
      encoding: 'utf8',
      env: {
        ...process.env,
        M88_FIXTURE_ROOT: tempRoot,
        M88_NEGATIVE_CONTROL_CHILD: '1',
      },
    },
  )
  assert.equal(playbackChild.status, 1, 'negative control must fail after removing the KuWo playback branch')
  assert.match(
    playbackChild.stdout,
    /FAIL KuWo result rows enter remote playback and return before the local queue fallback/,
  )
  console.log('  ok   negative control rejects KuWo rows without their remote playback branch')
  pass += 1
} finally {
  fs.rmSync(tempRoot, { recursive: true, force: true })
}

console.log(`M88 Rust KW search: ${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
