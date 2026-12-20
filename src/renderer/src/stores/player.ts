import { defineStore } from 'pinia'
import { computed, ref, watch } from 'vue'
import type {
  CustomSourceSelection,
  IrsProfile,
  MusicItem,
  MusicSource,
  NativePlayerDeviceInfo,
  PlayMode,
  QualityId,
  RecommendationSong
} from '@common'
import {
  PLATFORM_NAMES,
  blockedQualityIds,
  createHeartbeatRecommendations,
  getMusicItemKey,
  resolveReplayGainDb
} from '@common'
import { useSettingsStore } from './settings'
import { describeMediaError } from '../playback/mediaError'
import { QUALITY_LADDER } from '../playback/quality'
import { base64ToArrayBuffer } from '../audio/irsBuffer'
import {
  getOrCreateAudioGraph,
  type AudioGraphController,
  type AudioGraphState
} from '../audio/audioGraph'

/**
 * 播放器 Pinia 状态机与唯一 HTMLAudioElement 的编排层。
 * 播放地址经主进程自定义协议 kunyin:// 供 <audio>，规避 CSP 与 CDN 鉴权；
 * Web Audio 节点图、IRS 字节转换、音质阶梯及错误文案分别位于 audio/playback 模块。
 * currentTime/duration 单位为毫秒（与歌词引擎、UI 一致）。
 */
const SPECTRUM_BAR_COUNT = 20
const NATIVE_LOOKAHEAD_WINDOW_MS = 15_000

/**
 * 合法的播放模式。restore() 要按它校验设置里的存档值，所以必须定义在使用点之前——
 * const 不像函数声明那样提升，留在 cyclePlayMode 旁边会在回填时踩 TDZ。
 */
const PLAY_MODES: PlayMode[] = ['listLoop', 'singleLoop', 'random', 'heartbeat']

function isPlayMode(value: unknown): value is PlayMode {
  return PLAY_MODES.some((mode) => mode === value)
}

/**
 * 播放队列的来源（哪个列表/试听/单曲）。各列表页据此判断「当前正在播放的队列属于哪里」，
 * 用于展示正在播放的列表标记、提示用户浏览的列表与播放队列不一致。
 * - local   本地歌单（含系统列表：我的收藏/试听列表）
 * - platform 在线歌单/专辑/歌手（id 统一为 `source:id`）
 * - trial   试听列表（搜索点单曲）
 * - single  单曲临时队列（重复歌曲弹窗等）
 */
export interface QueueSource {
  kind: 'local' | 'platform' | 'trial' | 'single' | 'heartbeat'
  id?: string
  name?: string
  preferredSource?: MusicSource
}

export const usePlayerStore = defineStore('player', () => {
  const current = ref<MusicItem | null>(null)
  const queue = ref<MusicItem[]>([])
  const index = ref(-1)
  const currentQueueItem = computed(() => queue.value[index.value] ?? current.value)
  /** 当前播放队列的来源列表（null 表示队列无来源，如恢复旧存档） */
  const queueSource = ref<QueueSource | null>(null)
  const playing = ref(false)
  const playMode = ref<PlayMode>('listLoop')
  const heartbeatSeed = ref<MusicItem | null>(null)
  const currentTime = ref(0)
  const duration = ref(0)
  const loading = ref(false)
  /** 播放地址解析失败原因（如卡密缺失） */
  const error = ref('')
  const playlistSourceNotice = ref('')
  const playlistSkippedTrack = ref('')
  let playlistMediaLoadToken: number | undefined
  /** 逻辑音量 0..1；真实输出音量还会受 muted 影响。 */
  const volume = ref(useSettingsStore().settings.player.volume)
  const muted = ref(false)

  // EQ、淡入淡出和频谱共用同一音频图。图只在用户激活后创建，避免自动播放策略挂起。
  // 这一段状态必须声明在这里（下方 applyAudioVolume 之前）：音量 immediate watch 在 store
  // setup 期就同步执行 syncVolumeFromSettings → applyAudioVolume，而它要读 nativeAudioActive；
  // 声明留在 watch 之后就落进 TDZ，Vue 会把 ReferenceError 吞成 warn，首次音量初始化静默失效。
  let audioGraph: AudioGraphController | null = null
  let spectrumBytes: Uint8Array<ArrayBuffer> | null = null
  let loadedIrsId = ''
  let loadedIrsProfile: IrsProfile | null = null
  let irsLoadToken = 0
  let transitionToken = 0
  /** 上一次下发给 sink 的无缝接曲模式；用来识别「跨越 Off 边界」的切换（见下方设置 watcher）。 */
  let lastAppliedMixMode: 'off' | 'gaplessOnly' | 'autoMix' | undefined
  let activeMediaUrl = ''
  let nativeAudioActive = false
  const isNativeActive = ref(false)
  let nativeAudioPollTimer: ReturnType<typeof setInterval> | null = null
  let nativeRemoteSessionId: string | undefined
  let nativeRemoteAudition = false
  let nativeRemoteSeek: { positionMs: number } | undefined
  let nativeRemoteFallback: { token: number; positionMs: number; autoplay: boolean } | undefined
  let nativeGaplessAudibleId: number | null = null
  let sessionItem: MusicItem | null = null
  let sessionStartedAt = 0
  let sessionMaxPositionMs = 0

  const audio = new Audio()
  // kunyin:// 响应带 Access-Control-Allow-Origin；anonymous 允许接入 Web Audio 主音频图。
  audio.crossOrigin = 'anonymous'
  audio.volume = volume.value
  let volumePersistChain: Promise<void> = Promise.resolve()

  function clampVolume(value: unknown): number {
    return Math.max(0, Math.min(1, typeof value === 'number' && Number.isFinite(value) ? value : 1))
  }

  function applyAudioVolume(): void {
    audio.volume = muted.value ? 0 : volume.value
    window.api.media.setVolume(volume.value, muted.value)
    if (nativeAudioActive) {
      void window.api.nativePlayer.setVolume(volume.value, muted.value).catch(() => {})
    }
  }

  function persistVolume(value: number): void {
    // 滑块 input 事件频率很高，串行化 IPC 写入，保证快速拖动时最后一次值不会
    // 被较早返回的请求覆盖。
    volumePersistChain = volumePersistChain
      .then(() => useSettingsStore().update({ player: { volume: value } }))
      .catch((cause) => {
        console.warn('[player] 持久化音量失败', cause)
      })
  }

  function syncVolumeFromSettings(): void {
    volume.value = clampVolume(useSettingsStore().settings.player.volume)
    applyAudioVolume()
  }

  // settings.load() 是异步的，而 player store 会在 App.vue setup 阶段先创建。
  // 监听设置值，确保磁盘值回来后同时更新滑块状态和真实 Audio.volume。
  watch(
    () => useSettingsStore().settings.player.volume,
    () => syncVolumeFromSettings(),
    { immediate: true }
  )

  function setNativeActive(active: boolean, stopOutput = true): void {
    nativeAudioActive = active
    isNativeActive.value = active
    nativeGaplessAudibleId = null
    if (!active) {
      nativeRemoteSessionId = undefined
      nativeRemoteSeek = undefined
      nativeRemoteAudition = false
      // 退出原生播放时先撤销任何已武装/进行中的 gapless·AutoMix 过渡（无过渡时是无害空操作）。
      // 老 preload 没有该方法时静默跳过。
      void window.api.nativePlayer.cancelTransition?.()?.catch(() => {})
      if (stopOutput) void window.api.nativePlayer.stop().catch(() => {})
    }
  }

  function isGaplessLocalItem(item: MusicItem | null | undefined): boolean {
    return !!item && item.type === 'local' && !!item.filePath
  }

  /** Arm the next local track for gapless/AutoMix hand-off at the current track's EOF (no wrap). */
  async function armNativeGaplessNext(): Promise<void> {
    if (!nativeAudioActive || nativeRemoteSessionId) return
    const nextIndex = index.value + 1
    const nextItem = queue.value[nextIndex]
    if (
      playMode.value === 'random' ||
      playMode.value === 'singleLoop' ||
      playMode.value === 'heartbeat' ||
      !isGaplessLocalItem(nextItem)
    ) {
      await window.api.nativePlayer.queueNext(null).catch(() => false)
      return
    }
    await window.api.nativePlayer.queueNext(nextItem, nextIndex).catch(() => false)
  }

  function stopNativeAudioPolling(): void {
    if (nativeAudioPollTimer !== null) {
      clearInterval(nativeAudioPollTimer)
      nativeAudioPollTimer = null
    }
  }

  function startNativeAudioPolling(): void {
    stopNativeAudioPolling()
    const token = loadToken
    const remoteId = nativeRemoteSessionId
    let polling = false
    nativeAudioPollTimer = setInterval(() => {
      if (!nativeAudioActive || polling) return
      polling = true
      void window.api.nativeAudio
        .snapshot()
        .then(async (snapshot) => {
          if (!nativeAudioActive || token !== loadToken || !snapshot) return
          if (remoteId) {
            const remote = snapshot.remote
            if (remote?.sessionId !== remoteId || nativeRemoteSessionId !== remoteId) return
            if (remote.status === 'error') {
              void recoverNativeRemote(
                remoteId,
                nativeRemoteSeek?.positionMs ?? snapshot.positionMs,
                remote.error
              )
              return
            }
            loading.value =
              playing.value && (remote.status === 'idle' || remote.status === 'buffering')
            if (nativeRemoteSeek) return
          }
          currentTime.value = snapshot.positionMs
          sessionMaxPositionMs = Math.max(sessionMaxPositionMs, currentTime.value)
          // 无缝接曲：主进程 sink 在曲尾把下一个预设曲目的 PCM 直接接进队列，
          // 快照的 audibleTrackId 切到下一首时，这里只跟随 UI 当前曲，不重新加载。
          // 先结算上一首的会话再写新曲时长，否则会把下一首的时长当成上一首的。
          const audibleId = snapshot.audibleTrackId ?? null
          if (audibleId != null && audibleId !== nativeGaplessAudibleId) {
            const previous = nativeGaplessAudibleId
            nativeGaplessAudibleId = audibleId
            const nextTrack = queue.value[audibleId]
            if (audibleId === index.value + 1 && nextTrack && !remoteId) {
              recordCurrentSession(true)
              index.value = audibleId
              current.value = nextTrack
              beginPlaySession(nextTrack)
              duration.value = snapshot.durationMs ?? nextTrack.duration
              currentTime.value = snapshot.positionMs
              if (playMode.value !== 'random') void armNativeGaplessNext()
            } else if (previous !== null) {
              nativeGaplessAudibleId = previous
            }
          }
          if (snapshot.durationMs != null) duration.value = snapshot.durationMs
          if (snapshot.status === 'ended') {
            recordCurrentSession(true)
            if (playMode.value === 'singleLoop' && current.value) {
              await replayNativeTrack(token, remoteId)
              return
            }
            // The next stream takes the warm start before releasing the old sink.
            const nextIndex = index.value + 1
            const willLoadNext =
              remoteId &&
              !queueSource.value?.preferredSource &&
              (playMode.value !== 'heartbeat' || nextIndex < queue.value.length) &&
              queue.value.length > 0
            setNativeActive(false, !willLoadNext)
            stopNativeAudioPolling()
            playing.value = false
            next()
          } else if (snapshot.status === 'playing') {
            persistPosition()
          }
        })
        .catch(() => {})
        .finally(() => { polling = false })
    }, 250)
  }

  async function replayNativeTrack(token: number, remoteId: string | undefined): Promise<void> {
    const item = current.value
    if (!item) return
    const replayed = await window.api.nativePlayer.replay(remoteId).catch(() => false)
    if (!nativeAudioActive || token !== loadToken || nativeRemoteSessionId !== remoteId) return
    if (!replayed) {
      if (remoteId) {
        beginPlaySession(item)
        void recoverNativeRemote(remoteId, 0)
      } else {
        void loadAndPlay(item)
      }
      return
    }
    currentTime.value = 0
    beginPlaySession(item)
    persistPosition(true)
  }

  async function recoverNativeRemote(
    sessionId: string,
    positionMs: number,
    reason?: string
  ): Promise<void> {
    if (nativeRemoteSessionId !== sessionId) return
    nativeRemoteSessionId = undefined
    stopNativeAudioPolling()
    loading.value = true
    const token = loadToken
    const transition = transitionToken
    const pending = { token, positionMs, autoplay: playing.value }
    nativeRemoteFallback = pending
    nativeRemoteSeek = undefined
    const stale = (): boolean => token !== loadToken || transition !== transitionToken
    try {
      const url = await window.api.player.nativeRemoteFallback(sessionId)
      if (stale()) return
      setNativeActive(false, false)
      applyAudioSettings()
      window.api.media.setState(false)
      playing.value = false
      if (!url) throw new Error(reason || 'Rust 在线播放会话已切换')

      // This song has already consumed its native fallback. A browser media
      // error must not reopen the remote native session or change the source.
      retriedAfterError = true
      const ready = new Promise<boolean>((resolve) => {
        const finish = (ok: boolean): void => {
          clearTimeout(timer)
          audio.removeEventListener('loadedmetadata', loaded)
          audio.removeEventListener('error', failed)
          resolve(ok)
        }
        const loaded = (): void => finish(true)
        const failed = (): void => finish(false)
        const timer = setTimeout(failed, 5000)
        audio.addEventListener('loadedmetadata', loaded)
        audio.addEventListener('error', failed)
      })
      activeMediaUrl = url
      audio.src = url
      audio.volume = muted.value ? 0 : volume.value
      if (!(await ready)) {
        if (!stale()) error.value ||= reason || '兼容音频输出无法打开'
        return
      }
      if (stale()) return
      if (pending.positionMs > 0) {
        audio.currentTime = pending.positionMs / 1000
        currentTime.value = pending.positionMs
        persistPosition(true)
      }
      if (nativeRemoteFallback === pending) nativeRemoteFallback = undefined
      if (pending.autoplay) {
        if (!(await playWithFadeIn(transition))) {
          if (!stale()) error.value = '兼容音频输出未启动，请再次点击播放'
        }
      } else {
        audioGraph?.restoreOutput()
      }
      if (!stale()) window.api.media.setState(pending.autoplay && !audio.paused)
    } catch (cause) {
      if (!stale()) {
        setNativeActive(false, false)
        playing.value = false
        window.api.media.setState(false)
        error.value = cause instanceof Error ? cause.message : '兼容音频输出无法启动'
      }
    } finally {
      if (nativeRemoteFallback === pending) nativeRemoteFallback = undefined
      if (!stale()) loading.value = false
    }
  }

  /**
   * 延迟创建唯一共享音频图。
   * 必须绑定播放器唯一 audio 元素，才能避开 MediaElementAudioSourceNode 的单次创建限制。
   * @returns 可用的音频图控制器；浏览器不支持时返回 null 并保留原生播放降级。
   */
  function ensureAudioGraph(): AudioGraphController | null {
    if (audioGraph) return audioGraph
    try {
      audioGraph = getOrCreateAudioGraph(audio)
      spectrumBytes = new Uint8Array(audioGraph.analyser.frequencyBinCount)
      return audioGraph
    } catch (e) {
      console.warn('[player] 无法初始化共享音频图', e)
      return null
    }
  }

  /**
   * 将当前设置中的 IRS 预设解码后交给共享音频图。
   * 请求序号确保用户快速切换预设时，旧异步解码结果不会覆盖新选择。
   * @param profile 待加载预设；null 表示清空 ConvolverNode 的 buffer。
   */
  async function applyIrsProfile(profile: IrsProfile | null): Promise<void> {
    const graph = audioGraph
    if (!graph) return
    const token = ++irsLoadToken
    if (!profile) {
      loadedIrsId = ''
      loadedIrsProfile = null
      graph.setIrsBuffer(null)
      return
    }
    const profileChanged =
      loadedIrsId !== profile.id || loadedIrsProfile?.dataBase64 !== profile.dataBase64
    if (!profileChanged) return
    loadedIrsId = ''
    loadedIrsProfile = null
    graph.setIrsBuffer(null)
    try {
      const buffer = await graph.decodeIrs(base64ToArrayBuffer(profile.dataBase64))
      if (token !== irsLoadToken) return
      loadedIrsId = profile.id
      loadedIrsProfile = profile
      graph.setIrsBuffer(buffer)
    } catch (error) {
      if (token !== irsLoadToken) return
      console.warn('[player] IRS 解码失败', error)
    }
  }

  function applyAudioSettings(): void {
    const settings = useSettingsStore().settings.player
    if (nativeAudioActive) {
      const replayGainDb =
        settings.replayGainEnabled && current.value
          ? resolveReplayGainDb(
              current.value.replayGain,
              settings.replayGainMode,
              settings.replayGainPreampDb,
              settings.replayGainMaxDb
            )
          : 0
      void window.api.nativePlayer
        .configureDsp({
          eqEnabled: settings.equalizerEnabled,
          eqGainsDb: settings.equalizerGains,
          replayGainDb,
          volume: muted.value ? 0 : volume.value,
          muted: muted.value,
          limiterEnabled: true
        })
        .catch(() => {})
      // 无缝接曲/AutoMix 选项随音频设置一起下发（老 preload 无此方法时静默跳过）。
      void window.api.nativePlayer
        .setMixOptions?.({
          mode: settings.mixMode,
          maxTransitionMs: settings.mixMaxTransitionMs,
          allowTempoAdjust: settings.mixAllowTempoAdjust,
          loudnessBalance: settings.mixLoudnessBalance
        })
        ?.catch(() => {})
    }
    const graph = audioGraph
    if (!graph) return
    graph.setEqualizerEnabled(settings.equalizerEnabled)
    graph.setBandGains(settings.equalizerGains)
    graph.setEqualizerProfile(settings.equalizerPreampDb, settings.equalizerFilters)
    graph.setSrsSettings({
      enabled: settings.srsEnabled,
      intensity: settings.srsIntensity,
      bass: settings.srsBass,
      voice: settings.srsVoice,
      treble: settings.srsTreble,
      space: settings.srsSpace,
      limiter: settings.srsLimiter
    })
    graph.setIrsSettings({ enabled: settings.irsEnabled, wetPercent: settings.irsWetPercent })
    graph.setReplayGain(
      settings.replayGainEnabled && current.value
        ? resolveReplayGainDb(
            current.value.replayGain,
            settings.replayGainMode,
            settings.replayGainPreampDb,
            settings.replayGainMaxDb
          )
        : 0
    )
    const profile = settings.irsProfiles.find((item) => item.id === settings.irsProfileId) ?? null
    if (!profile || loadedIrsId !== profile.id) void applyIrsProfile(profile)
  }

  function enableAudioSpectrum(): void {
    const graph = ensureAudioGraph()
    if (!graph) return
    applyAudioSettings()
    void graph.resume().catch((e: unknown) => {
      console.warn('[player] 无法恢复共享音频图', e)
    })
  }

  watch(
    () => {
      const settings = useSettingsStore().settings.player
      return [
        settings.fadeEnabled,
        settings.equalizerEnabled,
        settings.equalizerPreset,
        settings.equalizerPreampDb,
        JSON.stringify(settings.equalizerFilters),
        settings.srsEnabled,
        settings.srsIntensity,
        settings.srsBass,
        settings.srsVoice,
        settings.srsTreble,
        settings.srsSpace,
        settings.srsLimiter,
        settings.irsEnabled,
        settings.irsWetPercent,
        settings.irsDryPercent,
        settings.irsProfileId,
        JSON.stringify(settings.irsProfiles),
        settings.replayGainEnabled,
        settings.replayGainMode,
        settings.replayGainPreampDb,
        settings.replayGainMaxDb,
        current.value?.replayGain?.trackDb,
        current.value?.replayGain?.albumDb,
        current.value?.replayGain?.trackPeak,
        current.value?.replayGain?.albumPeak,
        settings.mixMode,
        settings.mixMaxTransitionMs,
        settings.mixAllowTempoAdjust,
        settings.mixLoudnessBalance,
        ...settings.equalizerGains
      ]
    },
    () => {
      const settings = useSettingsStore().settings.player
      const previousMixMode = lastAppliedMixMode
      lastAppliedMixMode = settings.mixMode
      // 跨越 Off 边界（关 ⇄ 仅无缝/智能过渡）：引擎会被释放或懒激活，旧解码器的位置与新引擎不对应。
      // 不把新模式热推给仍在出声的旧 sink（Off 会立刻丢掉引擎并唤醒停在起点的旧解码器），
      // 而是按当前位置重载当前曲目；重载后的 applyAudioSettings 会把新模式下发给新 sink。
      const crossesOff =
        previousMixMode !== undefined &&
        previousMixMode !== settings.mixMode &&
        (previousMixMode === 'off' || settings.mixMode === 'off')
      if (crossesOff && nativeAudioActive && !nativeRemoteSessionId && current.value) {
        void loadForResume(current.value, getAccurateCurrentTime(), playing.value, quality.value)
        return
      }
      if (
        nativeRemoteSessionId &&
        (settings.fadeEnabled ||
          settings.equalizerEnabled ||
          settings.srsEnabled ||
          settings.irsEnabled ||
          settings.replayGainEnabled)
      ) {
        void recoverNativeRemote(nativeRemoteSessionId, currentTime.value)
        return
      }
      applyAudioSettings()
    },
    { deep: true }
  )

  function recordCurrentSession(ended: boolean): void {
    const item = sessionItem
    if (!item) return
    const durationMs = Math.max(0, duration.value || item.duration)
    const playedMs = ended ? durationMs : Math.max(sessionMaxPositionMs, currentTime.value)
    void window.api.playlog
      .record({
        item: JSON.parse(JSON.stringify(item)) as MusicItem,
        playedAt: sessionStartedAt || Date.now(),
        durationMs,
        playedMs,
        ended
      })
      .catch(() => {})
    sessionItem = null
    sessionStartedAt = 0
    sessionMaxPositionMs = 0
  }

  function beginPlaySession(item: MusicItem): void {
    if (sessionItem && getMusicItemKey(sessionItem) !== getMusicItemKey(item))
      recordCurrentSession(false)
    if (!sessionItem) {
      sessionItem = item
      sessionStartedAt = Date.now()
      sessionMaxPositionMs = 0
    }
  }

  function getSpectrumData(): number[] {
    const bars = new Array<number>(SPECTRUM_BAR_COUNT).fill(0)
    if (
      !audioGraph ||
      !spectrumBytes ||
      audio.paused ||
      audioGraph.getState().contextState !== 'running'
    )
      return bars
    audioGraph.analyser.getByteFrequencyData(spectrumBytes)
    // 频率桶按幂次划分：低频保留更多分辨率，高频合并，视觉上更接近真实音乐频谱。
    const usableBins = Math.min(spectrumBytes.length, 96)
    for (let i = 0; i < SPECTRUM_BAR_COUNT; i++) {
      const start = Math.max(1, Math.floor((i / SPECTRUM_BAR_COUNT) ** 1.55 * (usableBins - 1)))
      const end = Math.max(
        start + 1,
        Math.floor(((i + 1) / SPECTRUM_BAR_COUNT) ** 1.55 * (usableBins - 1))
      )
      let sum = 0
      let peak = 0
      for (let bin = start; bin <= Math.min(end, usableBins - 1); bin++) {
        const value = spectrumBytes[bin]
        sum += value
        if (value > peak) peak = value
      }
      const count = Math.max(1, Math.min(end, usableBins - 1) - start + 1)
      const level = (sum / count / 255) * 0.72 + (peak / 255) * 0.28
      bars[i] = Math.round(Math.max(0, Math.min(1, level)) * 1000) / 1000
    }
    return bars
  }

  window.addEventListener(
    'pointerdown',
    () => {
      if (useSettingsStore().settings.lyrics.desktopAudioVisualization) enableAudioSpectrum()
    },
    { capture: true }
  )

  audio.addEventListener('timeupdate', () => {
    if (nativeAudioActive) return
    currentTime.value = Math.floor(audio.currentTime * 1000)
    sessionMaxPositionMs = Math.max(sessionMaxPositionMs, currentTime.value)
    if (audio.paused) return
    // 进度小存档按 500ms 节流，避免同步 localStorage 写入阻塞播放线程；
    // 完整状态含整个队列，高频序列化太贵，仍每 5s 兜底一次。
    persistPosition()
    if (Date.now() - lastPersistAt > 5000) persistState()
  })
  audio.addEventListener('durationchange', () => {
    if (nativeAudioActive) return
    duration.value = Number.isFinite(audio.duration) ? Math.floor(audio.duration * 1000) : 0
  })
  audio.addEventListener('volumechange', () => {
    const actual = clampVolume(audio.volume)
    const expected = muted.value ? 0 : volume.value
    if (Math.abs(actual - expected) < 0.0001) return
    // 处理 audio element 被外部代码/系统媒体层改变的情况，避免只更新 UI
    // 而不落盘。外部把静音态改回非零时同步解除逻辑静音。
    if (actual > 0 && muted.value) muted.value = false
    volume.value = actual
    persistVolume(actual)
  })
  function isActiveMediaEvent(): boolean {
    return (
      !nativeAudioActive &&
      (!activeMediaUrl || !audio.currentSrc || audio.currentSrc === activeMediaUrl)
    )
  }

  audio.addEventListener('play', () => {
    if (!isActiveMediaEvent()) return
    playing.value = true
    enableAudioSpectrum()
  })
  audio.addEventListener('pause', () => {
    if (!isActiveMediaEvent()) return
    playing.value = false
    persistState()
  })
  audio.addEventListener('ended', () => {
    if (!isActiveMediaEvent()) return
    recordCurrentSession(true)
    if (playMode.value === 'singleLoop' && current.value) {
      beginPlaySession(current.value)
      seek(0)
      const token = ++transitionToken
      void playWithFadeIn(token).catch(() => {})
    } else {
      next()
    }
  })
  audio.addEventListener('error', () => {
    if (!isActiveMediaEvent()) return
    if (nativeRemoteFallback?.token === loadToken) return
    if (queueSource.value?.preferredSource && (playlistMediaLoadToken !== loadToken || !audio.error)) return
    // 解码/网络错误不等待渐变，立即静音，避免错误帧或残响继续输出。
    transitionToken += 1
    audioGraph?.silenceImmediately()
    const item = current.value
    const q = quality.value
    if (!item) return
    const origin = queueSource.value
    const original = queue.value[index.value]
    if (origin?.preferredSource && original) {
      playlistMediaLoadToken = undefined
      if (getMusicItemKey(item) === getMusicItemKey(original)) {
        skipUnavailablePlaylistTrack(describeMediaError(audio.error))
      } else {
        const position = currentTime.value
        const autoplay = playing.value || !audio.paused
        current.value = original
        sessionItem = original
        playlistSourceNotice.value = `${PLATFORM_NAMES[origin.preferredSource]} 无法播放，使用 ${PLATFORM_NAMES[original.type]}`
        const recovery = loadForResume(original, position, autoplay)
        const recoveryToken = loadToken
        void recovery.then(() => {
          if (recoveryToken === loadToken && error.value) skipUnavailablePlaylistTrack(error.value)
        }).catch(() => {
          if (recoveryToken === loadToken) skipUnavailablePlaylistTrack('播放服务暂不可用')
        })
      }
      return
    }
    // 直链过期/403：使 URL 缓存失效并重试一次当前曲目。
    // 用 loadForResume 从出错位置续播（保持原音质优先）——直链过期多发生在播放中途，
    // 走 loadAndPlay 会把 currentTime 清零从头重播，随后的持久化再把 0 写回存档，进度就丢了。
    if (q && !retriedAfterError) {
      retriedAfterError = true
      // 修复: 错误恢复属于后台任务；消费 IPC 拒绝以避免再次失败时形成未处理 Promise。
      void window.api.player
        .invalidateUrl(JSON.parse(JSON.stringify(item)) as MusicItem, q)
        .catch((cause) => console.warn('[player] 播放地址缓存失效通知失败', cause))
      // 修复: 重试取流可能因网络或 IPC 拒绝失败，记录后仍保留现有错误事件处理流程。
      void loadForResume(item, currentTime.value, playing.value || !audio.paused, q).catch(
        (cause) => {
          console.warn('[player] 播放错误恢复失败', cause)
        }
      )
      return
    }
    // 重试后仍失败：如实报出来，别只留一条 console 错误
    // MEDIA_ERR_NETWORK/SRC_NOT_SUPPORTED 最常见的成因是代理不可用或直链被拒
    playing.value = false
    loading.value = false
    error.value = describeMediaError(audio.error)
  })

  // ============ 播放状态持久化（记住歌曲/队列/进度/静音） ============
  const SAVE_KEY = 'kunyin:playback'
  /** 实时进度存档（只含歌曲身份+进度的小对象，可承受 timeupdate 频率的写入） */
  const POS_KEY = 'kunyin:playback:pos'
  /** 播放队列单独存档：只在队列真变化时重写，进度兜底不再拖着上千首一起序列化 */
  const QUEUE_KEY = 'kunyin:playback:queue'
  /** 当前实际播放的音质（播放页音质菜单高亮；错误重试时失效缓存用） */
  const quality = ref('')
  let retriedAfterError = false
  /** 加载序号：并发的 loadAndPlay / loadForResume 只认最后一次（见 loadAndPlay 注释） */
  let loadToken = 0
  let lastPersistAt = 0
  let lastPositionPersistAt = 0
  let persistTimer: ReturnType<typeof setTimeout> | null = null

  interface SavedPlayback {
    item: MusicItem
    /** 旧版存档把队列内联在这里；新版挪到 QUEUE_KEY，读取时仍兼容旧档 */
    queue?: MusicItem[]
    index: number
    queueSource: QueueSource | null
    positionMs: number
    muted: boolean
    /** 上次实际播放的音质：恢复时优先尝试（可能与全局首选不同，如首选档缺失时的回退档） */
    quality?: string
  }

  /**
   * 上次完整存档里的队列指纹（身份键 + 队列来源 + index）。
   * 队列可达上千首，JSON.stringify 一次是毫秒级主线程阻塞；而 timeupdate 每 5s 都会
   * 兜底调一次 persistState——只有队列真的变了才值得重新序列化。
   */
  let savedQueueSignature = ''
  interface SavedQueue {
    queue: MusicItem[]
    index: number
    queueSource: QueueSource | null
  }
  function currentQueueSignature(): string {
    const source = queueSource.value
    return (
      `${source?.kind ?? ''}:${source?.id ?? ''}:${source?.preferredSource ?? ''}:${index.value}:` +
      queue.value.map((m) => getMusicItemKey(m)).join(',')
    )
  }

  /**
   * 写播放会话存档。拆成两份：
   * - QUEUE_KEY 只装队列（可达上千首），签名不变就整段跳过，绝不重新序列化；
   * - SAVE_KEY 只装曲目身份/进度/静音/音质这些标量，每次都是小对象。
   * 这样 timeupdate 每 5s 的兜底不再是「全量 stringify 整个队列」。
   */
  function persistState(): void {
    lastPersistAt = Date.now()
    const c = current.value
    if (!c) return
    persistPosition(true) // 强制同步小存档，保证它永远不比完整存档旧（如暂停态拖进度条）
    const signature = currentQueueSignature()
    if (signature !== savedQueueSignature) {
      const snapshot: SavedQueue = {
        queue: queue.value,
        index: index.value,
        queueSource: queueSource.value
      }
      try {
        localStorage.setItem(QUEUE_KEY, JSON.stringify(snapshot))
        savedQueueSignature = signature
      } catch {
        /* 队列过大写不下则放弃；下次签名仍不等，会再试一次 */
      }
    }
    const state: SavedPlayback = {
      item: c,
      index: index.value,
      queueSource: queueSource.value,
      positionMs: currentTime.value,
      muted: muted.value,
      quality: quality.value
    }
    try {
      localStorage.setItem(SAVE_KEY, JSON.stringify(state))
    } catch {
      /* 存档过大写不下则放弃 */
    }
  }
  /** 只写歌曲身份 + 进度的小存档；播放态节流，交互和退出时可强制写入。 */
  function persistPosition(force = false): void {
    const c = current.value
    if (!c) return
    const now = Date.now()
    if (!force && now - lastPositionPersistAt < 500) return
    try {
      localStorage.setItem(
        POS_KEY,
        JSON.stringify({ id: c.id, type: c.type, positionMs: currentTime.value })
      )
      lastPositionPersistAt = now
    } catch {
      /* ignore */
    }
  }
  /** 切歌/队列变化后防抖保存（进度由 timeupdate 单独按 5s 节流） */
  function schedulePersist(): void {
    if (persistTimer) clearTimeout(persistTimer)
    persistTimer = setTimeout(persistState, 800)
  }
  window.addEventListener('beforeunload', () => {
    try {
      // invoke 是异步的，窗口销毁时可能来不及完成；用同步 IPC 把最后音量快照
      // 在主进程退出前落盘。正常调整仍由 persistVolume 的异步队列负责。
      window.api.settings.setSync({ player: { volume: volume.value } })
    } catch (cause) {
      console.warn('[player] 退出前同步持久化音量失败', cause)
    }
    persistState()
    recordCurrentSession(false)
  })

  /**
   * 音质尝试顺序：优先设置项，其余从低到高兜底（高音质常需卡密）。
   * 开启「屏蔽 AI 音质」后，被屏蔽的档位（全景声等）整条链路都不参与取流。
   */
  function qualityOrder(item: MusicItem): string[] {
    const settings = useSettingsStore().settings
    const preferred = settings.player.preferredQuality
    const blocked = blockedQualityIds(settings)
    const usable = (q: string): boolean => !!item.qualities[q] && !blocked.includes(q)
    const order: string[] = []
    if (usable(preferred)) order.push(preferred)
    for (const q of QUALITY_LADDER) if (usable(q) && !order.includes(q)) order.push(q)
    for (const q of Object.keys(item.qualities))
      if (!blocked.includes(q) && !order.includes(q)) order.push(q)
    return order.length ? order : ['128k']
  }

  const lookaheadTrack = computed(() => {
    if (
      nativeRemoteAudition ||
      queueSource.value?.preferredSource ||
      index.value < 0 ||
      queue.value.length < 2 ||
      (playMode.value !== 'listLoop' && playMode.value !== 'heartbeat')
    ) return null
    const nextIndex = index.value + 1
    if (playMode.value === 'heartbeat' && nextIndex >= queue.value.length) return null
    const nextItem = queue.value[nextIndex % queue.value.length]
    return nextItem && nextItem.type !== 'local' ? nextItem : null
  })
  watch(
    [
      isNativeActive,
      playing,
      loading,
      lookaheadTrack,
      () => duration.value > 0 && currentTime.value > 0 &&
        duration.value - currentTime.value <= NATIVE_LOOKAHEAD_WINDOW_MS,
      () => {
        const item = lookaheadTrack.value
        return item ? qualityOrder(item)[0] ?? '' : ''
      }
    ],
    ([active, isPlaying, isLoading, item, nearEnd, qualityId]) => {
      const id = nativeRemoteSessionId
      if (!id || !active) return
      const nextItem = isPlaying && !isLoading && nearEnd && item
        ? (JSON.parse(JSON.stringify(item)) as MusicItem)
        : null
      void window.api.player.nativeRemoteLookahead?.(id, nextItem, qualityId).catch(() => {})
    }
  )

  /**
   * 「当前曲已变」判断：按歌曲身份（id+type）比，绝不能比对象引用——
   * current.value 里存的是 Vue reactive 代理，与调用方手里的原始对象（如 restore 的
   * JSON.parse 结果）引用不等，引用比较会把正常加载误判成过期而中途放弃。
   */
  function isCurrent(item: MusicItem): boolean {
    const c = current.value
    return !!c && c.id === item.id && c.type === item.type
  }

  async function fadeOutForTransition(): Promise<number> {
    const token = ++transitionToken
    const settings = useSettingsStore().settings.player
    const graph = ensureAudioGraph()
    if (settings.fadeEnabled && graph && !audio.paused && graph.getState().outputGain > 0.001) {
      await graph.fadeOut(settings.fadeDurationMs).catch(() => {})
    }
    return token
  }

  async function playWithFadeIn(token = transitionToken): Promise<boolean> {
    const settings = useSettingsStore().settings.player
    const graph = ensureAudioGraph()
    if (!graph || token !== transitionToken) return false
    applyAudioSettings()
    if (settings.fadeEnabled) graph.prepareFadeIn()
    else graph.restoreOutput()
    try {
      await graph.resume()
      if (token !== transitionToken) return false
      await audio.play()
      if (token !== transitionToken) return false
      if (settings.fadeEnabled) await graph.fadeIn(settings.fadeDurationMs)
      return token === transitionToken
    } catch (cause) {
      graph.silenceImmediately()
      console.warn('[player] 共享音频图无法开始播放', cause)
      return false
    }
  }

  async function pauseWithFadeOut(): Promise<void> {
    const token = await fadeOutForTransition()
    if (token !== transitionToken) return
    audio.pause()
    audioGraph?.restoreOutput()
  }

  async function loadAndPlay(
    item: MusicItem,
    audition?: { quality: string; selection: CustomSourceSelection },
    preferredSource?: MusicSource
  ): Promise<void> {
    // 每次加载自增：错误重试与用户切歌都会 fire-and-forget 地调本函数，
    // 只靠 isCurrent 挡不住两个实例并发（那只在 await 返回后判一次，
    // 两边都可能通过），结果各自注册一路 kunyin:// 流、各自抢着设 audio.src——
    // DevTools 里就会看到同一首歌冒出多个 token 和一串「已取消」。
    const token = ++loadToken
    playlistSourceNotice.value = ''
    const transition = await fadeOutForTransition()
    let playbackItem = item
    const stale = (): boolean =>
      token !== loadToken || transition !== transitionToken || !isCurrent(playbackItem)

    if (stale()) return
    if (nativeAudioActive) {
      // A direct online switch immediately transfers sink ownership in PLAYER_STREAM.
      // Stop explicitly before any asynchronous matching or audition work.
      setNativeActive(false, !nativeRemoteSessionId || Boolean(preferredSource || audition))
      stopNativeAudioPolling()
      window.api.media.setState(false)
    }
    loading.value = true
    error.value = ''
    currentTime.value = 0
    duration.value = item.duration
    // 过 IPC 需普通对象（Pinia 响应式 Proxy 无法被 structuredClone）
    const plain = JSON.parse(JSON.stringify(item)) as MusicItem
    try {
      let matched: MusicItem | null = null
      const preferredName = preferredSource ? PLATFORM_NAMES[preferredSource] : ''
      if (preferredSource && preferredSource !== item.type && !audition) {
        // A long playlist stays as original entries. Resolve just the track about to play.
        audio.pause()
        playlistSourceNotice.value = `正在从 ${preferredName} 匹配歌曲…`
        let unavailable = false
        matched = await window.api.search.matchTrack(preferredSource, plain).catch(() => {
          unavailable = true
          return null
        })
        if (stale()) return
        if (!matched) {
          playlistSourceNotice.value = unavailable
            ? `${preferredName} 暂不可用，使用 ${PLATFORM_NAMES[item.type]}`
            : `${preferredName} 未找到同一版本，使用 ${PLATFORM_NAMES[item.type]}`
        }
      }
      let lastReason = ''
      const candidates =
        matched && getMusicItemKey(matched) !== getMusicItemKey(item)
          ? [matched, plain]
          : [matched ?? plain]
      for (const candidate of candidates) {
        if (matched && candidate !== matched) {
          playlistSourceNotice.value = `${preferredName} 无法播放，使用 ${PLATFORM_NAMES[item.type]}`
        }
        for (const q of audition ? [audition.quality] : qualityOrder(candidate)) {
          const res = await window.api.player
            .stream(
              candidate,
              q,
              audition ? { expectedCustomSource: audition.selection } : undefined
            )
            .catch(() => ({
              ok: false as const,
              reason: '播放服务暂不可用'
            }))
          if (stale()) return
          if (res.ok) {
            if (matched && candidate === matched) {
              playbackItem = candidate
              current.value = candidate
              sessionItem = candidate
              duration.value = candidate.duration
              applyAudioSettings()
              playlistSourceNotice.value = `正在使用 ${preferredName} 播放`
              schedulePersist()
            }
            quality.value = res.quality || q
            if (res.native) {
              setNativeActive(true)
              nativeRemoteSessionId = res.nativeRemoteSessionId
              nativeRemoteAudition = Boolean(audition)
              activeMediaUrl = ''
              audio.pause()
              audio.removeAttribute('src')
              audio.load()
              duration.value = playbackItem.duration
              currentTime.value = 0
              playing.value = true
              applyAudioVolume()
              applyAudioSettings()
              window.api.media.setState(true)
              startNativeAudioPolling()
              if (!res.nativeRemoteSessionId) void armNativeGaplessNext()
              if (res.nativeRemoteSessionId) {
                const sessionId = res.nativeRemoteSessionId
                void window.api.nativePlayer
                  .play()
                  .then((started) => {
                    if (!started) void recoverNativeRemote(sessionId, 0)
                  })
                  .catch(() => recoverNativeRemote(sessionId, 0))
              }
              loading.value = Boolean(res.nativeRemoteSessionId)
              return
            }
            setNativeActive(false)
            stopNativeAudioPolling()
            activeMediaUrl = res.url
            playlistMediaLoadToken = preferredSource ? token : undefined
            audio.src = res.url
            audio.volume = muted.value ? 0 : volume.value
            const started = await playWithFadeIn(transition)
            if (stale()) return
            if (!started) {
              error.value = '音频上下文未激活，请再次点击播放'
              playing.value = false
            }
            loading.value = false
            return
          }
          lastReason = res.reason ?? ''
        }
      }
      if (stale()) return
      if (preferredSource) skipUnavailablePlaylistTrack(lastReason || '无法播放')
      else {
        error.value = lastReason || '无法播放'
        audio.pause()
        playing.value = false
      }
    } finally {
      // 仅当自己仍是最新一次加载时才清 loading，避免把后继加载的状态覆盖掉
      if (token === loadToken && !nativeRemoteSessionId) loading.value = false
    }
  }

  /**
   * 恢复上次会话：加载音频但不自动播放（依设置 autoPlay 决定是否续播），并 seek 到记忆进度。
   * @param preferQuality 优先尝试的音质（恢复会话时传上次实际播放档），失败再走常规顺序
   */
  async function loadForResume(
    item: MusicItem,
    positionMs: number,
    autoplay: boolean,
    preferQuality = ''
  ): Promise<void> {
    // 同 loadAndPlay：启动恢复可能与用户点歌并发，用序号保证只有最后一次生效
    const token = ++loadToken
    const transition = await fadeOutForTransition()
    const stale = (): boolean =>
      token !== loadToken || transition !== transitionToken || !isCurrent(item)

    if (stale()) return
    if (!queueSource.value?.preferredSource) playlistSourceNotice.value = ''
    if (nativeAudioActive) {
      setNativeActive(false)
      stopNativeAudioPolling()
      window.api.media.setState(false)
    }
    loading.value = true
    // 与 loadAndPlay 一致：恢复是一次全新的加载，上一次的失败横幅必须清掉，
    // 否则恢复成功后用户仍会看到早已过期的「无法播放」。
    error.value = ''
    const plain = JSON.parse(JSON.stringify(item)) as MusicItem
    const base = qualityOrder(item)
    // preferQuality 来自上次播放/手动切档，需与 qualityOrder 同样受 AI 音质屏蔽约束
    const order =
      preferQuality && base.includes(preferQuality)
        ? [preferQuality, ...base.filter((q) => q !== preferQuality)]
        : base
    try {
      let lastReason = ''
      for (const q of order) {
        const res = await window.api.player.stream(plain, q, { nativeRemote: false, autoplay })
        if (stale()) return
        if (res.ok) {
          quality.value = res.quality || q
          if (res.native) {
            setNativeActive(true)
            activeMediaUrl = ''
            audio.pause()
            audio.removeAttribute('src')
            audio.load()
            duration.value = item.duration
            currentTime.value = Math.max(0, positionMs)
            playing.value = false
            applyAudioVolume()
            applyAudioSettings()
            startNativeAudioPolling()
            // 主进程 PLAYER_STREAM 在返回 native:true 之前已经 play() 过了
            // （handlers/player.ts:119-122、125-128），所以「不自动播放」必须显式喊停，
            // 否则启动恢复会在 autoPlay=false 时照样出声。
            if (!autoplay) {
              void window.api.nativePlayer.pause().catch(() => {})
            }
            if (positionMs > 0) {
              void window.api.nativeAudio.seek(positionMs).catch(() => {})
              void window.api.nativePlayer.seek(positionMs).catch(() => {})
            }
            if (autoplay) {
              playing.value = true
              window.api.media.setState(true)
              void window.api.nativePlayer.play().catch(() => {})
            }
            void armNativeGaplessNext()
            loading.value = false
            return
          }
          setNativeActive(false)
          stopNativeAudioPolling()
          activeMediaUrl = res.url
          playlistMediaLoadToken = queueSource.value?.preferredSource ? token : undefined
          audio.src = res.url
          audio.volume = muted.value ? 0 : volume.value
          // 等元数据就绪才能 seek；5s 超时兜底
          await new Promise<void>((resolve) => {
            const onMeta = (): void => {
              // 修复: 元数据先到达时清除 5 秒兜底，避免超时闭包继续持有播放器状态。
              clearTimeout(timeout)
              audio.removeEventListener('loadedmetadata', onMeta)
              resolve()
            }
            audio.addEventListener('loadedmetadata', onMeta)
            const timeout = setTimeout(() => {
              audio.removeEventListener('loadedmetadata', onMeta)
              resolve()
            }, 5000)
          })
          if (stale()) return
          if (positionMs > 0) seek(positionMs)
          const started = autoplay ? await playWithFadeIn(transition) : false
          if (!autoplay) audioGraph?.restoreOutput()
          if (stale()) return
          if (autoplay && !started) {
            // 自动播放策略阻止 AudioContext 时保留歌曲和进度，等待用户再次点击播放。
            playing.value = false
          }
          loading.value = false
          return
        }
        lastReason = res.reason || lastReason
      }
      if (stale()) return
      error.value = lastReason || '无法恢复上次播放'
      audio.pause()
      playing.value = false
    } finally {
      if (token === loadToken) loading.value = false
    }
  }

  let restored = false
  /**
   * 读队列存档：优先 QUEUE_KEY，缺失/损坏时回落旧版内联在 SAVE_KEY 里的 queue。
   * index 与 queueSource 与队列同源，必须一起读，否则旧档的 index 会配到新队列上。
   */
  function readSavedQueue(saved: SavedPlayback): SavedQueue {
    try {
      const raw = localStorage.getItem(QUEUE_KEY)
      if (raw) {
        const parsed = JSON.parse(raw) as SavedQueue
        if (Array.isArray(parsed.queue) && parsed.queue.length) {
          return {
            queue: parsed.queue,
            index: typeof parsed.index === 'number' ? parsed.index : -1,
            queueSource: parsed.queueSource ?? null
          }
        }
      }
    } catch {
      /* 队列存档损坏则回落旧版内联队列 */
    }
    return {
      queue: Array.isArray(saved.queue) ? saved.queue : [],
      index: typeof saved.index === 'number' ? saved.index : -1,
      queueSource: saved.queueSource ?? null
    }
  }

  /** 启动恢复：读出上次播放的歌曲/队列/进度（App.vue onMounted 调用一次） */
  async function restore(): Promise<void> {
    if (restored) return
    restored = true
    let saved: SavedPlayback | null = null
    try {
      const raw = localStorage.getItem(SAVE_KEY)
      saved = raw ? (JSON.parse(raw) as SavedPlayback) : null
    } catch {
      saved = null
    }
    if (!saved?.item) return
    // 实时进度小存档比完整存档新（完整存档 5s 一写），身份匹配当前曲时优先采用
    let positionMs = Math.max(0, saved.positionMs ?? 0)
    try {
      const rawPos = localStorage.getItem(POS_KEY)
      const pos = rawPos
        ? (JSON.parse(rawPos) as { id: number; type: string; positionMs: number })
        : null
      if (pos && pos.id === saved.item.id && pos.type === saved.item.type && pos.positionMs > 0) {
        positionMs = pos.positionMs
      }
    } catch {
      /* 小存档损坏则用完整存档的进度 */
    }
    // 播放模式也存在设置里（cyclePlayMode/心动模式都会写盘），不回填就会重启恒定回落到
    // listLoop。存档值可能来自更旧版本或被手改，先过白名单守卫，非法值保持当前默认。
    const savedPlayMode = useSettingsStore().settings.player.playMode
    if (isPlayMode(savedPlayMode)) playMode.value = savedPlayMode
    // 队列单独存在 QUEUE_KEY（见 persistState）：读不到再回落旧版内联在 SAVE_KEY 的 queue，
    // 保证从旧存档升级来的用户仍能恢复上次的播放列表。
    const restoredQueue = readSavedQueue(saved)
    queue.value = restoredQueue.queue
    index.value = restoredQueue.index
    queueSource.value = restoredQueue.queueSource
    muted.value = !!saved.muted
    syncVolumeFromSettings()
    current.value = saved.item
    const preferredSource = restoredQueue.queueSource?.preferredSource
    if (
      preferredSource &&
      (saved.item.type === preferredSource ||
        (preferredSource === 'qqc' && saved.item.type === 'qq'))
    ) {
      playlistSourceNotice.value = `正在使用 ${PLATFORM_NAMES[preferredSource]} 播放`
    }
    applyAudioSettings()
    beginPlaySession(saved.item)
    sessionMaxPositionMs = positionMs
    duration.value = saved.item.duration
    // 音质/进度先按记忆值上屏（菜单高亮 + 进度条归位）；解析直链失败也不至于显示回 0:00，
    // 更避免后续持久化把 0 写回存档覆盖掉真实进度。加载成功后由 loadForResume 内 seek 对齐。
    if (saved.quality) quality.value = saved.quality
    currentTime.value = positionMs
    const autoplay = useSettingsStore().settings.player.autoPlay
    await loadForResume(saved.item, positionMs, autoplay, saved.quality ?? '')
  }

  function skipUnavailablePlaylistTrack(reason: string): void {
    const origin = queueSource.value
    const unavailable = queue.value[index.value]
    const nextIndex = index.value + 1
    playing.value = false
    loading.value = false
    audio.pause()
    error.value = reason
    if (!origin?.preferredSource || !unavailable || nextIndex >= queue.value.length) return
    playlistSkippedTrack.value = `已跳过「${unavailable.title}」`
    playItem(queue.value[nextIndex], queue.value, { source: origin, indexHint: nextIndex, afterSkip: true })
  }

  /**
   * 播放一首歌。
   * @param list 设为播放队列（浏览页传歌单/专辑等结果列表）
   * @param opts.source 队列来源列表（用于「正在播放的列表」标记；不传则视为无来源）
   * @param opts.trackTrial 是否把该曲累积进「试听列表」（专辑/歌手点单曲时作历史累积）。
   *   从试听列表自身播放时应传 false，避免自我扰动。默认 false（不动试听列表）。
   *   搜索点单曲请用 playInTrial——试听列表即其播放上下文，不只是历史记录。
   * @param opts.indexHint 队列内的确切落点（调用方已算好）。不传则按歌曲身份重新定位。
   */
  function playItem(
    item: MusicItem,
    list?: MusicItem[],
    opts?: {
      trackTrial?: boolean
      source?: QueueSource
      indexHint?: number
      afterSkip?: boolean
      audition?: { quality: string; selection: CustomSourceSelection }
    }
  ): void {
    if (!opts?.afterSkip) playlistSkippedTrack.value = ''
    playlistMediaLoadToken = undefined
    invalidateHeartbeatRequests()
    // 必须在用户点击的同步调用栈中创建/恢复 AudioContext，避免异步取流后被自动播放策略挂起。
    enableAudioSpectrum()
    beginPlaySession(item)
    current.value = item
    applyAudioSettings()
    retriedAfterError = Boolean(opts?.audition) // 指定音源试听失败后由用户选择是否重试。
    if (list) {
      queue.value = list
      // 落点提示优先：step() 已按播放模式算好位置。队列里允许存在同一首歌的多份
      // （playNext 的「下一首播放」会把重复项紧跟当前曲插入），而按身份 findIndex 只取第一个，
      // 会把刚切好的位置打回重复项首项 —— 播完 A → step 取到第二个 A → 被打回 0 → 无限重播 A。
      if (opts?.indexHint != null) {
        index.value = Math.max(0, Math.min(opts.indexHint, list.length - 1))
      } else {
        // 用歌曲身份而非引用定位：队列可能是主进程重新序列化的对象（如试听列表），引用比较会失配
        index.value = Math.max(
          0,
          list.findIndex((m) => getMusicItemKey(m) === getMusicItemKey(item))
        )
      }
      queueSource.value = opts?.source ?? null
    }
    schedulePersist()
    if (opts?.trackTrial) {
      // 按设置的插入位置累计试听歌曲，已有歌曲保持原位。
      const plain = JSON.parse(JSON.stringify(item)) as MusicItem
      void window.api.library.addToTrial(plain).catch(() => {})
    }
    // 修复: 点歌异步取流失败时消费拒绝，避免事件处理器外产生未处理 Promise。
    void loadAndPlay(item, opts?.audition, opts?.source?.preferredSource).catch((cause) => {
      console.warn('[player] 加载播放任务失败', cause)
    })
  }

  function playPlaylist(
    items: MusicItem[],
    startIndex: number,
    source?: MusicSource,
    origin?: QueueSource
  ): void {
    const item = items[startIndex]
    if (!item) return
    const queueOrigin = source
      ? { ...(origin ?? { kind: 'single' as const }), preferredSource: source }
      : origin
    playItem(item, items, { source: queueOrigin, indexHint: startIndex })
  }

  /**
   * 试听播放（搜索点单曲）：把该曲累积进试听列表，再以**整个试听列表**为队列播放——
   * 试听列表即试听场景的播放上下文（对齐 LX）：上一首/下一首在试听历史内导航，
   * 播完自动接下一首，而不是单曲循环或跳进其他搜索结果。
   * 拉取失败时退化为只放该曲，保证可播。
   */
  async function playInTrial(item: MusicItem): Promise<void> {
    invalidateHeartbeatRequests()
    enableAudioSpectrum()
    // 过 IPC 需普通对象（Pinia 响应式 Proxy 无法被 structuredClone）
    const plain = JSON.parse(JSON.stringify(item)) as MusicItem
    // 先累积再拉列表：await 串行保证队列里一定包含本曲。
    // 主进程按歌曲身份去重，已存在的歌保持原位。
    // 两个 await 之间没有任何防线：用户在取列表期间点了第二首时，两路都会继续往下写
    // current/queue/index，后到的那路把先点的那首顶成「正在播放」。沿用 loadToken 作为
    // 代次令牌（点歌与错误重试也走它），每个 await 后都要重新校验，过期立即放弃。
    const token = ++loadToken
    await window.api.library.addToTrial(plain).catch(() => {})
    if (token !== loadToken) return
    const list = await window.api.library.trialSongs().catch(() => [] as MusicItem[])
    if (token !== loadToken) return
    const q = list.length ? list : [plain]
    beginPlaySession(item)
    current.value = item
    applyAudioSettings()
    retriedAfterError = false // 用户主动切歌：允许错误重试
    queue.value = q
    queueSource.value = { kind: 'trial', name: '试听列表' }
    // trialSongs 是主进程新序列化出的对象，引用比较找不到，按歌曲身份定位
    const key = getMusicItemKey(item)
    index.value = Math.max(
      0,
      q.findIndex((m) => getMusicItemKey(m) === key)
    )
    schedulePersist()
    // 修复: 试听取流在后台执行；消费拒绝避免网络或 IPC 失败泄漏为未处理 Promise。
    void loadAndPlay(item).catch((cause) => {
      console.warn('[player] 试听加载播放任务失败', cause)
    })
  }

  /** Resume a song from the most recent playback event while keeping a single-song queue. */
  function resumeFromHistory(item: MusicItem, positionMs: number): void {
    const target = Math.max(0, Math.min(item.duration || positionMs, Math.round(positionMs)))
    invalidateHeartbeatRequests()
    enableAudioSpectrum()
    beginPlaySession(item)
    current.value = item
    queue.value = [item]
    index.value = 0
    queueSource.value = { kind: 'single', name: '最近播放' }
    currentTime.value = target
    duration.value = item.duration
    playing.value = false
    schedulePersist()
    void loadForResume(item, target, true).catch((cause) => {
      console.warn('[player] 最近播放续听失败', cause)
    })
  }

  function toggle(): void {
    if (!current.value) return
    if (nativeRemoteFallback?.token === loadToken) {
      nativeRemoteFallback.autoplay = !nativeRemoteFallback.autoplay
      return
    }
    if (nativeAudioActive) {
      playing.value = !playing.value
      window.api.media.setState(playing.value)
      const sessionId = nativeRemoteSessionId
      const update = playing.value
        ? window.api.nativePlayer.play()
        : window.api.nativePlayer.pause()
      void update
        .then((ok) => {
          if (!ok && sessionId) void recoverNativeRemote(sessionId, currentTime.value)
        })
        .catch(() => {
          if (sessionId) void recoverNativeRemote(sessionId, currentTime.value)
        })
      return
    }
    // 加载中再次按下不应该反向作废在途加载：loadAndPlay 的 stale 判据含
    // transition !== transitionToken，递增 transitionToken 会让它逐条 return，
    // 既不设 src 也不写 error，而这里又走了「开始播放」分支——最终静默无声。
    if (loading.value) return
    enableAudioSpectrum()
    if (audio.paused) {
      // 只续播，不递增 transitionToken：该令牌只由真正的暂停/取消（pauseWithFadeOut）推进。
      void playWithFadeIn().catch(() => {})
    } else {
      void pauseWithFadeOut()
    }
  }

  /**
   * 「下一首播放」：把歌曲插入队列，紧跟当前曲之后，不打断当前播放。
   * 队列为空或未在播放时，直接开始播放该曲。已在队列中的先去重再插入。
   */
  function playNext(item: MusicItem): void {
    if (!current.value || !queue.value.length) {
      playItem(item, [item], { source: { kind: 'single' } })
      return
    }
    // 必须复用 getMusicItemKey：酷狗有 kg_<hash> / kg_lyric_<id> 两套特例键，
    // 这里手写 id_type 会让这些条目的去重失效，队列里留下两份同一首歌。
    const key = getMusicItemKey(item)
    const q = queue.value.slice()
    const dup = q.findIndex((m) => getMusicItemKey(m) === key)
    // dup === index.value 表示正在播的就是这首：此时不能摘除，否则当前曲被从队列里挖走，
    // index 要么自减成 -1（再 splice 就把歌插到队首），要么原位指向了别的歌——
    // 两种都会让 current 与 index 失配、并把 -1 写进持久化快照。保留它、紧跟其后插入，
    // 语义正好是「这首放完再放一遍」。dup 严格在当前之前才需要 index 前移一位。
    if (dup >= 0 && dup !== index.value) {
      q.splice(dup, 1)
      if (dup < index.value) index.value -= 1
    }
    q.splice(index.value + 1, 0, item)
    queue.value = q
  }

  /** Update a local playlist's matching queue entries without changing its current index. */
  function replaceQueuedPlaylistTrack(
    playlistId: number,
    item: MusicItem,
    replacement: MusicItem,
    playlistKind: 'local' | 'trial'
  ): void {
    const source = queueSource.value
    const belongsToPlaylist =
      (source?.kind === 'local' && source.id === String(playlistId)) ||
      (source?.kind === 'trial' && playlistKind === 'trial')
    if (!belongsToPlaylist) return

    const key = getMusicItemKey(item)
    if (!queue.value.some((track) => getMusicItemKey(track) === key)) return
    const nextQueue = queue.value.map((track) =>
      getMusicItemKey(track) === key ? replacement : track
    )
    const currentIndex = index.value
    const replacingCurrent =
      currentIndex >= 0 && getMusicItemKey(queue.value[currentIndex]) === key
    queue.value = nextQueue
    if (replacingCurrent) {
      const wasPlaying = playing.value
      const positionMs = currentTime.value
      current.value = replacement
      beginPlaySession(replacement)
      schedulePersist()
      void loadForResume(replacement, positionMs, wasPlaying).catch((cause) => {
        console.warn('[player] 换源后恢复播放失败', cause)
      })
      return
    }
    schedulePersist()
  }

  function seek(ms: number): void {
    if (!current.value) return
    const positionMs = Math.max(0, ms)
    if (nativeRemoteFallback?.token === loadToken) {
      nativeRemoteFallback.positionMs = positionMs
      currentTime.value = positionMs
    } else if (nativeRemoteSessionId) {
      const sessionId = nativeRemoteSessionId
      const requested = { positionMs }
      nativeRemoteSeek = requested
      currentTime.value = positionMs
      const finish = (ok: boolean): void => {
        if (nativeRemoteSeek !== requested) return
        nativeRemoteSeek = undefined
        if (!ok) void recoverNativeRemote(sessionId, positionMs)
      }
      void window.api.nativePlayer.seek(positionMs).then(finish, () => finish(false))
    } else if (nativeAudioActive) {
      currentTime.value = positionMs
      // 主进程把 NATIVE_AUDIO_SEEK 也代理到同一个 orchestrator（handlers/player.ts:64-77），
      // 两条都发等于一次 seek 跑两遍、还会各回一份快照。只留 nativePlayer 这条。
      // 用户拖动进度时先撤销任何进行中的 gapless/AutoMix 过渡，再定位。
      void window.api.nativePlayer.cancelTransition?.()?.catch(() => {})
      void window.api.nativePlayer.seek(positionMs).then(() => {
        if (nativeAudioActive && !nativeRemoteSessionId) void armNativeGaplessNext()
      }).catch(() => {})
    } else {
      audio.currentTime = positionMs / 1000
      currentTime.value = positionMs
    }
    // 暂停态拖进度条后 timeupdate 不跑、pause 也不会再触发，立即写一次避免位置丢失。
    persistPosition(true)
    schedulePersist()
  }

  /**
   * 心动队列的代次令牌：重建要先 await 推荐数据，期间用户可能已经点了别的歌，
   * 旧请求返回后若无校验就会把新队列整体覆盖、index 归零，把用户刚点的歌顶掉。
   */
  let heartbeatToken = 0

  function invalidateHeartbeatRequests(): void {
    heartbeatToken += 1
  }

  /**
   * 随机模式走过的 index 历史，供「上一首」回退。
   * 随机没有算术可倒推，只有记下来才能真正回到上一首；切到别的模式时清空，
   * 避免把列表/单曲循环期间的 index 也当成随机轨迹。
   */
  const randomHistory: number[] = []

  /**
   * 重建结果：stale 表示这批数据已被更新的会话取代（用户点了别的歌/又进了心动模式），
   * 必须与「确实没有候选」区分开——后者要停播并报错，前者只能静默让位，否则会把
   * 用户正在正常播放的歌误判成播不下去。
   */
  type HeartbeatRebuildResult = 'rebuilt' | 'empty' | 'stale'

  async function rebuildHeartbeatQueue(
    seedItem: MusicItem,
    autoplay: boolean
  ): Promise<HeartbeatRebuildResult> {
    const token = ++heartbeatToken
    const songs = await window.api.recommendation.songs().catch(() => [] as RecommendationSong[])
    // await 之后必须重新校验代次：这一步之后才允许动 queue/index。
    if (token !== heartbeatToken) return 'stale'
    const seed = songs.find((song) => getMusicItemKey(song.item) === getMusicItemKey(seedItem))
    if (!seed) return 'empty'
    const result = createHeartbeatRecommendations(seed, songs, { limit: 30, familiarRatio: 0.7 })
    const candidates = result.map((entry) => entry.song.item)
    if (!candidates.length) return 'empty'
    heartbeatSeed.value = seedItem
    queueSource.value = { kind: 'heartbeat', name: '心动模式' }
    if (autoplay) {
      // 种子刚刚播完，只用于计算下一轮相似度；从首个新候选继续，绝不重播种子。
      queue.value = candidates
      index.value = 0
      playItem(candidates[0], candidates, { source: queueSource.value })
    } else {
      // 收藏变更时保留当前正在播的种子，只重排后续候选。
      queue.value = [seedItem, ...candidates]
      index.value = 0
      schedulePersist()
    }
    return 'rebuilt'
  }

  async function startHeartbeatMode(
    allowSparseData = false
  ): Promise<'started' | 'insufficient-data' | 'disabled' | 'no-match' | 'superseded'> {
    if (!useSettingsStore().settings.player.heartbeatEnabled) return 'disabled'
    const item = current.value
    if (!item) return 'no-match'
    const token = ++heartbeatToken
    const songs = await window.api.recommendation.songs().catch(() => [] as RecommendationSong[])
    // 代次已被更新的会话（又点了一次心动模式 / 收藏变更触发重排）取代：不能让旧结果盖掉新上下文。
    // 单独返回 superseded 而不是 no-match：调用点会把 no-match 弹成「缺少推荐数据」，与实情不符；
    // 被取代时静默让位给新会话才是正确表现，调用点的既有分支无需改动。
    if (token !== heartbeatToken) return 'superseded'
    const favoriteCount = songs.filter((song) => song.isFavorite).length
    if (favoriteCount < 20 && !allowSparseData) return 'insufficient-data'
    const seed = songs.find((song) => getMusicItemKey(song.item) === getMusicItemKey(item))
    if (!seed) return 'no-match'
    const result = createHeartbeatRecommendations(seed, songs, { limit: 30, familiarRatio: 0.7 })
    if (!result.length) return 'no-match'
    heartbeatSeed.value = item
    playMode.value = 'heartbeat'
    queue.value = [item, ...result.map((entry) => entry.song.item)]
    index.value = 0
    queueSource.value = { kind: 'heartbeat', name: '心动模式' }
    schedulePersist()
    // 修复: 设置持久化经 IPC 异步执行；心动模式已就绪时仅记录持久化失败，避免未处理拒绝。
    void useSettingsStore()
      .update({ player: { playMode: 'heartbeat' } })
      .catch((cause) => console.warn('[player] 持久化心动模式失败', cause))
    return 'started'
  }

  async function refreshHeartbeatAfterFavoriteChange(): Promise<void> {
    if (playMode.value !== 'heartbeat' || !current.value) return
    await rebuildHeartbeatQueue(current.value, false)
  }

  function step(delta: number): void {
    if (!queue.value.length) return
    const n = queue.value.length
    let i = index.value + delta
    if (playMode.value === 'random' && delta > 0) {
      // 随机只用于「下一首」：等概率抽一个非当前曲，避免 1/n 概率原地重播；
      // 队列只有一首时就该停在原地。
      if (n > 1) {
        const pool = Math.floor(Math.random() * (n - 1))
        i = pool < index.value ? pool : pool + 1
      } else {
        i = index.value
      }
    } else if (playMode.value === 'random' && randomHistory.length) {
      // 「上一首」在随机模式下没有算术可倒推：取真实走过的历史，否则 step(-1) 只会
      // 又随机一次，用户在随机模式里永远回不到刚听的那首。
      i = randomHistory[randomHistory.length - 1]
    }
    if (i < 0) i = n - 1
    if (i >= n) i = 0
    if (index.value !== i) {
      if (playMode.value === 'random' && delta > 0) randomHistory.push(index.value)
      else if (playMode.value === 'random') randomHistory.pop()
    }
    index.value = i
    // 在队列内切歌不改来源；source 回传保持「正在播放的列表」标记稳定
    // 必须回传落点 i：队列可能有重复项，不传会让 playItem 按身份定位回第一个，切歌原地打转。
    playItem(queue.value[i], queue.value, {
      source: queueSource.value ?? undefined,
      indexHint: i
    })
  }
  function next(): void {
    if (playMode.value === 'heartbeat' && index.value >= queue.value.length - 1 && current.value) {
      // 重建没产出可播队列时不置 playing 也不写 error，界面就停在「播放中 + 进度条到底」。
      // 这里必须接住返回值把状态收尾。
      const endedKey = getMusicItemKey(current.value)
      void rebuildHeartbeatQueue(current.value, true)
        .then((rebuilt) => {
          if (rebuilt === 'rebuilt') return
          // 已被更新的会话取代时，用户多半已经在听别的歌：只有当前曲仍是这首才收尾，
          // 否则会误停刚点开的那首。
          if (!current.value || getMusicItemKey(current.value) !== endedKey) return
          playing.value = false
          window.api.media.setState(false)
          if (rebuilt === 'empty') error.value = '没有更多推荐歌曲'
        })
        .catch((cause) => console.warn('[player] 心动队列重建失败', cause))
      return
    }
    step(1)
  }
  function prev(): void {
    step(-1)
  }

  function setEqualizerEnabled(enabled: boolean): void {
    ensureAudioGraph()?.setEqualizerEnabled(enabled)
  }

  function setEqualizerBand(index: number, gain: number): void {
    ensureAudioGraph()?.setBandGain(index, gain)
  }

  function setEqualizerBands(gains: readonly number[]): void {
    ensureAudioGraph()?.setBandGains(gains)
  }

  async function previewAudioEffect(): Promise<number[]> {
    const graph = ensureAudioGraph()
    if (!graph) throw new Error('当前环境无法初始化 Web Audio 音效链')
    applyAudioSettings()
    const settings = useSettingsStore().settings.player
    const profile = settings.irsProfiles.find((item) => item.id === settings.irsProfileId) ?? null
    await applyIrsProfile(profile)
    await graph.previewEffect(1200)
    return graph.getIrsResponseCurve()
  }

  function getIrsResponseCurve(): number[] {
    return audioGraph?.getIrsResponseCurve() ?? []
  }

  function getAudioGraphState(): AudioGraphState | null {
    return audioGraph?.getState() ?? null
  }

  /** 设音量（0..1），实时应用到 audio 并持久化到设置 */
  function setVolume(v: number): void {
    const clamped = clampVolume(v)
    volume.value = clamped
    if (clamped > 0) muted.value = false
    applyAudioVolume()
    persistVolume(clamped)
  }
  /** 应用内快捷键调整音量；增量仍通过 setVolume 进入同一持久化链。 */
  function adjustVolume(delta: number): void {
    setVolume(volume.value + delta)
  }
  function toggleMute(): void {
    muted.value = !muted.value
    applyAudioVolume()
    // 静音状态属于播放会话存档；在隐藏到托盘、不触发 beforeunload 时也及时保存。
    persistState()
  }

  function cyclePlayMode(): void {
    const previousMode = playMode.value
    const i = PLAY_MODES.indexOf(playMode.value)
    playMode.value = PLAY_MODES[(i + 1) % PLAY_MODES.length]
    if (previousMode === 'heartbeat' && playMode.value !== 'heartbeat') {
      invalidateHeartbeatRequests()
    }
    // 随机历史只在随机模式内有意义，换模式必须清空，否则回到随机模式时
    // 「上一首」会跳到别的模式留下的旧位置。
    randomHistory.length = 0
    // 播放模式决定下一首是否仍预设接曲：单曲循环/随机/心动不接列表下一首。
    if (nativeAudioActive && !nativeRemoteSessionId) void armNativeGaplessNext()
    // 修复: 模式切换已在内存生效；消费异步持久化拒绝，避免后台失败冒泡为未处理 Promise。
    void useSettingsStore()
      .update({ player: { playMode: playMode.value } })
      .catch((cause) => console.warn('[player] 持久化播放模式失败', cause))
  }

  /** 跨窗口同步读取媒体元素的真实进度，避免受 timeupdate 约 4Hz 的更新频率限制。 */
  function getAccurateCurrentTime(): number {
    if (nativeAudioActive) return currentTime.value
    if ((!audio.currentSrc && !audio.src) || audio.readyState === 0) return currentTime.value
    const mediaTime = audio.currentTime * 1000
    return Number.isFinite(mediaTime) ? Math.max(0, Math.floor(mediaTime)) : currentTime.value
  }

  /** 切换播放音质：写入首选音质设置，并按当前进度重新解析当前曲目（缺该档位时自动回退） */
  async function changeQuality(q: QualityId): Promise<void> {
    await useSettingsStore().update({ player: { preferredQuality: q } })
    const item = current.value
    if (!item) return
    await loadForResume(item, currentTime.value, playing.value)
  }

  /**
   * 直接切换到指定播放模式（迷你播放器/设置页用）。心动模式需要主窗口核对推荐数据，
   * 由调用方决定是否走 startHeartbeatMode；这里只接受非心动模式的直接切换。
   */
  function setPlayMode(mode: PlayMode): boolean {
    if (!isPlayMode(mode) || mode === 'heartbeat') return false
    if (playMode.value === mode) return true
    const previousMode = playMode.value
    playMode.value = mode
    // mode 在进入本函数时已被收窄为非 heartbeat；若此前是心动模式则令牌失效。
    if (previousMode === 'heartbeat') {
      invalidateHeartbeatRequests()
    }
    randomHistory.length = 0
    // 播放模式决定下一首是否仍预设接曲：单曲循环/随机/心动不接列表下一首。
    if (nativeAudioActive && !nativeRemoteSessionId) void armNativeGaplessNext()
    void useSettingsStore()
      .update({ player: { playMode: mode } })
      .catch((cause) => console.warn('[player] 持久化播放模式失败', cause))
    return true
  }

  /** 悬浮窗口/托盘等无弹窗上下文的播放模式切换入口：心动模式数据不足时静默不切。 */
  async function cyclePlayModeFromUi(): Promise<void> {
    const next = PLAY_MODES[(PLAY_MODES.indexOf(playMode.value) + 1) % PLAY_MODES.length]
    if (next !== 'heartbeat') {
      cyclePlayMode()
      return
    }
    const result = await startHeartbeatMode().catch(() => 'no-match' as const)
    if (result === 'insufficient-data') {
      // 悬浮窗口不能弹确认框：数据不足时以稀疏模式启动，失败则保持原模式。
      await startHeartbeatMode(true).catch(() => 'no-match' as const)
    }
  }

  async function switchAudioDevice(deviceName?: string, exclusive?: boolean): Promise<boolean> {
    return window.api.nativePlayer.switchDevice(deviceName, exclusive).catch(() => false)
  }

  async function getAudioDevices(): Promise<NativePlayerDeviceInfo[]> {
    return window.api.nativePlayer.getDevices().catch(() => [])
  }

  if (import.meta.env.DEV) {
    Object.assign(window, {
      __kunyinAudioDebug: {
        getState: getAudioGraphState,
        getVolume: () => ({ logical: volume.value, actual: audio.volume, muted: muted.value }),
        enableEqualizer: setEqualizerEnabled,
        setBand: setEqualizerBand,
        setBands: setEqualizerBands
      }
    })
  }

  return {
    current,
    currentQueueItem,
    queue,
    index,
    queueSource,
    playing,
    playMode,
    heartbeatSeed,
    currentTime,
    duration,
    loading,
    error,
    playlistSourceNotice,
    playlistSkippedTrack,
    volume,
    muted,
    quality,
    enableAudioSpectrum,
    getSpectrumData,
    setEqualizerEnabled,
    setEqualizerBand,
    setEqualizerBands,
    getAudioGraphState,
    getIrsResponseCurve,
    previewAudioEffect,
    getAccurateCurrentTime,
    playItem,
    playPlaylist,
    playInTrial,
    resumeFromHistory,
    startHeartbeatMode,
    refreshHeartbeatAfterFavoriteChange,
    playNext,
    replaceQueuedPlaylistTrack,
    toggle,
    seek,
    next,
    prev,
    setVolume,
    adjustVolume,
    toggleMute,
    cyclePlayMode,
    setPlayMode,
    cyclePlayModeFromUi,
    changeQuality,
    restore,
    isNativeActive,
    switchAudioDevice,
    getAudioDevices
  }
})
