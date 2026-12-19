import type { LocalPlaylist, MusicItem, PlaylistPageOptions } from '@common'
import { getMusicItemCollectionKey, getZeroIdKugouHash } from '../../common/types/music'
import { getNativeLiveLibrary } from '../native/bridge'
import { getDb } from './db'
import { getMusicItemStorageId } from './song-storage'

interface LivePage {
  songs: string[]
  total: number
  position: number | null
}

export async function replaceLivePlaylistSongs(
  playlistId: number,
  items: MusicItem[],
  addedAt: number
): Promise<boolean> {
  const replace = getNativeLiveLibrary()?.replaceLivePlaylistSongs
  if (typeof replace !== 'function') return false
  await replace(getDb().name, playlistId, serializeLiveSongs(items), addedAt)
  return true
}

export async function addLivePlaylistSongs(
  playlistId: number,
  items: MusicItem[],
  addedAt: number,
  atTop: boolean
): Promise<MusicItem[] | null> {
  const add = getNativeLiveLibrary()?.addLivePlaylistSongs
  if (typeof add !== 'function') return null
  const indexes = await add(getDb().name, playlistId, serializeLiveSongs(items, true), addedAt, atTop)
  return indexes.map((index) => items[index])
}

function serializeLiveSongs(items: MusicItem[], includeCollectionKey = false): string {
  return JSON.stringify(
    items.map((item) => {
      const storageId = getMusicItemStorageId(item)
      if (!Number.isSafeInteger(storageId) || typeof item.type !== 'string') {
        throw new Error('歌单包含无法写入的歌曲标识')
      }
      const identity = includeCollectionKey
        ? { collectionKey: getMusicItemCollectionKey(item) }
        : { kugouHash: getZeroIdKugouHash(item) } // Older addons use this field when replacing.
      return { storageId, source: item.type, item, ...identity }
    })
  )
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((song) => typeof song === 'string')
}

export async function readLiveLibraryPlaylists(): Promise<LocalPlaylist[] | null> {
  const read = getNativeLiveLibrary()?.readLiveLibraryPlaylists
  if (typeof read !== 'function') return null
  try {
    const rows = JSON.parse(await read(getDb().name)) as LocalPlaylist[]
    if (!Array.isArray(rows)) return null
    return rows.map((row) => {
      if (
        !Number.isSafeInteger(row.id) ||
        typeof row.name !== 'string' ||
        !Number.isSafeInteger(row.createdAt) ||
        !Number.isSafeInteger(row.songCount) ||
        row.songCount < 0 ||
        typeof row.autoRefresh !== 'boolean' ||
        typeof row.isSystem !== 'boolean'
      ) {
        throw new Error('Invalid native playlist summary')
      }
      return {
        ...row,
        coverUrl: row.coverUrl || undefined,
        remoteSource: row.remoteSource ?? undefined,
        remoteId: row.remoteId ?? undefined,
        systemKind: row.systemKind ?? undefined
      }
    })
  } catch {
    return null
  }
}

export async function readLiveLibrarySongs(
  playlistId: number,
  limit?: number,
  offset = 0
): Promise<string[] | null> {
  const read = getNativeLiveLibrary()?.readLiveLibrarySongs
  if (
    typeof read !== 'function' ||
    !Number.isSafeInteger(playlistId) ||
    (limit != null && (!Number.isSafeInteger(limit) || !Number.isSafeInteger(offset)))
  ) {
    return null
  }
  try {
    const rows: unknown = JSON.parse(
      await read(getDb().name, playlistId, limit ?? undefined, limit == null ? undefined : offset)
    )
    return isStringArray(rows) ? rows : null
  } catch {
    return null
  }
}

export async function readLiveLibrarySongKeys(playlistId: number): Promise<string[] | null> {
  const native = getNativeLiveLibrary()
  const read = native?.readLiveLibrarySongKeys
  if (typeof read !== 'function') return null
  try {
    const keys: unknown = JSON.parse(await read(getDb().name, playlistId))
    if (!isStringArray(keys)) return null
    // Builds before native batch insertion emitted proxy IDs for Qishui favorites.
    if (!native?.addLivePlaylistSongs && keys.some((key) => key.endsWith('_qs'))) return null
    return keys
  } catch {
    return null
  }
}

export async function readLiveLibraryPage(
  playlistId: number,
  { query, limit, offset, locate }: PlaylistPageOptions
): Promise<LivePage | null> {
  const read = getNativeLiveLibrary()?.readLiveLibraryPage
  if (typeof read !== 'function') return null
  try {
    const page = JSON.parse(
      await read(getDb().name, playlistId, query.toLowerCase(), limit, offset, locate?.id, locate?.type)
    ) as LivePage
    if (
      !Number.isSafeInteger(page.total) ||
      page.total < 0 ||
      !isStringArray(page.songs) ||
      page.songs.length !== Math.min(limit, Math.max(0, page.total - offset)) ||
      (page.position !== null &&
        (!locate ||
          !Number.isSafeInteger(page.position) ||
          page.position < 0 ||
          page.position >= page.total))
    ) {
      return null
    }
    return page
  } catch {
    return null
  }
}
