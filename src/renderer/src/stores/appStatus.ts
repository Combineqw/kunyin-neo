import { computed, ref } from 'vue'
import { defineStore } from 'pinia'
import type { AppStatus, AppStatusSnapshot } from '@common'

/** 与主进程 app-status 模块同口径的初始值；真正的状态由 /app/getAppStatus 填充。 */
const EMPTY_STATUS: AppStatus = {
  banned: false,
  banMessage: '',
  notice: null,
  noticeId: '',
  freeMode: { active: false, title: '', description: '', startAt: '', endAt: '' },
  fetchedAt: 0
}

/**
 * 应用运行状态（公告 / 停用提示 / 节日免费模式）的渲染层 store。
 * 对齐上游 v1.1.3+：启动时 sync() 拉一次快照并按需自动弹公告；订阅主进程广播，
 * 新公告（noticeId 变化）或进入停用状态时再次弹出。
 */
export const useAppStatusStore = defineStore('appStatus', () => {
  const status = ref<AppStatus>({ ...EMPTY_STATUS, freeMode: { ...EMPTY_STATUS.freeMode } })
  const dismissedNoticeId = ref('')
  const dialogOpen = ref(false)
  const loading = ref(false)
  const error = ref('')

  const isBanned = computed(() => status.value.banned)
  const hasNotice = computed(() => status.value.notice !== null)
  const freeMode = computed(() => status.value.freeMode)
  const isFreeMode = computed(() => status.value.freeMode.active)

  function applySnapshot(snap: AppStatusSnapshot, autoShow = false): void {
    status.value = { ...snap.status, freeMode: { ...snap.status.freeMode } }
    dismissedNoticeId.value = snap.dismissedNoticeId
    if (snap.status.banned || autoShow) dialogOpen.value = true
  }

  function autoShowFor(snap: AppStatusSnapshot): boolean {
    return (
      snap.status.banned ||
      (snap.status.notice !== null &&
        snap.status.noticeId !== '' &&
        snap.status.noticeId !== snap.dismissedNoticeId)
    )
  }

  async function sync(): Promise<void> {
    try {
      const snap = await window.api.appStatus.get()
      applySnapshot(snap, autoShowFor(snap))
      error.value = ''
    } catch (cause) {
      error.value = cause instanceof Error ? cause.message : String(cause)
    }
  }

  function subscribe(): () => void {
    return window.api.appStatus.onUpdated((evt) => {
      applySnapshot(
        { status: evt.status, dismissedNoticeId: evt.dismissedNoticeId },
        evt.autoShow
      )
    })
  }

  async function refresh(openIfNotice = false): Promise<AppStatus | null> {
    if (loading.value) return status.value
    loading.value = true
    error.value = ''
    try {
      const snap = await window.api.appStatus.refresh()
      const shouldOpen = snap.status.banned || (openIfNotice && snap.status.notice !== null)
      applySnapshot(snap, shouldOpen)
      return snap.status
    } catch (cause) {
      error.value = cause instanceof Error ? cause.message : String(cause)
      return null
    } finally {
      loading.value = false
    }
  }

  function openDialog(): void {
    if (isBanned.value || hasNotice.value) dialogOpen.value = true
  }

  function dismiss(): void {
    if (isBanned.value) return
    dialogOpen.value = false
    const id = status.value.noticeId
    if (id) {
      dismissedNoticeId.value = id
      void window.api.appStatus.dismiss(id).catch(() => {})
    }
  }

  function openExternal(url: string): void {
    const trimmed = url.trim()
    if (!trimmed) return
    void window.api.appStatus.openUrl(trimmed).catch(() => {})
  }

  return {
    status,
    dismissedNoticeId,
    dialogOpen,
    loading,
    error,
    isBanned,
    hasNotice,
    freeMode,
    isFreeMode,
    sync,
    subscribe,
    refresh,
    openDialog,
    dismiss,
    openExternal
  }
})
