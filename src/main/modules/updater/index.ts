/**
 * 自动更新（electron-updater，generic provider 见 electron-builder.yml）。
 * 启动静默检查；发现新版本经 UPDATER_EVENT 通知渲染层；由用户触发下载/安装。
 * 开发环境（未打包）自动跳过。
 *
 * 性能注意：electron-updater 会连带加载 fs-extra / js-yaml / builder-util-runtime
 * 等一整套 Node 侧依赖（实测冷启动 require 累计约 135 ms），对首帧毫无用处。
 * 因此这里改为「用到才加载」，并把启动静默检查推迟到窗口已经可见之后
 * （见 STARTUP_UPDATE_CHECK_DELAY_MS），把它彻底移出冷启动关键路径。
 */
import { app } from 'electron'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { AppUpdater } from 'electron-updater'
import { IpcChannels, type UpdaterEvent } from '@common'
import { handle, sendToRenderer } from '../../ipc/helpers'

/** 启动静默检查的延迟：挡在首帧与首屏路由之外，用户无感。 */
const STARTUP_UPDATE_CHECK_DELAY_MS = 5000

type UpdaterExports = { autoUpdater: AppUpdater }

let autoUpdater: AppUpdater | null = null
let loading: Promise<AppUpdater> | null = null
let wired = false

function hasUpdateConfiguration(): boolean {
  const fileName = process.platform === 'win32' ? 'app-update.yml' : 'latest.yml'
  const baseDir = app.isPackaged ? process.resourcesPath : app.getAppPath()
  return existsSync(join(baseDir, fileName))
}

function emit(evt: UpdaterEvent): void {
  sendToRenderer(IpcChannels.UPDATER_EVENT, evt)
}

function wireEvents(updater: AppUpdater): void {
  if (wired) return
  wired = true
  updater.autoDownload = false
  updater.autoInstallOnAppQuit = true

  updater.on('checking-for-update', () => emit({ type: 'checking' }))
  updater.on('update-available', (info) =>
    emit({ type: 'available', version: info.version, notes: normalizeNotes(info.releaseNotes) })
  )
  updater.on('update-not-available', () => emit({ type: 'not-available' }))
  updater.on('download-progress', (p) => emit({ type: 'progress', percent: p.percent }))
  updater.on('update-downloaded', (info) => emit({ type: 'downloaded', version: info.version }))
  updater.on('error', (err) => emit({ type: 'error', message: err.message }))
}

/** 首次调用才真正把 electron-updater 拉进内存；之后复用同一实例与订阅。 */
async function loadUpdater(): Promise<AppUpdater> {
  if (autoUpdater) return autoUpdater
  if (!loading) {
    loading = import('electron-updater')
      .then((mod) => {
        const namespace = mod as unknown as UpdaterExports & { default?: UpdaterExports }
        const resolved = namespace.autoUpdater ?? namespace.default?.autoUpdater
        if (!resolved) throw new Error('electron-updater 未导出 autoUpdater')
        autoUpdater = resolved
        wireEvents(resolved)
        return resolved
      })
      .catch((error) => {
        loading = null
        throw error
      })
  }
  return loading
}

function normalizeNotes(notes: string | { note: string | null }[] | null | undefined): string {
  if (!notes) return ''
  if (typeof notes === 'string') return notes
  return notes.map((n) => n.note ?? '').join('\n')
}

export function registerUpdaterModule(): void {
  handle(IpcChannels.UPDATER_CHECK, async () => {
    if (!app.isPackaged || !hasUpdateConfiguration()) {
      emit({ type: 'not-available' })
      return
    }
    try {
      const updater = await loadUpdater()
      await updater.checkForUpdates()
    } catch (e) {
      emit({ type: 'error', message: (e as Error).message })
    }
  })

  handle(IpcChannels.UPDATER_DOWNLOAD, async () => {
    if (!app.isPackaged || !hasUpdateConfiguration()) return
    try {
      const updater = await loadUpdater()
      await updater.downloadUpdate()
    } catch (e) {
      emit({ type: 'error', message: (e as Error).message })
    }
  })

  handle(IpcChannels.UPDATER_INSTALL, async () => {
    if (!app.isPackaged) return
    const updater = await loadUpdater()
    updater.quitAndInstall()
  })

  // 启动静默检查（仅打包环境，不阻塞、不弹窗，仅在有更新时通过事件通知）。
  // 推迟到首帧之后再加载 electron-updater，冷启动路径上不多付这 100 多毫秒。
  if (!app.isPackaged || !hasUpdateConfiguration()) return
  const timer = setTimeout(() => {
    void loadUpdater()
      .then((updater) => updater.checkForUpdates())
      .catch(() => {
        /* 网络错误静默忽略 */
      })
  }, STARTUP_UPDATE_CHECK_DELAY_MS)
  timer.unref?.()
}
