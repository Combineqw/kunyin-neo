<script setup lang="ts">
import { provide, ref, shallowReactive, watch } from 'vue'
import { routeLocationKey, RouterView, type RouteLocationNormalizedLoaded } from 'vue-router'
import AppAside from '../components/AppAside.vue'
import AppToolbar from '../components/AppToolbar.vue'
import AuroraCurrents from '../components/AuroraCurrents.vue'
import PlayerBar from '../components/PlayerBar.vue'

const KEEP_ALIVE = [
  'SearchView',
  'RecommendationsView',
  'PlaylistsView',
  'DownloadView',
  'SettingsView'
]
const props = defineProps<{ browseRoute: RouteLocationNormalizedLoaded }>()
// Detail pages watch route parameters. Keep those parameters stable while the
// player overlays the browse layout so entering lyrics cannot start a reload.
const route = shallowReactive({ ...props.browseRoute })
provide(routeLocationKey, route)
watch(
  () => props.browseRoute,
  (current) => Object.assign(route, current),
  { flush: 'sync' }
)
const view = ref<HTMLElement>()
const scrollPositions = new Map<string, number>()

function rememberScroll(): void {
  const top = view.value?.scrollTop ?? 0
  if (top) scrollPositions.set(route.fullPath, top)
  else scrollPositions.delete(route.fullPath)
}

watch(
  () => route.fullPath,
  (path, previousPath) => {
    const top = scrollPositions.get(path) ?? 0
    // The scroller outlives its pages. Restore its offset only for routes
    // that have scrolled, so switching at the top needs no layout read.
    if (view.value && (top || scrollPositions.has(previousPath))) view.value.scrollTop = top
  },
  { flush: 'post' }
)
</script>

<template>
  <div class="shell">
    <div class="aurora-backdrop" aria-hidden="true">
      <AuroraCurrents class="shell-seasonal-aurora" />
    </div>
    <AppAside class="area-aside glass-surface glass-thin" />
    <div class="area-main glass-surface glass-regular">
      <AppToolbar class="area-toolbar" />
      <main
        ref="view"
        class="view scroll"
        tabindex="-1"
        :class="{ 'view-contained': route.name === 'settings' }"
        @scroll.passive="rememberScroll"
      >
        <div class="view-content">
          <RouterView v-slot="{ Component, route: viewRoute }">
            <KeepAlive :include="KEEP_ALIVE">
              <component :is="Component" :key="viewRoute.fullPath" />
            </KeepAlive>
          </RouterView>
        </div>
      </main>
      <PlayerBar />
    </div>
  </div>
</template>

<style scoped>
/* 窄图标侧栏（透出浅色 app-background）| 白色主区（LX 布局） */
/* 高度用 100%（跟随被 zoom 缩放的 #app），不能用 100vh——vh 是视口单位不随 zoom 缩放，
   字体大小档位改变 zoom 后会与 #app 高度失配，导致底部露白。 */
.shell {
  --shell-panel-stroke: color-mix(in srgb, var(--color-font) 12%, transparent);
  --shell-panel-shadow: 0 3px 14px rgb(23 35 46 / 7%);
  --shell-panel-radius: 28px;
  position: relative;
  display: flex;
  height: 100%;
  gap: 12px;
  padding: 12px;
  box-sizing: border-box;
  background-color: var(--color-app-background);
  isolation: isolate;
  overflow: hidden;
}
html.theme-dark .shell {
  --shell-panel-stroke: color-mix(in srgb, var(--color-font) 15%, transparent);
  --shell-panel-shadow: 0 3px 14px rgb(0 0 0 / 19%);
}
html.fullscreen .shell {
  --shell-panel-radius: 22px;
  gap: 8px;
  padding: 8px;
}
.aurora-backdrop {
  position: absolute;
  z-index: 0;
  inset: 0;
  pointer-events: none;
  opacity: 0;
  background:
    radial-gradient(
      ellipse 70% 62% at 10% 5%,
      color-mix(in srgb, var(--aurora-c1) 86%, transparent),
      transparent 70%
    ),
    radial-gradient(
      ellipse 68% 58% at 92% 12%,
      color-mix(in srgb, var(--aurora-c3) 82%, transparent),
      transparent 70%
    ),
    radial-gradient(
      ellipse 80% 65% at 45% 100%,
      color-mix(in srgb, var(--aurora-c1) 58%, transparent),
      transparent 74%
    );
  transition: opacity var(--anim-dur-theme) var(--anim-ease-smooth);
}
html[data-theme^='aurora'] .aurora-backdrop {
  opacity: 0.86;
}
html.theme-dark[data-theme^='aurora'] .aurora-backdrop {
  opacity: 0.48;
}
html.aurora-tonal[data-theme] .aurora-backdrop {
  background: var(--aurora-field);
  opacity: var(--aurora-field-opacity);
}
html[data-theme^='aurora']:not(.seasonal-scene) .aurora-backdrop::before {
  position: absolute;
  inset: 0;
  content: '';
  background: radial-gradient(
    ellipse 56% 36% at 50% 0%,
    color-mix(in srgb, var(--aurora-c3) 34%, transparent),
    transparent 82%
  );
  opacity: 0.55;
}
.shell-seasonal-aurora {
  display: none;
}
html.seasonal-scene[data-theme] .aurora-backdrop {
  opacity: 1;
}
html.seasonal-scene[data-theme='aurora_autumn'] .aurora-backdrop {
  background: linear-gradient(164deg, #efd0b3, #f5e4d8 66%, #f7ede6);
}
html.seasonal-scene .shell {
  --color-font-label: var(--color-750);
}
html.seasonal-scene .shell-seasonal-aurora {
  display: block;
}
html[data-theme^='aurora']:not(.seasonal-scene) .aurora-backdrop::before {
  --aurora-motion-timing: steps(calc(var(--anim-dur-aurora-flow) / 2s * var(--aurora-fps)));
  animation: aurora-current var(--anim-dur-aurora-flow) var(--aurora-motion-timing, linear) infinite;
}
html.window-hidden[data-theme^='aurora']:not(.seasonal-scene) .aurora-backdrop::before {
  animation-play-state: paused;
}
html:is(.static-aurora, .disable-animation)[data-theme^='aurora']:not(.seasonal-scene)
  .aurora-backdrop::before {
  animation: none;
}
@keyframes aurora-current {
  from {
    transform: translate3d(-6%, 0, 0);
    opacity: 0;
  }
  50% {
    opacity: 0.78;
  }
  to {
    transform: translate3d(6%, 0, 0);
    opacity: 0;
  }
}
.shell > *:not(.aurora-backdrop) {
  position: relative;
  z-index: 1;
}
.area-aside {
  flex: none;
  width: var(--width-aside);
  height: 100%;
  border-radius: 24px;
  overflow: hidden;
}
.area-main {
  flex: 1;
  min-height: 0;
  min-width: 0;
  display: flex;
  flex-direction: column;
  background-color: var(--glass-regular-background);
  border-radius: var(--shell-panel-radius);
  overflow: hidden;
  /* The main surface covers most of the window. Keep its glass depth subtle so
     scrolling does not repeatedly re-rasterize a large backdrop-filter region. */
  --glass-regular-blur: 8px;
  --glass-regular-saturation: 1.08;
}
.area-aside,
.area-main {
  border: 1px solid var(--shell-panel-stroke);
  corner-shape: superellipse(1.2);
  background-clip: padding-box;
  box-shadow: var(--shell-panel-shadow);
}
html.theme-dark .shell .area-main {
  border-left-color: var(--shell-panel-stroke);
}
.view {
  position: relative;
  display: flex;
  flex-direction: column;
  flex: 1;
  min-height: 0;
  overflow-x: hidden;
  /* Keep a stable vertical track so detail pages expose their scroll affordance
     even while async playlist rows are still being populated. */
  overflow-y: scroll;
  scrollbar-gutter: stable;
  overscroll-behavior: contain;
}
html[data-theme^='aurora'] .area-main {
  background-color: color-mix(in srgb, var(--color-main-background) 55%, transparent);
}
html[data-theme^='aurora'] .area-aside {
  background-color: color-mix(in srgb, var(--color-main-background) 39%, transparent);
  --glass-thin-saturation: 1.25;
}
html.seasonal-scene[data-theme] .area-aside,
html.seasonal-scene[data-theme] .area-main {
  backdrop-filter: none;
  -webkit-backdrop-filter: none;
}
html.seasonal-scene[data-theme] .area-main {
  background-color: color-mix(in srgb, var(--color-main-background) 40%, transparent);
}
html.theme-dark[data-theme^='aurora'] .area-main {
  background-color: color-mix(in srgb, var(--color-main-background) 72%, transparent);
}
html.theme-dark[data-theme^='aurora'] .area-aside {
  background-color: color-mix(in srgb, var(--color-main-background) 55%, transparent);
}
html.aurora-tonal[data-theme] .shell .area-main,
html.aurora-tonal[data-theme] .shell .area-aside {
  border-color: var(--glass-border);
  box-shadow: none;
  backdrop-filter: none;
  -webkit-backdrop-filter: none;
}
html.aurora-tonal[data-theme] .shell .area-main {
  background-color: var(--color-main-background);
}
html.aurora-tonal[data-theme] .shell .area-aside {
  background-color: var(--color-navigation-background);
}
/* Mica's hierarchy keeps the title bar and navigation on the window backdrop. */
html[data-theme='aurora_polar_night'] .area-toolbar {
  background-color: var(--color-app-background);
}
html.aurora-tonal.window-inactive[data-theme='aurora_polar_night'] .aurora-backdrop {
  opacity: 0;
}
html[data-theme^='aurora'] .view {
  background: transparent;
}
.view-content {
  /* Keep the routed page's intrinsic height in the scroll container. RouterView
     has no box of its own, so this wrapper carries the flex sizing. */
  flex: 0 0 auto;
  min-height: 100%;
  width: 100%;
}

/* Settings owns two independent scroll panes. Give its percentage heights a
   definite containing block instead of growing the outer route scroller. */
.view-contained {
  overflow: hidden;
  scrollbar-gutter: auto;
}
.view-contained > .view-content {
  flex: 1 1 0%;
  min-height: 0;
  height: 100%;
  overflow: hidden;
}

@media (prefers-reduced-motion: reduce) {
  html[data-theme^='aurora']:not(.seasonal-scene) .aurora-backdrop::before {
    animation: none;
  }
}
@media (max-width: 900px) {
  .shell {
    --shell-panel-radius: 22px;
    gap: 8px;
    padding: 8px;
  }
  .area-aside {
    border-radius: 20px;
  }
}
@media (prefers-reduced-transparency: reduce) {
  html[data-theme] .shell .area-aside,
  html[data-theme] .shell .area-main {
    background: var(--color-main-background);
    backdrop-filter: none;
    -webkit-backdrop-filter: none;
  }
  html.aurora-tonal[data-theme] .shell .area-aside {
    background: var(--color-navigation-background);
  }
  html.aurora-tonal[data-theme='aurora_polar_night'] .aurora-backdrop,
  html.seasonal-scene[data-theme] .aurora-backdrop {
    display: none;
  }
}
</style>
