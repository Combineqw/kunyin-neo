import { net } from 'electron'
import {
  IdleWatcher,
  createAbortError,
  onAbortSignal,
  throwIfAborted,
  watchResponseBody
} from './abortable'

/**
 * 主进程 HTTP 请求封装（音源用）。
 *
 * 走 Electron net.fetch（Chromium 网络栈）而非 Node 全局 fetch：
 * 前者遵循 net/proxy.ts 经 session.setProxy 应用的代理设置，后者完全无视——
 * 换用后音源接口（搜索/歌词/歌单）与取流、封面同一条代理路径，行为一致。
 */

export interface RequestOptions {
  method?: string
  /** Bulk Range requests stay on their original host. Normal calls default to follow. */
  redirect?: RequestRedirect
  headers?: Record<string, string>
  query?: Record<string, string | number | boolean | undefined>
  /** 对象 → JSON；字符串/URLSearchParams 原样发送；Uint8Array 用于加密信封的二进制帧 */
  body?: string | URLSearchParams | Record<string, unknown> | Uint8Array
  cookie?: string
  /** 整体超时：从发出到拿到响应头（requestRaw）或读完全部 body（requestRawWithHeaders） */
  timeout?: number
  /**
   * 整体超时是否延续到 body 读完（默认 false：拿到响应头即解除，供下载长流）。
   * 加密信封请求体很小，开启后读超时与真正的调用方超时一致，避免挂死。
   */
  timeoutBody?: boolean
  /**
   * 外部取消信号。已中止的 signal 会同步失败，不再发出请求。
   *
   * 边界：requestRaw 的 signal 覆盖「发出 → 响应头 → body 读完」，调用方把 signal 传进来
   * 后必须自己消费 body（requestJson/Text/Buffer 与下载管理器都是这么用的）；若拿到
   * Response 却不读 body 也不取消，监听会挂到 body 流关闭为止。
   */
  signal?: AbortSignal
  /**
   * 响应体空闲超时（毫秒）：body 每收到一段数据就重新计时，超时未收到数据即中断。
   *
   * 边界：requestRaw 把 body 交给调用方流式消费（下载管理器边下边写盘），「多久没数据
   * 算卡死」只有调用方知道，因此这里只提供能力、默认关闭（不传 = 维持原行为）；而
   * requestRawWithHeaders 自己把 body 读完后再返回，空闲看门狗直接作用于整段读取。
   */
  idleTimeout?: number
}

const DEFAULT_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36'

function buildUrl(url: string, query?: RequestOptions['query']): string {
  if (!query) return url
  const params = new URLSearchParams()
  for (const [k, v] of Object.entries(query)) {
    if (v !== undefined) params.append(k, String(v))
  }
  const qs = params.toString()
  if (!qs) return url
  return url + (url.includes('?') ? '&' : '?') + qs
}

export async function requestRaw(url: string, options: RequestOptions = {}): Promise<Response> {
  const headers: Record<string, string> = { 'User-Agent': DEFAULT_UA, ...options.headers }
  if (options.cookie) headers['Cookie'] = options.cookie

  let body: string | URLSearchParams | Uint8Array | undefined
  if (options.body != null) {
    if (
      typeof options.body === 'string' ||
      options.body instanceof URLSearchParams ||
      options.body instanceof Uint8Array
    ) {
      body = options.body
    } else {
      body = JSON.stringify(options.body)
      headers['Content-Type'] ??= 'application/json'
    }
  }

  // 已取消的任务不该再上一次网（下载取消后调用方仍可能走到这里）
  throwIfAborted(options.signal)

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), options.timeout ?? 15000)
  // 外部 signal 只做转发：内部 controller 还要承载 timeout 与 body 空闲看门狗，二者不能互相顶掉
  const detach = onAbortSignal(options.signal, () => controller.abort())
  try {
    const response = await net.fetch(buildUrl(url, options.query), {
      method: options.method ?? 'GET',
      headers,
      body: body as BodyInit | undefined,
      redirect: options.redirect,
      signal: controller.signal
    })
    // 响应头已到，整体超时到此为止：下载动辄几分钟，继续用 timeout 会把正常下载掐断
    // （timeoutBody=true 的短请求例外：读 body 也纳入整体超时）
    if (!options.timeoutBody) clearTimeout(timer)
    if (!response.body) {
      clearTimeout(timer)
      detach()
      return response
    }
    // body 交给调用方流式消费；空闲超时与外部取消都在流这一层生效，正常结束/取消/出错都会解绑
    return watchResponseBody(response, {
      idleTimeout: options.idleTimeout ?? 0,
      onInterrupt: () => controller.abort(),
      signal: options.signal,
      onSettled: () => {
        clearTimeout(timer)
        detach()
      }
    })
  } catch (error) {
    clearTimeout(timer)
    detach()
    // 外部取消统一成 AbortError：底层可能报 net::ERR_ABORTED 之类，调用方只能按 name 判断
    if (options.signal?.aborted) throw createAbortError()
    throw error
  }
}

/** net.request 的原始响应（能读到 set-cookie；net.fetch 的 Response 会把它当作 forbidden 头过滤掉） */
export interface RawNodeResponse {
  status: number
  headers: Record<string, string | string[]>
  body: Buffer
}

/**
 * 用 net.request（Node 风格）发请求并读回响应头与完整 body。
 * 与 requestRaw 不同：走 Electron net.request，`set-cookie` 以数组形式保留在 headers 里
 * （Electron 文档明确 set-cookie 恒为数组），供需要登录 cookie 的接口用。同样遵循 session 代理。
 */
export async function requestRawWithHeaders(
  url: string,
  options: RequestOptions & { maxBytes?: number } = {}
): Promise<RawNodeResponse> {
  const headers: Record<string, string> = { 'User-Agent': DEFAULT_UA, ...options.headers }
  if (options.cookie) headers['Cookie'] = options.cookie

  let body: string | undefined
  if (options.body != null) {
    if (typeof options.body === 'string') {
      body = options.body
    } else if (options.body instanceof URLSearchParams) {
      body = options.body.toString()
    } else {
      body = JSON.stringify(options.body)
      headers['Content-Type'] ??= 'application/json'
    }
  }

  throwIfAborted(options.signal)

  return await new Promise<RawNodeResponse>((resolve, reject) => {
    const req = net.request({
      method: options.method ?? 'GET',
      url: buildUrl(url, options.query),
      redirect: options.redirect
    })
    for (const [k, v] of Object.entries(headers)) req.setHeader(k, v)

    // 这里由本函数把 body 读完再返回，没有流式消费方：整体超时与空闲超时都直接掐请求。
    // 三个计时器/监听必须与 promise 同寿，任何一条结束路径都走 finish() 收敛。
    const timer = setTimeout(() => req.abort(), options.timeout ?? 15000)
    const idle = new IdleWatcher(options.idleTimeout ?? 0, () => req.abort())
    const detach = onAbortSignal(options.signal, () => req.abort())
    let settled = false
    const finish = (run: () => void): void => {
      if (settled) return
      settled = true
      idle.stop()
      clearTimeout(timer)
      detach()
      run()
    }
    // req.abort() 只会给出 net::ERR_ABORTED 之类的错误，外部取消要还原成 AbortError
    const toError = (e: Error): Error => (options.signal?.aborted ? createAbortError() : e)

    req.on('response', (res) => {
      const chunks: Buffer[] = []
      let bytes = 0
      idle.touch()
      res.on('data', (c: Buffer) => {
        bytes += c.length
        if (options.maxBytes !== undefined && bytes > options.maxBytes) {
          finish(() => reject(new Error('Response body exceeds its size limit')))
          req.abort()
          return
        }
        chunks.push(c)
        idle.touch()
      })
      res.on('end', () => {
        finish(() =>
          resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) })
        )
      })
      res.on('error', (e: Error) => finish(() => reject(toError(e))))
    })
    req.on('abort', () => finish(() => reject(createAbortError())))
    req.on('error', (e: Error) => finish(() => reject(toError(e))))
    if (body != null) req.write(body)
    req.end()
  })
}

export async function requestJson<T>(url: string, options: RequestOptions = {}): Promise<T> {
  const resp = await requestRaw(url, options)
  const text = await resp.text()
  try {
    return JSON.parse(text) as T
  } catch {
    // 网关/代理在拒绝请求时常返回空 body 或 HTML：把 HTTP 状态挂到错误上，调用方才能区分
    // 「服务器拒绝（401/403）」与「返回内容损坏」，而不是一律当成解析异常。
    const error = new SyntaxError(`Unexpected JSON response (HTTP ${resp.status})`) as SyntaxError & {
      status?: number
      emptyBody?: boolean
    }
    error.status = resp.status
    error.emptyBody = text.length === 0
    throw error
  }
}

export async function requestText(url: string, options: RequestOptions = {}): Promise<string> {
  const resp = await requestRaw(url, options)
  return resp.text()
}

export async function requestBuffer(url: string, options: RequestOptions = {}): Promise<Buffer> {
  const resp = await requestRaw(url, options)
  return Buffer.from(await resp.arrayBuffer())
}

export interface BufferedResponseMeta {
  status: number
  /** 响应头（全部小写键）；加密信封响应需要读 x-encrypted / x-nonce */
  headers: Record<string, string>
  body: Buffer
}

/** 读回状态码、响应头与完整二进制 body：给加密信封这类需要自检响应标记的短请求用 */
export async function requestBufferWithMeta(
  url: string,
  options: RequestOptions = {}
): Promise<BufferedResponseMeta> {
  const resp = await requestRaw(url, { timeoutBody: true, ...options })
  const headers: Record<string, string> = {}
  resp.headers.forEach((value, key) => {
    headers[key.toLowerCase()] = value
  })
  return { status: resp.status, headers, body: Buffer.from(await resp.arrayBuffer()) }
}
