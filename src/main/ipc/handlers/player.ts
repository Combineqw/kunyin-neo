import { existsSync, readFileSync } from 'node:fs'
import { access, open } from 'node:fs/promises'
import { basename, dirname, extname, join } from 'node:path'
import { app } from 'electron'
import {
  EMPTY_LYRIC,
  IpcChannels,
  type AudioStreamOptions,
  type AudioStreamResult,
  type Lyric,
  type MediaInfoResult,
  type MusicItem,
  getMusicItemKey
} from '@common'
import { handle } from '../helpers'
import { getProvider } from '../../providers'
import {
  currentMediaResolutionKey,
  resolveMediaInfo as resolveMedia,
  invalidateMediaUrl
} from '../../providers/getUrl'
import {
  fetchNativeAudioRange,
  probeUnsupportedAv3a,
  registerAudioStream,
  requiresAv3aProbe
} from '../../audio/protocol'
import { NativeRemoteSession } from '../../audio/nativeRemote'
import { NativeRemoteUrlExpired } from '../../audio/nativeRemoteRanges'
import { NativeRemoteLookahead, readNativeRemoteStart } from '../../audio/nativeRemoteLookahead'
import { appleAudioSpec, clearAppleAudio, prepareAppleAudio } from '../../audio/appleMusic'
import { appEvent } from '../../core/events'
import { getCachedLyric, setCachedLyric, setCachedLyricMiss } from '../../cache/lyricCache'
import { getRedirect } from '../../store/library'
import { getSettings } from '../../store/settings'
import { getKgFallbackLyric } from '../../providers/kg/lyric'
import { MAX_TTML_BYTES, ttmlToElrc } from '../../lyric/ttmlElrc'
import {
  nativeAudioCencClassicAvailable,
  nativeAudioBackendCapabilities,
  nativeAudioPlay,
  nativeAudioSeek,
  nativeAudioSnapshot,
  nativeAudioStartFile,
  nativeAudioStop,
  nativePlaybackLoad
} from '../../native/bridge-runtime.js'
import {
  nativePlayerOrchestrator,
  type LoadTrackOptions,
  type MixOptions
} from '../../audio/orchestrator'
import { withBulkSlot } from '../../net/bulkSlots'

/**
 * 播放/歌词相关 IPC。
 * - 播放地址：走 getUrl.resolveMediaInfo（Provider 自定义优先，否则后端 getUrl + 注入 authst）。
 * - 音频流：解析后注册到 kunyin:// 协议，返回协议 URL 喂 <audio>（统一超时/解密/自愈）。
 * - 歌词：分发到 Provider。
 */

/** 读本地歌曲的同目录同名 .lrc 歌词；utf-8 优先，乱码时回退 gb18030 */
function readSidecarLrc(filePath?: string): string {
  if (!filePath) return ''
  try {
    const lrcPath = join(dirname(filePath), `${basename(filePath, extname(filePath))}.lrc`)
    if (!existsSync(lrcPath)) return ''
    const buf = readFileSync(lrcPath)
    const utf8 = buf.toString('utf-8')
    // U+FFFD 出现说明不是合法 utf-8，按国标编码重解
    if (utf8.includes('\uFFFD')) return new TextDecoder('gb18030').decode(buf)
    return utf8
  } catch {
    return ''
  }
}

/** 读取同名 TTML，限制读取大小并保留逐词时间。 */
async function readSidecarTtml(filePath?: string): Promise<string> {
  if (!filePath) return ''
  try {
    const path = join(dirname(filePath), basename(filePath, extname(filePath)) + '.ttml')
    const file = await open(path, 'r')
    try {
      const { size } = await file.stat()
      if (size === 0 || size > MAX_TTML_BYTES) return ''
      const bytes = Buffer.alloc(size + 1)
      const { bytesRead } = await file.read(bytes, 0, bytes.length, 0)
      if (bytesRead !== size) return ''
      return ttmlToElrc(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, size)))
    } finally {
      await file.close()
    }
  } catch {
    return ''
  }
}

function hasMainLyric(lyric: Lyric): boolean {
  return !!(lyric.ttml?.trim() || lyric.char.trim() || lyric.lrc.trim())
}

async function loadKgFallback(item: MusicItem): Promise<Lyric> {
  return getKgFallbackLyric(item.title, item.artist, item.duration).catch(() => ({
    ...EMPTY_LYRIC
  }))
}

export function registerPlayerHandlers(): void {
  let pendingPlayback: AbortController | undefined
  /** File path of the local track currently playing natively; fed as `aPath` to AutoMix meta. */
  let currentLocalPath: string | undefined
  let remote: {
    session: NativeRemoteSession
    sourceKey: string
    fallback: (refreshUrl: boolean) => Promise<string | null>
  } | undefined
  const lookahead = new NativeRemoteLookahead()
  appEvent.on('custom-sources-updated', () => lookahead.cancel())

  function lookaheadKey(item: MusicItem, qualityId: string, sourceKey: string): string {
    return JSON.stringify([getMusicItemKey(item), qualityId, sourceKey])
  }

  function closeRemote(): void {
    lookahead.cancel()
    remote?.session.close()
    remote = undefined
  }

  app.once('before-quit', () => {
    pendingPlayback?.abort()
    closeRemote()
    nativePlayerOrchestrator.closeCurrent()
    void clearAppleAudio()
  })

  handle(IpcChannels.NATIVE_AUDIO_SNAPSHOT, () => {
    if (remote) return remote.session.snapshot()
    if (nativePlayerOrchestrator.isActive()) {
      return nativePlayerOrchestrator.synthesizeLegacySnapshot() ?? nativeAudioSnapshot()
    }
    return nativeAudioSnapshot()
  })
  handle(IpcChannels.NATIVE_AUDIO_SEEK, (positionMs: number) => {
    if (remote) {
      remote.session.seek(positionMs)
      return remote.session.snapshot()
    }
    if (nativePlayerOrchestrator.isActive()) {
      nativePlayerOrchestrator.seek(positionMs)
      return nativePlayerOrchestrator.synthesizeLegacySnapshot()
    }
    return nativeAudioSeek(positionMs)
  })

  // 原生播放器会话调度 IPC (M45)
  handle(IpcChannels.NATIVE_PLAYER_LOAD, (options: LoadTrackOptions) => {
    pendingPlayback?.abort()
    closeRemote()
    return nativePlayerOrchestrator.loadTrack(options)
  })
  handle(IpcChannels.NATIVE_PLAYER_PLAY, () =>
    remote ? remote.session.play() : nativePlayerOrchestrator.play()
  )
  handle(IpcChannels.NATIVE_PLAYER_REPLAY, (sessionId?: string) => {
    if (remote) {
      if (sessionId !== remote.session.id || remote.session.snapshot().status !== 'ended') return false
      return remote.session.seek(0) && remote.session.play()
    }
    if (sessionId) return false
    if (nativePlayerOrchestrator.isActive()) {
      return nativePlayerOrchestrator.getSnapshot()?.status === 'ended' &&
        nativePlayerOrchestrator.seek(0) && nativePlayerOrchestrator.play()
    }
    return nativeAudioSnapshot()?.status === 'ended' && !!nativeAudioSeek(0) && !!nativeAudioPlay()
  })
  handle(IpcChannels.NATIVE_PLAYER_PAUSE, () => {
    if (!remote) return nativePlayerOrchestrator.pause()
    lookahead.cancel()
    return remote.session.pause()
  })
  handle(IpcChannels.NATIVE_PLAYER_STOP, () => {
    pendingPlayback?.abort()
    if (!remote) return nativePlayerOrchestrator.stop()
    closeRemote()
    return true
  })
  handle(IpcChannels.NATIVE_PLAYER_SEEK, (positionMs: number) =>
    remote ? remote.session.seek(positionMs) : nativePlayerOrchestrator.seek(positionMs)
  )
  handle(IpcChannels.NATIVE_PLAYER_VOLUME, (volume: number, muted?: boolean) =>
    nativePlayerOrchestrator.setVolume(volume, muted)
  )
  handle(IpcChannels.NATIVE_PLAYER_CONFIGURE_DSP, (config: unknown) =>
    nativePlayerOrchestrator.configureDsp(
      config as Parameters<typeof nativePlayerOrchestrator.configureDsp>[0]
    )
  )
  handle(IpcChannels.NATIVE_PLAYER_GET_DEVICES, () => nativePlayerOrchestrator.getDevices())
  handle(IpcChannels.NATIVE_PLAYER_SWITCH_DEVICE, (deviceName?: string, exclusive?: boolean) =>
    nativePlayerOrchestrator.switchDevice(deviceName, exclusive)
  )
  handle(IpcChannels.NATIVE_PLAYER_SNAPSHOT, () => nativePlayerOrchestrator.getSnapshot())
  handle(
    IpcChannels.NATIVE_PLAYER_QUEUE_NEXT,
    async (item: MusicItem | null, trackIndex?: number): Promise<boolean> => {
      if (!item || typeof trackIndex !== 'number') {
        nativePlayerOrchestrator.clearQueueNext()
        return false
      }
      if (item.type !== 'local' || !item.filePath) return false
      // 元数据仅在 MusicItem 公共字段外可选携带；缺失时按 undefined 传给原生层。
      const extra = item as MusicItem & {
        albumArtist?: unknown
        trackNo?: unknown
        trackNumber?: unknown
      }
      const rawTrackNo = extra.trackNo ?? extra.trackNumber
      const trackNo =
        typeof rawTrackNo === 'number' && Number.isFinite(rawTrackNo) ? rawTrackNo : undefined
      return nativePlayerOrchestrator.queueNext({
        filePath: item.filePath,
        containerHint: extname(item.filePath).slice(1).toLowerCase() || undefined,
        trackId: trackIndex,
        meta: {
          title: item.title,
          artist: item.artist,
          album: item.album,
          albumArtist: typeof extra.albumArtist === 'string' ? extra.albumArtist : undefined,
          trackNo,
          durationMs: item.duration,
          replayGain: item.replayGain,
          aPath: currentLocalPath,
          bPath: item.filePath,
          outputRateHint: undefined
        }
      })
    }
  )
  handle(IpcChannels.NATIVE_PLAYER_SET_MIX_OPTIONS, (options?: Partial<MixOptions>) =>
    nativePlayerOrchestrator.setMixOptions(options ?? {})
  )
  handle(IpcChannels.NATIVE_PLAYER_CANCEL_TRANSITION, () =>
    nativePlayerOrchestrator.cancelTransition()
  )
  handle(IpcChannels.NATIVE_PLAYER_TRANSITION_LOG, () =>
    nativePlayerOrchestrator.getTransitionLog()
  )
  handle(IpcChannels.PLAYER_NATIVE_REMOTE_FALLBACK, (sessionId: string) => {
    if (remote?.session.id !== sessionId) return null
    const { fallback, session } = remote
    closeRemote()
    return fallback(session.needsFreshUrl())
  })
  handle(
    IpcChannels.PLAYER_NATIVE_REMOTE_LOOKAHEAD,
    async (sessionId: string, item: MusicItem | null, qualityId: string) => {
      if (remote?.session.id !== sessionId) return
      if (item === null) {
        lookahead.cancel(sessionId)
        return
      }
      if (item.type === 'local' || typeof qualityId !== 'string' || !qualityId) return
      const sourceKey = currentMediaResolutionKey()
      if (remote.sourceKey !== sourceKey) return
      await lookahead.prepare(sessionId, lookaheadKey(item, qualityId, sourceKey), async (signal) => {
        const info = await resolveMedia(item, qualityId)
        if (
          signal.aborted ||
          currentMediaResolutionKey() !== sourceKey ||
          !info.isSuccess ||
          !/^https?:\/\//i.test(info.playUrl) ||
          info.kind === 'apple-hls' ||
          info.encryptionInfo?.isEncrypt ||
          info.encryptionInfo?.ekey ||
          requiresAv3aProbe(info.playUrl, item.type, info.quality || qualityId)
        ) return
        const start = await withBulkSlot(info.playUrl, signal, () =>
          readNativeRemoteStart(
            (headers, rangeSignal) => fetchNativeAudioRange(info.playUrl, headers, rangeSignal),
            signal
          )
        )
        if (currentMediaResolutionKey() !== sourceKey) return
        return { ...start, requestUrl: info.playUrl, expire: info.expire }
      })
    }
  )

  handle(
    IpcChannels.PLAYER_RESOLVE_URL,
    (item: MusicItem, qualityId: string): Promise<MediaInfoResult> => resolveMedia(item, qualityId)
  )

  handle(
    IpcChannels.PLAYER_STREAM,
    async (
      item: MusicItem,
      qualityId: string,
      options?: AudioStreamOptions
    ): Promise<AudioStreamResult> => {
      pendingPlayback?.abort()
      const request = new AbortController()
      pendingPlayback = request
      const requestSourceKey = currentMediaResolutionKey()
      const warmed = lookahead.take(
        remote?.session.id,
        lookaheadKey(item, qualityId, requestSourceKey)
      )
      closeRemote()
      nativePlayerOrchestrator.closeCurrent()
      nativeAudioStop()
      // 新一次取流会顶替上一首；本地原生路径确认接管后再写入，供 AutoMix 作为 aPath。
      currentLocalPath = undefined
      const superseded = (): AudioStreamResult => ({
        ok: false,
        url: '',
        expire: 0,
        quality: qualityId,
        reason: '播放会话已切换'
      })
      // 本地歌曲：不走解析后端，直接注册文件流
      if (item.type === 'local') {
        if (!item.filePath) {
          return { ok: false, url: '', expire: 0, quality: qualityId, reason: '本地文件不存在' }
        }
        // 优先使用 M45 全原生播放器调度中心 (StreamCache ➔ StreamDecoder ➔ DSP ➔ WASAPI)
        const orchestratorResult = await nativePlayerOrchestrator.loadTrack({
          filePath: item.filePath,
          forceVirtual: false
        })
        if (request.signal.aborted) return superseded()
        if (orchestratorResult.ok && nativePlayerOrchestrator.play()) {
          nativePlaybackLoad(getMusicItemKey(item), item.duration)
          currentLocalPath = item.filePath
          return { ok: true, url: '', expire: 0, quality: qualityId, native: true }
        }
        const readable = await access(item.filePath).then(() => true, () => false)
        if (request.signal.aborted) return superseded()
        if (!readable) {
          return { ok: false, url: '', expire: 0, quality: qualityId, reason: '本地文件不存在' }
        }
        // 次级回退：现有原生文件输出
        const nativeSnapshot = nativeAudioStartFile(item.filePath)
        if (nativeSnapshot) {
          nativePlaybackLoad(getMusicItemKey(item), item.duration)
          currentLocalPath = item.filePath
          return { ok: true, url: '', expire: 0, quality: qualityId, native: true }
        }
        // 终极回退：HTMLAudio 协议流
        nativePlayerOrchestrator.closeCurrent()
        nativeAudioStop()
        const url = registerAudioStream({ filePath: item.filePath })
        nativePlaybackLoad(getMusicItemKey(item), item.duration)
        return { ok: true, url, expire: 0, quality: qualityId }
      }
      const info = await resolveMedia(item, qualityId, options?.expectedCustomSource)
      if (request.signal.aborted) return superseded()
      if (!info.isSuccess || !info.playUrl) {
        return {
          ok: false,
          url: '',
          expire: 0,
          quality: qualityId,
          reason: info.rejectReason ?? '解析播放地址失败'
        }
      }
      if (info.encryptionInfo?.cenc && !nativeAudioCencClassicAvailable()) {
        return {
          ok: false,
          url: '',
          expire: 0,
          quality: info.quality || qualityId,
          reason: '当前原生模块未包含汽水 CENC 解码器，请更新软件'
        }
      }
      const resolvedQuality = info.quality || qualityId
      const sourceKey = currentMediaResolutionKey()
      if (info.kind === 'apple-hls') {
        try {
          const spec = appleAudioSpec(info, item.id)
          if (!spec) throw new Error('Apple Music 播放信息无效')
          const filePath = await prepareAppleAudio(spec, request.signal)
          if (request.signal.aborted || currentMediaResolutionKey() !== sourceKey)
            return superseded()
          const url = registerAudioStream({ filePath })
          nativePlaybackLoad(getMusicItemKey(item), item.duration)
          return { ok: true, url, expire: info.expire ?? 0, quality: resolvedQuality }
        } catch (error) {
          if (request.signal.aborted) return superseded()
          return {
            ok: false,
            url: '',
            expire: 0,
            quality: resolvedQuality,
            reason: error instanceof Error ? error.message : 'Apple Music 音频准备失败'
          }
        }
      }
      const probe = info.encryptionInfo?.ekey || info.encryptionInfo?.cenc
        ? undefined
        : probeUnsupportedAv3a(info.playUrl, item.type, resolvedQuality, request.signal)
      if (probe) {
        const unsupported = await probe
        if (request.signal.aborted) return superseded()
        const sourceChanged = currentMediaResolutionKey() !== sourceKey
        if (sourceChanged || unsupported) {
          return {
            ok: false,
            url: '',
            expire: 0,
            quality: resolvedQuality,
            reason: sourceChanged
              ? '音源已切换，请重新播放'
              : '当前音质使用 AV3A，暂无法解码，请切换音质'
          }
        }
      }
      const requestActive = (): boolean => !request.signal.aborted
      const sourceUnchanged = (): boolean => currentMediaResolutionKey() === sourceKey
      let cencBrowserStream: string | null = null
      const browserStream = (): string | null => {
        if (!requestActive()) return null
        if (info.encryptionInfo?.cenc && cencBrowserStream) return cencBrowserStream
        const url = registerAudioStream({
          url: info.playUrl,
          ekey: info.encryptionInfo?.ekey,
          cenc: info.encryptionInfo?.cenc,
          contentType: info.encryptionInfo?.cenc ? 'audio/mp4' : undefined
        })
        if (info.encryptionInfo?.cenc) cencBrowserStream = url
        return url
      }
      const fallback = async (refreshUrl: boolean): Promise<string | null> => {
        if (!requestActive() || !sourceUnchanged()) return null
        if (!refreshUrl) return browserStream()
        invalidateMediaUrl(item, qualityId)
        const fresh = await resolveMedia(item, qualityId, options?.expectedCustomSource)
        if (!requestActive() || !sourceUnchanged() || !fresh.isSuccess || !fresh.playUrl) {
          return null
        }
        if (
          fresh.kind === 'apple-hls' ||
          fresh.playUrl === info.playUrl ||
          (!fresh.encryptionInfo?.cenc &&
            requiresAv3aProbe(fresh.playUrl, item.type, fresh.quality || qualityId))
        ) return null
        return registerAudioStream({
          url: fresh.playUrl,
          ekey: fresh.encryptionInfo?.ekey,
          cenc: fresh.encryptionInfo?.cenc,
          contentType: fresh.encryptionInfo?.cenc ? 'audio/mp4' : undefined
        })
      }
      const nativeRemoteMode = process.env.KUNYIN_NATIVE_REMOTE_AUDIO
      const settings = getSettings().player
      const virtualOutput = nativeRemoteMode === 'virtual'
      const hardwareOutput =
        process.platform === 'win32' &&
        process.arch === 'x64' &&
        (nativeRemoteMode === 'hardware' || settings.nativeRemoteAudioEnabled) &&
        nativeAudioBackendCapabilities()?.canOutputToDevice === true
      const cencNativeStream = info.encryptionInfo?.cenc ? browserStream() : null
      if (info.encryptionInfo?.cenc && !cencNativeStream) return superseded()
      const nativeRemoteUrl = cencNativeStream ?? info.playUrl
      if (
        (virtualOutput || hardwareOutput) &&
        options?.nativeRemote !== false &&
        options?.autoplay !== false &&
        (!info.encryptionInfo?.isEncrypt || !!info.encryptionInfo?.cenc) &&
        !info.encryptionInfo?.ekey &&
        !probe &&
        !settings.fadeEnabled &&
        !settings.equalizerEnabled &&
        !settings.srsEnabled &&
        !settings.irsEnabled &&
        !settings.replayGainEnabled &&
        (info.encryptionInfo?.cenc
          ? nativeRemoteUrl.startsWith('kunyin://')
          : /^https?:\/\//i.test(nativeRemoteUrl))
      ) {
        const session = new NativeRemoteSession(
          nativeRemoteUrl, () => requestActive() && sourceUnchanged(), virtualOutput
        )
        remote = { session, sourceKey, fallback }
        try {
          const canUseWarmStart =
            warmed?.requestUrl === nativeRemoteUrl &&
            sourceKey === requestSourceKey &&
            (warmed.expire <= 0 || warmed.expire > Date.now())
          await session.prepare(canUseWarmStart ? warmed : undefined)
          if (!requestActive() || !sourceUnchanged()) {
            if (remote?.session === session) closeRemote()
            return superseded()
          }
          nativePlaybackLoad(getMusicItemKey(item), item.duration)
          return {
            ok: true,
            url: '',
            expire: info.expire ?? 0,
            quality: resolvedQuality,
            native: true,
            nativeRemoteSessionId: session.id
          }
        } catch (error) {
          if (remote?.session === session) closeRemote()
          if (!requestActive() || !sourceUnchanged()) return superseded()
          if (error instanceof NativeRemoteUrlExpired) {
            const renewed = await fallback(true)
            if (!requestActive() || !sourceUnchanged()) return superseded()
            if (!renewed) {
              return { ok: false, url: '', expire: 0, quality: resolvedQuality, reason: error.message }
            }
            nativePlaybackLoad(getMusicItemKey(item), item.duration)
            return { ok: true, url: renewed, expire: 0, quality: resolvedQuality }
          }
          console.info(
            '[audio] Rust 在线播放初始化失败，使用兼容输出',
            error instanceof Error
              ? error.message.replace(/https?:\/\/\S+/gi, '[已隐藏的地址]')
              : '音频不可用'
          )
        }
      }

      if (!requestActive() || !sourceUnchanged()) return superseded()
      const url = browserStream()
      if (!url) return superseded()
      nativePlaybackLoad(getMusicItemKey(item), item.duration)
      return { ok: true, url, expire: info.expire ?? 0, quality: resolvedQuality }
    }
  )

  handle(IpcChannels.PLAYER_LYRIC, async (item: MusicItem): Promise<Lyric> => {
    // 歌词重定向：改用目标歌曲取词；缓存键随目标走（对齐安卓 MusicRepository.getLyric），
    // 设置/清除重定向后键自然切换，无需失效旧缓存
    const target = getRedirect(item) ?? item

    // 本地同名歌词优先且不缓存，文件被替换后可立即生效；没有边车时也进入酷狗回退。
    if (target.type === 'local') {
      const sidecar =
        readSidecarLrc(target.filePath).trim() || (await readSidecarTtml(target.filePath))
      if (sidecar.trim()) return { ...EMPTY_LYRIC, lrc: sidecar }
    }

    const cached = getCachedLyric(target)
    if (cached) {
      if (hasMainLyric(cached.lyric) || cached.fallbackChecked) return cached.lyric
      // 旧版空缓存没有跑过全平台回退，只补搜酷狗，不重复请求原平台。
      const fallback = await loadKgFallback(target)
      setCachedLyric(target, fallback)
      return fallback
    }

    let providerFailed = false
    let lyric =
      target.type === 'local'
        ? { ...EMPTY_LYRIC }
        : ((await getProvider(target.type)
            ?.getLyric(target)
            .catch(() => {
              providerFailed = true
              return { ...EMPTY_LYRIC }
            })) ?? { ...EMPTY_LYRIC })
    if (!hasMainLyric(lyric)) lyric = await loadKgFallback(target)

    if (providerFailed && !hasMainLyric(lyric)) {
      // 请求本身失败（断网/超时）不等于「确实没歌词」：只记待重试，避免一次断网就把空词永久落盘。
      setCachedLyricMiss(target)
      return lyric
    }
    // 空歌词也缓存（负缓存）；fallbackVersion 防止旧负缓存挡住新回退，同时避免反复搜词。
    setCachedLyric(target, lyric)
    return lyric
  })
  // 播放失败（直链过期/403）：渲染层上报，使 URL 缓存失效后重新解析
  handle(IpcChannels.PLAYER_URL_INVALIDATE, (item: MusicItem, qualityId: string): void => {
    invalidateMediaUrl(item, qualityId)
  })
}
