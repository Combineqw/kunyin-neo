/**
 * 窗口导航边界。
 *
 * 把「某个 URL 是否允许导航」与「某个 URL 是否允许交给系统打开」抽成纯函数，
 * 由主窗口、桌面歌词窗、迷你播放器共用；安装器只做事件接线。
 *
 * 约束：本文件不得 import 任何 Electron 运行时 API（只允许 `import type`），
 * 这样 scripts/window-boundary-tests.mjs 才能用 Node 的类型擦除直接跑真函数，
 * 而不是跑一份「测试专用副本」。
 */
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { BrowserWindow } from 'electron'

/** 判定策略。 */
export interface NavigationPolicy {
  /** 是否开发态（与 `is.dev` 同源）。 */
  isDev: boolean
  /** 开发态 dev server 地址（ELECTRON_RENDERER_URL）；非开发态传 null。 */
  devServerUrl?: string | null
  /** 生产页面根目录（打包后的 out/renderer 绝对路径）。 */
  rendererRoot: string
  /** 路径比较是否忽略大小写；缺省按平台（win32 忽略）。 */
  caseInsensitivePaths?: boolean
}

/** 单次判定结果；reason 会写进 diagnostic 便于排障。 */
export interface UrlVerdict {
  allowed: boolean
  reason: string
}

/** 安装器参数。 */
export interface WindowBoundaryOptions extends NavigationPolicy {
  /** 窗口标识，写进 diagnostic。 */
  windowLabel: string
  /** 把外链交给系统打开（生产传 shell.openExternal）。 */
  openExternal: (url: string) => unknown
  /** 诊断写入；主窗口复用 writeWindowDiagnostic。 */
  onDiagnostic: (event: string, details: Record<string, unknown>) => void
}

function allow(reason: string): UrlVerdict {
  return { allowed: true, reason }
}

function deny(reason: string): UrlVerdict {
  return { allowed: false, reason }
}

function shouldIgnorePathCase(option?: boolean): boolean {
  return option ?? process.platform === 'win32'
}

function normalizePath(value: string, caseInsensitive: boolean): string {
  const resolved = resolve(value)
  return caseInsensitive ? resolved.toLowerCase() : resolved
}

/**
 * 判断 target 是否落在 root 目录内（含 root 自身）。
 *
 * 用 resolve + relative 比对，而不是「字符串包含」：后者会把
 * /app/out/renderer-evil 误判成 /app/out/renderer 的子路径。
 *
 * @returns 在目录内返回 true。
 */
export function isPathInsideDirectory(
  root: string,
  target: string,
  caseInsensitive: boolean
): boolean {
  const rel = relative(normalizePath(root, caseInsensitive), normalizePath(target, caseInsensitive))
  if (rel === '') return true
  if (isAbsolute(rel)) return false
  return rel !== '..' && !rel.startsWith(`..${sep}`)
}

function parseUrl(targetUrl: unknown): URL | null {
  if (typeof targetUrl !== 'string') return null
  if (targetUrl.trim() === '') return null
  try {
    return new URL(targetUrl)
  } catch {
    return null
  }
}

/**
 * 判定一次页面导航（will-navigate / will-redirect）是否放行。
 *
 * 默认拒绝：只有「本应用自己的 file:// 页面」和「开发态 dev server 同源页面」放行，
 * 其余（任何 http/https 远端页、javascript:、data:、blob:、file:// 外部路径……）一律拒绝。
 *
 * @param targetUrl 目标 URL。
 * @param policy 判定策略。
 * @returns 判定结果。
 */
export function evaluateNavigation(targetUrl: unknown, policy: NavigationPolicy): UrlVerdict {
  const parsed = parseUrl(targetUrl)
  if (!parsed) return deny('empty-or-unparsable-url')
  // 带 userinfo 的 URL 一律拒绝：它既是钓鱼载体，也让「同源」判断变得难以阅读。
  if (parsed.username !== '' || parsed.password !== '') return deny('url-has-credentials')

  // URL 解析已把协议规范化成小写，这里再显式归一一次，避免依赖实现细节。
  const protocol = parsed.protocol.toLowerCase()
  const caseInsensitive = shouldIgnorePathCase(policy.caseInsensitivePaths)

  if (protocol === 'file:') {
    // file://server/share 是 UNC，file://localhost/ 才是本机；其余 host 一律拒绝。
    if (parsed.host !== '' && parsed.host !== 'localhost') return deny('file-url-remote-host')
    let filePath: string
    try {
      filePath = fileURLToPath(parsed)
    } catch {
      return deny('file-url-unresolvable')
    }
    if (!isPathInsideDirectory(policy.rendererRoot, filePath, caseInsensitive)) {
      return deny('file-url-outside-renderer')
    }
    return allow('app-file')
  }

  if (policy.isDev && policy.devServerUrl) {
    let devOrigin: string | null = null
    try {
      devOrigin = new URL(policy.devServerUrl).origin
    } catch {
      devOrigin = null
    }
    if (
      devOrigin !== null &&
      (protocol === 'http:' || protocol === 'https:') &&
      parsed.origin === devOrigin
    ) {
      return allow('dev-server-origin')
    }
  }

  return deny(`disallowed-url:${protocol}`)
}

/**
 * 判定一个外链是否可以交给系统默认程序打开。
 *
 * 只放行 http/https：file: 会把任意本地文件丢给默认关联程序（等价于一次 openPath），
 * mailto:/自定义协议会触发系统里注册的任意 handler，都不是本播放器需要的动作。
 *
 * @param targetUrl 目标 URL。
 * @returns 判定结果。
 */
export function evaluateExternalOpen(targetUrl: unknown): UrlVerdict {
  const parsed = parseUrl(targetUrl)
  if (!parsed) return deny('empty-or-unparsable-url')
  if (parsed.username !== '' || parsed.password !== '') return deny('url-has-credentials')

  const protocol = parsed.protocol.toLowerCase()
  if (protocol !== 'http:' && protocol !== 'https:') {
    return deny(`external-protocol-blocked:${protocol}`)
  }
  if (parsed.hostname === '') return deny('external-url-missing-host')
  return allow('external-http')
}

/**
 * 给一个窗口装上导航边界：拦截页面内跳转、服务端重定向与新窗口请求。
 *
 * @param win 目标窗口。
 * @param options 判定策略与诊断/外链回调。
 * @returns 无返回值。
 */
export function installWindowBoundary(win: BrowserWindow, options: WindowBoundaryOptions): void {
  const handleNavigation = (event: { preventDefault: () => void }, url: string): void => {
    const verdict = evaluateNavigation(url, options)
    if (verdict.allowed) return
    event.preventDefault()
    options.onDiagnostic('navigation-blocked', {
      window: options.windowLabel,
      url,
      reason: verdict.reason
    })
  }

  win.webContents.on('will-navigate', handleNavigation)
  win.webContents.on('will-redirect', handleNavigation)

  win.webContents.setWindowOpenHandler((details) => {
    const verdict = evaluateExternalOpen(details.url)
    if (!verdict.allowed) {
      options.onDiagnostic('window-open-blocked', {
        window: options.windowLabel,
        url: details.url,
        reason: verdict.reason
      })
      return { action: 'deny' }
    }
    options.onDiagnostic('window-open-external', {
      window: options.windowLabel,
      url: details.url,
      reason: verdict.reason
    })
    // shell.openExternal 返回 Promise，失败必须被消费，否则是未处理拒绝。
    const reportFailure = (error: unknown): void => {
      options.onDiagnostic('window-open-external-failed', {
        window: options.windowLabel,
        url: details.url,
        error: String(error)
      })
    }
    try {
      void Promise.resolve(options.openExternal(details.url)).catch(reportFailure)
    } catch (error) {
      reportFailure(error)
    }
    return { action: 'deny' }
  })
}
