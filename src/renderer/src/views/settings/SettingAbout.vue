<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { useApi } from '../../composables/useApi'
import type { UpdaterEvent, UpdaterState } from '@common'
import BaseBtn from '../../components/BaseBtn.vue'

const api = useApi()

const version = ref('')
const state = ref<UpdaterState>({
  status: 'idle',
  info: null,
  percent: 0,
  downloadedBytes: 0,
  totalBytes: 0,
  filePath: '',
  error: ''
})
let updaterUnsub: (() => void) | null = null

const status = computed(() => state.value.status)
const info = computed(() => state.value.info)
const latestVersion = computed(() => info.value?.version.trim().replace(/^[vV]/, '') ?? '')

function formatMb(bytes: number): string {
  return (bytes / 1024 / 1024).toFixed(1)
}

const statusMsg = computed(() => {
  const current = state.value
  switch (current.status) {
    case 'checking':
      return '正在检查更新…'
    case 'available':
      return `发现新版本 v${latestVersion.value}`
    case 'not-available':
      return '已是最新版本'
    case 'downloading':
      return current.percent >= 0
        ? `下载中 ${Math.round(current.percent)}%（${formatMb(current.downloadedBytes)} / ${formatMb(current.totalBytes)} MB）`
        : '下载中…'
    case 'downloaded':
      return `新版本 v${latestVersion.value} 已就绪`
    case 'error':
      return current.error ? `更新出错：${current.error}` : '检查更新失败'
    default:
      return ''
  }
})

async function refreshState(): Promise<void> {
  state.value = await api.updater.getState()
}

async function checkUpdate(): Promise<void> {
  await api.updater.check()
  await refreshState()
}

async function downloadUpdate(): Promise<void> {
  await api.updater.download()
  await refreshState()
}

async function cancelDownload(): Promise<void> {
  await api.updater.cancelDownload()
  await refreshState()
}

async function installUpdate(): Promise<void> {
  await api.updater.install()
  await refreshState()
}

async function openRelease(): Promise<void> {
  const url = info.value?.releaseUrl
  if (url) await api.updater.openUrl(url)
}

function applyEvent(e: UpdaterEvent): void {
  const current = state.value
  switch (e.type) {
    case 'checking':
      if (!e.silent) state.value = { ...current, status: 'checking', error: '' }
      break
    case 'available':
      state.value = {
        ...current,
        status: 'available',
        info: e.info,
        percent: 0,
        downloadedBytes: 0,
        totalBytes: 0,
        filePath: '',
        error: ''
      }
      break
    case 'not-available':
      state.value = {
        ...current,
        status: 'not-available',
        info: null,
        percent: 0,
        downloadedBytes: 0,
        totalBytes: 0,
        filePath: '',
        error: ''
      }
      break
    case 'progress':
      state.value = {
        ...current,
        status: 'downloading',
        percent: e.percent,
        downloadedBytes: e.downloadedBytes,
        totalBytes: e.totalBytes,
        error: ''
      }
      break
    case 'downloaded':
      state.value = {
        ...current,
        status: 'downloaded',
        info: e.info,
        percent: 100,
        downloadedBytes: e.info.size,
        totalBytes: e.info.size,
        filePath: e.filePath,
        error: ''
      }
      break
    case 'cancelled':
      state.value = {
        ...current,
        status: 'available',
        info: e.info ?? current.info,
        percent: 0,
        downloadedBytes: 0,
        totalBytes: 0,
        filePath: '',
        error: ''
      }
      break
    case 'error':
      if (e.silent) break
      state.value = { ...current, status: 'error', error: e.message }
      break
  }
}

onMounted(async () => {
  version.value = await api.app.getVersion()
  await refreshState().catch(() => {})
  updaterUnsub = api.updater.onEvent(applyEvent)
})
onUnmounted(() => updaterUnsub?.())
</script>

<template>
  <dt id="about">关于软件</dt>
  <dd>
    <h3 id="about_version">软件信息</h3>
    <div>
      <p class="p">坤音neo KunYin Desktop v{{ version }}</p>
      <p class="p desc">聚合多平台音源的桌面音乐播放器</p>
    </div>
  </dd>
  <dd>
    <h3 id="about_update">软件更新</h3>
    <div>
      <div class="p row">
        <BaseBtn v-if="status === 'downloaded'" min class="primary" @click="installUpdate">
          立即安装
        </BaseBtn>
        <BaseBtn v-else-if="status === 'downloading'" min @click="cancelDownload">
          取消下载
        </BaseBtn>
        <BaseBtn v-else-if="status === 'available'" min class="primary" @click="downloadUpdate">
          下载更新
        </BaseBtn>
        <BaseBtn v-else min :disabled="status === 'checking'" @click="checkUpdate">
          {{ status === 'checking' ? '检查中…' : '检查更新' }}
        </BaseBtn>
        <BaseBtn v-if="info?.releaseUrl" min outline @click="openRelease">打开发布页</BaseBtn>
        <span v-if="statusMsg" class="msg">{{ statusMsg }}</span>
      </div>
      <div
        v-if="status === 'downloading'"
        class="progress"
        role="progressbar"
        aria-label="更新下载进度"
        :aria-valuenow="Math.round(state.percent)"
        aria-valuemin="0"
        aria-valuemax="100"
      >
        <div class="progress-fill" :style="{ transform: `scaleX(${state.percent / 100})` }" />
      </div>
      <p v-if="info && info.logs && status !== 'not-available'" class="p desc notes">
        {{ info.logs }}
      </p>
      <p v-if="status === 'downloaded'" class="p desc">
        安装包已校验（大小与 SHA-256 与发布资产一致），点击「立即安装」将启动安装程序并退出当前应用。
      </p>
    </div>
  </dd>
</template>

<style scoped>
.desc {
  font-size: 12px;
  color: var(--color-font-label);
}
.row {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}
.primary {
  color: #fff;
  background: var(--color-primary);
}
.msg {
  font-size: 12px;
  color: var(--color-font-label);
}
.progress {
  margin-top: 10px;
  height: 4px;
  border-radius: 999px;
  overflow: hidden;
  background: var(--color-border);
}
.progress-fill {
  height: 100%;
  transform-origin: left center;
  background: var(--color-primary);
  transition: transform var(--anim-dur-fast) var(--anim-ease-standard);
}
.notes {
  margin-top: 8px;
  white-space: pre-wrap;
  line-height: 1.6;
}
</style>
