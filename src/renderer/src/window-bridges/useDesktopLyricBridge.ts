/** Main renderer to desktop lyrics/combined overlay state bridge. */
import { computed, onUnmounted, watch } from 'vue'
import { storeToRefs } from 'pinia'
import { usePlayerStore } from '../stores/player'
import { useSettingsStore } from '../stores/settings'
import { useLibraryStore } from '../stores/library'
import type { DesktopLyricState, Lyric } from '@common'
import { subscribeRuntimeSync } from './runtimeSyncScheduler'
import { useOverlayCoverColors } from './useOverlayCoverColors'
import { useOverlayVisibility } from './useOverlayVisibility'

/**
 * Pushes playback state to the desktop overlay while keeping audio and queue
 * ownership in the main renderer. Combined mode also consumes this payload.
 */
export function useDesktopLyricBridge(): void {
  const player = usePlayerStore()
  const settings = useSettingsStore()
  const library = useLibraryStore()
  const { current, playing, currentTime, duration, playMode, volume, muted } = storeToRefs(player)
  const visible = useOverlayVisibility(window.api.desktopLyric)
  const active = computed(() => settings.settings.lyrics.desktopEnabled && visible.value)

  let cached: Lyric | null = null
  let cachedItem: DesktopLyricState['item'] = null
  let cachedTrack: typeof current.value
  let loaded = false
  let loadToken = 0
  const coverColors = useOverlayCoverColors(() => {
    const s = settings.settings.lyrics
    const opacity = s.desktopMode === 'combined' ? s.desktopCombinedBgOpacity : s.desktopBgOpacity
    return active.value && s.desktopAurora !== 'off' && opacity > 0
      ? current.value?.cover
      : undefined
  })

  function push(): void {
    if (!active.value) return
    const c = current.value
    const hasLyric = !!(cached && (cached.ttml?.trim() || cached.char || cached.lrc))
    const state: DesktopLyricState = {
      hasLyric,
      lyric: cached ? cached.char || cached.lrc : '',
      ttml: cached?.ttml,
      translate: cached?.trans ?? '',
      roman: (cached?.chroma || cached?.roma) ?? '',
      currentTime: player.getAccurateCurrentTime(),
      playing: playing.value,
      spectrum: settings.settings.lyrics.desktopAudioVisualization ? player.getSpectrumData() : [],
      title: c ? `${c.title} - ${c.artist}` : '',
      musicName: c?.title,
      musicSinger: c?.artist ? [c.artist] : [],
      cover: c?.cover ?? '',
      coverColors: coverColors.value,
      duration: duration.value,
      liked: !!c && library.isFavorite(c),
      item: cachedItem,
      playMode: playMode.value,
      volume: volume.value,
      muted: muted.value
    }
    window.api.desktopLyric.push(state)
  }

  /** Load lyrics for the current track and drop stale responses after a seek. */
  async function loadLyric(): Promise<void> {
    if (!active.value) return
    const track = current.value
    const token = ++loadToken
    cached = null
    cachedTrack = track
    cachedItem = track ? JSON.parse(JSON.stringify(track)) : null
    loaded = false
    push()
    if (!cachedItem) return
    try {
      const ly = await window.api.player.lyric(cachedItem)
      if (token !== loadToken) return
      cached = ly
    } catch {
      if (token !== loadToken) return
      cached = null
    }
    loaded = true
    push()
  }

  /**
   * 走时推送的节流间隔。
   * 每次 push 都要把整段 LRC（可达数十 KB）加频谱一起结构化克隆过 IPC；共享 tick 是 100ms，
   * 即 10Hz 全量重发，而消费端 DesktopLyrics.vue 只在 key 变化时才重新解析歌词，
   * 其余时候只用 currentTime 纠偏（容差 100ms）。歌词引擎自己走时钟，所以：
   * - 频谱开着：4Hz 足够让频谱条看起来连续；
   * - 频谱关着：根本不需要动画，1Hz 纠偏即可。
   */
  const TICK_INTERVAL_VISUAL_MS = 250
  const TICK_INTERVAL_IDLE_MS = 1000
  let lastTickPushAt = 0
  function pushTick(): void {
    const now = performance.now()
    const interval = settings.settings.lyrics.desktopAudioVisualization
      ? TICK_INTERVAL_VISUAL_MS
      : TICK_INTERVAL_IDLE_MS
    if (now - lastTickPushAt < interval) return
    lastTickPushAt = now
    push()
  }

  let unsubscribeSync: (() => void) | null = null
  function syncTimerState(): void {
    unsubscribeSync?.()
    unsubscribeSync = null
    if (active.value && playing.value) {
      // 走时推送按上方间隔节流；切歌/暂停/拖动等状态变化仍由各自的 watch 立即 push。
      unsubscribeSync = subscribeRuntimeSync(pushTick)
    }
  }

  watch(current, () => void loadLyric())
  watch(coverColors, push)
  watch(playMode, push)
  watch(volume, push)
  watch(muted, push)
  watch(() => !!current.value && library.isFavorite(current.value), push)
  watch(duration, push)
  watch(playing, () => {
    push()
    syncTimerState()
  })
  watch(currentTime, () => {
    if (!playing.value) push()
  })

  watch(
    active,
    (on) => {
      if (on) {
        if (cachedTrack !== current.value || !loaded) void loadLyric()
        else push()
      } else {
        loadToken++
      }
      syncTimerState()
    },
    { immediate: true }
  )

  onUnmounted(() => {
    unsubscribeSync?.()
  })
}
