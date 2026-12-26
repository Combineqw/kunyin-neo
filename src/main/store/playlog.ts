/**
 * 本地播放事件持久化。
 * 该模块只把播放完成度、跳过行为和歌曲元数据写入 SQLite，推荐排序保持在 common/domain 的纯函数中。
 */
import type { MusicItem } from '@common'
import type { RecentPlayHistoryPage, RecentPlayHistoryItem } from '@common'
import { getNativePlayHistory } from '../native/bridge'
import { getDb, TABLE_PLAY_EVENTS, TABLE_SONG_METADATA, TABLE_SONGS } from './db'
import { assertSongStorageId, getMusicItemStorageId } from './song-storage'

export interface PlayEventInput {
  item: MusicItem
  playedAt: number
  durationMs: number
  playedMs: number
  ended: boolean
}

const MAX_EVENTS = 10000
const MIN_PLAYED_MS = 1000
const SKIP_COMPLETION_THRESHOLD = 0.9
const MAX_HISTORY_PAGE_SIZE = 200

function asNonNegativeInt(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.round(value)) : 0
}

type PlayEventCommand = (
  path: string,
  sessionId: number | null,
  op: string,
  argsJson: string
) => string

function playEventNativeWriter(): PlayEventCommand | null {
  const legacy = process.env.KUNYIN_LEGACY_SQLITE
  const strict = process.env.KUNYIN_LIBRARY_STRICT_NATIVE
  const strictForced = strict === '1' || strict === 'true'
  if (legacy === '1' || legacy === 'true') {
    if (strictForced) throw new Error('KUNYIN_LEGACY_SQLITE 与 KUNYIN_LIBRARY_STRICT_NATIVE 不能同时启用')
    return null
  }
  const execute = getNativePlayHistory()?.executeLiveLibraryWrite as PlayEventCommand | undefined
  if (typeof execute === 'function') return execute
  if (strictForced) throw new Error('Rust 播放记录写入不可用：原生模块缺少 executeLiveLibraryWrite 导出')
  return null
}

function runPlayEventCommand(
  execute: PlayEventCommand,
  path: string,
  op: string,
  args: Record<string, unknown>
): void {
  const malformed = (): Error => new Error(`Rust 播放记录写入返回无效结果（${op}）`)
  const raw: unknown = execute(path, null, op, JSON.stringify(args))
  if (typeof raw !== 'string') throw malformed()
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw malformed()
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw malformed()
  const envelope = parsed as { ok?: unknown; error?: unknown }
  if (envelope.ok === true) return
  if (envelope.ok === false && typeof envelope.error === 'string') throw new Error(envelope.error)
  throw malformed()
}

/**
 * 记录一次有效播放事件，并同步歌曲元数据用于本地推荐。
 *
 * @param input 播放时长、歌曲与结束状态的快照。
 * @returns 无返回值；事件持久化至 SQLite。
 */
export function recordPlayEvent(input: PlayEventInput): void {
  const durationMs = asNonNegativeInt(input.durationMs)
  const playedMs = Math.min(asNonNegativeInt(input.playedMs), durationMs || Number.MAX_SAFE_INTEGER)
  if (!input.ended && playedMs < MIN_PLAYED_MS) return

  const completion = durationMs > 0 ? Math.min(1, playedMs / durationMs) : input.ended ? 1 : 0
  const skipped = !input.ended && completion < SKIP_COMPLETION_THRESHOLD ? 1 : 0
  const db = getDb()
  const storageId = getMusicItemStorageId(input.item)
  const nativeWriter = playEventNativeWriter()
  if (nativeWriter) {
    runPlayEventCommand(nativeWriter, db.name, 'recordPlayEvent', {
      item: input.item,
      source: input.item.type,
      storageId,
      playedAt: input.playedAt,
      durationMs,
      playedMs,
      completion,
      skipped,
      tagsJson: JSON.stringify(input.item.tags ?? [])
    })
    return
  }
  // 歌曲、标签、播放事件与裁剪必须同进同退，否则中途失败会留下半写状态。
  const writePlayEvent = db.transaction(() => {
    assertSongStorageId(db, input.item, storageId)
    insertSong(db, input, storageId)
    insertPlayEvent(db, input, storageId, { durationMs, playedMs, completion, skipped })
    prunePlayEvents(db)
  })
  writePlayEvent()
}

type PlayEventStats = {
  durationMs: number
  playedMs: number
  completion: number
  skipped: number
}

function insertSong(db: ReturnType<typeof getDb>, input: PlayEventInput, storageId: number): void {
  db.prepare(`INSERT OR REPLACE INTO ${TABLE_SONGS} (song_id, source, song_json) VALUES (?, ?, ?)`).run(
    storageId,
    input.item.type,
    JSON.stringify(input.item)
  )
  db.prepare(
    `INSERT INTO ${TABLE_SONG_METADATA} (song_id, source, tags_json, updated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(song_id, source) DO UPDATE SET tags_json = excluded.tags_json, updated_at = excluded.updated_at`
  ).run(storageId, input.item.type, JSON.stringify(input.item.tags ?? []), input.playedAt)
}

function insertPlayEvent(
  db: ReturnType<typeof getDb>,
  input: PlayEventInput,
  storageId: number,
  stats: PlayEventStats
): void {
  const { durationMs, playedMs, completion, skipped } = stats
  db.prepare(
    `INSERT INTO ${TABLE_PLAY_EVENTS}
      (song_id, source, played_at, duration_ms, played_ms, completion, skipped)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).run(storageId, input.item.type, input.playedAt, durationMs, playedMs, completion, skipped)
}

function prunePlayEvents(db: ReturnType<typeof getDb>): void {
  db.prepare(
    `DELETE FROM ${TABLE_PLAY_EVENTS} WHERE id <=
      (SELECT id FROM ${TABLE_PLAY_EVENTS} ORDER BY id DESC LIMIT 1 OFFSET ?)`
  ).run(MAX_EVENTS)
}

/**
 * 读取当前累计播放事件数。
 *
 * @returns SQLite 中的播放事件数量。
 */
export function countPlayEvents(): number {
  const result = getDb().prepare(`SELECT COUNT(*) AS count FROM ${TABLE_PLAY_EVENTS}`).get() as { count: number }
  return result.count
}

function parseRecentHistoryPage(value: unknown): RecentPlayHistoryPage | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const page = value as Record<string, unknown>
  if (
    !Array.isArray(page.items) ||
    !(page.nextCursor === null || Number.isSafeInteger(page.nextCursor)) ||
    typeof page.hasMore !== 'boolean'
  ) return null
  const items: RecentPlayHistoryItem[] = []
  for (const value of page.items) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null
    const row = value as Record<string, unknown>
    const item = row.item
    if (
      !Number.isSafeInteger(row.id) ||
      !item || typeof item !== 'object' || Array.isArray(item) ||
      !Number.isSafeInteger(row.playedAt) ||
      !Number.isSafeInteger(row.durationMs) ||
      !Number.isSafeInteger(row.playedMs) ||
      typeof row.completion !== 'number' ||
      !Number.isSafeInteger(row.skipped)
    ) return null
    items.push({
      id: row.id as number,
      item: item as MusicItem,
      playedAt: row.playedAt as number,
      durationMs: row.durationMs as number,
      playedMs: row.playedMs as number,
      completion: row.completion,
      skipped: row.skipped as number
    })
  }
  return {
    items,
    nextCursor: page.nextCursor as number | null,
    hasMore: page.hasMore
  }
}

/** Read recent play events with the Rust worker when the current addon supports it. */
export async function queryRecentPlayHistory(
  beforeId?: number,
  requestedLimit = 50
): Promise<RecentPlayHistoryPage> {
  if (beforeId != null && (!Number.isSafeInteger(beforeId) || beforeId < 1)) {
    throw new Error('最近播放分页游标无效')
  }
  const limit = Number.isFinite(requestedLimit)
    ? Math.min(MAX_HISTORY_PAGE_SIZE, Math.max(1, Math.round(requestedLimit)))
    : 50
  const native = getNativePlayHistory()
  if (native) {
    try {
      const page = parseRecentHistoryPage(
        JSON.parse(await native.readRecentPlayHistory(getDb().name, beforeId ?? null, limit))
      )
      if (page && page.items.length <= limit) return page
    } catch {
      // Older/incompatible native addons retain the canonical SQLite fallback.
    }
  }

  const rows = getDb().prepare(
    `SELECT e.id, e.played_at, e.duration_ms, e.played_ms, e.completion, e.skipped, s.song_json
     FROM ${TABLE_PLAY_EVENTS} e
     LEFT JOIN ${TABLE_SONGS} s ON s.song_id = e.song_id AND s.source = e.source
     WHERE (? IS NULL OR e.id < ?)
     ORDER BY e.id DESC
     LIMIT ?`
  ).all(beforeId ?? null, beforeId ?? null, limit + 1) as Array<{
    id: number
    played_at: number
    duration_ms: number
    played_ms: number
    completion: number
    skipped: number
    song_json: string | null
  }>
  const hasMore = rows.length > limit
  const selected = rows.slice(0, limit)
  const lastScannedId = selected.at(-1)?.id
  const items = selected.flatMap((row): RecentPlayHistoryItem[] => {
    if (!row.song_json) return []
    try {
      const item: unknown = JSON.parse(row.song_json)
      if (!item || typeof item !== 'object' || Array.isArray(item)) return []
      return [{
        id: row.id,
        item: item as MusicItem,
        playedAt: row.played_at,
        durationMs: row.duration_ms,
        playedMs: row.played_ms,
        completion: row.completion,
        skipped: row.skipped
      }]
    } catch {
      return []
    }
  })
  return {
    items,
    nextCursor: hasMore ? lastScannedId ?? null : null,
    hasMore
  }
}

export function clearPlayHistory(): void {
  const nativeWriter = playEventNativeWriter()
  if (nativeWriter) {
    runPlayEventCommand(nativeWriter, getDb().name, 'clearPlayHistory', {})
    return
  }
  getDb().prepare(`DELETE FROM ${TABLE_PLAY_EVENTS}`).run()
}
