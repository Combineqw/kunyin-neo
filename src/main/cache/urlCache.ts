/**
 * 播放地址缓存：避免切回刚听过的歌时重复请求后端 getUrl。
 * 直链本身带签名时效（后端 _cacheTTL，默认 600s），按 expire 判活并留 60s 余量；
 * 播放失败（403/过期）时经 PLAYER_URL_INVALIDATE 主动失效。
 */
import { getMusicItemKey, type MediaInfoResult, type MusicItem } from '@common'
import { LruJsonStore } from './lruStore'

/** 命中要求的最低剩余时效（过临界点宁可重新解析） */
const MIN_REMAINING_MS = 60_000

const store = new LruJsonStore<MediaInfoResult>('url-cache.json', 200)

function keyOf(item: MusicItem, qualityId: string, namespace: string): string {
  // LX 同步的酷狗歌曲可能都为 id=0；必须使用 hash 标识，并隔离音源配置版本。
  // 新键不兼容旧的 type_id_quality 键，避免已落盘的碰撞地址继续被命中。
  return JSON.stringify(['media-v2', namespace, getMusicItemKey(item), qualityId])
}

export function getCachedMediaInfo(
  item: MusicItem,
  qualityId: string,
  namespace = 'builtin'
): MediaInfoResult | null {
  const info = store.get(keyOf(item, qualityId, namespace))
  if (!info || !info.isSuccess || !info.playUrl) return null
  if (!info.expire || info.expire - Date.now() < MIN_REMAINING_MS) return null
  return info
}

export function setCachedMediaInfo(
  item: MusicItem,
  qualityId: string,
  info: MediaInfoResult,
  namespace = 'builtin'
): void {
  // 只缓存标了时效的成功结果（Provider 自定义解析 expire=0 的不入库）
  if (!info.isSuccess || !info.playUrl || !info.expire) return
  if (info.expire - Date.now() < MIN_REMAINING_MS) return
  store.set(keyOf(item, qualityId, namespace), info)
}

export function invalidateMediaInfo(
  item: MusicItem,
  qualityId: string,
  namespace = 'builtin'
): void {
  store.delete(keyOf(item, qualityId, namespace))
}

/** 缓存条目数（设置页展示） */
export function countCachedMediaInfo(): number {
  return store.size()
}

/** 清空播放地址缓存（设置页清理按钮） */
export function clearMediaInfoCache(): void {
  store.clear()
}
