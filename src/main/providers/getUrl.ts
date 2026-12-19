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
import { requestJson } from '../net/request'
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

export async function fetchMediaUrl(
  item: MusicItem,
  qualityId: string,
  authst = ''
): Promise<MediaInfoResult> {
  const musicId = extractMusicId(item)
  const resp = await requestJson<GetUrlResponse>(GET_URL_ENDPOINT, {
    method: 'POST',
    body: {
      platform: BACKEND_PLATFORM[item.type],
      musicId,
      quality: qualityId,
      authst
    }
  }).catch(() => null)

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
      rejectReason: resp?.message ?? '获取播放地址失败'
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
