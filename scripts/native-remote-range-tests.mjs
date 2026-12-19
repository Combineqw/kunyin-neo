import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createRequire } from 'node:module'
import { NativeRemoteUrlExpired, readNativeAudioRange } from '../src/main/audio/nativeRemoteRanges.ts'
import {
  NativeRemoteLookahead,
  NATIVE_REMOTE_BLOCK_BYTES,
  readNativeRemoteStart
} from '../src/main/audio/nativeRemoteLookahead.ts'
import { parseCatalogEntries } from '../src/main/providers/parseCatalogEntries.ts'

const requestUrl = 'https://fixture.invalid/sample.flac'
const fullSize = 9
const step = 4
const noAbort = new AbortController().signal

test('async Rust provider page mapping matches individual parsers and keeps row alignment', async () => {
  const binding = createRequire(import.meta.url)('../crates/aurora-native')
  const fixtures = [
    ['qq', binding.providerParseQqTrack, { id: 100, mid: 'fixture', title: 'QQ', file: {} }],
    ['wy', binding.providerParseWyTrack, { id: 200, name: 'WY' }],
    ['kg', binding.providerParseKgTrack, { FileHash: 'FIXTUREHASH', FileSize: 100, SongName: 'KG', MixSongID: '300' }],
    ['kw', binding.providerParseKwTrack, { MUSICRID: 'MUSIC_400', SONGNAME: 'KW', N_MINFO: 'level:p,bitrate:320,format:mp3,size:4MB' }]
  ]
  for (const [source, parse, fixture] of fixtures) {
    const original = JSON.parse(parse(JSON.stringify(fixture)))
    assert.equal(original.type, source)
    const pending = binding.providerParseTrackBatch(source, JSON.stringify([null, fixture]))
    assert.ok(pending instanceof Promise)
    assert.deepEqual(JSON.parse(await pending), [null, original])
  }
})

test('async Rust catalog mapping preserves individual parsers and row fallback', async () => {
  const binding = createRequire(import.meta.url)('../crates/aurora-native')
  const fixtures = [
    ['qq', 'album', binding.providerParseAlbumEntry, { albumMID: 'a1', albumName: 'Album' }],
    ['qq', 'artist', binding.providerParseArtistEntry, { singerMID: 's1', singerName: 'Singer' }],
    ['qq', 'playlist', binding.providerParsePlaylistEntry, { dissid: 1, dissname: 'Playlist' }],
    ['wy', 'album', binding.providerParseAlbumEntry, { id: 2, name: 'Album' }],
    ['wy', 'artist', binding.providerParseArtistEntry, { id: 3, name: 'Singer' }],
    ['wy', 'playlist', binding.providerParsePlaylistEntry, { id: 4, name: 'Playlist' }]
  ]
  for (const [source, kind, parse, fixture] of fixtures) {
    const original = JSON.parse(parse(source, JSON.stringify(fixture)))
    assert.equal(original.source, source)
    const rows = [fixture, { legacy: true }, null, fixture]
    const pending = binding.providerParseCatalogBatch(source, kind, JSON.stringify(rows))
    assert.ok(pending instanceof Promise)
    assert.deepEqual(JSON.parse(await pending), [original, null, null, original])
    const parsed = await parseCatalogEntries(source, kind, rows, (row, native) =>
      native ?? (row.legacy ? { source, id: 'legacy' } : null)
    )
    assert.deepEqual(parsed, [original, { source, id: 'legacy' }, original])
  }
})

test('production native cache bounds online ranges ahead of the decoder and preserves the tail', () => {
  const binding = createRequire(import.meta.url)('../crates/aurora-native')
  const cacheId = 'online-range-watermark-fixture'
  const block = 256 * 1024
  const limit = 2 * 1024 * 1024
  try {
    binding.streamCacheCreate(cacheId, 8 * block)
    binding.streamCacheSetTotalLength(cacheId, limit + 17)
    assert.equal(binding.streamCacheNextOnlineReadSize(cacheId, 0, block), block)
    assert.equal(binding.streamCacheNextOnlineReadSize(cacheId, limit - block, block), block)
    assert.equal(binding.streamCacheNextOnlineReadSize(cacheId, limit, block), 0)
    binding.streamCacheSetTotalLength(cacheId, limit - block + 17)
    assert.equal(binding.streamCacheNextOnlineReadSize(cacheId, limit - block, block), 17)
  } finally {
    binding.streamCacheClose(cacheId)
  }
})

function response(start, end, { fields = {}, url = requestUrl, status = 206, body, total = fullSize } = {}) {
  const result = new Response(body ?? new Uint8Array(end - start + 1).fill(start), {
    status,
    headers: {
      'Content-Range': `bytes ${start}-${end}/${total}`,
      'Content-Type': 'audio/flac',
      'Content-Length': end - start + 1,
      ETag: '"v1"',
      ...fields
    }
  })
  Object.defineProperty(result, 'url', { value: url })
  return result
}

test('uses exact ranges and If-Range, with a shorter final block', async () => {
  const calls = []
  const transport = async (headers) => {
    calls.push(headers)
    if (calls.length === 1) return response(0, 3)
    return response(8, 8)
  }
  const first = await readNativeAudioRange(transport, 0, step, 64, noAbort)
  assert.equal(first.total, fullSize)
  assert.equal(first.url, requestUrl)
  assert.equal(first.mime, 'audio/flac')
  assert.deepEqual(first.bytes, new Uint8Array(4))
  const last = await readNativeAudioRange(transport, 8, step, 64, noAbort, first)
  assert.deepEqual(last.bytes, Uint8Array.of(8))
  assert.deepEqual(calls, [
    { Range: 'bytes=0-3', 'Accept-Encoding': 'identity' },
    { Range: 'bytes=8-8', 'Accept-Encoding': 'identity', 'If-Range': '"v1"' }
  ])
})

test('accepts a representation shorter than the first requested block', async () => {
  const result = await readNativeAudioRange(async () => response(0, 1, { total: 2 }), 0, step, 64, noAbort)
  assert.equal(result.bytes.length, 2)
})

test('classifies expired URLs before parsing Range metadata', async () => {
  for (const status of [401, 403, 410]) {
    await assert.rejects(
      readNativeAudioRange(async () => new Response('Gone', { status }), 0, step, 64, noAbort),
      NativeRemoteUrlExpired
    )
  }
  await assert.rejects(
    readNativeAudioRange(async () => new Response('Unavailable', { status: 503 }), 0, step, 64, noAbort),
    /一致的音频区间/
  )
})

test('rejects changed origin, validator and total in a subsequent block', async () => {
  const known = { url: requestUrl, etag: '"v1"', total: fullSize }
  for (const options of [
    { url: 'https://other.invalid/sample.flac' },
    { fields: { ETag: '"v2"' } },
    { total: 10 }
  ]) {
    await assert.rejects(
      readNativeAudioRange(async () => response(4, 7, options), 4, step, 64, noAbort, known),
      /区间/
    )
  }
})

test('rejects a range lie, overflow, weak validator, encoding and invalid framing', async () => {
  for (const fixture of [
    () => response(0, 3, { status: 200 }),
    () => response(0, 2),
    () => response(1, 3),
    () => response(0, 3, { fields: { ETag: 'W/"v1"' } }),
    () => response(0, 3, { fields: { 'Content-Encoding': 'gzip' } }),
    () => response(0, 3, { fields: { 'Content-Length': 5 } }),
    () => response(0, 3, { total: 65 }),
    () => response(0, 3, { body: Uint8Array.of(0, 1, 2) }),
    () => response(0, 3, { body: Uint8Array.of(0, 1, 2, 3, 4) })
  ]) {
    await assert.rejects(readNativeAudioRange(async () => fixture(), 0, step, 64, noAbort), /区间/)
  }
})

test('aborts the active response body and skips already-cancelled work', async () => {
  const abort = new AbortController()
  let transportCalls = 0
  let cancelled = false
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(Uint8Array.of(0))
    },
    cancel() {
      cancelled = true
    }
  })
  const transport = async (_headers, signal) => {
    transportCalls += 1
    assert.equal(signal.aborted, false)
    return response(0, 3, { body })
  }
  const getting = readNativeAudioRange(transport, 0, step, 64, abort.signal)
  await new Promise((resolve) => setImmediate(resolve))
  abort.abort()
  await assert.rejects(getting, { name: 'AbortError' })
  assert.equal(cancelled, true)
  await assert.rejects(readNativeAudioRange(transport, 0, step, 64, abort.signal), { name: 'AbortError' })
  assert.equal(transportCalls, 1)
})

function warmFixture({ expire = 0, reusable = true } = {}) {
  return {
    requestUrl,
    expire,
    format: 'flac',
    first: {
      url: requestUrl, etag: '"v1"', total: 4, mime: 'audio/flac', reusable,
      bytes: Uint8Array.of(0x66, 0x4c, 0x61, 0x43)
    }
  }
}

test('warms exactly the first bounded block and probes the supported format', async () => {
  const calls = []
  const bytes = warmFixture().first.bytes
  const start = await readNativeRemoteStart(async (headers) => {
    calls.push(headers)
    return response(0, bytes.length - 1, { body: bytes, total: bytes.length })
  }, noAbort)
  assert.equal(start.format, 'flac')
  assert.deepEqual(start.first.bytes, bytes)
  assert.deepEqual(calls, [{
    Range: 'bytes=0-' + (NATIVE_REMOTE_BLOCK_BYTES - 1),
    'Accept-Encoding': 'identity'
  }])
  await assert.rejects(
    readNativeRemoteStart(async () => response(0, 1, { total: 2 }), noAbort),
    /MP3 和 FLAC/
  )
})

test('serving a foreground range and reusing a speculative block use different cache policies', async () => {
  for (const fields of [
    { 'Cache-Control': 'no-store' },
    { 'Cache-Control': 'private, max-age="0"' },
    { 'Cache-Control': 'no-cache' },
    { Vary: 'Range' }
  ]) {
    const block = await readNativeAudioRange(async () => response(0, 3, { fields }), 0, step, 64, noAbort)
    assert.equal(block.reusable, false)
    assert.equal(block.bytes.length, 4)
  }
})

test('consumes a ready block exactly once, bound to session, track, quality and source', async () => {
  const warm = new NativeRemoteLookahead()
  const key = 'next_flac_builtin'
  const fixture = warmFixture()
  await warm.prepare('sessionA', key, async () => fixture)
  assert.equal(warm.take('sessionA', key), fixture)
  assert.equal(warm.take('sessionA', key), undefined)
  await warm.prepare('sessionA', key, async () => fixture)
  assert.equal(warm.take('sessionB', key), undefined)
  await warm.prepare('sessionA', key, async () => fixture)
  assert.equal(warm.take('sessionA', 'next_mp3_builtin'), undefined)
  await warm.prepare('sessionA', key, async () => fixture)
  assert.equal(warm.take('sessionA', 'next_flac_custom'), undefined)
})

test('unfinished lookahead never delays playback, and a replaced request cannot publish', async () => {
  const warm = new NativeRemoteLookahead()
  let finish, running
  const pending = warm.prepare('sessionA', 'old', (signal) => {
    running = signal
    return new Promise((resolve) => { finish = resolve })
  })
  const ready = warmFixture()
  await warm.prepare('sessionA', 'new', async () => ready)
  assert.equal(running.aborted, true)
  finish(warmFixture())
  await pending
  warm.cancel('sessionB')
  assert.equal(warm.take('sessionA', 'new'), ready)

  const raced = warm.prepare('sessionB', 'track', (signal) => {
    running = signal
    return new Promise((resolve) => { finish = resolve })
  })
  assert.equal(warm.take('sessionB', 'track'), undefined)
  assert.equal(running.aborted, true)
  finish(ready)
  await raced
  assert.equal(warm.take('sessionB', 'track'), undefined)
})

test('discards expired or uncacheable starts', async () => {
  const warm = new NativeRemoteLookahead()
  await warm.prepare('session', 'track', async () => warmFixture({ expire: Date.now() - 1 }))
  assert.equal(warm.take('session', 'track'), undefined)
  await warm.prepare('session', 'track', async () => warmFixture({ reusable: false }))
  assert.equal(warm.take('session', 'track'), undefined)
})
