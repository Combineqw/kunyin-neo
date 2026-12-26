import { rmSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { PlaylistPageOptions } from '@common'
import { getNativeLibraryIndex } from '../native/bridge'
import { getDb } from './db'

interface Snapshot {
  revision: number
  directory: string
  path: string
  readers: number
}

interface IndexedPage {
  songs: string[]
  total: number
  position: number | null
}

const SNAPSHOT_RETRY_MS = 5000
const snapshotDirectories = new Set<string>()
let current: Snapshot | undefined
let wantedRevision = 0
let building = false
let timer: ReturnType<typeof setTimeout> | undefined
let failedRevision: { revision: number; retryAt: number } | undefined

/** `KUNYIN_LEGACY_SQLITE=1` disables the native snapshot path together with the store. */
function legacySqliteForced(): boolean {
  const value = process.env.KUNYIN_LEGACY_SQLITE
  return value === '1' || value === 'true'
}

process.once('exit', () => {
  for (const directory of snapshotDirectories) {
    try {
      rmSync(directory, { recursive: true, force: true })
    } catch {
      // The current process may still have the temporary SQLite directory open.
    }
  }
})

function removeSnapshot(snapshot: Snapshot): void {
  if (snapshot !== current && snapshot.readers === 0) {
    void rm(snapshot.directory, { recursive: true, force: true })
      .then(() => snapshotDirectories.delete(snapshot.directory))
      .catch(() => {})
  }
}

export function scheduleLibraryIndex(revision: number): void {
  wantedRevision = revision
  if (legacySqliteForced()) return
  if (timer || building || current?.revision === revision || !getNativeLibraryIndex()) return
  if (failedRevision?.revision === revision && failedRevision.retryAt > Date.now()) return
  timer = setTimeout(() => {
    timer = undefined
    void rebuild()
  }, 350)
  timer.unref()
}

async function rebuild(): Promise<void> {
  if (building) return
  const native = getNativeLibraryIndex()
  if (!native) return
  const revision = wantedRevision
  building = true
  let snapshot: Snapshot | undefined
  try {
    const directory = await mkdtemp(join(tmpdir(), 'kunyin-library-index-'))
    snapshotDirectories.add(directory)
    snapshot = { revision, directory, path: join(directory, 'search.db'), readers: 0 }
    let counts: number[]
    if (typeof native.snapshotLiveLibraryIndex === 'function') {
      // Rust copies committed WAL pages with SQLite's backup API and builds the v11 index
      // inside the temporary snapshot, so Electron's live database stays untouched.
      counts = await native.snapshotLiveLibraryIndex(getDb().name, snapshot.path)
    } else {
      // Older addons: back up in JS, then let Rust validate the sidecar counts.
      await getDb().backup(snapshot.path)
      counts = await native.prepareLibraryIndex(snapshot.path)
    }
    const [raw, indexed, matched] = counts
    if (!Number.isSafeInteger(raw) || raw !== indexed || raw !== matched) {
      throw new Error('Rust 库索引对账失败')
    }
    if (revision === wantedRevision) {
      const obsolete = current
      current = snapshot
      if (obsolete) removeSnapshot(obsolete)
    }
  } catch {
    // Keep the canonical query path available without rebuilding after every request.
    failedRevision = { revision, retryAt: Date.now() + SNAPSHOT_RETRY_MS }
  } finally {
    if (snapshot) removeSnapshot(snapshot)
    building = false
    if (revision !== wantedRevision) scheduleLibraryIndex(wantedRevision)
  }
}

export async function readIndexedLibraryPage(
  revision: number,
  playlistId: number,
  { query, limit, offset, locate }: PlaylistPageOptions
): Promise<IndexedPage | null> {
  if (legacySqliteForced()) return null
  const revisionAtStart = wantedRevision
  const native = getNativeLibraryIndex()
  const snapshot = current
  if (!native || revisionAtStart !== revision || !snapshot || snapshot.revision !== revision)
    return null
  snapshot.readers++
  try {
    const json = await native.readLibraryPage(
      snapshot.path,
      playlistId,
      query,
      limit,
      offset,
      locate?.id,
      locate?.type
    )
    if (wantedRevision !== revision) return null
    const page = JSON.parse(json) as IndexedPage
    if (
      !Number.isSafeInteger(page.total) ||
      page.total < 0 ||
      !Array.isArray(page.songs) ||
      page.songs.length !== Math.min(limit, Math.max(0, page.total - offset)) ||
      !page.songs.every((song) => typeof song === 'string') ||
      (page.position !== null &&
        (!locate || !Number.isSafeInteger(page.position) || page.position < 0 || page.position >= page.total))
    ) {
      throw new Error('Rust 库索引返回了无效分页')
    }
    return page
  } catch {
    if (current === snapshot) {
      current = undefined
      failedRevision = { revision, retryAt: Date.now() + SNAPSHOT_RETRY_MS }
    }
    return null
  } finally {
    snapshot.readers--
    removeSnapshot(snapshot)
  }
}
