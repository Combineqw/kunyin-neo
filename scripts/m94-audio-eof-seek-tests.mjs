import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const root = process.env.M94_FIXTURE_ROOT
  ? path.resolve(process.env.M94_FIXTURE_ROOT)
  : process.cwd()
const audioRoot = path.join(root, 'crates/aurora-audio')
const sink = fs.readFileSync(path.join(audioRoot, 'src/sink.rs'), 'utf8')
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

// 0. 判据：检查生产 sink 的 EOF 分支与 seek 入口，避免只测辅助谓词。
check('EOF 排空等待可被 seek 代次变化中断', () => {
  const eof = between(sink, 'Ok(StreamDecodeOutput::EndOfStream) => {', 'Err(error) => {')
  assert.match(eof, /while !stop\.load\(Ordering::Acquire\)\s*&& !seek_invalidated\(&seek_generation, generation\)/)
})

check('EOF 最终代次检查与 Ended 写入使用同一个状态锁', () => {
  const eof = between(sink, 'Ok(StreamDecodeOutput::EndOfStream) => {', 'Err(error) => {')
  assert.match(eof, /let mut guard = lock\.lock\(\)[\s\S]*?if seek_invalidated\(&seek_generation, generation\) \{[\s\S]*?continue;\s*\}\s*guard\.status = NativeSinkStatus::Ended;/)
})

check('seek 代次递增也持有状态锁以关闭检查与写入竞态', () => {
  const seek = between(sink, 'pub fn seek_ms(&self, target_ms: u64)', '// Pause output queue & flush')
  assert.match(seek, /let \(lock, _\) = &\*self\.state;\s*let _state = lock\.lock\(\)[\s\S]*?self\.seek_generation\.fetch_add\(1, Ordering::AcqRel\);/)
})

check('受控回归覆盖真实 WAV 解码排空后 seek 与正常 EOF', () => {
  for (const testName of [
    'm94_seek_after_eof_drain_discards_the_old_ended_commit',
    'm94_eof_without_seek_still_ends_after_drain',
  ]) {
    assert.ok(sink.includes('fn ' + testName + '()'), 'missing Rust test: ' + testName)
  }
  const test = between(sink, 'fn m94_seek_after_eof_drain_discards_the_old_ended_commit()', '#[test]\n    fn m94_eof_without_seek_still_ends_after_drain')
  assert.match(test, /sink\.seek_ms\(0\)\.unwrap\(\)/)
  assert.match(test, /snapshot\.queued_frames > 0/)
})

// 判据不通过时不借用另一目录的 Rust 测试；负向 fixture 必须直接失败。
if (fail === 0) {
  check('Rust 真实 force_virtual 解码/seek 行为回归执行且通过', () => {
    const installedCargo = path.join(os.homedir(), '.cargo/bin/cargo.exe')
    const cargo = process.env.CARGO || (fs.existsSync(installedCargo) ? installedCargo : 'cargo')
    const result = spawnSync(cargo, [
      'test', '--locked', '--manifest-path', path.join(audioRoot, 'Cargo.toml'),
      '--lib', 'm94_', '--', '--nocapture',
    ], { cwd: root, encoding: 'utf8', timeout: 180_000, maxBuffer: 4 * 1024 * 1024 })
    const output = (result.stdout || '') + (result.stderr || '')
    if (result.error) throw result.error
    assert.equal(result.status, 0, output)
    assert.match(output, /running 2 tests/, 'Rust test filter did not execute both regressions: ' + output)
    assert.match(output, /test result: ok\. 2 passed; 0 failed/, output)
  })
}

console.log(`M94 音频 EOF/seek：${pass} 通过，${fail} 失败`)
process.exit(fail === 0 ? 0 : 1)
