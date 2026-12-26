/**
 * 应用设置的 JSON 存储（原子写：临时文件 + rename，参照 lx-music-desktop 的 Store）。
 *
 * 存于 `userData/data/settings.json`。敏感凭据不走这里，后续用 safeStorage 单独加密。
 */
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync
} from 'node:fs'
import {
  DEFAULT_SETTINGS,
  isMixMode,
  recoverStoredCustomThemes,
  WINDOW_HEIGHT_RANGE,
  WINDOW_SIZE_LIST,
  WINDOW_WIDTH_RANGE,
  type AppSettings,
  type DeepPartial
} from '@common'
import { appDataPath } from '../core/paths'
import { nativeReadSettings, nativeWriteSettings } from '../native/bridge'

let cache: AppSettings | null = null

function filePath(): string {
  return appDataPath('settings.json')
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function clampSetting(value: unknown, fallback: number, min: number, max: number): number {
  const numberValue = typeof value === 'number' && Number.isFinite(value) ? value : fallback
  return Math.max(min, Math.min(max, numberValue))
}

/** 把无级窗口尺寸夹到允许区间；缺省或格式损坏时回退默认尺寸 */
function clampWindowSize(settings: AppSettings): void {
  const fallback = DEFAULT_SETTINGS.appearance.windowSize
  const raw = settings.appearance.windowSize as unknown
  const size = isObject(raw) ? raw : fallback
  settings.appearance.windowSize = {
    width: clampSetting(size.width, fallback.width, WINDOW_WIDTH_RANGE.min, WINDOW_WIDTH_RANGE.max),
    height: clampSetting(
      size.height,
      fallback.height,
      WINDOW_HEIGHT_RANGE.min,
      WINDOW_HEIGHT_RANGE.max
    )
  }
}

/** 深拷贝设置值：避免 DEFAULT_SETTINGS 的嵌套对象被调用方按引用共享 */
function cloneValue<T>(value: T): T {
  if (Array.isArray(value)) return value.map((entry) => cloneValue(entry)) as unknown as T
  if (isObject(value)) {
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(value)) out[key] = cloneValue(value[key])
    return out as T
  }
  return value
}

/** 深合并：以 base 为骨架，用 patch 覆盖（缺省项保留 base 的深拷贝） */
function deepMerge(base: unknown, patch: unknown): unknown {
  if (!isObject(base) || !isObject(patch)) {
    return patch === undefined ? cloneValue(base) : cloneValue(patch)
  }
  const out: Record<string, unknown> = {}
  for (const key of Object.keys(base)) out[key] = cloneValue(base[key])
  for (const key of Object.keys(patch)) {
    const bv = base[key]
    const pv = patch[key]
    out[key] = isObject(bv) && isObject(pv) ? deepMerge(bv, pv) : cloneValue(pv)
  }
  return out
}

/**
 * 设置的不变量归一化。
 *
 * 读盘（load）与增量更新（updateSettings）都必须走这里，否则两条路径会各自维护一套
 * 略有差异的取值规则，落盘值与内存值迟早对不上。
 *
 * @param settings 待归一化的完整设置；就地修改并返回同一对象。
 * @param rawPlayer 磁盘上的 player 原始值，用来区分「显式写了 irsWetPercent」与「只存了旧字段
 *   irsDryPercent」；增量更新可省略，此时按内存中的现行 wet 值处理。
 * @returns 归一化后的同一个设置对象。
 */
export function normalizeSettings(
  settings: AppSettings,
  rawPlayer?: Record<string, unknown>
): AppSettings {
  if (!isObject(settings.lyrics)) settings.lyrics = cloneValue(DEFAULT_SETTINGS.lyrics)
  if (settings.lyrics.desktopAurora !== 'off' && settings.lyrics.desktopAurora !== 'static') {
    settings.lyrics.desktopAurora = DEFAULT_SETTINGS.lyrics.desktopAurora
  }
  settings.lyrics.desktopCombinedBgOpacity = clampSetting(
    settings.lyrics.desktopCombinedBgOpacity,
    DEFAULT_SETTINGS.lyrics.desktopCombinedBgOpacity,
    0,
    1
  )
  settings.lyrics.desktopCornerRadius = Math.round(
    clampSetting(settings.lyrics.desktopCornerRadius, DEFAULT_SETTINGS.lyrics.desktopCornerRadius, 0, 48)
  )
  if (!isObject(settings.list)) settings.list = cloneValue(DEFAULT_SETTINGS.list)
  settings.list.addToPlaylistPosition =
    settings.list.addToPlaylistPosition === 'top' ? 'top' : 'bottom'
  if (!isObject(settings.download)) settings.download = cloneValue(DEFAULT_SETTINGS.download)
  const download = settings.download
  const style = download.albumFolderNamingStyle
  if (
    Object.hasOwn(download, 'albumFolderNamingStyle') &&
    style !== 'artist_album' &&
    style !== 'year_artist_album' &&
    style !== 'custom'
  ) {
    download.albumFolderNamingStyle = DEFAULT_SETTINGS.download.albumFolderNamingStyle
  }
  const template = download.albumFolderTemplate
  download.albumFolderTemplate =
    (typeof template === 'string' && template.trim()) || DEFAULT_SETTINGS.download.albumFolderTemplate
  if (typeof download.discSubDir !== 'boolean') {
    download.discSubDir = DEFAULT_SETTINGS.download.discSubDir
  }
  const player = settings.player
  if (player.miniPlayerAurora !== 'static' && player.miniPlayerAurora !== 'off')
    player.miniPlayerAurora = 'flow'
  player.nativeRemoteAudioEnabled = player.nativeRemoteAudioEnabled === true
  player.srsEnabled = !!player.srsEnabled
  player.srsIntensity = clampSetting(
    player.srsIntensity,
    DEFAULT_SETTINGS.player.srsIntensity,
    0,
    100
  )
  player.srsBass = clampSetting(player.srsBass, DEFAULT_SETTINGS.player.srsBass, 0, 100)
  player.srsVoice = clampSetting(player.srsVoice, DEFAULT_SETTINGS.player.srsVoice, 0, 100)
  player.srsTreble = clampSetting(player.srsTreble, DEFAULT_SETTINGS.player.srsTreble, 0, 100)
  player.srsSpace = clampSetting(player.srsSpace, DEFAULT_SETTINGS.player.srsSpace, 0, 100)
  player.srsLimiter = player.srsLimiter !== false
  player.irsEnabled = player.irsEnabled === true
  player.miniPlayerOpacity = clampSetting(
    player.miniPlayerOpacity,
    DEFAULT_SETTINGS.player.miniPlayerOpacity,
    10,
    100
  )
  player.miniPlayerRadius = Math.round(
    clampSetting(player.miniPlayerRadius, DEFAULT_SETTINGS.player.miniPlayerRadius, 0, 24)
  )
  // 迷你播放器窗口行为与可见控件：布尔项缺省走默认值（旧配置自动补齐）
  player.miniPlayerAlwaysOnTop = player.miniPlayerAlwaysOnTop !== false
  player.miniPlayerShowTaskbar = player.miniPlayerShowTaskbar === true
  player.miniPlayerLocked = player.miniPlayerLocked === true
  player.miniPlayerFullscreenHide = player.miniPlayerFullscreenHide !== false
  player.miniPlayerHoverFade = player.miniPlayerHoverFade === true
  player.miniPlayerPauseFade = player.miniPlayerPauseFade === true
  player.miniPlayerShowLyric = player.miniPlayerShowLyric !== false
  player.miniPlayerShowProgress = player.miniPlayerShowProgress !== false
  player.miniPlayerShowVolume = player.miniPlayerShowVolume === true
  player.miniPlayerShowPlayMode = player.miniPlayerShowPlayMode !== false
  player.miniPlayerShowFavorite = player.miniPlayerShowFavorite !== false
  player.miniPlayerShowOpenMain = player.miniPlayerShowOpenMain !== false
  player.volume = clampSetting(player.volume, DEFAULT_SETTINGS.player.volume, 0, 1)
  const hasWetPercent = typeof (rawPlayer ?? player).irsWetPercent === 'number'
  const legacyDry = clampSetting(
    player.irsDryPercent,
    DEFAULT_SETTINGS.player.irsDryPercent,
    0,
    100
  )
  player.irsWetPercent = clampSetting(
    hasWetPercent ? player.irsWetPercent : 100 - legacyDry,
    DEFAULT_SETTINGS.player.irsWetPercent,
    0,
    100
  )
  // 保留旧字段的镜像值，避免旧备份或外部读取者看到互相矛盾的干湿比例。
  player.irsDryPercent = 100 - player.irsWetPercent
  player.replayGainEnabled = player.replayGainEnabled === true
  player.replayGainMode = player.replayGainMode === 'album' ? 'album' : 'track'
  player.replayGainPreampDb = clampSetting(
    player.replayGainPreampDb,
    DEFAULT_SETTINGS.player.replayGainPreampDb,
    -12,
    12
  )
  player.replayGainMaxDb = clampSetting(
    player.replayGainMaxDb,
    DEFAULT_SETTINGS.player.replayGainMaxDb,
    0,
    12
  )
  // 无缝接曲/AutoMix：非法模式回落 autoMix；过渡时长夹到 200..15000ms；布尔项默认开启。
  player.mixMode = isMixMode(player.mixMode) ? player.mixMode : DEFAULT_SETTINGS.player.mixMode
  player.mixMaxTransitionMs = Math.round(
    clampSetting(player.mixMaxTransitionMs, DEFAULT_SETTINGS.player.mixMaxTransitionMs, 200, 15000)
  )
  player.mixAllowTempoAdjust = player.mixAllowTempoAdjust !== false
  player.mixLoudnessBalance = player.mixLoudnessBalance !== false
  const profiles = Array.isArray(player.irsProfiles) ? player.irsProfiles : []
  player.irsProfiles = profiles.filter((profile) => profile.id !== 'builtin-srs-normal-headphone')
  player.irsProfileId = typeof player.irsProfileId === 'string' ? player.irsProfileId : ''
  if (!player.irsProfiles.some((profile) => profile.id === player.irsProfileId)) {
    player.irsProfileId = ''
    player.irsEnabled = false
  }
  if (settings.behavior.themeFps !== null) {
    settings.behavior.themeFps = clampSetting(settings.behavior.themeFps, 60, 0, 144)
  }
  return settings
}

function load(): AppSettings {
  const path = filePath()
  if (!existsSync(path)) {
    // 首次运行：没有配置文件是正常情况，直接用默认值，不产生任何备份。
    return cloneValue(DEFAULT_SETTINGS)
  }
  try {
    const nativeRaw = nativeReadSettings(path)
    const raw =
      typeof nativeRaw === 'string' && nativeRaw.length > 0
        ? nativeRaw
        : readFileSync(path, 'utf-8')
    const parsed = JSON.parse(raw) as Partial<AppSettings>
    const merged = deepMerge(DEFAULT_SETTINGS, parsed) as AppSettings
    merged.appearance.customThemes = recoverStoredCustomThemes(merged.appearance.customThemes)
    const rawLyrics = (parsed.lyrics ?? {}) as Record<string, unknown>
    const legacyPlayer = (parsed.player ?? {}) as Record<string, unknown>
    if (!Object.hasOwn(rawLyrics, 'desktopCombinedBgOpacity')) {
      merged.lyrics.desktopCombinedBgOpacity =
        clampSetting(legacyPlayer.miniPlayerOpacity, DEFAULT_SETTINGS.player.miniPlayerOpacity, 10, 100) / 100
    }
    // 已移除的桌面歌词描边字段不再带入运行时或后续持久化文件。
    delete (merged.lyrics as unknown as Record<string, unknown>).desktopShadowColor
    if (!isObject(merged.download)) merged.download = cloneValue(DEFAULT_SETTINGS.download)
    // 旧配置缺字段不等于显式选了默认命名；无关设置更新、重启后仍沿用原 subDir。
    if (!Object.hasOwn(parsed.download ?? {}, 'albumFolderNamingStyle')) {
      delete merged.download.albumFolderNamingStyle
    }
    // 旧字段 writeLyricMeta 迁移到 embedLyric（歌词写入标签拆分出翻译/罗马音/逐字子开关）。
    const dl = merged.download as unknown as Record<string, unknown>
    if (typeof dl.writeLyricMeta === 'boolean') {
      dl.embedLyric = dl.writeLyricMeta
      delete dl.writeLyricMeta
    }
    // v1 → v2：整专曲目号前缀改为默认开启（v1 时该项无界面入口，存的 false 均为旧默认值）。
    if ((parsed.version ?? 0) < 2) merged.download.trackNumberPrefix = true
    // v2 → v3：动态 EQ 配置由默认值补齐；旧十段配置保持可用。
    if ((parsed.version ?? 0) < 3) {
      merged.player.equalizerFilters = []
      merged.player.equalizerPreampDb = 0
      merged.player.equalizerCustomProfiles = []
    }
    // 旧 windowSizeId 档位迁移为无级尺寸
    const legacySizeId = (parsed.appearance as Record<string, unknown> | undefined)?.windowSizeId
    if (typeof legacySizeId === 'number') {
      const conf = WINDOW_SIZE_LIST.find((i) => i.id === legacySizeId)
      if (conf) merged.appearance.windowSize = { width: conf.width, height: conf.height }
      delete (merged.appearance as unknown as Record<string, unknown>).windowSizeId
    }
    // v3 → 当前：SRS 风格音效字段由默认值补齐，默认关闭，避免改变旧用户的原声行为。
    // hasWetPercent 依赖磁盘上的 rawPlayer（缺省 irsWetPercent 时按旧的 dry 反推），故把它单独传进去。
    normalizeSettings(merged, (parsed.player ?? {}) as Record<string, unknown>)
    clampWindowSize(merged)
    merged.version = DEFAULT_SETTINGS.version
    return merged
  } catch (error) {
    // 文件存在但读不出/解析不了：先保护原文件，再回退默认值，避免随后的 updateSettings 静默覆盖用户数据。
    backupCorruptSettings(path)
    console.warn(`[settings] 配置读取失败，已备份原文件 ${path} 并使用默认设置：`, error)
    return cloneValue(DEFAULT_SETTINGS)
  }
}

/** 把损坏的 settings.json 改名保留（失败则退化为复制），避免下次写入直接覆盖用户数据 */
function backupCorruptSettings(path: string): void {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const target = `${path}.corrupt-${stamp}.bak`
  try {
    renameSync(path, target)
  } catch (renameError) {
    try {
      copyFileSync(path, target)
    } catch {
      console.warn('[settings] 损坏配置备份失败，保留原文件不动：', path, renameError)
    }
  }
}

function persist(settings: AppSettings): void {
  const path = filePath()
  const dir = appDataPath()
  if (nativeWriteSettings(path, settings)) return
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  const tmp = `${path}.tmp`
  writeFileSync(tmp, JSON.stringify(settings, null, 2), 'utf-8')
  renameSync(tmp, path)
}

/**
 * 获取进程内缓存的完整设置；首次调用会加载并迁移磁盘配置。
 *
 * @returns 已补齐默认值和迁移字段的应用设置。
 */
export function getSettings(): AppSettings {
  if (!cache) cache = load()
  return cloneValue(cache)
}

/**
 * 合并局部设置并以原子写方式持久化。
 *
 * @param patch 需要覆盖的设置片段。
 * @returns 合并并落盘后的完整设置快照。
 */
export function updateSettings(patch: DeepPartial<AppSettings>): AppSettings {
  const next = normalizeSettings(deepMerge(getSettings(), patch) as AppSettings)
  clampWindowSize(next)
  persist(next)
  cache = next
  return next
}
