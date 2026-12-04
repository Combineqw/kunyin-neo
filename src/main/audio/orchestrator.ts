import { closeSync, existsSync, openSync, readSync, statSync } from 'node:fs'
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
  nativeAudioSinkSeek,
  nativeAudioSinkSetVolume,
  nativeAudioSinkSnapshot,
  nativeAudioSinkStop,
  nativeAudioSinkSwitchDevice,
  nativeStreamCacheClose,
  nativeStreamCacheCreate,
  nativeStreamCacheSetTotalLength,
  nativeStreamCacheWriteChunk,
  type NativeAudioDeviceInfo,
  type NativeDspPipelineConfig,
  type NativeSinkSnapshot
} from '../native/bridge-runtime.js'

/** 单个本地音轨的读取上限：避免一次性把整首无损文件读进内存 */
export const MAX_LOCAL_TRACK_BYTES = 256 * 1024 * 1024
const LOCAL_READ_CHUNK_BYTES = 4 * 1024 * 1024

/**
 * 分块把本地文件写进原生 StreamCache，避免 readFileSync 一次性占用整首文件的内存。
 * 任一分块写入失败都会抛出，由调用方负责关闭已创建的缓存。
 */
function streamLocalFileIntoCache(filePath: string, cacheId: string, size: number): void {
  const fd = openSync(filePath, 'r')
  try {
    const chunk = Buffer.allocUnsafe(Math.min(LOCAL_READ_CHUNK_BYTES, Math.max(size, 1)))
    let offset = 0
    while (offset < size) {
      const want = Math.min(chunk.length, size - offset)
      const read = readSync(fd, chunk, 0, want, offset)
      if (read <= 0) {
        throw new Error(`读取文件在偏移 ${offset} 处提前结束`)
      }
      const written = nativeStreamCacheWriteChunk(cacheId, offset, chunk.subarray(0, read))
      if (written < read) {
        throw new Error(`写入流缓存失败（偏移 ${offset}，期望 ${read} 字节，实际 ${written}）`)
      }
      offset += read
    }
  } finally {
    closeSync(fd)
  }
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
  private volume: number = 1.0
  private muted: boolean = false
  private dspConfig: NativeDspPipelineConfig = createDefaultDspConfig()
  private targetDevice: string | null = null
  private exclusiveMode: boolean = false
  private forceVirtual: boolean = false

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
      if (!existsSync(options.filePath)) {
        return { ok: false, error: `文件不存在: ${options.filePath}` }
      }
      try {
        const ext = extname(options.filePath).replace('.', '').toLowerCase()
        if (!containerHint) {
          containerHint = ext
        }
        const fileStat = statSync(options.filePath)
        if (!fileStat.isFile()) {
          return { ok: false, error: `不是有效的音频文件: ${options.filePath}` }
        }
        if (fileStat.size > MAX_LOCAL_TRACK_BYTES) {
          return {
            ok: false,
            error: `音频文件过大（${fileStat.size} 字节，上限 ${MAX_LOCAL_TRACK_BYTES}）`
          }
        }
        cacheId = `local_cache_${randomBytes(6).toString('hex')}`

        const cacheCapacity = Math.max(fileStat.size, 8 * 1024 * 1024)
        if (!nativeStreamCacheCreate(cacheId, cacheCapacity, null)) {
          throw new Error('创建流缓存失败')
        }
        // 只有创建成功才认领：否则 catch 分支会去关一个从未存在的缓存。
        ownsCache = true
        streamLocalFileIntoCache(options.filePath, cacheId, fileStat.size)
        nativeStreamCacheSetTotalLength(cacheId, fileStat.size)
      } catch (err: unknown) {
        if (ownsCache && cacheId) {
          nativeStreamCacheClose(cacheId)
        }
        return { ok: false, error: `读取本地音频文件失败: ${(err as Error).message}` }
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
    if (!this.currentSinkId) return false
    return nativeAudioSinkStop(this.currentSinkId)
  }

  /**
   * 跳转时间戳（毫秒）
   */
  public seek(positionMs: number): boolean {
    if (!this.currentSinkId) return false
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
      droppedFrames: Number(snap.droppedFrames)
    }
  }

  /**
   * 关闭当前会话
   */
  public closeCurrent(): void {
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
