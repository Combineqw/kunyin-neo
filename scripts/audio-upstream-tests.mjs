/**
 * 上游响应边界测试：忽略 Range 的 200 全量、206 缺 Content-Range、错误响应体未取消、
 * 上游流中途报错时原生 QMC2 会话未关闭。
 *
 * 用 node:module 的 registerHooks 就地转译 .ts，并把 electron / native 桥 / 解密器换成桩，
 * 直接驱动 installAudioProtocol() 注册的 protocol.handle 回调，断言行为而非源码文本。
 */
import { createRequire, registerHooks, stripTypeScriptTypes } from 'node:module'
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

const STUBS = new Map()

const ctl = {
  handler: null,
  fetch: null,
  streamId: 0,
  decryptOffsets: [],
  calls: [],
  shadowWrites: [],
  nativePrefetchCount: 0
}
globalThis.__audioCtl = ctl
if (process.env.KUNYIN_TEST_NATIVE_PREFETCH === '1') {
  const require = createRequire(import.meta.url)
  ctl.NativePrefetch = require('../crates/aurora-native/aurora-native.win32-x64-msvc.node').AudioPrefetchCache
  if (!ctl.NativePrefetch) throw new Error('缺少 Rust 播放预取缓存，请先构建原生模块')
}

function resetCtl() {
  ctl.streamId = 0
  ctl.decryptOffsets = []
  ctl.calls = []
  ctl.shadowWrites = []
}

STUBS.set(
  'stub:electron',
  [
    'const ctl = globalThis.__audioCtl',
    'export const protocol = {',
    '  handle(scheme, fn) { ctl.handler = fn },',
    '  registerSchemesAsPrivileged() {}',
    '}',
    'export const net = { fetch(url, init) { return ctl.fetch(url, init) } }',
    'export const session = {',
    '  defaultSession: {',
    '    clearHostResolverCache: async () => {},',
    '    webRequest: { onBeforeSendHeaders() {} }',
    '  }',
    '}',
    'export default { protocol, net, session }'
  ].join(String.fromCharCode(10))
)

STUBS.set(
  'stub:bridge',
  [
    'const ctl = globalThis.__audioCtl',
    'export async function nativeAudioCencClassicSessionCreate(moov, fileSize, ranges, kid, key) {',
    '  ctl.calls.push(["cencSessionCreate", fileSize, ranges, !!kid, key.length])',
    '  return "cenc-session"',
    '}',
    'export function nativeAudioCencClassicSessionInfo() {',
    '  return JSON.stringify({ sampleFormat: "mp4a", timeScale: 1000, sampleCount: 1, durationTicks: 1000 })',
    '}',
    'export function nativeAudioCencClassicSamplesForRange(_id, start, length) {',
    '  const end = start + length - 1',
    '  return JSON.stringify(start <= 23 && end >= 20 ? [{ sampleIndex: 0, offset: 20, length: 4 }] : [])',
    '}',
    'export function nativeAudioCencClassicMoovClear(_id, moov) {',
    '  const out = Buffer.from(moov); out[out.length - 1] = 0x7f; return out',
    '}',
    'export async function nativeAudioCencClassicRangeDecrypt(_id, start, bytes) {',
    '  const out = Buffer.from(bytes)',
    '  for (let absolute = Math.max(start, 20); absolute < Math.min(start + out.length, 24); absolute++) out[absolute - start] ^= 0xff',
    '  return out',
    '}',
    'export function nativeAudioCencClassicSessionClose(id) { ctl.calls.push(["cencSessionClose", id]); return true }',
    'export function nativeAudioStreamCreate(ekey) {',
    '  const id = ++ctl.streamId',
    '  ctl.calls.push(["streamCreate", id])',
    '  return id',
    '}',
    'export function nativeAudioStreamClose(id) { ctl.calls.push(["streamClose", id]) }',
    'export function nativeAudioStreamDecrypt(id, offset, buf) {',
    '  ctl.decryptOffsets.push(offset)',
    '  const out = new Uint8Array(buf.length)',
    '  for (let i = 0; i < buf.length; i++) out[i] = buf[i] ^ 0xff',
    '  return out',
    '}',
    'export function nativeAudioDecryptQmc2Chunk() { return null }',
    'export function nativeRemoteStreamNegotiateFormat() { return null }',
    'export function nativeRemoteStreamPlanRange() {}',
    'export function nativeRemotePlaybackShadowCreate() {}',
    'export function nativeRemotePlaybackShadowUpdateResponse() {}',
    'export function nativeRemotePlaybackShadowReceiveChunk() {}',
    'export function nativeRemotePlaybackShadowClose() {}',
    'export function nativeAudioPrefetchCache(total) {',
    '  if (!ctl.NativePrefetch) return null',
    '  ctl.nativePrefetchCount++',
    '  return new ctl.NativePrefetch(total)',
    '}',
    'export function nativeStreamCacheWriteChunk(_token, offset, buf) {',
    '  ctl.shadowWrites.push([offset, buf.length])',
    '}',
    'export function nativeParseContentRange() { return undefined }'
  ].join(String.fromCharCode(10))
)

STUBS.set(
  'stub:decryptor',
  ['export function createAudioDecryptor() { return null }'].join(String.fromCharCode(10))
)

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'electron')
      return { url: 'stub:electron', shortCircuit: true, format: 'module' }
    if (
      specifier.endsWith('native/bridge-runtime.js') ||
      specifier.endsWith('native/bridge-runtime')
    ) {
      return { url: 'stub:bridge', shortCircuit: true, format: 'module' }
    }
    if (specifier.endsWith('crypto/decryptor')) {
      return { url: 'stub:decryptor', shortCircuit: true, format: 'module' }
    }
    if (specifier.startsWith('.') && !/\.[cm]?[jt]s$/.test(specifier)) {
      try {
        return nextResolve(specifier + '.ts', context)
      } catch {}
    }
    return nextResolve(specifier, context)
  },
  load(url, context, nextLoad) {
    if (STUBS.has(url)) {
      return { format: 'module', shortCircuit: true, source: STUBS.get(url) }
    }
    if (url.endsWith('.ts')) {
      const code = readFileSync(new URL(url), 'utf8')
      return {
        format: 'module',
        shortCircuit: true,
        source: stripTypeScriptTypes(code, { mode: 'transform' })
      }
    }
    return nextLoad(url, context)
  }
})

const proto = await import(pathToFileURL(join(process.cwd(), 'src/main/audio/protocol.ts')).href)
proto.installAudioProtocol()

let passed = 0
const failures = []
function check(name, fn) {
  try {
    fn()
    passed += 1
    console.log('  ok   ' + name)
  } catch (e) {
    failures.push(name + ' :: ' + (e && e.message ? e.message : String(e)))
    console.log('  FAIL ' + name + ' :: ' + (e && e.message ? e.message : String(e)))
  }
}
function assert(cond, msg) {
  if (!cond) throw new Error(msg)
}
function assertEq(actual, expected, msg) {
  if (actual !== expected) throw new Error(msg + '（期望 ' + expected + '，实际 ' + actual + '）')
}

const TOKEN_URL = 'https://cdn.example.com/song.mflac'

function mp4Box(type, payload) {
  const body = Buffer.from(payload)
  const header = Buffer.alloc(8)
  header.writeUInt32BE(body.length + 8, 0)
  header.write(type, 4, 4, 'ascii')
  return Buffer.concat([header, body])
}

function makeRequest(target, range) {
  const url = target.startsWith('kunyin://') ? target : 'kunyin://stream/' + target
  const headers = new Headers()
  if (range) headers.set('Range', range)
  return { url, headers, signal: new AbortController().signal }
}

function bytesBody(bytes) {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(bytes))
      controller.close()
    }
  })
}

function bodyOf(text) {
  return bytesBody(Array.from(Buffer.from(text)))
}

async function drain(res) {
  try {
    await res.arrayBuffer()
  } catch {}
}

console.log('上游响应边界')

// 1. 上游忽略 Range，回 200 全量
{
  resetCtl()
  const token = proto.registerAudioStream({ url: TOKEN_URL, ekey: 'ek' })
  ctl.fetch = async () =>
    new Response(bytesBody([1, 2, 3, 4]), {
      status: 200,
      headers: { 'content-length': '1000', 'content-type': 'audio/mpeg' }
    })
  const res = await ctl.handler(makeRequest(token, 'bytes=5000-'))
  await drain(res)
  check('上游忽略 Range 时解密起点回到 0（不再按请求的 5000 解出噪声）', () => {
    assert(ctl.decryptOffsets.length > 0, '没有发生解密调用')
    assertEq(ctl.decryptOffsets[0], 0, '首块解密偏移')
  })
  check('兼容解密不向无读取方的影子缓存重复写入音频', () => {
    assertEq(ctl.shadowWrites.length, 0, '影子缓存写入次数')
  })
  check('上游忽略 Range 时响应是整段 200', () => {
    assertEq(res.status, 200, '状态码')
  })
}

// 2. 上游回 206 但漏了 Content-Range
{
  resetCtl()
  const token = proto.registerAudioStream({ url: TOKEN_URL })
  ctl.fetch = async () =>
    new Response(bytesBody([1, 2, 3, 4]), {
      status: 206,
      headers: { 'content-length': '4' }
    })
  const res = await ctl.handler(makeRequest(token, 'bytes=0-3'))
  await drain(res)
  check('206 缺 Content-Range 时降级为 200，不再输出非法 206', () => {
    assertEq(res.status, 200, '状态码')
    assertEq(res.headers.get('content-range'), null, 'Content-Range')
  })
}

// 3. 上游错误响应带 body
{
  resetCtl()
  const token = proto.registerAudioStream({ url: TOKEN_URL })
  let cancelled = false
  const body = new ReadableStream({
    pull(controller) {
      controller.enqueue(new Uint8Array([1, 2, 3]))
    },
    cancel() {
      cancelled = true
    }
  })
  ctl.fetch = async () => new Response(body, { status: 404, headers: { 'content-length': '3' } })
  const res = await ctl.handler(makeRequest(token, null))
  await new Promise((r) => setTimeout(r, 20))
  check('上游 4xx 的响应体被取消，不再占着连接', () => {
    assertEq(res.status, 404, '状态码')
    assert(cancelled, '上游响应体没有被取消')
  })
}

// 4. 上游流中途报错
{
  resetCtl()
  const token = proto.registerAudioStream({ url: TOKEN_URL, ekey: 'ek' })
  let pulled = 0
  const body = new ReadableStream({
    pull(controller) {
      if (pulled++ === 0) {
        controller.enqueue(new Uint8Array([1, 2, 3, 4]))
        return
      }
      controller.error(new Error('upstream broke'))
    }
  })
  ctl.fetch = async () => new Response(body, { status: 200, headers: { 'content-length': '8' } })
  const res = await ctl.handler(makeRequest(token, null))
  const reader = res.body.getReader()
  await reader.read()
  let errored = false
  try {
    await reader.read()
  } catch {
    errored = true
  }
  await new Promise((r) => setTimeout(r, 20))
  check('上游流中途报错时错误会传给下游', () => {
    assert(errored, '下游没有收到错误')
  })
  check('上游流中途报错时原生 QMC2 会话被关闭（不再泄漏）', () => {
    const created = ctl.calls.filter((c) => c[0] === 'streamCreate').map((c) => c[1])
    const closed = ctl.calls.filter((c) => c[0] === 'streamClose').map((c) => c[1])
    assert(created.length === 1, '创建次数：' + created.length)
    assertEq(closed.length, 1, '关闭次数')
    assertEq(closed[0], created[0], '关闭的会话 id')
  })
}

// 5. 正常读完也要关会话（回归）
{
  resetCtl()
  const token = proto.registerAudioStream({ url: TOKEN_URL, ekey: 'ek' })
  ctl.fetch = async () =>
    new Response(bytesBody([1, 2, 3, 4]), {
      status: 200,
      headers: { 'content-length': '4' }
    })
  const res = await ctl.handler(makeRequest(token, null))
  await drain(res)
  await new Promise((r) => setTimeout(r, 20))
  check('正常读完时原生会话仍被关闭', () => {
    const created = ctl.calls.filter((c) => c[0] === 'streamCreate').length
    const closed = ctl.calls.filter((c) => c[0] === 'streamClose').length
    assertEq(created, 1, '创建次数')
    assertEq(closed, 1, '关闭次数')
  })
}

// 6. 汽水 CENC 只读取 MP4 headers/moov 与请求的完整样本范围。
{
  resetCtl()
  const fixture = Buffer.concat([
    mp4Box('ftyp', [0, 0, 0, 0]),
    mp4Box('mdat', [0x10, 0x20, 0x30, 0x40]),
    mp4Box('moov', [0, 0, 0, 0])
  ])
  const ranges = []
  ctl.fetch = async (_url, init) => {
    const headers = new Headers(init.headers)
    const match = /^bytes=(\d+)-(\d+)$/.exec(headers.get('range') ?? '')
    assert(match, 'CENC 上游请求必须使用精确的 Range')
    const start = Number(match[1])
    const end = Number(match[2])
    ranges.push([start, end])
    return new Response(bytesBody(fixture.subarray(start, end + 1)), {
      status: 206,
      headers: {
        'Content-Range': `bytes ${start}-${end}/${fixture.length}`,
        'Content-Length': String(end - start + 1)
      }
    })
  }
  const token = proto.registerAudioStream({
    url: 'https://cdn.example.com/qishui.m4a',
    cenc: { keyHex: '00112233445566778899aabbccddeeff' }
  })
  const response = await ctl.handler(makeRequest(token, 'bytes=21-22'))
  const clearSample = Buffer.from(await response.arrayBuffer())
  check('汽水 CENC Range 返回准确 206 与清晰样本字节', () => {
    assertEq(response.status, 206, 'HTTP 状态')
    assertEq(response.headers.get('content-range'), 'bytes 21-22/36', 'Content-Range')
    assert(clearSample.equals(Buffer.from([0xdf, 0xcf])), 'AAC 样本解密数据不匹配')
  })
  check('CENC 初始化只读 MP4 盒头和 moov，媒体数据按完整样本范围获取', () => {
    assert(ranges.some(([start, end]) => start === 24 && end === 35), '未读取 moov')
    assert(ranges.some(([start, end]) => start === 20 && end === 23), '未按完整样本对齐 Range')
    assert(!ranges.some(([start, end]) => start === 0 && end === fixture.length - 1), '不应下载整首媒体文件')
  })

  const moovResponse = await ctl.handler(makeRequest(token, 'bytes=35-35'))
  const moovTail = Buffer.from(await moovResponse.arrayBuffer())
  check('CENC moov Range 使用同长度的明文音轨描述', () => {
    assertEq(moovResponse.status, 206, 'moov 状态')
    assertEq(moovResponse.headers.get('content-range'), 'bytes 35-35/36', 'moov Content-Range')
    assertEq(moovTail[0], 0x7f, '清理后的 moov 字节')
  })
}

console.log('')
{
  const blockSize = 1024 * 1024
  const fixture = Buffer.alloc(blockSize * 3 + 31)
  for (let i = 0; i < fixture.length; i++) fixture[i] = (i * 17 + (i >> 11)) & 255
  const fixtureUrl = 'https://cdn.example.invalid/plain.mp3'
  const { withBulkSlot, BULK_HOST_CONCURRENCY } = await import('../src/main/net/bulkSlots.ts')
  const request = (token, range, signal = new AbortController().signal) => ({
    ...makeRequest(token, range),
    method: 'GET',
    signal
  })
  const until = async (accept) => {
    for (let i = 0; i < 100; i++) {
      if (accept()) return
      await delay(10)
    }
    throw new Error('Timed out waiting for prefetch fixture')
  }
  // Hold every permit to prove that the preceding workers have published their blocks.
  const awaitBulkPublication = async () => {
    const signal = AbortSignal.timeout(1500)
    const acquired = Promise.withResolvers()
    const release = Promise.withResolvers()
    let count = 0
    const holders = Promise.all(
      Array.from({ length: BULK_HOST_CONCURRENCY }, () =>
        withBulkSlot(fixtureUrl, signal, async () => {
          if (++count === BULK_HOST_CONCURRENCY) acquired.resolve()
          await release.promise
        })
      )
    )
    try {
      await Promise.race([acquired.promise, holders])
    } finally {
      release.resolve()
      await holders
    }
  }
  const part = (start, end, headers = {}) =>
    new Response(fixture.subarray(start, end + 1), {
      status: 206,
      headers: {
        'Content-Range': `bytes ${start}-${end}/${fixture.length}`,
        'Content-Length': String(end - start + 1),
        'Content-Type': 'audio/mpeg',
        ETag: '"test-representation"',
        ...headers
      }
    })
  const localTrack = () => ctl.handler(request(proto.registerAudioStream({}), null))
  let foreground = 0
  let peak = 0
  let running = 0
  const bulkRanges = []
  ctl.fetch = async (_url, init) => {
    const headers = new Headers(init.headers)
    const [start, end] = headers.get('range').slice(6).split('-').map(Number)
    if (headers.has('if-range')) {
      bulkRanges.push([start, end, headers.get('if-range'), init.redirect])
      running++
      peak = Math.max(peak, running)
      await delay(25, undefined, { signal: init.signal })
      running--
    } else foreground++
    return part(start, end)
  }
  const token = proto.registerAudioStream({ url: fixtureUrl })
  const first = await ctl.handler(request(token, `bytes=0-${blockSize - 1}`))
  const firstBytes = Buffer.from(await first.arrayBuffer())
  check('首段按原链路输出准确字节，预取无需等待', () => {
    assert(firstBytes.equals(fixture.subarray(0, blockSize)), '首段字节不匹配')
    assertEq(bulkRanges.length, 0, '首段返回前的后台请求数')
  })
  await until(() => bulkRanges.length === 3)
  await awaitBulkPublication()
  const seekStart = blockSize * 2 - 32
  const seekEnd = blockSize * 2 + 40
  const seek = await ctl.handler(request(token, `bytes=${seekStart}-${seekEnd}`))
  // Start a different track before draining an already issued cached 206.
  const retainedSeek = await ctl.handler(request(token, `bytes=${seekStart}-${seekEnd}`))
  const seekBytes = Buffer.from(await seek.arrayBuffer())
  check('三条后台连接使用 If-Range 并命中跨块 seek', () => {
    assertEq(peak, 3, '峰值后台连接数')
    assert(
      bulkRanges.every(
        ([, , etag, redirect]) => etag === '"test-representation"' && redirect === 'error'
      ),
      '范围请求必须固定版本与主机'
    )
    assertEq(new Set(bulkRanges.map(([start]) => start)).size, 3, '每个块只预取一次')
    assertEq(foreground, 1, '缓存 seek 不回源')
    assertEq(seek.status, 206, '缓存 seek 状态')
    assertEq(
      seek.headers.get('content-range'),
      `bytes ${seekStart}-${seekEnd}/${fixture.length}`,
      '缓存 seek 头'
    )
    assert(seekBytes.equals(fixture.subarray(seekStart, seekEnd + 1)), '跨块字节不匹配')
  })

  const reread = request(token, `bytes=${seekStart}-${seekEnd}`)
  reread.headers.set('If-Range', '"revalidate"')
  const noCache = request(token, `bytes=${seekStart}-${seekEnd}`)
  noCache.headers.set('Cache-Control', 'no-cache')
  ctl.fetch = async (_url, init) => {
    foreground++
    const headers = new Headers(init.headers)
    const [start, end] = headers.get('range').slice(6).split('-').map(Number)
    return part(start, end)
  }
  await drain(await ctl.handler(reread))
  await drain(await ctl.handler(noCache))
  check('要求重新验证的 Range 请求始终走上游', () => assertEq(foreground, 3, '两次额外前台请求'))
  await localTrack()
  const retainedBytes = Buffer.from(await retainedSeek.arrayBuffer())
  check('切歌后已签发的缓存 206 仍可读完', () => {
    assert(retainedBytes.equals(fixture.subarray(seekStart, seekEnd + 1)), '切歌影响了已签发响应')
  })

  let tailBulks = 0
  const liveCanceled = Promise.withResolvers()
  const tailToken = proto.registerAudioStream({ url: fixtureUrl })
  const tailResponse = new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(fixture.subarray(0, blockSize))
      },
      pull() {
        // Keep the original response open after the first block.
      },
      cancel() {
        liveCanceled.resolve()
      }
    }),
    {
      status: 206,
      headers: part(0, fixture.length - 1).headers
    }
  )
  ctl.fetch = async (_url, init) => {
    const headers = new Headers(init.headers)
    if (!headers.has('if-range')) return tailResponse
    const [start, end] = headers.get('range').slice(6).split('-').map(Number)
    tailBulks++
    return part(start, end)
  }
  const tail = await ctl.handler(request(tailToken, 'bytes=0-'))
  const reader = tail.body.getReader()
  const firstPart = await reader.read()
  await until(() => tailBulks === 3)
  await awaitBulkPublication()
  // Only the cache handoff can make progress once upstream has sent the first block.
  const tailBytes = [Buffer.from(firstPart.value)]
  const timeout = new AbortController()
  try {
    const collect = (async () => {
      for (;;) {
        const { value, done } = await reader.read()
        if (done) break
        tailBytes.push(Buffer.from(value))
      }
    })()
    await Promise.race([
      Promise.all([collect, liveCanceled.promise]),
      delay(900, undefined, { signal: timeout.signal }).then(() => {
        throw new Error('缓存续流未完成或原连接未释放')
      })
    ])
  } finally {
    timeout.abort()
    await reader.cancel().catch(() => {})
  }
  check('预取追上后结束前台连接并完整续流', () => {
    assert(Buffer.concat(tailBytes).equals(fixture), '续流字节缺失或重复')
  })

  let malformedBulk = 0
  let newForeground = 0
  ctl.fetch = async (_url, init) => {
    const headers = new Headers(init.headers)
    const [start, end] = headers.get('range').slice(6).split('-').map(Number)
    if (!headers.has('if-range')) {
      newForeground++
      return part(start, end)
    }
    malformedBulk++
    return part(start, end, { 'Content-Range': `bytes ${start + 1}-${end}/${fixture.length}` })
  }
  const malformed = proto.registerAudioStream({ url: fixtureUrl })
  await drain(await ctl.handler(request(malformed, 'bytes=0-3')))
  await until(() => malformedBulk > 0)
  await delay(15)
  const fallback = await ctl.handler(request(malformed, 'bytes=1048577-1048579'))
  const fallbackBytes = Buffer.from(await fallback.arrayBuffer())
  check('错位后台区间被拒绝，未缓存的 seek 立即走上游', () => {
    assertEq(newForeground, 2, '应回源')
    assert(fallbackBytes.equals(fixture.subarray(1048577, 1048580)), '回源字节不匹配')
  })

  let inFlight = 0
  const canceled = []
  ctl.fetch = async (_url, init) => {
    const headers = new Headers(init.headers)
    if (!headers.has('if-range')) return part(0, 3)
    inFlight++
    return new Promise((_resolve, reject) =>
      init.signal.addEventListener(
        'abort',
        () => {
          canceled.push(headers.get('range'))
          reject(init.signal.reason)
        },
        { once: true }
      )
    )
  }
  const switching = proto.registerAudioStream({ url: fixtureUrl })
  await drain(await ctl.handler(request(switching, 'bytes=0-3')))
  await until(() => inFlight === 3)
  await localTrack()
  await until(() => canceled.length === 3)
  check('换曲释放所有进行中的后台请求', () => assertEq(canceled.length, 3, '已取消的后台请求数'))

  let prohibitedBulk = 0
  ctl.fetch = async (_url, init) => {
    if (new Headers(init.headers).has('if-range')) prohibitedBulk++
    return part(0, 3, { ETag: 'W/"weak"', 'Cache-Control': 'no-store' })
  }
  const weak = proto.registerAudioStream({ url: fixtureUrl })
  await drain(await ctl.handler(request(weak, 'bytes=0-3')))
  await delay(720)
  check('弱验证器或禁止缓存的表示不启动并行请求', () => assertEq(prohibitedBulk, 0, '后台请求数'))

  const sameHost = 'https://bulk.example.invalid/object'
  const otherHost = 'https://other.example.invalid/object'
  const gate = new AbortController()
  const queued = new AbortController()
  let occupied = 0
  const order = []
  const workers = Array.from({ length: BULK_HOST_CONCURRENCY }, () =>
    withBulkSlot(sameHost, gate.signal, () => {
      occupied++
      return new Promise((resolve) =>
        gate.signal.addEventListener('abort', resolve, { once: true })
      )
    })
  )
  const abandoned = withBulkSlot(sameHost, queued.signal, async () =>
    order.push('abandoned')
  ).catch((error) => error.name)
  const fifth = withBulkSlot(sameHost, new AbortController().signal, async () => order.push('next'))
  await withBulkSlot(otherHost, new AbortController().signal, async () => order.push('other'))
  check('每个主机四个后台许可且不同主机独立', () => {
    assertEq(occupied, 4, '同主机在飞数')
    assertEq(order.join(','), 'other', '只有其他主机可开始')
  })
  queued.abort()
  const aborted = await abandoned
  gate.abort()
  await Promise.all([...workers, fifth])
  check('取消排队许可不启动工作，完成后释放给下一位', () => {
    assertEq(aborted, 'AbortError', '排队取消错误')
    assertEq(order.join(','), 'other,next', '后续执行顺序')
  })
}

{
  const box = (type, ...parts) => {
    const header = Buffer.alloc(8)
    header.writeUInt32BE(8 + parts.reduce((size, part) => size + part.length, 0))
    header.write(type, 4)
    return Buffer.concat([header, ...parts])
  }
  const mp4 = (codecs, tail = false) => {
    const descriptor = Buffer.alloc(8)
    descriptor.writeUInt32BE(codecs.length, 4)
    const stsd = box('stsd', descriptor, ...codecs.map((codec) => box(codec, Buffer.alloc(28))))
    const handler = Buffer.alloc(12)
    handler.write('soun', 8)
    const track = box('trak', box('mdia', box('hdlr', handler), box('minf', box('stbl', stsd))))
    const movie = box('moov', track)
    const data = box('mdat', Buffer.alloc(72 * 1024, 0x5a))
    return Buffer.concat([box('ftyp', Buffer.from('isom')), ...(tail ? [data, movie] : [movie, data])])
  }
  const url = 'https://cdn.example.com/track.m4a'
  const responseFor = (bytes, requests, etag = '"probe-test"') => async (_url, init) => {
    const [, startText, endText] = /^bytes=(\d+)-(\d+)$/.exec(init.headers.Range)
    const start = Number(startText)
    const end = Math.min(Number(endText), bytes.length - 1)
    requests.push([start, end, init.headers['If-Range']])
    const headers = { 'Content-Range': `bytes ${start}-${end}/${bytes.length}`, ETag: etag }
    return new Response(bytesBody(bytes.subarray(start, end + 1)), { status: 206, headers })
  }
  const requests = []
  ctl.fetch = responseFor(mp4(['av3a']), requests)
  const detected = await proto.probeUnsupportedAv3a(url, 'wy', 'atmos')
  check('网易全景声容器的 AV3A 音轨会被确认', () => {
    assertEq(detected, true, 'AV3A 样本描述')
    assertEq(requests.length, 1, '前置 moov 只需一个请求')
  })
  requests.length = 0
  ctl.fetch = responseFor(mp4(['av3a'], true), requests)
  const tailDetected = await proto.probeUnsupportedAv3a(url, 'wy', 'atmos_plus')
  check('尾部 moov 探测跳过媒体数据并发送 If-Range', () => {
    assertEq(tailDetected, true, '尾部 AV3A 样本描述')
    assertEq(requests.length, 2, '读头、跳到 moov')
    assert(requests[1][0] > requests[0][1], '不顺序下载 mdat')
    assertEq(requests[1][2], '"probe-test"', '强 ETag')
  })
  const firstVersion = responseFor(mp4(['av3a'], true), [], '"original"')
  const nextVersion = responseFor(mp4(['av3a'], true), [], '"changed"')
  ctl.fetch = (...args) =>
    (args[1].headers['If-Range'] ? nextVersion : firstVersion)(...args)
  const changed = await proto.probeUnsupportedAv3a(url, 'wy', 'atmos_plus')
  check('中途更换表示数据时忽略探测', () => assertEq(changed, false, '更换 ETag'))
  ctl.fetch = responseFor(mp4(['av3a', 'mp4a']), [])
  const mixed = await proto.probeUnsupportedAv3a(url, 'wy', 'atmos')
  ctl.fetch = responseFor(mp4(['ac-4']), [])
  const other = await proto.probeUnsupportedAv3a(url, 'wy', 'atmos')
  check('其他 codec 和含兼容描述的音轨继续走原有取流', () => {
    assertEq(mixed, false, '多样本描述')
    assertEq(other, false, 'AC-4 不等同于 AV3A')
  })
  ctl.fetch = async () => { throw new Error('network unavailable') }
  const failed = await proto.probeUnsupportedAv3a(url, 'wy', 'atmos')
  check('无法验证格式时保留现用音质，普通 URL 跳过探测', () => {
    assertEq(failed, false, '网络错误时不降级')
    assertEq(proto.probeUnsupportedAv3a(url, 'wy', 'flac'), undefined, '网易无损')
    assertEq(proto.probeUnsupportedAv3a(url, 'qq', 'atmos'), undefined, 'QQ 全景声')
  })
  ctl.fetch = async () => new Response(bytesBody([0xff, 0xf2]), {
    status: 200,
    headers: { 'Content-Type': 'audio/av3a' }
  })
  const typed = await proto.probeUnsupportedAv3a('https://cdn.example.com/test.AV3A?q=1', 'kg', 'flac')
  check('响应明确标记 AV3A 时识别裸流', () => assertEq(typed, true, 'AV3A MIME'))
}

if (ctl.NativePrefetch) {
  check('默认音频协议实际创建 Rust 预取缓存', () => {
    assert(ctl.nativePrefetchCount > 0, '未创建 Rust 预取缓存')
  })
}
console.log('音频上游边界：' + passed + ' 通过，' + failures.length + ' 失败')
if (failures.length > 0) {
  for (const f of failures) console.log('  - ' + f)
  process.exitCode = 1
}
