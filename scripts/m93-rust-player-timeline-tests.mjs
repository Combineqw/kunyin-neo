import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const root = process.env.M93_FIXTURE_ROOT
  ? path.resolve(process.env.M93_FIXTURE_ROOT)
  : process.cwd()
const appRoot = path.join(root, 'crates/aurora-app')
const windowSource = fs.readFileSync(path.join(appRoot, 'src/window.rs'), 'utf8')
const playerBar = fs.readFileSync(path.join(appRoot, 'src/components/player_bar.rs'), 'utf8')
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

// 0. 判据：验证真实 Win32 点击和绘制入口，不能仅测试未被界面调用的 helper。
check('Win32 进度点击按实际时长定位，未知时长不发出 seek', () => {
  const click = between(windowSource, '// Progress bar click:', '// 3. Route-specific interactive clicks')
  assert.match(click, /let duration = app\.state\.snapshot\(\)\.duration_ms;/)
  assert.match(click, /if let Some\(target_ms\) = PlayerBarView::compute_seek_position\(/)
  assert.match(click, /x - bar_left,\s*bar_right - bar_left,\s*duration,/)
  assert.match(click, /app\.state\.seek_to\(target_ms\)/)
  assert.doesNotMatch(click, /\.max\(180_000\)/)
})

check('Win32 时长文字与进度填充共用实际播放快照', () => {
  const draw = between(windowSource, '// Progress Bar & Time', '// Right volume slider and mute control')
  assert.match(draw, /let dur_ms = snap\.duration_ms;/)
  assert.match(draw, /PlayerBarView::compute_progress_fraction\(pos_ms, dur_ms\)/)
  assert.match(draw, /PlayerBarView::format_duration\(dur_ms\)/)
  assert.doesNotMatch(draw, /\.max\(180_000\)/)
})

check('生产 helper 包含短曲目、未知时长和边界的行为回归', () => {
  assert.match(playerBar, /pub fn compute_seek_position\(/)
  for (const testName of [
    'm93_short_track_timeline_uses_actual_duration',
    'm93_unknown_duration_has_empty_progress_and_no_seek',
    'm93_timeline_clamps_bounds_without_integer_overflow',
  ]) {
    assert.ok(playerBar.includes('fn ' + testName + '()'), 'missing Rust test: ' + testName)
  }
})

// 判据失败时不运行另一工作副本的测试；负向 fixture 必须直接变红。
if (fail === 0) {
  check('Rust 真实组件行为测试全部执行并通过', () => {
    const installedCargo = path.join(os.homedir(), '.cargo/bin/cargo.exe')
    const cargo = process.env.CARGO || (fs.existsSync(installedCargo) ? installedCargo : 'cargo')
    const result = spawnSync(cargo, [
      'test', '--locked', '--manifest-path', path.join(appRoot, 'Cargo.toml'),
      '--lib', 'm93_', '--', '--nocapture',
    ], { cwd: root, encoding: 'utf8', timeout: 180_000, maxBuffer: 4 * 1024 * 1024 })
    const output = (result.stdout || '') + (result.stderr || '')
    if (result.error) throw result.error
    assert.equal(result.status, 0, output)
    assert.match(output, /running 3 tests/, 'Rust test filter ran no tests: ' + output)
    assert.match(output, /test result: ok\. 3 passed; 0 failed/, output)
  })
}

console.log(`M93 播放时间线：${pass} 通过，${fail} 失败`)
process.exit(fail === 0 ? 0 : 1)
