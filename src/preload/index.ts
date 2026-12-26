/**
 * Preload 安全桥接入口。
 * 将公共 IPC 契约映射为最小化、类型化的 window.api；渲染层不直接持有 ipcRenderer 或 Node 能力。
 */
import { contextBridge, ipcRenderer } from 'electron'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { electronAPI } from '@electron-toolkit/preload'
import {
  IpcChannels,
  recoverStoredCustomThemes,
  type AppSettings,
  type PluginStoreEvent,
  type DesktopLyricOpacityTarget,
  type DesktopLyricState,
  type MediaCommand,
  type MiniPlayerCommand,
  type MiniPlayerState,
  type LibraryScanProgress,
  type QQQRStatusEvent,
  type SyncStatusSnapshot,
  type AppStatusUpdatedEvent,
  type LyricRulesSnapshot,
  type UpdaterEvent,
  type WindowApi
} from '@common'

// 渲染层常把 Pinia 响应式 Proxy（MusicItem）传进来；Proxy 无法被 structuredClone
// （ipcRenderer.invoke 的序列化），会抛 DataCloneError。过 IPC 前统一转普通对象。
/**
 * 把响应式 Proxy 转为可通过 Electron structured clone 传输的普通对象。
 *
 * @param v 可能来自 Vue/Pinia 的调用参数。
 * @returns 可安全传入 ipcRenderer 的普通值。
 */
function toPlain<T>(v: T): T {
  return v == null ? v : (JSON.parse(JSON.stringify(v)) as T)
}

function onOverlayVisibility(channel: string, callback: (visible: boolean) => void): () => void {
  const listener = (_event: Electron.IpcRendererEvent, visible: boolean): void => callback(visible)
  ipcRenderer.on(channel, listener)
  return () => { ipcRenderer.off(channel, listener) }
}

// 暴露给渲染层的类型化能力面。渲染层不直接触网，一切走此处转发到主进程。
const api: WindowApi = {
  app: {
    getVersion: () => ipcRenderer.invoke(IpcChannels.APP_VERSION),
    getPlatform: () => ipcRenderer.invoke(IpcChannels.APP_PLATFORM),
    gpuStatus: () => ipcRenderer.invoke(IpcChannels.GPU_STATUS),
    onGpuStatus: (cb) => {
      const listener = (_e: Electron.IpcRendererEvent, status: Parameters<typeof cb>[0]): void =>
        cb(status)
      ipcRenderer.on(IpcChannels.GPU_STATUS_CHANGED, listener)
      return () => ipcRenderer.off(IpcChannels.GPU_STATUS_CHANGED, listener)
    }
  },
  window: {
    minimize: () => ipcRenderer.invoke(IpcChannels.WINDOW_MINIMIZE),
    close: () => ipcRenderer.invoke(IpcChannels.WINDOW_CLOSE),
    fullscreen: (enabled) => ipcRenderer.invoke(IpcChannels.WINDOW_FULLSCREEN, enabled),
    onFullscreenChange: (cb) => {
      const listener = (_e: Electron.IpcRendererEvent, fullscreen: boolean): void => cb(fullscreen)
      ipcRenderer.on(IpcChannels.WINDOW_FULLSCREEN_CHANGED, listener)
      return () => {
        ipcRenderer.off(IpcChannels.WINDOW_FULLSCREEN_CHANGED, listener)
      }
    },
    setSize: (width, height) => ipcRenderer.invoke(IpcChannels.WINDOW_SET_SIZE, width, height),
    moveBy: (deltaX, deltaY) => ipcRenderer.send(IpcChannels.WINDOW_MOVE_BY, deltaX, deltaY),
    ready: () => ipcRenderer.send(IpcChannels.WINDOW_READY)
  },
  settings: {
    get: () => ipcRenderer.invoke(IpcChannels.SETTINGS_GET),
    set: (patch) => ipcRenderer.invoke(IpcChannels.SETTINGS_SET, toPlain(patch)),
    setSync: (patch) =>
      ipcRenderer.sendSync(IpcChannels.SETTINGS_SET_SYNC, toPlain(patch)) as AppSettings,
    onChange: (cb) => {
      const listener = (_e: Electron.IpcRendererEvent, settings: AppSettings): void => cb(settings)
      ipcRenderer.on(IpcChannels.SETTINGS_CHANGED, listener)
      return () => {
        ipcRenderer.off(IpcChannels.SETTINGS_CHANGED, listener)
      }
    },
    proxyStatus: () => ipcRenderer.invoke(IpcChannels.SETTINGS_PROXY_STATUS)
  },
  cache: {
    stats: () => ipcRenderer.invoke(IpcChannels.CACHE_STATS),
    clear: (kind) => ipcRenderer.invoke(IpcChannels.CACHE_CLEAR, kind)
  },
  search: {
    songs: (source, keyword, page, size) =>
      ipcRenderer.invoke(IpcChannels.SEARCH_SONGS, source, keyword, page, size),
    matchTrack: (source, item) =>
      ipcRenderer.invoke(IpcChannels.SEARCH_MATCH_TRACK, source, toPlain(item)),
    hot: (source) => ipcRenderer.invoke(IpcChannels.SEARCH_HOT, source),
    tip: (source, keyword) => ipcRenderer.invoke(IpcChannels.SEARCH_TIP, source, keyword)
  },
  player: {
    resolveUrl: (item, qualityId) =>
      ipcRenderer.invoke(IpcChannels.PLAYER_RESOLVE_URL, toPlain(item), qualityId),
    stream: (item, qualityId, options) =>
      ipcRenderer.invoke(IpcChannels.PLAYER_STREAM, toPlain(item), qualityId, options),
    nativeRemoteFallback: (sessionId) =>
      ipcRenderer.invoke(IpcChannels.PLAYER_NATIVE_REMOTE_FALLBACK, sessionId),
    nativeRemoteLookahead: (sessionId, item, qualityId) =>
      ipcRenderer.invoke(IpcChannels.PLAYER_NATIVE_REMOTE_LOOKAHEAD, sessionId, toPlain(item), qualityId),
    lyric: (item) => ipcRenderer.invoke(IpcChannels.PLAYER_LYRIC, toPlain(item)),
    invalidateUrl: (item, qualityId) =>
      ipcRenderer.invoke(IpcChannels.PLAYER_URL_INVALIDATE, toPlain(item), qualityId)
  },
  playlog: {
    record: (event) => ipcRenderer.invoke(IpcChannels.PLAYLOG_RECORD, toPlain(event)),
    recent: (beforeId, limit) => ipcRenderer.invoke(IpcChannels.PLAYLOG_RECENT, beforeId, limit),
    clear: () => ipcRenderer.invoke(IpcChannels.PLAYLOG_CLEAR)
  },
  recommendation: {
    songs: (limit) => ipcRenderer.invoke(IpcChannels.RECOMMENDATION_SONGS, limit),
    daily: (force) => ipcRenderer.invoke(IpcChannels.RECOMMENDATION_DAILY, force)
  },
  auth: {
    get: () => ipcRenderer.invoke(IpcChannels.AUTH_GET),
    query: () => ipcRenderer.invoke(IpcChannels.AUTH_QUERY),
    validate: (authst) => ipcRenderer.invoke(IpcChannels.AUTH_VALIDATE, authst),
    clear: () => ipcRenderer.invoke(IpcChannels.AUTH_CLEAR)
  },
  kunyin: {
    get: () => ipcRenderer.invoke(IpcChannels.KUNYIN_ACCOUNT_GET),
    refresh: () => ipcRenderer.invoke(IpcChannels.KUNYIN_ACCOUNT_REFRESH),
    logout: () => ipcRenderer.invoke(IpcChannels.KUNYIN_ACCOUNT_LOGOUT),
    startScan: () => ipcRenderer.invoke(IpcChannels.KUNYIN_SCAN_START),
    pollScan: (id) => ipcRenderer.invoke(IpcChannels.KUNYIN_SCAN_POLL, id),
    cancelScan: (id) => ipcRenderer.invoke(IpcChannels.KUNYIN_SCAN_CANCEL, id),
    useKey: (key) => ipcRenderer.invoke(IpcChannels.KUNYIN_KEY_USE, key),
    manageKey: (action, key) => ipcRenderer.invoke(IpcChannels.KUNYIN_KEY_MANAGE, action, key)
  },
  library: {
    playlists: () => ipcRenderer.invoke(IpcChannels.LIBRARY_PLAYLISTS),
    favoriteKeys: () => ipcRenderer.invoke(IpcChannels.LIBRARY_FAVORITE_KEYS),
    playlistSongs: (playlistId, limit, offset) =>
      ipcRenderer.invoke(IpcChannels.LIBRARY_PLAYLIST_SONGS, playlistId, limit, offset),
    playlistPage: (playlistId, options) =>
      ipcRenderer.invoke(IpcChannels.LIBRARY_PLAYLIST_PAGE, playlistId, toPlain(options)),
    createPlaylist: (name, opts) =>
      ipcRenderer.invoke(IpcChannels.LIBRARY_CREATE_PLAYLIST, name, opts),
    deletePlaylist: (playlistId) =>
      ipcRenderer.invoke(IpcChannels.LIBRARY_DELETE_PLAYLIST, playlistId),
    renamePlaylist: (playlistId, newName) =>
      ipcRenderer.invoke(IpcChannels.LIBRARY_RENAME_PLAYLIST, playlistId, newName),
    addToPlaylist: (playlistId, item) =>
      ipcRenderer.invoke(IpcChannels.LIBRARY_ADD_TO_PLAYLIST, playlistId, toPlain(item)),
    addToPlaylistBatch: (playlistId, items) =>
      ipcRenderer.invoke(IpcChannels.LIBRARY_ADD_TO_PLAYLIST_BATCH, playlistId, toPlain(items)),
    removeFromPlaylist: (playlistId, item) =>
      ipcRenderer.invoke(IpcChannels.LIBRARY_REMOVE_FROM_PLAYLIST, playlistId, toPlain(item)),
    replacePlaylistTrack: (playlistId, item, replacement) =>
      ipcRenderer.invoke(
        IpcChannels.LIBRARY_REPLACE_PLAYLIST_TRACK,
        playlistId,
        toPlain(item),
        toPlain(replacement)
      ),
    moveSong: (playlistId, item, newPosition) =>
      ipcRenderer.invoke(IpcChannels.LIBRARY_MOVE_SONG, playlistId, toPlain(item), newPosition),
    movePlaylist: (playlistId, targetIndex) =>
      ipcRenderer.invoke(IpcChannels.LIBRARY_MOVE_PLAYLIST, playlistId, targetIndex),
    isFavorite: (item) => ipcRenderer.invoke(IpcChannels.LIBRARY_IS_FAVORITE, toPlain(item)),
    toggleFavorite: (item) =>
      ipcRenderer.invoke(IpcChannels.LIBRARY_TOGGLE_FAVORITE, toPlain(item)),
    addToTrial: (item) => ipcRenderer.invoke(IpcChannels.LIBRARY_ADD_TO_TRIAL, toPlain(item)),
    trialSongs: () => ipcRenderer.invoke(IpcChannels.LIBRARY_TRIAL_SONGS),
    sortSongs: (playlistId, field, order) =>
      ipcRenderer.invoke(IpcChannels.LIBRARY_SORT_SONGS, playlistId, field, order),
    replaceSongs: (playlistId, items) =>
      ipcRenderer.invoke(IpcChannels.LIBRARY_REPLACE_SONGS, playlistId, items.map(toPlain)),
    addLocalSongs: (playlistId) =>
      ipcRenderer.invoke(IpcChannels.LIBRARY_ADD_LOCAL_SONGS, playlistId),
    scanLocalDirectory: (playlistId) =>
      ipcRenderer.invoke(IpcChannels.LIBRARY_SCAN_LOCAL_DIRECTORY, playlistId),
    enrichLocalSongs: (playlistId) =>
      ipcRenderer.invoke(IpcChannels.LIBRARY_ENRICH_LOCAL, playlistId),
    cancelScan: (taskId) => ipcRenderer.invoke(IpcChannels.LIBRARY_CANCEL_SCAN, taskId),
    onScanProgress: (cb) => {
      const listener = (_e: Electron.IpcRendererEvent, progress: LibraryScanProgress): void =>
        cb(progress)
      ipcRenderer.on(IpcChannels.LIBRARY_SCAN_PROGRESS, listener)
      return () => ipcRenderer.off(IpcChannels.LIBRARY_SCAN_PROGRESS, listener)
    },
    getRedirect: (item) => ipcRenderer.invoke(IpcChannels.LIBRARY_GET_REDIRECT, toPlain(item)),
    setRedirect: (item, target) =>
      ipcRenderer.invoke(IpcChannels.LIBRARY_SET_REDIRECT, toPlain(item), toPlain(target)),
    clearRedirect: (item) => ipcRenderer.invoke(IpcChannels.LIBRARY_CLEAR_REDIRECT, toPlain(item)),
    localCleanupPlan: (playlistId) =>
      ipcRenderer.invoke(IpcChannels.LIBRARY_LOCAL_CLEANUP_PLAN, playlistId),
    localCleanupApply: (playlistId, entries) =>
      ipcRenderer.invoke(IpcChannels.LIBRARY_LOCAL_CLEANUP_APPLY, playlistId, entries),
    localCleanupUndo: (operationId) =>
      ipcRenderer.invoke(IpcChannels.LIBRARY_LOCAL_CLEANUP_UNDO, operationId),
    localHealth: (playlistId) => ipcRenderer.invoke(IpcChannels.LIBRARY_LOCAL_HEALTH, playlistId),
    onChange: (cb) => {
      const listener = (): void => cb()
      ipcRenderer.on(IpcChannels.LIBRARY_CHANGED, listener)
      return () => {
        ipcRenderer.off(IpcChannels.LIBRARY_CHANGED, listener)
      }
    }
  },
  discover: {
    playlistInfo: (source, input) =>
      ipcRenderer.invoke(IpcChannels.DISCOVER_PLAYLIST_INFO, source, input),
    playlistSongs: (source, id, page, size) =>
      ipcRenderer.invoke(IpcChannels.DISCOVER_PLAYLIST_SONGS, source, id, page, size),
    albumInfo: (source, id) => ipcRenderer.invoke(IpcChannels.DISCOVER_ALBUM_INFO, source, id),
    albumSongs: (source, id, page, size) =>
      ipcRenderer.invoke(IpcChannels.DISCOVER_ALBUM_SONGS, source, id, page, size),
    artistInfo: (source, id) => ipcRenderer.invoke(IpcChannels.DISCOVER_ARTIST_INFO, source, id),
    artistSongs: (source, id, page, size) =>
      ipcRenderer.invoke(IpcChannels.DISCOVER_ARTIST_SONGS, source, id, page, size),
    artistAlbums: (source, id, page, size) =>
      ipcRenderer.invoke(IpcChannels.DISCOVER_ARTIST_ALBUMS, source, id, page, size),
    artistMvs: (source, id, page, size) =>
      ipcRenderer.invoke(IpcChannels.DISCOVER_ARTIST_MVS, source, id, page, size),
    artistCaps: (source) => ipcRenderer.invoke(IpcChannels.DISCOVER_ARTIST_CAPS, source),
    artistMvItem: (source, vid, title, cover) =>
      ipcRenderer.invoke(IpcChannels.DISCOVER_ARTIST_MV_ITEM, source, vid, title, cover),
    searchAlbum: (source, keyword, page, size) =>
      ipcRenderer.invoke(IpcChannels.DISCOVER_SEARCH_ALBUM, source, keyword, page, size),
    searchArtist: (source, keyword, page, size) =>
      ipcRenderer.invoke(IpcChannels.DISCOVER_SEARCH_ARTIST, source, keyword, page, size),
    searchPlaylist: (source, keyword, page, size) =>
      ipcRenderer.invoke(IpcChannels.DISCOVER_SEARCH_PLAYLIST, source, keyword, page, size),
    userPlaylists: (source) => ipcRenderer.invoke(IpcChannels.DISCOVER_USER_PLAYLISTS, source),
    mvQualities: (item) =>
      ipcRenderer.invoke(IpcChannels.DISCOVER_MV_QUALITIES, item.type, toPlain(item)),
    mvUrl: (item, quality) =>
      ipcRenderer.invoke(IpcChannels.DISCOVER_MV_URL, item.type, toPlain(item), quality)
  },
  redirect: {
    lookup: (source, key, value) =>
      ipcRenderer.invoke(IpcChannels.REDIRECT_LOOKUP, source, key, value),
    kgSearch: (keyword, durationMs) =>
      ipcRenderer.invoke(IpcChannels.REDIRECT_KG_SEARCH, keyword, durationMs)
  },
  media: {
    onCommand: (cb) => {
      const listener = (
        _e: Electron.IpcRendererEvent,
        cmd: MediaCommand,
        payload?: number
      ): void => cb(cmd, payload)
      ipcRenderer.on(IpcChannels.MEDIA_COMMAND, listener)
      return () => {
        ipcRenderer.off(IpcChannels.MEDIA_COMMAND, listener)
      }
    },
    setState: (playing) => ipcRenderer.send(IpcChannels.MEDIA_SET_STATE, playing),
    setVolume: (volume, muted) =>
      ipcRenderer.send(IpcChannels.MEDIA_SET_VOLUME, Math.max(0, Math.min(1, volume)), !!muted)
  },
  nativeAudio: {
    snapshot: () => ipcRenderer.invoke(IpcChannels.NATIVE_AUDIO_SNAPSHOT),
    seek: (positionMs) =>
      ipcRenderer.invoke(IpcChannels.NATIVE_AUDIO_SEEK, Math.max(0, Math.round(positionMs)))
  },
  nativePlayer: {
    load: (options) => ipcRenderer.invoke(IpcChannels.NATIVE_PLAYER_LOAD, options),
    play: () => ipcRenderer.invoke(IpcChannels.NATIVE_PLAYER_PLAY),
    replay: (sessionId) => ipcRenderer.invoke(IpcChannels.NATIVE_PLAYER_REPLAY, sessionId),
    pause: () => ipcRenderer.invoke(IpcChannels.NATIVE_PLAYER_PAUSE),
    stop: () => ipcRenderer.invoke(IpcChannels.NATIVE_PLAYER_STOP),
    seek: (positionMs) => ipcRenderer.invoke(IpcChannels.NATIVE_PLAYER_SEEK, positionMs),
    setVolume: (volume, muted) =>
      ipcRenderer.invoke(IpcChannels.NATIVE_PLAYER_VOLUME, volume, muted),
    configureDsp: (config) => ipcRenderer.invoke(IpcChannels.NATIVE_PLAYER_CONFIGURE_DSP, config),
    getDevices: () => ipcRenderer.invoke(IpcChannels.NATIVE_PLAYER_GET_DEVICES),
    switchDevice: (deviceName, exclusive) =>
      ipcRenderer.invoke(IpcChannels.NATIVE_PLAYER_SWITCH_DEVICE, deviceName, exclusive),
    snapshot: () => ipcRenderer.invoke(IpcChannels.NATIVE_PLAYER_SNAPSHOT),
    queueNext: (item, trackIndex) =>
      ipcRenderer.invoke(IpcChannels.NATIVE_PLAYER_QUEUE_NEXT, item ? toPlain(item) : null, trackIndex),
    setMixOptions: (options) =>
      ipcRenderer.invoke(IpcChannels.NATIVE_PLAYER_SET_MIX_OPTIONS, toPlain(options)),
    cancelTransition: () => ipcRenderer.invoke(IpcChannels.NATIVE_PLAYER_CANCEL_TRANSITION),
    transitionLog: () => ipcRenderer.invoke(IpcChannels.NATIVE_PLAYER_TRANSITION_LOG)
  },
  desktopLyric: {
    toggle: (enabled) => ipcRenderer.invoke(IpcChannels.DESKTOP_LYRIC_TOGGLE, enabled),
    push: (state) => ipcRenderer.send(IpcChannels.DESKTOP_LYRIC_PUSH, state),
    onState: (cb) => {
      const listener = (_e: Electron.IpcRendererEvent, state: DesktopLyricState): void => cb(state)
      ipcRenderer.on(IpcChannels.DESKTOP_LYRIC_STATE, listener)
      return () => {
        ipcRenderer.off(IpcChannels.DESKTOP_LYRIC_STATE, listener)
      }
    },
    isVisible: () => ipcRenderer.invoke(IpcChannels.DESKTOP_LYRIC_VISIBILITY),
    onVisibility: (cb) => onOverlayVisibility(IpcChannels.DESKTOP_LYRIC_VISIBILITY, cb),
    previewOpacity: (opacity, target) =>
      ipcRenderer.send(IpcChannels.DESKTOP_LYRIC_PREVIEW_OPACITY, opacity, target),
    onPreviewOpacity: (cb) => {
      const listener = (
        _e: Electron.IpcRendererEvent,
        opacity: number | null,
        target: DesktopLyricOpacityTarget
      ): void => cb(opacity, target)
      ipcRenderer.on(IpcChannels.DESKTOP_LYRIC_PREVIEW_OPACITY, listener)
      return () => ipcRenderer.off(IpcChannels.DESKTOP_LYRIC_PREVIEW_OPACITY, listener)
    },
    setLock: (locked) => ipcRenderer.send(IpcChannels.DESKTOP_LYRIC_SET_LOCK, locked),
    resize: (phase, deltaX, deltaY) =>
      ipcRenderer.send(IpcChannels.DESKTOP_LYRIC_RESIZE, phase, deltaX, deltaY),
    command: (command: MiniPlayerCommand, payload?: number) =>
      ipcRenderer.send(IpcChannels.DESKTOP_LYRIC_COMMAND, command, payload)
  },
  miniPlayer: {
    toggle: (enabled) => ipcRenderer.invoke(IpcChannels.MINI_PLAYER_TOGGLE, enabled),
    push: (state) => ipcRenderer.send(IpcChannels.MINI_PLAYER_PUSH, state),
    isVisible: () => ipcRenderer.invoke(IpcChannels.MINI_PLAYER_VISIBILITY),
    onVisibility: (cb) => onOverlayVisibility(IpcChannels.MINI_PLAYER_VISIBILITY, cb),
    onState: (cb) => {
      const listener = (_e: Electron.IpcRendererEvent, state: MiniPlayerState): void => cb(state)
      ipcRenderer.on(IpcChannels.MINI_PLAYER_STATE, listener)
      return () => {
        ipcRenderer.off(IpcChannels.MINI_PLAYER_STATE, listener)
      }
    },
    command: (command: MiniPlayerCommand, payload?: number) =>
      ipcRenderer.send(IpcChannels.MINI_PLAYER_COMMAND, command, payload),
    previewOpacity: (opacity) => ipcRenderer.send(IpcChannels.MINI_PLAYER_PREVIEW_OPACITY, opacity),
    onPreviewOpacity: (cb) => {
      const listener = (_event: Electron.IpcRendererEvent, value: number | null): void => cb(value)
      ipcRenderer.on(IpcChannels.MINI_PLAYER_PREVIEW_OPACITY, listener)
      return () => ipcRenderer.off(IpcChannels.MINI_PLAYER_PREVIEW_OPACITY, listener)
    },
    resetPosition: () => ipcRenderer.invoke(IpcChannels.MINI_PLAYER_RESET_POSITION),
    getState: () => ipcRenderer.invoke(IpcChannels.MINI_PLAYER_GET_STATE)
  },
  download: {
    add: (input) =>
      ipcRenderer.invoke(IpcChannels.DOWNLOAD_ADD, { ...input, item: toPlain(input.item) }),
    list: () => ipcRenderer.invoke(IpcChannels.DOWNLOAD_LIST),
    pause: (taskKey) => ipcRenderer.invoke(IpcChannels.DOWNLOAD_PAUSE, taskKey),
    resume: (taskKey) => ipcRenderer.invoke(IpcChannels.DOWNLOAD_RESUME, taskKey),
    retry: (taskKey) => ipcRenderer.invoke(IpcChannels.DOWNLOAD_RETRY, taskKey),
    remove: (taskKey, deleteFile) =>
      ipcRenderer.invoke(IpcChannels.DOWNLOAD_REMOVE, taskKey, deleteFile),
    clearCompleted: () => ipcRenderer.invoke(IpcChannels.DOWNLOAD_CLEAR_COMPLETED),
    onChange: (cb) => {
      const listener = (): void => cb()
      ipcRenderer.on(IpcChannels.DOWNLOAD_CHANGED, listener)
      return () => {
        ipcRenderer.off(IpcChannels.DOWNLOAD_CHANGED, listener)
      }
    }
  },
  shell: {
    selectDirectory: (defaultPath) =>
      ipcRenderer.invoke(IpcChannels.DIALOG_SELECT_DIRECTORY, defaultPath),
    selectOpenFile: (filters) => ipcRenderer.invoke(IpcChannels.DIALOG_SELECT_OPEN_FILE, filters),
    selectSaveFile: (defaultName, filters) =>
      ipcRenderer.invoke(IpcChannels.DIALOG_SELECT_SAVE_FILE, defaultName, filters),
    openPath: (path) => ipcRenderer.invoke(IpcChannels.SHELL_OPEN_PATH, path)
  },
  equalizer: {
    importProfile: () => ipcRenderer.invoke(IpcChannels.EQ_IMPORT_FILE),
    exportProfile: (profile) => ipcRenderer.invoke(IpcChannels.EQ_EXPORT_FILE, toPlain(profile))
  },
  animation: {
    importPack: () => ipcRenderer.invoke(IpcChannels.ANIMATION_IMPORT_FILE),
    exportPack: (pack) => ipcRenderer.invoke(IpcChannels.ANIMATION_EXPORT_FILE, toPlain(pack))
  },
  theme: {
    importTheme: () => ipcRenderer.invoke(IpcChannels.THEME_IMPORT_FILE),
    exportTheme: (config) => ipcRenderer.invoke(IpcChannels.THEME_EXPORT_FILE, toPlain(config)),
    motionProfile: (themeId, reducedMotion = false, requestedFps = null, displayRefreshHz = null) =>
      ipcRenderer.invoke(
        IpcChannels.THEME_MOTION_PROFILE,
        themeId,
        reducedMotion,
        requestedFps,
        displayRefreshHz
      ),
    miuixTokens: (request) => ipcRenderer.invoke(IpcChannels.THEME_MIUIX_TOKENS, toPlain(request))
  },
  irs: {
    importProfile: () => ipcRenderer.invoke(IpcChannels.IRS_IMPORT_FILE)
  },
  pluginStore: {
    list: () => ipcRenderer.invoke(IpcChannels.PLUGIN_STORE_LIST),
    install: (id) => ipcRenderer.invoke(IpcChannels.PLUGIN_STORE_INSTALL, id),
    uninstall: (id) => ipcRenderer.invoke(IpcChannels.PLUGIN_STORE_UNINSTALL, id),
    setEnabled: (id, enabled) =>
      ipcRenderer.invoke(IpcChannels.PLUGIN_STORE_SET_ENABLED, id, enabled),
    stageLocal: (filePath) => ipcRenderer.invoke(IpcChannels.PLUGIN_STORE_STAGE_LOCAL, filePath),
    pickLocal: () => ipcRenderer.invoke(IpcChannels.PLUGIN_STORE_PICK_LOCAL),
    onChange: (cb) => {
      const listener = (_e: Electron.IpcRendererEvent, event: PluginStoreEvent): void => cb(event)
      ipcRenderer.on(IpcChannels.PLUGIN_STORE_CHANGED, listener)
      return () => ipcRenderer.off(IpcChannels.PLUGIN_STORE_CHANGED, listener)
    }
  },
  customSources: {
    list: () => ipcRenderer.invoke(IpcChannels.CUSTOM_SOURCES_LIST),
    pickImport: () => ipcRenderer.invoke(IpcChannels.CUSTOM_SOURCES_PICK_IMPORT),
    importUrl: (url) => ipcRenderer.invoke(IpcChannels.CUSTOM_SOURCES_IMPORT_URL, url),
    addHttp: (name, endpoint) =>
      ipcRenderer.invoke(IpcChannels.CUSTOM_SOURCES_ADD_HTTP, name, endpoint),
    setActive: (id) => ipcRenderer.invoke(IpcChannels.CUSTOM_SOURCES_SET_ACTIVE, id),
    setEnabled: (id, enabled) =>
      ipcRenderer.invoke(IpcChannels.CUSTOM_SOURCES_SET_ENABLED, id, enabled),
    remove: (id) => ipcRenderer.invoke(IpcChannels.CUSTOM_SOURCES_REMOVE, id),
    validate: (item, quality, selection) =>
      ipcRenderer.invoke(IpcChannels.CUSTOM_SOURCES_VALIDATE, toPlain(item), quality, selection),
    onChange: (cb) => {
      const listener = (
        _event: Electron.IpcRendererEvent,
        state: import('@common').CustomSourceState
      ): void => cb(state)
      ipcRenderer.on(IpcChannels.CUSTOM_SOURCES_CHANGED, listener)
      return () => ipcRenderer.off(IpcChannels.CUSTOM_SOURCES_CHANGED, listener)
    }
  },
  pluginRepo: {
    list: () => ipcRenderer.invoke(IpcChannels.PLUGIN_REPO_LIST),
    add: (url, name) => ipcRenderer.invoke(IpcChannels.PLUGIN_REPO_ADD, url, name),
    remove: (id) => ipcRenderer.invoke(IpcChannels.PLUGIN_REPO_REMOVE, id),
    setEnabled: (id, enabled) =>
      ipcRenderer.invoke(IpcChannels.PLUGIN_REPO_SET_ENABLED, id, enabled)
  },
  account: {
    list: () => ipcRenderer.invoke(IpcChannels.ACCOUNT_LIST),
    logout: (provider) => ipcRenderer.invoke(IpcChannels.ACCOUNT_LOGOUT, provider),
    kgSave: (creds) => ipcRenderer.invoke(IpcChannels.ACCOUNT_KG_SAVE, creds),
    wyQrCreate: () => ipcRenderer.invoke(IpcChannels.ACCOUNT_WY_QR_CREATE),
    wyQrPoll: (unikey) => ipcRenderer.invoke(IpcChannels.ACCOUNT_WY_QR_POLL, unikey),
    qqQrStart: () => ipcRenderer.invoke(IpcChannels.ACCOUNT_QQ_QR_START),
    qqQrStop: () => ipcRenderer.invoke(IpcChannels.ACCOUNT_QQ_QR_STOP),
    onQQEvent: (cb) => {
      const listener = (_e: Electron.IpcRendererEvent, evt: QQQRStatusEvent): void => cb(evt)
      ipcRenderer.on(IpcChannels.ACCOUNT_QQ_QR_EVENT, listener)
      return () => {
        ipcRenderer.off(IpcChannels.ACCOUNT_QQ_QR_EVENT, listener)
      }
    },
    onChange: (cb) => {
      const listener = (): void => cb()
      ipcRenderer.on(IpcChannels.ACCOUNT_CHANGED, listener)
      return () => {
        ipcRenderer.off(IpcChannels.ACCOUNT_CHANGED, listener)
      }
    }
  },
  sync: {
    status: () => ipcRenderer.invoke(IpcChannels.SYNC_STATUS),
    connect: () => ipcRenderer.invoke(IpcChannels.SYNC_CONNECT),
    disconnect: () => ipcRenderer.invoke(IpcChannels.SYNC_DISCONNECT),
    reset: () => ipcRenderer.invoke(IpcChannels.SYNC_RESET),
    onStatus: (cb) => {
      const listener = (_e: Electron.IpcRendererEvent, s: SyncStatusSnapshot): void => cb(s)
      ipcRenderer.on(IpcChannels.SYNC_STATUS_CHANGED, listener)
      return () => {
        ipcRenderer.off(IpcChannels.SYNC_STATUS_CHANGED, listener)
      }
    }
  },
  backup: {
    exportFull: (filePath) => ipcRenderer.invoke(IpcChannels.BACKUP_EXPORT_FULL, filePath),
    exportPlaylists: (filePath, opts) =>
      ipcRenderer.invoke(IpcChannels.BACKUP_EXPORT_PLAYLISTS, filePath, opts),
    parse: (filePath) => ipcRenderer.invoke(IpcChannels.BACKUP_PARSE, filePath),
    restore: (filePath, options) =>
      ipcRenderer.invoke(IpcChannels.BACKUP_RESTORE, filePath, options),
    lxParse: (filePath) => ipcRenderer.invoke(IpcChannels.BACKUP_LX_PARSE, filePath),
    lxImport: (filePath) => ipcRenderer.invoke(IpcChannels.BACKUP_LX_IMPORT, filePath),
    pickSave: (defaultName) => ipcRenderer.invoke(IpcChannels.BACKUP_PICK_SAVE, defaultName),
    pickOpen: (filters) => ipcRenderer.invoke(IpcChannels.BACKUP_PICK_OPEN, filters)
  },
  updater: {
    getState: () => ipcRenderer.invoke(IpcChannels.UPDATER_GET_STATE),
    check: (opts) => ipcRenderer.invoke(IpcChannels.UPDATER_CHECK, opts),
    download: () => ipcRenderer.invoke(IpcChannels.UPDATER_DOWNLOAD),
    cancelDownload: () => ipcRenderer.invoke(IpcChannels.UPDATER_CANCEL_DOWNLOAD),
    install: () => ipcRenderer.invoke(IpcChannels.UPDATER_INSTALL),
    openUrl: (url) => ipcRenderer.invoke(IpcChannels.UPDATER_OPEN_URL, url),
    onEvent: (cb) => {
      const listener = (_e: Electron.IpcRendererEvent, evt: UpdaterEvent): void => cb(evt)
      ipcRenderer.on(IpcChannels.UPDATER_EVENT, listener)
      return () => {
        ipcRenderer.off(IpcChannels.UPDATER_EVENT, listener)
      }
    }
  },
  appStatus: {
    get: () => ipcRenderer.invoke(IpcChannels.APP_STATUS_GET),
    refresh: () => ipcRenderer.invoke(IpcChannels.APP_STATUS_REFRESH),
    dismiss: (noticeId) => ipcRenderer.invoke(IpcChannels.APP_STATUS_DISMISS, noticeId),
    openUrl: (url) => ipcRenderer.invoke(IpcChannels.APP_STATUS_OPEN_URL, url),
    onUpdated: (cb) => {
      const listener = (_e: Electron.IpcRendererEvent, evt: AppStatusUpdatedEvent): void => cb(evt)
      ipcRenderer.on(IpcChannels.APP_STATUS_UPDATED, listener)
      return () => {
        ipcRenderer.off(IpcChannels.APP_STATUS_UPDATED, listener)
      }
    }
  },
  lyricRules: {
    get: () => ipcRenderer.invoke(IpcChannels.LYRIC_RULES_GET),
    refresh: () => ipcRenderer.invoke(IpcChannels.LYRIC_RULES_REFRESH),
    compute: (op, rulesJson, text, dropCredits) =>
      ipcRenderer.invoke(IpcChannels.LYRIC_RULES_COMPUTE, op, rulesJson, text, dropCredits === true),
    onUpdated: (cb) => {
      const listener = (_e: Electron.IpcRendererEvent, snap: LyricRulesSnapshot): void => cb(snap)
      ipcRenderer.on(IpcChannels.LYRIC_RULES_UPDATED, listener)
      return () => {
        ipcRenderer.off(IpcChannels.LYRIC_RULES_UPDATED, listener)
      }
    }
  }
}

// 首屏主题防闪烁：同步读取 settings.json 的外观段，渲染层在 mount 前即可注入正确主题变量。
// 读不到（首次启动）时为 null，渲染层回退默认绿色主题。
function readInitialAppearance(): AppSettings['appearance'] | null {
  try {
    // 主进程返回的是应用数据目录 userData/data/（settings.json 在其中）
    const dataPath = ipcRenderer.sendSync(IpcChannels.APP_USERDATA_PATH) as string
    const raw = readFileSync(join(dataPath, 'settings.json'), 'utf-8')
    const appearance = (JSON.parse(raw) as Partial<AppSettings>).appearance
    return appearance
      ? { ...appearance, customThemes: recoverStoredCustomThemes(appearance.customThemes) }
      : null
  } catch {
    return null
  }
}
const initialAppearance = readInitialAppearance()

if (process.contextIsolated) {
  try {
    contextBridge.exposeInMainWorld('electron', electronAPI)
    contextBridge.exposeInMainWorld('api', api)
    contextBridge.exposeInMainWorld('__INITIAL_APPEARANCE__', initialAppearance)
  } catch (error) {
    console.error(error)
  }
} else {
  // @ts-ignore (define in dts)
  window.electron = electronAPI
  // @ts-ignore (define in dts)
  window.api = api
  // @ts-ignore (define in dts)
  window.__INITIAL_APPEARANCE__ = initialAppearance
}
