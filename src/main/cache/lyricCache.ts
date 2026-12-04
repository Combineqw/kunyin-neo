/**
 * 歌词缓存：getLyric 每首歌只需拉一次（歌词内容不变，含"无歌词"的负缓存）。
 * LRU 500 条，磁盘持久化；key 用跨端统一的 getMusicItemKey。
 */
import { EMPTY_LYRIC, getMusicItemKey, type Lyric, type MusicItem } from '@common'
import { LruJsonStore } from './lruStore'

/**
 * 全平台酷狗回退的完成度。旧缓存/旧版写入的 1 分不清「只问过平台」还是「跑过酷狗」，
 * 一律按未完成处理：多搜一次酷狗只是浪费一次请求，而误判成已完成会让这首歌词永远空着。
 */
const FALLBACK_PENDING = 0
const FALLBACK_DONE = 2

interface LyricEntry {
  lyric: Lyric
  /** 已运行到当前进度的全平台回退；缺省（含旧版固定写的 1）视为还没跑过回退。 */
  fallbackVersion?: number
}

export interface CachedLyric {
  lyric: Lyric
  fallbackChecked: boolean
}

const store = new LruJsonStore<LyricEntry>('lyric-cache.json', 500)

export function getCachedLyric(item: MusicItem): CachedLyric | null {
  const entry = store.get(getMusicItemKey(item))
  if (!entry) return null
  return {
    lyric: entry.lyric,
    fallbackChecked: (entry.fallbackVersion ?? FALLBACK_PENDING) >= FALLBACK_DONE
  }
}

/** 调用方拿到结果时酷狗回退已经跑完（含「跑过但还是空」）。 */
export function setCachedLyric(item: MusicItem, lyric: Lyric): void {
  store.set(getMusicItemKey(item), { lyric, fallbackVersion: FALLBACK_DONE })
}

/** 与 player/enrich 同口径：主歌词为空即视为「没词」 */
function hasMainLyric(lyric: Lyric): boolean {
  return !!(lyric.ttml?.trim() || lyric.char.trim() || lyric.lrc.trim())
}

/**
 * 没搜到词时写负缓存，但绝不覆盖缓存里已有的真歌词，返回是否真的写入。
 *
 * 收不到词只是「这一次没查到」（网络、匹配、源站限流都会发生），缓存里那份是之前真拿到的；
 * 让空结果盖掉它，用户会看到歌词凭空消失，下次播放也未必还能补回来。
 */
export function setCachedLyricMiss(item: MusicItem, lyric: Lyric = { ...EMPTY_LYRIC }): boolean {
  const key = getMusicItemKey(item)
  const existing = store.get(key)
  if (existing && hasMainLyric(existing.lyric)) return false
  store.set(key, { lyric, fallbackVersion: FALLBACK_PENDING })
  return true
}

/** 缓存条目数（设置页展示） */
export function countCachedLyric(): number {
  return store.size()
}

/** 清空歌词缓存（设置页清理按钮） */
export function clearLyricCache(): void {
  store.clear()
}
