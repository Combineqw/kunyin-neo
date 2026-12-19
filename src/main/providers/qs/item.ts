import { createHash } from 'node:crypto'
import {
  QUALITY_NAMES,
  type AlbumInfoResult,
  type ArtistInfoResult,
  type Lyric,
  type PlayListInfoResult,
  type QsMusicItem,
  type Quality,
  type Singer
} from '@common'

type RecordValue = Record<string, unknown>

function record(value: unknown): RecordValue | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as RecordValue) : null
}

function text(value: unknown): string {
  return typeof value === 'string' || typeof value === 'number' ? String(value) : ''
}

function fieldText(value: unknown, key: string): string {
  return text(record(value)?.[key])
}

function number(value: unknown): number {
  const parsed = Number(text(value))
  return Number.isFinite(parsed) ? parsed : 0
}

function safeTrackNumberId(trackId: string): number {
  // Keep BaseMusicItem.id safe for SQLite/IPC. The exact snowflake identity is
  // always carried separately in QsMusicItem.trackId.
  return createHash('sha256').update(trackId).digest().readUIntBE(0, 6)
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

function image(value: unknown, size: number): string | undefined {
  const url = record(value)
  if (!url) return undefined
  const base = list(url.urls)
    .map(text)
    .find((entry) => entry.length > 0)
  if (!base) return undefined
  if (url.need_complete_url === true || !base.endsWith('/')) return base
  const uri = text(url.uri)
  if (!uri) return undefined
  const prefix = text(url.template_prefix)
  return prefix
    ? `${base}${uri}~${prefix}-resize:${size}:${size}.jpg`
    : `${base}${uri}~c5_${size}x${size}.jpg`
}

function qualityName(id: string): string {
  if (id === 'atmos') return '空间音频'
  return Object.hasOwn(QUALITY_NAMES, id) ? QUALITY_NAMES[id as keyof typeof QUALITY_NAMES] : id
}

export function parseQsQualities(value: unknown): Record<string, Quality> {
  const source = record(value)
  const raw = new Map<string, { filesize: number; bitrate?: number }>()
  for (const entry of list(source?.bit_rates)) {
    const rate = record(entry)
    const quality = fieldText(rate, 'quality').toLowerCase()
    if (!rate || !quality) continue
    const br = number(rate.br)
    raw.set(quality, {
      filesize: number(rate.size),
      bitrate: br > 0 ? Math.trunc(br / 1000) : undefined
    })
  }

  const qualities: Record<string, Quality> = {}
  const mappings: [string, ...string[]][] = [
    ['128k', 'higher', 'medium'],
    ['320k', 'highest'],
    ['flac', 'lossless'],
    ['hires', 'hi_res'],
    ['atmos', 'spatial']
  ]
  for (const [id, ...keys] of mappings) {
    const match = keys.map((key) => raw.get(key)).find((entry) => entry !== undefined)
    if (match) qualities[id] = { id, name: qualityName(id), ...match }
  }
  if (!Object.keys(qualities).length) {
    for (const id of ['128k', '320k']) qualities[id] = { id, name: qualityName(id), filesize: 0 }
  }
  return qualities
}

export function parseQsTrack(value: unknown): QsMusicItem | null {
  const track = record(value)
  if (!track) return null
  const trackId = fieldText(track, 'id')
  const title = fieldText(track, 'name')
  if (!/^\d+$/.test(trackId) || !title) return null

  const singers = list(track.artists)
    .map((entry): Singer | null => {
      const artist = record(entry)
      const name = fieldText(artist, 'name')
      if (!artist || !name) return null
      const singerId = fieldText(artist, 'id')
      return {
        name,
        headimg: image(artist.url_avatar, 400),
        singerId: number(singerId),
        extra: singerId || undefined
      }
    })
    .filter((entry): entry is Singer => !!entry)
  const album = record(track.album)
  const cover = image(album?.url_cover, 800) ?? image(track.url_cover, 800) ?? ''
  const vid = fieldText(track, 'vid')

  return {
    type: 'qs',
    id: safeTrackNumberId(trackId),
    trackId,
    title,
    artist: singers.length ? singers.map((singer) => singer.name).join('、') : 'Unknown',
    album: fieldText(album, 'name'),
    cover,
    duration: number(track.duration),
    qualities: parseQsQualities(track),
    albumId: fieldText(album, 'id') || undefined,
    singers: singers.length ? singers : undefined,
    vid: vid || undefined
  }
}

export function parseQsAlbum(value: unknown): AlbumInfoResult | null {
  const album = record(value)
  const id = fieldText(album, 'id')
  const name = fieldText(album, 'name')
  if (!album || !id || !name) return null
  const artists = list(album.artists)
    .map(record)
    .filter((entry): entry is RecordValue => !!entry)
  const names = artists.map((artist) => fieldText(artist, 'name')).filter(Boolean)
  const release = number(album.release_date)
  const publishTime = release > 0 ? String(release > 1e10 ? release : release * 1000) : undefined
  return {
    source: 'qs',
    id,
    name,
    cover: image(album.url_cover, 800),
    artist: names.length ? names.join('、') : undefined,
    artistId: artists[0] ? fieldText(artists[0], 'id') || undefined : undefined,
    publishTime,
    company: fieldText(album, 'company') || undefined,
    subType: fieldText(album, 'type') || undefined,
    description: fieldText(album, 'intro') || undefined,
    total: number(album.count_tracks)
  }
}

export function parseQsArtist(value: unknown): ArtistInfoResult | null {
  const artist = record(value)
  const id = fieldText(artist, 'id')
  const name = fieldText(artist, 'name')
  if (!artist || !id || !name) return null
  const profile = record(artist.artist_profile)
  const stats = record(artist.stats)
  return {
    source: 'qs',
    id,
    name,
    cover: image(artist.url_avatar, 600),
    albumCount: number(artist.count_albums),
    songCount: number(artist.count_tracks),
    fansCount: number(stats?.count_collected),
    description: fieldText(profile, 'intro') || undefined
  }
}

export function parseQsPlaylist(value: unknown): PlayListInfoResult | null {
  const playlist = record(value)
  const id = fieldText(playlist, 'id')
  const name = fieldText(playlist, 'title') || fieldText(playlist, 'public_title')
  if (!playlist || !id || !name) return null
  const owner = record(playlist.owner)
  const stats = record(playlist.stats)
  return {
    source: 'qs',
    id,
    name,
    cover: image(playlist.url_cover, 800),
    description: fieldText(playlist, 'desc') || undefined,
    creator: fieldText(owner, 'nickname') || undefined,
    playCount: number(stats?.count_played),
    total: number(playlist.count_tracks)
  }
}

const KRC_LINE = /^\[(\d+),(\d+)\]/
const KRC_WORD = /<(\d+),(\d+)(?:,-?\d+)?>([^<]*)/g

function translateText(value: unknown, keys: string[]): string {
  const translations = record(value)
  for (const key of keys) {
    const result = text(translations?.[key]).trim()
    if (result) return result
  }
  return ''
}

function lineTimestamp(milliseconds: number): string {
  const value = Math.max(0, milliseconds)
  const minutes = Math.floor(value / 60_000)
  const seconds = Math.floor((value % 60_000) / 1000)
  const fraction = value % 1000
  return `[${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}.${String(fraction).padStart(3, '0')}]`
}

function wordTimestamp(milliseconds: number): string {
  const value = Math.max(0, milliseconds)
  const minutes = Math.floor(value / 60_000)
  const seconds = (value % 60_000) / 1000
  return `${String(minutes).padStart(2, '0')}:${seconds.toFixed(3).padStart(6, '0')}`
}

export function parseQsLyric(value: unknown, empty: Lyric): Lyric {
  const lyric = record(value)
  if (!lyric) return { ...empty }
  const content = fieldText(lyric, 'content').replace(/\r\n?/g, '\n').trim()
  const translations = lyric.translations
  const trans = translateText(translations, ['cn', 'zh', 'zh-Hans', 'zh_cn'])
  const roma = translateText(translations, ['roma', 'romaji', 'pinyin'])
  if (!content) return { ...empty, trans, roma }

  const lines = content.split('\n')
  const type = fieldText(lyric, 'type').toLowerCase()
  if (type !== 'krc' && !lines.some((line) => KRC_LINE.test(line.trim()))) {
    return { ...empty, lrc: content, trans, roma }
  }

  const lrc: string[] = []
  const wordLrc: string[] = []
  let hasWordTiming = false
  for (const rawLine of lines) {
    const line = rawLine.trim()
    const match = KRC_LINE.exec(line)
    if (!match) continue
    const start = Number(match[1])
    const lineDuration = Number(match[2])
    const rest = line.slice(match[0].length)
    let plain = ''
    let timed = ''
    let lastEnd = start
    let hasWords = false
    KRC_WORD.lastIndex = 0
    let wordMatch: RegExpExecArray | null
    while ((wordMatch = KRC_WORD.exec(rest))) {
      hasWords = true
      const wordStart = start + Number(wordMatch[1])
      const duration = Number(wordMatch[2])
      const word = wordMatch[3]
      plain += word
      timed += `<${wordTimestamp(wordStart)}>${word}`
      lastEnd = wordStart + duration
    }
    if (!hasWords) {
      plain = rest
      timed = rest
    } else {
      hasWordTiming = true
      timed += `<${wordTimestamp(Math.max(lastEnd, start + lineDuration))}>`
    }
    const timestamp = lineTimestamp(start)
    lrc.push(timestamp + plain)
    wordLrc.push(timestamp + timed)
  }
  if (!lrc.length) return { ...empty, lrc: content, trans, roma }
  return {
    ...empty,
    lrc: lrc.join('\n'),
    trans,
    roma,
    char: hasWordTiming ? wordLrc.join('\n') : ''
  }
}

export function qsEntity(value: unknown, key: string): unknown {
  return record(value)?.[key]
}

export function qsArray(value: unknown): unknown[] {
  return list(value)
}

export function qsRecord(value: unknown): RecordValue | null {
  return record(value)
}
