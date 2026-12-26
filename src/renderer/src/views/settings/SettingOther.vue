<script setup lang="ts">
import { onMounted, onUnmounted, ref } from 'vue'
import { storeToRefs } from 'pinia'
import { useApi } from '../../composables/useApi'
import { useSettingsStore } from '../../stores/settings'
import { useAppStatusStore } from '../../stores/appStatus'
import type {
  AccountProvider,
  AccountStatus,
  AuthActivationResult,
  AuthState,
  CacheKind,
  CacheStats,
  CdkQueryResult
} from '@common'
import AccountLoginDialog from '../../components/AccountLoginDialog.vue'
import BaseBtn from '../../components/BaseBtn.vue'
import BaseCheckbox from '../../components/BaseCheckbox.vue'
import SettingKunyinAccount from './SettingKunyinAccount.vue'

// 其他设置：平台账号登录管理 + 卡密激活
const api = useApi()
const settingsStore = useSettingsStore()
const appStatus = useAppStatusStore()
const { settings } = storeToRefs(settingsStore)
const isWindows = ref(false)
/** 免费模式截止时间：能解析则格式化为本地 YYYY-MM-DD HH:mm，否则原样显示 */
function formatFreeEnd(value: string): string {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}
onMounted(async () => {
  isWindows.value = (await api.app.getPlatform()) === 'win32'
})

// —— 平台账号 ——
const accounts = ref<AccountStatus[]>([])
const loginProvider = ref<AccountProvider | null>(null)
let accountUnsub: (() => void) | null = null

async function loadAccounts(): Promise<void> {
  accounts.value = await api.account.list()
}
async function logout(provider: AccountProvider): Promise<void> {
  await api.account.logout(provider)
  await loadAccounts()
}
function onLoginDone(): void {
  loginProvider.value = null
  void loadAccounts()
}

onMounted(() => {
  void loadAccounts()
  accountUnsub = api.account.onChange(() => void loadAccounts())
})
onUnmounted(() => accountUnsub?.())

// —— 卡密激活 ——
const authInput = ref('')
const authState = ref<AuthState>({ authst: '', isValid: false, message: '' })
const authAction = ref<'' | 'activate' | 'query' | 'clear' | 'account'>('')
const authError = ref('')
const authSuccess = ref('')
const cdkResult = ref<CdkQueryResult | null>(null)

function applyAccountCard(result: AuthActivationResult): void {
  authState.value = result.state
  if (result.ok) authInput.value = result.state.authst
  cdkResult.value = null
  authError.value = ''
  authSuccess.value = ''
}

onMounted(async () => {
  authState.value = await api.auth.get()
  authInput.value = authState.value.authst
})

async function validateAuth(): Promise<void> {
  const v = authInput.value.trim()
  if (!v || authAction.value) return
  authAction.value = 'activate'
  authError.value = ''
  authSuccess.value = ''
  cdkResult.value = null
  try {
    const result = await api.auth.validate(v)
    authState.value = result.state
    if (result.ok) authSuccess.value = result.message
    else authError.value = result.message
  } catch {
    authError.value = '激活失败，请稍后重试'
  } finally {
    authAction.value = ''
  }
}

async function queryAuth(): Promise<void> {
  if (!authState.value.authst || authAction.value) return
  authAction.value = 'query'
  authError.value = ''
  authSuccess.value = ''
  cdkResult.value = null
  try {
    cdkResult.value = await api.auth.query()
  } catch {
    authError.value = '查询失败，请稍后重试'
  } finally {
    authAction.value = ''
  }
}

async function clearAuth(): Promise<void> {
  if (authAction.value) return
  authAction.value = 'clear'
  authError.value = ''
  authSuccess.value = ''
  try {
    authState.value = await api.auth.clear()
    authInput.value = ''
    cdkResult.value = null
  } catch {
    authError.value = '清除失败，请稍后重试'
  } finally {
    authAction.value = ''
  }
}

// —— 缓存管理 ——
const cache = ref<CacheStats | null>(null)
/** 正在清理的类型（禁用按钮防连点，清理大缓存时耗时可感知） */
const clearing = ref<CacheKind | null>(null)

function fmtSize(bytes: number): string {
  if (bytes <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB']
  const i = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)))
  const v = bytes / 1024 ** i
  return `${i === 0 ? v : v.toFixed(2)} ${units[i]}`
}

onMounted(async () => {
  cache.value = await api.cache.stats().catch(() => null)
})

async function clearCache(kind: CacheKind): Promise<void> {
  if (clearing.value) return
  clearing.value = kind
  try {
    cache.value = await api.cache.clear(kind)
  } finally {
    clearing.value = null
  }
}
</script>

<template>
  <dt id="other">其他设置</dt>
  <dd v-if="isWindows">
    <h3 id="other_audio_output">音频输出</h3>
    <div>
      <BaseCheckbox
        id="setting_native_remote_audio"
        :model-value="settings.player.nativeRemoteAudioEnabled"
        label="试用 Rust 在线音频输出"
        @update:model-value="
          settingsStore.update({ player: { nativeRemoteAudioEnabled: $event === true } })
        "
      />
      <p class="p">
        从下一首歌生效。关闭播放音效后，支持区间读取的 MP3 和 FLAC 可使用 Rust 输出。其他情况使用兼容输出。
      </p>
    </div>
  </dd>
  <dd>
    <h3 id="other_account">平台账号</h3>
    <div>
      <div v-for="acc in accounts" :key="acc.provider" class="p account-row">
        <span class="acc-name">{{ acc.displayName }}</span>
        <span class="acc-status" :class="{ ok: acc.loggedIn }">
          {{ acc.loggedIn ? acc.nickname || '已登录' : '未登录' }}
        </span>
        <BaseBtn v-if="acc.loggedIn" min @click="logout(acc.provider)">退出</BaseBtn>
        <BaseBtn v-else min class="primary" @click="loginProvider = acc.provider">登录</BaseBtn>
      </div>
    </div>
  </dd>
  <SettingKunyinAccount
    :activating="!!authAction"
    @checked="applyAccountCard"
    @activating="authAction = $event ? 'account' : ''"
  />
  <dd>
    <h3 id="other_auth">卡密</h3>
    <div>
      <div v-if="appStatus.isFreeMode" class="free-mode" role="status">
        <span class="free-mode-badge">限时免费</span>
        <strong class="free-mode-title">{{ appStatus.freeMode.title || '节日限时免费活动' }}</strong>
        <span v-if="appStatus.freeMode.endAt" class="free-mode-time">
          截止 {{ formatFreeEnd(appStatus.freeMode.endAt) }}
        </span>
        <p v-if="appStatus.freeMode.description" class="free-mode-desc">
          {{ appStatus.freeMode.description }}
        </p>
      </div>
      <p class="p">
        当前状态：
        <span class="auth-status" :class="{ ok: authState.isValid || appStatus.isFreeMode }">
          {{ appStatus.isFreeMode ? '限时免费生效中' : authState.isValid ? '已激活' : authState.authst ? '未激活（已保存卡密，尚未通过服务器校验）' : '未激活' }}
        </span>
      </p>
      <p v-if="authState.authst && !authState.isValid" class="hint">
        卡密已保存在本机，但尚未通过服务器校验（校验成功前内建解析不会解锁完整曲库与音质）；也可以直接在「设置
        → 音源」里启用自定义音源并设为当前。
      </p>
      <div class="gap-top auth-form">
        <input
          v-model="authInput"
          class="text"
          type="password"
          aria-label="坤音卡密"
          autocomplete="off"
          placeholder="输入卡密以解锁 QQ / 酷狗及无损音质"
          spellcheck="false"
          @keyup.enter="validateAuth"
        />
        <BaseBtn
          min
          class="primary"
          :disabled="!!authAction || !authInput.trim()"
          @click="validateAuth"
        >
          {{ authAction === 'activate' ? '校验中…' : '激活' }}
        </BaseBtn>
        <BaseBtn v-if="authState.authst" min :disabled="!!authAction" @click="queryAuth">
          {{ authAction === 'query' ? '查询中…' : '查询已保存卡密' }}
        </BaseBtn>
        <BaseBtn v-if="authState.authst" min :disabled="!!authAction" @click="clearAuth"
          >清除</BaseBtn
        >
      </div>
      <div aria-live="polite">
        <p v-if="authError" class="auth-msg">{{ authError }}</p>
        <p v-else-if="authSuccess || authState.message" class="auth-msg" :class="{ ok: authSuccess }">
          {{ authSuccess || authState.message }}
        </p>
        <p v-if="cdkResult && !cdkResult.ok" class="auth-msg">{{ cdkResult.message }}</p>
        <div v-if="cdkResult?.ok" class="p gap-top">
          <div>卡密类型 {{ cdkResult.info.type || '—' }}</div>
          <div>卡密状态 {{ cdkResult.info.state || '—' }}</div>
          <div>激活时间 {{ cdkResult.info.activatedAt || '—' }}</div>
          <div>到期时间 {{ cdkResult.info.expiresAt || '—' }}</div>
          <div v-if="cdkResult.info.quota.limit">
            已用额度 {{ cdkResult.info.quota.used }} / {{ cdkResult.info.quota.limit }}
            <span v-if="cdkResult.info.quota.periodDays"
              >（每 {{ cdkResult.info.quota.periodDays }} 天）</span
            >
          </div>
          <div v-if="cdkResult.info.quota.resetAt">额度重置 {{ cdkResult.info.quota.resetAt }}</div>
          <div v-if="cdkResult.info.quota.exceeded" class="auth-msg">当前额度已用完</div>
        </div>
      </div>
    </div>
  </dd>

  <dd>
    <h3 id="other_cache" title="封面等图片由浏览器内核自动缓存，清理后会重新联网获取">
      资源缓存管理
    </h3>
    <div>
      <p class="p">软件已使用缓存大小：{{ cache ? fmtSize(cache.resourceBytes) : '统计中…' }}</p>
      <div class="p gap-top">
        <BaseBtn min :disabled="clearing === 'resource'" @click="clearCache('resource')">
          {{ clearing === 'resource' ? '清理中…' : '清理资源缓存' }}
        </BaseBtn>
      </div>
    </div>

    <h3 id="other_cache_other">其他缓存管理</h3>
    <div>
      <p class="p">歌曲 URL 数量：{{ cache ? cache.urlCount : '—' }}</p>
      <p class="p">歌词数量：{{ cache ? cache.lyricCount : '—' }}</p>
      <div class="p gap-top cache-btns">
        <BaseBtn min :disabled="clearing === 'url'" @click="clearCache('url')">
          {{ clearing === 'url' ? '清理中…' : '清理歌曲 URL 缓存' }}
        </BaseBtn>
        <BaseBtn min :disabled="clearing === 'lyric'" @click="clearCache('lyric')">
          {{ clearing === 'lyric' ? '清理中…' : '清理歌词缓存' }}
        </BaseBtn>
      </div>
    </div>
  </dd>

  <AccountLoginDialog
    v-if="loginProvider"
    :provider="loginProvider"
    @close="loginProvider = null"
    @done="onLoginDone"
  />
</template>

<style scoped>
.account-row {
  display: flex;
  align-items: center;
  gap: 12px;
}
.acc-name {
  width: 96px;
  font-size: 13px;
  color: var(--color-font);
}
.acc-status {
  flex: 1;
  font-size: 12px;
  color: var(--color-font-label);
}
.acc-status.ok {
  color: var(--color-primary-font);
}
.auth-status {
  font-size: 12px;
  font-weight: 600;
  color: var(--color-font-label);
}
.auth-status.ok {
  color: var(--color-primary-font);
}
.auth-form {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
.text {
  flex: 1 1 220px;
  min-width: 0;
  max-width: 320px;
  padding: 6px 10px;
  border-radius: var(--form-radius);
  font-size: 13px;
  color: var(--color-font);
  background-color: var(--color-primary-background);
}
.primary {
  color: #fff;
  background: var(--color-primary);
}
.auth-msg {
  padding: 8px 0 0;
  font-size: 12px;
  color: var(--color-font-label);
}
.auth-msg.ok {
  color: var(--color-primary-font);
}
.cache-btns {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
.free-mode {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 10px;
  margin-bottom: 10px;
  padding: 10px 12px;
  border-radius: var(--card-radius, 12px);
  border: 1px solid var(--glass-border);
  background: var(--color-primary-background);
}
.free-mode-badge {
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 600;
  color: #fff;
  background: var(--color-primary);
}
.free-mode-title {
  font-size: 13px;
  font-weight: 600;
  color: var(--color-font);
}
.free-mode-time {
  font-size: 12px;
  color: var(--color-font-label);
}
.free-mode-desc {
  flex-basis: 100%;
  margin: 0;
  font-size: 12px;
  line-height: 1.6;
  color: var(--color-font-label);
}
</style>
