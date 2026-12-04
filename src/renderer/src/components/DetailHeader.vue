<script setup lang="ts">
import { computed } from 'vue'
import { useRouter } from 'vue-router'
import AppIcon from './AppIcon.vue'
import { coverUrl } from '../utils/cover'

const props = withDefaults(
  defineProps<{
    cover?: string
    title: string
    subtitle?: string
    meta?: string
    round?: boolean
    /** 是否显示「下载全部」按钮（专辑页用） */
    download?: boolean
    /** 是否显示返回按钮（详情页从列表/歌手页点进来，需要退回上一个状态） */
    back?: boolean
  }>(),
  { back: true }
)
const emit = defineEmits<{ playAll: []; download: [] }>()

const router = useRouter()

// 封面走主进程磁盘缓存协议
const cachedCover = computed(() => coverUrl(props.cover))
</script>

<template>
  <div class="detail-header">
    <button v-if="back" class="dh-back pressable" title="返回" @click="router.back()">
      <AppIcon name="arrow-left" :size="18" />
    </button>
    <div class="dh-cover" :class="{ round }">
      <img v-if="cachedCover" :src="cachedCover" alt="" />
      <AppIcon v-else name="library" :size="40" />
    </div>
    <div class="dh-info">
      <div class="dh-title ellipsis-2">{{ title }}</div>
      <div v-if="subtitle" class="dh-subtitle ellipsis">{{ subtitle }}</div>
      <div v-if="meta" class="dh-meta">{{ meta }}</div>
      <div class="dh-actions">
        <button class="play-all pressable" @click="emit('playAll')">
          <AppIcon name="play" :size="16" />
          <span>播放全部</span>
        </button>
        <button v-if="download" class="download-all pressable" @click="emit('download')">
          <AppIcon name="download" :size="16" />
          <span>下载全部</span>
        </button>
        <button class="fav pressable" title="收藏"><AppIcon name="heart" :size="18" /></button>
        <slot name="actions" />
      </div>
    </div>
  </div>
</template>

<style scoped>
.detail-header {
  display: flex;
  gap: 20px;
  padding: 10px 0 24px;
}
.dh-back {
  flex: none;
  align-self: flex-start;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 32px;
  height: 32px;
  margin-right: -8px;
  border-radius: 50%;
  color: var(--color-font-label);
  transition: opacity var(--anim-dur-fast) var(--anim-ease-smooth);
}
.dh-back:hover {
  color: var(--color-font);
  background: var(--color-button-background-hover);
}
.dh-cover {
  flex: none;
  width: 160px;
  height: 160px;
  display: flex;
  align-items: center;
  justify-content: center;
  border-radius: 20px;
  overflow: hidden;
  color: var(--color-font-label);
  background: var(--color-primary-background);
  border: 1px solid color-mix(in srgb, var(--color-font) 8%, transparent);
  box-shadow: 0 10px 28px rgba(0, 0, 0, 0.14);
}
.dh-cover.round {
  border-radius: 50%;
}
.dh-cover img {
  width: 100%;
  height: 100%;
  object-fit: cover;
}
.dh-info {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  justify-content: center;
}
.dh-title {
  font-size: 24px;
  font-weight: 700;
  letter-spacing: -0.02em;
  color: var(--color-font);
}
.dh-subtitle {
  margin-top: 8px;
  font-size: 13px;
  color: var(--color-font);
}
.dh-meta {
  margin-top: 4px;
  font-size: 12px;
  color: var(--color-font-label);
}
.dh-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 12px;
  margin-top: 18px;
}
.play-all {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 9px 22px;
  border-radius: 999px;
  font-size: 13px;
  font-weight: 600;
  color: #fff;
  background: var(--color-primary);
  box-shadow: 0 4px 14px color-mix(in srgb, var(--color-primary) 36%, transparent);
  transition:
    background-color var(--anim-dur-fast) var(--anim-ease-smooth),
    box-shadow var(--anim-dur-fast) var(--anim-ease-smooth);
}
.play-all:hover {
  background: var(--color-primary-dark-100);
  box-shadow: 0 6px 18px color-mix(in srgb, var(--color-primary) 46%, transparent);
}
.download-all {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 9px 20px;
  border-radius: 999px;
  font-size: 13px;
  font-weight: 500;
  color: var(--color-primary-font);
  background: var(--color-primary-background);
  border: 1px solid var(--color-border);
  transition: background-color var(--anim-dur-fast) var(--anim-ease-smooth);
}
.download-all:hover {
  background: var(--color-primary-background-hover);
}
.fav {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 38px;
  height: 38px;
  border-radius: 50%;
  color: var(--color-font-label);
  background: var(--color-primary-background);
  border: 1px solid var(--color-border);
  transition:
    color var(--anim-dur-fast) var(--anim-ease-smooth),
    background-color var(--anim-dur-fast) var(--anim-ease-smooth);
}
.fav:hover {
  color: var(--color-primary-font);
  background: var(--color-primary-background-hover);
}
</style>
