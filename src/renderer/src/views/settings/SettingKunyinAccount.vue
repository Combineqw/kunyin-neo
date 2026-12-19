<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue'
import type { AuthActivationResult, KunyinAccount } from '@common'
import { useApi } from '../../composables/useApi'
import BaseBtn from '../../components/BaseBtn.vue'

const props = defineProps<{ activating: boolean }>()
const emit = defineEmits<{ checked: [result: AuthActivationResult]; activating: [value: boolean] }>()
const api = useApi()

const account = ref<KunyinAccount | null>(null)
const busy = ref('')
const message = ref('')
const code = ref('')
const cardInput = ref('')
const migrationInput = ref('')
const qr = ref<{ id: string; image: string } | null>(null)
let timer: ReturnType<typeof setTimeout> | undefined
let disposed = false

async function run(action: string, task: () => Promise<void>): Promise<void> {
  if (busy.value) return
  busy.value = action
  message.value = ''
  code.value = ''
  try {
    await task()
  } catch (error) {
    const detail = error instanceof Error ? error.message : ''
    message.value =
      detail.replace(/^Error invoking remote method '[^']+': Error: /, '') || '操作失败，请稍后重试'
  } finally {
    busy.value = ''
  }
}

onMounted(() => {
  void run('get', async () => {
    account.value = await api.kunyin.get()
  })
})

function stopScan(): void {
  clearTimeout(timer)
  const current = qr.value
  qr.value = null
  if (current) void api.kunyin.cancelScan(current.id).catch(() => {})
}

function cancelScan(): void {
  stopScan()
  message.value = ''
}

onBeforeUnmount(() => {
  disposed = true
  stopScan()
})

function schedulePoll(id: string): void {
  timer = setTimeout(() => void poll(id), 2000)
}

async function poll(id: string): Promise<void> {
  try {
    const result = await api.kunyin.pollScan(id)
    if (qr.value?.id !== id) return
    if (result.status === 'wait_scan' || result.status === 'scanned') {
      message.value = result.status === 'wait_scan' ? '请用手机 QQ 扫码' : '请在手机 QQ 上确认'
      schedulePoll(id)
      return
    }
    stopScan()
    if ('account' in result) {
      account.value = result.account
      message.value = '扫码登录成功'
    } else if ('message' in result) {
      message.value = result.message
    }
  } catch {
    if (qr.value?.id !== id) return
    stopScan()
    message.value = '扫码状态读取失败，请重新获取二维码'
  }
}

function startScan(): void {
  stopScan()
  void run('scan', async () => {
    const result = await api.kunyin.startScan()
    if (disposed) {
      await api.kunyin.cancelScan(result.id)
      return
    }
    qr.value = result
    message.value = '请用手机 QQ 扫码'
    schedulePoll(result.id)
  })
}

function refresh(): void {
  void run('refresh', async () => {
    account.value = await api.kunyin.refresh()
  })
}

function logout(): void {
  void run('logout', async () => {
    await api.kunyin.logout()
    account.value = null
    cardInput.value = ''
    migrationInput.value = ''
  })
}

function useKey(key: string): void {
  if (busy.value || props.activating) return
  emit('activating', true)
  void run('use', async () => {
    try {
      const result = await api.kunyin.useKey(key)
      emit('checked', result)
      message.value = result.ok ? '已启用所选卡密' : result.message
    } finally {
      emit('activating', false)
    }
  })
}

function manage(action: 'bind' | 'migrate' | 'groupCode', key: string): void {
  if (!key.trim()) return
  void run(action, async () => {
    const result = await api.kunyin.manageKey(action, key)
    message.value = result.message
    code.value = result.code || result.newKey || ''
    if (action === 'groupCode') return
    if (action === 'bind') cardInput.value = ''
    if (action === 'migrate') migrationInput.value = ''
    const updated = await api.kunyin.refresh().catch(() => null)
    if (updated) account.value = updated
    else message.value += '。请刷新卡密列表。'
  })
}

const keyTypes: Record<string, string> = {
  week: '周卡',
  month: '月卡',
  year: '年卡',
  permanent: '永久卡'
}
</script>

<template>
  <dd>
    <h3 id="other_kunyin_account">坤音账号</h3>
    <div>
      <div v-if="!account" class="actions">
        <BaseBtn min type="button" :disabled="!!busy" @click="startScan">
          {{ busy === 'scan' ? '正在获取二维码' : qr ? '重新获取二维码' : 'QQ 扫码登录' }}
        </BaseBtn>
        <BaseBtn v-if="qr" min type="button" @click="cancelScan">取消扫码</BaseBtn>
      </div>
      <img v-if="qr" class="qr" :src="qr.image" width="168" height="168" alt="QQ 登录二维码" />
      <template v-if="account">
        <div class="actions">
          <strong>{{ account.nickname }}</strong>
          <BaseBtn min type="button" :disabled="!!busy" @click="refresh">刷新卡密</BaseBtn>
          <BaseBtn min type="button" :disabled="!!busy" @click="logout">退出坤音账号</BaseBtn>
        </div>
        <p v-if="!account.keys.length" class="p">暂无已绑定卡密</p>
        <ul v-else class="keys">
          <li v-for="card in account.keys" :key="card.key" class="card-row">
            <div class="card-label">
              <strong
                >{{ keyTypes[card.type] || card.type || '卡密' }} · 尾号
                {{ card.key.slice(-4) }}</strong
              >
              <span>{{ card.expiresAt || (card.isActive ? '已激活' : '未激活') }}</span>
            </div>
            <BaseBtn
              min
              type="button"
              :disabled="!!busy || props.activating"
              @click="useKey(card.key)"
              >使用</BaseBtn
            >
            <BaseBtn min type="button" :disabled="!!busy" @click="manage('groupCode', card.key)"
              >进群验证码</BaseBtn
            >
          </li>
        </ul>
        <form class="actions" @submit.prevent="manage('bind', cardInput)">
          <input
            v-model="cardInput"
            type="password"
            autocomplete="off"
            maxlength="512"
            placeholder="输入卡密"
            aria-label="绑定卡密"
          />
          <BaseBtn min type="submit" :disabled="!!busy || !cardInput.trim()">绑定</BaseBtn>
        </form>
        <form class="actions" @submit.prevent="manage('migrate', migrationInput)">
          <input
            v-model="migrationInput"
            type="password"
            autocomplete="off"
            maxlength="512"
            placeholder="输入旧卡密"
            aria-label="旧卡密"
          />
          <BaseBtn min type="submit" :disabled="!!busy || !migrationInput.trim()">换卡</BaseBtn>
        </form>
      </template>
      <div class="feedback" role="status">
        {{ message }}
        <p v-if="code" class="code">{{ code }}</p>
      </div>
    </div>
  </dd>
</template>

<style scoped>
.actions,
.card-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
.actions + .actions {
  margin-top: 8px;
}
.keys {
  margin: 12px 0;
  padding: 0;
  list-style: none;
}
.card-row {
  padding: 10px 0;
  border-top: 1px solid var(--color-border);
}
.card-label {
  display: grid;
  flex: 1;
  gap: 3px;
  min-width: 130px;
  overflow-wrap: anywhere;
}
.card-label span,
.feedback {
  color: var(--color-font-label);
  font-size: 12.5px;
}
.feedback:not(:empty) {
  margin-top: 8px;
}
.code {
  color: var(--color-font);
  user-select: text;
  overflow-wrap: anywhere;
}
.qr {
  display: block;
  margin-top: 12px;
  border-radius: var(--form-radius);
  background: white;
}
input {
  min-width: 0;
  flex: 0 1 220px;
  padding: 6px 10px;
  border: 1px solid var(--color-border);
  border-radius: var(--form-radius);
  color: var(--color-font);
  background: var(--color-primary-background);
}
</style>
