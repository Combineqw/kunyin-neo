/**
 * /app/getAppStatus 响应解析（公告 / 停用 / 节日免费模式）。纯函数，便于离线测试。
 * 口径对齐上游 v1.1.3+ 的 appStatus 模块。
 */
import { createHash } from 'node:crypto'
import { callNativeMr07Raw } from '../mr07-dispatch.js'
import type { AppFreeMode, AppStatus, AppStatusNotice } from '@common'

export const EMPTY_FREE_MODE: AppFreeMode = {
  active: false,
  title: '',
  description: '',
  startAt: '',
  endAt: ''
}

export const EMPTY_APP_STATUS: AppStatus = {
  banned: false,
  banMessage: '',
  notice: null,
  noticeId: '',
  freeMode: { ...EMPTY_FREE_MODE },
  fetchedAt: 0
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function trimmed(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

/** 公告身份 = (content, uri, buttonText) 的 SHA-256；同一公告重发不会重复弹窗 */
export function computeNoticeId(notice: AppStatusNotice): string {
  return createHash('sha256')
    .update(JSON.stringify([notice.content, notice.uri, notice.buttonText]), 'utf-8')
    .digest('hex')
}

/** 解析 { code: "200", data: { banned, ban_message, notice, free_mode } }；格式不符返回 null */
export function parseAppStatusResponse(raw: unknown, now = Date.now()): AppStatus | null {
  const native = callNativeMr07Raw('nativeAppStatusParseResponse', JSON.stringify(raw), now)
  if (typeof native === 'string') return JSON.parse(native) as AppStatus | null
  const envelope = record(raw)
  if (!envelope || String(envelope.code ?? '') !== '200') return null
  const data = record(envelope.data)
  if (!data) return null
  const banned = data.banned === true
  const banMessage = trimmed(data.ban_message)
  let notice: AppStatusNotice | null = null
  const rawNotice = record(data.notice)
  if (rawNotice) {
    const content = trimmed(rawNotice.content)
    if (content) {
      notice = {
        content,
        uri: trimmed(rawNotice.uri),
        buttonText: trimmed(rawNotice.button_text)
      }
    }
  }
  let freeMode: AppFreeMode = { ...EMPTY_FREE_MODE }
  const rawFree = record(data.free_mode)
  if (rawFree && rawFree.active === true) {
    freeMode = {
      active: true,
      title: trimmed(rawFree.title),
      description: trimmed(rawFree.description),
      startAt: trimmed(rawFree.start_at),
      endAt: trimmed(rawFree.end_at)
    }
  }
  return {
    banned,
    banMessage,
    notice,
    noticeId: notice ? computeNoticeId(notice) : '',
    freeMode,
    fetchedAt: now
  }
}

/** 是否应自动弹出公告/停用提示：停用必弹；公告未读（或公告已更换）才弹 */
export function shouldAutoShowAppStatus(status: AppStatus, dismissedNoticeId: string): boolean {
  const native = callNativeMr07Raw('nativeAppStatusShouldAutoShow', JSON.stringify(status), dismissedNoticeId)
  if (typeof native === 'boolean') return native
  if (status.banned) return true
  return (
    status.notice !== null && status.noticeId !== '' && status.noticeId !== dismissedNoticeId
  )
}

/** 公告按钮链接只允许 http/https，且不得内嵌凭据 */
export function isSafeNoticeUrl(raw: string): boolean {
  const native = callNativeMr07Raw('nativeAppStatusIsSafeUrl', raw)
  if (typeof native === 'boolean') return native
  try {
    const url = new URL(raw.trim())
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return false
    return !url.username && !url.password
  } catch {
    return false
  }
}
