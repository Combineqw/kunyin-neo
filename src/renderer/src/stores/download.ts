/**
 * 下载队列 Pinia store：缓存主进程任务列表，并提供下载任务控制和变更订阅入口。
 */
import { defineStore } from 'pinia'
import { ref } from 'vue'
import type { AddDownloadInput, DownloadTask, MusicItem } from '@common'
import { albumActionKeys, type AlbumAction, type AlbumGroup } from '../utils/downloadGrouping'

/**
 * 下载队列状态。数据在主进程；此 store 缓存任务列表，随 DOWNLOAD_CHANGED 广播刷新。
 */
export const useDownloadStore = defineStore('download', () => {
  const tasks = ref<DownloadTask[]>([])

  async function refresh(): Promise<void> {
    tasks.value = await window.api.download.list()
  }

  async function add(
    item: MusicItem,
    qualityId?: string,
    opts: Omit<AddDownloadInput, 'item' | 'qualityId'> = {}
  ): Promise<void> {
    // 歌曲和整专元数据都可能是响应式 Proxy，整个入参一起转普通对象。
    const input = JSON.parse(JSON.stringify({ ...opts, item, qualityId })) as AddDownloadInput
    await window.api.download.add(input)
  }

  async function pause(taskKey: string): Promise<void> {
    await window.api.download.pause(taskKey)
  }
  async function resume(taskKey: string): Promise<void> {
    await window.api.download.resume(taskKey)
  }
  async function retry(taskKey: string): Promise<void> {
    await window.api.download.retry(taskKey)
  }
  async function remove(taskKey: string, deleteFile = false): Promise<void> {
    await window.api.download.remove(taskKey, deleteFile)
  }
  async function clearCompleted(): Promise<void> {
    await window.api.download.clearCompleted()
  }

  // 每首都触发一次 DOWNLOAD_CHANGED，整专操作期间合并为最后一次全量刷新。
  let batches = 0
  let changed = false

  async function runAlbumAction(group: AlbumGroup, action: AlbumAction): Promise<number> {
    const keys = albumActionKeys(group.tasks, action)
    const apply = {
      pause,
      resume,
      retry,
      cancel: (key: string) => remove(key, false),
      delete: (key: string) => remove(key, true)
    }[action]
    batches++
    try {
      const results = await Promise.allSettled(keys.map((key) => apply(key)))
      return results.filter((result) => result.status === 'rejected').length
    } finally {
      if (--batches === 0 && changed) {
        changed = false
        await refresh()
      }
    }
  }

  function subscribe(): () => void {
    return window.api.download.onChange(() => {
      if (batches) changed = true
      else void refresh()
    })
  }

  return {
    tasks,
    refresh,
    add,
    pause,
    resume,
    retry,
    remove,
    runAlbumAction,
    clearCompleted,
    subscribe
  }
})
