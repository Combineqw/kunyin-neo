// 运行期主题注入。移植自 lx-music-desktop 的 setTheme/applyTheme 思路：
// 主题变量写入 <style> 的 :root 块；'auto' 时按系统深浅色在 light/dark 两主题间切换。
import {
  buildThemeColors,
  customToThemeDef,
  findTheme,
  THEMES,
  type CustomThemeConfig,
  type ThemeDef
} from './themes'
import { applyComfort, type ComfortLevel } from './comfort'
import { getSeasonalAuroraThemeId, SEASONAL_AURORA_AUTO_ID } from './seasons'
import { seasonalSceneStyles } from './seasonalScenes'

const STYLE_ID = 'theme-vars'

function setThemeVars(colors: Record<string, string>): void {
  let el = document.getElementById(STYLE_ID) as HTMLStyleElement | null
  const body = Object.entries(colors)
    .map(([k, v]) => `${k}:${v};`)
    .join('')
  if (el) {
    // 幂等：内容没变就不重写 textContent。重写会让 --background-image 的 url()
    // 被移除再解析，背景图短暂消失再出现（启动时二次 applyTheme 会触发）。
    if (el.textContent === `:root{${body}}`) return
  } else {
    el = document.createElement('style')
    el.id = STYLE_ID
    document.head.appendChild(el)
  }
  el.textContent = `:root{${body}}`
}

const darkQuery = window.matchMedia('(prefers-color-scheme: dark)')
const reducedMotionQuery = window.matchMedia('(prefers-reduced-motion: reduce)')

let currentId = 'green'
let currentLightId = 'green'
let currentDarkId = 'black'
let customThemes: ThemeDef[] = []
let customThemeSettings = ''
let comfortLevel: ComfortLevel = 'standard'
let appliedTheme: ThemeDef | undefined
let appliedComfort: ComfortLevel | undefined

let currentThemeFps: number | null = null
let requestedMotionProfile = ''
let motionRequest = 0

export function setThemeFps(fps: number | null): void {
  if (currentThemeFps === fps) return
  currentThemeFps = fps
  const root = document.documentElement
  root.classList.toggle('static-aurora', fps === 0)
  if (fps !== null && fps > 0) root.style.setProperty('--aurora-fps', String(Math.round(fps)))
  else root.style.removeProperty('--aurora-fps')
}

function applyNativeMotionProfile(themeId: string): void {
  const key = JSON.stringify([themeId, reducedMotionQuery.matches, currentThemeFps])
  if (requestedMotionProfile === key) return
  requestedMotionProfile = key
  const request = ++motionRequest
  void window.api.theme
    .motionProfile(themeId, reducedMotionQuery.matches, currentThemeFps)
    .then((profile) => {
      if (request !== motionRequest || !profile) return
      const root = document.documentElement
      root.style.setProperty('--aurora-motion-blur', `${profile.blurPx}px`)
      root.style.setProperty('--aurora-motion-opacity', String(profile.opacity))
      root.style.setProperty('--aurora-motion-frame-ms', `${profile.frameIntervalMs}ms`)
      const primaryDuration = profile.blobs[0]?.durationMs
      root.style.setProperty('--anim-dur-aurora', primaryDuration ? `${primaryDuration}ms` : '14s')
      root.classList.toggle('native-theme-motion', profile.enabled)
    })
    .catch(() => {
      if (request === motionRequest) requestedMotionProfile = ''
    })
}

function resolve(id: string): ThemeDef {
  const themeId =
    id === SEASONAL_AURORA_AUTO_ID
      ? getSeasonalAuroraThemeId()
      : id === 'auto'
        ? darkQuery.matches
          ? currentDarkId
          : currentLightId
        : id
  return (
    findTheme(themeId, customThemes) ??
    // 兜底：引用了不存在的主题（如已删除的自定义主题）时回落到默认深浅主题
    findTheme(darkQuery.matches ? 'black' : 'green', customThemes) ??
    THEMES[0]
  )
}

/** 应用主题。id 可为具体主题 id 或 'auto'（跟随系统深浅）。 */
export function applyTheme(id: string, lightId = currentLightId, darkId = currentDarkId): void {
  currentId = id
  currentLightId = lightId
  currentDarkId = darkId
  const theme = resolve(id)
  const root = document.documentElement
  if (theme !== appliedTheme || comfortLevel !== appliedComfort) {
    const colors = applyComfort(buildThemeColors(theme), comfortLevel, theme.isDark)
    const scene = theme.isCustom ? undefined : seasonalSceneStyles(theme.id)
    setThemeVars({ ...colors, ...scene })
    root.classList.toggle('theme-dark', theme.isDark)
    root.classList.toggle('aurora-tonal', Boolean(colors['--aurora-field']))
    root.classList.toggle('seasonal-scene', Boolean(scene))
    if (root.dataset.theme !== theme.id) root.dataset.theme = theme.id
    appliedTheme = theme
    appliedComfort = comfortLevel
  }
  root.classList.toggle('seasonal-theme', id === SEASONAL_AURORA_AUTO_ID)
  applyNativeMotionProfile(theme.id)
}

/** 记录界面亮度档位。只写状态不重放——调用方紧接着会 applyTheme，
 * 在这里再调一次会让启动时整张色表算两遍。与 setCustomThemes 的约定一致。 */
export function setComfortLevel(level: ComfortLevel): void {
  comfortLevel = level
}

/** 同步用户自定义主题列表（settings.appearance.customThemes 变更时调用） */
export function setCustomThemes(configs: CustomThemeConfig[]): void {
  const serialized = JSON.stringify(configs)
  if (serialized === customThemeSettings) return
  customThemeSettings = serialized
  customThemes = configs.map(customToThemeDef)
}

// 系统深浅变化时，若处于 auto 则重新应用
darkQuery.addEventListener('change', () => {
  if (currentId === 'auto') applyTheme('auto')
})
reducedMotionQuery.addEventListener('change', () => applyTheme(currentId))

// Refresh the date-bound seasonal choice at local midnight without requiring a restart.
let seasonalTimer: ReturnType<typeof setTimeout> | undefined
function scheduleSeasonalRefresh(): void {
  if (seasonalTimer) clearTimeout(seasonalTimer)
  const now = new Date()
  const next = new Date(now)
  next.setHours(24, 0, 0, 50)
  seasonalTimer = setTimeout(
    () => {
      if (currentId === SEASONAL_AURORA_AUTO_ID) applyTheme(SEASONAL_AURORA_AUTO_ID)
      scheduleSeasonalRefresh()
    },
    Math.max(1000, next.getTime() - now.getTime())
  )
}
scheduleSeasonalRefresh()

/** 首屏初始化（同步注入默认主题变量，避免无样式闪烁） */
export function initTheme(id = 'green'): void {
  applyTheme(id)
}

/** 当前已解析主题的背景图 URL（无则 null）。
 * 启动流程在显示窗口前预载它，避免窗口可见后图片才解码弹入。 */
export function currentBackgroundImageUrl(): string | null {
  const v = resolve(currentId).ext['--background-image']
  if (!v || v === 'none') return null
  const m = /^url\((?:"|')?(.*?)(?:"|')?\)$/.exec(v.trim())
  return m?.[1] || null
}
