import { createWriteStream } from 'node:fs'
import { mkdir, mkdtemp, open, readdir, rm, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { parseFile } from 'music-metadata'
import type { MediaInfoResult } from '@common'
import { DATA_CACHE_SUBDIR, appDataPath } from '../core/paths'
import { onAbortSignal } from '../net/abortable'
import { requestRaw } from '../net/request'
import { trySegmentedDownload } from '../modules/download/segmented'
import { amPost } from '../providers/am/api'
import { decryptAppleMp4Segment, parseAppleMp4Init, parseApplePlaylist } from './fairplayMp4'
import type { AppleSegment } from './fairplayMp4'
import { remuxAppleMp4 } from './ffmpeg'
import { TemariTemplate } from './temari'

const MAX_PLAYLIST_BYTES = 1024 * 1024
const MAX_INIT_BYTES = 4 * 1024 * 1024
const MAX_FRAGMENT_BYTES = 32 * 1024 * 1024
const MAX_TRACK_BYTES = 1024 * 1024 * 1024
const MAX_TEMPLATE_BYTES = 512 * 1024
const PUBLIC_KEY = 'skd://itunes.apple.com/P000000000/s1/e1'

export interface AppleAudioSpec {
  url: string
  adamId: string
  keyEndpoint: string
}

export interface AppleDownloadOptions {
  signal?: AbortSignal
  onProgress?: (downloaded: number, total: number) => void
  format?: 'm4a' | 'flac'
}

export function appleAudioSpec(
  info: MediaInfoResult,
  fallbackId?: number | string
): AppleAudioSpec | null {
  if (info.kind !== 'apple-hls') return null
  const trackId = info.adamId || info.musicItem?.id || fallbackId
  if (info.source !== 'am' || !trackId) {
    throw new Error('Apple Music 播放信息不完整，请重新解析')
  }
  return {
    url: info.playUrl,
    adamId: String(trackId),
    keyEndpoint: info.keyEndpoint || '/music/key'
  }
}

async function readPlaylist(url: string, signal: AbortSignal): Promise<string> {
  const source = new URL(url)
  if (source.protocol !== 'https:' || source.username || source.password) {
    throw new Error('Apple Music HLS 清单地址无效')
  }
  const response = await requestRaw(url, {
    timeout: 30_000,
    idleTimeout: 15_000,
    signal,
    redirect: 'error'
  })
  if (!response.ok || !response.body) {
    await response.body?.cancel().catch(() => {})
    throw new Error(`Apple Music 清单请求失败 (${response.status})`)
  }
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let bytes = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      bytes += value.byteLength
      if (bytes > MAX_PLAYLIST_BYTES) throw new Error('Apple Music HLS 清单过大')
      chunks.push(value)
    }
    return Buffer.concat(chunks, bytes).toString('utf8')
  } finally {
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

function audioRequest(
  url: string,
  signal: AbortSignal,
  headers?: Record<string, string>
): Promise<Response> {
  return requestRaw(url, {
    signal,
    headers: { 'Accept-Encoding': 'identity', ...headers },
    timeout: 60_000,
    idleTimeout: 30_000,
    redirect: 'error'
  })
}

async function downloadEncrypted(
  url: string,
  path: string,
  minSize: number,
  signal: AbortSignal,
  onProgress?: AppleDownloadOptions['onProgress']
): Promise<void> {
  if (
    await trySegmentedDownload({
      url,
      finalPath: path,
      maxBytes: MAX_TRACK_BYTES,
      signal,
      request: (requestSignal, headers) => audioRequest(url, requestSignal, headers),
      onBytes: (written, total) => onProgress?.(written, total)
    })
  )
    return

  const response = await audioRequest(url, signal)
  const contentLength = response.headers.get('content-length')
  const declared = contentLength === null ? 0 : Number(contentLength)
  const encoding = response.headers.get('content-encoding')?.toLowerCase()
  if (
    response.status !== 200 ||
    !response.body ||
    (contentLength !== null &&
      (!/^\d+$/.test(contentLength) || declared < minSize || declared > MAX_TRACK_BYTES)) ||
    (encoding && encoding !== 'identity') ||
    response.headers.has('content-range')
  ) {
    await response.body?.cancel().catch(() => {})
    throw new Error(`Apple Music 音频下载响应无效 (${response.status})`)
  }
  let downloaded = 0
  const total = declared || minSize
  const input = Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0])
  // Reset progress if a partial Range attempt switches to the full body.
  onProgress?.(0, total)
  async function* validate(bytes: AsyncIterable<Uint8Array>): AsyncGenerator<Uint8Array> {
    for await (const chunk of bytes) {
      downloaded += chunk.byteLength
      if (downloaded > MAX_TRACK_BYTES || (declared > 0 && downloaded > declared)) {
        throw new Error('Apple Music 音频超出允许大小')
      }
      onProgress?.(downloaded, total)
      yield chunk
    }
    if (downloaded < minSize || (declared > 0 && downloaded !== declared)) {
      throw new Error('Apple Music 音频下载不完整')
    }
  }
  await pipeline(input, validate, createWriteStream(path, { flags: 'wx', mode: 0o600 }), { signal })
}

async function createAppleTemplates(
  spec: AppleAudioSpec,
  segments: AppleSegment[],
  signal: AbortSignal
): Promise<Map<string, TemariTemplate>> {
  const templates = new Map<string, TemariTemplate>()
  try {
    for (const { keyUri } of segments) {
      if (templates.has(keyUri)) continue
      if (templates.size >= 12) throw new Error('Apple Music HLS 密钥模板过多')
      signal.throwIfAborted()
      const response = await amPost(
        spec.keyEndpoint,
        {
          source: 'am',
          musicId: keyUri === PUBLIC_KEY ? '0' : spec.adamId,
          uri: keyUri
        },
        signal
      )
      if (!response.data || typeof response.data !== 'object' || Array.isArray(response.data)) {
        throw new Error('后端没有返回有效的 Temari 密钥模板')
      }
      const templateJson = JSON.stringify(response.data)
      if (Buffer.byteLength(templateJson) > MAX_TEMPLATE_BYTES) {
        throw new Error('Apple Music 密钥模板过大')
      }
      templates.set(keyUri, new TemariTemplate(templateJson))
    }
    return templates
  } catch (error) {
    for (const template of templates.values()) template.close()
    throw error
  }
}

let scratchReady: Promise<void> | undefined

async function makeAppleScratch(): Promise<string> {
  const directory = appDataPath(DATA_CACHE_SUBDIR, 'apple-tmp')
  scratchReady ??= (async () => {
    await mkdir(directory, { recursive: true })
    // This process is the single writer for its profile. Remove abandoned prior-session attempts.
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (entry.isDirectory() && entry.name.startsWith('track-')) {
        await rm(join(directory, entry.name), { recursive: true, force: true }).catch(() => {})
      }
    }
  })()
  try {
    await scratchReady
  } catch (error) {
    scratchReady = undefined
    throw error
  }
  return mkdtemp(join(directory, 'track-'))
}

/** Use one scratch directory per attempt so cancellation cannot remove another attempt's files. */
export async function downloadAppleAudio(
  spec: AppleAudioSpec,
  outputPath: string,
  options: AppleDownloadOptions = {}
): Promise<void> {
  const transfer = new AbortController()
  const detach = onAbortSignal(options.signal, () => transfer.abort(options.signal?.reason))
  const { signal } = transfer
  let scratch: string | undefined
  let wroteOutput = false
  let completed = false
  try {
    signal.throwIfAborted()
    const playlist = parseApplePlaylist(spec.url, await readPlaylist(spec.url, signal))
    const { segments } = playlist
    const first = segments[0].start
    const expected = segments[segments.length - 1].end + 1
    if (
      first <= 0 ||
      first > MAX_INIT_BYTES ||
      expected > MAX_TRACK_BYTES ||
      segments.some(({ start, end }) => end - start + 1 > MAX_FRAGMENT_BYTES)
    ) {
      throw new Error('Apple Music HLS 音频字节范围超出允许大小')
    }
    scratch = await makeAppleScratch()
    const encryptedPath = join(scratch, 'encrypted.mp4')
    await downloadEncrypted(playlist.fileUrl, encryptedPath, expected, signal, options.onProgress)
    const encrypted = await open(encryptedPath, 'r')
    const fragmentPath = join(scratch, 'clear.mp4')
    try {
      if ((await encrypted.stat()).size < expected) throw new Error('Apple Music 音频下载不完整')
      const templates = await createAppleTemplates(spec, segments, signal)
      const readRange = async (start: number, length: number): Promise<Buffer> => {
        signal.throwIfAborted()
        const bytes = Buffer.allocUnsafe(length)
        for (let read = 0; read < length;) {
          const { bytesRead } = await encrypted.read(bytes, read, length - read, start + read)
          if (!bytesRead) throw new Error('Apple Music 分片读取不完整')
          read += bytesRead
        }
        return bytes
      }
      try {
        const init = parseAppleMp4Init(await readRange(0, first))
        const output = await open(fragmentPath, 'wx', 0o600)
        try {
          for (const part of init.parts) await output.writeFile(part)
          for (const segment of segments) {
            const template = templates.get(segment.keyUri)
            if (!template) throw new Error('Apple Music 分片缺少密钥模板')
            const data = await readRange(segment.start, segment.end - segment.start + 1)
            for (const part of await decryptAppleMp4Segment(
              data,
              init,
              segment,
              template,
              signal
            )) {
              await output.writeFile(part)
            }
          }
        } finally {
          await output.close()
        }
      } finally {
        for (const template of templates.values()) template.close()
      }
    } finally {
      await encrypted.close()
    }
    signal.throwIfAborted()
    await mkdir(dirname(outputPath), { recursive: true })
    wroteOutput = true
    await remuxAppleMp4(fragmentPath, outputPath, signal, {
      format: options.format
    })
    signal.throwIfAborted()
    completed = true
  } finally {
    detach()
    if (scratch) await rm(scratch, { recursive: true, force: true }).catch(() => {})
    if (wroteOutput && !completed) await rm(outputPath, { force: true }).catch(() => {})
  }
}

// Playback retains a few completed tracks for repeat/seek. Downloads own separate staging files.
const preparedTracks = new Map<string, { path: string; directory: string; bytes: number }>()

export async function prepareAppleAudio(
  spec: AppleAudioSpec,
  signal: AbortSignal
): Promise<string> {
  signal.throwIfAborted()
  const key = JSON.stringify([spec.adamId, spec.url, spec.keyEndpoint])
  const cached = preparedTracks.get(key)
  if (cached) {
    const present = await stat(cached.path).catch(() => null)
    if (present?.size === cached.bytes) {
      signal.throwIfAborted()
      preparedTracks.delete(key)
      preparedTracks.set(key, cached)
      return cached.path
    }
    preparedTracks.delete(key)
  }
  const directory = await makeAppleScratch()
  try {
    const m4a = join(directory, 'audio.m4a')
    await downloadAppleAudio(spec, m4a, { signal })
    const { format } = await parseFile(m4a, { skipCovers: true })
    const lossless = format.trackInfo?.some((track) => track.codecName === 'ALAC')
    const path = lossless ? join(directory, 'audio.flac') : m4a
    if (lossless) {
      await remuxAppleMp4(m4a, path, signal, { format: 'flac' })
      await rm(m4a, { force: true })
    }
    const bytes = (await stat(path)).size
    signal.throwIfAborted()
    if (!bytes) throw new Error('Apple Music 音频为空')
    preparedTracks.set(key, { path, directory, bytes })
    let totalBytes = [...preparedTracks.values()].reduce((total, track) => total + track.bytes, 0)
    while (preparedTracks.size > 1 && (preparedTracks.size > 4 || totalBytes > 512 * 1024 * 1024)) {
      const oldest = preparedTracks.entries().next().value
      if (!oldest) break
      preparedTracks.delete(oldest[0])
      totalBytes -= oldest[1].bytes
      await rm(oldest[1].directory, { recursive: true, force: true }).catch(() => {})
    }
    return path
  } catch (error) {
    await rm(directory, { recursive: true, force: true }).catch(() => {})
    throw error
  }
}

export async function clearAppleAudio(): Promise<void> {
  const tracks = [...preparedTracks.values()]
  preparedTracks.clear()
  await Promise.all(
    tracks.map(({ directory }) => rm(directory, { recursive: true, force: true }).catch(() => {}))
  )
}
