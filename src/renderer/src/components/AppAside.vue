<script setup lang="ts">
import { computed } from 'vue'
import { RouterLink, useRoute } from 'vue-router'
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
</script>

<template>
  <aside class="aside">
    <nav class="menu" aria-label="主导航">
      <div class="list" :style="{ '--nav-count': navItems.length }">
        <span
          class="active-indicator"
          :style="{
            transform: `translate3d(0, ${Math.max(0, activeIndex) * 100}%, 0)`,
            visibility: activeIndex < 0 ? 'hidden' : 'visible'
          }"
          aria-hidden="true"
        />
        <div v-for="item in navItems" :key="item.name" class="nav-item">
          <RouterLink
            :to="{ name: item.name }"
            class="link no-drag pressable pressable-subtle pressable-immediate"
            active-class="active"
            :aria-label="item.label"
            :title="item.label"
          >
            <AppIcon :name="item.icon" :size="20" />
          </RouterLink>
        </div>
      </div>
    </nav>
  </aside>
</template>

<style scoped>
/* 整栏可拖动窗口；nav 项 84% padding 撑起近方形，active 左侧竖条全高滑入（LX 原版效果） */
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
  position: relative;
  -webkit-app-region: no-drag;
}
.active-indicator {
  position: absolute;
  z-index: 1;
  top: 0;
  height: calc(100% / var(--nav-count));
  left: 8px;
  right: 8px;
  border-radius: 14px;
  pointer-events: none;
  background-color: var(--color-primary-light-300-alpha-700);
  box-shadow: 0 2px 8px color-mix(in srgb, var(--color-primary) 18%, transparent);
  transition: transform var(--anim-dur-nav-selection) var(--anim-ease-smooth);
}
@media (prefers-reduced-motion: reduce) {
  .active-indicator {
    transition: none;
  }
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
.link.active {
  color: var(--color-primary-font);
  background-color: transparent;
}
.link.active:hover {
  background-color: transparent;
}
html[data-theme^='aurora']:not(.theme-dark) .active-indicator {
  background-color: color-mix(in srgb, var(--color-main-background) 78%, var(--color-primary));
  border: 1px solid color-mix(in srgb, var(--color-nav-font) 25%, transparent);
  box-shadow: none;
}
html.aurora-tonal .active-indicator {
  background-color: var(--color-button-background-selected);
  box-shadow: none;
}
html.aurora-tonal .link.active,
html.aurora-tonal .link.active:hover {
  color: var(--color-button-font-selected);
}
.link:hover {
  color: var(--color-nav-font);
}
.link:hover:not(.active) {
  background-color: var(--color-primary-light-400-alpha-700);
}
.link:active:not(.active) {
  background-color: var(--color-primary-light-300-alpha-600);
}
html[data-theme^='aurora'] .active-indicator::before {
  position: absolute;
  inset-block: 30%;
  inset-inline-start: 0;
  width: 3px;
  border-radius: 3px;
  background: var(--color-fill-primary, var(--color-nav-font));
  content: '';
}
html[data-theme='aurora_polar_night'] .link:hover:not(.active) {
  color: var(--color-font);
  background-color: var(--color-button-background-hover);
}
html[data-theme='aurora_polar_night'] .link:active:not(.active) {
  background-color: var(--color-button-background-active);
}
@media (forced-colors: active) {
  html[data-theme^='aurora'] .active-indicator::before {
    forced-color-adjust: none;
    background-color: Highlight;
  }
}
</style>
