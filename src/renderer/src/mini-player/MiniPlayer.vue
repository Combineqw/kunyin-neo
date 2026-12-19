<!--
  独立迷你播放器窗口视图：渲染主窗口推送的播放快照，并通过 IPC 回投控制命令。
  不持有音频元素、播放队列或曲库缓存，保持与主窗口播放状态的单向同步。
-->
<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, shallowRef } from 'vue'
import type { AppSettings, MiniPlayerState } from '@common'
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
  playing: false
})
const miniPlayerOpacity = ref(72)
const previewOpacity = ref<number | null>(null)
const auroraMode = ref<AppSettings['player']['miniPlayerAurora']>('flow')
const motionEnabled = ref(true)
const themeFps = ref<number | null>(null)
const appearance = shallowRef<AppSettings['appearance']>()
const shown = ref(!document.hidden)
const coverFailed = ref(false)
let stateUnsub: (() => void) | null = null
let settingsUnsub: (() => void) | null = null
let previewUnsub: (() => void) | undefined

const cover = computed(() => coverUrl(state.value.cover))
const miniPlayerStyle = computed<Record<string, string>>(() => {
  const op = Math.max(0.1, Math.min(1, (previewOpacity.value ?? miniPlayerOpacity.value) / 100))
  return {
    '--mp-bg-opacity': String(op),
    '--floating-aurora-primary': state.value.coverColors?.primary ?? '#457369',
    '--floating-aurora-glow': state.value.coverColors?.glow ?? '#81c4ab'
  }
})

function formatTime(value: number): string {
  const seconds = Math.max(0, Math.floor(value / 1000))
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
}

function sendCommand(command: 'playpause' | 'prev' | 'next'): void {
  window.api.miniPlayer.command(command)
}

async function toggleFavorite(): Promise<void> {
  const item = state.value.item
  if (!item) return
  const liked = await window.api.library.toggleFavorite(item)
  if (state.value.item?.id === item.id && state.value.item.type === item.type) {
    state.value = { ...state.value, liked }
  }
}

function applySettings(settings: AppSettings): void {
  miniPlayerOpacity.value = settings.player.miniPlayerOpacity
  auroraMode.value = settings.player.miniPlayerAurora ?? 'flow'
  motionEnabled.value = settings.behavior.showAnimation
  themeFps.value = settings.behavior.themeFps
  appearance.value = settings.appearance
}

function syncVisibility(): void {
  shown.value = !document.hidden
}

onMounted(async () => {
  stateUnsub = window.api.miniPlayer.onState((next) => {
    if (next.cover !== state.value.cover) coverFailed.value = false
    state.value = next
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
  const settings = await window.api.settings.get()
  if (!changed) applySettings(settings)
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
    :style="miniPlayerStyle"
  >
    <AuroraCurrents
      v-if="auroraMode !== 'off'"
      floating
      :static-scene="auroraMode === 'static' || !motionEnabled || themeFps === 0"
      :paused="!state.playing || !shown"
      :appearance="appearance"
      :fps="themeFps"
    />
    <div class="cover-wrap">
      <img v-if="cover && !coverFailed" class="cover" :src="cover" alt="" draggable="false" @error="coverFailed = true" />
      <div v-else class="cover fallback"><AppIcon name="headphone" :size="26" /></div>
    </div>

    <section class="details">
      <div class="track-title" :title="state.title">{{ state.title || '暂无播放' }}</div>
      <div class="track-artist" :title="state.artist">{{ state.artist || '—' }}</div>
      <div class="time">{{ formatTime(state.currentTime) }} / {{ formatTime(state.duration) }}</div>
    </section>

    <nav class="controls" aria-label="播放控制">
      <button
        class="control favorite pressable"
        :class="{ liked: state.liked }"
        :title="state.liked ? '取消收藏' : '收藏'"
        :aria-label="state.liked ? '取消收藏' : '收藏'"
        :disabled="!state.item"
        @click.stop="toggleFavorite"
      >
        <AppIcon :name="state.liked ? 'heart-filled' : 'heart'" :size="15" />
      </button>
      <button class="control pressable" title="上一首" aria-label="上一首" @click.stop="sendCommand('prev')">
        <AppIcon name="skip-back" :size="16" />
      </button>
      <button
        class="control primary pressable"
        :title="state.playing ? '暂停' : '播放'"
        :aria-label="state.playing ? '暂停' : '播放'"
        @click.stop="sendCommand('playpause')"
      >
        <AppIcon :name="state.playing ? 'pause' : 'play'" :size="17" />
      </button>
      <button class="control pressable" title="下一首" aria-label="下一首" @click.stop="sendCommand('next')">
        <AppIcon name="skip-forward" :size="16" />
      </button>
    </nav>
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
  border-radius: 17px;
  corner-shape: superellipse(1.2);
  background: rgb(17 23 25 / var(--mp-bg-opacity, 0.72));
  isolation: isolate;
  -webkit-app-region: drag;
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

.cover-wrap {
  width: 56px;
  height: 56px;
  overflow: hidden;
  border-radius: 10px;
  background: rgba(255, 255, 255, 0.12);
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
.track-artist {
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

.time {
  color: rgba(248, 247, 241, 0.72);
  font-size: 11px;
  line-height: 16px;
  font-variant-numeric: tabular-nums;
}

.controls {
  display: flex;
  align-items: center;
  gap: 1px;
  align-self: start;
}

.control {
  display: grid;
  place-items: center;
  width: 27px;
  height: 27px;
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
</style>
