import { BACKEND_PLATFORM, type MusicSource } from '@common'
import {
  nativeBuildCustomHttpRequest,
  nativeParseCustomHttpResponse
} from '../native/bridge-runtime.js'

export interface HttpSourceIdentity {
  type: MusicSource
  id: number
  mid?: string
  hash?: string
}

export type HttpSourceRequest = {
  platform: string
  musicId: string
  quality: string
}

export interface HttpSourceResponse {
  playUrl: string
  expire: number
  encryptionInfo?: { isEncrypt: true; ekey: string }
}

const MAX_RESPONSE_BYTES = 1024 * 1024
const MAX_TTL_ARRAY_DEPTH = 128
const INVALID_JSON =
  'HTTP 解析接口未返回有效的 UTF-8 JSON；若这是 LX 脚本链接，请使用“通过 HTTPS 地址导入”'

/** Only an unavailable optional native method selects compatibility. Rejections escape. */
export function buildHttpSourceRequest(
  item: HttpSourceIdentity,
  quality: string
): HttpSourceRequest {
  const native = nativeBuildCustomHttpRequest(item, quality)
  return native === null
    ? buildHttpSourceRequestCompat(item, quality)
    : (native as HttpSourceRequest)
}

export async function parseHttpSourceResponse(
  bytes: Uint8Array,
  nowMs = Date.now()
): Promise<HttpSourceResponse> {
  const native = await nativeParseCustomHttpResponse(bytes, nowMs)
  return native === null
    ? parseHttpSourceResponseCompat(bytes, nowMs)
    : (native as HttpSourceResponse)
}

function identity(value: unknown): string {
  if (typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value)))
    return String(value)
  throw new Error('音源歌曲标识无效')
}

function validateTtlArrayDepth(value: unknown): void {
  if (!Array.isArray(value)) return
  const pending: { values: unknown[]; depth: number }[] = [{ values: value, depth: 1 }]
  while (pending.length) {
    const current = pending.pop()!
    if (current.depth > MAX_TTL_ARRAY_DEPTH) throw new Error('音源缓存时效无效')
    for (const nested of current.values) {
      if (Array.isArray(nested)) pending.push({ values: nested, depth: current.depth + 1 })
    }
  }
}

export function buildHttpSourceRequestCompat(
  item: HttpSourceIdentity,
  quality: string
): HttpSourceRequest {
  let musicId: string
  switch (item.type) {
    case 'kg':
      if (typeof item.hash !== 'string') throw new Error('音源歌曲标识无效')
      musicId = item.hash.toLowerCase()
      break
    case 'qq':
      if (typeof item.mid !== 'string') throw new Error('音源歌曲标识无效')
      musicId = item.mid
      break
    case 'joox':
      if (item.mid != null && typeof item.mid !== 'string') throw new Error('音源歌曲标识无效')
      musicId = item.mid ?? identity(item.id)
      break
    case 'kw':
    case 'wy':
    case 'qqc':
      musicId = identity(item.id)
      break
    default:
      throw new Error('HTTP 音源不支持此平台')
  }
  return { platform: BACKEND_PLATFORM[item.type], musicId, quality }
}

/** Preserve Number(JSON-value), including arrays, radix strings and fractional TTLs. */
export function parseHttpSourceResponseCompat(
  bytes: Uint8Array,
  nowMs = Date.now()
): HttpSourceResponse {
  if (bytes.byteLength > MAX_RESPONSE_BYTES) throw new Error('音源响应超过 1 MiB 限制')
  if (!Number.isFinite(nowMs)) throw new Error('音源缓存时间无效')
  let raw: unknown
  try {
    raw = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes).replace(/^\uFEFF/, ''))
  } catch {
    throw new Error(INVALID_JSON)
  }
  if (
    !raw ||
    typeof raw !== 'object' ||
    Array.isArray(raw) ||
    !('code' in raw) ||
    raw.code !== 200 ||
    !('url' in raw) ||
    typeof raw.url !== 'string' ||
    !raw.url
  )
    throw new Error('接口未返回有效的 code: 200 和 url')
  const value = raw as Record<string, unknown> & { url: string }
  let url: URL
  try {
    url = new URL(value.url)
  } catch {
    throw new Error('音源返回的播放地址无效')
  }
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    value.url.length > 8192
  )
    throw new Error('音源返回的播放地址无效')
  let ttl: number
  try {
    validateTtlArrayDepth(value._cacheTTL)
    ttl = value._cacheTTL === undefined ? 600 : Number(value._cacheTTL)
  } catch {
    throw new Error('音源缓存时效无效')
  }
  const result: HttpSourceResponse = {
    playUrl: value.url,
    expire: Number.isFinite(ttl) && ttl > 0 ? nowMs + Math.min(ttl, 86400) * 1000 : 0
  }
  if (typeof value.ekey === 'string' && value.ekey && value.ekey !== 'null')
    result.encryptionInfo = { isEncrypt: true, ekey: value.ekey }
  return result
}
