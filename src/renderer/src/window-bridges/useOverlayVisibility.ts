import { onUnmounted, ref, type Ref } from 'vue'
import type { WindowApi } from '@common'

export function useOverlayVisibility(
  api: WindowApi['desktopLyric'] | WindowApi['miniPlayer']
): Ref<boolean> {
  const visible = ref(!api.isVisible)
  let received = false
  let disposed = false
  const unsubscribe = api.onVisibility?.((value) => {
    received = true
    visible.value = value
  })
  void api
    .isVisible?.()
    .then((value) => {
      if (!received && !disposed) visible.value = value
    })
    .catch(() => {})
  onUnmounted(() => {
    disposed = true
    unsubscribe?.()
  })
  return visible
}
