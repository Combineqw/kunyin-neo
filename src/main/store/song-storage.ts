import { createHash } from 'node:crypto'
import type Database from 'better-sqlite3'
import { getZeroIdKugouHash, type MusicItemIdentity } from '../../common/types/music'

/** Keep exact provider identities in the payload while deriving a safe SQLite key. */
export function getMusicItemStorageId(item: MusicItemIdentity): number {
  const hash = getZeroIdKugouHash(item)
  const qishuiId = item.type === 'qs' && typeof item.trackId === 'string'
    ? item.trackId.trim()
    : ''
  if (!hash && !/^\d+$/.test(qishuiId)) return item.id
  const digest = createHash('sha256').update(hash ?? qishuiId).digest()
  // Keep IDs within JS's safe range and away from ordinary provider IDs.
  return -(2 ** 52) - (digest.readUIntBE(0, 6) * 16 + (digest[6] >>> 4))
}

function storedKugouHash(songJson: string): string | undefined {
  try {
    const item: MusicItemIdentity = JSON.parse(songJson)
    return item ? getZeroIdKugouHash(item) : undefined
  } catch {
    return undefined
  }
}

function storedQishuiTrackId(songJson: string): string | undefined {
  try {
    const item: MusicItemIdentity = JSON.parse(songJson)
    if (!item || item.type !== 'qs' || typeof item.trackId !== 'string') return undefined
    return /^\d+$/.test(item.trackId.trim()) ? item.trackId.trim() : undefined
  } catch {
    return undefined
  }
}

/** Prevent a synthetic ID from silently overwriting a different song. */
export function assertSongStorageId(
  db: Database.Database,
  item: MusicItemIdentity,
  storageId: number
): void {
  if ((item.type !== 'kg' && item.type !== 'qs') || storageId >= 0) return
  const row = db
    .prepare('SELECT song_json FROM songs WHERE song_id = ? AND source = ?')
    .get(storageId, item.type) as { song_json: string } | undefined
  const storedIdentity = row
    ? item.type === 'kg'
      ? storedKugouHash(row.song_json)
      : storedQishuiTrackId(row.song_json)
    : undefined
  const incomingIdentity = item.type === 'kg' ? getZeroIdKugouHash(item) : item.trackId?.trim()
  if (row && storedIdentity !== incomingIdentity) {
    throw new Error(item.type === 'kg' ? '酷狗歌曲的本地标识冲突' : '汽水歌曲的本地标识冲突')
  }
}

/** Repair the entry still present in legacy v9 libraries and its dependent rows. */
export function migrateZeroIdKugouSong(db: Database.Database): void {
  db.transaction(() => {
    const legacy = db
      .prepare("SELECT song_json FROM songs WHERE song_id = 0 AND source = 'kg'")
      .get() as { song_json: string } | undefined
    if (!legacy) return
    const hash = storedKugouHash(legacy.song_json)
    if (!hash) return
    const song = { id: 0, type: 'kg', hash } as const
    const id = getMusicItemStorageId(song)
    assertSongStorageId(db, song, id)
    db.prepare("INSERT INTO songs VALUES (?, 'kg', ?) ON CONFLICT(song_id, source) DO NOTHING").run(
      id,
      legacy.song_json
    )
    db.prepare(
      `INSERT INTO playlist_songs (playlist_id, song_id, source, added_at, position)
       SELECT playlist_id, ?, source, added_at, position FROM playlist_songs
       WHERE song_id = 0 AND source = 'kg'
       ON CONFLICT(playlist_id, song_id, source) DO NOTHING`
    ).run(id)
    db.prepare(
      `INSERT INTO song_metadata (song_id, source, tags_json, updated_at)
       SELECT ?, source, tags_json, updated_at FROM song_metadata
       WHERE song_id = 0 AND source = 'kg'
       ON CONFLICT(song_id, source) DO UPDATE SET
         tags_json = excluded.tags_json, updated_at = excluded.updated_at
       WHERE excluded.updated_at > song_metadata.updated_at`
    ).run(id)
    db.prepare(
      `INSERT INTO song_redirects (song_id, source, target_song_json, created_at)
       SELECT ?, source, target_song_json, created_at FROM song_redirects
       WHERE song_id = 0 AND source = 'kg'
       ON CONFLICT(song_id, source) DO UPDATE SET
         target_song_json = excluded.target_song_json, created_at = excluded.created_at
       WHERE excluded.created_at > song_redirects.created_at`
    ).run(id)
    db.prepare("UPDATE play_events SET song_id = ? WHERE song_id = 0 AND source = 'kg'").run(id)
    db.exec(
      `DELETE FROM playlist_songs WHERE song_id = 0 AND source = 'kg';
       DELETE FROM song_metadata WHERE song_id = 0 AND source = 'kg';
       DELETE FROM song_redirects WHERE song_id = 0 AND source = 'kg';
       DELETE FROM songs WHERE song_id = 0 AND source = 'kg';
       DELETE FROM recommendation_cache;`
    )
  }).immediate()
}
