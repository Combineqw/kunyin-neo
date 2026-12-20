import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { registerHooks } from 'node:module'
import { transformSync } from 'esbuild'
import { createPinia, setActivePinia } from 'pinia'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = path.resolve(process.env.AM_PROVIDER_ROOT || process.cwd())
const fileUrl = (relative) => pathToFileURL(path.join(root, relative)).href
const commonUrl = fileUrl('src/common/constants.ts')
const appApiEngineUrl = fileUrl('src/main/net/appApiEngine.ts')
const musicUrl = fileUrl('src/common/types/music.ts')
const state = {
  authst: 'test-auth-key',
  requests: [],
  replies: [],
  requestError: null,
  realCatalog: process.argv.includes('--live-catalog')
}
globalThis.__amProviderTest = state

const modules = new Map([
  [
    'am-provider-test:common',
    `export * from ${JSON.stringify(commonUrl)};
     export { EMPTY_LYRIC } from ${JSON.stringify(musicUrl)};
     export async function runSourceSearches() { return []; }`
  ],
  [
    'am-provider-test:appApi',
    `import { AppApiError, parseAppApiJson } from 'am-provider-test:engine';
     export { AppApiError };
     export async function appApiPostJson(path, body, options = {}) {
       const state = globalThis.__amProviderTest;
       state.requests.push({ url: 'https://c.wwwweb.top' + path, options: { method: 'POST', headers: { ...(options.headers || {}), 'Content-Type': 'application/json' }, body: JSON.stringify(body), redirect: 'error', signal: options.signal } });
       if (state.requestError) throw state.requestError;
       const reply = state.replies.shift();
       const status = reply && typeof reply === 'object' && '__status' in reply ? reply.__status : 200;
       const { __status, ...payload } = reply ?? {};
       return parseAppApiJson({ status, text: JSON.stringify(payload), encrypted: false });
     }`,
  ],
  [
    'am-provider-test:auth',
    `export function currentAuthst() { return globalThis.__amProviderTest.authst; }`
  ],
  [
    'am-provider-test:request',
    `export async function requestJson(url, options) {
       const state = globalThis.__amProviderTest;
       state.requests.push({ url, options });
       if (state.requestError) throw state.requestError;
       if (state.replies.length || !state.realCatalog) return state.replies.shift();
       const target = new URL(url);
       if (target.origin !== 'https://itunes.apple.com') throw new Error('Unexpected live origin');
       for (const [key, value] of Object.entries(options.query)) target.searchParams.set(key, value);
       return (await fetch(target, { redirect: options.redirect, signal: options.signal })).json();
     }`
  ]
])

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@common') return { url: 'am-provider-test:common', shortCircuit: true }
    if (specifier === 'am-provider-test:engine') return { url: appApiEngineUrl, shortCircuit: true }
    if (specifier === 'am-provider-test:appApi') return { url: 'am-provider-test:appApi', shortCircuit: true }
    if (specifier === 'music-lyric-kit') {
      return {
        url: fileUrl('src/renderer/src/lyric/kit/main/index.ts'),
        shortCircuit: true
      }
    }
    if (context.parentURL?.includes('/providers/am/')) {
      if (specifier === '../../auth/manager')
        return { url: 'am-provider-test:auth', shortCircuit: true }
      if (specifier === '../../net/request')
        return { url: 'am-provider-test:request', shortCircuit: true }
      if (specifier === '../../net/appApi') return { url: 'am-provider-test:appApi', shortCircuit: true }
    }
    try {
      return nextResolve(specifier, context)
    } catch (error) {
      if (!specifier.startsWith('.')) throw error
      for (const suffix of ['.ts', '/index.ts']) {
        try {
          return nextResolve(specifier + suffix, context)
        } catch {
          // Try the next TypeScript entry shape.
        }
      }
      throw error
    }
  },
  load(url, context, nextLoad) {
    if (modules.has(url)) {
      return { format: 'module', source: modules.get(url), shortCircuit: true }
    }
    if (url.endsWith('.ts')) {
      const source = fs.readFileSync(fileURLToPath(url), 'utf8')
      return {
        format: 'module',
        source: transformSync(source, { loader: 'ts', format: 'esm', target: 'es2022' }).code,
        shortCircuit: true
      }
    }
    return nextLoad(url, context)
  }
})

const { AmProvider } = await import(fileUrl('src/main/providers/am/index.ts'))
const { amPost } = await import(fileUrl('src/main/providers/am/api.ts'))
const constants = await import(commonUrl)
const searchStore = await import(fileUrl('src/renderer/src/stores/search.ts'))
const { songToJson } = await import(fileUrl('src/main/modules/sync/codec.ts'))
const { parseItunesTtml } = await import(fileUrl('src/renderer/src/composables/parseItunesTtml.ts'))
const { Lyric } = await import('music-lyric-kit')
const provider = new AmProvider()

function setReplies(...replies) {
  state.replies = replies
  state.requestError = null
  state.requests = []
}

function requestBody(index = 0) {
  const body = state.requests[index].options.body
  return typeof body === 'string' ? JSON.parse(body) : body
}

function song(id, overrides = {}) {
  return {
    id,
    name: `Song ${id}`,
    artistName: 'Artist',
    albumName: 'Album',
    albumId: 'album-1',
    coverUrl: 'https://example.test/cover.jpg',
    duration: '3:23',
    quality: { '320k': { filesize: 1234 }, flac: { filesize: 5678, bitrate: 1411 } },
    artists: [{ id: '9', name: 'Artist', cover: 'https://example.test/artist.jpg' }],
    previewUrl: 'https://example.test/preview.m4a',
    ...overrides
  }
}

function publicSong(trackId, overrides = {}) {
  return {
    wrapperType: 'track',
    kind: 'song',
    trackId,
    trackName: `Song ${trackId}`,
    artistId: 18,
    artistName: 'Artist',
    collectionId: 12,
    collectionName: 'Album',
    trackTimeMillis: 244000,
    artworkUrl100: 'https://example.test/public-cover.jpg',
    previewUrl: 'https://example.test/public-preview.m4a',
    ...overrides
  }
}

const publicAlbum = {
  wrapperType: 'collection',
  collectionId: 12,
  collectionName: 'Album',
  artistId: 18,
  artistName: 'Artist',
  releaseDate: '2026-08-12T00:00:00Z',
  trackCount: 8
}
const publicArtist = { wrapperType: 'artist', artistId: 18, artistName: 'Artist' }

let passed = 0
async function test(name, work) {
  await work()
  passed++
  console.log(`  ok   ${name}`)
}

await test('Apple Music is listed and exposes its supported search tabs', async () => {
  assert.ok(constants.PLATFORMS.includes('am'))
  assert.equal(constants.PLATFORM_NAMES.am, 'Apple Music')
  assert.equal(constants.PLATFORM_SHORT_TAGS.am, 'am')
  assert.equal(constants.BACKEND_PLATFORM.am, 'apple')
  assert.deepEqual(searchStore.supportedSearchTypes('am'), ['song', 'playlist', 'album', 'artist'])
})

await test('independently searches, paginates and retries playlist directories in Apple Music', async () => {
  setActivePinia(createPinia())
  const store = searchStore.useSearchStore()
  store.source = 'am'
  store.searchType = 'playlist'
  const requests = []
  let resolveKugou
  const kugou = new Promise((resolve) => { resolveKugou = resolve })
  globalThis.window = { api: { discover: { async searchPlaylist(platform, query, page, size) {
    requests.push([platform, query, page])
    if (platform === 'kg' && query === 'first') await kugou
    if (platform === 'qq' && requests.filter(([source]) => source === 'qq').length === 1) {
      throw new Error('directory offline')
    }
    return {
      source: platform, page, size, hasNext: page === 0,
      result: [{ source: platform, id: String(page), name: query }]
    }
  } } } }
  try {
    const first = store.searchFor('first')
    await Promise.resolve()
    assert.deepEqual(requests, ['wy', 'qq', 'kg', 'kw', 'qs'].map((source) => [source, 'first', 0]))
    assert.equal(store.playlistDirectories.wy.items[0]?.name, 'first')
    assert.equal(store.playlistDirectories.qs.items[0]?.name, 'first')
    assert.equal(store.playlistDirectories.kg.busy, true)
    assert.equal(store.playlistDirectories.qq.error, 'directory offline')
    await store.loadPlaylistDirectory('qq')
    assert.deepEqual(requests.at(-1), ['qq', 'first', 0])
    assert.equal(store.playlistDirectories.qq.error, '')
    await store.loadPlaylistDirectory('wy')
    assert.deepEqual(requests.at(-1), ['wy', 'first', 1])
    assert.deepEqual(store.playlistDirectories.wy.items.map(({ id }) => id), ['0', '1'])
    await store.searchFor('second')
    resolveKugou()
    await first
    assert.deepEqual(store.playlistDirectories.kg.items.map(({ name }) => name), ['second'])
  } finally {
    delete globalThis.window
  }
})

await test('song search maps catalog records and converts zero-based paging', async () => {
  setReplies({
    code: '200',
    hasNext: true,
    total: 2,
    data: [song(42), { id: 0, name: 'invalid' }]
  })

  const result = await provider.search('Blue', 1, 10)
  assert.equal(result.source, 'am')
  assert.equal(result.page, 1)
  assert.equal(result.size, 10)
  assert.equal(result.hasNext, true)
  assert.equal(result.result.length, 1)
  assert.deepEqual(requestBody(), {
    source: 'am',
    keyword: 'Blue',
    type: 'song',
    page: 2,
    limit: 10,
    authst: 'test-auth-key'
  })
  assert.equal(state.requests[0].url, `${new URL(constants.GET_URL_ENDPOINT).origin}/app/search`)
  assert.equal(state.requests[0].options.headers['X-Api-Key'], 'test-auth-key')
  assert.equal(state.requests[0].options.redirect, 'error')
  assert.deepEqual(result.result[0], {
    type: 'am',
    id: 42,
    title: 'Song 42',
    artist: 'Artist',
    album: 'Album',
    albumId: 'album-1',
    cover: 'https://example.test/cover.jpg',
    duration: 203000,
    qualities: {
      '320k': { id: '320k', name: '高品音质 AAC 256K', filesize: 1234, bitrate: undefined },
      flac: { id: 'flac', name: '无损音质 ALAC', filesize: 5678, bitrate: 1411 }
    },
    singers: [{ name: 'Artist', singerId: 9, headimg: 'https://example.test/artist.jpg' }],
    previewUrl: 'https://example.test/preview.m4a'
  })
  assert.deepEqual(songToJson(result.result[0]), {})
})

await test('catalog handles explicit millisecond durations and skips malformed songs', async () => {
  setReplies({
    code: 200,
    data: [
      { songId: '57', songName: 'Short', durationInMillis: 975 },
      { id: true, name: 'Invalid ID' },
      { id: '9007199254740993', name: 'Unsafe ID' },
      { id: 58, name: { invalid: true } }
    ]
  })
  const result = await provider.search('Short')
  assert.deepEqual(
    result.result.map(({ id, duration }) => ({ id, duration })),
    [{ id: 57, duration: 975 }]
  )
  assert.equal(result.result[0].qualities['320k'].name, '高品音质 AAC 256K')
})

await test('album and artist search send their catalog type and map entity fields', async () => {
  setReplies(
    {
      code: 200,
      data: [{ id: 'album-1', name: 'Album', artistName: 'Artist', trackCount: 12 }]
    },
    {
      code: 200,
      data: [{ id: 'artist-1', name: 'Artist', albumCount: 4, songCount: 30 }]
    }
  )

  const albums = await provider.searchAlbum('Album', 2, 5)
  const artists = await provider.searchArtist('Artist', 3, 8)
  assert.equal(requestBody(0).type, 'album')
  assert.equal(requestBody(0).page, 3)
  assert.equal(requestBody(1).type, 'artist')
  assert.equal(requestBody(1).page, 4)
  assert.equal(albums.result[0].total, 12)
  assert.equal(albums.result[0].source, 'am')
  assert.equal(artists.result[0].albumCount, 4)
  assert.equal(artists.result[0].songCount, 30)
})

await test('album tracks follow API pagination and preserve all parsed songs', async () => {
  setReplies(
    { code: 200, hasNext: true, data: [song(1)] },
    { code: 200, hasNext: false, data: [song(2)] }
  )

  const result = await provider.getAlbumSongs('album-1', 0, 100)
  assert.equal(requestBody(0).page, 1)
  assert.equal(requestBody(1).page, 2)
  assert.deepEqual(
    result.result.map((item) => item.id),
    [1, 2]
  )
  assert.equal(result.hasNext, false)
})

await test('artist details, songs, and albums use their corresponding views', async () => {
  setReplies(
    { code: 200, info: { id: 'artist-1', name: 'Artist', songCount: 20, albumCount: 3 } },
    { code: 200, hasNext: true, data: [song(4)] },
    { code: 200, hasNext: false, data: [{ id: 'album-2', name: 'Other Album' }] }
  )

  assert.equal(provider.supportsArtistAlbums(), true)
  assert.equal((await provider.getArtistInfo('artist-1'))?.name, 'Artist')
  assert.equal(requestBody(0).view, 'songs')
  assert.equal((await provider.getArtistSongs('artist-1', 1, 10)).result[0].id, 4)
  assert.equal(requestBody(1).page, 2)
  assert.equal((await provider.getArtistAlbums('artist-1', 0, 10)).result[0].id, 'album-2')
  assert.equal(requestBody(2).view, 'albums')
})

await test('Apple Music lyrics retain TTML and search exposes network failures', async () => {
  setReplies({
    code: 200,
    data: { lyric: '[00:01.00]line', ttml: '<tt>raw</tt>', chase: '[00:01.00]word' }
  })
  const lyrics = await provider.getLyric({ type: 'am', id: 42 })
  assert.equal(lyrics.ttml, '<tt>raw</tt>')
  assert.equal(lyrics.char, '[00:01.00]word')

  state.requests = []
  state.requestError = new Error('network unavailable')
  await assert.rejects(provider.search('offline'), /Apple Music 目录暂时无法连接/)
})

await test('TTML-only lyrics retain timing and translation through the renderer parser', async () => {
  const ttml = `<tt xmlns="http://www.w3.org/ns/ttml" xmlns:ttm="http://www.w3.org/ns/ttml#metadata"
      xmlns:itunes="http://music.apple.com/lyric-ttml-internal" itunes:timing="Word">
    <body><div><p begin="1.000" end="3.000">
      <span begin="1.000" end="1.500">Test</span> <span begin="2.000" end="2.750">lyrics</span>
      <span ttm:role="x-translation" xml:lang="zh">测试歌词</span>
    </p></div></body></tt>`
  setReplies({ code: 200, data: { ttml } })
  const lyrics = await provider.getLyric({ type: 'am', id: 42 })
  assert.equal(lyrics.lrc, '')
  assert.equal(lyrics.char, '')
  assert.equal(lyrics.ttml, ttml)

  const result = parseItunesTtml(lyrics.ttml)
  assert.ok(result)
  const line = result.lines.find(Lyric.Parsed.isParsedLineNormal)
  assert.ok(line)
  const sungWords = Lyric.Parsed.getParsedLineWords(line).filter(Lyric.Common.isWordNormal)
  assert.deepEqual(sungWords.map(Lyric.Common.getWordText), ['Test', 'lyrics'])
  assert.deepEqual(
    sungWords.map((word) => Lyric.Common.getWordTime(word)?.end),
    [1500, 2750]
  )
  assert.equal(Lyric.Parsed.getParsedLineTranslation(line), '测试歌词')
  assert.equal(parseItunesTtml('<tt/>'), null)
})

await test('non-success API envelopes remain distinct from empty search results', async () => {
  setReplies({ code: 401, message: 'invalid auth key', data: [song(88)] })
  await assert.rejects(amPost('/music/search', {}), /请检查卡密/)
  setReplies({ code: 200, data: [] })
  assert.deepEqual((await provider.search('missing')).result, [])
})

await test('retired external search falls back to Apple, with independent credentials', async () => {
  setReplies(
    { code: 410, message: 'external route retired' },
    { results: [publicSong(1), publicSong(2), publicSong(3), publicSong(4), publicSong(5)] },
    { results: [] },
    { results: [publicAlbum] },
    { results: [publicArtist] }
  )
  const songs = await provider.search('Test', 1, 2)
  assert.deepEqual(
    songs.result.map(({ id }) => id),
    [3, 4]
  )
  assert.equal(songs.hasNext, true)
  assert.equal(songs.result[0].albumId, '12')
  assert.equal(songs.result[0].duration, 244000)
  assert.equal(songs.result[0].singers[0].singerId, 18)
  assert.equal(songs.result[0].previewUrl, 'https://example.test/public-preview.m4a')
  const request = state.requests[1]
  assert.equal(request.url, 'https://itunes.apple.com/search')
  assert.equal(request.options.headers, undefined)
  assert.equal(request.options.redirect, 'error')
  assert.deepEqual(request.options.query, {
    term: 'Test',
    media: 'music',
    entity: 'song',
    country: 'HK',
    limit: 5
  })
  const albums = await provider.searchAlbum('Album')
  assert.equal(albums.result[0].total, 8)
  assert.equal(state.requests[3].options.query.country, 'US')
  const artists = await provider.searchArtist('Artist')
  assert.equal(artists.result[0].id, '18')
  assert.equal(state.requests.length, 5)
  assert.equal(state.requests[4].options.query.entity, 'musicArtist')
})

await test('Apple public catalog supplies album songs and artist details without a card', async () => {
  state.authst = ''
  setReplies(
    { results: [publicAlbum] },
    { results: [publicAlbum, publicSong(1), publicSong(2, { collectionId: 999 })] },
    { results: [publicArtist] },
    { results: [publicArtist, publicSong(3), publicSong(4), publicSong(5, { artistId: 999 })] },
    { results: [publicArtist, publicAlbum, { ...publicAlbum, artistId: 999 }] }
  )
  assert.equal((await provider.getAlbumInfo('12')).name, 'Album')
  assert.deepEqual(
    (await provider.getAlbumSongs('12')).result.map(({ id }) => id),
    [1]
  )
  assert.equal((await provider.getArtistInfo('18')).name, 'Artist')
  const songs = await provider.getArtistSongs('18', 0, 1)
  assert.equal(songs.hasNext, true)
  assert.deepEqual(
    songs.result.map(({ id }) => id),
    [3]
  )
  assert.deepEqual(
    (await provider.getArtistAlbums('18')).result.map(({ id }) => id),
    ['12']
  )
  assert.ok(state.requests.every(({ url }) => url === 'https://itunes.apple.com/lookup'))
  assert.equal(await provider.getAlbumInfo('artist&country=XX'), null)
  assert.equal(state.requests.length, 5)
  state.authst = 'test-auth-key'
})

await test('card key stays within the configured origin and cancellation is forwarded', async () => {
  setReplies({ code: 200, data: {} })
  const signal = new AbortController().signal
  await assert.rejects(amPost('https://invalid.example/music/key', {}, signal), /服务地址无效/)
  assert.equal(state.requests.length, 0)
  await amPost('/music/key', { source: 'am' }, signal)
  assert.equal(state.requests[0].options.signal, signal)
  assert.equal(state.requests[0].options.headers['X-Api-Key'], 'test-auth-key')
})

if (state.realCatalog) {
  await test('live Apple public catalog returns songs, albums, artists, and album tracks', async () => {
    state.authst = ''
    setReplies()
    const songs = await provider.search('白玫瑰', 0, 3)
    assert.ok(songs.result.some(({ title }) => title.includes('白玫瑰')))
    const albums = await provider.searchAlbum('Taylor Swift', 0, 3)
    assert.ok(albums.result.some(({ artist }) => artist?.includes('Taylor Swift')))
    const artists = await provider.searchArtist('陈奕迅', 0, 3)
    assert.ok(artists.result.some(({ name }) => /陳奕迅|陈奕迅/.test(name)))
    const id = songs.result[0].albumId
    assert.ok(id)
    assert.ok(await provider.getAlbumInfo(id))
    assert.ok((await provider.getAlbumSongs(id)).result.length > 0)
    console.log(
      `     songs=${songs.result.length} albums=${albums.result.length} artists=${artists.result.length}`
    )
  })
}

console.log(`Apple Music provider tests passed: ${passed}`)
