<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { getMusicItemKey, type RecentPlayHistoryItem } from '@common'
import AppIcon from '../components/AppIcon.vue'
import SongRow from '../components/SongRow.vue'
import { usePlayerStore } from '../stores/player'

const player = usePlayerStore()
const events = ref<RecentPlayHistoryItem[]>([])
const cursor = ref<number | undefined>()
const hasMore = ref(false)
const loading = ref(false)
const error = ref('')
const confirmingClear = ref(false)
const empty = computed(() => !loading.value && !events.value.length)
let generation = 0

async function load(reset = false): Promise<void> {
  if (loading.value) return
  const request = ++generation
  loading.value = true
  error.value = ''
  if (reset) {
    events.value = []
    cursor.value = undefined
    hasMore.value = false
  }
  try {
    const page = await window.api.playlog.recent(reset ? undefined : cursor.value, 50)
    if (request !== generation) return
    events.value = reset
      ? page.items
      : [...events.value, ...page.items]
    cursor.value = page.nextCursor ?? undefined
    hasMore.value = page.hasMore
  } catch {
    if (request === generation) error.value = '暂时无法读取最近播放'
  } finally {
    if (request === generation) loading.value = false
  }
}

function play(item: RecentPlayHistoryItem): void {
  player.playItem(item.item, [item.item], { source: { kind: 'single', name: '最近播放' } })
}

function resume(item: RecentPlayHistoryItem): void {
  player.resumeFromHistory(item.item, item.playedMs)
}

function canResume(event: RecentPlayHistoryItem): boolean {
  return event.durationMs > 0 && event.playedMs >= 5_000 &&
    event.playedMs < event.durationMs - Math.max(5_000, event.durationMs * 0.03)
}

async function clear(): Promise<void> {
  if (!confirmingClear.value) {
    confirmingClear.value = true
    return
  }
  const request = ++generation
  loading.value = true
  error.value = ''
  try {
    await window.api.playlog.clear()
    if (request !== generation) return
    events.value = []
    cursor.value = undefined
    hasMore.value = false
  } catch {
    if (request === generation) error.value = '无法清空最近播放'
  } finally {
    if (request === generation) loading.value = false
    confirmingClear.value = false
  }
}

onMounted(() => void load(true))
</script>

<template>
  <section class="recent-history" aria-labelledby="recent-history-title">
    <header class="history-header">
      <div class="history-title">
        <AppIcon name="history" :size="20" />
        <div>
          <h2 id="recent-history-title">最近播放</h2>
          <p>按收听时间排列</p>
        </div>
      </div>
      <div class="history-actions">
        <template v-if="confirmingClear">
          <span class="clear-question">清空播放记录？</span>
          <button class="history-button destructive pressable" @click="clear">确认清空</button>
          <button class="history-button pressable" @click="confirmingClear = false">取消</button>
        </template>
        <button v-else class="history-button pressable" :disabled="!events.length || loading" @click="clear">
          <AppIcon name="trash" :size="14" />
          <span>清空</span>
        </button>
      </div>
    </header>

    <p v-if="error" class="history-state error" role="alert">{{ error }}</p>
    <p v-else-if="empty" class="history-state">还没有播放记录</p>
    <div v-else class="history-list">
      <article v-for="event in events" :key="event.id" class="history-entry">
        <SongRow
          :item="event.item"
          :index="event.id"
          :active="!!player.current && getMusicItemKey(player.current) === getMusicItemKey(event.item)"
          @play="play(event)"
        />
        <div class="history-meta">
          <time>{{ new Date(event.playedAt).toLocaleString() }}</time>
          <span v-if="event.durationMs > 0">{{ Math.min(100, Math.round(event.playedMs / event.durationMs * 100)) }}% 听完</span>
          <button v-if="canResume(event)" class="history-button resume-button pressable" @click="resume(event)">
            <AppIcon name="play" :size="12" />
            <span>继续听</span>
          </button>
        </div>
      </article>
    </div>

    <p v-if="loading && events.length" class="history-state">正在加载…</p>
    <div v-if="hasMore" class="history-more">
      <button class="history-button pressable" :disabled="loading" @click="load()">
        {{ loading ? '正在加载…' : '加载更多' }}
      </button>
    </div>
  </section>
</template>

<style scoped>
.recent-history { min-height: 100%; padding: 24px clamp(16px, 3vw, 36px) 36px; box-sizing: border-box; }
.history-header { display: flex; align-items: center; justify-content: space-between; gap: 14px; margin-bottom: 18px; }
.history-title { display: flex; align-items: center; gap: 12px; color: var(--color-primary); }
.history-title h2 { margin: 0; color: var(--color-font); font-size: 20px; font-weight: 650; }
.history-title p { margin: 3px 0 0; color: var(--color-font-label); font-size: 12px; }
.history-actions { display: flex; align-items: center; gap: 8px; }
.history-button { min-height: 30px; display: inline-flex; align-items: center; justify-content: center; gap: 6px; padding: 0 10px; border: 1px solid var(--color-border); border-radius: var(--form-radius); color: var(--color-font); background: var(--color-main-background); font-size: 12px; }
.history-button:disabled { opacity: .5; cursor: default; }
.history-button.destructive { color: var(--color-error, #b34343); }
.clear-question { color: var(--color-font-label); font-size: 12px; }
.history-list { display: flex; flex-direction: column; }
.history-entry { padding-bottom: 6px; border-bottom: 1px solid var(--color-border); }
.history-meta { min-height: 26px; margin: -2px 0 4px 64px; display: flex; align-items: center; gap: 12px; color: var(--color-font-label); font-size: 11px; }
.history-meta time { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.resume-button { min-height: 25px; margin-left: auto; }
.history-state { padding: 48px 12px; color: var(--color-font-label); font-size: 13px; text-align: center; }
.history-state.error { color: var(--color-error, #b34343); }
.history-more { display: flex; justify-content: center; padding: 18px; }
</style>
