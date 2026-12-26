/**
 * 下载队列管理（1:1 移植自 Android manager/DownloadManager.kt，去掉 Android SAF/DocumentFile，
 * 用 Node fs）。
 *
 * - taskKey = `source_id_qualityId`；状态机 waiting/downloading/paused/completed/failed。
 * - 并发上限用信号量（settings.download.maxConcurrent）；进度节流 500ms。
 * - 新的大文件优先用多连接 Range，失败后回到单连接与断点续传。
 * - 加密流（QQ ekey）：先下原始密文到 .tmp，完成后用 crypto/mflac 原地解密，再嗅探真实容器修正扩展名。
 * - 命名规则、采样率标记、整专封面 first-write-wins 对齐 Android。
 * - 完成后用 tag/（自 Android utils/tag 移植）内嵌写 title/artist/album/cover/lyric 标签，
 *   仅补齐缺失字段：文件自带标签（如 QQ 解密文件的原容器标签）优先保留。
 * - 任务持久化到 userData/download_tasks.json（含整条 MusicItem 以便重启恢复）。
 */
import { app } from 'electron'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
  createWriteStream,
  unlinkSync,
  openSync,
  readSync,
  closeSync,
  statSync
} from 'node:fs'
import { pipeline } from 'node:stream/promises'
import { Readable } from 'node:stream'
import { parseFile } from 'music-metadata'
import {
  nativeAudioCencClassicFileClear,
  nativeAudioCencClassicFileClearAvailable,
  nativeDownloadAbort,
  nativeDownloadCommit,
  nativeDownloadCreate,
  nativeDownloadNormalizeTitle,
  nativeDownloadParseFlacQualityTag,
  nativeDownloadSelectAlternativeCandidate,
  nativeDownloadSniffAudioExtension,
  nativeDownloadWrite
} from '../../native/bridge-runtime.js'
import type {
  AddDownloadInput,
  AppSettings,
  DownloadDisc,
  DownloadTask,
  Lyric,
  MediaInfoResult,
  MusicItem,
  MusicSource,
  QualityId
} from '@common'
import {
  QUALITY_IDS,
  QUALITY_NAMES,
  blockedQualityIds,
  qualityFallbackOrder,
  qualityUpgradeOrder
} from '@common'
import { getSettings } from '../../store/settings'
import { resolveMediaInfo } from '../../providers/getUrl'
import { getProvider } from '../../providers'
import { decryptAudioFile } from '../../crypto/decryptor'
import { nativeAudioDecryptQmc2File } from '../../native/bridge'
import { fillAudioTags, sniffImageMime } from '../../tag'
import { onAbortSignal, throwIfAborted } from '../../net/abortable'
import { requestBuffer, requestRaw } from '../../net/request'
import { appDataPath } from '../../core/paths'
import { buildLyrics, encodeLyric } from './lyric'
import { reservePath, resolveDownloadDir, sanitize } from './paths'
import type { ReservedPath } from './paths'
import { MIN_SEGMENTED_BYTES, trySegmentedDownload } from './segmented'
import { callNativeDownloadRaw } from './dispatch.js'

const MP3_QUALITY_IDS = new Set(['128', '320', '128k', '320k', 'mp3'])

/** 整专文件夹命名（上游 v1.1.3 规则进 Rust；仅 settings.download.albumFolderNamingStyle 配置时启用）。 */
export function buildAlbumFolderName(input: {
  year?: string
  artist: string
  albumName: string
  source?: string
  tasks?: readonly (DownloadTask | Record<string, unknown>)[]
}): string | null {
  const { albumFolderNamingStyle: style, albumFolderTemplate: customTemplate } =
    getSettings().download
  if (!style) return null
  let sampleRateLabel = ''
  let formatLabel = ''
  if (input.tasks && input.tasks.length > 0) {
    const rawSummary = callNativeDownloadRaw(
      'nativeDownloadResolveAlbumAudioSummary',
      JSON.stringify(input.tasks)
    )
    if (typeof rawSummary === 'string') {
      const summary = JSON.parse(rawSummary) as { sampleRateLabel: string; formatLabel: string }
      sampleRateLabel = summary.sampleRateLabel
      formatLabel = summary.formatLabel
    }
  }
  const raw = callNativeDownloadRaw(
    'nativeDownloadBuildAlbumSubDir',
    JSON.stringify({
      year: input.year ?? '',
      artist: input.artist,
      albumName: input.albumName,
      source: input.source ?? '',
      style,
      customTemplate,
      sampleRateLabel,
      formatLabel
    })
  )
  return typeof raw === 'string' ? raw : null
}

const PROGRESS_INTERVAL_MS = 500
/** 单次下载最多续传重试次数（服务端断流、原生写失败各占一次），避免无限重连 */
const MAX_RESUME_ATTEMPTS = 2

/**
 * 原生写入的单文件上限。settings.download 目前没有「单文件大小上限」字段（不新增设置项），
 * 体积本身由 settings.download.preferredQuality 选出的音质档决定；这里只是失控响应体的保护网，
 * 取 4GiB（HiRes 整轨 FLAC 的数倍），旧代码写死的 2GiB 会在超大无损上直接把任务判失败。
 */
const NATIVE_MAX_FILE_BYTES = 4 * 1024 * 1024 * 1024

// —— 运行时状态 ——
const tasks = new Map<string, DownloadTask>()
/** taskKey -> 整条 MusicItem（用于解析播放地址、重启恢复） */
const songCache = new Map<string, MusicItem>()
/** 正在下载的 taskKey -> AbortController（暂停/取消用） */
const activeControllers = new Map<string, AbortController>()
/** 整专封面已写入的子目录（first-write-wins，避免并发重复写） */
const albumCoverDirs = new Set<string>()

let changeListener: (() => void) | null = null
export function onDownloadChange(cb: () => void): void {
  changeListener = cb
}
function notify(): void {
  changeListener?.()
}

let saveTimer: NodeJS.Timeout | null = null

function tasksFile(): string {
  return appDataPath('download_tasks.json')
}

function defaultDownloadDir(): string {
  const configured = getSettings().download.path
  if (configured) return configured
  return join(app.getPath('music'), 'KUNYIN')
}

/** 入队时固定整专目录；合辑歌手、下载完成顺序和重启都不应导致同一专辑拆目录。 */
export function resolveAlbumSubDir(
  task: DownloadTask,
  albumInfo?: AddDownloadInput['albumInfo']
): string {
  if (!task.albumKey || !getSettings().download.albumFolderNamingStyle) return task.subDir
  const albumTasks = [task]
  for (const other of tasks.values()) {
    if (other.albumKey !== task.albumKey || other.taskKey === task.taskKey) continue
    if (other.subDir) return other.subDir
    albumTasks.push(other)
  }

  // 兼容只传 albumFolderName 结果的入口：仅在后缀与本专辑精确匹配时提取年份和艺人。
  const albumName = albumInfo?.name || task.album
  const suffix = ` - ${albumName}`
  const head =
    !albumInfo && albumName && task.subDir.endsWith(suffix)
      ? task.subDir.slice(0, -suffix.length)
      : ''
  const year = head.match(/^\d{4}(?= |$)/)?.[0]
  // 摘要只取已完成任务；没有样本时交给原生清理空占位符，不猜测实际音质。
  const folder = buildAlbumFolderName({
    year: albumInfo?.year ?? year,
    artist: albumInfo?.artist ?? (head ? head.slice(year?.length ?? 0).trim() : task.artist),
    albumName,
    source: task.source,
    tasks: albumTasks
  })
  return folder ?? task.subDir
}

/** 每张碟只生成一个安全目录段；严格原生模式的错误由 dispatch 原样抛出。 */
export function sanitizeDiscFolderName(disc: DownloadDisc): string {
  const raw = callNativeDownloadRaw('nativeDownloadSanitizeDiscFolder', JSON.stringify(disc))
  if (typeof raw === 'string') return raw
  // 旧桥回退也按上游的 180 字节上限截断，Buffer.write 不截断 UTF-8 码点。
  const label = disc.name ? `CD${disc.no} - ${disc.name}` : `CD${disc.no}`
  // eslint-disable-next-line no-control-regex
  const cleaned = label.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').trim().replace(/\.+$/, '')
  const buffer = Buffer.alloc(180)
  const bytes = buffer.write(cleaned, 0, 'utf8')
  return buffer.toString('utf8', 0, bytes).trim().replace(/\.+$/, '')
}

/** 专辑优先于歌单；碟名另作一段解析，不能把两层合并清洗或拼接未经校验的路径。 */
export function resolveTaskDownloadDir(
  root: string,
  task: DownloadTask,
  s = getSettings().download
): string | null {
  const dir = resolveDownloadDir(root, task.subDir, s.groupByListName ? task.listName : '')
  if (!dir || !s.discSubDir || !task.disc) return dir
  return resolveDownloadDir(dir, sanitizeDiscFolderName(task.disc))
}

function extFor(qualityId: string): string {
  return MP3_QUALITY_IDS.has(qualityId) ? '.mp3' : '.flac'
}

/** 扩展名规则优先走 Rust `ext_for_quality`（含酷狗蝰蛇母带/QQ 母带超分 .flac、母带与杜比档口径）。 */
function resolveTrackExtension(
  qualityId: string,
  source: string,
  opts: { appleStream: boolean; appleFlac: boolean; appleAlacToFlac: boolean; codec?: string; cenc: boolean; directM4a: boolean }
): string {
  const raw = callNativeDownloadRaw(
    'nativeDownloadExtForQuality',
    qualityId,
    source,
    JSON.stringify({
      qqMasterSuperResolution:
        ((getSettings().quality as unknown as Record<string, unknown> | undefined)
          ?.qqMasterSuperResolution === true),
      appleAlacToFlac: opts.appleAlacToFlac,
      codec: opts.codec,
      appleStream: opts.appleStream,
      appleFlac: opts.appleFlac,
      cenc: opts.cenc,
      directM4a: opts.directM4a
    })
  )
  if (typeof raw === 'string') return raw
  if (qualityId === 'dolby' || qualityId === 'vivid') return '.mp4'
  return opts.appleFlac ? '.flac' : opts.appleStream || opts.cenc || opts.directM4a ? '.m4a' : extFor(qualityId)
}

function isDirectM4a(url: string): boolean {
  try {
    return new URL(url).pathname.toLowerCase().endsWith('.m4a')
  } catch {
    return false
  }
}

async function assertClearM4a(path: string): Promise<void> {
  const { format } = await parseFile(path, { skipCovers: true })
  const tracks = format.trackInfo ?? []
  if (
    !format.duration ||
    format.hasVideo ||
    !tracks.some(
      (track) =>
        track.codecName === 'ALAC' ||
        track.codecName === 'FLAC' ||
        track.codecName === 'MPEG-4/AAC'
    ) ||
    tracks.some((track) => /enca|encv/i.test(track.codecName ?? ''))
  ) {
    throw new Error('M4A 下载需要未加密的 AAC、ALAC 或 FLAC 音频')
  }
}

export function buildFileName(task: DownloadTask, s = getSettings().download): string {
  const trackNo = s.discSubDir && task.disc ? task.disc.trackNumber : task.trackNumber
  const native = callNativeDownloadRaw(
    'nativeDownloadBuildTrackFileName',
    JSON.stringify({
      namingStyle: s.namingStyle,
      trackNumberPrefix: s.trackNumberPrefix,
      title: task.title,
      artist: task.artist,
      trackNumber: trackNo ?? 0,
      fallbackId: task.songId,
      useUpstreamArtistCollapse: false
    })
  )
  if (typeof native === 'string') return native
  return buildFileNameLegacy(task, trackNo ?? 0, s)
}

function buildFileNameLegacy(
  task: DownloadTask,
  trackNo: number,
  s: AppSettings['download']
): string {
  let base: string
  switch (s.namingStyle) {
    case 'title-artist':
      base = `${sanitize(task.title)} - ${sanitize(task.artist)}`
      break
    case 'title-only':
      base = sanitize(task.title)
      break
    default:
      base = `${sanitize(task.artist)} - ${sanitize(task.title)}`
  }
  // trackNumber 仅整专/批量专辑下载时 >0，故此前缀等价于「整专文件名带曲目号」
  if (s.trackNumberPrefix && trackNo > 0) {
    return `${String(trackNo).padStart(2, '0')}.${base}`
  }
  return base
}

/** 嗅探音频真实容器扩展名（QQ mflac 解密后可能是 Ogg），无法识别返回 null。优先走 Rust 原生嗅探。 */
function sniffAudioExtension(filePath: string): string | null {
  const native = nativeDownloadSniffAudioExtension(filePath)
  if (native) return native
  try {
    const fd = openSync(filePath, 'r')
    const header = Buffer.alloc(12)
    const read = readSync(fd, header, 0, 12, 0)
    closeSync(fd)
    if (read < 4) return null
    if (header[0] === 0x4f && header[1] === 0x67 && header[2] === 0x67 && header[3] === 0x53)
      return '.ogg' // OggS
    if (header[0] === 0x66 && header[1] === 0x4c && header[2] === 0x61 && header[3] === 0x43)
      return '.flac' // fLaC
    if (
      (header[0] === 0x49 && header[1] === 0x44 && header[2] === 0x33) || // ID3
      (header[0] === 0xff && (header[1] & 0xe0) === 0xe0) // MPEG sync
    )
      return '.mp3'
    return null
  } catch {
    return null
  }
}

/**
 * 解密失败时把密文挪到 `<歌曲名>.enc`。
 * 留着密文是有意的（换对 ekey 还能救），但必须换个名字：停在 `Artist - Title.flac`
 * 上时，别的播放器会当成坏文件，开着 skipExistFile 的重试还会把它当「已下载完成」。
 * renameSync 在 Windows 上等价于 MOVEFILE_REPLACE_EXISTING，会原子替换旧的 .enc。
 */
function quarantineCiphertext(filePath: string): void {
  try {
    renameSync(filePath, `${filePath}.enc`)
  } catch {
    /* 挪不动就留着：任务本身已标 failed，skipExistFile 那道容器校验还会再拦一次 */
  }
}

function sniffImageExt(data: Buffer): string {
  return data.length > 8 && data[0] === 0x89 && data[1] === 0x50 ? '.png' : '.jpg'
}

/** 采样率/位深标记（仅 FLAC 有效，从文件头读 STREAMINFO）。失败返回 null。优先走 Rust 原生解析。 */
function flacQualityTag(filePath: string): string | null {
  const native = nativeDownloadParseFlacQualityTag(filePath)
  if (native) return native
  try {
    const fd = openSync(filePath, 'r')
    const buf = Buffer.alloc(42)
    const n = readSync(fd, buf, 0, 42, 0)
    closeSync(fd)
    if (n < 42) return null
    if (buf.toString('latin1', 0, 4) !== 'fLaC') return null
    // 首块必须真的是 STREAMINFO（type=0、长度=34）。不校验的话，任何以 'fLaC' 开头、
    // 但首块是 PADDING/SEEKTABLE 的文件都会被按 STREAMINFO 的偏移读出一组假采样率。
    // 与 crates/aurora-core/src/download.rs 的 parse_flac_streaminfo_tag_bytes 同一套校验。
    // 块头是 1 字节标志+类型 加 3 字节大端长度：长度只占 buf[5..8]，必须按 3 字节读。
    // 按 4 字节读会连 buf[8]（STREAMINFO 体第 1 个字节）一起读进来，而体开头是
    // min block size，真实 FLAC 恒非 0——原生模块缺席时这条兜底会恒返回 null。
    if ((buf[4] & 0x7f) !== 0 || buf.readUIntBE(5, 3) !== 34) return null
    // METADATA_BLOCK_STREAMINFO：跳过 4B magic + 4B block header，STREAMINFO 体从 8 开始。
    // sampleRate 20 bit 起于体偏移 10（即绝对 18），bitsPerSample 紧随。
    const b = buf
    const sampleRate = ((b[18] << 12) | (b[19] << 4) | (b[20] >> 4)) & 0xfffff
    const bitsPerSample = (((b[20] & 0x01) << 4) | (b[21] >> 4)) + 1
    if (sampleRate <= 0) return null
    const khz = (sampleRate / 1000).toFixed(1).replace(/\.0$/, '')
    return `[${bitsPerSample}Bit-${khz}kHz]`
  } catch {
    return null
  }
}

// —— 任务表操作 ——
function upsertTask(input: AddDownloadInput, task: DownloadTask): void {
  if (!input.mvQuality) {
    if (input.disc) task.disc = { ...input.disc }
    const albumKey = input.albumKey?.trim()
    if (albumKey) {
      task.albumKey = albumKey
      task.subDir = resolveAlbumSubDir(task, input.albumInfo)
    }
  }
  // 命名成功后再替换已完成或失败的旧记录，重下任务排到队尾。
  if (task.status === 'waiting') tasks.delete(task.taskKey)
  songCache.set(task.taskKey, input.item)
  tasks.set(task.taskKey, task)
}
function patchTask(taskKey: string, patch: Partial<DownloadTask>): void {
  const t = tasks.get(taskKey)
  if (!t) return
  tasks.set(taskKey, { ...t, ...patch })
}

export function listTasks(): DownloadTask[] {
  return [...tasks.values()]
}

/** 当前设置下被屏蔽的音质档（AI 音质），下载全程跳过。 */
function blockedQualities(): readonly string[] {
  return blockedQualityIds(getSettings())
}

/**
 * 选音质：以「指定档 →（无则）设置里的优先下载音质」为目标，先按档位向下降级，
 * 目标档及更低档都没有时才向上取最接近的可用档。
 * 绝不直接跳到该曲最高档——否则整专下载选 HiRes 时，没有 HiRes 的曲子会被抓成全景声 2.0。
 */
function pickQuality(item: MusicItem, preferred?: string): string | undefined {
  const blocked = blockedQualities()
  const target = preferred || getSettings().download.preferredQuality
  const down = qualityFallbackOrder(target, item.qualities, blocked)
  if (down.length) return down[0]
  const up = qualityUpgradeOrder(target, item.qualities, blocked)
  if (up.length) return up[0]
  // 非标准档位键（各源自定义）兜底
  const standard = QUALITY_IDS as readonly string[]
  const keys = Object.keys(item.qualities).filter(
    (k) => !blocked.includes(k) && !standard.includes(k)
  )
  return keys.length ? keys[0] : undefined
}

/**
 * 解析下载地址并自动降级：优先给定档，失败按档位从高到低逐级回退到更低可用档。
 * 返回实际命中档与解析结果；全部失败时返回 rejectReason 汇总的失败结果。
 */
async function resolveWithFallback(
  song: MusicItem,
  qualityId: string
): Promise<{ qualityId: string; info: MediaInfoResult }> {
  const blocked = blockedQualities()
  const order = qualityFallbackOrder(qualityId, song.qualities, blocked)
  // 目标档及更低档全无可用档时（如该曲只有 HiRes 而任务档为 FLAC），向上取最接近的
  if (!order.length) order.push(...qualityUpgradeOrder(qualityId, song.qualities, blocked))
  let lastReason = '获取播放链接失败'
  for (const q of order) {
    const info = await resolveMediaInfo(song, q)
    if (info.isSuccess && info.playUrl) return { qualityId: q, info }
    lastReason = info.rejectReason ?? lastReason
  }
  // 换源下载：主源全部档位失败后，跨源搜索同名歌曲（对齐 lx download.isUseOtherSource）
  if (getSettings().download.useOtherSource) {
    const alt = await resolveAlternative(song, qualityId)
    if (alt) return alt
  }
  return {
    qualityId,
    info: {
      source: song.type,
      playUrl: '',
      expire: 0,
      isSuccess: false,
      quality: qualityId,
      rejectReason: lastReason
    }
  }
}

/** 跨源换源的尝试顺序（排除原源）。 */
const ALT_SOURCES: MusicSource[] = ['wy', 'kg', 'kw', 'qq', 'qqc', 'joox']

/** 归一化标题用于同名匹配（忽略大小写、空白与常见标点）。优先走 Rust 原生归一化。 */
function normalizeTitle(s: string): string {
  return nativeDownloadNormalizeTitle(s)
}

/** 换源下载：按「歌名 歌手」搜其它音源，取第一个同名命中，解析其可用音质的播放地址。 */
async function resolveAlternative(
  song: MusicItem,
  qualityId: string
): Promise<{ qualityId: string; info: MediaInfoResult } | null> {
  const target = normalizeTitle(song.title)
  const keyword = `${song.title} ${song.artist}`.trim()
  if (!target || !keyword) return null

  for (const src of ALT_SOURCES) {
    if (src === song.type) continue
    const provider = getProvider(src)
    if (!provider) continue
    try {
      const res = await provider.search(keyword, 0, 10)
      // 原生实现（Rust select_alternative_candidate）已按同一套归一化规则遍历全表，
      // 无匹配就返回 null；再补一个 TS 侧 find 是永远走不到的死分支
      const match = nativeDownloadSelectAlternativeCandidate(song.title, res.result)
      if (!match) continue
      const q = pickQuality(match, qualityId)
      if (!q) continue
      const info = await resolveMediaInfo(match, q)
      if (info.isSuccess && info.playUrl) return { qualityId: q, info }
    } catch {
      /* 换源失败继续试下一个源 */
    }
  }
  return null
}

export function addTask(input: AddDownloadInput): void {
  // 下载功能总开关（对齐 lx download.enable）
  if (!getSettings().download.enabled) return
  const { item, subDir = '', listName = '', trackNumber = 0 } = input
  const isMv = !!input.mvQuality
  const qualityId = isMv ? `mv_${input.mvQuality}` : pickQuality(item, input.qualityId)
  if (!qualityId) {
    // 该曲只剩被屏蔽的 AI 音质版本：记一条失败任务说明原因，别让用户点了下载毫无反应
    if (!isMv && onlyBlockedQualities(item)) {
      const target = input.qualityId || getSettings().download.preferredQuality
      addBlockedTask(input, target)
    }
    return
  }
  const source = item.type
  const taskKey = `${source}_${item.id}_${qualityId}`

  const existing = tasks.get(taskKey)
  if (
    existing?.status === 'waiting' ||
    existing?.status === 'downloading' ||
    existing?.status === 'paused'
  ) {
    return
  }

  const q = isMv ? undefined : item.qualities[qualityId]
  upsertTask(input, {
    taskKey,
    songId: item.id,
    source,
    title: item.title,
    artist: item.artist,
    album: item.album,
    cover: item.cover,
    qualityId,
    qualityName: isMv ? `MV ${input.mvQuality}` : (q?.name ?? qualityId),
    status: 'waiting',
    progress: 0,
    speedBytesPerSec: 0,
    downloadedBytes: 0,
    totalBytes: q?.filesize ?? 0,
    filePath: '',
    errorMessage: '',
    subDir,
    listName,
    trackNumber
  })
  saveTasks()
  notify()
  scheduleNext()
}

/** 该曲可用档位是否已被「屏蔽 AI 音质」全部挡下（无档可下）。 */
function onlyBlockedQualities(item: MusicItem): boolean {
  const blocked = blockedQualities()
  if (!blocked.length) return false
  const keys = Object.keys(item.qualities)
  return keys.length > 0 && keys.every((k) => blocked.includes(k))
}

/**
 * 记一条「仅剩 AI 音质版本」的失败任务，让用户在下载列表里看得到跳过原因。
 * 任务本身按原目标档登记：用户若改主意关掉屏蔽，直接点重试即可下到该版本。
 */
function addBlockedTask(input: AddDownloadInput, target: string): void {
  const { item, subDir = '', listName = '', trackNumber = 0 } = input
  const taskKey = `${item.type}_${item.id}_${target}`
  const existing = tasks.get(taskKey)
  if (existing && existing.status !== 'failed') return
  upsertTask(input, {
    taskKey,
    songId: item.id,
    source: item.type,
    title: item.title,
    artist: item.artist,
    album: item.album,
    cover: item.cover,
    qualityId: target,
    qualityName: QUALITY_NAMES[target as QualityId] ?? target,
    status: 'failed',
    progress: 0,
    speedBytesPerSec: 0,
    downloadedBytes: 0,
    totalBytes: 0,
    filePath: '',
    errorMessage: '该曲仅提供 AI 音质版本，已按设置屏蔽',
    subDir,
    listName,
    trackNumber
  })
  saveTasks()
  notify()
}

function scheduleNext(): void {
  const max = Math.max(1, getSettings().download.maxConcurrent)
  const snapshot = [...tasks.values()].map((task) => ({
    taskKey: task.taskKey,
    status: task.status,
    hasController: activeControllers.has(task.taskKey)
  }))
  const planned = callNativeDownloadRaw(
    'nativeDownloadPlanQueueSchedule',
    JSON.stringify({ tasks: snapshot, maxConcurrent: getSettings().download.maxConcurrent })
  )
  if (typeof planned === 'string') {
    const { start } = JSON.parse(planned) as { start: string[] }
    let running = 0
    for (const task of tasks.values()) if (task.status === 'downloading') running++
    for (const key of start) {
      if (running >= max) break
      void executeDownload(key)
      if (tasks.get(key)?.status === 'downloading') running++
    }
    return
  }
  // 并发基数只在循环外数一次：旧实现每轮迭代都 runningCount() 全表扫描，n 个任务就是 O(n²)
  let running = 0
  for (const task of tasks.values()) if (task.status === 'downloading') running++
  for (const task of tasks.values()) {
    if (running >= max) break
    if (task.status !== 'waiting') continue
    if (activeControllers.has(task.taskKey)) continue
    void executeDownload(task.taskKey)
    // 以任务表的真实状态为准：executeDownload 同步段可能直接判 failed（如歌曲信息丢失），
    // 那种情况不该占并发位，但同一轮里也绝不能再把这个任务调度第二次
    if (tasks.get(task.taskKey)?.status === 'downloading') running++
  }
}

async function executeDownload(taskKey: string): Promise<void> {
  const task = tasks.get(taskKey)
  const song = songCache.get(taskKey)
  if (!task) return
  if (!song) {
    patchTask(taskKey, { status: 'failed', errorMessage: '歌曲信息丢失，请删除后重新添加' })
    saveTasks()
    notify()
    return
  }

  const controller = new AbortController()
  activeControllers.set(taskKey, controller)
  patchTask(taskKey, { status: 'downloading', progress: 0 })
  notify()

  // MV 分支（对应 Android executeVideoDownload）：直链下 .mp4，不解密、不写标签。
  if (task.qualityId.startsWith('mv_')) {
    try {
      await executeVideoDownload(task, song, controller)
    } catch (e) {
      if (!controller.signal.aborted) {
        patchTask(taskKey, {
          status: 'failed',
          speedBytesPerSec: 0,
          errorMessage: e instanceof Error ? e.message : 'MV 下载失败'
        })
        saveTasks()
        notify()
      }
    } finally {
      // 只删自己这一轮的 controller：pauseTask 先 abort 再 delete，被暂停的那一轮
      // 之后才走到这里，无条件 delete 会把新一轮 set 进去的 controller 一起删掉，
      // 此后 pause/cancel 对那一轮完全失效。
      if (activeControllers.get(taskKey) === controller) activeControllers.delete(taskKey)
      scheduleNext()
    }
    return
  }

  // 预留名在整次下载期间有效，成功/失败/暂停都由 finally 放开
  let reservation: ReservedPath | null = null
  let stagingPath = ''

  try {
    const { qualityId: actualQuality, info } = await resolveWithFallback(song, task.qualityId)
    throwIfAborted(controller.signal)
    if (!info.isSuccess || !info.playUrl) {
      throw new Error(info.rejectReason ?? '获取播放链接失败')
    }
    if (info.encryptionInfo?.cenc) {
      if (!nativeAudioCencClassicFileClearAvailable()) {
        throw new Error('汽水 CENC 下载需要更新原生模块')
      }
    }
    // 自动降级成功：把展示档位与预估大小切到实际下载档。
    // task.qualityId 保留用户原始选择（taskKey 稳定），重试时仍从原档重新降级。
    let totalBytes = task.totalBytes
    if (actualQuality !== task.qualityId) {
      const q = song.qualities[actualQuality]
      totalBytes = q?.filesize ?? 0
      patchTask(taskKey, { qualityName: q?.name ?? actualQuality, totalBytes })
    }
    const appleAudio = info.kind === 'apple-hls' ? await import('../../audio/appleMusic') : null
    const apple = appleAudio?.appleAudioSpec(info, song.id)
    const ekey = !apple && info.encryptionInfo?.isEncrypt ? info.encryptionInfo.ekey : undefined
    const cenc = info.encryptionInfo?.cenc

    const s = getSettings().download
    const dir = resolveTaskDownloadDir(defaultDownloadDir(), task, s)
    if (!dir) throw new Error('下载目录非法：子目录解析后超出下载根目录')
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true })

    let baseName = buildFileName(task, s)
    const appleFlac =
      !!apple &&
      s.appleAlacToFlac &&
      (info.codec ? info.codec.toLowerCase() === 'alac' : ['flac', 'hires'].includes(actualQuality))
    const directM4a =
      (!!apple && !appleFlac) ||
      !!cenc ||
      (!apple && !ekey && isDirectM4a(info.playUrl))
    const ext = resolveTrackExtension(actualQuality, task.source, {
      appleStream: !!apple,
      appleFlac,
      appleAlacToFlac: s.appleAlacToFlac,
      codec: info.codec,
      cenc: !!cenc,
      directM4a
    })

    // 跳过已存在文件（对齐 lx download.skipExistFile：>100 字节视为有效文件，直接视为完成）
    if (s.skipExistFile) {
      const existing = join(dir, `${baseName}${ext}`)
      try {
        if (
          existsSync(existing) &&
          statSync(existing).size > 100 &&
          // 加密任务的残留密文同样 >100 字节。只按大小判定，会把上一次解密失败的密文
          // 当成「已下载完成」直接报成功，用户拿到一个打不开的文件却显示下载成功。
          (!ekey || sniffAudioExtension(existing) !== null) &&
          (!appleFlac || sniffAudioExtension(existing) === '.flac')
        ) {
          if (directM4a) await assertClearM4a(existing)
          throwIfAborted(controller.signal)
          patchTask(taskKey, {
            status: 'completed',
            progress: 1,
            speedBytesPerSec: 0,
            filePath: existing
          })
          saveTasks()
          notify()
          return
        }
      } catch {
        /* 无权限/已删除等按不存在处理，继续下载 */
      }
    }

    throwIfAborted(controller.signal)
    let finalPath = ''
    if (appleAudio && apple) {
      stagingPath = join(dir, `.kunyin-audio-${randomUUID()}${ext}`)
      let lastUpdate = 0
      let lastBytes = 0
      await appleAudio.downloadAppleAudio(apple, stagingPath, {
        signal: controller.signal,
        format: appleFlac ? 'flac' : 'm4a',
        onProgress: (downloadedBytes, total) => {
          if (controller.signal.aborted) return
          const now = Date.now()
          if (downloadedBytes && downloadedBytes < total && now - lastUpdate < PROGRESS_INTERVAL_MS)
            return
          patchTask(taskKey, {
            downloadedBytes,
            totalBytes: total,
            progress: total > 0 ? Math.min(0.95, (downloadedBytes / total) * 0.95) : 0,
            speedBytesPerSec:
              lastUpdate && downloadedBytes >= lastBytes
                ? Math.round(((downloadedBytes - lastBytes) * 1000) / Math.max(1, now - lastUpdate))
                : 0
          })
          lastUpdate = now
          lastBytes = downloadedBytes
          notify()
        }
      })
      if (directM4a) await assertClearM4a(stagingPath)
      else if (sniffAudioExtension(stagingPath) !== '.flac')
        throw new Error('Apple Music 无损转换失败')
      throwIfAborted(controller.signal)
      const tag = s.appendQualityTag && appleFlac ? flacQualityTag(stagingPath) : null
      if (tag && !baseName.endsWith(tag)) baseName = `${baseName} ${tag}`
      const existing = join(dir, `${baseName}${ext}`)
      if (s.skipExistFile && appleFlac && sniffAudioExtension(existing) === '.flac') {
        patchTask(taskKey, {
          status: 'completed',
          progress: 1,
          speedBytesPerSec: 0,
          filePath: existing
        })
        saveTasks()
        notify()
        return
      }
    } else {
      // Check and reserve the name together so simultaneous downloads cannot share a .tmp file.
      reservation = reservePath(dir, baseName, ext, { allowExisting: s.overwriteExisting })
      finalPath = reservation.path
      baseName = reservation.baseName
      const tmpPath = `${finalPath}.tmp`
      if (directM4a) stagingPath = tmpPath + '.container'

      // 断点续传：上次中断留下的 tmp 接着写，进度不回零。
      const resumeFrom = existingFileSize(tmpPath)
      if (resumeFrom > 0) {
        patchTask(taskKey, {
          downloadedBytes: resumeFrom,
          progress: totalBytes > 0 ? Math.min(1, resumeFrom / totalBytes) : 0
        })
        notify()
      }
      const nativeCommitted = await downloadToFile(
        taskKey,
        info.playUrl,
        tmpPath,
        stagingPath || finalPath,
        totalBytes,
        controller.signal,
        () => resolveMediaInfo(song, actualQuality),
        resumeFrom
      )
      throwIfAborted(controller.signal)
      if (!nativeCommitted) renameSync(tmpPath, stagingPath || finalPath)
      if (stagingPath) {
        if (cenc) {
          const clearPath = `${stagingPath}.clear`
          try {
            const metadataJson = await nativeAudioCencClassicFileClear(
              stagingPath,
              clearPath,
              cenc.keyHex,
              cenc.kidHex
            )
            if (!metadataJson) throw new Error('Rust 汽水 CENC 文件解密器不可用')
            const clearMetadata = JSON.parse(metadataJson) as {
              sampleFormat?: unknown
              sampleCount?: unknown
              timeScale?: unknown
            }
            if (
              !['mp4a', 'fLaC'].includes(String(clearMetadata.sampleFormat)) ||
              !Number.isSafeInteger(clearMetadata.sampleCount) ||
              Number(clearMetadata.sampleCount) < 1 ||
              !Number.isSafeInteger(clearMetadata.timeScale) ||
              Number(clearMetadata.timeScale) < 1
            ) {
              throw new Error('Rust 返回了无效的汽水 CENC 解密结果')
            }
            await assertClearM4a(clearPath)
            throwIfAborted(controller.signal)
            unlinkSync(stagingPath)
            renameSync(clearPath, stagingPath)
          } catch (error) {
            quarantineCiphertext(stagingPath)
            stagingPath = ''
            throw error
          } finally {
            try {
              unlinkSync(clearPath)
            } catch {
              /* Ignore a missing or already-renamed clear staging file. */
            }
          }
        } else {
          await assertClearM4a(stagingPath)
        }
        throwIfAborted(controller.signal)
        renameSync(stagingPath, finalPath)
        stagingPath = ''
      }
    }

    // 加密流：原地解密 + 容器嗅探修正扩展名
    if (ekey) {
      // Prefer the Rust bounded-buffer path so large encrypted downloads do
      // not require a second full-file Buffer allocation. Older native
      // binaries and unsupported keys retain the proven TypeScript fallback.
      try {
        if (!nativeAudioDecryptQmc2File(finalPath, ekey)) {
          await decryptAudioFile(finalPath, ekey)
        }
      } catch (error) {
        // 解密失败时密文停在最终文件名上，扩展名却写着 .flac/.mp3。密文本身要留着
        // （换对 ekey 还能救回来），但不能顶着音频名冒充一首歌。
        quarantineCiphertext(finalPath)
        throw error
      }
      const actualExt = sniffAudioExtension(finalPath)
      if (actualExt && !finalPath.toLowerCase().endsWith(actualExt)) {
        const renamed = join(dir, `${baseName}${actualExt}`)
        renameSync(finalPath, renamed)
        finalPath = renamed
        // 旧名立刻放开，否则它被永久占住，下次同目录下载会白白跳过一个可用的名字
        reservation?.release()
      }
    }

    // 采样率/位深标记（仅无损）
    if (s.appendQualityTag && !apple) {
      const tag = flacQualityTag(finalPath)
      if (tag && !baseName.endsWith(tag)) {
        const curExt = finalPath.slice(finalPath.lastIndexOf('.'))
        const renamed = join(dir, `${baseName} ${tag}${curExt}`)
        renameSync(finalPath, renamed)
        finalPath = renamed
        baseName = `${baseName} ${tag}`
      }
    }

    // 歌词（写入内嵌标签或保存 .lrc 时获取；失败非致命）
    const needLyricMeta = s.embedLyric
    const needLrcFile = s.saveLrcFile
    let lyric: Lyric | null = null
    if (needLyricMeta || needLrcFile) {
      try {
        lyric = await getSongLyric(song)
      } catch {
        /* 歌词失败不影响下载 */
      }
      throwIfAborted(controller.signal)
    }

    // 封面字节（内嵌标签与整专封面文件复用，避免重复下载；失败非致命）
    const needCover = s.embedCover || (s.saveAlbumCover && !!task.subDir)
    let coverBytes: Buffer | null = null
    if (task.cover && needCover) {
      try {
        const bytes = await requestBuffer(task.cover)
        if (bytes.length) coverBytes = bytes
      } catch {
        coverBytes = null
      }
      throwIfAborted(controller.signal)
    }

    // 内嵌歌词文本（主歌词 + 可选翻译/罗马音/逐字；空时回退主歌词/逐字）
    const embedLyricText =
      needLyricMeta && lyric
        ? buildLyrics(lyric, s.embedLyricLx, s.embedLyricT, s.embedLyricR).trim() ||
          lyric.lrc ||
          lyric.char
        : ''

    // 内嵌标签写入：文件自带标签优先（QQ 解密文件的原容器标签更准），仅补齐缺失字段
    try {
      await fillAudioTags(stagingPath || finalPath, {
        title: task.title,
        artist: task.artist,
        album: task.album,
        ...(task.trackNumber > 0 ? { trackNumber: task.trackNumber } : {}),
        ...(needCover && coverBytes
          ? { pictureData: coverBytes, pictureMimeType: sniffImageMime(coverBytes) }
          : {}),
        ...(embedLyricText ? { lyrics: embedLyricText } : {})
      })
    } catch (e) {
      console.warn(`[download] 标签写入失败（非致命）: ${stagingPath || finalPath}`, e)
    }
    throwIfAborted(controller.signal)

    if (stagingPath) {
      reservation = reservePath(dir, baseName, ext, {
        allowExisting: s.overwriteExisting && !s.skipExistFile
      })
      finalPath = reservation.path
      baseName = reservation.baseName
      renameSync(stagingPath, finalPath)
      stagingPath = ''
    }

    // 保存 .lrc 歌词文件（按设置的编码 utf8/gbk 写出）
    if (needLrcFile && lyric) {
      const lrcText =
        buildLyrics(lyric, s.saveLrcLx, s.saveLrcT, s.saveLrcR).trim() || lyric.lrc || lyric.char
      if (lrcText) {
        try {
          writeFileSync(join(dir, `${baseName}.lrc`), encodeLyric(lrcText, s.lrcFormat))
        } catch {
          /* ignore */
        }
      }
    }

    // 整专封面 first-write-wins（复用已取回的封面字节）
    if (s.saveAlbumCover && task.subDir && coverBytes) {
      if (!albumCoverDirs.has(dir)) {
        albumCoverDirs.add(dir)
        try {
          writeFileSync(join(dir, `cover${sniffImageExt(coverBytes)}`), coverBytes)
        } catch {
          albumCoverDirs.delete(dir)
        }
      }
    }

    patchTask(taskKey, {
      status: 'completed',
      progress: 1,
      speedBytesPerSec: 0,
      filePath: finalPath
    })
    saveTasks()
    notify()
  } catch (e) {
    if (controller.signal.aborted) {
      // 暂停/取消导致的中断，不标记为失败（状态已由 pause/cancel 设定）
    } else {
      patchTask(taskKey, {
        status: 'failed',
        speedBytesPerSec: 0,
        errorMessage: e instanceof Error ? e.message : '下载失败'
      })
      saveTasks()
      notify()
    }
  } finally {
    if (stagingPath) {
      try {
        unlinkSync(stagingPath)
      } catch {
        /* Staging may not have completed when the task was interrupted. */
      }
    }
    // 成功、失败、暂停都要放开名字，否则它被永久占住
    reservation?.release()
    // 同 MV 分支：只删自己这一轮的 controller，别把新一轮的删掉
    if (activeControllers.get(taskKey) === controller) activeControllers.delete(taskKey)
    scheduleNext()
  }
}

/** MV 下载（对应 Android executeVideoDownload）：getMvUrl 取直链 → 下 .mp4，无解密无标签。 */
async function executeVideoDownload(
  task: DownloadTask,
  song: MusicItem,
  controller: AbortController
): Promise<void> {
  const quality = task.qualityId.slice('mv_'.length)
  const provider = getProvider(song.type)
  if (!provider) throw new Error('音源不支持 MV')
  const mv = await provider.getMvUrl(song, quality)
  throwIfAborted(controller.signal)
  if (!mv.playUrl) throw new Error(mv.rejectReason ?? '获取 MV 地址失败')

  // MV 的 subDir 同样要先过滤再校验没跑出下载根目录
  const dir = resolveDownloadDir(defaultDownloadDir(), task.subDir, '')
  if (!dir) throw new Error('下载目录非法：子目录解析后超出下载根目录')
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })

  const baseName = buildFileName(task)
  // 与音频分支同一套：挑名即占用，不删残留 .tmp（那是可续传的进度）
  const reservation = reservePath(dir, baseName, '.mp4', {
    allowExisting: getSettings().download.overwriteExisting
  })
  const finalPath = reservation.path
  const tmpPath = `${finalPath}.tmp`
  try {
    const nativeCommitted = await downloadToFile(
      task.taskKey,
      mv.playUrl,
      tmpPath,
      finalPath,
      task.totalBytes,
      controller.signal,
      async () => {
        const r = await provider.getMvUrl(song, quality)
        return { playUrl: r.playUrl ?? '', isSuccess: !!r.playUrl }
      },
      existingFileSize(tmpPath),
      true
    )
    throwIfAborted(controller.signal)
    // renameSync 在 Windows 上等价于 MOVEFILE_REPLACE_EXISTING，原子替换同名文件，
    // 不需要先 unlink（旧实现在这里静默删掉用户已有的同名文件）
    if (!nativeCommitted) renameSync(tmpPath, finalPath)
  } finally {
    reservation.release()
  }

  patchTask(task.taskKey, {
    status: 'completed',
    progress: 1,
    speedBytesPerSec: 0,
    filePath: finalPath
  })
  saveTasks()
  notify()
}

/** 流式下载到 path，HTTP 失败时刷新一次链接重试。进度节流写入。 */
async function downloadToFile(
  taskKey: string,
  url: string,
  path: string,
  finalPath: string,
  fallbackTotal: number,
  signal: AbortSignal,
  refresh: () => Promise<{ playUrl: string; isSuccess: boolean }>,
  resumeFrom = 0,
  probeUnknownSize = false
): Promise<boolean> {
  let offset = Math.max(0, resumeFrom)
  const nativeSeg = callNativeDownloadRaw(
    'nativeDownloadShouldTrySegmented',
    JSON.stringify({ resumeFrom: offset, fallbackTotal, probeUnknownSize, maxBytes: NATIVE_MAX_FILE_BYTES })
  )
  const tryRanges =
    typeof nativeSeg === 'boolean'
      ? nativeSeg
      : offset === 0 &&
        (fallbackTotal >= MIN_SEGMENTED_BYTES || (fallbackTotal === 0 && probeUnknownSize)) &&
        fallbackTotal <= NATIVE_MAX_FILE_BYTES
  if (tryRanges && (await downloadFreshInRanges(taskKey, url, finalPath, signal))) {
    return true
  }

  // 原生会话只能从 0 开始写（DownloadSession::create 是 create+truncate，没有 seek），
  // 续传一律走 Node 追加写；原生路径每个任务最多尝试一次。
  let nativeTried = false

  for (let attempt = 0; ; attempt++) {
    const { resp, offset: startAt } = await openStream(url, offset, refresh, signal)
    if (!resp.ok || !resp.body) throw new Error(`HTTP ${resp.status}`)
    offset = startAt

    const contentLength = Number(resp.headers.get('content-length')) || 0
    // 206 的 content-length 只是剩余部分，总大小要加上已经下好的偏移
    const total =
      offset > 0 && contentLength > 0 ? offset + contentLength : contentLength || fallbackTotal
    if (total > 0) patchTask(taskKey, { totalBytes: total })

    const body = resp.body as Parameters<typeof Readable.fromWeb>[0]

    if (offset === 0 && !nativeTried) {
      nativeTried = true
      const nativeId = nativeDownloadCreate(path, finalPath, NATIVE_MAX_FILE_BYTES)
      if (nativeId !== null) {
        const failure = await writeViaNative(nativeId, body, taskKey, total, signal)
        if (!failure) return true
        if (signal.aborted) {
          // 取消/暂停必须释放原生会话，否则 Rust 侧文件句柄和 temp 一直挂到进程退出。
          // 但不能直接 nativeDownloadAbort：它会把 temp_path 一起删掉，而 pauseTask 之后
          // resumeTask 要靠残留 .tmp 续传（见 resumeTask 的注释）。所以走抢救路径：
          // 先挪走 .tmp → abort（找不到 temp，只关句柄）→ 再挪回来。
          recoverNativeTemp(nativeId, path)
          throw failure
        }
        // 写失败不能 abort：abort 会连 .tmp 一起删掉，已下的字节全丢。
        const recovered = recoverNativeTemp(nativeId, path)
        if (recovered === 0 || attempt >= MAX_RESUME_ATTEMPTS) throw failure
        offset = recovered
        continue
      }
    }

    try {
      await writeViaNode(path, body, taskKey, total, signal, offset)
      return false
    } catch (error) {
      if (signal.aborted) throw error
      const written = existingFileSize(path)
      if (written === 0 || attempt >= MAX_RESUME_ATTEMPTS) throw error
      // 断流：已下的字节留在 .tmp，下一轮带 Range 接着写
      offset = written
    }
  }
}

/** Parallel parts are discarded on interruption. Only the sequential .tmp can be resumed. */
async function downloadFreshInRanges(
  taskKey: string,
  url: string,
  finalPath: string,
  signal: AbortSignal
): Promise<boolean> {
  throwIfAborted(signal)
  const reset = (): void => {
    patchTask(taskKey, { downloadedBytes: 0, progress: 0, speedBytesPerSec: 0 })
  }
  const detach = onAbortSignal(signal, reset)
  let committed = false
  let lastTick = Date.now()
  let lastBytes = 0
  try {
    committed = await trySegmentedDownload({
      url,
      finalPath,
      maxBytes: NATIVE_MAX_FILE_BYTES,
      signal,
      request: (signal, headers) =>
        requestRaw(url, {
          timeout: 60000,
          idleTimeout: 30000,
          signal,
          headers,
          redirect: 'manual'
        }),
      onBytes: (written, total) => {
        const now = Date.now()
        if (written !== total && now - lastTick < PROGRESS_INTERVAL_MS) return
        patchTask(taskKey, {
          totalBytes: total,
          progress: written / total,
          downloadedBytes: written,
          speedBytesPerSec: Math.round(((written - lastBytes) * 1000) / Math.max(1, now - lastTick))
        })
        lastTick = now
        lastBytes = written
        notify()
      }
    })
    return committed
  } finally {
    detach()
    if (!committed && !signal.aborted) {
      reset()
      notify()
    }
  }
}

/**
 * 已有文件大小。只认普通文件（statSync().isFile()），目录/软链/无权限一律 0，
 * 免得把同名目录当成「下了一半的文件」去追加写。
 */
function existingFileSize(path: string): number {
  try {
    const st = statSync(path)
    return st.isFile() ? st.size : 0
  } catch {
    return 0
  }
}

/** 一次拉流的结果：offset 是本次真正从哪个字节开始写（服务端忽略 Range 时会退回 0） */
interface StreamResponse {
  resp: Awaited<ReturnType<typeof requestRaw>>
  offset: number
}

/**
 * 发起一次下载请求。offset > 0 时带 Range 头续传。
 * 服务端回 200 而不是 206，说明它忽略了 Range——只能从 0 重写，否则文件会错位。
 */
async function openStream(
  url: string,
  offset: number,
  refresh: () => Promise<{ playUrl: string; isSuccess: boolean }>,
  signal: AbortSignal
): Promise<StreamResponse> {
  const fetchOnce = async (target: string): Promise<StreamResponse> => {
    const resp = await requestRaw(target, {
      timeout: 60000,
      // 不传 signal 的话，暂停时这一段「等响应头」不会被掐断，要等满整体超时才回来，
      // 回来后还会因为 signal.aborted 白跑一趟
      signal,
      // 响应头到了却不发 body 是限流的典型表现：正常音源的分块间隔远小于 30s，
      // 30s 一个字节都没有基本可以判定被限流或连接已断，直接中断交给上层按 Range 续传
      idleTimeout: 30000,
      ...(offset > 0 ? { headers: { Range: `bytes=${offset}-` } } : {})
    })
    if (!resp.ok || !resp.body) return { resp, offset }
    return { resp, offset: resp.status === 206 ? offset : 0 }
  }
  const first = await fetchOnce(url)
  if (first.resp.ok && first.resp.body) return first
  const refreshed = await refresh()
  if (refreshed.isSuccess && refreshed.playUrl) return fetchOnce(refreshed.playUrl)
  return first
}

/** 原生写入。成功返回 null，失败返回错误——这里不 abort，调用方要先抢救 .tmp */
async function writeViaNative(
  nativeId: number,
  body: Parameters<typeof Readable.fromWeb>[0],
  taskKey: string,
  total: number,
  signal: AbortSignal
): Promise<Error | null> {
  const nodeStream = Readable.fromWeb(body)
  let lastTick = Date.now()
  let lastBytes = 0
  try {
    for await (const rawChunk of nodeStream) {
      if (signal.aborted) throw new Error('下载已取消')
      const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk)
      const progress = nativeDownloadWrite(nativeId, chunk)
      if (!progress) throw new Error('Rust 下载写入失败')
      const now = Date.now()
      if (now - lastTick < PROGRESS_INTERVAL_MS) continue
      const speed = Math.round(((progress.writtenBytes - lastBytes) * 1000) / (now - lastTick))
      patchTask(taskKey, {
        progress: total > 0 ? Math.min(1, progress.writtenBytes / total) : 0,
        speedBytesPerSec: speed,
        downloadedBytes: progress.writtenBytes
      })
      notify()
      lastTick = now
      lastBytes = progress.writtenBytes
    }
    const committed = nativeDownloadCommit(nativeId)
    if (!committed) throw new Error('Rust 下载提交失败')
    patchTask(taskKey, {
      progress: 1,
      downloadedBytes: committed.writtenBytes,
      speedBytesPerSec: 0
    })
    return null
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error))
  }
}

/** Node 直写。offset > 0 必须用 'a' 追加，'w' 会把已经下好的字节截断掉 */
async function writeViaNode(
  path: string,
  body: Parameters<typeof Readable.fromWeb>[0],
  taskKey: string,
  total: number,
  signal: AbortSignal,
  offset: number
): Promise<void> {
  const ws = createWriteStream(path, { flags: offset > 0 ? 'a' : 'w' })
  // Web ReadableStream → Node Readable
  const nodeStream = Readable.fromWeb(body)
  let downloaded = offset
  let lastTick = Date.now()
  let lastBytes = offset
  nodeStream.on('data', (chunk: Buffer) => {
    downloaded += chunk.length
    const now = Date.now()
    if (now - lastTick < PROGRESS_INTERVAL_MS) return
    const speed = Math.round(((downloaded - lastBytes) * 1000) / (now - lastTick))
    patchTask(taskKey, {
      progress: total > 0 ? Math.min(1, downloaded / total) : 0,
      speedBytesPerSec: speed,
      downloadedBytes: downloaded
    })
    notify()
    lastTick = now
    lastBytes = downloaded
  })
  await pipeline(nodeStream, ws, { signal })
  patchTask(taskKey, { progress: 1, downloadedBytes: downloaded, speedBytesPerSec: 0 })
}

/**
 * 原生写失败后抢救已写入的字节。abort() 会删除它自己的 temp_path，
 * 所以先把 .tmp 改名挪走 → abort（找不到 temp，只关句柄）→ 挪回来，
 * 再以磁盘上的真实大小为准续传（原生缓冲未必全落盘，不能信它报的 writtenBytes）。
 */
function recoverNativeTemp(nativeId: number, tmpPath: string): number {
  const parked = `${tmpPath}.partial`
  try {
    renameSync(tmpPath, parked)
  } catch {
    nativeDownloadAbort(nativeId)
    return 0
  }
  nativeDownloadAbort(nativeId)
  try {
    renameSync(parked, tmpPath)
  } catch {
    return 0
  }
  return existingFileSize(tmpPath)
}

/** 取歌词（供内嵌标签 / .lrc 文件）。走 Provider.getLyric，全空返回 null。 */
async function getSongLyric(item: MusicItem): Promise<Lyric | null> {
  const { getProvider } = await import('../../providers')
  const lyric = await getProvider(item.type)?.getLyric(item)
  if (!lyric) return null
  if (
    !lyric.ttml &&
    !lyric.lrc &&
    !lyric.trans &&
    !lyric.roma &&
    !lyric.char &&
    !lyric.chroma &&
    !lyric.phonetic
  )
    return null
  return lyric
}

// —— 队列控制 ——
function applyTransition(taskKey: string, action: 'pause' | 'resume' | 'retry'): void {
  const t = tasks.get(taskKey)
  if (!t) return
  const raw = callNativeDownloadRaw(
    'nativeDownloadPlanTaskTransition',
    t.status,
    action
  )
  const planned = typeof raw === 'string'
    ? (JSON.parse(raw) as { changed: boolean; patch: Partial<DownloadTask> | null })
    : action === 'pause'
      ? t.status === 'downloading' || t.status === 'waiting'
        ? { changed: true, patch: { status: 'paused', speedBytesPerSec: 0 } as Partial<DownloadTask> }
        : { changed: false, patch: null }
      : action === 'resume'
        ? t.status === 'paused'
          ? { changed: true, patch: { status: 'waiting', speedBytesPerSec: 0 } as Partial<DownloadTask> }
          : { changed: false, patch: null }
        : t.status === 'failed'
          ? {
              changed: true,
              patch: { status: 'waiting', speedBytesPerSec: 0, errorMessage: '' } as Partial<DownloadTask>
            }
          : { changed: false, patch: null }
  if (planned.changed && planned.patch) {
    patchTask(taskKey, planned.patch)
    saveTasks()
    notify()
  }
}

export function pauseTask(taskKey: string): void {
  activeControllers.get(taskKey)?.abort()
  activeControllers.delete(taskKey)
  applyTransition(taskKey, 'pause')
  scheduleNext()
}

export function resumeTask(taskKey: string): void {
  applyTransition(taskKey, 'resume')
  scheduleNext()
}

export function retryTask(taskKey: string): void {
  applyTransition(taskKey, 'retry')
  scheduleNext()
}

export function removeTask(taskKey: string, deleteFile = false): void {
  activeControllers.get(taskKey)?.abort()
  activeControllers.delete(taskKey)
  const t = tasks.get(taskKey)
  if (t && deleteFile && t.filePath) {
    try {
      unlinkSync(t.filePath)
    } catch {
      /* ignore */
    }
    // .tmp 不依赖最终文件是否存在：暂停/失败/等待中的任务可能只留下临时文件，一并清掉。
    try {
      unlinkSync(`${t.filePath}.tmp`)
    } catch {
      /* ignore */
    }
  }
  tasks.delete(taskKey)
  songCache.delete(taskKey)
  saveTasks()
  notify()
}

export function clearCompleted(): void {
  for (const [key, t] of tasks) {
    if (t.status === 'completed') {
      tasks.delete(key)
      songCache.delete(key)
    }
  }
  saveTasks()
  notify()
}

// —— 持久化（防抖 500ms，含整条 MusicItem 以便重启恢复）——
interface PersistedTask {
  task: DownloadTask
  songJson: string
}

function writeTasks(): void {
  try {
    const persisted: PersistedTask[] = [...tasks.values()].map((task) => ({
      task,
      songJson: JSON.stringify(songCache.get(task.taskKey) ?? null)
    }))
    const path = tasksFile()
    // 先写 .tmp 再 rename：进程在写一半时被杀，也不会留下半截 JSON 让下次启动读崩
    const tmp = `${path}.tmp`
    writeFileSync(tmp, JSON.stringify(persisted), 'utf-8')
    renameSync(tmp, path)
  } catch {
    /* ignore */
  }
}

function saveTasks(): void {
  if (saveTimer) clearTimeout(saveTimer)
  saveTimer = setTimeout(writeTasks, 500)
}

/**
 * 立即落盘并取消待执行的防抖。saveTasks 有 500ms 防抖，退出时若不 flush，
 * 最后一次状态变更会直接丢掉（刚点完暂停就退出，重开后任务又变回下载中）。
 */
export function flushDownloadTasks(): void {
  if (saveTimer) {
    clearTimeout(saveTimer)
    saveTimer = null
  }
  writeTasks()
}

// 退出钩子注册在本模块内，避免改动下载域之外的启动代码
app.on('will-quit', flushDownloadTasks)

/** 启动时载入（DOWNLOADING 恢复为 WAITING），并继续等待中的任务。 */
export function loadTasks(): void {
  try {
    const path = tasksFile()
    if (!existsSync(path)) return
    const raw = readFileSync(path, 'utf-8')
    if (!raw.trim()) return
    const persisted = JSON.parse(raw) as PersistedTask[]
    for (const p of persisted) {
      const normalizedRaw = callNativeDownloadRaw(
        'nativeDownloadPlanLoadTasks',
        JSON.stringify([p.task])
      )
      const t = (
        typeof normalizedRaw === 'string'
          ? (JSON.parse(normalizedRaw) as DownloadTask[])[0]
          : p.task.status === 'downloading'
            ? { ...p.task, status: 'waiting' as const, progress: 0, downloadedBytes: 0 }
            : p.task
      ) as DownloadTask
      tasks.set(t.taskKey, t)
      if (p.songJson && p.songJson !== 'null') {
        try {
          songCache.set(t.taskKey, JSON.parse(p.songJson) as MusicItem)
        } catch {
          /* skip */
        }
      }
    }
    notify()
    scheduleNext()
  } catch {
    /* ignore */
  }
}

/** 校验任务文件仍存在（清理已被外部删除的 completed 任务的 filePath 展示）。 */
export function verifyCompletedFiles(): void {
  let changed = false
  for (const [key, t] of tasks) {
    // existsSync 已经判定文件不在了，再 statSync 一次只会拿到同样的结果：
    // 旧实现靠它抛出的异常来决定改不改，而那个异常与 existsSync 的 false 是同一件事。
    if (t.status === 'completed' && t.filePath && !existsSync(t.filePath)) {
      tasks.set(key, { ...t, filePath: '' })
      changed = true
    }
  }
  if (changed) {
    // filePath 是要落盘的字段：只 notify 不 save，重启后旧路径又被读回来
    saveTasks()
    notify()
  }
}
