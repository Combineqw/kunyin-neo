/**
 * Miuix 设计令牌的 TypeScript 参考实现（与 Rust `crates/aurora-core/src/miuix.rs` 逐字段等价）。
 *
 * - 原生模块 `uiMiuixTokens` 可用时以 Rust 输出为准；旧 `.node` 缺导出或调用失败时由这里回退，
 *   `scripts/miuix-design-tests.mjs` 会逐字段对拍两者，禁止任何一侧单独漂移。
 * - 全部为纯函数，不触碰 DOM，可在 Node 下直接测试。
 */
import type {
  MiuixColors,
  MiuixMetrics,
  MiuixMotion,
  MiuixTokens,
  MiuixTokensRequest
} from '@common'

const DEFAULT_SEED = '#00b8a9'
const SURFACE_LIGHT = '#f7f8fa'
const SURFACE_DARK = '#101214'
const ON_SURFACE_LIGHT = '#1a1c1f'
const ON_SURFACE_DARK = '#e6e8eb'
const ON_SURFACE_VARIANT_LIGHT = '#45484f'
const ON_SURFACE_VARIANT_DARK = '#b4b8c0'
const ON_PRIMARY_DARK = '#0e1416'

/** Spring parameters for the Miuix "jelly" feedback (underdamped, mass = 1). */
const SPRING_STIFFNESS = 520.0
const SPRING_DAMPING = 18.0

function parseHex(hex: string): [number, number, number] | null {
  const trimmed = hex.trim()
  const body = trimmed.startsWith('#') ? trimmed.slice(1) : trimmed
  for (let i = 0; i < body.length; i++) {
    if (body.charCodeAt(i) > 0x7f) return null
  }
  let expanded: string
  if (body.length === 3) expanded = [...body].map((c) => c + c).join('')
  else if (body.length === 6) expanded = body
  else return null
  if (!/^[0-9a-fA-F]{6}$/.test(expanded)) return null
  return [
    parseInt(expanded.slice(0, 2), 16),
    parseInt(expanded.slice(2, 4), 16),
    parseInt(expanded.slice(4, 6), 16)
  ]
}

function formatHex([r, g, b]: [number, number, number]): string {
  return (
    '#' +
    [r, g, b]
      .map((value) => value.toString(16).padStart(2, '0'))
      .join('')
  )
}

/** Linear blend `a → b` by `t` (0..=1) with half-away-from-zero rounding per channel. */
export function mixHex(a: string, b: string, t: number): string {
  const left = parseHex(a) ?? [0, 0, 0]
  const right = parseHex(b) ?? [0, 0, 0]
  const clamped = Number.isNaN(t) ? 0 : Math.min(1, Math.max(0, t))
  const channel = (x: number, y: number): number => Math.round(x * (1 - clamped) + y * clamped)
  return formatHex([channel(left[0], right[0]), channel(left[1], right[1]), channel(left[2], right[2])])
}

function linearChannel(value: number): number {
  const c = value / 255.0
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)
}

/** WCAG 2.x relative luminance of a hex colour (invalid input → black). */
export function relativeLuminance(hex: string): number {
  const [r, g, b] = parseHex(hex) ?? [0, 0, 0]
  return 0.2126 * linearChannel(r) + 0.7152 * linearChannel(g) + 0.0722 * linearChannel(b)
}

/** WCAG contrast ratio between two hex colours (1.0..=21.0). */
export function contrastRatio(a: string, b: string): number {
  const la = relativeLuminance(a)
  const lb = relativeLuminance(b)
  const [light, dark] = la >= lb ? [la, lb] : [lb, la]
  return (light + 0.05) / (dark + 0.05)
}

function ensureContrast(fg: string, against: string, target: number, towardBlack: boolean): string {
  const anchor = towardBlack ? '#000000' : '#ffffff'
  let candidate = fg
  for (let step = 0; step <= 20; step++) {
    candidate = mixHex(fg, anchor, (step * 5.0) / 100.0)
    if (contrastRatio(candidate, against) >= target) return candidate
  }
  return candidate
}

function deriveDark(themeId: string): boolean {
  const lower = themeId.toLowerCase()
  return (
    lower.includes('night') ||
    lower.includes('dark') ||
    lower.includes('black') ||
    lower.includes('polar')
  )
}

export function miuixColors(primarySeed: string, dark: boolean): MiuixColors {
  const parsed = parseHex(primarySeed)
  const seed = parsed ? formatHex(parsed) : DEFAULT_SEED
  if (dark) {
    const surface = SURFACE_DARK
    const primary = ensureContrast(seed, surface, 4.5, false)
    const onPrimary =
      contrastRatio(primary, ON_PRIMARY_DARK) >= 4.5
        ? ON_PRIMARY_DARK
        : ensureContrast('#000000', primary, 4.5, true)
    const primaryContainer = mixHex(surface, seed, 0.32)
    const onPrimaryContainer = ensureContrast(
      mixHex('#ffffff', seed, 0.15),
      primaryContainer,
      4.5,
      false
    )
    const onSurface = ON_SURFACE_DARK
    const onSurfaceVariant = ON_SURFACE_VARIANT_DARK
    return {
      primary,
      onPrimary,
      primaryContainer,
      onPrimaryContainer,
      surface,
      surfaceContainer: mixHex(surface, seed, 0.09),
      surfaceContainerHigh: mixHex(surface, seed, 0.15),
      onSurface,
      onSurfaceVariant,
      outline: mixHex(onSurface, surface, 0.55),
      outlineVariant: mixHex(onSurface, surface, 0.82),
      danger: '#ffb4ab',
      onDanger: '#690005',
      scrim: '#000000',
      switchTrackOn: ensureContrast(seed, '#ffffff', 2.2, true),
      switchTrackOff: '#434852',
      switchThumb: '#ffffff'
    }
  }
  const surface = SURFACE_LIGHT
  const primary = ensureContrast(seed, '#ffffff', 4.5, true)
  const onPrimary = '#ffffff'
  const primaryContainer = mixHex('#ffffff', seed, 0.24)
  const onPrimaryContainer = ensureContrast(primary, primaryContainer, 4.5, true)
  const onSurface = ON_SURFACE_LIGHT
  const onSurfaceVariant = ON_SURFACE_VARIANT_LIGHT
  return {
    primary,
    onPrimary,
    primaryContainer,
    onPrimaryContainer,
    surface,
    surfaceContainer: mixHex(surface, seed, 0.06),
    surfaceContainerHigh: mixHex(surface, seed, 0.11),
    onSurface,
    onSurfaceVariant,
    outline: mixHex(onSurface, surface, 0.55),
    outlineVariant: mixHex(onSurface, surface, 0.82),
    danger: '#ba1a1a',
    onDanger: '#ffffff',
    scrim: '#000000',
    switchTrackOn: ensureContrast(seed, '#ffffff', 2.2, true),
    switchTrackOff: '#dfe3e8',
    switchThumb: '#ffffff'
  }
}

export function miuixMetrics(density: string): MiuixMetrics {
  const compact = density.toLowerCase() === 'compact'
  const [spaceXs, spaceSm, spaceMd, spaceLg, spaceXl] = compact ? [3, 6, 9, 12, 16] : [4, 8, 12, 16, 20]
  return {
    spaceXs,
    spaceSm,
    spaceMd,
    spaceLg,
    spaceXl,
    radiusSmall: 12,
    radiusCard: 20,
    radiusDialog: 28,
    radiusPill: 999,
    fontTitle: 15,
    fontBody: 13,
    fontLabel: 12,
    controlHeight: compact ? 40 : 48,
    switchWidth: 46,
    switchHeight: 26,
    switchThumb: 22,
    switchTravel: 20,
    sliderTrack: 4,
    sliderThumb: 20,
    sliderThumbActive: 24,
    cardPadding: compact ? 14 : 16,
    cardGap: compact ? 10 : 12,
    dialogWidth: 420,
    dialogPadding: compact ? 18 : 20,
    dialogButtonHeight: compact ? 40 : 44,
    listItemHeight: compact ? 40 : 48
  }
}

/** Underdamped spring overshoot for the given damping ratio (0 when critically damped). */
export function springOvershoot(stiffness: number, damping: number, mass: number): number {
  if (stiffness <= 0 || mass <= 0 || damping <= 0) return 0
  const zeta = damping / (2.0 * Math.sqrt(stiffness * mass))
  if (zeta >= 1.0) return 0
  return Math.exp((-Math.PI * zeta) / Math.sqrt(1.0 - zeta * zeta))
}

export function miuixMotion(reducedMotion: boolean): MiuixMotion {
  if (reducedMotion) {
    return {
      durationFastMs: 1,
      durationBaseMs: 1,
      durationSlowMs: 1,
      easeStandard: 'cubic-bezier(0.2, 0, 0, 1)',
      easeSpring: 'cubic-bezier(0.2, 0, 0, 1)',
      easeExit: 'cubic-bezier(0.4, 0, 1, 1)',
      switchOvershoot: 0.0,
      pressScale: 1.0
    }
  }
  const overshoot = Math.round(springOvershoot(SPRING_STIFFNESS, SPRING_DAMPING, 1.0) * 1000) / 1000
  const y2 = 1.0 + overshoot
  return {
    durationFastMs: 150,
    durationBaseMs: 260,
    durationSlowMs: 420,
    easeStandard: 'cubic-bezier(0.2, 0, 0, 1)',
    easeSpring: `cubic-bezier(0.34, ${y2.toFixed(3)}, 0.64, 1)`,
    easeExit: 'cubic-bezier(0.4, 0, 1, 1)',
    switchOvershoot: overshoot,
    pressScale: 1
  }
}

export function miuixTokens(
  themeId: string,
  dark: boolean,
  density: string,
  reducedMotion: boolean,
  primarySeed: string
): MiuixTokens {
  return {
    style: 'miuix',
    themeId,
    dark,
    density: density.toLowerCase() === 'compact' ? 'compact' : 'comfortable',
    colors: miuixColors(primarySeed, dark),
    metrics: miuixMetrics(density),
    motion: miuixMotion(reducedMotion)
  }
}

/** TS fallback with the same defaults as Rust `tokens_json` (serde defaults + theme-derived dark). */
export function fallbackMiuixTokens(request: MiuixTokensRequest = {}): MiuixTokens {
  const themeId = request.themeId ?? ''
  const dark = request.dark ?? deriveDark(themeId)
  return miuixTokens(
    themeId,
    dark,
    request.density ?? 'comfortable',
    request.reducedMotion ?? false,
    request.primarySeed ?? DEFAULT_SEED
  )
}

function kebab(key: string): string {
  return key.replace(/[A-Z]/g, (m) => '-' + m.toLowerCase())
}

/** Flatten MiuixTokens into `--mx-*` CSS custom properties consumed only by Mx* components. */
export function miuixCssVariables(tokens: MiuixTokens): Record<string, string> {
  const vars: Record<string, string> = {}
  for (const [key, value] of Object.entries(tokens.colors)) {
    vars[`--mx-color-${kebab(key)}`] = value
  }
  for (const [key, value] of Object.entries(tokens.metrics)) {
    vars[`--mx-${kebab(key)}`] = `${value}px`
  }
  vars['--mx-dur-fast'] = `${tokens.motion.durationFastMs}ms`
  vars['--mx-dur-base'] = `${tokens.motion.durationBaseMs}ms`
  vars['--mx-dur-slow'] = `${tokens.motion.durationSlowMs}ms`
  vars['--mx-ease-standard'] = tokens.motion.easeStandard
  vars['--mx-ease-spring'] = tokens.motion.easeSpring
  vars['--mx-ease-exit'] = tokens.motion.easeExit
  vars['--mx-switch-overshoot'] = String(tokens.motion.switchOvershoot)
  vars['--mx-press-scale'] = String(tokens.motion.pressScale)
  return vars
}
