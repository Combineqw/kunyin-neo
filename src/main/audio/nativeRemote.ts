import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import type { NativeAudioSnapshot } from '@common'
import { withBulkSlot } from '../net/bulkSlots'
import {
  nativeStreamCacheClose,
  nativeStreamCacheCreate,
  nativeStreamCacheNextOnlineReadSize,
  nativeStreamCacheSetTotalLength,
  nativeStreamCacheWriteChunkAsync
} from '../native/bridge-runtime.js'
import { nativePlayerOrchestrator } from './orchestrator'
import { fetchNativeAudioRange } from './protocol'
import { NativeRemoteUrlExpired, readNativeAudioRange } from './nativeRemoteRanges'
import {
  NATIVE_REMOTE_BLOCK_BYTES,
  NATIVE_REMOTE_MAX_TRACK_BYTES,
  readNativeRemoteStart,
  type NativeRemoteStart
} from './nativeRemoteLookahead'

const MAX_MEMORY_BYTES = 8 * 1024 * 1024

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
  private urlExpired = false

  constructor(
    private readonly url: string,
    private readonly isCurrent: () => boolean,
    private readonly virtual: boolean
  ) {}

  private assertActive(): void {
    this.stop.signal.throwIfAborted()
    if (!this.isCurrent()) throw new Error('播放会话已切换')
  }

  private async write(offset: number, bytes: Uint8Array): Promise<void> {
    this.assertActive()
    const chunk = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    const written = await nativeStreamCacheWriteChunkAsync(this.cacheId, offset, chunk)
    this.assertActive()
    if (written !== chunk.byteLength) {
      throw new Error('Rust 音频缓存写入失败')
    }
  }

  async prepare(warmed?: NativeRemoteStart): Promise<void> {
    const request = (headers: Record<string, string>, signal: AbortSignal): Promise<Response> =>
      fetchNativeAudioRange(this.url, headers, signal)
    const { signal } = this.stop
    const { first, format } = warmed ?? await readNativeRemoteStart(request, signal)
    this.assertActive()
    if (!nativeStreamCacheCreate(this.cacheId, MAX_MEMORY_BYTES, null)) {
      throw new Error('无法创建 Rust 音频缓存')
    }
    this.cacheCreated = true
    if (!nativeStreamCacheSetTotalLength(this.cacheId, first.total)) {
      throw new Error('无法更新 Rust 音频缓存长度')
    }
    await this.write(0, first.bytes)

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
        this.assertActive()
        const length =
          nativeStreamCacheNextOnlineReadSize(this.cacheId, offset, NATIVE_REMOTE_BLOCK_BYTES) ??
          NATIVE_REMOTE_BLOCK_BYTES
        if (length === 0) {
          await delay(120, undefined, { signal, ref: false })
          continue
        }
        const block = await withBulkSlot(this.url, signal, () =>
          readNativeAudioRange(
            request, offset, length, NATIVE_REMOTE_MAX_TRACK_BYTES, signal, first
          )
        )
        await this.write(offset, block.bytes)
        offset += block.bytes.byteLength
      }
    })().catch((error: unknown) => {
      if (this.cancelled) return
      this.urlExpired = error instanceof NativeRemoteUrlExpired
      this.fail(error instanceof Error ? error.message : '音频区间读取失败')
    })
  }

  needsFreshUrl(): boolean {
    return this.urlExpired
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
