/**
 * 主窗口到迷你播放器窗口的状态桥接。
 * 迷你窗口只消费此处推送的快照并回传控制命令，播放队列和音频元素始终留在主窗口。
 */
import { computed, onUnmounted, watch } from 'vue'
import { storeToRefs } from 'pinia'
import { usePlayerStore } from '../stores/player'
import { useSettingsStore } from '../stores/settings'
import { useLibraryStore } from '../stores/library'
import type { MiniPlayerState } from '@common'
import { subscribeRuntimeSync } from './runtimeSyncScheduler'
import { useOverlayCoverColors } from './useOverlayCoverColors'
import { useOverlayVisibility } from './useOverlayVisibility'
import { activeLrcLine, parseLrcLines, type LrcLine } from '../utils/lrcLine'

/**
 * 启动迷你播放器状态同步，并在所属组件卸载时停止进度定时器。
 *
 * @returns 不返回状态；副作用是向独立迷你窗口推送 IPC 快照。
 */
export function useMiniPlayerBridge(): void {
  const player = usePlayerStore()
  const settings = useSettingsStore()
  const library = useLibraryStore()
  const { current, playing, currentTime, duration, playMode, volume, muted } = storeToRefs(player)
  const visible = useOverlayVisibility(window.api.miniPlayer)
  const active = computed(() => settings.settings.player.miniPlayerEnabled && visible.value)
  const wantLyric = computed(
    () => active.value && settings.settings.player.miniPlayerShowLyric !== false
  )
  let unsubscribeSync: (() => void) | null = null
  let cachedTrack: unknown = undefined
  let cachedItem: MiniPlayerState['item'] = null
  const coverColors = useOverlayCoverColors(() =>
    active.value && settings.settings.player.miniPlayerAurora !== 'off'
      ? current.value?.cover
      : undefined
  )

  // —— 当前一行歌词：只在迷你窗可见且开启歌词行时按曲拉取（歌词有缓存，主窗口已请求过时不重复走网络）
  let lyricLines: LrcLine[] = []
  let lyricTrack: unknown = undefined
  let lyricLoaded = false
  let lyricToken = 0

  async function loadLyric(): Promise<void> {
    if (!wantLyric.value) return
    const track = current.value
    if (!track) {
      lyricLines = []
      lyricTrack = undefined
      lyricLoaded = true
      push()
      return
    }
    const token = ++lyricToken
    lyricTrack = track
    lyricLoaded = false
    lyricLines = []
    try {
      const plain = JSON.parse(JSON.stringify(track))
      const ly = await window.api.player.lyric(plain)
      if (token !== lyricToken) return
      // 优先 HH:MM:SS.mmm 时间轴（TTML），否则行级 LRC；逐字 QRC 归一化体也带行级时间标签
      lyricLines = parseLrcLines(ly?.lrc || ly?.char || '')
    } catch {
      if (token !== lyricToken) return
      lyricLines = []
    }
    if (token !== lyricToken) return
    lyricLoaded = true
    push()
  }

  function push(): void {
    if (!active.value) return
    const track = current.value
    // The track object is stable while it plays. Clone it only when the
    // current item changes; cloning it on every progress tick creates a large
    // amount of short-lived JSON data and keeps the renderer's GC busy.
    if (track !== cachedTrack) {
      cachedTrack = track
      cachedItem = track ? JSON.parse(JSON.stringify(track)) : null
    }
    const time = player.getAccurateCurrentTime()
    const state: MiniPlayerState = {
      hasTrack: !!track,
      item: cachedItem,
      liked: !!track && library.isFavorite(track),
      title: track?.title ?? '',
      artist: track?.artist ?? '',
      cover: track?.cover ?? '',
      coverColors: coverColors.value,
      currentTime: time,
      duration: duration.value,
      playing: playing.value,
      playMode: playMode.value,
      volume: volume.value,
      muted: muted.value,
      lyricLine: lyricLoaded && lyricTrack === track ? activeLrcLine(lyricLines, time) : ''
    }
    window.api.miniPlayer.push(state)
  }

  watch(coverColors, push)
  watch(playMode, push)
  watch(volume, push)
  watch(muted, push)

  function syncTimerState(): void {
    unsubscribeSync?.()
    unsubscribeSync = null
    if (active.value && playing.value) unsubscribeSync = subscribeRuntimeSync(push)
  }

  watch(current, () => {
    push()
    void loadLyric()
  })
  watch(() => !!current.value && library.isFavorite(current.value), push)
  watch(duration, push)
  watch(playing, () => {
    push()
    syncTimerState()
  })
  watch(currentTime, () => {
    if (!playing.value) push()
  })
  watch(wantLyric, (on) => {
    if (on && (lyricTrack !== current.value || !lyricLoaded)) void loadLyric()
    else if (!on) {
      lyricLines = []
      lyricLoaded = true
      lyricToken++
      push()
    }
  })
  watch(
    active,
    (on) => {
      if (on) {
        push()
        if (wantLyric.value && (lyricTrack !== current.value || !lyricLoaded)) void loadLyric()
      } else {
        lyricToken++
      }
      syncTimerState()
    },
    { immediate: true }
  )

  onUnmounted(() => {
    unsubscribeSync?.()
    lyricToken++
  })
}
