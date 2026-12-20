import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, rmdirSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { after, test } from 'node:test'

// 测试桩 mock:app-api 复用生产 AppApiEngine 的状态码/正文→错误 映射（不联网、不加载原生模块）
const appApiEngineUrl = pathToFileURL(join(import.meta.dirname, '..', 'src/main/net/appApiEngine.ts'))

const profile = mkdtempSync(join(tmpdir(), 'kunyin-activation-test-'))
const dataDirectory = join(profile, 'data')
const authFile = join(dataDirectory, 'auth.bin')

const activeKey = 'synthetic-active-card'
const replacementKey = 'synthetic-replacement-card'
const activeState = { authst: activeKey, isValid: true, message: '' }
const emptyState = { authst: '', isValid: false, message: '' }
const encodedKey = (value) => Buffer.from(value, 'utf8').toString('base64')

const fixture = {
  profile,
  requests: [],
  respond: async () => {
    throw new Error('The test did not configure an activation response')
  }
}
globalThis.cdkActivationFixture = fixture

after(() => {
  delete globalThis.cdkActivationFixture
  if (existsSync(dataDirectory)) {
    rmSync(authFile, { force: true })
    rmSync(authFile + '.tmp', { force: true })
    rmdirSync(dataDirectory)
  }
  rmdirSync(profile)
})

const relativeImports = new Set(['../net/request', '../core/paths', './cdkQuery', './abortable'])
const hook = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'electron') return { url: 'mock:electron-cdk', shortCircuit: true }
    // /app/* 现经私有协议 appApi 命名空间（握手+加密信封）；单测不联网，换成本地按状态/正文分发的假传输
    if (specifier === '../net/appApi') return { url: 'mock:app-api', shortCircuit: true }
    if (relativeImports.has(specifier)) return nextResolve(specifier + '.ts', context)
    return nextResolve(specifier, context)
  },
  load(url, context, nextLoad) {
    if (url === 'mock:app-api') {
      return {
        format: 'module',
        shortCircuit: true,
        source: `
          import { AppApiError, parseAppApiJson } from 'mock:app-api-engine';
          export { AppApiError };
          export async function appApiPostJson(path, body, options = {}) {
            const fixture = globalThis.cdkActivationFixture;
            fixture.requests.push({
              url: 'https://c.wwwweb.top' + path,
              method: 'POST',
              headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
              body: JSON.stringify(body),
              redirect: 'error',
              signal: options.signal
            });
            const response = await fixture.respond();
            const text = await response.text();
            return parseAppApiJson({ status: response.status, text, encrypted: false });
          }
        `
      }
    }
    if (url === 'mock:app-api-engine') return nextLoad(appApiEngineUrl.href, context)
    if (url !== 'mock:electron-cdk') return nextLoad(url, context)
    return {
      format: 'module',
      source: `
        const fixture = globalThis.cdkActivationFixture
        export const app = { getPath: () => fixture.profile }
        export const safeStorage = {
          isEncryptionAvailable: () => true,
          encryptString: (value) => Buffer.from(Buffer.from(value, 'utf8').toString('base64')),
          decryptString: (bytes) => Buffer.from(bytes.toString(), 'base64').toString('utf8')
        }
        export const net = {
          fetch(url, options) {
            fixture.requests.push({ url, ...options })
            return fixture.respond()
          }
        }
      `,
      shortCircuit: true
    }
  }
})
let manager
try {
  manager = await import('../src/main/auth/manager.ts')
} finally {
  hook.deregister()
}

const { clearAuth, currentAuthst, getAuthState, getMediaAuthContext, validateAndSave } = manager

async function activateFixtureCard() {
  fixture.respond = async () => Response.json({ valid: true, message: '模拟激活成功' })
  const active = await validateAndSave(activeKey)
  assert.deepEqual(active, { ok: true, state: activeState, message: '模拟激活成功' })
  return readFileSync(authFile)
}

function assertActiveCardPreserved(saved) {
  assert.deepEqual(getAuthState(), activeState)
  assert.equal(currentAuthst(), activeKey)
  assert.deepEqual(readFileSync(authFile), saved)
}

test('accepted activation trims the key, persists it, and masks any echoed key', async () => {
  fixture.respond = async () => Response.json({ valid: true, message: `  已激活 ${activeKey}  ` })
  const result = await validateAndSave(` ${activeKey} `)
  assert.deepEqual(result, { ok: true, state: activeState, message: '已激活 [卡密]' })
  const { url, method, headers, body, redirect, signal } = fixture.requests.at(-1)
  assert.equal(url, 'https://c.wwwweb.top/app/checkAuth')
  assert.equal(method, 'POST')
  assert.equal(headers.Accept, 'application/json')
  assert.equal(headers['Content-Type'], 'application/json')
  assert.deepEqual(JSON.parse(body), { authst: activeKey })
  assert.equal(redirect, 'error')
  assert.ok(signal instanceof AbortSignal)
  assert.equal(readFileSync(authFile, 'utf8'), encodedKey(activeKey))
  const context = getMediaAuthContext()
  assert.equal(context.authst, activeKey)
  assert.doesNotMatch(context.cacheScope, /synthetic/)
})

test('an HTML 502 reports a temporary server issue and preserves the existing active card', async () => {
  const saved = await activateFixtureCard()
  fixture.respond = async () =>
    new Response('<html><title>Bad Gateway</title></html>', {
      status: 502,
      headers: { 'Content-Type': 'text/html' }
    })
  for (const key of [activeKey, replacementKey]) {
    const result = await validateAndSave(key)
    assert.equal(result.ok, false)
    assert.match(result.message, /卡密服务器暂时不可用.*HTTP 502/)
    assert.deepEqual(result.state, activeState)
    assertActiveCardPreserved(saved)
  }
})

test('a rejected replacement leaves the active card usable and a rejected active card becomes invalid', async () => {
  const saved = await activateFixtureCard()
  fixture.respond = async () =>
    Response.json({ valid: false, message: '卡密无效' }, { status: 403 })
  assert.deepEqual(await validateAndSave(replacementKey), {
    ok: false,
    state: activeState,
    message: '卡密无效'
  })
  assertActiveCardPreserved(saved)

  const rejected = await validateAndSave(activeKey)
  assert.deepEqual(rejected, {
    ok: false,
    state: { authst: activeKey, isValid: false, message: '卡密无效' },
    message: '卡密无效'
  })
  assert.deepEqual(getAuthState(), rejected.state)
  assert.deepEqual(readFileSync(authFile), saved)
})

test('a malformed payload and an HTTP error carrying valid=true cannot replace the active card', async () => {
  const saved = await activateFixtureCard()
  fixture.respond = async () => Response.json({ valid: 'true' })
  assert.match((await validateAndSave(replacementKey)).message, /卡密服务器返回异常/)
  assertActiveCardPreserved(saved)

  fixture.respond = async () => Response.json({ valid: true }, { status: 403 })
  assert.match((await validateAndSave(replacementKey)).message, /卡密服务器返回异常.*HTTP 403/)
  assertActiveCardPreserved(saved)
})

test('a successful response arriving after clear cannot restore a card', async () => {
  await activateFixtureCard()
  const previous = getMediaAuthContext()
  let respond
  fixture.respond = () =>
    new Promise((resolve) => {
      respond = resolve
    })
  const pending = validateAndSave(replacementKey)
  clearAuth()
  respond(Response.json({ valid: true }))
  assert.deepEqual(await pending, {
    ok: false,
    state: emptyState,
    message: '卡密状态已变更，请重试'
  })
  assert.deepEqual(getAuthState(), emptyState)
  assert.equal(readFileSync(authFile).length, 0)
  const anonymous = getMediaAuthContext()
  assert.deepEqual(anonymous, {
    authst: '',
    cacheScope: 'anonymous',
    generation: previous.generation + 1
  })
})
