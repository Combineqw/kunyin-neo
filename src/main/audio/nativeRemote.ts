import { randomUUID } from 'node:crypto'
import type { NativeAudioSnapshot } from '@common'
import { withBulkSlot } from '../net/bulkSlots'
import {
  nativeStreamCacheClose,
  nativeStreamCacheCreate,
  nativeStreamCacheSetTotalLength,
  nativeStreamCacheWriteChunk
} from '../native/bridge-runtime.js'
import { nativePlayerOrchestrator } from './orchestrator'
import { fetchNativeAudioRange } from './protocol'
import { readNativeAudioRange } from './nativeRemoteRanges'

const BLOCK_BYTES = 256 * 1024
const MAX_MEMORY_BYTES = 8 * 1024 * 1024
const MAX_TRACK_BYTES = 64 * 1024 * 1024
const FIRST_RANGE_TIMEOUT_MS = 2000

function formatHint(bytes: Uint8Array): 'flac' | 'mp3' | undefined {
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

/** One native remote session owns its requests, cache and borrowed sink. */
export class NativeRemoteSession {
  readonly id = randomUUID()
  private readonly stop = new AbortController()
  private readonly cacheId = `remote_${this.id}`
  private cacheCreated = false
  private startupTimer: ReturnType<typeof setTimeout> | undefined
  private playingRequested = false
  private cancelled = false
  private failure: string | undefined
  private failurePositionMs = 0
  private firstPcm = false

  constructor(
    private readonly url: string,
    private readonly isCurrent: () => boolean,
    private readonly virtual: boolean
  ) {}

  private assertActive(): void {
    this.stop.signal.throwIfAborted()
    if (!this.isCurrent()) throw new Error('播放会话已切换')
  }

  private write(offset: number, bytes: Uint8Array): void {
    this.assertActive()
    const chunk = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    if (nativeStreamCacheWriteChunk(this.cacheId, offset, chunk) !== chunk.byteLength) {
      throw new Error('Rust 音频缓存写入失败')
    }
  }

  async prepare(): Promise<void> {
    const request = (headers: Record<string, string>, signal: AbortSignal): Promise<Response> =>
      fetchNativeAudioRange(this.url, headers, signal)
    const { signal } = this.stop
    const firstRangeSignal = AbortSignal.any([signal, AbortSignal.timeout(FIRST_RANGE_TIMEOUT_MS)])
    const first = await readNativeAudioRange(request, 0, BLOCK_BYTES, MAX_TRACK_BYTES, firstRangeSignal)
    this.assertActive()
    const format = formatHint(first.bytes)
    if (!format) throw new Error('Rust 在线播放仅支持 MP3 和 FLAC')
    if (!nativeStreamCacheCreate(this.cacheId, MAX_MEMORY_BYTES, null)) {
      throw new Error('无法创建 Rust 音频缓存')
    }
    this.cacheCreated = true
    if (!nativeStreamCacheSetTotalLength(this.cacheId, first.total)) {
      throw new Error('无法更新 Rust 音频缓存长度')
    }
    this.write(0, first.bytes)

    // loadTrack with a cacheId attaches the sink synchronously before returning.
    const result = await nativePlayerOrchestrator.loadTrack({
      cacheId: this.cacheId,
      containerHint: format,
      forceVirtual: this.virtual
    })
    this.assertActive()
    const snapshot = result.snapshot
    if (!result.ok || !snapshot || snapshot.consumedFrames === undefined) {
      throw new Error('Rust 音频输出不可用')
    }
    if (snapshot.isVirtual !== this.virtual || snapshot.isExclusive) {
      throw new Error('Windows 共享模式音频设备不可用')
    }

    let offset = first.bytes.byteLength
    void (async () => {
      while (offset < first.total) {
        const block = await withBulkSlot(this.url, signal, () =>
          readNativeAudioRange(request, offset, BLOCK_BYTES, MAX_TRACK_BYTES, signal, first)
        )
        this.write(offset, block.bytes)
        offset += block.bytes.byteLength
      }
    })().catch((error: unknown) => {
      if (!this.cancelled) this.fail(error instanceof Error ? error.message : '音频区间读取失败')
    })
  }

  private watchOutput(positionMs?: number): void {
    clearTimeout(this.startupTimer)
    if (!this.playingRequested) return
    this.startupTimer = setTimeout(() => {
      const snapshot = nativePlayerOrchestrator.getSnapshot()
      if (snapshot?.status === 'ended') return
      if (!snapshot || (this.virtual ? !snapshot.queuedFrames : !snapshot.consumedFrames)) {
        this.fail('Rust 音频输出等待首帧超时', positionMs)
      }
    }, 5000)
  }

  play(): boolean {
    if (this.cancelled) return false
    if (!nativePlayerOrchestrator.play()) {
      this.fail('Rust 音频设备无法开始播放')
      return false
    }
    this.playingRequested = true
    // Hardware evidence is consumed output. Virtual evidence is decoded PCM in its queue.
    this.watchOutput()
    return true
  }

  pause(): boolean {
    if (this.cancelled) return false
    this.playingRequested = false
    clearTimeout(this.startupTimer)
    if (nativePlayerOrchestrator.pause()) return true
    this.fail('Rust 音频设备无法暂停')
    return false
  }

  seek(positionMs: number): boolean {
    if (this.cancelled) return false
    if (nativePlayerOrchestrator.seek(positionMs)) {
      this.firstPcm = false
      this.watchOutput(positionMs)
      return true
    }
    this.fail('Rust 音频缓冲区尚未覆盖定位点', positionMs)
    return false
  }

  snapshot(): NativeAudioSnapshot {
    if (!this.isCurrent() && !this.failure) this.fail('音源已切换，请重新播放')
    const snapshot = this.cancelled ? null : nativePlayerOrchestrator.getSnapshot()
    if (
      !this.failure &&
      (!snapshot || snapshot.status === 'error' || snapshot.isExclusive || snapshot.isVirtual !== this.virtual)
    ) {
      this.fail(snapshot?.lastError || 'Rust 音频输出中断', snapshot?.positionMs)
    }
    if (snapshot && (this.virtual ? snapshot.queuedFrames : snapshot.consumedFrames)) {
      this.firstPcm = true
    }
    const nativeStatus =
      this.failure || !snapshot
        ? 'error'
        : snapshot.status === 'playing' && !this.firstPcm
          ? 'buffering'
          : snapshot.status
    return {
      status: nativeStatus === 'buffering' || nativeStatus === 'error' ? 'idle' : nativeStatus,
      positionMs: this.failure ? this.failurePositionMs : (snapshot?.positionMs ?? 0),
      durationMs: snapshot?.durationMs ?? null,
      format: snapshot?.outputFormat ?? { sampleRate: 0, channels: 0 },
      deviceName: snapshot?.deviceName ?? null,
      queuedFrames: snapshot?.queuedFrames ?? 0,
      droppedFrames: snapshot?.droppedFrames ?? 0,
      remote: {
        sessionId: this.id,
        status: nativeStatus,
        output: this.virtual ? 'virtual' : 'hardware',
        firstPcm: this.firstPcm,
        error: this.failure
      }
    }
  }

  private fail(reason: string, positionMs?: number): void {
    if (this.cancelled) return
    this.failurePositionMs = positionMs ?? nativePlayerOrchestrator.getSnapshot()?.positionMs ?? 0
    this.failure = reason
    this.close()
  }

  close(): void {
    if (this.cancelled) return
    this.cancelled = true
    this.stop.abort()
    clearTimeout(this.startupTimer)
    if (nativePlayerOrchestrator.usesCache(this.cacheId)) nativePlayerOrchestrator.closeCurrent()
    if (this.cacheCreated) nativeStreamCacheClose(this.cacheId)
  }
}
