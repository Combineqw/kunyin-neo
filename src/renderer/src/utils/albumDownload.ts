import { albumFolderName, publishYear, type AddDownloadInput, type DownloadDisc, type MusicListResult, type MusicSource } from '@common'

interface AlbumDownloadInfo {
  source: MusicSource
  id?: string
  name?: string
  artist?: string
  publishTime?: string | number
}

export type AlbumDownloadOptions = Pick<
  AddDownloadInput,
  'albumKey' | 'albumInfo' | 'subDir' | 'trackNumber' | 'disc'
>

function normalizeKeyPart(value: string): string {
  return value.normalize('NFC').replace(/\s+/g, ' ').toLowerCase()
}

function trackDiscs({ result, discs }: Pick<MusicListResult, 'result' | 'discs'>): DownloadDisc[] {
  if (!discs || discs.length < 2) return []
  if (!discs.every(({ no, count }) => Number.isSafeInteger(no) && no > 0 && Number.isSafeInteger(count) && count > 0)) return []
  if (discs.reduce((sum, { count }) => sum + count, 0) !== result.length) return []
  return discs.flatMap(({ no, name, count }) =>
    Array.from({ length: count }, (_, index) => ({
      no,
      name: name === `CD${no}` ? undefined : name,
      trackNumber: index + 1
    }))
  )
}

/** 仅给整专入口调用；用专辑级信息，而非逐曲歌手作为目录和归组依据。 */
export function buildAlbumDownloadOptions(
  album: AlbumDownloadInfo,
  songs: Pick<MusicListResult, 'result' | 'discs'>
): AlbumDownloadOptions[] {
  const first = songs.result[0]
  const name = album.name?.trim() || first?.album?.trim() || ''
  const artist = album.artist?.trim() || first?.artist?.trim() || undefined
  const id = album.id?.trim()
  const albumKey = id
    ? `${album.source}:${id}`
    : name && artist
      ? `${album.source}:meta:${JSON.stringify([normalizeKeyPart(name), normalizeKeyPart(artist)])}`
      : undefined
  const albumInfo = { name: name || '未知专辑', artist, year: publishYear(album.publishTime) || undefined }
  const subDir = albumFolderName({ name, artist, publishTime: album.publishTime })
  const discs = trackDiscs(songs)
  return songs.result.map((_, index) => ({
    albumKey, albumInfo, subDir, trackNumber: index + 1, disc: discs[index]
  }))
}
