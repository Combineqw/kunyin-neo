/**
 * 应用设置 Pinia store。
 * 负责从主进程读取/持久化设置，并将主题、字体、缩放和动画等外观副作用统一应用到主窗口 DOM。
 */
import { defineStore } from 'pinia'
import { ref } from 'vue'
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

/** 把外观类设置应用到 DOM（主题变量 + 字体 + 缩放）。幂等，可在任意变更后重放。 */
function applyAppearance(s: AppSettings): void {
  setCustomThemes(s.appearance.customThemes)
  // 必须在 applyTheme 之前：亮度档位参与色表计算
  setComfortLevel(s.appearance.comfortLevel ?? 'standard')
  setThemeFps(s.behavior.themeFps ?? null)
  applyTheme(s.appearance.themeId, s.appearance.lightThemeId, s.appearance.darkThemeId)
  applyAppFont(s.appearance.appFont)
  applyFontZoom(s.appearance.fontSize)
  applyAnimationPack(s.behavior.animationPackId, s.behavior.customAnimationPack)
  applyWindowSize(s.appearance.windowSize)
}

/** 同 lx-music-desktop 的 disableAnimation：关闭后即时停用全局 CSS 动画与过渡。 */
function applyBehavior(s: AppSettings): void {
  document.documentElement.classList.toggle('disable-animation', !s.behavior.showAnimation)
}

/**
 * 提供全局设置状态及其主进程持久化入口。
 *
 * @returns 设置响应式状态，以及加载和局部更新方法。
 */
export const useSettingsStore = defineStore('settings', () => {
  const settings = ref<AppSettings>(structuredClone(DEFAULT_SETTINGS))
  let unsubscribe: (() => void) | null = null

  /** 启动加载：拉取主进程设置、应用主题与字体，并订阅变更广播 */
  async function load(): Promise<void> {
    settings.value = await window.api.settings.get()
    applyAppearance(settings.value)
    applyBehavior(settings.value)
    if (!unsubscribe) {
      unsubscribe = window.api.settings.onChange((next) => {
        settings.value = next
        applyAppearance(next)
        applyBehavior(next)
      })
    }
  }

  /** 局部更新（持久化在主进程完成） */
  async function update(patch: DeepPartial<AppSettings>): Promise<void> {
    settings.value = await window.api.settings.set(patch)
    applyAppearance(settings.value)
    applyBehavior(settings.value)
  }

  return { settings, load, update }
})
