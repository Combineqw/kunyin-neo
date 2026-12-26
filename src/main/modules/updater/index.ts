/**
 * 桌面版更新（GitHub Releases 渠道，对齐上游 v1.1.3 起的更新器）。
 *
 * - 索引：Combineqw/kunyin-neo 的 desktop-updates/version.json（失败回退 GitHub API releases）；
 * - 仅推送正式版 desktop-vX.Y.Z（跳过 draft / prerelease），且要求资产带 size 与 sha256 digest；
 * - 下载走 Electron 网络栈（受应用代理设置约束），完成后核对大小与 SHA-256，一致才允许安装；
 * - 启动静默检查挂在主窗口 did-finish-load 之后，不阻塞首帧。
 */
import { app, shell } from 'electron'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync } from 'node:fs'
import { open, type FileHandle } from 'node:fs/promises'
import { extname, join } from 'node:path'
import {
  IpcChannels,
  type UpdaterEvent,
  type UpdaterState
} from '@common'
import { appEvent } from '../../core/events'
import { handle, sendToRenderer } from '../../ipc/helpers'
import { requestBufferWithMeta, requestRaw } from '../../net/request'
import {
  RELEASES_URL,
  UPDATE_API_URL,
  UPDATE_INDEX_URL,
  installerFor,
  selectUpdate,
  type InstallerTarget,
  type UpdateInfo
} from './release'
import { callNativeMr07Raw } from '../mr07-dispatch.js'

const UPDATE_DIR_NAME = 'kunyin-desktop-updates'
const STARTUP_CHECK_DELAY_MS = 2000
const REQUEST_TIMEOUT_MS = 8000
const DOWNLOAD_TIMEOUT_MS = 30_000
const PROGRESS_INTERVAL_MS = 100

let state: UpdaterState = {
  status: 'idle',
  info: null,
  percent: 0,
  downloadedBytes: 0,
  totalBytes: 0,
  filePath: '',
  error: ''
}
let checkingInflight = false
let downloadController: AbortController | null = null
let startupScheduled = false


/** 应用一次 Rust 更新器状态机迁移（缺失导出返回 false 让调用方走原 TS 分支）。 */
function applyUpdaterTransition(
  action: string,
  extra: Record<string, unknown>
): boolean {
  const raw = callNativeMr07Raw(
    'nativeUpdaterTransition',
    JSON.stringify({ state, action, ...extra })
  )
  if (typeof raw !== 'string') return false
  const next = JSON.parse(raw) as { state: UpdaterState; event: UpdaterEvent | null }
  state = next.state
  if (next.event) emit(next.event)
  return true
}

function snapshot(): UpdaterState {
  return { ...state, info: state.info ? { ...state.info } : null }
}

function emit(evt: UpdaterEvent): void {
  sendToRenderer(IpcChannels.UPDATER_EVENT, evt)
}

function updateDir(): string {
  const dir = join(app.getPath('temp'), UPDATE_DIR_NAME)
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  return dir
}

function safeUnlink(path: string | null): void {
  try {
    if (path && existsSync(path)) unlinkSync(path)
  } catch {
    /* 清理失败不影响主流程 */
  }
}

function isDebInstall(): boolean {
  if (process.platform !== 'linux' || process.env.APPIMAGE) return false
  const marker = join(process.resourcesPath, 'package-type')
  try {
    return existsSync(marker) && readFileSync(marker, 'utf8').trim() === 'deb'
  } catch {
    return false
  }
}

async function readReleases(url: string): Promise<unknown> {
  const res = await requestBufferWithMeta(url, {
    headers: { Accept: 'application/json' },
    timeout: REQUEST_TIMEOUT_MS
  })
  if (res.status !== 200) throw new Error(`GitHub 更新检查失败（HTTP ${res.status}）`)
  return JSON.parse(res.body.toString('utf8')) as unknown
}

async function checkDesktopRelease(
  current: string,
  target: InstallerTarget
): Promise<UpdateInfo | null> {
  try {
    return selectUpdate(await readReleases(UPDATE_INDEX_URL), current, target)
  } catch {
    return selectUpdate(await readReleases(UPDATE_API_URL), current, target)
  }
}

/** 流式复核安装包：大小与 SHA-256 必须与发布资产一致；只读不写盘 */
export async function verifyInstallerFile(path: string, info: UpdateInfo): Promise<void> {
  const handle: FileHandle = await open(path, 'r')
  try {
    const hash = createHash('sha256')
    let size = 0
    const buffer = Buffer.allocUnsafe(1024 * 1024)
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null)
      if (bytesRead <= 0) break
      hash.update(buffer.subarray(0, bytesRead))
      size += bytesRead
    }
    const digestHex = hash.digest('hex')
    const nativeOk = callNativeMr07Raw('nativeUpdaterVerifyIntegrity', size, digestHex, info.size, info.sha256)
    if (nativeOk === false || (typeof nativeOk !== 'boolean' && (size !== info.size || digestHex !== info.sha256))) {
      throw new Error('安装包校验失败，请重新下载')
    }
  } finally {
    await handle.close().catch(() => {})
  }
}

async function checkForUpdates(silent = false): Promise<void> {
  if (checkingInflight || state.status === 'downloading') return
  const nativeMode =
    typeof callNativeMr07Raw('nativeUpdaterTransition', JSON.stringify({ state, action: 'noop' })) === 'string'
  if (!nativeMode) return checkForUpdatesLegacy(silent)
  checkingInflight = true
  try {
    applyUpdaterTransition('checking', { silent })
    const target = installerFor(process.platform, process.arch, isDebInstall())
    const info = await checkDesktopRelease(app.getVersion(), target)
    const sameSha = previousSameDownloadedSha()
    if (sameSha) {
      // Handle inside transition with previousFileExists
      applyUpdaterTransition('checkResult', { info, silent, previousFileExists: true })
    } else {
      applyUpdaterTransition('checkResult', { info, silent, previousFileExists: false })
    }
    if (info && state.status === 'available') console.info('[updater] 发现新版本', info.version)
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    console.warn('[updater] 检查更新请求失败', message)
    applyUpdaterTransition('checkError', { message, silent })
  } finally {
    checkingInflight = false
  }
}

function previousSameDownloadedSha(): boolean {
  // When Rust handles previousFileExists=false for non-downloaded states, check equality locally for downloaded reuse:
  // UpdaterState.info?.sha256 is compared inside Rust; pass the real file existence flag.
  return Boolean(state.filePath && existsSync(state.filePath))
}

async function checkForUpdatesLegacy(silent = false): Promise<void> {
  if (checkingInflight || state.status === 'downloading') return
  checkingInflight = true
  const previous = state
  if (!silent) state = { ...state, status: 'checking', error: '' }
  emit({ type: 'checking', silent })
  try {
    const target = installerFor(process.platform, process.arch, isDebInstall())
    const info = await checkDesktopRelease(app.getVersion(), target)
    if (
      info &&
      previous.status === 'downloaded' &&
      previous.info?.sha256 === info.sha256 &&
      existsSync(previous.filePath)
    ) {
      state = { ...previous, info }
      emit({ type: 'downloaded', info, filePath: state.filePath })
      return
    }
    state = {
      status: info ? 'available' : 'not-available',
      info,
      percent: 0,
      downloadedBytes: 0,
      totalBytes: 0,
      filePath: '',
      error: ''
    }
    if (info) {
      console.info('[updater] 发现新版本', info.version)
      emit({ type: 'available', info, silent })
    } else {
      emit({ type: 'not-available', silent })
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    console.warn('[updater] 检查更新请求失败', message)
    state = silent ? previous : { ...state, status: 'error', error: message }
    emit({ type: 'error', message, silent })
  } finally {
    checkingInflight = false
  }
}

async function downloadUpdate(): Promise<void> {
  const info = state.info
  if (!info) {
    emit({ type: 'error', message: '暂无可下载的更新信息' })
    return
  }
  if (checkingInflight || state.status === 'downloading') return
  if (state.status === 'downloaded' && existsSync(state.filePath)) {
    emit({ type: 'downloaded', info, filePath: state.filePath })
    return
  }
  const controller = new AbortController()
  downloadController = controller
  const dir = updateDir()
  const partPath = join(dir, `${info.fileName}.${Date.now()}.part`)
  applyUpdaterTransition('progress', { downloadedBytes: 0, totalBytes: info.size })
  const total = info.size
  let handle: FileHandle | null = null
  try {
    const file = await open(partPath, 'wx')
    handle = file
    const response = await requestRaw(info.downUrl, {
      headers: { Accept: 'application/octet-stream' },
      timeout: DOWNLOAD_TIMEOUT_MS,
      idleTimeout: DOWNLOAD_TIMEOUT_MS,
      signal: controller.signal
    })
    if (!response.ok || !response.body) {
      await response.body?.cancel().catch(() => {})
      throw new Error(`HTTP ${response.status}`)
    }
    const hash = createHash('sha256')
    const reader = response.body.getReader()
    let downloaded = 0
    let lastEmit = 0
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      hash.update(value)
      await file.write(value, 0, value.byteLength, downloaded)
      downloaded += value.byteLength
      const now = Date.now()
      if (now - lastEmit >= PROGRESS_INTERVAL_MS) {
        lastEmit = now
        applyUpdaterTransition('progress', { downloadedBytes: downloaded, totalBytes: total })
      }
    }
    await file.close()
    handle = null
    if (downloaded !== info.size || hash.digest('hex') !== info.sha256) {
      throw new Error('安装包校验失败，请重新下载')
    }
    controller.signal.throwIfAborted()
    const finalPath = join(dir, info.fileName)
    safeUnlink(finalPath)
    renameSync(partPath, finalPath)
applyUpdaterTransition('downloaded', { info, filePath: finalPath })
    console.info('[updater] 更新安装包下载完成', { version: info.version, bytes: total })
    emit({ type: 'downloaded', info, filePath: finalPath })
  } catch (err) {
    if (handle) {
      await handle.close().catch(() => {})
      handle = null
    }
    safeUnlink(partPath)
    const aborted =
      controller.signal.aborted || (err instanceof Error && err.name === 'AbortError')
    if (aborted) {
applyUpdaterTransition('cancelled', {})
      return
    }
    const message = err instanceof Error ? err.message : String(err)
    console.warn('[updater] 下载更新失败', message)
    state = { ...state, status: 'error', percent: 0, filePath: '', error: `下载失败：${message}` }
    emit({ type: 'error', message: state.error })
  } finally {
    if (downloadController === controller) downloadController = null
  }
}

function cancelDownload(): void {
  downloadController?.abort()
}

async function installUpdate(): Promise<void> {
  const filePath = state.filePath
  if (!filePath || !existsSync(filePath)) {
    const message = '安装包文件不存在，请重新下载'
    state = { ...state, status: 'error', filePath: '', error: message }
    emit({ type: 'error', message })
    return
  }
  const ext = extname(filePath).toLowerCase()
  try {
    if (process.platform === 'linux' && ext === '.appimage') {
      try {
        chmodSync(filePath, 0o755)
      } catch {
        /* 权限位设置失败不阻断定位文件 */
      }
      shell.showItemInFolder(filePath)
      return
    }
    const errMsg = await shell.openPath(filePath)
    if (errMsg) {
      const message = `启动安装程序失败：${errMsg}`
      state = { ...state, status: 'error', error: message }
      emit({ type: 'error', message })
      return
    }
    if (process.platform === 'win32' && ext === '.exe') {
      setTimeout(() => app.quit(), 400)
    }
  } catch (err) {
    const message = `启动安装程序失败：${err instanceof Error ? err.message : String(err)}`
    state = { ...state, status: 'error', error: message }
    emit({ type: 'error', message })
  }
}

async function openExternalUrl(url: string): Promise<void> {
  const trimmed = typeof url === 'string' ? url.trim() : ''
  const nativeAllowed = callNativeMr07Raw(
    'nativeUpdaterIsAllowedUrl',
    trimmed,
    state.info?.releaseUrl ?? '',
    state.info?.downUrl ?? ''
  )
  if (nativeAllowed === false) {
    throw new Error('仅支持打开坤音发布页或当前安装包')
  }
  if (typeof nativeAllowed !== 'boolean' && (
    trimmed !== RELEASES_URL &&
    trimmed !== state.info?.releaseUrl &&
    trimmed !== state.info?.downUrl
  )) {
    throw new Error('仅支持打开坤音发布页或当前安装包')
  }
  await shell.openExternal(trimmed)
}

export function registerUpdaterModule(): void {
  handle(IpcChannels.UPDATER_GET_STATE, () => snapshot())
  handle(IpcChannels.UPDATER_CHECK, async (opts?: { silent?: boolean }) => {
    await checkForUpdates(opts?.silent === true)
  })
  handle(IpcChannels.UPDATER_DOWNLOAD, async () => {
    await downloadUpdate()
  })
  handle(IpcChannels.UPDATER_CANCEL_DOWNLOAD, () => {
    cancelDownload()
  })
  handle(IpcChannels.UPDATER_INSTALL, async () => {
    await installUpdate()
  })
  handle(IpcChannels.UPDATER_OPEN_URL, async (url: string) => {
    await openExternalUrl(url)
  })

  // 启动静默检查：仅打包环境，等主窗口加载完再延迟触发（不占冷启动）。
  if (!app.isPackaged || startupScheduled) return
  startupScheduled = true
  appEvent.on('main-window-created', (win) => {
    win.webContents.once('did-finish-load', () => {
      const timer = setTimeout(() => {
        void checkForUpdates(true)
      }, STARTUP_CHECK_DELAY_MS)
      timer.unref?.()
    })
  })
}
