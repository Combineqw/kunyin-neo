import {
  nativeParseProviderCatalog,
  type NativeAlbumEntry,
  type NativeArtistEntry,
  type NativePlaylistEntry
} from '../native/bridge'

type NativeCatalogEntry = {
  album: NativeAlbumEntry
  artist: NativeArtistEntry
  playlist: NativePlaylistEntry
}

export async function parseCatalogEntries<Kind extends keyof NativeCatalogEntry, Entry>(
  source: 'qq' | 'wy',
  kind: Kind,
  rows: readonly unknown[],
  parse: (row: unknown, native: NativeCatalogEntry[Kind] | null | undefined) => Entry | null
): Promise<Entry[]> {
  if (!Array.isArray(rows)) throw new TypeError('Invalid provider catalog rows')
  if (!rows.length) return []
  const native = await nativeParseProviderCatalog<NativeCatalogEntry[Kind]>(source, kind, rows)
  const result: Entry[] = []
  for (let index = 0; index < rows.length; index++) {
    const row = rows[index]
    if (!row || typeof row !== 'object') continue
    const entry = parse(row, native?.[index])
    if (entry) result.push(entry)
  }
  return result
}
