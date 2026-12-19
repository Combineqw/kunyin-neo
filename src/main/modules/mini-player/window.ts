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
import { getMainWindow } from '../../windows/main'
import { installWindowBoundary } from '../../windows/navigation-guard'

let miniPlayerWindow: BrowserWindow | null = null
let lastState: MiniPlayerState | null = null
let saveBoundsTimer: ReturnType<typeof setTimeout> | null = null

const MINI_PLAYER_SIZE = { width: 336, height: 72 }
const SNAP_DISTANCE = 14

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

function createMiniPlayerWindow(): BrowserWindow {
  if (miniPlayerWindow && !miniPlayerWindow.isDestroyed()) return miniPlayerWindow

  const bounds = initialBounds(getSettings())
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
    skipTaskbar: true,
    alwaysOnTop: true,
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
    win.showInactive()
    if (lastState) win.webContents.send(IpcChannels.MINI_PLAYER_STATE, lastState)
  })
  const onVisibility = (): void => {
    const visible = isMiniPlayerVisible(win)
    if (!visible) lastState = null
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
      savePosition()
    })
  }
  win.on('close', () => {
    if (saveBoundsTimer) savePosition()
  })
  win.on('closed', () => {
    if (saveBoundsTimer) clearTimeout(saveBoundsTimer)
    saveBoundsTimer = null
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
}

function hideMiniPlayer(): void {
  if (miniPlayerWindow && !miniPlayerWindow.isDestroyed()) miniPlayerWindow.close()
  miniPlayerWindow = null
}

function syncMiniPlayerWindow(settings = getSettings()): void {
  if (settings.player.miniPlayerEnabled) showMiniPlayer()
  else hideMiniPlayer()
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

  ipcMain.on(IpcChannels.MINI_PLAYER_COMMAND, (event, command: MiniPlayerCommand) => {
    if (event.sender !== miniPlayerWindow?.webContents) return
    if (command === 'playpause' || command === 'prev' || command === 'next') sendCommand(command)
  })

  appEvent.on('settings-updated', syncMiniPlayerWindow)
  appEvent.on('main-window-created', (win) => {
    win.on('closed', hideMiniPlayer)
  })
  appEvent.on('app-inited', () => syncMiniPlayerWindow())
}
