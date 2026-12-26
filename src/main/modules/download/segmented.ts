import { randomUUID } from 'node:crypto'
import { renameSync } from 'node:fs'
import { open, unlink } from 'node:fs/promises'
import type { FileHandle } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { onAbortSignal, throwIfAborted } from '../../net/abortable'
import { withBulkSlot } from '../../net/bulkSlots'
import { parseContentRange, strongEtag } from '../../net/contentRange'
import { callNativeDownloadRaw } from './dispatch.js'

const SEGMENT_BYTES = 1024 * 1024
const CONNECTIONS = 4
const MAX_SEGMENT_RETRIES = 1
export const MIN_SEGMENTED_BYTES = 2 * SEGMENT_BYTES

interface SegmentedDownloadOptions {
  url: string
  finalPath: string
  maxBytes: number
  signal: AbortSignal
  /** Keep the signal attached through consumption of the response body. */
  request: (signal: AbortSignal, headers: Record<string, string>) => Promise<Response>
  onBytes: (written: number, total: number) => void
}

class RangeUnavailable extends Error {}
class SegmentReadError extends Error {}

async function writeAt(file: FileHandle, chunk: Uint8Array, position: number): Promise<void> {
  let offset = 0
  while (offset < chunk.byteLength) {
    const { bytesWritten } = await file.write(
      chunk,
      offset,
      chunk.byteLength - offset,
      position + offset
    )
    if (bytesWritten === 0) throw new Error('分段下载写入不完整')
    offset += bytesWritten
  }
}

/**
 * Upstream fedb737 range transfers, adapted to this client's resumable download queue.
 * Only assemble a representation identified by a strong ETag and exact ranges.
 * The scratch file can contain gaps until every worker drains, so it stays separate
 * from the sequential downloader's resumable .tmp file.
 */
export async function trySegmentedDownload(opts: SegmentedDownloadOptions): Promise<boolean> {
  throwIfAborted(opts.signal)
  const transfer = new AbortController()
  const detach = onAbortSignal(opts.signal, () => transfer.abort())
  let scratch: string | undefined
  let file: FileHandle | undefined
  let total = 0
  let etag: string | null = null
  let written = 0
  let announceLayout!: () => void
  const layoutReady = new Promise<void>((resolve) => {
    announceLayout = resolve
  })

  /** Keep the host permit until EOF or cancellation, including during positional writes. */
  const fetchRange = async (state: { cursor: number }, requestedEnd: number): Promise<void> => {
    await withBulkSlot(opts.url, transfer.signal, async () => {
      throwIfAborted(transfer.signal)
      const request = new AbortController()
      const detachRequest = onAbortSignal(transfer.signal, () => request.abort())
      let response: Response | undefined
      let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
      let drained = false
      try {
        try {
          response = await opts.request(request.signal, {
            Range: `bytes=${state.cursor}-${requestedEnd}`,
            'Accept-Encoding': 'identity',
            ...(etag ? { 'If-Range': etag } : {})
          })
        } catch {
          throw new SegmentReadError('无法读取分段响应')
        }
        const range = parseContentRange(response.headers.get('content-range'))
        const responseTag = strongEtag(response.headers.get('etag'))
        const encoding = response.headers.get('content-encoding')?.toLowerCase()
        if (
          response.status !== 206 ||
          !response.body ||
          !range ||
          !responseTag ||
          (encoding && encoding !== 'identity') ||
          range.start !== state.cursor ||
          range.end !== requestedEnd ||
          (total && (range.total !== total || responseTag !== etag))
        ) {
          throw new RangeUnavailable()
        }
        const expectedBytes = requestedEnd - state.cursor + 1
        const length = response.headers.get('content-length')
        if (length !== null && (!/^\d+$/.test(length) || Number(length) !== expectedBytes))
          throw new RangeUnavailable()

        if (!file) {
          if (range.total < MIN_SEGMENTED_BYTES || range.total > opts.maxBytes)
            throw new RangeUnavailable()
          total = range.total
          etag = responseTag
          const candidate = join(dirname(opts.finalPath), `.kunyin-parts-${randomUUID()}.tmp`)
          file = await open(candidate, 'wx', 0o600)
          scratch = candidate
          announceLayout()
        }
        const handle = file
        reader = response.body.getReader()
        for (;;) {
          throwIfAborted(transfer.signal)
          const { done, value } = await reader.read().catch(() => {
            throw new SegmentReadError('分段响应中断')
          })
          throwIfAborted(transfer.signal)
          if (done) {
            drained = true
            if (state.cursor !== requestedEnd + 1) throw new SegmentReadError('分段响应提前结束')
            return
          }
          if (value.byteLength > requestedEnd + 1 - state.cursor) throw new RangeUnavailable()
          if (value.byteLength === 0) continue
          await writeAt(handle, value, state.cursor)
          // An abort during the async write must not publish progress to a restarted task.
          throwIfAborted(transfer.signal)
          state.cursor += value.byteLength
          written += value.byteLength
          opts.onBytes(written, total)
        }
      } finally {
        if (!drained) {
          request.abort()
          await (reader ? reader.cancel() : response?.body?.cancel())?.catch(() => {})
        }
        reader?.releaseLock()
        detachRequest()
      }
    })
  }

  const runRange = async (start: number, end: number): Promise<void> => {
    const state = { cursor: start }
    for (let attempt = 0; ; attempt++) {
      try {
        await fetchRange(state, end)
        return
      } catch (error) {
        throwIfAborted(transfer.signal)
        if (
          !(error instanceof SegmentReadError) ||
          state.cursor > end ||
          attempt >= MAX_SEGMENT_RETRIES
        )
          throw error
      }
    }
  }

  try {
    const probe = runRange(0, SEGMENT_BYTES - 1)
    await Promise.race([layoutReady, probe])
    let next = SEGMENT_BYTES
    // 剩余分段区间优先由 Rust 统一规划（与首段 [0, SEGMENT_BYTES-1] 衔接），缺导出时退回游标递增。
    const nativeRangesRaw = callNativeDownloadRaw(
      'nativeDownloadPlanSegmentRanges',
      JSON.stringify({ totalBytes: total, segmentBytes: SEGMENT_BYTES })
    )
    let plannedTail: Array<[number, number]> | null = null
    if (typeof nativeRangesRaw === 'string') {
      const parsed = JSON.parse(nativeRangesRaw) as { ranges: Array<[number, number]> }
      plannedTail = parsed.ranges.slice(1)
    }
    let tailIndex = 0
    const worker = async (): Promise<void> => {
      if (plannedTail) {
        while (tailIndex < plannedTail.length) {
          const range = plannedTail[tailIndex++]
          if (!range) break
          await runRange(range[0], range[1])
        }
        return
      }
      while (next < total) {
        const start = next
        next += SEGMENT_BYTES
        await runRange(start, Math.min(next, total) - 1)
      }
    }
    const workers = [probe.then(worker), ...Array.from({ length: CONNECTIONS - 1 }, worker)]
    try {
      await Promise.all(workers)
    } catch (error) {
      transfer.abort()
      await Promise.allSettled(workers)
      throw error
    }

    const completed = file
    const completedPath = scratch
    if (!completed || !completedPath || written !== total) throw new Error('分段下载字节数不完整')
    await completed.sync()
    await completed.close()
    file = undefined
    throwIfAborted(opts.signal)
    renameSync(completedPath, opts.finalPath)
    scratch = undefined
    return true
  } catch (error) {
    throwIfAborted(opts.signal)
    if (error instanceof RangeUnavailable || error instanceof SegmentReadError) return false
    throw error
  } finally {
    detach()
    try {
      if (file) await file.close()
    } finally {
      if (scratch) {
        await unlink(scratch).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== 'ENOENT') throw error
        })
      }
    }
  }
}
