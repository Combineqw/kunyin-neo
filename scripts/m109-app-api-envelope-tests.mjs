/**
 * M109（2026-12-20 紧急修复）：/app/* 私有协议加密信封客户端回归守卫。
 *
 * 背景：服务端已强制 /app/* 走「X25519 握手 → 会话 → 逐请求封包」的加密信封，明文 POST 一律
 * 被网关回 HTTP 403 空 body，导致卡密校验报「格式异常/未激活」、内建取链全部「获取播放地址失败」。
 *
 * 第 0 节是判据：断言生产源码/打包配置确实接了加密信封与原生模块，且推广音频拦截先于原生解析；
 * 第 1 节离线测试 AppApiEngine 状态机（假 native + 假 transport）：单飞握手、封包头、
 * 会话失效重握手、时钟偏移校准、非 2xx 带业务体、未回加密信封报错、明文降级、路径归一化；
 * 第 2 节用真实原生模块（若存在）验证 isConfigured 与握手报文可构造；
 * 第 3 节（可选 M109_LIVE=1）对真实服务端做一次握手 + 无效占位卡密判负，不读取任何本机凭据。
 *
 * 负向对照（NC-177）：M109_FIXTURE_ROOT 指向去掉 `needHandshake` 重握手分支的副本时第 1 节变红。
 */
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
// M109_FIXTURE_ROOT 只替换引擎源码与原生模块（供 NC 负向对照注入故障）；生产接线判据始终读真实仓库
const fixtureRoot = process.env.M109_FIXTURE_ROOT ?? root
const read = (rel) => readFileSync(path.join(root, rel), 'utf8')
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

// ───────────────────────── 0. 判据：生产接线 ─────────────────────────
await check('主进程入口启动时初始化 appApi 客户端（先于 applyProxy/checkOnStartup）', () => {
  const index = read('src/main/index.ts')
  assert.match(index, /import \{ initAppApiClient \} from '\.\/net\/appApi'/)
  const initPos = index.indexOf('initAppApiClient()')
  assert.ok(initPos > 0, 'initAppApiClient() 未被调用')
  assert.ok(initPos < index.indexOf('void applyProxy()'), 'appApi 初始化须早于 applyProxy')
  assert.ok(initPos < index.indexOf('void checkOnStartup()'), 'appApi 初始化须早于 checkOnStartup')
  assert.match(index, /initAppApiClient\(\)/)
})

await check('卡密校验、取链、Apple Music、QQ 音乐云均改走加密信封命名空间，不再明文直连 /app/*', () => {
  const manager = read('src/main/auth/manager.ts')
  assert.match(manager, /import \* as appApi from '\.\.\/net\/appApi'/)
  assert.match(manager, /appApi\.appApiPostJson<[^>]+>\(\s*CHECK_AUTH_PATH/)
  assert.match(manager, /const CHECK_AUTH_PATH = '\/app\/checkAuth'/)
  assert.ok(!/requestRaw\(CHECK_AUTH_URL/.test(manager), '卡密校验不得退回明文 requestRaw')

  const getUrl = read('src/main/providers/getUrl.ts')
  assert.match(getUrl, /import \* as appApi from '\.\.\/net\/appApi'/)
  assert.match(getUrl, /appApi\.appApiPostJson<GetUrlResponse>\(\s*new URL\(GET_URL_ENDPOINT\)\.pathname/)
  assert.ok(!/requestJson<GetUrlResponse>\(GET_URL_ENDPOINT/.test(getUrl), '取链不得退回明文 requestJson')

  const am = read('src/main/providers/am/api.ts')
  assert.match(am, /import \* as appApi from '\.\.\/\.\.\/net\/appApi'/)
  assert.match(am, /appApi\.appApiPostJson<AmResponse>/)
  assert.match(am, /path\.startsWith\('\/music\/'\)\) return `\/app\/\$\{path\.slice\('\/music\/'\.length\)\}`/)

  const qqc = read('src/main/providers/qqc/index.ts')
  assert.match(qqc, /import \* as appApi from '\.\.\/\.\.\/net\/appApi'/)
  assert.match(qqc, /appApiPostJson<QqcSearchResponse>\(SEARCH_PATH/)
  assert.match(qqc, /const SEARCH_PATH = '\/app\/search'/)
  assert.ok(!qqc.includes('c.wwwweb.top/music/search'), 'qqc 不得再打旧明文 /music/search')
})

await check('推广音频拦截位于原生解析/平台分支之前（否则会被当作真实地址返回）', () => {
  const getUrl = read('src/main/providers/getUrl.ts')
  const promoGuard = getUrl.indexOf('isBackendPromoUrl(resp.url)')
  const nativeParse = getUrl.indexOf('nativeParseMediaInfoResponse<MediaInfoResult>')
  const qishui = getUrl.indexOf('parseQishuiEncryption(resp)')
  assert.ok(promoGuard > 0, '缺少推广音频拦截')
  assert.ok(promoGuard < nativeParse, '推广音频拦截必须先于 nativeParseMediaInfoResponse')
  assert.ok(promoGuard < qishui, '推广音频拦截必须先于汽水加密分支')
  assert.match(getUrl, /cdn-img\.gitcode\.com/)
})

await check('原生协议模块随包：resources/native 进 files 白名单并 asarUnpack', () => {
  const yml = read('electron-builder.yml')
  assert.match(yml, /asarUnpack:\n(?:  .*\n)*  - resources\/native\/\*\.node/)
  assert.equal(yml.split("'resources/native/**'").length - 1, 4, '顶层与 win/mac/linux 四处 files 都要带 resources/native/**')
  const appApi = read('src/main/net/appApi.ts')
  assert.match(appApi, /app\.asar\.unpacked', 'resources', 'native'/)
  assert.match(appApi, /KUNYIN_PROTO_NATIVE_PATH/)
  assert.match(appApi, /requestBufferWithMeta/)
})

// ───────────────────────── 1. 离线引擎测试 ─────────────────────────
const engineUrl = pathToFileURL(path.join(fixtureRoot, 'src/main/net/appApiEngine.ts')).href
const engine = await import(engineUrl)
const { AppApiEngine, AppApiError, normalizeAppEndpoint, parseAppApiJson } = engine

/** 可编程假原生模块：记录调用，按队列脚本应答 */
function makeFakeNative(options = {}) {
  const calls = { init: 0, buildHandshake: 0, completeHandshake: 0, seal: 0, open: 0, clear: 0, syncClock: [] }
  let valid = false
  let session = 'none'
  const native = {
    configured: options.configured ?? true,
    isConfigured() { return native.configured },
    isAsarPinConfigured() { return false },
    getPlatform() { return 'windows' },
    init() { calls.init++; return true },
    hasValidSession() { return valid },
    clearSession() { calls.clear++; valid = false; session = 'none' },
    syncClock(server, local) { calls.syncClock.push([server, local]); },
    buildHandshake(now) { calls.buildHandshake++; return JSON.stringify({ protoVer: 1, ts: now, session }) },
    completeHandshake(nonce, ciphertext) {
      calls.completeHandshake++
      if (options.rejectHandshake) return false
      valid = true
      return true
    },
    sealRequest(method, pathname, rawQuery, plaintext, now) {
      calls.seal++
      if (options.sealFails && options.sealFails > 0) { options.sealFails--; return null }
      const header = Buffer.from(JSON.stringify({ 'X-Proto-Ver': '1', 'X-Sid': 'sid-' + session, 'X-Method': method, 'X-Path': pathname + (rawQuery ? '?' + rawQuery : '') }))
      const len = Buffer.alloc(2); len.writeUInt16BE(header.length, 0)
      const body = Buffer.concat([Buffer.from('SEALED:'), plaintext])
      return Buffer.concat([len, header, body])
    },
    openResponse(method, pathname, rawQuery, status, nonce, ciphertext) {
      calls.open++
      if (options.openFails) return null
      const text = ciphertext.toString('utf8')
      if (!text.startsWith('ENC:')) return null
      return Buffer.from(text.slice(4), 'utf8')
    }
  }
  return { native, calls }
}

function makeTransport(handler) {
  const requests = []
  const transport = async (url, options) => {
    requests.push({ url, ...options })
    return await handler(url, options, requests.length)
  }
  return { transport, requests }
}

const sealedResponse = (obj, nonce = 'resp-nonce') => ({
  status: 200,
  headers: { 'x-encrypted': '1', 'x-nonce': nonce },
  body: Buffer.from('ENC:' + JSON.stringify(obj), 'utf8')
})

await check('握手单飞：并发请求只握手一次，封包携带 X-Proto-Ver/X-Sid/X-Method/X-Path 并解密响应', async () => {
  const { native, calls } = makeFakeNative()
  const { transport, requests } = makeTransport(async (url) => {
    await sleep(5)
    if (url.endsWith('/app/handshake')) return { status: 200, headers: {}, body: Buffer.from(JSON.stringify({ code: 200, nonce: 'n1', ciphertext: 'ct1' })) }
    return sealedResponse({ code: 200, url: 'https://example.invalid/real.mp3', echo: url })
  })
  const eng = new AppApiEngine({ baseUrl: 'https://c.wwwweb.top', native, transport, now: () => 1_700_000_000_000 })
  const [a, b] = await Promise.all([
    eng.request('POST', '/app/getUrl', JSON.stringify({ x: 1 })),
    eng.request('POST', '/app/search?q=刀剑如梦', JSON.stringify({ y: 2 }))
  ])
  const handshakes = requests.filter((r) => r.url.endsWith('/app/handshake'))
  assert.equal(handshakes.length, 1, '并发请求应共用同一次握手')
  assert.equal(handshakes[0].method, 'POST')
  assert.equal(handshakes[0].headers['Content-Type'], 'application/json')
  assert.equal(calls.completeHandshake, 1)
  const sealedReqs = requests.filter((r) => !r.url.endsWith('/app/handshake'))
  assert.equal(sealedReqs.length, 2)
  for (const r of sealedReqs) {
    assert.equal(r.headers['X-Proto-Ver'], '1', '封包头须原样带上')
    assert.equal(r.headers['X-Sid'], 'sid-none')
    assert.equal(r.headers['Content-Type'], 'application/octet-stream')
    assert.equal(r.headers.Accept, 'application/octet-stream, application/json')
    assert.ok(Buffer.isBuffer(r.body) && r.body.toString('utf8').startsWith('SEALED:'), '请求体须为封包密文帧')
  }
  assert.equal(sealedReqs[0].headers['X-Path'], '/app/getUrl')
  assert.equal(
    sealedReqs[1].headers['X-Path'],
    '/app/search?q=' + encodeURIComponent('刀剑如梦'),
    '查询串须随封包路径透传（new URL 会做百分号编码，服务端按原始 query 验签）'
  )
  assert.equal(a.encrypted, true)
  assert.deepEqual(JSON.parse(a.text).url, 'https://example.invalid/real.mp3')
  assert.deepEqual(JSON.parse(b.text).echo, 'https://c.wwwweb.top/app/search?q=' + encodeURIComponent('刀剑如梦'))
})

await check('会话失效（401 + needHandshake）重新握手并重发成功；有效会话不重复握手', async () => {
  const { native, calls } = makeFakeNative()
  let business = 0
  const { transport, requests } = makeTransport(async (url, options) => {
    if (url.endsWith('/app/handshake')) return { status: 200, headers: {}, body: Buffer.from(JSON.stringify({ code: 200, nonce: 'n', ciphertext: 'c' })) }
    business++
    if (business === 1) return { status: 401, headers: {}, body: Buffer.from(JSON.stringify({ needHandshake: true })) }
    return sealedResponse({ code: 200, ok: true })
  })
  const eng = new AppApiEngine({ baseUrl: 'https://c.wwwweb.top', native, transport })
  const res = await eng.request('POST', '/app/getUrl', '{}')
  assert.equal(res.status, 200)
  assert.equal(JSON.parse(res.text).ok, true)
  assert.equal(calls.completeHandshake, 2, '401 needHandshake 后必须强制重新握手')
  assert.equal(requests.filter((r) => r.url.endsWith('/app/handshake')).length, 2)
  assert.equal(business, 2)
  // 会话仍有效：后续请求不再握手
  await eng.request('POST', '/app/getUrl', '{}')
  assert.equal(calls.completeHandshake, 2, '有效会话不得每请求重握手')
})

await check('时钟偏移（401 + serverTime）校准后重发；握手 401 带 serverTime 同样校准重试', async () => {
  const { native, calls } = makeFakeNative()
  let handshakes = 0
  let business = 0
  const { transport } = makeTransport(async (url) => {
    if (url.endsWith('/app/handshake')) {
      handshakes++
      if (handshakes === 1) return { status: 401, headers: {}, body: Buffer.from(JSON.stringify({ serverTime: 1_700_000_123_000 })) }
      return { status: 200, headers: {}, body: Buffer.from(JSON.stringify({ code: 200, nonce: 'n', ciphertext: 'c' })) }
    }
    business++
    if (business === 1) return { status: 401, headers: {}, body: Buffer.from(JSON.stringify({ serverTime: 1_700_000_456_000 })) }
    return sealedResponse({ code: 200, ok: true })
  })
  const eng = new AppApiEngine({ baseUrl: 'https://c.wwwweb.top', native, transport, now: () => 1_700_000_000_000 })
  const res = await eng.request('POST', '/app/checkAuth', '{"authst":"x"}')
  assert.equal(res.status, 200)
  assert.deepEqual(calls.syncClock, [[1_700_000_123_000, 1_700_000_000_000], [1_700_000_456_000, 1_700_000_000_000]])
  assert.equal(handshakes, 2)
  assert.equal(business, 2)
})

await check('非 2xx 且未回加密信封：引擎保留 status，parseAppApiJson 抛带 status/body 的 AppApiError（403 空体不误报格式异常）', async () => {
  const { native, calls } = makeFakeNative()
  const { transport } = makeTransport(async (url) => {
    if (url.endsWith('/app/handshake')) return { status: 200, headers: {}, body: Buffer.from(JSON.stringify({ code: 200, nonce: 'n', ciphertext: 'c' })) }
    return { status: 403, headers: {}, body: Buffer.alloc(0) }
  })
  const eng = new AppApiEngine({ baseUrl: 'https://c.wwwweb.top', native, transport })
  const raw = await eng.request('POST', '/app/getUrl', '{}')
  assert.equal(raw.status, 403)
  assert.equal(raw.encrypted, false)
  assert.throws(
    () => parseAppApiJson(raw),
    (error) => {
      assert.ok(error instanceof AppApiError)
      assert.equal(error.status, 403)
      assert.equal(error.message, '请求失败（HTTP 403）')
      return true
    }
  )
  assert.equal(calls.open, 0)
  // parseAppApiJson：403 带业务体（例如 {valid:false,message}）→ AppApiError 带 status 与 body
  assert.throws(
    () => parseAppApiJson({ status: 403, text: JSON.stringify({ valid: false, message: '卡密不存在' }), encrypted: false }),
    (error) => error instanceof AppApiError && error.status === 403 && error.message === '卡密不存在' && error.body.valid === false
  )
  // 200 非 JSON → 明确错误而不是 SyntaxError 泄漏
  assert.throws(() => parseAppApiJson({ status: 200, text: '<html>oops</html>', encrypted: false }), (error) => error instanceof AppApiError && /无法识别/.test(error.message))
  assert.deepEqual(parseAppApiJson({ status: 200, text: '{"valid":true}', encrypted: true }), { valid: true })
})

await check('加密启用时 2xx 未回 X-Encrypted 视为协议异常；响应缺 X-Nonce 或验签失败均报错', async () => {
  const { native } = makeFakeNative()
  const { transport } = makeTransport(async (url) => {
    if (url.endsWith('/app/handshake')) return { status: 200, headers: {}, body: Buffer.from(JSON.stringify({ code: 200, nonce: 'n', ciphertext: 'c' })) }
    return { status: 200, headers: {}, body: Buffer.from('{"code":200,"valid":true}') }
  })
  const eng = new AppApiEngine({ baseUrl: 'https://c.wwwweb.top', native, transport })
  await assert.rejects(eng.request('POST', '/app/checkAuth', '{}'), /未返回预期的加密信封响应/)

  const missingNonce = makeTransport(async (url) => {
    if (url.endsWith('/app/handshake')) return { status: 200, headers: {}, body: Buffer.from(JSON.stringify({ code: 200, nonce: 'n', ciphertext: 'c' })) }
    return { status: 200, headers: { 'x-encrypted': '1' }, body: Buffer.from('ENC:{}') }
  })
  const eng2 = new AppApiEngine({ baseUrl: 'https://c.wwwweb.top', native, transport: missingNonce.transport })
  await assert.rejects(eng2.request('POST', '/app/checkAuth', '{}'), /缺少 X-Nonce/)

  const openFails = makeFakeNative({ openFails: true })
  const fullHeaders = makeTransport(async (url) => {
    if (url.endsWith('/app/handshake')) return { status: 200, headers: {}, body: Buffer.from(JSON.stringify({ code: 200, nonce: 'n', ciphertext: 'c' })) }
    return { status: 200, headers: { 'x-encrypted': '1', 'x-nonce': 'resp-nonce' }, body: Buffer.from('ENC:{}') }
  })
  const eng3 = new AppApiEngine({ baseUrl: 'https://c.wwwweb.top', native: openFails.native, transport: fullHeaders.transport })
  await assert.rejects(eng3.request('POST', '/app/checkAuth', '{}'), /验签解密失败/)
})

await check('allowPlaintextFallback：握手失败/封包失败时引导类接口退回明文 JSON；无原生模块时走明文', async () => {
  const failing = makeFakeNative({ rejectHandshake: true })
  const { transport, requests } = makeTransport(async (url) => ({ status: 200, headers: {}, body: Buffer.from(JSON.stringify({ code: 200, from: url })) }))
  const eng = new AppApiEngine({ baseUrl: 'https://c.wwwweb.top', native: failing.native, transport })
  const res = await eng.request('POST', '/app/checkDesktopUpdate', '{"version":"1"}', { allowPlaintextFallback: true })
  assert.equal(res.encrypted, false)
  assert.equal(JSON.parse(res.text).from, 'https://c.wwwweb.top/app/checkDesktopUpdate')
  assert.equal(requests.at(-1).headers['Content-Type'], 'application/json')
  assert.equal(requests.at(-1).body.toString('utf8'), '{"version":"1"}')
  await assert.rejects(eng.request('POST', '/app/getUrl', '{}'), /安全会话建立失败/)

  const plainTransport = makeTransport(async (url, options) => ({ status: 200, headers: {}, body: Buffer.from(JSON.stringify({ code: 200, plain: true, ua: options.headers.Accept })) }))
  const engPlain = new AppApiEngine({ baseUrl: 'https://c.wwwweb.top', native: null, transport: plainTransport.transport })
  const out = await engPlain.request('POST', '/app/getUrl', '{"a":1}')
  assert.equal(JSON.parse(out.text).plain, true)
  assert.equal(plainTransport.requests[0].headers.Accept, 'application/json')
  // GET 不发送 body
  await engPlain.request('GET', '/app/getAppStatus', null)
  assert.equal(plainTransport.requests.at(-1).method, 'GET')
  assert.equal(plainTransport.requests.at(-1).body, undefined)
})

await check('路径归一化：/music/* → /app/*，绝对地址取路径，空值回落 fallback', () => {
  assert.equal(normalizeAppEndpoint('/music/search'), '/app/search')
  assert.equal(normalizeAppEndpoint('/music/key'), '/app/key')
  assert.equal(normalizeAppEndpoint('/music'), '/app')
  assert.equal(normalizeAppEndpoint('music/album?x=1'), '/app/album?x=1')
  assert.equal(normalizeAppEndpoint('https://c.wwwweb.top/music/artist?id=1'), '/app/artist?id=1')
  assert.equal(normalizeAppEndpoint('  '), '/app/key')
  assert.equal(normalizeAppEndpoint('', '/app/search'), '/app/search')
  assert.equal(normalizeAppEndpoint('/app/getUrl'), '/app/getUrl')
  assert.equal(normalizeAppEndpoint('/sync/v2/head'), '/sync/v2/head')
})

// ───────────────────────── 2. 真实原生模块（如存在） ─────────────────────────
const protoPath = process.env.M109_PROTO_PATH ?? path.join(fixtureRoot, 'resources/native/kunyin_proto-win32-x64.node')
if (existsSync(protoPath)) {
  await check('真实原生协议模块：导出齐全、已内置密钥、握手报文可构造且会话前拒绝封包', () => {
    const req = createRequire(protoPath)
    const native = req(protoPath)
    for (const name of ['isConfigured', 'isAsarPinConfigured', 'getPlatform', 'init', 'hasValidSession', 'clearSession', 'syncClock', 'buildHandshake', 'completeHandshake', 'sealRequest', 'openResponse']) {
      assert.equal(typeof native[name], 'function', '缺少导出 ' + name)
    }
    assert.equal(native.isConfigured(), true, '原生模块应已内置服务端公钥与 Proof 密钥')
    assert.equal(native.createRequire === undefined && typeof native.getPlatform(), 'string')
    assert.equal(native.init('00000000-0000-4000-8000-000000000000', '0.0.0-test', ''), true)
    native.clearSession()
    assert.equal(native.hasValidSession(Date.now()), false)
    const hs = native.buildHandshake(Date.now())
    const parsed = JSON.parse(hs)
    assert.equal(parsed.protoVer, 1)
    assert.ok(typeof parsed.clientPub === 'string' && parsed.clientPub.length > 20)
    assert.ok(typeof parsed.nonce === 'string' && parsed.nonce.length >= 8)
    assert.ok(typeof parsed.ciphertext === 'string' && parsed.ciphertext.length > 20)
    assert.equal(native.sealRequest('POST', '/app/getUrl', '', Buffer.from('{}'), Date.now()), null, '无会话时不得产出封包')
    const fakeEngine = new AppApiEngine({ baseUrl: 'https://c.wwwweb.top', native, transport: async () => ({ status: 500, headers: {}, body: Buffer.alloc(0) }) })
    assert.equal(fakeEngine.isCryptoEnabled(), true)
  })
} else {
  console.log('  skip 真实原生协议模块不存在: ' + protoPath)
}

// ───────────────────────── 3. 可选在线冒烟（M109_LIVE=1） ─────────────────────────
if (process.env.M109_LIVE === '1' && existsSync(protoPath)) {
  await check('在线冒烟：真实握手 + 加密信封调 /app/checkAuth（占位无效卡密）得到结构化判负', async () => {
    const req = createRequire(protoPath)
    const native = req(protoPath)
    native.init('00000000-0000-4000-8000-000000000000', '0.0.0-test', '')
    const transport = async (url, options) => {
      const response = await fetch(url, { method: options.method, headers: options.headers, body: options.body, signal: options.signal })
      const headers = {}
      response.headers.forEach((value, key) => { headers[key.toLowerCase()] = value })
      return { status: response.status, headers, body: Buffer.from(await response.arrayBuffer()) }
    }
    const eng = new AppApiEngine({ baseUrl: 'https://c.wwwweb.top', native, transport })
    const result = await eng.request('POST', '/app/checkAuth', JSON.stringify({ authst: '0000-invalid-probe' }))
    assert.equal(result.status, 200)
    assert.equal(result.encrypted, true)
    const body = JSON.parse(result.text)
    assert.equal(body.valid, false)
    assert.equal(typeof body.message, 'string')
    console.log('       live checkAuth(placeholder) -> ' + JSON.stringify(body))
  })
}

console.log(`M109 appApi 加密信封：${passed} 通过，${failed} 失败`)
process.exit(failed === 0 ? 0 : 1)
