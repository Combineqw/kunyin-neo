import { BrowserWindow, ipcMain, screen, shell, type Rectangle } from 'electron'
import { join } from 'node:path'
import { is } from '@electron-toolkit/utils'
import {
  IpcChannels,
  type AppSettings,
  type MiniPlayerCommand,
  type MiniPlayerState
} from '@common'
import { appEvent } from '../../core/events'
import { sendToAllRenderers } from '../../ipc/helpers'
import { getSettings, updateSettings } from '../../store/settings'
import { getMainWindow, showMainWindow } from '../../windows/main'
import { installWindowBoundary } from '../../windows/navigation-guard'
import { resolveMiniPlayerCommand } from './protocol'

let miniPlayerWindow: BrowserWindow | null = null
let lastState: MiniPlayerState | null = null
let saveBoundsTimer: ReturnType<typeof setTimeout> | null = null
let alwaysOnTopTimer: ReturnType<typeof setInterval> | null = null

const MINI_PLAYER_SIZE = { width: 336, height: 72 }
const SNAP_DISTANCE = 14
const ALWAYS_ON_TOP_REFRESH_MS = 500

function keepInDisplay(bounds: Rectangle): Rectangle {
  const area = screen.getDisplayMatching(bounds).workArea
  const width = Math.min(bounds.width, area.width)
  const height = Math.min(bounds.height, area.height)
  return {
    x: Math.min(Math.max(bounds.x, area.x), area.x + area.width - width),
    y: Math.min(Math.max(bounds.y, area.y), area.y + area.height - height),
    width,
    height
  }
}

function initialBounds(settings: AppSettings): Rectangle {
  const area = screen.getPrimaryDisplay().workArea
  const { miniPlayerX, miniPlayerY } = settings.player
  const x = miniPlayerX ?? area.x + area.width - MINI_PLAYER_SIZE.width - 28
  const y = miniPlayerY ?? area.y + area.height - MINI_PLAYER_SIZE.height - 104
  return keepInDisplay({ x, y, ...MINI_PLAYER_SIZE })
}

function persistPosition(): void {
  const win = miniPlayerWindow
  if (!win || win.isDestroyed()) return
  if (saveBoundsTimer) clearTimeout(saveBoundsTimer)
  saveBoundsTimer = setTimeout(savePosition, 350)
}

function savePosition(): void {
  if (saveBoundsTimer) clearTimeout(saveBoundsTimer)
  saveBoundsTimer = null
  if (!miniPlayerWindow || miniPlayerWindow.isDestroyed()) return
  const { x, y } = miniPlayerWindow.getBounds()
  const { miniPlayerX, miniPlayerY } = getSettings().player
  if (miniPlayerX !== x || miniPlayerY !== y) {
    updateSettings({ player: { miniPlayerX: x, miniPlayerY: y } })
  }
}

function snapToDisplayEdge(win: BrowserWindow): void {
  const bounds = win.getBounds()
  const { workArea } = screen.getDisplayMatching(bounds)
  const right = workArea.x + workArea.width - bounds.width
  const bottom = workArea.y + workArea.height - bounds.height
  const snap = (value: number, start: number, end: number): number => {
    if (Math.abs(value - start) <= SNAP_DISTANCE) return start
    if (Math.abs(value - end) <= SNAP_DISTANCE) return end
    return value
  }
  const x = snap(bounds.x, workArea.x, right)
  const y = snap(bounds.y, workArea.y, bottom)
  if (x !== bounds.x || y !== bounds.y) win.setPosition(x, y)
}

function clearAlwaysOnTopLoop(): void {
  if (!alwaysOnTopTimer) return
  clearInterval(alwaysOnTopTimer)
  alwaysOnTopTimer = null
}

function isMainWindowFullscreen(): boolean {
  const win = getMainWindow()
  return !!win && !win.isDestroyed() && win.isFullScreen()
}

function shouldHideForFullscreen(settings = getSettings()): boolean {
  return settings.player.miniPlayerFullscreenHide && isMainWindowFullscreen()
}

/** 把设置投射到已创建的迷你窗口：置顶级别、任务栏显隐、鼠标穿透（锁定）、位置夹取。 */
function applyMiniPlayerBehavior(settings = getSettings()): void {
  const win = miniPlayerWindow
  if (!win || win.isDestroyed()) return
  const player = settings.player
  const alwaysOnTop = player.miniPlayerAlwaysOnTop !== false
  clearAlwaysOnTopLoop()
  win.setAlwaysOnTop(alwaysOnTop, 'screen-saver')
  if (alwaysOnTop && isMiniPlayerVisible(win)) {
    // 与桌面歌词相同的自动刷新置顶：防止其他程序把自己重新插到顶层之上
    alwaysOnTopTimer = setInterval(() => {
      if (!miniPlayerWindow || miniPlayerWindow.isDestroyed() || !isMiniPlayerVisible()) {
        clearAlwaysOnTopLoop()
        return
      }
      miniPlayerWindow.setAlwaysOnTop(true, 'screen-saver')
    }, ALWAYS_ON_TOP_REFRESH_MS)
  }
  const showTaskbar = player.miniPlayerShowTaskbar === true
  win.setSkipTaskbar(!showTaskbar)
  const locked = player.miniPlayerLocked === true
  try {
    // forward: 锁定/穿透时仍把鼠标移动转给渲染层，窗口内的悬停淡出与解锁按钮才可响应
    win.setIgnoreMouseEvents(locked, { forward: true })
  } catch {
    win.setIgnoreMouseEvents(locked)
  }
  const current = win.getBounds()
  const bounds = keepInDisplay(current)
  if (bounds.x !== current.x || bounds.y !== current.y) {
    win.setPosition(bounds.x, bounds.y)
  }
}

function notifyMiniPlayerSettings(win: BrowserWindow, settings = getSettings()): void {
  if (win.isDestroyed()) return
  win.webContents.send(IpcChannels.SETTINGS_CHANGED, settings)
}

function createMiniPlayerWindow(): BrowserWindow {
  if (miniPlayerWindow && !miniPlayerWindow.isDestroyed()) return miniPlayerWindow

  const settings = getSettings()
  const bounds = initialBounds(settings)
  const win = new BrowserWindow({
    ...bounds,
    useContentSize: true,
    frame: false,
    // Linux 缺少合成器时透明窗口不可靠，维持悬浮控制但使用不透明深色底降级。
    transparent: process.platform !== 'linux',
    backgroundColor: process.platform === 'linux' ? '#1f211f' : '#00000000',
    resizable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    roundedCorners: false,
    skipTaskbar: settings.player.miniPlayerShowTaskbar !== true,
    alwaysOnTop: settings.player.miniPlayerAlwaysOnTop !== false,
    hasShadow: false,
    show: false,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: false
    }
  })

  // 导航边界：本窗口加载同源本地页面，页面内跳转/服务端重定向一律默认拒绝，
  // 外链只放行 http/https 并交给系统浏览器（原先这里没有任何 window.open 守卫）。
  installWindowBoundary(win, {
    windowLabel: 'mini-player',
    isDev: is.dev,
    devServerUrl: process.env['ELECTRON_RENDERER_URL'] ?? null,
    rendererRoot: join(__dirname, '../renderer'),
    openExternal: (url: string): Promise<void> => shell.openExternal(url),
    onDiagnostic: (event: string, details: Record<string, unknown>): void => {
      console.error('[mini-player]', event, details)
    }
  })

  if (is.dev && process.env['ELECTRON_RENDERER_URL']) {
    // 修复: 独立窗口加载失败会 reject；显式记录以避免未处理 Promise 拒绝。
    void win.loadURL(`${process.env['ELECTRON_RENDERER_URL']}/mini-player.html`).catch((error) => {
      console.error('[mini-player] loadURL rejected', error)
    })
  } else {
    // 修复: 打包后的迷你播放器入口加载失败也必须被消费，防止主进程静默拒绝。
    void win.loadFile(join(__dirname, '../renderer/mini-player.html')).catch((error) => {
      console.error('[mini-player] loadFile rejected', error)
    })
  }

  win.once('ready-to-show', () => {
    const current = getSettings()
    applyMiniPlayerBehavior(current)
    if (!shouldHideForFullscreen(current)) win.showInactive()
    notifyMiniPlayerSettings(win, current)
    if (lastState) win.webContents.send(IpcChannels.MINI_PLAYER_STATE, lastState)
  })
  win.webContents.on('did-finish-load', () => {
    notifyMiniPlayerSettings(win, getSettings())
    if (lastState) win.webContents.send(IpcChannels.MINI_PLAYER_STATE, lastState)
  })
  const onVisibility = (): void => {
    const visible = isMiniPlayerVisible(win)
    if (!visible) lastState = null
    else applyMiniPlayerBehavior()
    sendVisibilityToMain(visible)
  }
  win.on('show', onVisibility)
  win.on('hide', onVisibility)
  win.on('minimize', onVisibility)
  win.on('restore', onVisibility)
  win.on('move', persistPosition)
  if (process.platform === 'win32') {
    // Windows emits "moved" after the native move gesture has finished.
    let userMoved = false
    win.on('will-move', () => { userMoved = true })
    win.on('moved', () => {
      if (!userMoved) return
      userMoved = false
      snapToDisplayEdge(win)
      const moved = win.getBounds()
      const clamped = keepInDisplay(moved)
      if (clamped.x !== moved.x || clamped.y !== moved.y) {
        win.setPosition(clamped.x, clamped.y)
      }
      savePosition()
    })
  }
  win.on('close', () => {
    if (saveBoundsTimer) savePosition()
  })
  win.on('closed', () => {
    if (saveBoundsTimer) clearTimeout(saveBoundsTimer)
    saveBoundsTimer = null
    clearAlwaysOnTopLoop()
    miniPlayerWindow = null
    lastState = null
    sendVisibilityToMain(false)
  })

  miniPlayerWindow = win
  return win
}

function showMiniPlayer(): void {
  const win = miniPlayerWindow
  if (!win || win.isDestroyed()) {
    createMiniPlayerWindow()
    return
  }
  if (win.isMinimized()) win.restore()
  if (!win.isVisible() && !shouldHideForFullscreen()) win.showInactive()
}

function hideMiniPlayer(): void {
  clearAlwaysOnTopLoop()
  if (miniPlayerWindow && !miniPlayerWindow.isDestroyed()) miniPlayerWindow.close()
  miniPlayerWindow = null
}

function syncMiniPlayerWindow(settings = getSettings()): void {
  if (!settings.player.miniPlayerEnabled) {
    hideMiniPlayer()
    return
  }
  if (shouldHideForFullscreen(settings)) {
    miniPlayerWindow?.hide()
    return
  }
  const win = miniPlayerWindow && !miniPlayerWindow.isDestroyed() ? miniPlayerWindow : null
  if (win) {
    if (win.isMinimized()) win.restore()
    if (!win.isVisible()) win.showInactive()
    applyMiniPlayerBehavior(settings)
    notifyMiniPlayerSettings(win, settings)
  } else {
    showMiniPlayer()
  }
}

function isMiniPlayerVisible(win = miniPlayerWindow): boolean {
  return !!win && !win.isDestroyed() && win.isVisible() && !win.isMinimized()
}

function sendVisibilityToMain(visible: boolean): void {
  const win = getMainWindow()
  if (win && !win.isDestroyed()) win.webContents.send(IpcChannels.MINI_PLAYER_VISIBILITY, visible)
}

function sendCommand(command: MiniPlayerCommand): void {
  const mainWindow = getMainWindow()
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(IpcChannels.MEDIA_COMMAND, command)
  }
}

function notifySettings(settings: AppSettings): void {
  sendToAllRenderers(IpcChannels.SETTINGS_CHANGED, settings)
  appEvent.emit('settings-updated', settings)
}

/** 扩展命令（收藏/播放模式/音量/定位）经 MEDIA_COMMAND 转交主窗口播放器；protocol.ts 保证负载合法。 */
function sendExtendedCommand(command: string, payload?: number): void {
  const mainWindow = getMainWindow()
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(IpcChannels.MEDIA_COMMAND, command, payload)
  }
}

/**
 * 注册迷你播放器窗口的 IPC、设置同步和主窗口生命周期处理。
 *
 * @returns 无返回值。
 */
export function registerMiniPlayerModule(): void {
  ipcMain.handle(IpcChannels.MINI_PLAYER_TOGGLE, (_event, enabled: unknown) => {
    if (typeof enabled === 'boolean')
      notifySettings(updateSettings({ player: { miniPlayerEnabled: enabled } }))
  })

  ipcMain.handle(IpcChannels.MINI_PLAYER_RESET_POSITION, (event) => {
    if (event.sender !== getMainWindow()?.webContents) return
    if (saveBoundsTimer) clearTimeout(saveBoundsTimer)
    saveBoundsTimer = null
    const next = updateSettings({ player: { miniPlayerX: null, miniPlayerY: null } })
    const win = miniPlayerWindow
    if (win && !win.isDestroyed()) {
      const { x, y } = initialBounds(next)
      win.setPosition(x, y)
    }
    notifySettings(next)
  })

  ipcMain.on(IpcChannels.MINI_PLAYER_PREVIEW_OPACITY, (event, value: unknown) => {
    const win = miniPlayerWindow
    if (event.sender !== getMainWindow()?.webContents || !win || win.isDestroyed()) return
    if (value !== null && (typeof value !== 'number' || !Number.isFinite(value))) return
    win.webContents.send(
      IpcChannels.MINI_PLAYER_PREVIEW_OPACITY,
      value === null ? null : Math.max(10, Math.min(100, value))
    )
  })

  ipcMain.handle(IpcChannels.MINI_PLAYER_VISIBILITY, () => isMiniPlayerVisible())
  ipcMain.on(IpcChannels.MINI_PLAYER_PUSH, (event, state: MiniPlayerState) => {
    if (event.sender !== getMainWindow()?.webContents || !miniPlayerWindow || !isMiniPlayerVisible())
      return
    lastState = state
    miniPlayerWindow.webContents.send(IpcChannels.MINI_PLAYER_STATE, state)
  })

  ipcMain.on(IpcChannels.MINI_PLAYER_COMMAND, (event, command: MiniPlayerCommand, payload?: unknown) => {
    if (event.sender !== miniPlayerWindow?.webContents) return
    const dispatch = resolveMiniPlayerCommand(command, payload)
    if (!dispatch) return
    if (dispatch.kind === 'self') {
      showMainWindow()
      return
    }
    if (dispatch.kind === 'basic') {
      sendCommand(dispatch.command as 'playpause' | 'next' | 'prev')
      return
    }
    sendExtendedCommand(dispatch.command, dispatch.payload)
  })

  ipcMain.handle(IpcChannels.MINI_PLAYER_GET_STATE, (event) => {
    if (event.sender !== miniPlayerWindow?.webContents) return null
    return lastState
  })

  appEvent.on('settings-updated', syncMiniPlayerWindow)
  appEvent.on('main-window-created', (win) => {
    const sync = (): void => syncMiniPlayerWindow()
    win.on('enter-full-screen', sync)
    win.on('leave-full-screen', sync)
    win.on('enter-html-full-screen', sync)
    win.on('leave-html-full-screen', sync)
    win.on('closed', hideMiniPlayer)
  })
  appEvent.on('app-inited', () => syncMiniPlayerWindow())
}
