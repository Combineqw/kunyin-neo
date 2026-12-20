<!--
  独立迷你播放器窗口视图：渲染主窗口推送的播放快照，并通过 IPC 回投控制命令。
  不持有音频元素、播放队列或曲库缓存，保持与主窗口播放状态的单向同步。
-->
<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, shallowRef } from 'vue'
import type { AppSettings, MiniPlayerCommand, MiniPlayerPlayMode, MiniPlayerState } from '@common'
import AppIcon from '../components/AppIcon.vue'
import AuroraCurrents from '../components/AuroraCurrents.vue'
import { coverUrl } from '../utils/cover'

const state = ref<MiniPlayerState>({
  hasTrack: false,
  item: null,
  liked: false,
  title: '',
  artist: '',
  cover: '',
  currentTime: 0,
  duration: 0,
  playing: false,
  playMode: 'listLoop',
  volume: 1,
  muted: false,
  lyricLine: ''
})
const playerSettings = shallowRef<AppSettings['player'] | null>(null)
const miniPlayerOpacity = ref(72)
const previewOpacity = ref<number | null>(null)
const auroraMode = ref<AppSettings['player']['miniPlayerAurora']>('flow')
const motionEnabled = ref(true)
const themeFps = ref<number | null>(null)
const appearance = shallowRef<AppSettings['appearance']>()
const shown = ref(!document.hidden)
const coverFailed = ref(false)
const hovered = ref(false)
const volOpen = ref(false)
let volCloseTimer: ReturnType<typeof setTimeout> | null = null
function openVol(): void {
  if (volCloseTimer) {
    clearTimeout(volCloseTimer)
    volCloseTimer = null
  }
  volOpen.value = true
}
function closeVol(): void {
  if (volCloseTimer) clearTimeout(volCloseTimer)
  volCloseTimer = setTimeout(() => {
    volCloseTimer = null
    volOpen.value = false
  }, 260)
}
const dragging = ref<'progress' | 'volume' | null>(null)
let dragTime: number | null = null
let dragVolume: number | null = null
let stateUnsub: (() => void) | null = null
let settingsUnsub: (() => void) | null = null
let previewUnsub: (() => void) | undefined

const cover = computed(() => coverUrl(state.value.cover))
const safeOpacity = computed(() => Math.max(0.1, Math.min(1, (previewOpacity.value ?? miniPlayerOpacity.value) / 100)))
const rounded = computed(() => Math.max(0, Math.min(24, playerSettings.value?.miniPlayerRadius ?? 17)))
const locked = computed(() => playerSettings.value?.miniPlayerLocked === true)
const showLyric = computed(() => playerSettings.value?.miniPlayerShowLyric !== false)
const showProgress = computed(() => playerSettings.value?.miniPlayerShowProgress !== false)
const showVolume = computed(() => playerSettings.value?.miniPlayerShowVolume === true)
const showPlayMode = computed(() => playerSettings.value?.miniPlayerShowPlayMode !== false)
const showFavorite = computed(() => playerSettings.value?.miniPlayerShowFavorite !== false)
const showOpenMain = computed(() => playerSettings.value?.miniPlayerShowOpenMain !== false)
const hoverFade = computed(() => playerSettings.value?.miniPlayerHoverFade === true)
const pauseFade = computed(() => playerSettings.value?.miniPlayerPauseFade === true)
/** 暂停时淡出（与桌面歌词「暂停时淡出」同语义）：有曲目且未在播放时生效。 */
const pauseFadeActive = computed(
  () => pauseFade.value && state.value.hasTrack && !state.value.playing
)
/**
 * 暂停时淡出：淡到几乎不可见；鼠标移入未锁定窗口可临时显示（回到 1）。
 * 锁定穿透时窗口不接收真实悬停（forward 的 mousemove 不可信），保持淡出。
 */
const pauseFaded = computed(() => pauseFadeActive.value && (locked.value || !hovered.value))
/** 鼠标划过时淡出：非暂停淡出时，指针不在窗口上才变暗。 */
const dimmed = computed(() => !locked.value && !pauseFaded.value && hoverFade.value && !hovered.value)
const displayTime = computed(() => (dragTime === null ? state.value.currentTime : dragTime))
const progress = computed(() =>
  state.value.duration > 0 ? Math.min(100, (displayTime.value / state.value.duration) * 100) : 0
)
const volumeValue = computed(() => (dragVolume === null ? (state.value.volume ?? 1) : dragVolume))
const volumeIcon = computed(() =>
  state.value.muted || volumeValue.value <= 0.001
    ? 'volume-mute'
    : volumeValue.value < 0.5
      ? 'volume-low'
      : 'volume'
)
const playModeMeta: Record<MiniPlayerPlayMode, { icon: string; label: string }> = {
  order: { icon: 'sort', label: '顺序播放' },
  listLoop: { icon: 'repeat', label: '列表循环' },
  singleLoop: { icon: 'repeat-one', label: '单曲循环' },
  random: { icon: 'shuffle', label: '随机播放' },
  heartbeat: { icon: 'heartbeat', label: '心动模式' }
}
const modeMeta = computed(() => playModeMeta[state.value.playMode ?? 'listLoop'] ?? playModeMeta.listLoop)

const miniPlayerStyle = computed<Record<string, string>>(() => {
  const op = safeOpacity.value
  return {
    '--mp-bg-opacity': String(op),
    '--mp-radius': `${rounded.value}px`,
    '--floating-aurora-primary': state.value.coverColors?.primary ?? '#457369',
    '--floating-aurora-glow': state.value.coverColors?.glow ?? '#81c4ab'
  }
})

function formatTime(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '--:--'
  const seconds = Math.max(0, Math.floor(value / 1000))
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
}

function sendCommand(command: MiniPlayerCommand, payload?: number): void {
  window.api.miniPlayer.command(command, payload)
}

async function toggleFavorite(): Promise<void> {
  const item = state.value.item
  if (!item) return
  // state 是 ref → 读到的是响应式 Proxy；直接过 contextBridge 会抛「An object could not be cloned」，
  // 必须先转成普通对象再调主窗口同款收藏 IPC。
  const liked = await window.api.library.toggleFavorite(JSON.parse(JSON.stringify(item)))
  if (state.value.item?.id === item.id && state.value.item.type === item.type) {
    state.value = { ...state.value, liked }
  }
}

function onProgressInput(event: Event): void {
  if (!state.value.hasTrack || state.value.duration <= 0) return
  dragTime = Number((event.target as HTMLInputElement).value)
  dragging.value = 'progress'
  state.value = { ...state.value, currentTime: dragTime }
}

function onProgressCommit(event: Event): void {
  const target = Number((event.target as HTMLInputElement).value)
  dragTime = null
  dragging.value = null
  if (!state.value.hasTrack || state.value.duration <= 0 || !Number.isFinite(target)) return
  sendCommand('seek', Math.max(0, Math.min(state.value.duration, target)))
}

function onVolumeInput(event: Event): void {
  const value = Math.max(0, Math.min(1, Number((event.target as HTMLInputElement).value)))
  if (!Number.isFinite(value)) return
  dragVolume = value
  dragging.value = 'volume'
  state.value = { ...state.value, volume: value }
}

function onVolumeCommit(event: Event): void {
  const value = Math.max(0, Math.min(1, Number((event.target as HTMLInputElement).value)))
  dragVolume = null
  dragging.value = null
  if (!Number.isFinite(value)) return
  sendCommand('volume', value)
}

function toggleMute(): void {
  sendCommand('togglemute')
}

function cyclePlayMode(): void {
  sendCommand('playmode')
}

function openMain(): void {
  sendCommand('openmain')
}

function applySettings(settings: AppSettings): void {
  playerSettings.value = settings.player
  miniPlayerOpacity.value = settings.player.miniPlayerOpacity
  auroraMode.value = settings.player.miniPlayerAurora ?? 'flow'
  motionEnabled.value = settings.behavior.showAnimation
  themeFps.value = settings.behavior.themeFps
  appearance.value = settings.appearance
}

function syncVisibility(): void {
  shown.value = !document.hidden
}

function normalizeIncoming(next: MiniPlayerState): MiniPlayerState {
  return {
    ...next,
    playMode: next.playMode ?? 'listLoop',
    volume: typeof next.volume === 'number' ? next.volume : 1,
    muted: next.muted === true,
    lyricLine: next.lyricLine ?? ''
  }
}

onMounted(async () => {
  stateUnsub = window.api.miniPlayer.onState((next) => {
    if (next.cover !== state.value.cover) coverFailed.value = false
    if (dragging.value) return
    state.value = normalizeIncoming(next)
  })
  document.addEventListener('visibilitychange', syncVisibility)
  previewUnsub = window.api.miniPlayer.onPreviewOpacity?.((value) => {
    previewOpacity.value = value
  })
  let changed = false
  settingsUnsub = window.api.settings.onChange((next) => {
    changed = true
    applySettings(next)
  })
  try {
    const [settings, pending] = await Promise.all([
      window.api.settings.get(),
      window.api.miniPlayer.getState?.().catch(() => null) ?? Promise.resolve(null)
    ])
    if (!changed) applySettings(settings)
    if (pending && !dragging.value) state.value = normalizeIncoming(pending)
  } catch {
    // 设置/快照拉取失败时保留默认值，后续推送会继续覆盖
  }
})

onUnmounted(() => {
  stateUnsub?.()
  stateUnsub = null
  settingsUnsub?.()
  settingsUnsub = null
  previewUnsub?.()
  document.removeEventListener('visibilitychange', syncVisibility)
})
</script>

<template>
  <main
    class="mini-player"
    :data-aurora="auroraMode"
    :class="{ locked, 'pause-faded': pauseFaded, dimmed: dimmed && !dragging, hovered }"
    :style="miniPlayerStyle"
    @pointerenter="hovered = true"
    @pointerleave="hovered = false"
  >
    <AuroraCurrents
      v-if="auroraMode !== 'off'"
      floating
      :static-scene="auroraMode === 'static' || !motionEnabled || themeFps === 0"
      :paused="!state.playing || !shown"
      :appearance="appearance"
      :fps="themeFps"
    />

    <div
      class="progress"
      :class="{ disabled: !state.hasTrack || state.duration <= 0, hidden: !showProgress }"
      v-show="showProgress"
    >
      <div class="progress-fill" :style="{ transform: `scaleX(${progress / 100})` }" />
      <input
        class="progress-input"
        type="range"
        min="0"
        :max="Math.max(1, state.duration)"
        step="500"
        :value="displayTime"
        :disabled="!state.hasTrack || state.duration <= 0 || locked"
        aria-label="播放进度"
        @input="onProgressInput"
        @change="onProgressCommit"
      />
    </div>

    <div class="cover-wrap" :class="{ pressable: showOpenMain && state.hasTrack }" @click="showOpenMain && openMain()">
      <img v-if="cover && !coverFailed" class="cover" :src="cover" alt="" draggable="false" @error="coverFailed = true" />
      <div v-else class="cover fallback"><AppIcon name="headphone" :size="26" /></div>
    </div>

    <section class="details">
      <div class="track-title" :title="state.title">{{ state.title || '暂无播放' }}</div>
      <div v-if="showLyric && state.lyricLine" class="lyric-line" :title="state.lyricLine">{{ state.lyricLine }}</div>
      <div v-else class="track-artist" :title="state.artist">{{ state.artist || '—' }}</div>
      <div class="time">{{ formatTime(displayTime) }} / {{ formatTime(state.duration) }}</div>
    </section>

    <nav class="controls" aria-label="播放控制">
      <div class="control-row secondary">
        <button
          v-if="showFavorite"
          class="control favorite pressable"
          :class="{ liked: state.liked }"
          :title="state.liked ? '取消收藏' : '收藏'"
          :aria-label="state.liked ? '取消收藏' : '收藏'"
          :disabled="!state.item || locked"
          @click.stop="toggleFavorite"
        >
          <AppIcon :name="state.liked ? 'heart-filled' : 'heart'" :size="14" />
        </button>
        <button
          v-if="showPlayMode"
          class="control pressable"
          :title="modeMeta.label"
          :aria-label="modeMeta.label"
          :disabled="locked"
          @click.stop="cyclePlayMode"
        >
          <AppIcon :name="modeMeta.icon" :size="14" />
        </button>
        <div v-if="showVolume" class="vol-wrap" @pointerenter="openVol" @pointerleave="closeVol">
          <button
            class="control pressable"
            :class="{ muted: state.muted }"
            :title="state.muted ? '取消静音' : '静音'"
            :aria-label="state.muted ? '取消静音' : '静音'"
            :aria-pressed="state.muted"
            :disabled="locked"
            @click.stop="toggleMute"
          >
            <AppIcon :name="volumeIcon" :size="14" />
          </button>
        </div>
        <button
          v-if="showOpenMain"
          class="control pressable"
          title="回到主窗口"
          aria-label="回到主窗口"
          :disabled="locked"
          @click.stop="openMain"
        >
          <AppIcon name="maximize" :size="13" />
        </button>
      </div>
      <div class="control-row primary-row">
        <button class="control pressable" title="上一首" aria-label="上一首" :disabled="locked" @click.stop="sendCommand('prev')">
          <AppIcon name="skip-back" :size="15" />
        </button>
        <button
          class="control primary pressable"
          :title="state.playing ? '暂停' : '播放'"
          :aria-label="state.playing ? '暂停' : '播放'"
          :disabled="locked"
          @click.stop="sendCommand('playpause')"
        >
          <AppIcon :name="state.playing ? 'pause' : 'play'" :size="16" />
        </button>
        <button class="control pressable" title="下一首" aria-label="下一首" :disabled="locked" @click.stop="sendCommand('next')">
          <AppIcon name="skip-forward" :size="15" />
        </button>
      </div>
    </nav>

    <div
      v-if="showVolume && volOpen && !locked"
      class="vol-pop"
      @pointerenter="openVol"
      @pointerleave="closeVol"
      @pointerdown.stop
      @click.stop
    >
      <AppIcon :name="volumeIcon" :size="13" />
      <input
        class="volume-input"
        type="range"
        min="0"
        max="1"
        step="0.01"
        :value="volumeValue"
        aria-label="音量"
        @input="onVolumeInput"
        @change="onVolumeCommit"
      />
    </div>
  </main>
</template>

<style scoped>
:global(*) {
  box-sizing: border-box;
}

:global(html),
:global(body) {
  overflow: hidden;
  background: transparent;
}

.mini-player {
  --floating-aurora-opacity: calc(var(--mp-bg-opacity, 0.72) * 0.82);
  position: relative;
  display: grid;
  grid-template-columns: 56px minmax(0, 1fr) auto;
  align-items: center;
  gap: 10px;
  width: 100%;
  height: 100%;
  padding: 7px 8px;
  overflow: hidden;
  color: #f8f7f1;
  border: 1px solid rgba(255, 255, 255, 0.2);
  border-radius: var(--mp-radius, 17px);
  corner-shape: superellipse(1.2);
  background: rgb(17 23 25 / var(--mp-bg-opacity, 0.72));
  isolation: isolate;
  -webkit-app-region: drag;
  transition:
    opacity var(--anim-dur-fast) var(--anim-ease-smooth),
    border-color var(--anim-dur-fast) var(--anim-ease-smooth);
}

.mini-player::after {
  content: '';
  position: absolute;
  z-index: -1;
  inset: 0;
  pointer-events: none;
  background: linear-gradient(100deg, transparent 17%, rgb(12 16 20 / 66%) 43%, rgb(12 16 20 / 44%) 100%);
}

@media (prefers-reduced-transparency: reduce) {
  .mini-player {
    background: #111719;
  }
}

.mini-player:hover {
  border-color: rgb(238 248 246 / 44%);
}

.mini-player.dimmed {
  opacity: 0.38;
}

.mini-player.dimmed:hover {
  opacity: 0.94;
}

.mini-player.pause-faded {
  opacity: 0.04;
}

.mini-player.pause-faded:not(.locked):hover {
  opacity: 1;
}

.mini-player.locked {
  border-style: dashed;
  border-color: rgb(238 248 246 / 30%);
}

.progress {
  position: absolute;
  z-index: 3;
  left: 0;
  right: 0;
  bottom: 0;
  height: 3px;
  background: rgba(255, 255, 255, 0.14);
  transition: height var(--anim-dur-fast) var(--anim-ease-smooth);
  opacity: 1;
}

.progress.hidden {
  display: none;
}

.progress:hover {
  height: 5px;
}

.progress.disabled {
  opacity: 0.55;
}

.progress-fill {
  position: absolute;
  inset: 0;
  transform-origin: left center;
  background: linear-gradient(
    90deg,
    var(--floating-aurora-primary, #457369),
    var(--floating-aurora-glow, #81c4ab)
  );
  pointer-events: none;
}

.progress-input {
  position: absolute;
  inset: -5px 0 0;
  width: 100%;
  height: 14px;
  margin: 0;
  opacity: 0;
  cursor: pointer;
  -webkit-app-region: no-drag;
}

.progress-input:disabled {
  cursor: default;
}

.cover-wrap {
  width: 56px;
  height: 56px;
  overflow: hidden;
  border-radius: 10px;
  background: rgba(255, 255, 255, 0.12);
  -webkit-app-region: no-drag;
}

.cover-wrap.pressable {
  cursor: pointer;
}

.cover,
.fallback {
  display: block;
  width: 100%;
  height: 100%;
}

.cover {
  object-fit: cover;
}

.fallback {
  display: grid;
  place-items: center;
  color: rgba(248, 247, 241, 0.7);
}

.details {
  min-width: 0;
}

.track-title,
.track-artist,
.lyric-line {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.track-title {
  color: #fffdf6;
  font-size: 14px;
  font-weight: 650;
  line-height: 19px;
}

.track-artist {
  margin-top: 1px;
  color: rgba(248, 247, 241, 0.78);
  font-size: 12px;
  line-height: 17px;
}

.lyric-line {
  margin-top: 1px;
  color: var(--floating-aurora-glow, #81c4ab);
  font-size: 11px;
  line-height: 16px;
}

.time {
  color: rgba(248, 247, 241, 0.72);
  font-size: 11px;
  line-height: 16px;
  font-variant-numeric: tabular-nums;
}

.controls {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 1px;
  align-self: center;
}

.control-row {
  display: flex;
  align-items: center;
  gap: 1px;
}

.control-row.secondary .control {
  width: 24px;
  height: 20px;
  border-radius: 6px;
}

.control {
  display: grid;
  place-items: center;
  width: 27px;
  height: 24px;
  padding: 0;
  color: rgba(248, 247, 241, 0.82);
  border: 0;
  border-radius: 7px;
  background: transparent;
  cursor: pointer;
  -webkit-app-region: no-drag;
}

.control:hover {
  color: #fffdf6;
  background: rgba(255, 255, 255, 0.12);
}

.control.favorite.liked {
  color: #e85c5c;
}

.control.muted {
  color: #f0b25c;
}

.control:disabled {
  opacity: 0.35;
  cursor: default;
}

.control.primary {
  color: #fffdf6;
  background: rgba(255, 255, 255, 0.12);
}

.control.primary:hover {
  background: rgba(255, 255, 255, 0.22);
}

.control:focus-visible {
  outline: 2px solid #fffdf6;
  outline-offset: -2px;
}

.vol-wrap {
  position: relative;
  display: flex;
  align-items: center;
  -webkit-app-region: no-drag;
}

.vol-pop {
  position: absolute;
  z-index: 6;
  left: 8px;
  right: 8px;
  bottom: 5px;
  display: flex;
  align-items: center;
  gap: 8px;
  height: 26px;
  padding: 0 10px;
  color: rgba(248, 247, 241, 0.9);
  border: 1px solid rgba(255, 255, 255, 0.22);
  border-radius: 9px;
  background: rgba(17, 23, 25, 0.94);
  box-shadow: 0 4px 14px rgba(0, 0, 0, 0.35);
  -webkit-app-region: no-drag;
}

.volume-input {
  flex: 1;
  min-width: 0;
  height: 14px;
  margin: 0;
  accent-color: var(--floating-aurora-glow, #81c4ab);
  cursor: pointer;
}

</style>
