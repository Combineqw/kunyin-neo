<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import AppIcon from './AppIcon.vue'
import BaseBtn from './BaseBtn.vue'
import BaseSelect from './BaseSelect.vue'
import {
  PLATFORMS,
  PLATFORM_NAMES,
  PLATFORM_SHORT_TAGS,
  type MusicItem,
  type MusicSource
} from '@common'
import { useLibraryStore } from '../stores/library'
import { usePlayerStore } from '../stores/player'

const props = defineProps<{
  playlistId: number
  playlistKind: 'local' | 'trial'
  item: MusicItem
}>()
const emit = defineEmits<{ close: [] }>()

const library = useLibraryStore()
const player = usePlayerStore()
const sourceOptions = computed(() =>
  PLATFORMS.filter((source) => source !== props.item.type).map((id) => ({
    id,
    label: PLATFORM_NAMES[id]
  }))
)
const source = ref<MusicSource>(sourceOptions.value[0]?.id ?? 'wy')
const candidate = ref<MusicItem | null>(null)
const loading = ref(false)
const saving = ref(false)
const message = ref('')
const error = ref('')
let requestId = 0

watch(source, () => {
  requestId++
  candidate.value = null
  message.value = ''
  error.value = ''
  loading.value = false
})

function formatDuration(ms: number): string {
  const seconds = Math.floor(Math.max(0, ms) / 1000)
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
}

async function searchCandidate(): Promise<void> {
  if (loading.value || saving.value) return
  const request = ++requestId
  loading.value = true
  candidate.value = null
  message.value = ''
  error.value = ''
  try {
    const match = await window.api.search.matchTrack(source.value, props.item)
    if (request !== requestId) return
    candidate.value = match
    if (!match) message.value = '没有找到足够匹配的版本，列表中的原曲会保留。'
  } catch {
    if (request === requestId) error.value = '搜索失败，请稍后重试。'
  } finally {
    if (request === requestId) loading.value = false
  }
}

async function replace(): Promise<void> {
  const match = candidate.value
  if (!match || saving.value) return
  saving.value = true
  message.value = ''
  error.value = ''
  try {
    const result = await library.replacePlaylistTrack(props.playlistId, props.item, match)
    if (result.status === 'duplicate') {
      message.value = '这首歌已在当前列表中，未重复插入。'
      return
    }
    if (result.status === 'missing') {
      message.value = '原曲已不在当前列表，请刷新列表后重试。'
      return
    }
    player.replaceQueuedPlaylistTrack(props.playlistId, props.item, match, props.playlistKind)
    message.value = '已在原位置替换歌曲。'
  } catch {
    error.value = '替换失败，列表内容未更改。'
  } finally {
    saving.value = false
  }
}

function onKey(event: KeyboardEvent): void {
  if (event.key === 'Escape' && !loading.value && !saving.value) emit('close')
}
onMounted(() => document.addEventListener('keydown', onKey))
onBeforeUnmount(() => {
  requestId++
  document.removeEventListener('keydown', onKey)
})
</script>

<template>
  <Teleport to="body">
    <div class="overlay" @click.self="!loading && !saving && emit('close')">
      <section class="card" role="dialog" aria-modal="true" aria-labelledby="replace-source-title">
        <header class="head">
          <div>
            <h2 id="replace-source-title">歌单歌曲换源</h2>
            <p class="origin ellipsis">{{ item.title }} · {{ item.artist }}</p>
          </div>
          <button
            class="close pressable"
            title="关闭"
            :disabled="loading || saving"
            @click="emit('close')"
          >
            <AppIcon name="close" :size="16" />
          </button>
        </header>

        <div class="body">
          <label for="replace-source-platform">匹配音源</label>
          <div class="search-row">
            <BaseSelect
              id="replace-source-platform"
              v-model="source"
              class="source-select"
              :list="sourceOptions"
              :disabled="loading || saving"
            />
            <BaseBtn min outline :disabled="loading || saving" @click="searchCandidate">
              {{ loading ? '搜索中…' : '查找匹配' }}
            </BaseBtn>
          </div>

          <article v-if="candidate" class="candidate">
            <div class="source-tag">{{ PLATFORM_SHORT_TAGS[candidate.type] }}</div>
            <div class="candidate-info">
              <strong class="ellipsis">{{ candidate.title }}</strong>
              <span class="ellipsis">{{ candidate.artist }}</span>
              <span class="ellipsis"
                >{{ candidate.album || '专辑未知' }} ·
                {{ formatDuration(candidate.duration) }}</span
              >
              <span class="qualities">
                可用音质
                {{
                  Object.values(candidate.qualities)
                    .map((quality) => quality.name || quality.id)
                    .join('、') || '未提供'
                }}
              </span>
            </div>
          </article>

          <p v-if="message" class="message" role="status">{{ message }}</p>
          <p v-if="error" class="error" role="alert">{{ error }}</p>
        </div>

        <footer class="foot">
          <BaseBtn min outline :disabled="loading || saving" @click="emit('close')">关闭</BaseBtn>
          <BaseBtn min :disabled="!candidate || loading || saving" @click="replace">
            {{ saving ? '替换中…' : '确认替换' }}
          </BaseBtn>
        </footer>
      </section>
    </div>
  </Teleport>
</template>

<style scoped>
.overlay {
  position: fixed;
  inset: 0;
  z-index: 210;
  display: grid;
  place-items: center;
  padding: 20px;
  background: rgba(0, 0, 0, 0.3);
}
.card {
  display: flex;
  flex-direction: column;
  width: min(520px, 100%);
  max-height: min(560px, 88vh);
  overflow: hidden;
  border: 1px solid var(--color-border);
  border-radius: var(--form-radius);
  background: var(--color-main-background);
  box-shadow: 0 16px 54px rgba(0, 0, 0, 0.2);
}
.head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  padding: 16px 18px 12px;
  border-bottom: 1px solid var(--color-border);
}
h2 {
  margin: 0;
  color: var(--color-font);
  font-size: 15px;
  font-weight: 600;
}
.origin {
  max-width: 430px;
  margin: 5px 0 0;
  color: var(--color-font-label);
  font-size: 12px;
}
.close {
  display: grid;
  width: 30px;
  height: 30px;
  flex: none;
  place-items: center;
  border-radius: 999px;
  color: var(--color-font-label);
}
.close:disabled {
  opacity: 0.45;
}
.body {
  min-height: 0;
  overflow: auto;
  padding: 16px 18px;
  color: var(--color-font);
  font-size: 12.5px;
}
.body > label {
  display: block;
  margin-bottom: 7px;
  color: var(--color-font-label);
}
.search-row {
  display: flex;
  align-items: center;
  gap: 8px;
}
.source-select {
  min-width: 170px;
  height: 32px;
}
.candidate {
  display: flex;
  gap: 12px;
  margin-top: 14px;
  padding: 13px;
  border: 1px solid var(--color-border);
  border-radius: var(--form-radius);
  background: color-mix(in srgb, var(--color-primary-background) 52%, transparent);
}
.source-tag {
  align-self: flex-start;
  padding: 3px 6px;
  border-radius: 5px;
  color: var(--color-primary-font);
  background: var(--color-primary-background);
  font-size: 10px;
}
.candidate-info {
  display: grid;
  min-width: 0;
  gap: 5px;
}
.candidate-info > span {
  color: var(--color-font-label);
}
.candidate-info strong {
  font-size: 13px;
}
.qualities {
  line-height: 1.6;
  overflow-wrap: anywhere;
}
.message,
.error {
  margin: 12px 0 0;
  line-height: 1.5;
}
.message {
  color: var(--color-font-label);
}
.error {
  color: var(--color-danger, #cf4a4a);
}
.foot {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  padding: 12px 18px;
  border-top: 1px solid var(--color-border);
}
</style>
