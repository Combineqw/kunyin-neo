<script setup lang="ts">
import { computed, ref, useId } from 'vue'
import { storeToRefs } from 'pinia'
import AppIcon from '../components/AppIcon.vue'
import { useDownloadStore } from '../stores/download'
import { coverUrl } from '../utils/cover'
import {
  canRunAlbumAction,
  groupDownloadTasks,
  taskProgress,
  type AlbumAction,
  type AlbumGroup,
  type DownloadEntry
} from '../utils/downloadGrouping'
import type { DownloadStatus, DownloadTask } from '@common'

defineOptions({ name: 'DownloadView' })

const download = useDownloadStore()
const { tasks } = storeToRefs(download)

const hasCompleted = computed(() => tasks.value.some((t) => t.status === 'completed'))

const entries = computed(() => groupDownloadTasks(tasks.value))
const listId = useId()
const expanded = ref(new Set<string>())
const busy = ref(new Set<string>())
const errors = ref(new Map<string, string>())

const albumActions = [
  { action: 'pause', icon: 'pause', label: '暂停整专下载' },
  { action: 'resume', icon: 'play', label: '继续整专下载' },
  { action: 'retry', icon: 'refresh', label: '重试失败曲目' },
  { action: 'cancel', icon: 'close', label: '取消整专下载（保留文件）' },
  { action: 'delete', icon: 'trash', label: '删除整专记录和文件' }
] as const

function availableActions(group: AlbumGroup): (typeof albumActions)[number][] {
  return albumActions.filter(({ action }) => canRunAlbumAction(group, action))
}

function visibleTasks(entry: DownloadEntry): DownloadTask[] {
  if (entry.kind === 'single') return [entry.task]
  return expanded.value.has(entry.albumKey) ? entry.tasks : []
}

function albumName(group: AlbumGroup): string {
  return group.tasks[0].album || group.tasks[0].subDir || '未知专辑'
}

function albumSummary({ counts, tasks }: AlbumGroup): string {
  const parts = [`已完成 ${counts.completed}/${tasks.length} 首`]
  for (const status of ['downloading', 'waiting', 'paused', 'failed'] as const) {
    if (counts[status]) parts.push(`${statusText(status)} ${counts[status]}`)
  }
  return parts.join(' · ')
}

function toggleAlbum(key: string): void {
  if (expanded.value.has(key)) expanded.value.delete(key)
  else expanded.value.add(key)
}

function trackLabel(task: DownloadTask): string {
  const disc = task.disc
  const number = disc?.trackNumber || task.trackNumber
  return [disc ? `CD ${disc.no}` : '', number ? String(number).padStart(2, '0') : '']
    .filter(Boolean)
    .join(' · ')
}

async function actOnAlbum(group: AlbumGroup, action: AlbumAction): Promise<void> {
  const key = group.albumKey
  if (busy.value.has(key)) return
  const target = `《${albumName(group)}》的全部 ${group.tasks.length} 首曲目`
  if (action === 'cancel' && !window.confirm(`取消下载并移除${target}的记录？已下载的文件会保留。`))
    return
  if (action === 'delete' && !window.confirm(`删除${target}的下载记录和本地文件？此操作无法撤销。`))
    return

  busy.value.add(key)
  errors.value.delete(key)
  try {
    const failed = await download.runAlbumAction(group, action)
    if (failed) errors.value.set(key, `有 ${failed} 首曲目操作失败，请重试。`)
    else if (action === 'cancel' || action === 'delete') expanded.value.delete(key)
  } catch {
    errors.value.set(key, '无法更新下载列表，请稍后重试。')
  } finally {
    busy.value.delete(key)
  }
}

function fmtSize(bytes: number): string {
  if (!bytes) return ''
  const mb = bytes / 1024 / 1024
  return mb >= 1 ? `${mb.toFixed(1)} MB` : `${(bytes / 1024).toFixed(0)} KB`
}
function fmtSpeed(bps: number): string {
  if (!bps) return ''
  const mb = bps / 1024 / 1024
  return mb >= 1 ? `${mb.toFixed(1)} MB/s` : `${(bps / 1024).toFixed(0)} KB/s`
}
function statusText(s: DownloadStatus): string {
  return {
    waiting: '等待中',
    downloading: '下载中',
    paused: '已暂停',
    completed: '已完成',
    failed: '失败'
  }[s]
}
</script>

<template>
  <div v-if="tasks.length" class="page">
    <div class="head">
      <span class="title">下载任务（{{ tasks.length }}）</span>
      <button
        v-if="hasCompleted"
        class="clear pressable"
        :disabled="busy.size > 0"
        @click="download.clearCompleted()"
      >
        清除已完成
      </button>
    </div>
    <TransitionGroup name="download-task" tag="div" class="list">
      <div
        v-for="(entry, i) in entries"
        :key="entry.kind === 'album' ? 'album:' + entry.albumKey : 'single:' + entry.task.taskKey"
        :class="{ album: entry.kind === 'album' }"
        :style="{ '--download-delay': `${Math.min(i, 20) * 30}ms` }"
      >
        <div v-if="entry.kind === 'album'" class="task album-head">
          <div class="cover">
            <img v-if="entry.tasks[0].cover" :src="coverUrl(entry.tasks[0].cover)" alt="" />
            <AppIcon v-else name="download" :size="22" />
          </div>
          <div class="meta">
            <div class="title-row">
              <button
                type="button"
                class="album-toggle"
                :title="albumName(entry)"
                :aria-expanded="expanded.has(entry.albumKey)"
                :aria-controls="listId + '-tracks-' + i"
                @click="toggleAlbum(entry.albumKey)"
              >
                <AppIcon
                  :name="expanded.has(entry.albumKey) ? 'chevron-down' : 'chevron-right'"
                  :size="15"
                />
                <span class="ellipsis">{{ albumName(entry) }}</span>
              </button>
              <span class="percent">{{ Math.round(entry.progress * 100) }}%</span>
            </div>
            <div
              class="progress-bar"
              role="progressbar"
              :aria-label="albumName(entry) + ' 整专下载进度'"
              :aria-valuenow="Math.round(entry.progress * 100)"
            >
              <div
                class="progress-fill"
                :style="{ transform: `scaleX(${entry.progress})`, '--fill-scale': entry.progress }"
              >
                <span v-if="entry.counts.downloading" class="fill-aurora aurora-band" />
              </div>
            </div>
            <div class="sub">{{ albumSummary(entry) }}</div>
            <div v-if="errors.has(entry.albumKey)" class="err" role="alert">
              {{ errors.get(entry.albumKey) }}
            </div>
          </div>
          <div
            class="ops album-ops"
            role="group"
            :aria-label="albumName(entry) + ' 整专操作'"
            :aria-busy="busy.has(entry.albumKey)"
          >
            <button
              v-for="op in availableActions(entry)"
              :key="op.action"
              type="button"
              class="op pressable"
              :title="op.label"
              :aria-label="op.label + '：' + albumName(entry)"
              :disabled="busy.has(entry.albumKey)"
              @click="actOnAlbum(entry, op.action)"
            >
              <AppIcon :name="op.icon" :size="16" />
            </button>
          </div>
        </div>
        <div
          :id="entry.kind === 'album' ? listId + '-tracks-' + i : undefined"
          :inert="entry.kind === 'album' && busy.has(entry.albumKey)"
        >
          <div v-for="t in visibleTasks(entry)" :key="t.taskKey" class="task" :class="t.status">
            <div class="cover">
              <img v-if="t.cover" :src="coverUrl(t.cover)" alt="" />
              <AppIcon v-else name="download" :size="18" />
            </div>
            <div class="meta">
              <div class="title-row">
                <span v-if="entry.kind === 'album' && (t.disc || t.trackNumber)" class="track-no">
                  {{ trackLabel(t) }}
                </span>
                <span class="song-title ellipsis" :title="t.title">{{ t.title }}</span>
                <span class="quality">{{ t.qualityName }}</span>
              </div>
              <div class="artist ellipsis">{{ t.artist }}</div>
              <div
                class="progress-bar"
                role="progressbar"
                :aria-label="t.title + ' 下载进度'"
                :aria-valuenow="Math.round(taskProgress(t) * 100)"
              >
                <div
                  class="progress-fill"
                  :style="{
                    transform: `scaleX(${taskProgress(t)})`,
                    '--fill-scale': taskProgress(t)
                  }"
                >
                  <span v-if="t.status === 'downloading'" class="fill-aurora aurora-band" />
                </div>
              </div>
              <div class="sub">
                <span class="status">{{ statusText(t.status) }}</span>
                <span v-if="t.status === 'completed'" class="done-mark" aria-label="已完成">
                  <AppIcon name="check" :size="13" />
                </span>
                <span v-if="t.status === 'downloading'" class="detail">
                  {{ fmtSpeed(t.speedBytesPerSec) }} · {{ fmtSize(t.downloadedBytes) }} /
                  {{ fmtSize(t.totalBytes) }}
                </span>
                <span v-else-if="t.status === 'failed'" class="err ellipsis">{{
                  t.errorMessage
                }}</span>
              </div>
            </div>
            <div class="ops">
              <button
                v-if="t.status === 'downloading' || t.status === 'waiting'"
                class="op pressable"
                title="暂停"
                :aria-label="'暂停 ' + t.title"
                @click="download.pause(t.taskKey)"
              >
                <AppIcon name="pause" :size="16" />
              </button>
              <button
                v-else-if="t.status === 'paused'"
                class="op pressable"
                title="继续"
                :aria-label="'继续 ' + t.title"
                @click="download.resume(t.taskKey)"
              >
                <AppIcon name="play" :size="16" />
              </button>
              <button
                v-else-if="t.status === 'failed'"
                class="op pressable"
                title="重试"
                :aria-label="'重试 ' + t.title"
                @click="download.retry(t.taskKey)"
              >
                <AppIcon name="download" :size="16" />
              </button>
              <button
                class="op pressable"
                title="移除"
                :aria-label="'移除 ' + t.title"
                @click="download.remove(t.taskKey)"
              >
                <AppIcon name="trash" :size="16" />
              </button>
            </div>
          </div>
        </div>
      </div>
    </TransitionGroup>
  </div>

  <div v-else class="empty">
    <span class="empty-icon"><AppIcon name="download" :size="40" /></span>
    <p class="empty-text">暂无下载任务</p>
    <p class="empty-hint">在歌曲上选择下载，即可离线收听</p>
  </div>
</template>

<style scoped>
.head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 14px;
}
.title {
  font-size: 14px;
  font-weight: 600;
  color: var(--color-font);
}
.clear {
  font-size: 12px;
  color: var(--color-font-label);
  transition: opacity var(--anim-dur-fast) var(--anim-ease-smooth);
}
.clear:not(:disabled):hover {
  color: var(--color-primary-font);
}
.list {
  position: relative;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.task {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 10px;
  border-radius: var(--radius-border);
  background: var(--color-primary-background);
}
.album {
  border-radius: var(--radius-border);
  background: var(--color-primary-background);
  container-type: inline-size;
}
.album .task {
  background: transparent;
  border-radius: 0;
}
.album .task:not(.album-head) {
  margin: 0 10px;
  padding: 9px 0 9px 20px;
  border-top: 1px solid var(--color-border);
}
.album-head .cover {
  width: 56px;
  height: 56px;
}
.album-toggle {
  display: flex;
  align-items: center;
  gap: 4px;
  min-width: 0;
  padding: 2px 0;
  border-radius: var(--radius-border);
  font-size: 14px;
  font-weight: 600;
}
.album-toggle:hover {
  color: var(--color-primary-font);
}
.album-toggle .app-icon,
.track-no {
  flex: none;
}
.percent,
.track-no {
  font-variant-numeric: tabular-nums;
  font-size: 12px;
}
.percent {
  margin-left: auto;
  color: var(--color-primary-font);
}
.track-no {
  color: var(--color-font-label);
}
.album-head .sub {
  line-height: 1.5;
  font-variant-numeric: tabular-nums;
}
@container (max-width: 480px) {
  .album-head {
    flex-wrap: wrap;
    row-gap: 4px;
  }
  .album-ops {
    width: 100%;
    justify-content: flex-end;
    flex-wrap: wrap;
  }
  .album .task:not(.album-head) {
    padding-left: 0;
  }
}
button:focus-visible {
  outline: 2px solid var(--color-focus-ring, var(--color-primary));
  outline-offset: 2px;
}
button:disabled {
  cursor: default;
  opacity: 0.5;
}
.download-task-enter-active {
  animation: download-task-in var(--anim-dur-base) var(--anim-ease-standard) both;
  animation-delay: var(--download-delay, 0ms);
}
.download-task-leave-active {
  position: absolute;
  width: 100%;
  opacity: 0;
  transform: translate3d(18px, 0, 0);
  transition:
    transform var(--anim-dur-fast) var(--anim-ease-standard),
    opacity var(--anim-dur-fast) var(--anim-ease-smooth);
}
.download-task-move {
  transition: transform var(--anim-dur-fast) var(--anim-ease-smooth);
}
@keyframes download-task-in {
  from {
    opacity: 0;
    transform: translate3d(12px, 0, 0);
  }
  to {
    opacity: 1;
    transform: translate3d(0, 0, 0);
  }
}
.cover {
  flex: none;
  width: 44px;
  height: 44px;
  display: flex;
  align-items: center;
  justify-content: center;
  border-radius: var(--radius-border);
  overflow: hidden;
  color: var(--color-font-label);
  background: var(--color-primary-background-hover);
}
.cover img {
  width: 100%;
  height: 100%;
  object-fit: cover;
}
.meta {
  flex: 1;
  min-width: 0;
}
.title-row {
  display: flex;
  align-items: center;
  gap: 8px;
}
.song-title {
  font-size: 13px;
  color: var(--color-font);
}
.quality {
  flex: none;
  font-size: 11px;
  color: var(--color-primary-font);
}
.artist {
  font-size: 12px;
  color: var(--color-font-label);
}
.progress-bar {
  height: 3px;
  margin: 6px 0 4px;
  border-radius: 999px;
  background: var(--color-primary-background-hover);
}
.progress-fill {
  position: relative;
  height: 100%;
  border-radius: 999px;
  /* 光带子层用反向 scaleX 抵消这里的压缩，故需裁掉超出填充宽度的部分 */
  overflow: hidden;
  transform-origin: left center;
  background: var(--color-primary);
  transition: transform var(--anim-dur-fast) linear;
}
/* 极光流光：填充层用 scaleX 表示百分比，会把子元素横向压扁，因此这里用
   1/scale 反向拉伸，使渐变始终以 1:1 真实比例呈现（低百分比时也不糊）。
   父层 overflow:hidden 在本地坐标系裁切，等效于"进度推进时逐段揭开光带"。
   --fill-scale 为 0 时 calc 会除零 → 用 max() 兜底，避免 NaN 导致整层消失。 */
.fill-aurora {
  position: absolute;
  inset: 0;
  pointer-events: none;
  transform-origin: left center;
  transform: scaleX(calc(1 / max(var(--fill-scale, 1), 0.001)));
  /* 下载场景需要活性，比全局默认 7s 更快 */
  --anim-dur-aurora: 5s;
}
.done-mark {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 18px;
  height: 18px;
  border-radius: 50%;
  color: var(--color-main-background);
  background-color: var(--color-primary);
  animation: done-pop var(--anim-dur-base) var(--anim-ease-spring) both;
}
@keyframes done-pop {
  from {
    opacity: 0;
    transform: scale(0.5);
  }
  to {
    opacity: 1;
    transform: scale(1);
  }
}
.task.completed .progress-fill {
  background: var(--color-primary);
}
.task.failed .progress-fill {
  background: #e05a5a;
}
.sub {
  display: flex;
  gap: 10px;
  font-size: 11px;
  color: var(--color-font-label);
}
.status {
  flex: none;
}
.err {
  color: #e05a5a;
}
.ops {
  flex: none;
  display: flex;
  gap: 6px;
}
.op {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 30px;
  height: 30px;
  border-radius: 50%;
  color: var(--color-font-label);
  transition: opacity var(--anim-dur-fast) var(--anim-ease-smooth);
}
.op:not(:disabled):hover {
  color: var(--color-primary-font);
  background: var(--color-primary-background-hover);
}

.empty {
  height: 100%;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 8px;
}
.empty-icon {
  display: flex;
  color: var(--color-font-label);
  opacity: 0.5;
  margin-bottom: 4px;
}
.empty-text {
  font-size: 15px;
  color: var(--color-font);
}
.empty-hint {
  font-size: 13px;
  color: var(--color-font-label);
}
</style>
