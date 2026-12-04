import { GET_URL_ENDPOINT } from '@common'
import { currentAuthst } from '../../auth/manager'
import { requestJson } from '../../net/request'

const API_ORIGIN = new URL(GET_URL_ENDPOINT).origin
const retiredPaths = new Set<string>()

export interface AmResponse {
  code?: number | string
  data?: unknown
  info?: unknown
  hasNext?: boolean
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
  const response = await requestJson<AmResponse>(url.href, {
    method: 'POST',
    redirect: 'error',
    headers: { 'X-Api-Key': currentAuthst() },
    body,
    signal
  }).catch((error: unknown) => {
    if (signal?.aborted) throw error
    throw new Error('Apple Music 服务请求失败')
  })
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
