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
const kgResult = between(provider, 'pub struct KgSearchResult {', 'pub struct KgSearchResponse {')

function between(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker)
  const end = source.indexOf(endMarker, start + startMarker.length)
  return start >= 0 && end > start ? source.slice(start, end) : ''
}

const beginSearch = between(state, 'pub fn begin_kg_search(', 'pub fn apply_kg_search_result(')
const applySearch = between(state, 'pub fn apply_kg_search_result(', '\n    pub fn ')
const searchWorker = between(window, 'unsafe fn start_kg_search(', 'unsafe fn finish_kg_search(')
const finishSearch = between(window, 'unsafe fn finish_kg_search(', 'unsafe fn open_local_audio(')
const kgPaint = between(window, 'unsafe fn paint_kg_search_rows(', 'unsafe fn paint_window(')
const searchClick = between(window, 'AppRoute::Search => {', 'AppRoute::')
const kgClickBranch = between(
  searchClick,
  'if app.state.search_source_tab == SearchSourceTab::Kg {',
  'if app.state.search_source_tab == SearchSourceTab::Kw {',
)

const checks = [
  [
    'KG client is exported from the native app and uses the shared provider parser',
    /pub mod provider_search;/.test(lib) &&
      provider.includes('pub fn search_kg(') &&
      provider.includes('aurora_core::provider::parse_kg_track') &&
      provider.includes('songsearch.kugou.com/song_search_v2') &&
      provider.includes('.timeout_connect(Duration::from_secs(5))') &&
      provider.includes('.timeout_read(Duration::from_secs(15))') &&
      provider.includes('.append_pair("keyword", keyword)'),
  ],
  [
    'KG search results have a provider-owned type with no simulated local-file track shape',
    kgResult.includes('pub hash: String') &&
      kgResult.includes('pub quality_ids: Vec<String>') &&
      /pub struct KgSearchResponse\s*\{/.test(provider) &&
      !/AppTrack|file_path/.test(provider),
  ],
  [
    'AppState keeps KG results separate and tracks each request generation',
    /kg_search_results\s*:\s*Vec<KgSearchResult>/.test(state) &&
      /kg_search_generation\s*:\s*u64/.test(state) &&
      beginSearch.includes('kg_search_generation') &&
      beginSearch.includes('kg_search_results.clear()'),
  ],
  [
    'late KG responses are rejected by request generation and query',
    applySearch.includes('generation != self.kg_search_generation') &&
      /query\s*!=\s*self\.search_query\.trim\(\)/.test(applySearch),
  ],
  [
    'KG HTTP work runs off the window thread and returns through a completion message',
    searchWorker.includes('search_kg(') &&
      searchWorker.includes('thread::Builder') &&
      searchWorker.includes('.spawn(move ||') &&
      searchWorker.includes('WM_APP_KG_SEARCH_COMPLETE') &&
      finishSearch.includes('apply_kg_search_result('),
  ],
  [
    'KG results render through a dedicated view with request status',
    window.includes('WM_APP_KG_SEARCH_COMPLETE') &&
      kgPaint.includes('kg_search_results') &&
      /KgSearchStatus::Loading/.test(state) &&
      /KgSearchStatus::Error/.test(state) &&
      window.includes('paint_kg_search_rows(mem_dc,') &&
      window.includes('app.state.kg_search_results'),
  ],
  [
    'KG row clicks cannot reach the AppTrack simulated-playback queue',
    kgClickBranch.includes('begin_kg_playback(') &&
      /return;/.test(kgClickBranch) &&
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

for (const [name, condition] of checks) check(name, condition)

if (process.env.M85_NEGATIVE_CONTROL_CHILD === '1') {
  console.log(`M85 Rust KG search: ${pass} passed, ${fail} failed`)
  process.exit(fail === 0 ? 0 : 1)
}

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'm85-kg-search-nc-'))
try {
  const fixtureApp = path.join(tempRoot, 'crates/aurora-app/src')
  fs.mkdirSync(fixtureApp, { recursive: true })
  for (const [name, contents] of Object.entries({
    'provider_search.rs': provider,
    'lib.rs': lib,
    'state.rs': state,
    'window.rs': window,
  })) {
    let fixture = contents
    if (name === 'state.rs') {
      const unsafeType = fixture.replace(
        /kg_search_results(\s*:\s*)Vec<KgSearchResult>/,
        'kg_search_results$1Vec<AppTrack>',
      )
      assert.notEqual(unsafeType, fixture, 'negative control must replace the KG result type')
      fixture = unsafeType
    }
    fs.writeFileSync(path.join(fixtureApp, name), fixture)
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
  assert.equal(child.status, 1, 'negative control must fail after KG results are changed to AppTrack')
  assert.match(child.stdout, /FAIL AppState keeps KG results separate/)
  console.log('  ok   negative control rejects KG results stored as AppTrack')
  pass += 1
} finally {
  fs.rmSync(tempRoot, { recursive: true, force: true })
}

console.log(`M85 Rust KG search: ${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
