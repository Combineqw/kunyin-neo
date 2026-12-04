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
import { parseContentRange } from '../net/contentRange'
import { probeAv3aAudio } from './av3aProbe'
import { PlaybackPrefetch } from './prefetch'
import {
  nativeAudioDecryptQmc2Chunk,
  nativeAudioStreamClose,
  nativeAudioStreamCreate,
  nativeAudioStreamDecrypt,
  nativeRemotePlaybackShadowClose,
  nativeRemotePlaybackShadowCreate,
  nativeRemotePlaybackShadowReceiveChunk,
  nativeRemotePlaybackShadowUpdateResponse,
  nativeRemoteStreamNegotiateFormat,
  nativeRemoteStreamPlanRange,
  nativeStreamCacheClose,
  nativeStreamCacheCreate,
  nativeStreamCacheWriteChunk
} from '../native/bridge-runtime.js'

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
  contentType?: string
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
  const body = Readable.toWeb(
    createReadStream(filePath, { start, end })
  ) as ReadableStream<Uint8Array>
  return new Response(body as BodyInit, { status, headers })
}

const SCHEME = 'kunyin'
const MAX_ENTRIES = 64
const registry = new Map<string, AudioStreamSpec>()
let activePrefetch: { token: string; session: PlaybackPrefetch | null } | undefined

function prefetchFor(token: string, spec: AudioStreamSpec): PlaybackPrefetch | null {
  if (activePrefetch?.token !== token) {
    activePrefetch?.session?.close()
    activePrefetch = {
      token,
      session:
        spec.url && !spec.filePath && !spec.ekey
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
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return undefined
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return undefined
  const panoramic = source === 'wy' && (quality === 'atmos' || quality === 'atmos_plus')
  if (!panoramic && !parsed.pathname.toLowerCase().endsWith('.av3a')) return undefined
  return probeAv3aAudio((headers, signal) =>
    net.fetch(normalizeUpstreamUrl(url), {
      headers: { 'User-Agent': UPSTREAM_UA, ...headers },
      signal: playbackSignal ? AbortSignal.any([signal, playbackSignal]) : signal
    })
  )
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
 * - once：监听器随请求对象一起回收，不必手动摘（摘了传输阶段就断不掉上游）。
 */
async function fetchUpstreamOnce(
  url: string,
  headers: Record<string, string>,
  rendererSignal: AbortSignal
): Promise<Response> {
  const abort = new AbortController()
  // 修复: AbortSignal 已取消时不会补发 abort 事件；先同步中止才能避免换歌后的孤儿上游请求。
  if (rendererSignal.aborted) abort.abort()
  else rendererSignal.addEventListener('abort', () => abort.abort(), { once: true })
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    abort.abort()
  }, UPSTREAM_HEADER_TIMEOUT)
  try {
    // net.fetch 走 Electron 网络栈（遵循代理/证书设置），比全局 fetch 更合适
    return await net.fetch(url, { headers, signal: abort.signal })
  } catch (e) {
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
        nativeStreamCacheWriteChunk(shadowToken, offset, output ?? buf)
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
  shadowToken?: string
): ReadableStream<Uint8Array> {
  if (!shadowToken) return src
  let offset = startOffset
  const transform = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      nativeRemotePlaybackShadowReceiveChunk(shadowToken, offset, chunk.length)
      nativeStreamCacheWriteChunk(shadowToken, offset, chunk)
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
    const spec = registry.get(token)
    if (!spec) {
      // 正在播的流被挤出 registry 时，<audio> 的下一次 Range 请求就会撞到这里，
      // 播放随即中断且没有任何提示——所以命中要刷新 LRU 位置（见下方 touch）。
      console.warn('[audio] 未知或已失效的流 token', token)
      return new Response(null, { status: 404 })
    }
    // 命中即提到最新，避免「正在播放但注册得早」的流被后续注册淘汰
    registry.delete(token)
    registry.set(token, spec)

    const range = request.headers.get('Range')
    const prefetch =
      request.method === 'GET' && !request.signal.aborted ? prefetchFor(token, spec) : null
    prefetch?.ownReader(request.signal)

    // 本地文件：直接 fs 流式响应，不走网络栈
    if (spec.filePath) return serveLocalFile(spec.filePath, range)
    if (!spec.url) return new Response(null, { status: 404 })

    const headers: Record<string, string> = { 'User-Agent': UPSTREAM_UA, ...(spec.headers ?? {}) }
    // Range 头始终原样转发给上游；只有拿到确定的起始偏移才谈得上本地记账。
    const upstreamStart = range ? parseRangeStart(range) : 0
    if (range) headers['Range'] = range
    if (upstreamStart != null) nativeRemoteStreamPlanRange(token, upstreamStart)
    if (prefetch && !CACHE_BYPASS_HEADERS.some((header) => request.headers.has(header))) {
      const cached = fromPrefetch(prefetch, range, request.signal)
      if (cached) return cached
    }
    // 偏移未知（后缀区间）时不写影子缓存，否则会把文件末尾的数据记在偏移 0 上。
    const shadowToken = upstreamStart != null ? token : undefined

    let upstream: Response
    try {
      upstream = await fetchUpstreamOnce(spec.url, headers, request.signal)
    } catch (e) {
      // 取消属正常流程（seek/换歌），不当错误报
      if (request.signal.aborted || (e as Error)?.name === 'AbortError') {
        return new Response(null, { status: 499 })
      }
      if (!isRetryable(e)) {
        // 别静默吞掉：代理不可达/DNS/证书失败在这里全都长得像一个光秃秃的 502
        console.error('[audio] 上游取流失败', spec.url, e)
        return new Response(null, { status: 502 })
      }
      // 仅重试当前请求。不能 closeAllConnections()：它会把正在播放或刚切换的其他歌曲
      // 一并中止，制造与真实网络故障无关的 net::ERR_ABORTED。
      // 等响应头超时多为 http CDN 的 IPv6/路由问题（同 music.tc.qq.com 已知故障），
      // 升级 https 重新选路通常能恢复；其它可重试网络错误仍用原 URL。
      const retryUrl =
        e instanceof HeaderTimeoutError ? (httpsUpgrade(spec.url) ?? spec.url) : spec.url
      if (e instanceof HeaderTimeoutError) {
        // 「重启才恢复」的典型根因是主机解析器缓存了坏 IP/坏路由：清掉后重试才能重新解析，
        // 而不是继续连同一个坏地址。仅清 DNS 缓存，不影响正在播放的其它歌曲。
        await session.defaultSession.clearHostResolverCache().catch(() => {})
      }
      console.warn('[audio] 上游取流失败，等待后重试', (e as Error)?.message ?? e, retryUrl)
      try {
        await sleep(NET_RETRY_DELAY)
        upstream = await fetchUpstreamOnce(retryUrl, headers, request.signal)
      } catch (e2) {
        if (request.signal.aborted || (e2 as Error)?.name === 'AbortError') {
          return new Response(null, { status: 499 })
        }
        if (e2 instanceof HeaderTimeoutError) {
          console.error('[audio] 上游响应超时（重试后仍超时）', spec.url)
          return new Response(null, { status: 504 })
        }
        console.error('[audio] 上游取流失败（重试后仍失败）', spec.url, e2)
        return new Response(null, { status: 502 })
      }
    }
    if (upstream.status >= 400 || !upstream.body) {
      // 错误响应同样带 body，不取消就会一直占着上游连接（连接池耗尽后新请求发不出去）
      void upstream.body?.cancel().catch(() => {})
      return new Response(null, { status: upstream.status >= 400 ? upstream.status : 502 })
    }

    // 上游忽略 Range（回了 200 全量）时数据其实从文件头开始：解密起点与影子缓存偏移
    // 都必须回到 0，否则按请求的偏移记账会解出噪声、并把错位数据写进缓存。
    const effectiveStart =
      upstream.status === 200 && upstreamStart != null && upstreamStart > 0 ? 0 : upstreamStart
    if (effectiveStart !== upstreamStart) nativeRemoteStreamPlanRange(token, 0)

    const out = new Headers()
    out.set('Access-Control-Allow-Origin', '*')
    out.set('Accept-Ranges', 'bytes')
    out.set(
      'Content-Type',
      spec.contentType ??
        mimeFromUrl(spec.url) ??
        upstream.headers.get('content-type') ??
        'audio/mpeg'
    )
    const cl = upstream.headers.get('content-length')
    const cr = upstream.headers.get('content-range')
    // 206 必须带 Content-Range，否则是非法响应（<audio> 会直接放弃）；上游漏给时按整段 200 回。
    const status = upstream.status === 206 && !cr ? 200 : upstream.status
    if (cl) out.set('Content-Length', cl)
    if (cr && status === 206) out.set('Content-Range', cr)

    const nativeStreamId = spec.ekey ? nativeAudioStreamCreate(spec.ekey) : null
    const fallbackFactory = spec.ekey ? () => createAudioDecryptor(spec.ekey!) : null

    if (spec.url) {
      nativeRemotePlaybackShadowUpdateResponse(
        token,
        status,
        cl ? parseInt(cl, 10) : null,
        cr ?? null,
        upstream.headers.get('content-type')
      )
    }

    let body: ReadableStream<Uint8Array> = upstream.body
    if (spec.ekey) {
      body = decryptStream(
        body,
        fallbackFactory,
        // 后缀区间拿不到真实偏移，解密器只能按 0 起步（与改动前一致）；
        // 但影子缓存此时不写，见上面的 shadowToken。
        effectiveStart ?? 0,
        spec.ekey,
        nativeStreamId,
        request.signal,
        shadowToken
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
      if (prefetch.metadata && segment) body = prefetch.tap(body, segment, request.signal)
    }

    return new Response(body as BodyInit, { status, headers: out })
  })
}

/**
 * 注册一路音频流，返回可直接喂 <audio> 的 kunyin:// URL。
 * 超出上限时淘汰最久未被请求的一路（Map 迭代序即 LRU 序，handler 命中时会 touch）。
 */
export function registerAudioStream(spec: AudioStreamSpec): string {
  while (registry.size >= MAX_ENTRIES) {
    const oldest = registry.keys().next().value
    if (oldest === undefined) break
    registry.delete(oldest)
    if (activePrefetch?.token === oldest) {
      activePrefetch.session?.close()
      activePrefetch = undefined
    }
    nativeRemotePlaybackShadowClose(oldest)
    nativeStreamCacheClose(oldest)
  }
  const token = randomBytes(8).toString('hex')
  const negotiated = spec.url
    ? nativeRemoteStreamNegotiateFormat(spec.url, spec.contentType, null, spec.ekey)
    : null
  const normalizedUrl =
    negotiated?.normalizedUrl ?? (spec.url ? normalizeUpstreamUrl(spec.url) : undefined)
  if (spec.url && normalizedUrl) {
    nativeRemotePlaybackShadowCreate(token, normalizedUrl, spec.contentType, spec.ekey, 0)
    nativeStreamCacheCreate(token, 8 * 1024 * 1024, null)
  }
  registry.set(token, normalizedUrl ? { ...spec, url: normalizedUrl } : spec)
  return `${SCHEME}://stream/${token}`
}
