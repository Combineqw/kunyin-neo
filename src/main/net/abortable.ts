/**
 * 请求取消与 body 空闲超时的公共零件。
 *
 * 单独成文件的原因：request.ts 依赖 electron，脚本里无法直接跑；这里的实现只用
 * 标准 AbortSignal / ReadableStream / 定时器，测试可以原样加载并逐条断言。
 */

/** 取消/超时统一用这个名字：调用方按 name 判断即可，不必 instanceof（跨上下文也成立） */
export function createAbortError(message = '请求已取消'): Error {
  const error = new Error(message)
  error.name = 'AbortError'
  return error
}

/** 已中止的 signal 必须同步失败，不能再发一次请求（下载取消后尤其明显） */
export function throwIfAborted(signal: AbortSignal | undefined, message = '请求已取消'): void {
  if (signal?.aborted) throw createAbortError(message)
}

/**
 * 把外部 signal 接到内部动作上，返回解绑函数。
 *
 * 解绑必须跟请求同寿地调用：调用方的 signal 往往活得比单次请求久（例如一次下载任务
 * 的 controller），不解绑就会在上面越积越多的监听器，最终触发 MaxListeners 警告。
 */
export function onAbortSignal(source: AbortSignal | undefined, handler: () => void): () => void {
  if (!source) return () => {}
  // 已经中止的 signal 不会再派发事件，必须当场补一次，否则调用方会一直等下去
  if (source.aborted) {
    handler()
    return () => {}
  }
  source.addEventListener('abort', handler, { once: true })
  return () => source.removeEventListener('abort', handler)
}

/**
 * body 阶段的空闲看门狗：每次 touch() 重新计时，超过 idleTimeout 没动静就回调一次。
 * idleTimeout <= 0 表示不看门（touch 空转），供未显式要求空闲超时的调用方复用同一份代码。
 */
export class IdleWatcher {
  private readonly idleTimeout: number
  private readonly onIdle: () => void
  private timer: ReturnType<typeof setTimeout> | undefined

  constructor(idleTimeout: number, onIdle: () => void) {
    this.idleTimeout = idleTimeout
    this.onIdle = onIdle
  }

  touch(): void {
    this.stop()
    if (!(this.idleTimeout > 0)) return
    this.timer = setTimeout(() => {
      this.timer = undefined
      this.onIdle()
    }, this.idleTimeout)
  }

  stop(): void {
    if (this.timer === undefined) return
    clearTimeout(this.timer)
    this.timer = undefined
  }
}

export interface WatchBodyOptions {
  /** 空闲多久算卡死；<= 0 关闭空闲看门狗，只保留 signal 联动 */
  idleTimeout: number
  /** 中断时立即停止底层 I/O，随后再取消 Web 流。 */
  onInterrupt?: () => void
  /** 外部取消信号：body 读到一半被取消时，底层读取要立刻停住 */
  signal?: AbortSignal
  /** 不管正常结束还是被中断都恰好调用一次（用来解绑 signal 监听） */
  onSettled?: () => void
}

/**
 * 给响应体套上「空闲看门狗 + 外部取消」，返回可直接交给调用方消费的流。
 *
 * 边界：requestRaw 只等到响应头就返回，body 由调用方自己读（下载管理器边下边写），
 * 所以空闲判定只能在流这一层做。流结束、调用方提前 cancel、读取出错、外部 abort
 * 四条路径都会收敛到一次中断：停看门狗、解绑 signal、底层读取置为 AbortError。
 */
export function watchBody(
  body: ReadableStream<Uint8Array>,
  options: WatchBodyOptions
): ReadableStream<Uint8Array> {
  const reader = body.getReader()
  let settled = false
  // 中断原因只记一次：看门狗与外部 abort 可能同时到达，后到的一方不能把先到的原因顶掉
  let aborted: Error | undefined

  // 先占位再赋值：onAbortSignal 对「已经中止的 signal」是同步回调的，
  // 直接 const detach = onAbortSignal(...) 会让回调走到 settle() 时踩在 detach 的 TDZ 上。
  let detach: () => void = () => {}

  const settle = (): void => {
    if (settled) return
    settled = true
    watcher.stop()
    detach()
    options.onSettled?.()
  }

  const cancelSource = async (reason: unknown): Promise<void> => {
    options.onInterrupt?.()
    // 让 Readable.toWeb 已排队的 resume 先完成，再取消适配器的流。
    await new Promise<void>((resolve) => setImmediate(resolve))
    await reader.cancel(reason)
  }

  const interrupt = (error: Error): void => {
    if (settled) return
    aborted = error
    settle()
    void cancelSource(error).catch(() => {})
  }

  const watcher = new IdleWatcher(options.idleTimeout, () => {
    interrupt(createAbortError(`响应体空闲超时（${options.idleTimeout}ms）`))
  })
  detach = onAbortSignal(options.signal, () => interrupt(createAbortError()))
  // 进来时就已经被取消：interrupt 已跑过，不能再把看门狗重新支起来
  if (!aborted) watcher.touch()

  return new ReadableStream<Uint8Array>(
    {
      async pull(controller): Promise<void> {
        if (aborted) {
          controller.error(aborted)
          return
        }
        try {
          const { done, value } = await reader.read()
          // 中断可能正好发生在 read 挂起期间：底层被 cancel 后这次 read 会以 done 收尾，
          // 若不在这里再看一眼 aborted，调用方会把「被打断」当成正常下载完成。
          if (aborted) {
            controller.error(aborted)
            return
          }
          if (settled) return
          if (done) {
            settle()
            controller.close()
            return
          }
          watcher.touch()
          controller.enqueue(value)
        } catch (error) {
          if (settled && !aborted) return
          settle()
          controller.error(aborted ?? error)
        }
      },
      cancel(reason): Promise<void> {
        if (settled) return Promise.resolve()
        settle()
        return cancelSource(reason)
      }
    },
    { highWaterMark: 0 }
  )
}

export function watchResponseBody(response: Response, options: WatchBodyOptions): Response {
  if (!response.body) return response
  const watched = new Response(watchBody(response.body, options), {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers
  })
  // 区间缓存用最终 URL 校验重定向前后的资源身份。
  Object.defineProperties(watched, {
    url: { value: response.url },
    redirected: { value: response.redirected },
    type: { value: response.type }
  })
  return watched
}
