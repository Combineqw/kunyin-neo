<script setup lang="ts">
/**
 * Miuix 风格滑块（HyperOS 粗轨道 + 可按压放大的拇指）：度量/颜色/弹簧缓动来自 `--mx-*` 令牌。
 * 交互契约与现有设置页滑杆一致：拖动过程只发 update:modelValue（实时预览），
 * 松手（pointerup / 键盘步进）才发 change（落盘）。
 */
import { computed, ref } from 'vue'

const props = withDefaults(
  defineProps<{
    id?: string
    modelValue: number
    min?: number
    max?: number
    step?: number
    ariaLabel?: string
    disabled?: boolean
  }>(),
  { id: undefined, min: 0, max: 1, step: 0.01, ariaLabel: '', disabled: false }
)

const emit = defineEmits<{
  (e: 'update:modelValue', value: number): void
  (e: 'change', value: number): void
}>()

const track = ref<HTMLElement | null>(null)
const dragging = ref(false)
const dragValue = ref(props.modelValue)

const fraction = computed(() => {
  const span = props.max - props.min
  if (!(span > 0)) return 0
  const value = dragging.value ? dragValue.value : props.modelValue
  return Math.min(1, Math.max(0, (value - props.min) / span))
})
const percentText = computed(() => `${(fraction.value * 100).toFixed(1)}%`)

function clamp(value: number): number {
  return Math.min(props.max, Math.max(props.min, value))
}
function roundToStep(value: number): number {
  if (!(props.step > 0)) return value
  return props.min + Math.round((value - props.min) / props.step) * props.step
}
function valueFromPointer(event: PointerEvent): number {
  const el = track.value
  if (!el) return props.modelValue
  const rect = el.getBoundingClientRect()
  const ratio = rect.width > 0 ? Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width)) : 0
  return clamp(roundToStep(props.min + ratio * (props.max - props.min)))
}

function onPointerDown(event: PointerEvent): void {
  if (props.disabled) return
  event.preventDefault()
  dragging.value = true
  const target = event.currentTarget as HTMLElement
  try {
    target.setPointerCapture(event.pointerId)
  } catch {
    /* 某些环境不支持 pointer capture：仍可拖动 */
  }
  dragValue.value = valueFromPointer(event)
  emit('update:modelValue', dragValue.value)
}

function onPointerMove(event: PointerEvent): void {
  if (!dragging.value || props.disabled) return
  dragValue.value = valueFromPointer(event)
  emit('update:modelValue', dragValue.value)
}

function finish(event: PointerEvent): void {
  if (!dragging.value) return
  dragging.value = false
  const target = event.currentTarget as HTMLElement
  try {
    target.releasePointerCapture(event.pointerId)
  } catch {
    /* ignore */
  }
  const value = valueFromPointer(event)
  emit('update:modelValue', value)
  if (value !== props.modelValue) emit('change', value)
}

function onKeydown(event: KeyboardEvent): void {
  if (props.disabled) return
  const step = props.step > 0 ? props.step : (props.max - props.min) / 100
  let next = props.modelValue
  if (event.key === 'ArrowLeft' || event.key === 'ArrowDown') next = clamp(roundToStep(next - step))
  else if (event.key === 'ArrowRight' || event.key === 'ArrowUp') next = clamp(roundToStep(next + step))
  else if (event.key === 'Home') next = props.min
  else if (event.key === 'End') next = props.max
  else return
  event.preventDefault()
  if (next !== props.modelValue) {
    emit('update:modelValue', next)
    emit('change', next)
  }
}
</script>

<template>
  <div
    :id="id"
    class="mx-slider"
    :class="{ 'mx-disabled': disabled, 'mx-dragging': dragging }"
    role="slider"
    :tabindex="disabled ? -1 : 0"
    :aria-label="ariaLabel || undefined"
    :aria-valuemin="min"
    :aria-valuemax="max"
    :aria-valuenow="Number(modelValue.toFixed(3))"
    :aria-valuetext="percentText"
    :aria-disabled="disabled || undefined"
    @keydown="onKeydown"
  >
    <div
      ref="track"
      class="mx-slider-track"
      @pointerdown="onPointerDown"
      @pointermove="onPointerMove"
      @pointerup="finish"
      @pointercancel="finish"
    >
      <div class="mx-slider-fill" :style="{ transform: `scaleX(${fraction})` }" />
      <div class="mx-slider-thumb" :style="{ left: percentText }" />
    </div>
  </div>
</template>

<style scoped>
.mx-slider {
  display: flex;
  align-items: center;
  flex: 1 1 auto;
  min-width: 96px;
  min-height: var(--mx-slider-thumb-active);
  cursor: pointer;
  touch-action: none;
  outline: none;
}
.mx-slider:focus-visible .mx-slider-thumb {
  box-shadow: 0 0 0 3px var(--mx-color-primary-container);
}
.mx-disabled {
  opacity: 0.45;
  cursor: not-allowed;
}
.mx-slider-track {
  position: relative;
  flex: 1 1 auto;
  height: var(--mx-slider-track);
  border-radius: var(--mx-radius-pill);
  background: var(--mx-color-outline-variant);
}
.mx-slider-fill {
  position: absolute;
  inset: 0;
  border-radius: var(--mx-radius-pill);
  background: var(--mx-color-primary);
  transform-origin: left center;
  transition: transform var(--mx-dur-fast) var(--mx-ease-standard);
}
.mx-slider.mx-dragging .mx-slider-fill {
  transition: none;
}
.mx-slider-thumb {
  position: absolute;
  top: 50%;
  width: var(--mx-slider-thumb);
  height: var(--mx-slider-thumb);
  border-radius: 50%;
  background: var(--mx-color-primary);
  box-shadow: 0 1px 3px rgba(0, 0, 0, 0.3);
  transform: translate(-50%, -50%);
  transition:
    width var(--mx-dur-fast) var(--mx-ease-spring),
    height var(--mx-dur-fast) var(--mx-ease-spring),
    left var(--mx-dur-fast) var(--mx-ease-standard);
}
.mx-slider.mx-dragging .mx-slider-thumb,
.mx-slider:active:not(.mx-disabled) .mx-slider-thumb {
  width: var(--mx-slider-thumb-active);
  height: var(--mx-slider-thumb-active);
  transition:
    width var(--mx-dur-fast) var(--mx-ease-spring),
    height var(--mx-dur-fast) var(--mx-ease-spring);
}
</style>
