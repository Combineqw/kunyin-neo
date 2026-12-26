/* eslint-disable @typescript-eslint/explicit-function-return-type */
import { createRequire } from 'node:module'
import { existsSync } from 'node:fs'
import { join } from 'node:path'

const require = createRequire(import.meta.url)
let binding

function nativeCandidates() {
  const file = 'aurora-native.win32-x64-msvc.node'
  const candidates = []
  if (typeof process.resourcesPath === 'string')
    candidates.push(join(process.resourcesPath, 'assets', file))
  candidates.push(join(process.cwd(), 'crates', 'aurora-native', file))
  if (typeof __dirname === 'string')
    candidates.push(join(__dirname, '..', '..', 'crates', 'aurora-native', file))
  return candidates
}

function loadBinding() {
  if (binding !== undefined) return binding
  for (const candidate of nativeCandidates()) {
    if (!existsSync(candidate)) continue
    try {
      binding = require(candidate)
      return binding
    } catch {
      // Keep the TypeScript bridge's optional-native fallback semantics.
    }
  }
  binding = null
  return null
}

export function nativeAudioPrefetchCache(total) {
  const Cache = loadBinding()?.AudioPrefetchCache
  if (typeof Cache !== 'function') return null
  try {
    return new Cache(total)
  } catch {
    return null
  }
}

export async function nativeAudioCencClassicSessionCreate(
  moov,
  fileSize,
  mdatPayloadRangesJson,
  expectedKid,
  key
) {
  const call = loadBinding()?.audioCencClassicSessionCreate
  if (typeof call !== 'function') return null
  return await call(moov, fileSize, mdatPayloadRangesJson, expectedKid, key)
}

export function nativeAudioCencClassicSessionInfo(sessionId) {
  const call = loadBinding()?.audioCencClassicSessionInfo
  return typeof call === 'function' ? call(sessionId) : null
}

export function nativeAudioCencClassicSamplesForRange(sessionId, start, length) {
  const call = loadBinding()?.audioCencClassicSamplesForRange
  return typeof call === 'function' ? call(sessionId, start, length) : null
}

export function nativeAudioCencClassicMoovClear(sessionId, moov) {
  const call = loadBinding()?.audioCencClassicMoovClear
  if (typeof call !== 'function') return null
  const output = call(sessionId, moov)
  return output instanceof Uint8Array ? output : null
}

export async function nativeAudioCencClassicRangeDecrypt(sessionId, rangeStart, bytes) {
  const call = loadBinding()?.audioCencClassicRangeDecrypt
  if (typeof call !== 'function') return null
  const output = await call(sessionId, rangeStart, bytes)
  return output instanceof Uint8Array ? output : null
}

export function nativeAudioCencClassicFileClearAvailable() {
  return typeof loadBinding()?.audioCencClassicFileClear === 'function'
}

export function nativeAudioCencClassicAvailable() {
  const binding = loadBinding()
  return !!(
    binding?.audioCencClassicSessionCreate &&
    binding.audioCencClassicSessionInfo &&
    binding.audioCencClassicSamplesForRange &&
    binding.audioCencClassicMoovClear &&
    binding.audioCencClassicRangeDecrypt
  )
}

export async function nativeAudioCencClassicFileClear(inputPath, outputPath, keyHex, expectedKidHex) {
  const call = loadBinding()?.audioCencClassicFileClear
  if (typeof call !== 'function') return null
  return await call(inputPath, outputPath, keyHex, expectedKidHex ?? null)
}

export function nativeAudioCencClassicSessionClose(sessionId) {
  try {
    const call = loadBinding()?.audioCencSessionClose
    return typeof call === 'function' ? call(sessionId) === true : false
  } catch {
    return false
  }
}

export async function nativeLxSourceInspect(script) {
  const call = loadBinding()?.lxSourceInspect
  if (typeof call !== 'function') throw new Error('LX 音源运行时不可用，请更新或重建原生模块')
  return await call(script)
}

export async function nativeLxSourceResolve(script, source, musicInfo, quality) {
  const call = loadBinding()?.lxSourceResolve
  if (typeof call !== 'function') throw new Error('LX 音源运行时不可用，请更新或重建原生模块')
  return await call(script, source, JSON.stringify(musicInfo), quality)
}

export function nativeReadAudioTags(path) {
  try {
    const raw = loadBinding()?.readAudioTags(path)
    return raw ? JSON.parse(raw) : null
  } catch {
    return null
  }
}

/**
 * Best-effort native tag writer.  The N-API function receives one JSON
 * document so the bridge remains compatible with the existing JSON DTOs.
 * Buffer#toJSON is normalised back to a byte array before serialisation;
 * Rust's serde DTO therefore sees `pictureData` as `Vec<u8>`.
 */
export function nativeWriteAudioTags(path, metadata) {
  try {
    const write = loadBinding()?.writeAudioTags
    if (typeof write !== 'function') return false
    const json = JSON.stringify(metadata, (_key, value) => {
      if (value && value.type === 'Buffer' && Array.isArray(value.data)) return value.data
      return value
    })
    const result = write(path, json)
    return result !== false && result !== 'false'
  } catch {
    return false
  }
}

function nativePlaybackCall(method, ...args) {
  try {
    const call = loadBinding()?.[method]
    if (typeof call !== 'function') return null
    const raw = call(...args)
    return raw ? JSON.parse(raw) : null
  } catch {
    return null
  }
}

export function nativePlaybackSnapshot() {
  return nativePlaybackCall('playbackSnapshot')
}

export function nativePlaybackLoad(trackId, durationMs) {
  return nativePlaybackCall('playbackLoad', trackId, Math.max(0, Math.round(durationMs)))
}

export function nativePlaybackPlay() {
  return nativePlaybackCall('playbackPlay')
}

export function nativePlaybackPause() {
  return nativePlaybackCall('playbackPause')
}

export function nativePlaybackSeek(positionMs) {
  return nativePlaybackCall('playbackSeek', Math.max(0, Math.round(positionMs)))
}

export function nativePlaybackTick(elapsedMs) {
  return nativePlaybackCall('playbackTick', Math.max(0, Math.round(elapsedMs)))
}

export function nativePlaybackStop() {
  return nativePlaybackCall('playbackStop')
}

export function nativeAudioBackendCapabilities() {
  try {
    const call = loadBinding()?.audioBackendCapabilities
    if (typeof call !== 'function') return null
    const raw = call()
    return raw ? JSON.parse(raw) : null
  } catch {
    return null
  }
}

function loadLyricRulesBinding() {
  return loadBinding()
}

export function nativeLyricRulesStripMeta(rulesJson, lrc, dropCredits) {
  try {
    const call = loadLyricRulesBinding()?.lyricRulesStripMeta
    if (typeof call !== 'function') return null
    const raw = call(String(rulesJson ?? ''), String(lrc ?? ''), dropCredits === true)
    return typeof raw === 'string' ? raw : null
  } catch {
    return null
  }
}

export function nativeLyricRulesCleanAnnotation(rulesJson, text) {
  try {
    const call = loadLyricRulesBinding()?.lyricRulesCleanAnnotation
    if (typeof call !== 'function') return null
    const raw = call(String(rulesJson ?? ''), String(text ?? ''))
    return typeof raw === 'string' ? raw : null
  } catch {
    return null
  }
}

export function nativeLyricRulesStripPlaceholders(rulesJson, text) {
  try {
    const call = loadLyricRulesBinding()?.lyricRulesStripPlaceholders
    if (typeof call !== 'function') return null
    const raw = call(String(rulesJson ?? ''), String(text ?? ''))
    return typeof raw === 'string' ? raw : null
  } catch {
    return null
  }
}

export function nativeLyricRulesDefaultJson() {
  try {
    const call = loadLyricRulesBinding()?.lyricRulesDefaultJson
    if (typeof call !== 'function') return null
    const raw = call()
    return typeof raw === 'string' ? raw : null
  } catch {
    return null
  }
}

export function nativeLyricRulesInspect(rulesJson) {
  try {
    const call = loadLyricRulesBinding()?.lyricRulesInspect
    if (typeof call !== 'function') return null
    const raw = call(String(rulesJson ?? ''))
    return typeof raw === 'string' ? raw : null
  } catch {
    return null
  }
}

export function nativeUiMiuixTokens(requestJson) {
  try {
    const call = loadBinding()?.uiMiuixTokens
    if (typeof call !== 'function') return null
    const raw = call(String(requestJson ?? '{}'))
    return typeof raw === 'string' ? raw : null
  } catch {
    return null
  }
}

export function nativeThemeMotionProfile(themeId, reducedMotion, requestedFps, displayRefreshHz) {
  try {
    const call = loadBinding()?.themeMotionProfile
    if (typeof call !== 'function') return null
    const raw = call(
      themeId,
      !!reducedMotion,
      requestedFps == null ? null : Number(requestedFps),
      displayRefreshHz == null ? null : Number(displayRefreshHz)
    )
    return raw ? JSON.parse(raw) : null
  } catch {
    return null
  }
}

function nativeAudioCall(method, ...args) {
  try {
    const call = loadBinding()?.[method]
    if (typeof call !== 'function') return null
    const raw = call(...args)
    return raw ? JSON.parse(raw) : null
  } catch {
    return null
  }
}

export function nativeAudioStartFile(path) {
  return nativeAudioCall('nativeAudioStartFile', path)
}

export function nativeAudioPlay() {
  return nativeAudioCall('nativeAudioPlay')
}

export function nativeAudioPause() {
  return nativeAudioCall('nativeAudioPause')
}

export function nativeAudioSetVolume(volume, muted) {
  return nativeAudioCall(
    'nativeAudioSetVolume',
    Math.max(0, Math.min(1, Number(volume) || 0)),
    !!muted
  )
}

export function nativeAudioSeek(positionMs) {
  return nativeAudioCall('nativeAudioSeek', Math.max(0, Math.round(positionMs)))
}

export function nativeAudioStop() {
  return nativeAudioCall('nativeAudioStop')
}

export function nativeAudioSnapshot() {
  return nativeAudioCall('nativeAudioSnapshot')
}

/** Optional Rust QMC2 chunk path; callers keep the TypeScript fallback. */
export function nativeAudioDecryptQmc2Chunk(ekey, fileOffset, chunk) {
  try {
    const call = loadBinding()?.audioDecryptQmc2Chunk
    if (typeof call !== 'function') return null
    const output = call(ekey, Math.max(0, Math.round(fileOffset)), chunk)
    return output instanceof Uint8Array ? output : null
  } catch {
    return null
  }
}

/** Optional stateful Rust QMC2 stream session for one Range response. */
export function nativeAudioStreamCreate(ekey) {
  try {
    const call = loadBinding()?.audioStreamCreate
    if (typeof call !== 'function') return null
    const id = call(ekey)
    return Number.isSafeInteger(id) && id > 0 ? id : null
  } catch {
    return null
  }
}

export function nativeAudioStreamDecrypt(id, fileOffset, chunk) {
  try {
    const call = loadBinding()?.audioStreamDecrypt
    if (typeof call !== 'function') return null
    const output = call(id, Math.max(0, Math.round(fileOffset)), chunk)
    return output instanceof Uint8Array ? output : null
  } catch {
    return null
  }
}

export function nativeAudioStreamClose(id) {
  try {
    const call = loadBinding()?.audioStreamClose
    return typeof call === 'function' ? call(id) === true : false
  } catch {
    return false
  }
}

/** Optional bounded Rust download transaction; the host keeps HTTP/proxy ownership. */
export function nativeDownloadCreate(tempPath, finalPath, maxBytes) {
  try {
    const call = loadBinding()?.downloadCreate
    if (typeof call !== 'function') return null
    const id = call(tempPath, finalPath, Math.max(0, Math.round(maxBytes)))
    return Number.isSafeInteger(id) && id > 0 ? id : null
  } catch {
    return null
  }
}

export function nativeDownloadWrite(id, chunk) {
  try {
    const call = loadBinding()?.downloadWrite
    if (typeof call !== 'function') return null
    const raw = call(id, chunk)
    return raw ? JSON.parse(raw) : null
  } catch {
    return null
  }
}

export function nativeDownloadCommit(id) {
  try {
    const call = loadBinding()?.downloadCommit
    if (typeof call !== 'function') return null
    const raw = call(id)
    return raw ? JSON.parse(raw) : null
  } catch {
    return null
  }
}

export function nativeDownloadAbort(id) {
  try {
    const call = loadBinding()?.downloadAbort
    return typeof call === 'function' ? call(id) === true : false
  } catch {
    return false
  }
}

/** Optional Rust bounded-buffer path for completed QMC2 downloads. */
export function nativeAudioDecryptQmc2File(path, ekey) {
  try {
    const call = loadBinding()?.audioDecryptQmc2File
    if (typeof call !== 'function') return false
    return call(path, ekey) === true
  } catch {
    return false
  }
}

export function nativeRemoteStreamNegotiateFormat(url, contentTypeHint, upstreamContentType, ekey) {
  try {
    const call = loadBinding()?.remoteStreamNegotiateFormat
    if (typeof call !== 'function') return null
    const raw = call(url, contentTypeHint ?? null, upstreamContentType ?? null, ekey ?? null)
    return raw ? JSON.parse(raw) : null
  } catch {
    return null
  }
}

export function nativeRemotePlaybackShadowCreate(
  sessionId,
  url,
  contentTypeHint,
  ekey,
  durationMs = 0
) {
  try {
    const call = loadBinding()?.remotePlaybackShadowCreate
    if (typeof call !== 'function') return null
    const raw = call(
      sessionId,
      url,
      contentTypeHint ?? null,
      ekey ?? null,
      Math.max(0, Math.round(durationMs))
    )
    return raw ? JSON.parse(raw) : null
  } catch {
    return null
  }
}

export function nativeRemotePlaybackShadowUpdateResponse(
  sessionId,
  statusCode,
  contentLength,
  contentRange,
  upstreamContentType
) {
  try {
    const call = loadBinding()?.remotePlaybackShadowUpdateResponse
    if (typeof call !== 'function') return null
    const raw = call(
      sessionId,
      statusCode,
      contentLength == null ? null : Math.max(0, Math.round(contentLength)),
      contentRange ?? null,
      upstreamContentType ?? null
    )
    return raw ? JSON.parse(raw) : null
  } catch {
    return null
  }
}

export function nativeRemotePlaybackShadowReceiveChunk(sessionId, offset, length) {
  try {
    const call = loadBinding()?.remotePlaybackShadowReceiveChunk
    if (typeof call !== 'function') return null
    const raw = call(sessionId, Math.max(0, Math.round(offset)), Math.max(0, Math.round(length)))
    return raw ? JSON.parse(raw) : null
  } catch {
    return null
  }
}

export function nativeRemotePlaybackShadowSeek(sessionId, targetMs, durationMs = 0) {
  try {
    const call = loadBinding()?.remotePlaybackShadowSeek
    if (typeof call !== 'function') return null
    const raw = call(
      sessionId,
      Math.max(0, Math.round(targetMs)),
      Math.max(0, Math.round(durationMs))
    )
    return raw ? JSON.parse(raw) : null
  } catch {
    return null
  }
}

export function nativeRemotePlaybackShadowSetPlayState(sessionId, playing) {
  try {
    const call = loadBinding()?.remotePlaybackShadowSetPlayState
    if (typeof call !== 'function') return null
    const raw = call(sessionId, !!playing)
    return raw ? JSON.parse(raw) : null
  } catch {
    return null
  }
}

export function nativeRemotePlaybackShadowSnapshot(sessionId) {
  try {
    const call = loadBinding()?.remotePlaybackShadowSnapshot
    if (typeof call !== 'function') return null
    const raw = call(sessionId)
    return raw ? JSON.parse(raw) : null
  } catch {
    return null
  }
}

export function nativeRemotePlaybackShadowClose(sessionId) {
  try {
    const call = loadBinding()?.remotePlaybackShadowClose
    return typeof call === 'function' ? call(sessionId) === true : false
  } catch {
    return false
  }
}

export function nativeRemoteStreamPlanRange(sessionId, currentOffset, chunkSize) {
  try {
    const call = loadBinding()?.remoteStreamPlanRange
    if (typeof call !== 'function') return null
    const raw = call(
      sessionId,
      currentOffset == null ? null : Math.max(0, Math.round(Number(currentOffset))),
      chunkSize == null ? null : Math.max(0, Math.round(Number(chunkSize)))
    )
    return raw ? JSON.parse(raw) : null
  } catch {
    return null
  }
}

export function nativeRemoteStreamGetBufferedRanges(sessionId) {
  try {
    const call = loadBinding()?.remoteStreamGetBufferedRanges
    if (typeof call !== 'function') return null
    const raw = call(sessionId)
    return raw ? JSON.parse(raw) : null
  } catch {
    return null
  }
}

export function nativeRemoteStreamIsOffsetBuffered(sessionId, offset) {
  try {
    const call = loadBinding()?.remoteStreamIsOffsetBuffered
    if (typeof call !== 'function') return false
    return call(sessionId, Math.max(0, Math.round(Number(offset)))) === true
  } catch {
    return false
  }
}

export function nativeRemoteStreamCalculateSeekRange(
  sessionId,
  targetMs,
  durationMs = 0,
  alignBytes
) {
  try {
    const call = loadBinding()?.remoteStreamCalculateSeekRange
    if (typeof call !== 'function') return null
    const raw = call(
      sessionId,
      Math.max(0, Math.round(Number(targetMs))),
      Math.max(0, Math.round(Number(durationMs))),
      alignBytes == null ? null : Math.max(0, Math.round(Number(alignBytes)))
    )
    return raw ? JSON.parse(raw) : null
  } catch {
    return null
  }
}

/** @returns {Promise<void> | null} */
export function nativeStreamCacheLoadFile(cacheId, filePath) {
  const native = loadBinding()
  if (
    typeof native?.streamCacheLoadFile !== 'function' ||
    typeof native.streamCacheCancelFileLoad !== 'function'
  ) {
    return null
  }
  return native.streamCacheLoadFile(cacheId, filePath)
}

export function nativeStreamCacheCancelFileLoad(cacheId) {
  try {
    return loadBinding()?.streamCacheCancelFileLoad?.(cacheId) === true
  } catch {
    return false
  }
}

export function nativeStreamCacheCreate(cacheId, maxMemoryBytes, tempDir) {
  try {
    const call = loadBinding()?.streamCacheCreate
    if (typeof call !== 'function') return null
    const raw = call(
      cacheId,
      maxMemoryBytes == null ? null : Math.max(0, Math.round(Number(maxMemoryBytes))),
      tempDir ?? null
    )
    return raw ? JSON.parse(raw) : null
  } catch {
    return null
  }
}

export function nativeStreamCacheWriteChunk(cacheId, offset, chunk) {
  try {
    const call = loadBinding()?.streamCacheWriteChunk
    if (typeof call !== 'function') return 0
    const written = call(cacheId, Math.max(0, Math.round(Number(offset))), chunk)
    return Number.isSafeInteger(written) && written > 0 ? written : 0
  } catch {
    return 0
  }
}

export async function nativeStreamCacheWriteChunkAsync(cacheId, offset, chunk) {
  const call = loadBinding()?.streamCacheWriteChunkAsync
  if (typeof call !== 'function') return nativeStreamCacheWriteChunk(cacheId, offset, chunk)
  try {
    const written = await call(cacheId, offset, chunk)
    return Number.isSafeInteger(written) && written > 0 ? written : 0
  } catch {
    return 0
  }
}

/** @returns {number | undefined} */
export function nativeStreamCacheNextOnlineReadSize(cacheId, offset, maxLength) {
  return loadBinding()?.streamCacheNextOnlineReadSize?.(cacheId, offset, maxLength)
}

export function nativeStreamCacheRead(cacheId, offset, maxLen) {
  try {
    const call = loadBinding()?.streamCacheRead
    if (typeof call !== 'function') return null
    const output = call(
      cacheId,
      Math.max(0, Math.round(Number(offset))),
      Math.max(0, Math.round(Number(maxLen)))
    )
    return output instanceof Uint8Array ? output : null
  } catch {
    return null
  }
}

export function nativeStreamCacheStats(cacheId) {
  try {
    const call = loadBinding()?.streamCacheStats
    if (typeof call !== 'function') return null
    const raw = call(cacheId)
    return raw ? JSON.parse(raw) : null
  } catch {
    return null
  }
}

export function nativeStreamCacheSetTotalLength(cacheId, totalLength) {
  try {
    const call = loadBinding()?.streamCacheSetTotalLength
    return typeof call === 'function'
      ? call(cacheId, Math.max(0, Math.round(Number(totalLength)))) === true
      : false
  } catch {
    return false
  }
}

export function nativeStreamCacheClose(cacheId) {
  try {
    const call = loadBinding()?.streamCacheClose
    return typeof call === 'function' ? call(cacheId) === true : false
  } catch {
    return false
  }
}

export function nativeStreamDecoderCreate(decoderId, cacheId, containerHint, mimeHint) {
  try {
    const call = loadBinding()?.streamDecoderCreate
    if (typeof call !== 'function') return null
    const raw = call(decoderId, cacheId, containerHint ?? null, mimeHint ?? null)
    return raw ? JSON.parse(raw) : null
  } catch {
    return null
  }
}

export function nativeStreamDecoderProbe(decoderId) {
  try {
    const call = loadBinding()?.streamDecoderProbe
    if (typeof call !== 'function') return null
    const raw = call(decoderId)
    return raw ? JSON.parse(raw) : null
  } catch {
    return null
  }
}

export function nativeStreamDecoderStep(decoderId) {
  try {
    const call = loadBinding()?.streamDecoderStep
    if (typeof call !== 'function') return null
    const raw = call(decoderId)
    return raw ? JSON.parse(raw) : null
  } catch {
    return null
  }
}

export function nativeStreamDecoderSeek(decoderId, targetMs) {
  try {
    const call = loadBinding()?.streamDecoderSeek
    if (typeof call !== 'function') return null
    const raw = call(decoderId, Math.max(0, Math.round(Number(targetMs))))
    return raw ? JSON.parse(raw) : null
  } catch {
    return null
  }
}

export function nativeStreamDecoderSnapshot(decoderId) {
  try {
    const call = loadBinding()?.streamDecoderSnapshot
    if (typeof call !== 'function') return null
    const raw = call(decoderId)
    return raw ? JSON.parse(raw) : null
  } catch {
    return null
  }
}

export function nativeStreamDecoderClose(decoderId) {
  try {
    const call = loadBinding()?.streamDecoderClose
    return typeof call === 'function' ? call(decoderId) === true : false
  } catch {
    return false
  }
}

export function nativeDspPipelineCreate(pipelineId, sampleRate, channels, config) {
  try {
    const call = loadBinding()?.dspPipelineCreate
    if (typeof call !== 'function') return null
    const jsonStr = config ? JSON.stringify(config) : null
    const raw = call(
      pipelineId,
      Math.max(1, Math.round(Number(sampleRate))),
      Math.max(1, Math.round(Number(channels))),
      jsonStr
    )
    return raw ? JSON.parse(raw) : null
  } catch {
    return null
  }
}

export function nativeDspPipelineConfigure(pipelineId, config) {
  try {
    const call = loadBinding()?.dspPipelineConfigure
    if (typeof call !== 'function') return null
    const raw = call(pipelineId, JSON.stringify(config))
    return raw ? JSON.parse(raw) : null
  } catch {
    return null
  }
}

export function nativeDspPipelineProcess(pipelineId, chunk) {
  try {
    const call = loadBinding()?.dspPipelineProcess
    if (typeof call !== 'function') return null
    return call(pipelineId, chunk) ?? null
  } catch {
    return null
  }
}

export function nativeDspPipelineReset(pipelineId) {
  try {
    const call = loadBinding()?.dspPipelineReset
    return typeof call === 'function' ? call(pipelineId) === true : false
  } catch {
    return false
  }
}

export function nativeDspPipelineSnapshot(pipelineId) {
  try {
    const call = loadBinding()?.dspPipelineSnapshot
    if (typeof call !== 'function') return null
    const raw = call(pipelineId)
    return raw ? JSON.parse(raw) : null
  } catch {
    return null
  }
}

export function nativeDspPipelineClose(pipelineId) {
  try {
    const call = loadBinding()?.dspPipelineClose
    return typeof call === 'function' ? call(pipelineId) === true : false
  } catch {
    return false
  }
}

export function nativeAudioSinkCreate(
  sinkId,
  cacheId,
  containerHint,
  mimeHint,
  dspConfig,
  forceVirtual
) {
  try {
    const call = loadBinding()?.audioSinkCreate
    if (typeof call !== 'function') return null
    const dspStr = dspConfig ? JSON.stringify(dspConfig) : null
    const raw = call(
      sinkId,
      cacheId,
      containerHint ?? null,
      mimeHint ?? null,
      dspStr,
      forceVirtual ?? null
    )
    return raw ? JSON.parse(raw) : null
  } catch {
    return null
  }
}

export function nativeAudioSinkPlay(sinkId) {
  try {
    const call = loadBinding()?.audioSinkPlay
    return typeof call === 'function' ? call(sinkId) === true : false
  } catch {
    return false
  }
}

export function nativeAudioSinkPause(sinkId) {
  try {
    const call = loadBinding()?.audioSinkPause
    return typeof call === 'function' ? call(sinkId) === true : false
  } catch {
    return false
  }
}

export function nativeAudioSinkStop(sinkId) {
  try {
    const call = loadBinding()?.audioSinkStop
    return typeof call === 'function' ? call(sinkId) === true : false
  } catch {
    return false
  }
}

export function nativeAudioSinkSeek(sinkId, targetMs) {
  try {
    const call = loadBinding()?.audioSinkSeek
    return typeof call === 'function'
      ? call(sinkId, Math.max(0, Math.round(Number(targetMs)))) === true
      : false
  } catch {
    return false
  }
}

export function nativeAudioSinkSetVolume(sinkId, volume, muted) {
  try {
    const call = loadBinding()?.audioSinkSetVolume
    return typeof call === 'function'
      ? call(sinkId, Number(volume), Boolean(muted)) === true
      : false
  } catch {
    return false
  }
}

export function nativeAudioSinkConfigureDsp(sinkId, config) {
  try {
    const call = loadBinding()?.audioSinkConfigureDsp
    if (typeof call !== 'function') return null
    const raw = call(sinkId, JSON.stringify(config))
    return raw ? JSON.parse(raw) : null
  } catch {
    return null
  }
}

export function nativeAudioSinkSnapshot(sinkId) {
  try {
    const call = loadBinding()?.audioSinkSnapshot
    if (typeof call !== 'function') return null
    const raw = call(sinkId)
    return raw ? JSON.parse(raw) : null
  } catch {
    return null
  }
}

export function nativeAudioSinkQueueNext(sinkId, nextCacheId, nextTrackId) {
  try {
    const call = loadBinding()?.audioSinkQueueNext
    if (typeof call !== 'function') return false
    return call(sinkId, nextCacheId, Math.max(0, Math.round(Number(nextTrackId) || 0))) === true
  } catch {
    return false
  }
}

/**
 * Meta-aware gapless/AutoMix hand-off: same contract as nativeAudioSinkQueueNext plus a
 * JSON metadata string the Rust sink can use for transition decisions. Old .node builds
 * without the export return false so callers can fall back to nativeAudioSinkQueueNext.
 */
export function nativeAudioSinkQueueNextWithMeta(sinkId, nextCacheId, nextTrackId, metaJson) {
  try {
    const call = loadBinding()?.audioSinkQueueNextWithMeta
    if (typeof call !== 'function') return false
    const meta = typeof metaJson === 'string' ? metaJson : '{}'
    return (
      call(sinkId, nextCacheId, Math.max(0, Math.round(Number(nextTrackId) || 0)), meta) === true
    )
  } catch {
    return false
  }
}

/** Apply gapless/AutoMix options JSON to an existing sink; false when unsupported. */
export function nativeAudioSinkSetMixOptions(sinkId, optionsJson) {
  try {
    const call = loadBinding()?.audioSinkSetMixOptions
    if (typeof call !== 'function') return false
    return call(sinkId, optionsJson) === true
  } catch {
    return false
  }
}

/** Cancel an armed successor / in-flight transition without stopping the current track. */
export function nativeAudioSinkCancelTransition(sinkId) {
  try {
    const call = loadBinding()?.audioSinkCancelTransition
    if (typeof call !== 'function') return false
    return call(sinkId) === true
  } catch {
    return false
  }
}

/** Structured transition decision log (JSON array string); '[]' when unsupported. */
export function nativeAudioSinkTransitionLog(sinkId) {
  try {
    const call = loadBinding()?.audioSinkTransitionLog
    if (typeof call !== 'function') return '[]'
    const raw = call(sinkId)
    return typeof raw === 'string' && raw.length > 0 ? raw : '[]'
  } catch {
    return '[]'
  }
}

export function nativeAudioSinkClearQueueNext(sinkId) {
  try {
    const call = loadBinding()?.audioSinkClearQueueNext
    if (typeof call !== 'function') return false
    return call(sinkId) === true
  } catch {
    return false
  }
}

export function nativeAudioSinkClose(sinkId) {
  try {
    const call = loadBinding()?.audioSinkClose
    return typeof call === 'function' ? call(sinkId) === true : false
  } catch {
    return false
  }
}

export function nativeAudioDevicesEnumerate() {
  try {
    const call = loadBinding()?.audioDevicesEnumerate
    if (typeof call !== 'function') return []
    const raw = call()
    return raw ? JSON.parse(raw) : []
  } catch {
    return []
  }
}

export function nativeAudioSinkSwitchDevice(sinkId, deviceName, exclusive) {
  try {
    const call = loadBinding()?.audioSinkSwitchDevice
    return typeof call === 'function'
      ? call(sinkId, deviceName ?? null, Boolean(exclusive)) === true
      : false
  } catch {
    return false
  }
}

export function nativeParseKgTrack(item) {
  try {
    const call = loadBinding()?.providerParseKgTrack
    if (typeof call !== 'function') return null
    const raw = call(JSON.stringify(item))
    return raw ? JSON.parse(raw) : null
  } catch {
    return null
  }
}

export function nativeParseKwTrack(item) {
  try {
    const call = loadBinding()?.providerParseKwTrack
    if (typeof call !== 'function') return null
    const raw = call(JSON.stringify(item))
    return raw ? JSON.parse(raw) : null
  } catch {
    return null
  }
}

export function nativeParseJooxTrack(item) {
  const payload = JSON.stringify(item ?? null)
  if (Buffer.byteLength(payload) > 8 * 1024 * 1024) throw new Error('JOOX 响应超过 8 MiB 限制')
  try {
    const call = loadBinding()?.providerParseJooxTrack
    if (typeof call !== 'function') return null
    const raw = call(payload)
    return raw ? JSON.parse(raw) : null
  } catch {
    return null
  }
}

/** @returns {Promise<(object | null)[] | null>} */
export async function nativeParseProviderTracks(source, rows) {
  const parse = loadBinding()?.providerParseTrackBatch
  if (typeof parse !== 'function' || rows.length > 1000) return null
  try {
    const payload = JSON.stringify(rows)
    if (Buffer.byteLength(payload) > 8 * 1024 * 1024) return null
    const parsed = JSON.parse(await parse(source, payload))
    return Array.isArray(parsed) && parsed.length === rows.length ? parsed : null
  } catch {
    return null
  }
}

export async function nativeParseJooxSearchPage(response, page, size) {
  const payload = JSON.stringify(response ?? null)
  if (Buffer.byteLength(payload) > 8 * 1024 * 1024) throw new Error('JOOX 响应超过 8 MiB 限制')
  const call = loadBinding()?.providerParseJooxSearchPage
  if (typeof call !== 'function') return null
  return JSON.parse(await call(payload, page, size))
}

export function nativeBuildCustomHttpRequest(item, quality) {
  const call = loadBinding()?.customSourceBuildHttpRequest
  if (typeof call !== 'function') return null
  const { type, id, mid, hash } = item
  return JSON.parse(call(JSON.stringify({ type, id, mid, hash }), quality))
}

export async function nativeParseCustomHttpResponse(bytes, nowMs) {
  const call = loadBinding()?.customSourceParseHttpResponse
  if (typeof call !== 'function') return null
  return JSON.parse(await call(Buffer.from(bytes), nowMs))
}

export function nativeParseContentRange(header) {
  const call = loadBinding()?.networkParseContentRange
  if (typeof call !== 'function') return undefined
  return call(header) ?? null
}

export function nativeKgSign(params, body = '') {
  try {
    const call = loadBinding()?.providerKgSign
    if (typeof call !== 'function') return null
    return call(JSON.stringify(params), body)
  } catch {
    return null
  }
}

export function nativeExtractBackendMusicId(platform, id, mid, hash) {
  try {
    const call = loadBinding()?.providerExtractBackendMusicId
    if (typeof call === 'function') {
      const idStr = id != null ? String(id) : null
      return call(platform, idStr, mid ?? null, hash ?? null)
    }
  } catch {
    // fallback
  }
  switch (platform) {
    case 'qq':
      return mid ?? ''
    case 'joox':
      return mid ?? (id != null ? String(id) : '')
    case 'kg':
      return (hash ?? '').toLowerCase()
    default:
      return id != null ? String(id) : ''
  }
}

// Rust select_optimal_quality（crates/aurora-core/src/provider.rs:863-908）的等级表。
// 兜底必须与它同口径：只做「精确命中、否则取第一个」会让
// ['128k','320k','flac'] + 'hires' 得到 '128k'，而原生得到 'flac'——
// 没构建 .node 的机器上 scripts/m57-rust-ui-migration-tests.mjs:74 会直接红。
function qualityRank(q) {
  switch (q) {
    case 'master':
    case 'atmos_plus':
    case 'atmos':
    case 'dolby':
      return 50
    case 'hires':
      return 40
    case 'flac':
      return 30
    case '320k':
      return 20
    case '128k':
      return 10
    default:
      return 0
  }
}

export function nativeSelectOptimalQuality(availableQualities, preferredQuality) {
  try {
    const call = loadBinding()?.providerSelectOptimalQuality
    if (typeof call === 'function') {
      return call(availableQualities, preferredQuality)
    }
  } catch {
    // fallback
  }
  if (!availableQualities.length) return '128k'
  if (availableQualities.includes(preferredQuality)) return preferredQuality
  const targetRank = qualityRank(preferredQuality)
  let bestSub = null
  let bestSubRank = -1
  let bestOverall = availableQualities[0]
  let bestOverallRank = qualityRank(bestOverall)
  for (const q of availableQualities) {
    const rank = qualityRank(q)
    if (rank <= targetRank && rank > bestSubRank) {
      bestSub = q
      bestSubRank = rank
    }
    if (rank > bestOverallRank) {
      bestOverall = q
      bestOverallRank = rank
    }
  }
  return bestSub ?? bestOverall
}

export function nativeParseMediaInfoResponse(source, qualityId, response, nowMs = Date.now()) {
  try {
    const call = loadBinding()?.providerParseMediaInfoResponse
    if (typeof call !== 'function') return null
    const raw = call(source, qualityId, JSON.stringify(response), nowMs)
    return raw ? JSON.parse(raw) : null
  } catch {
    return null
  }
}

export function nativeParsePlaylistEntry(source, entry) {
  try {
    const call = loadBinding()?.providerParsePlaylistEntry
    if (typeof call !== 'function') return null
    const raw = call(source, JSON.stringify(entry))
    return raw ? JSON.parse(raw) : null
  } catch {
    return null
  }
}

export function nativeParseAlbumEntry(source, entry) {
  try {
    const call = loadBinding()?.providerParseAlbumEntry
    if (typeof call !== 'function') return null
    const raw = call(source, JSON.stringify(entry))
    return raw ? JSON.parse(raw) : null
  } catch {
    return null
  }
}

export function nativeParseArtistEntry(source, entry) {
  try {
    const call = loadBinding()?.providerParseArtistEntry
    if (typeof call !== 'function') return null
    const raw = call(source, JSON.stringify(entry))
    return raw ? JSON.parse(raw) : null
  } catch {
    return null
  }
}

export function nativeMatcherNormalizeMusicText(text) {
  try {
    const raw = loadBinding()?.matcherNormalizeMusicText?.(text)
    if (typeof raw === 'string') return raw
  } catch {
    // fallback
  }
  // 口径必须与 crates/aurora-core/src/matcher.rs:29-80 一致：Rust 只折 U+3000 与
  // U+FF01–U+FF5E，不做 NFKC。用 normalize('NFKC') 会把 ①→1、ﬁ→fi、ｶﾞ→ガ、
  // Ⅳ→iv、㎡→m2 折掉，同一对标题在原生可用与不可用时判成不同的歌。
  let folded = ''
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0
    if (code === 0x3000) folded += ' '
    else if (code >= 0xff01 && code <= 0xff5e) folded += String.fromCodePoint(code - 0xfee0)
    else folded += ch
  }
  return folded
    .toLowerCase()
    .replace(/\b(?:feat|ft)\.?\b/gu, '')
    .replace(/[^\p{L}\p{N}]+/gu, '')
}

export function nativeMatcherArtistsMatch(left, right) {
  try {
    const res = loadBinding()?.matcherArtistsMatch?.(left, right)
    if (typeof res === 'boolean') return res
  } catch {
    // fallback
  }
  const a = nativeMatcherNormalizeMusicText(left)
  const b = nativeMatcherNormalizeMusicText(right)
  return !!a && !!b && (a === b || a.includes(b) || b.includes(a))
}

export function nativeMatcherSelectEnrichmentCandidate(tags, duration, candidates) {
  try {
    const call = loadBinding()?.matcherSelectEnrichmentCandidate
    if (typeof call === 'function') {
      const raw = call(
        JSON.stringify(tags),
        Math.max(0, Math.round(duration)),
        JSON.stringify(candidates)
      )
      if (raw) return JSON.parse(raw)
      return null
    }
  } catch {
    // fallback
  }
  const title = nativeMatcherNormalizeMusicText(tags.title)
  if (!title || !nativeMatcherNormalizeMusicText(tags.artist)) return null
  const matches = candidates.filter((candidate) => {
    if (candidate.type === 'local' || nativeMatcherNormalizeMusicText(candidate.title) !== title)
      return false
    if (!nativeMatcherArtistsMatch(tags.artist, candidate.artist)) return false
    const candDur = candidate.duration ?? 0
    if (duration > 0 && candDur > 0 && Math.abs(duration - candDur) > 5000) return false
    return true
  })
  return matches.length === 1 ? matches[0] : null
}

/**
 * 与 crates/aurora-core/src/matcher.rs:139-167 的 levenshtein_similarity 一致：
 * 按字符（不是 UTF-16 码元）算编辑距离再归一化到 0..=1。降级路径少这一层，
 * 拼写近似但不相等的标题就会从 0.8 掉到 0，排序随之翻转。
 */
function levenshteinSimilarity(a, b) {
  const aChars = Array.from(a)
  const bChars = Array.from(b)
  const m = aChars.length
  const n = bChars.length
  if (m === 0 && n === 0) return 1
  if (m === 0 || n === 0) return 0
  const dp = new Array(n + 1)
  for (let j = 0; j <= n; j++) dp[j] = j
  for (let i = 1; i <= m; i++) {
    let prev = dp[0]
    dp[0] = i
    for (let j = 1; j <= n; j++) {
      const temp = dp[j]
      const cost = aChars[i - 1] === bChars[j - 1] ? 0 : 1
      dp[j] = Math.min(dp[j] + 1, dp[j - 1] + 1, prev + cost)
      prev = temp
    }
  }
  return 1 - dp[n] / Math.max(m, n)
}

/**
 * Rust 的 ratio 用 str::len()，即 UTF-8 字节数；JS 的 String.length 是 UTF-16 码元数。
 * 纯 ASCII 两者相同，中文差三倍：`夜曲` 字节 6 / 码元 2，于是同一条候选在
 * 原生可用时得 0.85、走兜底时得 0.7833，排序会翻。这里按 UTF-8 字节数取长。
 */
function utf8Length(value) {
  return Buffer.byteLength(value, 'utf8')
}
export function nativeMatcherScoreMusicMatch(
  tagTitle,
  tagArtist,
  tagDuration,
  candidateTitle,
  candidateArtist,
  candidateDuration
) {
  try {
    const score = loadBinding()?.matcherScoreMusicMatch?.(
      tagTitle,
      tagArtist,
      Math.max(0, Math.round(tagDuration)),
      candidateTitle,
      candidateArtist,
      Math.max(0, Math.round(candidateDuration))
    )
    if (typeof score === 'number' && Number.isFinite(score)) return score
  } catch {
    // fallback
  }
  const tNorm = nativeMatcherNormalizeMusicText(tagTitle)
  const cNorm = nativeMatcherNormalizeMusicText(candidateTitle)
  if (!tNorm || !cNorm) return 0
  let score = 0
  // 下面三段权重逐项对齐 crates/aurora-core/src/matcher.rs:189-227。
  // 降级路径此前把「包含关系」写死成 0.4、把「拼写近似」直接记 0、
  // 时长缺失也不给保底分，于是原生可用与不可用时同一组候选排序会翻转。
  if (tNorm === cNorm) {
    score += 0.6
  } else if (tNorm.includes(cNorm) || cNorm.includes(tNorm)) {
    const ratio =
      Math.min(utf8Length(tNorm), utf8Length(cNorm)) /
      Math.max(utf8Length(tNorm), utf8Length(cNorm))
    score += 0.3 + 0.25 * ratio
  } else {
    score += 0.5 * levenshteinSimilarity(tNorm, cNorm)
  }
  const aNorm = nativeMatcherNormalizeMusicText(tagArtist)
  const caNorm = nativeMatcherNormalizeMusicText(candidateArtist)
  if (aNorm && caNorm) {
    if (aNorm === caNorm) score += 0.3
    else if (aNorm.includes(caNorm) || caNorm.includes(aNorm)) score += 0.2
    else score += 0.2 * levenshteinSimilarity(aNorm, caNorm)
  }
  if (tagDuration > 0 && candidateDuration > 0) {
    const diff = Math.abs(tagDuration - candidateDuration)
    if (diff <= 2000) score += 0.1
    else if (diff <= 5000) score += 0.05
    else if (diff > 15000) score -= 0.15
  } else {
    score += 0.05
  }
  return Math.max(0, Math.min(1, score))
}

export function nativeMatcherRankCandidates(tags, duration, candidates) {
  try {
    const call = loadBinding()?.matcherRankCandidates
    if (typeof call === 'function') {
      const raw = call(
        JSON.stringify(tags),
        Math.max(0, Math.round(duration)),
        JSON.stringify(candidates)
      )
      if (raw) return JSON.parse(raw)
    }
  } catch {
    // fallback
  }
  return candidates
    .filter((c) => c.type !== 'local')
    .map((item) => {
      const score = nativeMatcherScoreMusicMatch(
        tags.title,
        tags.artist,
        duration,
        item.title,
        item.artist,
        item.duration ?? 0
      )
      return {
        item,
        score,
        titleMatched:
          nativeMatcherNormalizeMusicText(item.title) ===
          nativeMatcherNormalizeMusicText(tags.title),
        artistMatched: nativeMatcherArtistsMatch(tags.artist, item.artist),
        durationDiffMs:
          duration > 0 && (item.duration ?? 0) > 0 ? Math.abs(duration - (item.duration ?? 0)) : 0
      }
    })
    .sort((a, b) => b.score - a.score)
}

export function nativeDownloadSniffAudioExtension(filePath) {
  try {
    const raw = loadBinding()?.downloadSniffAudioExtension?.(filePath)
    if (typeof raw === 'string') return raw
  } catch {
    // fallback
  }
  return null
}

export function nativeDownloadParseFlacQualityTag(filePath) {
  try {
    const raw = loadBinding()?.downloadParseFlacQualityTag?.(filePath)
    if (typeof raw === 'string') return raw
  } catch {
    // fallback
  }
  return null
}

export function nativeDownloadNormalizeTitle(title) {
  try {
    const raw = loadBinding()?.downloadNormalizeTitle?.(title)
    if (typeof raw === 'string') return raw
  } catch {
    // fallback
  }
  return title.toLowerCase().replace(/[\s()（）【】\-—_·,.，。'"'""?!:：;；]/g, '')
}

export function nativeDownloadSelectAlternativeCandidate(targetTitle, candidates) {
  try {
    const call = loadBinding()?.downloadSelectAlternativeCandidate
    if (typeof call === 'function') {
      const raw = call(targetTitle, JSON.stringify(candidates))
      if (raw) return JSON.parse(raw)
    }
  } catch {
    // fallback
  }
  const target = nativeDownloadNormalizeTitle(targetTitle)
  if (!target) return null
  return candidates.find((c) => nativeDownloadNormalizeTitle(c.title) === target) ?? null
}

// Local-library write commands (MR-03). Missing exports return null/false so the
// store keeps its better-sqlite3 fallback; command errors propagate to the caller.
export function nativeExecuteLiveLibraryWrite(path, sessionId, op, argsJson) {
  const call = loadBinding()?.executeLiveLibraryWrite
  if (typeof call !== 'function') return null
  return call(path, sessionId, op, argsJson)
}

export function nativeBeginLiveLibraryWrite(path) {
  const call = loadBinding()?.beginLiveLibraryWrite
  if (typeof call !== 'function') return null
  return call(path)
}

export function nativeCommitLiveLibraryWrite(sessionId) {
  const call = loadBinding()?.commitLiveLibraryWrite
  if (typeof call !== 'function') return false
  return call(sessionId) !== false
}

export function nativeRollbackLiveLibraryWrite(sessionId) {
  const call = loadBinding()?.rollbackLiveLibraryWrite
  if (typeof call !== 'function') return false
  return call(sessionId) !== false
}

export function nativeCloseLiveLibraryConnections() {
  const call = loadBinding()?.closeLiveLibraryConnections
  if (typeof call !== 'function') return false
  call()
  return true
}

export async function nativeSnapshotLiveLibraryIndex(sourcePath, destPath) {
  const call = loadBinding()?.snapshotLiveLibraryIndex
  if (typeof call !== 'function') return null
  return await call(sourcePath, destPath)
}

// LX sync codec/crypto/list-plan/RPC (MR-04). Missing exports return null/false so
// callers keep the TypeScript fallback; errors thrown by Rust propagate unchanged.
export function nativeSyncSongFromJson(inputJson) {
  const call = loadBinding()?.syncSongFromJson
  if (typeof call !== 'function') return null
  return call(inputJson)
}

export function nativeSyncSongToJson(inputJson) {
  const call = loadBinding()?.syncSongToJson
  if (typeof call !== 'function') return null
  return call(inputJson)
}

export function nativeSyncDeriveAesKey(password) {
  const call = loadBinding()?.syncDeriveAesKey
  if (typeof call !== 'function') return null
  return call(password)
}

export function nativeSyncAesEncrypt(plain, keyB64) {
  const call = loadBinding()?.syncAesEncrypt
  if (typeof call !== 'function') return null
  return call(plain, keyB64)
}

export function nativeSyncAesDecrypt(cipherB64, keyB64) {
  const call = loadBinding()?.syncAesDecrypt
  if (typeof call !== 'function') return null
  return call(cipherB64, keyB64)
}

export function nativeSyncMd5OfListData(jsonText) {
  const call = loadBinding()?.syncMd5OfListData
  if (typeof call !== 'function') return null
  return call(jsonText)
}

export function nativeSyncCompressMsg(msg) {
  const call = loadBinding()?.syncCompressMsg
  if (typeof call !== 'function') return null
  return call(msg)
}

export function nativeSyncDecompressMsg(msg) {
  const call = loadBinding()?.syncDecompressMsg
  if (typeof call !== 'function') return null
  return call(msg)
}

export function nativeSyncDecompressGzipBytes(data) {
  const call = loadBinding()?.syncDecompressGzipBytes
  if (typeof call !== 'function') return null
  return call(data)
}

export function nativeSyncIsGzipBytes(data) {
  const call = loadBinding()?.syncIsGzipBytes
  if (typeof call !== 'function') return null
  return call(data)
}

export function nativeSyncBuildListData(inputJson) {
  const call = loadBinding()?.syncBuildListData
  if (typeof call !== 'function') return null
  return call(inputJson)
}

export function nativeSyncPlanListData(inputJson) {
  const call = loadBinding()?.syncPlanListData
  if (typeof call !== 'function') return null
  return call(inputJson)
}

export function nativeSyncPlanSyncAction(inputJson) {
  const call = loadBinding()?.syncPlanSyncAction
  if (typeof call !== 'function') return null
  return call(inputJson)
}

export function nativeSyncRpcBuildRequest(method, seq, argsJson) {
  const call = loadBinding()?.syncRpcBuildRequest
  if (typeof call !== 'function') return null
  return call(method, seq, argsJson)
}

export function nativeSyncRpcClassifyIncoming(text) {
  const call = loadBinding()?.syncRpcClassifyIncoming
  if (typeof call !== 'function') return null
  return call(text)
}

export function nativeSyncRpcEncodeReplyOk(name, resultJson) {
  const call = loadBinding()?.syncRpcEncodeReplyOk
  if (typeof call !== 'function') return null
  return call(name, resultJson)
}

export function nativeSyncRpcEncodeReplyError(name, err) {
  const call = loadBinding()?.syncRpcEncodeReplyError
  if (typeof call !== 'function') return null
  return call(name, err)
}

// Download naming/album-folder/queue/segment planning (MR-05). Missing exports
// return null so callers fall back to the TS implementations; Rust errors throw.
export function nativeDownloadSanitizeName(name) {
  const call = loadBinding()?.downloadSanitizeName
  if (typeof call !== 'function') return null
  return call(name)
}

export function nativeDownloadBuildAlbumSubDir(inputJson) {
  const call = loadBinding()?.downloadBuildAlbumSubDir
  if (typeof call !== 'function') return null
  return call(inputJson)
}

export function nativeDownloadResolveAlbumAudioSummary(tasksJson) {
  const call = loadBinding()?.downloadResolveAlbumAudioSummary
  if (typeof call !== 'function') return null
  return call(tasksJson)
}

export function nativeDownloadSanitizeDiscFolder(inputJson) {
  const call = loadBinding()?.downloadSanitizeDiscFolder
  if (typeof call !== 'function') return null
  return call(inputJson)
}

export function nativeDownloadRequiresAudioInspection(style, customTemplate) {
  const call = loadBinding()?.downloadRequiresAudioInspection
  if (typeof call !== 'function') return null
  return call(style, customTemplate ?? null)
}

export function nativeDownloadBuildTrackFileName(inputJson) {
  const call = loadBinding()?.downloadBuildTrackFileName
  if (typeof call !== 'function') return null
  return call(inputJson)
}

export function nativeDownloadExtForQuality(qualityId, source, optionsJson) {
  const call = loadBinding()?.downloadExtForQuality
  if (typeof call !== 'function') return null
  return call(qualityId, source, optionsJson)
}

export function nativeDownloadPlanQueueSchedule(inputJson) {
  const call = loadBinding()?.downloadPlanQueueSchedule
  if (typeof call !== 'function') return null
  return call(inputJson)
}

export function nativeDownloadPlanTaskTransition(status, action) {
  const call = loadBinding()?.downloadPlanTaskTransition
  if (typeof call !== 'function') return null
  return call(status, action)
}

export function nativeDownloadPlanLoadTasks(tasksJson) {
  const call = loadBinding()?.downloadPlanLoadTasks
  if (typeof call !== 'function') return null
  return call(tasksJson)
}

export function nativeDownloadPlanSegmentRanges(inputJson) {
  const call = loadBinding()?.downloadPlanSegmentRanges
  if (typeof call !== 'function') return null
  return call(inputJson)
}

export function nativeDownloadShouldTrySegmented(inputJson) {
  const call = loadBinding()?.downloadShouldTrySegmented
  if (typeof call !== 'function') return null
  return call(inputJson)
}

// Streaming protocol state-machine planning (MR-06). Missing export -> null;
// Rust errors propagate unchanged.
export function nativeStreamProtocolResolveLocalRange(range, size) {
  const call = loadBinding()?.streamProtocolResolveLocalRange
  return typeof call === 'function' ? call(range ?? null, size) : null
}
export function nativeStreamProtocolLocalFilePlan(path, exists, size, range) {
  const call = loadBinding()?.streamProtocolLocalFilePlan
  return typeof call === 'function' ? call(path, exists, size, range ?? null) : null
}
export function nativeStreamProtocolRegistryRegister(inputJson) {
  const call = loadBinding()?.streamProtocolRegistryRegister
  return typeof call === 'function' ? call(inputJson) : null
}
export function nativeStreamProtocolRegistryTouch(token) {
  const call = loadBinding()?.streamProtocolRegistryTouch
  return typeof call === 'function' ? call(token) : null
}
export function nativeStreamProtocolRegistryClearToken(token) {
  const call = loadBinding()?.streamProtocolRegistryClearToken
  return typeof call === 'function' ? call(token) : null
}
export function nativeStreamProtocolRegistryClearCencKey(token) {
  const call = loadBinding()?.streamProtocolRegistryClearCencKey
  return typeof call === 'function' ? call(token) : null
}
export function nativeStreamProtocolRegistryResetForTests() {
  const call = loadBinding()?.streamProtocolRegistryResetForTests
  return typeof call === 'function' ? call() : null
}
export function nativeStreamProtocolPlanUpstreamRequest(inputJson) {
  const call = loadBinding()?.streamProtocolPlanUpstreamRequest
  return typeof call === 'function' ? call(inputJson) : null
}
export function nativeStreamProtocolPlanRetry(inputJson) {
  const call = loadBinding()?.streamProtocolPlanRetry
  return typeof call === 'function' ? call(inputJson) : null
}
export function nativeStreamProtocolPlanUpstreamResponse(inputJson) {
  const call = loadBinding()?.streamProtocolPlanUpstreamResponse
  return typeof call === 'function' ? call(inputJson) : null
}
export function nativeStreamProtocolPrefetchEligible(inputJson) {
  const call = loadBinding()?.streamProtocolPrefetchEligible
  return typeof call === 'function' ? call(inputJson) : null
}
export function nativeStreamProtocolRequiresAv3aProbe(url, source, quality) {
  const call = loadBinding()?.streamProtocolRequiresAv3aProbe
  return typeof call === 'function' ? call(url, source, quality) : null
}
export function nativeStreamProtocolMimeFromUrl(url) {
  const call = loadBinding()?.streamProtocolMimeFromUrl
  return typeof call === 'function' ? call(url) : null
}
export function nativeStreamProtocolCencBoxHeader(bytes, offset, fileSize) {
  const call = loadBinding()?.streamProtocolCencBoxHeader
  return typeof call === 'function' ? call(bytes, offset, fileSize) : null
}
export function nativeStreamProtocolCencBoxAction(inputJson) {
  const call = loadBinding()?.streamProtocolCencBoxAction
  return typeof call === 'function' ? call(inputJson) : null
}
export function nativeStreamProtocolCencChunkPlan(inputJson) {
  const call = loadBinding()?.streamProtocolCencChunkPlan
  return typeof call === 'function' ? call(inputJson) : null
}
export function nativeStreamProtocolIsValidCencHex(value) {
  const call = loadBinding()?.streamProtocolIsValidCencHex
  return typeof call === 'function' ? call(value) : null
}
export function nativeStreamProtocolCencNextStep(inputJson) {
  const call = loadBinding()?.streamProtocolCencNextStep
  return typeof call === 'function' ? call(inputJson) : null
}

// MR-07 updater/app-status/CDK auth wrappers (F3/F2). Missing export -> null.
export function nativeUpdaterSelectUpdate(releasesJson, current, target) {
  const call = loadBinding()?.updaterSelectUpdate
  return typeof call === 'function' ? call(releasesJson, current, target) : null
}
export function nativeUpdaterInstallerFor(platform, arch, isDeb) {
  const call = loadBinding()?.updaterInstallerFor
  return typeof call === 'function' ? (call(platform, arch, isDeb) ?? null) : null
}
export function nativeUpdaterTransition(inputJson) {
  const call = loadBinding()?.updaterTransition
  return typeof call === 'function' ? call(inputJson) : null
}
export function nativeUpdaterIsAllowedUrl(candidate, releaseUrl, downloadUrl) {
  const call = loadBinding()?.updaterIsAllowedUrl
  return typeof call === 'function' ? call(candidate, releaseUrl, downloadUrl) : null
}
export function nativeUpdaterVerifyIntegrity(actualSize, actualSha256, expectedSize, expectedSha256) {
  const call = loadBinding()?.updaterVerifyIntegrity
  return typeof call === 'function' ? call(actualSize, actualSha256, expectedSize, expectedSha256) : null
}
export function nativeAppStatusParseResponse(inputJson, nowMs) {
  const call = loadBinding()?.appStatusParseResponse
  return typeof call === 'function' ? call(inputJson, nowMs) : null
}
export function nativeAppStatusShouldAutoShow(statusJson, dismissedId) {
  const call = loadBinding()?.appStatusShouldAutoShow
  return typeof call === 'function' ? call(statusJson, dismissedId) : null
}
export function nativeAppStatusIsSafeUrl(raw) {
  const call = loadBinding()?.appStatusIsSafeUrl
  return typeof call === 'function' ? call(raw) : null
}
export function nativeAuthClassifyCheckSuccess(bodyJson, authst) {
  const call = loadBinding()?.authClassifyCheckSuccess
  return typeof call === 'function' ? call(bodyJson, authst) : null
}
export function nativeAuthClassifyCheckError(inputJson, authst) {
  const call = loadBinding()?.authClassifyCheckError
  return typeof call === 'function' ? call(inputJson, authst) : null
}
export function nativeAuthPlanValidateAndSave(inputJson) {
  const call = loadBinding()?.authPlanValidateAndSave
  return typeof call === 'function' ? call(inputJson) : null
}
export function nativeAuthParseCdkQuery(status, bodyJson) {
  const call = loadBinding()?.authParseCdkQuery
  return typeof call === 'function' ? call(status, bodyJson) : null
}
