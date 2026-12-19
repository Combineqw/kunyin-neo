<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, shallowRef, watch } from 'vue'
import { storeToRefs } from 'pinia'
import { useRouter } from 'vue-router'
import AppIcon from '../components/AppIcon.vue'
import BaseSelect from '../components/BaseSelect.vue'
import SongRow from '../components/SongRow.vue'
import ContextMenu, { type MenuItem } from '../components/ContextMenu.vue'
import ListAddDialog from '../components/ListAddDialog.vue'
import QualityDialog from '../components/QualityDialog.vue'
import PlaylistSortDialog from '../components/PlaylistSortDialog.vue'
import PlaylistDuplicateDialog from '../components/PlaylistDuplicateDialog.vue'
import SongIdAddDialog from '../components/SongIdAddDialog.vue'
import RecentPlayHistoryView from './RecentPlayHistoryView.vue'
import { useLibraryStore } from '../stores/library'
import { usePlayerStore, type QueueSource } from '../stores/player'
import { useSettingsStore } from '../stores/settings'
import { useApi } from '../composables/useApi'
import { PLAYER_ORIGIN_KEY } from '../router'
import {
  getMusicItemKey,
  PLATFORMS,
  PLATFORM_NAMES,
  type AccountStatus,
  type LocalPlaylist,
  type MusicItem,
  type MusicSource,
  type PlayListInfoResult
} from '@common'

defineOptions({ name: 'PlaylistsView' })

const router = useRouter()
const library = useLibraryStore()
const player = usePlayerStore()
const api = useApi()
const { playlists } = storeToRefs(library)
// 「显示列表操作按钮」设置：off 时隐藏行内按钮，列头操作列收窄为仅工具按钮
const showListOps = computed(() => useSettingsStore().settings.list.showOperationButtons)

// ============ 左栏：列表清单 ============
// 系统固定入口
const trial = computed(() => playlists.value.find((p) => p.systemKind === 'trial'))
const favorites = computed(() => playlists.value.find((p) => p.systemKind === 'favorites'))
// 用户自建歌单（getPlaylists 已按 sort_order 排好序，此处保持顺序）
const customPlaylists = computed(() => playlists.value.filter((p) => !p.isSystem))

// 各平台登录后的「我的歌单」
interface PlatformGroup {
  source: MusicSource
  displayName: string
  playlists: PlayListInfoResult[]
}
const platformGroups = ref<PlatformGroup[]>([])
// 平铺展示（LX 风格：列表项无平台分组标注）
const platformItems = computed(() =>
  platformGroups.value.flatMap((g) => g.playlists.map((p) => ({ g, p })))
)
let accountUnsub: (() => void) | null = null

async function loadPlatformPlaylists(): Promise<void> {
  const accounts: AccountStatus[] = await api.account.list()
  const loggedIn = accounts.filter((a) => a.loggedIn)
  const groups = await Promise.all(
    loggedIn.map(async (a) => {
      const source = a.provider as MusicSource
      const lists = await api.discover.userPlaylists(source).catch(() => [])
      return { source, displayName: a.displayName, playlists: lists }
    })
  )
  platformGroups.value = groups.filter((g) => g.playlists.length > 0)
}

// ============ 选中态与右栏歌曲 ============
type Selection =
  | { kind: 'local'; id: number; name: string }
  | { kind: 'platform'; source: MusicSource; id: string; name: string; cover?: string }

const selection = ref<Selection | null>(null)
const historyView = ref(false)

// 选中列表持久化（刷新后回到同一列表，而不是回落「我的收藏」）
const SELECTION_KEY = 'kunyin:playlists:selection'
function saveSelection(): void {
  try {
    localStorage.setItem(SELECTION_KEY, JSON.stringify(selection.value ?? null))
  } catch {
    /* ignore */
  }
}
function readSavedSelection(): Selection | null {
  try {
    return JSON.parse(localStorage.getItem(SELECTION_KEY) ?? 'null') as Selection | null
  } catch {
    return null
  }
}
const tracks = shallowRef<MusicItem[]>([])
const PAGE_SIZE = 80
const ROW_HEIGHT = 66
const OVERSCAN = 8
const localPages = shallowRef(new Map<number, MusicItem[]>())
const pendingPages = new Set<number>()
const trackTotal = ref(0)
const pageRevision = ref<number>()
const trackListEl = ref<HTMLElement | null>(null)
const scrollTop = ref(0)
const listHeight = ref(680)
const scrollAnchors = new Map<string, number>()
let generation = 0
let actionGeneration = 0
let searchTimer: ReturnType<typeof setTimeout> | undefined
const loadingTracks = ref(false)
const trackError = ref('')
const searchText = ref('')
const searchOpen = ref(false)
function toggleSearch(): void {
  searchOpen.value = !searchOpen.value
  if (!searchOpen.value) searchText.value = ''
}

/** 当前选中项唯一 key，用于左栏高亮与防竞态 */
const selectedKey = computed(() => {
  if (historyView.value) return 'recent'
  const s = selection.value
  if (!s) return ''
  return s.kind === 'local' ? `local:${s.id}` : `platform:${s.source}:${s.id}`
})
const selectedLocalPlaylistId = computed(() =>
  selection.value?.kind === 'local' ? selection.value.id : undefined
)
const selectedLocalQueueKind = computed(() =>
  selection.value?.kind === 'local' &&
  playlists.value.find((playlist) => playlist.id === selection.value?.id)?.systemKind === 'trial'
    ? 'trial'
    : 'local'
)

const playlistSourceOptions = [
  { id: 'original', label: '歌曲原音源' },
  ...PLATFORMS.map((id) => ({ id, label: PLATFORM_NAMES[id] }))
]
const playlistSources = ref(new Map<string, MusicSource>())
const preferredPlaybackSource = computed(() => playlistSources.value.get(selectedKey.value))

function setPreferredPlaybackSource(value: string): void {
  const key = selectedKey.value
  if (!key) return
  const source = PLATFORMS.find((platform) => platform === value)
  if (source) playlistSources.value.set(key, source)
  else playlistSources.value.delete(key)
}

const filteredTracks = computed(() => {
  const q = searchText.value.trim().toLowerCase()
  if (!q) return tracks.value
  return tracks.value.filter(
    (t) =>
      t.title.toLowerCase().includes(q) ||
      t.artist.toLowerCase().includes(q) ||
      (t.album ?? '').toLowerCase().includes(q)
  )
})

const totalTracks = computed(() =>
  selection.value?.kind === 'local' ? trackTotal.value : filteredTracks.value.length
)
const windowStart = computed(() => Math.max(0, Math.floor(scrollTop.value / ROW_HEIGHT) - OVERSCAN))
const windowEnd = computed(() =>
  Math.min(
    totalTracks.value,
    windowStart.value + Math.ceil(listHeight.value / ROW_HEIGHT) + OVERSCAN * 2
  )
)
const visibleRows = computed(() => {
  const rows: { index: number; item: MusicItem | undefined }[] = []
  for (let index = windowStart.value; index < windowEnd.value; index++) {
    const item =
      selection.value?.kind === 'local'
        ? localPages.value.get(Math.floor(index / PAGE_SIZE))?.[index % PAGE_SIZE]
        : filteredTracks.value[index]
    rows.push({ index, item })
  }
  return rows
})

function readScroll(event?: Event): void {
  const element = (event?.currentTarget as HTMLElement | undefined) ?? trackListEl.value
  if (!element) return
  scrollTop.value = element.scrollTop
  listHeight.value = element.clientHeight || listHeight.value
  scrollAnchors.set(selectedKey.value, element.scrollTop)
}

function restoreScroll(top: number): void {
  scrollTop.value = top
  if (trackListEl.value) trackListEl.value.scrollTop = top
}

async function loadVisiblePages(): Promise<void> {
  const current = selection.value
  if (current?.kind !== 'local' || loadingTracks.value || !trackTotal.value) return
  const token = generation
  const start = Math.floor(windowStart.value / PAGE_SIZE)
  const end = Math.floor((windowEnd.value - 1) / PAGE_SIZE)
  for (let page = start; page <= end; page++) {
    if (localPages.value.has(page) || pendingPages.has(page)) continue
    pendingPages.add(page)
    void library
      .playlistPage(current.id, {
        query: searchText.value,
        limit: PAGE_SIZE,
        offset: page * PAGE_SIZE,
        revision: pageRevision.value
      })
      .then((result) => {
        if (token !== generation) return
        if (result.revision !== pageRevision.value) {
          void loadTracks()
          return
        }
        const pages = new Map(localPages.value)
        pages.set(page, result.songs)
        for (const cached of pages.keys()) if (Math.abs(cached - start) > 3) pages.delete(cached)
        localPages.value = pages
      })
      .catch(() => {
        if (token === generation) trackError.value = '暂时无法读取这个列表'
      })
      .finally(() => {
        if (token === generation) pendingPages.delete(page)
      })
  }
}

watch([windowStart, windowEnd], () => void loadVisiblePages())
watch(trackListEl, (element, _, cleanup) => {
  if (!element) return
  const observer = new ResizeObserver(() => readScroll())
  observer.observe(element)
  cleanup(() => observer.disconnect())
})
let lastQuery = ''
watch(searchText, (query) => {
  if (query === lastQuery) return
  lastQuery = query
  anchorIndex.value = -1
  ++actionGeneration
  ++generation
  clearTimeout(searchTimer)
  localPages.value = new Map()
  trackTotal.value = 0
  pageRevision.value = undefined
  loadingTracks.value = selection.value?.kind === 'local'
  restoreScroll(0)
  if (selection.value?.kind === 'local') {
    searchTimer = setTimeout(() => void loadTracks(), 125)
  }
})

async function selectLocal(p: LocalPlaylist): Promise<void> {
  historyView.value = false
  selection.value = { kind: 'local', id: p.id, name: p.name }
  saveSelection()
  lastQuery = searchText.value = ''
  clearSelection()
  restoreScroll(scrollAnchors.get(selectedKey.value) ?? 0)
  await loadTracks()
}
async function selectPlatform(g: PlatformGroup, p: PlayListInfoResult): Promise<void> {
  historyView.value = false
  selection.value = { kind: 'platform', source: g.source, id: p.id, name: p.name, cover: p.cover }
  saveSelection()
  lastQuery = searchText.value = ''
  clearSelection()
  restoreScroll(scrollAnchors.get(selectedKey.value) ?? 0)
  await loadTracks()
}

async function loadTracks(): Promise<void> {
  clearTimeout(searchTimer)
  const s = selection.value
  const token = ++generation
  const top = scrollTop.value
  pendingPages.clear()
  trackError.value = ''
  if (!s) {
    tracks.value = []
    trackTotal.value = 0
    return
  }
  loadingTracks.value = true
  try {
    if (s.kind === 'local') {
      localPages.value = new Map()
      trackTotal.value = 0
      pageRevision.value = undefined
      const page = Math.floor(Math.max(0, top / ROW_HEIGHT - OVERSCAN) / PAGE_SIZE)
      const result = await library.playlistPage(s.id, {
        query: searchText.value,
        limit: PAGE_SIZE,
        offset: page * PAGE_SIZE
      })
      if (token !== generation) return
      localPages.value = new Map([[page, result.songs]])
      pageRevision.value = result.revision
      trackTotal.value = result.total
      tracks.value = []
    } else {
      const res = await api.discover.playlistSongs(s.source, s.id, 0, 100)
      if (token !== generation) return
      tracks.value = res.result
    }
  } catch {
    if (token === generation) trackError.value = '暂时无法读取这个列表'
  } finally {
    if (token === generation) {
      loadingTracks.value = false
      await nextTick()
      if (token === generation) {
        restoreScroll(Math.min(top, Math.max(0, totalTracks.value * ROW_HEIGHT - listHeight.value)))
        void loadVisiblePages()
      }
    }
  }
}

/** 当前选中列表作为播放队列来源（供「正在播放的列表」标记） */
function playSource(): QueueSource | undefined {
  const s = selection.value
  if (!s) return undefined
  if (s.kind === 'local') return { kind: 'local', id: String(s.id), name: s.name }
  return { kind: 'platform', id: `${s.source}:${s.id}`, name: s.name }
}
/** 正在播放的队列所属列表在左栏的 key（与 selectedKey 同构；single 无对应项返回空） */
const playingKey = computed(() => {
  const s = player.queueSource
  if (!s) return ''
  // 搜索点单曲的队列来源是「试听列表」，对应左栏系统列表
  if (s.kind === 'trial') {
    const t = playlists.value.find((p) => p.systemKind === 'trial')
    return t ? `local:${t.id}` : ''
  }
  if (s.kind === 'local') return `local:${s.id}`
  if (s.kind === 'platform') return `platform:${s.id}`
  return ''
})
const playlistCurrent = computed(() =>
  playingKey.value && playingKey.value === selectedKey.value
    ? (player.currentQueueItem ?? player.current)
    : player.current
)

function isActive(item: MusicItem): boolean {
  const current = playlistCurrent.value
  return !!current && getMusicItemKey(current) === getMusicItemKey(item)
}

/** 浏览的列表 ≠ 正在播放的队列来源时提示（解释「播放中的列表」与所见列表不同步） */
const showQueueHint = computed(
  () => playingKey.value !== '' && playingKey.value !== selectedKey.value
)
async function readTrackRange(start: number, end: number): Promise<MusicItem[] | null> {
  const current = selection.value
  if (current?.kind !== 'local') return filteredTracks.value.slice(start, end)
  const token = generation
  const revision = pageRevision.value
  const query = searchText.value
  const songs: MusicItem[] = []
  for (let offset = start; offset < end; offset += 1000) {
    const page = await library.playlistPage(current.id, {
      query,
      offset,
      limit: Math.min(1000, end - offset),
      revision
    })
    if (token !== generation || page.revision !== revision) return null
    songs.push(...page.songs)
  }
  return songs
}

async function play(item?: MusicItem): Promise<void> {
  const action = ++actionGeneration
  const preferredSource = preferredPlaybackSource.value
  const queueSource = playSource()
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      const list = await readTrackRange(0, totalTracks.value)
      if (action !== actionGeneration) return
      if (list?.length) {
        const startIndex = item
          ? list.findIndex((song) => getMusicItemKey(song) === getMusicItemKey(item))
          : 0
        if (startIndex >= 0) {
          player.playPlaylist(list, startIndex, preferredSource, queueSource)
          return
        }
      }
      if (attempt === 0) await loadTracks()
    }
    if (action === actionGeneration) showToast('列表已变化，请重试')
  } catch {
    if (action === actionGeneration) showToast('暂时无法读取完整播放队列')
  }
}

function playAll(): void {
  void play()
}

async function locateCurrent(): Promise<void> {
  const now = playlistCurrent.value
  const current = selection.value
  if (!now) return
  const token = generation
  const position =
    current?.kind === 'local'
      ? ((
          await library
            .playlistPage(current.id, {
              query: searchText.value,
              limit: 0,
              offset: 0,
              locate:
                now.type === 'kg'
                  ? { id: now.id, type: now.type, hash: now.hash }
                  : { id: now.id, type: now.type }
            })
            .catch(() => null)
        )?.position ?? -1)
      : filteredTracks.value.findIndex((item) => getMusicItemKey(item) === getMusicItemKey(now))
  if (token !== generation) return
  if (position < 0) {
    await router.push({
      name: 'player',
      params: { songId: player.current?.id ?? now.id },
      query: { queue: '1' },
      state: { [PLAYER_ORIGIN_KEY]: router.currentRoute.value.fullPath }
    })
    return
  }
  restoreScroll(Math.max(0, position * ROW_HEIGHT - Math.floor(listHeight.value / 2)))
  void loadVisiblePages()
}

// ============ 多选批量操作 ============
const selectedKeys = ref<Set<string>>(new Set())
const anchorIndex = ref(-1)
const selectedCount = computed(() => selectedKeys.value.size)
const selectionItems = shallowRef(new Map<string, MusicItem>())
const selectedItems = computed(() => [...selectionItems.value.values()])
function isSelected(item: MusicItem): boolean {
  return selectedKeys.value.has(getMusicItemKey(item))
}
function clearSelection(): void {
  selectedKeys.value = new Set()
  selectionItems.value = new Map()
  anchorIndex.value = -1
  ++actionGeneration
}
/**
 * 行点击（对齐 LX handleSelectData）：
 * - 普通单击：不选中；若已有选中则清空。播放靠双击、菜单靠右键。
 * - Ctrl/Cmd+单击：切换该曲选中，并把它设为区间锚点。
 * - Shift+单击：以锚点为端点做区间选中（替换现有选择）。
 */
async function onRowSelect(e: MouseEvent, index: number, item: MusicItem): Promise<void> {
  const action = ++actionGeneration
  if (e.shiftKey) {
    if (selectedKeys.value.size && anchorIndex.value >= 0) {
      if (anchorIndex.value !== index) {
        const [a, b] = [anchorIndex.value, index].sort((x, y) => x - y)
        let range = await readTrackRange(a, b + 1).catch(() => null)
        if (!range && action === actionGeneration) {
          await loadTracks()
          range = await readTrackRange(a, b + 1).catch(() => null)
        }
        if (range && action === actionGeneration) {
          selectionItems.value = new Map(range.map((song) => [getMusicItemKey(song), song]))
          selectedKeys.value = new Set(selectionItems.value.keys())
        } else if (action === actionGeneration) {
          showToast('列表已变化，请重新选择')
        }
      }
    } else {
      selectionItems.value = new Map([[getMusicItemKey(item), item]])
      selectedKeys.value = new Set(selectionItems.value.keys())
      anchorIndex.value = index
    }
  } else if (e.ctrlKey || e.metaKey) {
    anchorIndex.value = index
    const key = getMusicItemKey(item)
    const next = new Map(selectionItems.value)
    if (next.has(key)) next.delete(key)
    else next.set(key, item)
    selectionItems.value = next
    selectedKeys.value = new Set(next.keys())
  } else if (selectedKeys.value.size) {
    clearSelection()
  }
}

function playSelected(): void {
  const items = selectedItems.value
  if (!items.length) return
  ++actionGeneration
  player.playPlaylist(items, 0, preferredPlaybackSource.value, playSource())
}
async function removeSelected(): Promise<void> {
  const s = selection.value
  if (s?.kind !== 'local') return
  for (const item of selectedItems.value) await library.removeFromPlaylist(s.id, item)
  clearSelection()
  showToast('已从列表移除')
}
// 批量下载：先弹音质选择（逐首回退到可用的最接近档位）
const qualityDialog = ref(false)
function downloadSelected(): void {
  qualityDialog.value = true
}
function onDownloadAdded(): void {
  showToast(`已加入下载 ${selectedItems.value.length} 首`)
  clearSelection()
}

// 批量「添加到列表」弹窗（LX ListAddMultipleModal）
const addDialog = ref(false)
function onAdded(): void {
  showToast(`已添加 ${selectedItems.value.length} 首到列表`)
  clearSelection()
}

// 安卓版「通过歌曲 ID / MID 导入」：仅本地列表可写
const idAddTarget = ref<{ id: number; name: string } | null>(null)
function openIdAddDialog(target?: { id: number; name: string }): void {
  if (target) {
    idAddTarget.value = target
    return
  }
  const s = selection.value
  if (s?.kind === 'local') idAddTarget.value = { id: s.id, name: s.name }
}
function onSongImported(item: MusicItem): void {
  const target = idAddTarget.value
  showToast(`已导入：${item.title}`)
  if (target && selection.value?.kind === 'local' && selection.value.id === target.id) {
    void loadTracks()
  }
}

// ============ 新建歌单 ============
const creating = ref(false)
const newName = ref('')
async function confirmCreate(): Promise<void> {
  const name = newName.value.trim()
  if (!name) {
    creating.value = false
    return
  }
  const id = await library.createPlaylist(name)
  newName.value = ''
  creating.value = false
  const created = playlists.value.find((p) => p.id === id)
  if (created) void selectLocal(created)
}

// ============ 重命名（内联编辑）============
const renamingId = ref<number | null>(null)
const renameText = ref('')
const renameInput = ref<HTMLInputElement | null>(null)
async function startRename(p: LocalPlaylist): Promise<void> {
  closeMenu()
  renamingId.value = p.id
  renameText.value = p.name
  await nextTick()
  renameInput.value?.focus()
  renameInput.value?.select()
}
async function confirmRename(): Promise<void> {
  const id = renamingId.value
  if (id == null) return
  const name = renameText.value.trim()
  renamingId.value = null
  if (name) {
    await library.renamePlaylist(id, name)
    if (selection.value?.kind === 'local' && selection.value.id === id)
      selection.value = { kind: 'local', id, name }
  }
}

// ============ 删除（确认）============
const pendingDelete = ref<LocalPlaylist | null>(null)
async function confirmDelete(): Promise<void> {
  const p = pendingDelete.value
  pendingDelete.value = null
  if (!p) return
  const wasSelected = selection.value?.kind === 'local' && selection.value.id === p.id
  await library.deletePlaylist(p.id)
  if (wasSelected) {
    if (favorites.value) void selectLocal(favorites.value)
    else selection.value = null
  }
}

// ============ 右键菜单（项与顺序对齐 LX Music 列表菜单） ============
interface MenuState {
  x: number
  y: number
  playlist: LocalPlaylist
}
const menu = ref<MenuState | null>(null)
const lastCleanupOperation = ref('')
const menuItems = computed<MenuItem[]>(() => {
  const p = menu.value?.playlist
  if (!p) return []
  const remote = !!(p.remoteSource && p.remoteId)
  return [
    { key: 'play', label: '播放', icon: 'play' },
    { key: 'rename', label: '重命名', icon: 'edit', disabled: p.isSystem },
    { key: 'sort', label: '排序歌曲', icon: 'sort', divider: true },
    { key: 'duplicate', label: '重复歌曲', icon: 'copy' },
    { key: 'addLocal', label: '添加本地歌曲', icon: 'folder' },
    { key: 'scanLocalDirectory', label: '扫描音乐文件夹', icon: 'folder' },
    { key: 'enrichLocal', label: '补全本地信息', icon: 'refresh' },
    { key: 'cleanupLocalNames', label: '清理 KUNYIN__ 文件名', icon: 'edit' },
    { key: 'healthLocal', label: '查重与健康检查', icon: 'search' },
    {
      key: 'undoCleanupLocal',
      label: '撤销上次文件名清理',
      icon: 'undo',
      disabled: !lastCleanupOperation.value
    },
    { key: 'addById', label: '通过 ID / MID 添加歌曲', icon: 'plus' },
    { key: 'update', label: '更新', icon: 'refresh', divider: true, disabled: !remote },
    { key: 'detail', label: '歌单详情页', icon: 'library', disabled: !remote },
    { key: 'import', label: '导入', icon: 'download', divider: true },
    { key: 'export', label: '导出', icon: 'upload' },
    { key: 'delete', label: '移除', icon: 'trash', danger: true, disabled: p.isSystem }
  ]
})
function openMenu(e: MouseEvent, p: LocalPlaylist): void {
  menu.value = { x: e.clientX, y: e.clientY, playlist: p }
}
function closeMenu(): void {
  menu.value = null
}
async function onMenuSelect(key: string): Promise<void> {
  const p = menu.value?.playlist
  closeMenu()
  if (!p) return
  if (key === 'play') {
    await selectLocal(p)
    if (selectedKey.value === `local:${p.id}`) playAll()
  } else if (key === 'rename') {
    void startRename(p)
  } else if (key === 'sort') {
    sortTarget.value = p
  } else if (key === 'duplicate') {
    dupTarget.value = p
  } else if (key === 'addLocal') {
    void addLocalSongs(p)
  } else if (key === 'scanLocalDirectory') {
    void scanLocalDirectory(p)
  } else if (key === 'enrichLocal') {
    void enrichLocalSongs(p)
  } else if (key === 'cleanupLocalNames') {
    void cleanupLocalNames(p)
  } else if (key === 'healthLocal') {
    void healthLocal(p)
  } else if (key === 'undoCleanupLocal') {
    void undoCleanupLocal()
  } else if (key === 'addById') {
    openIdAddDialog(p)
  } else if (key === 'update') {
    void updateFromRemote(p)
  } else if (key === 'detail') {
    void router.push({
      name: 'playlist',
      params: { playlistId: p.remoteId },
      query: { source: p.remoteSource }
    })
  } else if (key === 'import') {
    void importList()
  } else if (key === 'delete') {
    pendingDelete.value = p
  } else if (key === 'export') {
    void exportList(p)
  }
}

// ============ 排序歌曲 / 重复歌曲 弹窗 ============
const sortTarget = ref<LocalPlaylist | null>(null)
const dupTarget = ref<LocalPlaylist | null>(null)
function onSorted(): void {
  showToast('已重新排序')
  if (selection.value?.kind === 'local') void loadTracks()
}

// ============ 添加本地歌曲 ============
async function addLocalSongs(p: LocalPlaylist): Promise<void> {
  const r = await api.library.addLocalSongs(p.id).catch(() => null)
  if (!r) return // 用户取消或失败
  showToast(
    r.skipped > 0 ? `已添加 ${r.added} 首（跳过 ${r.skipped} 首重复/失败）` : `已添加 ${r.added} 首`
  )
}

async function scanLocalDirectory(p: LocalPlaylist): Promise<void> {
  const result = await api.library.scanLocalDirectory(p.id).catch(() => null)
  if (!result) return
  showToast('已开始扫描本地音乐')
}

async function enrichLocalSongs(p: LocalPlaylist): Promise<void> {
  const result = await api.library.enrichLocalSongs(p.id).catch(() => null)
  if (!result) {
    showToast('列表中没有可补全的本地歌曲')
    return
  }
  showToast('已开始补全本地信息')
}

async function cleanupLocalNames(p: LocalPlaylist): Promise<void> {
  const plan = await api.library.localCleanupPlan(p.id).catch(() => [])
  const changes = plan.filter((entry) => entry.status === 'rename')
  const conflicts = plan.filter((entry) => entry.status === 'conflict')
  if (!changes.length) {
    showToast(conflicts.length ? `未执行：${conflicts.length} 项存在冲突` : '没有需要清理的文件名')
    return
  }
  const preview = changes
    .slice(0, 5)
    .map((entry) => `${entry.oldPath} → ${entry.newPath}`)
    .join('\n')
  const suffix = changes.length > 5 ? `\n……另有 ${changes.length - 5} 项` : ''
  if (
    !window.confirm(
      `将预览中的 ${changes.length} 个文件改名，冲突 ${conflicts.length} 项跳过。\n\n${preview}${suffix}\n\n继续？`
    )
  )
    return
  const result = await api.library.localCleanupApply(p.id, plan).catch(() => null)
  if (!result) return
  lastCleanupOperation.value = result.operationId
  showToast(`已清理 ${result.moved} 项，跳过 ${result.skipped} 项`)
}

async function undoCleanupLocal(): Promise<void> {
  if (!lastCleanupOperation.value) return
  const result = await api.library.localCleanupUndo(lastCleanupOperation.value).catch(() => null)
  if (!result) return
  if (!result.failed.length) lastCleanupOperation.value = ''
  showToast(
    `已撤销 ${result.moved} 项${result.failed.length ? `，失败 ${result.failed.length} 项` : ''}`
  )
}

async function healthLocal(p: LocalPlaylist): Promise<void> {
  const result = await api.library.localHealth(p.id).catch(() => null)
  if (!result) return
  const duplicateText = result.duplicateGroups.length
    ? result.duplicateGroups
        .map((group) => `${group.paths.join('、')}（${group.bytes} B）`)
        .join('\n')
    : '无同大小且 SHA-256 相同的文件'
  const probeText = result.probeFailures.length
    ? `\n\n元数据探测失败（不是完整音频损坏结论）：\n${result.probeFailures.join('\n')}`
    : ''
  window.alert(`查重结果：\n${duplicateText}${probeText}`)
}

// ============ 更新（远端绑定歌单重新拉取整单替换） ============
const updatingId = ref<number | null>(null)
async function updateFromRemote(p: LocalPlaylist): Promise<void> {
  if (!p.remoteSource || !p.remoteId || updatingId.value != null) return
  updatingId.value = p.id
  showToast(`正在更新「${p.name}」…`)
  try {
    const source = p.remoteSource as MusicSource
    const all: MusicItem[] = []
    // 分页拉全量；100 页 * 100 首上限护栏，防远端 hasNext 异常导致死循环
    for (let page = 0; page < 100; page++) {
      const res = await api.discover.playlistSongs(source, p.remoteId, page, 100)
      all.push(...res.result)
      if (!res.hasNext || !res.result.length) break
    }
    if (!all.length) {
      showToast('更新失败：远端歌单为空或拉取失败')
      return
    }
    await api.library.replaceSongs(p.id, all)
    showToast(`已更新「${p.name}」：${all.length} 首`)
  } catch {
    showToast('更新失败')
  } finally {
    updatingId.value = null
  }
}

// ============ 导入 / 导出 ============
const toast = ref('')
let toastTimer: ReturnType<typeof setTimeout> | null = null
function showToast(msg: string): void {
  toast.value = msg
  if (toastTimer) clearTimeout(toastTimer)
  toastTimer = setTimeout(() => (toast.value = ''), 3600)
}

async function importList(): Promise<void> {
  const path = await api.backup.pickOpen([{ name: 'LX 歌单', extensions: ['lxmc', 'json', 'txt'] }])
  if (!path) return
  const summary = await api.backup.lxParse(path).catch(() => null)
  if (!summary) {
    showToast('无法识别该歌单文件')
    return
  }
  const r = await api.backup.lxImport(path)
  if (!r) {
    showToast('导入失败')
    return
  }
  await library.refresh().catch(() => {})
  showToast(`导入完成：歌单 +${r.playlistsCreated}，歌曲 +${r.songsAdded}`)
}

async function exportList(p: LocalPlaylist): Promise<void> {
  const path = await api.backup.pickSave(`${p.name}.json`)
  if (!path) return
  await api.backup.exportPlaylists(path, {
    includeFavorites: p.systemKind === 'favorites',
    includeTrial: p.systemKind === 'trial',
    playlistIds: p.isSystem ? [] : [p.id]
  })
  showToast(`已导出「${p.name}」`)
}

// ============ 拖拽排序（仅自建歌单）============
const dragId = ref<number | null>(null)
const dragOverId = ref<number | null>(null)
function onDragStart(p: LocalPlaylist): void {
  dragId.value = p.id
}
function onDragOver(e: DragEvent, p: LocalPlaylist): void {
  if (dragId.value == null || dragId.value === p.id) return
  e.preventDefault()
  dragOverId.value = p.id
}
async function onDrop(target: LocalPlaylist): Promise<void> {
  const from = dragId.value
  dragId.value = null
  dragOverId.value = null
  if (from == null || from === target.id) return
  const fromIndex = customPlaylists.value.findIndex((p) => p.id === from)
  const targetIndex = customPlaylists.value.findIndex((p) => p.id === target.id)
  if (targetIndex < 0) return
  // 主进程 movePlaylist 先 splice 掉源项、再按 targetIndex 插入：往下拖时源项移除会让
  // 目标前移一位，不修正就落到目标之后（[A,B,C,D] 把 A 拖到 C 上得 [B,C,A,D]）。
  // 往上拖时源项在目标之后，摘除不影响目标下标，原样传。
  const insertIndex = fromIndex >= 0 && fromIndex < targetIndex ? targetIndex - 1 : targetIndex
  await library.movePlaylist(from, insertIndex)
}
function onDragEnd(): void {
  dragId.value = null
  dragOverId.value = null
}

// ============ 生命周期 ============
let libraryUnsub: (() => void) | null = null
onMounted(async () => {
  accountUnsub = api.account.onChange(() => void loadPlatformPlaylists())
  // 曲库变更（收藏/删歌/排序）时刷新右栏；playlists 列表由 App 层全局订阅刷新
  libraryUnsub = api.library.onChange(() => {
    if (selection.value?.kind === 'local') void loadTracks()
  })
  // 恢复上次选中的列表；本地列表校验仍存在（可能已被删除/重命名），失效回落「我的收藏」
  const saved = readSavedSelection()
  if (saved?.kind === 'platform') {
    // 平台歌单直接按 source:id 拉曲目，不依赖分组先加载完
    selection.value = saved
    void loadTracks()
  } else {
    await library.ensurePlaylistsLoaded().catch(() => {})
    if (!libraryUnsub) return
    if (!selection.value) {
      const restored = saved?.kind === 'local' && playlists.value.find((pl) => pl.id === saved.id)
      const initial = restored || favorites.value
      if (initial) void selectLocal(initial)
    }
  }
  void loadPlatformPlaylists().catch(() => {})
})
onUnmounted(() => {
  ++generation
  ++actionGeneration
  clearTimeout(searchTimer)
  accountUnsub?.()
  libraryUnsub?.()
  libraryUnsub = null
})
</script>

<template>
  <div class="mylist" @click="closeMenu">
    <!-- 左栏：列表清单 -->
    <aside class="sidebar scroll">
      <div class="side-head">
        <span class="side-title">我的列表</span>
        <div class="side-actions">
          <button class="icon-btn pressable" title="导入歌单" @click="importList">
            <AppIcon name="download" :size="16" />
          </button>
          <button class="icon-btn pressable" title="新建列表" @click="creating = true">
            <AppIcon name="plus" :size="16" />
          </button>
        </div>
      </div>

      <div class="side-lists scroll">
        <!-- 系统列表 / 自建列表 / 平台歌单：全部平铺（LX MyList） -->
        <button
          class="list-item pressable pressable-subtle"
          :class="{ active: historyView }"
          @click="historyView = true; clearSelection()"
        >
          <AppIcon v-if="historyView" name="chevron-right" :size="12" class="li-mark" />
          <AppIcon name="history" :size="14" class="li-icon" />
          <span class="li-name ellipsis">最近播放</span>
        </button>
        <button
          v-if="trial"
          class="list-item pressable pressable-subtle"
          :class="{ active: selectedKey === `local:${trial.id}` }"
          @click="trial && selectLocal(trial)"
          @contextmenu.prevent.stop="trial && openMenu($event, trial)"
        >
          <AppIcon
            v-if="selectedKey === `local:${trial.id}`"
            name="chevron-right"
            :size="12"
            class="li-mark"
          />
          <span class="li-name ellipsis">试听列表</span>
          <AppIcon
            v-if="playingKey === `local:${trial.id}`"
            name="headphone"
            :size="13"
            class="li-playing"
            title="正在播放此列表"
          />
        </button>
        <button
          v-if="favorites"
          class="list-item pressable pressable-subtle"
          :class="{ active: selectedKey === `local:${favorites.id}` }"
          @click="favorites && selectLocal(favorites)"
          @contextmenu.prevent.stop="favorites && openMenu($event, favorites)"
        >
          <AppIcon
            v-if="selectedKey === `local:${favorites.id}`"
            name="chevron-right"
            :size="12"
            class="li-mark"
          />
          <span class="li-name ellipsis">我的收藏</span>
          <AppIcon
            v-if="playingKey === `local:${favorites.id}`"
            name="headphone"
            :size="13"
            class="li-playing"
            title="正在播放此列表"
          />
        </button>

        <template v-for="p in customPlaylists" :key="p.id">
          <div v-if="renamingId === p.id" class="create-row">
            <input
              ref="renameInput"
              v-model="renameText"
              class="inline-input"
              @keyup.enter="confirmRename"
              @keyup.esc="renamingId = null"
              @blur="confirmRename"
            />
          </div>
          <button
            v-else
            class="list-item pressable pressable-subtle"
            :class="{ active: selectedKey === `local:${p.id}`, 'drop-over': dragOverId === p.id }"
            draggable="true"
            @click="selectLocal(p)"
            @contextmenu.prevent.stop="openMenu($event, p)"
            @dragstart="onDragStart(p)"
            @dragover="onDragOver($event, p)"
            @drop="onDrop(p)"
            @dragend="onDragEnd"
          >
            <AppIcon
              v-if="selectedKey === `local:${p.id}`"
              name="chevron-right"
              :size="12"
              class="li-mark"
            />
            <span class="li-name ellipsis">{{ p.name }}</span>
            <AppIcon
              v-if="playingKey === `local:${p.id}`"
              name="headphone"
              :size="13"
              class="li-playing"
              title="正在播放此列表"
            />
          </button>
        </template>

        <button
          v-for="{ g, p } in platformItems"
          :key="`platform:${g.source}:${p.id}`"
          class="list-item pressable pressable-subtle"
          :class="{ active: selectedKey === `platform:${g.source}:${p.id}` }"
          @click="selectPlatform(g, p)"
        >
          <AppIcon
            v-if="selectedKey === `platform:${g.source}:${p.id}`"
            name="chevron-right"
            :size="12"
            class="li-mark"
          />
          <span class="li-name ellipsis">{{ p.name }}</span>
          <AppIcon
            v-if="playingKey === `platform:${g.source}:${p.id}`"
            name="headphone"
            :size="13"
            class="li-playing"
            title="正在播放此列表"
          />
        </button>

        <!-- 新建列表输入行：位于列表末尾（LX） -->
        <div v-if="creating" class="create-row">
          <input
            v-model="newName"
            class="inline-input"
            placeholder="输入列表名称"
            autofocus
            @keyup.enter="confirmCreate"
            @keyup.esc="creating = false"
            @blur="confirmCreate"
          />
        </div>
      </div>
    </aside>

    <!-- 右栏：选中列表的歌曲 -->
    <section class="detail">
      <RecentPlayHistoryView v-if="historyView" />
      <div v-else-if="!selection" class="detail-empty">选择左侧列表查看歌曲</div>
      <template v-else>
        <div class="playlist-playback">
          <button
            type="button"
            class="play-all pressable"
            :disabled="!totalTracks || loadingTracks || !!trackError"
            @click="playAll"
          >
            <AppIcon name="play" :size="14" />
            <span>播放全部</span>
          </button>
          <div class="playback-source">
            <label for="playlist-playback-source">播放音源</label>
            <BaseSelect
              id="playlist-playback-source"
              class="source-select"
              :model-value="preferredPlaybackSource ?? 'original'"
              :list="playlistSourceOptions"
              @update:model-value="setPreferredPlaybackSource"
            />
          </div>
        </div>
        <!-- 列头 -->
        <div class="track-head">
          <div class="th num"></div>
          <div class="th name">歌曲名</div>
          <div class="th singer">艺术家</div>
          <div class="th album">专辑名</div>
          <div class="th time">时长</div>
          <div class="th ops">
            <span>{{ showListOps ? '操作' : '' }}</span>
            <span class="head-tools">
              <button
                v-if="selection.kind === 'local'"
                class="head-tool pressable"
                title="通过 ID / MID 添加歌曲"
                @click="openIdAddDialog()"
              >
                <AppIcon name="plus" :size="14" />
              </button>
              <button
                v-if="player.current"
                class="head-tool pressable"
                title="定位当前播放"
                @click="locateCurrent"
              >
                <AppIcon name="locate" :size="14" />
              </button>
              <button
                class="head-tool pressable"
                :class="{ on: searchOpen }"
                title="搜索列表内歌曲"
                @click="toggleSearch"
              >
                <AppIcon name="search" :size="14" />
              </button>
            </span>
          </div>
        </div>

        <!-- 正在播放的队列来自其他列表时提示（当前所见 ≠ 播放队列） -->
        <div v-if="showQueueHint" class="queue-hint">
          <AppIcon name="headphone" :size="13" />
          <span class="qh-text ellipsis">
            正在播放「{{ player.queueSource?.name || '其他列表' }}」的队列（{{
              player.queue.length
            }}
            首）——点歌或「播放全部」将切换到本列表
          </span>
        </div>

        <!-- 列表内搜索（切换显示） -->
        <div v-if="searchOpen" class="search-row">
          <AppIcon name="search" :size="14" />
          <input v-model="searchText" placeholder="搜索当前列表内歌曲" autofocus />
          <span class="search-count">{{ totalTracks }} 首</span>
        </div>

        <div v-if="trackError" class="detail-hint" role="alert">
          {{ trackError }}
          <button class="head-tool pressable" title="重试" @click="loadTracks">
            <AppIcon name="refresh" :size="14" />
          </button>
        </div>
        <div v-else-if="loadingTracks" class="detail-hint">加载中…</div>
        <div v-else-if="!totalTracks" class="detail-hint">
          {{ searchText ? '没有匹配的歌曲' : '这个列表还没有歌曲' }}
        </div>
        <div v-else ref="trackListEl" class="track-list scroll" @scroll.passive="readScroll">
          <div :style="{ height: `${windowStart * ROW_HEIGHT}px` }" aria-hidden="true" />
          <div
            v-for="{ item, index } in visibleRows"
            :key="item ? getMusicItemKey(item) : index"
            class="virtual-song-row"
          >
            <SongRow
              v-if="item"
              :item="item"
              :index="index"
              :active="isActive(item)"
              :selected="isSelected(item)"
              :removable-from="selection.kind === 'local' ? selection.id : undefined"
              :replaceable-in="selectedLocalPlaylistId"
              :replaceable-queue-kind="selectedLocalQueueKind"
              @play="play(item)"
              @select="onRowSelect($event, index, item)"
            />
          </div>
          <div
            :style="{ height: `${(totalTracks - windowEnd) * ROW_HEIGHT}px` }"
            aria-hidden="true"
          />
        </div>

        <!-- 批量操作栏 -->
        <Transition name="batchbar">
          <div v-if="selectedCount" class="batch-bar">
            <span class="batch-count">已选 {{ selectedCount }} 首</span>
            <button class="batch-btn pressable" @click="playSelected">
              <AppIcon name="play" :size="14" /><span>播放</span>
            </button>
            <button class="batch-btn pressable" @click="addDialog = true">
              <AppIcon name="plus" :size="14" /><span>添加到列表</span>
            </button>
            <button
              v-if="selection.kind === 'local'"
              class="batch-btn pressable"
              @click="removeSelected"
            >
              <AppIcon name="trash" :size="14" /><span>移除</span>
            </button>
            <button class="batch-btn pressable" @click="downloadSelected">
              <AppIcon name="download" :size="14" /><span>下载</span>
            </button>
            <button class="batch-btn ghost pressable" @click="clearSelection">
              <AppIcon name="close" :size="14" /><span>取消</span>
            </button>
          </div>
        </Transition>
      </template>
    </section>

    <!-- 列表项右键菜单 -->
    <ContextMenu
      v-if="menu"
      :x="menu.x"
      :y="menu.y"
      :items="menuItems"
      @select="onMenuSelect"
      @close="closeMenu"
    />

    <!-- 排序歌曲弹窗 -->
    <PlaylistSortDialog
      v-if="sortTarget"
      :playlist-id="sortTarget.id"
      :playlist-name="sortTarget.name"
      @sorted="onSorted"
      @close="sortTarget = null"
    />

    <!-- 重复歌曲弹窗 -->
    <PlaylistDuplicateDialog
      v-if="dupTarget"
      :playlist-id="dupTarget.id"
      :playlist-name="dupTarget.name"
      @close="dupTarget = null"
    />

    <!-- 批量「添加到列表」弹窗 -->
    <ListAddDialog
      v-if="addDialog"
      :items="selectedItems"
      @added="onAdded"
      @close="addDialog = false"
    />

    <!-- 批量下载音质选择 -->
    <QualityDialog
      v-if="qualityDialog"
      :items="selectedItems"
      :list-name="selection?.name"
      @added="onDownloadAdded"
      @close="qualityDialog = false"
    />

    <!-- 通过平台歌曲 ID / MID 添加到本地歌单 -->
    <SongIdAddDialog
      v-if="idAddTarget"
      :playlist-id="idAddTarget.id"
      :playlist-name="idAddTarget.name"
      @added="onSongImported"
      @close="idAddTarget = null"
    />

    <!-- 删除确认 -->
    <div v-if="pendingDelete" class="overlay" @click.self="pendingDelete = null">
      <div class="confirm-card">
        <div class="confirm-title">删除列表</div>
        <div class="confirm-text">确定删除「{{ pendingDelete.name }}」？此操作不可撤销。</div>
        <div class="confirm-actions">
          <button class="btn-ghost pressable" @click="pendingDelete = null">取消</button>
          <button class="btn-danger pressable" @click="confirmDelete">删除</button>
        </div>
      </div>
    </div>

    <!-- 轻提示 -->
    <Transition name="toast">
      <div v-if="toast" class="toast">{{ toast }}</div>
    </Transition>
  </div>
</template>

<style scoped>
.mylist {
  display: flex;
  height: 100%;
  min-height: 0;
}

/* ---------- 左栏（LX MyList） ---------- */
.sidebar {
  flex: none;
  width: 16%;
  height: 100%;
  display: flex;
  flex-direction: column;
}
.side-head {
  flex: none;
  display: flex;
  align-items: center;
  justify-content: space-between;
  height: 38px;
  padding: 0 4px 0 10px;
  border-bottom: var(--color-list-header-border-bottom);
}
/* LX：按钮平时近乎隐身，悬停表头才显现 */
.side-head:hover .icon-btn {
  opacity: 1;
}
.side-lists {
  flex: 1;
  min-height: 0;
}
.side-actions {
  display: flex;
  align-items: center;
}
.side-title {
  font-size: 12px;
  font-weight: 400;
  color: var(--color-font);
}
.icon-btn {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 30px;
  border-radius: var(--radius-border);
  color: var(--color-button-font);
  opacity: 0.1;
  transition: opacity var(--transition-normal);
}
.icon-btn:hover {
  opacity: 0.6 !important;
}
.icon-btn:active {
  opacity: 0.7 !important;
}

.list-item {
  position: relative;
  display: flex;
  align-items: center;
  gap: 3px;
  width: 100%;
  height: 36px;
  padding: 0 10px;
  text-align: left;
  color: var(--color-font);
  transition: opacity var(--anim-dur-fast) var(--anim-ease-smooth);
}
.list-item:not(.active):hover {
  background: var(--color-primary-background-hover);
}
.list-item.active {
  color: var(--color-primary-font);
}
.list-item.drop-over {
  box-shadow: inset 0 2px 0 var(--color-primary);
}
.li-mark {
  flex: none;
  margin-left: -6px;
  color: var(--color-primary-font);
}
.li-playing {
  flex: none;
  margin-left: 6px;
  color: var(--color-primary-font);
}
.li-name {
  flex: 1;
  min-width: 0;
  font-size: 13px;
}

/* 新建/重命名输入行（LX editing 态） */
.create-row {
  padding: 0 10px;
  background: var(--color-primary-background-hover);
}
.inline-input {
  width: 100%;
  height: 36px;
  padding: 0;
  border-radius: 0;
  font-size: 13px;
  color: var(--color-font);
  background: none;
}

/* ---------- 右栏 ---------- */
.detail {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  min-height: 0;
}
.detail-empty,
.detail-hint {
  padding: 40px 0;
  text-align: center;
  font-size: 13px;
  color: var(--color-font-label);
}

.playlist-playback,
.playback-source {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
}
.playlist-playback {
  flex: none;
  gap: 8px 16px;
  padding: 12px 16px 8px;
}
.play-all {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 32px;
  padding: 0 12px;
  border-radius: var(--form-radius);
  background: var(--color-primary-background);
  color: var(--color-primary-font);
  font-weight: 600;
  font-size: 12px;
}
.play-all:hover:not(:disabled) {
  background: var(--color-primary-background-hover);
}
.play-all:disabled {
  cursor: default;
  opacity: 0.5;
}
.playback-source {
  color: var(--color-font-label);
  font-size: 12px;
}
.source-select {
  min-width: 116px;
  height: 32px;
}

/* ---------- 列头（LX 表格式） ---------- */
.track-head {
  flex: none;
  display: flex;
  align-items: center;
  height: 38px;
  padding: 0 16px;
  font-size: 12px;
  color: var(--color-font-label);
  border-bottom: var(--color-list-header-border-bottom);
}
.th {
  padding: 0 8px;
  min-width: 0;
}
.th.num {
  flex: 0 0 68px;
}
.th.name {
  flex: 1 1 auto;
}
.th.singer {
  flex: 0 0 22%;
}
.th.album {
  flex: 0 0 22%;
}
.th.time {
  flex: 0 0 9%;
}
.th.ops {
  flex: 0 0 16%;
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding-left: 0;
  padding-right: 0;
}
.head-tools {
  display: flex;
  align-items: center;
  gap: 2px;
}
.head-tool {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 26px;
  border-radius: var(--form-radius);
  color: var(--color-font-label);
  transition: opacity var(--anim-dur-fast) var(--anim-ease-smooth);
}
.head-tool:hover,
.head-tool.on {
  color: var(--color-primary-font);
  background: var(--color-button-background-hover);
}

/* ---------- 正在播放队列来源提示 ---------- */
.queue-hint {
  flex: none;
  display: flex;
  align-items: center;
  gap: 7px;
  margin: 8px 16px 0;
  padding: 7px 12px;
  border-radius: var(--form-radius);
  font-size: 12px;
  color: var(--color-primary-font);
  background: var(--color-primary-background);
}
.qh-text {
  min-width: 0;
  color: var(--color-font);
}

/* ---------- 列表内搜索行 ---------- */
.search-row {
  flex: none;
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 8px 16px 0;
  padding: 7px 12px;
  border-radius: var(--form-radius);
  color: var(--color-font-label);
  background: var(--color-primary-background);
}
.search-row input {
  flex: 1;
  min-width: 0;
  font-size: 13px;
  color: var(--color-font);
}
.search-count {
  flex: none;
  font-size: 12px;
  color: var(--color-font-label);
}
.track-list {
  flex: 1;
  min-height: 0;
  padding: 6px 16px 16px;
  overflow-anchor: none;
}
.virtual-song-row {
  height: 66px;
  display: flow-root;
}

/* ---------- 批量操作栏 ---------- */
.batch-bar {
  flex: none;
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 0 16px 14px;
  padding: 8px 14px;
  border-radius: 10px;
  background: var(--color-content-background);
  border: 1px solid var(--color-primary-light-100-alpha-700);
  box-shadow: 0 4px 16px rgba(0, 0, 0, 0.1);
}
.batch-count {
  font-size: 13px;
  font-weight: 600;
  color: var(--color-primary-font);
  margin-right: 4px;
}
.batch-btn {
  display: flex;
  align-items: center;
  gap: 5px;
  padding: 6px 12px;
  border-radius: 6px;
  font-size: 12px;
  color: var(--color-font);
  transition: none;
}
.batch-btn:hover {
  background: var(--color-primary-background-hover);
}
.batch-btn.ghost {
  margin-left: auto;
  color: var(--color-font-label);
}
.batchbar-enter-active,
.batchbar-leave-active {
  transition:
    opacity 0.2s ease,
    transform 0.2s ease;
}
.batchbar-enter-from,
.batchbar-leave-to {
  opacity: 0;
  transform: translateY(8px);
}

/* ---------- 删除确认 ---------- */
.overlay {
  position: fixed;
  inset: 0;
  z-index: 60;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(0, 0, 0, 0.28);
}
.confirm-card {
  width: 320px;
  padding: 20px;
  border-radius: 8px;
  background: var(--color-main-background);
  box-shadow: 0 8px 32px rgba(0, 0, 0, 0.24);
}
.confirm-title {
  font-size: 15px;
  font-weight: 700;
  color: var(--color-font);
}
.confirm-text {
  margin-top: 10px;
  font-size: 13px;
  line-height: 1.5;
  color: var(--color-font-label);
}
.confirm-actions {
  display: flex;
  justify-content: flex-end;
  gap: 10px;
  margin-top: 20px;
}
.btn-ghost,
.btn-danger {
  padding: 7px 16px;
  border-radius: var(--form-radius);
  font-size: 13px;
  transition: none;
}
.btn-ghost {
  color: var(--color-font);
  background: var(--color-primary-background);
}
.btn-ghost:hover {
  background: var(--color-primary-background-hover);
}
.btn-danger {
  color: #fff;
  background: #e5484d;
}
.btn-danger:hover {
  background: #cf3438;
}

/* ---------- 轻提示 ---------- */
.toast {
  position: fixed;
  left: 50%;
  bottom: calc(var(--height-player) + 20px);
  transform: translateX(-50%);
  z-index: 80;
  padding: 10px 18px;
  border-radius: 20px;
  font-size: 13px;
  color: #fff;
  background: rgba(40, 40, 40, 0.92);
  box-shadow: 0 6px 20px rgba(0, 0, 0, 0.22);
  backdrop-filter: blur(6px);
}
.toast-enter-active,
.toast-leave-active {
  transition:
    opacity 0.25s ease,
    transform 0.25s ease;
}
.toast-enter-from,
.toast-leave-to {
  opacity: 0;
  transform: translate(-50%, 8px);
}
</style>
