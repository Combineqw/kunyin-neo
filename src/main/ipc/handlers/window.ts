import { BrowserWindow, ipcMain } from 'electron'
import { IpcChannels, WINDOW_HEIGHT_RANGE, WINDOW_WIDTH_RANGE } from '@common'
import { handle } from '../helpers'
import { getMainWindow, showMainWindow } from '../../windows/main'

export function registerWindowHandlers(): void {
  handle(IpcChannels.WINDOW_MINIMIZE, () => getMainWindow()?.minimize())
  handle(IpcChannels.WINDOW_CLOSE, () => getMainWindow()?.close())
  handle(IpcChannels.WINDOW_FULLSCREEN, (enabled?: boolean) => {
    const win = getMainWindow()
    if (!win) return false
    if (enabled === undefined) return win.isFullScreen()

    // Linux 与 lx-music-desktop 一样，进入全屏前临时允许调整大小，退出后再锁定。
    if (process.platform === 'linux' && enabled) win.setResizable(true)
    win.setFullScreen(enabled)
    if (process.platform === 'linux' && !enabled) win.setResizable(false)
    // Windows 上 enter/leave-full-screen 事件并非所有窗口组合都稳定触发，主动同步一次。
    win.webContents.send(IpcChannels.WINDOW_FULLSCREEN_CHANGED, enabled)
    return enabled
  })
  // 设置页窗口尺寸滑杆：setBounds 仅改宽高，不改变窗口位置（同 lx-music-desktop）。
  // 窗口固定大小（resizable: false），程序改尺寸需临时放开再锁回，兼容 macOS。
  handle(IpcChannels.WINDOW_SET_SIZE, (width: number, height: number) => {
    const win = getMainWindow()
    if (!win || win.isFullScreen()) return
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return
    // 入参为无级尺寸，夹到允许区间后再应用
    const nextWidth = Math.max(WINDOW_WIDTH_RANGE.min, Math.min(WINDOW_WIDTH_RANGE.max, width))
    const nextHeight = Math.max(WINDOW_HEIGHT_RANGE.min, Math.min(WINDOW_HEIGHT_RANGE.max, height))
    win.setResizable(true)
    win.setBounds({ width: nextWidth, height: nextHeight })
    win.setResizable(false)
  })
  ipcMain.on(IpcChannels.WINDOW_MOVE_BY, (event, deltaX: number, deltaY: number) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    if (!win || win.isDestroyed() || win.isFullScreen()) return
    if (!Number.isFinite(deltaX) || !Number.isFinite(deltaY)) return
    const [x, y] = win.getPosition()
    win.setPosition(x + Math.round(deltaX), y + Math.round(deltaY), false)
  })
  // 渲染层 UI 首帧绘制完成后上报，此时显示窗口（避免启动闪过裸背景图）
  ipcMain.on(IpcChannels.WINDOW_READY, () => showMainWindow())
}
