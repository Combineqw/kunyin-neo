import { readNativeAudioRange, type FetchRange, type NativeRangeBlock } from './nativeRemoteRanges'

export const NATIVE_REMOTE_BLOCK_BYTES = 256 * 1024
export const NATIVE_REMOTE_MAX_TRACK_BYTES = 64 * 1024 * 1024
const FIRST_RANGE_TIMEOUT_MS = 2000
const LOOKAHEAD_TTL_MS = 30_000

export interface NativeRemoteStart {
  first: NativeRangeBlock
  format: 'flac' | 'mp3'
}

function formatHint(bytes: Uint8Array): NativeRemoteStart['format'] | undefined {
  if (bytes[0] === 0x66 && bytes[1] === 0x4c && bytes[2] === 0x61 && bytes[3] === 0x43) {
    return 'flac'
  }
  let offset = 0
  if (bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33 && bytes.length >= 10) {
    const [a, b, c, d] = bytes.subarray(6, 10)
    if ((a | b | c | d) >= 128) return undefined
    offset = 10 + ((a << 21) | (b << 14) | (c << 7) | d)
    if (bytes[3] === 4 && (bytes[5] & 0x10) !== 0) offset += 10
  }
  const second = bytes[offset + 1]
  const third = bytes[offset + 2]
  if (
    offset + 4 <= bytes.length &&
    bytes[offset] === 0xff &&
    (second & 0xe0) === 0xe0 &&
    (second & 0x18) !== 0x08 &&
    (second & 0x06) === 0x02 &&
    (third & 0xf0) !== 0xf0 &&
    (third & 0x0c) !== 0x0c
  ) return 'mp3'
  return undefined
}

export async function readNativeRemoteStart(
  request: FetchRange,
  signal: AbortSignal
): Promise<NativeRemoteStart> {
  const bounded = AbortSignal.any([signal, AbortSignal.timeout(FIRST_RANGE_TIMEOUT_MS)])
  const first = await readNativeAudioRange(
    request,
    0,
    NATIVE_REMOTE_BLOCK_BYTES,
    NATIVE_REMOTE_MAX_TRACK_BYTES,
    bounded
  )
  const format = formatHint(first.bytes)
  if (!format) throw new Error('Rust 在线播放仅支持 MP3 和 FLAC')
  return { first, format }
}

interface WarmStart extends NativeRemoteStart {
  requestUrl: string
  expire: number
}

interface WarmRequest {
  key: string
  sessionId: string
  stop: AbortController
  expires: ReturnType<typeof setTimeout>
  ready?: WarmStart
}

/** One optional next-track start. Playback never waits for an unfinished prefetch. */
export class NativeRemoteLookahead {
  private current: WarmRequest | undefined

  async prepare(
    sessionId: string,
    key: string,
    load: (signal: AbortSignal) => Promise<WarmStart | undefined>
  ): Promise<void> {
    if (this.current?.key === key && this.current.sessionId === sessionId) return
    this.cancel()
    const stop = new AbortController()
    const expires = setTimeout(() => this.cancel(sessionId), LOOKAHEAD_TTL_MS)
    expires.unref()
    const request: WarmRequest = { key, sessionId, stop, expires }
    this.current = request
    try {
      const result = await load(stop.signal)
      if (this.current !== request) return
      if (!result?.first.reusable || (result.expire > 0 && result.expire <= Date.now())) {
        this.cancel(sessionId)
      } else {
        request.ready = result
      }
    } catch {
      if (this.current === request) this.cancel(sessionId)
    }
  }

  take(sessionId: string | undefined, key: string): WarmStart | undefined {
    const request = this.current
    this.cancel()
    if (!request || request.sessionId !== sessionId || request.key !== key || !request.ready) return
    if (request.ready.expire > 0 && request.ready.expire <= Date.now()) return
    return request.ready
  }

  cancel(sessionId?: string): void {
    const request = this.current
    if (!request || (sessionId && sessionId !== request.sessionId)) return
    this.current = undefined
    clearTimeout(request.expires)
    request.stop.abort()
  }
}
