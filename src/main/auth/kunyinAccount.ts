import { safeStorage } from 'electron'
import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import type { AuthActivationResult, KunyinAccount, KunyinKeyResult, KunyinScan } from '@common'
import { appDataPath } from '../core/paths'
import { requestRawWithHeaders } from '../net/request'
import { validateAndSave } from './manager'

const BASE = 'https://c.wwwweb.top'
const SESSION_FILE = 'kunyin.bin'
const QR_LIFETIME_MS = 180_000
// RFC 6265 cookie-octet ranges exclude control characters and header delimiters.
const COOKIE = /^qq_auth=[\x21\x23-\x2B\x2D-\x3A\x3C-\x5B\x5D-\x7E]+$/

interface Session {
  cookie: string
  account: KunyinAccount
}

interface Scan {
  id: string
  qrsig: string
  controller: AbortController
  expiresAt: number
}

let session: Session | null = null
let loaded = false
let scan: Scan | null = null
let sessionChange = 0
let pendingKeyChange = false

function record(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return {}
  return value as Record<string, unknown>
}

function text(value: unknown, limit = 300): string {
  return typeof value === 'string' && value.length <= limit ? value : ''
}

function cookieValue(value: unknown): string {
  const cookie = text(value, 16_384)
  return COOKIE.exec(cookie)?.[0] === cookie ? cookie : ''
}

function keyValue(value: unknown): string {
  return text(value, 512).trim()
}

function parseSessionAccount(data: unknown, restored = false): KunyinAccount {
  const account = record(data)
  if (!restored && account.logged_in !== true) throw new Error('登录状态已失效，请重新扫码')
  const keys = new Map<string, KunyinAccount['keys'][number]>()
  if (Array.isArray(account.keys)) {
    for (const raw of account.keys) {
      const item = record(raw)
      const key = keyValue(item.key)
      if (!key || keys.has(key)) continue
      keys.set(key, {
        key,
        type: text(item.type),
        isActive: item.isActive === true,
        expiresAt: text(item.expiresAt)
      })
    }
  }
  return {
    nickname: text(account.nickname) || 'QQ 账号',
    keys: [...keys.values()]
  }
}

function loadSession(): void {
  if (loaded || !safeStorage.isEncryptionAvailable()) return
  loaded = true
  try {
    const saved = record(
      JSON.parse(safeStorage.decryptString(readFileSync(appDataPath(SESSION_FILE))))
    )
    const cookie = cookieValue(saved.cookie)
    if (cookie) session = { cookie, account: parseSessionAccount(saved.account, true) }
  } catch {
    // Legacy or unreadable data stays on disk until a successful login or an explicit logout.
  }
}

function saveSession(value: Session): void {
  if (!safeStorage.isEncryptionAvailable()) throw new Error('系统加密不可用，无法保存登录状态')
  const dir = appDataPath()
  const target = appDataPath(SESSION_FILE)
  const temporary = target + '.tmp'
  const encrypted = safeStorage.encryptString(JSON.stringify(value))
  mkdirSync(dir, { recursive: true })
  try {
    writeFileSync(temporary, encrypted, { mode: 0o600 })
    renameSync(temporary, target)
  } finally {
    rmSync(temporary, { force: true })
  }
  loaded = true
  session = value
}

async function request(
  path: string,
  options: Parameters<typeof requestRawWithHeaders>[1] = {}
): Promise<{ data: Record<string, unknown>; cookie: string; message: string }> {
  const response = await requestRawWithHeaders(BASE + path, {
    ...options,
    redirect: 'error',
    maxBytes: 1024 * 1024,
    timeout: 10_000
  })
  let envelope: Record<string, unknown> = {}
  try {
    envelope = record(JSON.parse(response.body.toString('utf8')))
  } catch {
    // A gateway may return an HTML response. Use the status fallback below.
  }
  const code = typeof envelope.code === 'string' ? Number(envelope.code) : envelope.code
  if (response.status !== 200 || code !== 200) {
    if (response.status === 401 || code === 401) throw new Error('登录状态已失效，请重新扫码')
    throw new Error(text(envelope.message) || `请求失败（HTTP ${response.status}）`)
  }
  const values = response.headers['set-cookie'] ?? []
  const cookies = Array.isArray(values) ? values : [values]
  const cookie =
    cookies.map((value) => cookieValue(value.split(';', 1)[0].trim())).find(Boolean) || ''
  return { data: record(envelope.data), cookie, message: text(envelope.message) }
}

async function fetchAccount(cookie: string, signal?: AbortSignal): Promise<KunyinAccount> {
  const me = await request('/user/me', { cookie, signal })
  return parseSessionAccount(me.data)
}

export function getKunyinAccount(): KunyinAccount | null {
  loadSession()
  return session?.account ?? null
}

export async function refreshKunyinAccount(): Promise<KunyinAccount> {
  loadSession()
  const current = session
  const change = sessionChange
  if (!current) throw new Error('请先扫码登录')
  const account = await fetchAccount(current.cookie)
  if (change !== sessionChange) throw new Error('登录状态已变更')
  saveSession({ cookie: current.cookie, account })
  return account
}

export function cancelKunyinScan(id?: string): void {
  if (!scan || (id !== undefined && scan.id !== id)) return
  const current = scan
  scan = null
  current.controller.abort()
}

export async function startKunyinScan(): Promise<{ id: string; image: string }> {
  if (!safeStorage.isEncryptionAvailable()) throw new Error('系统加密不可用，无法扫码登录')
  cancelKunyinScan()
  const current: Scan = {
    id: randomUUID(),
    qrsig: '',
    controller: new AbortController(),
    expiresAt: Date.now() + QR_LIFETIME_MS
  }
  scan = current
  try {
    const response = await request('/user/qr/new', {
      method: 'POST',
      signal: current.controller.signal
    })
    const qrsig = text(response.data.qrsig, 2048)
    const image = text(response.data.image, 500_000)
    if (scan !== current) throw new Error('扫码请求已取消')
    if (!qrsig || !/^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/.test(image)) {
      throw new Error('服务端未返回有效扫码图片')
    }
    current.qrsig = qrsig
    return { id: current.id, image }
  } catch (error) {
    cancelKunyinScan(current.id)
    throw error
  }
}

export async function pollKunyinScan(id: string): Promise<KunyinScan> {
  const current = scan
  const expired = { status: 'expired', message: '二维码已失效，请重新获取' } as const
  if (!current || current.id !== id || !current.qrsig) return expired
  if (Date.now() >= current.expiresAt) {
    cancelKunyinScan(id)
    return expired
  }
  try {
    const response = await request('/user/qr/poll', {
      query: { qrsig: current.qrsig },
      signal: current.controller.signal
    })
    if (scan !== current) return expired
    const status = response.data.status
    if (status === 'wait_scan' || status === 'scanned') return { status }
    if (status === 'done' && response.cookie) {
      const account = await fetchAccount(response.cookie, current.controller.signal)
      if (scan !== current) return expired
      saveSession({ cookie: response.cookie, account })
      sessionChange++
      cancelKunyinScan(id)
      return { status, account }
    }
    cancelKunyinScan(id)
    if (status === 'expired') return expired
    if (status === 'refused') return { status, message: '手机 QQ 已取消登录' }
    return { status: 'error', message: text(response.data.message) || '扫码登录失败，请重试' }
  } catch {
    if (scan !== current) return expired
    cancelKunyinScan(id)
    return { status: 'error', message: '扫码登录失败，请重新获取二维码' }
  }
}

export async function logoutKunyinAccount(): Promise<void> {
  loadSession()
  cancelKunyinScan()
  const current = session
  rmSync(appDataPath(SESSION_FILE), { force: true })
  session = null
  sessionChange++
  if (current) {
    await request('/user/logout', { method: 'POST', cookie: current.cookie }).catch(() => {})
  }
}

function requireKey(raw: unknown, own: boolean): { current: Session; key: string } {
  loadSession()
  const current = session
  if (!current) throw new Error('请先扫码登录')
  const key = keyValue(raw)
  if (!key || (own && !current.account.keys.some((entry) => entry.key === key))) {
    throw new Error('请选择有效的卡密')
  }
  return { current, key }
}

export function useKunyinKey(raw: string): Promise<AuthActivationResult> {
  const { key } = requireKey(raw, true)
  return validateAndSave(key)
}

export async function manageKunyinKey(
  action: 'bind' | 'migrate' | 'groupCode',
  raw: string
): Promise<KunyinKeyResult> {
  if (pendingKeyChange) throw new Error('卡密操作正在进行')
  const { current, key } = requireKey(raw, action === 'groupCode')
  const change = sessionChange
  const paths = { bind: '/user/bind', migrate: '/cdk/migrate', groupCode: '/user/code' }
  const path = paths[action]
  if (!Object.hasOwn(paths, action)) throw new Error('卡密操作无效')
  pendingKeyChange = true
  try {
    const result = await request(path, {
      method: 'POST',
      body: action === 'migrate' ? { oldKey: key } : { key },
      cookie: current.cookie
    })
    if (change !== sessionChange) throw new Error('登录状态已变更')
    return {
      message: result.message || '操作成功',
      code: text(result.data.code) || undefined,
      newKey: keyValue(result.data.newKey) || undefined
    }
  } finally {
    pendingKeyChange = false
  }
}
