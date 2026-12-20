/**
 * 私有协议（/app/* 加密信封）的 Electron 绑定层：
 * 定位并加载原生协议模块 kunyin_proto-*.node，创建全局唯一的 AppApiEngine，
 * 以 Electron net.fetch（遵循代理设置）作为传输层。
 *
 * 服务端已强制 /app/* 走加密信封；原生模块缺席时引擎退回明文（只在开发/测试桩里出现）。
 */
import { app } from 'electron'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { appDataPath } from '../core/paths'
import { requestBufferWithMeta } from './request'
import {
  AppApiEngine,
  AppApiError,
  normalizeAppEndpoint,
  parseAppApiJson,
  type AppApiRequestOptions,
  type AppApiResult,
  type AppApiTransport,
  type NativeProtoBinding
} from './appApiEngine'

export { AppApiError, normalizeAppEndpoint, parseAppApiJson }
export type { AppApiRequestOptions, AppApiResult }

const API_ORIGIN = 'https://c.wwwweb.top'
const DEVICE_ID_FILE = 'app_device_id.txt'

const REQUIRED_EXPORTS = [
  'isConfigured',
  'isAsarPinConfigured',
  'getPlatform',
  'init',
  'hasValidSession',
  'clearSession',
  'syncClock',
  'buildHandshake',
  'completeHandshake',
  'sealRequest',
  'openResponse'
] as const

export interface AppApiClientStatus {
  loaded: boolean
  configured: boolean
  platform: string
  path: string
  reason?: string
}

let engine: AppApiEngine | null = null
let nativeStatus: AppApiClientStatus = {
  loaded: false,
  configured: false,
  platform: process.platform,
  path: '',
  reason: '尚未初始化'
}

function isValidBinding(mod: unknown): mod is NativeProtoBinding {
  if (!mod || typeof mod !== 'object') return false
  const record = mod as Record<string, unknown>
  return REQUIRED_EXPORTS.every((key) => typeof record[key] === 'function')
}

function loadNativeProtoFromPath(addonPath: string): NativeProtoBinding | null {
  if (!addonPath || !existsSync(addonPath)) return null
  try {
    const req = createRequire(join(addonPath))
    const loaded: unknown = req(addonPath)
    return isValidBinding(loaded) ? loaded : null
  } catch {
    return null
  }
}

function resolveNativeProtoCandidates(): string[] {
  const platform = process.platform
  const arch = process.arch
  const archFile = `kunyin_proto-${platform}-${arch}.node`
  const genericFile = 'kunyin_proto.node'
  const out: string[] = []
  const override = process.env.KUNYIN_PROTO_NATIVE_PATH
  if (!app.isPackaged && override) out.push(override)
  const resourcesPath = (process as { resourcesPath?: string }).resourcesPath
  if (app.isPackaged && resourcesPath) {
    out.push(
      join(resourcesPath, 'app.asar.unpacked', 'resources', 'native', archFile),
      join(resourcesPath, 'app.asar.unpacked', 'resources', 'native', genericFile),
      join(resourcesPath, 'native', archFile),
      join(resourcesPath, 'native', genericFile)
    )
  }
  if (typeof app.getAppPath === 'function') {
    const appPath = app.getAppPath()
    out.push(
      join(appPath, 'resources', 'native', archFile),
      join(appPath, 'resources', 'native', genericFile)
    )
  }
  return out
}

function loadNativeProto(): { binding: NativeProtoBinding | null; status: AppApiClientStatus } {
  let lastError: string | undefined
  for (const candidate of resolveNativeProtoCandidates()) {
    if (!existsSync(candidate)) continue
    const binding = loadNativeProtoFromPath(candidate)
    if (!binding) {
      lastError = `原生模块缺少必要导出: ${candidate}`
      continue
    }
    try {
      return {
        binding,
        status: {
          loaded: true,
          configured: binding.isConfigured(),
          platform: binding.getPlatform(),
          path: candidate
        }
      }
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error)
    }
  }
  return {
    binding: null,
    status: {
      loaded: false,
      configured: false,
      platform: process.platform,
      path: '',
      reason: lastError ?? '未找到原生协议模块 kunyin_proto.node'
    }
  }
}

function loadOrCreateDeviceId(): string {
  const file = appDataPath(DEVICE_ID_FILE)
  try {
    if (existsSync(file)) {
      const existing = readFileSync(file, 'utf-8').trim()
      if (existing.length >= 8 && existing.length <= 128) return existing
    }
  } catch {
    // 读取失败时重新生成并尝试写回
  }
  const id = randomUUID()
  try {
    const dir = appDataPath()
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
    writeFileSync(file, id, 'utf-8')
  } catch {
    // 只读目录等：本次会话使用内存中的设备 ID
  }
  return id
}

function computeAsarSha256IfNeeded(binding: NativeProtoBinding): string {
  if (!binding.isAsarPinConfigured() || !app.isPackaged) return ''
  const resourcesPath = (process as { resourcesPath?: string }).resourcesPath
  if (!resourcesPath) return ''
  const asarPath = join(resourcesPath, 'app.asar')
  try {
    if (!existsSync(asarPath)) return ''
    return createHash('sha256').update(readFileSync(asarPath)).digest('hex')
  } catch {
    return ''
  }
}

function createElectronTransport(): AppApiTransport {
  return async (url, opts) => {
    // 加密请求带一次性 X-Nonce，不跟随 30x（避免封包/会话头跨源泄露）；短响应读 body 也受整体超时约束
    return await requestBufferWithMeta(url, {
      method: opts.method,
      headers: opts.headers,
      body: opts.body,
      timeout: opts.timeout ?? 15_000,
      redirect: 'error',
      signal: opts.signal
    })
  }
}

/** 启动时调用一次：加载原生模块并 init（设备 ID、应用版本、可选的 asar 哈希锚定） */
export function initAppApiClient(): AppApiClientStatus {
  if (engine) return nativeStatus
  const { binding, status } = loadNativeProto()
  nativeStatus = status
  if (binding) {
    try {
      const deviceId = loadOrCreateDeviceId()
      const appVersion = typeof app.getVersion === 'function' ? app.getVersion() || '0.0.0' : '0.0.0'
      const asarSha = computeAsarSha256IfNeeded(binding)
      binding.init(deviceId, appVersion, asarSha)
    } catch (error) {
      nativeStatus = {
        loaded: false,
        configured: false,
        platform: process.platform,
        path: '',
        reason: error instanceof Error ? error.message : String(error)
      }
    }
  }
  const activeBinding = nativeStatus.loaded ? binding : null
  engine = new AppApiEngine({
    baseUrl: API_ORIGIN,
    native: activeBinding,
    transport: createElectronTransport(),
    log: (level, message, detail) => {
      if (level === 'warn') console.warn(`[appApi] ${message}`, detail ?? '')
    }
  })
  if (nativeStatus.loaded && nativeStatus.configured) {
    console.info('[appApi] 私有协议客户端：已启用原生加密信封', { platform: nativeStatus.platform })
  } else if (nativeStatus.loaded) {
    console.info('[appApi] 私有协议客户端：明文模式（原生模块未注入密钥）', {
      platform: nativeStatus.platform
    })
  } else {
    console.warn('[appApi] 私有协议客户端：明文模式（未加载原生模块）', {
      reason: nativeStatus.reason
    })
  }
  return nativeStatus
}

export function getAppApiStatus(): AppApiClientStatus {
  return { ...nativeStatus }
}

function ensureEngine(): AppApiEngine {
  if (!engine) initAppApiClient()
  return engine as AppApiEngine
}

export function clearAppApiSession(): void {
  engine?.clearSession()
}

export async function appApiRequest(
  method: string,
  path: string,
  body: unknown,
  options: AppApiRequestOptions = {}
): Promise<AppApiResult> {
  const plainJson = body != null ? JSON.stringify(body) : null
  return await ensureEngine().request(method, path, plainJson, options)
}

/** JSON 版请求：非 2xx 或非 JSON 一律抛 AppApiError（带 status 与已解析的 body） */
export async function appApiPostJson<T>(
  path: string,
  body: unknown,
  options: AppApiRequestOptions = {}
): Promise<T> {
  const result = await appApiRequest('POST', path, body ?? {}, options)
  return parseAppApiJson<T>(result)
}

export async function appApiGetJson<T>(
  path: string,
  options: AppApiRequestOptions = {}
): Promise<T> {
  const result = await appApiRequest('GET', path, null, options)
  return parseAppApiJson<T>(result)
}

export type { NativeProtoBinding }
