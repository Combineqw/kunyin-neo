import type { SongSearchResult } from '@common'
import type { BaseProvider } from './base'
import { searchWithRegionalFallback } from './regionalSearch'

export async function searchSongs(
  provider: Pick<BaseProvider, 'search'>,
  keyword: string,
  page: number,
  size: number
): Promise<SongSearchResult> {
  return searchWithRegionalFallback(keyword, page, (query) =>
    provider.search(query, page, size, { throwOnError: true })
  )
}
