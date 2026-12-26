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
// 命名空间导入：测试桩（cdk-activation-tests 等）只导出 requestJson，不额外导出 appApi 时保持可链接
import * as appApi from '../net/appApi'
import { callNativeMr07Raw } from '../modules/mr07-dispatch.js'

const CHECK_AUTH_PATH = '/app/checkAuth'
const CDK_QUERY_URL = 'https://c.wwwweb.top/cdk/query'
/** 服务端以 HTTP 401/403 拒绝（未带有效判定体）时的说明 */
const SERVER_REJECTED_MESSAGE =
  '卡密服务器返回异常（HTTP 403）：服务端拒绝了本次校验请求，请更新客户端或稍后重试'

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
  const probe = callNativeMr07Raw('nativeAuthClassifyCheckSuccess', 'null', authst)
  if (typeof probe !== 'string') return callCheckAuthLegacy(authst)
  try {
    const body = await appApi.appApiPostJson<Record<string, unknown> | null>(
      CHECK_AUTH_PATH,
      { authst },
      { signal: AbortSignal.timeout(12_000) }
    )
    const raw = callNativeMr07Raw('nativeAuthClassifyCheckSuccess', JSON.stringify(body ?? null), authst)
    return typeof raw === 'string' ? (JSON.parse(raw) as AuthCheck) : { status: 'unavailable', message: '卡密服务器返回异常，请稍后重试' }
  } catch (error) {
    const status = typeof (error as { status?: unknown } | null)?.status === 'number' ? (error as { status: number }).status : null
    const raw = callNativeMr07Raw(
      'nativeAuthClassifyCheckError',
      JSON.stringify({
        status,
        body: (error as { body?: unknown } | null)?.body ?? null,
        name: error instanceof Error ? error.name : '',
        message: error instanceof Error ? error.message : String(error),
        isAppApiError: error instanceof appApi.AppApiError
      }),
      authst
    )
    return typeof raw === 'string' ? (JSON.parse(raw) as AuthCheck) : { status: 'unavailable', message: '无法连接卡密服务器，请检查网络或代理后重试' }
  }
}

async function callCheckAuthLegacy(authst: string): Promise<AuthCheck> {
  try {
    // /app/* 已强制走私有协议加密信封（握手 + 会话封包），明文 POST 会被网关拒绝为 403 空响应；
    // appApiPostJson 负责握手/封包/解包，非 2xx 时抛带 status 的 AppApiError。
    const body = await appApi.appApiPostJson<{ valid?: unknown; message?: unknown } | null>(
      CHECK_AUTH_PATH,
      { authst },
      { signal: AbortSignal.timeout(12_000) }
    )
    const message =
      typeof body?.message === 'string'
        ? body.message.replaceAll(authst, '[卡密]').trim().slice(0, 160)
        : ''
    if (body?.valid === true) return { status: 'accepted', message: message || '卡密激活成功' }
    if (body?.valid === false) {
      return { status: 'rejected', message: message || '卡密校验未通过' }
    }
    return { status: 'unavailable', message: '卡密服务器返回异常，请稍后重试' }
  } catch (error) {
    const status =
      typeof (error as { status?: unknown } | null)?.status === 'number'
        ? (error as { status: number }).status
        : undefined
    // 非 2xx 但响应体带了明确的判负结论（如 HTTP 403 + {valid:false,message}）：仍按校验未通过处理
    const errorBody = (error as { body?: unknown } | null)?.body
    if (errorBody && typeof errorBody === 'object' && !Array.isArray(errorBody)) {
      const record = errorBody as { valid?: unknown; message?: unknown }
      if (status !== undefined && record.valid === false) {
        const detail =
          typeof record.message === 'string'
            ? record.message.replaceAll(authst, '[卡密]').trim().slice(0, 160)
            : ''
        return { status: 'rejected', message: detail || '卡密校验未通过' }
      }
    }
    if (status === 401 || status === 403) return { status: 'unavailable', message: SERVER_REJECTED_MESSAGE }
    if (status === 429) {
      return { status: 'unavailable', message: `卡密验证请求过于频繁（HTTP ${status}），请稍后重试` }
    }
    if (status !== undefined && status >= 500) {
      return { status: 'unavailable', message: `卡密服务器暂时不可用（HTTP ${status}），请稍后重试` }
    }
    if (status !== undefined) {
      return { status: 'unavailable', message: `卡密服务器返回异常（HTTP ${status}），请稍后重试` }
    }
    const name = error instanceof Error ? error.name : ''
    const detail = error instanceof Error ? error.message : ''
    if (name === 'TimeoutError' || name === 'AbortError' || /timeout|aborted/i.test(detail)) {
      return { status: 'unavailable', message: '卡密验证超时，请稍后重试' }
    }
    if (error instanceof appApi.AppApiError || name === 'AppApiError') {
      // 握手失败/验签失败/服务端未回加密信封：协议层错误，不是网络连通问题
      if (detail.includes('安全会话建立失败')) {
        return { status: 'unavailable', message: '无法连接卡密服务器，请检查网络或代理后重试' }
      }
      return { status: 'unavailable', message: `卡密校验通道异常：${detail || '请稍后重试'}` }
    }
    return { status: 'unavailable', message: '无法连接卡密服务器，请检查网络或代理后重试' }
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
      headers: { Accept: 'application/json' },
      body: { key },
      redirect: 'error',
      signal: AbortSignal.timeout(12_000)
    })
    if (response.status === 429 || response.status >= 500) {
      void response.body?.cancel().catch(() => {})
      const result = parseCdkQuery(response.status, null)
      if (currentAuthst() !== key) return { ok: false, message: '卡密已变更，请重新查询' }
      return result
    }
    const raw = await response.text().catch(() => '')
    let body: unknown = null
    try {
      body = raw ? JSON.parse(raw) : null
    } catch {
      body = null
    }
    const result = parseCdkQuery(response.status, body)
    if (currentAuthst() !== key) return { ok: false, message: '卡密已变更，请重新查询' }
    return result
  } catch {
    return { ok: false, message: '网络错误，请稍后重试' }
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
  const rawPlan = callNativeMr07Raw(
    'nativeAuthPlanValidateAndSave',
    JSON.stringify({
      currentKey: state.authst,
      currentValid: state.isValid,
      currentMessage: state.message,
      card: trimmed,
      check: { status, message },
      saveOk: true
    })
  )
  if (typeof rawPlan === 'string') {
    const plan = JSON.parse(rawPlan) as { ok: boolean; state: AuthState; message: string }
    if (plan.ok) {
      try {
        saveToDisk(trimmed)
      } catch {
        return { ok: false, state: getAuthState(), message: '无法保存卡密，请检查本地数据目录后重试' }
      }
      setMediaAuthState(plan.state.authst, plan.state.isValid)
      state.message = plan.state.message
      return { ok: true, state: getAuthState(), message }
    }
    // Non-accepted or state preservation: only update when plan state differs as planned (rejected current card).
    if (plan.state.authst !== state.authst || plan.state.isValid !== state.isValid || plan.state.message !== state.message) {
      setMediaAuthState(plan.state.authst, plan.state.isValid)
      state.message = plan.state.message
    }
    return { ok: false, state: getAuthState(), message: plan.message }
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

/** 启动时若本地有卡密则静默校验一次；服务器不可达（unavailable）不代表卡密失效，保留上次已确认的激活状态 */
export async function checkOnStartup(): Promise<void> {
  ensureLoaded()
  if (!state.authst) return
  const version = activationVersion
  const { status, message } = await callCheckAuth(state.authst)
  if (version !== activationVersion) return
  if (status === 'accepted') setMediaAuthState(state.authst, true)
  else if (status === 'rejected') setMediaAuthState(state.authst, false)
  state.message = status === 'accepted' ? '' : message
}

/** 清除卡密 */
export function clearAuth(): void {
  saveToDisk('')
  activationVersion++
  setMediaAuthState('', false)
  state.message = ''
}
