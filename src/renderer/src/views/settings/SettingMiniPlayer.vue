<script setup lang="ts">
import { computed, onDeactivated, onUnmounted, ref } from 'vue'
import type { AppSettings } from '@common'
import BaseBtn from '../../components/BaseBtn.vue'
import BaseCheckbox from '../../components/BaseCheckbox.vue'
import BaseSelect from '../../components/BaseSelect.vue'
import { useSettingsStore } from '../../stores/settings'

const store = useSettingsStore()
const windowSupportsReset = typeof window.api.miniPlayer.resetPosition === 'function'
const draftOpacity = ref<number | null>(null)
const error = ref('')
const opacity = computed(() => draftOpacity.value ?? store.settings.player.miniPlayerOpacity)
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

onDeactivated(clearPreview)
onUnmounted(clearPreview)
</script>

<template>
  <dt>迷你播放器</dt>
  <dd>
    <div class="setting-row">
      <BaseCheckbox
        id="setting_mini_player_enabled"
        :model-value="store.settings.player.miniPlayerEnabled"
        label="显示迷你播放器"
        @update:model-value="update({ miniPlayerEnabled: $event === true })"
      />
      <BaseBtn v-if="windowSupportsReset" min outline @click="resetPosition">重置位置</BaseBtn>
    </div>
  </dd>
  <dd>
    <h3>背景</h3>
    <div class="setting-row">
      <label for="setting_mini_player_aurora">极光</label>
      <BaseSelect
        id="setting_mini_player_aurora"
        :list="auroraModes"
        :model-value="store.settings.player.miniPlayerAurora"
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
    <p v-if="error" role="status">{{ error }}</p>
  </dd>
</template>

<style scoped>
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
  accent-color: var(--color-primary);
}
</style>
