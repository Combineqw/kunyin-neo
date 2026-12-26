import type { DownloadStatus, DownloadTask } from '@common'

export interface AlbumGroup {
  kind: 'album'
  albumKey: string
  tasks: DownloadTask[]
  progress: number
  counts: Record<DownloadStatus, number>
}

export type DownloadEntry = { kind: 'single'; task: DownloadTask } | AlbumGroup
export type AlbumAction = 'pause' | 'resume' | 'retry' | 'cancel' | 'delete'

export function taskProgress({ status, progress }: DownloadTask): number {
  if (status === 'completed') return 1
  return Number.isFinite(progress) ? Math.min(1, Math.max(0, progress)) : 0
}

/** 只认整专入口写入的 key；单曲、旧任务和各组内的曲目均保持队列顺序。 */
export function groupDownloadTasks(tasks: readonly DownloadTask[]): DownloadEntry[] {
  const entries: DownloadEntry[] = []
  const albums = new Map<string, AlbumGroup>()
  for (const task of tasks) {
    const albumKey = task.albumKey?.trim()
    if (!albumKey) {
      entries.push({ kind: 'single', task })
      continue
    }
    let group = albums.get(albumKey)
    if (!group) {
      group = {
        kind: 'album',
        albumKey,
        tasks: [],
        progress: 0,
        counts: { waiting: 0, downloading: 0, paused: 0, completed: 0, failed: 0 }
      }
      albums.set(albumKey, group)
      entries.push(group)
    }
    group.tasks.push(task)
    group.counts[task.status]++
    // 等待中的曲目通常没有总字节数，因此每首等权，完成曲目始终算满。
    group.progress += taskProgress(task)
  }
  for (const group of albums.values()) group.progress /= group.tasks.length
  return entries
}

// 混合状态下按各自的可操作状态显示按钮并派发；取消和删除只区别是否删除文件。
const actionStatuses: Record<AlbumAction, readonly DownloadStatus[] | null> = {
  pause: ['waiting', 'downloading'],
  resume: ['paused'],
  retry: ['failed'],
  cancel: null,
  delete: null
}

export function canRunAlbumAction(group: AlbumGroup, action: AlbumAction): boolean {
  const statuses = actionStatuses[action]
  return statuses ? statuses.some((status) => group.counts[status] > 0) : group.tasks.length > 0
}

/** 操作前取键快照，避免逐曲变更广播导致漏处理。 */
export function albumActionKeys(tasks: readonly DownloadTask[], action: AlbumAction): string[] {
  const statuses = actionStatuses[action]
  return tasks
    .filter(({ status }) => !statuses || statuses.includes(status))
    .map(({ taskKey }) => taskKey)
}
