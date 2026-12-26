import type { MusicItem } from '@common'
import { nativeParseProviderTracks } from '../native/bridge-runtime.js'

type BatchProvider = 'qq' | 'wy' | 'kg' | 'kw'

export async function parseSearchTracks<T extends MusicItem>(
  source: BatchProvider,
  rows: readonly unknown[],
  parseFallback: (row: unknown) => T | null,
  onParsed?: (row: Record<string, unknown>) => void
): Promise<T[]> {
  if (!Array.isArray(rows) || !rows.length) return []
  const batch = (await nativeParseProviderTracks(source, rows)) as (T | null)[] | null
  const result: T[] = []
  for (let index = 0; index < rows.length; index++) {
    const row = rows[index]
    if (!row || typeof row !== 'object') continue
    const item = batch?.[index] ?? parseFallback(row)
    if (!item) continue
    result.push(item)
    onParsed?.(row as Record<string, unknown>)
  }
  return result
}
