import {
  QUALITY_NAMES,
  type AlbumInfoResult,
  type AppleMusicItem,
  type ArtistInfoResult,
  type Quality,
  type QualityId,
  type Singer
} from '@common'

type RecordValue = Record<string, unknown>

const APPLE_QUALITY_NAMES: Partial<Record<QualityId, string>> = {
  '320k': '高品音质 AAC 256K',
  flac: '无损音质 ALAC',
  hires: '高解析无损 ALAC'
}

function record(value: unknown): RecordValue | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as RecordValue) : null
}

function number(value: unknown): number {
  if (typeof value !== 'string' && typeof value !== 'number') return 0
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function qualityName(id: string): string {
  if (!Object.hasOwn(QUALITY_NAMES, id)) return id
  return APPLE_QUALITY_NAMES[id as QualityId] ?? QUALITY_NAMES[id as QualityId]
}

function durationMs(value: unknown): number {
  if (typeof value === 'string' && value.includes(':')) {
    const parts = value.split(':').map(Number)
    if (parts.some((part) => !Number.isFinite(part))) return 0
    return Math.round(parts.reduce((seconds, part) => seconds * 60 + part, 0) * 1000)
  }
  const parsed = number(value)
  return Math.round(parsed > 1000 ? parsed : parsed * 1000)
}

export function parseAppleSong(raw: unknown): AppleMusicItem | null {
  const song = record(raw)
  if (!song) return null

  const id = number(song.songId ?? song.id)
  const title = text(song.songName ?? song.name ?? song.title)
  if (!Number.isSafeInteger(id) || id <= 0 || !title) return null

  const singers: Singer[] = (Array.isArray(song.artists) ? song.artists : [])
    .map(record)
    .filter((artist): artist is RecordValue => !!artist && !!artist.name)
    .map((artist) => ({
      name: text(artist.name),
      singerId: number(artist.id),
      headimg: text(artist.cover) || undefined
    }))

  const sourceQualities = record(song.quality)
  const qualities = Object.fromEntries<Quality>(
    Object.entries(sourceQualities ?? {}).map(([qualityId, rawQuality]) => {
      const quality = record(rawQuality)
      return [
        qualityId,
        {
          id: qualityId,
          name: qualityName(qualityId),
          filesize: number(quality?.filesize ?? rawQuality),
          bitrate: number(quality?.bitrate) || undefined
        }
      ]
    })
  )
  if (Object.keys(qualities).length === 0) {
    qualities['320k'] = { id: '320k', name: qualityName('320k'), filesize: 0 }
  }

  const albumId = song.albumId != null && song.albumId !== '' ? String(song.albumId) : undefined
  const artist =
    text(song.artistName ?? song.artist) || singers.map((singer) => singer.name).join('、')

  return {
    type: 'am',
    id,
    title,
    artist,
    album: text(song.albumName ?? song.album),
    albumId,
    cover: text(song.coverUrl ?? song.cover),
    duration:
      song.duration == null ? Math.round(number(song.durationInMillis)) : durationMs(song.duration),
    qualities,
    singers: singers.length ? singers : undefined,
    previewUrl: text(song.previewUrl) || undefined
  }
}

export function parseAppleAlbum(raw: unknown): AlbumInfoResult | null {
  const album = record(raw)
  if (!album?.id || !album.name) return null
  return {
    source: 'am',
    id: String(album.id),
    name: text(album.name),
    cover: text(album.coverUrl ?? album.cover) || undefined,
    artist: text(album.artistName ?? album.artist) || undefined,
    artistId: album.artistId != null ? String(album.artistId) : undefined,
    publishTime: text(album.publishTime ?? album.releaseDate) || undefined,
    description: text(album.description) || undefined,
    company: text(album.company ?? album.recordLabel) || undefined,
    total: number(album.total ?? album.trackCount),
    subType: text(album.subType) || undefined
  }
}

export function parseAppleArtist(raw: unknown): ArtistInfoResult | null {
  const artist = record(raw)
  if (!artist?.id || !artist.name) return null
  return {
    source: 'am',
    id: String(artist.id),
    name: text(artist.name),
    cover: text(artist.coverUrl ?? artist.cover) || undefined,
    description: text(artist.description) || undefined,
    songCount: number(artist.songCount),
    albumCount: number(artist.albumCount)
  }
}
