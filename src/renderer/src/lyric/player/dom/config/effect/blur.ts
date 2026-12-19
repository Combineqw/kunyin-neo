/**
 * Blur effect applied per line.
 *
 * The active line is sharp. Unfocused lines soften from `min` towards `max`.
 */
export interface Blur {
  /**
   * Whether to enable the blur effect.
   * @default true
   */
  enabled?: boolean
  /**
   * Lower bound of the blur radius on unfocused lines, in `px`.
   * @default 0.4
   */
  min?: number
  /**
   * Blur radius of the farthest line, in `px` — the most blurred state.
   * @default 4.5
   */
  max?: number
}
