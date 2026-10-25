/**
 * 本地曲库 Pinia store。
 * 维护主进程 SQLite 数据的渲染层缓存，并以系统 favorites 歌单作为唯一收藏数据源。
 */
import { defineStore } from 'pinia'
import { ref } from 'vue'
import type { LocalPlaylist, MusicItem } from '@common'
import { usePlayerStore } from './player'

/**
 * 本地曲库状态（收藏 / 试听列表 / 自建歌单）。
 * 数据全在主进程 SQLite；此 store 缓存歌单列表与收藏判定，随主进程 LIBRARY_CHANGED 广播刷新。
 */
/**
 * 提供本地歌单、收藏索引及曲库 IPC 操作入口。
 *
 * @returns 曲库响应式缓存与对应的读取、写入、广播订阅方法。
 */
export const useLibraryStore = defineStore('library', () => {
  const playlists = ref<LocalPlaylist[]>([])
  /** 收藏歌曲的 uniqueKey 集合（`id_type`），用于按钮态快速判定 */
  const favoriteKeys = ref<Set<string>>(new Set())

  function keyOf(item: MusicItem): string {
    return `${item.id}_${item.type}`
  }
  /** contextBridge 无法克隆 Pinia 响应式 Proxy，过 IPC 前转普通对象 */
  function plain(item: MusicItem): MusicItem {
    return JSON.parse(JSON.stringify(item)) as MusicItem
  }

  async function loadPlaylists(): Promise<void> {
    playlists.value = await window.api.library.playlists()
  }

  /** 拉取「我的收藏」全部歌曲并重建 favoriteKeys（用于列表按钮态） */
  async function refreshFavorites(): Promise<void> {
    const fav = playlists.value.find((p) => p.systemKind === 'favorites')
    if (!fav) {
      favoriteKeys.value = new Set()
      return
    }
    const songs = await window.api.library.playlistSongs(fav.id)
    favoriteKeys.value = new Set(songs.map(keyOf))
  }

  async function refresh(): Promise<void> {
    await loadPlaylists()
    await refreshFavorites()
  }

  function isFavorite(item: MusicItem): boolean {
    return favoriteKeys.value.has(keyOf(item))
  }

  async function toggleFavorite(item: MusicItem): Promise<boolean> {
    const now = await window.api.library.toggleFavorite(plain(item))
    // 乐观更新本地集合（广播回来会再校准）
    const k = keyOf(item)
    const next = new Set(favoriteKeys.value)
    if (now) next.add(k)
    else next.delete(k)
    favoriteKeys.value = next
    // 心动模式立即重排尚未播放的候选，收藏状态本身仍只有 favorites 系统歌单这一份数据源。
    void usePlayerStore().refreshHeartbeatAfterFavoriteChange()
    return now
  }

  async function createPlaylist(name: string): Promise<number> {
    const id = await window.api.library.createPlaylist(name)
    await loadPlaylists()
    return id
  }

  async function deletePlaylist(playlistId: number): Promise<void> {
    await window.api.library.deletePlaylist(playlistId)
    await loadPlaylists()
  }

  async function renamePlaylist(playlistId: number, newName: string): Promise<void> {
    await window.api.library.renamePlaylist(playlistId, newName)
    await loadPlaylists()
  }

  /** 重排自建歌单顺序（左栏拖拽），targetIndex 为在自建歌单序列中的目标位置 */
  async function movePlaylist(playlistId: number, targetIndex: number): Promise<void> {
    await window.api.library.movePlaylist(playlistId, targetIndex)
    await loadPlaylists()
  }

  async function addToPlaylist(playlistId: number, item: MusicItem): Promise<void> {
    await window.api.library.addToPlaylist(playlistId, plain(item))
  }

  async function removeFromPlaylist(playlistId: number, item: MusicItem): Promise<void> {
    await window.api.library.removeFromPlaylist(playlistId, plain(item))
    // 删除歌单条目 ≠ 删除曲库歌曲：歌本身还在，正在播放的上下文不该被打断。
    // 原实现无条件 removeFromQueue，会把用户正在听的这首从队列摘掉，player.ts 的
    // removeFromQueue 遇到「删的正是当前曲」时还会 step(1) 切歌甚至淡出暂停——
    // 用户只是整理了一个歌单，音乐就跳到下一首了。
    // 代价：队列里保留这条歌单引用直到下次进入该歌单；换来的是播放不被破坏。
  }

  async function playlistSongs(playlistId: number): Promise<MusicItem[]> {
    return window.api.library.playlistSongs(playlistId)
  }

  /**
   * 曲库变更刷新的合并定时器。
   * 主进程 notifyChange 逐条广播，批量加歌（ListAddDialog / 每日推荐）会连着来几十次；
   * 每次 refresh 都要 loadPlaylists + 拉全部收藏歌重建 Set，逐条跑等于几十倍浪费。
   */
  let refreshTimer: ReturnType<typeof setTimeout> | null = null
  function scheduleRefresh(): void {
    if (refreshTimer) clearTimeout(refreshTimer)
    refreshTimer = setTimeout(() => {
      refreshTimer = null
      void refresh()
    }, 150)
  }

  /** 订阅主进程曲库变更，自动刷新歌单与收藏。调用方在挂载时启动、卸载时取消。 */
  function subscribe(): () => void {
    const off = window.api.library.onChange(() => scheduleRefresh())
    return () => {
      off()
      // 取消订阅后不能再有定时器把已卸载界面的刷新跑起来。
      if (refreshTimer) {
        clearTimeout(refreshTimer)
        refreshTimer = null
      }
    }
  }

  return {
    playlists,
    favoriteKeys,
    refresh,
    loadPlaylists,
    refreshFavorites,
    isFavorite,
    toggleFavorite,
    createPlaylist,
    deletePlaylist,
    renamePlaylist,
    movePlaylist,
    addToPlaylist,
    removeFromPlaylist,
    playlistSongs,
    subscribe
  }
})
