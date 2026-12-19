<script setup lang="ts">
import { computed, onMounted, watch } from 'vue'
import { storeToRefs } from 'pinia'
import { useRouter } from 'vue-router'
import {
  PLAYLIST_DIRECTORIES,
  SEARCH_TYPES,
  supportedSearchTypes,
  useSearchStore,
  type PlaylistDirectory
} from '../stores/search'
import { usePlayerStore } from '../stores/player'
import { useArtistStore } from '../stores/artist'
import {
  PLATFORMS,
  PLATFORM_NAMES,
  PLATFORM_SHORT_TAGS,
  getMusicItemKey,
  type ArtistInfoResult,
  type MusicSource
} from '@common'
import SongRow from '../components/SongRow.vue'
import AppTabs from '../components/AppTabs.vue'
import AppIcon from '../components/AppIcon.vue'
import { coverUrl } from '../utils/cover'

defineOptions({ name: 'SearchView' })

const router = useRouter()
const searchStore = useSearchStore()
const player = usePlayerStore()
const artistStore = useArtistStore()
const {
  source,
  aggregateMode,
  keyword,
  searchType,
  results,
  playlistDirectories,
  playlistFilter,
  albumResults,
  artistResults,
  loading,
  loadingMore,
  searchError,
  hasNext,
  hotWords,
  history,
  aggregateSources,
  aggregateResults,
  aggregateStatus,
  aggregateErrors,
  aggregateHasNext,
  aggregateLoadingMore
} = storeToRefs(searchStore)

const sourceTabs = [
  { id: 'all', label: '全部' },
  ...PLATFORMS.map((p) => ({ id: p, label: PLATFORM_NAMES[p] }))
]
const selectedSourceTab = computed(() => (aggregateMode.value ? 'all' : source.value))

// 聚合搜索提供单曲与歌单，其余类型按音源能力开放。
const typeTabs = computed(() =>
  SEARCH_TYPES.filter((t) =>
    aggregateMode.value ? t.id === 'song' || t.id === 'playlist' : supportedSearchTypes(source.value).includes(t.id)
  )
)
const showTypeTabs = computed(() => typeTabs.value.length > 1)

function switchSource(id: string): void {
  aggregateMode.value = id === 'all'
  if (id !== 'all') source.value = id as MusicSource
  if (aggregateMode.value && searchType.value !== 'playlist') searchType.value = 'song'
  else searchStore.ensureTypeSupported()
  if (keyword.value) void searchStore.search()
  else {
    searchStore.invalidatePendingSearch()
    if (!aggregateMode.value) void searchStore.loadHot()
  }
}

function isActive(item: (typeof results.value)[number]): boolean {
  return !!player.current && getMusicItemKey(player.current) === getMusicItemKey(item)
}

const playlistFilters = [
  { id: 'all', label: '所有目录' },
  ...PLAYLIST_DIRECTORIES.map((platform) => ({ id: platform, label: PLATFORM_NAMES[platform] }))
]
const visiblePlaylistDirectories = computed(() =>
  PLAYLIST_DIRECTORIES.filter((platform) => playlistFilter.value === 'all' || platform === playlistFilter.value)
)

function openPlaylist(id: string, directory: PlaylistDirectory): void {
  const playbackSource = !aggregateMode.value && source.value === 'am' ? 'am' : undefined
  void router.push({
    name: 'playlist',
    params: { playlistId: id },
    query: { source: directory, playbackSource }
  })
}
function openAlbum(id: string): void {
  void router.push({ name: 'album', params: { albumKey: `${source.value}:${id}` } })
}
/** 先缓存搜索结果里的歌手信息，详情页进入即可渲染头像/名称，不必空等接口 */
function openArtist(a: ArtistInfoResult): void {
  artistStore.cachePreview(a)
  void router.push({ name: 'artist', params: { artistKey: `${source.value}:${a.id}` } })
}

const showBlank = computed(
  () =>
    !loading.value &&
    !keyword.value &&
    !results.value.length &&
    !albumResults.value.length &&
    !artistResults.value.length &&
    !aggregateSources.value.length
)

onMounted(() => {
  if (!results.value.length && !keyword.value) void searchStore.loadHot()
})

// 音源热搜词随 tab 切换刷新（无检索时）
watch(source, () => {
  if (!keyword.value) void searchStore.loadHot()
})
</script>

<template>
  <div class="search-view">
    <div class="header">
      <AppTabs label="搜索音源" :model-value="selectedSourceTab" :list="sourceTabs" @change="switchSource" />
      <AppTabs
        v-if="showTypeTabs"
        class="type-tabs"
        label="搜索类型"
        :model-value="searchType"
        :list="typeTabs"
        @change="(id) => void searchStore.switchType(id as typeof searchType)"
      />
    </div>
    <div class="body">
      <!-- 单音源检索失败：必须与「没有结果」区分，否则音源不可用会被显示成没搜到 -->
      <div v-if="!aggregateMode && searchError && !loading" class="search-error">
        <p class="source-message error">{{ searchError }}</p>
        <button class="more-btn pressable" @click="void searchStore.retrySearch()">重试</button>
      </div>

      <div
        v-if="loading && searchType !== 'playlist' && !(aggregateMode && aggregateSources.length)"
        class="skeleton-list"
        aria-label="搜索中"
      >
        <span v-for="i in 6" :key="i" class="skeleton-row">
          <i class="skeleton-cover" />
          <i class="skeleton-copy" />
        </span>
      </div>

      <!-- 单曲结果 -->
      <template v-else-if="searchType === 'song' && aggregateMode">
        <section v-for="platform in aggregateSources" :key="platform" class="source-results">
          <header class="source-heading">
            <strong>{{ PLATFORM_NAMES[platform] }}</strong>
            <span v-if="aggregateStatus[platform] === 'loading'">搜索中</span>
            <span v-else-if="aggregateStatus[platform] === 'error'">请求失败</span>
            <span v-else>{{ aggregateResults[platform]?.length ?? 0 }} 首</span>
          </header>
          <SongRow
            v-for="(item, index) in aggregateResults[platform] ?? []"
            :key="`${platform}:${getMusicItemKey(item)}`"
            :item="item"
            :index="index"
            :active="isActive(item)"
            :source-tag="PLATFORM_SHORT_TAGS[platform]"
            @play="player.playInTrial(item)"
          />
          <p v-if="aggregateErrors[platform]" class="source-message error">
            {{ aggregateErrors[platform] }}
          </p>
          <p v-else-if="aggregateStatus[platform] === 'error'" class="source-message">该音源暂不可用</p>
          <p
            v-else-if="aggregateStatus[platform] === 'done' && !aggregateResults[platform]?.length"
            class="source-message"
          >
            无匹配结果
          </p>
          <button
            v-if="aggregateHasNext[platform]"
            class="more-btn pressable"
            :disabled="aggregateLoadingMore[platform]"
            @click="void searchStore.loadMoreSource(platform)"
          >
            {{
              aggregateLoadingMore[platform]
                ? '加载中…'
                : aggregateErrors[platform]
                  ? '重试'
                  : `${PLATFORM_NAMES[platform]} · 加载更多`
            }}
          </button>
        </section>
        <div v-if="keyword && !aggregateSources.length && !loading" class="empty">
          未找到「{{ keyword }}」相关歌曲
        </div>
      </template>

      <template v-else-if="searchType === 'song'">
        <div v-if="results.length" class="list">
          <!-- 试听模型：该曲进试听列表，队列 = 整个试听列表（不变成搜索结果，也不单曲循环） -->
          <div v-for="(item, i) in results" :key="getMusicItemKey(item)">
            <SongRow
              :item="item"
              :index="i"
              :active="isActive(item)"
              @play="player.playInTrial(item)"
            />
          </div>
        </div>
        <div v-else-if="keyword && !searchError" class="empty">未找到「{{ keyword }}」相关歌曲</div>
      </template>

      <template v-else-if="searchType === 'playlist' && keyword">
        <AppTabs
          label="歌单目录"
          :model-value="playlistFilter"
          :list="playlistFilters"
          @change="(id) => (playlistFilter = id as PlaylistDirectory | 'all')"
        />
        <template v-for="platform in visiblePlaylistDirectories" :key="platform">
          <section v-if="playlistDirectories[platform]" class="source-results">
            <header class="source-heading">
              <strong>{{ PLATFORM_NAMES[platform] }}</strong>
              <span v-if="playlistDirectories[platform]?.busy" role="status">加载中…</span>
            </header>
            <div class="card-list">
              <button
                v-for="playlist in playlistDirectories[platform]?.items"
                :key="playlist.id"
                class="card-row pressable pressable-subtle"
                @click="openPlaylist(playlist.id, platform)"
              >
                <img v-if="playlist.cover" class="cover" :src="coverUrl(playlist.cover)" loading="lazy" alt="" />
                <div v-else class="cover placeholder"><AppIcon name="library" :size="22" /></div>
                <div class="meta">
                  <span class="name ellipsis">{{ playlist.name }}</span>
                  <span class="sub ellipsis">
                    {{ [playlist.creator, playlist.total ? `${playlist.total} 首` : ''].filter(Boolean).join(' · ') }}
                  </span>
                </div>
              </button>
            </div>
            <p v-if="playlistDirectories[platform]?.error" class="source-message error" role="status">
              {{ playlistDirectories[platform]?.error }}
            </p>
            <p v-else-if="!playlistDirectories[platform]?.busy && !playlistDirectories[platform]?.items.length"
              class="source-message">未找到相关歌单</p>
            <button
              v-if="playlistDirectories[platform]?.hasNext"
              class="more-btn pressable"
              :disabled="playlistDirectories[platform]?.busy"
              @click="void searchStore.loadPlaylistDirectory(platform)"
            >
              {{ playlistDirectories[platform]?.error ? '重试' : '加载更多歌单' }}
            </button>
          </section>
        </template>
      </template>

      <!-- 专辑结果（Android AlbumSearchResultsList：圆角封面 + 名称 + 歌手 · N首） -->
      <template v-else-if="searchType === 'album'">
        <div v-if="albumResults.length" class="card-list">
          <button
            v-for="a in albumResults"
            :key="a.id"
            class="card-row pressable pressable-subtle"
            @click="openAlbum(a.id)"
          >
            <img v-if="a.cover" class="cover" :src="coverUrl(a.cover)" loading="lazy" alt="" />
            <div v-else class="cover placeholder"><AppIcon name="library" :size="22" /></div>
            <div class="meta">
              <span class="name ellipsis">{{ a.name }}</span>
              <span class="sub ellipsis">
                {{
                  [a.artist, a.total ? `${a.total} 首` : '', a.publishTime]
                    .filter(Boolean)
                    .join(' · ')
                }}
              </span>
            </div>
          </button>
        </div>
        <div v-else-if="keyword && !searchError" class="empty">未找到「{{ keyword }}」相关专辑</div>
      </template>

      <!-- 歌手结果（Android ArtistSearchResultsList：圆形头像 + 名称 + N张专辑 · M首） -->
      <template v-else>
        <div v-if="artistResults.length" class="card-list">
          <button
            v-for="a in artistResults"
            :key="a.id"
            class="card-row pressable pressable-subtle"
            @click="openArtist(a)"
          >
            <img
              v-if="a.cover"
              class="cover round"
              :src="coverUrl(a.cover)"
              loading="lazy"
              alt=""
            />
            <div v-else class="cover round placeholder"><AppIcon name="library" :size="22" /></div>
            <div class="meta">
              <span class="name ellipsis">{{ a.name }}</span>
              <span class="sub ellipsis">
                {{
                  [
                    a.albumCount ? `${a.albumCount} 张专辑` : '',
                    a.songCount ? `${a.songCount} 首` : ''
                  ]
                    .filter(Boolean)
                    .join(' · ')
                }}
              </span>
            </div>
          </button>
        </div>
        <div v-else-if="keyword && !searchError" class="empty">未找到「{{ keyword }}」相关歌手</div>
      </template>

      <!-- 加载更多（Android 无限滚动的按钮版） -->
      <div v-if="!aggregateMode && !loading && hasNext && keyword" class="more">
        <button class="more-btn pressable" :disabled="loadingMore" @click="void searchStore.loadMore()">
          {{ loadingMore ? '加载中…' : '加载更多' }}
        </button>
      </div>

      <button v-if="showBlank" class="recommend-card pressable" @click="void router.push({ name: 'recommendations' })">
        <span class="recommend-icon"><AppIcon name="daily-recommendation" :size="22" /></span>
        <span class="recommend-copy"><b>每日推荐与心动模式</b><small>从你的本地收听习惯出发，发现下一首想听的歌</small></span>
        <AppIcon name="chevron-right" :size="18" />
      </button>

      <!-- LX BlankView：热门搜索 / 搜索历史 chip 流 -->
      <div v-if="showBlank" class="blank">
        <dl v-if="!aggregateMode && hotWords.length" class="group">
          <dt class="group-title">热门搜索</dt>
          <dd class="group-body">
            <button
              v-for="(w, i) in hotWords"
              :key="w + i"
              class="chip ellipsis pressable"
              @click="searchStore.searchFor(w)"
            >
              {{ w }}
            </button>
          </dd>
        </dl>
        <dl v-if="history.length" class="group">
          <dt class="group-title">
            <span class="title">
              搜索历史
              <button class="clear pressable" title="清空搜索历史" @click="searchStore.clearHistory()">
                <AppIcon name="trash" :size="15" />
              </button>
            </span>
          </dt>
          <dd class="group-body">
            <button
              v-for="h in history"
              :key="h"
              class="chip ellipsis pressable"
              @click="searchStore.searchFor(h)"
            >
              {{ h }}
            </button>
          </dd>
        </dl>
      </div>
    </div>
  </div>
</template>

<style scoped>
.search-view {
  display: flex;
  flex-direction: column;
  height: 100%;
}
.header {
  flex: none;
  padding-top: 10px;
}
.type-tabs {
  margin-top: 2px;
  padding-bottom: 2px;
  border-bottom: var(--color-list-header-border-bottom);
}
.body {
  flex: 0 0 auto;
  min-height: 0;
  padding: 10px 15px 20px;
}
.list {
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.card-list > * {
  content-visibility: auto;
  contain-intrinsic-size: 60px;
}
.source-results + .source-results {
  margin-top: 12px;
  padding-top: 8px;
  border-top: 1px solid var(--color-border);
}
.source-heading {
  display: flex;
  justify-content: space-between;
  align-items: center;
  min-height: 28px;
  color: var(--color-font-label);
  font-size: 12px;
}
.source-heading strong {
  color: var(--color-font);
  font-weight: 600;
}
.source-message {
  padding: 8px 2px;
  color: var(--color-font-label);
  font-size: 12px;
}
.source-message.error {
  color: var(--color-warning, #b24c3e);
}
.search-error {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 8px;
  padding: 12px 2px;
}
.skeleton-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.skeleton-row {
  display: flex;
  align-items: center;
  gap: 12px;
  height: 60px;
}
.skeleton-cover,
.skeleton-copy {
  position: relative;
  overflow: hidden;
  display: block;
  background-color: var(--color-primary-background);
}
.skeleton-cover {
  width: 42px;
  height: 42px;
  border-radius: 7px;
}
.skeleton-copy {
  width: min(48%, 300px);
  height: 13px;
  border-radius: 6px;
}
.skeleton-cover::after,
.skeleton-copy::after {
  content: '';
  position: absolute;
  inset: 0;
  background-color: var(--color-primary-background-hover);
  transform: translate3d(-115%, 0, 0) skewX(-18deg);
  animation: search-shimmer var(--anim-dur-slow) var(--anim-ease-smooth) infinite;
}
@keyframes search-shimmer {
  to {
    transform: translate3d(115%, 0, 0) skewX(-18deg);
  }
}
.recommend-card { display:flex; align-items:center; gap:12px; width:100%; margin:3px 0 22px; padding:15px; border:1px solid var(--color-border); border-radius:12px; color:var(--color-font); text-align:left; background:linear-gradient(120deg, var(--color-primary-background), var(--color-main-background)); cursor:pointer; transition:opacity var(--anim-dur-fast) var(--anim-ease-smooth); }
/* hover 上浮改喂 --press-lift，交给 .pressable 与按下缩放复合 */
.recommend-card:hover { opacity:0.88; --press-lift:-1px; }
.recommend-icon { display:grid; place-items:center; width:38px; height:38px; border-radius:10px; color:var(--color-primary); background:var(--color-primary-light-300-alpha-700); }
.recommend-copy { flex:1; display:grid; gap:4px; min-width:0; } .recommend-copy b { font-size:13px; } .recommend-copy small { color:var(--color-font-label); font-size:11px; }
.hint,
.empty {
  padding: 15px 0;
  color: var(--color-font-label);
  font-size: 13px;
}

/* 专辑/歌手结果行（对应 Android 搜索结果的 56dp 封面行） */
.card-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.card-row {
  display: flex;
  align-items: center;
  gap: 12px;
  width: 100%;
  padding: 7px 8px;
  min-height: 66px;
  border: 1px solid color-mix(in srgb, var(--color-font) 7%, transparent);
  border-radius: 12px;
  text-align: left;
  background: color-mix(in srgb, var(--color-main-background) 38%, transparent);
  transition: opacity var(--anim-dur-fast) var(--anim-ease-smooth), transform var(--anim-dur-fast) var(--anim-ease-standard);
}
.card-row:hover {
  background-color: var(--color-primary-background-hover);
}
.cover {
  flex: none;
  width: 52px;
  height: 52px;
  border-radius: 10px;
  object-fit: cover;
  background: var(--color-primary-background);
}
.cover.round {
  border-radius: 50%;
}
.cover.placeholder {
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--color-font-label);
}
.meta {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.name {
  font-size: 13.5px;
  color: var(--color-font);
}
.sub {
  font-size: 12px;
  color: var(--color-font-label);
}

.more {
  display: flex;
  justify-content: center;
  padding: 14px 0 4px;
}
.more-btn {
  padding: 7px 22px;
  border-radius: 16px;
  font-size: 13px;
  color: var(--color-button-font);
  background: var(--color-button-background);
  transition: opacity var(--anim-dur-fast) var(--anim-ease-smooth), transform var(--anim-dur-fast) var(--anim-ease-standard);
}
.more-btn:hover {
  background: var(--color-button-background-hover);
}

/* LX 空白页：标题 + chip 流式布局 */
.blank {
  padding: 5px;
}
.group + .group {
  margin-top: 14px;
}
.group-title {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 5px 5px 8px;
  font-size: 14px;
  font-weight: 600;
  color: var(--color-font);
}
.title {
  display: flex;
  align-items: center;
  gap: 6px;
}
.clear {
  display: flex;
  color: var(--color-font-label);
  opacity: 0.45;
  transition: opacity 0.2s ease;
}
.clear:hover {
  opacity: 1;
  color: var(--color-font);
}
.group-body {
  margin: 0;
}
.chip {
  display: inline-block;
  max-width: 150px;
  margin: 3px 5px;
  padding: 7px 10px;
  border-radius: 5px;
  font-size: 13px;
  color: var(--color-button-font);
  background-color: var(--color-button-background);
  transition:
    opacity var(--anim-dur-fast) var(--anim-ease-smooth),
    background-color var(--anim-dur-fast) var(--anim-ease-smooth);
  vertical-align: middle;
}
.chip:hover {
  background-color: var(--color-button-background-hover);
}
.chip:active {
  background-color: var(--color-button-background-active);
}
</style>
