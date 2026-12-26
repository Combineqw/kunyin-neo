/**
 * Miuix 令牌运行时：向主进程请求 Rust 计算的令牌（`theme.miuixTokens` → N-API `uiMiuixTokens`），
 * 写入 `--mx-*` CSS 变量；原生不可用时回退 TS 参考实现。主题切换（data-theme / theme-dark）
 * 或减弱动效偏好变化时自动重算。
 */
import type { MiuixTokens, MiuixTokensRequest } from '@common'
import { fallbackMiuixTokens, miuixCssVariables } from './miuixTokens'

let lastTokens: MiuixTokens | null = null
let lastSource: 'rust' | 'fallback' | null = null
let observer: MutationObserver | null = null
let mediaQuery: MediaQueryList | null = null
let mediaListener: (() => void) | null = null
let reducedMotionReader: (() => boolean) | null = null
let scheduled = false

function isReducedMotion(): boolean {
  if (reducedMotionReader) {
    try {
      return reducedMotionReader()
    } catch {
      /* 回落到媒体查询 */
    }
  }
  try {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches
  } catch {
    return false
  }
}

export function currentMiuixTokens(): MiuixTokens | null {
  return lastTokens
}

export function currentMiuixSource(): 'rust' | 'fallback' | null {
  return lastSource
}

export function readEnvironmentMiuixRequest(): MiuixTokensRequest {
  const root = document.documentElement
  let primarySeed: string | undefined
  try {
    const value = getComputedStyle(root).getPropertyValue('--color-primary').trim()
    if (/^#[0-9a-fA-F]{6}$/.test(value)) primarySeed = value
    else {
      const m = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i.exec(value)
      if (m) {
        const toHex = (n: string): string => Math.min(255, Math.max(0, Number(n))).toString(16).padStart(2, '0')
        primarySeed = '#' + toHex(m[1]) + toHex(m[2]) + toHex(m[3])
      }
    }
  } catch {
    /* 取不到主色时用 Rust/TS 的内置种子 */
  }
  return {
    themeId: root.dataset.theme ?? '',
    dark: root.classList.contains('theme-dark'),
    density: 'comfortable',
    reducedMotion: isReducedMotion(),
    ...(primarySeed ? { primarySeed } : {})
  }
}

export async function applyMiuixTokens(
  request: MiuixTokensRequest = readEnvironmentMiuixRequest()
): Promise<MiuixTokens> {
  let native: MiuixTokens | null = null
  try {
    native = (await window.api?.theme?.miuixTokens?.(request)) ?? null
  } catch {
    native = null
  }
  const valid =
    native && native.style === 'miuix' && native.colors && native.metrics && native.motion
  const resolved = valid ? (native as MiuixTokens) : fallbackMiuixTokens(request)
  const vars = miuixCssVariables(resolved)
  const root = document.documentElement
  for (const name of Object.keys(vars)) root.style.setProperty(name, vars[name])
  lastTokens = resolved
  lastSource = valid ? 'rust' : 'fallback'
  return resolved
}

/** 监听根元素主题类名/主题 id 变化与减弱动效偏好，重算令牌。返回停止函数。 */
export function startMiuixEnvironmentSync(reducedMotion?: () => boolean): () => void {
  stopMiuixEnvironmentSync()
  reducedMotionReader = reducedMotion ?? null
  const root = document.documentElement
  const schedule = (): void => {
    if (scheduled) return
    scheduled = true
    requestAnimationFrame(() => {
      scheduled = false
      void applyMiuixTokens()
    })
  }
  observer = new MutationObserver(schedule)
  observer.observe(root, { attributes: true, attributeFilter: ['class', 'data-theme'] })
  try {
    mediaQuery = window.matchMedia('(prefers-reduced-motion: reduce)')
    mediaListener = schedule
    mediaQuery.addEventListener?.('change', mediaListener)
  } catch {
    mediaQuery = null
    mediaListener = null
  }
  void applyMiuixTokens()
  return stopMiuixEnvironmentSync
}

export function stopMiuixEnvironmentSync(): void {
  observer?.disconnect()
  observer = null
  if (mediaQuery && mediaListener) {
    try {
      mediaQuery.removeEventListener?.('change', mediaListener)
    } catch {
      /* ignore */
    }
  }
  mediaQuery = null
  mediaListener = null
  scheduled = false
}
