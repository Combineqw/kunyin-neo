/**
 * 本地曲库 IPC —— 分发到 store/library.ts。
 * 写操作后由 library 的 onLibraryChange 回调广播 LIBRARY_CHANGED，渲染层重拉。
 */
import {
  IpcChannels,
  type LibraryScanProgress,
  type LocalMusicItem,
  type MusicItem,
  type PlaylistPageOptions,
  type PlaylistSortField,
  type PlaylistSortOrder
} from '@common'
import { buildLocalCleanupPlan, type LocalCleanupPlanEntry } from '@common'
import { createHash, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { existsSync, statSync } from 'node:fs'
import { rename } from 'node:fs/promises'
import { handle, sendToRenderer } from '../helpers'
import * as library from '../../store/library'
import { runLibraryWrite } from '../../store/library-write-queue'
import {
  parseLocalSong,
  pickLocalDirectory,
  pickLocalSongs,
  scanLocalSongsProgressive,
  type LocalScanProgress
} from '../../modules/local-music'
import { enrichLocalSongs } from '../../modules/local-music/enrich'
import { nativeReadAudioTags } from '../../native/bridge-runtime.js'

let wired = false
const activeScans = new Map<string, { playlistId: number; controller: AbortController }>()
const activeEnrichments = new Map<string, { playlistId: number; controller: AbortController }>()
/** 清理快照只保留最近若干次，避免长期运行后无界增长（撤销记录本身不含大文件内容） */
const MAX_CLEANUP_OPERATIONS = 20
const cleanupOperations = new Map<string, LocalCleanupPlanEntry[]>()

/** 按 (任务类型, 歌单) 查在跑的任务；类型不同或目标不同都不算同一个任务 */
function findActiveTask(
  kind: 'scan' | 'enrich',
  playlistId: number
): string | undefined {
  const map = kind === 'scan' ? activeScans : activeEnrichments
  for (const [taskId, task] of map) {
    if (task.playlistId === playlistId) return taskId
  }
  return undefined
}

/** 记录清理快照，超出上限时淘汰最旧的记录 */
function rememberCleanupOperation(operationId: string, entries: LocalCleanupPlanEntry[]): void {
  cleanupOperations.set(operationId, entries)
  while (cleanupOperations.size > MAX_CLEANUP_OPERATIONS) {
    const oldest = cleanupOperations.keys().next().value
    if (oldest === undefined) break
    cleanupOperations.delete(oldest)
  }
}

function emitScanProgress(progress: LibraryScanProgress): void {
  sendToRenderer(IpcChannels.LIBRARY_SCAN_PROGRESS, progress)
}

export function registerLibraryHandlers(): void {
  library.initLibrary()

  // 变更广播（等价 Android 的 playlistsFlow / favoritesFlow）
  if (!wired) {
    library.onLibraryChange(() => sendToRenderer(IpcChannels.LIBRARY_CHANGED))
    wired = true
  }

  handle(IpcChannels.LIBRARY_PLAYLISTS, () => library.getPlaylistsAsync())
  handle(IpcChannels.LIBRARY_PLAYLIST_PAGE, (playlistId: number, options: PlaylistPageOptions) =>
    library.queryPlaylistPage(playlistId, options)
  )
  handle(
    IpcChannels.LIBRARY_PLAYLIST_SONGS,
    (playlistId: number, limit?: number, offset?: number) =>
      library.queryPlaylistSongsAsync(playlistId, limit, offset)
  )
  handle(
    IpcChannels.LIBRARY_CREATE_PLAYLIST,
    (name: string, opts?: { remoteSource?: string; remoteId?: string; autoRefresh?: boolean }) =>
      runLibraryWrite(() => library.createPlaylist(name, opts))
  )
  handle(IpcChannels.LIBRARY_DELETE_PLAYLIST, (playlistId: number) =>
    runLibraryWrite(() => library.deletePlaylist(playlistId))
  )
  handle(IpcChannels.LIBRARY_RENAME_PLAYLIST, (playlistId: number, newName: string) =>
    runLibraryWrite(() => library.renamePlaylist(playlistId, newName))
  )
  handle(IpcChannels.LIBRARY_ADD_TO_PLAYLIST, (playlistId: number, item: MusicItem) =>
    runLibraryWrite(() => library.addToPlaylist(playlistId, item))
  )
  handle(IpcChannels.LIBRARY_ADD_TO_PLAYLIST_BATCH, (playlistId: number, items: MusicItem[]) =>
    runLibraryWrite(() => library.addToPlaylistBatchAsync(playlistId, items))
  )
  handle(IpcChannels.LIBRARY_REMOVE_FROM_PLAYLIST, (playlistId: number, item: MusicItem) =>
    runLibraryWrite(() => library.removeFromPlaylist(playlistId, item))
  )
  handle(
    IpcChannels.LIBRARY_REPLACE_PLAYLIST_TRACK,
    (playlistId: number, item: MusicItem, replacement: MusicItem) =>
      runLibraryWrite(() => library.replacePlaylistTrack(playlistId, item, replacement))
  )
  handle(
    IpcChannels.LIBRARY_MOVE_SONG,
    (playlistId: number, item: MusicItem, newPosition: number) =>
      runLibraryWrite(() => library.moveSongInPlaylist(playlistId, item, newPosition))
  )
  handle(IpcChannels.LIBRARY_MOVE_PLAYLIST, (playlistId: number, targetIndex: number) =>
    runLibraryWrite(() => library.movePlaylist(playlistId, targetIndex))
  )
  handle(IpcChannels.LIBRARY_IS_FAVORITE, (item: MusicItem): boolean => library.isFavorite(item))
  handle(IpcChannels.LIBRARY_FAVORITE_KEYS, () => library.queryFavoriteKeysAsync())
  handle(IpcChannels.LIBRARY_TOGGLE_FAVORITE, (item: MusicItem) =>
    runLibraryWrite(() => library.toggleFavorite(item))
  )
  handle(IpcChannels.LIBRARY_ADD_TO_TRIAL, (item: MusicItem) =>
    runLibraryWrite(() => library.addToTrial(item))
  )
  handle(IpcChannels.LIBRARY_TRIAL_SONGS, () => library.queryTrialSongsAsync())
  // 歌词/封面重定向（对应安卓 LocalMusicStore 的 getRedirect/setRedirect/clearRedirect）
  handle(
    IpcChannels.LIBRARY_GET_REDIRECT,
    (item: MusicItem): MusicItem | null => library.getRedirect(item) ?? null
  )
  handle(IpcChannels.LIBRARY_SET_REDIRECT, (item: MusicItem, target: MusicItem) =>
    runLibraryWrite(() => library.setRedirect(item, target))
  )
  handle(IpcChannels.LIBRARY_CLEAR_REDIRECT, (item: MusicItem) =>
    runLibraryWrite(() => library.clearRedirect(item))
  )
  handle(IpcChannels.LIBRARY_LOCAL_CLEANUP_PLAN, (playlistId: number) => {
    const items = library
      .queryPlaylistSongs(playlistId)
      .filter((item): item is LocalMusicItem => item.type === 'local')
    const paths = new Set(items.map((item) => item.filePath))
    return buildLocalCleanupPlan(
      items.map((item) => ({
        itemKey: `${item.id}_${item.type}`,
        filePath: item.filePath,
        title: item.title,
        artist: item.artist
      })),
      paths
    )
  })
  handle(
    IpcChannels.LIBRARY_LOCAL_CLEANUP_APPLY,
    async (playlistId: number, entries: LocalCleanupPlanEntry[]) => {
      const localItems = library
        .queryPlaylistSongs(playlistId)
        .filter((item): item is LocalMusicItem => item.type === 'local')
      const allowed = new Map(localItems.map((item) => [`${item.id}_${item.type}`, item]))
      const expected = new Map(
        buildLocalCleanupPlan(
          localItems.map((item) => ({
            itemKey: `${item.id}_${item.type}`,
            filePath: item.filePath,
            title: item.title,
            artist: item.artist
          })),
          new Set(localItems.map((item) => item.filePath))
        ).map((entry) => [entry.itemKey, entry])
      )
      const moved: LocalCleanupPlanEntry[] = []
      const failed: string[] = []
      for (const entry of entries.filter((candidate) => candidate.status === 'rename')) {
        const item = allowed.get(entry.itemKey)
        try {
          const current = expected.get(entry.itemKey)
          if (
            !item ||
            !current ||
            current.status !== 'rename' ||
            item.filePath !== entry.oldPath ||
            current.newPath !== entry.newPath
          ) throw new Error('清理计划已变化')
          if (!existsSync(entry.oldPath)) throw new Error('源文件不存在')
          if (existsSync(entry.newPath)) throw new Error('目标文件已存在')
          await rename(entry.oldPath, entry.newPath)
          await runLibraryWrite(() => library.migrateLocalSongPath(item, entry.newPath))
          moved.push(entry)
        } catch (error) {
          failed.push(`${entry.oldPath}: ${error instanceof Error ? error.message : String(error)}`)
          try {
            if (!existsSync(entry.oldPath) && existsSync(entry.newPath)) await rename(entry.newPath, entry.oldPath)
          } catch {
            failed.push(`${entry.newPath}: 回滚失败`)
          }
        }
      }
      const operationId = randomUUID()
      if (moved.length) rememberCleanupOperation(operationId, moved)
      return { operationId, moved: moved.length, skipped: entries.length - moved.length, failed }
    }
  )
  handle(IpcChannels.LIBRARY_LOCAL_CLEANUP_UNDO, async (operationId: string) => {
    const entries = cleanupOperations.get(operationId)
    if (!entries) return { moved: 0, failed: ['找不到可撤销的操作'] }
    const failed: string[] = []
    let moved = 0
    const allSongs = library
      .getPlaylists()
      .flatMap((playlist) => library.queryPlaylistSongs(playlist.id))
      .filter((item): item is LocalMusicItem => item.type === 'local')
    const remaining: LocalCleanupPlanEntry[] = []
    for (const entry of [...entries].reverse()) {
      let renamed = false
      try {
        if (!existsSync(entry.newPath)) throw new Error('新文件不存在')
        if (existsSync(entry.oldPath)) throw new Error('旧路径已被占用')
        const item = allSongs.find((candidate) => candidate.filePath === entry.newPath)
        if (!item) throw new Error('曲库关联已变化')
        await rename(entry.newPath, entry.oldPath)
        renamed = true
        await runLibraryWrite(() => library.migrateLocalSongPath(item, entry.oldPath))
        moved++
      } catch (error) {
        failed.push(`${entry.newPath}: ${error instanceof Error ? error.message : String(error)}`)
        try {
          if (renamed && !existsSync(entry.newPath) && existsSync(entry.oldPath)) {
            await rename(entry.oldPath, entry.newPath)
          }
        } catch {
          failed.push(`${entry.oldPath}: 回滚失败`)
        }
        remaining.push(entry)
      }
    }
    if (remaining.length) cleanupOperations.set(operationId, remaining.reverse())
    else cleanupOperations.delete(operationId)
    return { moved, failed }
  })
  handle(IpcChannels.LIBRARY_LOCAL_HEALTH, async (playlistId: number) => {
    const items = library
      .queryPlaylistSongs(playlistId)
      .filter((item): item is LocalMusicItem => item.type === 'local')
    const bySize = new Map<number, LocalMusicItem[]>()
    const probeFailures: string[] = []
    for (const item of items) {
      try {
        const stat = statSync(item.filePath)
        const list = bySize.get(stat.size) ?? []
        list.push(item)
        bySize.set(stat.size, list)
        const nativeMetadata = nativeReadAudioTags(item.filePath)
        if (!nativeMetadata) {
          const mm = await import('music-metadata')
          await mm.parseFile(item.filePath, { duration: false, skipCovers: true })
        }
      } catch {
        probeFailures.push(item.filePath)
      }
    }
    const duplicateGroups: Array<{ hash: string; paths: string[]; bytes: number }> = []
    for (const [bytes, candidates] of bySize) {
      if (candidates.length < 2) continue
      const byHash = new Map<string, string[]>()
      for (const item of candidates) {
        const hash = await new Promise<string>((resolve, reject) => {
          const digest = createHash('sha256')
          const stream = createReadStream(item.filePath)
          stream.on('data', (chunk) => digest.update(chunk))
          stream.on('error', reject)
          stream.on('end', () => resolve(digest.digest('hex')))
        }).catch(() => '')
        if (hash) byHash.set(hash, [...(byHash.get(hash) ?? []), item.filePath])
      }
      for (const [hash, paths] of byHash) {
        if (paths.length > 1) duplicateGroups.push({ hash, paths, bytes })
      }
    }
    return { duplicateGroups, probeFailures }
  })
  handle(
    IpcChannels.LIBRARY_SORT_SONGS,
    (playlistId: number, field: PlaylistSortField, order: PlaylistSortOrder) =>
      runLibraryWrite(() => library.sortPlaylistSongs(playlistId, field, order))
  )
  handle(IpcChannels.LIBRARY_REPLACE_SONGS, (playlistId: number, items: MusicItem[]) =>
    library.replacePlaylistSongs(playlistId, items)
  )
  // 解析选中的本地歌曲后整批写入，头插时也保留选择顺序。
  handle(
    IpcChannels.LIBRARY_ADD_LOCAL_SONGS,
    async (playlistId: number): Promise<{ added: number; skipped: number } | null> => {
      const paths = await pickLocalSongs()
      if (!paths) return null
      const items: MusicItem[] = []
      let failed = 0
      for (const p of paths) {
        try {
          items.push(await parseLocalSong(p))
        } catch {
          failed++
        }
      }
      const result = await runLibraryWrite(() => library.addToPlaylistBatchAsync(playlistId, items))
      return { added: result.added, skipped: result.skipped + failed }
    }
  )
  handle(
    IpcChannels.LIBRARY_SCAN_LOCAL_DIRECTORY,
    async (playlistId: number): Promise<{ taskId: string } | null> => {
      const running = findActiveTask('scan', playlistId)
      if (running) return { taskId: running }
      const directory = await pickLocalDirectory()
      if (!directory) return null

      const taskId = randomUUID()
      const controller = new AbortController()
      activeScans.set(taskId, { playlistId, controller })
      void runScan(taskId, playlistId, directory, controller)
      return { taskId }
    }
  )
  handle(
    IpcChannels.LIBRARY_ENRICH_LOCAL,
    async (playlistId: number): Promise<{ taskId: string } | null> => {
      const running = findActiveTask('enrich', playlistId)
      if (running) return { taskId: running }
      const items = library
        .queryPlaylistSongs(playlistId)
        .filter((item): item is LocalMusicItem => item.type === 'local')
      if (!items.length) return null
      const taskId = randomUUID()
      const controller = new AbortController()
      activeEnrichments.set(taskId, { playlistId, controller })
      void runEnrichment(taskId, items, controller)
      return { taskId }
    }
  )
  handle(IpcChannels.LIBRARY_CANCEL_SCAN, (taskId: string): boolean => {
    const task = activeScans.get(taskId)
    if (task) {
      task.controller.abort()
      return true
    }
    const enrichment = activeEnrichments.get(taskId)
    if (!enrichment) return false
    enrichment.controller.abort()
    return true
  })
}

async function runScan(
  taskId: string,
  playlistId: number,
  directory: string,
  controller: AbortController
): Promise<void> {
  let lastProgressAt = 0
  const forward = (progress: LocalScanProgress): void => {
    const now = Date.now()
    if (progress.done < progress.total && now - lastProgressAt < 80) return
    lastProgressAt = now
    emitScanProgress({ taskId, taskKind: 'scan', ...progress, added: 0 })
  }
  emitScanProgress({
    taskId,
    taskKind: 'scan',
    phase: 'collecting',
    done: 0,
    total: 0,
    added: 0,
    skipped: 0
  })
  try {
    const scan = await scanLocalSongsProgressive(directory, controller.signal, forward)
    if (scan.cancelled || controller.signal.aborted) {
      emitScanProgress({
        taskId,
        taskKind: 'scan',
        phase: 'cancelled',
        done: 0,
        total: 0,
        added: 0,
        skipped: scan.skipped
      })
      return
    }
    emitScanProgress({
      taskId,
      taskKind: 'scan',
      phase: 'committing',
      done: scan.items.length,
      total: scan.items.length,
      added: 0,
      skipped: scan.skipped
    })
    if (controller.signal.aborted) {
      emitScanProgress({
        taskId,
        taskKind: 'scan',
        phase: 'cancelled',
        done: 0,
        total: 0,
        added: 0,
        skipped: scan.skipped
      })
      return
    }
    const result = await runLibraryWrite(() => {
      if (controller.signal.aborted) return null
      return library.addToPlaylistBatchAsync(playlistId, scan.items)
    })
    emitScanProgress({
      taskId,
      taskKind: 'scan',
      phase: result ? 'done' : 'cancelled',
      done: scan.items.length,
      total: scan.items.length,
      added: result?.added ?? 0,
      skipped: scan.skipped + (result?.skipped ?? 0)
    })
  } catch (error) {
    emitScanProgress({
      taskId,
      taskKind: 'scan',
      phase: 'error',
      done: 0,
      total: 0,
      added: 0,
      skipped: 0,
      error: error instanceof Error ? error.message : String(error)
    })
  } finally {
    activeScans.delete(taskId)
  }
}

async function runEnrichment(
  taskId: string,
  items: LocalMusicItem[],
  controller: AbortController
): Promise<void> {
  let lastProgressAt = 0
  const pending: LocalMusicItem[] = []
  let writes = Promise.resolve()
  const flush = (): void => {
    if (!pending.length) return
    const batch = pending.splice(0)
    writes = writes.then(() => runLibraryWrite(() => library.updateSongInfos(batch)))
    void writes.catch(() => {}) // The task reports any write failure below.
  }
  emitScanProgress({
    taskId,
    taskKind: 'enrich',
    phase: 'enriching',
    done: 0,
    total: items.length,
    added: 0,
    skipped: 0
  })
  try {
    const result = await enrichLocalSongs(
      items,
      controller.signal,
      (progress) => {
        const now = Date.now()
        if (progress.done < progress.total && now - lastProgressAt < 80) return
        lastProgressAt = now
        emitScanProgress({
          taskId,
          taskKind: 'enrich',
          phase: 'enriching',
          done: progress.done,
          total: progress.total,
          added: progress.updated,
          skipped: progress.skipped,
          currentPath: progress.currentPath
        })
      },
      (item) => {
        pending.push(item)
        if (pending.length >= 8) flush()
      }
    )
    flush()
    await writes
    emitScanProgress({
      taskId,
      taskKind: 'enrich',
      phase: result.cancelled ? 'cancelled' : 'done',
      done: result.cancelled ? 0 : items.length,
      total: items.length,
      added: result.updated,
      skipped: result.skipped
    })
  } catch (error) {
    flush()
    const writeError = await writes.then(() => undefined, (cause) => cause as unknown)
    const failure: unknown = writeError ?? error
    emitScanProgress({
      taskId,
      taskKind: 'enrich',
      phase: 'error',
      done: 0,
      total: items.length,
      added: 0,
      skipped: 0,
      error: failure instanceof Error ? failure.message : String(failure)
    })
  } finally {
    activeEnrichments.delete(taskId)
  }
}
