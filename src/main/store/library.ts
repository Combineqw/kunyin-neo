/**
 * 本地曲库 Repository（1:1 移植自 Android `database/LocalMusicStore.kt`）。
 *
 * 曲库使用 SQLite。歌单批量添加和整单替换由可用的 Rust 工作线程处理。
 * Android 的响应式 StateFlow（playlistsFlow/favoritesFlow/revision）改为通过 IPC
 * 主动推送给渲染层：写操作后调 `notifyLibraryChanged()`（由 ipc 层注入），渲染层自行重拉。
 *
 * 收藏和试听列表使用系统歌单。新加入的歌曲遵循列表插入位置设置。
 */
import type {
  LocalPlaylist,
  MusicItem,
  MusicSource,
  PlaylistPage,
  PlaylistPageOptions,
  PlaylistTrackReplacementResult,
  PlaylistSortField,
  PlaylistSortOrder,
  SystemKind
} from '@common'
import { invalidateDailyRecommendations } from './daily-recommendation'
import { getMusicItemCollectionKey as songKey } from '../../common/types/music'
import { getSettings } from './settings'
import { localSongId } from '../modules/local-music/core'
import { readIndexedLibraryPage, scheduleLibraryIndex } from './library-index'
import {
  addLivePlaylistSongs,
  readLiveLibraryPage,
  readLiveLibraryPlaylists,
  readLiveLibrarySongKeys,
  readLiveLibrarySongs,
  replaceLivePlaylistSongs
} from './library-live'
import * as libraryLive from './library-live'
import { runLibraryWrite } from './library-write-queue'
import {
  getDb,
  SYSTEM_KIND_FAVORITES,
  SYSTEM_KIND_TRIAL,
  SYSTEM_FAVORITES_NAME,
  SYSTEM_TRIAL_NAME,
  TABLE_PLAYLIST_SONGS,
  TABLE_PLAYLISTS,
  TABLE_PLAY_EVENTS,
  TABLE_SONG_METADATA,
  TABLE_SONG_REDIRECTS,
  TABLE_SONGS
} from './db'
import { assertSongStorageId, getMusicItemStorageId } from './song-storage'

/** 歌单信息（对应 Android database/Playlist.kt），复用共享类型 */
export type Playlist = LocalPlaylist

// —— 变更通知（多订阅者，等价 Android 的 flow 广播）——
const changeListeners = new Set<() => void>()
let libraryRevision = 0
let trackedChanges: number | undefined
let trackedDataVersion: number | undefined
export function onLibraryChange(cb: () => void): () => void {
  changeListeners.add(cb)
  return () => changeListeners.delete(cb)
}
function notifyChange(): void {
  refreshLibraryRevision()
  for (const cb of changeListeners) cb()
}

function refreshLibraryRevision(): number {
  const { changes, data_version } = getDb()
    .prepare('SELECT total_changes() AS changes, data_version FROM pragma_data_version')
    .get() as {
    changes: number
    data_version: number
  }
  if (trackedChanges !== changes || trackedDataVersion !== data_version) {
    trackedChanges = changes
    trackedDataVersion = data_version
    ++libraryRevision
  }
  return libraryRevision
}

type LiveWriteOutcome<T> = { done: true; value: T } | { done: false }

/**
 * Dispatch one atomic write to the Rust command surface. The arguments are only
 * serialized when the native export is actually used; otherwise the legacy
 * better-sqlite3 implementation below runs unchanged.
 */
function liveWrite<T>(op: string, buildArgs: () => unknown): LiveWriteOutcome<T> {
  const run = (
    libraryLive as {
      runLiveLibraryWrite?: <R>(name: string, build: () => unknown) => LiveWriteOutcome<R>
    }
  ).runLiveLibraryWrite
  return typeof run === 'function' ? run<T>(op, buildArgs) : { done: false }
}

/** Run a multi-statement batch atomically (Rust write session, else better-sqlite3 transaction). */
export function runLibraryBatch<T>(work: () => T): T {
  const run = (
    libraryLive as {
      runLiveLibraryBatch?: <R>(fn: () => R) => LiveWriteOutcome<R>
    }
  ).runLiveLibraryBatch
  if (typeof run === 'function') {
    const outcome = run<T>(work)
    if (outcome.done) return outcome.value
  }
  return getDb().transaction(work)()
}

/** Translate native worker errors so both backends surface the same user-facing text. */
function translateLiveWriteError(error: unknown): unknown {
  if (!(error instanceof Error)) return error
  if (error.message.includes('playlist does not exist')) return new Error('歌单不存在')
  if (error.message.includes('Qishui storage ID collision'))
    return new Error('汽水歌曲的本地标识冲突')
  if (error.message.includes('Kugou storage ID collision'))
    return new Error('酷狗歌曲的本地标识冲突')
  return error
}

// —— 内部 helpers ——
function songSource(item: MusicItem): MusicSource {
  return item.type
}
/** 收藏判定缓存，由 refreshFavoritesCache 重建。 */
const favoriteKeys = new Set<string>()
/** 重定向缓存：key=`id_source` -> 目标 MusicItem */
const redirectCache = new Map<string, MusicItem>()

let trialIdCache = -1
let favoritesIdCache = -1
let initialized = false

function upsertSong(item: MusicItem): void {
  const db = getDb()
  const storageId = getMusicItemStorageId(item)
  assertSongStorageId(db, item, storageId)
  db.prepare(
    `INSERT OR REPLACE INTO ${TABLE_SONGS} (song_id, source, song_json) VALUES (?, ?, ?)`
  ).run(storageId, item.type, JSON.stringify(item))
}

function querySystemPlaylistId(kind: string): number {
  const row = getDb()
    .prepare(`SELECT playlist_id FROM ${TABLE_PLAYLISTS} WHERE system_kind = ? LIMIT 1`)
    .get(kind) as { playlist_id: number } | undefined
  return row ? row.playlist_id : -1
}

function ensureSystemPlaylist(kind: string, name: string, createdAt: number): number {
  const native = liveWrite<{ id: number }>('ensureSystemPlaylist', () => ({
    kind,
    name,
    createdAt
  }))
  if (native.done) return native.value.id
  const existing = querySystemPlaylistId(kind)
  if (existing > 0) return existing
  const info = getDb()
    .prepare(
      `INSERT INTO ${TABLE_PLAYLISTS} (name, created_at, auto_refresh, is_system, system_kind)
       VALUES (?, ?, 0, 1, ?)`
    )
    .run(name, createdAt, kind)
  return Number(info.lastInsertRowid)
}

export function getTrialPlaylistId(): number {
  if (trialIdCache > 0) return trialIdCache
  trialIdCache = ensureSystemPlaylist(SYSTEM_KIND_TRIAL, SYSTEM_TRIAL_NAME, 2)
  return trialIdCache
}

export function getFavoritesPlaylistId(): number {
  if (favoritesIdCache > 0) return favoritesIdCache
  favoritesIdCache = ensureSystemPlaylist(SYSTEM_KIND_FAVORITES, SYSTEM_FAVORITES_NAME, 1)
  return favoritesIdCache
}

/** 首次访问时装载系统歌单 id、重定向缓存与收藏缓存。 */
export function initLibrary(): void {
  if (initialized) return
  getDb() // 触发建库 + seed
  trialIdCache = querySystemPlaylistId(SYSTEM_KIND_TRIAL)
  favoritesIdCache = querySystemPlaylistId(SYSTEM_KIND_FAVORITES)
  refreshRedirectCache()
  refreshFavoritesCache()
  initialized = true
}

// ===== 收藏（基于「我的收藏」系统歌单） =====

export function isFavorite(item: MusicItem): boolean {
  return favoriteKeys.has(songKey(item))
}

export async function queryFavoriteKeysAsync(): Promise<string[]> {
  const playlistId = getFavoritesPlaylistId()
  const revision = refreshLibraryRevision()
  const keys = await readLiveLibrarySongKeys(playlistId)
  const latestRevision = refreshLibraryRevision()
  // Older addons emitted a single key for all zero-ID Kugou tracks.
  if (keys && !keys.includes('0_kg') && revision === latestRevision) return keys
  return queryPlaylistSongs(playlistId).flatMap((item) => (item == null ? [] : [songKey(item)]))
}

export function addFavorite(item: MusicItem): void {
  const pid = getFavoritesPlaylistId()
  if (pid <= 0) return
  addToPlaylist(pid, item)
}

export function removeFavorite(item: MusicItem): void {
  const pid = getFavoritesPlaylistId()
  if (pid <= 0) return
  removeFromPlaylist(pid, item)
}

export function toggleFavorite(item: MusicItem): boolean {
  if (isFavorite(item)) {
    removeFavorite(item)
    return false
  }
  addFavorite(item)
  return true
}

// ===== 试听列表（累积容器，对齐 Android addToTrial） =====

/**
 * 将歌曲加入试听列表。已在列表里的歌曲保持原位。
 */
export function addToTrial(item: MusicItem): void {
  const pid = getTrialPlaylistId()
  if (pid <= 0) return
  addToPlaylist(pid, item)
}

export function queryTrialSongs(): MusicItem[] {
  const pid = getTrialPlaylistId()
  if (pid <= 0) return []
  return queryPlaylistSongs(pid)
}

export async function queryTrialSongsAsync(): Promise<MusicItem[]> {
  const pid = getTrialPlaylistId()
  return pid > 0 ? queryPlaylistSongsAsync(pid) : []
}

// ===== 自定义歌单管理 =====

export function createPlaylist(
  name: string,
  opts: { remoteSource?: string; remoteId?: string; autoRefresh?: boolean } = {}
): number {
  const native = liveWrite<{ id: number }>('createPlaylist', () => ({
    name,
    createdAt: Date.now(),
    remoteSource: opts.remoteSource ?? null,
    remoteId: opts.remoteId ?? null,
    autoRefresh: Boolean(opts.autoRefresh)
  }))
  if (native.done) {
    notifyChange()
    return native.value.id
  }
  // 新建歌单排到自建列表末尾（sort_order = 现有最大值 + 1）
  const info = getDb()
    .prepare(
      `INSERT INTO ${TABLE_PLAYLISTS}
        (name, created_at, remote_source, remote_id, auto_refresh, is_system, sort_order)
       VALUES (?, ?, ?, ?, ?, 0,
         (SELECT COALESCE(MAX(sort_order) + 1, 0) FROM ${TABLE_PLAYLISTS} WHERE is_system = 0))`
    )
    .run(
      name,
      Date.now(),
      opts.remoteSource ?? null,
      opts.remoteId ?? null,
      opts.autoRefresh ? 1 : 0
    )
  notifyChange()
  return Number(info.lastInsertRowid)
}

/**
 * 重排自建歌单顺序（「我的列表」左栏拖拽）。
 * 只对非系统歌单重排；targetIndex 为目标在自建歌单序列中的位置（0 基）。
 */
export function movePlaylist(playlistId: number, targetIndex: number): void {
  const normalizedTarget = Number.isFinite(targetIndex)
    ? targetIndex
    : targetIndex > 0
      ? Number.MAX_SAFE_INTEGER
      : 0
  const native = liveWrite<{ moved: boolean }>('movePlaylist', () => ({
    playlistId,
    targetIndex: normalizedTarget
  }))
  if (native.done) {
    if (!native.value.moved) return
    notifyChange()
    return
  }
  const d = getDb()
  const ids = (
    d
      .prepare(
        `SELECT playlist_id FROM ${TABLE_PLAYLISTS}
         WHERE is_system = 0 ORDER BY sort_order ASC, created_at DESC`
      )
      .all() as { playlist_id: number }[]
  ).map((r) => r.playlist_id)
  const from = ids.indexOf(playlistId)
  if (from < 0) return
  ids.splice(from, 1)
  ids.splice(Math.max(0, Math.min(targetIndex, ids.length)), 0, playlistId)
  const upd = d.prepare(`UPDATE ${TABLE_PLAYLISTS} SET sort_order = ? WHERE playlist_id = ?`)
  const tx = d.transaction(() => ids.forEach((id, i) => upd.run(i, id)))
  tx()
  notifyChange()
}

export function deletePlaylist(playlistId: number): void {
  const native = liveWrite<{ deleted: boolean }>('deletePlaylist', () => ({ playlistId }))
  if (native.done) {
    if (native.value.deleted) notifyChange()
    return
  }
  const d = getDb()
  const row = d
    .prepare(`SELECT is_system FROM ${TABLE_PLAYLISTS} WHERE playlist_id = ?`)
    .get(playlistId) as { is_system: number } | undefined
  if (!row || row.is_system === 1) return // 系统歌单不允许删除
  d.prepare(`DELETE FROM ${TABLE_PLAYLIST_SONGS} WHERE playlist_id = ?`).run(playlistId)
  d.prepare(`DELETE FROM ${TABLE_PLAYLISTS} WHERE playlist_id = ?`).run(playlistId)
  notifyChange()
}

export function renamePlaylist(playlistId: number, newName: string): void {
  const native = liveWrite<null>('renamePlaylist', () => ({ playlistId, newName }))
  if (native.done) {
    notifyChange()
    return
  }
  getDb()
    .prepare(`UPDATE ${TABLE_PLAYLISTS} SET name = ? WHERE playlist_id = ? AND is_system = 0`)
    .run(newName, playlistId)
  notifyChange()
}

export function addToPlaylist(playlistId: number, item: MusicItem): void {
  const atTop = getSettings().list.addToPlaylistPosition === 'top'
  const native = liveWrite<{ added: boolean }>('addToPlaylist', () => ({
    playlistId,
    storageId: getMusicItemStorageId(item),
    source: songSource(item),
    item,
    addedAt: Date.now(),
    atTop
  }))
  if (native.done) {
    if (native.value.added) {
      if (playlistId === favoritesIdCache) {
        favoriteKeys.add(songKey(item))
        invalidateDailyRecommendations()
      }
      notifyChange()
    }
    return
  }
  const d = getDb()
  const source = songSource(item)
  const storageId = getMusicItemStorageId(item)
  const added = d.transaction(() => {
    // Replays can refresh song metadata. Keep the original membership and timestamp.
    upsertSong(item)
    const existing = d
      .prepare(
        `SELECT 1 FROM ${TABLE_PLAYLIST_SONGS} WHERE playlist_id = ? AND song_id = ? AND source = ?`
      )
      .get(playlistId, storageId, source)
    if (existing) return false
    if (atTop) shiftPositionsDirect(playlistId, 1)
    d.prepare(
      `INSERT INTO ${TABLE_PLAYLIST_SONGS}
        (playlist_id, song_id, source, added_at, position)
        VALUES (?, ?, ?, ?, ?)`
    ).run(playlistId, storageId, source, Date.now(), atTop ? 0 : nextPlaylistPosition(playlistId))
    return true
  })()
  if (added) {
    if (playlistId === favoritesIdCache) {
      favoriteKeys.add(songKey(item))
      invalidateDailyRecommendations()
    }
    notifyChange()
  }
}

function nextPlaylistPosition(playlistId: number): number {
  const row = getDb()
    .prepare(
      `SELECT COALESCE(MAX(position) + 1, 0) AS next FROM ${TABLE_PLAYLIST_SONGS} WHERE playlist_id = ?`
    )
    .get(playlistId) as { next: number }
  return row.next
}

/** Insert a batch in input order and emit one change notification. */
export function addToPlaylistBatch(
  playlistId: number,
  items: MusicItem[]
): { added: number; skipped: number } {
  if (!items.length) return { added: 0, skipped: 0 }
  const atTop = getSettings().list.addToPlaylistPosition === 'top'
  const native = liveWrite<{ added: number[] }>('addToPlaylistBatch', () => ({
    playlistId,
    songs: items.map((item) => {
      const storageId = getMusicItemStorageId(item)
      if (!Number.isSafeInteger(storageId) || typeof item.type !== 'string') {
        throw new Error('歌单包含无法写入的歌曲标识')
      }
      return { storageId, source: item.type, item, collectionKey: songKey(item) }
    }),
    addedAt: Date.now(),
    atTop
  }))
  if (native.done) {
    const addedItems = native.value.added.map((index) => items[index])
    return finishPlaylistBatch(playlistId, items.length, addedItems)
  }
  const d = getDb()
  const addedItems = d.transaction(() => {
    if (!d.prepare(`SELECT 1 FROM ${TABLE_PLAYLISTS} WHERE playlist_id = ?`).get(playlistId)) {
      throw new Error('歌单不存在')
    }
    const existing = new Set(
      (
        d
          .prepare(`SELECT song_id, source FROM ${TABLE_PLAYLIST_SONGS} WHERE playlist_id = ?`)
          .all(playlistId) as { song_id: number; source: string }[]
      ).map((row) => `${row.song_id}_${row.source}`)
    )
    const newItems: MusicItem[] = []
    const seen = new Set<string>()
    for (const item of items) {
      const storageId = getMusicItemStorageId(item)
      assertSongStorageId(d, item, storageId)
      const key = `${storageId}_${item.type}`
      if (existing.has(key)) continue
      // De-duplicate incoming items by their full identity, even if two synthetic IDs collide.
      const identity = songKey(item)
      if (seen.has(identity)) continue
      seen.add(identity)
      newItems.push(item)
    }
    if (!newItems.length) return newItems
    if (atTop) shiftPositionsDirect(playlistId, newItems.length)
    let position = atTop ? 0 : nextPlaylistPosition(playlistId)
    const insert = d.prepare(
      `INSERT INTO ${TABLE_PLAYLIST_SONGS}
        (playlist_id, song_id, source, added_at, position) VALUES (?, ?, ?, ?, ?)`
    )
    for (const item of newItems) {
      upsertSong(item)
      insert.run(playlistId, getMusicItemStorageId(item), item.type, Date.now(), position++)
    }
    return newItems
  })()
  return finishPlaylistBatch(playlistId, items.length, addedItems)
}

/** Called through the library write queue to preserve the ordering of mutations. */
export async function addToPlaylistBatchAsync(
  playlistId: number,
  items: MusicItem[]
): Promise<{ added: number; skipped: number }> {
  if (!items.length) return { added: 0, skipped: 0 }
  if (!Number.isSafeInteger(playlistId) || playlistId < 1) {
    throw new Error('无效歌单')
  }
  const atTop = getSettings().list.addToPlaylistPosition === 'top'
  let added: MusicItem[] | null
  try {
    added = await addLivePlaylistSongs(playlistId, items, Date.now(), atTop)
  } catch (error) {
    throw translateLiveWriteError(error)
  }
  return added === null
    ? addToPlaylistBatch(playlistId, items)
    : finishPlaylistBatch(playlistId, items.length, added)
}

function finishPlaylistBatch(
  playlistId: number,
  itemCount: number,
  addedItems: MusicItem[]
): { added: number; skipped: number } {
  if (addedItems.length) {
    if (playlistId === favoritesIdCache) {
      for (const item of addedItems) favoriteKeys.add(songKey(item))
      invalidateDailyRecommendations()
    }
    notifyChange()
  }
  return { added: addedItems.length, skipped: itemCount - addedItems.length }
}

export function removeFromPlaylist(playlistId: number, item: MusicItem): void {
  const native = liveWrite<{ removed: boolean }>('removeFromPlaylist', () => ({
    playlistId,
    storageId: getMusicItemStorageId(item),
    source: songSource(item),
    item
  }))
  if (native.done) {
    if (native.value.removed) {
      if (playlistId === favoritesIdCache) {
        favoriteKeys.delete(songKey(item))
        invalidateDailyRecommendations()
      }
      notifyChange()
    }
    return
  }
  const db = getDb()
  const id = getMusicItemStorageId(item)
  assertSongStorageId(db, item, id)
  const info = db
    .prepare(
      `DELETE FROM ${TABLE_PLAYLIST_SONGS} WHERE playlist_id = ? AND song_id = ? AND source = ?`
    )
    .run(playlistId, id, songSource(item))
  if (info.changes > 0) {
    if (playlistId === favoritesIdCache) {
      favoriteKeys.delete(songKey(item))
      invalidateDailyRecommendations()
    }
    notifyChange()
  }
}

/** Replace one local playlist membership while retaining its position and add timestamp. */
export function replacePlaylistTrack(
  playlistId: number,
  item: MusicItem,
  replacement: MusicItem
): PlaylistTrackReplacementResult {
  if (
    !Number.isSafeInteger(playlistId) ||
    playlistId < 1 ||
    !Number.isSafeInteger(item.id) ||
    !Number.isSafeInteger(replacement.id) ||
    !item.type ||
    !replacement.type
  ) {
    throw new Error('无效的换源请求')
  }

  const native = liveWrite<PlaylistTrackReplacementResult>('replacePlaylistTrack', () => ({
    playlistId,
    oldId: getMusicItemStorageId(item),
    oldSource: item.type,
    oldItem: item,
    newId: getMusicItemStorageId(replacement),
    newSource: replacement.type,
    newItem: replacement
  }))
  if (native.done) {
    const result = native.value
    if (result.status === 'replaced') {
      if (playlistId === favoritesIdCache) {
        favoriteKeys.delete(songKey(item))
        favoriteKeys.add(songKey(replacement))
        invalidateDailyRecommendations()
      }
      scheduleLibraryIndex(refreshLibraryRevision())
      notifyChange()
    }
    return result
  }

  const db = getDb()
  const oldId = getMusicItemStorageId(item)
  const newId = getMusicItemStorageId(replacement)
  assertSongStorageId(db, item, oldId)
  assertSongStorageId(db, replacement, newId)
  const result = db.transaction((): PlaylistTrackReplacementResult => {
    const playlist = db
      .prepare(`SELECT 1 FROM ${TABLE_PLAYLISTS} WHERE playlist_id = ?`)
      .get(playlistId)
    if (!playlist) return { status: 'missing' }

    const original = db
      .prepare(
        `SELECT 1 FROM ${TABLE_PLAYLIST_SONGS}
         WHERE playlist_id = ? AND song_id = ? AND source = ?`
      )
      .get(playlistId, oldId, item.type)
    if (!original) return { status: 'missing' }

    const duplicate = db
      .prepare(
        `SELECT 1 FROM ${TABLE_PLAYLIST_SONGS}
         WHERE playlist_id = ? AND song_id = ? AND source = ?
           AND NOT (song_id = ? AND source = ?)`
      )
      .get(playlistId, newId, replacement.type, oldId, item.type)
    if (duplicate) return { status: 'duplicate' }

    upsertSong(replacement)
    db.prepare(
      `UPDATE ${TABLE_PLAYLIST_SONGS} SET song_id = ?, source = ?
       WHERE playlist_id = ? AND song_id = ? AND source = ?`
    ).run(newId, replacement.type, playlistId, oldId, item.type)
    return { status: 'replaced' }
  })()

  if (result.status === 'replaced') {
    if (playlistId === favoritesIdCache) {
      favoriteKeys.delete(songKey(item))
      favoriteKeys.add(songKey(replacement))
      invalidateDailyRecommendations()
    }
    scheduleLibraryIndex(refreshLibraryRevision())
    notifyChange()
  }
  return result
}

export function moveSongInPlaylist(playlistId: number, item: MusicItem, newPosition: number): void {
  const native = liveWrite<null>('moveSongInPlaylist', () => ({
    playlistId,
    songId: getMusicItemStorageId(item),
    source: songSource(item),
    targetPos: normalizedPosition(newPosition),
    item
  }))
  if (native.done) {
    notifyChange()
    return
  }
  const id = getMusicItemStorageId(item)
  assertSongStorageId(getDb(), item, id)
  moveSongInPlaylistDirect(playlistId, id, songSource(item), newPosition)
  notifyChange()
}

/** SQLite `splice` coerces non-finite targets to the list head or tail. */
function normalizedPosition(value: number): number {
  return Number.isFinite(value) ? value : value > 0 ? Number.MAX_SAFE_INTEGER : 0
}

/**
 * 歌单内歌曲整体排序（LX「排序歌曲」）：按字段与方向重排后重写全部 position。
 * 文本字段用中文感知的 Collator（拼音序、数字自然序）；random 为 Fisher-Yates 打乱。
 */
export function sortPlaylistSongs(
  playlistId: number,
  field: PlaylistSortField,
  order: PlaylistSortOrder
): void {
  const items = queryPlaylistSongs(playlistId)
  if (items.length < 2) return

  let sorted: MusicItem[]
  if (order === 'random') {
    sorted = [...items]
    for (let i = sorted.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1))
      ;[sorted[i], sorted[j]] = [sorted[j], sorted[i]]
    }
  } else {
    const collator = new Intl.Collator('zh-Hans-CN', { numeric: true, sensitivity: 'base' })
    const keyOf = (m: MusicItem): string | number => {
      switch (field) {
        case 'title':
          return m.title
        case 'artist':
          return m.artist
        case 'album':
          return m.album
        case 'duration':
          return m.duration
        case 'source':
          return m.type
      }
    }
    sorted = [...items].sort((a, b) => {
      const ka = keyOf(a)
      const kb = keyOf(b)
      const cmp =
        typeof ka === 'number' && typeof kb === 'number'
          ? ka - kb
          : collator.compare(String(ka), String(kb))
      return order === 'desc' ? -cmp : cmp
    })
  }

  const native = liveWrite<null>('applyPlaylistOrder', () => ({
    playlistId,
    entries: sorted.map((m) => ({ id: getMusicItemStorageId(m), source: songSource(m) }))
  }))
  if (native.done) {
    notifyChange()
    return
  }
  const d = getDb()
  const upd = d.prepare(
    `UPDATE ${TABLE_PLAYLIST_SONGS} SET position = ? WHERE playlist_id = ? AND song_id = ? AND source = ?`
  )
  const tx = d.transaction(() => {
    sorted.forEach((m, i) => upd.run(i, playlistId, getMusicItemStorageId(m), songSource(m)))
  })
  tx()
  notifyChange()
}

/**
 * 整体替换歌单曲目（远端歌单「更新」）：清空后按传入顺序重建。
 * 事务内完成，中途失败自动回滚不丢原数据。
 */
export async function replacePlaylistSongs(playlistId: number, items: MusicItem[]): Promise<void> {
  if (!Number.isSafeInteger(playlistId) || playlistId < 1 || !Array.isArray(items)) {
    throw new Error('无效歌单更新')
  }
  await runLibraryWrite(async () => {
    const now = Date.now()
    let replaced: boolean
    try {
      replaced = await replaceLivePlaylistSongs(playlistId, items, now)
    } catch (error) {
      throw translateLiveWriteError(error)
    }
    if (!replaced) {
      replacePlaylistSongsFallback(playlistId, items, now)
    }
    if (playlistId === favoritesIdCache) {
      favoriteKeys.clear()
      for (const item of items) favoriteKeys.add(songKey(item))
      invalidateDailyRecommendations()
    }
    scheduleLibraryIndex(refreshLibraryRevision())
    notifyChange()
  })
}

function replacePlaylistSongsFallback(playlistId: number, items: MusicItem[], now: number): void {
  const d = getDb()
  const ins = d.prepare(
    `INSERT OR IGNORE INTO ${TABLE_PLAYLIST_SONGS}
      (playlist_id, song_id, source, added_at, position) VALUES (?, ?, ?, ?, ?)`
  )
  const tx = d.transaction(() => {
    if (!d.prepare(`SELECT 1 FROM ${TABLE_PLAYLISTS} WHERE playlist_id = ?`).get(playlistId)) {
      throw new Error('歌单不存在')
    }
    d.prepare(`DELETE FROM ${TABLE_PLAYLIST_SONGS} WHERE playlist_id = ?`).run(playlistId)
    items.forEach((m, i) => {
      upsertSong(m)
      ins.run(playlistId, getMusicItemStorageId(m), songSource(m), now, i)
    })
  })
  tx()
}

// ===== 查询 =====

/** 解析歌曲 JSON，若有重定向则替换封面为目标歌曲封面（对齐 Android parseSongWithRedirect）。 */
function parseSongWithRedirect(songJson: string): MusicItem {
  const item = JSON.parse(songJson) as MusicItem
  if (redirectCache.size === 0) return item
  const target = redirectCache.get(storageKey(item))
  if (target && target.cover) item.cover = target.cover
  return item
}

export function queryPlaylistSongs(playlistId: number, limit?: number, offset = 0): MusicItem[] {
  const paged = limit != null
  const sql =
    `SELECT s.song_json AS j
     FROM ${TABLE_PLAYLIST_SONGS} ps
     INNER JOIN ${TABLE_SONGS} s ON ps.song_id = s.song_id AND ps.source = s.source
     WHERE ps.playlist_id = ?
     ORDER BY ps.position ASC, ps.song_id ASC, ps.source ASC` + (paged ? ` LIMIT ? OFFSET ?` : ``)
  const rows = (
    paged
      ? getDb().prepare(sql).all(playlistId, limit, offset)
      : getDb().prepare(sql).all(playlistId)
  ) as { j: string }[]
  return parsePlaylistSongs(rows.map((row) => row.j))
}

function parsePlaylistSongs(rows: string[]): MusicItem[] {
  const items: MusicItem[] = []
  for (const json of rows) {
    try {
      items.push(parseSongWithRedirect(json))
    } catch {
      /* skip corrupt rows */
    }
  }
  return items
}

export async function queryPlaylistSongsAsync(
  playlistId: number,
  limit?: number,
  offset = 0
): Promise<MusicItem[]> {
  const rows = await readLiveLibrarySongs(playlistId, limit, offset)
  return rows ? parsePlaylistSongs(rows) : queryPlaylistSongs(playlistId, limit, offset)
}

export async function queryPlaylistPage(
  playlistId: number,
  options: PlaylistPageOptions
): Promise<PlaylistPage> {
  if (!Number.isSafeInteger(playlistId) || playlistId < 1) throw new Error('无效歌单')
  const { limit, offset, locate: item } = options
  if (
    !Number.isSafeInteger(limit) ||
    limit < 0 ||
    limit > 1000 ||
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    offset > 0xffffffff ||
    typeof options.query !== 'string' ||
    (item &&
      (!Number.isSafeInteger(item.id) ||
        typeof item.type !== 'string' ||
        (item.hash !== undefined && typeof item.hash !== 'string')))
  ) {
    throw new Error('无效歌单查询')
  }
  const query = options.query.trim().slice(0, 300).split(/\s+/).slice(0, 16).join(' ')
  const locate = item && { id: getMusicItemStorageId(item), type: item.type }
  const revision = refreshLibraryRevision()
  scheduleLibraryIndex(revision)
  const indexed = await readIndexedLibraryPage(revision, playlistId, { ...options, query, locate })
  let currentRevision = refreshLibraryRevision()
  if (indexed && revision === currentRevision) {
    return { ...indexed, revision, songs: indexed.songs.map(parseSongWithRedirect) }
  }
  if (revision !== currentRevision) scheduleLibraryIndex(currentRevision)
  const request = { query, limit, offset, locate }
  for (let attempt = 0; attempt < 2; attempt++) {
    const live = await readLiveLibraryPage(playlistId, request)
    const latestRevision = refreshLibraryRevision()
    if (currentRevision !== latestRevision) scheduleLibraryIndex(latestRevision)
    if (!live) break
    if (currentRevision === latestRevision) {
      return { ...live, revision: latestRevision, songs: live.songs.map(parseSongWithRedirect) }
    }
    currentRevision = latestRevision
  }
  return queryCanonicalPlaylistPage(playlistId, request)
}

function queryCanonicalPlaylistPage(
  playlistId: number,
  { query, limit, offset, locate }: PlaylistPageOptions
): PlaylistPage {
  const params: (string | number)[] = [playlistId]
  const fields = ['title', 'artist', 'album']
  const terms = query ? query.split(' ') : []
  const filters = terms
    .map((term) => {
      params.push(term.toLowerCase())
      const parameter = params.length
      return `AND (${fields
        .map(
          (field) =>
            `instr(kunyin_lower(IIF(json_valid(s.song_json), json_extract(s.song_json, '$.${field}'), NULL)), @${parameter})`
        )
        .join(' OR ')})`
    })
    .join(' ')
  const from = `FROM ${TABLE_PLAYLIST_SONGS} p
    JOIN ${TABLE_SONGS} s USING(song_id, source)
    WHERE p.playlist_id = @1 AND json_valid(s.song_json) ${filters}`
  const order = 'p.position, p.song_id, p.source'
  const db = getDb()
  const bindings = Object.fromEntries(params.map((value, index) => [String(index + 1), value]))
  return db.transaction((): PlaylistPage => {
    const { total } = db.prepare(`SELECT count(*) AS total ${from}`).get(bindings) as {
      total: number
    }
    let position: number | null = null
    if (locate) {
      const row = db
        .prepare(
          `SELECT idx FROM (SELECT p.song_id, p.source,
      row_number() OVER (ORDER BY ${order}) - 1 AS idx ${from})
      WHERE song_id = @songId AND source = @source`
        )
        .get({ ...bindings, songId: locate.id, source: locate.type }) as { idx: number } | undefined
      position = row?.idx ?? null
    }
    const rows = limit
      ? (db
          .prepare(
            `SELECT s.song_json AS j ${from} ORDER BY ${order}
      LIMIT @limit OFFSET @offset`
          )
          .all({ ...bindings, limit, offset }) as { j: string }[])
      : []
    return {
      revision: libraryRevision,
      total,
      position,
      songs: rows.map((row) => parseSongWithRedirect(row.j))
    }
  })()
}

export async function getPlaylistsAsync(): Promise<Playlist[]> {
  return (await readLiveLibraryPlaylists()) ?? getPlaylists()
}

/** 全部歌单（含系统歌单在前），带曲目数与首曲封面。对齐 Android refreshPlaylists。 */
export function getPlaylists(): Playlist[] {
  const rows = getDb()
    .prepare(
      `SELECT p.playlist_id, p.name, p.created_at, p.remote_source, p.remote_id,
              p.auto_refresh, p.is_system, p.system_kind,
              COUNT(ps.song_id) AS song_count,
              (SELECT s2.song_json FROM ${TABLE_PLAYLIST_SONGS} ps2
                 INNER JOIN ${TABLE_SONGS} s2
                   ON ps2.song_id = s2.song_id AND ps2.source = s2.source
                 WHERE ps2.playlist_id = p.playlist_id
                 ORDER BY ps2.position ASC LIMIT 1) AS first_song_json
       FROM ${TABLE_PLAYLISTS} p
       LEFT JOIN ${TABLE_PLAYLIST_SONGS} ps ON p.playlist_id = ps.playlist_id
       GROUP BY p.playlist_id
       ORDER BY p.is_system DESC, p.sort_order ASC, p.created_at DESC`
    )
    .all() as Record<string, unknown>[]
  return rows.map((r) => {
    let coverUrl: string | undefined
    if (r.first_song_json) {
      try {
        coverUrl = (JSON.parse(r.first_song_json as string) as MusicItem).cover || undefined
      } catch {
        coverUrl = undefined
      }
    }
    return {
      id: r.playlist_id as number,
      name: r.name as string,
      createdAt: r.created_at as number,
      songCount: r.song_count as number,
      coverUrl,
      remoteSource: (r.remote_source as string) ?? undefined,
      remoteId: (r.remote_id as string) ?? undefined,
      autoRefresh: (r.auto_refresh as number) !== 0,
      isSystem: (r.is_system as number) !== 0,
      systemKind: (r.system_kind as SystemKind) ?? undefined
    }
  })
}

export function getPlaylist(playlistId: number): Playlist | undefined {
  return getPlaylists().find((p) => p.id === playlistId)
}

/** 通过远端 source+id 查找已收藏（本地副本）的歌单。 */
export function getPlaylistByRemoteId(
  remoteSource: string,
  remoteId: string
): Playlist | undefined {
  return getPlaylists().find((p) => p.remoteSource === remoteSource && p.remoteId === remoteId)
}

export function setAutoRefresh(playlistId: number, enabled: boolean): void {
  const native = liveWrite<null>('setAutoRefresh', () => ({ playlistId, enabled }))
  if (native.done) {
    notifyChange()
    return
  }
  getDb()
    .prepare(`UPDATE ${TABLE_PLAYLISTS} SET auto_refresh = ? WHERE playlist_id = ?`)
    .run(enabled ? 1 : 0, playlistId)
  notifyChange()
}

interface PlaylistSongRow {
  songId: number
  source: string
  item: MusicItem
}

const knownSongSources: ReadonlySet<string> = new Set<MusicSource>([
  'wy',
  'qq',
  'qqc',
  'kg',
  'kw',
  'joox',
  'am',
  'qs',
  'local'
])

/** 同一首歌可能在多个歌单里，只按 SQLite 原始存储键返回一次。 */
export function queryAllPlaylistSongsRaw(): PlaylistSongRow[] {
  const rows = getDb()
    .prepare(
      `SELECT DISTINCT s.song_id AS songId, s.source, s.song_json AS rawJson
       FROM ${TABLE_SONGS} s INNER JOIN ${TABLE_PLAYLIST_SONGS} ps USING(song_id, source)`
    )
    .all() as { songId: number; source: string; rawJson: string }[]
  const songs: PlaylistSongRow[] = []
  for (const { songId, source, rawJson } of rows) {
    if (!knownSongSources.has(source)) continue
    try {
      const item = JSON.parse(rawJson) as MusicItem | null
      if (item && knownSongSources.has(item.type)) songs.push({ songId, source, item })
    } catch {
      // 一条损坏记录不妨碍刷新其余歌曲。
    }
  }
  return songs
}

/** 只更新已存在的歌曲，不重新插入刷新期间删除的行，也不改动歌单关联。 */
export function updateSongsInfoBatch(updates: PlaylistSongRow[]): number {
  if (!updates.length) return 0
  const native = liveWrite<number>('updateSongsInfoBatch', () => ({
    songs: updates.map(({ songId, source, item }) => ({ storageId: songId, source, item }))
  }))
  let changed: number
  if (native.done) {
    changed = native.value
  } else {
    const db = getDb()
    const update = db.prepare(
      `UPDATE ${TABLE_SONGS} SET song_json = ? WHERE song_id = ? AND source = ?`
    )
    changed = db.transaction(() => {
      let count = 0
      for (const { songId, source, item } of updates) {
        count += update.run(JSON.stringify(item), songId, source).changes
      }
      return count
    })()
  }
  if (changed > 0) notifyChange()
  return changed
}

/** 刷新已存歌曲信息（音质/封面刷新后回写）。 */
export function updateSongInfo(item: MusicItem): void {
  const native = liveWrite<null>('upsertSong', () => ({
    storageId: getMusicItemStorageId(item),
    source: songSource(item),
    item
  }))
  if (native.done) return
  upsertSong(item)
}

/** 批量回写补全结果，单次事务只广播一次，避免 500 首任务反复刷新曲库。 */
export function updateSongInfos(items: MusicItem[]): void {
  if (!items.length) return
  const native = liveWrite<null>('upsertSongs', () => ({
    songs: items.map((item) => ({
      storageId: getMusicItemStorageId(item),
      source: songSource(item),
      item
    }))
  }))
  if (native.done) {
    notifyChange()
    return
  }
  const tx = getDb().transaction(() => {
    for (const item of items) upsertSong(item)
  })
  tx()
  notifyChange()
}

/** 将本地歌曲路径迁移到新 id，同时保留所有歌单/收藏/重定向关联。 */
export function migrateLocalSongPath(item: MusicItem, filePath: string): MusicItem {
  if (item.type !== 'local') throw new Error('只有本地歌曲可以迁移路径')
  const next = { ...item, id: localSongId(filePath), filePath }
  const d = getDb()
  const oldId = item.id
  const newId = next.id
  const native = liveWrite<null>('migrateLocalSongPath', () => ({
    oldId,
    newId,
    storageId: getMusicItemStorageId(next),
    source: next.type,
    item: next
  }))
  if (native.done) {
    refreshRedirectCache()
    refreshFavoritesCache()
    notifyChange()
    return next
  }
  if (oldId === newId) {
    upsertSong(next)
    notifyChange()
    return next
  }
  const conflict = d
    .prepare(`SELECT 1 FROM ${TABLE_SONGS} WHERE song_id = ? AND source = 'local'`)
    .get(newId)
  if (conflict) throw new Error('目标路径对应的歌曲已存在')
  const tx = d.transaction(() => {
    d.prepare(
      `UPDATE ${TABLE_PLAYLIST_SONGS} SET song_id = ? WHERE song_id = ? AND source = 'local'`
    ).run(newId, oldId)
    d.prepare(
      `UPDATE ${TABLE_SONG_REDIRECTS} SET song_id = ? WHERE song_id = ? AND source = 'local'`
    ).run(newId, oldId)
    d.prepare(
      `UPDATE ${TABLE_PLAY_EVENTS} SET song_id = ? WHERE song_id = ? AND source = 'local'`
    ).run(newId, oldId)
    d.prepare(
      `INSERT OR REPLACE INTO ${TABLE_SONG_METADATA}
       (song_id, source, tags_json, updated_at)
       SELECT ?, source, tags_json, updated_at
       FROM ${TABLE_SONG_METADATA} WHERE song_id = ? AND source = 'local'`
    ).run(newId, oldId)
    d.prepare(`DELETE FROM ${TABLE_SONG_METADATA} WHERE song_id = ? AND source = 'local'`).run(
      oldId
    )
    d.prepare(`DELETE FROM ${TABLE_SONGS} WHERE song_id = ? AND source = 'local'`).run(oldId)
    upsertSong(next)
  })
  tx()
  refreshRedirectCache()
  refreshFavoritesCache()
  notifyChange()
  return next
}

// ===== 收藏缓存重建 =====

function refreshFavoritesCache(): void {
  const pid = favoritesIdCache > 0 ? favoritesIdCache : querySystemPlaylistId(SYSTEM_KIND_FAVORITES)
  favoritesIdCache = pid
  favoriteKeys.clear()
  if (pid <= 0) return
  for (const item of queryPlaylistSongs(pid)) favoriteKeys.add(songKey(item))
}

// ===== 同步/备份用直写方法（无副作用广播，供 LX 同步与备份恢复批量调用） =====

export function createPlaylistDirect(name: string, createdAt: number): number {
  const native = liveWrite<{ id: number }>('createPlaylistDirect', () => ({ name, createdAt }))
  if (native.done) return native.value.id
  const info = getDb()
    .prepare(
      `INSERT INTO ${TABLE_PLAYLISTS} (name, created_at, is_system, sort_order)
       VALUES (?, ?, 0,
         (SELECT COALESCE(MAX(sort_order) + 1, 0) FROM ${TABLE_PLAYLISTS} WHERE is_system = 0))`
    )
    .run(name, createdAt)
  return Number(info.lastInsertRowid)
}

function parseDirectSong(songJson: string): { item: MusicItem; json: string } | null {
  let item: MusicItem
  try {
    const parsed = JSON.parse(songJson) as unknown
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      !Number.isFinite((parsed as MusicItem).id) ||
      typeof (parsed as MusicItem).type !== 'string'
    ) {
      return null
    }
    item = parsed as MusicItem
  } catch {
    return null
  }
  return { item, json: JSON.stringify(item) }
}

export function addToPlaylistDirect(
  playlistId: number,
  songJson: string,
  addedAt: number,
  position: number
): boolean {
  const parsed = parseDirectSong(songJson)
  if (!parsed) return false
  const native = liveWrite<{ inserted: boolean }>('addToPlaylistDirect', () => ({
    playlistId,
    songJson: parsed.json,
    storageId: getMusicItemStorageId(parsed.item),
    source: parsed.item.type,
    addedAt,
    position: Math.trunc(position)
  }))
  if (native.done) return native.value.inserted
  const item = parsed.item

  const db = getDb()
  return db.transaction(() => {
    upsertSong(item)
    const info = db
      .prepare(
        `INSERT OR IGNORE INTO ${TABLE_PLAYLIST_SONGS}
          (playlist_id, song_id, source, added_at, position) VALUES (?, ?, ?, ?, ?)`
      )
      .run(playlistId, getMusicItemStorageId(item), item.type, addedAt, position)
    return Number(info.changes) > 0
  })()
}

/** 追加到尾部，返回是否实际新增。 */
export function appendSongDirect(playlistId: number, songJson: string, addedAt: number): boolean {
  const parsed = parseDirectSong(songJson)
  if (!parsed) return false
  const native = liveWrite<{ inserted: boolean }>('appendSongDirect', () => ({
    playlistId,
    songJson: parsed.json,
    storageId: getMusicItemStorageId(parsed.item),
    source: parsed.item.type,
    addedAt
  }))
  if (native.done) return native.value.inserted
  const row = getDb()
    .prepare(
      `SELECT COALESCE(MAX(position) + 1, 0) AS n FROM ${TABLE_PLAYLIST_SONGS} WHERE playlist_id = ?`
    )
    .get(playlistId) as { n: number }
  return addToPlaylistDirect(playlistId, songJson, addedAt, row.n)
}

export function removeFromPlaylistDirect(playlistId: number, songId: number, source: string): void {
  const native = liveWrite<null>('removeFromPlaylistDirect', () => ({
    playlistId,
    songId,
    source
  }))
  if (native.done) return
  getDb()
    .prepare(
      `DELETE FROM ${TABLE_PLAYLIST_SONGS} WHERE playlist_id = ? AND song_id = ? AND source = ?`
    )
    .run(playlistId, songId, source)
}

export function clearPlaylistDirect(playlistId: number): void {
  const native = liveWrite<null>('clearPlaylistDirect', () => ({ playlistId }))
  if (native.done) return
  getDb().prepare(`DELETE FROM ${TABLE_PLAYLIST_SONGS} WHERE playlist_id = ?`).run(playlistId)
}

export function renamePlaylistDirect(playlistId: number, newName: string): void {
  const native = liveWrite<null>('renamePlaylistDirect', () => ({ playlistId, newName }))
  if (native.done) return
  getDb()
    .prepare(`UPDATE ${TABLE_PLAYLISTS} SET name = ? WHERE playlist_id = ? AND is_system = 0`)
    .run(newName, playlistId)
}

export function deletePlaylistDirect(playlistId: number): void {
  const native = liveWrite<{ deleted: boolean }>('deletePlaylistDirect', () => ({ playlistId }))
  if (native.done) return
  const d = getDb()
  const row = d
    .prepare(`SELECT is_system FROM ${TABLE_PLAYLISTS} WHERE playlist_id = ?`)
    .get(playlistId) as { is_system: number } | undefined
  if (!row || row.is_system === 1) return
  d.prepare(`DELETE FROM ${TABLE_PLAYLIST_SONGS} WHERE playlist_id = ?`).run(playlistId)
  d.prepare(`DELETE FROM ${TABLE_PLAYLISTS} WHERE playlist_id = ?`).run(playlistId)
}

export function moveSongInPlaylistDirect(
  playlistId: number,
  songId: number,
  source: string,
  targetPos: number
): void {
  const native = liveWrite<null>('moveSongInPlaylistDirect', () => ({
    playlistId,
    songId,
    source,
    targetPos: normalizedPosition(targetPos)
  }))
  if (native.done) return
  const d = getDb()
  const entries = d
    .prepare(
      `SELECT song_id, source FROM ${TABLE_PLAYLIST_SONGS} WHERE playlist_id = ? ORDER BY position ASC`
    )
    .all(playlistId) as { song_id: number; source: string }[]
  const idx = entries.findIndex((e) => e.song_id === songId && e.source === source)
  if (idx < 0) return
  const [entry] = entries.splice(idx, 1)
  entries.splice(Math.max(0, Math.min(targetPos, entries.length)), 0, entry)
  const upd = d.prepare(
    `UPDATE ${TABLE_PLAYLIST_SONGS} SET position = ? WHERE playlist_id = ? AND song_id = ? AND source = ?`
  )
  const tx = d.transaction(() => {
    entries.forEach((e, i) => upd.run(i, playlistId, e.song_id, e.source))
  })
  tx()
}

/**
 * Apply the remote composite-key order, then retain local-only entries in their
 * original relative order. Skip writes when order and positions already match.
 */
export function reorderPlaylistDirect(
  playlistId: number,
  ordered: { id: number; source: string }[]
): void {
  const native = liveWrite<{ changed: boolean }>('reorderPlaylistDirect', () => ({
    playlistId,
    ordered: ordered.map((entry) => ({ id: entry.id, source: entry.source }))
  }))
  if (native.done) return
  const d = getDb()
  const entries = d
    .prepare(
      `SELECT song_id, source, position FROM ${TABLE_PLAYLIST_SONGS} WHERE playlist_id = ? ORDER BY position ASC`
    )
    .all(playlistId) as { song_id: number; source: string; position: number }[]
  const keyOf = (id: number, source: string): string => `${id}_${source}`
  const byKey = new Map(entries.map((entry) => [keyOf(entry.song_id, entry.source), entry]))
  const target = new Map<string, (typeof entries)[number]>()
  for (const entry of ordered) {
    const key = keyOf(entry.id, entry.source)
    const existing = byKey.get(key)
    if (existing && !target.has(key)) target.set(key, existing)
  }
  for (const entry of entries) {
    const key = keyOf(entry.song_id, entry.source)
    if (!target.has(key)) target.set(key, entry)
  }
  const result = [...target.values()]
  if (result.every((entry, index) => entry === entries[index] && entry.position === index)) return
  const update = d.prepare(
    `UPDATE ${TABLE_PLAYLIST_SONGS} SET position = ? WHERE playlist_id = ? AND song_id = ? AND source = ?`
  )
  d.transaction(() => {
    result.forEach((entry, index) => update.run(index, playlistId, entry.song_id, entry.source))
  })()
}

/** 头部插入前，把歌单内全部歌曲 position += delta。 */
export function shiftPositionsDirect(playlistId: number, delta: number): void {
  const native = liveWrite<null>('shiftPositionsDirect', () => ({
    playlistId,
    delta: Math.trunc(delta)
  }))
  if (native.done) return
  if (delta === 0) return
  getDb()
    .prepare(`UPDATE ${TABLE_PLAYLIST_SONGS} SET position = position + ? WHERE playlist_id = ?`)
    .run(delta, playlistId)
}

export function setRemoteIdDirect(
  playlistId: number,
  remoteSource: string,
  remoteId: string
): void {
  const native = liveWrite<null>('setRemoteIdDirect', () => ({
    playlistId,
    remoteSource,
    remoteId
  }))
  if (native.done) return
  getDb()
    .prepare(`UPDATE ${TABLE_PLAYLISTS} SET remote_source = ?, remote_id = ? WHERE playlist_id = ?`)
    .run(remoteSource, remoteId, playlistId)
}

export function findCustomPlaylistByName(name: string): Playlist | undefined {
  return getPlaylists().find((p) => !p.isSystem && p.name === name)
}

/** 备份导出：收藏歌曲原始 JSON + 加入时间。 */
export function queryPlaylistSongsRaw(
  playlistId: number
): { songJson: string; addedAt: number; position: number }[] {
  const rows = getDb()
    .prepare(
      `SELECT s.song_json AS j, ps.added_at AS a, ps.position AS p
       FROM ${TABLE_PLAYLIST_SONGS} ps
       INNER JOIN ${TABLE_SONGS} s ON ps.song_id = s.song_id AND ps.source = s.source
       WHERE ps.playlist_id = ? ORDER BY ps.position ASC`
    )
    .all(playlistId) as { j: string; a: number; p: number }[]
  return rows.map((r) => ({ songJson: r.j, addedAt: r.a, position: r.p }))
}

/** 备份恢复后重建内存缓存（收藏 + 重定向）。 */
export function refreshAfterRestore(): void {
  refreshRedirectCache()
  refreshFavoritesCache()
  notifyChange()
}

// ===== 歌词/封面重定向 =====

export function getRedirect(item: MusicItem): MusicItem | undefined {
  return redirectCache.get(storageKey(item))
}

export function hasRedirect(item: MusicItem): boolean {
  return redirectCache.has(storageKey(item))
}

function storageKey(item: MusicItem): string {
  return `${getMusicItemStorageId(item)}_${item.type}`
}

export function setRedirect(source: MusicItem, target: MusicItem): void {
  const native = liveWrite<null>('setRedirect', () => ({
    sourceId: getMusicItemStorageId(source),
    sourceType: source.type,
    sourceItem: source,
    targetJson: JSON.stringify(target),
    createdAt: Date.now()
  }))
  if (native.done) {
    redirectCache.set(storageKey(source), target)
    refreshFavoritesCache()
    notifyChange()
    return
  }
  const id = getMusicItemStorageId(source)
  const db = getDb()
  assertSongStorageId(db, source, id)
  db.prepare(
    `INSERT OR REPLACE INTO ${TABLE_SONG_REDIRECTS}
        (song_id, source, target_song_json, created_at) VALUES (?, ?, ?, ?)`
  ).run(id, source.type, JSON.stringify(target), Date.now())
  redirectCache.set(storageKey(source), target)
  refreshFavoritesCache()
  notifyChange()
}

export function clearRedirect(item: MusicItem): void {
  const native = liveWrite<null>('clearRedirect', () => ({
    sourceId: getMusicItemStorageId(item),
    sourceType: item.type,
    item
  }))
  if (native.done) {
    if (redirectCache.delete(storageKey(item))) {
      refreshFavoritesCache()
      notifyChange()
    }
    return
  }
  const db = getDb()
  const id = getMusicItemStorageId(item)
  assertSongStorageId(db, item, id)
  db.prepare(`DELETE FROM ${TABLE_SONG_REDIRECTS} WHERE song_id = ? AND source = ?`).run(
    id,
    item.type
  )
  if (redirectCache.delete(storageKey(item))) {
    refreshFavoritesCache()
    notifyChange()
  }
}

function refreshRedirectCache(): void {
  redirectCache.clear()
  const rows = getDb()
    .prepare(`SELECT song_id, source, target_song_json FROM ${TABLE_SONG_REDIRECTS}`)
    .all() as { song_id: number; source: string; target_song_json: string }[]
  for (const r of rows) {
    try {
      redirectCache.set(`${r.song_id}_${r.source}`, JSON.parse(r.target_song_json) as MusicItem)
    } catch {
      /* skip */
    }
  }
}
