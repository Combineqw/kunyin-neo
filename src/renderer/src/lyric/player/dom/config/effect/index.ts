import { Scale } from './scale'
import { Blur } from './blur'

/**
 * Visual effects whose intensity depends on distance from the active line.
 *
 * Lines closer to the active one keep their natural look; lines farther away
 * progressively shrink and/or blur.
 */
export interface Root {
  /**
   * Scale (zoom) effect.
   */
  scale?: Scale
  /**
   * Blur effect.
   */
  blur?: Blur
  /** Minimum opacity for the peripheral lyrics. 1 leaves all row opacity to the line styles. */
  peripheralOpacity?: number
  /** Focal range in lyric rows. Smaller values sharpen the separation between near and far lines. */
  focusRange?: number
}

export type { Scale, Blur }
