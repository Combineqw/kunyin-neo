import { shallowRef, watch, type ShallowRef } from 'vue'
import type { OverlayCoverColors } from '@common'
import { coverUrl } from '../utils/cover'

let lastCover: { url: string; colors: Promise<OverlayCoverColors | undefined> } | undefined

async function extractColors(url: string): Promise<OverlayCoverColors | undefined> {
  const image = new Image()
  image.src = url
  try {
    await image.decode()
    const { extractCoverPalette } = await import('../theme/coverPalette')
    const canvas = document.createElement('canvas')
    canvas.width = canvas.height = 32
    const context = canvas.getContext('2d')
    if (!context) return
    context.drawImage(image, 0, 0, 32, 32)
    const { primary, glow } = extractCoverPalette(context.getImageData(0, 0, 32, 32))
    return { primary, glow }
  } catch {
    // Unavailable or unreadable artwork uses the window's default palette.
    return undefined
  }
}

/** Share the last cover's decode and palette between both floating windows. */
export function useOverlayCoverColors(
  cover: () => string | undefined
): ShallowRef<OverlayCoverColors | undefined> {
  const colors = shallowRef<OverlayCoverColors>()
  watch(
    () => coverUrl(cover()),
    async (url, _previous, onCleanup) => {
      let stale = false
      onCleanup(() => { stale = true })
      if (!url) {
        colors.value = undefined
        return
      }
      if (lastCover?.url !== url) lastCover = { url, colors: extractColors(url) }
      const next = await lastCover.colors
      if (!stale) colors.value = next
    },
    { immediate: true }
  )
  return colors
}
