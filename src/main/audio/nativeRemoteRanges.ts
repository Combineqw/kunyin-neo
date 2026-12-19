import { parseContentRange, strongEtag } from '../net/contentRange'

interface Representation {
  url: string
  etag: string
  total: number
}

export type FetchRange = (headers: Record<string, string>, signal: AbortSignal) => Promise<Response>

export class NativeRemoteUrlExpired extends Error {
  constructor(status: number) {
    super(`在线音频地址已失效（HTTP ${status}）`)
  }
}

export interface NativeRangeBlock extends Representation {
  bytes: Uint8Array
  mime: string | null
  reusable: boolean
}

/** Admit only exact, bounded ranges from a single, uncompressed representation. */
export async function readNativeAudioRange(
  fetchRange: FetchRange,
  start: number,
  chunkBytes: number,
  maxBytes: number,
  signal: AbortSignal,
  known?: Representation
): Promise<NativeRangeBlock> {
  signal.throwIfAborted()
  const stop = new AbortController()
  const requestSignal = AbortSignal.any([signal, stop.signal, AbortSignal.timeout(15_000)])
  const requestedEnd = Math.min(known?.total ?? maxBytes, start + chunkBytes) - 1
  const headers: Record<string, string> = {
    Range: `bytes=${start}-${requestedEnd}`,
    'Accept-Encoding': 'identity'
  }
  if (known) headers['If-Range'] = known.etag

  let response: Response | undefined
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
  const cancel = (): void => {
    if (reader) void reader.cancel().catch(() => {})
  }
  requestSignal.addEventListener('abort', cancel, { once: true })
  try {
    response = await fetchRange(headers, requestSignal)
    requestSignal.throwIfAborted()
    if (response.status === 401 || response.status === 403 || response.status === 410) {
      throw new NativeRemoteUrlExpired(response.status)
    }
    const range = parseContentRange(response.headers.get('Content-Range'))
    const etag = strongEtag(response.headers.get('ETag'))
    const contentLength = response.headers.get('Content-Length')
    const encoding = response.headers.get('Content-Encoding')
    if (
      response.status !== 206 ||
      !response.body ||
      !range ||
      !etag ||
      range.start !== start ||
      range.end !== Math.min(requestedEnd, range.total - 1) ||
      range.total > maxBytes ||
      (encoding && encoding.toLowerCase() !== 'identity') ||
      (known &&
        (etag !== known.etag || range.total !== known.total || response.url !== known.url))
    ) {
      throw new Error('上游未提供一致的音频区间')
    }
    const length = range.end - range.start + 1
    if (contentLength !== null && contentLength !== String(length)) {
      throw new Error('音频区间响应长度不符')
    }

    const bytes = new Uint8Array(length)
    reader = response.body.getReader()
    let received = 0
    for (;;) {
      const { value, done } = await reader.read()
      requestSignal.throwIfAborted()
      if (done) break
      if (value.byteLength > length - received) throw new Error('音频区间响应过长')
      bytes.set(value, received)
      received += value.byteLength
    }
    if (received !== length) throw new Error('音频区间响应提前结束')
    const cacheControl = response.headers.get('Cache-Control') ?? ''
    const vary = response.headers.get('Vary') ?? ''
    return {
      bytes,
      total: range.total,
      etag,
      url: response.url,
      mime: response.headers.get('Content-Type'),
      reusable:
        !/(?:^|,)\s*(?:no-store|no-cache|(?:s-maxage|max-age)\s*=\s*"?0+"?)\s*(?:=|,|$)/i.test(cacheControl) &&
        !/(?:^|,)\s*(?:\*|range|if-range)\s*(?:,|$)/i.test(vary)
    }
  } finally {
    requestSignal.removeEventListener('abort', cancel)
    stop.abort()
    if (reader) {
      void reader.cancel().catch(() => {})
      reader.releaseLock()
    } else {
      void response?.body?.cancel().catch(() => {})
    }
  }
}
