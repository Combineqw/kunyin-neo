const PRESSABLE = '.pressable:not(:disabled, .disabled, [aria-disabled="true"])'
const PRESSED = 'data-pressed'

let installed = false

/** 只委托输入状态，按下与松手由 CSS 从当前画面过渡。 */
export function installPressFeedback(): void {
  if (installed) return
  installed = true

  let pressed: { element: Element; input: number | string; reachedFrame: boolean } | undefined
  let frame = 0
  let releasePending = false

  function clearPress(): void {
    cancelAnimationFrame(frame)
    frame = 0
    releasePending = false
    pressed?.element.removeAttribute(PRESSED)
    pressed = undefined
  }

  function press(element: Element, input: number | string): void {
    clearPress()
    const current = { element, input, reachedFrame: false }
    pressed = current
    element.setAttribute(PRESSED, '')
    frame = requestAnimationFrame(() => {
      current.reachedFrame = true
      frame = releasePending ? requestAnimationFrame(clearPress) : 0
    })
  }

  function release(input: number | string): void {
    if (pressed?.input !== input || releasePending) return
    if (pressed.reachedFrame) clearPress()
    else releasePending = true
  }

  const capture: AddEventListenerOptions = { capture: true, passive: true }

  window.addEventListener(
    'pointerdown',
    (event) => {
      if (!event.isPrimary || event.button !== 0 || !(event.target instanceof Element)) return
      const element = event.target.closest('.pressable')
      if (element?.matches(PRESSABLE)) press(element, event.pointerId)
    },
    capture
  )
  window.addEventListener('pointerup', (event) => release(event.pointerId), capture)
  window.addEventListener(
    'pointerout',
    (event) => {
      if (pressed?.input !== event.pointerId || !(event.target instanceof Node)) return
      if (!pressed.element.contains(event.target)) return
      if (event.relatedTarget instanceof Node && pressed.element.contains(event.relatedTarget)) return
      clearPress()
    },
    capture
  )
  window.addEventListener(
    'pointercancel',
    (event) => {
      if (pressed?.input === event.pointerId) clearPress()
    },
    capture
  )
  window.addEventListener('dragstart', clearPress, capture)
  window.addEventListener(
    'keydown',
    (event) => {
      if (event.key !== 'Enter' && event.key !== ' ') return
      if (event.repeat || event.isComposing || event.defaultPrevented) return
      if (event.altKey || event.ctrlKey || event.metaKey) return
      const element = event.target
      if (!(element instanceof Element) || !element.matches(PRESSABLE)) return
      if (event.key === ' ' && element.matches('a[href]:not([role="button"])')) return
      press(element, event.key)
    },
    capture
  )
  window.addEventListener('keyup', (event) => release(event.key), capture)
  window.addEventListener(
    'focusout',
    (event) => {
      if (pressed && typeof pressed.input === 'string' && pressed.element === event.target)
        clearPress()
    },
    capture
  )
  window.addEventListener('blur', clearPress)
}
