/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * 酷狗音乐 Provider（移植自 KgProvider.kt）。
 * 公开接口用 kgSign 签名；search 无签名。播放走后端 getUrl（platform=kugou, musicId=hash 小写）。
 * 公开歌单无需登录。用户歌单和账户操作暂缓。歌词见 lyric.ts（Task 19）。
 */
import { createHash } from 'node:crypto'
import {
  type AlbumInfoResult,
  type AlbumSearchResult,
  type ArtistInfoResult,
  type ArtistMvItem,
  type ArtistMvResult,
  type ArtistSearchResult,
  type KugouMusicItem,
  type Lyric,
  type MusicItem,
  type MusicListResult,
  type MvQuality,
  type MvUrlResult,
  type PlayListInfoResult,
  type PlaylistSearchResult
} from '@common'
import { BaseProvider, type ProviderSearchOptions } from '../base'
import { parseSearchTracks } from '../parseSearchTracks'
import { requestJson } from '../../net/request'
import { kgSign, nowSec, signedQuery } from './sign'
import {
  cleanText,
  num,
  parseKgAlbumSong,
  parseKgAudioInfo,
  parseKgAuthorSong,
  parsePlaylistTrack,
  parseSearchItem
} from './item'
import { getKgLyric } from './lyric'

/** MV 接口的固定设备指纹（移植自 KgProvider，仅上报用） */
const KG_MV_MID = '77752093425314814852697061885572080940'
const KG_MV_DFID = '08TyVG0PFspm0LUMKk2uOiI1'
const KG_MV_UUID = '6d107aa2f28fa7dbef52d223156d79a1'

function md5Hex(text: string): string {
  return createHash('md5').update(text, 'utf-8').digest('hex')
}

/** 字节 → MB/GB 显示（MV 音质档用）。 */
function kgFormatSize(bytes: number): string {
  const mb = bytes / 1024 / 1024
  return mb >= 1024 ? `${(mb / 1024).toFixed(2)}GB` : `${mb.toFixed(1)}MB`
}

/** 清洗发行日期：`0000-…` 占位与空值归一为 undefined；数字时间戳原样透出（年份由 publishYear 解析）。 */
function kgDate(raw: unknown): string | undefined {
  if (typeof raw === 'number') return raw > 0 ? String(raw) : undefined
  const s = typeof raw === 'string' ? raw.trim() : ''
  if (!s || s.startsWith('0000')) return undefined
  return /^\d+$/.test(s) ? s : s.slice(0, 10)
}

interface KgPlaylist {
  specialid: number | string
  specialname: string
  imgurl?: string
  nickname?: string
  intro?: string
  playcount?: number
  songcount?: number
}

function parsePlaylist(entry: KgPlaylist): PlayListInfoResult | null {
  const id = String(entry?.specialid ?? '')
  const name = cleanText(entry?.specialname ?? '')
  if (!/^\d+$/.test(id) || !name) return null
  return {
    source: 'kg',
    id,
    name,
    cover: entry.imgurl?.replace('{size}', '480'),
    creator: entry.nickname,
    description: entry.intro,
    playCount: num(entry.playcount, 0),
    total: num(entry.songcount, 0)
  }
}

function extractPlaylistId(input: string): string | undefined {
  const value = input.trim()
  if (/^\d+$/.test(value)) return value
  return (
    /\/special\/single\/(\d+)\.html\b/.exec(value)?.[1] ??
    /\/plist\/list\/(\d+)(?:[/?#]|$)/.exec(value)?.[1]
  )
}

/** 每次最多 100 个 hash。网关会偶发返回空列表，仅整批无结果时重试。 */
async function fetchKgAudioInfos(hashes: string[], signal?: AbortSignal): Promise<KugouMusicItem[]> {
  const out: KugouMusicItem[] = []
  const seen = new Set<string>()
  for (let i = 0; i < hashes.length && !signal?.aborted; i += 100) {
    const batch = hashes.slice(i, i + 100)
    let rows: unknown[] = []
    for (let attempt = 0; attempt < 3 && !rows.length && !signal?.aborted; attempt++) {
      const json = await requestJson<{ error_code: number; data?: unknown[] }>(
        'http://gateway.kugou.com/v2/album_audio/audio',
        {
          method: 'POST',
          signal,
          headers: {
            'KG-THash': '13a3164',
            'KG-RC': '1',
            'KG-Fake': '0',
            'KG-RF': '00869891',
            'x-router': 'kmr.service.kugou.com'
          },
          body: {
            area_code: '1',
            show_privilege: 1,
            show_album_info: '1',
            is_publish: '',
            appid: 1005,
            clientver: 11451,
            mid: '1',
            dfid: '-',
            clienttime: Date.now(),
            key: "OIlwieks28dk2k092lksi2UIkp",
            fields: 'album_info,author_name,audio_info,ori_audio_name,base,songname',
            data: batch.map((hash) => ({ hash }))
          }
        }
      ).catch(() => null)
      if (json?.error_code === 0 && Array.isArray(json.data)) rows = json.data
    }
    if (signal?.aborted) break
    for (const row of rows) {
      const item = parseKgAudioInfo(Array.isArray(row) ? row[0] : row)
      if (!item) continue
      const key = item.audioId || item.hash
      if (seen.has(key)) continue
      seen.add(key)
      out.push(item)
    }
  }
  return out
}

export class KgProvider extends BaseProvider {
  readonly source = 'kg' as const
  readonly displayName = '酷狗音乐'

  async refreshSongs(items: MusicItem[], signal?: AbortSignal): Promise<(MusicItem | null)[]> {
    if (signal?.aborted) return items.map(() => null)
    const hashes = new Map<string, string>()
    for (const item of items) {
      if (item.type !== 'kg' || typeof item.hash !== 'string' || !item.hash) continue
      const lower = item.hash.toLowerCase()
      if (!hashes.has(lower)) hashes.set(lower, item.hash)
    }
    if (!hashes.size) return items.map(() => null)

    const fetched = await fetchKgAudioInfos([...hashes.values()], signal)
    if (signal?.aborted || !fetched.length) return items.map(() => null)
    const missing = fetched.filter((item) => !item.cover)
    for (let i = 0; i < missing.length && !signal?.aborted; i += 50) {
      await this.fetchCovers(missing.slice(i, i + 50), signal).catch(() => {})
    }
    if (signal?.aborted) return items.map(() => null)

    // 同一首歌的各音质 hash 不同；文件换版时再用相同的 audioId 匹配。
    const byHash = new Map<string, KugouMusicItem>()
    const byAudioId = new Map<string, KugouMusicItem>()
    for (const detail of fetched) {
      byHash.set(detail.hash.toLowerCase(), detail)
      for (const hash of detail.allHash ?? []) {
        if (hash) byHash.set(hash.toLowerCase(), detail)
      }
      if (detail.audioId) byAudioId.set(detail.audioId, detail)
    }
    return items.map((item) => {
      if (item.type !== 'kg' || typeof item.hash !== 'string' || !item.hash) return null
      return byHash.get(item.hash.toLowerCase()) ?? (item.audioId ? byAudioId.get(item.audioId) : undefined) ?? null
    })
  }

  async getLyric(item: MusicItem): Promise<Lyric> {
    return getKgLyric(item as KugouMusicItem)
  }

  async search(
    keyword: string,
    page = 0,
    size = 20,
    options?: ProviderSearchOptions
  ): Promise<MusicListResult> {
    const kw = encodeURIComponent(keyword).replace(/%20/g, '+')
    const url =
      `http://songsearch.kugou.com/song_search_v2?platform=AndroidFilter&iscorrection=1` +
      `&keyword=${kw}&hifiquality=0&pagesize=${size}&PrivilegeFilter=0&page=${page + 1}`
    const json = await requestJson<any>(url).catch(() => null)
    if (!json) return this.failedSongSearch(page, size, options)
    if (options?.throwOnError && !json.data) return this.failedSongSearch(page, size, options)
    const total = num(json.data?.total, 0)
    const items = await parseSearchTracks('kg', json.data?.lists ?? [], parseSearchItem)
    await this.fetchCovers(items)
    return { source: 'kg', hasNext: (page + 1) * size < total, page, size, result: items }
  }

  async getHotSearch(): Promise<string[]> {
    const url =
      'http://msearch.kugou.com/api/v3/search/hot_tab?signature=ee44edb9d7155821412d220bcaf509dd&appid=1005&clientver=10026&plat=0'
    const json = await requestJson<any>(url, {
      headers: {
        dfid: '1sLbSM0a4sRs09lSwl4Kmbi6',
        mid: '156798703528610303010610',
        clienttime: String(Date.now()),
        userid: '0'
      }
    }).catch(() => null)
    if (!json) return []
    const out: string[] = []
    for (const g of json.data?.list ?? []) {
      for (const k of g.keywords ?? []) if (k?.keyword) out.push(k.keyword)
    }
    return out
  }

  async getSearchTip(keyword: string): Promise<string[]> {
    const url = `https://searchtip.kugou.com/getSearchTip?MusicTipCount=10&keyword=${encodeURIComponent(keyword)}`
    const json = await requestJson<any>(url, {
      headers: { referer: 'https://www.kugou.com/' }
    }).catch(() => null)
    if (!json) return []
    return (json.data?.[0]?.RecordDatas ?? [])
      .map((r: any) => r?.HintInfo)
      .filter((x: any): x is string => !!x)
  }

  async searchPlaylist(keyword: string, page = 0, size = 20): Promise<PlaylistSearchResult> {
    const response = await requestJson<{
      errcode: number
      data?: { total: number; info: KgPlaylist[] }
    }>('https://msearchretry.kugou.com/api/v3/search/special', {
      query: {
        keyword,
        page: page + 1,
        pagesize: size,
        showtype: 10,
        filter: 0,
        version: 7910,
        sver: 2
      },
      timeout: 8000
    })
    if (response?.errcode !== 0 || !Array.isArray(response.data?.info)) {
      throw new Error('酷狗歌单目录暂不可用')
    }
    const result = response.data.info.map(parsePlaylist).filter((item) => item !== null)
    const total = num(response.data.total, 0)
    return { source: this.source, hasNext: (page + 1) * size < total, page, size, result }
  }

  async getPlayListInfo(input: string): Promise<PlayListInfoResult | null> {
    const id = extractPlaylistId(input)
    if (!id) return null
    const response = await requestJson<{ errcode: number; data?: KgPlaylist }>(
      'https://mobiles.kugou.com/api/v5/special/info',
      { query: { specialid: id }, timeout: 8000 }
    )
    if (response?.errcode !== 0 || !response.data) return null
    return parsePlaylist(response.data)
  }

  async getPlayListSongs(input: string, page = 0, size = 30): Promise<MusicListResult> {
    const id = extractPlaylistId(input)
    if (!id) return this.emptyList(page, size)
    const response = await requestJson<{
      errcode: number
      data?: { total: number; info: Parameters<typeof parsePlaylistTrack>[0][] }
    }>('https://mobiles.kugou.com/api/v3/special/song', {
      query: { specialid: id, page: page + 1, pagesize: size, version: 9108, area_code: 1 },
      timeout: 8000
    })
    if (response?.errcode !== 0 || !Array.isArray(response.data?.info)) {
      throw new Error('暂时无法读取酷狗歌单曲目')
    }
    const result = response.data.info.map(parsePlaylistTrack).filter((item) => item !== null)
    const total = num(response.data.total, 0)
    return { source: this.source, hasNext: (page + 1) * size < total, page, size, result }
  }

  async searchAlbum(
    keyword: string,
    page = 0,
    size = 20,
    options?: ProviderSearchOptions
  ): Promise<AlbumSearchResult> {
    const params = {
      appid: '1005',
      category: '1',
      clienttime: nowSec(),
      clientver: '20669',
      current_mixsongid: '0',
      dfid: '-',
      iscorrection: '1',
      keyword,
      mid: '-',
      page: String(page + 1),
      pagesize: String(size),
      platform: 'AndroidFilter',
      requestid: '-',
      search_source: '手动输入',
      searchsong: '0',
      sorttype: '0',
      tag: 'em',
      token: '',
      userid: '0',
      uuid: '-'
    }
    const json = await requestJson<any>(
      `https://complexsearch.kugou.com/v1/search/album?${signedQuery(params)}`
    ).catch(() => null)
    if (!json || (options?.throwOnError && !json.data))
      return this.failedCatalogSearch('专辑', page, size, options)
    const total = num(json.data?.total, 0)
    const result = (json.data?.lists ?? [])
      .map((a: any) => this.parseAlbumEntry(a))
      .filter((x: any): x is AlbumInfoResult => !!x)
    return { source: 'kg', hasNext: (page + 1) * size < total, page, size, result }
  }

  async searchArtist(
    keyword: string,
    page = 0,
    size = 20,
    options?: ProviderSearchOptions
  ): Promise<ArtistSearchResult> {
    const params = {
      appid: '1005',
      clienttime: nowSec(),
      clientver: '20669',
      current_mixsongid: '0',
      dfid: '-',
      iscorrection: '1',
      keyword,
      mid: '-',
      page: String(page + 1),
      pagesize: String(size),
      platform: 'AndroidFilter',
      requestid: '-',
      search_source: '手动输入',
      tag: 'em',
      token: '',
      userid: '0',
      uuid: '-'
    }
    const json = await requestJson<any>(
      `https://complexsearch.kugou.com/v1/search/author?${signedQuery(params)}`
    ).catch(() => null)
    if (!json || json.status !== 1) return this.failedCatalogSearch('歌手', page, size, options)
    const total = num(json.data?.total, 0)
    const result = (json.data?.lists ?? [])
      .map((a: any) => this.parseArtistEntry(a))
      .filter((x: any): x is ArtistInfoResult => !!x)
    return { source: 'kg', hasNext: (page + 1) * size < total, page, size, result }
  }

  async getAlbumSongs(albumId: string): Promise<MusicListResult> {
    const data = await this.fetchKgAlbumPayload(albumId)
    if (!data) return this.emptyList()
    const items = (data.song_data?.song_list ?? [])
      .map((s: any) => parseKgAlbumSong(s))
      .filter((x: any): x is KugouMusicItem => !!x)
    return { source: 'kg', hasNext: false, page: 0, size: items.length, result: items }
  }

  async getAlbumInfo(albumId: string): Promise<AlbumInfoResult | null> {
    const data = await this.fetchKgAlbumPayload(albumId)
    const ai = data?.album_info
    if (!ai?.album_name) return null
    return {
      source: 'kg',
      id: String(albumId),
      name: ai.album_name,
      cover: ai.sizable_cover ? String(ai.sizable_cover).replace('{size}', '480') : undefined,
      artist: ai.author_name,
      publishTime: kgDate(ai.publish_date),
      description: ai.intro ?? ai.short_intro_v2,
      total: num(data.song_data?.total, 0)
    }
  }

  async getArtistSongs(artistId: string, page = 0, size = 30): Promise<MusicListResult> {
    const data = await this.fetchKgAuthorPayload(artistId, page, size)
    if (!data) return this.emptyList(page, size)
    const total = num(data.total, 0)
    const items = (data.songs ?? [])
      .map((s: any) => parseKgAuthorSong(s))
      .filter((x: any): x is KugouMusicItem => !!x)
    return { source: 'kg', hasNext: (page + 1) * size < total, page, size, result: items }
  }

  async getArtistInfo(artistId: string): Promise<ArtistInfoResult | null> {
    const data = await this.fetchKgAuthorPayload(artistId, 0, 1)
    const info = data?.author_info
    const name = info?.singer_info?.singername ?? info?.base?.author_name
    if (!name) return null
    const avatarSrc = info.base?.avatar ?? info.singer_info?.imgurl
    return {
      source: 'kg',
      id: String(artistId),
      name,
      cover: avatarSrc ? String(avatarSrc).replace('{size}', '480') : undefined,
      description: info.singer_info?.intro ?? info.singer_info?.profile,
      songCount: num(info.singer_info?.songcount ?? data.total, 0),
      albumCount: num(info.singer_info?.albumcount, 0)
    }
  }

  supportsArtistAlbums(): boolean {
    return true
  }
  supportsArtistMvs(): boolean {
    return true
  }

  async getArtistAlbums(artistId: string, page = 0, size = 30): Promise<AlbumSearchResult> {
    const params = {
      appid: '1005',
      area_code: '1',
      category: '1',
      clienttime: nowSec(),
      clientver: '20669',
      dfid: '-',
      mid: '-',
      page: String(page + 1),
      pagesize: String(size),
      plat: '1',
      show_album_tag: '0',
      singerid: String(artistId),
      token: '',
      userid: '0',
      uuid: '-',
      version: '20669'
    }
    const json = await requestJson<any>(
      `https://gateway.kugou.com/ocean/v6/singer/album?${signedQuery(params)}`
    ).catch(() => null)
    if (!json || json.status !== 1) return this.emptyPage(page, size)
    const total = num(json.data?.total, 0)
    const result: AlbumInfoResult[] = []
    for (const o of json.data?.info ?? []) {
      const albumId = num(o?.albumid, 0)
      if (!albumId || !o?.albumname) continue
      result.push({
        source: 'kg',
        id: String(albumId),
        name: cleanText(o.albumname),
        cover: o.imgurl ? String(o.imgurl).replace('{size}', '480') : undefined,
        artist: o.singername ? cleanText(o.singername) : undefined,
        artistId: o.singerid != null ? String(o.singerid) : undefined,
        publishTime: kgDate(o.publishtime),
        total: num(o.songcount, 0)
      })
    }
    return { source: 'kg', hasNext: (page + 1) * size < total, page, size, result }
  }

  async getArtistMvs(artistId: string, page = 0, size = 40): Promise<ArtistMvResult> {
    const params = {
      appid: '1005',
      author_id: String(artistId),
      clienttime: nowSec(),
      clientver: '20669',
      dfid: '-',
      mid: '-',
      page: String(page + 1),
      pagesize: String(size),
      tag_idx: '',
      uuid: '-'
    }
    const json = await requestJson<any>(
      `https://openapicdnretry.kugou.com/kmr/v1/author/videos?${signedQuery(params)}`
    ).catch(() => null)
    if (!json || json.status !== 1) {
      return { source: 'kg', hasNext: false, page, size, total: 0, result: [] }
    }
    const total = num(json.total, 0)
    const result: ArtistMvItem[] = []
    for (const o of json.data ?? []) {
      const vid = o?.video_id != null ? String(o.video_id).trim() : ''
      if (!vid || vid === '0') continue
      result.push({
        source: 'kg',
        vid,
        title: o.video_name ?? '',
        cover: o.hdpic ? String(o.hdpic).replace('{size}', '480') : '',
        duration: num(o.timelength, 0),
        playCount: num(o.history_heat, 0),
        pubTime: Date.parse(String(o.publish_date ?? '').slice(0, 10)) || 0
      })
    }
    return { source: 'kg', hasNext: (page + 1) * size < total, page, size, total, result }
  }

  createMvItem(vid: string, title: string, cover: string): MusicItem {
    return {
      type: 'kg',
      id: 0,
      title,
      artist: '',
      album: '',
      cover,
      duration: 0,
      qualities: { '128k': { id: '128k', name: '普通音质 128K', filesize: 0, bitrate: 128 } },
      hash: '',
      mvid: vid
    }
  }

  // —— MV ——（移植 KgProvider.getMvQualities/getMvUrl：union_mv_play 取 h265 各档 hash）
  /** 拉 MV 各清晰度的 hash/filesize（h265 节点）；失败返回 null。 */
  private async fetchMvInfo(videoId: string): Promise<any | null> {
    const time = nowSec()
    const body = `{"data":[{"video_id":${JSON.stringify(videoId)}}]}`
    const params = {
      appid: '1005',
      clienttime: time,
      clientver: '20609',
      dfid: KG_MV_DFID,
      mid: KG_MV_MID,
      token: '',
      userid: '0',
      uuid: KG_MV_UUID
    }
    // 该接口的 signature 把 POST body 也计入摘要，故不能走 signedQuery
    const signature = kgSign(params, body)
    const url =
      `https://gateway.kugou.com/openapi/v1/unique/union_mv_play?` +
      `clientver=20609&userid=0&mid=${KG_MV_MID}&dfid=${KG_MV_DFID}&uuid=${KG_MV_UUID}` +
      `&appid=1005&token=&signature=${signature}&clienttime=${time}`
    const json = await requestJson<any>(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body
    }).catch(() => null)
    return json?.data?.[0]?.mv_info?.h265 ?? null
  }

  async getMvQualities(item: MusicItem): Promise<MvQuality[]> {
    const videoId = item.mvid?.trim()
    if (!videoId) return []
    const info = await this.fetchMvInfo(videoId)
    if (!info) return []
    // quality 直接用该档的 hash（getMvUrl 据此取流）
    const tiers: [string, string][] = [
      ['fhd', '蓝光画质'],
      ['hd', '超清画质'],
      ['qhd', '高清画质'],
      ['sd', '标清画质']
    ]
    const out: MvQuality[] = []
    for (const [prefix, displayName] of tiers) {
      const hash = typeof info[`${prefix}_hash`] === 'string' ? info[`${prefix}_hash`].trim() : ''
      const size = num(info[`${prefix}_filesize`], 0)
      if (!hash || size <= 0) continue
      out.push({ quality: hash, displayName, displaySize: kgFormatSize(size) })
    }
    return out
  }

  async getMvUrl(item: MusicItem, quality: string): Promise<MvUrlResult> {
    const videoId = item.mvid?.trim()
    if (!videoId) return { source: 'kg', playUrl: null, quality, rejectReason: '无 mvid' }
    const hash = quality.toLowerCase()
    const key = md5Hex(`${hash}kugoumvcloud`)
    const time = nowSec()
    const params = {
      appid: '1005',
      backupdomain: '1',
      clienttime: time,
      clientver: '20609',
      cmd: '123',
      dfid: KG_MV_DFID,
      ext: 'mp4',
      hash,
      key,
      mid: KG_MV_MID,
      pid: '2',
      token: '',
      userid: '0',
      uuid: '-',
      video_id: videoId
    }
    const signature = kgSign(params)
    const url =
      `https://trackermv.kugou.com/interface/index?clientver=20609&userid=0&cmd=123&ext=mp4` +
      `&key=${key}&mid=${KG_MV_MID}&pid=2&dfid=${KG_MV_DFID}&hash=${hash}&uuid=-` +
      `&appid=1005&token=&backupdomain=1&signature=${signature}&clienttime=${time}` +
      `&video_id=${videoId}`
    const json = await requestJson<any>(url).catch(() => null)
    const downUrl = json?.data?.[hash]?.downurl
    if (typeof downUrl === 'string' && downUrl) return { source: 'kg', playUrl: downUrl, quality }
    return { source: 'kg', playUrl: null, quality, rejectReason: '无下载链接' }
  }

  // —— 私有 ——
  private parseAlbumEntry(o: any): AlbumInfoResult | null {
    if (!o.albumid) return null
    return {
      source: 'kg',
      id: String(o.albumid),
      name: cleanText(o.albumname ?? ''),
      cover: o.img,
      artist: cleanText(o.singer ?? ''),
      publishTime:
        o.publish_time && !String(o.publish_time).startsWith('0000')
          ? String(o.publish_time)
          : undefined,
      description: o.intro,
      total: num(o.songcount, 0)
    }
  }

  private parseArtistEntry(o: any): ArtistInfoResult | null {
    if (num(o.AuthorId, 0) <= 0) return null
    return {
      source: 'kg',
      id: String(o.AuthorId),
      name: cleanText(o.AuthorName ?? ''),
      cover: o.Avatar ? String(o.Avatar).replace('{size}', '240') : undefined,
      songCount: num(o.AudioCount, 0),
      albumCount: num(o.AlbumCount, 0)
    }
  }

  private async fetchKgAlbumPayload(albumId: string): Promise<any | null> {
    const params = {
      album_id: String(albumId),
      appid: '1005',
      area_code: '1',
      clienttime: nowSec(),
      clientver: '20669',
      dfid: '-',
      is_buy: '0',
      mid: '-',
      page: '1',
      pagesize: '50',
      show_album_audios_timelength: '1',
      show_album_info: '1',
      show_album_tags: '1',
      show_awards: '1',
      show_classical_author: '1',
      show_dycover: '1',
      show_short_intro_v2: '1',
      userid: '0'
    }
    const json = await requestJson<any>(
      `https://openapi.kugou.com/v1/union/album/audios?${signedQuery(params)}`
    ).catch(() => null)
    return json && json.status === 1 ? json.data : null
  }

  private async fetchKgAuthorPayload(
    authorId: string,
    page: number,
    pagesize: number
  ): Promise<any | null> {
    const params = {
      album_audio_id: '0',
      appid: '1005',
      area_code: '1',
      author_id: String(authorId),
      clienttime: nowSec(),
      clientver: '20669',
      dfid: '-',
      mid: '-',
      mvdata_need: '1',
      need_song_list: '1',
      page: String(page + 1),
      pagesize: String(pagesize),
      replace_api_version: '1',
      replace_need: '1',
      show_audio_tag: '1',
      sort: '1',
      uuid: '-'
    }
    const json = await requestJson<any>(
      `https://gateway.kugou.com/openapi/v2/union/author/audios?${signedQuery(params)}`
    ).catch(() => null)
    return json && json.status === 1 ? json.data : null
  }

  /** 搜索或详情缺封面时，批量从 media.store 补。 */
  private async fetchCovers(items: KugouMusicItem[], signal?: AbortSignal): Promise<void> {
    if (!items.length || signal?.aborted) return
    const resource = items.map((it) => ({
      album_audio_id: it.audioId || '0',
      album_id: it.albumId || '',
      hash: it.hash,
      id: 0,
      name: `${it.artist} - ${it.title}.mp3`,
      type: 'audio'
    }))
    const json = await requestJson<any>('http://media.store.kugou.com/v1/get_res_privilege', {
      signal,
      method: 'POST',
      headers: {
        'KG-RC': '1',
        'KG-THash': 'expand_search_manager.cpp:852736169:451',
        'User-Agent': 'KuGou2012-9020-ExpandSearchManager',
        'Content-Type': 'application/json; charset=utf-8'
      },
      body: {
        appid: 1001,
        area_code: '1',
        behavior: 'play',
        clientver: '9020',
        need_hash_offset: 1,
        relate: 1,
        resource,
        token: '',
        userid: 2626431536,
        vip: 1
      }
    }).catch(() => null)
    if (!json || json.error_code !== 0) return
    const data = json.data
    // 响应的顺序/项数与请求时的 resource 不保证一一对应（缺项、relate 附加项都会错位），
    // 按下标回填会把 A 的封面贴到 B 上。请求侧标识是 items[].hash，响应侧是 data[].hash
    // （实测 media.store 原样回显请求的 hash，不在 info 里），按 hash 建表再查。
    if (!Array.isArray(data)) return
    const covers = new Map<string, string>()
    for (const d of data) {
      const info = d?.info
      const hash = typeof d?.hash === 'string' ? d.hash.trim().toLowerCase() : ''
      if (!hash || !info?.image) continue
      const sz = info.imgsize?.[0] ?? 240
      covers.set(hash, String(info.image).replace('{size}', String(sz)))
    }
    if (covers.size === 0) return
    for (const it of items) {
      // 标识对不上就跳过，绝不退回下标
      const cover = it.hash ? covers.get(it.hash.trim().toLowerCase()) : undefined
      if (cover) it.cover = cover
    }
  }
}
