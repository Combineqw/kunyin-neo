import { DEFAULT_ANIMATION_PACKS, type AnimationPack } from '@common'

export function resolveAnimationPack(
  id: string,
  customPack: AnimationPack
): AnimationPack {
  return id === 'custom'
    ? customPack
    : (DEFAULT_ANIMATION_PACKS.find((pack) => pack.id === id) ?? DEFAULT_ANIMATION_PACKS[0])
}

/** 把动效包映射到根节点，所有组件通过这些 CSS 变量消费动效参数。 */
export function applyAnimationPack(id: string, customPack: AnimationPack): void {
  const pack = resolveAnimationPack(id, customPack)
  const root = document.documentElement
  root.dataset.animPack = id === 'custom' ? 'custom' : pack.id
  root.style.setProperty('--anim-ease-standard', pack.easeStandard)
  root.style.setProperty('--anim-ease-spring', pack.easeSpring)
  root.style.setProperty('--anim-ease-smooth', pack.easeSmooth)
  root.style.setProperty('--anim-dur-fast', pack.durationFast)
  root.style.setProperty('--anim-dur-base', pack.durationBase)
  root.style.setProperty('--anim-dur-slow', pack.durationSlow)
}

export function animationDurationMs(value: string, fallback: number): number {
  const time = value.trim().match(/^([+]?(?:\d+(?:\.\d+)?|\.\d+))(ms|s)$/i)
  if (!time) return fallback
  const duration = Number(time[1]) * (time[2].toLowerCase() === 's' ? 1000 : 1)
  return Number.isFinite(duration) ? duration : fallback
}
