import { createRouter, createWebHashHistory, type RouteRecordRaw } from 'vue-router'
import MainLayout from '../layouts/MainLayout.vue'

function loadPlaylists(): Promise<typeof import('../views/PlaylistsView.vue')> {
  return import('../views/PlaylistsView.vue')
}

function loadSettings(): Promise<typeof import('../views/settings/index.vue')> {
  return import('../views/settings/index.vue')
}

function warmBrowseRoutes(): void {
  // Separate the two imports so the second waits for another idle interval.
  window.requestIdleCallback(() => {
    void loadSettings()
      .catch(() => {})
      .finally(() => {
        window.requestIdleCallback(() => void loadPlaylists().catch(() => {}))
      })
  })
}

/**
 * 路由对照 Android 端 Screen.kt：
 * search · player/:songId · playlist/:playlistId · album/:albumKey
 * · artist/:artistKey · lyrics · local_playlist/:type · download（+ settings）
 *
 * 4 个主 Tab（search/playlists/download/settings）作为 MainLayout 的子路由并 keep-alive；
 * 详情页共享外壳；player 为全屏顶层路由（覆盖外壳，垂直呼出）。
 */
const routes: RouteRecordRaw[] = [
  {
    path: '/',
    component: MainLayout,
    props: (route) => ({ browseRoute: route }),
    children: [
      { path: '', redirect: '/search' },
      { path: 'search', name: 'search', component: () => import('../views/SearchView.vue') },
      {
        path: 'recommendations',
        name: 'recommendations',
        component: () => import('../views/RecommendationsView.vue')
      },
      // 兼容旧版本曾使用的启动路由，避免升级后 localStorage 中的旧路径导致 RouterView 为空白。
      { path: 'smart-playlist', redirect: '/recommendations' },
      {
        path: 'playlists',
        name: 'playlists',
        component: loadPlaylists
      },
      { path: 'download', name: 'download', component: () => import('../views/DownloadView.vue') },
      {
        path: 'plugin-store',
        name: 'plugin-store',
        component: () => import('../views/PluginStoreView.vue')
      },
      {
        path: 'settings',
        name: 'settings',
        component: loadSettings
      },
      {
        path: 'playlist/:playlistId',
        name: 'playlist',
        component: () => import('../views/PlaylistView.vue')
      },
      { path: 'album/:albumKey', name: 'album', component: () => import('../views/AlbumView.vue') },
      {
        path: 'artist/:artistKey',
        name: 'artist',
        component: () => import('../views/ArtistView.vue')
      },
      // 未知路径统一回到搜索页，避免历史缓存或旧安装包路径让主窗口只显示空壳。
      { path: ':pathMatch(.*)*', redirect: '/search' }
    ]
  },
  {
    path: '/player/:songId?',
    name: 'player',
    component: () => import('../views/PlayerView.vue')
  }
]

export const router = createRouter({
  history: createWebHashHistory(),
  routes
})

// ============ 记住最后所在页面（启动恢复；全屏播放器不记） ============
const LAST_ROUTE_KEY = 'kunyin:lastRoute'
export const PLAYER_ORIGIN_KEY = 'kunyinPlayerOrigin'

let browseWarmupScheduled = false

router.afterEach((to, _from, failure) => {
  if (to.path.startsWith('/player')) return
  if (!failure && !browseWarmupScheduled) {
    browseWarmupScheduled = true
    warmBrowseRoutes()
  }
  try {
    localStorage.setItem(LAST_ROUTE_KEY, to.fullPath)
  } catch {
    /* ignore */
  }
})

/** 启动时读取上次停留的页面（'/' 或无记录返回 null，走默认重定向） */
export function getLastRoute(): string | null {
  try {
    const p = localStorage.getItem(LAST_ROUTE_KEY)
    if (!p || !p.startsWith('/') || p.startsWith('//') || p === '/') return null
    const route = router.resolve(p)
    return route.name && route.name !== 'player' ? route.fullPath : null
  } catch {
    return null
  }
}
