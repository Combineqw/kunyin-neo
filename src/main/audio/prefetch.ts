import { setTimeout as delay, setImmediate as nextTurn } from 'node:timers/promises'
import { nativeAudioPrefetchCache } from '../native/bridge-runtime.js'
import { withBulkSlot } from '../net/bulkSlots'
import { parseContentRange, strongEtag } from '../net/contentRange'

const BLOCK_BYTES = 1024 * 1024
const MAX_PREFETCH_BYTES = 16 * BLOCK_BYTES
const PREFETCH_CONNECTIONS = 3
const PREFETCH_DELAY_MS = 650
const PREFETCH_REQUEST_MS = 8_000
const PREFETCH_SESSION_MS = 30_000

interface Representation {
  total: number
  etag: string
  contentType: string
  cache: BlockCache
}

interface BlockReader {
  close(): void
  readChunk(): Uint8Array | null | undefined
}

interface BlockCache {
  has(index: number): boolean
  put(index: number, bytes: Uint8Array): void
  complete(): boolean
  clear(): void
  nextMissing(offset: number, inflight: number[]): number
  read(start: number, end: number): BlockReader | null | undefined
}

/** Kept for builds without the new native addon. */
function createFallbackCache(total: number): BlockCache {
  const blocks = new Map<number, Uint8Array>()
  const count = Math.ceil(total / BLOCK_BYTES)
  return {
    has: (index) => blocks.has(index),
    put(index, bytes) {
      if (!blocks.has(index)) blocks.set(index, bytes)
    },
    complete: () => blocks.size === count,
    clear: () => blocks.clear(),
    nextMissing(offset, inflight) {
      const reader = Math.min(count - 1, Math.floor(offset / BLOCK_BYTES))
      for (let step = 1; step <= count; step++) {
        const index = (reader + step) % count
        if (!blocks.has(index) && !inflight.includes(index)) return index
      }
      return -1
    },
    read(start, end) {
      const parts: Uint8Array[] = []
      for (let offset = start; offset <= end;) {
        const block = blocks.get(Math.floor(offset / BLOCK_BYTES))
        if (!block) return
        const inBlock = offset % BLOCK_BYTES
        const last = Math.min(block.byteLength, inBlock + end - offset + 1)
        if (last <= inBlock) return
        parts.push(block.subarray(inBlock, last))
        offset += last - inBlock
      }
      return {
        close() {
          parts.length = 0
        },
        readChunk: () => parts.shift()?.slice()
      }
    }
  }
}

interface Segment {
  start: number
  end: number
  total: number
}

function canCache(headers: Headers): boolean {
  const encoding = headers.get('content-encoding')
  const cacheControl = headers.get('cache-control') ?? ''
  const vary = headers.get('vary') ?? ''
  return (
    (!encoding || encoding.toLowerCase() === 'identity') &&
    !/(?:^|,)\s*(?:no-store|no-cache|(?:s-maxage|max-age)\s*=\s*(?:0+|"0+"))\s*(?:=|,|$)/i.test(
      cacheControl
    ) &&
    !/(?:^|,)\s*(?:\*|range|if-range)\s*(?:,|$)/i.test(vary)
  )
}

function matchesLength(headers: Headers, length: number): boolean {
  const value = headers.get('content-length')
  return value === null || (/^\d+$/.test(value) && Number(value) === length)
}

/** One in-memory representation of the active ordinary audio stream. */
export class PlaybackPrefetch {
  private representation: Representation | undefined
  private work: AbortController | undefined
  private reader: AbortSignal | undefined
  private detachReader: (() => void) | undefined
  private failed = false
  private offset = 0
  private readonly url: string
  private readonly fetch: (url: string, options: RequestInit) => Promise<Response>

  constructor(url: string, fetch: (url: string, options: RequestInit) => Promise<Response>) {
    this.url = url
    this.fetch = fetch
  }

  get metadata(): Readonly<Representation> | undefined {
    return this.representation
  }

  /** Cancel network ownership. Completed blocks can still satisfy seeks on this track. */
  stop(): void {
    const work = this.work
    this.work = undefined
    work?.abort()
  }

  /** A changed representation invalidates the complete blocks as one unit. */
  discard(): void {
    this.stop()
    this.representation?.cache.clear()
    this.representation = undefined
  }

  close(): void {
    this.discard()
    this.detachReader?.()
    this.detachReader = undefined
    this.reader = undefined
  }

  ownReader(signal: AbortSignal): void {
    if (signal.aborted) return
    this.detachReader?.()
    this.reader = signal
    const stop = (): void => this.stop()
    signal.addEventListener('abort', stop, { once: true })
    this.detachReader = () => signal.removeEventListener('abort', stop)
  }

  owns(signal: AbortSignal): boolean {
    return this.reader === signal && !signal.aborted
  }

  observe(
    response: Response,
    segment: Segment | null,
    contentType: string,
    headers: Record<string, string>
  ): void {
    if (this.failed) return
    const etag = strongEtag(response.headers.get('etag'))
    if (
      !etag ||
      !segment ||
      segment.total <= BLOCK_BYTES ||
      segment.total > MAX_PREFETCH_BYTES ||
      (response.url && response.url !== this.url) ||
      !canCache(response.headers) ||
      !matchesLength(response.headers, segment.end - segment.start + 1)
    ) {
      this.discard()
      return
    }
    if (this.representation?.etag !== etag || this.representation.total !== segment.total) {
      this.discard()
      const cache: BlockCache =
        nativeAudioPrefetchCache(segment.total) ?? createFallbackCache(segment.total)
      this.representation = { etag, total: segment.total, contentType, cache }
    }
    this.offset = segment.start
    if (this.work || this.representation.cache.complete()) return
    const run = new AbortController()
    this.work = run
    const signal = AbortSignal.any([run.signal, AbortSignal.timeout(PREFETCH_SESSION_MS)])
    void this.fill(this.representation, headers, signal)
      .catch(() => {
        if (this.work !== run || run.signal.aborted) return
        // A CDN that ignores the range, changes version, or stalls stays on direct playback.
        this.failed = true
        this.discard()
      })
      .finally(() => {
        if (this.work === run) this.work = undefined
      })
  }

  /** Capture complete foreground blocks as they are consumed. The response remains pull-driven. */
  tap(
    source: ReadableStream<Uint8Array>,
    segment: Pick<Segment, 'start' | 'end'>,
    signal: AbortSignal
  ): ReadableStream<Uint8Array> {
    const representation = this.representation
    let reader = source.getReader()
    let offset = segment.start
    let pending: Uint8Array | undefined
    let cancelled = false
    let readingCache = false
    const cancelReader = async (
      target: ReadableStreamDefaultReader<Uint8Array>,
      reason?: unknown
    ): Promise<void> => {
      // Electron adapts a Node stream. Let its queued resume run before closing the adapter.
      await nextTurn()
      await target.cancel(reason).catch(() => {})
      target.releaseLock()
    }
    return new ReadableStream<Uint8Array>(
      {
        pull: async (output) => {
          try {
            if (
              !readingCache &&
              offset > segment.start &&
              offset <= segment.end &&
              this.owns(signal) &&
              this.representation === representation
            ) {
              const tail = this.read(offset, segment.end, signal)
              if (tail) {
                // Switch only when the whole remainder is present. Never wait for prefetch.
                void cancelReader(reader).catch(() => {})
                reader = tail.getReader()
                readingCache = true
                pending = undefined
              }
            }
            const { done, value } = await reader.read()
            if (cancelled) return
            if (done) {
              reader.releaseLock()
              output.close()
              return
            }
            if (
              !readingCache &&
              representation &&
              this.owns(signal) &&
              this.representation === representation &&
              offset + value.byteLength <= segment.end + 1
            ) {
              let cursor = 0
              while (cursor < value.byteLength && offset < representation.total) {
                const index = Math.floor(offset / BLOCK_BYTES)
                const inBlock = offset % BLOCK_BYTES
                const blockLength = Math.min(
                  BLOCK_BYTES,
                  representation.total - index * BLOCK_BYTES
                )
                const take = Math.min(value.byteLength - cursor, blockLength - inBlock)
                if (inBlock === 0) {
                  pending = representation.cache.has(index) ? undefined : new Uint8Array(blockLength)
                }
                pending?.set(value.subarray(cursor, cursor + take), inBlock)
                offset += take
                cursor += take
                if (inBlock + take === blockLength) {
                  if (pending) representation.cache.put(index, pending)
                  pending = undefined
                }
              }
              this.offset = offset
            } else if (
              !readingCache &&
              representation &&
              this.owns(signal) &&
              this.representation === representation &&
              offset + value.byteLength > segment.end + 1
            ) {
              this.failed = true
              this.discard()
            }
            output.enqueue(value)
          } catch (error) {
            if (!cancelled) {
              if (this.reader === signal) this.stop()
              reader.releaseLock()
              output.error(error)
            }
          }
        },
        cancel: async (reason) => {
          cancelled = true
          if (this.reader === signal) this.stop()
          await cancelReader(reader, reason)
        }
      },
      { highWaterMark: 0 }
    )
  }

  read(start: number, end: number, signal: AbortSignal): ReadableStream<Uint8Array> | undefined {
    const reader = this.representation?.cache.read(start, end)
    if (!reader) return
    let remaining = end - start + 1
    return new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          if (signal.aborted) {
            reader.close()
            controller.error(signal.reason)
            return
          }
          const chunk = reader.readChunk()
          if (!chunk || chunk.byteLength === 0 || chunk.byteLength > remaining) {
            reader.close()
            controller.error(new Error('音频预取区间不完整'))
            return
          }
          remaining -= chunk.byteLength
          controller.enqueue(chunk)
          if (remaining === 0) controller.close()
        },
        cancel() {
          reader.close()
        }
      },
      { highWaterMark: 0 }
    )
  }

  private async fill(
    representation: Representation,
    headers: Record<string, string>,
    signal: AbortSignal
  ): Promise<void> {
    await delay(PREFETCH_DELAY_MS, undefined, { signal })
    const { cache } = representation
    const inflight = new Set<number>()
    const worker = async (): Promise<void> => {
      while (!signal.aborted) {
        const index = cache.nextMissing(this.offset, [...inflight])
        if (index < 0) return
        inflight.add(index)
        await withBulkSlot(this.url, signal, async () => {
          if (cache.has(index)) return
          const block = await this.fetchBlock(index, representation, headers, signal)
          if (!signal.aborted && this.representation === representation) cache.put(index, block)
        })
        inflight.delete(index)
      }
    }
    await Promise.all(Array.from({ length: PREFETCH_CONNECTIONS }, worker))
  }

  private async fetchBlock(
    index: number,
    representation: Representation,
    originalHeaders: Record<string, string>,
    signal: AbortSignal
  ): Promise<Uint8Array> {
    const start = index * BLOCK_BYTES
    const end = Math.min(representation.total, start + BLOCK_BYTES) - 1
    const headers = new Headers(originalHeaders)
    headers.set('Range', `bytes=${start}-${end}`)
    headers.set('If-Range', representation.etag)
    headers.set('Accept-Encoding', 'identity')
    const abort = new AbortController()
    const requestSignal = AbortSignal.any([
      signal,
      abort.signal,
      AbortSignal.timeout(PREFETCH_REQUEST_MS)
    ])
    let body: ReadableStream<Uint8Array> | null = null
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
    try {
      const response = await this.fetch(this.url, {
        headers,
        signal: requestSignal,
        redirect: 'error'
      })
      body = response.body
      const range =
        response.status === 206 ? parseContentRange(response.headers.get('content-range')) : null
      const length = end - start + 1
      if (
        !body ||
        range?.start !== start ||
        range.end !== end ||
        range.total !== representation.total ||
        strongEtag(response.headers.get('etag')) !== representation.etag ||
        !canCache(response.headers) ||
        !matchesLength(response.headers, length)
      ) {
        throw new Error('上游无法提供相同版本的预取区间')
      }
      const bytes = new Uint8Array(length)
      reader = body.getReader()
      let received = 0
      for (;;) {
        const { value, done } = await reader.read()
        requestSignal.throwIfAborted()
        if (done) break
        if (value.byteLength > length - received) throw new Error('预取响应超出区间')
        bytes.set(value, received)
        received += value.byteLength
      }
      if (received !== length) throw new Error('预取响应提前结束')
      return bytes
    } finally {
      abort.abort()
      // Hold the bulk slot until body cancellation has completed.
      await nextTurn()
      if (reader) {
        await reader.cancel().catch(() => {})
        reader.releaseLock()
      } else {
        await body?.cancel().catch(() => {})
      }
    }
  }
}
