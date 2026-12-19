/**
 * 本地曲库 Pinia store。
 * 维护主进程 SQLite 数据的渲染层缓存，并以系统 favorites 歌单作为唯一收藏数据源。
 */
import { defineStore } from 'pinia'
import { ref } from 'vue'
import {
  getMusicItemCollectionKey as keyOf,
  type LocalPlaylist,
  type MusicItem,
  type PlaylistPage,
  type PlaylistPageOptions,
  type PlaylistTrackReplacementResult
} from '@common'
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
  let playlistLoad: Promise<void> | undefined
  let playlistLoadSequence = 0
  let appliedPlaylistLoad = 0
  let favoriteLoadSequence = 0

  /** contextBridge 无法克隆 Pinia 响应式 Proxy，过 IPC 前转普通对象 */
  function plain(item: MusicItem): MusicItem {
    return JSON.parse(JSON.stringify(item)) as MusicItem
  }

  function loadPlaylists(): Promise<void> {
    const sequence = ++playlistLoadSequence
    const request = window.api.library.playlists()
      .then((items) => {
        if (sequence <= appliedPlaylistLoad) return
        appliedPlaylistLoad = sequence
        playlists.value = items
      })
      .finally(() => {
        if (playlistLoad === request) playlistLoad = undefined
      })
    playlistLoad = request
    return request
  }

  function ensurePlaylistsLoaded(): Promise<void> {
    return playlistLoad ?? (appliedPlaylistLoad ? Promise.resolve() : loadPlaylists())
  }

  /** 按收藏键刷新按钮态，旧桥接层仍可读取完整歌单。 */
  async function refreshFavorites(): Promise<void> {
    const sequence = ++favoriteLoadSequence
    const api = window.api.library
    const keys = api.favoriteKeys ? await api.favoriteKeys() : await readFavoriteSongs()
    if (sequence === favoriteLoadSequence) favoriteKeys.value = new Set(keys)
  }

  async function readFavoriteSongs(): Promise<string[]> {
    const fav = playlists.value.find((p) => p.systemKind === 'favorites')
    if (!fav) return []
    const songs = await window.api.library.playlistSongs(fav.id)
    return songs.filter((item) => item != null).map(keyOf)
  }

  async function refresh(): Promise<void> {
    const playlists = loadPlaylists()
    if (window.api.library.favoriteKeys) {
      await Promise.all([playlists, refreshFavorites()])
      return
    }
    await playlists
    await refreshFavorites()
  }

  function isFavorite(item: MusicItem): boolean {
    return favoriteKeys.value.has(keyOf(item))
  }

  async function toggleFavorite(item: MusicItem): Promise<boolean> {
    const now = await window.api.library.toggleFavorite(plain(item))
    ++favoriteLoadSequence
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

  async function addToPlaylistBatch(playlistId: number, items: MusicItem[]): Promise<void> {
    await window.api.library.addToPlaylistBatch(playlistId, items.map(plain))
  }

  async function removeFromPlaylist(playlistId: number, item: MusicItem): Promise<void> {
    await window.api.library.removeFromPlaylist(playlistId, plain(item))
    // 删除歌单条目 ≠ 删除曲库歌曲：歌本身还在，正在播放的上下文不该被打断。
    // 原实现无条件 removeFromQueue，会把用户正在听的这首从队列摘掉，player.ts 的
    // removeFromQueue 遇到「删的正是当前曲」时还会 step(1) 切歌甚至淡出暂停——
    // 用户只是整理了一个歌单，音乐就跳到下一首了。
    // 代价：队列里保留这条歌单引用直到下次进入该歌单；换来的是播放不被破坏。
  }

  async function replacePlaylistTrack(
    playlistId: number,
    item: MusicItem,
    replacement: MusicItem
  ): Promise<PlaylistTrackReplacementResult> {
    return window.api.library.replacePlaylistTrack(playlistId, plain(item), plain(replacement))
  }

  async function playlistSongs(playlistId: number): Promise<MusicItem[]> {
    return window.api.library.playlistSongs(playlistId)
  }

  async function playlistPage(
    playlistId: number,
    options: PlaylistPageOptions
  ): Promise<PlaylistPage> {
    // Keep the original list operation available for older preload APIs.
    if (!window.api.library.playlistPage) {
      const songs = await playlistSongs(playlistId)
      const words = options.query.trim().toLowerCase().split(/\s+/).filter(Boolean)
      const filtered = songs.filter((item) =>
        words.every((word) =>
          [item.title, item.artist, item.album].some((field) => field?.toLowerCase().includes(word))
        )
      )
      const locateKey = options.locate && keyOf(options.locate)
      const position = locateKey
        ? filtered.findIndex((item) => keyOf(item) === locateKey)
        : -1
      return {
        songs: filtered.slice(options.offset, options.offset + options.limit),
        total: filtered.length,
        position: position < 0 ? null : position,
        revision: 0
      }
    }
    return window.api.library.playlistPage(playlistId, options)
  }

  /**
   * 曲库变更刷新的合并定时器。
   * 连续操作可以发来多条通知，合并歌单列表和收藏索引的刷新。
   */
  let refreshTimer: ReturnType<typeof setTimeout> | null = null
  function scheduleRefresh(): void {
    ++favoriteLoadSequence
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
      ++favoriteLoadSequence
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
    ensurePlaylistsLoaded,
    refreshFavorites,
    isFavorite,
    toggleFavorite,
    createPlaylist,
    deletePlaylist,
    renamePlaylist,
    movePlaylist,
    addToPlaylist,
    addToPlaylistBatch,
    removeFromPlaylist,
    replacePlaylistTrack,
    playlistSongs,
    playlistPage,
    subscribe
  }
})
