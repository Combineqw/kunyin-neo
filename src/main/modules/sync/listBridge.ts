/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * 本地歌单 ↔ LX ListData 桥接（MR-04：合并计划/差异/动作计算在 Rust，本文件只做快照与执行）。
 * 试听列表 ↔ defaultList，我的收藏 ↔ loveList，其它自建歌单 ↔ userList[*].list。
 *
 * 原生计划不可用或 `KUNYIN_LEGACY_SYNC_JS=1` 时回退 `list-ops-legacy.js`。
 */
import type { MusicItem } from '@common'
import { runLibraryWrite } from '../../store/library-write-queue'
import * as store from '../../store/library'
import { SyncProtocol } from './protocol'
import { md5OfListData } from './crypto'
import { songToJson } from './codec'
import type { SyncRpc } from './rpc'
import { callNativeSyncJson, shouldUseNativeSync } from './native-dispatch.js'
import { runLegacyAction, runLegacyApply } from './list-ops-legacy.js'

type Json = Record<string, any>

interface Playlist {
  id: number
  name: string
  createdAt: number
  isSystem: boolean
  systemKind?: 'trial' | 'favorites'
  remoteSource?: string
  remoteId?: string
}

interface PlannedOperation {
  op: string
  ref?: string
  playlist?: number | string
  name?: string
  newName?: string
  createdAt?: number
  remoteSource?: string
  remoteId?: string
  songJson?: string
  addedAt?: number
  position?: number
  songId?: number
  source?: string
  targetPos?: number
  delta?: number
  ordered?: { id: number; source: string }[]
}

const READY_WATCHDOG_MS = 15000

function playlists(): Playlist[] {
  return store.getPlaylists() as unknown as Playlist[]
}

export class SyncListBridge {
  private activeRpc: SyncRpc | null = null
  private lastSyncedMd5: string | null = null
  private pendingHandshakeMd5: string | null = null
  private handshakeListDataSent = false
  private initialSyncActive = false
  private listReady = false
  private pendingLocalPush = false
  private pendingReadyForcePush = false

  private watchUnsub: (() => void) | null = null
  private watchTimer: ReturnType<typeof setTimeout> | null = null
  private readyFlushTimer: ReturnType<typeof setTimeout> | null = null
  private retryTimer: ReturnType<typeof setTimeout> | null = null
  private retryAttempts = 0
  private readyWatchdogTimer: ReturnType<typeof setTimeout> | null = null

  constructor(private resolveMode: () => string) {}

  registerHandlers(rpc: SyncRpc): void {
    this.activeRpc = rpc
    this.pendingHandshakeMd5 = null
    this.handshakeListDataSent = false
    this.initialSyncActive = true
    this.listReady = false
    this.pendingLocalPush = false
    this.pendingReadyForcePush = false

    rpc.register('getEnabledFeatures', () => ({
      [SyncProtocol.FEATURE_LIST]: SyncProtocol.FEATURE_VERSION_LIST
    }))

    rpc.register('list_sync_get_md5', () =>
      runLibraryWrite(() => {
        const md5 = md5OfListData(this.buildListData())
        this.pendingHandshakeMd5 = md5
        return md5
      })
    )
    rpc.register('list_sync_get_list_data', () =>
      runLibraryWrite(() => {
        this.handshakeListDataSent = true
        const data = this.buildListData()
        this.pendingHandshakeMd5 = md5OfListData(data)
        return data
      })
    )
    rpc.register('list_sync_set_list_data', (args) =>
      runLibraryWrite(() => {
        if (this.activeRpc !== rpc) return null
        const payload = args[0]
        if (!payload || typeof payload !== 'object') {
          throw new Error('list_sync_set_list_data: missing payload')
        }
        const removeMissing = this.initialSyncActive
          ? this.shouldRemoveMissingOnListData()
          : true
        if (!this.applyListDataNative(payload as Json, removeMissing)) {
          runLegacyApply(this, payload, removeMissing)
        }
        this.lastSyncedMd5 = md5OfListData(this.buildListData())
        return null
      })
    )
    rpc.register('list_sync_get_sync_mode', () => this.resolveMode())

    rpc.register('onListSyncAction', (args) =>
      runLibraryWrite(() => {
        if (this.activeRpc !== rpc) return null
        const action = args[0]
        if (action && typeof action === 'object') this.handleSyncAction(action as Json)
        return null
      })
    )

    rpc.register('list_sync_finished', () => {
      void this.markHandshakeFinished(500)
      return null
    })
    rpc.register('dislike_sync_finished', () => null)
    rpc.register('finished', () => {
      void this.markHandshakeFinished(0)
      return null
    })

    this.startLocalChangeWatcher()
    this.startReadyWatchdog()
  }

  private startReadyWatchdog(): void {
    if (this.readyWatchdogTimer) clearTimeout(this.readyWatchdogTimer)
    this.readyWatchdogTimer = setTimeout(() => {
      this.readyWatchdogTimer = null
      if (this.listReady || !this.activeRpc) return
      void this.markHandshakeFinished(0)
    }, READY_WATCHDOG_MS)
  }

  private clearReadyWatchdog(): void {
    if (this.readyWatchdogTimer) {
      clearTimeout(this.readyWatchdogTimer)
      this.readyWatchdogTimer = null
    }
  }

  unregisterHandlers(): void {
    this.activeRpc = null
    if (this.watchUnsub) {
      this.watchUnsub()
      this.watchUnsub = null
    }
    if (this.watchTimer) {
      clearTimeout(this.watchTimer)
      this.watchTimer = null
    }
    if (this.readyFlushTimer) {
      clearTimeout(this.readyFlushTimer)
      this.readyFlushTimer = null
    }
    if (this.retryTimer) {
      clearTimeout(this.retryTimer)
      this.retryTimer = null
    }
    this.retryAttempts = 0
    this.clearReadyWatchdog()
    this.lastSyncedMd5 = null
    this.pendingHandshakeMd5 = null
    this.handshakeListDataSent = false
    this.initialSyncActive = false
    this.listReady = false
    this.pendingLocalPush = false
    this.pendingReadyForcePush = false
  }

  private startLocalChangeWatcher(): void {
    if (this.watchUnsub) this.watchUnsub()
    const onChange = (): void => {
      if (this.watchTimer) clearTimeout(this.watchTimer)
      this.watchTimer = setTimeout(() => void this.tryPushListData(), 1500)
    }
    this.watchUnsub = store.onLibraryChange(onChange)
  }

  private async tryPushListData(force = false): Promise<void> {
    const rpc = this.activeRpc
    if (!rpc) return
    if (!this.listReady) {
      this.pendingLocalPush = true
      return
    }
    try {
      const payload = await runLibraryWrite(() =>
        this.activeRpc === rpc ? this.buildListData() : null
      )
      if (!payload || this.activeRpc !== rpc) return
      const md5 = md5OfListData(payload)
      if (!force && md5 === this.lastSyncedMd5) return
      await rpc.call('onListSyncAction', { action: 'list_data_overwrite', data: payload })
      if (this.activeRpc !== rpc) return
      this.lastSyncedMd5 = md5
      this.retryAttempts = 0
      if (this.retryTimer) {
        clearTimeout(this.retryTimer)
        this.retryTimer = null
      }
    } catch {
      if (this.activeRpc !== rpc) return
      this.pendingLocalPush = true
      this.scheduleRetryPush()
    }
  }

  private scheduleRetryPush(): void {
    if (this.retryTimer) return
    if (!this.activeRpc) return
    const attempt = ++this.retryAttempts
    const delayMs = attempt <= 1 ? 3000 : attempt === 2 ? 10000 : 30000
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null
      void this.tryPushListData(true)
    }, delayMs)
  }

  private async markHandshakeFinished(delayReadyMs: number): Promise<void> {
    this.clearReadyWatchdog()
    let forcePushAfterFinish = false
    if (
      !this.initialSyncActive &&
      this.pendingHandshakeMd5 == null &&
      !this.handshakeListDataSent
    ) {
      this.scheduleReadyFlush(delayReadyMs, false)
      return
    }
    const rpc = this.activeRpc
    const data = await runLibraryWrite(() => (this.activeRpc === rpc ? this.buildListData() : null))
    if (!data || this.activeRpc !== rpc) return
    const current = md5OfListData(data)
    const pending = this.pendingHandshakeMd5
    const localListWasAccepted =
      this.handshakeListDataSent && pending != null && current === pending
    if (this.pendingLocalPush) {
      forcePushAfterFinish = true
    } else if (current === this.lastSyncedMd5 || localListWasAccepted) {
      this.lastSyncedMd5 = current
    } else {
      forcePushAfterFinish = this.activeRpc != null
    }
    this.pendingHandshakeMd5 = null
    this.handshakeListDataSent = false
    this.initialSyncActive = false
    this.scheduleReadyFlush(delayReadyMs, forcePushAfterFinish)
  }

  private scheduleReadyFlush(delayReadyMs: number, force: boolean): void {
    if (force) this.pendingReadyForcePush = true
    if (this.readyFlushTimer) clearTimeout(this.readyFlushTimer)
    this.readyFlushTimer = setTimeout(
      () => {
        this.listReady = true
        const shouldPush = this.pendingLocalPush || this.pendingReadyForcePush
        this.pendingLocalPush = false
        this.pendingReadyForcePush = false
        if (shouldPush) void this.tryPushListData(true)
      },
      Math.max(0, delayReadyMs)
    )
  }

  // ─── 本地 → 远端 ───

  private buildListData(): Json {
    const native = this.buildListDataNative()
    if (native) return native
    const pls = playlists()
    const trialPid = pls.find((p) => p.systemKind === 'trial')?.id ?? 0
    const favPid = pls.find((p) => p.systemKind === 'favorites')?.id ?? 0
    const defaultList = trialPid > 0 ? this.songsAsLx(store.queryPlaylistSongs(trialPid)) : []
    const loveList = favPid > 0 ? this.songsAsLx(store.queryPlaylistSongs(favPid)) : []
    const userList: Json[] = []
    for (const pl of pls) {
      if (!this.isLxSyncable(pl)) continue
      let id = pl.remoteId
      if (!id) {
        id = `local_${pl.id}`
        store.setRemoteIdDirect(pl.id, 'lx', id)
      }
      userList.push({
        id,
        name: pl.name,
        list: this.songsAsLx(store.queryPlaylistSongs(pl.id)),
        locationUpdateTime: pl.createdAt
      })
    }
    return { defaultList, loveList, userList }
  }

  private buildListDataNative(): Json | null {
    if (!shouldUseNativeSync()) return null
    const pls = playlists()
    const songsByPlaylist: Record<string, MusicItem[]> = {}
    for (const pl of pls) {
      songsByPlaylist[String(pl.id)] = store.queryPlaylistSongs(pl.id)
    }
    const raw = callNativeSyncJson(
      'nativeSyncBuildListData',
      JSON.stringify({ playlists: pls, songsByPlaylist })
    )
    if (raw == null) return null
    const parsed = JSON.parse(raw) as {
      data: Json
      remoteAssignments?: { playlistId: number; remoteSource: string; remoteId: string }[]
    }
    for (const assignment of parsed.remoteAssignments ?? []) {
      store.setRemoteIdDirect(
        assignment.playlistId,
        assignment.remoteSource,
        assignment.remoteId
      )
    }
    return parsed.data
  }

  private songsAsLx(items: MusicItem[]): Json[] {
    const arr: Json[] = []
    for (const it of items) {
      const song = songToJson(it)
      if (song.id != null && song.source != null) arr.push(song)
    }
    return arr
  }

  // ─── 远端 → 本地（Rust 计划 + 原语执行；失败时抛错以保留同步基线） ───

  private applyListDataNative(payload: Json, removeMissing: boolean): boolean {
    if (!shouldUseNativeSync()) return false
    const snapshot = this.collectSnapshot()
    const raw = callNativeSyncJson(
      'nativeSyncPlanListData',
      JSON.stringify({
        ...snapshot,
        payload,
        removeMissing,
        now: Date.now()
      })
    )
    if (raw == null) return false
    const planned = JSON.parse(raw) as { ops: PlannedOperation[] }
    this.executePlannedOps(planned.ops)
    store.refreshAfterRestore()
    return true
  }

  private handleSyncAction(action: Json): void {
    const kind = typeof action.action === 'string' ? action.action : null
    if (!kind) return
    if (shouldUseNativeSync()) {
      const snapshot = this.collectSnapshot()
      const raw = callNativeSyncJson(
        'nativeSyncPlanSyncAction',
        JSON.stringify({
          ...snapshot,
          action: kind,
          data: action.data && typeof action.data === 'object' ? action.data : {},
          removeMissingOnInitial: this.initialSyncActive
            ? this.shouldRemoveMissingOnListData()
            : true,
          now: Date.now()
        })
      )
      if (raw != null) {
        const planned = JSON.parse(raw) as { handled: boolean; kind?: string; ops?: PlannedOperation[] }
        if (!planned.handled) return
        try {
          this.executePlannedOps(planned.ops ?? [])
        } catch (e) {
          console.warn(
            `[sync] 远端动作 ${kind} 应用失败，未推进同步基线：${(e as Error)?.message ?? String(e)}`
          )
          store.refreshAfterRestore()
          return
        }
        store.refreshAfterRestore()
        this.lastSyncedMd5 = md5OfListData(this.buildListData())
        return
      }
    }
    runLegacyAction(this, action)
  }

  /** 仅 legacy 回退实现内部使用（shouldRemoveMissingOnListData 需要访问 resolveMode）。 */
  resolveModeForLegacy(): string {
    return this.resolveMode()
  }

  /** @internal legacy 回退计算基线 md5 使用 */
  buildListDataForLegacy(): Json {
    return this.buildListData()
  }

  private shouldRemoveMissingOnListData(): boolean {
    return this.resolveMode() === 'overwrite_remote_local'
  }

  private isLxSyncable(p: Playlist): boolean {
    return !p.isSystem && (p.remoteSource == null || p.remoteSource === 'lx')
  }

  private collectSnapshot(): {
    playlists: Playlist[]
    songsRaw: Record<string, { songJson: string; addedAt: number; position: number }[]>
    trialPid: number
    favPid: number
  } {
    const pls = playlists()
    const trialPid = pls.find((p) => p.systemKind === 'trial')?.id ?? 0
    const favPid = pls.find((p) => p.systemKind === 'favorites')?.id ?? 0
    const ids = new Set<number>()
    for (const pl of pls) ids.add(pl.id)
    const songsRaw: Record<string, { songJson: string; addedAt: number; position: number }[]> = {}
    for (const id of ids) {
      songsRaw[String(id)] = store.queryPlaylistSongsRaw(id)
    }
    return { playlists: pls, songsRaw, trialPid, favPid }
  }

  private executePlannedOps(ops: PlannedOperation[]): void {
    const resolved = new Map<string, number>()
    const resolvePid = (value: number | string | undefined): number => {
      if (typeof value === 'number') return value
      if (typeof value === 'string' && value.startsWith('@')) {
        const id = resolved.get(value)
        if (id == null) throw new Error(`同步计划引用了未创建的临时歌单 ${value}`)
        return id
      }
      return Number(value ?? 0)
    }
    for (const step of ops) {
      switch (step.op) {
        case 'createPlaylist': {
          const id = store.createPlaylistDirect(step.name ?? '', step.createdAt ?? 0)
          if (step.ref) resolved.set(step.ref, id)
          break
        }
        case 'setRemoteId':
          store.setRemoteIdDirect(
            resolvePid(step.playlist),
            step.remoteSource ?? 'lx',
            step.remoteId ?? ''
          )
          break
        case 'renamePlaylist':
          store.renamePlaylistDirect(resolvePid(step.playlist), step.newName ?? '')
          break
        case 'deletePlaylist':
          store.deletePlaylistDirect(resolvePid(step.playlist))
          break
        case 'addSong':
          store.addToPlaylistDirect(
            resolvePid(step.playlist),
            step.songJson ?? '{}',
            step.addedAt ?? 0,
            step.position ?? 0
          )
          break
        case 'appendSong':
          store.appendSongDirect(
            resolvePid(step.playlist),
            step.songJson ?? '{}',
            step.addedAt ?? 0
          )
          break
        case 'removeSong':
          store.removeFromPlaylistDirect(
            resolvePid(step.playlist),
            step.songId ?? 0,
            step.source ?? ''
          )
          break
        case 'clearPlaylist':
          store.clearPlaylistDirect(resolvePid(step.playlist))
          break
        case 'moveSong':
          store.moveSongInPlaylistDirect(
            resolvePid(step.playlist),
            step.songId ?? 0,
            step.source ?? '',
            step.targetPos ?? 0
          )
          break
        case 'reorderPlaylist':
          store.reorderPlaylistDirect(resolvePid(step.playlist), step.ordered ?? [])
          break
        case 'shiftPositions':
          store.shiftPositionsDirect(resolvePid(step.playlist), step.delta ?? 0)
          break
        default:
          throw new Error(`未知同步计划操作：${step.op}`)
      }
    }
  }
}
