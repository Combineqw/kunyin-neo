<script setup lang="ts">
import { defineAsyncComponent, ref } from 'vue'
import AppIcon from '../../components/AppIcon.vue'
import SettingBasic from './SettingBasic.vue'

// 设置页整体布局移植自 lx-music-desktop（Apache-2.0, © lyswhut）views/Setting/index.vue：
// 左侧分类目录 + 右侧 dl>dt/dd 分组内容，切换分组后回滚到顶部。
defineOptions({ name: 'SettingsView' })

const tocList = [
  { id: 'SettingBasic', title: '外观与界面', icon: 'settings' },
  { id: 'SettingAnimation', title: '动效实验室', icon: 'heartbeat' },
  { id: 'SettingPlay', title: '播放', icon: 'play' },
  { id: 'SettingSources', title: '音源', icon: 'headphone' },
  { id: 'SettingRecommendation', title: '个性化推荐', icon: 'heart-mode' },
  { id: 'SettingLyric', title: '歌词', icon: 'lyric' },
  { id: 'SettingDesktopLyric', title: '桌面歌词', icon: 'translate' },
  { id: 'SettingMiniPlayer', title: '迷你播放器', icon: 'picture-in-picture' },
  { id: 'SettingDownload', title: '下载', icon: 'download' },
  { id: 'SettingNetwork', title: '网络', icon: 'shuffle' },
  { id: 'SettingSync', title: '同步', icon: 'refresh' },
  { id: 'SettingBackup', title: '备份与恢复', icon: 'upload' },
  { id: 'SettingOther', title: '账户与其他', icon: 'more' },
  { id: 'SettingAbout', title: '关于', icon: 'info' }
] as const

type TocId = (typeof tocList)[number]['id']

const components: Record<TocId, unknown> = {
  SettingBasic,
  SettingAnimation: defineAsyncComponent(() => import('./SettingAnimation.vue')),
  SettingPlay: defineAsyncComponent(() => import('./SettingPlay.vue')),
  SettingSources: defineAsyncComponent(() => import('./SettingSources.vue')),
  SettingRecommendation: defineAsyncComponent(() => import('./SettingRecommendation.vue')),
  SettingLyric: defineAsyncComponent(() => import('./SettingLyric.vue')),
  SettingDesktopLyric: defineAsyncComponent(() => import('./SettingDesktopLyric.vue')),
  SettingMiniPlayer: defineAsyncComponent(() => import('./SettingMiniPlayer.vue')),
  SettingDownload: defineAsyncComponent(() => import('./SettingDownload.vue')),
  SettingNetwork: defineAsyncComponent(() => import('./SettingNetwork.vue')),
  SettingSync: defineAsyncComponent(() => import('./SettingSync.vue')),
  SettingBackup: defineAsyncComponent(() => import('./SettingBackup.vue')),
  SettingOther: defineAsyncComponent(() => import('./SettingOther.vue')),
  SettingAbout: defineAsyncComponent(() => import('./SettingAbout.vue'))
}

const activeId = ref<TocId>('SettingBasic')

function toggleTab(id: TocId): void {
  activeId.value = id
}

function moveTab(event: KeyboardEvent, index: number): void {
  const last = tocList.length - 1
  let target: number
  switch (event.key) {
    case 'ArrowDown':
      target = index === last ? 0 : index + 1
      break
    case 'ArrowUp':
      target = index === 0 ? last : index - 1
      break
    case 'Home':
      target = 0
      break
    case 'End':
      target = last
      break
    default:
      return
  }
  event.preventDefault()
  const { id } = tocList[target]
  toggleTab(id)
  document.getElementById(`tab-${id}`)?.focus()
}
</script>

<template>
  <div class="main">
    <aside class="toc scroll glass-surface glass-thin">
      <header class="toc-head">
        <h1>设置</h1>
      </header>
      <ul role="tablist" aria-label="设置分类" aria-orientation="vertical">
        <li v-for="(h2, index) in tocList" :key="h2.id" role="presentation">
          <button
            class="toc-h2 pressable pressable-subtle pressable-immediate"
            :class="{ active: activeId === h2.id }"
            role="tab"
            :id="`tab-${h2.id}`"
            aria-controls="settings-panel"
            :aria-selected="activeId === h2.id"
            :tabindex="activeId === h2.id ? 0 : -1"
            @click="toggleTab(h2.id)"
            @keydown="moveTab($event, index)"
          >
            <AppIcon :name="h2.icon" :size="17" />
            <span>{{ h2.title }}</span>
          </button>
        </li>
      </ul>
    </aside>
    <div
      id="settings-panel"
      :key="activeId"
      class="setting scroll"
      role="tabpanel"
      :aria-labelledby="`tab-${activeId}`"
    >
      <dl class="surface-enter">
        <Suspense>
          <component :is="components[activeId]" />
          <template #fallback>
            <dd role="status">正在打开设置分类…</dd>
          </template>
        </Suspense>
      </dl>
    </div>
  </div>
</template>

<style scoped>
.main {
  display: flex;
  flex-flow: row nowrap;
  height: 100%;
  min-width: 0;
  min-height: 0;
  /* Let the window's glass layer show through the settings surface. An opaque
     main background made the cards look like a flat white page. */
  background: transparent;
}
.toc {
  flex: 0 0 218px;
  margin: 12px;
  padding: 22px 14px 18px;
  overflow-y: auto;
  border: 1px solid var(--glass-border);
  border-radius: var(--radius-md);
  background: var(--glass-thin-background);
  backdrop-filter: blur(var(--glass-thin-blur)) saturate(var(--glass-thin-saturation));
  -webkit-backdrop-filter: blur(var(--glass-thin-blur)) saturate(var(--glass-thin-saturation));
}
.toc-head {
  padding: 0 10px 20px;
}
.toc-head h1 {
  font-size: 25px;
  line-height: 1.15;
  font-weight: 720;
  letter-spacing: -0.04em;
}
.toc ul {
  display: grid;
  gap: 3px;
}
.toc-h2 {
  width: 100%;
  display: flex;
  align-items: center;
  gap: 11px;
  border: 0;
  border-radius: 9px;
  line-height: 1;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
  font-size: 12px;
  font-weight: 500;
  color: var(--color-font);
  background: transparent;
  padding: 10px 10px;
  cursor: pointer;
}
.toc-h2:not(.active):hover {
  background-color: var(--color-button-background-hover);
}
.toc-h2.active {
  color: var(--color-primary-font);
  background: var(--color-primary-background);
}

.toc-h2:focus-visible {
  outline: 2px solid var(--color-focus-ring, var(--color-primary));
  outline-offset: -2px;
}
html.aurora-tonal .toc {
  background: var(--color-content-background);
  box-shadow: none;
  backdrop-filter: none;
  -webkit-backdrop-filter: none;
}
html[data-theme^='aurora']:not(.theme-dark) .toc {
  border-color: var(--glass-border);
  box-shadow: none;
}
html.seasonal-scene .toc {
  background: color-mix(in srgb, var(--color-main-background) 42%, transparent);
  backdrop-filter: none;
  -webkit-backdrop-filter: none;
}
html.aurora-tonal .toc-h2.active {
  color: var(--color-button-font-selected);
  background: var(--color-button-background-selected);
}

.setting {
  min-width: 0;
  min-height: 0;
  padding: 26px clamp(24px, 5vw, 64px) 48px;
  font-size: 14px;
  overflow-y: auto;
  height: 100%;
  width: 100%;
}
.setting dl {
  width: min(100%, 860px);
  margin: 0 auto;
}

.setting :deep(dt) {
  margin: 0 0 18px;
  font-size: 23px;
  line-height: 1.2;
  font-weight: 720;
  letter-spacing: -0.035em;
}
.setting :deep(dt + dd h3:first-child) {
  margin-top: 0;
}
.setting :deep(dd) {
  margin: var(--gap-card) 0;
  padding: var(--padding-card) 20px;
  border: 1px solid var(--glass-border);
  border-radius: var(--radius-card);
  /* The settings page already sits inside area-main's glass surface. A second
     76% layer composites to an almost opaque warm card and causes the visible
     cyan-to-cream mismatch. Keep a light translucent card wash so borders,
     blur and shadows still read as glass without stacking the full surface. */
  background: color-mix(in srgb, var(--color-main-background) 22%, transparent);
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.05);
  backdrop-filter: blur(var(--glass-regular-blur)) saturate(var(--glass-regular-saturation));
  -webkit-backdrop-filter: blur(var(--glass-regular-blur)) saturate(var(--glass-regular-saturation));
}
html.aurora-tonal .setting :deep(dd) {
  background: var(--color-player-background);
  box-shadow: none;
  backdrop-filter: none;
  -webkit-backdrop-filter: none;
}
html.seasonal-scene .setting :deep(dd) {
  backdrop-filter: none;
  -webkit-backdrop-filter: none;
}
html[data-theme^='aurora']:not(.theme-dark) .setting :deep(dd) {
  box-shadow: none;
}
.setting :deep(dd > div) {
  padding: 0;
}
.setting :deep(h3) {
  font-size: 12px;
  font-weight: 650;
  margin: 0 0 13px;
  color: var(--color-font);
}
.setting :deep(h3 .hint) {
  margin-left: 7px;
  color: var(--color-font-label);
  font-size: 10px;
  font-weight: 400;
}
.setting :deep(dd + dd h3) {
  margin-top: 0;
}
.setting :deep(.p) {
  padding: 3px 0;
  line-height: 1.55;
}
.setting :deep(.gap-top) {
  margin-top: 12px;
}
.setting :deep(.gap-left) {
  margin-left: 14px;
}
.setting :deep(.gap-left:first-child) {
  margin-left: 0;
}
.setting :deep(input[type='text']),
.setting :deep(input[type='number']) {
  height: 36px;
  padding: 0 12px;
  border: 1px solid var(--color-border);
  border-radius: var(--form-radius);
  outline: none;
  color: var(--color-font);
  background: var(--color-main-background);
  transition: opacity var(--anim-dur-fast) var(--anim-ease-smooth);
}
.setting :deep(input[type='text']:focus),
.setting :deep(input[type='number']:focus) {
  border-color: var(--color-focus-ring, var(--color-primary));
  box-shadow: 0 0 0 3px var(--color-primary-alpha-800);
}
.setting :deep(input[type='range']) {
  height: 4px;
  border-radius: 999px;
  accent-color: var(--color-primary);
}
.setting :deep(input[type='color']) {
  border-radius: 8px;
  overflow: hidden;
  box-shadow: 0 0 0 1px var(--color-primary-alpha-800);
}

@media (prefers-reduced-transparency: reduce) {
  html.seasonal-scene .toc {
    background: var(--color-main-background);
  }
}

@media (max-width: 760px) {
  .toc {
    flex-basis: 170px;
  }
  .setting {
    padding-inline: 20px;
  }
}
</style>
