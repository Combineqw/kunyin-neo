/**
 * LX Music WebSocket 同步客户端（1:1 移植 Android sync/SyncClient.kt）。
 * 1. GET /hello 校验协议；2. GET /ah 密钥协商（clientID 快速校验或 CDK 激活）；
 * 3. WS /socket?i&t 建连；4. 解压帧交 SyncRpc；发帧前按大小 gzip；60s 心跳文本 "ping"。
 */
import WebSocket from 'ws'
import { requestRaw } from '../../net/request'
import { SyncProtocol } from './protocol'
import {
  aesDecrypt,
  aesEncrypt,
  compressMsg,
  decompressGzipBytes,
  decompressMsg,
  deriveAESKey,
  generateRsa,
  isGzipBytes,
  rsaDecrypt
} from './crypto'
import { SyncRpc } from './rpc'
import type { SyncListBridge } from './listBridge'
import { nativeSyncNormalizeBaseUrl } from '../../native/bridge'

/**
 * 握手响应体只有几十字节。request.ts 在响应头到达后就停掉整体超时，body 空闲超时默认 0
 * （不启用），于是服务端发完头却卡住 body 时 r.text() 会永久挂起，连接永远停在 connecting。
 */
const HANDSHAKE_IDLE_TIMEOUT_MS = 10000

export type SyncStatus = 'idle' | 'connecting' | 'syncing' | 'connected' | 'failed'
export interface SyncSession {
  clientId: string
  aesKey: string
  serverName: string
}

export interface SyncClientStateStore {
  load(): SyncSession | null
  save(s: SyncSession): void
  clearSession(): void
}

export class SyncClient {
  private ws: WebSocket | null = null
  private rpc: SyncRpc | null = null
  private heartbeat: ReturnType<typeof setInterval> | null = null

  private shouldStayConnected = false
  /**
   * 连接世代号：connect()/disconnect() 各自 +1。
   * 单靠 shouldStayConnected 挡不住「断开后又立刻重连」——旧的那次连接会把标志重新看成 true 并复活，
   * 世代号让每一次「用户意图」都有唯一身份，在途的旧尝试据此认出自己已被取代。
   */
  private connectEpoch = 0
  private lastArgs: { serverUrl: string; cdk: string; deviceName: string } | null = null
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private reconnectAttempts = 0

  private _status: SyncStatus = 'idle'
  private _lastError: string | null = null
  private statusCb: ((s: SyncStatus, err: string | null) => void) | null = null

  constructor(
    private state: SyncClientStateStore,
    private bridge: SyncListBridge
  ) {}

  onStatus(cb: (s: SyncStatus, err: string | null) => void): void {
    this.statusCb = cb
  }
  get status(): SyncStatus {
    return this._status
  }
  get lastError(): string | null {
    return this._lastError
  }
  private setStatus(s: SyncStatus, err: string | null = this._lastError): void {
    this._status = s
    this._lastError = err
    this.statusCb?.(s, err)
  }

  connect(serverUrl: string, cdk: string, deviceName: string): void {
    const newArgs = { serverUrl, cdk, deviceName }
    const busy =
      this._status === 'connecting' || this._status === 'syncing' || this._status === 'connected'
    if (busy && this.argsEqual(this.lastArgs, newArgs) && this.shouldStayConnected) return

    // 新一轮意图：先让所有在途的旧连接失效，即使参数完全相同。
    this.connectEpoch++
    this.shouldStayConnected = true
    this.lastArgs = newArgs
    this.reconnectAttempts = 0
    this.clearReconnect()
    this.teardownActive('reconnect')
    void this.connectInternal(serverUrl.trim().replace(/\/+$/, ''), cdk.trim(), deviceName)
  }

  disconnect(): void {
    // 让还在 probeHello/ensureSession 里的那次连接在下一个检查点安静退出，
    // 否则它会照旧落盘并建出一条用户已经不需要的 socket。
    this.connectEpoch++
    this.shouldStayConnected = false
    this.clearReconnect()
    this.setStatus('idle', null)
    this.teardownActive('bye')
  }

  private argsEqual(a: typeof this.lastArgs, b: typeof this.lastArgs): boolean {
    return (
      !!a && !!b && a.serverUrl === b.serverUrl && a.cdk === b.cdk && a.deviceName === b.deviceName
    )
  }

  private clearReconnect(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
  }

  private teardownActive(reason: string): void {
    if (this.heartbeat) {
      clearInterval(this.heartbeat)
      this.heartbeat = null
    }
    this.bridge.unregisterHandlers()
    this.rpc?.destroy()
    this.rpc = null
    const ws = this.ws
    this.ws = null
    if (ws) {
      try {
        ws.close(SyncProtocol.CLOSE_NORMAL, reason)
      } catch {
        /* noop */
      }
    }
  }

  private scheduleReconnect(): void {
    if (!this.shouldStayConnected) return
    const args = this.lastArgs
    if (!args) return
    this.clearReconnect()
    const attempt = ++this.reconnectAttempts
    const delayMs =
      attempt === 1
        ? 3000
        : attempt === 2
          ? 5000
          : attempt === 3
            ? 10000
            : attempt === 4
              ? 20000
              : 30000
    this.reconnectTimer = setTimeout(() => {
      if (!this.shouldStayConnected) return
      void this.connectInternal(
        args.serverUrl.trim().replace(/\/+$/, ''),
        args.cdk.trim(),
        args.deviceName
      )
    }, delayMs)
  }

  private async connectInternal(baseUrl: string, cdk: string, deviceName: string): Promise<void> {
    // 记下「我是哪一次连接」。之后每个检查点都拿它比对：只要用户在等待期间断开或发起了新连接，
    // 这一次就必须原地退出，不能落盘会话、不能建 socket、更不能把状态改成 syncing。
    const epoch = this.connectEpoch
    this.setStatus('connecting', null)
    try {
      const base = this.normalizeBase(baseUrl)
      await this.probeHello(base)
      if (this.isStale(epoch)) return
      const session = await this.ensureSession(base, cdk, deviceName, () => this.isStale(epoch))
      if (this.isStale(epoch)) return
      this.state.save(session)
      this.openWebSocket(base, session, epoch)
    } catch (t) {
      // 用户主动放弃不是失败：安静退出，不报错也不安排重连（重连只会把已经断开的连接又拉起来）。
      if (this.isStale(epoch)) return
      this.setStatus('failed', (t as Error).message ?? '连接失败')
      this.scheduleReconnect()
    }
  }

  private isStale(epochAtStart: number): boolean {
    return shouldAbandonConnect(epochAtStart, this.connectEpoch, this.shouldStayConnected)
  }

  private normalizeBase(url: string): string {
    const native = nativeSyncNormalizeBaseUrl(url)
    if (native) return native
    const lower = url.toLowerCase()
    if (lower.startsWith('http://') || lower.startsWith('https://')) return url
    if (lower.startsWith('ws://')) return 'http://' + url.slice('ws://'.length)
    if (lower.startsWith('wss://')) return 'https://' + url.slice('wss://'.length)
    return `http://${url}`
  }

  private async probeHello(base: string): Promise<void> {
    const r = await requestRaw(`${base}/hello`, {
      method: 'GET',
      idleTimeout: HANDSHAKE_IDLE_TIMEOUT_MS
    })
    if (!r.ok) throw new Error(`hello 失败: HTTP ${r.status}`)
    const body = (await r.text()).trim()
    if (body !== SyncProtocol.HELLO_MSG) {
      throw new Error(`服务器不是 LX Music 同步协议 (reply=${body})`)
    }
  }

  private async ensureSession(
    base: string,
    cdk: string,
    deviceName: string,
    isStale: () => boolean
  ): Promise<SyncSession> {
    const saved = this.state.load()
    if (saved) {
      const msg = `${SyncProtocol.AUTH_MSG}\n\n${deviceName}`
      const enc = aesEncrypt(msg, saved.aesKey)
      const auth = await this.callAuth(base, enc, saved.clientId)
      // 拿到响应可能已经过了几秒；此时用户若已断开，连密钥协商的后续都不该发生。
      if (isStale()) throw new ConnectAbandoned()
      const authBody = auth.body
      if (authBody != null) {
        const hello = safe(() => aesDecrypt(authBody, saved.aesKey))
        if (hello === SyncProtocol.HELLO_MSG) return saved
      }
    }

    // CDK 流程：本地 RSA keypair，公钥发服务端，服务端 RSA 加密回 clientID+key
    const kp = generateRsa()
    const body = [
      SyncProtocol.AUTH_MSG,
      kp.publicKeyPem,
      deviceName,
      SyncProtocol.CLIENT_KIND_MOBILE
    ].join('\n')
    const aesKey = deriveAESKey(cdk)
    const enc = aesEncrypt(body, aesKey)
    const auth = await this.callAuth(base, enc, null)
    // 停在这里尤其重要：CDK 激活是服务端的一次性动作，用户断开后不该再白白消耗它。
    if (isStale()) throw new ConnectAbandoned()
    if (auth.body == null) throw new Error(`CDK 激活失败（HTTP ${auth.status}）`)
    const decrypted = rsaDecrypt(auth.body, kp.privateKey).toString('utf-8')
    const info = JSON.parse(decrypted) as { clientId: string; key: string; serverName?: string }
    return { clientId: info.clientId, aesKey: info.key, serverName: info.serverName ?? '' }
  }

  /** 失败时把 HTTP 状态一起带回去：401 是 CDK 不对，5xx 是服务端自己的问题，两者提示不该一样。 */
  private async callAuth(
    base: string,
    encMsg: string,
    clientId: string | null
  ): Promise<{ body: string | null; status: number }> {
    const headers: Record<string, string> = { m: encMsg }
    if (clientId) headers.i = clientId
    const r = await requestRaw(`${base}/ah`, {
      method: 'GET',
      headers,
      idleTimeout: HANDSHAKE_IDLE_TIMEOUT_MS
    })
    if (!r.ok) return { body: null, status: r.status }
    return { body: await r.text(), status: r.status }
  }

  private openWebSocket(base: string, session: SyncSession, epoch: number): void {
    // 与 attachListeners 里 ws !== this.ws 的比对同源：谁拥有 this.ws 谁才算数。
    // 世代已经变了就说明这条 socket 出生即孤儿，建出来也只会是一条没人认领的长连接。
    if (this.isStale(epoch)) return

    const wsBase = base.replace(/^http/i, 'ws')
    const token = aesEncrypt(SyncProtocol.MSG_CONNECT, session.aesKey)
    const url = `${wsBase}/socket?i=${encodeURIComponent(session.clientId)}&t=${encodeURIComponent(token)}`

    this.setStatus('syncing', null)
    const ws = new WebSocket(url)
    ws.binaryType = 'nodebuffer'
    // 从构造到认领之间虽然没有 await，但 socket 已经在跑了；此时若世代已变，
    // 它出生就是孤儿，认领进来只会多一条关不掉的长连接——就地销毁再退出。
    if (this.isStale(epoch)) {
      ws.terminate()
      return
    }
    this.ws = ws
    this.attachListeners(ws)
  }

  private sendFrame(text: string): boolean {
    const ws = this.ws
    if (!ws || ws.readyState !== WebSocket.OPEN) return false
    try {
      ws.send(compressMsg(text))
      return true
    } catch {
      return false
    }
  }

  private attachListeners(ws: WebSocket): void {
    ws.on('open', () => {
      if (ws !== this.ws) {
        ws.terminate()
        return
      }
      // 这里**不能**清零 reconnectAttempts：open 只说明 TCP 连上了，
      // 服务器完全可能接受后立刻关闭（鉴权被拒、配额用尽、正在重启）。
      // 在那条路径上每次重连都会重新从 3s 起步，scheduleReconnect 的
      // 3/5/10/20/30s 指数退避会退化成恒定 3s 无限重连，等于把退避废掉。
      // 真正的「连上了」以收到服务端消息为准，见 message 处理里的清零。
      const localRpc = new SyncRpc(
        (m) => this.sendFrame(m),
        () => {}
      )
      this.bridge.registerHandlers(localRpc)
      this.rpc = localRpc
      if (this.heartbeat) clearInterval(this.heartbeat)
      this.heartbeat = setInterval(() => {
        const cur = this.ws
        if (!cur || cur !== ws) {
          if (this.heartbeat) clearInterval(this.heartbeat)
          return
        }
        if (cur.readyState === WebSocket.OPEN) cur.send('ping')
      }, SyncProtocol.HEARTBEAT_SECS * 1000)
    })

    ws.on('message', (data: WebSocket.RawData, isBinary: boolean) => {
      if (ws !== this.ws) return
      let plain: string
      try {
        if (isBinary) {
          const raw = data as Buffer
          plain = isGzipBytes(raw) ? decompressGzipBytes(raw) : raw.toString('utf-8')
          plain = decompressMsg(plain)
        } else {
          plain = decompressMsg(data.toString())
        }
      } catch (e) {
        this._lastError = `decompress failed: ${(e as Error).message}`
        return
      }
      // 收到任何帧（含心跳）都说明服务端确实在服务这条连接，此时才允许把退避重置。
      this.reconnectAttempts = 0
      if (plain === 'ping' || plain === 'pong') return
      this.rpc?.handleIncoming(plain)
      if (this._status === 'syncing') this.setStatus('connected', null)
    })

    ws.on('close', () => {
      if (ws !== this.ws) return
      if (this.heartbeat) clearInterval(this.heartbeat)
      this.bridge.unregisterHandlers()
      this.rpc?.destroy()
      this.rpc = null
      this.ws = null
      if (this._status !== 'failed') this.setStatus('idle', this._lastError)
      this.scheduleReconnect()
    })

    ws.on('error', (err: Error) => {
      if (ws !== this.ws) return
      if (this.heartbeat) clearInterval(this.heartbeat)
      this.bridge.unregisterHandlers()
      this.rpc?.destroy()
      this.rpc = null
      this.ws = null
      this.setStatus('failed', err.message ?? '连接异常')
      this.scheduleReconnect()
    })
  }
}

/** 连接在等待期间被用户放弃时抛出，只用于跳出协商流程，不对外呈现为失败。 */
class ConnectAbandoned extends Error {}

/**
 * 一次在途连接是否应该放弃。
 * 两个条件缺一不可：世代号没变（没有被更新的 connect/disconnect 取代），且用户仍然想要连接。
 * 只比布尔标志的话，「断开→立刻重连」时旧尝试会看到标志重新为 true 而复活成第二条连接。
 */
export function shouldAbandonConnect(
  epochAtStart: number,
  currentEpoch: number,
  shouldStayConnected: boolean
): boolean {
  return epochAtStart !== currentEpoch || !shouldStayConnected
}

function safe<T>(fn: () => T): T | null {
  try {
    return fn()
  } catch {
    return null
  }
}
