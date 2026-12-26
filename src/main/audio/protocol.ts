/**
 * 自定义协议音频流 `kunyin://`（替代 127.0.0.1 HTTP 代理）。
 *
 * 相比开本地端口：不占 TCP 端口、不暴露给其它进程、生命周期随 app、CSP 只需放行 scheme。
 * protocol.handle 收到 <audio> 的请求（含 Range），向上游取流、必要时边下边解密（QQ mflac ekey），
 * 返回带 Content-Range 的 Response——媒体 seek 靠 206 分段。
 *
 * 用法：
 * - 主进程 app ready 前调 registerAudioScheme()（注册特权 scheme）；
 * - app ready 后调 installAudioProtocol()（挂 handler）；
 * - 业务侧 registerAudioStream(spec) 拿 `kunyin://stream/<token>` 喂 <audio>。
 */
import { protocol, net, session } from 'electron'
import { randomBytes } from 'node:crypto'
import { createReadStream, statSync } from 'node:fs'
import { extname } from 'node:path'
import { Readable } from 'node:stream'
import { createAudioDecryptor, type AudioDecryptor } from '../crypto/decryptor'
import { onAbortSignal, watchBody, watchResponseBody } from '../net/abortable'
import { parseContentRange, strongEtag } from '../net/contentRange'
import { probeAv3aAudio } from './av3aProbe'
import { PlaybackPrefetch } from './prefetch'
import {
  nativeAudioCencClassicMoovClear,
  nativeAudioCencClassicRangeDecrypt,
  nativeAudioCencClassicSamplesForRange,
  nativeAudioCencClassicSessionClose,
  nativeAudioCencClassicSessionCreate,
  nativeAudioCencClassicSessionInfo,
  nativeAudioDecryptQmc2Chunk,
  nativeAudioStreamClose,
  nativeAudioStreamCreate,
  nativeAudioStreamDecrypt,
  nativeRemotePlaybackShadowClose,
  nativeRemotePlaybackShadowCreate,
  nativeRemotePlaybackShadowReceiveChunk,
  nativeRemotePlaybackShadowUpdateResponse,
  nativeRemoteStreamNegotiateFormat,
  nativeRemoteStreamPlanRange
} from '../native/bridge-runtime.js'
import { callNativeStreamRaw } from './stream-dispatch.js'

/**
 * 注册给 `kunyin://` 的单条音频流描述。
 * 远程 URL 和本地文件路径互斥；可选 ekey 指示主进程按 Range 偏移流式解密。
 */
export interface AudioStreamSpec {
  /** 远程直链；与 filePath 二选一 */
  url?: string
  /** 本地音频文件绝对路径（「添加本地歌曲」），直接 fs 流式读取 */
  filePath?: string
  /** 上游请求头（Referer/UA/Cookie 等） */
  headers?: Record<string, string>
  /** 加密流的 ekey，非空时边下边解密（QQ mflac/mgg QMC2） */
  ekey?: string
  /** 汽水 CENC AES-CTR envelope. ClearKey is retained only until the native session opens. */
  cenc?: { keyHex: string; kidHex?: string }
  contentType?: string
}

type RegisteredAudioStreamSpec = Omit<AudioStreamSpec, 'cenc'> & {
  cenc?: { kidHex?: string }
}

interface CencMdatRange {
  offset: number
  length: number
}

interface NativeCencSampleRange {
  sampleIndex: number
  offset: number
  length: number
}

interface NativeCencClassicInfo {
  sampleFormat: string
  timeScale: number
  sampleCount: number
  durationTicks: number
}

interface CencProtocolSession {
  nativeSessionId: string
  fileSize: number
  moovOffset: number
  moovClear: Buffer
  psshRanges: Array<{ offset: number; length: number }>
  validator?: { etag?: string; lastModified?: string }
  samplesInfo: NativeCencClassicInfo
}

interface CencRepresentationValidator {
  etag?: string
  lastModified?: string
}

/** 本地文件扩展名 → Content-Type（<audio> 靠它选解码器） */
const LOCAL_MIME: Record<string, string> = {
  '.mp3': 'audio/mpeg',
  '.flac': 'audio/flac',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.ogg': 'audio/ogg',
  '.opus': 'audio/ogg',
  '.wma': 'audio/x-ms-wma',
  '.ape': 'audio/x-ape'
}

/** 部分 CDN 会把 FLAC 错标为 audio/mpeg；远程 URL 后缀比上游 Content-Type 更可信。 */
const REMOTE_MIME: Record<string, string> = {
  ...LOCAL_MIME,
  '.mflac': 'audio/flac',
  '.mgg': 'audio/mpeg'
}

function mimeFromUrl(url: string): string | undefined {
  const native = callNativeStreamRaw('nativeStreamProtocolMimeFromUrl', url)
  if (typeof native === 'string' && native) return native
  try {
    const pathname = new URL(url).pathname.toLowerCase()
    const dot = pathname.lastIndexOf('.')
    return dot >= 0 ? REMOTE_MIME[pathname.slice(dot)] : undefined
  } catch {
    return undefined
  }
}

/**
 * 解析 Range 头，返回可满足的字节闭区间。
 * - null：无 Range 或语法认不出来 → 按整文件回 200；
 * - 'unsatisfiable'：语法合法但不可满足 → 回 416；
 * - 其余为 [start, end]（含 end）→ 回 206。
 *
 * 后缀区间 bytes=-N 此前完全不认，会被静默当成整文件返回；
 * 倒置区间（如 bytes=100-50）会一路走到 createReadStream 抛 ERR_OUT_OF_RANGE。
 */
export function resolveLocalRange(
  range: string | null,
  size: number
): { start: number; end: number } | 'unsatisfiable' | null {
  const rawNative = callNativeStreamRaw('nativeStreamProtocolResolveLocalRange', range, size)
  if (typeof rawNative === 'string') {
    const parsed = JSON.parse(rawNative) as { kind: string; start?: number; end?: number }
    if (parsed.kind === 'range') return { start: parsed.start ?? 0, end: parsed.end ?? 0 }
    if (parsed.kind === 'unsatisfiable') return 'unsatisfiable'
    return null
  }
  if (!range) return null
  const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim())
  if (!m || (!m[1] && !m[2])) return null
  let start: number
  let end: number
  if (!m[1]) {
    // bytes=-N：只要末尾 N 字节
    start = Math.max(0, size - parseInt(m[2], 10))
    end = size - 1
  } else {
    start = parseInt(m[1], 10)
    end = m[2] ? Math.min(parseInt(m[2], 10), size - 1) : size - 1
  }
  if (start >= size || end < start) return 'unsatisfiable'
  return { start, end }
}

/** 本地文件响应：fs.createReadStream + 手工 206 Range（seek 全靠它） */
export function serveLocalFile(filePath: string, range: string | null): Response {
  let fileSize: number
  try {
    fileSize = statSync(filePath).size
  } catch {
    return new Response(null, { status: 404 })
  }
  const planRaw = callNativeStreamRaw(
    'nativeStreamProtocolLocalFilePlan',
    filePath,
    true,
    fileSize,
    range
  )
  if (typeof planRaw === 'string') {
    const plan = JSON.parse(planRaw) as {
      status: number
      headers: Record<string, string>
      kind: string
      start?: number
      end?: number
    }
    const headers = new Headers(plan.headers)
    if (plan.kind !== 'stream' || plan.start === undefined || plan.end === undefined) {
      return new Response(null, { status: plan.status, headers })
    }
    const file = createReadStream(filePath, { start: plan.start, end: plan.end })
    const body = watchBody(Readable.toWeb(file) as ReadableStream<Uint8Array>, {
      idleTimeout: 0,
      onInterrupt: () => file.destroy()
    })
    return new Response(body as BodyInit, { status: plan.status, headers })
  }
  return serveLocalFileLegacy(filePath, range)
}

function serveLocalFileLegacy(filePath: string, range: string | null): Response {
  let size: number
  try {
    size = statSync(filePath).size
  } catch {
    return new Response(null, { status: 404 })
  }
  const mime = LOCAL_MIME[extname(filePath).toLowerCase()] ?? 'application/octet-stream'
  const headers = new Headers({
    'Access-Control-Allow-Origin': '*',
    'Accept-Ranges': 'bytes',
    'Content-Type': mime
  })
  if (size === 0) {
    // 空文件：end 会算成 -1，createReadStream 直接抛 ERR_OUT_OF_RANGE。
    if (range) {
      headers.set('Content-Range', 'bytes */0')
      return new Response(null, { status: 416, headers })
    }
    headers.set('Content-Length', '0')
    return new Response(null, { status: 200, headers })
  }
  const parsed = resolveLocalRange(range, size)
  if (parsed === 'unsatisfiable') {
    headers.set('Content-Range', `bytes */${size}`)
    return new Response(null, { status: 416, headers })
  }
  const start = parsed ? parsed.start : 0
  const end = parsed ? parsed.end : size - 1
  const status = parsed ? 206 : 200
  if (parsed) headers.set('Content-Range', `bytes ${start}-${end}/${size}`)
  headers.set('Content-Length', String(end - start + 1))
  const file = createReadStream(filePath, { start, end })
  const body = watchBody(Readable.toWeb(file) as ReadableStream<Uint8Array>, {
    idleTimeout: 0,
    onInterrupt: () => file.destroy()
  })
  return new Response(body as BodyInit, { status, headers })
}

const SCHEME = 'kunyin'
const MAX_ENTRIES = 64
const registry = new Map<string, RegisteredAudioStreamSpec>()
const cencSecrets = new Map<string, string>()
const cencSessions = new Map<string, Promise<CencProtocolSession>>()
const MAX_CENC_MOOV_BYTES = 16 * 1024 * 1024
const MAX_CENC_TOP_LEVEL_BOXES = 4096
const MAX_CENC_RESPONSE_BYTES = 4 * 1024 * 1024
const CENC_OUTPUT_CHUNK_BYTES = 256 * 1024
let activePrefetch: { token: string; session: PlaybackPrefetch | null } | undefined

function prefetchFor(token: string, spec: RegisteredAudioStreamSpec): PlaybackPrefetch | null {
  if (activePrefetch?.token !== token) {
    activePrefetch?.session?.close()
    activePrefetch = {
      token,
      session:
        spec.url && !spec.filePath && !spec.ekey && !spec.cenc
          ? new PlaybackPrefetch(spec.url, (url, init) => net.fetch(url, init))
          : null
    }
  }
  return activePrefetch.session
}

const CACHE_BYPASS_HEADERS = [
  'If-Range',
  'If-Match',
  'If-None-Match',
  'If-Modified-Since',
  'If-Unmodified-Since',
  'Cache-Control'
]

function fromPrefetch(
  prefetch: PlaybackPrefetch,
  range: string | null,
  signal: AbortSignal
): Response | undefined {
  const metadata = prefetch.metadata
  if (!metadata || !range) return
  const resolved = resolveLocalRange(range, metadata.total)
  if (!resolved || resolved === 'unsatisfiable') return
  const { start, end } = resolved
  const body = prefetch.read(start, end, signal)
  if (!body) return
  return new Response(body as BodyInit, {
    status: 206,
    headers: {
      'Access-Control-Allow-Origin': '*',
      'Accept-Ranges': 'bytes',
      'Content-Type': metadata.contentType,
      'Content-Length': String(end - start + 1),
      'Content-Range': `bytes ${start}-${end}/${metadata.total}`
    }
  })
}

/**
 * 等响应头的超时（ms）。只覆盖「建连 + 收到响应头」这一段，不限制后续流式传输，
 * 否则长音频播到一半会被掐断。
 *
 * 没有它的话：上游 CDN 挂住连接却不响应时 net.fetch 的 await 永不落地，
 * handler 永不返回，DevTools 里那条请求就永远停在「待处理」，播放彻底卡死。
 */
const UPSTREAM_HEADER_TIMEOUT = 20_000

/**
 * 上游请求 UA：对齐真实浏览器。部分 CDN/WAF 会把裸 `Mozilla/5.0` 当机器人，
 * 表现为连接后长期不给响应头（upstream header timeout），浏览器带完整 UA 则秒回。
 */
const UPSTREAM_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'

/** 限定到可能是 AV3A 的明文档位，使用正式播放器的网络栈与请求 UA。 */
export function probeUnsupportedAv3a(
  url: string,
  source: string,
  quality: string,
  playbackSignal?: AbortSignal
): Promise<boolean> | undefined {
  if (!requiresAv3aProbe(url, source, quality)) return undefined
  return probeAv3aAudio((headers, signal) =>
    fetchUpstreamOnce(
      normalizeUpstreamUrl(url),
      { 'User-Agent': UPSTREAM_UA, ...headers },
      playbackSignal ? AbortSignal.any([signal, playbackSignal]) : signal
    )
  )
}

export function requiresAv3aProbe(url: string, source: string, quality: string): boolean {
  const native = callNativeStreamRaw('nativeStreamProtocolRequiresAv3aProbe', url, source, quality)
  if (typeof native === 'boolean') return native
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return false
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false
  const panoramic = source === 'wy' && (quality === 'atmos' || quality === 'atmos_plus')
  return panoramic || parsed.pathname.toLowerCase().endsWith('.av3a')
}

/**
 * 快速失败且值得重试的网络错误：多见于 VPN/代理切换节点、Wi-Fi 切换的瞬间，
 * Chromium 会把在飞请求判死（ERR_NETWORK_CHANGED），等网络落定后重发一般就通。
 */
const RETRYABLE_NET_ERRORS = [
  'ERR_NETWORK_CHANGED',
  'ERR_CONNECTION_RESET',
  'ERR_CONNECTION_CLOSED'
]
/** 网络抖动重试前的等待（ms）：给系统留出路由/适配器切换完成的时间 */
const NET_RETRY_DELAY = 800

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/** 等响应头超时。单独建类型：它和 RETRYABLE_NET_ERRORS 一样值得清池重试，但对外要报 504 而非 502。 */
class HeaderTimeoutError extends Error {
  constructor() {
    super('upstream header timeout')
    this.name = 'HeaderTimeoutError'
  }
}

function legacyRetryDecision(
  url: string,
  e: unknown,
  signalAborted: boolean,
  attempt: number
): { action: string; status?: number; reason?: string; retryUrl?: string; clearDnsCache?: boolean; delayMs?: number } {
  if (signalAborted || (e as Error)?.name === 'AbortError') return { action: 'aborted', status: 499 }
  if (!isRetryable(e)) return { action: 'fail', status: 502, reason: 'not_retryable' }
  if (attempt === 0) {
    const headerTimeout = e instanceof HeaderTimeoutError
    return {
      action: 'retry',
      retryUrl: headerTimeout ? (httpsUpgrade(url) ?? url) : url,
      clearDnsCache: headerTimeout,
      delayMs: NET_RETRY_DELAY
    }
  }
  return e instanceof HeaderTimeoutError
    ? { action: 'fail', status: 504, reason: 'header_timeout' }
    : { action: 'fail', status: 502, reason: 'retry_failed' }
}

function legacyUpstreamRequestSetup(
  range: string | null,
  specHeaders: Record<string, string>,
  requestHeaders: Headers
): { headers: Record<string, string>; upstreamStart: number | null; canServeFromPrefetch: boolean } {
  const headers: Record<string, string> = { 'User-Agent': UPSTREAM_UA, ...specHeaders }
  const upstreamStart = range ? parseRangeStart(range) : 0
  if (range) headers['Range'] = range
  const canServeFromPrefetch = !CACHE_BYPASS_HEADERS.some((header) => requestHeaders.has(header))
  return { headers, upstreamStart, canServeFromPrefetch }
}

function isRetryable(e: unknown): boolean {
  if (e instanceof HeaderTimeoutError) return true
  const msg = e instanceof Error ? e.message : String(e)
  return RETRYABLE_NET_ERRORS.some((code) => msg.includes(code))
}

/**
 * QQ 下发的加密音频地址仍常是 http://music.tc.qq.com。
 * 该域名的 HTTP 路由可能优先命中不可用的 IPv6 CDN 节点，表现为连接建立后长期收不到响应头；
 * 同一资源走 HTTPS 会重新选路且 QQ CDN 原生支持 Range，因此在进入解密代理前统一升级。
 */
function normalizeUpstreamUrl(raw: string): string {
  try {
    const url = new URL(raw)
    if (url.protocol === 'http:' && /(^|\.)music\.tc\.qq\.com$/i.test(url.hostname)) {
      url.protocol = 'https:'
      return url.toString()
    }
  } catch {
    // 非法 URL 交给 net.fetch 按原错误处理
  }
  return raw
}

/** http → https 升级（用于等响应头超时后的换路重试）；非 http 或非法 URL 返回 null。 */
function httpsUpgrade(raw: string): string | null {
  try {
    const url = new URL(raw)
    if (url.protocol !== 'http:') return null
    url.protocol = 'https:'
    return url.toString()
  } catch {
    return null
  }
}

/**
 * 单次上游取流，带「等响应头」超时：
 * - rendererSignal（<audio> 的取消）必须联动到上游，否则 seek/换歌后主进程侧连接
 *   继续在后台拉完整个文件，孤儿连接攒满连接池后新请求就发不出去；
 * - 超时只掐「等响应头」这一段，拿到响应头后立刻解除，不影响后面的流式传输——
 *   否则长音频播到一半会被掐断；
 * - 传输结束后解绑取消监听，避免在连续 Range 请求间保留旧连接。
 */
async function fetchUpstreamOnce(
  url: string,
  headers: Record<string, string>,
  rendererSignal: AbortSignal
): Promise<Response> {
  const abort = new AbortController()
  const detach = onAbortSignal(rendererSignal, () => abort.abort())
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    abort.abort()
  }, UPSTREAM_HEADER_TIMEOUT)
  try {
    // net.fetch 走 Electron 网络栈（遵循代理/证书设置），比全局 fetch 更合适
    const response = await net.fetch(url, { headers, signal: abort.signal })
    if (!response.body) detach()
    return watchResponseBody(response, {
      idleTimeout: 0,
      signal: rendererSignal,
      onInterrupt: () => abort.abort(),
      onSettled: detach
    })
  } catch (e) {
    detach()
    if (timedOut && !rendererSignal.aborted) throw new HeaderTimeoutError()
    throw e
  } finally {
    clearTimeout(timer)
  }
}

export function fetchNativeAudioRange(
  url: string,
  headers: Record<string, string>,
  signal: AbortSignal
): Promise<Response> {
  return fetchUpstreamOnce(normalizeUpstreamUrl(url), { 'User-Agent': UPSTREAM_UA, ...headers }, signal)
}

/**
 * 解析 Range 头的起始偏移。
 * - 无 Range → 0（上游会从文件头开始给整段数据）；
 * - `bytes=N-` / `bytes=N-M` → N；
 * - 后缀区间 `bytes=-N`（只要文件末尾 N 字节）→ null：这段数据在文件里的真实偏移
 *   只有上游知道，本地按 0 记账会让影子缓存命中错位数据；
 * - 其它无法识别的形式 → null（宁可不动缓存，也不要写错位）。
 */
function parseRangeStart(range: string | null): number | null {
  if (!range) return 0
  const m = /^bytes=(\d+)-/.exec(range.trim())
  return m ? parseInt(m[1], 10) : null
}

function parseCencHex(value: string, label: string): Buffer {
  if (!/^[0-9a-fA-F]{32}$/.test(value)) throw new Error(`汽水音频 ${label} 必须为 128 位十六进制`)
  return Buffer.from(value, 'hex')
}

function readCencBoxHeader(bytes: Buffer, offset: number, fileSize: number): {
  type: string
  size: number
  headerSize: number
} {
  if (offset < 0 || offset + 8 > fileSize || bytes.length < 8) {
    throw new Error('CENC MP4 box header truncated')
  }
  const size32 = bytes.readUInt32BE(0)
  const type = bytes.toString('ascii', 4, 8)
  let size: number
  let headerSize = 8
  if (size32 === 1) {
    if (bytes.length < 16) throw new Error('CENC MP4 extended box header truncated')
    const wideSize = bytes.readBigUInt64BE(8)
    if (wideSize > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('CENC MP4 box is too large')
    size = Number(wideSize)
    headerSize = 16
  } else if (size32 === 0) {
    size = fileSize - offset
  } else {
    size = size32
  }
  if (size < headerSize || !Number.isSafeInteger(offset + size) || offset + size > fileSize) {
    throw new Error('CENC MP4 box size is invalid')
  }
  return { type, size, headerSize }
}

async function fetchCencRange(
  spec: RegisteredAudioStreamSpec,
  start: number,
  end: number,
  signal: AbortSignal,
  expectedTotal?: number,
  validator?: CencRepresentationValidator
): Promise<{ bytes: Buffer; total: number; validator?: CencRepresentationValidator }> {
  if (
    !spec.url ||
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start < 0 ||
    end < start ||
    end - start + 1 > MAX_CENC_MOOV_BYTES
  ) {
    throw new Error('CENC 音频范围无效')
  }
  const headers: Record<string, string> = {
    'User-Agent': UPSTREAM_UA,
    ...(spec.headers ?? {}),
    Range: `bytes=${start}-${end}`
  }
  if (validator?.etag) headers['If-Range'] = validator.etag
  else if (validator?.lastModified) headers['If-Range'] = validator.lastModified
  const response = await fetchUpstreamOnce(normalizeUpstreamUrl(spec.url), headers, signal)
  if (response.status !== 206 || !response.body) {
    void response.body?.cancel().catch(() => {})
    throw new Error('汽水音频服务器未提供有效的字节范围')
  }
  const segment = parseContentRange(response.headers.get('content-range'))
  if (
    !segment ||
    segment.start !== start ||
    segment.end !== end ||
    (expectedTotal !== undefined && segment.total !== expectedTotal)
  ) {
    void response.body.cancel().catch(() => {})
    throw new Error('汽水音频返回了不匹配的字节范围')
  }
  const responseEtag = response.headers.get('etag')
  const responseLastModified = response.headers.get('last-modified')
  if (
    (validator?.etag && responseEtag !== validator.etag) ||
    (validator?.lastModified && responseLastModified !== validator.lastModified)
  ) {
    void response.body.cancel().catch(() => {})
    throw new Error('汽水音频在 Range 读取期间发生变化')
  }
  const expectedLength = end - start + 1
  const reader = response.body.getReader()
  const parts: Buffer[] = []
  let received = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      received += value.byteLength
      if (received > expectedLength) {
        await reader.cancel().catch(() => {})
        throw new Error('汽水音频 Range 响应超过声明长度')
      }
      parts.push(Buffer.from(value))
    }
  } catch (error) {
    await reader.cancel().catch(() => {})
    throw error
  }
  if (received !== expectedLength) throw new Error('汽水音频字节范围长度不匹配')
  const bytes = Buffer.concat(parts, expectedLength)
  const strong = strongEtag(responseEtag)
  return {
    bytes,
    total: segment.total,
    validator: strong ? { etag: strong } : responseLastModified ? { lastModified: responseLastModified } : undefined
  }
}

async function openCencProtocolSession(
  token: string,
  spec: RegisteredAudioStreamSpec,
  signal: AbortSignal
): Promise<CencProtocolSession> {
  const pending = cencSessions.get(token)
  if (pending) return pending
  const secretKeyHex = cencSecrets.get(token)
  if (!secretKeyHex) throw new Error('汽水 CENC 会话密钥已失效')
  const create = (async (): Promise<CencProtocolSession> => {
    const key = parseCencHex(secretKeyHex, 'ClearKey')
    const keyId = spec.cenc?.kidHex ? parseCencHex(spec.cenc.kidHex, 'KID') : null
    let nativeSessionId: string | null = null
    try {
      const first = await fetchCencRange(spec, 0, 7, signal)
      const fileSize = first.total
      const validator = first.validator
      const mdatRanges: CencMdatRange[] = []
      const psshRanges: Array<{ offset: number; length: number }> = []
      let moovOffset = -1
      let moovBytes: Buffer | null = null
      let offset = 0
      let boxCount = 0
      while (offset < fileSize) {
        if (++boxCount > MAX_CENC_TOP_LEVEL_BOXES) throw new Error('CENC MP4 box 数量超过上限')
        const headerBytes = offset === 0
          ? first.bytes
          : (await fetchCencRange(spec, offset, offset + 7, signal, fileSize, validator)).bytes
        const readBox = (buf: Buffer): { type: string; size: number; headerSize: number } => {
          const nativeBox = callNativeStreamRaw('nativeStreamProtocolCencBoxHeader', buf, offset, fileSize)
          if (typeof nativeBox === 'string') return JSON.parse(nativeBox) as { type: string; size: number; headerSize: number }
          return readCencBoxHeader(buf, offset, fileSize)
        }
        let { type, size, headerSize } = readBox(headerBytes)
        let fullHeader = headerBytes
        if (headerSize === 16 && fullHeader.length < 16) {
          fullHeader = (await fetchCencRange(spec, offset, offset + 15, signal, fileSize, validator)).bytes
          ;({ type, size, headerSize } = readBox(fullHeader))
        }
        const boxActRaw = callNativeStreamRaw('nativeStreamProtocolCencBoxAction', JSON.stringify({
          type, size, offset, headerSize, alreadyHasMoov: !!moovBytes
        }))
        if (typeof boxActRaw === 'string') {
          const action = JSON.parse(boxActRaw) as {
            action: string
            mdat?: { offset: number; length: number }
            pssh?: { offset: number; length: number }
            moovOffset?: number
            fetch?: { start: number; end: number }
            nextOffset: number
          }
          if (action.mdat) mdatRanges.push(action.mdat)
          if (action.pssh) psshRanges.push(action.pssh)
          if (action.moovOffset !== undefined && action.fetch) {
            moovOffset = action.moovOffset
            moovBytes = (await fetchCencRange(spec, action.fetch.start, action.fetch.end, signal, fileSize, validator)).bytes
          }
          offset = action.nextOffset
        } else {
          if (type === 'moof' || type === 'mfra') throw new Error('当前汽水 CENC 只支持非分片 MP4')
          if (type === 'mdat') {
            mdatRanges.push({ offset: offset + headerSize, length: size - headerSize })
          } else if (type === 'pssh') {
            psshRanges.push({ offset, length: size })
          } else if (type === 'moov') {
            if (moovBytes) throw new Error('汽水音频包含多个 moov box')
            if (size > MAX_CENC_MOOV_BYTES) throw new Error('汽水 MP4 moov 超过 16 MiB 限制')
            moovOffset = offset
            moovBytes = (await fetchCencRange(spec, offset, offset + size - 1, signal, fileSize, validator)).bytes
          }
          offset += size
        }
      }
      if (!moovBytes || moovOffset < 0 || !mdatRanges.length) throw new Error('汽水 CENC MP4 缺少 moov 或 mdat')
      nativeSessionId = await nativeAudioCencClassicSessionCreate(
        moovBytes,
        fileSize,
        JSON.stringify(mdatRanges),
        keyId,
        key
      )
      if (!nativeSessionId) throw new Error('Rust 汽水 CENC 解码器不可用')
      const infoJson = nativeAudioCencClassicSessionInfo(nativeSessionId)
      if (!infoJson) throw new Error('Rust 未返回汽水 CENC 音轨信息')
      const samplesInfo = JSON.parse(infoJson) as NativeCencClassicInfo
      if (
        !/^(mp4a|fLaC)$/.test(samplesInfo.sampleFormat) ||
        !Number.isSafeInteger(samplesInfo.timeScale) ||
        samplesInfo.timeScale <= 0 ||
        !Number.isSafeInteger(samplesInfo.sampleCount) ||
        samplesInfo.sampleCount <= 0
      ) {
        throw new Error('汽水 CENC 音轨格式无效或暂不支持')
      }
      const clearMoov = nativeAudioCencClassicMoovClear(nativeSessionId, moovBytes)
      if (!clearMoov || clearMoov.length !== moovBytes.length) {
        throw new Error('Rust 未能清理汽水 CENC 音轨描述')
      }
      cencSecrets.delete(token)
      return {
        nativeSessionId,
        fileSize,
        moovOffset,
        moovClear: Buffer.from(clearMoov),
        psshRanges,
        validator,
        samplesInfo
      }
    } catch (error) {
      if (nativeSessionId) nativeAudioCencClassicSessionClose(nativeSessionId)
      throw error
    } finally {
      key.fill(0)
      keyId?.fill(0)
    }
  })()
  cencSessions.set(token, create)
  try {
    return await create
  } catch (error) {
    if (cencSessions.get(token) === create) cencSessions.delete(token)
    throw error
  }
}

function closeCencProtocolSession(token: string): void {
  cencSecrets.delete(token)
  const pending = cencSessions.get(token)
  cencSessions.delete(token)
  void pending?.then((session) => nativeAudioCencClassicSessionClose(session.nativeSessionId)).catch(() => {})
}


function computeLegacyCencSpan(samples: NativeCencSampleRange[], outputOffset: number, outputEnd: number): { inputStart: number; inputEnd: number } {
  let inputStart = outputOffset
  let inputEnd = outputEnd
  for (const sample of samples) {
    if (
      !Number.isSafeInteger(sample.offset) ||
      !Number.isSafeInteger(sample.length) ||
      sample.offset < 0 ||
      sample.length <= 0 ||
      sample.length > 1024 * 1024 ||
      !Number.isSafeInteger(sample.offset + sample.length)
    ) throw new Error('汽水 CENC 样本索引无效')
    inputStart = Math.min(inputStart, sample.offset)
    inputEnd = Math.max(inputEnd, sample.offset + sample.length - 1)
  }
  if (inputEnd - inputStart + 1 > MAX_CENC_RESPONSE_BYTES) {
    throw new Error('汽水 CENC 单次解码范围超过 4 MiB')
  }
  return { inputStart, inputEnd }
}

async function serveCencStream(
  token: string,
  spec: RegisteredAudioStreamSpec,
  requestedRange: string | null,
  signal: AbortSignal
): Promise<Response> {
  const session = await openCencProtocolSession(token, spec, signal)
  const range = requestedRange ? resolveLocalRange(requestedRange, session.fileSize) : null
  if (range === 'unsatisfiable') {
    return new Response(null, {
      status: 416,
      headers: { 'Accept-Ranges': 'bytes', 'Content-Range': `bytes */${session.fileSize}` }
    })
  }
  const start = range ? range.start : 0
  const end = range ? range.end : session.fileSize - 1
  const partial = !!range
  const headers = new Headers({
    'Access-Control-Allow-Origin': '*',
    'Accept-Ranges': 'bytes',
    'Content-Type': 'audio/mp4',
    'Content-Length': String(end - start + 1)
  })
  if (partial) headers.set('Content-Range', `bytes ${start}-${end}/${session.fileSize}`)
  if (end < start) return new Response(null, { status: partial ? 206 : 200, headers })

  let outputOffset = start
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        if (signal.aborted) throw new DOMException('The operation was aborted', 'AbortError')
        if (outputOffset > end) {
          controller.close()
          return
        }
        const outputEnd = Math.min(end, outputOffset + CENC_OUTPUT_CHUNK_BYTES - 1)
        const samplesJson = nativeAudioCencClassicSamplesForRange(
          session.nativeSessionId,
          outputOffset,
          outputEnd - outputOffset + 1
        )
        if (samplesJson == null) throw new Error('Rust 未能读取汽水 CENC 样本索引')
        const samples = JSON.parse(samplesJson) as NativeCencSampleRange[]
        const chunkPlanRaw = callNativeStreamRaw(
          'nativeStreamProtocolCenc' + 'Chunk' + 'Plan',
          JSON.stringify({
            outputOffset,
            end,
            samples,
            moovOffset: session.moovOffset,
            moovClearLen: session.moovClear.length,
            psshRanges: session.psshRanges
          })
        )
        const chunkPlan = chunkPlanRaw
          ? (JSON.parse(chunkPlanRaw) as {
              done: boolean
              inputStart: number
              inputEnd: number
              hasSamples: boolean
              sliceStart: number
              sliceEnd: number
              nextOutputOffset: number
              patches: Array<{ kind: string; dstOffset: number; srcOffset: number; srcEnd: number; value: string | null }>
            })
          : null
        const inputStart = chunkPlan ? chunkPlan.inputStart : computeLegacyCencSpan(samples, outputOffset, outputEnd).inputStart
        const inputEnd = chunkPlan ? chunkPlan.inputEnd : computeLegacyCencSpan(samples, outputOffset, outputEnd).inputEnd
        const fetched = await fetchCencRange(
          spec,
          inputStart,
          inputEnd,
          signal,
          session.fileSize,
          session.validator
        )
        const clear = samples.length
          ? await nativeAudioCencClassicRangeDecrypt(
              session.nativeSessionId,
              inputStart,
              fetched.bytes
            )
          : fetched.bytes
        if (!clear || clear.length !== fetched.bytes.length) {
          throw new Error('汽水 CENC 样本解密失败')
        }
        const sliceStart = chunkPlan ? chunkPlan.sliceStart : outputOffset - inputStart
        const sliceEnd = chunkPlan ? chunkPlan.sliceEnd : outputEnd - inputStart + 1
        const output = Buffer.from(clear.subarray(sliceStart, sliceEnd))
        if (chunkPlan) {
          for (const patch of chunkPlan.patches) {
            const srcBuf = patch.kind === 'moov'
              ? session.moovClear
              : Buffer.from(patch.value ?? 'free')
            srcBuf.copy(output, patch.dstOffset, patch.srcOffset, patch.srcEnd)
          }
        } else {
          const moovStart = session.moovOffset
          const moovEnd = moovStart + session.moovClear.length
          const overlapStart = Math.max(outputOffset, moovStart)
          const overlapEnd = Math.min(outputEnd + 1, moovEnd)
          if (overlapStart < overlapEnd) {
            session.moovClear.copy(
              output,
              overlapStart - outputOffset,
              overlapStart - moovStart,
              overlapEnd - moovStart
            )
          }
          for (const pssh of session.psshRanges) {
            const typeStart = pssh.offset + 4
            const typeEnd = typeStart + 4
            const patchStart = Math.max(outputOffset, typeStart)
            const patchEnd = Math.min(outputEnd + 1, typeEnd)
            if (patchStart < patchEnd) {
              Buffer.from('free').copy(output, patchStart - outputOffset, patchStart - typeStart, patchEnd - typeStart)
            }
          }
        }
        outputOffset = chunkPlan ? chunkPlan.nextOutputOffset : outputEnd + 1
        controller.enqueue(output)
      } catch (error) {
        if (signal.aborted || (error as Error)?.name === 'AbortError') {
          controller.close()
          return
        }
        controller.error(error)
      }
    }
  })
  return new Response(body, { status: partial ? 206 : 200, headers })
}

/** 用 Web TransformStream 边下边解密（按文件偏移喂流密码，天然支持 Range） */
function decryptStream(
  src: ReadableStream<Uint8Array>,
  fallbackFactory: (() => AudioDecryptor | null) | null,
  startOffset: number,
  ekey?: string,
  nativeStreamId?: number | null,
  rendererSignal?: AbortSignal,
  shadowToken?: string
): ReadableStream<Uint8Array> {
  let offset = startOffset
  let nativeUnavailable = false
  let fallbackDecryptor: AudioDecryptor | null = null
  let nativeStreamClosed = false
  const closeNativeStream = (): void => {
    if (nativeStreamId == null || nativeStreamClosed) return
    nativeStreamClosed = true
    nativeAudioStreamClose(nativeStreamId)
    rendererSignal?.removeEventListener('abort', closeNativeStream)
  }
  if (nativeStreamId != null && rendererSignal) {
    if (rendererSignal.aborted) closeNativeStream()
    else rendererSignal.addEventListener('abort', closeNativeStream, { once: true })
  }
  const transform = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      const buf = Buffer.from(chunk)
      let output: Uint8Array | null = null
      if (ekey && !nativeUnavailable && nativeStreamId != null) {
        output = nativeAudioStreamDecrypt(nativeStreamId, offset, buf)
        if (!output) {
          nativeUnavailable = true
          closeNativeStream()
        }
      }
      if (ekey && !nativeUnavailable && nativeStreamId == null) {
        output = nativeAudioDecryptQmc2Chunk(ekey, offset, buf)
        if (!output) nativeUnavailable = true
      }
      if (!output && fallbackFactory) {
        fallbackDecryptor ??= fallbackFactory()
        if (fallbackDecryptor) output = fallbackDecryptor.decrypt(buf, offset)
      }
      // Keep the existing transparent behavior for an invalid/unsupported
      // ekey: the proven Electron path can still report/play the upstream
      // bytes, while a missing native binary never interrupts the request.
      controller.enqueue(output ?? buf)
      if (shadowToken) {
        nativeRemotePlaybackShadowReceiveChunk(shadowToken, offset, buf.length)
      }
      offset += buf.length
    },
    flush() {
      closeNativeStream()
    }
  })
  const out = src.pipeThrough(transform)
  // 上游流中途报错时 TransformStream 的 flush 不会执行，原生会话会一直挂在 Rust 侧
  // （MAX_QMC2_STREAMS 攒满后新歌直接放不出来），所以这里显式接管读取，三条出口都关会话。
  const reader = out.getReader()
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read()
        if (done) {
          closeNativeStream()
          controller.close()
          return
        }
        controller.enqueue(value)
      } catch (e) {
        closeNativeStream()
        controller.error(e)
      }
    },
    cancel(reason) {
      closeNativeStream()
      return reader.cancel(reason)
    }
  })
}

function tapShadowStream(
  src: ReadableStream<Uint8Array>,
  startOffset: number,
  shadowToken: string
): ReadableStream<Uint8Array> {
  let offset = startOffset
  const transform = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      nativeRemotePlaybackShadowReceiveChunk(shadowToken, offset, chunk.length)
      offset += chunk.length
      controller.enqueue(chunk)
    }
  })
  return src.pipeThrough(transform)
}

/** 必须在 app ready 前调用：把 scheme 注册为特权（支持流 + fetch + 视为安全上下文）。 */
export function registerAudioScheme(): void {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: SCHEME,
      privileges: {
        standard: true,
        secure: true,
        stream: true,
        supportFetchAPI: true,
        corsEnabled: true
      }
    }
  ])
}

/** app ready 后调用：挂上协议处理器（kunyin://stream/* 音频流）。 */
export function installAudioProtocol(): void {
  protocol.handle(SCHEME, async (request) => {
    const parsed = new URL(request.url)
    const token = parsed.pathname.replace(/^\/+/, '')
    let spec: RegisteredAudioStreamSpec | undefined
    const nativeSpecRaw = callNativeStreamRaw('nativeStreamProtocolRegistryTouch', token)
    if (typeof nativeSpecRaw === 'string') {
      spec = JSON.parse(nativeSpecRaw) as RegisteredAudioStreamSpec
    } else {
      spec = registry.get(token)
      if (spec) {
        // 命中即提到最新，避免「正在播放但注册得早」的流被后续注册淘汰
        registry.delete(token)
        registry.set(token, spec)
      }
    }
    if (!spec) {
      // 正在播的流被挤出 registry 时，<audio> 的下一次 Range 请求就会撞到这里，
      // 播放随即中断且没有任何提示——所以命中要刷新 LRU 位置（见下方 touch）。
      console.warn('[audio] 未知或已失效的流 token', token)
      return new Response(null, { status: 404 })
    }

    const range = request.headers.get('Range')
    const prefetch =
      request.method === 'GET' && !request.signal.aborted
        ? prefetchFor(token, spec)
        : null
    prefetch?.ownReader(request.signal)

    // 本地文件：直接 fs 流式响应，不走网络栈
    if (spec.filePath) return serveLocalFile(spec.filePath, range)
    if (!spec.url) return new Response(null, { status: 404 })
    if (spec.cenc) {
      try {
        return await serveCencStream(token, spec, range, request.signal)
      } catch (error) {
        if (request.signal.aborted || (error as Error)?.name === 'AbortError') {
          return new Response(null, { status: 499 })
        }
        console.error('[audio] 汽水 CENC 流初始化或解密失败', error instanceof Error ? error.message : error)
        return new Response(null, { status: 415 })
      }
    }

    const upstreamPlanRaw = callNativeStreamRaw(
      'nativeStreamProtocolPlanUpstreamRequest',
      JSON.stringify({
        range,
        headers: spec.headers ?? {},
        presentHeaders: Array.from(request.headers.keys()),
        methodIsGet: request.method === 'GET',
        signalAborted: request.signal.aborted
      })
    )
    const upstreamReq = upstreamPlanRaw
      ? (JSON.parse(upstreamPlanRaw) as {
          headers: Record<string, string>
          upstreamStart: number | null
          canServeFromPrefetch: boolean
        })
      : legacyUpstreamRequestSetup(range, spec.headers ?? {}, request.headers)
    const headers = upstreamReq.headers
    const upstreamStart = upstreamReq.upstreamStart
    if (upstreamStart != null) nativeRemoteStreamPlanRange(token, upstreamStart)
    if (prefetch && upstreamReq.canServeFromPrefetch) {
      const cached = fromPrefetch(prefetch, range, request.signal)
      if (cached) return cached
    }
    const attemptFetch = async (): Promise<{ response: Response } | { early: Response }> => {
      try {
        return { response: await fetchUpstreamOnce(spec.url!, headers, request.signal) }
      } catch (e) {
        const message = (e as Error)?.message ?? String(e)
        const rawRetry = callNativeStreamRaw(
          'nativeStreamProtocolPlanRetry',
          JSON.stringify({
            url: spec.url,
            message,
            headerTimeout: e instanceof HeaderTimeoutError,
            signalAborted: request.signal.aborted,
            attempt: 0
          })
        )
        const decision: { action: string; status?: number; reason?: string; retryUrl?: string; clearDnsCache?: boolean; delayMs?: number } =
          typeof rawRetry === 'string'
            ? JSON.parse(rawRetry)
            : legacyRetryDecision(spec.url!, e, request.signal.aborted, 0)
        if (decision.action === 'aborted') return { early: new Response(null, { status: 499 }) }
        if (decision.action === 'fail') {
          if (decision.reason === 'not_retryable') {
            console.error('[audio] 上游取流失败', spec.url, e)
          }
          return { early: new Response(null, { status: decision.status ?? 502 }) }
        }
        const retryUrl = decision.retryUrl ?? spec.url!
        if (decision.clearDnsCache) {
          await session.defaultSession.clearHostResolverCache().catch(() => {})
        }
        console.warn('[audio] 上游取流失败，等待后重试', message, retryUrl)
        try {
          await sleep(decision.delayMs ?? NET_RETRY_DELAY)
          return { response: await fetchUpstreamOnce(retryUrl, headers, request.signal) }
        } catch (e2) {
          const rawSecond = callNativeStreamRaw(
            'nativeStreamProtocolPlanRetry',
            JSON.stringify({
              url: retryUrl,
              message: (e2 as Error)?.message ?? String(e2),
              headerTimeout: e2 instanceof HeaderTimeoutError,
              signalAborted: request.signal.aborted,
              attempt: 1
            })
          )
          const second = typeof rawSecond === 'string'
            ? (JSON.parse(rawSecond) as { status?: number })
            : { status: request.signal.aborted || (e2 as Error)?.name === 'AbortError' ? 499 : e2 instanceof HeaderTimeoutError ? 504 : 502 }
          if (second.status === 499 || request.signal.aborted || (e2 as Error)?.name === 'AbortError') {
            return { early: new Response(null, { status: 499 }) }
          }
          console.error(
            second.status === 504 ? '[audio] 上游响应超时（重试后仍超时）' : '[audio] 上游取流失败（重试后仍失败）',
            spec.url,
            e2
          )
          return { early: new Response(null, { status: second.status ?? 502 }) }
        }
      }
    }
    const fetched = await attemptFetch()
    if ('early' in fetched) return fetched.early
    const upstream = fetched.response

    const cl = upstream.headers.get('content-length')
    const cr = upstream.headers.get('content-range')
    const respPlanRaw = callNativeStreamRaw(
      'nativeStreamProtocolPlanUpstreamResponse',
      JSON.stringify({
        status: upstream.status,
        hasBody: !!upstream.body,
        range,
        upstreamStart,
        specContentType: spec.contentType,
        url: spec.url,
        contentType: upstream.headers.get('content-type'),
        contentLength: cl,
        contentRange: cr
      })
    )
    const respPlan = respPlanRaw
      ? (JSON.parse(respPlanRaw) as {
          proceed: boolean
          status: number
          effectiveStart: number | null
          headers: Record<string, string | null>
        })
      : null
    if (upstream.status >= 400 || !upstream.body || (respPlan && !respPlan.proceed)) {
      // 错误响应同样带 body，不取消就会一直占着上游连接（连接池耗尽后新请求发不出去）
      void upstream.body?.cancel().catch(() => {})
      const fallbackStatus = respPlan?.status ?? (upstream.status >= 400 ? upstream.status : 502)
      return new Response(null, { status: fallbackStatus })
    }

    // 上游忽略 Range 并返回完整文件时，解密从文件头开始。
    const effectiveStart = respPlan
      ? respPlan.effectiveStart
      : upstream.status === 200 && upstreamStart != null && upstreamStart > 0 ? 0 : upstreamStart
    if (effectiveStart !== upstreamStart) nativeRemoteStreamPlanRange(token, effectiveStart ?? 0)

    const out = new Headers()
    if (respPlan) {
      for (const [key, value] of Object.entries(respPlan.headers)) {
        if (typeof value === 'string' && value) out.set(key, value)
      }
    } else {
      out.set('Access-Control-Allow-Origin', '*')
      out.set('Accept-Ranges', 'bytes')
      out.set(
        'Content-Type',
        spec.contentType ??
          mimeFromUrl(spec.url) ??
          upstream.headers.get('content-type') ??
          'audio/mpeg'
      )
      if (cl) out.set('Content-Length', cl)
    }
    // 206 必须带 Content-Range，否则是非法响应（<audio> 会直接放弃）；上游漏给时按整段 200 回。
    const status = respPlan ? respPlan.status : upstream.status === 206 && !cr ? 200 : upstream.status
    if (!respPlan && cr && status === 206) out.set('Content-Range', cr)

    const nativeStreamId = spec.ekey ? nativeAudioStreamCreate(spec.ekey) : null
    const fallbackFactory = spec.ekey ? () => createAudioDecryptor(spec.ekey!) : null
    nativeRemotePlaybackShadowUpdateResponse(
      token,
      status,
      cl ? parseInt(cl, 10) : null,
      cr ?? null,
      upstream.headers.get('content-type')
    )

    let body: ReadableStream<Uint8Array> = upstream.body
    if (spec.ekey) {
      body = decryptStream(
        body,
        fallbackFactory,
        // 后缀区间无法从请求头得到偏移，保持现有兼容行为。
        effectiveStart ?? 0,
        spec.ekey,
        nativeStreamId,
        request.signal,
        effectiveStart != null ? token : undefined
      )
    } else if (effectiveStart != null) {
      body = tapShadowStream(body, effectiveStart, token)
    }

    if (prefetch && activePrefetch?.session === prefetch && prefetch.owns(request.signal)) {
      const segment = status === 206 ? parseContentRange(cr) : null
      const resolved = segment ? resolveLocalRange(range, segment.total) : null
      const verified =
        segment &&
        resolved &&
        resolved !== 'unsatisfiable' &&
        segment.start === resolved.start &&
        segment.end === resolved.end
          ? segment
          : null
      prefetch.observe(upstream, verified, out.get('Content-Type')!, headers)
      if (prefetch.metadata && verified) body = prefetch.tap(body, verified, request.signal)
    }

    return new Response(body as BodyInit, { status, headers: out })
  })
}

/**
 * 注册一路音频流，返回可直接喂 <audio> 的 kunyin:// URL。
 * 超出上限时淘汰最久未被请求的一路（Map 迭代序即 LRU 序，handler 命中时会 touch）。
 */
function releaseEvictedStream(oldest: string): void {
  if (activePrefetch?.token === oldest) {
    activePrefetch.session?.close()
    activePrefetch = undefined
  }
  nativeRemotePlaybackShadowClose(oldest)
  closeCencProtocolSession(oldest)
}

export function registerAudioStream(spec: AudioStreamSpec): string {
  const useNativeRegistry = callNativeStreamRaw('nativeStreamProtocolRegistryTouch', '__probe_nonexistent__') !== undefined
  if (!useNativeRegistry) {
    while (registry.size >= MAX_ENTRIES) {
      const oldest = registry.keys().next().value
      if (oldest === undefined) break
      registry.delete(oldest)
      releaseEvictedStream(oldest)
    }
  }
  const token = randomBytes(8).toString('hex')
  const registeredSpec: RegisteredAudioStreamSpec = spec.cenc
    ? { ...spec, cenc: { kidHex: spec.cenc.kidHex } }
    : spec
  if (spec.cenc) {
    parseCencHex(spec.cenc.keyHex, 'ClearKey')
    if (spec.cenc.kidHex) parseCencHex(spec.cenc.kidHex, 'KID')
    cencSecrets.set(token, spec.cenc.keyHex)
  }
  const negotiated = spec.url
    ? nativeRemoteStreamNegotiateFormat(spec.url, spec.contentType, null, spec.ekey)
    : null
  const normalizedUrl =
    negotiated?.normalizedUrl ?? (spec.url ? normalizeUpstreamUrl(spec.url) : undefined)
  if (spec.url && normalizedUrl) {
    nativeRemotePlaybackShadowCreate(token, normalizedUrl, spec.contentType, spec.ekey, 0)
  }
  const finalSpec = normalizedUrl ? { ...registeredSpec, url: normalizedUrl } : registeredSpec
  if (useNativeRegistry) {
    // 同步镜像供回退与本地清理使用，权威 LRU 顺序与淘汰由 Rust registry 维护。
    const regRaw = callNativeStreamRaw('nativeStreamProtocolRegistryRegister', JSON.stringify({ token, spec: finalSpec }))
    if (typeof regRaw === 'string') {
      const parsed = JSON.parse(regRaw) as { evicted?: string[] }
      for (const evicted of parsed.evicted ?? []) releaseEvictedStream(evicted)
    }
    registry.delete(token)
    registry.set(token, finalSpec)
    while (registry.size > MAX_ENTRIES) {
      const oldest = registry.keys().next().value
      if (oldest === undefined) break
      registry.delete(oldest)
    }
  } else {
    registry.set(token, finalSpec)
  }
  return `${SCHEME}://stream/${token}`
}
