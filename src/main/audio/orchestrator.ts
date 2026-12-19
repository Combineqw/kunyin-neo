import { open, stat } from 'node:fs/promises'
import { extname } from 'node:path'
import { randomBytes } from 'node:crypto'
import type { NativeAudioSnapshot } from '@common'
import {
  nativeAudioDevicesEnumerate,
  nativeAudioSinkClose,
  nativeAudioSinkConfigureDsp,
  nativeAudioSinkCreate,
  nativeAudioSinkPause,
  nativeAudioSinkPlay,
  nativeAudioSinkQueueNext,
  nativeAudioSinkClearQueueNext,
  nativeAudioSinkSeek,
  nativeAudioSinkSetVolume,
  nativeAudioSinkSnapshot,
  nativeAudioSinkStop,
  nativeAudioSinkSwitchDevice,
  nativeStreamCacheCancelFileLoad,
  nativeStreamCacheClose,
  nativeStreamCacheCreate,
  nativeStreamCacheLoadFile,
  nativeStreamCacheSetTotalLength,
  nativeStreamCacheWriteChunk,
  type NativeAudioDeviceInfo,
  type NativeDspPipelineConfig,
  type NativeSinkSnapshot
} from '../native/bridge-runtime.js'
// 新的 N-API 桥接（SetMixOptions/CancelTransition/TransitionLog/QueueNextWithMeta）在旧
// addon 和既有测试桩里可能不存在：命名导入只要有任意一个缺失就会在 ESM 链接期整体失败
// （scripts/main-process-audit-fixes-tests.mjs 的 bridge-runtime 桩就没有这些导出）。
// 故经命名空间对象按需取用，缺失时返回 false / '[]' 安全降级。
import * as nativeMixBridge from '../native/bridge-runtime.js'

function sinkQueueNextWithMeta(
  sinkId: string,
  nextCacheId: string,
  nextTrackId: number,
  metaJson: string
): boolean {
  try {
    const call = (nativeMixBridge as Record<string, unknown>).nativeAudioSinkQueueNextWithMeta
    return typeof call === 'function'
      ? call(sinkId, nextCacheId, nextTrackId, metaJson) === true
      : false
  } catch {
    return false
  }
}

function sinkSetMixOptions(sinkId: string, optionsJson: string): boolean {
  try {
    const call = (nativeMixBridge as Record<string, unknown>).nativeAudioSinkSetMixOptions
    return typeof call === 'function' ? call(sinkId, optionsJson) === true : false
  } catch {
    return false
  }
}

function sinkCancelTransition(sinkId: string): boolean {
  try {
    const call = (nativeMixBridge as Record<string, unknown>).nativeAudioSinkCancelTransition
    return typeof call === 'function' ? call(sinkId) === true : false
  } catch {
    return false
  }
}

function sinkTransitionLog(sinkId: string): string {
  try {
    const call = (nativeMixBridge as Record<string, unknown>).nativeAudioSinkTransitionLog
    if (typeof call !== 'function') return '[]'
    const raw = call(sinkId)
    return typeof raw === 'string' && raw.length > 0 ? raw : '[]'
  } catch {
    return '[]'
  }
}

/** 单个本地音轨的读取上限：避免一次性把整首无损文件读进内存 */
export const MAX_LOCAL_TRACK_BYTES = 256 * 1024 * 1024
const LOCAL_READ_CHUNK_BYTES = 4 * 1024 * 1024

/** Older addons still receive bounded blocks, with async file reads. */
async function loadLocalCacheLegacy(
  filePath: string,
  cacheId: string,
  signal: AbortSignal
): Promise<void> {
  if (!(await stat(filePath)).isFile()) throw new Error('不是有效的音频文件')
  signal.throwIfAborted()
  const file = await open(filePath, 'r')
  let created = false
  try {
    try {
      const metadata = await file.stat()
      signal.throwIfAborted()
      if (!metadata.isFile()) throw new Error('不是有效的音频文件')
      const { size } = metadata
      if (size > MAX_LOCAL_TRACK_BYTES) {
        throw new Error(`音频文件过大（${size} 字节，上限 ${MAX_LOCAL_TRACK_BYTES}）`)
      }
      created = !!nativeStreamCacheCreate(cacheId, Math.max(size, 8 * 1024 * 1024), null)
      if (!created) throw new Error('创建流缓存失败')
      const chunk = Buffer.allocUnsafe(Math.min(LOCAL_READ_CHUNK_BYTES, size))
      let offset = 0
      while (offset < size) {
        const want = Math.min(chunk.length, size - offset)
        const { bytesRead } = await file.read(chunk, 0, want, offset)
        signal.throwIfAborted()
        if (!bytesRead) throw new Error(`读取文件在偏移 ${offset} 处提前结束`)
        if (nativeStreamCacheWriteChunk(cacheId, offset, chunk.subarray(0, bytesRead)) < bytesRead) {
          throw new Error(`写入流缓存失败（偏移 ${offset}）`)
        }
        offset += bytesRead
      }
      nativeStreamCacheSetTotalLength(cacheId, size)
    } finally {
      await file.close()
    }
  } catch (error) {
    if (created) nativeStreamCacheClose(cacheId)
    throw error
  }
}

type PendingLocalLoad = { cacheId: string; abort: AbortController }

export type MixMode = 'off' | 'gaplessOnly' | 'autoMix'

/** Gapless/AutoMix options forwarded to the Rust sink as JSON. */
export type MixOptions = {
  mode: MixMode
  maxTransitionMs: number
  allowTempoAdjust: boolean
  loudnessBalance: boolean
}

/** Metadata describing the outgoing/incoming local tracks for a meta-aware hand-off. */
export type QueueNextMeta = {
  title?: string
  artist?: string
  album?: string
  albumArtist?: string
  trackNo?: number
  durationMs?: number
  replayGain?: {
    trackDb?: number
    albumDb?: number
    trackPeak?: number
    albumPeak?: number
  }
  /** Local file path of the outgoing (currently playing) track. */
  aPath?: string
  /** Local file path of the incoming track. */
  bPath?: string
  outputRateHint?: number
}

const MIX_MODES = ['off', 'gaplessOnly', 'autoMix'] as const

function isMixModeValue(value: unknown): value is MixMode {
  return MIX_MODES.some((mode) => mode === value)
}

function clampMixMaxTransitionMs(value: unknown, fallback: number): number {
  const numeric = typeof value === 'number' && Number.isFinite(value) ? value : fallback
  return Math.round(Math.max(200, Math.min(15000, numeric)))
}

export interface LoadTrackOptions {
  filePath?: string
  cacheId?: string
  containerHint?: string
  mimeHint?: string
  forceVirtual?: boolean
  dspConfig?: Partial<NativeDspPipelineConfig>
}

export function createDefaultDspConfig(): NativeDspPipelineConfig {
  return {
    eqEnabled: false,
    eqGainsDb: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
    replayGainDb: 0,
    volume: 1.0,
    muted: false,
    limiterEnabled: true
  }
}

/**
 * M45 全原生播放器会话调度中心 (Native Player Session Orchestrator)
 * 统一调度 StreamCache ➔ StreamDecoder ➔ NativeDspPipeline ➔ NativeAudioSink (WASAPI / Virtual)
 */
export class NativePlayerOrchestrator {
  private currentSinkId: string | null = null
  private currentCacheId: string | null = null
  private ownsCache: boolean = false
  private pendingLocalLoad: PendingLocalLoad | null = null
  private nextCacheId: string | null = null
  private ownsNextCache: boolean = false
  private volume: number = 1.0
  private muted: boolean = false
  private dspConfig: NativeDspPipelineConfig = createDefaultDspConfig()
  private targetDevice: string | null = null
  private exclusiveMode: boolean = false
  private forceVirtual: boolean = false
  private mixOptions: MixOptions = {
    mode: 'autoMix',
    maxTransitionMs: 4000,
    allowTempoAdjust: true,
    loudnessBalance: true
  }

  public constructor() {
    // 实例化音频编排器
  }

  /**
   * 加载音轨（支持本地文件路径直接读取或现有 StreamCache 挂载）
   */
  public async loadTrack(options: LoadTrackOptions): Promise<{
    ok: boolean
    sinkId?: string
    snapshot?: NativeSinkSnapshot
    error?: string
  }> {
    this.closeCurrent()

    const sinkId = `sink_${randomBytes(6).toString('hex')}`
    let cacheId = options.cacheId
    let containerHint = options.containerHint
    let ownsCache = false

    if (options.forceVirtual !== undefined) {
      this.forceVirtual = options.forceVirtual
    }

    if (options.filePath) {
      containerHint ||= extname(options.filePath).slice(1).toLowerCase()
      cacheId = `local_cache_${randomBytes(6).toString('hex')}`
      const pending = { cacheId, abort: new AbortController() }
      this.pendingLocalLoad = pending
      try {
        await (
          nativeStreamCacheLoadFile(cacheId, options.filePath) ??
          loadLocalCacheLegacy(options.filePath, cacheId, pending.abort.signal)
        )
        ownsCache = true
        pending.abort.signal.throwIfAborted()
      } catch (error) {
        if (ownsCache) nativeStreamCacheClose(cacheId)
        const detail =
          (error as NodeJS.ErrnoException)?.code === 'ENOENT'
            ? '文件不存在'
            : error instanceof Error
              ? error.message
              : String(error)
        return {
          ok: false,
          error: pending.abort.signal.aborted ? '播放会话已切换' : `读取本地音频文件失败: ${detail}`
        }
      } finally {
        if (this.pendingLocalLoad === pending) this.pendingLocalLoad = null
      }
    }

    if (!cacheId) {
      return { ok: false, error: '未提供有效的音频源（filePath 或 cacheId）' }
    }

    if (options.dspConfig) {
      this.dspConfig = { ...this.dspConfig, ...options.dspConfig }
    }

    const snapshot = nativeAudioSinkCreate(
      sinkId,
      cacheId,
      containerHint ?? null,
      options.mimeHint ?? null,
      this.dspConfig,
      this.forceVirtual
    )

    if (!snapshot) {
      if (ownsCache && cacheId) {
        nativeStreamCacheClose(cacheId)
      }
      return { ok: false, error: '创建原生音频 Sink 失败' }
    }

    this.currentSinkId = sinkId
    this.currentCacheId = cacheId
    this.ownsCache = ownsCache

    // Older addons lack audioSinkSetMixOptions; the bridge helper returns false and we ignore it.
    sinkSetMixOptions(sinkId, JSON.stringify(this.mixOptions))

    if (this.volume !== 1.0 || this.muted) {
      nativeAudioSinkSetVolume(sinkId, this.volume, this.muted)
    }

    if (this.targetDevice !== null || this.exclusiveMode) {
      nativeAudioSinkSwitchDevice(sinkId, this.targetDevice, this.exclusiveMode)
    }

    const currentSnap = nativeAudioSinkSnapshot(sinkId) ?? snapshot
    return { ok: true, sinkId, snapshot: currentSnap }
  }

  /**
   * 启动播放
   */
  public play(): boolean {
    if (!this.currentSinkId) return false
    return nativeAudioSinkPlay(this.currentSinkId)
  }

  /**
   * 暂停播放
   */
  public pause(): boolean {
    if (!this.currentSinkId) return false
    return nativeAudioSinkPause(this.currentSinkId)
  }

  /**
   * 停止播放并清空缓冲
   */
  public stop(): boolean {
    const cancelled = this.cancelPendingLocalLoad()
    this.clearQueueNext()
    if (!this.currentSinkId) return cancelled
    return nativeAudioSinkStop(this.currentSinkId)
  }

  /**
   * 为当前曲目的 EOF 预先武装下一首（无缝接曲 / AutoMix）。下一首须为本地文件；
   * sink 是否接受（格式、过渡策略等）由原生层决定，拒绝时返回 false，调用方走原有
   * Ended→下一首路径。带 meta 时优先走 meta 感知的 bridge，老 addon 不支持则回退旧接口。
   */
  public async queueNext(options: {
    filePath?: string
    cacheId?: string
    containerHint?: string
    trackId: number
    meta?: QueueNextMeta
  }): Promise<boolean> {
    if (!this.currentSinkId) return false
    this.clearQueueNext()
    let cacheId = options.cacheId
    let owns = false
    if (options.filePath) {
      cacheId = `gapless_cache_${randomBytes(6).toString('hex')}`
      try {
        await (
          nativeStreamCacheLoadFile(cacheId, options.filePath) ??
          loadLocalCacheLegacy(options.filePath, cacheId, new AbortController().signal)
        )
        owns = true
      } catch {
        nativeStreamCacheClose(cacheId)
        return false
      }
    }
    if (!cacheId) return false
    const sinkId = this.currentSinkId
    // Meta-aware bridge: if meta was supplied, try the new export first; it returns false
    // both for a real rejection and for an older addon lacking the export, so on false fall
    // back to the legacy call. A real rejection is then rejected by the legacy call too.
    let accepted = false
    if (options.meta) {
      const metaJson = JSON.stringify({
        ...options.meta,
        bPath: options.meta.bPath ?? options.filePath
      })
      accepted = sinkQueueNextWithMeta(sinkId, cacheId, options.trackId, metaJson)
    }
    if (!accepted) accepted = nativeAudioSinkQueueNext(sinkId, cacheId, options.trackId)
    if (!accepted) {
      if (owns) nativeStreamCacheClose(cacheId)
      return false
    }
    this.nextCacheId = cacheId
    this.ownsNextCache = owns
    return true
  }

  /** 清除已武装的下一首（不触碰正在播放的曲目）。 */
  public clearQueueNext(): void {
    if (this.currentSinkId) nativeAudioSinkClearQueueNext(this.currentSinkId)
    if (this.ownsNextCache && this.nextCacheId) {
      nativeStreamCacheClose(this.nextCacheId)
    }
    this.nextCacheId = null
    this.ownsNextCache = false
  }

  /**
   * 合并并下发 gapless/AutoMix 选项。无活动 sink 时仅更新本地态并返回 true；
   * 老 addon 不支持 audioSinkSetMixOptions 时返回 false（选项仍已记录，供下一个 sink 使用）。
   */
  public setMixOptions(options: Partial<MixOptions>): boolean {
    if (options.mode !== undefined && isMixModeValue(options.mode)) {
      this.mixOptions.mode = options.mode
    }
    if (options.maxTransitionMs !== undefined) {
      this.mixOptions.maxTransitionMs = clampMixMaxTransitionMs(
        options.maxTransitionMs,
        this.mixOptions.maxTransitionMs
      )
    }
    if (options.allowTempoAdjust !== undefined) {
      this.mixOptions.allowTempoAdjust = !!options.allowTempoAdjust
    }
    if (options.loudnessBalance !== undefined) {
      this.mixOptions.loudnessBalance = !!options.loudnessBalance
    }
    if (!this.currentSinkId) return true
    return sinkSetMixOptions(this.currentSinkId, JSON.stringify(this.mixOptions))
  }

  /**
   * 取消已武装/进行中的过渡而不停止当前曲目，并释放本编排器持有的下一首缓存
   * （与 clearQueueNext 共用同一份缓存所有权，不会重复 close）。
   */
  public cancelTransition(): boolean {
    const sinkId = this.currentSinkId
    const cancelled = sinkId ? sinkCancelTransition(sinkId) : false
    this.clearQueueNext()
    return cancelled
  }

  /** 结构化过渡决策日志（JSON 数组字符串）；无活动 sink 时为 '[]'。 */
  public getTransitionLog(): string {
    return this.currentSinkId ? sinkTransitionLog(this.currentSinkId) : '[]'
  }

  /**
   * 跳转时间戳（毫秒）
   */
  public seek(positionMs: number): boolean {
    if (!this.currentSinkId) return false
    // Rust sink clears its armed successor on seek; the caller re-arms if needed.
    this.clearQueueNext()
    return nativeAudioSinkSeek(this.currentSinkId, positionMs)
  }

  /**
   * 调节主音量与静音
   */
  public setVolume(volume: number, muted?: boolean): boolean {
    this.volume = Math.max(0, Math.min(1, volume))
    if (muted !== undefined) {
      this.muted = !!muted
    }
    if (!this.currentSinkId) return true
    return nativeAudioSinkSetVolume(this.currentSinkId, this.volume, this.muted)
  }

  /**
   * 动态下发 10 段 EQ 与 DSP 音效参数
   */
  public configureDsp(config: Partial<NativeDspPipelineConfig>): boolean {
    this.dspConfig = { ...this.dspConfig, ...config }
    if (!this.currentSinkId) return true
    const snap = nativeAudioSinkConfigureDsp(this.currentSinkId, this.dspConfig)
    return snap !== null
  }

  /**
   * 枚举系统所有音频输出设备
   */
  public getDevices(): NativeAudioDeviceInfo[] {
    return nativeAudioDevicesEnumerate()
  }

  /**
   * 动态热切换目标设备或开启 WASAPI 独占模式
   */
  public switchDevice(deviceName?: string | null, exclusive?: boolean): boolean {
    this.targetDevice = deviceName ?? null
    if (exclusive !== undefined) {
      this.exclusiveMode = exclusive
    }
    if (!this.currentSinkId) return true
    return nativeAudioSinkSwitchDevice(this.currentSinkId, this.targetDevice, this.exclusiveMode)
  }

  /**
   * 获取原生 Sink 快照
   */
  public getSnapshot(): NativeSinkSnapshot | null {
    if (!this.currentSinkId) return null
    return nativeAudioSinkSnapshot(this.currentSinkId)
  }

  /**
   * 合成为历史兼容的 NativeAudioSnapshot 格式，保障平滑回退
   */
  public synthesizeLegacySnapshot(): NativeAudioSnapshot | null {
    const snap = this.getSnapshot()
    if (!snap) return null
    const statusMap: Record<string, 'idle' | 'paused' | 'playing' | 'ended'> = {
      idle: 'idle',
      buffering: 'playing',
      playing: 'playing',
      paused: 'paused',
      ended: 'ended',
      error: 'idle'
    }
    return {
      status: statusMap[snap.status] ?? 'idle',
      positionMs: snap.positionMs,
      durationMs: snap.durationMs,
      format: {
        sampleRate: snap.outputFormat.sampleRate,
        channels: snap.outputFormat.channels
      },
      deviceName: snap.deviceName,
      queuedFrames: snap.queuedFrames,
      droppedFrames: Number(snap.droppedFrames),
      audibleTrackId: snap.audibleTrackId ?? null,
      nextArmed: snap.nextArmed === true,
      transition: snap.transition ?? null,
      limitedPeakDb: snap.limitedPeakDb,
      transitionsCompleted: snap.transitionsCompleted,
      transitionsCancelled: snap.transitionsCancelled
    }
  }

  /**
   * 关闭当前会话
   */
  public closeCurrent(): void {
    this.cancelPendingLocalLoad()
    this.clearQueueNext()
    if (this.currentSinkId) {
      nativeAudioSinkStop(this.currentSinkId)
      nativeAudioSinkClose(this.currentSinkId)
      this.currentSinkId = null
    }
    if (this.ownsCache && this.currentCacheId) {
      nativeStreamCacheClose(this.currentCacheId)
    }
    this.currentCacheId = null
    this.ownsCache = false
  }

  private cancelPendingLocalLoad(): boolean {
    const pending = this.pendingLocalLoad
    if (!pending) return false
    this.pendingLocalLoad = null
    pending.abort.abort()
    nativeStreamCacheCancelFileLoad(pending.cacheId)
    return true
  }

  /**
   * 当前是否有活动的 Sink 会话
   */
  public isActive(): boolean {
    return this.currentSinkId !== null
  }

  public usesCache(cacheId: string): boolean {
    return this.currentCacheId === cacheId
  }
}

export const nativePlayerOrchestrator = new NativePlayerOrchestrator()
