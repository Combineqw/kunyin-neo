import { app } from 'electron'
import type { MusicItem, MusicSource, QQMusicItem } from '@common'
import { appEvent } from '../../core/events'
import { getProvider } from '../../providers'
import { queryAllPlaylistSongsRaw, updateSongsInfoBatch } from '../../store/library'

// 早期 QQ 云曲目在 SQLite 中可能仍有独立的 type；现在的 provider 返回 qq。
type LegacyQQCloudItem = Omit<QQMusicItem, 'type'> & { type: 'qqc' }
type RefreshItem = MusicItem | LegacyQQCloudItem

export function mergeRefreshedSong(existing: RefreshItem, fresh: RefreshItem): RefreshItem {
  if (existing.type === 'local') return existing
  const base = {
    type: existing.type,
    id: existing.id,
    title: fresh.title || existing.title,
    artist: fresh.artist || existing.artist,
    album: fresh.album || existing.album,
    cover: fresh.cover || existing.cover,
    duration: fresh.duration > 0 ? fresh.duration : existing.duration,
    qualities:
      fresh.qualities && Object.keys(fresh.qualities).length > 0
        ? fresh.qualities
        : existing.qualities,
    tags: fresh.tags ?? existing.tags,
    albumId: fresh.albumId ?? existing.albumId,
    singers: fresh.singers?.length ? fresh.singers : existing.singers,
    mvid: fresh.mvid ?? existing.mvid
  }
  switch (existing.type) {
    case 'qqc': {
      const detail = fresh.type === 'qq' || fresh.type === 'qqc' ? fresh : null
      return {
        ...existing,
        ...base,
        type: existing.type,
        mid: detail?.mid || existing.mid || '',
        albumMid: detail?.albumMid || existing.albumMid || '',
        mediaMid: detail?.mediaMid || existing.mediaMid || '',
        vs: detail?.vs ?? existing.vs,
        sizeNew: detail?.sizeNew ?? existing.sizeNew
      }
    }
    case 'qq': {
      const detail = fresh.type === 'qq' ? fresh : null
      return {
        ...base,
        type: existing.type,
        mid: detail?.mid || existing.mid,
        albumMid: detail?.albumMid || existing.albumMid,
        mediaMid: detail?.mediaMid || existing.mediaMid,
        vs: detail?.vs ?? existing.vs,
        sizeNew: detail?.sizeNew ?? existing.sizeNew
      }
    }
    case 'kg': {
      const detail = fresh.type === 'kg' ? fresh : null
      let hash = detail?.hash || existing.hash
      if (existing.hash && detail) {
        const valid = new Set(
          [detail.hash, ...(detail.allHash ?? [])]
            .filter(Boolean)
            .map((value) => value.toLowerCase())
        )
        if (valid.has(existing.hash.toLowerCase())) hash = existing.hash
      }
      return {
        ...base,
        type: existing.type,
        hash,
        allHash: detail?.allHash?.length ? detail.allHash : existing.allHash,
        audioId: detail?.audioId || existing.audioId,
        mixsongmid: detail?.mixsongmid ?? existing.mixsongmid,
        lyricAccessKey: existing.lyricAccessKey,
        lyricDownloadId: existing.lyricDownloadId
      }
    }
    case 'am':
      return {
        ...base,
        type: existing.type,
        previewUrl: (fresh.type === 'am' ? fresh.previewUrl : undefined) ?? existing.previewUrl
      }
    case 'qs': {
      const detail = fresh.type === 'qs' ? fresh : null
      return {
        ...base,
        type: existing.type,
        trackId: detail?.trackId ?? existing.trackId,
        vid: detail?.vid ?? existing.vid
      }
    }
    case 'joox':
      return {
        ...base,
        type: existing.type,
        mid: (fresh.type === 'joox' ? fresh.mid : undefined) ?? existing.mid
      }
    case 'wy':
    case 'kw':
      return { ...base, type: existing.type }
  }
}

export function jsonEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
    for (let i = 0; i < a.length; i++) {
      if (!jsonEqual(a[i], b[i])) return false
    }
    return true
  }
  const left = a as Record<string, unknown>
  const right = b as Record<string, unknown>
  const leftKeys = Object.keys(left).filter((key) => left[key] !== undefined)
  const rightKeys = Object.keys(right).filter((key) => right[key] !== undefined)
  return (
    leftKeys.length === rightKeys.length &&
    leftKeys.every(
      (key) => Object.prototype.hasOwnProperty.call(right, key) && jsonEqual(left[key], right[key])
    )
  )
}

interface RefreshStats {
  total: number
  updated: number
  failed: number
}

let inflight: Promise<RefreshStats> | null = null

export function refreshAllLocalPlaylistSongs(signal?: AbortSignal): Promise<RefreshStats> {
  if (inflight) return inflight
  inflight = refresh(signal).finally(() => {
    inflight = null
  })
  return inflight
}

async function refresh(signal?: AbortSignal): Promise<RefreshStats> {
  const startedAt = Date.now()
  const stats: RefreshStats = { total: 0, updated: 0, failed: 0 }
  const groups = new Map<MusicSource, ReturnType<typeof queryAllPlaylistSongsRaw>>()
  if (!signal?.aborted) {
    for (const row of queryAllPlaylistSongsRaw()) {
      // SQLite 查询已校验音源，仍按原始 source + songId 回写。
      const source = row.source as MusicSource
      if (source === 'local' || row.item.type === 'local' || !getProvider(source)) continue
      const group = groups.get(source)
      if (group) group.push(row)
      else groups.set(source, [row])
      stats.total++
    }
  }
  console.info('开始刷新本地列表歌曲元数据', { total: stats.total, sources: [...groups.keys()] })
  await Promise.allSettled(
    [...groups.entries()].map(async ([source, rows]) => {
      const provider = getProvider(source)
      if (signal?.aborted || !provider) return
      try {
        const refreshed = await provider.refreshSongs(
          rows.map(({ item }) => item),
          signal
        )
        if (signal?.aborted) return
        let failed = 0
        const updates: typeof rows = []
        for (const [i, row] of rows.entries()) {
          const fresh = refreshed[i]
          if (!fresh) {
            failed++
            continue
          }
          const item = JSON.parse(JSON.stringify(mergeRefreshedSong(row.item, fresh))) as MusicItem
          if (!jsonEqual(row.item, item)) updates.push({ ...row, item })
        }
        if (updates.length) stats.updated += updateSongsInfoBatch(updates)
        stats.failed += failed
      } catch {
        if (signal?.aborted) return
        stats.failed += rows.length
        // 不输出第三方异常中可能含有请求 URL、Cookie 的详情。
        console.warn('平台歌曲元数据刷新失败', { source, count: rows.length })
      }
    })
  )
  console.info('本地列表歌曲元数据刷新完成', { ...stats, durationMs: Date.now() - startedAt })
  return stats
}

let registered = false

export function registerSongRefresh(): void {
  if (registered) return
  registered = true
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  function onInited(): void {
    appEvent.off('app-inited', onInited)
    if (controller.signal.aborted) return
    timer = setTimeout(() => {
      timer = undefined
      void refreshAllLocalPlaylistSongs(controller.signal).catch(() => {
        console.warn('无法读取本地列表以刷新歌曲元数据')
      })
    }, 4000)
  }
  appEvent.on('app-inited', onInited)
  app.once('before-quit', () => {
    appEvent.off('app-inited', onInited)
    clearTimeout(timer)
    controller.abort()
  })
}
