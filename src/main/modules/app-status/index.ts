/**
 * 应用运行状态模块（公告 / 停用提示 / 节日免费模式）—— 对齐上游 v1.1.3+ 的 appStatus 模块。
 *
 * - 数据源：GET /app/getAppStatus（经加密信封，握手失败允许退回明文；8s 超时）；
 * - 启动后 600ms 首次静默拉取，此后每 10 分钟刷新一次；任何一次成功后广播 APP_STATUS_UPDATED；
 * - 公告已读按 noticeId（内容哈希）记在 data/app_status.json；停用状态不可关闭。
 */
import { app, shell } from 'electron'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { IpcChannels as IPC } from '@common'
import type { AppStatus, AppStatusSnapshot, AppStatusUpdatedEvent } from '@common'
import { appApiGetJson } from '../../net/appApi'
import { appDataPath } from '../../core/paths'
import { appEvent } from '../../core/events'
import { handle, sendToRenderer } from '../../ipc/helpers'
import {
  EMPTY_APP_STATUS,
  EMPTY_FREE_MODE,
  isSafeNoticeUrl,
  parseAppStatusResponse,
  shouldAutoShowAppStatus
} from './parse'

const STORE_FILE = 'app_status.json'
const STATUS_REFRESH_INTERVAL_MS = 10 * 60 * 1000
const STARTUP_FETCH_DELAY_MS = 600
const FETCH_TIMEOUT_MS = 8000

let currentStatus: AppStatus = { ...EMPTY_APP_STATUS, freeMode: { ...EMPTY_FREE_MODE } }
let dismissedNoticeId = ''
let inflight: Promise<AppStatus> | null = null
let startupScheduled = false
let refreshTimer: ReturnType<typeof setInterval> | null = null

function loadDismissedNoticeId(): void {
  try {
    const file = appDataPath(STORE_FILE)
    if (!existsSync(file)) return
    const parsed = JSON.parse(readFileSync(file, 'utf-8')) as { dismissedNoticeId?: unknown }
    if (typeof parsed?.dismissedNoticeId === 'string') {
      dismissedNoticeId = parsed.dismissedNoticeId.trim()
    }
  } catch {
    /* 首次运行或记录损坏：按未读处理 */
  }
}

function saveDismissedNoticeId(id: string): void {
  try {
    const dir = appDataPath()
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
    const file = appDataPath(STORE_FILE)
    const tmp = `${file}.tmp`
    writeFileSync(tmp, JSON.stringify({ dismissedNoticeId: id }), 'utf-8')
    renameSync(tmp, file)
  } catch (error) {
    console.warn('[appStatus] 保存公告已读记录失败', error)
  }
}

export function snapshot(): AppStatusSnapshot {
  return {
    status: {
      ...currentStatus,
      notice: currentStatus.notice ? { ...currentStatus.notice } : null,
      freeMode: currentStatus.freeMode ? { ...currentStatus.freeMode } : { ...EMPTY_FREE_MODE }
    },
    dismissedNoticeId
  }
}

function broadcast(silent: boolean): void {
  const evt: AppStatusUpdatedEvent = {
    ...snapshot(),
    autoShow: shouldAutoShowAppStatus(currentStatus, dismissedNoticeId),
    silent
  }
  sendToRenderer(IPC.APP_STATUS_UPDATED, evt)
}

async function fetchAppStatus(silent = true): Promise<AppStatusSnapshot> {
  if (!inflight) {
    inflight = (async () => {
      const raw = await appApiGetJson<unknown>('/app/getAppStatus', {
        allowPlaintextFallback: true,
        timeout: FETCH_TIMEOUT_MS
      })
      const parsed = parseAppStatusResponse(raw)
      if (!parsed) throw new Error('公告响应格式无效')
      currentStatus = parsed
      return parsed
    })().finally(() => {
      inflight = null
    })
  }
  try {
    await inflight
    broadcast(silent)
    return snapshot()
  } catch (error) {
    console.warn('[appStatus] 拉取应用公告失败', error instanceof Error ? error.message : error)
    if (!silent) throw error
    return snapshot()
  }
}

function dismissNotice(noticeId: string): void {
  const normalized = noticeId.trim()
  if (!normalized || normalized === dismissedNoticeId) return
  dismissedNoticeId = normalized
  saveDismissedNoticeId(normalized)
}

async function openNoticeUrl(url: string): Promise<void> {
  const trimmed = typeof url === 'string' ? url.trim() : ''
  if (!isSafeNoticeUrl(trimmed)) throw new Error('仅支持打开 http/https 链接')
  await shell.openExternal(trimmed)
}

export function registerAppStatusModule(): void {
  loadDismissedNoticeId()
  handle(IPC.APP_STATUS_GET, () => snapshot())
  handle(IPC.APP_STATUS_REFRESH, () => fetchAppStatus(false))
  handle(IPC.APP_STATUS_DISMISS, (noticeId: string) => {
    if (typeof noticeId === 'string') dismissNotice(noticeId)
  })
  handle(IPC.APP_STATUS_OPEN_URL, (url: string) => openNoticeUrl(url))

  if (startupScheduled) return
  startupScheduled = true
  appEvent.on('main-window-created', (win) => {
    win.webContents.once('did-finish-load', () => {
      const timer = setTimeout(() => {
        void fetchAppStatus(true)
      }, STARTUP_FETCH_DELAY_MS)
      timer.unref?.()
    })
  })
  refreshTimer = setInterval(() => {
    void fetchAppStatus(true)
  }, STATUS_REFRESH_INTERVAL_MS)
  refreshTimer.unref?.()
  app.once('before-quit', () => {
    if (refreshTimer) {
      clearInterval(refreshTimer)
      refreshTimer = null
    }
  })
}
