<script setup lang="ts">
import { computed, onUnmounted, ref, watch } from 'vue'
import {
  QUALITY_IDS,
  QUALITY_NAMES,
  blockedQualityIds,
  type CustomMusicSource,
  type CustomSourceSelection,
  type MusicItem,
  type MusicSource
} from '@common'
import BaseBtn from '../../../components/BaseBtn.vue'
import BaseSelect from '../../../components/BaseSelect.vue'
import { useApi } from '../../../composables/useApi'
import { usePlayerStore } from '../../../stores/player'
import { useSettingsStore } from '../../../stores/settings'

const props = defineProps<{ source: CustomMusicSource; revision: number }>()
const api = useApi()
const player = usePlayerStore()
const settings = useSettingsStore()
const platformNames: Partial<Record<MusicSource, string>> = {
  wy: '网易云',
  qq: 'QQ 音乐',
  qqc: 'QQ 云',
  kg: '酷狗',
  kw: '酷我',
  joox: 'JOOX'
}
const platforms = computed(() =>
  props.source.sources.flatMap((id) => {
    const label = platformNames[id as MusicSource]
    return label ? [{ id, label }] : []
  })
)
const platform = ref('')
const query = ref('')
const tracks = ref<MusicItem[]>([])
const selected = ref('')
const quality = ref('')
const busy = ref<'search' | 'validate' | null>(null)
const outcome = ref('')
const verified = ref(false)
const auditioning = ref(false)
let generation = 0

const item = computed(() =>
  selected.value === '' ? undefined : tracks.value[Number(selected.value)]
)
const trackOptions = computed(() =>
  tracks.value.map((track, index) => ({
    id: String(index),
    label: `${track.title} · ${track.artist}`
  }))
)
const qualityOptions = computed(() => {
  const track = item.value
  if (!track) return []
  const allowed = QUALITY_IDS.filter((id) => !blockedQualityIds(settings.settings).includes(id))
  const available = allowed.filter((id) => track.qualities[id])
  return (available.length ? available : allowed).map((id) => ({ id, label: QUALITY_NAMES[id] }))
})
const playbackStatus = computed(() => {
  if (!auditioning.value) return ''
  if (player.error) return `试听失败：${player.error}`
  if (player.playing) return '正在试听'
  if (player.loading) return '正在取流并准备播放…'
  return '试听已暂停'
})

function resetValidation(): void {
  ++generation
  busy.value = null
  verified.value = false
  auditioning.value = false
  outcome.value = ''
}

watch(
  platforms,
  (options) => {
    if (!options.some(({ id }) => id === platform.value)) platform.value = options[0]?.id ?? ''
  },
  { immediate: true }
)
watch(
  [platform, query],
  () => {
    resetValidation()
    tracks.value = []
    selected.value = ''
  },
  { flush: 'sync' }
)
watch(
  qualityOptions,
  (options) => {
    if (!options.some(({ id }) => id === quality.value)) quality.value = options[0]?.id ?? ''
  },
  { flush: 'sync' }
)
watch([selected, quality, () => props.revision], resetValidation, { flush: 'sync' })
watch(
  () => player.current,
  (current) => {
    if (current?.id !== item.value?.id || current?.type !== item.value?.type)
      auditioning.value = false
  }
)
onUnmounted(() => ++generation)

function safeError(cause: unknown): string {
  return (cause instanceof Error ? cause.message : '请稍后重试')
    .replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '')
    .replace(/https?:\/\/\S+/gi, '[已隐藏的地址]')
    .slice(0, 240)
}

async function search(): Promise<void> {
  const keyword = query.value.trim()
  if (!keyword || !platform.value || busy.value) return
  tracks.value = []
  selected.value = ''
  resetValidation()
  const request = generation
  busy.value = 'search'
  try {
    const source = platform.value as MusicSource
    const result = await api.search.songs(source, keyword, 0, 20)
    if (request !== generation) return
    tracks.value = result.result.filter((track) => track.type === source)
    if (!tracks.value.length) outcome.value = '没有找到歌曲，请换个关键词'
  } catch (cause) {
    if (request === generation) outcome.value = `搜索失败：${safeError(cause)}`
  } finally {
    if (request === generation) busy.value = null
  }
}

function selection(): CustomSourceSelection {
  return { id: props.source.id, revision: props.revision }
}

async function validate(): Promise<void> {
  const track = item.value
  if (!track || !quality.value || busy.value) return
  resetValidation()
  const request = generation
  busy.value = 'validate'
  try {
    const result = await api.customSources.validate(track, quality.value, selection())
    if (request !== generation) return
    verified.value = result.status === 'resolved'
    outcome.value = result.status === 'resolved' ? '解析通过，可以试听' : result.reason
  } catch (cause) {
    if (request === generation) outcome.value = `验证失败：${safeError(cause)}`
  } finally {
    if (request === generation) busy.value = null
  }
}

function audition(): void {
  const track = item.value
  if (!track || !verified.value || !quality.value || busy.value) return
  auditioning.value = true
  player.playItem(track, [track], {
    source: { kind: 'single' },
    audition: { quality: quality.value, selection: selection() }
  })
}
</script>

<template>
  <section class="audition" aria-labelledby="source-audition-heading">
    <h3 id="source-audition-heading">验证与试听</h3>
    <form class="fields" @submit.prevent="search">
      <label for="source-audition-platform">平台</label>
      <BaseSelect id="source-audition-platform" v-model="platform" :list="platforms" />
      <label for="source-audition-query">歌曲关键词</label>
      <input
        id="source-audition-query"
        v-model="query"
        type="text"
        maxlength="120"
        placeholder="歌名或歌手"
      />
      <BaseBtn min type="submit" :disabled="!query.trim() || !platform || !!busy">
        {{ busy === 'search' ? '搜索中…' : '搜索歌曲' }}
      </BaseBtn>
    </form>
    <div v-if="tracks.length" class="fields">
      <label for="source-audition-track">歌曲</label>
      <BaseSelect id="source-audition-track" v-model="selected" :list="trackOptions" />
      <template v-if="item">
        <label for="source-audition-quality">音质</label>
        <BaseSelect id="source-audition-quality" v-model="quality" :list="qualityOptions" />
        <div class="actions">
          <BaseBtn min :disabled="!quality || !!busy" @click="validate">
            {{ busy === 'validate' ? '解析中…' : '验证解析' }}
          </BaseBtn>
          <BaseBtn min outline :disabled="!verified || !!busy" @click="audition">试听</BaseBtn>
        </div>
      </template>
    </div>
    <p v-if="outcome || playbackStatus" class="result" role="status">
      {{ playbackStatus || outcome }}
    </p>
  </section>
</template>

<style scoped>
.audition {
  margin-top: 15px;
  padding-top: 12px;
  border-top: 1px solid var(--color-border);
}
.fields {
  display: grid;
  grid-template-columns: minmax(62px, auto) minmax(0, 300px);
  align-items: center;
  gap: 8px 12px;
  margin-bottom: 8px;
  font-size: 12px;
}
.fields > button,
.actions {
  grid-column: 2;
  justify-self: start;
}
.actions {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
}
.result {
  font-size: 12px;
  color: var(--color-font-label);
  overflow-wrap: anywhere;
}
</style>
