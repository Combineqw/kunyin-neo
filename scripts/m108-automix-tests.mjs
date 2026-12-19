/**
 * M108：Electron 主线双轨 AutoMix / 真 Gapless 引擎（Rust `aurora-mix` + `aurora-audio::mixer`）守卫测试。
 *
 * 第 0 节是判据：断言真实 `.node` 导出与生产源码/桥接/IPC/设置确实接线；
 * 随后用真实 `.node` + FLAC/WAV 夹具在虚拟端点上跑混合引擎：
 *  - GaplessOnly：FLAC → FLAC 零间隔接续，audibleTrackId 切换且 transitionsCompleted=1，策略日志写入；
 *  - 跨格式（FLAC → 48 kHz WAV）在 AutoMix 引擎下被接受并重采样接续（Off 模式仍按 M107 规则拒绝非 FLAC）；
 *  - cancelTransition：武装后取消，后继不再接续（单曲 Ended，无转移完成）。
 * 负向对照（NC-176）由 M108_FIXTURE_ROOT 指向去掉 set_mix_options 激活的 fixture 时变红。
 */
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const fixtureRoot = process.env.M108_FIXTURE_ROOT ?? root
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

const bindingPath = path.join(fixtureRoot, 'crates/aurora-native/aurora-native.win32-x64-msvc.node')
const fixturesDir = path.join(fixtureRoot, 'crates/aurora-audio/tests/fixtures')
const flacA = path.join(fixturesDir, 'gapless-a.flac')
const flacB = path.join(fixturesDir, 'gapless-b.flac')

console.log('M108 AutoMix / 双轨引擎（Rust aurora-mix + mixer）守卫测试')

function wav48kStereo(seconds, freq, amplitude) {
  const sampleRate = 48_000
  const channels = 2
  const frames = Math.round(seconds * sampleRate)
  const dataLen = frames * channels * 2
  const buf = Buffer.alloc(44 + dataLen)
  buf.write('RIFF', 0)
  buf.writeUInt32LE(36 + dataLen, 4)
  buf.write('WAVEfmt ', 8)
  buf.writeUInt32LE(16, 16)
  buf.writeUInt16LE(1, 20)
  buf.writeUInt16LE(channels, 22)
  buf.writeUInt32LE(sampleRate, 24)
  buf.writeUInt32LE(sampleRate * channels * 2, 28)
  buf.writeUInt16LE(channels * 2, 32)
  buf.writeUInt16LE(16, 34)
  buf.write('data', 36)
  buf.writeUInt32LE(dataLen, 40)
  for (let i = 0; i < frames; i++) {
    const v = Math.max(-1, Math.min(1, amplitude * Math.sin((2 * Math.PI * freq * i) / sampleRate)))
    const s = Math.round(v * 32767)
    buf.writeInt16LE(s, 44 + i * 4)
    buf.writeInt16LE(s, 46 + i * 4)
  }
  return buf
}

function loadCache(native, id, bytes) {
  assert.equal(typeof native.streamCacheCreate(id, 4 * 1024 * 1024, null), 'string', 'streamCacheCreate 应返回统计 JSON')
  native.streamCacheSetTotalLength(id, bytes.length)
  native.streamCacheWriteChunk(id, 0, bytes)
}

/**
 * 跑一次虚拟端点混合播放，直到 Ended/Error/超时。返回 { last, handedOff, samples }。
 * samples 仅统计已排空的输出帧数（drainVirtual 返回值之和），用于检查输出仍在继续。
 */
async function runVirtual(native, sinkId, { arm = null, timeoutMs = 12000, cancelAfterHandoff = false } = {}) {
  let handedOff = false
  let drained = 0
  let last
  const deadline = Date.now() + timeoutMs
  if (arm) {
    assert.equal(native.audioSinkQueueNextWithMeta(sinkId, arm.cacheId, arm.trackId, JSON.stringify(arm.meta ?? {})), true)
  }
  assert.equal(native.audioSinkPlay(sinkId), true)
  let armChecked = false
  while (Date.now() < deadline) {
    drained += native.audioSinkDrainVirtual(sinkId, 4096)
    last = JSON.parse(native.audioSinkSnapshot(sinkId))
    if (last.status === 'error') throw new Error('sink error: ' + last.lastError)
    if (!handedOff && last.audibleTrackId === (arm ? arm.trackId : null)) handedOff = true
    if (cancelAfterHandoff && arm && !armChecked && last.transition && last.transition.state === 'armed') {
      // nothing to cancel yet; armed transitions in gauged-only mode are resolved immediately
    }
    if (last.status === 'ended') break
    await sleep(4)
  }
  return { last, handedOff, drained }
}

// ── 0. 判据：真实 .node 导出与接线 ─────────────────────────────────────────
await check('判据：真实 .node 导出 AutoMix 相关 N-API', () => {
  assert.ok(existsSync(bindingPath), '缺少已构建的原生模块：' + bindingPath)
  const native = createRequire(import.meta.url)(bindingPath)
  for (const name of [
    'audioSinkSetMixOptions',
    'audioSinkCancelTransition',
    'audioSinkTransitionLog',
    'audioSinkQueueNextWithMeta',
    'audioSinkDrainVirtual'
  ]) {
    assert.equal(typeof native[name], 'function', 'N-API 缺少 ' + name)
  }
})

await check('判据：生产源码包含双轨引擎、分析器与路由（不是空壳）', () => {
  const engine = read('crates/aurora-audio/src/mixer/engine.rs')
  assert.match(engine, /pub struct MixEngine/)
  assert.match(engine, /fn mix_overlap\(/)
  assert.match(engine, /fn finish_transition\(/)
  assert.match(engine, /fn begin_transition\(/)
  assert.match(engine, /bass_filters/)
  assert.match(engine, /TruePeakLimiter/)
  const resampler = read('crates/aurora-audio/src/mixer/resampler.rs')
  assert.match(resampler, /pub struct StreamResampler/)
  assert.match(resampler, /fn kaiser\(/)
  const limiter = read('crates/aurora-audio/src/mixer/limiter.rs')
  assert.match(limiter, /pub const LIMITER_CEILING_DB: f32 = -0\.3;/)
  const trim = read('crates/aurora-audio/src/mixer/trim.rs')
  assert.match(trim, /fn parse_itunsmpb_from_mp4/)
  assert.match(trim, /fn parse_elst_media_time/)
  assert.match(trim, /fn parse_opus_head_pre_skip/)
  const analyze = read('crates/aurora-mix/src/analyze.rs')
  assert.match(analyze, /pub fn analyze_window/)
  assert.match(analyze, /fn estimate_bpm/)
  const router = read('crates/aurora-mix/src/router.rs')
  assert.match(router, /pub fn plan_transition/)
  for (const strategy of ['Gapless', 'SilenceTrim', 'Crossfade', 'BeatAlign']) {
    assert.ok(router.includes('TransitionStrategy::' + strategy), 'router 缺少策略 ' + strategy)
  }
  const sink = read('crates/aurora-audio/src/sink.rs')
  assert.match(sink, /pub fn set_mix_options\(&self, options: MixOptions\)/)
  assert.match(sink, /pub fn arm_next_track\(/)
  assert.match(sink, /fn spawn_mix_driver\(&mut self\)/)
  assert.match(sink, /mix_active_flag/)
})

await check('判据：桥接 / IPC / preload / orchestrator / 渲染层 / 设置都已接线', () => {
  const runtime = read('src/main/native/bridge-runtime.js')
  for (const name of ['nativeAudioSinkSetMixOptions', 'nativeAudioSinkCancelTransition', 'nativeAudioSinkTransitionLog', 'nativeAudioSinkQueueNextWithMeta']) {
    assert.ok(runtime.includes('export function ' + name + '('), 'bridge-runtime 缺少 ' + name)
  }
  const bridge = read('src/main/native/bridge.ts')
  for (const name of ['nativeAudioSinkSetMixOptions', 'nativeAudioSinkCancelTransition', 'nativeAudioSinkTransitionLog', 'nativeAudioSinkQueueNextWithMeta']) {
    assert.ok(bridge.includes('export function ' + name + '('), 'bridge.ts 缺少 ' + name)
  }
  const ipc = read('src/common/types/ipc.ts')
  for (const key of ['NATIVE_PLAYER_SET_MIX_OPTIONS', 'NATIVE_PLAYER_CANCEL_TRANSITION', 'NATIVE_PLAYER_TRANSITION_LOG']) {
    assert.ok(ipc.includes(key), 'ipc.ts 缺少 ' + key)
  }
  const preload = read('src/preload/index.ts')
  assert.ok(preload.includes('NATIVE_PLAYER_SET_MIX_OPTIONS') && preload.includes('NATIVE_PLAYER_CANCEL_TRANSITION'))
  const handler = read('src/main/ipc/handlers/player.ts')
  assert.ok(handler.includes('NATIVE_PLAYER_SET_MIX_OPTIONS') && handler.includes('nativePlayerOrchestrator.setMixOptions('))
  const orchestrator = read('src/main/audio/orchestrator.ts')
  assert.match(orchestrator, /public setMixOptions\(/)
  assert.match(orchestrator, /public cancelTransition\(/)
  assert.match(orchestrator, /public getTransitionLog\(/)
  const settings = read('src/common/types/settings.ts')
  assert.ok(settings.includes('mixMode') && settings.includes('mixMaxTransitionMs') && settings.includes('mixAllowTempoAdjust') && settings.includes('mixLoudnessBalance'))
  assert.ok(/mixMode:\s*'autoMix'/.test(settings), '默认 mixMode 应为 autoMix')
  const player = read('src/renderer/src/stores/player.ts')
  assert.ok(player.includes('setMixOptions'), 'renderer 未下发 mix 选项')
  assert.ok(player.includes('cancelTransition'), 'renderer 未在 seek/停用时取消过渡')
})

// ── 1. 真实 .node：GaplessOnly 下 FLAC → FLAC 零间隔接续 ─────────────────────
await check('真实 .node：GaplessOnly 双 FLAC 接续，audibleTrackId=1、transitionsCompleted=1、策略日志写入', async () => {
  assert.ok(existsSync(flacA) && existsSync(flacB), '缺少 FLAC 夹具')
  const native = createRequire(import.meta.url)(bindingPath)
  loadCache(native, 'm108-a', readFileSync(flacA))
  loadCache(native, 'm108-b', readFileSync(flacB))
  const sinkId = 'm108-sink-gapless'
  const created = JSON.parse(native.audioSinkCreate(sinkId, 'm108-a', 'flac', 'audio/flac', null, true))
  assert.equal(created.status, 'idle')
  assert.equal(created.mixActive, false)
  assert.equal(native.audioSinkSetMixOptions(sinkId, JSON.stringify({ mode: 'gaplessOnly', maxTransitionMs: 4000, allowTempoAdjust: true, loudnessBalance: true })), true)
  const afterOptions = JSON.parse(native.audioSinkSnapshot(sinkId))
  assert.equal(afterOptions.mixActive, true, '设置 mode 后双轨引擎应激活')
  const { last, handedOff } = await runVirtual(native, sinkId, { arm: { cacheId: 'm108-b', trackId: 1, meta: { title: 'B' } } })
  assert.ok(handedOff, '后继曲目从未成为可听曲目: ' + JSON.stringify(last))
  assert.equal(last.status, 'ended')
  assert.equal(last.audibleTrackId, 1)
  assert.equal(last.transitionsCompleted, 1, '应完成 1 次转移: ' + JSON.stringify(last))
  assert.ok(typeof last.limitedPeakDb === 'number' || last.limitedPeakDb === null || last.limitedPeakDb === undefined)
  assert.notEqual(last.limitedPeakDb, undefined, '快照应带 limitedPeakDb 字段')
  const logs = JSON.parse(native.audioSinkTransitionLog(sinkId))
  assert.ok(Array.isArray(logs) && logs.length >= 1, '转移日志应为非空数组')
  assert.equal(logs[0].strategy, 'gapless')
  assert.equal(logs[0].outcome, 'completed')
  assert.ok(typeof logs[0].startedAtMs === 'number', '日志应记录实际开始时间')
  native.audioSinkClose(sinkId)
  native.streamCacheClose('m108-a')
  native.streamCacheClose('m108-b')
})

// ── 2. 真实 .node：跨格式/跨采样率（FLAC → 48 kHz WAV）在 AutoMix 引擎下被接受 ──
await check('真实 .node：AutoMix 模式下 FLAC → 48 kHz WAV 被接受并接续（不再要求同为 FLAC/同格式）', async () => {
  const native = createRequire(import.meta.url)(bindingPath)
  loadCache(native, 'm108-x-a', readFileSync(flacA))
  loadCache(native, 'm108-x-wav', wav48kStereo(0.4, 880, 0.4))
  const sinkId = 'm108-sink-crossfmt'
  const created = JSON.parse(native.audioSinkCreate(sinkId, 'm108-x-a', 'flac', 'audio/flac', null, true))
  assert.equal(created.status, 'idle')
  assert.equal(native.audioSinkSetMixOptions(sinkId, JSON.stringify({ mode: 'autoMix', maxTransitionMs: 4000, allowTempoAdjust: true, loudnessBalance: true })), true)
  const { last, handedOff } = await runVirtual(native, sinkId, { arm: { cacheId: 'm108-x-wav', trackId: 5, meta: {} } })
  assert.ok(handedOff, 'WAV 后继在 AutoMix 引擎下应被接受并接续: ' + JSON.stringify(last))
  assert.equal(last.audibleTrackId, 5)
  assert.equal(last.transitionsCompleted, 1)
  native.audioSinkClose(sinkId)
  native.streamCacheClose('m108-x-a')
  native.streamCacheClose('m108-x-wav')
})

await check('真实 .node：Off 模式保持 M107 旧规则（非 FLAC 后继被拒绝）', async () => {
  const native = createRequire(import.meta.url)(bindingPath)
  loadCache(native, 'm108-o-a', readFileSync(flacA))
  loadCache(native, 'm108-o-wav', wav48kStereo(0.2, 440, 0.3))
  const sinkId = 'm108-sink-off'
  native.audioSinkCreate(sinkId, 'm108-o-a', 'flac', 'audio/flac', null, true)
  assert.equal(native.audioSinkSetMixOptions(sinkId, JSON.stringify({ mode: 'off', maxTransitionMs: 4000, allowTempoAdjust: true, loudnessBalance: true })), true)
  const snap = JSON.parse(native.audioSinkSnapshot(sinkId))
  assert.equal(snap.mixActive, false, 'Off 模式不应激活双轨引擎')
  assert.equal(native.audioSinkQueueNext(sinkId, 'm108-o-wav', 3), false, 'Off 模式沿用 M107 规则应拒绝 WAV')
  assert.equal(native.audioSinkSetMixOptions(sinkId, JSON.stringify({ mode: 'gaplessOnly', maxTransitionMs: 4000, allowTempoAdjust: true, loudnessBalance: true })), true)
  assert.equal(JSON.parse(native.audioSinkSnapshot(sinkId)).mixActive, true, '从 Off 切到 gaplessOnly 应激活引擎')
  native.audioSinkClose(sinkId)
  native.streamCacheClose('m108-o-a')
  native.streamCacheClose('m108-o-wav')
})

// ── 3. 真实 .node：cancelTransition 取消已武装后继 ────────────────────────────
await check('真实 .node：cancelTransition 后后继不再接续（单曲 Ended，无转移完成）', async () => {
  const native = createRequire(import.meta.url)(bindingPath)
  loadCache(native, 'm108-c-a', readFileSync(flacA))
  loadCache(native, 'm108-c-b', readFileSync(flacB))
  const sinkId = 'm108-sink-cancel'
  native.audioSinkCreate(sinkId, 'm108-c-a', 'flac', 'audio/flac', null, true)
  native.audioSinkSetMixOptions(sinkId, JSON.stringify({ mode: 'gaplessOnly', maxTransitionMs: 4000, allowTempoAdjust: true, loudnessBalance: true }))
  assert.equal(native.audioSinkQueueNextWithMeta(sinkId, 'm108-c-b', 1, JSON.stringify({})), true)
  // GaplessOnly resolves the plan immediately, so the snapshot reports nextArmed=true; cancel before play.
  assert.equal(native.audioSinkCancelTransition(sinkId), true)
  const snap = JSON.parse(native.audioSinkSnapshot(sinkId))
  assert.equal(snap.nextArmed, false, '取消后 nextArmed 应为 false')
  const { last } = await runVirtual(native, sinkId, { arm: null })
  assert.equal(last.status, 'ended')
  assert.equal(last.transitionsCompleted, 0, '取消后不应有完成的转移')
  assert.notEqual(last.audibleTrackId, 1, '被取消的后继不应成为可听曲目')
  native.audioSinkClose(sinkId)
  native.streamCacheClose('m108-c-a')
  native.streamCacheClose('m108-c-b')
})

console.log(`M108 AutoMix / 双轨引擎：${passed} 通过，${failed} 失败`)
process.exit(failed === 0 ? 0 : 1)
