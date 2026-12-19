/** User supplied playback resolvers, separate from ZIP plugin repositories. */
export interface CustomMusicSource {
  id: string
  name: string
  version: string
  kind: 'http' | 'lx'
  sources: string[]
  enabled: boolean
}

export interface CustomSourceState {
  revision: number
  activeId: string | null
  items: CustomMusicSource[]
}

export interface CustomSourceSelection {
  id: string
  revision: number
}

export type CustomSourceValidation =
  { status: 'resolved' } | { status: 'changed' | 'failed'; reason: string }
