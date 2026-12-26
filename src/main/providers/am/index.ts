import {
  EMPTY_LYRIC,
  type AlbumInfoResult,
  type AlbumSearchResult,
  type AppleMusicItem,
  type ArtistInfoResult,
  type ArtistSearchResult,
  type Lyric,
  type MusicItem,
  type MusicListResult
} from '@common'
import { BaseProvider } from '../base'
import { readAlbumDiscs } from '../albumDiscs'
import { MAX_TTML_BYTES } from '../../lyric/ttmlElrc'
import { tryAmPost, type AmResponse } from './api'
import { parseAppleAlbum, parseAppleArtist, parseAppleSong } from './item'
import { catalogPage, lookupAppleCatalog, searchAppleCatalog } from './publicCatalog'

function pageData(response: AmResponse | null): unknown[] {
  return Array.isArray(response?.data) ? response.data : []
}

function isAppleSong(item: AppleMusicItem | null): item is AppleMusicItem {
  return item !== null
}

export class AmProvider extends BaseProvider {
  readonly source = 'am' as const
  readonly displayName = 'Apple Music'

  async search(keyword: string, page = 0, size = 20): Promise<MusicListResult> {
    const response = await this.searchCatalog(keyword, 'song', page, size)
    return {
      source: this.source,
      hasNext: !!response?.hasNext,
      page,
      size,
      result: pageData(response).map(parseAppleSong).filter(isAppleSong)
    }
  }

  async searchAlbum(keyword: string, page = 0, size = 20): Promise<AlbumSearchResult> {
    const response = await this.searchCatalog(keyword, 'album', page, size)
    return {
      source: this.source,
      hasNext: !!response?.hasNext,
      page,
      size,
      result: pageData(response)
        .map(parseAppleAlbum)
        .filter((item): item is AlbumInfoResult => !!item)
    }
  }

  async searchArtist(keyword: string, page = 0, size = 20): Promise<ArtistSearchResult> {
    const response = await this.searchCatalog(keyword, 'artist', page, size)
    return {
      source: this.source,
      hasNext: !!response?.hasNext,
      page,
      size,
      result: pageData(response)
        .map(parseAppleArtist)
        .filter((item): item is ArtistInfoResult => !!item)
    }
  }

  private async searchCatalog(
    keyword: string,
    type: 'song' | 'album' | 'artist',
    page: number,
    size: number
  ): Promise<AmResponse> {
    const response = await tryAmPost('/music/search', {
      source: this.source,
      keyword,
      type,
      page: page + 1,
      limit: size
    })
    return response ?? searchAppleCatalog(keyword, type, page, size)
  }

  async getAlbumInfo(id: string): Promise<AlbumInfoResult | null> {
    const response = await this.fetchAlbum(id, 0, 1)
    return parseAppleAlbum(
      response?.info ?? (await lookupAppleCatalog(id, 'album').catch(() => null))?.info
    )
  }

  async getAlbumSongs(id: string, page = 0, size = 100): Promise<MusicListResult> {
    const songs: AppleMusicItem[] = []
    let discs: MusicListResult['discs']
    const first = await this.fetchAlbum(id, page, size)
    if (!first) {
      const publicAlbum = await lookupAppleCatalog(id, 'album', 'song').catch(() => null)
      songs.push(
        ...pageData(publicAlbum)
          .slice(page * size)
          .map(parseAppleSong)
          .filter(isAppleSong)
      )
    } else {
      let response: AmResponse | null = first
      let allRowsParsed = true
      for (let count = 0; response && count < 50; count++) {
        const rows = pageData(response)
        const parsed = rows.map(parseAppleSong).filter(isAppleSong)
        allRowsParsed &&= parsed.length === rows.length
        songs.push(...parsed)
        if (!response.hasNext) {
          if (page === 0 && allRowsParsed) {
            discs =
              readAlbumDiscs(response.discs, songs.length) ?? readAlbumDiscs(first.discs, songs.length)
          }
          break
        }
        if (count === 49) break
        response = await this.fetchAlbum(id, page + count + 1, size)
      }
    }

    return {
      source: this.source,
      hasNext: false,
      page,
      size: songs.length,
      result: songs,
      discs
    }
  }

  private fetchAlbum(id: string, page: number, size: number): Promise<AmResponse | null> {
    return tryAmPost('/music/album', {
      source: this.source,
      musicId: id,
      page: page + 1,
      limit: size
    })
  }

  async getArtistInfo(id: string): Promise<ArtistInfoResult | null> {
    const response = await this.fetchArtist(id, 'songs', 0, 1, true)
    return parseAppleArtist(response?.info)
  }

  async getArtistSongs(id: string, page = 0, size = 30): Promise<MusicListResult> {
    const response = await this.fetchArtist(id, 'songs', page, size)
    return {
      source: this.source,
      hasNext: !!response?.hasNext,
      page,
      size,
      result: pageData(response).map(parseAppleSong).filter(isAppleSong)
    }
  }

  supportsArtistAlbums(): boolean {
    return true
  }

  async getArtistAlbums(id: string, page = 0, size = 30): Promise<AlbumSearchResult> {
    const response = await this.fetchArtist(id, 'albums', page, size)
    return {
      source: this.source,
      hasNext: !!response?.hasNext,
      page,
      size,
      result: pageData(response)
        .map(parseAppleAlbum)
        .filter((item): item is AlbumInfoResult => !!item)
    }
  }

  private async fetchArtist(
    id: string,
    view: 'songs' | 'albums',
    page: number,
    size: number,
    infoOnly = false
  ): Promise<AmResponse | null> {
    const upstream = await tryAmPost('/music/artist', {
      source: this.source,
      musicId: id,
      view,
      page: page + 1,
      limit: size
    })
    if (upstream) return upstream
    const artist = await lookupAppleCatalog(
      id,
      'artist',
      infoOnly ? undefined : view === 'songs' ? 'song' : 'album'
    ).catch(() => null)
    return artist ? { info: artist.info, ...catalogPage(artist.data, page, size) } : null
  }

  async getLyric(item: MusicItem): Promise<Lyric> {
    if (item.type !== 'am') return { ...EMPTY_LYRIC }
    const response = await tryAmPost('/music/lyric', {
      source: this.source,
      musicId: String(item.id)
    })
    const data = response?.data as Record<string, unknown> | undefined
    if (!data) return { ...EMPTY_LYRIC }
    const ttml = typeof data.ttml === 'string' ? data.ttml : ''
    return {
      lrc: typeof data.lyric === 'string' ? data.lyric : '',
      trans: typeof data.trans === 'string' ? data.trans : '',
      roma: typeof data.roma === 'string' ? data.roma : '',
      char: typeof data.chase === 'string' ? data.chase : '',
      chroma: typeof data.chroma === 'string' ? data.chroma : '',
      phonetic: '',
      ttml: Buffer.byteLength(ttml) <= MAX_TTML_BYTES ? ttml : ''
    }
  }
}
