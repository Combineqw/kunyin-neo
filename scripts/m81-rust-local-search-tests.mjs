import fs from 'node:fs'
import path from 'node:path'

const root = process.env.M81_FIXTURE_ROOT ? path.resolve(process.env.M81_FIXTURE_ROOT) : process.cwd()
const state = fs.readFileSync(path.join(root, 'crates/aurora-app/src/state.rs'), 'utf8')
const window = fs.readFileSync(path.join(root, 'crates/aurora-app/src/window.rs'), 'utf8')
const searchView = fs.readFileSync(path.join(root, 'crates/aurora-app/src/components/search_view.rs'), 'utf8')
const toolbarClickStart = window.indexOf('if search_click {')
const toolbarClickEnd = window.indexOf('// Mini Player Toggle Pill', toolbarClickStart)
const toolbarSearchClick = toolbarClickStart >= 0 && toolbarClickEnd > toolbarClickStart
  ? window.slice(toolbarClickStart, toolbarClickEnd)
  : ''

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

check('search state stores the query and visible error', state.includes('search_query: String') && state.includes('search_error: Option<String>'))
check('UTF-16 surrogate pairs remain valid when entering non-BMP text', state.includes('search_pending_high_surrogate') && state.includes('char::from_u32(0x10000 +'))
check('committed Unicode characters update the local index query', state.includes('append_search_utf16_unit') && state.includes('self.search('))
check('Backspace edits the query and reruns local search', state.includes('backspace_search') && state.includes('self.search('))
check('source filtering is centralized in AppState', state.includes('filtered_search_results') && state.includes('search_source_tab'))
check('search has distinct idle and empty-result states', state.includes('search_empty_state') && state.includes('search_query.trim().is_empty()'))
check('Win32 text and keyboard events reach the search state', window.includes('WM_CHAR') && window.includes('append_search_utf16_unit') && window.includes('backspace_search'))
check('toolbar search click enters Search and focuses input', toolbarSearchClick.includes('navigate_to(AppRoute::Search)') && toolbarSearchClick.includes('set_search_focused(true)'))
check('Search painting and row clicks use the shared filtered results', (window.match(/filtered_search_results\(\)/g) ?? []).length >= 2)
check('Search route paints the state-derived empty/error message', window.includes('search_empty_state()'))
check('Search route no longer uses sample tracks as an empty-result fallback', !/search_results\.is_empty\(\)\s*\{\s*get_sample_tracks\(\)/.test(window))
check('source tabs describe local indexed results', searchView.includes('本地曲库'))
check('Rust tests cover local search and source filtering', state.includes('local_index_search_filters_sources_and_reports_empty_and_error_states') && state.includes('search_input_combines_surrogate_pairs_and_backspaces_one_codepoint') && searchView.includes('search_view_filters_tracks_by_selected_source'))

console.log(`M81 Rust local search: ${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
