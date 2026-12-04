import OpenCC from 'opencc-js/t2cn'
import { getMusicItemKey, type MusicItem, type MusicSource } from '../../common/types/music'
import { normalizeMusicText } from '../modules/local-music/match'
import type { BaseProvider } from './base'

const toSimplified = OpenCC.Converter({ from: 'hk', to: 'cn' })
const SEARCH_SIZE = 15
const CACHE_SIZE = 512
const CACHE_TTL = 30 * 60 * 1000
const BRACKETED_SUFFIX = /\s*[(（[【［]([^()（）[\]【】［］]+)[)）\]】］]$/u
const DASHED_SUFFIX = /\s+[-–—]\s+(.+)$/u
const FEAT_CREDIT = /^(?:feat(?:uring)?|ft)\.?\s+(.+)$/iu
const INLINE_FEAT = /\s+(?:feat(?:uring)?|ft)\.?\s+(.+)$/iu
const ARTIST_SEPARATOR = /\s*(?:[、/,，＆&]|\bfeat(?:uring)?\.?\s+|\bft\.?\s+)\s*/iu
const VERSION_MARKER =
  /\b(?:live|remix(?:ed)?|mix|cover|acoustic|unplugged|instrumental|karaoke|demo|edit|remaster(?:ed)?|version|sped up|slowed|mono|stereo|re-recorded|tv size)\b|现场|演唱会|翻唱|混音|伴奏|纯音乐|版$|重制|重录/u
const LIVE_ALBUM = /^live(?:$|\s+(?:at|from|in|on)\b)|演唱会|现场录音|现场专辑/u
const UNKNOWN_ARTISTS = new Set(['unknown', '未知', '未知歌手'])

function normalize(value: string): string {
  return normalizeMusicText(toSimplified(value.normalize('NFC')))
}

function normalizeVersion(value: string): string {
  const label = toSimplified(value.normalize('NFKC').trim().toLowerCase())
  switch (label) {
    case 'live':
    case '现场':
    case '现场版':
      return 'live'
    case 'cover':
    case '翻唱':
    case '翻唱版':
      return 'cover'
    case 'remix':
    case '混音':
    case '混音版':
      return 'remix'
    case 'instrumental':
    case '伴奏':
    case '伴奏版':
      return 'instrumental'
    default:
      return VERSION_MARKER.test(label) ? normalize(label) : ''
  }
}

interface TrackMetadata {
  title: string
  lead: string
  artistKey: string
  titleKey: string
  version: string
  album: string
  duration: number
}

function describeTrack(item: MusicItem): TrackMetadata {
  let title = typeof item.title === 'string' ? item.title.trim() : ''
  const credits: string[] = []
  const versions: string[] = []
  let suffix = BRACKETED_SUFFIX.exec(title) ?? DASHED_SUFFIX.exec(title)
  while (suffix) {
    const label = suffix[1].trim()
    const credit = FEAT_CREDIT.exec(label)
    if (credit) credits.push(credit[1])
    else {
      const version = normalizeVersion(label)
      if (!version) break
      versions.push(version)
    }
    title = title.slice(0, suffix.index).trim()
    suffix = BRACKETED_SUFFIX.exec(title) ?? DASHED_SUFFIX.exec(title)
  }
  const inlineCredit = INLINE_FEAT.exec(title)
  if (inlineCredit) {
    credits.push(inlineCredit[1])
    title = title.slice(0, inlineCredit.index).trim()
  }
  const album = typeof item.album === 'string' ? item.album.trim() : ''
  // Catalogs sometimes put the live recording marker only on the album.
  if (!versions.length && LIVE_ALBUM.test(toSimplified(album.toLowerCase()))) {
    versions.push('live')
  }

  const singers = item.singers?.map(({ name }) => name.trim()).filter(Boolean) ?? []
  const artist = typeof item.artist === 'string' ? item.artist.trim() : ''
  const names = singers.length > 1 ? singers : [artist || singers[0] || '']
  const artists = [...names, ...credits]
    .flatMap((name) =>
      name
        .replace(/\s+(?:and|与|和)\s+/giu, ' & ')
        .split(ARTIST_SEPARATOR)
        .map(normalize)
    )
    .filter((name) => name && !UNKNOWN_ARTISTS.has(name))
  const lead = names[0]?.split(ARTIST_SEPARATOR)[0]?.trim() ?? ''
  return {
    title,
    lead,
    artistKey: [...new Set(artists)].sort().join('|'),
    titleKey: normalize(title),
    version: versions.sort().join('|'),
    album: normalize(album.replace(/\s*[-–—]\s*(?:single|ep)$/iu, '')),
    duration: Number.isFinite(item.duration) && item.duration > 0 ? item.duration : 0
  }
}

function providerTrackKey(track: MusicItem): string {
  if ((track.type === 'qq' || track.type === 'joox') && track.mid) {
    return track.type + '_' + track.mid
  }
  return getMusicItemKey(track)
}

function chooseTrack(wanted: TrackMetadata, candidates: Iterable<MusicItem>): MusicItem | null {
  const matches: Array<{ candidate: MusicItem; sameAlbum: boolean; difference: number }> = []
  const tolerance = Math.min(5_000, Math.max(1_500, wanted.duration * 0.04))
  for (const candidate of candidates) {
    const current = describeTrack(candidate)
    if (wanted.titleKey !== current.titleKey || wanted.version !== current.version) continue
    if (wanted.artistKey !== current.artistKey) continue
    const difference =
      wanted.duration && current.duration ? Math.abs(wanted.duration - current.duration) : Infinity
    if (Number.isFinite(difference) && difference > tolerance) continue
    matches.push({
      candidate,
      sameAlbum: Boolean(wanted.album && wanted.album === current.album),
      difference
    })
  }
  matches.sort(
    (a, b) =>
      Number(Number.isFinite(b.difference)) - Number(Number.isFinite(a.difference)) ||
      Number(b.sameAlbum) - Number(a.sameAlbum) ||
      a.difference - b.difference
  )
  const [best, ...alternatives] = matches
  if (!best) return null
  const ambiguous = alternatives.some((other) => {
    if (best.sameAlbum !== other.sameAlbum) return false
    if (!Number.isFinite(best.difference)) return true
    // Near-identical runtimes can be the same recording reissued on another release.
    const sameRuntime = Math.abs(best.candidate.duration - other.candidate.duration) <= 1_500
    return !sameRuntime && other.difference - best.difference <= 1_000
  })
  if (ambiguous) return null
  return best.candidate
}

export function createPlaylistTrackMatcher(
  requireProvider: (source: MusicSource) => Pick<BaseProvider, 'search'>
): (source: MusicSource, item: MusicItem) => Promise<MusicItem | null> {
  const cache = new Map<string, { item: MusicItem; expires: number }>()
  const pending = new Map<string, Promise<MusicItem | null>>()

  async function searchTrack(
    source: MusicSource,
    item: MusicItem,
    wanted: TrackMetadata
  ): Promise<MusicItem | null> {
    const provider = requireProvider(source)
    const keywords = new Set([[item.title.trim(), wanted.lead].join(' ').trim(), wanted.title])
    const candidates = new Map<string, MusicItem>()
    for (const keyword of keywords) {
      const { result } = await provider.search(keyword, 0, SEARCH_SIZE, { throwOnError: true })
      for (const candidate of result) {
        // QQ 音乐云 uses QQ's playback item.
        if (candidate.type !== (source === 'qqc' ? 'qq' : source)) continue
        const key = providerTrackKey(candidate)
        if (!candidates.has(key)) candidates.set(key, candidate)
      }
      const match = chooseTrack(wanted, candidates.values())
      if (match) return match
    }
    return null
  }

  return async (source, item) => {
    if (!item || typeof item.title !== 'string') return null
    if (item.type === source) return item
    if (source === 'local') return null
    const wanted = describeTrack(item)
    if (!wanted.titleKey || !wanted.artistKey) return null

    const key = JSON.stringify([source, providerTrackKey(item), wanted])
    const cached = cache.get(key)
    if (cached) {
      cache.delete(key)
      if (cached.expires > Date.now()) {
        cache.set(key, cached)
        return cached.item
      }
    }
    const existing = pending.get(key)
    if (existing) return existing

    const request = searchTrack(source, item, wanted)
      .then((match) => {
        if (match) {
          cache.set(key, { item: match, expires: Date.now() + CACHE_TTL })
          const oldest = cache.keys().next().value
          if (cache.size > CACHE_SIZE && oldest !== undefined) cache.delete(oldest)
        }
        return match
      })
      .finally(() => pending.delete(key))
    pending.set(key, request)
    return request
  }
}
