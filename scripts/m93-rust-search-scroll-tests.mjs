import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const root = process.env.M93_FIXTURE_ROOT ? path.resolve(process.env.M93_FIXTURE_ROOT) : process.cwd()
const state = fs.readFileSync(path.join(root, 'crates/aurora-app/src/state.rs'), 'utf8')
const window = fs.readFileSync(path.join(root, 'crates/aurora-app/src/window.rs'), 'utf8')
let pass = 0
let fail = 0

function check(name, fn) {
  try {
    fn()
    pass++
    console.log('  ok   ' + name)
  } catch (error) {
    fail++
    console.log('  FAIL ' + name + ' -> ' + error.message)
  }
}

function between(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker)
  assert.ok(start >= 0, 'missing start anchor: ' + startMarker)
  const end = source.indexOf(endMarker, start + startMarker.length)
  assert.ok(end > start, 'missing end anchor: ' + endMarker)
  return source.slice(start, end)
}

// 0. 判据：检查生产 Win32 事件、绘制、点播链，避免只测未接入的状态 helper。
check('搜索滚轮和窗口缩放接入同一有界视窗状态', () => {
  const wheel = between(window, 'WM_MOUSEWHEEL => {', 'WM_LBUTTONDOWN => {')
  assert.match(wheel, /AppRoute::Search/)
  assert.match(wheel, /app\.state\.scroll_search\(if delta > 0/)
  assert.match(wheel, /AppState::search_visible_rows\(rect.bottom\)/)
  const resize = between(window, 'WM_SIZE => {', 'WM_TIMER => {')
  assert.match(resize, /app\.state\.scroll_search\(0, .*AppState::search_visible_rows\(rect.bottom\)\)/)
})

check('四源绘制均使用相同的搜索 offset 并保留真实歌曲索引', () => {
  for (const [provider, next] of [['kg', 'kw'], ['kw', 'qq'], ['qq', 'wy'], ['wy', null]]) {
    const draw = between(window, `unsafe fn paint_${provider}_search_rows(`,
      next ? `unsafe fn paint_${next}_search_rows(` : 'unsafe fn paint_window(')
    assert.match(draw, /let start_index = app\.state\.search_offset_for_view\(/, provider)
    assert.ok(draw.includes(`app.state.${provider}_search_results.iter().enumerate().skip(start_index)`), provider)
    assert.match(draw, /\(idx - start_index\) as i32 \* 48/, provider)
  }
  const local = between(window, 'unsafe fn paint_sample_rows(', 'unsafe fn paint_kg_search_rows(')
  assert.match(local, /AppRoute::Search => \(\s*app\.state\.filtered_search_results\(\),\s*app\.state\.search_offset_for_view\(/)
})

check('四源和本地搜索点击均将显示行映射到完整结果索引', () => {
  const click = between(window, 'unsafe fn handle_click(', 'fn get_sample_tracks(')
  const search = between(click, 'AppRoute::Search => {', 'AppRoute::Library => {')
  assert.equal((search.match(/app\.state\.search_row_index\(y, win_height\)/g) || []).length, 5)
  for (const provider of ['kg', 'kw', 'qq', 'wy']) {
    assert.ok(search.includes(`app.state.begin_${provider}_playback(row_idx)`), provider)
  }
  assert.match(search, /app\.state\.play_queue_at\(songs, row_idx\)/)
  assert.doesNotMatch(search, /let row_idx = \(row_y \/ 48\)/)
})

check('后台时长和播放状态通过真实会话同步，末尾不会触发重播', () => {
  const sync = between(state, 'fn sync_local_snapshot(', '\n}\n\nfn select_local_lyrics(')
  // rustfmt 可能把链式调用拆成两行，匹配时容忍空白与换行。
  assert.match(sync, /self\.player_session\s*\.\s*synchronize\(\s*snapshot\.position_ms,\s*snapshot\.duration_ms,\s*status\s*\)/)
  assert.doesNotMatch(sync, /player_session\.(play|seek)\(/)
  for (const name of [
    'rust_ui_native_timeline_adopts_late_duration_and_preserves_transport',
    'rust_ui_native_timeline_does_not_restart_at_stale_or_actual_duration',
    'rust_ui_search_scroll_reaches_every_source_and_maps_clicks',
    'rust_ui_search_scroll_resets_and_clamps_after_resize_or_result_changes',
  ]) assert.ok(state.includes('fn ' + name + '()'), name)
})

if (fail === 0) {
  const installedCargo = path.join(os.homedir(), '.cargo/bin/cargo.exe')
  const cargo = process.env.CARGO || (fs.existsSync(installedCargo) ? installedCargo : 'cargo')
  function rustTests(crate, filter, count) {
    const result = spawnSync(cargo, [
      'test', '--locked', '--manifest-path', path.join(root, 'crates', crate, 'Cargo.toml'),
      '--lib', filter, '--', '--nocapture',
    ], { cwd: root, encoding: 'utf8', timeout: 180_000, maxBuffer: 4 * 1024 * 1024 })
    const output = (result.stdout || '') + (result.stderr || '')
    if (result.error) throw result.error
    assert.equal(result.status, 0, output)
    assert.ok(output.includes(`running ${count} test`), 'test filter did not execute expected tests: ' + output)
    assert.ok(output.includes(`test result: ok. ${count} passed; 0 failed`), output)
  }
  check('Rust 状态行为覆盖六个来源、时长晚到、点播与视窗边界', () => {
    rustTests('aurora-app', 'rust_ui_', 4)
  })
  check('共享播放会话行为覆盖未知时长、暂停和末尾快照', () => {
    rustTests('aurora-player', 'external_timeline_', 1)
  })
}

console.log(`M93 Rust 搜索视窗与后台时间线：${pass} 通过，${fail} 失败`)
process.exit(fail === 0 ? 0 : 1)
