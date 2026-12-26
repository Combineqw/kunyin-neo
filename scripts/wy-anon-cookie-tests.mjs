// 网易云匿名 Cookie（R-07）：纯函数对拍上游规则 + 离线模拟 HTTP 桩测试完整缓存/刷新/并发去重生命周期。
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { registerHooks, stripTypeScriptTypes } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'

const repoRoot = resolve(import.meta.dirname, '..')
const tempDir = mkdtempSync(join(tmpdir(), 'wy-anon-cookie-'))
globalThis.__wyAnon = { dir: tempDir, requests: [], responses: [] }

const stubRequest = `export function requestRawWithHeaders(url, init) {
  globalThis.__wyAnon.requests.push({ url, body: init.body, cookie: init.headers.Cookie })
  const next = globalThis.__wyAnon.responses.shift()
  if (!next) throw new Error('no stubbed response left for ' + url)
  return Promise.resolve({ body: Buffer.from(JSON.stringify(next.body || next), 'utf-8'), headers: next.headers || {} })
}
export async function requestJson() { throw new Error('not expected') }`
const stubPaths = `import { join } from 'node:path'
export function appDataPath(...parts) { return join(globalThis.__wyAnon.dir, ...parts) }`

registerHooks({
  resolve(specifier, context, next) {
    if (specifier.endsWith('/net/request') || specifier === '../net/request') {
      return { url: 'data:text/javascript,' + encodeURIComponent(stubRequest), shortCircuit: true }
    }
    if (specifier === '../core/paths') {
      return { url: 'data:text/javascript,' + encodeURIComponent(stubPaths), shortCircuit: true }
    }
    try { return next(specifier, context) } catch {
      for (const s of ['.ts', '.js']) { try { return next(specifier + s, context) } catch {} }
      throw new Error('resolve ' + specifier)
    }
  },
  load(url, context, next) {
    if (url.startsWith('data:')) return { format: 'module', shortCircuit: true, source: decodeURIComponent(url.slice('data:text/javascript,'.length)) }
    if (url.endsWith('.ts')) return { format: 'module', shortCircuit: true, source: stripTypeScriptTypes(readFileSync(fileURLToPath(url), 'utf8'), { mode: 'transform' }) }
    return next(url, context)
  }
})

const m = await import(pathToFileURL(join(repoRoot, 'src/main/crypto/netease.ts')).href)
let passed = 0, failed = 0
async function check(name, fn) {
  try { await fn(); passed++; console.log('  ok   ' + name) }
  catch (e) { failed++; console.log('  FAIL ' + name + ' -> ' + (e?.message || e)) }
}
const st = globalThis.__wyAnon

await check('设备指纹用户名与纯函数规则对齐上游（52 位大写 hex、32 位 md5 编码、MUSIC_A 优先、提前 24h 刷新）', () => {
  const id = m.generateAnonymousDeviceId()
  assert.match(id, /^[0-9A-F]{52}$/)
  assert.ok(m.isValidAnonymousDeviceId(id))
  assert.ok(!m.isValidAnonymousDeviceId('abc'))
  const uname = Buffer.from(m.buildAnonymousUsername(id), 'base64').toString('utf-8')
  assert.ok(uname.startsWith(id + ' '))
  const now = 1700000000000
  const rec = m.parseAnonRegisterCookie(['MUSIC_U=um1; Max-Age=3600; Path=/', 'MUSIC_A=am1; Max-Age=86400'], now)
  assert.deepEqual(rec, { key: 'MUSIC_A', value: 'am1', expiresAt: now + 86400 * 1000 })
  assert.ok(m.isAnonRecordUsable({ key: 'MUSIC_U', value: 'x', expiresAt: now + 25 * 3600 * 1000 }, now))
  assert.ok(!m.isAnonRecordUsable({ key: 'MUSIC_U', value: 'x', expiresAt: now + 23 * 3600 * 1000 }, now))
  assert.ok(!m.shouldRetryWithFreshAnon({ code: 200 }))
  assert.ok(m.shouldRetryWithFreshAnon({ code: 403 }))
  assert.ok(m.shouldRetryWithFreshAnon(null))
})

await check('未登录 eapiPost 自动注册匿名 Cookie 并写入请求头，随后缓存命中不再重复注册', async () => {
  m.resetAnonymousCacheForTests()
  rmSync(join(st.dir, 'wy_anon.json'), { force: true })
  st.requests = []
  const now = Date.now()
  st.responses.push({
    body: { code: 200 },
    headers: { 'set-cookie': [`MUSIC_U=anon-first; Max-Age=2592000; Path=/; HttpOnly`] }
  })
  st.responses.push({ body: { code: 200, data: { ok: 1 } } })
  st.responses.push({ body: { code: 200, data: { ok: 2 } } })
  const r1 = await m.eapiPost('/api/search/song/list/page', { keyword: 'a' })
  assert.equal(r1.data.ok, 1)
  assert.equal(st.requests.length, 2)
  assert.ok(st.requests[0].url.includes('/register/anonimous'))
  assert.ok(st.requests[1].cookie.includes('MUSIC_U=anon-first'))
  assert.ok(existsSync(join(st.dir, 'wy_anon.json')))

  const r2 = await m.eapiPost('/api/search/song/list/page', { keyword: 'b' })
  assert.equal(r2.data.ok, 2)
  assert.equal(st.requests.length, 3, '缓存命中时不应再次请求匿名注册')
})

await check('缓存的匿名 Cookie 被服务端拒绝（code!=200）时自动作废并换发新 Cookie 重试一次', async () => {
  m.resetAnonymousCacheForTests()
  st.requests = []
  st.responses = [
    // reload from disk -> returns expired? Put expired file on disk to force refresh:
  ]
  // Simulate cached cookie from disk expiring (write expired record) -> triggers fresh registration + retry on failure:
  const past = Date.now() - 1000
  m.resetAnonymousCacheForTests()
  st.responses = [
    { body: { code: 200 }, headers: { 'set-cookie': ['MUSIC_U=anon-stale; Max-Age=2592000'] } },
    { body: { code: 403, msg: 'need login' } },
    { body: { code: 200 }, headers: { 'set-cookie': ['MUSIC_U=anon-fresh; Max-Age=2592000'] } },
    { body: { code: 200, data: { ok: 'retry' } } }
  ]
  // Force disk cache to contain anon-stale so first getAnonymousAuth() returns fromCache=true:
  m.resetAnonymousCacheForTests()
  st.requests = []
  // Pre-fill via non-force load using file written now: clear cache memory only then write stale cookie record directly via save? Use first call with disk record:
  writeFileSync(join(st.dir, 'wy_anon.json'), JSON.stringify({ key: 'MUSIC_U', value: 'anon-disk', expiresAt: Date.now() + 30 * 86400 * 1000 }))
  st.responses = [
    { body: { code: 403 } },
    { body: { code: 200 }, headers: { 'set-cookie': ['MUSIC_U=anon-fresh; Max-Age=2592000'] } },
    { body: { code: 200, data: { ok: 'retry-ok' } } }
  ]
  void past
  const r = await m.eapiPost('/api/search/song/list/page', { keyword: 'c' })
  assert.equal(r.data.ok, 'retry-ok')
  assert.equal(st.requests.length, 3, '应为3步：带旧缓存搜索 + 重注册匿名 + 带新Cookie搜索')
  const searchCalls = st.requests.filter((r) => !r.url.includes('/register/anonimous'))
  assert.equal(searchCalls.length, 2)
  assert.ok(searchCalls[0].cookie.includes('MUSIC_U=anon-disk'))
  assert.ok(searchCalls[1].cookie.includes('MUSIC_U=anon-fresh'))
})

await check('已登录用户携带 musicU 时绝不触发匿名 Cookie 注册', async () => {
  m.resetAnonymousCacheForTests()
  st.requests = []
  st.responses = [{ body: { code: 200, data: { me: true } } }]
  const r = await m.eapiPost('/api/nuser/account/get', {}, 'my-user-token')
  assert.equal(r.data.me, true)
  assert.equal(st.requests.length, 1)
  assert.ok(!st.requests[0].url.includes('anonimous'))
  assert.ok(st.requests[0].cookie.includes('MUSIC_U=my-user-token'))
})

rmSync(tempDir, { recursive: true, force: true })
console.log(`网易云匿名 Cookie 守卫：${passed} 通过，${failed} 失败`)
if (failed) process.exit(1)


