/**
 * M107：Electron 主线通过 Rust NativeAudioSink 的无缝接曲守卫测试。
 *
 * 第 0 节是判据：先断言生产源码与真实 .node 导出确实存在，防止测到桩。
 * 随后用真实 .node + 两个 FLAC 夹具在虚拟输出端点上跑两首连续播放。
 * 负向对照由 M107_FIXTURE_ROOT 指向缺失 queue_next 调用的 fixture 时变红。
 */
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const fixtureRoot = process.env.M107_FIXTURE_ROOT ?? root
const read = (rel) => readFileSync(path.join(fixtureRoot, rel), 'utf8')
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

let passed = 0
let failed = 0
function check(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => {
      passed++
      console.log('  ok   ' + name)
    })
    .catch((error) => {
      failed++
      console.log('  FAIL ' + name + ' -> ' + (error instanceof Error ? error.message : String(error)))
    })
}

const bindingRel = 'crates/aurora-native/aurora-native.win32-x64-msvc.node'
const bindingPath = path.join(fixtureRoot, bindingRel)
const fixturesDir = path.join(fixtureRoot, 'crates/aurora-audio/tests/fixtures')
const flacA = path.join(fixturesDir, 'gapless-a.flac')
const flacB = path.join(fixturesDir, 'gapless-b.flac')

console.log('M107 Electron 无缝接曲（Rust NativeAudioSink）守卫测试')

// ── 0. 判据：生产源码与真实 .node 导出 ─────────────────────────────────
await check('判据：真实 .node 存在且导出 audioSinkQueueNext / audioSinkClearQueueNext', () => {
  assert.ok(existsSync(bindingPath), '缺少已构建的原生模块：' + bindingRel)
  const require = createRequire(import.meta.url)
  const native = require(bindingPath)
  assert.equal(typeof native.audioSinkQueueNext, 'function', 'N-API 缺 audioSinkQueueNext')
  assert.equal(typeof native.audioSinkClearQueueNext, 'function', 'N-API 缺 audioSinkClearQueueNext')
  assert.equal(typeof native.audioSinkCreate, 'function')
})

await check('判据：生产 sink 的 EOF 分支确实接续 pending_next（不是只加了个空导出）', () => {
  const sink = read('crates/aurora-audio/src/sink.rs')
  assert.match(sink, /fn queue_next\(/, 'NativeAudioSink 必须有 queue_next')
  assert.match(sink, /pending_next_arc/, 'worker 必须持有 pending_next')
  assert.match(sink, /StreamDecodeOutput::EndOfStream\) => \{[\s\S]{0,800}?pending_next_arc/, 'EOF 分支必须取 pending_next')
  assert.match(sink, /pending_boundaries\.push_back\(PendingBoundary/, '切换必须登记可听边界')
  assert.match(sink, /pub audible_track_id: Option<usize>/, '快照必须暴露 audible_track_id')
  assert.match(sink, /pub next_armed: bool/, '快照必须暴露 next_armed')
})

await check('判据：N-API 适配层与桥接层都导出 queue_next', () => {
  const nativeRs = read('crates/aurora-native/src/lib.rs')
  assert.match(nativeRs, /pub fn audio_sink_queue_next\(/)
  assert.match(nativeRs, /pub fn audio_sink_clear_queue_next\(/)
  const runtime = read('src/main/native/bridge-runtime.js')
  assert.match(runtime, /export function nativeAudioSinkQueueNext\(/)
  assert.match(runtime, /export function nativeAudioSinkClearQueueNext\(/)
  const bridge = read('src/main/native/bridge.ts')
  assert.match(bridge, /export function nativeAudioSinkQueueNext\(/)
  assert.match(bridge, /audibleTrackId\?: number \| null/)
  assert.match(bridge, /nextArmed\?: boolean/)
})

await check('判据：Electron 生产链路（IPC / preload / orchestrator / renderer）都接上了 queueNext', () => {
  const ipc = read('src/common/types/ipc.ts')
  assert.match(ipc, /NATIVE_PLAYER_QUEUE_NEXT: 'nativePlayer:queueNext'/)
  assert.match(ipc, /queueNext\(item: MusicItem \| null, trackIndex\?: number\): Promise<boolean>/)
  assert.match(ipc, /audibleTrackId\?: number \| null/)
  const preload = read('src/preload/index.ts')
  assert.match(preload, /queueNext: \(item, trackIndex\) =>/)
  assert.match(preload, /NATIVE_PLAYER_QUEUE_NEXT/)
  const handler = read('src/main/ipc/handlers/player.ts')
  assert.match(handler, /NATIVE_PLAYER_QUEUE_NEXT/)
  assert.match(handler, /nativePlayerOrchestrator\.queueNext\(/)
  const orchestrator = read('src/main/audio/orchestrator.ts')
  assert.match(orchestrator, /public async queueNext\(/)
  assert.match(orchestrator, /public clearQueueNext\(\)/)
  assert.match(orchestrator, /nativeAudioSinkQueueNext\(/)
  const player = read('src/renderer/src/stores/player.ts')
  assert.match(player, /snapshot\.audibleTrackId/)
  assert.match(player, /armNativeGaplessNext\(\)/)
  assert.match(player, /nativePlayer\.queueNext\(/)
})

// ── 1. 真实 .node 两首 FLAC 连续播放 ─────────────────────────────────
await check('真实 .node：两首 FLAC 经虚拟链路无间隙接续，audibleTrackId 切到 1 后到达 Ended', async () => {
  assert.ok(existsSync(flacA) && existsSync(flacB), '缺少 FLAC 夹具')
  const require = createRequire(import.meta.url)
  const native = require(bindingPath)
  const cacheA = 'm107-cache-a'
  const cacheB = 'm107-cache-b'
  const sinkId = 'm107-sink'
  const bytesA = readFileSync(flacA)
  const bytesB = readFileSync(flacB)
  assert.ok(native.streamCacheCreate(cacheA, 1024 * 1024, null))
  assert.ok(native.streamCacheCreate(cacheB, 1024 * 1024, null))
  native.streamCacheSetTotalLength(cacheA, bytesA.length)
  native.streamCacheWriteChunk(cacheA, 0, bytesA)
  native.streamCacheSetTotalLength(cacheB, bytesB.length)
  native.streamCacheWriteChunk(cacheB, 0, bytesB)

  const created = JSON.parse(
    native.audioSinkCreate(sinkId, cacheA, 'flac', 'audio/flac', null, true)
  )
  assert.equal(created.status, 'idle')
  assert.equal(created.audibleTrackId ?? null, null)
  assert.equal(created.nextArmed, false)

  // 先武装下一首，再开始播放。
  assert.equal(native.audioSinkQueueNext(sinkId, cacheB, 1), true, 'queue_next 应接受同格式 FLAC')
  assert.equal(JSON.parse(native.audioSinkSnapshot(sinkId)).nextArmed, true, '武装后 next_armed 应为 true')
  assert.equal(native.audioSinkPlay(sinkId), true)

  const deadline = Date.now() + 8000
  let handedOff = false
  let last
  while (Date.now() < deadline) {
    // Virtual endpoint has no device callback: drain frames like a device would,
    // otherwise the bounded queue fills and the worker never reaches EOF.
    native.audioSinkDrainVirtual(sinkId, 8192)
    last = JSON.parse(native.audioSinkSnapshot(sinkId))
    if (last.audibleTrackId === 1) {
      handedOff = true
      break
    }
    if (last.status === 'error') throw new Error('sink error: ' + last.lastError)
    if (last.status === 'ended') break
    await sleep(10)
  }
  assert.ok(handedOff, '预设的后继曲目从未成为可听曲目，最后快照: ' + JSON.stringify(last))
  assert.ok(typeof last.durationMs === 'number' && last.durationMs > 0, '切曲后应发布新曲时长')
  assert.ok(last.positionMs < last.durationMs, '切曲后进度应从新曲开头计')
  assert.equal(last.nextArmed, false, '接续后已消费的下一首不应仍标记 armed')

  // 走到自然结束
  const endDeadline = Date.now() + 8000
  while (Date.now() < endDeadline) {
    native.audioSinkDrainVirtual(sinkId, 8192)
    last = JSON.parse(native.audioSinkSnapshot(sinkId))
    if (last.status === 'ended') break
    if (last.status === 'error') throw new Error('sink error: ' + last.lastError)
    await sleep(10)
  }
  assert.equal(last.status, 'ended', '两首播完后应到达 ended')
  assert.equal(last.audibleTrackId, 1)

  native.audioSinkClose(sinkId)
  native.streamCacheClose(cacheA)
  native.streamCacheClose(cacheB)
})

await check('真实 .node：不武装下一首时保持单曲 Ended（无隐身接续）', async () => {
  const require = createRequire(import.meta.url)
  const native = require(bindingPath)
  const cacheA = 'm107-cache-single'
  const sinkId = 'm107-sink-single'
  const bytesA = readFileSync(flacA)
  native.streamCacheCreate(cacheA, 1024 * 1024, null)
  native.streamCacheSetTotalLength(cacheA, bytesA.length)
  native.streamCacheWriteChunk(cacheA, 0, bytesA)
  native.audioSinkCreate(sinkId, cacheA, 'flac', 'audio/flac', null, true)
  native.audioSinkPlay(sinkId)
  const deadline = Date.now() + 8000
  let snap
  while (Date.now() < deadline) {
    native.audioSinkDrainVirtual(sinkId, 8192)
    snap = JSON.parse(native.audioSinkSnapshot(sinkId))
    if (snap.status === 'ended') break
    await sleep(10)
  }
  assert.equal(snap.status, 'ended')
  assert.equal(snap.audibleTrackId ?? null, null, '未武装时不应出现可听曲目切换')
  native.audioSinkClose(sinkId)
  native.streamCacheClose(cacheA)
})

await check('真实 .node：非 FLAC 后继被拒绝（queue_next 返回 false 且 next_armed 保持 false）', async () => {
  const require = createRequire(import.meta.url)
  const native = require(bindingPath)
  const cacheA = 'm107-cache-format-a'
  const cacheWav = 'm107-cache-format-wav'
  const sinkId = 'm107-sink-format'
  const bytesA = readFileSync(flacA)
  const wav = Buffer.alloc(44 + 800 * 2)
  wav.write('RIFF', 0)
  wav.writeUInt32LE(36 + 1600, 4)
  wav.write('WAVEfmt ', 8)
  wav.writeUInt32LE(16, 16)
  wav.writeUInt16LE(1, 20)
  wav.writeUInt16LE(2, 22)
  wav.writeUInt32LE(44100, 24)
  wav.writeUInt32LE(176400, 28)
  wav.writeUInt16LE(4, 32)
  wav.writeUInt16LE(16, 34)
  wav.write('data', 36)
  wav.writeUInt32LE(1600, 40)
  native.streamCacheCreate(cacheA, 1024 * 1024, null)
  native.streamCacheSetTotalLength(cacheA, bytesA.length)
  native.streamCacheWriteChunk(cacheA, 0, bytesA)
  native.streamCacheCreate(cacheWav, 1024 * 1024, null)
  native.streamCacheSetTotalLength(cacheWav, wav.length)
  native.streamCacheWriteChunk(cacheWav, 0, wav)
  native.audioSinkCreate(sinkId, cacheA, 'flac', 'audio/flac', null, true)
  assert.equal(native.audioSinkQueueNext(sinkId, cacheWav, 9), false, 'WAV 后继应被拒绝')
  assert.equal(JSON.parse(native.audioSinkSnapshot(sinkId)).nextArmed, false)
  native.audioSinkClose(sinkId)
  native.streamCacheClose(cacheA)
  native.streamCacheClose(cacheWav)
})

console.log(`M107 Electron 无缝接曲：${passed} 通过，${failed} 失败`)
process.exit(failed === 0 ? 0 : 1)
