<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref } from 'vue'
import type { CustomMusicSource, CustomSourceState } from '@common'
import BaseBtn from '../../components/BaseBtn.vue'
import { useApi } from '../../composables/useApi'
import CustomSourceAudition from './components/CustomSourceAudition.vue'

const api = useApi()
const state = ref<CustomSourceState | null>(null)
const loading = ref(true)
const busy = ref<string | null>(null)
const error = ref('')
const notice = ref('')
const httpName = ref('')
const httpEndpoint = ref('')
const importAddress = ref('')
const addMethod = ref<'link' | 'file' | 'http'>('link')
const addMethods = [
  { id: 'link', label: 'HTTPS 链接' },
  { id: 'file', label: '本地文件' },
  { id: 'http', label: 'HTTP 服务' }
] as const
const pendingRemoval = ref<string | null>(null)
const httpNameInput = ref<HTMLInputElement>()
const importAddressInput = ref<HTMLInputElement>()
const listHeading = ref<HTMLHeadingElement>()
const errorMessage = ref<HTMLElement>()
let unsubscribe: (() => void) | null = null
let disposed = false

const unavailable = computed(() => loading.value || busy.value !== null)
const activeSource = computed(() =>
  state.value?.items.find((source) => source.id === state.value?.activeId)
)

const platformNames: Record<string, string> = {
  wy: '网易云',
  qq: 'QQ 音乐',
  tx: 'QQ 音乐',
  qqc: 'QQ 云',
  kg: '酷狗',
  kw: '酷我',
  joox: 'JOOX',
  mg: '咪咕'
}

function platforms(source: CustomMusicSource): string {
  return (
    source.sources.map((platform) => platformNames[platform] ?? platform).join('、') || '未声明'
  )
}

function applyState(next: CustomSourceState): void {
  if (disposed || (state.value && next.revision < state.value.revision)) return
  state.value = next
  if (pendingRemoval.value && !next.items.some((source) => source.id === pendingRemoval.value)) {
    pendingRemoval.value = null
  }
}

function describeError(cause: unknown): string {
  const message = cause instanceof Error ? cause.message : '操作失败，请稍后重试。'
  // 服务地址可能含查询凭据，列表和错误提示都不回显完整地址。
  return message
    .replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '')
    .replace(/https?:\/\/\S+/gi, '[已隐藏的地址]')
    .slice(0, 240)
}

async function loadSources(): Promise<void> {
  if (busy.value) return
  loading.value = true
  error.value = ''
  try {
    applyState(await api.customSources.list())
  } catch (cause) {
    error.value = describeError(cause)
    await nextTick()
    errorMessage.value?.focus()
  } finally {
    loading.value = false
  }
}

async function perform(
  action: string,
  task: () => Promise<CustomSourceState | null>,
  success: string
): Promise<boolean> {
  if (unavailable.value) return false
  busy.value = action
  error.value = ''
  notice.value = ''
  try {
    const result = await task()
    if (!result) return false
    applyState(result)
    notice.value = success
    return true
  } catch (cause) {
    error.value = describeError(cause)
    await nextTick()
    errorMessage.value?.focus()
    return false
  } finally {
    busy.value = null
  }
}

async function addHttp(): Promise<void> {
  const name = httpName.value.trim()
  const endpoint = httpEndpoint.value.trim()
  if (!name || !endpoint) return
  if (
    await perform(
      'http',
      () => api.customSources.addHttp(name, endpoint),
      '已添加 HTTP 音源，默认停用。请在下方启用并设为当前音源。'
    )
  ) {
    httpName.value = ''
    httpEndpoint.value = ''
    await nextTick()
    httpNameInput.value?.focus()
  }
}

async function importFile(): Promise<void> {
  if (
    await perform(
      'file',
      () => api.customSources.pickImport(),
      '已导入音源，默认停用。请在下方启用并设为当前音源。'
    )
  ) {
    await nextTick()
    listHeading.value?.focus()
  }
}

async function importUrl(): Promise<void> {
  const address = importAddress.value.trim()
  if (!address) return
  if (
    await perform(
      'url',
      () => api.customSources.importUrl(address),
      '已从 HTTPS 地址导入音源，默认停用。'
    )
  ) {
    importAddress.value = ''
    await nextTick()
    importAddressInput.value?.focus()
  }
}

async function focusLinkImport(): Promise<void> {
  if (httpEndpoint.value.trim()) importAddress.value = httpEndpoint.value.trim()
  addMethod.value = 'link'
  await nextTick()
  importAddressInput.value?.focus()
}

async function setActive(id: string | null): Promise<void> {
  const name = state.value?.items.find((source) => source.id === id)?.name
  if (
    await perform(
      'active',
      () => api.customSources.setActive(id),
      id ? `已切换到「${name ?? '自定义音源'}」。` : '已恢复内建音源。'
    )
  ) {
    await nextTick()
    listHeading.value?.focus()
  }
}

async function setEnabled(source: CustomMusicSource): Promise<void> {
  const enabled = !source.enabled
  const wasActive = state.value?.activeId === source.id
  if (
    await perform(
      `enabled:${source.id}`,
      () => api.customSources.setEnabled(source.id, enabled),
      enabled
        ? `已启用「${source.name}」，设为当前后生效。`
        : `已停用「${source.name}」。${wasActive ? '已恢复内建音源。' : ''}`
    )
  ) {
    await nextTick()
    document.getElementById(`source-toggle-${source.id}`)?.focus()
  }
}

async function confirmRemoval(id: string): Promise<void> {
  pendingRemoval.value = id
  await nextTick()
  document.getElementById(`source-remove-confirm-${id}`)?.focus()
}

async function cancelRemoval(id: string): Promise<void> {
  pendingRemoval.value = null
  await nextTick()
  document.getElementById(`source-remove-${id}`)?.focus()
}

async function remove(source: CustomMusicSource): Promise<void> {
  if (
    await perform(
      `remove:${source.id}`,
      () => api.customSources.remove(source.id),
      `已移除「${source.name}」。`
    )
  ) {
    pendingRemoval.value = null
    await nextTick()
    listHeading.value?.focus()
  }
}

onMounted(() => {
  try {
    unsubscribe = api.customSources.onChange(applyState)
  } catch (cause) {
    error.value = describeError(cause)
  }
  void loadSources()
})
onUnmounted(() => {
  disposed = true
  unsubscribe?.()
})
</script>

<template>
  <dt id="sources">自定义音源</dt>
  <dd class="sources-section" :aria-busy="unavailable">
    <div class="current-source">
      <div>
        <h3>当前播放音源</h3>
        <p class="source-name">
          {{ loading ? '正在读取…' : state ? (activeSource?.name ?? '内建音源') : '暂不可用' }}
        </p>
      </div>
      <BaseBtn v-if="state?.activeId" min outline :disabled="unavailable" @click="setActive(null)">
        恢复内建音源
      </BaseBtn>
    </div>
    <p class="hint current-help">切换后，下一次播放或下载时使用新音源。</p>
    <p class="status" role="status" aria-live="polite" aria-atomic="true">{{ notice }}</p>
    <p
      v-if="error"
      ref="errorMessage"
      class="error"
      role="alert"
      aria-live="assertive"
      aria-atomic="true"
      tabindex="-1"
    >
      {{ error }}
    </p>
    <BaseBtn v-if="error && !state" min :disabled="unavailable" @click="loadSources"
      >重新读取</BaseBtn
    >
    <CustomSourceAudition
      v-if="state && activeSource"
      :key="activeSource.id"
      :source="activeSource"
      :revision="state.revision"
    />
  </dd>

  <dd class="sources-section">
    <h3 id="source-add-heading">添加音源</h3>
    <div class="source-methods" role="group" aria-labelledby="source-add-heading">
      <button
        v-for="method in addMethods"
        :key="method.id"
        type="button"
        :aria-pressed="addMethod === method.id"
        :disabled="unavailable"
        @click="addMethod = method.id"
      >
        {{ method.label }}
      </button>
    </div>
    <form
      v-if="addMethod === 'http'"
      class="source-form"
      aria-describedby="http-source-help"
      @submit.prevent="addHttp"
    >
      <p id="http-source-help" class="hint">
        填写接收 POST JSON 的解析接口。LX 脚本请使用
        <button
          type="button"
          class="inline-action"
          :disabled="unavailable"
          @click="focusLinkImport"
        >
          HTTPS 链接导入</button
        >。
      </p>
      <div class="field">
        <label for="source-http-name">音源名称</label>
        <input
          id="source-http-name"
          ref="httpNameInput"
          v-model="httpName"
          class="source-input"
          type="text"
          maxlength="80"
          required
          :disabled="unavailable"
          autocomplete="off"
          placeholder="为这个服务命名"
        />
      </div>
      <div class="field">
        <label for="source-http-endpoint">HTTPS 接口地址</label>
        <input
          id="source-http-endpoint"
          v-model="httpEndpoint"
          class="source-input"
          type="url"
          required
          :disabled="unavailable"
          autocomplete="off"
          spellcheck="false"
          placeholder="https://example.com/resolve"
        />
      </div>
      <BaseBtn
        min
        type="submit"
        :disabled="unavailable || !httpName.trim() || !httpEndpoint.trim()"
      >
        {{ busy === 'http' ? '正在添加…' : '添加 HTTP 音源' }}
      </BaseBtn>
    </form>
    <div v-else-if="addMethod === 'file'" class="source-form">
      <p class="hint">选择你信任的 LX 脚本（.js）或音源配置（.json）。</p>
      <BaseBtn min :disabled="unavailable" @click="importFile">
        {{ busy === 'file' ? '正在导入…' : '选择音源文件' }}
      </BaseBtn>
    </div>
    <form v-else class="source-form" aria-describedby="source-url-help" @submit.prevent="importUrl">
      <p id="source-url-help" class="hint">
        填写 LX 脚本或 JSON 配置的 HTTPS 下载直链，链接可以没有文件后缀。
      </p>
      <div class="field">
        <label for="source-import-url">HTTPS 文件地址</label>
        <input
          id="source-import-url"
          ref="importAddressInput"
          v-model="importAddress"
          class="source-input"
          type="url"
          required
          :disabled="unavailable"
          autocomplete="off"
          spellcheck="false"
          placeholder="https://example.com/source.js"
        />
      </div>
      <BaseBtn min type="submit" :disabled="unavailable || !importAddress.trim()">
        {{ busy === 'url' ? '正在导入…' : '从 HTTPS 地址导入' }}
      </BaseBtn>
    </form>
  </dd>

  <dd class="sources-section" :aria-busy="unavailable">
    <h3 id="source-list-heading" ref="listHeading" tabindex="-1">已添加的音源</h3>
    <p v-if="loading" class="hint" role="status">正在读取音源列表…</p>
    <p v-else-if="!state" class="hint">音源列表暂时不可用，请重新读取。</p>
    <p v-else-if="!state.items.length" class="hint">还没有添加音源。</p>
    <ul v-else class="source-list" aria-labelledby="source-list-heading">
      <li v-for="source in state.items" :key="source.id" class="source-row">
        <div class="source-heading">
          <strong>{{ source.name }}</strong>
          <span v-if="state.activeId === source.id" class="active-label">正在使用</span>
          <span v-else class="hint">{{ source.enabled ? '已启用' : '已停用' }}</span>
        </div>
        <p class="hint">
          {{
            [source.kind === 'lx' ? 'LX 脚本' : 'HTTP 服务', source.version, platforms(source)]
              .filter(Boolean)
              .join(' · ')
          }}
        </p>
        <div class="source-actions gap-top">
          <BaseBtn
            min
            :disabled="unavailable || !source.enabled || state.activeId === source.id"
            :aria-label="`将${source.name}设为当前音源`"
            @click="setActive(source.id)"
            >设为当前</BaseBtn
          >
          <BaseBtn
            :id="`source-toggle-${source.id}`"
            min
            :disabled="unavailable"
            :aria-label="`${source.enabled ? '停用' : '启用'}${source.name}`"
            @click="setEnabled(source)"
            >{{ source.enabled ? '停用' : '启用' }}</BaseBtn
          >
          <BaseBtn
            :id="`source-remove-${source.id}`"
            min
            outline
            :disabled="unavailable || pendingRemoval === source.id"
            :aria-label="`移除${source.name}`"
            @click="confirmRemoval(source.id)"
            >移除</BaseBtn
          >
        </div>
        <div
          v-if="pendingRemoval === source.id"
          class="remove-confirm"
          role="group"
          :aria-label="`确认移除${source.name}`"
          @keydown.esc.prevent="cancelRemoval(source.id)"
        >
          <p class="p">
            确定移除「{{ source.name }}」？{{
              state.activeId === source.id ? '移除后将恢复内建音源。' : '以后可重新导入。'
            }}
          </p>
          <div class="source-actions">
            <BaseBtn
              :id="`source-remove-confirm-${source.id}`"
              min
              :disabled="unavailable"
              @click="remove(source)"
              >{{ busy === `remove:${source.id}` ? '正在移除…' : '确认移除' }}</BaseBtn
            >
            <BaseBtn min outline :disabled="unavailable" @click="cancelRemoval(source.id)"
              >取消</BaseBtn
            >
          </div>
        </div>
      </li>
    </ul>
  </dd>
</template>

<style scoped>
.current-source {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px 16px;
}
.source-name {
  font-size: 16px;
  font-weight: 650;
  overflow-wrap: anywhere;
}
.current-help {
  margin-top: 6px;
}
.source-methods {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-bottom: 14px;
}
.source-methods button {
  padding: 7px 11px;
  border-radius: 8px;
  color: var(--color-font);
  font-size: 12px;
  cursor: pointer;
}
.source-methods button[aria-pressed='true'],
.source-methods button:not(:disabled):hover {
  background: var(--color-primary-background);
  color: var(--color-primary-font);
}
.source-methods button:disabled {
  cursor: default;
  opacity: 0.65;
}
.inline-action {
  color: var(--color-primary-font);
  text-decoration: underline;
  text-underline-offset: 2px;
  cursor: pointer;
}
.hint {
  color: var(--color-font-label);
  font-size: 12px;
  line-height: 1.65;
  overflow-wrap: anywhere;
}
.source-form {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 12px;
}
.field {
  display: flex;
  flex-direction: column;
  gap: 6px;
  width: 100%;
}
.field label {
  font-size: 12px;
  color: var(--color-font);
}
.source-input {
  box-sizing: border-box;
  width: 100%;
  min-width: 0;
  height: 36px;
  padding: 0 12px;
  border: 1px solid var(--color-border);
  border-radius: var(--form-radius);
  color: var(--color-font);
  background: var(--color-main-background);
  font-size: 13px;
}
.source-input:disabled {
  opacity: 0.55;
}
.source-input:focus-visible,
.sources-section :deep(button:focus-visible),
#source-list-heading:focus-visible {
  outline: 2px solid var(--color-primary);
  outline-offset: 3px;
}
.status,
.error {
  margin-top: 10px;
  font-size: 12px;
  line-height: 1.6;
  overflow-wrap: anywhere;
}
.status:empty {
  margin-top: 0;
}
.status,
.active-label {
  color: var(--color-primary-font);
}
.error {
  color: var(--color-font);
}
.source-list {
  list-style: none;
  padding: 0;
  margin: 0;
}
.source-row + .source-row {
  margin-top: 18px;
  padding-top: 18px;
  border-top: 1px solid var(--color-border);
}
.source-heading {
  display: flex;
  align-items: baseline;
  flex-wrap: wrap;
  gap: 10px;
  margin-bottom: 4px;
  overflow-wrap: anywhere;
}
.source-heading strong {
  font-size: 13px;
  font-weight: 650;
}
.active-label {
  font-size: 12px;
}
.source-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
.remove-confirm {
  margin-top: 12px;
  padding-top: 10px;
  border-top: 1px solid var(--color-border);
}
</style>
