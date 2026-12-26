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

export type LiveWriteOutcome<T> = { done: true; value: T } | { done: false }

let liveWriteSession: number | null = null

/** `KUNYIN_LEGACY_SQLITE=1` forces every store read/write back to better-sqlite3. */
function legacySqliteForced(): boolean {
  const value = process.env.KUNYIN_LEGACY_SQLITE
  return value === '1' || value === 'true'
}

/** `KUNYIN_LIBRARY_STRICT_NATIVE=1` forbids write fallback so packages can drop better-sqlite3. */
function strictNativeLibraryForced(): boolean {
  const value = process.env.KUNYIN_LIBRARY_STRICT_NATIVE
  return value === '1' || value === 'true'
}

function assertSwitchConsistency(): void {
  if (legacySqliteForced() && strictNativeLibraryForced()) {
    throw new Error('KUNYIN_LEGACY_SQLITE 与 KUNYIN_LIBRARY_STRICT_NATIVE 不能同时启用')
  }
}

function parseLiveEnvelope<T>(raw: unknown, op: string): T {
  const malformed = (): Error => new Error(`Rust 曲库写入返回无效结果（${op}）`)
  if (typeof raw !== 'string') throw malformed()
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw malformed()
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw malformed()
  const envelope = parsed as { ok?: unknown; value?: unknown; error?: unknown }
  if (envelope.ok === true) return envelope.value as T
  if (envelope.ok === false && typeof envelope.error === 'string') throw new Error(envelope.error)
  throw malformed()
}

/**
 * Run one atomic library write through the Rust command dispatcher.
 * Returns `{ done: false }` when the native export is missing (or legacy SQLite is forced)
 * so the caller can keep its better-sqlite3 implementation.
 */
export function runLiveLibraryWrite<T>(op: string, buildArgs: () => unknown): LiveWriteOutcome<T> {
  assertSwitchConsistency()
  if (legacySqliteForced()) return { done: false }
  const execute = getNativeLiveLibrary()?.executeLiveLibraryWrite
  if (typeof execute !== 'function') {
    if (strictNativeLibraryForced()) {
      throw new Error(`Rust 曲库写入不可用：原生模块缺少 executeLiveLibraryWrite 导出（${op}）`)
    }
    return { done: false }
  }
  const raw: unknown = execute(getDb().name, liveWriteSession, op, JSON.stringify(buildArgs()))
  return { done: true, value: parseLiveEnvelope<T>(raw, op) }
}

/**
 * Run several commands in one Rust `BEGIN IMMEDIATE` transaction. The callback calls
 * the regular store write helpers, which join the session until it commits or rolls back.
 */
export function runLiveLibraryBatch<T>(work: () => T): LiveWriteOutcome<T> {
  assertSwitchConsistency()
  if (legacySqliteForced()) return { done: false }
  const native = getNativeLiveLibrary()
  const begin = native?.beginLiveLibraryWrite
  const commit = native?.commitLiveLibraryWrite
  const rollback = native?.rollbackLiveLibraryWrite
  if (typeof begin !== 'function' || typeof commit !== 'function' || typeof rollback !== 'function') {
    if (strictNativeLibraryForced()) {
      throw new Error('Rust 曲库写入不可用：原生模块缺少事务会话导出')
    }
    return { done: false }
  }
  // Nested batches join the active session so the outermost callback owns commit/rollback.
  if (liveWriteSession !== null) return { done: true, value: work() }
  const session = begin(getDb().name)
  liveWriteSession = session
  try {
    const value = work()
    commit(session)
    return { done: true, value }
  } catch (error) {
    try {
      rollback(session)
    } catch {
      // Keep the original failure; dropping the connection also rolls back.
    }
    throw error
  } finally {
    liveWriteSession = null
  }
}

export async function replaceLivePlaylistSongs(
  playlistId: number,
  items: MusicItem[],
  addedAt: number
): Promise<boolean> {
  if (legacySqliteForced()) return false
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
  if (legacySqliteForced()) return null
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
  if (legacySqliteForced()) return null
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
  if (legacySqliteForced()) return null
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
  if (legacySqliteForced()) return null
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
  if (legacySqliteForced()) return null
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
