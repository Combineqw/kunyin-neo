<script setup lang="ts">
/**
 * Miuix 风格开关（HyperOS 果冻回弹）：尺寸、颜色、时长、缓动全部来自 Rust 计算的 `--mx-*` 令牌，
 * 组件内不写死任何数值。语义等价于布尔复选框：role="switch" + aria-checked，键盘 Enter/Space 可切换。
 */
const props = withDefaults(
  defineProps<{
    /** 用于 <label for> 关联与测试定位 */
    id: string
    modelValue: boolean
    label?: string
    ariaLabel?: string
    disabled?: boolean
  }>(),
  { label: '', ariaLabel: '', disabled: false }
)

const emit = defineEmits<{
  (e: 'update:modelValue', value: boolean): void
  (e: 'change', value: boolean): void
}>()

function toggle(): void {
  if (props.disabled) return
  const next = !props.modelValue
  emit('update:modelValue', next)
  emit('change', next)
}
</script>

<template>
  <span class="mx-switch-field" :class="{ 'mx-disabled': disabled }">
    <button
      :id="id"
      type="button"
      class="mx-switch"
      :class="{ 'mx-on': modelValue }"
      role="switch"
      :aria-checked="modelValue"
      :aria-label="ariaLabel || label || undefined"
      :disabled="disabled"
      @click="toggle"
    >
      <span class="mx-switch-thumb" aria-hidden="true" />
    </button>
    <label v-if="label" :for="id" class="mx-switch-label">{{ label }}</label>
  </span>
</template>

<style scoped>
.mx-switch-field {
  display: inline-flex;
  align-items: center;
  gap: var(--mx-space-sm);
  min-width: 0;
  vertical-align: middle;
}
.mx-switch {
  position: relative;
  flex: none;
  width: var(--mx-switch-width);
  height: var(--mx-switch-height);
  padding: 0;
  border: none;
  border-radius: var(--mx-radius-pill);
  background: var(--mx-color-switch-track-off);
  box-shadow: inset 0 0 0 1px rgba(0, 0, 0, 0.03);
  cursor: pointer;
  -webkit-tap-highlight-color: transparent;
  transition:
    background-color var(--mx-dur-fast) var(--mx-ease-standard),
    box-shadow var(--mx-dur-fast) var(--mx-ease-standard);
}
.mx-switch.mx-on {
  background: var(--mx-color-switch-track-on);
  box-shadow: inset 0 0 0 1px rgba(0, 0, 0, 0.04);
}
.mx-switch:active:not(:disabled) {
  transform: scale(var(--mx-press-scale));
}
.mx-switch:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}
.mx-switch:focus-visible {
  outline: 2px solid var(--mx-color-primary);
  outline-offset: 2px;
}
.mx-switch-thumb {
  position: absolute;
  top: calc((var(--mx-switch-height) - var(--mx-switch-thumb)) / 2);
  left: calc((var(--mx-switch-height) - var(--mx-switch-thumb)) / 2);
  width: var(--mx-switch-thumb);
  height: var(--mx-switch-thumb);
  border-radius: var(--mx-radius-pill);
  background: var(--mx-color-switch-thumb);
  box-shadow:
    0 1px 3px rgba(15, 23, 42, 0.16),
    0 1px 1px rgba(15, 23, 42, 0.08);
  transition:
    transform var(--mx-dur-base) var(--mx-ease-spring),
    width var(--mx-dur-fast) var(--mx-ease-standard),
    left var(--mx-dur-fast) var(--mx-ease-standard);
}
.mx-switch.mx-on .mx-switch-thumb {
  transform: translateX(var(--mx-switch-travel));
}
.mx-switch:active:not(:disabled) .mx-switch-thumb {
  width: calc(var(--mx-switch-thumb) + 2px);
}
.mx-switch.mx-on:active:not(:disabled) .mx-switch-thumb {
  transform: translateX(calc(var(--mx-switch-travel) - 2px));
}
.mx-switch-label {
  font-size: 12px;
  font-weight: 500;
  color: var(--color-font, var(--mx-color-on-surface));
  cursor: pointer;
  user-select: none;
}
.mx-disabled .mx-switch-label {
  opacity: 0.55;
  cursor: not-allowed;
}
</style>