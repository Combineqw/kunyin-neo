/**
 * 应用设置 Pinia store。
 * 负责从主进程读取/持久化设置，并将主题、字体、缩放和动画等外观副作用统一应用到主窗口 DOM。
 */
import { defineStore } from 'pinia'
import { ref, toRaw } from 'vue'
import { isEqual } from 'lodash-es'
import { DEFAULT_SETTINGS, type AppSettings, type DeepPartial } from '@common'
import { applyTheme, setComfortLevel, setCustomThemes, setThemeFps } from '../theme/apply'
import { applyAppFont } from '../composables/useFonts'
import { applyAnimationPack } from '../animation/apply'

/** 界面字体大小 → #app 整体缩放（本应用样式以 px 为主，html font-size 无效，用 zoom 实现 LX 的字体大小档位）。
 * 只写 --app-zoom 变量，实际 zoom 与尺寸反向补偿由 base.css 的 #app 规则处理，避免背景图溢出/底部露白。 */
function applyFontZoom(fontSize: number): void {
  document.documentElement.style.setProperty('--app-zoom', String(fontSize / 16))
}

// 上次已应用的窗口尺寸；仅在实际变化时才 setSize，避免覆盖用户手动拉伸的窗口
let lastWindowSize: { width: number; height: number } | null = null

/** 应用无级窗口尺寸：首次只记录不调用，之后仅在宽高确实变化时才调整窗口 */
function applyWindowSize(size: { width: number; height: number }): void {
  const last = lastWindowSize
  lastWindowSize = { width: size.width, height: size.height }
  if (!last || (last.width === size.width && last.height === size.height)) return
  void window.api.window.setSize(size.width, size.height)
}

/** 只应用实际改动，避免播放器设置等无关更新使整个窗口重新计算样式。 */
function applyAppearance(next: AppSettings, previous?: AppSettings): void {
  const appearance = next.appearance
  const oldAppearance = previous?.appearance
  const behavior = next.behavior
  const oldBehavior = previous?.behavior
  const themeListChanged = appearance.customThemes !== oldAppearance?.customThemes
  const comfortChanged = appearance.comfortLevel !== oldAppearance?.comfortLevel
  const fpsChanged = behavior.themeFps !== oldBehavior?.themeFps

  if (themeListChanged) setCustomThemes(appearance.customThemes)
  if (comfortChanged) setComfortLevel(appearance.comfortLevel ?? 'standard')
  if (fpsChanged) setThemeFps(behavior.themeFps ?? null)
  if (
    themeListChanged ||
    comfortChanged ||
    fpsChanged ||
    appearance.themeId !== oldAppearance?.themeId ||
    appearance.lightThemeId !== oldAppearance?.lightThemeId ||
    appearance.darkThemeId !== oldAppearance?.darkThemeId
  ) {
    applyTheme(appearance.themeId, appearance.lightThemeId, appearance.darkThemeId)
  }
  if (appearance.appFont !== oldAppearance?.appFont) applyAppFont(appearance.appFont)
  if (appearance.fontSize !== oldAppearance?.fontSize) applyFontZoom(appearance.fontSize)
  if (
    behavior.animationPackId !== oldBehavior?.animationPackId ||
    (behavior.animationPackId === 'custom' &&
      !isEqual(behavior.customAnimationPack, oldBehavior?.customAnimationPack))
  ) {
    applyAnimationPack(behavior.animationPackId, behavior.customAnimationPack)
  }
  if (!isEqual(appearance.windowSize, oldAppearance?.windowSize))
    applyWindowSize(appearance.windowSize)
  if (behavior.showAnimation !== oldBehavior?.showAnimation) {
    document.documentElement.classList.toggle('disable-animation', !behavior.showAnimation)
  }
}

/**
 * 提供全局设置状态及其主进程持久化入口。
 *
 * @returns 设置响应式状态，以及加载和局部更新方法。
 */
export const useSettingsStore = defineStore('settings', () => {
  const settings = ref<AppSettings>(structuredClone(DEFAULT_SETTINGS))
  let unsubscribe: (() => void) | null = null
  let broadcasts = 0
  let initialized = false

  function applySettings(next: AppSettings): void {
    const previous = toRaw(settings.value)
    if (initialized && isEqual(previous, next)) return

    // IPC returns whole snapshots. Reuse unchanged sections so their computed
    // values and watchers are not invalidated by unrelated updates.
    const snapshot = { ...next }
    for (const key of Object.keys(snapshot) as (keyof AppSettings)[]) {
      if (isEqual(previous[key], snapshot[key])) Object.assign(snapshot, { [key]: previous[key] })
    }
    if (
      snapshot.appearance !== previous.appearance &&
      isEqual(previous.appearance.customThemes, snapshot.appearance.customThemes)
    ) {
      snapshot.appearance = {
        ...snapshot.appearance,
        customThemes: previous.appearance.customThemes
      }
    }

    settings.value = snapshot
    applyAppearance(snapshot, initialized ? previous : undefined)
    initialized = true
  }

  /** 启动加载：读取设置，并订阅后续广播。 */
  async function load(): Promise<void> {
    if (!unsubscribe) {
      unsubscribe = window.api.settings.onChange((next) => {
        broadcasts++
        applySettings(next)
      })
    }
    const before = broadcasts
    const next = await window.api.settings.get()
    if (before === broadcasts) applySettings(next)
  }

  /** 局部更新（持久化在主进程完成） */
  async function update(patch: DeepPartial<AppSettings>): Promise<void> {
    const before = broadcasts
    const next = await window.api.settings.set(patch)
    // Electron broadcasts each committed snapshot before replying to its caller.
    // The reply remains the fallback for hosts without a settings broadcast.
    if (before === broadcasts) applySettings(next)
  }

  return { settings, load, update }
})
