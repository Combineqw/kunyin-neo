import { getMusicItemKey, type MusicItem, type MusicSource } from '../../common/types/music'
import { normalizeMusicText } from '../modules/local-music/match'
import type { BaseProvider } from './base'
import { regionalSearchVariants, simplifyChinese } from './regionalSearch'

const SEARCH_SIZE = 15
const MAX_SEARCH_QUERIES = 12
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
const RECORDING_LANGUAGE =
  /\s+((?:[国國][语語]|普通[话話]|[华華][语語]|[粤粵][语語]|[广廣][东東][话話]?)(?:版|版本)?|(?:mandarin|cantonese)(?:\s+(?:chinese\s+)?version)?)$/iu

// Published catalog names, used only as whole artist credits.
const ARTIST_NAMES = [
  ['陈奕迅', 'Eason Chan'],
  ['周杰伦', 'Jay Chou'],
  ['王菲', 'Faye Wong'],
  ['邓紫棋', 'G.E.M.'],
  ['林俊杰', 'JJ Lin'],
  ['蔡依林', 'Jolin Tsai'],
  ['张惠妹', 'A-Mei']
]

const ARTIST_ALIASES = new Map(
  ARTIST_NAMES.flatMap((names) => {
    const key = normalize(names[0])
    return names.map((name) => [normalize(name), { key, names }] as const)
  })
)

// Titles and album evidence here are scoped to the exact credited artist.
const TRACK_NAMES = [
  {
    artist: '陈奕迅',
    names: ['K歌之王'],
    albumVersions: [
      {
        titles: ['反正是我', '你的陈奕迅国语精选', '陈奕迅 国语精选', 'Eason Chan Mandarin Collection'],
        language: 'mandarin'
      },
      {
        titles: ['打得火热', '陈奕迅 广东精选', 'Eason Chan (Cantonese Collection)'],
        language: 'cantonese'
      }
    ]
  },
  {
    artist: '邓紫棋',
    names: [
      '光年之外',
      'Light Years Away',
      '光年之外 (電影《Passengers》中國區主題曲)',
      'Light Years Away (Theme from Movie "Passengers")'
    ]
  }
] as const

const TITLE_ALIASES = new Map(
  TRACK_NAMES.flatMap((track) => {
    const artist = normalize(track.artist)
    const key = normalize(track.names[0])
    const albumVersions = new Map<string, string>()
    if ('albumVersions' in track) {
      for (const { titles, language } of track.albumVersions) {
        for (const title of titles) albumVersions.set(normalize(title), language)
      }
    }
    return track.names.map(
      (title) => [trackAliasKey(artist, normalize(title)), { key, names: track.names, albumVersions }] as const
    )
  })
)

function normalize(value: string): string {
  return normalizeMusicText(simplifyChinese(value.normalize('NFC')))
}

function trackAliasKey(artist: string, title: string): string {
  return `${artist}:${title}`
}

function normalizeLanguage(label: string): string {
  if (/^(?:国|国语|普通话|华语|mandarin)(?:版|版本|\s+(?:chinese\s+)?version)?$/u.test(label))
    return 'mandarin'
  if (/^(?:粤|粤语|广东|广东话|cantonese)(?:版|版本|\s+(?:chinese\s+)?version)?$/u.test(label))
    return 'cantonese'
  return ''
}

function normalizeVersion(value: string): string {
  const label = simplifyChinese(value.normalize('NFKC').trim().toLowerCase())
  const language = normalizeLanguage(label)
  if (language) return language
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
    case '纯音乐':
      return 'instrumental'
    default:
      return VERSION_MARKER.test(label) ? normalize(label) : ''
  }
}

interface TrackMetadata {
  title: string
  lead: string
  artistKey: string
  artistNames: readonly string[]
  titleNames: readonly string[]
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
  // Some catalogs leave the full language label unbracketed after the title.
  const bareLanguage = RECORDING_LANGUAGE.exec(title)
  if (bareLanguage) {
    const language = normalizeLanguage(simplifyChinese(bareLanguage[1].toLowerCase()))
    if (language) {
      versions.push(language)
      title = title.slice(0, bareLanguage.index).trim()
    }
  }
  const inlineCredit = INLINE_FEAT.exec(title)
  if (inlineCredit) {
    credits.push(inlineCredit[1])
    title = title.slice(0, inlineCredit.index).trim()
  }
  const album = typeof item.album === 'string' ? item.album.trim() : ''
  // Catalogs sometimes put the live recording marker only on the album.
  if (
    !versions.some((version) => version.startsWith('live')) &&
    LIVE_ALBUM.test(simplifyChinese(album.toLowerCase()))
  ) {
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
        .map((credit) => {
          const key = normalize(credit)
          return ARTIST_ALIASES.get(key)?.key ?? key
        })
    )
    .filter((name) => name && !UNKNOWN_ARTISTS.has(name))
  const lead = names[0]?.split(ARTIST_SEPARATOR)[0]?.trim() ?? ''
  const artistKey = [...new Set(artists)].sort().join('|')
  const titleKey = normalize(title)
  const alias = TITLE_ALIASES.get(trackAliasKey(artistKey, titleKey))
  const albumName = album.replace(/\s*[-–—]\s*(?:single|ep)$/iu, '')
  const albumSuffix = BRACKETED_SUFFIX.exec(albumName)
  const albumLanguage = albumSuffix
    ? normalizeLanguage(simplifyChinese(albumSuffix[1].normalize('NFKC').trim().toLowerCase()))
    : ''
  const albumKey = normalize(
    albumLanguage && albumSuffix ? albumName.slice(0, albumSuffix.index) : albumName
  )
  const recording = alias?.albumVersions.get(albumKey)
  if (recording && !versions.includes(recording)) {
    versions.push(recording)
  }
  const artistNames = ARTIST_ALIASES.get(normalize(lead))?.names ?? []
  return {
    title,
    lead,
    artistKey,
    artistNames,
    titleNames: alias?.names ?? [],
    titleKey: alias?.key ?? titleKey,
    version: [...new Set(versions)].sort().join('|'),
    album: albumKey,
    duration: Number.isFinite(item.duration) && item.duration > 0 ? item.duration : 0
  }
}

function searchKeywords(item: MusicItem, wanted: TrackMetadata): string[] {
  const fullTitle = item.title.trim()
  const keywords = new Set<string>()
  const add = (title: string, artist = ''): void => {
    for (const form of regionalSearchVariants([title, artist].join(' ').trim())) keywords.add(form)
  }

  // Search title plus credit first. An unqualified title has more unrelated results.
  add(fullTitle, wanted.lead)
  if (wanted.version.includes('mandarin')) {
    add(`${wanted.title} 国语`, wanted.lead)
  } else if (wanted.version.includes('cantonese')) {
    add(`${wanted.title} 粤语`, wanted.lead)
  }
  if (fullTitle !== wanted.title || /\p{Script=Han}/u.test(fullTitle)) add(wanted.title, wanted.lead)
  for (const alias of wanted.artistNames) {
    if (normalize(alias) !== normalize(wanted.lead)) add(wanted.title, alias)
  }
  for (const title of wanted.titleNames) {
    if (normalize(title) === normalize(wanted.title)) continue
    const preferredArtist = /\p{Script=Han}/u.test(title)
      ? wanted.artistNames.find((name) => /\p{Script=Han}/u.test(name))
      : wanted.artistNames.find((name) => !/\p{Script=Han}/u.test(name))
    add(title, preferredArtist ?? wanted.lead)
  }
  const titleOnly = regionalSearchVariants(wanted.title).filter((keyword) => !keywords.has(keyword))
  const qualified = [...keywords].slice(0, MAX_SEARCH_QUERIES - titleOnly.length)
  return [...qualified, ...titleOnly]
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
    const candidates = new Map<string, MusicItem>()
    for (const keyword of searchKeywords(item, wanted)) {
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
