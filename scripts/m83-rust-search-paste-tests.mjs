import fs from 'node:fs'
import path from 'node:path'

const root = process.env.M83_FIXTURE_ROOT ? path.resolve(process.env.M83_FIXTURE_ROOT) : process.cwd()
const state = fs.readFileSync(path.join(root, 'crates/aurora-app/src/state.rs'), 'utf8')
const window = fs.readFileSync(path.join(root, 'crates/aurora-app/src/window.rs'), 'utf8')

function between(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker)
  const end = source.indexOf(endMarker, start + startMarker.length)
  return start >= 0 && end > start ? source.slice(start, end) : ''
}

function occurrences(source, pattern) {
  return [...source.matchAll(pattern)].length
}

const keyHandler = between(window, 'WM_KEYDOWN => {', 'WM_CHAR => {')
const clipboardReader = between(window, 'unsafe fn read_clipboard_search_text(', '// Helper: Wide string conversion')
const clipboardGuards = between(window, 'struct ClipboardGuard;', '// Helper: Wide string conversion')
const pasteMethod = between(state, 'pub fn append_search_clipboard_utf16(', 'pub fn set_search_focused(')
const pasteTests = between(state, 'fn search_paste_decodes_unicode_filters_controls_and_stops_at_nul()', '\n    #[test]')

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

check(
  'Ctrl+V is handled only while the search input is focused',
  keyHandler.includes('if app.state.search_focused') &&
    keyHandler.includes('0x56 if ctrl_pressed') &&
    keyHandler.includes('read_clipboard_search_text(hwnd)') &&
    keyHandler.includes('append_search_clipboard_utf16(&text)') &&
    keyHandler.includes('(wparam == 0x56 && ctrl_pressed)'),
)
check(
  'clipboard reader requests CF_UNICODETEXT and handles open/data failures',
  clipboardReader.includes('OpenClipboard(hwnd) == 0') &&
    clipboardReader.includes('GetClipboardData(CF_UNICODETEXT as u32)') &&
    clipboardReader.includes('handle.is_null()'),
)
check(
  'clipboard and global memory are released with RAII guards',
  clipboardGuards.includes('impl Drop for ClipboardGuard') &&
    clipboardGuards.includes('CloseClipboard()') &&
    clipboardGuards.includes('impl Drop for ClipboardMemoryGuard') &&
    clipboardGuards.includes('GlobalUnlock(self.0)'),
)
check(
  'clipboard data is limited to a bounded UTF-16 slice',
  clipboardReader.includes('GlobalSize(global_handle)') &&
    clipboardReader.includes('GlobalLock(global_handle)') &&
    clipboardReader.includes('data.is_null()') &&
    window.includes('const MAX_SEARCH_PASTE_UNITS: usize = 16 * 1024;') &&
    clipboardReader.includes('(byte_len / std::mem::size_of::<u16>()).min(MAX_SEARCH_PASTE_UNITS)') &&
    clipboardReader.includes('from_raw_parts(data, unit_len)'),
)
check(
  'clipboard UTF-16 import clears a pending high surrogate first',
  pasteMethod.indexOf('self.search_pending_high_surrogate = None') >= 0 &&
    pasteMethod.indexOf('self.search_pending_high_surrogate = None') < pasteMethod.indexOf('String::from_utf16_lossy'),
)
check(
  'clipboard text stops at its first NUL before decoding',
  pasteMethod.includes('position(|unit| *unit == 0)') &&
    pasteMethod.includes('String::from_utf16_lossy(&units[..end])'),
)
check(
  'clipboard UTF-16 decoding preserves supplementary Unicode text',
  pasteMethod.includes('String::from_utf16_lossy') &&
    pasteTests.includes("contains('🌤')"),
)
check(
  'CR, LF, and TAB normalize to spaces while other controls are removed',
  pasteMethod.includes("'\\r' | '\\n' | '\\t' => Some(' ')") &&
    pasteMethod.includes('character if character.is_control() => None'),
)
check(
  'paste appends at the end and triggers exactly one search for nonempty text',
  pasteMethod.includes('self.search_query.push_str(&text)') &&
    pasteMethod.includes('if !text.is_empty()') &&
    occurrences(pasteMethod, /self\.search\(&query\)/g) === 1,
)
check(
  'Rust tests cover emoji, newline/tab normalization, NUL truncation, and malformed UTF-16',
  pasteTests.includes('🌤') &&
    pasteTests.includes('\\r\\n') &&
    pasteTests.includes('\\t') &&
    pasteTests.includes('\\0') &&
    pasteTests.includes('0xD800'),
)

console.log(`M83 Rust search paste: ${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
