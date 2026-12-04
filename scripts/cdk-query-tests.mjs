import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseCdkQuery } from '../src/main/auth/cdkQuery.ts'

test('CDK self-query returns only the entitlement fields', () => {
  const quota = { limit: 100, used: 12, periodDays: 30, resetAt: '2026-12-21', exceeded: false }
  const info = {
    type: '月卡',
    state: '有效',
    activatedAt: '2026-11-21',
    expiresAt: '2026-12-21',
    quota
  }
  assert.deepEqual(parseCdkQuery(200, { code: 200, data: { ...info, token: 'fixture-only' } }), {
    ok: true,
    info
  })
})

test('CDK self-query validates both status and payload before reporting success', () => {
  for (const [status, data] of [
    [503, { code: 200, data: {} }],
    [200, { code: 200, data: [] }],
    [200, { code: 200, message: '有效' }],
    [200, null]
  ]) {
    assert.deepEqual(parseCdkQuery(status, data), { ok: false, message: '查询失败，请稍后重试' })
  }
  assert.deepEqual(parseCdkQuery(429, { code: 429, message: '请稍后重试' }), {
    ok: false,
    message: '请稍后重试'
  })
})

test('unexpected fields cannot become quota counts or exceed the allowance', () => {
  const data = { type: [], expiresAt: 150, quota: { limit: '10', used: -2, exceeded: 'true' } }
  const result = parseCdkQuery(200, { code: 200, data })
  assert.ok(result.ok)
  assert.equal(result.info.type, '')
  assert.equal(result.info.expiresAt, '')
  assert.deepEqual(result.info.quota, {
    limit: 0,
    used: 0,
    periodDays: 0,
    resetAt: '',
    exceeded: false
  })
})
