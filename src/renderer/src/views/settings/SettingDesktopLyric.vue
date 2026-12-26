<script setup lang="ts">
import { computed, onBeforeUnmount, onDeactivated, onMounted, reactive, ref, watch } from 'vue'
import { storeToRefs } from 'pinia'
import { DEFAULT_SETTINGS, type AppSettings, type DesktopLyricOpacityTarget } from '@common'
import { useSettingsStore } from '../../stores/settings'
import { usePlayerStore } from '../../stores/player'
import { useApi } from '../../composables/useApi'
import { listSystemFonts } from '../../composables/useFonts'
import BaseBtn from '../../components/BaseBtn.vue'
import MxSwitch from '../../components/miuix/MxSwitch.vue'
import BaseCheckbox from '../../components/BaseCheckbox.vue'
import BaseSelect from '../../components/BaseSelect.vue'
import AuroraCurrents from '../../components/AuroraCurrents.vue'
import '../../assets/desktop-lyric-surface.css'

const store = useSettingsStore()
const player = usePlayerStore()
const { settings } = storeToRefs(store)
const api = useApi()

const fontList = ref<{ id: string; label: string }[]>([{ id: '', label: '跟随歌词字体' }])
const desktopModeList = [
  { id: 'lyrics', label: '纯歌词' },
  { id: 'combined', label: '歌词与迷你播放器' }
]
const auroraModes: { id: AppSettings['lyrics']['desktopAurora']; label: string }[] = [
  { id: 'flow', label: '流动' },
  { id: 'static', label: '静态' },
  { id: 'off', label: '关闭' }
]

const backgroundOpacityKey = computed(() =>
  settings.value.lyrics.desktopMode === 'combined' ? 'desktopCombinedBgOpacity' : 'desktopBgOpacity'
)
const draftOpacity = reactive<Record<DesktopLyricOpacityTarget, number | null>>({
  background: null,
  text: null
})
const opacityFrames = { background: 0, text: 0 }
const opacityRevisions = { background: 0, text: 0 }
const opacityError = ref('')
const backgroundOpacity = computed(
  () => draftOpacity.background ?? Math.round(settings.value.lyrics[backgroundOpacityKey.value] * 100)
)
const textOpacity = computed(() => draftOpacity.text ?? settings.value.lyrics.desktopOpacity)
const preview = ref<HTMLElement>()
const previewVisible = ref(false)
const previewMode = computed(() => {
  const { lyrics, behavior } = settings.value
  if (!backgroundOpacity.value || lyrics.desktopAurora === 'off') return 'off'
  return lyrics.desktopAurora === 'static' || !behavior.showAnimation || behavior.themeFps === 0
    ? 'static'
    : 'flow'
})
let previewObserver: IntersectionObserver | undefined

onMounted(async () => {
  if (preview.value) {
    previewObserver = new IntersectionObserver(([entry]) => {
      previewVisible.value = entry.isIntersecting
    })
    previewObserver.observe(preview.value)
  }
  const platform = await api.app.getPlatform()
  const fonts = await listSystemFonts(platform)
  fontList.value = [
    { id: '', label: '跟随歌词字体' },
    ...fonts.map((font) => ({ id: font, label: font.replace(/(^"|"$)/g, '') }))
  ]
})
onBeforeUnmount(() => {
  previewObserver?.disconnect()
  clearOpacityPreview('background')
  clearOpacityPreview('text')
})
onDeactivated(() => {
  clearOpacityPreview('background')
  clearOpacityPreview('text')
})
watch(backgroundOpacityKey, () => clearOpacityPreview('background'))

const previewStyle = computed<Record<string, string>>(() => {
  const s = settings.value.lyrics
  const bgOpacity = backgroundOpacity.value / 100
  const fontSize = Math.max(16, Math.min(34, s.desktopFontSize * 0.72))
  return {
    '--dl-background-opacity': String(Math.max(0, Math.min(1, bgOpacity))),
    '--dl-focus-x': s.desktopAlign === 'right' ? '78%' : s.desktopAlign === 'left' ? '22%' : '50%',
    '--dl-focus-y': 'var(--preview-anchor)',
    '--dl-corner-radius': `${s.desktopCornerRadius}px`,
    '--dl-solid-background-opacity': bgOpacity === 0 ? '0' : '1',
    '--dl-gradient-edge': `${(100 - s.desktopGradientWidth) / 2}%`,
    '--dl-gradient-opacity': String(s.desktopGradientOpacity),
    '--dl-shadow-x': `${s.desktopShadowX}px`,
    '--dl-shadow-y': `${s.desktopShadowY}px`,
    '--dl-shadow-blur': `${s.desktopShadowBlur}px`,
    '--dl-shadow-opacity': String(s.desktopShadowOpacity),
    '--preview-anchor': s.desktopScrollAlign === 'top' ? '24%' : '50%',
    '--preview-line-spacing': `${fontSize + s.desktopLineGap * 0.72}px`,
    fontFamily: s.desktopFont ? `"${s.desktopFont}"` : 'inherit',
    fontSize: `${fontSize}px`,
    fontWeight: String(s.desktopFontWeight),
    textAlign: s.desktopAlign,
    WebkitTextStroke: `${s.desktopStrokeWidth}px ${s.desktopStrokeColor}`,
    paintOrder: 'stroke fill',
    '--dl-text-opacity': String(Math.max(0.06, Math.min(1, textOpacity.value / 100))),
    '--preview-normal': s.desktopColorNormal,
    '--preview-active': s.desktopColorActive
  }
})

function updateLyrics(patch: Partial<AppSettings['lyrics']>): void {
  void store.update({ lyrics: patch })
}

function toggleDesktopLyric(value: boolean | string | number): void {
  void api.desktopLyric.toggle(Boolean(value))
}

function setDesktopMode(value: string | number): void {
  updateLyrics({ desktopMode: value === 'combined' ? 'combined' : 'lyrics' })
}

function toggleAudioVisualization(value: boolean | string | number): void {
  const enabled = Boolean(value)
  if (enabled) player.enableAudioSpectrum()
  updateLyrics({ desktopAudioVisualization: enabled })
}

function setNumber(
  key: keyof AppSettings['lyrics'],
  event: Event,
  min: number,
  max: number,
  scale = 1
): void {
  const raw = Number((event.target as HTMLInputElement).value) / scale
  const value = Math.max(min, Math.min(max, Number.isFinite(raw) ? raw : min))
  updateLyrics({ [key]: value } as Partial<AppSettings['lyrics']>)
}

function previewOpacity(target: DesktopLyricOpacityTarget, event: Event): void {
  const value = (event.target as HTMLInputElement).valueAsNumber
  if (!Number.isFinite(value)) return
  opacityRevisions[target]++
  draftOpacity[target] = value
  if (opacityFrames[target]) return
  opacityFrames[target] = requestAnimationFrame(() => {
    opacityFrames[target] = 0
    api.desktopLyric.previewOpacity(draftOpacity[target], target)
  })
}

function clearOpacityPreview(target: DesktopLyricOpacityTarget): void {
  opacityRevisions[target]++
  cancelAnimationFrame(opacityFrames[target])
  opacityFrames[target] = 0
  if (draftOpacity[target] === null) return
  draftOpacity[target] = null
  api.desktopLyric.previewOpacity(null, target)
}

async function commitOpacity(target: DesktopLyricOpacityTarget, event: Event): Promise<void> {
  previewOpacity(target, event)
  const value = draftOpacity[target]
  if (value === null) return
  const revision = opacityRevisions[target]
  const key = target === 'text' ? 'desktopOpacity' : backgroundOpacityKey.value
  opacityError.value = ''
  try {
    const next = target === 'text' ? value : value / 100
    if (settings.value.lyrics[key] !== next) await store.update({ lyrics: { [key]: next } })
  } catch {
    opacityError.value = '不透明度保存失败'
  } finally {
    if (revision === opacityRevisions[target]) clearOpacityPreview(target)
  }
}

function setColor(
  key: 'desktopColorNormal' | 'desktopColorActive' | 'desktopStrokeColor',
  event: Event
): void {
  updateLyrics({ [key]: (event.target as HTMLInputElement).value })
}

function resetColors(): void {
  const defaults = DEFAULT_SETTINGS.lyrics
  updateLyrics({
    desktopColorNormal: defaults.desktopColorNormal,
    desktopColorActive: defaults.desktopColorActive,
    desktopStrokeColor: defaults.desktopStrokeColor
  })
}

function resetWindow(): void {
  updateLyrics({
    desktopX: null,
    desktopY: null,
    desktopWidth: DEFAULT_SETTINGS.lyrics.desktopWidth,
    desktopHeight: DEFAULT_SETTINGS.lyrics.desktopHeight
  })
}

function resetAll(): void {
  const {
    showTranslation: _showTranslation,
    showRomanization: _showRomanization,
    fontSize: _fontSize,
    font: _font,
    ...desktopDefaults
  } = DEFAULT_SETTINGS.lyrics
  void store.update({ lyrics: desktopDefaults })
}
</script>

<template>
  <dt id="desktop_lyric">桌面歌词</dt>

  <dd class="master-card">
    <div class="master-row">
      <div>
        <MxSwitch
          id="setting_dl_enable"
          :model-value="settings.lyrics.desktopEnabled"
          label="启用桌面歌词"
          @update:model-value="toggleDesktopLyric"
        />
        <p>悬浮显示当前歌词，所有样式修改都会立即同步到歌词窗口。</p>
      </div>
      <span class="status" :class="{ on: settings.lyrics.desktopEnabled }">
        {{ settings.lyrics.desktopEnabled ? '正在显示' : '已关闭' }}
      </span>
    </div>
  </dd>

  <dd>
    <h3 id="desktop_lyric_window">窗口行为</h3>
    <div class="font-row">
      <div>
        <span class="group-label">桌面歌词模式</span>
        <small>合并模式会在同一个桌面歌词窗口显示封面、曲目信息和播放控制。</small>
      </div>
      <BaseSelect
        id="setting_dl_mode"
        :model-value="settings.lyrics.desktopMode"
        :list="desktopModeList"
        @update:model-value="setDesktopMode"
      />
    </div>
    <div class="option-grid">
      <div class="option-item">
        <MxSwitch
          id="setting_dl_lock"
          :model-value="settings.lyrics.desktopLocked"
          label="锁定并允许点击穿透"
          @update:model-value="updateLyrics({ desktopLocked: $event as boolean })"
        />
        <small>解锁后可拖动歌词窗口右下角调整大小。</small>
      </div>
      <div class="option-item">
        <MxSwitch
          id="setting_dl_always_top"
          :model-value="settings.lyrics.desktopAlwaysOnTop"
          label="窗口置顶"
          @update:model-value="updateLyrics({ desktopAlwaysOnTop: $event as boolean })"
        />
        <small>保持歌词位于普通窗口上方。</small>
      </div>
      <div class="option-item">
        <MxSwitch
          id="setting_dl_always_top_loop"
          :model-value="settings.lyrics.desktopAlwaysOnTopLoop"
          :disabled="!settings.lyrics.desktopAlwaysOnTop"
          label="自动刷新置顶"
          @update:model-value="updateLyrics({ desktopAlwaysOnTopLoop: $event as boolean })"
        />
        <small>适用于会抢占置顶层级的程序。</small>
      </div>
      <div class="option-item">
        <MxSwitch
          id="setting_dl_taskbar"
          :model-value="settings.lyrics.desktopShowTaskbar"
          label="在任务栏显示"
          @update:model-value="updateLyrics({ desktopShowTaskbar: $event as boolean })"
        />
        <small>把桌面歌词作为独立窗口显示。</small>
      </div>
      <div class="option-item">
        <MxSwitch
          id="setting_dl_fullscreen_hide"
          :model-value="settings.lyrics.desktopFullscreenHide"
          label="主窗口全屏时隐藏"
          @update:model-value="updateLyrics({ desktopFullscreenHide: $event as boolean })"
        />
        <small>离开全屏后自动恢复。</small>
      </div>
      <div class="option-item">
        <MxSwitch
          id="setting_dl_pause_hide"
          :model-value="settings.lyrics.desktopPauseHide"
          label="暂停时淡出"
          @update:model-value="updateLyrics({ desktopPauseHide: $event as boolean })"
        />
        <small>鼠标移入未锁定窗口可临时显示。</small>
      </div>
      <div class="option-item">
        <MxSwitch
          id="setting_dl_lock_screen"
          :model-value="settings.lyrics.desktopLockScreen"
          label="限制在屏幕范围内"
          @update:model-value="updateLyrics({ desktopLockScreen: $event as boolean })"
        />
        <small>移动或缩放时不超出当前显示器。</small>
      </div>
      <div class="option-item">
        <MxSwitch
          id="setting_dl_hover_hide"
          :model-value="settings.lyrics.desktopHoverHide"
          label="鼠标划过时淡出"
          @update:model-value="updateLyrics({ desktopHoverHide: $event as boolean })"
        />
        <small>避免歌词挡住下方内容。</small>
      </div>
      <div class="option-item">
        <MxSwitch
          id="setting_dl_visualizer"
          :model-value="settings.lyrics.desktopAudioVisualization"
          label="显示实时音频频谱"
          @update:model-value="toggleAudioVisualization"
        />
        <small>由播放器的 Web Audio 频率数据实时驱动。</small>
      </div>
    </div>
  </dd>

  <dd>
    <h3 id="desktop_lyric_layout">排版与滚动</h3>
    <div class="setting-group">
      <span class="group-label">歌词方向</span>
      <div>
        <BaseCheckbox
          id="setting_dl_direction_horizontal"
          class="gap-left"
          name="setting_dl_direction"
          need
          value="horizontal"
          :model-value="settings.lyrics.desktopDirection"
          label="横向"
          @update:model-value="updateLyrics({ desktopDirection: $event as 'horizontal' })"
        />
        <BaseCheckbox
          id="setting_dl_direction_vertical"
          class="gap-left"
          name="setting_dl_direction"
          need
          value="vertical"
          :model-value="settings.lyrics.desktopDirection"
          label="竖排"
          @update:model-value="updateLyrics({ desktopDirection: $event as 'vertical' })"
        />
      </div>
    </div>
    <div class="setting-group">
      <span class="group-label">焦点行垂直位置</span>
      <div>
        <BaseCheckbox
          id="setting_dl_scroll_top"
          class="gap-left"
          name="setting_dl_scroll"
          need
          value="top"
          :model-value="settings.lyrics.desktopScrollAlign"
          label="靠上"
          @update:model-value="updateLyrics({ desktopScrollAlign: $event as 'top' })"
        />
        <BaseCheckbox
          id="setting_dl_scroll_center"
          class="gap-left"
          name="setting_dl_scroll"
          need
          value="center"
          :model-value="settings.lyrics.desktopScrollAlign"
          label="居中"
          @update:model-value="updateLyrics({ desktopScrollAlign: $event as 'center' })"
        />
      </div>
    </div>
    <div class="setting-group">
      <span class="group-label">文字水平对齐</span>
      <div>
        <BaseCheckbox
          v-for="item in [
            { id: 'left', label: '左对齐' },
            { id: 'center', label: '居中' },
            { id: 'right', label: '右对齐' }
          ]"
          :id="`setting_dl_align_${item.id}`"
          :key="item.id"
          class="gap-left"
          name="setting_dl_align"
          need
          :value="item.id"
          :model-value="settings.lyrics.desktopAlign"
          :label="item.label"
          @update:model-value="
            updateLyrics({ desktopAlign: $event as 'left' | 'center' | 'right' })
          "
        />
      </div>
    </div>
    <div class="option-grid compact">
      <MxSwitch
        id="setting_dl_delay_scroll"
        :model-value="settings.lyrics.desktopDelayScroll"
        label="舒缓延迟滚动"
        @update:model-value="updateLyrics({ desktopDelayScroll: $event as boolean })"
      />
      <MxSwitch
        id="setting_dl_ellipsis"
        :model-value="settings.lyrics.desktopEllipsis"
        label="长歌词只显示一行"
        @update:model-value="updateLyrics({ desktopEllipsis: $event as boolean })"
      />
      <MxSwitch
        id="setting_dl_zoom"
        :model-value="settings.lyrics.desktopZoomActive"
        label="放大当前播放行"
        @update:model-value="updateLyrics({ desktopZoomActive: $event as boolean })"
      />
    </div>
  </dd>

  <dd>
    <h3 id="desktop_lyric_typography">字体与层级</h3>
    <div class="font-row">
      <span class="group-label">桌面歌词字体</span>
      <BaseSelect
        :model-value="settings.lyrics.desktopFont"
        :list="fontList"
        @update:model-value="updateLyrics({ desktopFont: $event })"
      />
    </div>
    <div class="range-grid">
      <label class="range-item">
        <span
          >字号 <b>{{ settings.lyrics.desktopFontSize }} px</b></span
        >
        <input
          type="range"
          min="10"
          max="80"
          step="1"
          :value="settings.lyrics.desktopFontSize"
          @change="setNumber('desktopFontSize', $event, 10, 80)"
        />
      </label>
      <label class="range-item">
        <span
          >基础字重 <b>{{ settings.lyrics.desktopFontWeight }}</b></span
        >
        <input
          type="range"
          min="100"
          max="900"
          step="100"
          :value="settings.lyrics.desktopFontWeight"
          @change="setNumber('desktopFontWeight', $event, 100, 900)"
        />
      </label>
      <label class="range-item">
        <span
          >歌词间距 <b>{{ settings.lyrics.desktopLineGap }} px</b></span
        >
        <input
          type="range"
          min="0"
          max="72"
          step="1"
          :value="settings.lyrics.desktopLineGap"
          @change="setNumber('desktopLineGap', $event, 0, 72)"
        />
      </label>
      <label class="range-item">
        <span
          >歌词不透明度 <b>{{ textOpacity }}%</b></span
        >
        <input
          type="range"
          min="6"
          max="100"
          step="1"
          :value="textOpacity"
          @input="previewOpacity('text', $event)"
          @change="commitOpacity('text', $event)"
          @pointercancel="clearOpacityPreview('text')"
        />
      </label>
      <label class="range-item">
        <span
          >背景不透明度 <b>{{ backgroundOpacity }}%</b></span
        >
        <input
          type="range"
          min="0"
          max="100"
          step="1"
          :value="backgroundOpacity"
          @input="previewOpacity('background', $event)"
          @change="commitOpacity('background', $event)"
          @pointercancel="clearOpacityPreview('background')"
        />
      </label>
      <p v-if="opacityError" role="alert">{{ opacityError }}</p>
      <fieldset class="aurora-choice">
        <legend>极光背景</legend>
        <div class="aurora-options">
          <label v-for="mode in auroraModes" :key="mode.id">
            <input
              type="radio"
              name="desktop-lyric-aurora"
              :value="mode.id"
              :checked="settings.lyrics.desktopAurora === mode.id"
              @change="updateLyrics({ desktopAurora: mode.id })"
            />
            <span>{{ mode.label }}</span>
          </label>
        </div>
      </fieldset>
      <div
        ref="preview"
        class="lyric-preview desktop-lyric-surface"
        :class="{
          'gradient-bar': settings.lyrics.desktopGradientBar,
          'text-shadow': settings.lyrics.desktopShadowEnabled
        }"
        :data-aurora="previewMode"
        :style="previewStyle"
      >
        <AuroraCurrents
          v-if="previewMode !== 'off'"
          floating
          :static-scene="previewMode === 'static'"
          :paused="!previewVisible"
          :fps="settings.behavior.themeFps"
          :appearance="settings.appearance"
        />
        <span v-if="settings.lyrics.desktopScrollAlign === 'center'" class="preview-normal preview-before">
          光落在窗台上
        </span>
        <span class="preview-active">我把早晨留给你</span>
        <span class="preview-normal preview-after">风从海面吹过</span>
      </div>
      <label class="range-item">
        <span>背景圆角 <b>{{ settings.lyrics.desktopCornerRadius }} px</b></span>
        <input
          type="range"
          min="0"
          max="48"
          step="1"
          :value="settings.lyrics.desktopCornerRadius"
          @change="setNumber('desktopCornerRadius', $event, 0, 48)"
        />
      </label>
      <label class="range-item">
        <span
          >阴影水平偏移 <b>{{ settings.lyrics.desktopShadowX }} px</b></span
        >
        <input
          type="range"
          min="-12"
          max="12"
          step="1"
          :value="settings.lyrics.desktopShadowX"
          @change="setNumber('desktopShadowX', $event, -12, 12)"
        />
      </label>
      <label class="range-item">
        <span
          >阴影垂直偏移 <b>{{ settings.lyrics.desktopShadowY }} px</b></span
        >
        <input
          type="range"
          min="-12"
          max="12"
          step="1"
          :value="settings.lyrics.desktopShadowY"
          @change="setNumber('desktopShadowY', $event, -12, 12)"
        />
      </label>
      <label class="range-item">
        <span
          >阴影模糊 <b>{{ settings.lyrics.desktopShadowBlur }} px</b></span
        >
        <input
          type="range"
          min="0"
          max="24"
          step="1"
          :value="settings.lyrics.desktopShadowBlur"
          @change="setNumber('desktopShadowBlur', $event, 0, 24)"
        />
      </label>
      <label class="range-item">
        <span
          >阴影不透明度 <b>{{ Math.round(settings.lyrics.desktopShadowOpacity * 100) }}%</b></span
        >
        <input
          type="range"
          min="0"
          max="100"
          step="2"
          :value="settings.lyrics.desktopShadowOpacity * 100"
          @change="setNumber('desktopShadowOpacity', $event, 0, 1, 100)"
        />
      </label>
      <label class="range-item">
        <span
          >渐变底条宽度 <b>{{ settings.lyrics.desktopGradientWidth }}%</b></span
        >
        <input
          type="range"
          min="0"
          max="100"
          step="2"
          :value="settings.lyrics.desktopGradientWidth"
          @change="setNumber('desktopGradientWidth', $event, 0, 100)"
        />
      </label>
      <label class="range-item">
        <span
          >渐变底条浓度 <b>{{ Math.round(settings.lyrics.desktopGradientOpacity * 100) }}%</b></span
        >
        <input
          type="range"
          min="0"
          max="100"
          step="2"
          :value="settings.lyrics.desktopGradientOpacity * 100"
          @change="setNumber('desktopGradientOpacity', $event, 0, 1, 100)"
        />
      </label>
      <label class="range-item">
        <span
          >描边宽度 <b>{{ settings.lyrics.desktopStrokeWidth.toFixed(1) }} px</b></span
        >
        <input
          type="range"
          min="0"
          max="4"
          step="0.5"
          :value="settings.lyrics.desktopStrokeWidth"
          @change="setNumber('desktopStrokeWidth', $event, 0, 4)"
        />
      </label>
    </div>
    <div class="option-grid compact weight-options aurora-divider">
      <MxSwitch
        id="setting_dl_bold_syllable"
        :model-value="settings.lyrics.desktopBoldSyllable"
        label="加粗逐字歌词"
        @update:model-value="updateLyrics({ desktopBoldSyllable: $event as boolean })"
      />
      <MxSwitch
        id="setting_dl_bold_line"
        :model-value="settings.lyrics.desktopBoldLine"
        label="加粗逐行歌词"
        @update:model-value="updateLyrics({ desktopBoldLine: $event as boolean })"
      />
      <MxSwitch
        id="setting_dl_bold_extended"
        :model-value="settings.lyrics.desktopBoldExtended"
        label="加粗翻译和音译"
        @update:model-value="updateLyrics({ desktopBoldExtended: $event as boolean })"
      />
      <MxSwitch
        id="setting_dl_shadow"
        :model-value="settings.lyrics.desktopShadowEnabled"
        label="显示文字阴影"
        @update:model-value="updateLyrics({ desktopShadowEnabled: $event as boolean })"
      />
      <MxSwitch
        id="setting_dl_gradient_bar"
        :model-value="settings.lyrics.desktopGradientBar"
        label="显示黑色渐变底条"
        @update:model-value="updateLyrics({ desktopGradientBar: $event as boolean })"
      />
    </div>
  </dd>

  <dd>
    <h3 id="desktop_lyric_color">歌词颜色</h3>
    <div class="color-grid">
      <label class="color-item">
        <input
          type="color"
          :value="settings.lyrics.desktopColorNormal"
          @input="setColor('desktopColorNormal', $event)"
        />
        <span>未播放歌词</span>
        <code>{{ settings.lyrics.desktopColorNormal }}</code>
      </label>
      <label class="color-item">
        <input
          type="color"
          :value="settings.lyrics.desktopColorActive"
          @input="setColor('desktopColorActive', $event)"
        />
        <span>已播放歌词</span>
        <code>{{ settings.lyrics.desktopColorActive }}</code>
      </label>
      <label class="color-item">
        <input
          type="color"
          :value="settings.lyrics.desktopStrokeColor"
          @input="setColor('desktopStrokeColor', $event)"
        />
        <span>文字描边</span>
        <code>{{ settings.lyrics.desktopStrokeColor }}</code>
      </label>
    </div>

    <div class="button-row">
      <BaseBtn min outline @click="resetColors">恢复默认颜色</BaseBtn>
    </div>
  </dd>

  <dd>
    <h3 id="desktop_lyric_reset">重置</h3>
    <div class="reset-row">
      <div>
        <strong>窗口位置与尺寸</strong>
        <p>恢复为屏幕底部居中的 640 × 180 窗口。</p>
      </div>
      <BaseBtn min @click="resetWindow">重置窗口</BaseBtn>
    </div>
    <div class="reset-row aurora-divider">
      <div>
        <strong>全部桌面歌词设置</strong>
        <p>恢复窗口行为、排版、字体和颜色，并关闭桌面歌词。</p>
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
  margin: 5px 0 0 25px;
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
.option-grid.compact {
  margin-top: 17px;
  grid-template-columns: repeat(3, minmax(0, 1fr));
}
.option-item {
  min-width: 0;
  padding: 7px 9px;
  border-radius: 8px;
  transition: none;
}
.option-item:hover {
  background: var(--color-primary-background);
}
.option-item small {
  display: block;
  margin: 1px 0 0 25px;
  color: var(--color-font-label);
  font-size: 9px;
  line-height: 1.35;
}
.setting-group,
.font-row {
  display: flex;
  align-items: center;
  min-height: 38px;
  gap: 22px;
}
.setting-group + .setting-group {
  margin-top: 8px;
}
.group-label {
  flex: 0 0 92px;
  color: var(--color-font-label);
  font-size: 11px;
  font-weight: 550;
}
.font-row {
  margin-bottom: 18px;
}
.range-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 18px 28px;
}
.range-item {
  min-width: 0;
}
.range-item > span {
  display: flex;
  justify-content: space-between;
  margin-bottom: 9px;
  color: var(--color-font-label);
  font-size: 10px;
}
.range-item b {
  color: var(--color-font);
  font-size: 10px;
  font-weight: 650;
  font-variant-numeric: tabular-nums;
}
.range-item input {
  width: 100%;
}
.aurora-choice {
  min-width: 0;
  margin: 0;
  padding: 0;
  border: 0;
}
.aurora-choice legend {
  margin-bottom: 9px;
  padding: 0;
  color: var(--color-font-label);
  font-size: 10px;
}
.aurora-options {
  display: inline-grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  max-width: 100%;
  border: 1px solid var(--color-border);
  border-radius: 8px;
}
.aurora-options label {
  position: relative;
  min-width: 0;
  color: var(--color-font);
  text-align: center;
}
.aurora-options input {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  margin: 0;
  opacity: 0;
  cursor: pointer;
}
.aurora-options span {
  display: block;
  padding: 5px 8px;
  border-radius: 6px;
  font-size: 12px;
  line-height: 16px;
}
.aurora-options input:checked + span {
  color: var(--color-primary-font);
  background: var(--color-primary-background);
}
.aurora-options input:focus-visible + span {
  outline: 2px solid var(--color-focus-ring, var(--color-primary));
  outline-offset: -2px;
}
.weight-options {
  padding-top: 16px;
  border-top: 1px solid var(--color-border);
}
.color-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px;
}
.color-item {
  display: grid;
  grid-template-columns: 36px 1fr;
  grid-template-rows: auto auto;
  align-items: center;
  column-gap: 10px;
  padding: 10px;
  border: 1px solid var(--color-border);
  border-radius: 9px;
  cursor: pointer;
  background: color-mix(in srgb, var(--color-main-background) 92%, transparent);
}
.color-item input {
  grid-row: 1 / 3;
  width: 36px;
  height: 36px;
  padding: 0;
  border: 0;
  cursor: pointer;
}
.color-item span {
  font-size: 10px;
  font-weight: 600;
}
.color-item code {
  color: var(--color-font-label);
  font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
  font-size: 8px;
  text-transform: uppercase;
}
.lyric-preview {
  position: relative;
  grid-column: 1 / -1;
  min-height: 144px;
  overflow: hidden;
  color: var(--preview-normal);
}
.lyric-preview > span {
  position: absolute;
  z-index: 1;
  inset-inline: 20px;
  top: var(--preview-anchor);
  transform: translateY(-50%);
  opacity: var(--dl-text-opacity);
  white-space: nowrap;
  text-overflow: ellipsis;
  overflow: hidden;
}
.preview-active {
  color: var(--preview-active);
}
.lyric-preview .preview-normal {
  font-size: 0.87em;
  opacity: calc(var(--dl-text-opacity) * var(--dl-neighbor-opacity));
  filter: blur(var(--dl-neighbor-blur));
}
.lyric-preview .preview-before {
  top: calc(var(--preview-anchor) - var(--preview-line-spacing));
}
.lyric-preview .preview-after {
  top: calc(var(--preview-anchor) + var(--preview-line-spacing));
}
.lyric-preview.text-shadow > .preview-active {
  text-shadow: var(--dl-focus-shadow);
}
@media (prefers-contrast: more), (forced-colors: active) {
  .preview-normal {
    filter: none;
  }
}
.button-row {
  margin-top: 12px;
}
.reset-row + .reset-row {
  margin-top: 14px;
  padding-top: 14px;
  border-top: 1px solid var(--color-border);
}
.reset-row strong {
  font-size: 11px;
  font-weight: 650;
}
.reset-row p {
  margin-left: 0;
}

@media (max-width: 900px) {
  .option-grid,
  .range-grid {
    grid-template-columns: 1fr;
  }
  .option-grid.compact,
  .color-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}

/* 原生 type=range 统一为细圆角主题色轨道与小圆点（保留原生 DOM 与事件契约） */
input[type='range'] {
  appearance: none;
  -webkit-appearance: none;
  height: 6px;
  border-radius: 999px;
  background: color-mix(in srgb, var(--color-primary) 22%, rgba(128, 136, 145, 0.2));
  outline: none;
  cursor: pointer;
}
input[type='range']::-webkit-slider-thumb {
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
