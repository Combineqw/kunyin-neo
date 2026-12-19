/* eslint-disable @typescript-eslint/no-explicit-any */
/** JOOX 单曲解析（songname/albumname/singername 为 base64；kbps_map 为 JSON 字符串） */
import type { JooxMusicItem, Quality } from '@common'
import { nativeParseJooxTrack } from '../../native/bridge-runtime.js'

const MAX_DECODED_BYTES = 1024 * 1024
const MAX_BASE64_UNITS = Math.ceil(MAX_DECODED_BYTES / 3) * 4

export function num(v: any, def = 0): number {
  if (v == null) return def
  const n = Number(v)
  return Number.isFinite(n) ? n : def
}

// Preserve Buffer's JSON-input behavior, including catch { return s } for an
// unexpected scalar/object instead of silently changing existing metadata.
function decodeB64(s: any): any {
  if (!s) return ''
  try {
    // Mirror the native limit before Buffer allocation. A forged array-like
    // length must not allocate gigabytes while parsing one provider record.
    if (typeof s === 'string' && s.length > MAX_BASE64_UNITS) return s
    if (Array.isArray(s) && s.length > MAX_DECODED_BYTES) return s
    if (typeof s === 'object' && s !== null) {
      const value = s as { length?: unknown; type?: unknown; data?: unknown }
      if (typeof value.length === 'number' && Math.trunc(value.length) > MAX_DECODED_BYTES) return s
      if (
        value.length === undefined &&
        value.type === 'Buffer' &&
        Array.isArray(value.data) &&
        value.data.length > MAX_DECODED_BYTES
      )
        return s
    }
    // 注：JOOX 返回繁体，此处未做繁→简转换（可后续接 OpenCC）
    const bytes = Buffer.from(s, 'base64')
    return bytes.length > MAX_DECODED_BYTES ? s : bytes.toString('utf-8')
  } catch {
    return s
  }
}

const JOOX_QUALITY: Record<string, [string, string]> = {
  '128': ['128k', '普通音质 128K'],
  '320': ['320k', '高品音质 320K'],
  flac: ['flac', '无损音质 FLAC'],
  hires: ['hires', '无损音质 HiRes'],
  master_tape: ['master', '臻品母带'],
  stereo_atmos: ['atmos', '臻品全景声']
}

export function parseSongInfo(si: any): JooxMusicItem | null {
  const native = nativeParseJooxTrack<JooxMusicItem>(si)
  if (native) return native
  return parseSongInfoFallback(si)
}

/** Exact host compatibility path for an older or unavailable native module. */
export function parseSongInfoFallback(si: any): JooxMusicItem | null {
  if (!si) return null
  const id = num(si.songid, 0)
  if (!id) return null
  const mid = si.songmid
  if (!mid) return null

  const singerNames: string[] = (Array.isArray(si.singerInfo) ? si.singerInfo : [])
    .map((s: any) => decodeB64(s?.singername))
    .filter((x: string) => x)
  // 源码：有 singerInfo 则拼接，否则回退 decodeB64(singername)（可能为空串，不兜 'Unknown'）
  const artist = singerNames.length ? singerNames.join('、') : decodeB64(si.singername)

  const q: Record<string, Quality> = {}
  let kbps: any = {}
  try {
    kbps = JSON.parse(si.kbps_map ?? '{}')
    // A valid JSON `null` used to throw below and discard the entire search page.
    if (kbps === null || typeof kbps !== 'object') kbps = {}
  } catch {
    kbps = {}
  }
  for (const [apiKey, [qid, qname]] of Object.entries(JOOX_QUALITY)) {
    const size = num(kbps[apiKey], 0)
    if (size > 0) q[qid] = { id: qid, name: qname, filesize: size }
  }

  return {
    type: 'joox',
    id,
    title: decodeB64(si.songname),
    artist,
    album: decodeB64(si.albumname),
    cover: si.album_url ?? '',
    duration: num(si.playtime, 0) * 1000,
    qualities: q,
    mid
    // 源码构造 JooxMusicItem 时未设 singers（默认 null），此处不捏造
  }
}
