/**
 * 卡密激活管理（对应 Android manager/AuthManager.kt）。
 * 卡密即 authst，经 c.wwwweb.top/app/checkAuth 校验；本地用 safeStorage 加密持久化到 auth.bin。
 * currentAuthst 直接注入自建后端 getUrl（解锁 kg/qq 及加密音质）。
 */
import { safeStorage } from 'electron'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import type { AuthActivationResult, AuthState, CdkQueryResult } from '@common'
import { requestRaw } from '../net/request'
import { appDataPath } from '../core/paths'
import { parseCdkQuery } from './cdkQuery'

const CHECK_AUTH_URL = 'https://c.wwwweb.top/app/checkAuth'
const CDK_QUERY_URL = 'https://c.wwwweb.top/cdk/query'

const state: AuthState = { authst: '', isValid: false, message: '' }
let loaded = false
let activationVersion = 0
let mediaAuthGeneration = 0
const mediaAuthSession = randomUUID()

type AuthCheck = { status: 'accepted' | 'rejected' | 'unavailable'; message: string }

function filePath(): string {
  return appDataPath('auth.bin')
}

function loadFromDisk(): string {
  try {
    const raw = readFileSync(filePath())
    if (raw.length === 0) return ''
    if (safeStorage.isEncryptionAvailable()) return safeStorage.decryptString(raw)
    return raw.toString('utf-8')
  } catch {
    return ''
  }
}

function saveToDisk(authst: string): void {
  const path = filePath()
  const dir = appDataPath()
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  const data =
    authst && safeStorage.isEncryptionAvailable()
      ? safeStorage.encryptString(authst)
      : Buffer.from(authst, 'utf-8')
  const tmp = `${path}.tmp`
  writeFileSync(tmp, data)
  renameSync(tmp, path)
}

function ensureLoaded(): void {
  if (loaded) return
  state.authst = loadFromDisk()
  loaded = true
}

async function callCheckAuth(authst: string): Promise<AuthCheck> {
  const signal = AbortSignal.timeout(12_000)
  try {
    const response = await requestRaw(CHECK_AUTH_URL, {
      method: 'POST',
      headers: { Accept: 'application/json' },
      body: { authst },
      redirect: 'error',
      signal
    })
    if (response.status === 429 || response.status >= 500) {
      void response.body?.cancel().catch(() => {})
      const reason = response.status === 429 ? '卡密验证请求过于频繁' : '卡密服务器暂时不可用'
      return { status: 'unavailable', message: `${reason}（HTTP ${response.status}），请稍后重试` }
    }

    const body = (await response.json()) as { valid?: unknown; message?: unknown } | null
    const message =
      typeof body?.message === 'string'
        ? body.message.replaceAll(authst, '[卡密]').trim().slice(0, 160)
        : ''
    if (response.ok && body?.valid === true) {
      return { status: 'accepted', message: message || '卡密激活成功' }
    }
    if (body?.valid === false && (response.ok || response.status >= 400)) {
      return { status: 'rejected', message: message || '卡密校验未通过' }
    }
    return {
      status: 'unavailable',
      message: `卡密服务器返回异常（HTTP ${response.status}），请稍后重试`
    }
  } catch (error) {
    const message = signal.aborted
      ? '卡密验证超时，请稍后重试'
      : error instanceof SyntaxError
        ? '卡密服务器返回的格式异常，请稍后重试'
        : '无法连接卡密服务器，请检查网络或代理后重试'
    return { status: 'unavailable', message }
  }
}

/** 供 getUrl 注入的当前卡密 */
export function currentAuthst(): string {
  ensureLoaded()
  return state.authst
}

/** The builtin URL cache tracks entitlement changes without putting a CDK in its keys. */
export function getMediaAuthContext(): { authst: string; generation: number; cacheScope: string } {
  const authst = currentAuthst()
  return {
    authst,
    generation: mediaAuthGeneration,
    cacheScope: authst ? `${mediaAuthSession}:${mediaAuthGeneration}` : 'anonymous'
  }
}

function setMediaAuthState(authst: string, isValid: boolean): void {
  if (state.authst !== authst || state.isValid !== isValid) mediaAuthGeneration++
  state.authst = authst
  state.isValid = isValid
}

/** 当前激活状态快照 */
export function getAuthState(): AuthState {
  ensureLoaded()
  return { ...state }
}

/** The query uses the saved card via POST and does not modify the activation state. */
export async function queryCdkInfo(): Promise<CdkQueryResult> {
  const key = currentAuthst()
  if (!key) return { ok: false, message: '尚未填写卡密' }
  try {
    const response = await requestRaw(CDK_QUERY_URL, {
      method: 'POST',
      body: { key },
      redirect: 'error',
      signal: AbortSignal.timeout(12_000)
    })
    const result = parseCdkQuery(response.status, await response.json())
    if (currentAuthst() !== key) return { ok: false, message: '卡密已变更，请重新查询' }
    return result
  } catch (error) {
    return {
      ok: false,
      message: error instanceof SyntaxError ? '服务器返回异常，请稍后重试' : '网络错误，请稍后重试'
    }
  }
}

/** 用户提交卡密：校验通过则加密持久化并更新状态 */
export async function validateAndSave(authst: string): Promise<AuthActivationResult> {
  ensureLoaded()
  const trimmed = typeof authst === 'string' ? authst.trim() : ''
  if (!trimmed) return { ok: false, state: getAuthState(), message: '请输入卡密' }

  const version = ++activationVersion
  const { status, message } = await callCheckAuth(trimmed)
  if (version !== activationVersion) {
    return { ok: false, state: getAuthState(), message: '卡密状态已变更，请重试' }
  }
  if (status !== 'accepted') {
    if (status === 'rejected' && state.authst === trimmed) {
      setMediaAuthState(trimmed, false)
      state.message = message
    }
    return { ok: false, state: getAuthState(), message }
  }
  try {
    saveToDisk(trimmed)
  } catch {
    return { ok: false, state: getAuthState(), message: '无法保存卡密，请检查本地数据目录后重试' }
  }
  setMediaAuthState(trimmed, true)
  state.message = ''
  return { ok: true, state: getAuthState(), message }
}

/** 启动时若本地有卡密则静默校验一次 */
export async function checkOnStartup(): Promise<void> {
  ensureLoaded()
  if (!state.authst) return
  const version = activationVersion
  const { status, message } = await callCheckAuth(state.authst)
  if (version !== activationVersion) return
  if (status !== 'unavailable') setMediaAuthState(state.authst, status === 'accepted')
  state.message = status === 'accepted' ? '' : message
}

/** 清除卡密 */
export function clearAuth(): void {
  saveToDisk('')
  activationVersion++
  setMediaAuthState('', false)
  state.message = ''
}
