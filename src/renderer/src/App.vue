<!--
  主窗口应用壳：初始化设置/曲库/下载/播放恢复，并编排跨窗口桥接与窗口可见时机。
  路由页面、播放状态和独立窗口视图各自保持在专用模块，不在这里承载业务实现。
-->
<script setup lang="ts">
import { nextTick, onMounted, onUnmounted, shallowRef, watch } from 'vue'
import { useRouter, type RouteLocationNormalizedLoaded } from 'vue-router'
import { useSettingsStore } from './stores/settings'
import { useLibraryStore } from './stores/library'
import { useDownloadStore } from './stores/download'
import { usePlayerStore } from './stores/player'
import { useAppStatusStore } from './stores/appStatus'
import { useMediaSession } from './composables/useMediaSession'
import { useDesktopLyricBridge } from './window-bridges/useDesktopLyricBridge'
import { useMiniPlayerBridge } from './window-bridges/useMiniPlayerBridge'
import { usePopupAnimation } from './composables/usePopupAnimation'
import { useCoverMotion } from './composables/useCoverMotion'
import { useApi } from './composables/useApi'
import { currentBackgroundImageUrl } from './theme/apply'
import { startMiuixEnvironmentSync } from './theme/miuix'
import MvPlayer from './components/MvPlayer.vue'
import ScanProgressIsland from './components/ScanProgressIsland.vue'
import AppStatusDialog from './components/AppStatusDialog.vue'

const api = useApi()
const router = useRouter()
const settings = useSettingsStore()
const library = useLibraryStore()
const download = useDownloadStore()
const player = usePlayerStore()
const appStatus = useAppStatusStore()
const unsubs: (() => void)[] = []
let stopMiuixSync: (() => void) | null = null
const WINDOW_INACTIVE_CLASS = 'window-inactive'
const browseRoute = shallowRef<RouteLocationNormalizedLoaded>()
const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)')
const { moveCover, stop: stopCoverMotion } = useCoverMotion()

watch(
  router.currentRoute,
  (route, previous) => {
    const opening = route.name === 'player'
    const wasInPlayer = previous?.name === 'player'
    if (!opening && route.matched.length) browseRoute.value = route
    if (opening === wasInPlayer) return

    moveCover(opening, settings.settings.behavior.showAnimation && !reducedMotion.matches)
  },
  { immediate: true, flush: 'sync' }
)
watch(
  router.currentRoute,
  (route, previous) => {
    if (previous.name !== 'player' || route.name === 'player') return
    const target = document.querySelector<HTMLButtonElement>(
      '[data-player-cover-trigger]:not(:disabled)'
    )
    if (target) target.focus({ preventScroll: true })
    else document.querySelector<HTMLElement>('main.view')?.focus({ preventScroll: true })
  },
  { flush: 'post' }
)
watch(
  () => settings.settings.behavior.showAnimation,
  (enabled) => {
    if (!enabled) stopCoverMotion()
  }
)
watch(() => player.current?.cover, stopCoverMotion)

// 系统媒体控制（Web MediaSession → SMTC），全程有效
useMediaSession()
// 桌面歌词桥：把歌词/进度推给悬浮窗
useDesktopLyricBridge()
// 迷你播放器桥：只同步状态，控制命令仍回到主窗口播放器
useMiniPlayerBridge()
// 各弹窗保持原组件结构，通过 DOM 观察统一获得 LX 风格（可随机）的入场动画。
usePopupAnimation(
  () => settings.settings.behavior.showAnimation,
  () => settings.settings.behavior.randomAnimation
)

function applyFullscreenState(fullscreen: boolean): void {
  document.documentElement.classList.toggle('fullscreen', fullscreen)
}

function syncWindowActivity(): void {
  const hidden = document.hidden
  const inactive = hidden || !document.hasFocus()
  const { classList } = document.documentElement
  classList.toggle('window-hidden', hidden)
  classList.toggle(WINDOW_INACTIVE_CLASS, inactive)
  if (inactive) stopCoverMotion()
}

function onKeydown(event: KeyboardEvent): void {
  if (event.ctrlKey && !event.altKey && !event.metaKey && !event.shiftKey) {
    if (event.key === 'ArrowUp') {
      event.preventDefault()
      player.adjustVolume(0.05)
      return
    }
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      player.adjustVolume(-0.05)
      return
    }
  }
  if (event.key !== 'F11') return
  event.preventDefault()
  void api.window.fullscreen().then((current) => api.window.fullscreen(!current))
}

async function initializePlayback(): Promise<void> {
  try {
    // 必须先把主进程 settings.json 读回，再恢复播放；否则 player store
    // 会用默认音量初始化，restore 期间也会把这个错误的运行时状态带入 audio。
    await settings.load()
  } catch (cause) {
    console.warn('[app] 设置加载失败，使用默认设置继续启动', cause)
  }
  await player.restore()
}

// 通知主进程显示窗口。三个条件都满足才上报：
// 1. router.isReady —— Vue Router 初始导航是异步的，onMounted 时 RouterView 仍是空占位，
//    此刻 #app 上只有主题背景图（无图主题即白底）铺满全窗，外壳渲染后才把它盖住
//    （启动"背景图/白屏一闪而过"的根因），必须等 MainLayout 就位；
// 2. 主题背景图已预载并解码 —— 窗口可见后图片不会再弹入/闪动；
// 3. 双 rAF —— 上述内容已真实绘制一帧。
function notifyWindowReady(): void {
  let done = false
  const finish = (): void => {
    if (done) return
    done = true
    requestAnimationFrame(() => {
      requestAnimationFrame(() => api.window.ready())
    })
  }
  const url = currentBackgroundImageUrl()
  if (!url) {
    finish()
    return
  }
  const img = new Image()
  try {
    img.src = url
    void img.decode().then(finish, finish)
  } catch {
    finish()
  }
  setTimeout(finish, 1500) // 兜底：加载异常不阻塞窗口显示
}

onMounted(() => {
  window.addEventListener('keydown', onKeydown)
  window.addEventListener('blur', syncWindowActivity)
  window.addEventListener('focus', syncWindowActivity)
  document.addEventListener('visibilitychange', syncWindowActivity)
  syncWindowActivity()
  reducedMotion.addEventListener('change', stopCoverMotion)
  unsubs.push(api.window.onFullscreenChange(applyFullscreenState))
  void api.window.fullscreen().then(applyFullscreenState)
  void library.refresh()
  void download.refresh()
  unsubs.push(library.subscribe(), download.subscribe())
  // 应用公告 / 停用状态 / 节日免费模式：先取一次快照（按需弹公告），再订阅主进程的更新广播
  void appStatus.sync()
  unsubs.push(appStatus.subscribe())
  // Miuix 令牌：Rust 计算调色/度量/弹簧动效并注入 --mx-* 变量；主题或减少动效变化时自动重算
  stopMiuixSync = startMiuixEnvironmentSync(
    () => !settings.settings.behavior.showAnimation || reducedMotion.matches
  )

  // 恢复上次播放的歌曲/队列/进度（异步解析直链 + seek，不阻塞窗口显示）
  void initializePlayback().catch((cause) => {
    console.warn('[app] 播放器启动恢复失败', cause)
  })

  void router.isReady().then(() => nextTick(notifyWindowReady))
})

onUnmounted(() => {
  window.removeEventListener('keydown', onKeydown)
  window.removeEventListener('blur', syncWindowActivity)
  window.removeEventListener('focus', syncWindowActivity)
  document.removeEventListener('visibilitychange', syncWindowActivity)
  reducedMotion.removeEventListener('change', stopCoverMotion)
  document.documentElement.classList.remove(WINDOW_INACTIVE_CLASS, 'window-hidden')
  unsubs.forEach((u) => u())
  stopMiuixSync?.()
  stopMiuixSync = null
})
</script>

<template>
  <div v-if="browseRoute" class="browse-root" :inert="$route.name === 'player'">
    <RouterView :route="browseRoute" />
  </div>
  <RouterView v-if="$route.name === 'player'" />
  <MvPlayer />
  <ScanProgressIsland />
  <AppStatusDialog />
</template>

<style>
.browse-root {
  height: 100%;
}
.moving-player-cover {
  position: fixed;
  z-index: 2001;
  object-fit: cover;
  pointer-events: none;
  transform-origin: top left;
}
[data-cover-in-motion] {
  visibility: hidden;
}
</style>
