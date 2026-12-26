/**
 * LX 同步 RPC（帧编解码 Rust 优先，TS 兜底）。
 * - 请求帧带非空 `path` 数组；响应帧只有 `name` + `error` + `data`。
 * - `error` 无 omitempty：响应始终写 `"error":null` 或 `"error":"..."`。
 */
import { SyncProtocol } from './protocol'
import { callNativeSyncJson } from './native-dispatch.js'

export type RpcRequestHandler = (args: unknown[]) => Promise<unknown> | unknown

interface Pending {
  resolve: (v: unknown) => void
  reject: (e: Error) => void
  timer: ReturnType<typeof setTimeout>
}

export function buildRpcRequestFrame(
  method: string,
  seq: number,
  args: unknown[]
): { name: string; frame: string } {
  const raw = callNativeSyncJson(
    'nativeSyncRpcBuildRequest',
    method,
    seq,
    JSON.stringify(args)
  )
  if (raw != null) {
    return JSON.parse(raw) as { name: string; frame: string }
  }
  const name = `${method}__${seq}`
  const frame = {
    name,
    path: method.split('.'),
    data: args.map((v) => (v === undefined ? null : v))
  }
  return { name, frame: JSON.stringify(frame) }
}

export function replyOkFrame(name: string, result: unknown): string {
  const raw = callNativeSyncJson(
    'nativeSyncRpcEncodeReplyOk',
    name,
    result === undefined ? 'null' : JSON.stringify(result ?? null)
  )
  if (raw != null) return raw
  return JSON.stringify({ name, error: null, data: result === undefined ? null : result })
}

export function replyErrorFrame(name: string, err: string): string {
  const raw = callNativeSyncJson('nativeSyncRpcEncodeReplyError', name, err)
  if (raw != null) return raw
  return JSON.stringify({ name, error: err })
}

type IncomingClassification =
  | { kind: 'ignore' }
  | { kind: 'request'; name: string; method: string; args: unknown[] }
  | { kind: 'response'; name: string; error: string | null; data: unknown }

function classifyFrame(text: string): IncomingClassification {
  const raw = callNativeSyncJson('nativeSyncRpcClassifyIncoming', text)
  if (raw != null) return JSON.parse(raw) as IncomingClassification
  let obj: Record<string, unknown>
  try {
    obj = JSON.parse(text) as Record<string, unknown>
  } catch {
    return { kind: 'ignore' }
  }
  const name = typeof obj.name === 'string' ? obj.name : null
  if (!name) return { kind: 'ignore' }
  const path = obj.path
  if (Array.isArray(path) && path.length > 0) {
    const data = obj.data
    const args: unknown[] = data == null ? [] : Array.isArray(data) ? data : [data]
    return { kind: 'request', name, method: path.join('.'), args }
  }
  const err = typeof obj.error === 'string' && obj.error ? obj.error : null
  return {
    kind: 'response',
    name,
    error: err,
    data: obj.data ?? null
  }
}

export class SyncRpc {
  private pending = new Map<string, Pending>()
  private handlers = new Map<string, RpcRequestHandler>()
  private seq = Date.now()
  private destroyed = false

  constructor(
    private send: (msg: string) => boolean,
    private onError: (e: Error) => void
  ) {}

  register(method: string, handler: RpcRequestHandler): void {
    this.handlers.set(method, handler)
  }

  destroy(): void {
    this.destroyed = true
    for (const p of this.pending.values()) {
      clearTimeout(p.timer)
      p.reject(new Error('rpc destroyed'))
    }
    this.pending.clear()
  }

  call(method: string, ...args: unknown[]): Promise<unknown> {
    const { name, frame } = buildRpcRequestFrame(method, ++this.seq, args)
    return new Promise<unknown>((resolve, reject) => {
      if (!this.send(frame)) {
        reject(new Error('rpc send failed: socket closed'))
        return
      }
      const timer = setTimeout(() => {
        this.pending.delete(name)
        reject(new Error(`rpc timeout: ${method}`))
      }, SyncProtocol.RPC_TIMEOUT_MS)
      this.pending.set(name, { resolve, reject, timer })
    })
  }

  handleIncoming(text: string): void {
    if (this.destroyed) return
    const classified = classifyFrame(text)
    if (classified.kind === 'ignore') return
    if (classified.kind === 'request') {
      const handler = this.handlers.get(classified.method)
      if (!handler) {
        this.replyError(classified.name, `${classified.method} is not defined`)
        return
      }
      void this.runHandlerWithArgs(classified.name, handler, classified.args)
      return
    }

    const p = this.pending.get(classified.name)
    if (!p) return
    this.pending.delete(classified.name)
    clearTimeout(p.timer)
    if (classified.error) p.reject(new Error(`rpc error: ${classified.error}`))
    else p.resolve(classified.data ?? null)
  }

  private async runHandlerWithArgs(
    name: string,
    handler: RpcRequestHandler,
    args: unknown[]
  ): Promise<void> {
    try {
      const result = await handler(args)
      this.replyOk(name, result)
    } catch (e) {
      this.replyError(name, (e as Error).message ?? 'handler error')
    }
  }

  private replyOk(name: string, result: unknown): void {
    if (!this.send(replyOkFrame(name, result))) this.onError(new Error('rpc reply failed'))
  }

  private replyError(name: string, err: string): void {
    this.send(replyErrorFrame(name, err))
  }
}
