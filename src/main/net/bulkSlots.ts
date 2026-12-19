// Shared by playback prefetch and download workers. Foreground readers do not queue here.
export const BULK_HOST_CONCURRENCY = 4

interface QueueEntry {
  grant(): void
}

interface HostQueue {
  active: number
  waiting: QueueEntry[]
}

const hosts = new Map<string, HostQueue>()

/**
 * The callback owns the slot until it settles. Await the body drain or cancellation
 * inside it so an open response cannot hand the same slot to another worker.
 */
export async function withBulkSlot<T>(
  url: string,
  signal: AbortSignal,
  task: () => Promise<T>
): Promise<T> {
  signal.throwIfAborted()
  const host = new URL(url).host
  let queue = hosts.get(host)
  if (!queue) {
    queue = { active: 0, waiting: [] }
    hosts.set(host, queue)
  }
  const ownedQueue = queue
  if (ownedQueue.active < BULK_HOST_CONCURRENCY) {
    ownedQueue.active++
  } else {
    await new Promise<void>((resolve, reject) => {
      const onAbort = (): void => {
        ownedQueue.waiting.splice(ownedQueue.waiting.indexOf(entry), 1)
        reject(signal.reason)
      }
      const entry: QueueEntry = {
        grant() {
          signal.removeEventListener('abort', onAbort)
          resolve()
        }
      }
      ownedQueue.waiting.push(entry)
      signal.addEventListener('abort', onAbort, { once: true })
    })
  }
  try {
    signal.throwIfAborted()
    return await task()
  } finally {
    const next = ownedQueue.waiting.shift()
    if (next) next.grant()
    else if (--ownedQueue.active === 0) hosts.delete(host)
  }
}
