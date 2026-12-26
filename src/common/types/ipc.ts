/**
 * 类型安全的 IPC 契约
 *
 * - `IpcChannels`：通道名常量（按域分组，避免撞名）。
 * - `WindowApi`：preload 通过 contextBridge 暴露、渲染层消费的 `window.api` 形状。
 *   主进程按 `IpcChannels` 注册 handler，preload 逐一转发到 `ipcRenderer.invoke`。
 *
 * 各域方法随分阶段实施逐步补齐；Phase 0 先立骨架（app/settings 真实实现，search/player 占位）。
 */
import type { KgLyricCandidate, Lyric, MusicItem, MusicSource } from './music'
import type { CustomSourceSelection, CustomSourceState, CustomSourceValidation } from './customSource'
import type { MiuixTokens, MiuixTokensRequest } from './miuix'
import type { KunyinAccount, KunyinKeyResult, KunyinScan } from './kunyin'
import type {
  AlbumInfoResult,
  AlbumSearchResult,
  ArtistCapabilities,
  ArtistInfoResult,
  ArtistMvResult,
  ArtistSearchResult,
  AudioStreamOptions,
  AudioStreamResult,
  MediaInfoResult,
  MusicListResult,
  MvQuality,
  MvUrlResult,
  PlayListInfoResult,
  PlaylistSearchResult,
  SongSearchResult
} from './provider'
import type { AppSettings, AuthActivationResult, AuthState, CacheKind, CacheStats, CdkQueryResult, ProxyStatus } from './settings'
import type { AnimationPackJson } from './animation'
import type { ThemeFileConfig } from '../domain/themeFile'
import type {
  LocalPlaylist,
  PlaylistPage,
  PlaylistPageOptions,
  PlaylistTrackReplacementResult
} from './library'
import type { LocalCleanupPlanEntry } from '../domain/localLibrary'
import type { RecommendationSong } from './recommendation'
import type { RecentPlayHistoryPage } from './playHistory'
import type { AddDownloadInput, DownloadTask } from './download'
import type { EqualizerProfile, EqualizerProfileImportResult } from './equalizer'
import type { IrsProfileImportResult } from './irs'
import type {
  PluginActionResult,
  PluginRepoStatus,
  PluginStoreEvent,
  PluginStoreResult
} from './plugin'

export type ThemeMotionProfile = {
  themeId: string
  enabled: boolean
  /** Continuous user request; null follows the display refresh rate. */
  requestedFps: number | null
  /** Monitor refresh used by the native scheduler, when supplied by caller. */
  displayRefreshHz: number | null
  /** Effective native target after display-rate clamping. */
  targetFps: number | null
  frameIntervalMs: number
  blurPx: number
  opacity: number
  blobs: Array<{
    topPercent: number
    leftPercent: number
    sizePercent: number
    durationMs: number
    delayMs: number
  }>
}

/** Chromium GPU 合成状态；只暴露能力和健康度，不暴露驱动路径等敏感信息。 */
export type GpuRuntimeStatus = {
  accelerated: boolean | null
  healthy: 'unknown' | 'healthy' | 'degraded' | 'failed'
  features: Record<string, string>
  gpuProcessCrashes: number
  failureReason: string | null
  updatedAt: number
}

export const IpcChannels = {
  // 应用
  APP_VERSION: 'app:version',
  APP_PLATFORM: 'app:platform',
  /** 返回应用数据目录 userData/data/（settings.json 等所在处，见 main/core/paths.ts） */
  APP_USERDATA_PATH: 'app:userdata-path',
  GPU_STATUS: 'app:gpu-status',
  GPU_STATUS_CHANGED: 'app:gpu-status-changed',

  // 窗口控制（无边框主窗口）
  WINDOW_MINIMIZE: 'window:minimize',
  WINDOW_CLOSE: 'window:close',
  WINDOW_FULLSCREEN: 'window:fullscreen',
  WINDOW_FULLSCREEN_CHANGED: 'window:fullscreen-changed',
  WINDOW_SET_SIZE: 'window:setSize',
  WINDOW_MOVE_BY: 'window:moveBy',
  WINDOW_READY: 'window:ready', // 渲染 → 主：UI 首帧已绘制，可显示窗口

  // 设置
  SETTINGS_GET: 'settings:get',
  SETTINGS_SET: 'settings:set',
  SETTINGS_SET_SYNC: 'settings:set-sync',
  SETTINGS_CHANGED: 'settings:changed', // 主 → 渲染 事件
  SETTINGS_PROXY_STATUS: 'settings:proxyStatus', // 代理是否真正生效（探活结果）

  // 缓存管理
  CACHE_STATS: 'cache:stats',
  CACHE_CLEAR: 'cache:clear',

  // 搜索
  SEARCH_SONGS: 'search:songs',
  SEARCH_MATCH_TRACK: 'search:matchTrack',
  SEARCH_HOT: 'search:hot',
  SEARCH_TIP: 'search:tip',

  // 播放 / 歌词
  PLAYER_RESOLVE_URL: 'player:resolveUrl',
  PLAYER_STREAM: 'player:stream',
  PLAYER_NATIVE_REMOTE_FALLBACK: 'player:nativeRemoteFallback',
  PLAYER_NATIVE_REMOTE_LOOKAHEAD: 'player:nativeRemoteLookahead',
  PLAYER_LYRIC: 'player:lyric',
  PLAYER_URL_INVALIDATE: 'player:urlInvalidate',

  // 播放行为与本地推荐候选
  PLAYLOG_RECORD: 'playlog:record',
  PLAYLOG_RECENT: 'playlog:recent',
  PLAYLOG_CLEAR: 'playlog:clear',
  RECOMMENDATION_SONGS: 'recommendation:songs',
  RECOMMENDATION_DAILY: 'recommendation:daily',

  // 卡密激活
  AUTH_GET: 'auth:get',
  AUTH_QUERY: 'auth:query',
  AUTH_VALIDATE: 'auth:validate',
  AUTH_CLEAR: 'auth:clear',
  KUNYIN_ACCOUNT_GET: 'kunyin:account:get',
  KUNYIN_ACCOUNT_REFRESH: 'kunyin:account:refresh',
  KUNYIN_ACCOUNT_LOGOUT: 'kunyin:account:logout',
  KUNYIN_SCAN_START: 'kunyin:scan:start',
  KUNYIN_SCAN_POLL: 'kunyin:scan:poll',
  KUNYIN_SCAN_CANCEL: 'kunyin:scan:cancel',
  KUNYIN_KEY_USE: 'kunyin:key:use',
  KUNYIN_KEY_MANAGE: 'kunyin:key:manage',

  // 本地曲库（歌单 / 收藏 / 试听）
  LIBRARY_PLAYLISTS: 'library:playlists',
  LIBRARY_PLAYLIST_SONGS: 'library:playlistSongs',
  LIBRARY_PLAYLIST_PAGE: 'library:playlistPage',
  LIBRARY_CREATE_PLAYLIST: 'library:createPlaylist',
  LIBRARY_DELETE_PLAYLIST: 'library:deletePlaylist',
  LIBRARY_RENAME_PLAYLIST: 'library:renamePlaylist',
  LIBRARY_ADD_TO_PLAYLIST: 'library:addToPlaylist',
  LIBRARY_ADD_TO_PLAYLIST_BATCH: 'library:addToPlaylistBatch',
  LIBRARY_REMOVE_FROM_PLAYLIST: 'library:removeFromPlaylist',
  LIBRARY_REPLACE_PLAYLIST_TRACK: 'library:replacePlaylistTrack',
  LIBRARY_MOVE_SONG: 'library:moveSong',
  LIBRARY_MOVE_PLAYLIST: 'library:movePlaylist',
  LIBRARY_IS_FAVORITE: 'library:isFavorite',
  LIBRARY_FAVORITE_KEYS: 'library:favoriteKeys',
  LIBRARY_TOGGLE_FAVORITE: 'library:toggleFavorite',
  LIBRARY_ADD_TO_TRIAL: 'library:addToTrial',
  LIBRARY_TRIAL_SONGS: 'library:trialSongs',
  LIBRARY_SORT_SONGS: 'library:sortSongs',
  LIBRARY_REPLACE_SONGS: 'library:replaceSongs',
  LIBRARY_ADD_LOCAL_SONGS: 'library:addLocalSongs',
  LIBRARY_SCAN_LOCAL_DIRECTORY: 'library:scanLocalDirectory',
  LIBRARY_ENRICH_LOCAL: 'library:enrichLocal',
  LIBRARY_CANCEL_SCAN: 'library:cancelScan',
  LIBRARY_SCAN_PROGRESS: 'library:scanProgress',
  LIBRARY_GET_REDIRECT: 'library:getRedirect',
  LIBRARY_SET_REDIRECT: 'library:setRedirect',
  LIBRARY_CLEAR_REDIRECT: 'library:clearRedirect',
  LIBRARY_CHANGED: 'library:changed', // 主 → 渲染 事件
  LIBRARY_LOCAL_CLEANUP_PLAN: 'library:localCleanupPlan',
  LIBRARY_LOCAL_CLEANUP_APPLY: 'library:localCleanupApply',
  LIBRARY_LOCAL_CLEANUP_UNDO: 'library:localCleanupUndo',
  LIBRARY_LOCAL_HEALTH: 'library:localHealth',

  // 歌词/封面重定向查询（对话框用）
  REDIRECT_LOOKUP: 'redirect:lookup',
  REDIRECT_KG_SEARCH: 'redirect:kgSearch',

  // 发现（走 Provider：歌单/专辑/歌手 详情 + 搜索）
  DISCOVER_PLAYLIST_INFO: 'discover:playlistInfo',
  DISCOVER_PLAYLIST_SONGS: 'discover:playlistSongs',
  DISCOVER_ALBUM_INFO: 'discover:albumInfo',
  DISCOVER_ALBUM_SONGS: 'discover:albumSongs',
  DISCOVER_ARTIST_INFO: 'discover:artistInfo',
  DISCOVER_ARTIST_SONGS: 'discover:artistSongs',
  DISCOVER_ARTIST_ALBUMS: 'discover:artistAlbums',
  DISCOVER_ARTIST_MVS: 'discover:artistMvs',
  DISCOVER_ARTIST_CAPS: 'discover:artistCaps',
  DISCOVER_ARTIST_MV_ITEM: 'discover:artistMvItem',
  DISCOVER_SEARCH_ALBUM: 'discover:searchAlbum',
  DISCOVER_SEARCH_ARTIST: 'discover:searchArtist',
  DISCOVER_SEARCH_PLAYLIST: 'discover:searchPlaylist',
  DISCOVER_USER_PLAYLISTS: 'discover:userPlaylists',
  DISCOVER_MV_QUALITIES: 'discover:mvQualities',
  DISCOVER_MV_URL: 'discover:mvUrl',

  // 系统媒体控制（主 → 渲染 命令：全局媒体键/托盘触发）
  MEDIA_COMMAND: 'media:command',
  /** 渲染 → 主：推送播放状态（用于更新任务栏缩略图工具栏的播放/暂停按钮） */
  MEDIA_SET_STATE: 'media:setState',
  MEDIA_SET_VOLUME: 'media:setVolume',
  NATIVE_AUDIO_SNAPSHOT: 'native-audio:snapshot',
  NATIVE_AUDIO_SEEK: 'native-audio:seek',

  // 原生播放器会话调度 (M45)
  NATIVE_PLAYER_LOAD: 'nativePlayer:load',
  NATIVE_PLAYER_PLAY: 'nativePlayer:play',
  NATIVE_PLAYER_REPLAY: 'nativePlayer:replay',
  NATIVE_PLAYER_PAUSE: 'nativePlayer:pause',
  NATIVE_PLAYER_STOP: 'nativePlayer:stop',
  NATIVE_PLAYER_SEEK: 'nativePlayer:seek',
  NATIVE_PLAYER_VOLUME: 'nativePlayer:volume',
  NATIVE_PLAYER_CONFIGURE_DSP: 'nativePlayer:configureDsp',
  NATIVE_PLAYER_GET_DEVICES: 'nativePlayer:getDevices',
  NATIVE_PLAYER_SWITCH_DEVICE: 'nativePlayer:switchDevice',
  NATIVE_PLAYER_SNAPSHOT: 'nativePlayer:snapshot',
  NATIVE_PLAYER_QUEUE_NEXT: 'nativePlayer:queueNext',
  NATIVE_PLAYER_SET_MIX_OPTIONS: 'nativePlayer:setMixOptions',
  NATIVE_PLAYER_CANCEL_TRANSITION: 'nativePlayer:cancelTransition',
  NATIVE_PLAYER_TRANSITION_LOG: 'nativePlayer:transitionLog',

  // 桌面歌词悬浮窗
  DESKTOP_LYRIC_TOGGLE: 'desktopLyric:toggle', // 渲染 → 主：开/关窗口
  DESKTOP_LYRIC_PUSH: 'desktopLyric:push', // 主窗口 → 主：推送歌词/进度/播放态
  DESKTOP_LYRIC_STATE: 'desktopLyric:state', // 主 → 歌词窗口：转发状态
  DESKTOP_LYRIC_VISIBILITY: 'desktopLyric:visibility',
  DESKTOP_LYRIC_PREVIEW_OPACITY: 'desktopLyric:previewOpacity',
  DESKTOP_LYRIC_SET_LOCK: 'desktopLyric:setLock', // 歌词窗口 → 主：锁定（点击穿透）
  DESKTOP_LYRIC_RESIZE: 'desktopLyric:resize',
  DESKTOP_LYRIC_COMMAND: 'desktopLyric:command', // 歌词窗口 → 主 → 主窗口：控制播放

  // 迷你播放器悬浮窗
  MINI_PLAYER_TOGGLE: 'miniPlayer:toggle', // 主窗口 → 主：开/关窗口
  MINI_PLAYER_PUSH: 'miniPlayer:push', // 主窗口 → 主：推送播放状态
  MINI_PLAYER_STATE: 'miniPlayer:state', // 主 → 迷你窗口：转发状态
  MINI_PLAYER_VISIBILITY: 'miniPlayer:visibility',
  MINI_PLAYER_COMMAND: 'miniPlayer:command', // 迷你窗口 → 主 → 主窗口：控制播放
  MINI_PLAYER_PREVIEW_OPACITY: 'miniPlayer:previewOpacity',
  MINI_PLAYER_RESET_POSITION: 'miniPlayer:resetPosition',
  MINI_PLAYER_GET_STATE: 'miniPlayer:getState', // 迷你窗口 → 主：加载时拉取最新快照

  // 下载
  DOWNLOAD_ADD: 'download:add',
  DOWNLOAD_LIST: 'download:list',
  DOWNLOAD_PAUSE: 'download:pause',
  DOWNLOAD_RESUME: 'download:resume',
  DOWNLOAD_RETRY: 'download:retry',
  DOWNLOAD_REMOVE: 'download:remove',
  DOWNLOAD_CLEAR_COMPLETED: 'download:clearCompleted',
  DOWNLOAD_CHANGED: 'download:changed', // 主 → 渲染 事件

  // 系统对话框 / Shell（下载路径选择、打开目录等）
  DIALOG_SELECT_DIRECTORY: 'dialog:selectDirectory',
  DIALOG_SELECT_OPEN_FILE: 'dialog:selectOpenFile',
  DIALOG_SELECT_SAVE_FILE: 'dialog:selectSaveFile',
  EQ_IMPORT_FILE: 'equalizer:importFile',
  EQ_EXPORT_FILE: 'equalizer:exportFile',
  ANIMATION_IMPORT_FILE: 'animation:importFile',
  ANIMATION_EXPORT_FILE: 'animation:exportFile',

  // ---- 主题导入导出 ----
  THEME_IMPORT_FILE: 'theme:importFile',
  THEME_EXPORT_FILE: 'theme:exportFile',
  THEME_MOTION_PROFILE: 'theme:motionProfile',
  THEME_MIUIX_TOKENS: 'theme:miuixTokens',
  IRS_IMPORT_FILE: 'irs:importFile',
  SHELL_OPEN_PATH: 'shell:openPath',

  // 平台登录 / 账号
  ACCOUNT_LIST: 'account:list', // 各平台登录态
  ACCOUNT_LOGOUT: 'account:logout',
  ACCOUNT_KG_SAVE: 'account:kgSave', // 酷狗手动填凭据
  ACCOUNT_WY_QR_CREATE: 'account:wyQrCreate', // wy 扫码：申请二维码
  ACCOUNT_WY_QR_POLL: 'account:wyQrPoll', // wy 扫码：轮询状态
  ACCOUNT_QQ_QR_START: 'account:qqQrStart', // qq 扫码：申请二维码并起 WS 监听
  ACCOUNT_QQ_QR_STOP: 'account:qqQrStop', // qq 扫码：停止监听
  ACCOUNT_QQ_QR_EVENT: 'account:qqQrEvent', // 主 → 渲染：qq 扫码状态事件
  ACCOUNT_CHANGED: 'account:changed', // 主 → 渲染 事件（登录态变更）

  // LX 同步
  SYNC_STATUS: 'sync:status', // 当前状态快照
  SYNC_CONNECT: 'sync:connect',
  SYNC_DISCONNECT: 'sync:disconnect',
  SYNC_RESET: 'sync:reset', // 清会话（重新 CDK 激活）
  SYNC_STATUS_CHANGED: 'sync:statusChanged', // 主 → 渲染 事件

  // 备份 / 导入
  BACKUP_EXPORT_FULL: 'backup:exportFull',
  BACKUP_EXPORT_PLAYLISTS: 'backup:exportPlaylists',
  BACKUP_PARSE: 'backup:parse',
  BACKUP_RESTORE: 'backup:restore',
  BACKUP_LX_PARSE: 'backup:lxParse',
  BACKUP_LX_IMPORT: 'backup:lxImport',
  BACKUP_PICK_SAVE: 'backup:pickSave', // 选保存路径（返回路径或 null）
  BACKUP_PICK_OPEN: 'backup:pickOpen', // 选打开文件（返回路径或 null）

  // 桌面版更新（GitHub Releases）
  UPDATER_GET_STATE: 'updater:getState',
  UPDATER_CHECK: 'updater:check',
  UPDATER_DOWNLOAD: 'updater:download',
  UPDATER_CANCEL_DOWNLOAD: 'updater:cancelDownload',
  UPDATER_INSTALL: 'updater:install',
  UPDATER_OPEN_URL: 'updater:openUrl',
  UPDATER_EVENT: 'updater:event', // 主 → 渲染 事件

  // 应用公告 / 停用状态 / 节日免费模式（/app/getAppStatus，对齐上游 v1.1.3+）
  APP_STATUS_GET: 'appStatus:get',
  APP_STATUS_REFRESH: 'appStatus:refresh',
  APP_STATUS_DISMISS: 'appStatus:dismiss',
  APP_STATUS_OPEN_URL: 'appStatus:openUrl',
  APP_STATUS_UPDATED: 'appStatus:updated', // 主 → 渲染 事件

  // 歌词净化规则（/app/lyricRules，对齐上游 v1.1.3+）
  LYRIC_RULES_GET: 'lyricRules:get',
  LYRIC_RULES_REFRESH: 'lyricRules:refresh',
  LYRIC_RULES_UPDATED: 'lyricRules:updated', // 主 → 全部渲染窗口 事件
  LYRIC_RULES_COMPUTE: 'lyricRules:compute', // 渲染 → 主：交给 Rust 执行行清洗（stripMeta/cleanAnnotation/stripPlaceholders）

  // 插件商店
  PLUGIN_STORE_LIST: 'pluginStore:list',
  /** 选择/拖入本地 zip 插件包并解析暂存 */
  PLUGIN_STORE_STAGE_LOCAL: 'pluginStore:stageLocal',
  PLUGIN_STORE_PICK_LOCAL: 'pluginStore:pickLocal',
  PLUGIN_STORE_INSTALL: 'pluginStore:install',
  PLUGIN_STORE_UNINSTALL: 'pluginStore:uninstall',
  PLUGIN_STORE_SET_ENABLED: 'pluginStore:setEnabled',
  PLUGIN_STORE_CHANGED: 'pluginStore:changed', // 主 → 渲染 事件
  // 自定义插件源（地址由用户运行时输入）
  PLUGIN_REPO_LIST: 'pluginRepo:list',
  PLUGIN_REPO_ADD: 'pluginRepo:add',
  PLUGIN_REPO_REMOVE: 'pluginRepo:remove',
  PLUGIN_REPO_SET_ENABLED: 'pluginRepo:setEnabled',
  CUSTOM_SOURCES_LIST: 'customSources:list',
  CUSTOM_SOURCES_PICK_IMPORT: 'customSources:pickImport',
  CUSTOM_SOURCES_IMPORT_URL: 'customSources:importUrl',
  CUSTOM_SOURCES_ADD_HTTP: 'customSources:addHttp',
  CUSTOM_SOURCES_SET_ACTIVE: 'customSources:setActive',
  CUSTOM_SOURCES_SET_ENABLED: 'customSources:setEnabled',
  CUSTOM_SOURCES_REMOVE: 'customSources:remove',
  CUSTOM_SOURCES_VALIDATE: 'customSources:validate',
  CUSTOM_SOURCES_CHANGED: 'customSources:changed'
} as const

export type IpcChannel = (typeof IpcChannels)[keyof typeof IpcChannels]

/** 递归可选，用于 settings.set 的局部更新 */
export type DeepPartial<T> = T extends object ? { [K in keyof T]?: DeepPartial<T[K]> } : T

/** 取消订阅 */
export type Unsubscribe = () => void

export type LibraryScanPhase =
  'collecting' | 'scanning' | 'enriching' | 'committing' | 'done' | 'cancelled' | 'error'

export type LibraryTaskKind = 'scan' | 'enrich'

export interface LibraryScanProgress {
  taskId: string
  taskKind?: LibraryTaskKind
  phase: LibraryScanPhase
  done: number
  total: number
  added: number
  skipped: number
  currentPath?: string
  error?: string
}

export interface LibraryScanStart {
  taskId: string
}

/** 播放会话结束时写入本地推荐行为表的载荷。 */
export interface PlayEventPayload {
  item: MusicItem
  playedAt: number
  durationMs: number
  playedMs: number
  ended: boolean
}

/** 系统媒体命令（全局媒体键 / 托盘 → 渲染层播放器） */
export type MediaCommand =
  | 'playpause'
  | 'next'
  | 'prev'
  | 'favorite'
  | 'playmode'
  | 'volumedown'
  | 'volumeup'
  | 'volume'
  | 'seek'
  | 'togglemute'

/** 歌单内排序字段（LX 排序歌曲） */
export type PlaylistSortField = 'title' | 'artist' | 'album' | 'duration' | 'source'
/** 歌单内排序方向；random 为随机打乱 */
export type PlaylistSortOrder = 'asc' | 'desc' | 'random'

export interface OverlayCoverColors {
  primary: string
  glow: string
}

export type DesktopLyricOpacityTarget = 'background' | 'text'

/** 桌面歌词状态（主窗口 → 歌词窗口，经主进程转发） */
export interface DesktopLyricState {
  /** 是否有歌词（无则显示占位/隐藏） */
  hasLyric: boolean
  /** 主歌词（增强 LRC 或行级 LRC），歌词窗自行用 kit 解析 */
  lyric: string
  /** 带有逐字结束时间和注解的原始 TTML */
  ttml?: string
  translate: string
  roman: string
  /** 当前播放时间（毫秒） */
  currentTime: number
  playing: boolean
  /** Web Audio AnalyserNode 采样的实时频谱，值域 0..1 */
  spectrum: number[]
  /** 当前曲目标题（无歌词时展示） */
  title: string
  /** 供歌词净化识别首行「歌名 - 歌手」元信息 */
  musicName?: string
  musicSinger?: string[]
  /** 当前曲目封面地址，用于 combined 覆盖层。 */
  cover?: string
  coverColors?: OverlayCoverColors
  windowVisible?: boolean
  /** 当前曲目总时长（毫秒）。 */
  duration?: number
  /** 当前曲目是否已收藏。 */
  liked?: boolean
  /** 当前曲目对象，供收藏操作复用现有 library IPC。 */
  item?: MusicItem | null
  /** 当前播放模式（合并迷你播放器条展示与切换用）。 */
  playMode?: MiniPlayerPlayMode
  /** 逻辑音量 0..1 */
  volume?: number
  /** 是否静音 */
  muted?: boolean
}

/** 迷你播放器状态（主窗口 → 迷你窗口，经主进程转发） */
export interface MiniPlayerState {
  hasTrack: boolean
  /** 用于迷你窗复用同一收藏 IPC，不创建第二套喜欢状态。 */
  item: MusicItem | null
  liked: boolean
  title: string
  artist: string
  cover: string
  coverColors?: OverlayCoverColors
  /** 当前播放时间（毫秒） */
  currentTime: number
  /** 曲目总时长（毫秒） */
  duration: number
  playing: boolean
  /** 当前生效的播放模式（可选：旧版主窗口不推送时按 listLoop 处理） */
  playMode?: MiniPlayerPlayMode
  /** 逻辑音量 0..1 */
  volume?: number
  /** 是否静音 */
  muted?: boolean
  /** 当前一行歌词（无歌词时为空串） */
  lyricLine?: string
}

/** 播放模式快照（迷你播放器与桌面歌词合并条展示/切换播放模式用） */
export type MiniPlayerPlayMode = 'order' | 'listLoop' | 'singleLoop' | 'random' | 'heartbeat'
/** 迷你播放器控制命令（迷你窗口回投主窗口播放器） */
export type MiniPlayerCommand =
  | 'playpause'
  | 'next'
  | 'prev'
  | 'favorite'
  | 'playmode'
  | 'volumedown'
  | 'volumeup'
  | 'volume'
  | 'seek'
  | 'togglemute'
  | 'openmain'

/** LX 同步状态（主 → 渲染） */
export type SyncStatusValue = 'idle' | 'connecting' | 'syncing' | 'connected' | 'failed'
export interface SyncStatusSnapshot {
  status: SyncStatusValue
  error: string | null
  serverName: string
}

/** 备份文件摘要 */
export interface BackupSummary {
  version: number
  type: string
  createdAt: number
  hasSettings: boolean
  favoritesCount: number
  playlistsCount: number
  trialCount: number
}
export interface BackupRestoreOptions {
  restoreSettings: boolean
  restorePlaylists: boolean
}
export interface BackupRestoreResult {
  favoritesAdded: number
  favoritesSkipped: number
  playlistsCreated: number
  songsAdded: number
  songsSkipped: number
  settingsRestored: boolean
  settingsError?: 'write-failed'
}
export interface LxImportSummary {
  playlistsCount: number
  songsCount: number
  detail: string
}
export interface LxImportResult {
  favoritesAdded: number
  trialAdded: number
  playlistsCreated: number
  songsAdded: number
  songsSkipped: number
}

/** 桌面版更新状态（GitHub Releases 更新器） */
export type UpdaterStatus =
  | 'idle'
  | 'checking'
  | 'available'
  | 'not-available'
  | 'downloading'
  | 'downloaded'
  | 'error'

/** 已发现的正式版更新（大小与 SHA-256 来自发布资产，下载后必须核对一致） */
export interface UpdaterInfo {
  version: string
  logs: string
  releaseUrl: string
  downUrl: string
  fileName: string
  size: number
  sha256: string
}

/** 更新器完整快照（UPDATER_GET_STATE 与事件共用的字段口径） */
export interface UpdaterState {
  status: UpdaterStatus
  info: UpdaterInfo | null
  percent: number
  downloadedBytes: number
  totalBytes: number
  filePath: string
  error: string
}

/** 更新事件（主 → 渲染） */
export type UpdaterEvent =
  | { type: 'checking'; silent?: boolean }
  | { type: 'available'; info: UpdaterInfo; silent?: boolean }
  | { type: 'not-available'; silent?: boolean }
  | { type: 'progress'; percent: number; downloadedBytes: number; totalBytes: number }
  | { type: 'downloaded'; info: UpdaterInfo; filePath: string }
  | { type: 'cancelled'; info: UpdaterInfo | null }
  | { type: 'error'; message: string; silent?: boolean }

/** 应用公告（/app/getAppStatus 的 data.notice；content 支持简单 Markdown） */
export interface AppStatusNotice {
  content: string
  uri: string
  buttonText: string
}

/** 节日限时免费模式（/app/getAppStatus 的 data.free_mode；active 为真时生效） */
export interface AppFreeMode {
  active: boolean
  title: string
  description: string
  startAt: string
  endAt: string
}

/** 应用运行状态（公告 / 停用 / 免费模式） */
export interface AppStatus {
  banned: boolean
  banMessage: string
  notice: AppStatusNotice | null
  noticeId: string
  freeMode: AppFreeMode
  fetchedAt: number
}

export interface AppStatusSnapshot {
  status: AppStatus
  dismissedNoticeId: string
}

export interface AppStatusUpdatedEvent extends AppStatusSnapshot {
  autoShow: boolean
  silent: boolean
}

/** /app/lyricRules 规则文档（data）：clean / creator / text 三段；结构校验在 Rust 与解析层完成 */
export interface LyricRulesDocument {
  clean: Record<string, unknown>
  creator: Record<string, unknown>
  text: Record<string, unknown>
}

/** 歌词净化规则快照（主进程缓存 + 广播共用） */
export interface LyricRulesSnapshot {
  hash: string
  version: number
  updatedAt: number
  rules: LyricRulesDocument | null
}

/** 渲染层向 Rust 请求的歌词清洗操作（与 N-API lyricRulesStripMeta/CleanAnnotation/StripPlaceholders 对应） */
export type LyricRulesComputeOp = 'stripMeta' | 'cleanAnnotation' | 'stripPlaceholders'

/** 支持登录的平台 key */
export type AccountProvider = 'qq' | 'wy' | 'kg'

/** 单个平台的登录态 */
export interface AccountStatus {
  provider: AccountProvider
  displayName: string
  /** 是否已登录（本地有凭据） */
  loggedIn: boolean
  /** 登录用户昵称（拿到用户信息时） */
  nickname?: string
  avatar?: string
}

/** 酷狗手动填写的凭据（对应 KgCredentials） */
export interface KgManualCreds {
  userid: string
  token: string
  mid?: string
  dfid?: string
}

/** wy 扫码二维码信息 */
export interface WyQRCode {
  unikey: string
  /** 二维码内容（渲染层用 qrcode 生成图） */
  url: string
}

/** wy 扫码轮询结果 */
export interface WyQRPoll {
  status: 'waiting' | 'scanned' | 'success' | 'expired' | 'error'
}

/** qq 扫码二维码信息 */
export interface QQQRCodeInfo {
  /** 二维码图片 data URL（直接给 <img>） */
  image: string
  qrcodeId: string
}

/** qq 扫码事件（主 → 渲染） */
export interface QQQRStatusEvent {
  qrcodeId: string
  status: 'waiting' | 'scanned' | 'confirmed' | 'timeout' | 'refused' | 'error'
  message: string
}

/**
 * `window.api` 的类型。渲染层通过它调用主进程能力，不直接触网。
 */
export interface NativeAudioSnapshot {
  status: 'idle' | 'paused' | 'playing' | 'ended'
  positionMs: number
  durationMs: number | null
  format: { sampleRate: number; channels: number }
  deviceName: string | null
  queuedFrames: number
  droppedFrames: number
  /** Which armed gapless successor is currently audible (queue index), if any. */
  audibleTrackId?: number | null
  /** True while a successor is armed for gapless hand-off at EOF. */
  nextArmed?: boolean
  /** Active gapless/AutoMix transition progress, or null when none is running. */
  transition?: {
    strategy: string
    progress: number
    state: string
    fromTrack: number
    toTrack: number
  } | null
  /** Peak sample level (dBFS) reported by the sink limiter. */
  limitedPeakDb?: number
  /** Number of gapless/AutoMix transitions completed on this sink. */
  transitionsCompleted?: number
  /** Number of gapless/AutoMix transitions cancelled on this sink. */
  transitionsCancelled?: number
  remote?: {
    sessionId: string
    status: 'idle' | 'buffering' | 'playing' | 'paused' | 'ended' | 'error'
    output: 'hardware' | 'virtual'
    firstPcm: boolean
    error?: string
  }
}

export interface NativePlayerDeviceInfo {
  name: string
  isDefault: boolean
  sampleRate: number
  channels: number
}

export interface NativePlayerLoadOptions {
  filePath?: string
  cacheId?: string
  containerHint?: string
  mimeHint?: string
  forceVirtual?: boolean
  dspConfig?: unknown
}

export interface NativePlayerLoadResult {
  ok: boolean
  sinkId?: string
  snapshot?: unknown
  error?: string
}

export interface WindowApi {
  app: {
    getVersion(): Promise<string>
    getPlatform(): Promise<NodeJS.Platform>
    gpuStatus(): Promise<GpuRuntimeStatus>
    onGpuStatus(cb: (status: GpuRuntimeStatus) => void): Unsubscribe
  }

  /** 主窗口控制（无边框窗口的最小化/关闭/全屏） */
  window: {
    minimize(): Promise<void>
    close(): Promise<void>
    /** 不传值时只查询当前状态；传值时切换全屏并返回新状态 */
    fullscreen(enabled?: boolean): Promise<boolean>
    /** 原生全屏状态变化（含 Esc 退出） */
    onFullscreenChange(cb: (fullscreen: boolean) => void): Unsubscribe
    /** 按无级尺寸调整主窗口（设置页窗口尺寸滑杆） */
    setSize(width: number, height: number): Promise<void>
    /** 移动无边框窗口（播放器页拖拽空白区域） */
    moveBy(deltaX: number, deltaY: number): void
    /** 通知主进程 UI 首帧已绘制完成，可以显示窗口（防启动闪裸背景图） */
    ready(): void
  }

  settings: {
    get(): Promise<AppSettings>
    /** 局部更新，返回合并后的完整设置 */
    set(patch: DeepPartial<AppSettings>): Promise<AppSettings>
    /** 退出前同步落盘；仅供低频最终快照使用，禁止放在高频 UI 事件中 */
    setSync(patch: DeepPartial<AppSettings>): AppSettings
    /** 订阅设置变更（由主进程广播），返回取消订阅函数 */
    onChange(cb: (settings: AppSettings) => void): Unsubscribe
    /** 代理实际生效状态（配了但端口不可达时 active=false，附回落原因） */
    proxyStatus(): Promise<ProxyStatus>
  }

  cache: {
    /** 各类缓存用量 */
    stats(): Promise<CacheStats>
    /** 清理指定缓存，返回清理后的最新用量 */
    clear(kind: CacheKind): Promise<CacheStats>
  }

  search: {
    songs(
      source: MusicSource,
      keyword: string,
      page?: number,
      size?: number
    ): Promise<SongSearchResult>
    /** 在指定音源查找同一录音。未匹配返回 null，搜索失败时拒绝。 */
    matchTrack(source: MusicSource, item: MusicItem): Promise<MusicItem | null>
    hot(source: MusicSource): Promise<string[]>
    tip(source: MusicSource, keyword: string): Promise<string[]>
  }

  player: {
    /** 解析播放地址（走自建后端，可能返回 ekey 表示加密流） */
    resolveUrl(item: MusicItem, qualityId: string): Promise<MediaInfoResult>
    /** 解析并注册到本地音频代理，返回可直接喂 <audio> 的 127.0.0.1 URL */
    stream(item: MusicItem, qualityId: string, options?: AudioStreamOptions): Promise<AudioStreamResult>
    nativeRemoteFallback(sessionId: string): Promise<string | null>
    nativeRemoteLookahead?(sessionId: string, item: MusicItem | null, qualityId: string): Promise<void>
    lyric(item: MusicItem): Promise<Lyric>
    /** 播放失败时上报，使该曲该音质的 URL 缓存失效（下次重新解析） */
    invalidateUrl(item: MusicItem, qualityId: string): Promise<void>
  }

  /** 卡密激活（authst） */
  playlog: {
    /** 异步落库，不应阻塞播放器切歌。 */
    record(event: PlayEventPayload): Promise<void>
    recent(beforeId?: number, limit?: number): Promise<RecentPlayHistoryPage>
    clear(): Promise<void>
  }

  recommendation: {
    songs(limit?: number): Promise<RecommendationSong[]>
    daily(force?: boolean): Promise<{
      generatedAt: number
      entries: import('./recommendation').DailyRecommendationEntry[]
    }>
  }

  auth: {
    /** 当前激活状态 */
    get(): Promise<AuthState>
    query(): Promise<CdkQueryResult>
    /** 提交卡密校验并保存，返回最新状态 */
    validate(authst: string): Promise<AuthActivationResult>
    /** 清除卡密 */
    clear(): Promise<AuthState>
  }

  kunyin: {
    get(): Promise<KunyinAccount | null>
    refresh(): Promise<KunyinAccount>
    logout(): Promise<void>
    startScan(): Promise<{ id: string; image: string }>
    pollScan(id: string): Promise<KunyinScan>
    cancelScan(id?: string): Promise<void>
    useKey(key: string): Promise<AuthActivationResult>
    manageKey(action: 'bind' | 'migrate' | 'groupCode', key: string): Promise<KunyinKeyResult>
  }

  /** 本地曲库：歌单 / 收藏 / 试听列表 */
  library: {
    playlists(): Promise<LocalPlaylist[]>
    favoriteKeys?(): Promise<string[]>
    playlistSongs(playlistId: number, limit?: number, offset?: number): Promise<MusicItem[]>
    playlistPage?(playlistId: number, options: PlaylistPageOptions): Promise<PlaylistPage>
    createPlaylist(
      name: string,
      opts?: { remoteSource?: string; remoteId?: string; autoRefresh?: boolean }
    ): Promise<number>
    deletePlaylist(playlistId: number): Promise<void>
    renamePlaylist(playlistId: number, newName: string): Promise<void>
    addToPlaylist(playlistId: number, item: MusicItem): Promise<void>
    addToPlaylistBatch(playlistId: number, items: MusicItem[]): Promise<{ added: number; skipped: number }>
    removeFromPlaylist(playlistId: number, item: MusicItem): Promise<void>
    replacePlaylistTrack(
      playlistId: number,
      item: MusicItem,
      replacement: MusicItem
    ): Promise<PlaylistTrackReplacementResult>
    moveSong(playlistId: number, item: MusicItem, newPosition: number): Promise<void>
    /** 重排自建歌单顺序（左栏拖拽）；targetIndex 为在自建歌单序列中的目标位置 */
    movePlaylist(playlistId: number, targetIndex: number): Promise<void>
    isFavorite(item: MusicItem): Promise<boolean>
    /** 切换收藏，返回切换后是否已收藏 */
    toggleFavorite(item: MusicItem): Promise<boolean>
    /** 按列表插入位置设置加入试听列表，已有曲目保持原位 */
    addToTrial(item: MusicItem): Promise<void>
    trialSongs(): Promise<MusicItem[]>
    /** 歌单内歌曲整体排序（LX 排序歌曲），按字段与方向重写 position */
    sortSongs(playlistId: number, field: PlaylistSortField, order: PlaylistSortOrder): Promise<void>
    /** 整体替换歌单曲目（远端歌单「更新」），按传入顺序写 position */
    replaceSongs(playlistId: number, items: MusicItem[]): Promise<void>
    /** 弹文件选择框导入本地歌曲到歌单；返回 null 表示取消 */
    addLocalSongs(playlistId: number): Promise<{ added: number; skipped: number } | null>
    /** 选择目录并启动可取消的增量扫描；返回 null 表示取消选择 */
    scanLocalDirectory(playlistId: number): Promise<LibraryScanStart | null>
    /** 对歌单内带嵌入标签的本地歌曲补全封面、歌词和专辑信息；任务可取消 */
    enrichLocalSongs(playlistId: number): Promise<LibraryScanStart | null>
    /** 请求取消扫描任务；返回是否找到活动任务 */
    cancelScan(taskId: string): Promise<boolean>
    /** 订阅扫描任务进度 */
    onScanProgress(cb: (progress: LibraryScanProgress) => void): Unsubscribe
    /** 查询歌曲的歌词/封面重定向目标（无则 null） */
    getRedirect(item: MusicItem): Promise<MusicItem | null>
    /** 设置歌词/封面重定向：item 的歌词与封面改用 target 的 */
    setRedirect(item: MusicItem, target: MusicItem): Promise<void>
    clearRedirect(item: MusicItem): Promise<void>
    localCleanupPlan(playlistId: number): Promise<LocalCleanupPlanEntry[]>
    localCleanupApply(
      playlistId: number,
      entries: LocalCleanupPlanEntry[]
    ): Promise<{
      operationId: string
      moved: number
      skipped: number
      failed: string[]
    }>
    localCleanupUndo(operationId: string): Promise<{ moved: number; failed: string[] }>
    localHealth(playlistId: number): Promise<{
      duplicateGroups: Array<{ hash: string; paths: string[]; bytes: number }>
      probeFailures: string[]
    }>
    /** 订阅曲库变更（主进程广播），返回取消订阅 */
    onChange(cb: () => void): Unsubscribe
  }

  /** 歌词/封面重定向的查询（RedirectDialog 用，对应安卓 SongRedirectDialog 的 lookup/kgLyricSearch） */
  redirect: {
    /** 按 id/mid 查单曲（qq 支持 key='mid'，wy/kw 仅 'id'）；查不到返回 null */
    lookup(source: 'qq' | 'wy' | 'kw', key: 'id' | 'mid', value: string): Promise<MusicItem | null>
    /** 酷狗歌词候选搜索（关键词 + 源歌曲时长 ms），带内容类型徽标 */
    kgSearch(keyword: string, durationMs: number): Promise<KgLyricCandidate[]>
  }

  /** 发现：走 Provider 的歌单/专辑/歌手 详情与搜索 */
  discover: {
    playlistInfo(source: MusicSource, input: string): Promise<PlayListInfoResult | null>
    playlistSongs(
      source: MusicSource,
      id: string,
      page?: number,
      size?: number
    ): Promise<MusicListResult>
    albumInfo(source: MusicSource, id: string): Promise<AlbumInfoResult | null>
    albumSongs(
      source: MusicSource,
      id: string,
      page?: number,
      size?: number
    ): Promise<MusicListResult>
    artistInfo(source: MusicSource, id: string): Promise<ArtistInfoResult | null>
    artistSongs(
      source: MusicSource,
      id: string,
      page?: number,
      size?: number
    ): Promise<MusicListResult>
    /** 歌手的专辑列表（仅 supportsArtistAlbums 的音源有数据） */
    artistAlbums(
      source: MusicSource,
      id: string,
      page?: number,
      size?: number
    ): Promise<AlbumSearchResult>
    /** 歌手的 MV 列表（仅 supportsArtistMvs 的音源有数据） */
    artistMvs(
      source: MusicSource,
      id: string,
      page?: number,
      size?: number
    ): Promise<ArtistMvResult>
    /** 歌手页 Tab 可用性（决定是否显示专辑/MV Tab） */
    artistCaps(source: MusicSource): Promise<ArtistCapabilities>
    /** 由 MV 列表条目造可播放的占位 item（交给 MvPlayer 取流） */
    artistMvItem(
      source: MusicSource,
      vid: string,
      title: string,
      cover: string
    ): Promise<MusicItem | null>
    searchAlbum(
      source: MusicSource,
      keyword: string,
      page?: number,
      size?: number
    ): Promise<AlbumSearchResult>
    searchArtist(
      source: MusicSource,
      keyword: string,
      page?: number,
      size?: number
    ): Promise<ArtistSearchResult>
    searchPlaylist(
      source: MusicSource,
      keyword: string,
      page?: number,
      size?: number
    ): Promise<PlaylistSearchResult>
    /** 登录后的「我的歌单」（依赖 provider.credentials，未登录返回空） */
    userPlaylists(source: MusicSource): Promise<PlayListInfoResult[]>
    /** MV 可用清晰度（需 item.mvid，仅 wy/qq 支持） */
    mvQualities(item: MusicItem): Promise<MvQuality[]>
    /** MV 播放地址 */
    mvUrl(item: MusicItem, quality: string): Promise<MvUrlResult>
  }

  /** 系统媒体控制（接收主进程的全局媒体键/托盘命令） */
  media: {
    /** 订阅播放命令（playpause/next/prev），返回取消订阅 */
    onCommand(cb: (cmd: MediaCommand, payload?: number) => void): Unsubscribe
    /** 推送播放状态给主进程（更新任务栏缩略图工具栏的播放/暂停按钮） */
    setState(playing: boolean): void
    setVolume(volume: number, muted: boolean): void
  }

  nativeAudio: {
    snapshot(): Promise<NativeAudioSnapshot | null>
    seek(positionMs: number): Promise<NativeAudioSnapshot | null>
  }

  nativePlayer: {
    load(options: NativePlayerLoadOptions): Promise<NativePlayerLoadResult>
    play(): Promise<boolean>
    replay(sessionId?: string): Promise<boolean>
    pause(): Promise<boolean>
    stop(): Promise<boolean>
    seek(positionMs: number): Promise<boolean>
    setVolume(volume: number, muted?: boolean): Promise<boolean>
    configureDsp(config: unknown): Promise<boolean>
    getDevices(): Promise<NativePlayerDeviceInfo[]>
    switchDevice(deviceName?: string, exclusive?: boolean): Promise<boolean>
    snapshot(): Promise<unknown | null>
    /** Arm (or clear, with null) the next local track for gapless/AutoMix hand-off at EOF. */
    queueNext(item: MusicItem | null, trackIndex?: number): Promise<boolean>
    /** Push gapless/AutoMix options (partial merge in main process). */
    setMixOptions(options: {
      mode?: 'off' | 'gaplessOnly' | 'autoMix'
      maxTransitionMs?: number
      allowTempoAdjust?: boolean
      loudnessBalance?: boolean
    }): Promise<boolean>
    /** Cancel an armed successor / in-flight transition without stopping the current track. */
    cancelTransition(): Promise<boolean>
    /** Structured transition decision log as a JSON array string. */
    transitionLog(): Promise<string>
  }

  /** 桌面歌词悬浮窗 */
  desktopLyric: {
    /** 开/关悬浮窗（主窗口用） */
    toggle(enabled: boolean): Promise<void>
    /** 主窗口推送歌词/进度/播放态给悬浮窗 */
    push(state: DesktopLyricState): void
    /** 悬浮窗订阅状态（歌词窗口用），返回取消订阅 */
    onState(cb: (state: DesktopLyricState) => void): Unsubscribe
    isVisible?(): Promise<boolean>
    onVisibility?(cb: (visible: boolean) => void): Unsubscribe
    previewOpacity(opacity: number | null, target?: DesktopLyricOpacityTarget): void
    onPreviewOpacity(
      cb: (opacity: number | null, target: DesktopLyricOpacityTarget) => void
    ): Unsubscribe
    /** 悬浮窗设置锁定（点击穿透）（歌词窗口用） */
    setLock(locked: boolean): void
    resize?(phase: 'start' | 'move' | 'end', deltaX: number, deltaY: number): void
    /** 合并条控制命令；payload 仅 volume(0..1) 使用 */
    command(command: MiniPlayerCommand, payload?: number): void
  }

  /** 迷你播放器悬浮窗 */
  miniPlayer: {
    /** 开/关悬浮窗（主窗口用） */
    toggle(enabled: boolean): Promise<void>
    /** 主窗口推送当前曲目与进度 */
    push(state: MiniPlayerState): void
    /** 悬浮窗订阅状态，返回取消订阅 */
    onState(cb: (state: MiniPlayerState) => void): Unsubscribe
    isVisible?(): Promise<boolean>
    onVisibility?(cb: (visible: boolean) => void): Unsubscribe
    /** 悬浮窗将播放控制回投主窗口；payload 仅 seek(ms)/volume(0..1) 使用 */
    command(command: MiniPlayerCommand, payload?: number): void
    previewOpacity?(opacity: number | null): void
    onPreviewOpacity?(cb: (opacity: number | null) => void): Unsubscribe
    resetPosition?(): Promise<void>
    /** 迷你窗口加载时主动拉一次最新快照（避免 ready 前丢失的推送） */
    getState?(): Promise<MiniPlayerState | null>
    /** 迷你窗口请求回到主窗口（命令 'openmain' 的进程内快捷路径，可缺省） */
    openMain?(): void
  }

  /** 下载队列 */
  download: {
    add(input: AddDownloadInput): Promise<void>
    list(): Promise<DownloadTask[]>
    pause(taskKey: string): Promise<void>
    resume(taskKey: string): Promise<void>
    retry(taskKey: string): Promise<void>
    remove(taskKey: string, deleteFile?: boolean): Promise<void>
    clearCompleted(): Promise<void>
    /** 订阅下载队列变更（主进程广播），返回取消订阅 */
    onChange(cb: () => void): Unsubscribe
  }

  /** 系统对话框 / Shell（下载路径选择、打开目录等） */
  shell: {
    /** 弹目录选择框，返回所选目录路径；取消返回 null */
    selectDirectory(defaultPath?: string): Promise<string | null>
    /** 弹文件打开框，返回所选文件路径；取消返回 null */
    selectOpenFile(filters: { name: string; extensions: string[] }[]): Promise<string | null>
    /** 弹文件保存框，返回目标文件路径；取消返回 null */
    selectSaveFile(
      defaultName: string,
      filters: { name: string; extensions: string[] }[]
    ): Promise<string | null>
    /** 在系统文件管理器中打开目录/文件 */
    openPath(path: string): Promise<string>
  }

  /** EQ 调音文件 */
  equalizer: {
    importProfile(): Promise<EqualizerProfileImportResult | null>
    exportProfile(profile: EqualizerProfile): Promise<string | null>
  }

  /** 动效包 JSON 文件 */
  animation: {
    /** 导入动效包 JSON，取消时返回 null */
    importPack(): Promise<AnimationPackJson | null>
    /** 导出动效包 JSON，返回文件名；取消时返回 null */
    exportPack(pack: AnimationPackJson): Promise<string | null>
  }

  /** 主题 JSON 文件 */
  theme: {
    /** 导入主题文件；取消时返回 null，格式非法时 reject（消息可直接展示） */
    importTheme(): Promise<ThemeFileConfig | null>
    /** 导出主题文件，返回文件名；取消时返回 null */
    exportTheme(config: ThemeFileConfig): Promise<string | null>
    /** Resolve theme motion geometry in the Rust native bridge. */
    motionProfile(
      themeId: string,
      reducedMotion?: boolean,
      requestedFps?: number | null,
      displayRefreshHz?: number | null
    ): Promise<ThemeMotionProfile | null>
    /** Resolve Miuix-style design tokens (palette, metrics, spring motion) in the Rust core. */
    miuixTokens(request: MiuixTokensRequest): Promise<MiuixTokens | null>
  }

  /** IRS 脉冲响应文件 */
  irs: {
    importProfile(): Promise<IrsProfileImportResult | null>
  }

  /** 平台登录 / 账号 */
  account: {
    /** 各平台登录态（含昵称/头像） */
    list(): Promise<AccountStatus[]>
    logout(provider: AccountProvider): Promise<void>
    /** 酷狗手动填凭据（桌面无 native 签名库，仅支持手填） */
    kgSave(creds: KgManualCreds): Promise<void>
    /** wy 扫码：申请二维码 */
    wyQrCreate(): Promise<WyQRCode | null>
    /** wy 扫码：轮询状态（success 时凭据已保存） */
    wyQrPoll(unikey: string): Promise<WyQRPoll>
    /** qq 扫码：申请二维码并起 WS 监听（状态经 onQQEvent 推送） */
    qqQrStart(): Promise<QQQRCodeInfo | null>
    /** qq 扫码：停止监听（关窗时调用） */
    qqQrStop(): Promise<void>
    /** 订阅 qq 扫码事件 */
    onQQEvent(cb: (e: QQQRStatusEvent) => void): Unsubscribe
    /** 订阅登录态变更（主进程广播） */
    onChange(cb: () => void): Unsubscribe
  }

  /** LX Music 同步 */
  sync: {
    /** 当前状态快照 */
    status(): Promise<SyncStatusSnapshot>
    /** 按 settings.sync 连接 */
    connect(): Promise<void>
    disconnect(): Promise<void>
    /** 清会话（下次连接重新 CDK 激活） */
    reset(): Promise<void>
    /** 订阅状态变更 */
    onStatus(cb: (s: SyncStatusSnapshot) => void): Unsubscribe
  }

  /** 备份 / 导入 */
  backup: {
    /** 完整备份到文件（settings + 收藏 + 歌单 + 试听） */
    exportFull(filePath: string): Promise<void>
    /** 仅导出歌单（可选含收藏/试听） */
    exportPlaylists(
      filePath: string,
      opts: { includeFavorites: boolean; includeTrial: boolean; playlistIds: number[] }
    ): Promise<void>
    /** 解析备份文件摘要 */
    parse(filePath: string): Promise<BackupSummary>
    /** 恢复备份 */
    restore(filePath: string, options: BackupRestoreOptions): Promise<BackupRestoreResult>
    /** 解析 LX 歌单文件（.lxmc / json）摘要，非法返回 null */
    lxParse(filePath: string): Promise<LxImportSummary | null>
    /** 导入 LX 歌单文件，非法返回 null */
    lxImport(filePath: string): Promise<LxImportResult | null>
    /** 弹保存对话框，返回路径（取消返回 null） */
    pickSave(defaultName: string): Promise<string | null>
    /** 弹打开对话框，返回路径（取消返回 null） */
    pickOpen(filters: { name: string; extensions: string[] }[]): Promise<string | null>
  }

  /** 插件商店；安装与卸载均由主进程执行，renderer 只消费状态。 */
  pluginStore: {
    list(): Promise<PluginStoreResult>
    install(id: string): Promise<PluginActionResult>
    uninstall(id: string): Promise<PluginActionResult>
    setEnabled(id: string, enabled: boolean): Promise<PluginActionResult>
    /** 解析并暂存一个本地 zip 插件包（拖入场景传入文件路径） */
    stageLocal(filePath: string): Promise<PluginActionResult>
    /** 弹文件选择器挑一个 zip 并暂存；取消返回 null */
    pickLocal(): Promise<PluginActionResult | null>
    onChange(cb: (event: PluginStoreEvent) => void): Unsubscribe
  }

  /** 自定义插件源。地址全部由用户运行时输入，代码中无预置地址。 */
  pluginRepo: {
    list(): Promise<PluginRepoStatus[]>
    /** 添加并立即试拉一次；地址非法或索引格式不对会抛错 */
    add(url: string, name: string): Promise<PluginRepoStatus>
    remove(id: string): Promise<void>
    setEnabled(id: string, enabled: boolean): Promise<PluginRepoStatus>
  }

  customSources: {
    list(): Promise<CustomSourceState>
    pickImport(): Promise<CustomSourceState | null>
    importUrl(url: string): Promise<CustomSourceState>
    addHttp(name: string, endpoint: string): Promise<CustomSourceState>
    setActive(id: string | null): Promise<CustomSourceState>
    setEnabled(id: string, enabled: boolean): Promise<CustomSourceState>
    remove(id: string): Promise<CustomSourceState>
    validate(
      item: MusicItem,
      quality: string,
      selection: CustomSourceSelection
    ): Promise<CustomSourceValidation>
    onChange(cb: (state: CustomSourceState) => void): Unsubscribe
  }

  /** 桌面版更新（GitHub Releases） */
  updater: {
    getState(): Promise<UpdaterState>
    check(opts?: { silent?: boolean }): Promise<void>
    download(): Promise<void>
    cancelDownload(): Promise<void>
    install(): Promise<void>
    openUrl(url: string): Promise<void>
    onEvent(cb: (e: UpdaterEvent) => void): Unsubscribe
  }

  /** 应用公告 / 停用状态 / 节日免费模式 */
  appStatus: {
    get(): Promise<AppStatusSnapshot>
    refresh(): Promise<AppStatusSnapshot>
    dismiss(noticeId: string): Promise<void>
    openUrl(url: string): Promise<void>
    onUpdated(cb: (e: AppStatusUpdatedEvent) => void): Unsubscribe
  }

  /** 歌词净化规则（/app/lyricRules）：规则计算在 Rust core（lyric_rules），渲染层只取快照与调用 compute */
  lyricRules: {
    get(): Promise<LyricRulesSnapshot>
    refresh(): Promise<LyricRulesSnapshot>
    compute(
      op: LyricRulesComputeOp,
      rulesJson: string,
      text: string,
      dropCredits?: boolean
    ): Promise<string | null>
    onUpdated(cb: (snap: LyricRulesSnapshot) => void): Unsubscribe
  }
}
