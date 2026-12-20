/**
 * 统一播放地址解析：六大平台共用自建后端（对应 Android tool/MusicUrlHelper.kt）。
 * POST GET_URL_ENDPOINT { platform, musicId, quality, authst } → { url, ekey?, _cacheTTL? }
 * 返回 ekey 时为加密流，由本地音频代理边下边解密。
 */
import {
  BACKEND_PLATFORM,
  type CustomSourceSelection,
  type EncryptionInfo,
  type MediaInfoResult,
  type MusicItem
} from '@common'
import { GET_URL_ENDPOINT } from '@common'
import { getProvider } from './index'
import { parseQishuiEncryption, type QishuiMediaFields } from './qs/media'
import { getMediaAuthContext } from '../auth/manager'
import { customSources } from '../sources'
import { matchesSourceSelection } from '../sources/service'
import { getCachedMediaInfo, invalidateMediaInfo, setCachedMediaInfo } from '../cache/urlCache'
import {
  nativeExtractBackendMusicId,
  nativeParseMediaInfoResponse
} from '../native/bridge-runtime.js'
// 命名空间导入：测试桩（m97 等）只提供 requestJson 时保持可链接
import * as appApi from '../net/appApi'

/** 各平台送给后端的 musicId 取值（对应 MusicUrlHelper 的提取规则，优先走 Rust 原生解析） */
function extractMusicId(item: MusicItem): string {
  if (item.type === 'qs') return item.trackId || String(item.id)
  const mid = 'mid' in item ? (item as unknown as { mid?: string }).mid : undefined
  const hash = 'hash' in item ? (item as unknown as { hash?: string }).hash : undefined
  const nativeId = nativeExtractBackendMusicId(item.type, item.id, mid, hash)
  if (nativeId) return nativeId
  switch (item.type) {
    case 'qq':
      return item.mid
    case 'joox':
      return item.mid ?? String(item.id)
    case 'kg':
      return item.hash.toLowerCase()
    default:
      return String(item.id)
  }
}

interface GetUrlResponse extends QishuiMediaFields {
  code: number
  url?: string
  _cacheTTL?: number
  message?: string
  kind?: 'apple-hls'
  adamId?: string
  keyEndpoint?: string
  codec?: string
  audioGroup?: string
  bitrate?: number
  sampleRate?: number
  bitDepth?: number
}

function builtinCacheNamespace(sourceKey: string, authScope: string): string {
  return JSON.stringify(['builtin-cdk-v1', sourceKey, authScope])
}

/** Identity for work that outlives URL resolution, such as preparing a native stream. */
export function currentMediaResolutionKey(): string {
  const sourceKey = customSources.currentKey()
  return customSources.isUsingCustomSource()
    ? sourceKey
    : builtinCacheNamespace(sourceKey, String(getMediaAuthContext().generation))
}

function appleHlsFields(
  item: MusicItem,
  response: GetUrlResponse | null
): Partial<MediaInfoResult> {
  if (item.type !== 'am' || response?.kind !== 'apple-hls') return {}
  const { kind, adamId, keyEndpoint, codec, audioGroup, bitrate, sampleRate, bitDepth } = response
  return { kind, adamId, keyEndpoint, codec, audioGroup, bitrate, sampleRate, bitDepth }
}

/** 内建后端 /app/getUrl 暂时无法完成解析时给用户的说明 */
const BACKEND_REJECTED_HINT =
  '在线音源服务拒绝了内建解析请求（HTTP 403），可能是服务端策略调整；可稍后重试，或在「设置 → 音源」导入自定义音源并点「设为当前」后继续播放'

function backendStatusOf(error: unknown): number | undefined {
  const status = (error as { status?: unknown } | null)?.status
  return typeof status === 'number' && Number.isInteger(status) ? status : undefined
}

/** 后端用推广音频顶替真实播放地址时的固定 CDN 主机（沿用 1.1.2 的拦截名单） */
const BACKEND_PROMO_HOSTS = new Set(['cdn-img.gitcode.com'])

function isBackendPromoUrl(raw: string): boolean {
  try {
    return BACKEND_PROMO_HOSTS.has(new URL(raw).hostname)
  } catch {
    return false
  }
}

/**
 * 调用内建后端 getUrl（经私有协议加密信封：握手 + 会话封包，由 appApi.appApiPostJson 负责）。
 * 不再把异常吞成 null：区分网络异常 / 网关拒绝(401/403/429/5xx) / 业务错误，
 * 让播放失败原因如实呈现，而不是一律「获取播放地址失败」。
 */
async function requestBackendGetUrl(payload: Record<string, unknown>): Promise<
  | { ok: true; resp: GetUrlResponse }
  | { ok: false; reason: string }
> {
  let resp: GetUrlResponse | null = null
  try {
    const parsed: unknown = await appApi.appApiPostJson<GetUrlResponse>(
      new URL(GET_URL_ENDPOINT).pathname,
      payload
    )
    resp = parsed && typeof parsed === 'object' ? (parsed as GetUrlResponse) : null
  } catch (error) {
    const status = backendStatusOf(error)
    if (status === undefined) {
      return { ok: false, reason: '无法连接在线音源服务，请检查网络或代理后重试' }
    }
    if (status === 401 || status === 403) return { ok: false, reason: BACKEND_REJECTED_HINT }
    if (status === 429) {
      return { ok: false, reason: `在线音源服务请求过于频繁（HTTP ${status}），请稍后重试` }
    }
    if (status >= 500) {
      return { ok: false, reason: `在线音源服务暂时不可用（HTTP ${status}），请稍后重试` }
    }
    return { ok: false, reason: `在线音源服务返回了无法识别的内容（HTTP ${status}），请稍后重试` }
  }
  if (!resp) return { ok: false, reason: '在线音源服务返回了无法识别的内容，请稍后重试' }
  return { ok: true, resp }
}

export async function fetchMediaUrl(
  item: MusicItem,
  qualityId: string,
  authst = ''
): Promise<MediaInfoResult> {
  const musicId = extractMusicId(item)
  const backend = await requestBackendGetUrl({
    platform: BACKEND_PLATFORM[item.type],
    musicId,
    quality: qualityId,
    authst
  })
  if (!backend.ok) {
    return {
      source: item.type,
      playUrl: '',
      expire: 0,
      isSuccess: false,
      quality: qualityId,
      rejectReason: backend.reason
    }
  }
  const resp = backend.resp

  // 后端在无有效卡密/未解锁时会以 code 200 + 推广音频直链顶替真实播放地址（沿用 1.1.2 的拦截名单）；
  // 必须先于原生解析/各平台分支拦截，否则会被误当成可播地址
  if (typeof resp.url === 'string' && resp.url && isBackendPromoUrl(resp.url)) {
    return {
      source: item.type,
      playUrl: '',
      expire: 0,
      isSuccess: false,
      quality: qualityId,
      rejectReason:
        '内建解析未返回真实播放地址（后端返回的是推广音频，需有效卡密解锁，或在「设置 → 音源」启用自定义音源）'
    }
  }

  let qishuiEncryptionInfo: EncryptionInfo | undefined
  if (resp?.code === 200 && resp.url && item.type === 'qs') {
    const qishuiEncryption = parseQishuiEncryption(resp)
    if (qishuiEncryption.error) {
      return {
        source: item.type,
        playUrl: '',
        expire: 0,
        isSuccess: false,
        quality: qualityId,
        rejectReason: qishuiEncryption.error
      }
    }
    qishuiEncryptionInfo = qishuiEncryption.info
  }

  const nativeParsed = resp
    ? nativeParseMediaInfoResponse<MediaInfoResult>(item.type, qualityId, resp)
    : null
  if (nativeParsed) {
    return {
      ...nativeParsed,
      ...(nativeParsed.isSuccess ? appleHlsFields(item, resp) : {}),
      ...(qishuiEncryptionInfo ? { encryptionInfo: qishuiEncryptionInfo } : {}),
      musicItem: item
    }
  }

  if (!resp || resp.code !== 200 || !resp.url) {
    return {
      source: item.type,
      playUrl: '',
      expire: 0,
      isSuccess: false,
      quality: qualityId,
      rejectReason:
        (typeof resp?.message === 'string' && resp.message.trim() ? resp.message.trim() : '') ||
        '获取播放地址失败（在线音源服务未返回可播放地址）'
    }
  }

  const ekey =
    item.type !== 'qs' && resp.ekey && resp.ekey.length > 0 && resp.ekey !== 'null'
      ? resp.ekey
      : undefined
  return {
    source: item.type,
    playUrl: resp.url,
    expire: Date.now() + (resp._cacheTTL ?? 600) * 1000,
    isSuccess: true,
    quality: qualityId,
    musicItem: item,
    encryptionInfo: qishuiEncryptionInfo ?? (ekey ? { isEncrypt: true, ekey } : undefined),
    ...appleHlsFields(item, resp)
  }
}

/**
 * 统一播放地址解析：Provider 自定义解析优先（provider.resolveMediaInfo），否则回退后端 getUrl
 * 并注入当前卡密 authst。播放（player handler）与下载（download manager）共用此入口。
 * 成功结果按直链时效缓存，切回最近听过的歌不再重复请求后端。
 */
export async function resolveMediaInfo(
  item: MusicItem,
  qualityId: string,
  expectedCustomSource?: CustomSourceSelection
): Promise<MediaInfoResult> {
  // 本地歌曲不走解析（播放在 player handler 直接注册文件流；下载对本地文件无意义）
  if (item.type === 'local') {
    return {
      source: item.type,
      playUrl: '',
      expire: 0,
      isSuccess: false,
      quality: qualityId,
      rejectReason: '本地歌曲无需解析'
    }
  }
  try {
    const context = await customSources.context()
    if (
      expectedCustomSource !== undefined &&
      !matchesSourceSelection(context, expectedCustomSource)
    ) {
      throw new Error('当前音源已变化，请重新验证后试听')
    }
    const auth = context.source ? null : getMediaAuthContext()
    const namespace = auth ? builtinCacheNamespace(context.key, auth.cacheScope) : context.key
    const checkAuthContext = (): void => {
      if (auth && getMediaAuthContext().generation !== auth.generation) {
        throw new Error('卡密已变更，请重新播放；旧解析结果已丢弃')
      }
    }
    const cached = getCachedMediaInfo(item, qualityId, namespace)
    if (cached) {
      if (customSources.currentKey() !== context.key)
        throw new Error('音源已切换，请重新播放；旧缓存地址已丢弃')
      checkAuthContext()
      return cached
    }
    let info: MediaInfoResult
    if (auth) {
      const provider = getProvider(item.type)
      const custom = provider ? await provider.resolveMediaInfo(item, qualityId) : null
      if (customSources.currentKey() !== context.key)
        throw new Error('音源已切换，请重新播放；旧解析结果已丢弃')
      checkAuthContext()
      info = custom ?? (await fetchMediaUrl(item, qualityId, auth.authst))
    } else {
      // A selected source owns the result. Do not silently fall back or read authst.
      info = await customSources.resolve(context, item, qualityId)
    }
    if (customSources.currentKey() !== context.key) {
      return {
        source: item.type,
        playUrl: '',
        expire: 0,
        isSuccess: false,
        quality: qualityId,
        rejectReason: '音源已切换，请重新播放；旧解析结果已丢弃'
      }
    }
    checkAuthContext()
    setCachedMediaInfo(item, qualityId, info, namespace)
    return info
  } catch (error) {
    return {
      source: item.type,
      playUrl: '',
      expire: 0,
      isSuccess: false,
      quality: qualityId,
      rejectReason: error instanceof Error ? error.message : '音源解析失败'
    }
  }
}

/** 播放失败（直链 403/过期）时使缓存失效，下次重新解析。 */
export function invalidateMediaUrl(item: MusicItem, qualityId: string): void {
  const sourceKey = customSources.currentKey()
  const namespace = customSources.isUsingCustomSource()
    ? sourceKey
    : builtinCacheNamespace(sourceKey, getMediaAuthContext().cacheScope)
  invalidateMediaInfo(item, qualityId, namespace)
}
