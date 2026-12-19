import { randomUUID } from 'node:crypto'
import {
  EMPTY_LYRIC,
  type AlbumInfoResult,
  type AlbumSearchResult,
  type ArtistInfoResult,
  type ArtistSearchResult,
  type Lyric,
  type MusicItem,
  type MusicListResult,
  type PlayListInfoResult,
  type PlaylistSearchResult,
  type QsMusicItem
} from '@common'
import { BaseProvider, type ProviderSearchOptions } from '../base'
import { requestRaw } from '../../net/request'
import { nativeParseQsCatalogBatch, nativeParseQsTrackBatch } from '../../native/bridge'
import { signQishui, type QishuiSignature } from './signer'
import {
  parseQsAlbum,
  parseQsArtist,
  parseQsLyric,
  parseQsPlaylist,
  parseQsTrack,
  qsArray,
  qsEntity,
  qsRecord
} from './item'

const API_HOST = 'https://api.qishui.com'
const USER_AGENT = 'LunaPC/3.9.0(573639681)'
const DEVICE_ID = '3251672758139004'
const INSTALL_ID = '3251672758143100'
const BASE_QUERY: readonly [string, string][] = [
  ['aid', '386088'],
  ['app_name', 'luna_pc'],
  ['region', 'cn'],
  ['geo_region', 'cn'],
  ['os_region', 'cn'],
  ['sim_region', ''],
  ['device_id', DEVICE_ID],
  ['cdid', ''],
  ['iid', INSTALL_ID],
  ['version_name', '3.9.0'],
  ['version_code', '30090000'],
  ['channel', 'official'],
  ['build_mode', 'master'],
  ['network_carrier', ''],
  ['ac', 'wifi'],
  ['tz_name', 'Asia/Shanghai'],
  ['resolution', ''],
  ['device_platform', 'windows'],
  ['device_type', 'Windows'],
  ['os_version', 'Windows 11 Pro for Workstations'],
  ['fp', DEVICE_ID]
]

type RecordValue = Record<string, unknown>

class LruMap<Value> {
  private readonly values = new Map<string, Value>()

  constructor(private readonly maximum: number) {}

  get(key: string): Value | undefined {
    const value = this.values.get(key)
    if (value === undefined) return undefined
    this.values.delete(key)
    this.values.set(key, value)
    return value
  }

  set(key: string, value: Value): void {
    this.values.delete(key)
    this.values.set(key, value)
    if (this.values.size > this.maximum) {
      const oldest = this.values.keys().next().value
      if (oldest !== undefined) this.values.delete(oldest)
    }
  }
}

function javaEncode(value: string): string {
  let encoded = ''
  for (const byte of Buffer.from(value, 'utf8')) {
    const character = String.fromCharCode(byte)
    if (/[A-Za-z0-9.\-*_]/.test(character)) encoded += character
    else if (byte === 32) encoded += '+'
    else encoded += `%${byte.toString(16).toUpperCase().padStart(2, '0')}`
  }
  return encoded
}

export function buildQishuiUrl(path: string, extra: readonly [string, string][] = []): string {
  const query = [...BASE_QUERY, ...extra]
    .map(([key, value]) => `${key}=${javaEncode(value)}`)
    .join('&')
  return `${API_HOST}${path}?${query}`
}

function text(value: unknown): string {
  return typeof value === 'string' || typeof value === 'number' ? String(value) : ''
}

function bool(value: unknown): boolean {
  return value === true || (typeof value === 'string' && value.toLowerCase() === 'true')
}

function requireRecord(value: unknown): RecordValue {
  const object = qsRecord(value)
  if (!object) throw new Error('汽水音乐返回了无效响应')
  const statusCode = object.status_code
  if (statusCode !== undefined && Number(statusCode) !== 0) {
    throw new Error(text(object.message) || `汽水音乐接口错误 ${text(statusCode)}`)
  }
  return object
}

function parseJson(body: string): RecordValue {
  let parsed: unknown
  try {
    parsed = JSON.parse(body)
  } catch {
    throw new Error('汽水音乐返回了无效 JSON')
  }
  return requireRecord(parsed)
}

function resultGroup(response: RecordValue): RecordValue | null {
  return qsRecord(qsArray(response.result_groups)[0])
}

function trackFromSearchEntry(value: unknown): unknown {
  const entity = qsEntity(value, 'entity')
  return qsEntity(entity, 'track')
}

function catalogFromSearchEntry(value: unknown, key: 'album' | 'artist' | 'playlist'): unknown {
  return qsEntity(qsEntity(value, 'entity'), key)
}

async function parseTracks(values: unknown[]): Promise<QsMusicItem[]> {
  if (values.length > 1_000 || Buffer.byteLength(JSON.stringify(values)) > 8 * 1024 * 1024) {
    throw new Error('汽水音乐歌曲页超过处理上限')
  }
  const native = await nativeParseQsTrackBatch<QsMusicItem>(values)
  if (native) return native
  const items: QsMusicItem[] = []
  for (const value of values) {
    try {
      const item = parseQsTrack(value)
      if (item) items.push(item)
    } catch {
      // Skip malformed rows without discarding valid entries from the page.
    }
  }
  return items
}

async function parseCatalogs<T extends object>(
  kind: 'album' | 'artist' | 'playlist',
  values: unknown[],
  parser: (value: unknown) => T | null
): Promise<T[]> {
  if (values.length > 1_000 || Buffer.byteLength(JSON.stringify(values)) > 8 * 1024 * 1024) {
    throw new Error('汽水音乐目录页超过处理上限')
  }
  const native = await nativeParseQsCatalogBatch<T>(kind, values)
  if (native) return native
  const items: T[] = []
  for (const value of values) {
    try {
      const item = parser(value)
      if (item) items.push(item)
    } catch {
      // Skip malformed rows while preserving valid catalog entries.
    }
  }
  return items
}

function trackFromPlaylistEntry(value: unknown): unknown {
  const entity = qsEntity(value, 'entity')
  const wrapper = qsEntity(entity, 'track_wrapper')
  return qsEntity(wrapper, 'track') ?? qsEntity(entity, 'track')
}

function isValidId(value: string): boolean {
  return /^\d+$/.test(value)
}

function directPlaylistId(value: string): string | undefined {
  for (const pattern of [/[?&]playlist_id=(\d+)/, /\/playlists?\/(\d+)/, /[?&]id=(\d{6,})/]) {
    const id = pattern.exec(value)?.[1]
    if (id) return id
  }
  return undefined
}

export class QsProvider extends BaseProvider {
  readonly source = 'qs' as const
  readonly displayName = '汽水音乐'

  private readonly pageCursors = new LruMap<string>(256)
  private readonly searchIds = new LruMap<string>(128)

  constructor(
    private readonly signer: typeof signQishui = signQishui,
    private readonly send: typeof requestRaw = requestRaw
  ) {
    super()
  }

  async search(
    keyword: string,
    page = 0,
    size = 20,
    options?: ProviderSearchOptions
  ): Promise<MusicListResult> {
    const query = keyword.trim()
    if (!query) return this.emptyList(page, size)
    try {
      const group = await this.searchGroup('track', query, page, size)
      if (!group) return this.emptyList(page, size)
      const items = await parseTracks(qsArray(group.data).map(trackFromSearchEntry))
      const hasMore = bool(group.has_more)
      this.rememberNextCursor('search_track', query, page, text(group.next_cursor), hasMore, size)
      return {
        source: this.source,
        hasNext: hasMore && items.length > 0,
        page,
        size,
        result: items
      }
    } catch (error) {
      if (options?.throwOnError) throw searchError('歌曲', error)
      return this.failedSongSearch(page, size)
    }
  }

  async searchPlaylist(keyword: string, page = 0, size = 20): Promise<PlaylistSearchResult> {
    const query = keyword.trim()
    if (!query) return this.emptyPage(page, size)
    const group = await this.searchGroup('playlist', query, page, size)
    if (!group) return this.emptyPage(page, size)
    const result = await parseCatalogs(
      'playlist',
      qsArray(group.data).map((entry) => catalogFromSearchEntry(entry, 'playlist')),
      parseQsPlaylist
    )
    const hasMore = bool(group.has_more)
    this.rememberNextCursor('search_playlist', query, page, text(group.next_cursor), hasMore, size)
    return { source: this.source, hasNext: hasMore && result.length > 0, page, size, result }
  }

  async searchAlbum(
    keyword: string,
    page = 0,
    size = 20,
    options?: ProviderSearchOptions
  ): Promise<AlbumSearchResult> {
    const query = keyword.trim()
    if (!query) return this.emptyPage(page, size)
    try {
      const group = await this.searchGroup('album', query, page, size)
      if (!group) return this.emptyPage(page, size)
      const result = await parseCatalogs(
        'album',
        qsArray(group.data).map((entry) => catalogFromSearchEntry(entry, 'album')),
        parseQsAlbum
      )
      const hasMore = bool(group.has_more)
      this.rememberNextCursor('search_album', query, page, text(group.next_cursor), hasMore, size)
      return { source: this.source, hasNext: hasMore && result.length > 0, page, size, result }
    } catch (error) {
      if (options?.throwOnError) throw searchError('专辑', error)
      return this.failedCatalogSearch('专辑', page, size)
    }
  }

  async searchArtist(
    keyword: string,
    page = 0,
    size = 20,
    options?: ProviderSearchOptions
  ): Promise<ArtistSearchResult> {
    const query = keyword.trim()
    if (!query) return this.emptyPage(page, size)
    try {
      const group = await this.searchGroup('artist', query, page, size)
      if (!group) return this.emptyPage(page, size)
      const result = await parseCatalogs(
        'artist',
        qsArray(group.data).map((entry) => catalogFromSearchEntry(entry, 'artist')),
        parseQsArtist
      )
      const hasMore = bool(group.has_more)
      this.rememberNextCursor('search_artist', query, page, text(group.next_cursor), hasMore, size)
      return { source: this.source, hasNext: hasMore && result.length > 0, page, size, result }
    } catch (error) {
      if (options?.throwOnError) throw searchError('歌手', error)
      return this.failedCatalogSearch('歌手', page, size)
    }
  }

  async getSearchTip(keyword: string): Promise<string[]> {
    const query = keyword.trim()
    if (!query) return []
    try {
      const response = await this.getJson('/luna/pc/sug', [
        ['q', query],
        ['sug_scene', 'main'],
        ['sug_search_id', randomUUID()]
      ])
      return [
        ...new Set(
          qsArray(response.sugs)
            .map((entry) => text(qsEntity(entry, 'suggestion')))
            .filter(Boolean)
        )
      ]
    } catch {
      return []
    }
  }

  async getAlbumInfo(albumId: string): Promise<AlbumInfoResult | null> {
    const id = albumId.trim()
    if (!isValidId(id)) return null
    try {
      const response = await this.getJson(`/luna/pc/albums/${id}`, [['ignore_tracks', 'true']])
      return parseQsAlbum(response.album_info)
    } catch {
      return null
    }
  }

  async getAlbumSongs(albumId: string, _page = 0, _size = 30): Promise<MusicListResult> {
    const id = albumId.trim()
    if (!isValidId(id)) return this.emptyList(_page, _size)
    try {
      const response = await this.getJson(`/luna/pc/albums/${id}`, [['ignore_tracks', 'false']])
      const result = await parseTracks(qsArray(response.tracks))
      return {
        source: this.source,
        hasNext: false,
        page: 0,
        size: Math.max(result.length, 1),
        result
      }
    } catch {
      return this.emptyList(_page, _size)
    }
  }

  async getArtistInfo(artistId: string): Promise<ArtistInfoResult | null> {
    const id = artistId.trim()
    if (!isValidId(id)) return null
    try {
      const response = await this.getJson(`/luna/pc/artists/${id}`)
      return parseQsArtist(response.artist_info)
    } catch {
      return null
    }
  }

  async getArtistSongs(artistId: string, page = 0, size = 30): Promise<MusicListResult> {
    const id = artistId.trim()
    if (!isValidId(id)) return this.emptyList(page, size)
    try {
      const cursor = this.cursorFor('artist_tracks', id, page, size)
      const response = await this.getJson(`/luna/pc/artists/${id}/tracks`, [
        ['cursor', cursor],
        ['count', String(size)]
      ])
      const result = await parseTracks(qsArray(response.tracks))
      const hasMore = bool(response.has_more)
      this.rememberNextCursor('artist_tracks', id, page, text(response.next_cursor), hasMore, size)
      return { source: this.source, hasNext: hasMore && result.length > 0, page, size, result }
    } catch {
      return this.emptyList(page, size)
    }
  }

  supportsArtistAlbums(): boolean {
    return true
  }

  async getArtistAlbums(artistId: string, page = 0, size = 30): Promise<AlbumSearchResult> {
    const id = artistId.trim()
    if (!isValidId(id)) return this.emptyPage(page, size)
    try {
      const cursor = this.cursorFor('artist_albums', id, page, size)
      const response = await this.getJson(`/luna/pc/artists/${id}/albums`, [
        ['cursor', cursor],
        ['count', String(size)]
      ])
      const result = await parseCatalogs('album', qsArray(response.albums), parseQsAlbum)
      const hasMore = bool(response.has_more)
      this.rememberNextCursor('artist_albums', id, page, text(response.next_cursor), hasMore, size)
      return { source: this.source, hasNext: hasMore && result.length > 0, page, size, result }
    } catch {
      return this.emptyPage(page, size)
    }
  }

  async getPlayListInfo(input: string): Promise<PlayListInfoResult | null> {
    const id = await this.extractPlaylistId(input)
    if (!id) return null
    try {
      const response = await this.getJson('/luna/pc/playlist/detail', [
        ['playlist_id', id],
        ['cursor', '0'],
        ['count', '1']
      ])
      return parseQsPlaylist(response.playlist)
    } catch {
      return null
    }
  }

  async getPlayListSongs(input: string, page = 0, size = 30): Promise<MusicListResult> {
    const id = await this.extractPlaylistId(input)
    if (!id) return this.emptyList(page, size)
    try {
      const cursor = this.cursorFor('playlist_tracks', id, page, size)
      const response = await this.getJson('/luna/pc/playlist/detail', [
        ['playlist_id', id],
        ['cursor', cursor],
        ['count', String(size)]
      ])
      const result = await parseTracks(
        qsArray(response.media_resources).map(trackFromPlaylistEntry)
      )
      const hasMore = bool(response.has_more)
      this.rememberNextCursor(
        'playlist_tracks',
        id,
        page,
        text(response.next_cursor),
        hasMore,
        size
      )
      return {
        source: this.source,
        hasNext: hasMore && result.length > 0,
        page,
        size,
        result
      }
    } catch {
      return this.emptyList(page, size)
    }
  }

  async getLyric(item: MusicItem): Promise<Lyric> {
    if (item.type !== 'qs' || !item.trackId) return { ...EMPTY_LYRIC }
    const body = JSON.stringify({
      track_id: item.trackId,
      media_type: 'track',
      queue_type: 'search',
      scene_name: 'search'
    })
    try {
      const response = await this.postJson('/luna/pc/track_v2', body)
      return parseQsLyric(response.lyric, EMPTY_LYRIC)
    } catch {
      return { ...EMPTY_LYRIC }
    }
  }

  private async searchGroup(
    type: 'track' | 'playlist' | 'album' | 'artist',
    keyword: string,
    page: number,
    size: number
  ): Promise<RecordValue | null> {
    const scope = `search_${type}`
    const cursor = this.cursorFor(scope, keyword, page, size)
    const searchIdKey = `${scope}:${keyword}`
    let searchId = page > 0 ? this.searchIds.get(searchIdKey) : undefined
    if (!searchId) {
      searchId = randomUUID()
      this.searchIds.set(searchIdKey, searchId)
    }
    const response = await this.getJson(`/luna/pc/search/${type}`, [
      ['q', keyword],
      ['cursor', cursor],
      ['search_id', searchId],
      ['search_method', 'input'],
      ['debug_params', ''],
      ['from_search_id', ''],
      ['search_scene', '']
    ])
    const group = resultGroup(response)
    return group
  }

  private cursorFor(scope: string, key: string, page: number, size: number): string {
    if (page <= 0) return '0'
    return this.pageCursors.get(`${scope}:${key}:${page}:${size}`) ?? String(page * size)
  }

  private rememberNextCursor(
    scope: string,
    key: string,
    page: number,
    nextCursor: string,
    hasMore: boolean,
    size: number
  ): void {
    if (hasMore && nextCursor) {
      this.pageCursors.set(`${scope}:${key}:${page + 1}:${size}`, nextCursor)
    }
  }

  private async getJson(
    path: string,
    extra: readonly [string, string][] = []
  ): Promise<RecordValue> {
    return this.requestJson(buildQishuiUrl(path, extra))
  }

  private async postJson(path: string, body: string): Promise<RecordValue> {
    return this.requestJson(buildQishuiUrl(path), body)
  }

  private async requestJson(url: string, body = ''): Promise<RecordValue> {
    const signature: QishuiSignature | null = this.signer(url, body)
    if (!signature) throw new Error('汽水音乐签名不可用')
    const isPost = body.length > 0
    const headers: Record<string, string> = {
      'x-helios': signature.xHelios,
      'x-medusa': signature.xMedusa,
      'User-Agent': USER_AGENT,
      'x-luna-background-type': 'foreground',
      'x-luna-is-background-req': '0',
      'x-luna-is-local-user': '1'
    }
    if (isPost) {
      headers['x-ss-stub'] = signature.xSsStub
      headers['Content-Type'] = 'application/json; charset=utf-8'
    }
    const response = await this.send(url, {
      method: isPost ? 'POST' : 'GET',
      headers,
      body: isPost ? body : undefined
    })
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined)
      throw new Error(`汽水音乐请求失败 (${response.status})`)
    }
    return parseJson(await response.text())
  }

  private async extractPlaylistId(input: string): Promise<string | undefined> {
    const value = input.trim()
    if (!value) return undefined
    if (/^\d{6,}$/.test(value)) return value
    const direct = directPlaylistId(value)
    if (direct) return direct
    const shareUrl = /https?:\/\/\S+/.exec(value)?.[0]
    if (!shareUrl) return undefined
    try {
      const response = await this.send(shareUrl, { headers: { 'User-Agent': USER_AGENT } })
      const finalUrl = response.url
      await response.body?.cancel().catch(() => undefined)
      return directPlaylistId(finalUrl)
    } catch {
      return undefined
    }
  }
}

function searchError(kind: string, error: unknown): Error {
  const detail = error instanceof Error ? error.message : String(error)
  return new Error(`汽水音乐暂时无法搜索${kind}，请稍后重试（${detail}）`)
}
