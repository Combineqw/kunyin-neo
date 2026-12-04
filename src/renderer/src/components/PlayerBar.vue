<!--
  主布局底部播放条：消费播放器/曲库 store 的展示状态，触发既有播放、跳转和收藏操作。
  不创建音频元素，真实播放时序全部由 player store 管理。
-->
<script setup lang="ts">
import { computed, ref } from 'vue'
import { storeToRefs } from 'pinia'
import { useRouter } from 'vue-router'
import AppIcon from './AppIcon.vue'
import { usePlayerStore } from '../stores/player'
import { useLibraryStore } from '../stores/library'
import { useSettingsStore } from '../stores/settings'
import { coverUrl } from '../utils/cover'
import { PLAYER_ORIGIN_KEY } from '../router'

const router = useRouter()
const player = usePlayerStore()
const library = useLibraryStore()
const settingsStore = useSettingsStore()
const {
  current,
  playing,
  currentTime,
  duration,
  volume,
  muted,
  playMode,
  error,
  playlistSourceNotice,
  playlistSkippedTrack
} = storeToRefs(player)
const { settings } = storeToRefs(settingsStore)

const liked = computed(() => (current.value ? library.isFavorite(current.value) : false))
function toggleLike(): void {
  if (current.value) void library.toggleFavorite(current.value)
}

/**
 * 拖拽中的进度（null = 未拖拽）。
 * 指针每移动一格都 seek 会同时触发 persistPosition(true) 同步写 localStorage，
 * 长曲目拖一次就是几十次同步 IO + 几十次主进程 seek。拖拽期间只改这个显示值，
 * 松手（change）才真正提交，与 PlayerView.vue 的进度条一致。
 */
const dragTime = ref<number | null>(null)
const displayTime = computed(() => (dragTime.value === null ? currentTime.value : dragTime.value))

const progress = computed(() =>
  duration.value > 0 ? Math.min(100, (displayTime.value / duration.value) * 100) : 0
)

function fmt(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '--:--'
  const s = Math.floor(ms / 1000)
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}
const timeText = computed(() => `${fmt(displayTime.value)} / ${fmt(duration.value)}`)

function openPlayer(): void {
  if (current.value) {
    void router.push({
      name: 'player',
      state: { [PLAYER_ORIGIN_KEY]: router.currentRoute.value.fullPath }
    })
  }
}

const miniPlayerEnabled = computed(
  () => settings.value.lyrics.desktopEnabled && settings.value.lyrics.desktopMode === 'combined'
)
function toggleMiniPlayer(): void {
  void window.api.miniPlayer.toggle(!miniPlayerEnabled.value)
}

/** 拖拽中只记录目标位置，不动播放器。 */
function onProgressInput(event: Event): void {
  if (!current.value || duration.value <= 0) return
  dragTime.value = Number((event.target as HTMLInputElement).value)
}

/** 松手/键盘调整结束时才真正 seek；先清拖拽态，避免 seek 失败卡在悬空值上。 */
function onProgressCommit(): void {
  const target = dragTime.value
  dragTime.value = null
  if (target === null || !current.value || duration.value <= 0) return
  player.seek(target)
}

// 音量弹层
const volOpen = ref(false)
const volIcon = computed(() => (muted.value || volume.value === 0 ? 'volume-mute' : 'volume'))
let volCloseTimer: ReturnType<typeof setTimeout> | null = null
function openVol(): void {
  if (volCloseTimer) {
    clearTimeout(volCloseTimer)
    volCloseTimer = null
  }
  volOpen.value = true
}
function closeVol(): void {
  // 短延迟关闭：按钮→弹层斜向移动时短暂离界不闪关
  if (volCloseTimer) clearTimeout(volCloseTimer)
  volCloseTimer = setTimeout(() => (volOpen.value = false), 200)
}
function onVolInput(e: Event): void {
  player.setVolume(Number((e.target as HTMLInputElement).value))
}

// 播放模式
const PLAY_MODE_META: Record<string, { icon: string; label: string }> = {
  listLoop: { icon: 'repeat', label: '列表循环' },
  singleLoop: { icon: 'repeat-one', label: '单曲循环' },
  random: { icon: 'shuffle', label: '随机播放' },
  heartbeat: { icon: 'heartbeat', label: '心动模式' }
}
const modeMeta = computed(() => PLAY_MODE_META[playMode.value] ?? PLAY_MODE_META.listLoop)

async function cyclePlayMode(): Promise<void> {
  const modes = ['listLoop', 'singleLoop', 'random', 'heartbeat']
  const next = modes[(modes.indexOf(playMode.value) + 1) % modes.length]
  if (next !== 'heartbeat') {
    player.cyclePlayMode()
    return
  }
  const result = await player.startHeartbeatMode()
  if (result === 'insufficient-data') {
    const continueAnyway = window.confirm(
      '喜欢的歌曲少于 20 首，推荐仍在积累中，结果会偏随机。仍要开启心动模式吗？'
    )
    if (continueAnyway) {
      const retry = await player.startHeartbeatMode(true)
      if (retry === 'no-match') window.alert('当前歌曲缺少可用于心动模式的本地推荐数据。')
    }
    return
  }
  if (result === 'disabled') window.alert('心动模式已在设置中关闭。')
  else if (result === 'no-match') window.alert('当前歌曲缺少可用于心动模式的本地推荐数据。')
}
</script>

<template>
  <footer class="player">
    <div class="progress" :class="{ disabled: !current || duration <= 0 }">
      <div class="progress-fill" :style="{ transform: `scaleX(${progress / 100})` }" />
      <input
        class="progress-input"
        type="range"
        min="0"
        :max="duration"
        step="1000"
        :value="displayTime"
        :disabled="!current || duration <= 0"
        aria-label="播放进度"
        @input="onProgressInput"
        @change="onProgressCommit"
      />
    </div>

    <!-- LX FullWidthProgress：封面 | 信息 | 时间 | 小控制 | 播放键 -->
    <!-- 无曲目时不可点，也就不给按压反馈 -->
    <button
      class="cover"
      :class="{ clickable: current, pressable: current }"
      type="button"
      aria-label="打开歌词"
      data-player-cover-trigger
      :disabled="!current"
      @click="openPlayer"
    >
      <img v-if="current?.cover" :src="coverUrl(current.cover)" alt="" />
      <span v-else class="cover-empty"><AppIcon name="library" :size="18" /></span>
    </button>

    <div class="info">
      <div class="title ellipsis">{{ current?.title || '未在播放' }}</div>
      <!-- 播放失败时占用艺术家行：失败原因必须可见，否则用户只能靠 devtools 猜 -->
      <div v-if="error" class="err ellipsis" :title="error">{{ error }}</div>
      <div
        v-else-if="playlistSourceNotice || playlistSkippedTrack"
        class="artist ellipsis"
        role="status"
        :title="[playlistSkippedTrack, playlistSourceNotice].filter(Boolean).join(' · ')"
      >
        {{ [playlistSkippedTrack, playlistSourceNotice].filter(Boolean).join(' · ') }}
      </div>
      <div v-else class="artist ellipsis">{{ current?.artist || '选一首歌开始' }}</div>
    </div>

    <div class="time">{{ timeText }}</div>

    <div class="controls">
      <button
        class="act pressable"
        :class="{ liked }"
        title="收藏"
        :disabled="!current"
        @click="toggleLike"
      >
        <AppIcon :name="liked ? 'heart-filled' : 'heart'" :size="17" />
      </button>
      <button class="act pressable" :title="modeMeta.label" @click="cyclePlayMode">
        <AppIcon :name="modeMeta.icon" :size="17" />
      </button>
      <button
        class="act pressable"
        :class="{ on: miniPlayerEnabled }"
        :title="miniPlayerEnabled ? '关闭迷你播放器' : '打开迷你播放器'"
        :aria-label="miniPlayerEnabled ? '关闭迷你播放器' : '打开迷你播放器'"
        :aria-pressed="miniPlayerEnabled"
        @click="toggleMiniPlayer"
      >
        <AppIcon name="picture-in-picture" :size="17" />
      </button>
      <!-- .vol-wrap 是 .vol-pop 的定位祖先，不能缩放；只把按钮做成 pressable -->
      <div class="vol-wrap" @mouseenter="openVol" @mouseleave="closeVol">
        <button class="act pressable" title="音量" @click="player.toggleMute()">
          <AppIcon :name="volIcon" :size="17" />
        </button>
        <div v-show="volOpen" class="vol-pop">
          <input
            class="vol-slider"
            type="range"
            min="0"
            max="1"
            step="0.01"
            :value="muted ? 0 : volume"
            @input="onVolInput"
          />
        </div>
      </div>
    </div>

    <div class="play-btns">
      <button class="ctrl pressable" title="上一首" @click="player.prev()">
        <AppIcon name="skip-back" :size="19" />
      </button>
      <button class="play pressable" :title="playing ? '暂停' : '播放'" @click="player.toggle()">
        <AppIcon :name="playing ? 'pause' : 'play'" :size="25" />
      </button>
      <button class="ctrl pressable" title="下一首" @click="player.next()">
        <AppIcon name="skip-forward" :size="19" />
      </button>
    </div>
  </footer>
</template>

<style scoped>
.player {
  position: relative;
  flex: none;
  height: var(--height-player);
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 8px 12px 6px;
  border-top: 1px solid var(--glass-border);
}
html.aurora-tonal .player {
  background-color: var(--color-player-background);
}
html.aurora-tonal .player button:focus-visible,
html.aurora-tonal .progress:focus-within {
  outline: 2px solid var(--color-focus-ring);
  outline-offset: 2px;
}
.progress {
  position: absolute;
  z-index: 2;
  top: 0;
  left: 0;
  width: 100%;
  height: 3px;
  background-color: var(--color-primary-background);
  transition: height var(--anim-dur-fast) var(--anim-ease-smooth);
}
.progress-fill {
  position: absolute;
  inset: 0;
  transform-origin: left center;
  background-color: var(--color-primary);
  pointer-events: none;
}
html[data-theme^='aurora'] .progress:not(.disabled) .progress-fill {
  background: linear-gradient(
    90deg,
    var(--color-primary),
    color-mix(in srgb, var(--color-primary) 68%, var(--aurora-c3))
  );
}
html[data-theme^='aurora'] .progress:not(.disabled):is(:hover, :focus-within) .progress-fill {
  box-shadow: 0 1px 6px var(--aurora-glow);
}
.progress-input {
  position: absolute;
  inset: -5px 0;
  width: 100%;
  height: 14px;
  margin: 0;
  opacity: 0;
  cursor: pointer;
}
.progress-input:disabled {
  cursor: default;
}
.progress:hover {
  height: 5px;
}
.progress:hover .progress-input {
  inset: -4px 0;
  height: 14px;
}
.progress.disabled {
  opacity: 0.55;
}

/* 封面：高=栏内容高，正方形，Apple Music 圆角微投影 */
.cover {
  flex: none;
  height: 100%;
  aspect-ratio: 1 / 1;
  border-radius: 12px;
  overflow: hidden;
  box-shadow: 0 4px 12px rgba(0, 0, 0, 0.12);
  border: 1px solid color-mix(in srgb, var(--color-font) 8%, transparent);
  transition:
    box-shadow var(--anim-dur-fast) var(--anim-ease-smooth),
    transform var(--anim-dur-fast) var(--anim-ease-spring);
}
.cover.clickable {
  cursor: pointer;
}
.cover:focus-visible {
  outline: 2px solid var(--color-focus-ring, var(--color-primary-font));
  outline-offset: 2px;
}
.cover.clickable:hover {
  box-shadow: 0 6px 18px rgba(0, 0, 0, 0.18);
  transform: scale(1.02);
}
.cover img {
  width: 100%;
  height: 100%;
  object-fit: cover;
}
.cover-empty {
  width: 100%;
  height: 100%;
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--color-font-label);
  background-color: var(--color-primary-light-900-alpha-200);
}

.info {
  flex: 1;
  min-width: 0;
}
.title {
  font-size: 13px;
  font-weight: 600;
  letter-spacing: -0.01em;
  color: var(--color-font);
}
.artist {
  font-size: 12px;
  color: var(--color-font-label);
  margin-top: 1px;
}
.err {
  font-size: 12px;
  color: #d9534f;
}

.time {
  flex: none;
  min-width: 94px;
  padding: 0 4px;
  font-size: 12px;
  color: var(--color-550);
  font-variant-numeric: tabular-nums;
  text-align: center;
}
html.aurora-tonal .time,
html.seasonal-scene .time {
  color: var(--color-font-label);
}

/* 小控制按钮：24px 宽，opacity .6 → hover 1（LX ControlBtns） */
.controls {
  flex: none;
  display: flex;
  align-items: center;
  gap: 10px;
}
.act {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 32px;
  height: 32px;
  border-radius: 999px;
  color: var(--color-button-font);
  opacity: 0.6;
  transition: opacity var(--anim-dur-fast) var(--anim-ease-smooth);
}
.act:hover:not(:disabled) {
  opacity: 1;
  background-color: var(--color-button-background-hover);
}
.act.liked {
  color: var(--color-primary-font);
  opacity: 1;
}
.act.on {
  color: var(--color-primary-font);
  opacity: 1;
}
.act:disabled {
  opacity: 0.3;
  cursor: default;
}

.vol-wrap {
  position: relative;
  display: flex;
  align-items: center;
}
.vol-pop {
  position: absolute;
  bottom: calc(100% + 10px);
  left: 50%;
  transform: translateX(-50%);
  padding: 14px 10px;
  border-radius: 16px;
  background-color: var(--glass-thick-background);
  backdrop-filter: blur(24px) saturate(180%);
  -webkit-backdrop-filter: blur(24px) saturate(180%);
  border: 1px solid var(--glass-border);
  box-shadow: 0 10px 30px rgba(0, 0, 0, 0.16);
}
/* 隐形桥接区：填平按钮与弹层之间的空隙，移向滑杆途中不触发 mouseleave */
.vol-pop::after {
  content: '';
  position: absolute;
  top: 100%;
  left: -12px;
  right: -12px;
  height: 10px;
}
.vol-slider {
  writing-mode: vertical-lr;
  direction: rtl;
  width: 4px;
  height: 90px;
  accent-color: var(--color-primary);
  cursor: pointer;
}

/* 播放键组：最右侧，gap 16px，右 padding 12px */
.play-btns {
  flex: none;
  display: flex;
  align-items: center;
  gap: 16px;
  padding-right: 12px;
}
.ctrl {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 34px;
  height: 34px;
  border-radius: 999px;
  color: var(--color-button-font);
  transition: opacity var(--anim-dur-fast) var(--anim-ease-smooth);
}
.ctrl:hover {
  color: var(--color-primary-font);
}
.play {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 44px;
  height: 44px;
  border-radius: 999px;
  background-color: var(--color-fill-primary, var(--color-primary));
  color: var(--color-fill-on-primary, #fff);
  box-shadow: 0 4px 14px color-mix(in srgb, var(--color-primary) 36%, transparent);
  transition:
    background-color var(--anim-dur-fast) var(--anim-ease-smooth),
    box-shadow var(--anim-dur-fast) var(--anim-ease-smooth);
}
.play:hover {
  background-color: var(--color-primary-dark-100);
  box-shadow: 0 6px 18px color-mix(in srgb, var(--color-primary) 46%, transparent);
}
html.aurora-tonal .play {
  box-shadow: none;
}
html.aurora-tonal .play:hover {
  background-color: color-mix(in srgb, var(--color-fill-primary) 90%, var(--color-fill-on-primary));
}
html[data-theme^='aurora']:not(.theme-dark) .play {
  box-shadow: 0 2px 6px rgb(23 35 46 / 10%);
}
html[data-theme^='aurora']:not(.theme-dark)
  .progress:not(.disabled):is(:hover, :focus-within)
  .progress-fill {
  box-shadow: none;
}
html[data-theme='aurora_polar_night'] .act:not(:disabled) {
  opacity: 1;
}
html[data-theme='aurora_polar_night'] .progress:not(.disabled) .progress-fill {
  background: var(--color-fill-primary);
  box-shadow: none;
}
html[data-theme='aurora_polar_night'] .vol-pop {
  box-shadow: 0 8px 24px rgb(0 0 0 / 34%);
  backdrop-filter: none;
  -webkit-backdrop-filter: none;
}
html[data-theme='aurora_polar_night'] .vol-slider {
  accent-color: var(--color-fill-primary);
}
</style>
