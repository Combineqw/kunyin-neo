import { onBeforeUnmount } from 'vue'
import { animationDurationMs } from '../animation/apply'

const DOCK_COVER = '[data-player-cover-trigger] img'
const LYRICS_COVER = '[data-player-cover-target] img'

interface CoverPosition {
  rect: DOMRect
  radius: number
  src: string
}

function imagePosition(image: HTMLImageElement): CoverPosition {
  const rect = image.getBoundingClientRect()
  const radiusStyle = getComputedStyle(image).borderTopLeftRadius
  const radius = parseFloat(radiusStyle)
  return {
    rect,
    radius: radiusStyle.includes('%')
      ? (radius / 100) * rect.width
      : radius || parseFloat(getComputedStyle(image.parentElement ?? image).borderTopLeftRadius),
    src: image.currentSrc || image.src
  }
}

/**
 * A single image follows the cover between the dock and lyric stage. Capture
 * the overlay itself on reversal so the next animation starts where it was seen.
 */
export function useCoverMotion(): {
  moveCover: (opening: boolean, enabled: boolean) => void
  stop: () => void
} {
  let overlay: HTMLImageElement | undefined
  let animation: Animation | undefined
  let destination: HTMLImageElement | undefined
  let pendingFrame = 0

  function stop(): void {
    window.cancelAnimationFrame(pendingFrame)
    pendingFrame = 0
    animation?.cancel()
    overlay?.remove()
    destination?.removeAttribute('data-cover-in-motion')
    overlay = undefined
    animation = undefined
    destination = undefined
  }

  function moveCover(opening: boolean, enabled: boolean): void {
    const source =
      overlay ?? document.querySelector<HTMLImageElement>(opening ? DOCK_COVER : LYRICS_COVER)
    const start =
      enabled && source?.complete && source.naturalWidth && typeof source.animate === 'function'
        ? imagePosition(source)
        : null
    stop()
    if (!start?.rect.width || !start.rect.height) return

    pendingFrame = window.requestAnimationFrame(() => {
      pendingFrame = 0
      const target = document.querySelector<HTMLImageElement>(opening ? LYRICS_COVER : DOCK_COVER)
      if (!target || (target.currentSrc || target.src) !== start.src) return
      const end = imagePosition(target)
      if (!end.rect.width || !end.rect.height) return

      const image = new Image()
      image.alt = ''
      image.src = start.src
      image.className = 'moving-player-cover'
      image.setAttribute('aria-hidden', 'true')
      Object.assign(image.style, {
        left: `${end.rect.left}px`,
        top: `${end.rect.top}px`,
        width: `${end.rect.width}px`,
        height: `${end.rect.height}px`
      })
      const dx = start.rect.left - end.rect.left
      const dy = start.rect.top - end.rect.top
      const scaleX = start.rect.width / end.rect.width
      const scaleY = start.rect.height / end.rect.height
      const startRadius = `${(start.radius / start.rect.width) * 100}%`
      const endRadius = `${(end.radius / end.rect.width) * 100}%`
      document.body.appendChild(image)
      overlay = image
      destination = target
      target.setAttribute('data-cover-in-motion', '')
      const root = document.documentElement
      const motion = getComputedStyle(root)
      const baseMs = animationDurationMs(motion.getPropertyValue('--anim-dur-base'), 350)
      const easing =
        !root.dataset.animPack || root.dataset.animPack === 'ios'
          ? 'cubic-bezier(.2,.72,.30,1.05)'
          : motion.getPropertyValue('--anim-ease-spring').trim()
      try {
        animation = image.animate(
          [
            {
              transform: `translate(${dx}px, ${dy}px) scale(${scaleX}, ${scaleY})`,
              borderRadius: startRadius
            },
            { transform: 'translate(0, 0) scale(1)', borderRadius: endRadius }
          ],
          { duration: (baseMs / 350) * (opening ? 225 : 190), easing, fill: 'both' }
        )
      } catch {
        stop()
        return
      }
      animation.onfinish = stop
    })
  }

  window.addEventListener('resize', stop)
  onBeforeUnmount(() => {
    window.removeEventListener('resize', stop)
    stop()
  })
  return { moveCover, stop }
}
