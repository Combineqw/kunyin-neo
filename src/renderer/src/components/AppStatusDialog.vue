<script setup lang="ts">
/**
 * 应用公告 / 停用提示弹窗（对齐上游 v1.1.3+ AppStatusDialog）。
 * 公告：可关闭、可记住已读（按 noticeId）、带按钮时可打开 http/https 链接；
 * 停用：不可关闭，遮罩拦截全部操作。
 */
import { computed, nextTick, ref, watch } from 'vue'
import { useAppStatusStore } from '../stores/appStatus'
import { usePlayerStore } from '../stores/player'
import { renderNoticeMarkdown } from '../utils/noticeMarkdown'
import BaseBtn from './BaseBtn.vue'

const appStatus = useAppStatusStore()
const player = usePlayerStore()
const card = ref<HTMLElement | null>(null)

const isBanned = computed(() => appStatus.isBanned)
const notice = computed(() => appStatus.status.notice)
const visible = computed(() => isBanned.value || (appStatus.dialogOpen && notice.value !== null))
const html = computed(() =>
  renderNoticeMarkdown(
    isBanned.value
      ? appStatus.status.banMessage || '因不可抗力，应用当前已停用。'
      : (notice.value?.content ?? '')
  )
)
const hasSafeActionUri = computed(() => /^https?:\/\//i.test((notice.value?.uri ?? '').trim()))
const actionText = computed(() => {
  if (!notice.value) return '确定'
  if (hasSafeActionUri.value) return notice.value.buttonText || '查看详情'
  return notice.value.buttonText || '确定'
})

function onBackdrop(): void {
  if (!isBanned.value) appStatus.dismiss()
}

function onKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape' && !isBanned.value) {
    event.stopPropagation()
    appStatus.dismiss()
  }
}

function onBodyClick(event: MouseEvent): void {
  const target = event.target as HTMLElement | null
  const anchor = target?.closest?.('a[data-ext]')
  if (!anchor) return
  event.preventDefault()
  appStatus.openExternal(anchor.getAttribute('href') ?? '')
}

function onPrimary(): void {
  if (hasSafeActionUri.value && notice.value) appStatus.openExternal(notice.value.uri)
  appStatus.dismiss()
}

watch(
  isBanned,
  (banned) => {
    if (banned && player.playing) void player.toggle()
  },
  { immediate: true }
)

watch(visible, async (show) => {
  if (show) {
    await nextTick()
    card.value?.focus()
  }
})
</script>

<template>
  <Teleport to="body">
    <div
      v-if="visible"
      class="status-overlay"
      :class="{ ban: isBanned }"
      @click.self="onBackdrop"
    >
      <section
        ref="card"
        class="status-card"
        :class="{ ban: isBanned }"
        role="dialog"
        aria-modal="true"
        aria-labelledby="app-status-title"
        tabindex="-1"
        @keydown="onKeydown"
      >
        <header class="status-head">
          <h3 id="app-status-title" class="status-title">
            {{ isBanned ? '应用已停用' : '公告' }}
          </h3>
          <BaseBtn v-if="!isBanned" min @click="appStatus.dismiss()">关闭</BaseBtn>
        </header>
        <!-- eslint-disable-next-line vue/no-v-html -- renderNoticeMarkdown 先整体转义 HTML，再仅还原白名单标记 -->
        <div class="status-body" @click="onBodyClick" v-html="html" />
        <footer v-if="!isBanned" class="status-foot">
          <BaseBtn min class="primary" @click="onPrimary">{{ actionText }}</BaseBtn>
        </footer>
        <p v-else class="status-foot note">应用当前处于停用状态，暂时无法继续使用。</p>
      </section>
    </div>
  </Teleport>
</template>

<style scoped>
.status-overlay {
  position: fixed;
  inset: 0;
  z-index: 2400;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
  background: rgba(0, 0, 0, 0.42);
}
.status-overlay.ban {
  background: rgba(0, 0, 0, 0.6);
}
.status-card {
  width: 420px;
  max-width: 92vw;
  max-height: 78vh;
  display: flex;
  flex-direction: column;
  padding: 18px 20px 16px;
  border-radius: 16px;
  border: 1px solid var(--glass-border);
  background: var(--color-content-background);
  box-shadow: var(--shadow-floating);
  outline: none;
}
.status-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 10px;
}
.status-title {
  margin: 0;
  font-size: 16px;
  font-weight: 600;
  color: var(--color-font);
}
.status-body {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  font-size: 13px;
  line-height: 1.7;
  color: var(--color-font);
  word-break: break-word;
}
.status-body :deep(p) {
  margin: 0 0 8px;
}
.status-body :deep(h4) {
  margin: 10px 0 6px;
  font-size: 14px;
  font-weight: 600;
}
.status-body :deep(ul),
.status-body :deep(ol) {
  margin: 0 0 8px;
  padding-left: 20px;
}
.status-body :deep(a) {
  color: var(--color-primary);
  text-decoration: underline;
  cursor: pointer;
}
.status-body :deep(code) {
  padding: 1px 5px;
  border-radius: 5px;
  background: var(--color-primary-background);
  font-size: 12px;
}
.status-foot {
  display: flex;
  justify-content: flex-end;
  margin-top: 14px;
}
.status-foot.note {
  margin: 12px 0 0;
  font-size: 12px;
  color: var(--color-font-label);
}
.primary {
  color: #fff;
  background: var(--color-primary);
}
</style>
