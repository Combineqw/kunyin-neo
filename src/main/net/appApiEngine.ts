/**
 * 私有协议（/app/* 加密信封）客户端引擎。
 *
 * 服务端已强制要求 /app/* 走「握手 → 会话 → 逐请求封包」的加密信封（见后台配置
 * app_crypto：X25519 握手 + 会话密钥 + 时间窗 + 防重放 nonce）；明文 JSON 请求会被网关
 * 直接回 HTTP 403 空 body。原生模块 kunyin_proto-*.node 内置服务端公钥与 Proof 根密钥，
 * 本文件只负责协议状态机：单飞握手、时钟偏移校准、会话失效重握手、封包/解包。
 *
 * 纯逻辑、不依赖 electron，便于单测注入假 native/transport。
 */

export interface SealedFrame {
  headers: Record<string, string>
  ciphertext: Buffer
}

export interface NativeProtoBinding {
  isConfigured(): boolean
  isAsarPinConfigured(): boolean
  getPlatform(): string
  init(deviceId: string, appVersion: string, asarSha256: string): boolean
  hasValidSession(nowMs: number): boolean
  clearSession(): void
  syncClock(serverTimeMs: number, localNowMs: number): void
  buildHandshake(nowMs: number): string | null
  completeHandshake(nonce: string, ciphertext: string, nowMs: number): boolean
  sealRequest(
    method: string,
    pathname: string,
    rawQuery: string,
    plaintext: Buffer,
    nowMs: number
  ): Buffer | null
  openResponse(
    method: string,
    pathname: string,
    rawQuery: string,
    status: number,
    nonce: string,
    ciphertext: Buffer
  ): Buffer | null
}

export interface TransportResponse {
  status: number
  headers: Record<string, string | string[] | undefined>
  body: Buffer
}

export interface TransportOptions {
  method: string
  headers: Record<string, string>
  body?: Buffer
  timeout?: number
  signal?: AbortSignal
}

export type AppApiTransport = (url: string, options: TransportOptions) => Promise<TransportResponse>

export interface AppApiRequestOptions {
  headers?: Record<string, string>
  timeout?: number
  signal?: AbortSignal
  /** 仅用于引导类接口：握手/封包失败或服务端未回加密信封时退回明文 */
  allowPlaintextFallback?: boolean
}

export interface AppApiResult {
  status: number
  text: string
  encrypted: boolean
}

export interface AppApiEngineOptions {
  baseUrl: string
  native: NativeProtoBinding | null
  transport: AppApiTransport
  now?: () => number
  log?: (level: 'info' | 'warn', message: string, detail?: Record<string, unknown>) => void
}

/** 协议/通道层错误；HTTP 层非 2xx 由 appApiPostJson 抛出时携带 status 与解析出的 body */
export class AppApiError extends Error {
  status?: number
  body?: unknown

  constructor(message: string, status?: number, body?: unknown) {
    super(message)
    this.name = status === undefined ? 'AppProtocolError' : 'AppApiError'
    this.status = status
    this.body = body
  }
}

export function parseSealedFrame(frame: Buffer): SealedFrame | null {
  if (frame.length < 2) return null
  const hdrLen = frame.readUInt16BE(0)
  if (frame.length < 2 + hdrLen) return null
  try {
    const parsed: unknown = JSON.parse(frame.subarray(2, 2 + hdrLen).toString('utf8'))
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    const headers: Record<string, string> = {}
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === 'string') headers[key] = value
    }
    return { headers, ciphertext: frame.subarray(2 + hdrLen) }
  } catch {
    return null
  }
}

function tryParseObject(text: string | undefined): Record<string, unknown> | null {
  if (!text) return null
  try {
    const value: unknown = JSON.parse(text)
    return value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

function headerValue(value: string | string[] | undefined): string {
  if (Array.isArray(value)) return value[0] ?? ''
  return value ?? ''
}

/** 把 /music/* 旧路径与绝对地址归一化为 /app/* 路径（保留查询串） */
export function normalizeAppEndpoint(endpoint: string, fallback = '/app/key'): string {
  const trimmed = (endpoint ?? '').trim()
  if (!trimmed) return fallback
  let pathWithQuery = trimmed
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed)
      pathWithQuery = `${parsed.pathname}${parsed.search}`
    } catch {
      return fallback
    }
  }
  if (!pathWithQuery.startsWith('/')) pathWithQuery = `/${pathWithQuery}`
  if (pathWithQuery === '/music') return '/app'
  if (pathWithQuery.startsWith('/music/')) {
    return `/app/${pathWithQuery.slice('/music/'.length)}`
  }
  return pathWithQuery
}

export class AppApiEngine {
  private readonly baseUrl: string
  private readonly native: NativeProtoBinding | null
  private readonly transport: AppApiTransport
  private readonly now: () => number
  private readonly log?: AppApiEngineOptions['log']
  private handshakeInflight: Promise<boolean> | null = null

  constructor(options: AppApiEngineOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '')
    this.native = options.native
    this.transport = options.transport
    this.now = options.now ?? (() => Date.now())
    this.log = options.log
  }

  isCryptoEnabled(): boolean {
    return !!this.native && this.native.isConfigured()
  }

  clearSession(): void {
    this.native?.clearSession()
  }

  /** 单飞握手：并发请求共用同一次 /app/handshake，支持一次时钟偏移自动校准 */
  async ensureSession(force = false, signal?: AbortSignal): Promise<boolean> {
    const native = this.native
    if (!native || !native.isConfigured()) return false
    if (!force && native.hasValidSession(this.now())) return true
    if (force) native.clearSession()
    if (!this.handshakeInflight) {
      this.handshakeInflight = this.performHandshake(signal).finally(() => {
        this.handshakeInflight = null
      })
    }
    return await this.handshakeInflight
  }

  private async performHandshake(signal?: AbortSignal): Promise<boolean> {
    const native = this.native
    if (!native || !native.isConfigured()) return false
    const url = `${this.baseUrl}/app/handshake`
    for (let attempt = 0; attempt < 2; attempt++) {
      const payload = native.buildHandshake(this.now())
      if (!payload) {
        this.log?.('warn', '原生握手报文构造失败')
        return false
      }
      let resp: TransportResponse
      try {
        resp = await this.transport(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: Buffer.from(payload, 'utf8'),
          timeout: 15_000,
          signal
        })
      } catch (error) {
        this.log?.('warn', '握手网络请求失败', {
          attempt,
          reason: error instanceof Error ? error.message : String(error)
        })
        return false
      }
      const json = tryParseObject(resp.body.toString('utf8'))
      if (resp.status === 401 && attempt === 0) {
        const serverTime = json?.serverTime
        if (typeof serverTime === 'number' && Number.isFinite(serverTime) && serverTime > 0) {
          native.syncClock(Math.trunc(serverTime), this.now())
          this.log?.('info', '握手检测到时钟偏移，已按服务端时间校准并重试')
          continue
        }
      }
      if (resp.status !== 200 || !json || Number(json.code) !== 200) {
        this.log?.('warn', '握手被服务端拒绝', {
          status: resp.status,
          code: json?.code,
          message: json?.message
        })
        return false
      }
      const nonce = typeof json.nonce === 'string' ? json.nonce : ''
      const ciphertext = typeof json.ciphertext === 'string' ? json.ciphertext : ''
      if (!nonce || !ciphertext) {
        this.log?.('warn', '握手响应缺少密文字段')
        return false
      }
      if (!native.completeHandshake(nonce, ciphertext, this.now())) {
        this.log?.('warn', '握手响应验签解密失败')
        return false
      }
      return true
    }
    return false
  }

  async request(
    method: string,
    path: string,
    plainJson: string | null,
    options: AppApiRequestOptions = {}
  ): Promise<AppApiResult> {
    const normalizedPath = normalizeAppEndpoint(path, path)
    const fullUrl = new URL(normalizedPath, `${this.baseUrl}/`).toString()
    const parsedUrl = new URL(fullUrl)
    const pathname = parsedUrl.pathname
    const rawQuery = parsedUrl.search.startsWith('?') ? parsedUrl.search.slice(1) : ''
    const allowFallback = options.allowPlaintextFallback === true
    if (!this.isCryptoEnabled()) {
      return await this.sendPlaintext(method, fullUrl, plainJson, options)
    }
    const native = this.native as NativeProtoBinding
    const ready = await this.ensureSession(false, options.signal)
    if (!ready) {
      if (allowFallback) {
        this.log?.('warn', '握手失败，引导接口降级明文', { path: pathname })
        return await this.sendPlaintext(method, fullUrl, plainJson, options)
      }
      throw new AppApiError('安全会话建立失败，请检查网络或更新客户端')
    }
    const plaintextBuf = plainJson != null ? Buffer.from(plainJson, 'utf8') : Buffer.alloc(0)
    for (let attempt = 0; attempt < 2; attempt++) {
      const sealed = native.sealRequest(method, pathname, rawQuery, plaintextBuf, this.now())
      if (!sealed) {
        if (attempt === 0) {
          const reOk = await this.ensureSession(true, options.signal)
          if (reOk) continue
        }
        if (allowFallback) return await this.sendPlaintext(method, fullUrl, plainJson, options)
        throw new AppApiError('请求加密封包失败')
      }
      const frame = parseSealedFrame(sealed)
      if (!frame) throw new AppApiError('原生封包帧格式异常')
      const reqHeaders: Record<string, string> = {
        ...options.headers,
        ...frame.headers,
        Accept: 'application/octet-stream, application/json'
      }
      let reqBody: Buffer | undefined
      if (method === 'POST' || frame.ciphertext.length > 0) {
        reqHeaders['Content-Type'] = 'application/octet-stream'
        reqBody = frame.ciphertext
      }
      const resp = await this.transport(fullUrl, {
        method,
        headers: reqHeaders,
        body: reqBody,
        timeout: options.timeout,
        signal: options.signal
      })
      if (headerValue(resp.headers['x-encrypted']) === '1') {
        const respNonce = headerValue(resp.headers['x-nonce'])
        if (!respNonce) throw new AppApiError('加密响应缺少 X-Nonce 头', resp.status)
        const opened = native.openResponse(
          method,
          pathname,
          rawQuery,
          resp.status,
          respNonce,
          resp.body
        )
        if (!opened) throw new AppApiError('响应密文验签解密失败', resp.status)
        return { status: resp.status, text: opened.toString('utf8'), encrypted: true }
      }
      if (resp.status === 401 && attempt === 0) {
        const errJson = tryParseObject(resp.body.toString('utf8'))
        const serverTime = errJson?.serverTime
        if (typeof serverTime === 'number' && Number.isFinite(serverTime) && serverTime > 0) {
          native.syncClock(Math.trunc(serverTime), this.now())
          this.log?.('info', '检测到时钟偏移，已校准并重发加密请求', { path: pathname })
          continue
        }
        if (errJson?.needHandshake === true) {
          this.log?.('info', '会话已失效，正在重新握手并重发请求', { path: pathname })
          const reOk = await this.ensureSession(true, options.signal)
          if (reOk) continue
        }
      }
      if (resp.status >= 200 && resp.status < 300 && !allowFallback) {
        throw new AppApiError('服务端未返回预期的加密信封响应', resp.status)
      }
      return { status: resp.status, text: resp.body.toString('utf8'), encrypted: false }
    }
    throw new AppApiError('安全通道请求重试耗尽')
  }

  private async sendPlaintext(
    method: string,
    fullUrl: string,
    plainJson: string | null,
    options: AppApiRequestOptions
  ): Promise<AppApiResult> {
    const headers: Record<string, string> = { ...options.headers, Accept: 'application/json' }
    let body: Buffer | undefined
    if (method === 'POST' && plainJson != null) {
      headers['Content-Type'] = 'application/json'
      body = Buffer.from(plainJson, 'utf8')
    }
    const resp = await this.transport(fullUrl, {
      method,
      headers,
      body,
      timeout: options.timeout,
      signal: options.signal
    })
    return { status: resp.status, text: resp.body.toString('utf8'), encrypted: false }
  }
}

/** 把引擎的原始结果解析成 JSON；非 2xx 或非 JSON 一律抛 AppApiError（带 status/body） */
export function parseAppApiJson<T>(result: AppApiResult): T {
  let parsed: unknown
  let parseFailed = false
  if (result.text.length > 0) {
    try {
      parsed = JSON.parse(result.text)
    } catch {
      parseFailed = true
    }
  }
  if (result.status < 200 || result.status >= 300) {
    const obj = isRecord(parsed) ? parsed : null
    const detail = obj && typeof obj.message === 'string' && obj.message.trim() ? obj.message.trim() : ''
    throw new AppApiError(detail || `请求失败（HTTP ${result.status}）`, result.status, parsed)
  }
  if (result.text.length === 0 || parseFailed || parsed === undefined) {
    throw new AppApiError('服务器返回了无法识别的内容', result.status)
  }
  return parsed as T
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}
