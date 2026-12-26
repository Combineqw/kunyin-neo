import { createHash } from 'node:crypto'
import type { QQMusicItem } from '@common'
import { requestJson } from '../../net/request'

const OPI_URL = "https://qplaycloud.y.qq.com/rpc_proxy/fcgi-bin/music_open_api.fcg"
const OPI_APP_ID = "2000000638"
const OPI_APP_KEY = "ZKFKQDruNqOogrgL"
const OPI_SPLIT = "_"
const OPI_BATCH_MAX = 50

function md5(text: string): string {
  return createHash('md5').update(text, 'utf8').digest('hex')
}

function coverQuery(mids: string[]): Record<string, string> {
  const timestamp = String(Math.floor(Date.now() / 1000))
  const params: Record<string, string> = {
    app_id: OPI_APP_ID,
    chid: 'listen_together',
    client_ip: '127.0.0.1',
    ct: 'iOS',
    cv: '',
    device_id: '1',
    enc_vkey_url: '0',
    login_type: '1',
    opi_cmd: 'fcg_music_custom_get_song_info_batch.fcg',
    opi_protocol_version: '0',
    qqmusic_access_token: '',
    qqmusic_open_appid: OPI_APP_ID,
    qqmusic_open_id: '',
    sign_version: 'v2',
    song_mid: mids.join(','),
    song_token: '',
    timestamp,
    tech_version: 'sdk|' + md5('sdk_' + OPI_APP_KEY + OPI_SPLIT + timestamp)
  }
  const sorted = Object.keys(params)
    .sort()
    .map((key) => key + '=' + params[key])
    .join('&')
  params.sign = md5(sorted + OPI_SPLIT + OPI_APP_KEY)
  return params
}

interface CoverResponse {
  ret: number
  songlist?: { song_mid: string; album_pic_500x500?: string; album_pic?: string }[]
}

/** 没有 albumMid 时解析器只能返回歌手头像，按歌曲 mid 补封面，不写磁盘缓存。 */
export async function fillMissingQqCovers(items: QQMusicItem[], signal?: AbortSignal): Promise<void> {
  const missing = items.filter((item) => !item.albumMid && item.mid)
  const mids = [...new Set(missing.map((item) => item.mid))]
  const covers = new Map<string, string>()
  for (let i = 0; i < mids.length; i += OPI_BATCH_MAX) {
    if (signal?.aborted) return
    const batch = mids.slice(i, i + OPI_BATCH_MAX)
    const json = await requestJson<CoverResponse>(OPI_URL, {
      query: coverQuery(batch), timeout: 8000, signal
    }).catch(() => null)
    if (json?.ret !== 0 || !Array.isArray(json.songlist)) continue
    for (const song of json.songlist) {
      const raw = song?.album_pic_500x500 || song?.album_pic
      if (typeof raw !== 'string' || !raw || !batch.includes(song.song_mid)) continue
      covers.set(song.song_mid, raw.replace(/^http:/, 'https:').replace(/R\d+x\d+M000/, 'R800x800M000'))
    }
  }
  for (const item of missing) item.cover = covers.get(item.mid) ?? item.cover
}
