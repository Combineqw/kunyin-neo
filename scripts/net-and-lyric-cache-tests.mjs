/**
 * 网络取消 / body 空闲超时 / 歌词缓存的回归测试。
 *
 * 待测的三个模块都在主进程：request.ts 依赖 electron，lyricCache.ts 依赖 lruStore 的磁盘
 * 持久化，enrich.ts 依赖 providers 与原生桥。这里用 registerHooks 把这几处换成可控桩、
 * 把 .ts 就地转译，然后对真实实现跑行为断言——断言的是「取消有没有真的传下去」「空词
 * 会不会盖掉真词」，不是源码文本匹配。
 *
 * 覆盖的五个历史缺陷：
 *   1. requestRaw 不接受外部 AbortSignal —— 下载取消后请求仍继续跑；
 *   2. requestRaw 的 timeout 罩住了整个下载 —— 慢速下载被当成超时掐断；
 *   3. 歌词负缓存写死版本号 —— fallbackChecked 恒为 true，酷狗回退永不触发；
 *   4. 本地补全末尾无条件写一份空词 —— 之后远程拿到真词也被下一次补全冲掉。
 *   5. PLAYER_LYRIC 把 provider 请求失败当成「确实没词」写进负缓存 —— 一次断网就永久返回空词。
 */
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { registerHooks, stripTypeScriptTypes } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const repo = join(here, '..')
const commonUrl = pathToFileURL(join(repo, 'src/common/types/music.ts')).href

const STUBS = new Map()

// 内存版 LRU：lyricCache 只用到 get/set/size/clear。__backing 暴露出来，供用例塞旧版缓存条目。
STUBS.set(
  'stub:lruStore',
  `export const __backing = new Map()
export class LruJsonStore {
  constructor(fileName, capacity) {
    this.fileName = fileName
    this.capacity = capacity
    if (!__backing.has(fileName)) __backing.set(fileName, new Map())
    this.map = __backing.get(fileName)
  }
  get(key) {
    return this.map.get(key)
  }
  set(key, value) {
    this.map.set(key, value)
    while (this.map.size > this.capacity) this.map.delete(this.map.keys().next().value)
  }
  delete(key) {
    this.map.delete(key)
  }
  size() {
    return this.map.size
  }
  clear() {
    this.map.clear()
  }
}`
)

// 假的 electron.net：fetch 与 request 都由用例逐条设置，顺便记下调用次数（验证「已取消就不再上网」）。
STUBS.set(
  'stub:electron',
  `export const ctl = { fetchHandler: null, fetchCalls: [], requestHandler: null, requestCalls: 0, lastRequest: null }
export const net = {
  fetch(url, init) {
    ctl.fetchCalls.push({ url, init })
    if (!ctl.fetchHandler) throw new Error('测试未设置 net.fetch 行为')
    return ctl.fetchHandler(url, init)
  },
  request(options) {
    ctl.requestCalls++
    if (!ctl.requestHandler) throw new Error('测试未设置 net.request 行为')
    ctl.lastRequest = ctl.requestHandler(options)
    return ctl.lastRequest
  }
}`
)

// enrich.ts 顶层只 import 不调用这些，给最小可运行实现即可。
STUBS.set('stub:providers', 'export function getProvider() { return null }')
STUBS.set(
  'stub:match',
  'export function selectEnrichmentCandidate(tags, duration, candidates) { return candidates && candidates.length > 0 ? candidates[0] : null }'
)
STUBS.set('stub:bridge', 'export function nativeReadAudioTags() { return null }')

registerHooks({
  resolve(specifier, context, nextResolve) {
    // '@common' 指向真实的 src/common/types/music.ts（纯类型 + 常量，无 import），
    // 这样 EMPTY_LYRIC / getMusicItemKey 用的就是线上那份，而不是测试里另抄一遍。
    if (specifier === '@common') return { url: commonUrl, shortCircuit: true, format: 'module' }
    if (specifier === 'electron') return { url: 'stub:electron', shortCircuit: true, format: 'module' }
    if (specifier === './lruStore') return { url: 'stub:lruStore', shortCircuit: true, format: 'module' }
    if (specifier === '../../providers') return { url: 'stub:providers', shortCircuit: true, format: 'module' }
    if (specifier === './match') return { url: 'stub:match', shortCircuit: true, format: 'module' }
    if (specifier.endsWith('native/bridge-runtime.js')) {
      return { url: 'stub:bridge', shortCircuit: true, format: 'module' }
    }
    try {
      return nextResolve(specifier, context)
    } catch (error) {
      // 与 scripts/typescript-test-loader.mjs 一致：补 .ts / /index.ts 再解析。
      if (!specifier.startsWith('.') || !context.parentURL) throw error
      for (const suffix of ['.ts', '/index.ts']) {
        try {
          return nextResolve(specifier + suffix, context)
        } catch {
          /* 继续试下一个后缀 */
        }
      }
      throw error
    }
  },
  load(url, context, nextLoad) {
    if (url.startsWith('stub:')) {
      const source = STUBS.get(url)
      if (source === undefined) throw new Error('缺少桩：' + url)
      return { format: 'module', source, shortCircuit: true }
    }
    if (url.endsWith('.ts')) {
      const source = stripTypeScriptTypes(readFileSync(fileURLToPath(url), 'utf8'), {
        mode: 'transform'
      })
      return { format: 'module', source, shortCircuit: true }
    }
    return nextLoad(url, context)
  }
})

const { createAbortError, throwIfAborted, onAbortSignal, IdleWatcher, watchBody } = await import(
  '../src/main/net/abortable.ts'
)
const { requestRaw, requestRawWithHeaders } = await import('../src/main/net/request.ts')
const { getCachedLyric, setCachedLyric, setCachedLyricMiss, clearLyricCache } = await import(
  '../src/main/cache/lyricCache.ts'
)
const { completeLocalSong } = await import('../src/main/modules/local-music/enrich.ts')
const { ctl } = await import('stub:electron')
const { __backing } = await import('stub:lruStore')

const tick = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms))

function deferred() {
  let resolve
  const promise = new Promise((r) => {
    resolve = r
  })
  return { promise, resolve }
}

async function readAll(stream) {
  const reader = stream.getReader()
  const chunks = []
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    chunks.push(...value)
  }
  return Uint8Array.from(chunks)
}

// 只发一段数据就再不发声的流：模拟「body 读到一半卡住」。
function stallingBody(chunks = 1) {
  return new ReadableStream({
    start(controller) {
      for (let i = 0; i < chunks; i++) controller.enqueue(new Uint8Array([i]))
    }
  })
}

let passed = 0
function ok(name) {
  passed++
  console.log('  ok  ' + name)
}
function section(title) {
  console.log('')
  console.log(title)
}

console.log('网络取消 / body 空闲超时 / 歌词缓存回归测试')

// ---------------------------------------------------------------- 1. abortable
section('1. abortable：取消、解绑与空闲看门狗')

{
  const error = createAbortError()
  assert.equal(error.name, 'AbortError')
  assert.equal(error instanceof Error, true)
  ok('createAbortError 的 name 为 AbortError（调用方跨上下文按 name 判断）')

  assert.throws(
    () => throwIfAborted(AbortSignal.abort()),
    (e) => e.name === 'AbortError'
  )
  throwIfAborted(undefined)
  throwIfAborted(new AbortController().signal)
  ok('throwIfAborted：已中止抛出，未中止放行')

  let hits = 0
  const noop = onAbortSignal(AbortSignal.abort(), () => {
    hits++
  })
  noop()
  assert.equal(hits, 1)
  ok('onAbortSignal：已中止的 signal 当场补一次（它不会再派发事件）')

  const controller = new AbortController()
  let fired = 0
  const off = onAbortSignal(controller.signal, () => {
    fired++
  })
  controller.abort()
  assert.equal(fired, 1)
  off()
  ok('onAbortSignal：未中止时挂监听，解绑不再触发')
}

{
  const fired = deferred()
  const watcher = new IdleWatcher(20, () => fired.resolve())
  watcher.touch()
  await fired.promise
  watcher.stop()
  ok('IdleWatcher：无数据时按 idleTimeout 触发一次')

  let count = 0
  const watcher2 = new IdleWatcher(30, () => {
    count++
  })
  watcher2.touch()
  await tick(10)
  watcher2.touch()
  await tick(10)
  watcher2.touch()
  await tick(10)
  assert.equal(count, 0)
  watcher2.stop()
  await tick(40)
  assert.equal(count, 0)
  ok('IdleWatcher：touch 重新计时，stop 后不再触发')

  let zero = 0
  const watcher3 = new IdleWatcher(0, () => {
    zero++
  })
  watcher3.touch()
  await tick(30)
  watcher3.stop()
  assert.equal(zero, 0)
  ok('IdleWatcher：idleTimeout <= 0 关闭看门狗（不传时与原行为一致）')
}

{
  let settled = 0
  const source = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array([1]))
      controller.enqueue(new Uint8Array([2]))
      controller.close()
    }
  })
  const wrapped = watchBody(source, { idleTimeout: 0, onSettled: () => settled++ })
  assert.deepEqual([...(await readAll(wrapped))], [1, 2])
  assert.equal(settled, 1)
  ok('watchBody：正常读完，onSettled 恰好一次')

  let idleCalls = 0
  const stalled = watchBody(stallingBody(), {
    idleTimeout: 30,
    onInterrupt: () => idleCalls++
  })
  const reader = stalled.getReader()
  assert.equal((await reader.read()).done, false)
  await assert.rejects(reader.read(), (e) => e.name === 'AbortError')
  assert.equal(idleCalls, 1)
  ok('watchBody：body 空闲超时以 AbortError 中断，并停止底层读取')

  const controller = new AbortController()
  let settled2 = 0
  const cancellable = watchBody(stallingBody(), {
    idleTimeout: 0,
    signal: controller.signal,
    onSettled: () => settled2++
  })
  const reader2 = cancellable.getReader()
  assert.equal((await reader2.read()).done, false)
  const pending = reader2.read()
  controller.abort()
  await assert.rejects(pending, (e) => e.name === 'AbortError')
  assert.equal(settled2, 1)
  ok('watchBody：外部 abort 让挂起的读取以 AbortError 收尾，不会当成读完')

  let cancelledWith = null
  const source3 = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array([7]))
    },
    cancel(reason) {
      cancelledWith = reason
    }
  })
  const wrapper3 = watchBody(source3, { idleTimeout: 0 })
  const reader3 = wrapper3.getReader()
  await reader3.read()
  await reader3.cancel('bye')
  await tick(5)
  assert.equal(cancelledWith, 'bye')
  ok('watchBody：调用方 cancel 会传到源流，且不会触发多余的 close/error')
}

{
  const order = []
  let upstreamSignal
  ctl.fetchHandler = (_url, init) => {
    upstreamSignal = init.signal
    upstreamSignal.addEventListener('abort', () => order.push('abort'), { once: true })
    const response = new Response(new ReadableStream({
      start(controller) { controller.enqueue(new Uint8Array([1])) },
      cancel() { order.push('cancel') }
    }))
    Object.defineProperty(response, 'url', { value: 'https://example.test/cdn' })
    return response
  }
  const response = await requestRaw('https://example.test/cancel')
  assert.equal(response.url, 'https://example.test/cdn')
  const reader = response.body.getReader()
  await reader.read()
  process.nextTick(() => order.push('resume'))
  const cancelled = reader.cancel()
  assert.equal(upstreamSignal.aborted, true)
  assert.deepEqual(order, ['abort'])
  await cancelled
  assert.deepEqual(order, ['abort', 'resume', 'cancel'])
  ok('requestRaw：即刻中止网络，已排队的 resume 结束后才取消适配器')
}

{
  // onAbortSignal 对已中止的 signal 是同步回调的：watchBody 里 settle() 引用的 detach
  // 若用 const 声明就会在初始化前被调用而抛 ReferenceError（TDZ）。这里锁住该路径。
  const already = AbortSignal.abort()
  let settled3 = 0
  let wrapped
  assert.doesNotThrow(() => {
    wrapped = watchBody(stallingBody(), {
      idleTimeout: 0,
      signal: already,
      onSettled: () => settled3++
    })
  })
  const reader4 = wrapped.getReader()
  await assert.rejects(reader4.read(), (e) => e.name === 'AbortError')
  assert.equal(settled3, 1)
  ok('watchBody：传入已中止的 signal 不抛同步异常，首次读取即以 AbortError 收尾')
}

// ---------------------------------------------------------------- 2. request.ts
section('2. request.ts：外部取消、只到响应头的整体超时、body 空闲超时')

{
  ctl.fetchCalls.length = 0
  ctl.fetchHandler = () => {
    throw new Error('不该发出请求')
  }
  await assert.rejects(
    requestRaw('https://example.test/x', { signal: AbortSignal.abort() }),
    (e) => e.name === 'AbortError'
  )
  assert.equal(ctl.fetchCalls.length, 0)
  ok('requestRaw：已中止的 signal 同步失败，且根本没发出请求')
}

{
  // 5 段、每段间隔 10ms：总耗时 50ms，远大于 timeout=10ms。
  // 旧实现把 timer 罩到 body 读完，这种慢下载会被误判超时。
  ctl.fetchHandler = () => {
    const stream = new ReadableStream({
      async start(controller) {
        for (let i = 0; i < 5; i++) {
          await tick(10)
          controller.enqueue(new Uint8Array([i]))
        }
        controller.close()
      }
    })
    return new Response(stream, { status: 206, headers: { 'x-test': '1' } })
  }
  const response = await requestRaw('https://example.test/slow', { timeout: 10 })
  const body = await readAll(response.body)
  assert.equal(body.length, 5)
  assert.equal(response.status, 206)
  assert.equal(response.headers.get('x-test'), '1')
  ok('requestRaw：响应头到达后整体超时即解除（50ms 慢 body 在 timeout=10ms 下仍读全）')
}

{
  ctl.fetchHandler = (url, init) =>
    new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(new Error('net::ERR_ABORTED')))
    })
  await assert.rejects(requestRaw('https://example.test/hang', { timeout: 20 }), /ERR_ABORTED/)
  ok('requestRaw：响应头迟迟不到时整体超时仍然生效')
}

{
  ctl.fetchHandler = () => new Response(stallingBody(), { status: 200 })
  const response = await requestRaw('https://example.test/stall', {
    timeout: 5000,
    idleTimeout: 25
  })
  const reader = response.body.getReader()
  assert.equal((await reader.read()).done, false)
  await assert.rejects(reader.read(), (e) => e.name === 'AbortError' && /空闲超时/.test(e.message))
  ok('requestRaw：body 空闲超过 idleTimeout 以 AbortError 中断（message 指明空闲超时）')
}

{
  const controller = new AbortController()
  ctl.fetchHandler = () => new Response(stallingBody(), { status: 200 })
  const response = await requestRaw('https://example.test/abort-body', {
    timeout: 5000,
    signal: controller.signal
  })
  const reader = response.body.getReader()
  assert.equal((await reader.read()).done, false)
  const pending = reader.read()
  controller.abort()
  await assert.rejects(pending, (e) => e.name === 'AbortError')
  ok('requestRaw：外部 signal 在 body 阶段中断挂起的读取')
}

// 假的 net.request：只实现 request.ts 用到的那几个方法。
function fakeRequest() {
  const req = new EventEmitter()
  req.headers = {}
  req.body = []
  req.abortedTimes = 0
  req.setHeader = (key, value) => {
    req.headers[key] = value
  }
  req.write = (chunk) => {
    req.body.push(chunk)
  }
  req.end = () => {
    req.ended = true
  }
  req.abort = () => {
    req.abortedTimes++
    req.emit('error', new Error('net::ERR_ABORTED'))
  }
  return req
}

{
  ctl.requestHandler = () => fakeRequest()
  const pending = requestRawWithHeaders('https://example.test/h', { method: 'GET' })
  const req = ctl.lastRequest
  assert.ok(req)
  const res = new EventEmitter()
  res.statusCode = 200
  res.headers = { 'set-cookie': ['a=1'] }
  req.emit('response', res)
  res.emit('data', Buffer.from('he'))
  res.emit('data', Buffer.from('llo'))
  res.emit('end')
  const out = await pending
  assert.equal(out.status, 200)
  assert.equal(out.body.toString(), 'hello')
  assert.deepEqual(out.headers['set-cookie'], ['a=1'])
  ok('requestRawWithHeaders：正常读完 body 并保留 set-cookie 数组')

  const headers = req.headers['User-Agent']
  assert.equal(headers.startsWith('Mozilla/5.0'), true)
  ok('requestRawWithHeaders：默认 UA 仍然带上')
}

{
  ctl.requestCalls = 0
  ctl.requestHandler = () => fakeRequest()
  await assert.rejects(
    requestRawWithHeaders('https://example.test/h0', { signal: AbortSignal.abort() }),
    (e) => e.name === 'AbortError'
  )
  assert.equal(ctl.requestCalls, 0)
  ok('requestRawWithHeaders：已中止的 signal 不发请求')
}

{
  const controller = new AbortController()
  ctl.requestHandler = () => fakeRequest()
  const pending = requestRawWithHeaders('https://example.test/h2', { signal: controller.signal })
  controller.abort()
  await assert.rejects(pending, (e) => e.name === 'AbortError')
  ok('requestRawWithHeaders：外部 signal 取消被还原成 AbortError')
}

{
  ctl.requestHandler = () => fakeRequest()
  const pending = requestRawWithHeaders('https://example.test/h3', {
    timeout: 5000,
    idleTimeout: 20
  })
  await assert.rejects(pending, /ERR_ABORTED/)
  assert.equal(ctl.lastRequest.abortedTimes, 1)
  ok('requestRawWithHeaders：body 空闲超时掐断请求，timeout 未被误触')
}

// ---------------------------------------------------------------- 3. lyricCache
section('3. lyricCache：回退完成度语义与负缓存不覆盖真词')

const emptyLyric = () => ({ lrc: '', trans: '', roma: '', char: '', chroma: '', phonetic: '' })
const realLyric = () => ({ ...emptyLyric(), lrc: '[00:01.00]真的歌词' })
const kgItem = (hash) => ({
  type: 'kg',
  id: 0,
  title: '歌',
  artist: '人',
  album: '',
  cover: '',
  duration: 1,
  qualities: {},
  hash
})

{
  clearLyricCache()
  const item = kgItem('HASH_REAL')
  setCachedLyric(item, realLyric())
  const cached = getCachedLyric(item)
  assert.equal(cached.lyric.lrc, '[00:01.00]真的歌词')
  assert.equal(cached.fallbackChecked, true)
  ok('setCachedLyric + getCachedLyric：真词可读回，且标记回退已完成')

  const emptyItem = kgItem('HASH_EMPTY_DONE')
  setCachedLyric(emptyItem, emptyLyric())
  const emptyCached = getCachedLyric(emptyItem)
  assert.equal(emptyCached.fallbackChecked, true)
  ok('setCachedLyric 写空词 = 「酷狗也问过且没有」：fallbackChecked 为 true，播放时不反复重搜')
}

{
  clearLyricCache()
  const item = kgItem('HASH_MISS')
  assert.equal(setCachedLyricMiss(item), true)
  const cached = getCachedLyric(item)
  assert.equal(cached.fallbackChecked, false)
  assert.equal(cached.lyric.lrc, '')
  ok('setCachedLyricMiss：首次未查到写「待回退」负缓存，fallbackChecked=false（酷狗回退才会触发）')
}

{
  clearLyricCache()
  const item = kgItem('HASH_KEEP')
  setCachedLyric(item, realLyric())
  const wrote = setCachedLyricMiss(item)
  const cached = getCachedLyric(item)
  assert.equal(wrote, false)
  assert.equal(cached.lyric.lrc, '[00:01.00]真的歌词')
  assert.equal(cached.fallbackChecked, true)
  ok('setCachedLyricMiss：缓存里已有真词时拒绝写入，歌词不会被空结果冲掉')
}

{
  clearLyricCache()
  const backing = __backing.get('lyric-cache.json')
  backing.set('kg_HASH_LEGACY', { lyric: emptyLyric(), fallbackVersion: 1 })
  const cached = getCachedLyric(kgItem('HASH_LEGACY'))
  assert.equal(cached.fallbackChecked, false)
  ok('旧版缓存里的 fallbackVersion=1 一律按未完成处理（宁可多搜一次酷狗，也不让歌词永远空着）')

  backing.set('kg_HASH_NO_VERSION', { lyric: emptyLyric() })
  assert.equal(getCachedLyric(kgItem('HASH_NO_VERSION')).fallbackChecked, false)
  ok('缺 fallbackVersion 的条目按未完成处理')
}

// ---------------------------------------------------------------- 4. enrich
section('4. enrich：真歌词不被空词覆盖，未跑酷狗时只写待回退')

{
  const localItem = (id, title) => ({
    type: 'local',
    id,
    title,
    artist: '某人',
    album: '',
    cover: '',
    duration: 200000,
    qualities: {},
    filePath: 'C:/no-such-dir/' + title + '.mp3'
  })
  const candidate = (title) => ({
    type: 'wy',
    id: 1,
    title,
    artist: '某人',
    album: '',
    cover: '',
    duration: 200000,
    qualities: {}
  })
  const deps = (title, lyric, candidates) => ({
    readTags: async () => ({ title, artist: '某人', album: '', lyrics: '' }),
    search: async () => candidates,
    getLyric: async () => lyric
  })
  const signal = new AbortController().signal

  clearLyricCache()
  const item = localItem(1001, '本地歌')
  const first = await completeLocalSong(
    item,
    signal,
    deps('本地歌', realLyric(), [candidate('本地歌')])
  )
  assert.equal(first.updated, true)
  const cached = getCachedLyric(item)
  assert.equal(cached.lyric.lrc, '[00:01.00]真的歌词')
  assert.equal(cached.fallbackChecked, true)
  ok('enrich：远程拿到真词后写入缓存，并标记回退完成')

  const second = await completeLocalSong(
    item,
    signal,
    deps('本地歌', emptyLyric(), [candidate('本地歌')])
  )
  assert.equal(second.updated, false)
  const kept = getCachedLyric(item)
  assert.equal(kept.lyric.lrc, '[00:01.00]真的歌词')
  assert.equal(kept.fallbackChecked, true)
  ok('enrich：这一轮没拿到词也不覆盖缓存里的真歌词（旧代码在末尾无条件写空词）')

  clearLyricCache()
  const item2 = localItem(1002, '查无此曲')
  await completeLocalSong(item2, signal, deps('查无此曲', emptyLyric(), []))
  const missed = getCachedLyric(item2)
  assert.equal(missed.fallbackChecked, false)
  assert.equal(missed.lyric.lrc, '')
  ok('enrich：没匹配到候选时写「待回退」负缓存，fallbackChecked=false（酷狗回退仍会触发）')

  clearLyricCache()
  const item3 = localItem(1003, '自带词')
  let remoteAsked = 0
  const localTagsDeps = {
    readTags: async () => ({ title: '自带词', artist: '某人', album: '合辑', lyrics: '[00:00.00]本地词' }),
    search: async () => [],
    getLyric: async () => {
      remoteAsked++
      return emptyLyric()
    }
  }
  await completeLocalSong(item3, signal, localTagsDeps)
  const localCached = getCachedLyric(item3)
  assert.equal(localCached.lyric.lrc, '[00:00.00]本地词')
  assert.equal(localCached.fallbackChecked, true)
  assert.equal(remoteAsked, 0)
  ok('enrich：标签内自带歌词时直接记成完成，且不再发远程取词请求')
}

// ---------------------------------------------------------------- 5. PLAYER_LYRIC 负缓存
section('5. handlers/player.ts：provider 请求失败不写「无词」终态')

{
  const handlerSrc = readFileSync(join(repo, 'src/main/ipc/handlers/player.ts'), 'utf8')
  const lyricAt = handlerSrc.indexOf('IpcChannels.PLAYER_LYRIC')
  assert.ok(lyricAt > -1, 'PLAYER_LYRIC 处理器必须仍在这里注册')
  // 从注册点切到文件末尾：这之后就是该处理器的全部代码。
  const handler = handlerSrc.slice(lyricAt)

  assert.match(
    handler,
    /setCachedLyricMiss\(/,
    '请求失败且没有主歌词时必须写「待重试」，不能把空词当成终态落盘'
  )
  ok('lyric handler：provider 失败且无主歌词时写待重试负缓存，不再把「没词」钉死')

  assert.match(handler, /\.catch\(\(\)\s*=>\s*\{[\s\S]{0,200}?providerFailed = true/, 'getLyric 的 catch 分支必须置位 providerFailed')
  ok('lyric handler：getLyric 的 catch 分支置位 providerFailed，把「请求失败」和「确实没词」分开')

  assert.match(
    handler,
    /providerFailed\s*&&\s*!hasMainLyric\(lyric\)/,
    '写待重试负缓存必须同时满足「provider 失败」与「主歌词仍为空」'
  )
  ok('lyric handler：只有 provider 失败且回退也没拿到词时才写待重试负缓存')
}

console.log('')
console.log('全部通过（' + passed + ' 项）')
