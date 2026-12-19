import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

const profile = mkdtempSync(join(tmpdir(), 'kunyin-account-test-'))
const sessionFile = join(profile, 'data', 'kunyin.bin')
const fixture = {
  profile,
  encryptionAvailable: true,
  validate: [],
  requests: [],
  respond: null
}
globalThis.kunyinTestFixture = fixture

const mocks = {
  electron: `
    const fixture = globalThis.kunyinTestFixture
    import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
    const key = randomBytes(32)
    export const app = { getPath: () => fixture.profile }
    export const safeStorage = {
      isEncryptionAvailable: () => fixture.encryptionAvailable,
      encryptString(value) {
        const iv = randomBytes(12)
        const cipher = createCipheriv('aes-256-gcm', key, iv)
        const ciphertext = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()])
        return Buffer.concat([iv, cipher.getAuthTag(), ciphertext])
      },
      decryptString(bytes) {
        const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12))
        decipher.setAuthTag(bytes.subarray(12, 28))
        return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString('utf8')
      }
    }
  `,
  request: `
    const fixture = globalThis.kunyinTestFixture
    export function requestRawWithHeaders(url, options) {
      fixture.requests.push({ url, ...options })
      return fixture.respond(url, options)
    }
  `,
  manager: `
    export async function validateAndSave(authst) {
      globalThis.kunyinTestFixture.validate.push(authst)
      return { ok: true, state: { authst, isValid: true, message: '' }, message: '' }
    }
  `
}
const hook = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'electron') return { url: 'mock:electron', shortCircuit: true }
    if (specifier === '../net/request') return { url: 'mock:request', shortCircuit: true }
    if (specifier === './manager') return { url: 'mock:manager', shortCircuit: true }
    if (specifier === '../core/paths') return nextResolve(specifier + '.ts', context)
    return nextResolve(specifier, context)
  },
  load(url, context, nextLoad) {
    if (!url.startsWith('mock:')) return nextLoad(url, context)
    return { format: 'module', source: mocks[url.slice(5)], shortCircuit: true }
  }
})
const account = await import('../src/main/auth/kunyinAccount.ts')
hook.deregister()

const makeResponse = (data, cookies = [], status = 200) => ({
  status,
  headers: { 'set-cookie': cookies },
  body: Buffer.from(JSON.stringify({ code: status, data }))
})
const png = 'data:image/png;base64,iVBORw0KGgo='
const wireAccount = {
  logged_in: true,
  nickname: '模拟账号',
  keys: [{ key: 'fixture-monthly-card', type: 'month', isActive: true, expiresAt: '2027-01-01' }]
}

test('QR login respects cancellation, encrypts the session and exposes only account fields', async () => {
  let pollReply
  fixture.respond = async (url) => {
    switch (new URL(url).pathname) {
      case '/user/qr/new':
        return makeResponse({ qrsig: 'fixture-qrsig', image: png })
      case '/user/qr/poll':
        return new Promise((resolve) => {
          pollReply = resolve
        })
      case '/user/me':
        return makeResponse(wireAccount)
      default:
        throw new Error('Unexpected mock endpoint')
    }
  }
  try {
    assert.equal(account.getKunyinAccount(), null)
    fixture.encryptionAvailable = false
    await assert.rejects(account.startKunyinScan(), /系统加密不可用/)
    assert.equal(fixture.requests.length, 0)
    fixture.encryptionAvailable = true

    const canceled = await account.startKunyinScan()
    assert.deepEqual(Object.keys(canceled).sort(), ['id', 'image'])
    const canceledPoll = account.pollKunyinScan(canceled.id)
    account.cancelKunyinScan(canceled.id)
    const doneResponse = makeResponse({ status: 'done' }, [
      'other=ignored; Path=/',
      'qq_auth=fixture-session; Path=/; HttpOnly'
    ])
    pollReply(doneResponse)
    assert.equal((await canceledPoll).status, 'expired')
    assert.equal(fixture.requests.at(-1).signal.aborted, true)
    assert.ok(!existsSync(sessionFile))

    const active = await account.startKunyinScan()
    const scan = account.pollKunyinScan(active.id)
    pollReply(doneResponse)
    const result = await scan
    assert.deepEqual(result, {
      status: 'done',
      account: { nickname: wireAccount.nickname, keys: wireAccount.keys }
    })
    assert.equal(fixture.requests.at(-2).query.qrsig, 'fixture-qrsig')
    assert.equal(fixture.requests.at(-1).cookie, 'qq_auth=fixture-session')
    assert.ok(
      fixture.requests.every(({ redirect, maxBytes }) => redirect === 'error' && maxBytes > 0)
    )
    assert.ok(!readFileSync(sessionFile).includes(Buffer.from('fixture-session')))
    assert.equal((await account.pollKunyinScan(active.id)).status, 'expired')

    assert.throws(() => account.useKunyinKey('unowned-card'), /请选择有效的卡密/)
    assert.equal((await account.useKunyinKey('fixture-monthly-card')).ok, true)
    assert.deepEqual(fixture.validate, ['fixture-monthly-card'])

    fixture.respond = async (url) => {
      const path = new URL(url).pathname
      if (path === '/user/code') return makeResponse({ code: 'fixture-group-code' })
      if (path === '/cdk/migrate') return makeResponse({ newKey: 'fixture-new-key' })
      if (path === '/user/bind') return makeResponse({})
      if (path === '/user/logout') throw new Error('Simulated offline logout')
      throw new Error('Unexpected mock endpoint')
    }
    assert.equal(
      (await account.manageKunyinKey('groupCode', 'fixture-monthly-card')).code,
      'fixture-group-code'
    )
    assert.deepEqual(fixture.requests.at(-1).body, { key: 'fixture-monthly-card' })
    assert.equal(
      (await account.manageKunyinKey('migrate', 'fixture-legacy')).newKey,
      'fixture-new-key'
    )
    assert.deepEqual(fixture.requests.at(-1).body, { oldKey: 'fixture-legacy' })
    await account.manageKunyinKey('bind', 'fixture-to-bind')
    assert.deepEqual(fixture.requests.at(-1).body, { key: 'fixture-to-bind' })
    await account.logoutKunyinAccount()
    assert.equal(account.getKunyinAccount(), null)
    assert.ok(!existsSync(sessionFile))
  } finally {
    rmSync(profile, { recursive: true, force: true })
  }
})
