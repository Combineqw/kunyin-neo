<!--
  独立桌面歌词窗口视图：消费主窗口推送的歌词快照，管理逐字歌词展示与窗口级外观控件。
  音频播放、歌词获取和跨窗口状态同步均不在此组件内处理。
-->
<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, shallowRef, watch } from 'vue'
import { useLyricPlayer } from '../composables/useLyricPlayer'
import { initLyricRulesSync, lyricRulesVersion } from '../composables/lyricRules'
import AppIcon from '../components/AppIcon.vue'
import AuroraCurrents from '../components/AuroraCurrents.vue'
import type { AppSettings, DesktopLyricState } from '@common'
import { coverUrl } from '../utils/cover'
import '../assets/desktop-lyric-surface.css'

// 保留主窗口同款逐字歌词引擎，只把 LX Music 的桌面歌词外观与窗口选项接进来。
const host = ref<HTMLElement>()
const lyric = useLyricPlayer()
const appSettings = shallowRef<AppSettings | null>(null)
const hasLyric = ref(false)
const title = ref('')
const playing = ref(false)
const spectrum = ref<number[]>([])
const cover = ref('')
const coverColors = shallowRef<DesktopLyricState['coverColors']>()
const windowVisible = ref(true)
const currentTime = ref(0)
const duration = ref(0)
const liked = ref(false)
const item = ref<DesktopLyricState['item']>(null)
const playMode = ref<DesktopLyricState['playMode']>('listLoop')
const volume = ref(1)
const muted = ref(false)
const volOpen = ref(false)
const playModeMeta: Record<string, { icon: string; label: string }> = {
  order: { icon: 'sort', label: '顺序播放' },
  listLoop: { icon: 'repeat', label: '列表循环' },
  singleLoop: { icon: 'repeat-one', label: '单曲循环' },
  random: { icon: 'shuffle', label: '随机播放' },
  heartbeat: { icon: 'heartbeat', label: '心动模式' }
}
const modeMeta = computed(() => playModeMeta[playMode.value ?? 'listLoop'] ?? playModeMeta.listLoop)
const volumeIcon = computed(() =>
  muted.value || volume.value <= 0.001 ? 'volume-mute' : volume.value < 0.5 ? 'volume-low' : 'volume'
)

let lastLyricKey: string | undefined
let lastLyricState: DesktopLyricState | null = null
let lyricRulesUnsub: (() => void) | null = null
let lastTime = 0
let lastStateAt = 0

const lyricSettings = computed(() => appSettings.value?.lyrics)
const combined = computed(() => lyricSettings.value?.desktopMode === 'combined')
const previewOpacity = ref<number | null>(null)
const previewTextOpacity = ref<number | null>(null)
const locked = computed(() => lyricSettings.value?.desktopLocked ?? false)
const canResize = typeof window.api.desktopLyric.resize === 'function'
const resizing = ref(false)
let resizePointer: { id: number; x: number; y: number; dx: number; dy: number } | null = null
let resizeFrame = 0
const pauseHidden = computed(
  () => !!lyricSettings.value?.desktopPauseHide && !playing.value && !!title.value
)

const rootClasses = computed(() => {
  const s = lyricSettings.value
  return {
    locked: locked.value,
    resizing: resizing.value,
    combined: combined.value,
    'top-anchor': s?.desktopScrollAlign === 'top',
    'motion-off': appSettings.value?.behavior.showAnimation === false,
    'pause-hidden': pauseHidden.value,
    'hover-hide': !!s?.desktopHoverHide,
    'direction-vertical': s?.desktopDirection === 'vertical',
    ellipsis: !!s?.desktopEllipsis,
    'gradient-bar': !!s?.desktopGradientBar,
    'text-shadow': !!s?.desktopShadowEnabled,
    'bold-syllable': !!s?.desktopBoldSyllable,
    'bold-line': !!s?.desktopBoldLine,
    'bold-extended': !!s?.desktopBoldExtended
  }
})

const backgroundOpacity = computed(() => {
  const s = lyricSettings.value
  const savedOpacity = combined.value ? (s?.desktopCombinedBgOpacity ?? 0.72) : (s?.desktopBgOpacity ?? 0.28)
  return Math.max(0, Math.min(1, previewOpacity.value === null ? savedOpacity : previewOpacity.value / 100))
})
const auroraMode = computed(() =>
  backgroundOpacity.value > 0 ? (lyricSettings.value?.desktopAurora ?? 'flow') : 'off'
)
const auroraMotion = computed(() =>
  appSettings.value?.behavior.showAnimation !== false && appSettings.value?.behavior.themeFps !== 0
)

const rootStyle = computed<Record<string, string>>(() => {
  const s = lyricSettings.value
  const bgOpacity = backgroundOpacity.value
  const shadowOpacity = Math.max(0, Math.min(1, s?.desktopShadowOpacity ?? 0.72))
  const gradientWidth = Math.max(0, Math.min(100, s?.desktopGradientWidth ?? 72))
  const gradientOpacity = Math.max(0, Math.min(1, s?.desktopGradientOpacity ?? 0.52))
  return {
    '--dl-background-opacity': String(bgOpacity),
    '--dl-focus-x': s?.desktopAlign === 'right' ? '78%' : s?.desktopAlign === 'left' ? '22%' : '50%',
    '--floating-aurora-primary': coverColors.value?.primary ?? '#477c8d',
    '--floating-aurora-glow': coverColors.value?.glow ?? '#83ceb4',
    '--dl-corner-radius': `${s?.desktopCornerRadius ?? 22}px`,
    '--dl-solid-background-opacity': bgOpacity === 0 ? '0' : '1',
    '--dl-text-opacity': String(Math.max(0.06, Math.min(1, (previewTextOpacity.value ?? s?.desktopOpacity ?? 100) / 100))),
    '--dl-font-weight': String(Math.max(100, Math.min(900, s?.desktopFontWeight ?? 600))),
    '--dl-stroke-color': s?.desktopStrokeColor || '#151515',
    '--dl-stroke-width': `${Math.max(0, Math.min(4, s?.desktopStrokeWidth ?? 0))}px`,
    '--dl-shadow-x': `${Math.max(-12, Math.min(12, s?.desktopShadowX ?? 0))}px`,
    '--dl-shadow-y': `${Math.max(-12, Math.min(12, s?.desktopShadowY ?? 2))}px`,
    '--dl-shadow-blur': `${Math.max(0, Math.min(24, s?.desktopShadowBlur ?? 6))}px`,
    '--dl-shadow-opacity': String(shadowOpacity),
    '--dl-gradient-edge': `${(100 - gradientWidth) / 2}%`,
    '--dl-gradient-opacity': String(gradientOpacity)
  }
})

function applyAppearance(settings: AppSettings): void {
  const previous = appSettings.value
  const old = previous?.lyrics
  appSettings.value = settings
  const s = settings.lyrics
  if (
    old?.desktopDirection !== s.desktopDirection ||
    old.desktopEllipsis !== s.desktopEllipsis ||
    old.desktopFontWeight !== s.desktopFontWeight ||
    old.desktopBoldSyllable !== s.desktopBoldSyllable ||
    old.desktopBoldLine !== s.desktopBoldLine ||
    old.desktopBoldExtended !== s.desktopBoldExtended ||
    old.desktopMode !== s.desktopMode
  ) void nextTick(lyric.relayout)
  if (
    old &&
    old.desktopColorNormal === s.desktopColorNormal &&
    old.desktopColorActive === s.desktopColorActive &&
    (old.desktopFont || old.font) === (s.desktopFont || s.font) &&
    old.desktopFontSize === s.desktopFontSize &&
    old.desktopLineGap === s.desktopLineGap &&
    old.desktopAlign === s.desktopAlign &&
    old.desktopScrollAlign === s.desktopScrollAlign &&
    old.desktopDelayScroll === s.desktopDelayScroll &&
    old.desktopZoomActive === s.desktopZoomActive &&
    old.showTranslation === s.showTranslation &&
    old.showRomanization === s.showRomanization &&
    previous?.behavior.showAnimation === settings.behavior.showAnimation &&
    old.desktopMode === s.desktopMode
  ) return
  lyric.setColors(s.desktopColorNormal || '#F5F5F2', s.desktopColorActive || '#E8C083')
  lyric.setFontFamily(s.desktopFont || s.font)
  lyric.setPresentation({
    fontSize: s.desktopFontSize,
    gap: s.desktopLineGap,
    align: s.desktopAlign,
    scrollAlign: s.desktopScrollAlign,
    delayScroll: s.desktopDelayScroll,
    zoomActive: s.desktopZoomActive,
    motion: settings.behavior.showAnimation
  })
  lyric.setAnnotationVisible({
    translation: s.showTranslation,
    romanization: s.showRomanization
  })
}

async function apply(state: DesktopLyricState): Promise<void> {
  if (!windowVisible.value || state.windowVisible === false) return
  const receivedAt = performance.now()
  title.value = state.title
  playing.value = state.playing
  coverColors.value = state.coverColors
  currentTime.value = state.currentTime
  spectrum.value = state.spectrum ?? []
  cover.value = state.cover ?? ''
  duration.value = state.duration ?? 0
  liked.value = state.liked ?? false
  playMode.value = state.playMode ?? 'listLoop'
  volume.value = typeof state.volume === 'number' ? state.volume : 1
  muted.value = state.muted === true
  item.value = state.item ?? null
  lastLyricState = state
  const key = `${state.ttml ?? ''}\0${state.lyric}\0${state.translate}\0${state.roman}\0${state.musicName ?? ''}\0${state.musicSinger?.join('/') ?? ''}`
  if (key !== lastLyricKey) {
    lastLyricKey = key
    if (state.hasLyric && (state.lyric || state.ttml?.trim())) {
      hasLyric.value = true
      await nextTick()
      if (lastLyricKey !== key) return
      hasLyric.value = await lyric.loadLyric(
        state.lyric,
        state.translate,
        state.roman,
        { name: state.musicName, singer: state.musicSinger },
        state.ttml
      )
    } else {
      lyric.clear()
      hasLyric.value = false
    }
  }
  if (hasLyric.value) {
    if (state.playing) {
      // 以「歌词引擎是否在播」为准而非宿主上次推送的 playing：切歌后引擎 updateLyric
      // 内部会回到暂停，必须重新 play；宿主 playing 在歌词异步拉取期间已被推成 true，
      // 若再依赖它会被中间态卡住导致首次播放永不启动（歌词停在第一行不推进）。
      const mediaDelta = state.currentTime - lastTime
      const clockDelta = lastStateAt ? receivedAt - lastStateAt : mediaDelta
      if (!lyric.playing.value || Math.abs(mediaDelta - clockDelta) > 100) {
        lyric.play(state.currentTime)
      }
    } else {
      lyric.seekMs(state.currentTime)
    }
  }
  lastTime = state.currentTime
  lastStateAt = receivedAt
}

function applyVisibility(visible: boolean): void {
  windowVisible.value = visible
  if (visible) return
  lyric.clear()
  hasLyric.value = false
  lastLyricKey = undefined
  lastStateAt = 0
}

let stateUnsub: (() => void) | null = null
let settingsUnsub: (() => void) | null = null
let previewUnsub: (() => void) | null = null
let visibilityUnsub: (() => void) | undefined

// 净化规则更新后按新规则重解析当前歌词（对齐上游 desktop-lyrics 的 lyricRulesVersion 监听）
watch(lyricRulesVersion, () => {
  if (!lastLyricState) return
  lastLyricKey = ''
  void apply(lastLyricState)
})

onMounted(async () => {
  host.value?.appendChild(lyric.element.value)
  lyricRulesUnsub = initLyricRulesSync()
  stateUnsub = window.api.desktopLyric.onState(apply)
  visibilityUnsub = window.api.desktopLyric.onVisibility?.(applyVisibility)
  previewUnsub = window.api.desktopLyric.onPreviewOpacity((value, target) => {
    if (target === 'text') previewTextOpacity.value = value
    else previewOpacity.value = value
  })
  settingsUnsub = window.api.settings.onChange(applyAppearance)
  const initial = await window.api.settings.get()
  if (!appSettings.value) applyAppearance(initial)
})

onUnmounted(() => {
  finishResize()
  lyricRulesUnsub?.()
  lyricRulesUnsub = null
  stateUnsub?.()
  settingsUnsub?.()
  previewUnsub?.()
  visibilityUnsub?.()
})

function startResize(event: PointerEvent): void {
  if (event.button !== 0 || !event.isPrimary || locked.value || resizePointer) return
  event.preventDefault()
  const grip = event.currentTarget as HTMLElement
  grip.setPointerCapture(event.pointerId)
  resizePointer = { id: event.pointerId, x: event.screenX, y: event.screenY, dx: 0, dy: 0 }
  resizing.value = true
  window.api.desktopLyric.resize?.('start', 0, 0)
}

function moveResize(event: PointerEvent): void {
  const pointer = resizePointer
  if (pointer?.id !== event.pointerId) return
  pointer.dx = event.screenX - pointer.x
  pointer.dy = event.screenY - pointer.y
  if (resizeFrame) return
  resizeFrame = requestAnimationFrame(() => {
    resizeFrame = 0
    window.api.desktopLyric.resize?.('move', pointer.dx, pointer.dy)
  })
}

function finishResize(event?: PointerEvent): void {
  const pointer = resizePointer
  if (!pointer || (event && pointer.id !== event.pointerId)) return
  cancelAnimationFrame(resizeFrame)
  resizeFrame = 0
  resizePointer = null
  resizing.value = false
  const completed = event?.type === 'pointerup'
  window.api.desktopLyric.resize?.(
    'end',
    completed ? event.screenX - pointer.x : pointer.dx,
    completed ? event.screenY - pointer.y : pointer.dy
  )
}

function updateLyrics(patch: Partial<AppSettings['lyrics']>): void {
  void window.api.settings.set({ lyrics: patch })
}

function lock(): void {
  window.api.desktopLyric.setLock(true)
}

function close(): void {
  void window.api.desktopLyric.toggle(false)
}

function changeFontSize(step: number): void {
  const value = lyricSettings.value?.desktopFontSize ?? 28
  updateLyrics({ desktopFontSize: Math.max(10, Math.min(80, value + step)) })
}

function changeOpacity(step: number): void {
  const value = lyricSettings.value?.desktopOpacity ?? 100
  updateLyrics({ desktopOpacity: Math.max(6, Math.min(100, value + step)) })
}

function toggleZoom(): void {
  updateLyrics({ desktopZoomActive: !lyricSettings.value?.desktopZoomActive })
}

function toggleAlwaysOnTop(): void {
  updateLyrics({ desktopAlwaysOnTop: !lyricSettings.value?.desktopAlwaysOnTop })
}

function command(
  command: 'playpause' | 'prev' | 'next' | 'favorite' | 'playmode' | 'volume' | 'togglemute',
  payload?: number
): void {
  // 无负载的三键/收藏/模式命令保持原调用形态；带数值负载（音量）才传第二个参数。
  if (payload === undefined) window.api.desktopLyric.command(command)
  else window.api.desktopLyric.command(command, payload)
}

function onVolumeInput(event: Event): void {
  const value = Math.max(0, Math.min(1, Number((event.target as HTMLInputElement).value)))
  if (!Number.isFinite(value)) return
  volume.value = value
}

function onVolumeCommit(event: Event): void {
  const value = Math.max(0, Math.min(1, Number((event.target as HTMLInputElement).value)))
  if (!Number.isFinite(value)) return
  volume.value = value
  command('volume', value)
}

async function toggleFavorite(): Promise<void> {
  if (!item.value) return
  // ref 里的曲目是响应式 Proxy，先转普通对象再经 contextBridge 调收藏 IPC。
  liked.value = await window.api.library.toggleFavorite(JSON.parse(JSON.stringify(item.value)))
}

function formatTime(value: number): string {
  const seconds = Math.max(0, Math.floor(value / 1000))
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
}
</script>

<template>
  <div
    class="dl-root desktop-lyric-surface"
    :class="rootClasses"
    :style="rootStyle"
    :data-aurora="auroraMode"
  >
    <AuroraCurrents
      v-if="auroraMode !== 'off'"
      floating
      :static-scene="auroraMode === 'static' || !auroraMotion"
      :paused="!playing || !windowVisible"
      :appearance="appSettings?.appearance"
      :fps="appSettings?.behavior.themeFps"
    />
    <div v-if="!locked" class="dl-toolbar">
      <div class="dl-drag">
        <span class="dl-caption">{{ title || '坤音neo · 桌面歌词' }}</span>
      </div>
      <div class="dl-actions">
        <button class="dl-btn text-btn pressable" title="增大字号" @click="changeFontSize(1)">A⁺</button>
        <button class="dl-btn text-btn pressable" title="减小字号" @click="changeFontSize(-1)">A⁻</button>
        <button class="dl-btn text-btn pressable" title="提高歌词不透明度" @click="changeOpacity(10)">
          ◐⁺
        </button>
        <button class="dl-btn text-btn pressable" title="降低歌词不透明度" @click="changeOpacity(-10)">
          ◐⁻
        </button>
        <button
          class="dl-btn text-btn wide pressable"
          :class="{ active: lyricSettings?.desktopZoomActive }"
          title="切换当前行放大"
          @click="toggleZoom"
        >
          当前行
        </button>
        <button
          class="dl-btn text-btn wide pressable"
          :class="{ active: lyricSettings?.desktopAlwaysOnTop }"
          title="切换窗口置顶"
          @click="toggleAlwaysOnTop"
        >
          置顶
        </button>
        <button class="dl-btn pressable" title="锁定并允许点击穿透" @click="lock">
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <rect x="5" y="10" width="14" height="10" rx="2" />
            <path d="M8 10V7a4 4 0 0 1 8 0v3" />
          </svg>
        </button>
        <button class="dl-btn pressable" title="关闭桌面歌词" @click="close">
          <AppIcon name="close" :size="15" />
        </button>
      </div>
    </div>

    <div v-if="combined" class="dl-track">
      <div class="dl-cover-wrap">
        <img v-if="cover" class="dl-cover" :src="coverUrl(cover)" alt="" draggable="false" />
        <AppIcon v-else name="headphone" :size="22" />
      </div>
      <div class="dl-track-meta">
        <strong class="dl-track-title" :title="title">{{ title || '暂无播放' }}</strong>
        <span class="dl-track-artist">{{ lyricSettings?.desktopMode === 'combined' ? (item?.artist || '等待播放') : '' }}</span>
        <span class="dl-track-time">{{ formatTime(currentTime) }} / {{ formatTime(duration) }}</span>
      </div>
      <div class="dl-track-actions">
        <button class="dl-btn pressable" :title="modeMeta.label" :aria-label="modeMeta.label" @click="command('playmode')">
          <AppIcon :name="modeMeta.icon" :size="15" />
        </button>
        <div class="dl-vol-wrap" @pointerenter="volOpen = true" @pointerleave="volOpen = false">
          <button
            class="dl-btn pressable"
            :class="{ muted }"
            :title="muted ? '取消静音' : '静音'"
            :aria-label="muted ? '取消静音' : '静音'"
            :aria-pressed="muted"
            @click="command('togglemute')"
          >
            <AppIcon :name="volumeIcon" :size="15" />
          </button>
          <div v-if="volOpen" class="dl-vol-pop">
            <input
              class="dl-vol-input"
              type="range"
              min="0"
              max="1"
              step="0.01"
              :value="volume"
              aria-label="音量"
              @input="onVolumeInput"
              @change="onVolumeCommit"
            />
          </div>
        </div>
        <button class="dl-btn pressable" title="收藏" aria-label="收藏" :disabled="!item" @click="toggleFavorite">
          <AppIcon :name="liked ? 'heart-filled' : 'heart'" :size="15" />
        </button>
        <button class="dl-btn pressable" title="上一首" aria-label="上一首" @click="command('prev')"><AppIcon name="skip-back" :size="15" /></button>
        <button class="dl-btn pressable" :title="playing ? '暂停' : '播放'" :aria-label="playing ? '暂停' : '播放'" @click="command('playpause')"><AppIcon :name="playing ? 'pause' : 'play'" :size="17" /></button>
        <button class="dl-btn pressable" title="下一首" aria-label="下一首" @click="command('next')"><AppIcon name="skip-forward" :size="15" /></button>
      </div>
    </div>
    <div ref="host" class="dl-lyric" :class="{ hidden: !hasLyric }" />
    <div v-if="!hasLyric" class="dl-placeholder">
      <span>{{ title || '坤音neo · 桌面歌词' }}</span>
      <small>等待播放</small>
    </div>

    <div
      v-if="lyricSettings?.desktopAudioVisualization"
      class="dl-visualizer"
      :class="{ paused: !playing }"
      aria-hidden="true"
    >
      <i
        v-for="i in 20"
        :key="i"
        :style="{ '--bar-level': String(Math.max(0, Math.min(1, spectrum[i - 1] ?? 0))) }"
      />
    </div>
    <div
      v-if="canResize && !locked"
      class="dl-resize"
      title="调整桌面歌词窗口大小"
      aria-hidden="true"
      @pointerdown="startResize"
      @pointermove="moveResize"
      @pointerup="finishResize"
      @pointercancel="finishResize"
      @lostpointercapture="finishResize"
    />
  </div>
</template>

<style scoped>
.dl-root {
  --dl-lyric-top: 0px;
  --dl-scroll-anchor: 0.5;
  --dl-focus-y: calc(var(--dl-lyric-top) + (100% - var(--dl-lyric-top)) * var(--dl-scroll-anchor));
  position: relative;
  width: 100%;
  height: 100%;
  color: #fff;
  overflow: hidden;
  opacity: 1;
  transition: opacity 0.28s ease;
}
.dl-root.top-anchor {
  --dl-scroll-anchor: 0.24;
}
.dl-root.combined {
  --dl-track-top: clamp(26px, calc(50vh - 30px), 34px);
  --dl-track-size: clamp(36px, calc(100vh - 100px), 52px);
  --dl-lyric-top: calc(var(--dl-track-top) + var(--dl-track-size) + 6px);
}
.dl-root.pause-hidden {
  opacity: 0.04;
}
.dl-root.pause-hidden:not(.locked):not(.hover-hide):hover {
  opacity: 1;
}
.dl-root.hover-hide:hover {
  opacity: 0.06;
}
.dl-root:not(.locked):is(.resizing, :has(.dl-resize:hover)) {
  opacity: 1;
}
.dl-resize {
  position: absolute;
  z-index: 11;
  inset: auto 5px 5px auto;
  width: 26px;
  height: 26px;
  cursor: nwse-resize;
  touch-action: none;
  -webkit-app-region: no-drag;
}
.dl-resize::after {
  content: '';
  position: absolute;
  inset: auto 7px 7px auto;
  width: 10px;
  height: 10px;
  border: solid rgb(255 255 255 / 70%);
  border-width: 0 2px 2px 0;
  border-end-end-radius: 3px;
  opacity: 0;
  pointer-events: none;
}
.dl-root:hover .dl-resize::after,
.dl-root.resizing .dl-resize::after {
  opacity: 1;
}

.dl-toolbar {
  position: absolute;
  inset: 0 0 auto;
  z-index: 10;
  height: 36px;
  display: flex;
  align-items: center;
  color: rgba(255, 255, 255, 0.9);
  background: linear-gradient(180deg, rgba(0, 0, 0, 0.76), rgba(0, 0, 0, 0.52));
  opacity: 0;
  transform: translateY(-4px);
  transition:
    opacity 0.18s ease,
    transform 0.18s ease;
}
.dl-root.combined .dl-toolbar {
  height: var(--dl-track-top);
  background: linear-gradient(
    180deg,
    rgba(0, 0, 0, calc(var(--dl-background-opacity) * 0.38)),
    transparent
  );
}
.dl-root:hover .dl-toolbar {
  opacity: 1;
  transform: none;
}
.dl-drag {
  min-width: 36px;
  height: 100%;
  flex: 1;
  display: flex;
  align-items: center;
  padding-left: 12px;
  -webkit-app-region: drag;
}
.dl-caption {
  max-width: 280px;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
  font-size: 11px;
  opacity: 0.62;
}
.dl-actions {
  flex: none;
  height: 100%;
  display: flex;
  align-items: center;
  padding-right: 6px;
  -webkit-app-region: no-drag;
}
.dl-track {
  position: absolute;
  z-index: 3;
  left: 14px;
  right: 14px;
  top: var(--dl-track-top);
  display: flex;
  align-items: center;
  gap: 10px;
  pointer-events: none;
}
.dl-cover-wrap {
  width: var(--dl-track-size);
  height: var(--dl-track-size);
  flex: 0 0 var(--dl-track-size);
  display: grid;
  place-items: center;
  overflow: hidden;
  color: rgba(255, 255, 255, 0.72);
  border: 1px solid rgba(255, 255, 255, 0.18);
  border-radius: 12px;
  background: rgba(255, 255, 255, 0.08);
}
.dl-cover { width: 100%; height: 100%; object-fit: cover; }
.dl-track-meta { min-width: 0; display: flex; flex-direction: column; gap: 1px; line-height: 1.1; }
.dl-track-title, .dl-track-artist, .dl-track-time { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dl-track-title { max-width: 260px; font-size: 13px; }
.dl-track-artist, .dl-track-time { color: rgba(255, 255, 255, 0.62); font-size: 10px; }
.dl-track-actions { margin-left: auto; display: flex; gap: 2px; pointer-events: auto; }
.dl-track-actions .dl-btn { width: 28px; height: 28px; }
.dl-track-actions .dl-btn:disabled { opacity: 0.35; cursor: default; }
.dl-root:not(.combined) .dl-track { display: none; }
.dl-btn {
  width: 30px;
  height: 28px;
  display: grid;
  place-items: center;
  border: 0;
  border-radius: 6px;
  color: rgba(255, 255, 255, 0.82);
  background: transparent;
  cursor: pointer;
  transition: opacity var(--anim-dur-fast) var(--anim-ease-smooth);
}
.dl-btn:hover,
.dl-btn.active {
  color: #fff;
  background: rgba(255, 255, 255, 0.14);
}
.dl-btn.active {
  color: var(--color-primary, #4daf7c);
}
.dl-btn svg {
  width: 15px;
  height: 15px;
  fill: none;
  stroke: currentColor;
  stroke-width: 1.8;
  stroke-linecap: round;
  stroke-linejoin: round;
}
.text-btn {
  width: 32px;
  font-size: 11px;
  font-weight: 650;
  letter-spacing: -0.03em;
}
.text-btn.wide {
  width: 44px;
  font-size: 10px;
  font-weight: 550;
}

.dl-lyric {
  position: absolute;
  z-index: 1;
  inset: var(--dl-lyric-top) 0 0;
  min-width: 0;
  min-height: 0;
  overflow: clip;
  opacity: var(--dl-text-opacity, 1);
  transition: opacity 0.2s ease;
}
.dl-lyric :deep([data-role='line-normal-text']),
.dl-lyric :deep([data-role='line-normal-annotation']),
.dl-lyric :deep([data-role='line-normal-text-word-roman']) {
  font-weight: var(--dl-font-weight, 600) !important;
  -webkit-text-stroke: var(--dl-stroke-width, 0) var(--dl-stroke-color, #151515);
  paint-order: stroke fill;
}
.dl-root.text-shadow .dl-lyric :deep(
  [data-role='line'][active] :is([data-role='line-normal-text'], [data-role='line-normal-annotation'])
),
.dl-root.text-shadow .dl-placeholder {
  text-shadow: var(--dl-text-shadow);
}
.dl-lyric :deep([data-role='line']:not([active]) [data-role='line-normal-text']),
.dl-lyric :deep([data-role='line-normal-annotation']),
.dl-lyric :deep([data-role='line-normal-text-word-roman']) {
  -webkit-text-stroke-width: calc(var(--dl-stroke-width, 0) * 0.4);
}
.dl-root.text-shadow .dl-lyric :deep([data-role='line'][active] [data-role='line-normal-text']:first-child) {
  text-shadow: var(--dl-focus-shadow);
}
.dl-lyric.hidden {
  visibility: hidden;
  pointer-events: none;
}
.dl-lyric :deep([data-role='line-normal']) {
  row-gap: clamp(3px, 0.18em, 8px);
  max-width: 100%;
}
.dl-lyric :deep([data-role='line-normal-text-word-roman']) {
  white-space: nowrap;
  pointer-events: none;
  font-weight: var(--dl-font-weight, 600) !important;
}
.dl-lyric :deep([data-role='line-normal-annotation-translation']),
.dl-lyric :deep([data-role='line-normal-annotation-romanization']) {
  display: block !important;
  position: relative !important;
  line-height: 1.35;
  margin: 0;
  font-weight: var(--dl-font-weight, 600) !important;
}
.bold-syllable
  .dl-lyric
  :deep([data-role='line-normal-text']:has([data-role='line-normal-text-word'])) {
  font-weight: max(700, var(--dl-font-weight, 600)) !important;
}
.bold-line
  .dl-lyric
  :deep([data-role='line-normal-text']:not(:has([data-role='line-normal-text-word']))) {
  font-weight: max(700, var(--dl-font-weight, 600)) !important;
}
.bold-extended .dl-lyric :deep([data-role='line-normal-annotation']),
.bold-extended .dl-lyric :deep([data-role='line-normal-text-word-roman']) {
  font-weight: max(650, var(--dl-font-weight, 600)) !important;
}
.ellipsis .dl-lyric :deep([data-role='line-normal-text']),
.ellipsis .dl-lyric :deep([data-role='line-normal-annotation']) {
  display: block !important;
  max-width: calc(100vw - 44px);
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}
.direction-vertical .dl-lyric :deep([data-role='line-normal']) {
  max-height: calc(100vh - var(--dl-lyric-top) - 12px);
  writing-mode: vertical-rl;
  text-orientation: mixed;
}

.dl-placeholder {
  position: absolute;
  z-index: 1;
  inset: var(--dl-lyric-top) 0 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 5px;
  color: rgba(255, 255, 255, 0.72);
}
.dl-placeholder span {
  font-size: 17px;
  font-weight: 650;
}
.dl-placeholder small {
  font-size: 9px;
  letter-spacing: 0.22em;
  opacity: 0.45;
}

.dl-visualizer {
  position: absolute;
  z-index: 2;
  left: 50%;
  bottom: 9px;
  width: min(52%, 310px);
  height: 18px;
  display: flex;
  align-items: end;
  justify-content: center;
  gap: 3px;
  transform: translateX(-50%);
  opacity: 0.3;
  pointer-events: none;
}
.dl-visualizer i {
  width: 3px;
  height: calc(2px + var(--bar-level, 0) * 16px);
  border-radius: 999px;
  background: currentColor;
  opacity: calc(0.28 + var(--bar-level, 0) * 0.72);
  transition: opacity var(--anim-dur-fast) linear;
}
.dl-visualizer.paused i {
  height: 2px;
  opacity: 0.24;
}

@media (prefers-reduced-motion: reduce) {
  .dl-root,
  .dl-toolbar,
  .dl-btn,
  .dl-lyric,
  .dl-lyric :deep([data-role='line']) {
    transition: none;
  }
  .dl-visualizer i {
    transition: none;
  }
}
.dl-root.motion-off,
.dl-root.motion-off :is(.dl-toolbar, .dl-btn, .dl-lyric, .dl-visualizer i),
.dl-root.motion-off .dl-lyric :deep([data-role='line']) {
  transition: none;
}

.dl-vol-wrap {
  position: relative;
  display: flex;
  align-items: center;
  pointer-events: auto;
}
.dl-btn.muted {
  color: #f0b25c;
}
.dl-vol-pop {
  position: absolute;
  top: 100%;
  left: 50%;
  transform: translateX(-50%);
  display: flex;
  align-items: center;
  padding: 5px 8px;
  border-radius: 9px;
  border: 1px solid rgba(255, 255, 255, 0.22);
  background: rgba(17, 23, 25, 0.92);
  box-shadow: 0 6px 18px rgba(0, 0, 0, 0.35);
  z-index: 8;
}
.dl-vol-input {
  width: 110px;
  height: 14px;
  margin: 0;
  accent-color: var(--color-primary, #4daf7c);
  cursor: pointer;
}
</style>
