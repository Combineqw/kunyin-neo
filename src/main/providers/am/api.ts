import { GET_URL_ENDPOINT } from '@common'
import { currentAuthst } from '../../auth/manager'
// 命名空间导入：测试桩（apple-music-provider-tests 等）只导出 requestJson 时保持可链接
import * as appApi from '../../net/appApi'

const API_ORIGIN = new URL(GET_URL_ENDPOINT).origin
const retiredPaths = new Set<string>()

export interface AmResponse {
  code?: number | string
  data?: unknown
  info?: unknown
  hasNext?: boolean
  discs?: unknown
}

type TransportFn = (
  path: string,
  payload: Record<string, unknown>,
  signal?: AbortSignal
) => Promise<AmResponse>

function appApiStatusOf(error: unknown): number {
  const status = (error as { status?: unknown } | null)?.status
  return typeof status === 'number' && Number.isInteger(status) ? status : -1
}

/** /music/* 是旧明文路径；加密信封网关只认 /app/*（与 1.1.2 normalizeAppEndpoint 的映射一致） */
function toAppPath(path: string): string {
  if (path === '/music') return '/app'
  if (path.startsWith('/music/')) return `/app/${path.slice('/music/'.length)}`
  return path
}

/**
 * /app/* 已强制走私有协议加密信封：authst 随请求体提交（服务端同时兼容 X-Api-Key）。
 * 协议/HTTP 层失败映射为对用户有意义的错误：401/403 → 提示检查卡密，其余 → 服务请求失败。
 */
async function postThroughEnvelope(
  apiOrigin: string,
  path: string,
  body: Record<string, unknown>,
  signal?: AbortSignal
): Promise<AmResponse> {
  const url = new URL(path, `${apiOrigin}/`)
  if (url.origin !== apiOrigin || url.username || url.password) {
    throw new Error('Apple Music 服务地址无效')
  }
  const authst = currentAuthst()
  const payload = authst && body.authst === undefined ? { ...body, authst } : body
  try {
    return await appApi.appApiPostJson<AmResponse>(
      `${toAppPath(url.pathname)}${url.search}`,
      payload,
      { signal, headers: authst ? { 'X-Api-Key': authst } : undefined }
    )
  } catch (error) {
    if (signal?.aborted) throw error
    // 非 2xx 但带 JSON 业务体（如 {code:410}）时交回给调用方按 code 判定（与旧 requestJson 行为一致）
    const errorBody = (error as { body?: unknown } | null)?.body
    if (errorBody && typeof errorBody === 'object' && !Array.isArray(errorBody)) {
      return errorBody as AmResponse
    }
    const status = appApiStatusOf(error)
    if (status === 401 || status === 403) throw new Error('Apple Music 服务拒绝请求，请检查卡密')
    throw new Error('Apple Music 服务请求失败')
  }
}

export async function amPost(
  path: string,
  body: Record<string, unknown>,
  signal?: AbortSignal
): Promise<AmResponse> {
  const url = new URL(path, `${API_ORIGIN}/`)
  if (url.origin !== API_ORIGIN || url.username || url.password) {
    throw new Error('Apple Music 服务地址无效')
  }
  const response = await postThroughEnvelope(API_ORIGIN, path, body, signal)
  const code = Number(response?.code)
  if (code === 410) retiredPaths.add(url.pathname)
  if (code === 401 || code === 403) throw new Error('Apple Music 服务拒绝请求，请检查卡密')
  if (code !== 200) throw new Error('Apple Music 服务请求失败')
  return response
}

/** A public catalog request needs no card key. The private route can still enrich it. */
export async function tryAmPost(
  path: string,
  body: Record<string, unknown>
): Promise<AmResponse | null> {
  if (retiredPaths.has(path) || !currentAuthst()) return null
  return amPost(path, body, AbortSignal.timeout(4_000)).catch(() => null)
}

export type { TransportFn }
