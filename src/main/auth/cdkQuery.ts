import type { CdkQueryResult } from '@common'
import { callNativeMr07Raw } from '../modules/mr07-dispatch.js'

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

const text = (value: unknown): string => (typeof value === 'string' ? value : '')
const count = (value: unknown): number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0

export function parseCdkQuery(status: number, body: unknown): CdkQueryResult {
  const native = callNativeMr07Raw('nativeAuthParseCdkQuery', status, JSON.stringify(body ?? null))
  if (typeof native === 'string') return JSON.parse(native) as CdkQueryResult
  const response = record(body)
  const info = record(response?.data)
  if (status !== 200 || response?.code !== 200 || !info) {
    const rejected = response?.code === status && status !== 200
    const message = rejected ? text(response?.message).trim().slice(0, 160) : ''
    return { ok: false, message: message || '查询失败，请稍后重试' }
  }
  const quota = record(info.quota)
  return {
    ok: true,
    info: {
      type: text(info.type),
      state: text(info.state),
      activatedAt: text(info.activatedAt),
      expiresAt: text(info.expiresAt),
      quota: {
        limit: count(quota?.limit),
        used: count(quota?.used),
        periodDays: count(quota?.periodDays),
        resetAt: text(quota?.resetAt),
        exceeded: quota?.exceeded === true
      }
    }
  }
}
