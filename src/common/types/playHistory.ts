import type { MusicItem } from './music'

export interface RecentPlayHistoryItem {
  id: number
  item: MusicItem
  playedAt: number
  durationMs: number
  playedMs: number
  completion: number
  skipped: number
}

export interface RecentPlayHistoryPage {
  items: RecentPlayHistoryItem[]
  nextCursor: number | null
  hasMore: boolean
}
