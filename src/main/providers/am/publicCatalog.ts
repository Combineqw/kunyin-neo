import { requestJson } from '../../net/request'

type CatalogKind = 'song' | 'album' | 'artist'
type CatalogRecord = Record<string, unknown>

const CATALOG_ORIGIN = 'https://itunes.apple.com'
const CATALOG_LIMIT = 200
const CATALOG_REGIONS = ['HK', 'US']
const CATALOG_ENTITY = { song: 'song', album: 'album', artist: 'musicArtist' }
const CATALOG_TYPE = { song: 'track', album: 'collection', artist: 'artist' }

function catalogRecord(raw: CatalogRecord, kind: CatalogKind): CatalogRecord {
  switch (kind) {
    case 'song':
      return {
        id: raw.trackId,
        name: raw.trackName,
        artistName: raw.artistName,
        albumName: raw.collectionName,
        albumId: raw.collectionId,
        coverUrl: raw.artworkUrl100,
        durationInMillis: raw.trackTimeMillis,
        artists: [{ id: raw.artistId, name: raw.artistName }],
        previewUrl: raw.previewUrl
      }
    case 'album':
      return {
        id: raw.collectionId,
        name: raw.collectionName,
        artistName: raw.artistName,
        artistId: raw.artistId,
        coverUrl: raw.artworkUrl100,
        releaseDate: raw.releaseDate,
        trackCount: raw.trackCount
      }
    case 'artist':
      return { id: raw.artistId, name: raw.artistName }
  }
}

function isCatalogRecord(raw: unknown): raw is CatalogRecord {
  return raw !== null && typeof raw === 'object' && !Array.isArray(raw)
}

async function fetchCatalog(
  route: 'search' | 'lookup',
  query: Record<string, string | number>,
  accepts: (records: CatalogRecord[]) => boolean
): Promise<CatalogRecord[]> {
  let lastResult: CatalogRecord[] | undefined
  for (const country of CATALOG_REGIONS) {
    const body = await requestJson<{ results?: unknown }>(`${CATALOG_ORIGIN}/${route}`, {
      query: { ...query, country },
      redirect: 'error',
      signal: AbortSignal.timeout(5_000)
    }).catch(() => null)
    if (!Array.isArray(body?.results)) continue
    const records = body.results.filter(isCatalogRecord)
    if (accepts(records)) return records
    // Retain a valid empty or partial storefront if the second storefront fails.
    lastResult ??= records
  }
  if (lastResult) return lastResult
  throw new Error('Apple Music 目录暂时无法连接，请稍后重试')
}

function matchesKind(record: CatalogRecord, kind: CatalogKind): boolean {
  return record.wrapperType === CATALOG_TYPE[kind] && (kind !== 'song' || record.kind === 'song')
}

export function catalogPage<T>(
  items: T[],
  page: number,
  size: number
): { data: T[]; hasNext: boolean } {
  const from = page * size
  return { data: items.slice(from, from + size), hasNext: items.length > from + size }
}

export async function searchAppleCatalog(
  keyword: string,
  kind: CatalogKind,
  page: number,
  size: number
): Promise<{ data: CatalogRecord[]; hasNext: boolean }> {
  // Apple's public search accepts a result limit but no paging offset.
  const limit = Math.min(CATALOG_LIMIT, (page + 1) * size + 1)
  if (page * size >= CATALOG_LIMIT) return { data: [], hasNext: false }
  const records = await fetchCatalog(
    'search',
    { term: keyword, media: 'music', entity: CATALOG_ENTITY[kind], limit },
    (items) => items.some((item) => matchesKind(item, kind))
  )
  const items = records.filter((item) => matchesKind(item, kind))
  const result = catalogPage(items, page, size)
  return { ...result, data: result.data.map((item) => catalogRecord(item, kind)) }
}

export async function lookupAppleCatalog(
  id: string,
  kind: 'album' | 'artist',
  child?: 'album' | 'song'
): Promise<{ info?: CatalogRecord; data: CatalogRecord[] }> {
  if (!/^[1-9]\d*$/.test(id)) return { data: [] }
  const idField = kind === 'album' ? 'collectionId' : 'artistId'
  const matches = (item: CatalogRecord): boolean =>
    matchesKind(item, kind) && String(item[idField]) === id
  const matchesChild = (item: CatalogRecord): boolean =>
    child !== undefined &&
    matchesKind(item, child) &&
    String(item[idField]) === id &&
    !matches(item)
  const query: Record<string, string | number> = child
    ? { id, entity: CATALOG_ENTITY[child], limit: CATALOG_LIMIT }
    : { id }
  const records = await fetchCatalog('lookup', query, (items) =>
    items.some((item) => (child ? matchesChild(item) : matches(item)))
  )
  const info = records.find(matches)
  return {
    info: info ? catalogRecord(info, kind) : undefined,
    data: child ? records.filter(matchesChild).map((item) => catalogRecord(item, child)) : []
  }
}
