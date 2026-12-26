<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { storeToRefs } from 'pinia'
import { useSettingsStore } from '../../stores/settings'
import { useApi } from '../../composables/useApi'
import { listSystemFonts } from '../../composables/useFonts'
import { FONT_SIZE_LIST, WINDOW_HEIGHT_RANGE, WINDOW_WIDTH_RANGE, type ComfortLevel } from '@common'
import { COMFORT_LEVELS } from '../../theme/comfort'
import BaseCheckbox from '../../components/BaseCheckbox.vue'
import MxSwitch from '../../components/miuix/MxSwitch.vue'
import BaseSelect from '../../components/BaseSelect.vue'
import ThemePicker from './components/ThemePicker.vue'

const store = useSettingsStore()
const { settings } = storeToRefs(store)
const api = useApi()
const playlistPositions = [
  { id: 'top', label: '顶部' },
  { id: 'bottom', label: '末尾' }
]

const fontList = ref<{ id: string; label: string }[]>([{ id: '', label: '默认' }])
const fontSection = ref<HTMLElement | null>(null)
const fontOptions = computed(() => {
  const font = settings.value.appearance.appFont
  if (!font || fontList.value.some((item) => item.id === font)) return fontList.value
  return [...fontList.value, { id: font, label: font.replace(/(^"|"$)/g, '') }]
})
let fontObserver: IntersectionObserver | undefined
let fontLoadStarted = false

async function loadFonts(): Promise<void> {
  if (fontLoadStarted) return
  fontLoadStarted = true
  fontObserver?.disconnect()
  const platform = await api.app.getPlatform().catch(() => 'win32')
  const fonts = await listSystemFonts(platform)
  fontList.value = [
    { id: '', label: '默认' },
    ...fonts.map((f) => ({ id: f, label: f.replace(/(^"|"$)/g, '') }))
  ]
}

onMounted(() => {
  const section = fontSection.value
  if (!section || fontLoadStarted) return
  fontObserver = new IntersectionObserver(
    ([entry]) => {
      if (entry?.isIntersecting) void loadFonts()
    },
    { root: section.closest('#settings-panel'), rootMargin: '96px 0px' }
  )
  fontObserver.observe(section)
})

onBeforeUnmount(() => fontObserver?.disconnect())

function setAppFont(font: string): void {
  void store.update({ appearance: { appFont: font } })
}

// 屏幕工作区可能小于常量上限（小屏笔记本常见）：滑杆只提供本机真正可达的值，
// 否则用户能拖到 1200 px 而窗口被 OS 截断，界面就在说谎。
const maxWidth = Math.max(
  WINDOW_WIDTH_RANGE.min,
  Math.min(WINDOW_WIDTH_RANGE.max, window.screen.availWidth)
)
const maxHeight = Math.max(
  WINDOW_HEIGHT_RANGE.min,
  Math.min(WINDOW_HEIGHT_RANGE.max, window.screen.availHeight)
)

/** 夹进滑杆可达区间：历史遗留的超大值不能原样显示成 px */
function clampDraftSize(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value))
}

// 拖动中的窗口尺寸草稿：拖动时实时调整窗口，松手才落盘
const draftWidth = ref(
  clampDraftSize(settings.value.appearance.windowSize.width, WINDOW_WIDTH_RANGE.min, maxWidth)
)
const draftHeight = ref(
  clampDraftSize(settings.value.appearance.windowSize.height, WINDOW_HEIGHT_RANGE.min, maxHeight)
)
watch(
  () => settings.value.appearance.windowSize,
  (size) => {
    draftWidth.value = clampDraftSize(size.width, WINDOW_WIDTH_RANGE.min, maxWidth)
    draftHeight.value = clampDraftSize(size.height, WINDOW_HEIGHT_RANGE.min, maxHeight)
  },
  { deep: true }
)

function onWidthInput(event: Event): void {
  draftWidth.value = clampDraftSize(
    Number((event.target as HTMLInputElement).value),
    WINDOW_WIDTH_RANGE.min,
    maxWidth
  )
  void api.window.setSize(draftWidth.value, draftHeight.value)
}

function onHeightInput(event: Event): void {
  draftHeight.value = clampDraftSize(
    Number((event.target as HTMLInputElement).value),
    WINDOW_HEIGHT_RANGE.min,
    maxHeight
  )
  void api.window.setSize(draftWidth.value, draftHeight.value)
}

function commitWindowSize(): void {
  void store.update({
    appearance: { windowSize: { width: draftWidth.value, height: draftHeight.value } }
  })
}
</script>

<template>
  <dt id="basic">外观与界面</dt>
  <dd>
    <h3 id="basic_theme">主题外观 <span class="hint">右键自定义主题可编辑</span></h3>
    <div>
      <ThemePicker />
    </div>
  </dd>
  <dd class="glass-setting">
    <h3 id="basic_glass">玻璃材质</h3>
    <div class="glass-state">
      <span class="glass-state-dot" aria-hidden="true" />
      <strong>已应用</strong>
      <span>主窗口、设置卡片和播放条会根据当前主题使用分层玻璃表面。</span>
    </div>
    <div class="glass-preview" aria-label="玻璃材质预览">
      <div class="glass-sample glass-thin">
        <strong>薄</strong>
        <span>侧栏</span>
      </div>
      <div class="glass-sample glass-regular">
        <strong>中</strong>
        <span>主区</span>
      </div>
      <div class="glass-sample glass-thick">
        <strong>厚</strong>
        <span>浮层</span>
      </div>
    </div>
  </dd>
  <dd>
    <h3 id="basic_behavior">动画与窗口</h3>
    <div class="behavior-options">
      <MxSwitch
        id="setting_show_animation"
        :model-value="settings.behavior.showAnimation"
        label="显示动画效果"
        @update:model-value="store.update({ behavior: { showAnimation: $event === true } })"
      />
      <MxSwitch
        id="setting_random_animation"
        :disabled="!settings.behavior.showAnimation"
        :model-value="settings.behavior.randomAnimation"
        label="弹出层随机动画"
        @update:model-value="store.update({ behavior: { randomAnimation: $event === true } })"
      />
      <MxSwitch
        id="setting_start_in_fullscreen"
        :model-value="settings.behavior.startInFullscreen"
        label="以全屏模式启动"
        @update:model-value="store.update({ behavior: { startInFullscreen: $event === true } })"
      />
      <MxSwitch
        id="setting_close_to_tray"
        :model-value="settings.behavior.closeToTray"
        label="关闭窗口时不退出软件，将其最小化到系统托盘"
        @update:model-value="store.update({ behavior: { closeToTray: $event === true } })"
      />
    </div>
  </dd>
  <dd>
    <h3 id="basic_window_size">窗口尺寸</h3>
    <div class="range-grid">
      <label class="range-item">
        <span
          >宽度 <b>{{ draftWidth }} px</b></span
        >
        <input
          type="range"
          :min="WINDOW_WIDTH_RANGE.min"
          :max="maxWidth"
          step="1"
          :value="draftWidth"
          @input="onWidthInput"
          @change="commitWindowSize"
        />
      </label>
      <label class="range-item">
        <span
          >高度 <b>{{ draftHeight }} px</b></span
        >
        <input
          type="range"
          :min="WINDOW_HEIGHT_RANGE.min"
          :max="maxHeight"
          step="1"
          :value="draftHeight"
          @input="onHeightInput"
          @change="commitWindowSize"
        />
      </label>
    </div>
  </dd>
  <dd>
    <h3 id="basic_font_size">字体大小</h3>
    <div>
      <BaseCheckbox
        v-for="item in FONT_SIZE_LIST"
        :id="`setting_font_size_${item.id}`"
        :key="item.id"
        class="gap-left"
        name="setting_font_size"
        need
        :model-value="settings.appearance.fontSize"
        :value="item.id"
        :label="item.name"
        @update:model-value="store.update({ appearance: { fontSize: $event as number } })"
      />
    </div>
  </dd>
  <dd>
    <h3 id="basic_comfort">界面亮度</h3>
    <div>
      <BaseCheckbox
        v-for="item in COMFORT_LEVELS"
        :id="`setting_comfort_${item.id}`"
        :key="item.id"
        class="gap-left"
        name="setting_comfort"
        need
        :model-value="settings.appearance.comfortLevel"
        :value="item.id"
        :label="item.name"
        @update:model-value="store.update({ appearance: { comfortLevel: $event as ComfortLevel } })"
      />
    </div>
    <p class="hint">压暗浅色主题的大面积亮面，不改变文字对比度。深色主题不受影响。</p>
  </dd>
  <dd ref="fontSection" @focusin="loadFonts">
    <h3 id="basic_font">软件字体</h3>
    <div>
      <BaseSelect
        :model-value="settings.appearance.appFont"
        :list="fontOptions"
        @update:model-value="setAppFont"
      />
    </div>
  </dd>
  <dd>
    <h3 id="basic_list">列表</h3>
    <div>
      <MxSwitch
        id="setting_list_show_operation_buttons"
        :model-value="settings.list.showOperationButtons"
        label="显示列表操作按钮"
        @update:model-value="store.update({ list: { showOperationButtons: $event === true } })"
      />
    </div>
    <div class="playlist-position">
      <label id="setting_playlist_position_label" for="setting_playlist_position">
        添加歌曲到列表时的位置
      </label>
      <BaseSelect
        id="setting_playlist_position"
        aria-labelledby="setting_playlist_position_label"
        :model-value="settings.list.addToPlaylistPosition"
        :list="playlistPositions"
        @update:model-value="
          store.update({ list: { addToPlaylistPosition: $event === 'top' ? 'top' : 'bottom' } })
        "
      />
    </div>
  </dd>
</template>

<style scoped>
.behavior-options {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 10px;
}
.playlist-position {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 16px;
  margin-top: 10px;
}
.glass-setting {
  overflow: hidden;
}
.glass-state {
  display: flex;
  align-items: center;
  gap: 7px;
  color: var(--color-font-label);
  font-size: 12px;
  line-height: 1.45;
}
.glass-state strong {
  color: var(--color-primary-font);
  font-weight: 650;
}
.glass-state-dot {
  width: 7px;
  height: 7px;
  flex: none;
  border-radius: 50%;
  background: var(--color-primary);
  box-shadow: 0 0 0 4px var(--color-primary-alpha-100);
}
.glass-preview {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: var(--gap-card);
  margin-top: 14px;
  padding: 10px;
  border: 1px solid var(--glass-border);
  border-radius: var(--radius-card);
  background: var(--color-primary-background);
}
.glass-sample {
  display: flex;
  flex-direction: column;
  justify-content: center;
  gap: 4px;
  min-height: 52px;
  padding: 10px 14px;
  border: 1px solid var(--glass-border);
  border-radius: var(--radius-sm);
  color: var(--color-font);
  box-shadow: none;
}
.glass-sample strong {
  font-size: 12px;
  font-weight: 650;
}
.glass-sample span {
  color: var(--color-font-label);
  font-size: 10px;
}
.range-grid {
  display: flex;
  flex-wrap: wrap;
  gap: 12px 32px;
}
.range-item {
  display: flex;
  flex-direction: column;
  gap: 4px;
  color: var(--color-font-label);
  font-size: 12px;
}
.range-item b {
  color: var(--color-primary-font);
  font-weight: 650;
}
.range-item input {
  width: 220px;
}
@media (max-width: 560px) {
  .glass-state {
    align-items: flex-start;
    flex-wrap: wrap;
  }
  .glass-preview {
    grid-template-columns: 1fr;
  }
  .glass-sample {
    min-height: 42px;
  }
}

.range-item input[type='range'] {
  appearance: none;
  -webkit-appearance: none;
  height: 6px;
  border-radius: 999px;
  background: color-mix(in srgb, var(--color-primary) 22%, rgba(128, 136, 145, 0.2));
  outline: none;
  cursor: pointer;
}
.range-item input[type='range']::-webkit-slider-thumb {
  appearance: none;
  -webkit-appearance: none;
  width: 14px;
  height: 14px;
  border-radius: 50%;
  background: var(--color-primary);
  border: 2px solid #fff;
  box-shadow: 0 1px 3px rgba(15, 23, 42, 0.22);
}
</style>
