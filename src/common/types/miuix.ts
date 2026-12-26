/** Miuix 风格设计令牌（由 Rust `aurora-core::miuix` 计算，经 N-API `uiMiuixTokens` 下发；TS 有等价回退）。 */
export interface MiuixTokensRequest {
  themeId?: string
  /** 省略时由 themeId（含 night/dark/black/polar）或当前界面深浅推断 */
  dark?: boolean
  density?: 'comfortable' | 'compact'
  reducedMotion?: boolean
  /** 当前主题主色（#rrggbb），用于派生主色/容器色并保证 WCAG 对比度 */
  primarySeed?: string
}

export interface MiuixColors {
  primary: string
  onPrimary: string
  primaryContainer: string
  onPrimaryContainer: string
  surface: string
  surfaceContainer: string
  surfaceContainerHigh: string
  onSurface: string
  onSurfaceVariant: string
  outline: string
  outlineVariant: string
  danger: string
  onDanger: string
  scrim: string
  switchTrackOn: string
  switchTrackOff: string
  switchThumb: string
}

export interface MiuixMetrics {
  spaceXs: number
  spaceSm: number
  spaceMd: number
  spaceLg: number
  spaceXl: number
  radiusSmall: number
  radiusCard: number
  radiusDialog: number
  radiusPill: number
  fontTitle: number
  fontBody: number
  fontLabel: number
  controlHeight: number
  switchWidth: number
  switchHeight: number
  switchThumb: number
  switchTravel: number
  sliderTrack: number
  sliderThumb: number
  sliderThumbActive: number
  cardPadding: number
  cardGap: number
  dialogWidth: number
  dialogPadding: number
  dialogButtonHeight: number
  listItemHeight: number
}

export interface MiuixMotion {
  durationFastMs: number
  durationBaseMs: number
  durationSlowMs: number
  easeStandard: string
  easeSpring: string
  easeExit: string
  switchOvershoot: number
  pressScale: number
}

export interface MiuixTokens {
  style: 'miuix'
  themeId: string
  dark: boolean
  density: 'comfortable' | 'compact'
  colors: MiuixColors
  metrics: MiuixMetrics
  motion: MiuixMotion
}
