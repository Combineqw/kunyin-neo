<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { useRoute } from 'vue-router'
import BaseSelect from '../components/BaseSelect.vue'
import BaseBtn from '../components/BaseBtn.vue'
import DetailHeader from '../components/DetailHeader.vue'
import SongRow from '../components/SongRow.vue'
import { usePlayerStore, type QueueSource } from '../stores/player'
import { useLibraryStore } from '../stores/library'
import {
  getMusicItemKey,
  PLATFORMS,
  PLATFORM_NAMES,
  type MusicItem,
  type MusicSource
} from '@common'

const route = useRoute()
const player = usePlayerStore()
const library = useLibraryStore()

const info = ref<{ name: string; cover?: string; creator?: string; total?: number }>({ name: '' })
const tracks = ref<MusicItem[]>([])
const loading = ref(false)
const loadingMore = ref(false)
const hasMore = ref(false)
const loadMoreTarget = ref<HTMLElement>()
const loadError = ref('')
const queueError = ref('')
const preparingQueue = ref(false)
let loadSerial = 0
let playSerial = 0
let onlinePage = 0
let stagnantPages = 0
let loadMoreObserver: IntersectionObserver | undefined
let nextPageRequest: Promise<void> | undefined
let lastPageKeys = ''
const MAX_PAGES_WITHOUT_TRACKS = 3
const playlistSourceOptions = [
  { id: 'original', label: '歌曲原音源' },
  ...PLATFORMS.map((id) => ({ id, label: PLATFORM_NAMES[id] }))
]
const preferredPlaybackSource = ref<MusicSource>()
const previewResults = ref<{ original: MusicItem; matched: MusicItem | null; failed: boolean }[]>([])
const previewStart = ref<number>()
const previewLoading = ref(false)
const PREVIEW_BATCH_SIZE = 5
let previewSerial = 0

function clearSourcePreview(): void {
  previewSerial++
  previewStart.value = undefined
  previewLoading.value = false
  previewResults.value = []
}

function setPreferredPlaybackSource(value: string): void {
  clearSourcePreview()
  preferredPlaybackSource.value = PLATFORMS.find((platform) => platform === value)
}

async function previewSource(start: number): Promise<void> {
  const source = preferredPlaybackSource.value
  const sample = tracks.value.slice(start, start + PREVIEW_BATCH_SIZE)
  if (!source || !sample.length || previewLoading.value) return
  const request = ++previewSerial
  previewStart.value = start
  previewResults.value = []
  previewLoading.value = true
  for (const original of sample) {
    let matched: MusicItem | null = null
    let failed = false
    try {
      matched = original.type === source ? original : await window.api.search.matchTrack(source, original)
    } catch {
      failed = true
    }
    if (request !== previewSerial) return
    previewResults.value.push({ original, matched, failed })
  }
  previewLoading.value = false
}

async function loadOnlinePage(
  source: MusicSource,
  id: string,
  page: number
): Promise<{ result: MusicItem[]; hasNext: boolean }> {
  const response = await window.api.discover.playlistSongs(source, id, page, 100)
  return { result: response.result, hasNext: response.hasNext }
}

function observeLoadMoreTarget(): void {
  loadMoreObserver?.disconnect()
  const target = loadMoreTarget.value
  if (!target || !hasMore.value || preparingQueue.value || loadError.value) return
  loadMoreObserver = new IntersectionObserver(
    (entries) => {
      if (entries.some((entry) => entry.isIntersecting)) void loadMore()
    },
    { rootMargin: '320px 0px' }
  )
  loadMoreObserver.observe(target)
}

async function loadMore(): Promise<void> {
  const serial = loadSerial
  try {
    await requestNextPage()
  } catch {
    if (serial === loadSerial) loadError.value = '暂时无法加载更多歌曲'
  } finally {
    await nextTick()
    if (serial === loadSerial) observeLoadMoreTarget()
  }
}

function requestNextPage(): Promise<void> {
  const source = route.query.source as MusicSource | undefined
  if (!source || loading.value || !hasMore.value) return Promise.resolve()
  if (nextPageRequest) return nextPageRequest
  const serial = loadSerial
  const id = String(route.params.playlistId)
  loadingMore.value = true
  loadError.value = ''
  const page = onlinePage + 1
  nextPageRequest = loadOnlinePage(source, id, page)
    .then((response) => {
      if (serial !== loadSerial) return
      const appended = response.result
      const pageKeys = JSON.stringify(appended.map(getMusicItemKey))
      if (
        !response.hasNext &&
        !response.result.length &&
        (info.value.total ?? 0) > tracks.value.length
      ) {
        throw new Error('在线歌单提前结束')
      }
      const stagnant = !appended.length || pageKeys === lastPageKeys
      if (response.hasNext && stagnant && stagnantPages + 1 >= MAX_PAGES_WITHOUT_TRACKS) {
        throw new Error('在线歌单分页没有继续推进')
      }
      stagnantPages = stagnant ? stagnantPages + 1 : 0
      lastPageKeys = pageKeys
      tracks.value = [...tracks.value, ...appended]
      onlinePage = page
      hasMore.value = response.hasNext
    })
    .finally(() => {
      if (serial !== loadSerial) return
      loadingMore.value = false
      nextPageRequest = undefined
    })
  return nextPageRequest
}

async function load(): Promise<void> {
  const serial = ++loadSerial
  ++playSerial
  clearSourcePreview()
  preparingQueue.value = false
  loadError.value = ''
  queueError.value = ''
  preferredPlaybackSource.value = PLATFORMS.find((platform) => platform === route.query.playbackSource)
  loading.value = true
  loadingMore.value = false
  hasMore.value = false
  onlinePage = 0
  stagnantPages = 0
  nextPageRequest = undefined
  lastPageKeys = ''
  loadMoreObserver?.disconnect()
  info.value = { name: '' }
  tracks.value = []
  const source = route.query.source as MusicSource | undefined
  const id = String(route.params.playlistId)
  try {
    if (source) {
      // 在线歌单（来自搜索/详情跳转）
      const detail = await window.api.discover.playlistInfo(source, id)
      if (serial !== loadSerial) return
      info.value = detail
        ? { name: detail.name, cover: detail.cover, creator: detail.creator, total: detail.total }
        : { name: '歌单' }
      const result = await loadOnlinePage(source, id, 0)
      if (serial === loadSerial) {
        if (!result.hasNext && !result.result.length && (info.value.total ?? 0) > 0) {
          throw new Error('在线歌单提前结束')
        }
        tracks.value = result.result
        lastPageKeys = JSON.stringify(result.result.map(getMusicItemKey))
        hasMore.value = result.hasNext
      }
    } else {
      // 本地歌单
      const pid = Number(id)
      const pl = library.playlists.find((p) => p.id === pid)
      info.value = { name: pl?.name ?? '歌单', cover: pl?.coverUrl, total: pl?.songCount }
      const result = await library.playlistSongs(pid)
      if (serial === loadSerial) tracks.value = result
    }
  } catch {
    if (serial === loadSerial) loadError.value = '暂时无法读取这个歌单'
  } finally {
    if (serial === loadSerial) {
      loading.value = false
      await nextTick()
      observeLoadMoreTarget()
    }
  }
}

watch(() => [route.params.playlistId, route.query.source, route.query.playbackSource], load, { immediate: true })
onBeforeUnmount(() => {
  ++loadSerial
  ++playSerial
  clearSourcePreview()
  loadMoreObserver?.disconnect()
})

// 歌单播放队列 = 整个歌单（上一首/下一首在单内导航）；在线/本地歌单均不累积进试听列表
const queueSource = computed<QueueSource>(() => {
  const id = String(route.params.playlistId)
  const source = route.query.source as MusicSource | undefined
  return source
    ? { kind: 'platform', id: `${source}:${id}`, name: info.value.name }
    : { kind: 'local', id, name: info.value.name }
})

const replaceablePlaylistId = computed(() => {
  if (route.query.source) return undefined
  const id = Number(route.params.playlistId)
  return Number.isSafeInteger(id) && id > 0 ? id : undefined
})
const replaceableQueueKind = computed(() =>
  replaceablePlaylistId.value != null &&
  library.playlists.find((playlist) => playlist.id === replaceablePlaylistId.value)?.systemKind === 'trial'
    ? 'trial'
    : 'local'
)

const playlistCurrent = computed(() => {
  const active = player.queueSource
  const source = queueSource.value
  if (active?.kind === source.kind && active.id === source.id) {
    return player.currentQueueItem ?? player.current
  }
  return player.current
})

function isActive(item: MusicItem): boolean {
  const current = playlistCurrent.value
  return !!current && getMusicItemKey(current) === getMusicItemKey(item)
}

const currentTrackIndex = computed(() => {
  const current = playlistCurrent.value
  if (!current) return -1
  const activeQueue = player.queueSource
  if (activeQueue?.kind === queueSource.value.kind && activeQueue.id === queueSource.value.id) {
    const index = player.index
    if (tracks.value[index] && isActive(tracks.value[index])) return index
  }
  return tracks.value.findIndex((track) => getMusicItemKey(track) === getMusicItemKey(current))
})

const trackList = ref<HTMLElement>()
function locatePlayingTrack(): void {
  trackList.value
    ?.querySelector<HTMLElement>(`[data-playlist-index="${currentTrackIndex.value}"]`)
    ?.scrollIntoView({ block: 'center' })
}

async function play(startIndex: number): Promise<void> {
  if (loading.value || !tracks.value[startIndex]) return
  const request = ++playSerial
  const serial = loadSerial
  const preferredSource = preferredPlaybackSource.value
  const origin = queueSource.value
  const isCurrent = (): boolean => request === playSerial && serial === loadSerial
  queueError.value = ''
  if (hasMore.value) {
    preparingQueue.value = true
    loadMoreObserver?.disconnect()
  }
  try {
    while (isCurrent() && hasMore.value) await requestNextPage()
    if (isCurrent()) player.playPlaylist(tracks.value, startIndex, preferredSource, origin)
  } catch {
    if (isCurrent()) queueError.value = '暂时无法读取完整歌单，请重试播放'
  } finally {
    if (isCurrent()) preparingQueue.value = false
  }
}
function playAll(): void {
  void play(0)
}
</script>

<template>
  <div class="page">
    <DetailHeader
      :cover="info.cover"
      :title="info.name"
      :subtitle="info.creator"
      :meta="`${info.total ?? tracks.length} 首歌曲`"
      @play-all="playAll"
    >
      <template #actions>
        <div class="playback-source">
          <label for="playlist-detail-playback-source">播放音源</label>
          <BaseSelect
            id="playlist-detail-playback-source"
            class="source-select"
            :model-value="preferredPlaybackSource ?? 'original'"
            :list="playlistSourceOptions"
            @update:model-value="setPreferredPlaybackSource"
          />
          <BaseBtn
            v-if="preferredPlaybackSource && tracks.length"
            min
            outline
            :disabled="previewLoading"
            @click="previewSource(0)"
          >匹配预览</BaseBtn>
          <BaseBtn v-if="currentTrackIndex >= 0" min outline @click="locatePlayingTrack">
            定位正在播放
          </BaseBtn>
        </div>
      </template>
    </DetailHeader>
    <section v-if="previewStart !== undefined" class="match-preview" aria-labelledby="source-preview-title">
      <header>
        <strong id="source-preview-title">音源匹配预览</strong>
        <BaseBtn min outline @click="clearSourcePreview">关闭</BaseBtn>
      </header>
      <ul>
        <li v-for="({ original, matched, failed }, offset) in previewResults" :key="offset">
          <span>{{ original.title }} · {{ original.artist }}</span>
          <span v-if="matched">{{ matched.title }} · {{ matched.album || PLATFORM_NAMES[matched.type] }}</span>
          <span v-else>{{ failed ? '查询失败，播放时尝试原音源' : '未匹配，播放时尝试原音源' }}</span>
        </li>
      </ul>
      <p v-if="previewLoading" role="status">正在匹配…</p>
      <div v-else class="match-preview-navigation">
        <BaseBtn v-if="previewStart > 0" min outline @click="previewSource(previewStart - PREVIEW_BATCH_SIZE)">
          上一组
        </BaseBtn>
        <BaseBtn v-if="previewStart + PREVIEW_BATCH_SIZE < tracks.length" min outline
          @click="previewSource(previewStart + PREVIEW_BATCH_SIZE)"
        >下一组</BaseBtn>
      </div>
    </section>
    <div v-if="preparingQueue" class="hint" role="status">正在读取完整歌单…</div>
    <div v-else-if="queueError" class="hint" role="alert">{{ queueError }}</div>
    <div v-if="loading" class="hint">加载中…</div>
    <div v-else-if="loadError && !tracks.length" class="hint" role="alert">
      {{ loadError }}
      <button type="button" class="retry pressable" @click="load">重试</button>
    </div>
    <div v-else ref="trackList" class="list">
      <SongRow
        v-for="(t, i) in tracks"
        :key="`${i}:${getMusicItemKey(t)}`"
        :item="t"
        :index="i"
        :data-playlist-index="i"
        :active="isActive(t)"
        :replaceable-in="replaceablePlaylistId"
        :replaceable-queue-kind="replaceableQueueKind"
        @play="void play(i)"
      />
      <div ref="loadMoreTarget" class="load-more" aria-live="polite">
        <span v-if="loadError">
          {{ loadError }}
          <button type="button" class="retry pressable" @click="loadMore">重试</button>
        </span>
        <span v-else-if="loadingMore">加载更多…</span>
        <span v-else-if="hasMore">继续滚动以加载更多</span>
      </div>
    </div>
  </div>
</template>

<style scoped>
.page {
  width: 100%;
  min-height: 100%;
  box-sizing: border-box;
  padding-bottom: 16px;
}
.playback-source {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  color: var(--color-font-label);
  font-size: 12px;
}
.source-select {
  min-width: 116px;
  height: 32px;
}
.match-preview {
  margin: 0 0 12px;
  padding: 12px 16px;
  border: 1px solid var(--color-border);
  border-radius: var(--form-radius);
  font-size: 12px;
}
.match-preview header,
.match-preview-navigation {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.match-preview ul { list-style: none; margin: 8px 0; padding: 0; }
.match-preview li {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px;
  padding: 7px 0;
  border-bottom: 1px solid var(--color-border);
  overflow-wrap: anywhere;
}
.match-preview li > span + span { color: var(--color-font-label); }
.list {
  display: flex;
  flex-direction: column;
}
.list > :deep(.song-row) {
  content-visibility: auto;
  contain-intrinsic-size: 60px;
}
.load-more {
  min-height: 30px;
  padding: 10px 0;
  text-align: center;
  color: var(--color-font-label);
  font-size: 12px;
}
.hint {
  padding: 20px 0;
  text-align: center;
  font-size: 13px;
  color: var(--color-font-label);
}
.retry {
  margin-left: 8px;
  padding: 4px 8px;
  border-radius: var(--form-radius);
  color: var(--color-primary-font);
  background: var(--color-primary-background);
}
</style>
