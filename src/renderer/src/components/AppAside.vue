<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from 'vue'
import { RouterLink, useRoute } from 'vue-router'
import { useSettingsStore } from '../stores/settings'
import AppIcon from './AppIcon.vue'

// 结构与交互移植自 lx-music-desktop（Apache-2.0, © lyswhut）
// components/layout/Aside/{index.vue, NavBar.vue}：文字 logo + 满宽近方形导航项。
const navItems = [
  { name: 'search', label: '搜索', icon: 'search' },
  { name: 'recommendations', label: '每日推荐与心动模式', icon: 'heart-mode' },
  { name: 'playlists', label: '歌单', icon: 'library' },
  { name: 'download', label: '下载', icon: 'download' },
  { name: 'plugin-store', label: '插件商店', icon: 'plus' },
  { name: 'settings', label: '设置', icon: 'settings' }
] as const

const route = useRoute()
const activeIndex = computed(() => navItems.findIndex((item) => item.name === route.name))
const pendingIndex = ref<number | null>(null)
const indicatorIndex = computed(() => pendingIndex.value ?? activeIndex.value)
const settings = useSettingsStore()
const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)')
let latestRequest = 0

function motionAllowed(): boolean {
  return !document.hidden && !reducedMotion.matches && settings.settings.behavior.showAnimation
}

async function followLink(
  event: MouseEvent,
  index: number,
  navigate: (event?: MouseEvent) => Promise<unknown>
): Promise<void> {
  if (
    event.defaultPrevented || event.button !== 0 || event.altKey ||
    event.ctrlKey || event.metaKey || event.shiftKey
  ) return

  if (!motionAllowed() || (pendingIndex.value === null && index === activeIndex.value)) {
    ++latestRequest
    pendingIndex.value = null
    await navigate(event)
    return
  }

  const request = ++latestRequest
  pendingIndex.value = index
  try {
    await navigate(event)
  } finally {
    if (request === latestRequest) pendingIndex.value = null
  }
}

onBeforeUnmount(() => { ++latestRequest })
</script>

<template>
  <aside class="aside">
    <nav class="menu" aria-label="主导航">
      <div class="list" :style="{ '--nav-count': navItems.length }">
        <span
          v-if="indicatorIndex >= 0"
          class="active-indicator"
          :style="{ transform: `translate3d(0, ${indicatorIndex * 100}%, 0)` }"
          aria-hidden="true"
        />
        <div v-for="(item, index) in navItems" :key="item.name" class="nav-item">
          <RouterLink v-slot="{ href, navigate, isActive, isExactActive }" :to="{ name: item.name }" custom>
            <a
              :href="href"
              class="link no-drag pressable pressable-subtle"
              :class="{ active: isActive }"
              :aria-current="isExactActive ? 'page' : undefined"
              :aria-label="item.label"
              :title="item.label"
              @click="followLink($event, index, navigate)"
            >
              <AppIcon class="nav-glyph" :name="item.icon" :size="20" />
            </a>
          </RouterLink>
        </div>
      </div>
    </nav>
  </aside>
</template>

<style scoped>
/* 整栏可拖动窗口，导航按钮保持固定的点击区域。 */
.aside {
  height: 100%;
  display: flex;
  flex-flow: column nowrap;
  padding: 8px 0;
  overflow: hidden;
  border-radius: inherit;
  -webkit-app-region: drag;
  -webkit-user-select: none;
}
.logo {
  flex: none;
  box-sizing: border-box;
  padding: 0 13%;
  height: 50px;
  line-height: 50px;
  text-align: center;
  font-weight: bold;
  font-size: 15px;
  color: var(--color-nav-font);
  opacity: 0.8;
  overflow: hidden;
  white-space: nowrap;
}
.menu {
  flex: auto;
  padding-top: 4px;
}
.list {
  --nav-selected-fill: var(--color-primary-light-300-alpha-700);
  --nav-selected-ink: var(--color-primary-font);
  position: relative;
  -webkit-app-region: no-drag;
}
html[data-theme^='aurora']:not(.theme-dark) .list {
  --nav-selected-fill: color-mix(in srgb, var(--color-main-background) 78%, var(--color-primary));
}
html.aurora-tonal .list {
  --nav-selected-fill: var(--color-button-background-selected);
  --nav-selected-ink: var(--color-button-font-selected);
}
.active-indicator {
  position: absolute;
  z-index: 1;
  inset: 0 8px auto;
  height: calc(100% / var(--nav-count));
  border-radius: 14px;
  background-color: color-mix(in srgb, var(--nav-selected-fill) 83%, transparent);
  pointer-events: none;
}
.nav-item {
  position: relative;
}
.nav-item::before {
  content: '';
  display: block;
  width: 100%;
  padding-bottom: 74%;
}
.link {
  position: absolute;
  z-index: 2;
  left: 8px;
  top: 0;
  width: calc(100% - 16px);
  height: 100%;
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--color-nav-font);
  cursor: pointer;
  outline: none;
  border-radius: 14px;
}
.link:focus-visible {
  outline: 2px solid var(--color-focus-ring, var(--color-primary));
  outline-offset: -3px;
}
.active-indicator::before {
  content: '';
  position: absolute;
  inset-block: 30%;
  inset-inline-start: 0;
  width: 3px;
  border-radius: 3px;
  background: var(--color-fill-primary, var(--color-nav-font));
}
.link.active .nav-glyph {
  color: var(--nav-selected-ink);
}

@media (prefers-reduced-motion: no-preference) {
  html:not(.disable-animation) .active-indicator {
    will-change: transform;
    transition: transform var(--anim-dur-base) var(--anim-ease-spring);
  }
}
.link:hover {
  color: var(--color-nav-font);
}
.link:hover:not(.active) {
  background-color: var(--color-primary-light-400-alpha-700);
}
.link:is(:active, [data-pressed]):not(.active) {
  background-color: var(--color-primary-light-300-alpha-600);
}
html[data-theme='aurora_polar_night'] .link:hover:not(.active) {
  color: var(--color-font);
  background-color: var(--color-button-background-hover);
}
html[data-theme='aurora_polar_night'] .link:is(:active, [data-pressed]):not(.active) {
  background-color: var(--color-button-background-active);
}
@media (forced-colors: active) {
  .link.active {
    outline: 1px solid Highlight;
    outline-offset: -1px;
  }
  .link:focus-visible {
    outline: 2px solid Highlight;
    outline-offset: -3px;
  }
}
</style>
