/**
 * 桌面歌词悬浮窗。
 *
 * 窗口行为参照 lx-music-desktop 的 winLyric：透明无边框、锁定穿透、可缩放、
 * 置顶刷新、任务栏切换、位置尺寸持久化与屏幕边界限制；歌词渲染继续使用坤音的
 * music-lyric-player 动画栈。
 */
import { BrowserWindow, ipcMain, screen, shell, type Rectangle } from 'electron'
import { join } from 'node:path'
import { is } from '@electron-toolkit/utils'
import { IpcChannels, type AppSettings, type DesktopLyricState, type MiniPlayerCommand } from '@common'
import { getSettings, updateSettings } from '../../store/settings'
import { getMainWindow } from '../../windows/main'
import { appEvent } from '../../core/events'
import { sendToAllRenderers } from '../../ipc/helpers'
import { installWindowBoundary } from '../../windows/navigation-guard'

let lyricWindow: BrowserWindow | null = null
/** 首次绘制前保留已收到的快照。 */
let lastState: DesktopLyricState | null = null
let saveBoundsTimer: ReturnType<typeof setTimeout> | null = null
let alwaysOnTopTimer: ReturnType<typeof setInterval> | null = null
let resizeStart: { bounds: Rectangle; maxWidth: number; maxHeight: number } | null = null

const DEFAULT_WIDTH = 640
const DEFAULT_HEIGHT = 180
const MIN_WIDTH = 320
const MIN_HEIGHT = 112

function normalizeSize(value: number, fallback: number, min: number): number {
  return Math.max(min, Number.isFinite(value) ? Math.round(value) : fallback)
}

function keepInDisplay(bounds: Rectangle): Rectangle {
  const display = screen.getDisplayMatching(bounds)
  const area = display.workArea
  const width = Math.min(Math.max(bounds.width, MIN_WIDTH), area.width)
  const height = Math.min(Math.max(bounds.height, MIN_HEIGHT), area.height)
  return {
    width,
    height,
    x: Math.min(Math.max(bounds.x, area.x), area.x + area.width - width),
    y: Math.min(Math.max(bounds.y, area.y), area.y + area.height - height)
  }
}

function initialBounds(settings: AppSettings): Rectangle {
  const s = settings.lyrics
  const width = normalizeSize(s.desktopWidth, DEFAULT_WIDTH, MIN_WIDTH)
  const height = normalizeSize(s.desktopHeight, DEFAULT_HEIGHT, MIN_HEIGHT)
  const area = screen.getPrimaryDisplay().workArea
  // 兼容早期以 -1/-1 表示“未设置”的配置；其他负坐标仍可用于左侧副屏。
  const hasStoredPosition =
    s.desktopX != null && s.desktopY != null && !(s.desktopX === -1 && s.desktopY === -1)
  const bounds: Rectangle = {
    width,
    height,
    x: hasStoredPosition ? s.desktopX! : Math.round(area.x + (area.width - width) / 2),
    y: hasStoredPosition ? s.desktopY! : area.y + area.height - height - 80
  }
  return s.desktopLockScreen ? keepInDisplay(bounds) : bounds
}

function clearAlwaysOnTopLoop(): void {
  if (!alwaysOnTopTimer) return
  clearInterval(alwaysOnTopTimer)
  alwaysOnTopTimer = null
}

function applyAlwaysOnTop(settings: AppSettings): void {
  clearAlwaysOnTopLoop()
  const win = lyricWindow
  if (!win || win.isDestroyed()) return
  const { desktopAlwaysOnTop, desktopAlwaysOnTopLoop } = settings.lyrics
  win.setAlwaysOnTop(desktopAlwaysOnTop, 'screen-saver')
  if (!desktopAlwaysOnTop || !desktopAlwaysOnTopLoop || !isLyricVisible(win)) return
  alwaysOnTopTimer = setInterval(() => {
    if (!isLyricVisible(win)) {
      clearAlwaysOnTopLoop()
      return
    }
    win.setAlwaysOnTop(true, 'screen-saver')
  }, 500)
}

function persistBounds(): void {
  if (resizeStart) return
  if (saveBoundsTimer) clearTimeout(saveBoundsTimer)
  saveBoundsTimer = setTimeout(saveBounds, 350)
}

function saveBounds(): void {
  if (saveBoundsTimer) clearTimeout(saveBoundsTimer)
  saveBoundsTimer = null
  if (!lyricWindow || lyricWindow.isDestroyed()) return
  const { x, y, width, height } = lyricWindow.getBounds()
  const s = getSettings().lyrics
  if (s.desktopX === x && s.desktopY === y && s.desktopWidth === width && s.desktopHeight === height)
    return
  updateSettings({ lyrics: { desktopX: x, desktopY: y, desktopWidth: width, desktopHeight: height } })
}

function applyWindowBehavior(settings: AppSettings): void {
  const win = lyricWindow
  if (!win || win.isDestroyed()) return
  const s = settings.lyrics

  win.setResizable(process.platform === 'linux' && !s.desktopLocked)
  win.setIgnoreMouseEvents(s.desktopLocked, { forward: true })
  win.setSkipTaskbar(!s.desktopShowTaskbar)
  applyAlwaysOnTop(settings)

  if (resizeStart) {
    if (s.desktopLocked) {
      resizeStart = null
      saveBounds()
    }
    return
  }
  const current = win.getBounds()
  let target: Rectangle =
    s.desktopX == null || s.desktopY == null
      ? initialBounds(settings)
      : {
          x: s.desktopX,
          y: s.desktopY,
          width: normalizeSize(s.desktopWidth, current.width, MIN_WIDTH),
          height: normalizeSize(s.desktopHeight, current.height, MIN_HEIGHT)
        }
  if (s.desktopLockScreen) target = keepInDisplay(target)
  if (
    current.x !== target.x ||
    current.y !== target.y ||
    current.width !== target.width ||
    current.height !== target.height
  ) {
    win.setBounds(target)
  }
}

function isMainWindowFullscreen(): boolean {
  const win = getMainWindow()
  return !!win && !win.isDestroyed() && win.isFullScreen()
}

function shouldHideForFullscreen(settings: AppSettings): boolean {
  return settings.lyrics.desktopFullscreenHide && isMainWindowFullscreen()
}

function createLyricWindow(): BrowserWindow {
  if (lyricWindow && !lyricWindow.isDestroyed()) return lyricWindow

  const settings = getSettings()
  const s = settings.lyrics
  const bounds = initialBounds(settings)
  const win = new BrowserWindow({
    ...bounds,
    minWidth: MIN_WIDTH,
    minHeight: MIN_HEIGHT,
    useContentSize: true,
    frame: false,
    // Linux 缺少合成器时透明窗口不可靠，维持功能但使用不透明深色底降级。
    transparent: process.platform !== 'linux',
    backgroundColor: process.platform === 'linux' ? '#171918' : '#00000000',
    resizable: process.platform === 'linux' && !s.desktopLocked,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    roundedCorners: false,
    skipTaskbar: !s.desktopShowTaskbar,
    alwaysOnTop: s.desktopAlwaysOnTop,
    hasShadow: false,
    focusable: true,
    show: false,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: false,
      backgroundThrottling: false
    }
  })

  // 导航边界：本窗口加载同源本地页面，页面内跳转/服务端重定向一律默认拒绝，
  // 外链只放行 http/https 并交给系统浏览器（原先这里没有任何 window.open 守卫）。
  installWindowBoundary(win, {
    windowLabel: 'desktop-lyric',
    isDev: is.dev,
    devServerUrl: process.env['ELECTRON_RENDERER_URL'] ?? null,
    rendererRoot: join(__dirname, '../renderer'),
    openExternal: (url: string): Promise<void> => shell.openExternal(url),
    onDiagnostic: (event: string, details: Record<string, unknown>): void => {
      console.error('[desktop-lyric]', event, details)
    }
  })

  if (is.dev && process.env['ELECTRON_RENDERER_URL']) {
    // 修复: 独立窗口加载失败会 reject；显式记录以避免未处理 Promise 拒绝。
    void win.loadURL(`${process.env['ELECTRON_RENDERER_URL']}/desktop-lyrics.html`).catch((error) => {
      console.error('[desktop-lyric] loadURL rejected', error)
    })
  } else {
    // 修复: 打包后的歌词入口加载失败也必须被消费，防止主进程静默拒绝。
    void win.loadFile(join(__dirname, '../renderer/desktop-lyrics.html')).catch((error) => {
      console.error('[desktop-lyric] loadFile rejected', error)
    })
  }

  win.once('ready-to-show', () => {
    applyWindowBehavior(getSettings())
    if (!shouldHideForFullscreen(getSettings())) win.showInactive()
    sendLyricState(win)
  })
  win.webContents.on('did-finish-load', () => sendLyricState(win))

  const onVisibility = (): void => notifyLyricVisibility(win)
  win.on('show', onVisibility)
  win.on('hide', onVisibility)
  win.on('minimize', onVisibility)
  win.on('restore', onVisibility)
  win.on('move', persistBounds)
  win.on('resize', persistBounds)
  win.on('close', () => {
    if (resizeStart || saveBoundsTimer) saveBounds()
    resizeStart = null
  })
  win.on('closed', () => {
    if (saveBoundsTimer) clearTimeout(saveBoundsTimer)
    saveBoundsTimer = null
    clearAlwaysOnTopLoop()
    lyricWindow = null
    lastState = null
    sendVisibilityToMain(false)
  })

  lyricWindow = win
  return win
}

/**
 * 创建或显示桌面歌词悬浮窗。
 *
 * @returns 无返回值；已有窗口会被复用以保留最后歌词状态。
 */
export function showDesktopLyric(): void {
  const win = createLyricWindow()
  if (win.isVisible()) return
  if (win.isMinimized()) win.restore()
  win.showInactive()
}

/**
 * 关闭桌面歌词悬浮窗并释放窗口级定时器。
 *
 * @returns 无返回值。
 */
export function hideDesktopLyric(): void {
  if (lyricWindow && !lyricWindow.isDestroyed()) lyricWindow.close()
  lyricWindow = null
  clearAlwaysOnTopLoop()
}

function syncDesktopLyricWindow(settings = getSettings()): void {
  if (!settings.lyrics.desktopEnabled) {
    hideDesktopLyric()
    return
  }
  if (shouldHideForFullscreen(settings)) {
    lyricWindow?.hide()
    return
  }
  showDesktopLyric()
  applyWindowBehavior(settings)
}

function commitLyricSettings(patch: Partial<AppSettings['lyrics']>): AppSettings {
  const next = updateSettings({ lyrics: patch })
  sendToAllRenderers(IpcChannels.SETTINGS_CHANGED, next)
  appEvent.emit('settings-updated', next)
  return next
}

const EXTENDED_LYRIC_COMMANDS: ReadonlySet<string> = new Set([
  'favorite',
  'playmode',
  'volumedown',
  'volumeup',
  'volume',
  'seek',
  'togglemute'
])

function sendCommand(command: MiniPlayerCommand, payload?: number): void {
  const mainWindow = getMainWindow()
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(IpcChannels.MEDIA_COMMAND, command, payload)
  }
}

function sendLyricState(win: BrowserWindow): void {
  if (!lastState || !isLyricVisible(win)) return
  win.webContents.send(IpcChannels.DESKTOP_LYRIC_STATE, {
    ...lastState,
    windowVisible: true
  })
}

function isLyricVisible(win = lyricWindow): boolean {
  return !!win && !win.isDestroyed() && win.isVisible() && !win.isMinimized()
}

function notifyLyricVisibility(win: BrowserWindow): void {
  const visible = isLyricVisible(win)
  if (visible) {
    applyAlwaysOnTop(getSettings())
  } else {
    clearAlwaysOnTopLoop()
    lastState = null
  }
  if (!win.isDestroyed()) win.webContents.send(IpcChannels.DESKTOP_LYRIC_VISIBILITY, visible)
  sendVisibilityToMain(visible)
}

function sendVisibilityToMain(visible: boolean): void {
  const win = getMainWindow()
  if (win && !win.isDestroyed()) win.webContents.send(IpcChannels.DESKTOP_LYRIC_VISIBILITY, visible)
}

export function toggleDesktopLyric(enabled: boolean): void {
  commitLyricSettings({ desktopEnabled: enabled })
}

/** 注册 IPC + 按设置同步窗口状态。app ready 后调用。 */
export function registerDesktopLyricModule(): void {
  ipcMain.handle(IpcChannels.DESKTOP_LYRIC_TOGGLE, (_e, enabled: boolean) => {
    toggleDesktopLyric(enabled)
  })

  // 主窗口推状态 → 缓存 + 转发歌词窗
  ipcMain.handle(IpcChannels.DESKTOP_LYRIC_VISIBILITY, () => isLyricVisible())
  ipcMain.on(IpcChannels.DESKTOP_LYRIC_PUSH, (event, state: DesktopLyricState) => {
    if (event.sender !== getMainWindow()?.webContents || !lyricWindow || !isLyricVisible()) return
    lastState = state
    sendLyricState(lyricWindow)
  })

  ipcMain.on(
    IpcChannels.DESKTOP_LYRIC_PREVIEW_OPACITY,
    (event, value: unknown, target: unknown = 'background') => {
      if (event.sender !== getMainWindow()?.webContents || !lyricWindow || lyricWindow.isDestroyed())
        return
      if (value !== null && (typeof value !== 'number' || !Number.isFinite(value))) return
      if (target !== 'background' && target !== 'text') return
      const opacity =
        value === null ? null : Math.max(target === 'text' ? 6 : 0, Math.min(100, value))
      lyricWindow.webContents.send(IpcChannels.DESKTOP_LYRIC_PREVIEW_OPACITY, opacity, target)
    }
  )

  ipcMain.on(IpcChannels.DESKTOP_LYRIC_SET_LOCK, (_e, locked: boolean) => {
    commitLyricSettings({ desktopLocked: locked })
  })

  ipcMain.on(IpcChannels.DESKTOP_LYRIC_RESIZE, (event, phase: unknown, dx: unknown, dy: unknown) => {
    const win = lyricWindow
    if (!win || win.isDestroyed() || event.sender !== win.webContents) return
    if (phase === 'start') {
      const { desktopLocked, desktopLockScreen } = getSettings().lyrics
      if (desktopLocked) return
      if (saveBoundsTimer) clearTimeout(saveBoundsTimer)
      saveBoundsTimer = null
      const bounds = win.getBounds()
      const area = screen.getDisplayMatching(bounds).workArea
      resizeStart = {
        bounds,
        maxWidth: Math.max(MIN_WIDTH, desktopLockScreen ? area.x + area.width - bounds.x : area.width),
        maxHeight: Math.max(MIN_HEIGHT, desktopLockScreen ? area.y + area.height - bounds.y : area.height)
      }
      return
    }
    const start = resizeStart
    if (!start || (phase !== 'move' && phase !== 'end')) return
    if (typeof dx === 'number' && typeof dy === 'number' && Number.isFinite(dx) && Number.isFinite(dy)) {
      const { bounds, maxWidth, maxHeight } = start
      const width = Math.min(maxWidth, Math.max(MIN_WIDTH, bounds.width + Math.round(dx)))
      const height = Math.min(maxHeight, Math.max(MIN_HEIGHT, bounds.height + Math.round(dy)))
      const current = win.getBounds()
      if (current.width !== width || current.height !== height) win.setBounds({ ...bounds, width, height })
    }
    if (phase === 'end') {
      resizeStart = null
      saveBounds()
    }
  })

  ipcMain.on(IpcChannels.DESKTOP_LYRIC_COMMAND, (_e, command: MiniPlayerCommand, payload?: unknown) => {
    if (command === 'playpause' || command === 'next' || command === 'prev') {
      sendCommand(command)
      return
    }
    if (typeof command !== 'string' || !EXTENDED_LYRIC_COMMANDS.has(command)) return
    const numeric = typeof payload === 'number' && Number.isFinite(payload) ? payload : undefined
    if ((command === 'seek' || command === 'volume') && numeric === undefined) return
    sendCommand(command, numeric)
  })

  appEvent.on('settings-updated', syncDesktopLyricWindow)
  appEvent.on('main-window-created', (win) => {
    const sync = (): void => syncDesktopLyricWindow()
    win.on('enter-full-screen', sync)
    win.on('leave-full-screen', sync)
    win.on('enter-html-full-screen', sync)
    win.on('leave-html-full-screen', sync)
    win.on('closed', hideDesktopLyric)
  })
  appEvent.on('app-inited', () => syncDesktopLyricWindow())
}
