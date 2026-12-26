<script setup lang="ts">
import { computed, onDeactivated, onUnmounted, ref } from 'vue'
import { storeToRefs } from 'pinia'
import { DEFAULT_SETTINGS, type AppSettings } from '@common'
import BaseBtn from '../../components/BaseBtn.vue'
import BaseSelect from '../../components/BaseSelect.vue'
import MxSlider from '../../components/miuix/MxSlider.vue'
import MxSwitch from '../../components/miuix/MxSwitch.vue'
import { useSettingsStore } from '../../stores/settings'

const store = useSettingsStore()
const { settings } = storeToRefs(store)
const windowSupportsReset = typeof window.api.miniPlayer.resetPosition === 'function'
const draftOpacity = ref<number | null>(null)
const error = ref('')
const opacity = computed(() => draftOpacity.value ?? settings.value.player.miniPlayerOpacity)
const auroraModes: { id: AppSettings['player']['miniPlayerAurora']; label: string }[] = [
  { id: 'flow', label: '流动' },
  { id: 'static', label: '静态' },
  { id: 'off', label: '关闭' }
]

let frame = 0
let editRevision = 0

async function update(patch: Partial<AppSettings['player']>): Promise<void> {
  error.value = ''
  try {
    await store.update({ player: patch })
  } catch {
    error.value = '设置保存失败'
  }
}

function setAurora(value: string | number): void {
  const mode = auroraModes.find(({ id }) => id === value)
  if (mode) void update({ miniPlayerAurora: mode.id })
}

function setRadius(value: number): void {
  const radius = Math.round(Math.max(0, Math.min(24, Number.isFinite(value) ? value : 0)))
  void update({ miniPlayerRadius: radius })
}

function previewOpacity(event: Event): void {
  editRevision++
  draftOpacity.value = (event.target as HTMLInputElement).valueAsNumber
  if (frame) return
  frame = requestAnimationFrame(() => {
    frame = 0
    window.api.miniPlayer.previewOpacity?.(draftOpacity.value)
  })
}

function clearPreview(): void {
  editRevision++
  cancelAnimationFrame(frame)
  frame = 0
  draftOpacity.value = null
  window.api.miniPlayer.previewOpacity?.(null)
}

async function commitOpacity(event: Event): Promise<void> {
  previewOpacity(event)
  const revision = editRevision
  await update({ miniPlayerOpacity: opacity.value })
  if (revision === editRevision) clearPreview()
}

async function resetPosition(): Promise<void> {
  error.value = ''
  try {
    await window.api.miniPlayer.resetPosition?.()
  } catch {
    error.value = '窗口位置重置失败'
  }
}

async function resetAll(): Promise<void> {
  const defaults = DEFAULT_SETTINGS.player
  await update({
    miniPlayerEnabled: defaults.miniPlayerEnabled,
    miniPlayerOpacity: defaults.miniPlayerOpacity,
    miniPlayerAurora: defaults.miniPlayerAurora,
    miniPlayerRadius: defaults.miniPlayerRadius,
    miniPlayerAlwaysOnTop: defaults.miniPlayerAlwaysOnTop,
    miniPlayerShowTaskbar: defaults.miniPlayerShowTaskbar,
    miniPlayerLocked: defaults.miniPlayerLocked,
    miniPlayerFullscreenHide: defaults.miniPlayerFullscreenHide,
    miniPlayerHoverFade: defaults.miniPlayerHoverFade,
    miniPlayerPauseFade: defaults.miniPlayerPauseFade,
    miniPlayerShowLyric: defaults.miniPlayerShowLyric,
    miniPlayerShowProgress: defaults.miniPlayerShowProgress,
    miniPlayerShowVolume: defaults.miniPlayerShowVolume,
    miniPlayerShowPlayMode: defaults.miniPlayerShowPlayMode,
    miniPlayerShowFavorite: defaults.miniPlayerShowFavorite,
    miniPlayerShowOpenMain: defaults.miniPlayerShowOpenMain
  })
  await window.api.miniPlayer.resetPosition?.().catch(() => {})
}

onDeactivated(clearPreview)
onUnmounted(clearPreview)
</script>

<template>
  <dt id="mini_player">迷你播放器</dt>

  <dd class="master-card">
    <div class="master-row">
      <div>
        <MxSwitch
          id="setting_mini_player_enabled"
          :model-value="settings.player.miniPlayerEnabled"
          label="显示迷你播放器"
          @update:model-value="update({ miniPlayerEnabled: $event === true })"
        />
        <p>独立悬浮小窗，剩余桌面空间里保留封面、曲名、进度和常用播放控制；所有修改即时生效。</p>
      </div>
      <span class="status" :class="{ on: settings.player.miniPlayerEnabled }">
        {{ settings.player.miniPlayerEnabled ? '正在显示' : '已关闭' }}
      </span>
    </div>
  </dd>

  <dd>
    <h3 id="mini_player_window">窗口行为</h3>
    <div class="option-grid">
      <div class="option-item">
        <MxSwitch
          id="setting_mini_player_always_top"
          :model-value="settings.player.miniPlayerAlwaysOnTop"
          label="窗口置顶"
          @update:model-value="update({ miniPlayerAlwaysOnTop: $event === true })"
        />
        <small>始终悬浮在普通窗口上方（自动刷新置顶，防止被其他程序抢占）。</small>
      </div>
      <div class="option-item">
        <MxSwitch
          id="setting_mini_player_taskbar"
          :model-value="settings.player.miniPlayerShowTaskbar"
          label="在任务栏显示"
          @update:model-value="update({ miniPlayerShowTaskbar: $event === true })"
        />
        <small>把迷你播放器作为独立窗口显示在任务栏与 Alt+Tab 中。</small>
      </div>
      <div class="option-item">
        <MxSwitch
          id="setting_mini_player_locked"
          :model-value="settings.player.miniPlayerLocked"
          label="锁定并允许点击穿透"
          @update:model-value="update({ miniPlayerLocked: $event === true })"
        />
        <small>锁定后鼠标可穿透到下方窗口，迷你窗上的按钮暂不可点。</small>
      </div>
      <div class="option-item">
        <MxSwitch
          id="setting_mini_player_fullscreen_hide"
          :model-value="settings.player.miniPlayerFullscreenHide"
          label="主窗口全屏时隐藏"
          @update:model-value="update({ miniPlayerFullscreenHide: $event === true })"
        />
        <small>进入/退出主窗口全屏或播放页全屏时自动隐藏/恢复。</small>
      </div>
      <div class="option-item">
        <MxSwitch
          id="setting_mini_player_hover_fade"
          :model-value="settings.player.miniPlayerHoverFade"
          label="鼠标划过时淡出"
          @update:model-value="update({ miniPlayerHoverFade: $event === true })"
        />
        <small>鼠标移出后淡化，避免挡住下方内容；移入即恢复不透明。</small>
      </div>
      <div class="option-item">
        <MxSwitch
          id="setting_mini_player_pause_fade"
          :model-value="settings.player.miniPlayerPauseFade"
          label="暂停时淡出"
          @update:model-value="update({ miniPlayerPauseFade: $event === true })"
        />
        <small>鼠标移入未锁定窗口可临时显示。</small>
      </div>
    </div>
    <div class="setting-row gap-top">
      <BaseBtn v-if="windowSupportsReset" min outline @click="resetPosition">重置位置</BaseBtn>
    </div>
  </dd>

  <dd>
    <h3 id="mini_player_appearance">外观</h3>
    <div class="setting-row">
      <label for="setting_mini_player_aurora">极光</label>
      <BaseSelect
        id="setting_mini_player_aurora"
        :list="auroraModes"
        :model-value="settings.player.miniPlayerAurora"
        @update:model-value="setAurora"
      />
    </div>
    <label class="opacity-row">
      <span>背景不透明度 <b>{{ opacity }}%</b></span>
      <input
        id="setting_mini_player_opacity"
        type="range"
        min="10"
        max="100"
        :value="opacity"
        @input="previewOpacity"
        @change="commitOpacity"
        @pointercancel="clearPreview"
        @keydown.esc="clearPreview"
      />
    </label>
    <label class="opacity-row">
      <span>窗口圆角 <b>{{ settings.player.miniPlayerRadius }} px</b></span>
      <MxSlider
        id="setting_mini_player_radius"
        :model-value="settings.player.miniPlayerRadius"
        :min="0"
        :max="24"
        :step="1"
        aria-label="窗口圆角"
        @change="setRadius($event)"
      />
    </label>
    <p v-if="error" role="status">{{ error }}</p>
  </dd>

  <dd>
    <h3 id="mini_player_controls">小窗控件</h3>
    <div class="option-grid">
      <div class="option-item">
        <MxSwitch
          id="setting_mini_player_show_progress"
          :model-value="settings.player.miniPlayerShowProgress"
          label="显示进度条"
          @update:model-value="update({ miniPlayerShowProgress: $event === true })"
        />
        <small>底部细进度条，拖动松手即跳转。</small>
      </div>
      <div class="option-item">
        <MxSwitch
          id="setting_mini_player_show_lyric"
          :model-value="settings.player.miniPlayerShowLyric"
          label="显示当前歌词"
          @update:model-value="update({ miniPlayerShowLyric: $event === true })"
        />
        <small>用一行当前歌词替换歌手名，无歌词时仍显示歌手。</small>
      </div>
      <div class="option-item">
        <MxSwitch
          id="setting_mini_player_show_play_mode"
          :model-value="settings.player.miniPlayerShowPlayMode"
          label="显示播放模式按钮"
          @update:model-value="update({ miniPlayerShowPlayMode: $event === true })"
        />
        <small>点击在列表循环 / 单曲循环 / 随机 / 心动之间切换。</small>
      </div>
      <div class="option-item">
        <MxSwitch
          id="setting_mini_player_show_favorite"
          :model-value="settings.player.miniPlayerShowFavorite"
          label="显示收藏按钮"
          @update:model-value="update({ miniPlayerShowFavorite: $event === true })"
        />
        <small>与主窗口共用同一份喜欢列表。</small>
      </div>
      <div class="option-item">
        <MxSwitch
          id="setting_mini_player_show_volume"
          :model-value="settings.player.miniPlayerShowVolume"
          label="显示音量按钮"
          @update:model-value="update({ miniPlayerShowVolume: $event === true })"
        />
        <small>悬停展开音量滑块，点击图标静音。</small>
      </div>
      <div class="option-item">
        <MxSwitch
          id="setting_mini_player_show_open_main"
          :model-value="settings.player.miniPlayerShowOpenMain"
          label="显示回到主窗口按钮"
          @update:model-value="update({ miniPlayerShowOpenMain: $event === true })"
        />
        <small>点击后恢复并聚焦主窗口，同时也可直接点封面返回。</small>
      </div>
    </div>
  </dd>

  <dd>
    <h3 id="mini_player_reset">重置</h3>
    <div class="reset-row">
      <div>
        <strong>全部迷你播放器设置</strong>
        <p>恢复窗口行为、外观与小窗控件默认值，关闭迷你播放器并重置其位置。</p>
      </div>
      <BaseBtn min outline @click="resetAll">恢复全部默认值</BaseBtn>
    </div>
  </dd>
</template>

<style scoped>
.master-card {
  border-color: color-mix(in srgb, var(--color-primary) 28%, var(--color-border));
  background: color-mix(in srgb, var(--color-primary-background) 58%, transparent);
}
.master-row,
.reset-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 24px;
}
.master-row p,
.reset-row p {
  margin: 6px 0 0 0;
  color: var(--color-font-label);
  font-size: 10px;
  line-height: 1.45;
}
.status {
  flex: none;
  padding: 5px 9px;
  border-radius: 999px;
  color: var(--color-font-label);
  background: var(--color-primary-background);
  font-size: 9px;
  font-weight: 650;
  letter-spacing: 0.04em;
}
.status.on {
  color: var(--color-primary-font);
}
.option-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px 24px;
}
.option-item {
  min-width: 0;
  padding: 9px 11px;
  border-radius: 12px;
  transition: background-color 160ms ease;
}
.option-item:hover {
  background: var(--color-primary-background);
}
.option-item small {
  display: block;
  margin: 3px 0 0 50px;
  color: var(--color-font-label);
  font-size: 11px;
  line-height: 1.45;
}
.setting-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  max-width: 420px;
}
.opacity-row {
  display: grid;
  gap: 6px;
  margin-top: 16px;
  max-width: 420px;
}
.opacity-row span {
  display: flex;
  justify-content: space-between;
}
.opacity-row input {
  width: 100%;
  height: 6px;
  border-radius: 999px;
  accent-color: var(--color-primary);
  appearance: none;
  background: color-mix(in srgb, var(--color-primary) 22%, rgba(128, 136, 145, 0.2));
  outline: none;
  cursor: pointer;
}
.opacity-row input::-webkit-slider-thumb {
  appearance: none;
  width: 14px;
  height: 14px;
  border-radius: 50%;
  background: var(--color-primary);
  border: 2px solid #fff;
  box-shadow: 0 1px 3px rgba(15, 23, 42, 0.22);
}

/* 让 MxSwitch 自带的文字标签与开关中线对齐，避免紧贴 */
:deep(.mx-switch-label) {
  margin-left: 2px;
  font-weight: 500;
  letter-spacing: 0.01em;
}
:deep(.mx-slider) {
  max-width: 100%;
}
</style>
