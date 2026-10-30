/**
 * 上游响应边界测试：忽略 Range 的 200 全量、206 缺 Content-Range、错误响应体未取消、
 * 上游流中途报错时原生 QMC2 会话未关闭。
 *
 * 用 node:module 的 registerHooks 就地转译 .ts，并把 electron / native 桥 / 解密器换成桩，
 * 直接驱动 installAudioProtocol() 注册的 protocol.handle 回调，断言行为而非源码文本。
 */
import { registerHooks, stripTypeScriptTypes } from 'node:module'
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { join } from 'node:path'

const STUBS = new Map()

const ctl = {
  handler: null,
  fetch: null,
  streamId: 0,
  decryptOffsets: [],
  plans: [],
  calls: [],
  cacheWrites: []
}
globalThis.__audioCtl = ctl

function resetCtl() {
  ctl.streamId = 0
  ctl.decryptOffsets = []
  ctl.plans = []
  ctl.calls = []
  ctl.cacheWrites = []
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
    'export function nativeRemoteStreamPlanRange(token, start) { ctl.plans.push([token, start]) }',
    'export function nativeRemoteStreamNegotiateFormat() { return null }',
    'export function nativeRemotePlaybackShadowCreate() { return null }',
    'export function nativeRemotePlaybackShadowUpdateResponse() {}',
    'export function nativeRemotePlaybackShadowReceiveChunk() {}',
    'export function nativeRemotePlaybackShadowClose() {}',
    'export function nativeStreamCacheCreate() { return null }',
    'export function nativeStreamCacheWriteChunk(token, offset, buf) {',
    '  ctl.cacheWrites.push([offset, buf.length])',
    '}',
    'export function nativeStreamCacheClose() {}'
  ].join(String.fromCharCode(10))
)

STUBS.set(
  'stub:decryptor',
  ['export function createAudioDecryptor() { return null }'].join(String.fromCharCode(10))
)

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'electron') return { url: 'stub:electron', shortCircuit: true, format: 'module' }
    if (specifier.endsWith('native/bridge-runtime.js') || specifier.endsWith('native/bridge-runtime')) {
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
      return { format: 'module', shortCircuit: true, source: stripTypeScriptTypes(code, { mode: 'transform' }) }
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
  ctl.fetch = async () => new Response(bytesBody([1, 2, 3, 4]), {
    status: 200,
    headers: { 'content-length': '1000', 'content-type': 'audio/mpeg' }
  })
  const res = await ctl.handler(makeRequest(token, 'bytes=5000-'))
  await drain(res)
  check('上游忽略 Range 时解密起点回到 0（不再按请求的 5000 解出噪声）', () => {
    assert(ctl.decryptOffsets.length > 0, '没有发生解密调用')
    assertEq(ctl.decryptOffsets[0], 0, '首块解密偏移')
  })
  check('上游忽略 Range 时影子缓存偏移同步回到 0', () => {
    assertEq(ctl.cacheWrites[0][0], 0, '首个缓存写入偏移')
  })
  check('上游忽略 Range 时重新规划原生取流区间为 0', () => {
    const starts = ctl.plans.map((p) => p[1])
    assert(starts.includes(5000), '请求时的 5000 规划丢失：' + JSON.stringify(starts))
    assertEq(starts[starts.length - 1], 0, '最后一次规划')
  })
  check('上游忽略 Range 时响应是整段 200', () => {
    assertEq(res.status, 200, '状态码')
  })
}

// 2. 上游回 206 但漏了 Content-Range
{
  resetCtl()
  const token = proto.registerAudioStream({ url: TOKEN_URL })
  ctl.fetch = async () => new Response(bytesBody([1, 2, 3, 4]), {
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
  ctl.fetch = async () => new Response(bytesBody([1, 2, 3, 4]), {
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

console.log('')
console.log('音频上游边界：' + passed + ' 通过，' + failures.length + ' 失败')
if (failures.length > 0) {
  for (const f of failures) console.log('  - ' + f)
  process.exitCode = 1
}
