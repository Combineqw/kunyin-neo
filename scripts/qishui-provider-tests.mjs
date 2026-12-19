import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { registerHooks } from 'node:module'
import { transformSync } from 'esbuild'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = path.resolve(process.env.QS_PROVIDER_ROOT || process.cwd())
const fileUrl = (relative) => pathToFileURL(path.join(root, relative)).href
const state = { replies: [], requests: [] }
globalThis.__qsProviderTest = state

const modules = new Map([
  [
    'qs-provider-test:request',
    `export async function requestRaw(url, options) {
    const state = globalThis.__qsProviderTest;
    state.requests.push({ url, options });
    const next = state.replies.shift();
    if (next instanceof Error) throw next;
    if (!next) throw new Error('No mocked response is queued');
    return new Response(JSON.stringify(next.body), { status: next.status ?? 200 });
  }`
  ]
])

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@common') {
      return { url: fileUrl('src/common/index.ts'), shortCircuit: true }
    }
    if (context.parentURL?.includes('/providers/qs/') && specifier === '../../net/request') {
      return { url: 'qs-provider-test:request', shortCircuit: true }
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
    if (modules.has(url)) return { format: 'module', source: modules.get(url), shortCircuit: true }
    if (url.endsWith('.ts')) {
      const source = readFileSync(fileURLToPath(url), 'utf8')
      return {
        format: 'module',
        source: transformSync(source, { loader: 'ts', format: 'esm', target: 'es2022' }).code,
        shortCircuit: true
      }
    }
    return nextLoad(url, context)
  }
})

const common = await import(fileUrl('src/common/index.ts'))
const { QsProvider, buildQishuiUrl } = await import(fileUrl('src/main/providers/qs/index.ts'))
const { parseQsTrack } = await import(fileUrl('src/main/providers/qs/item.ts'))
const { getMusicItemStorageId } = await import(fileUrl('src/main/store/song-storage.ts'))
const { parseQishuiEncryption } = await import(fileUrl('src/main/providers/qs/media.ts'))
const { createQishuiSigner, signQishui } = await import(fileUrl('src/main/providers/qs/signer.ts'))

function track(trackId = '72623859790382856', overrides = {}) {
  return {
    id: trackId,
    name: '汽水测试曲目',
    duration: 205000,
    artists: [
      {
        id: '1234567890123456789',
        name: '测试歌手',
        url_avatar: { urls: ['https://img.test/artist.jpg'] }
      }
    ],
    album: {
      id: '1234567890123456790',
      name: '测试专辑',
      url_cover: {
        urls: ['https://img.test/'],
        uri: 'cover/album',
        template_prefix: 'c1'
      }
    },
    bit_rates: [
      { quality: 'higher', size: 1000, br: 128000 },
      { quality: 'highest', size: 3000, br: 320000 },
      { quality: 'lossless', size: 9000, br: 1411000 },
      { quality: 'hi_res', size: 14000, br: 3000000 },
      { quality: 'spatial', size: 16000, br: 6000000 }
    ],
    ...overrides
  }
}

function response(body, status = 200) {
  return { body, status }
}

function bitCount(value) {
  let remaining = value
  let count = 0
  while (remaining) {
    remaining &= remaining - 1
    count++
  }
  return count
}

function encodeSpadeA(clearKey) {
  const decoded = Buffer.from(`0${clearKey}`, 'utf8')
  const spadeKey = new Uint8Array(decoded.length)
  for (let index = 0; index < decoded.length; index++) {
    const mask = index === 0 ? 0xfa : index === 1 ? 0x55 : spadeKey[index - 2]
    const shifted = (decoded[index] + bitCount(index) + 21) % 255
    spadeKey[index] = shifted ^ mask
  }
  const header = 48 ^ spadeKey[0] ^ spadeKey[1]
  return Buffer.concat([Buffer.from([header]), Buffer.from(spadeKey)]).toString('base64url')
}

function createProvider(replies, signer = signQishui) {
  state.replies = [...replies]
  state.requests = []
  const send = async (url, options) => {
    state.requests.push({ url, options })
    const next = state.replies.shift()
    if (next instanceof Error) throw next
    if (!next) throw new Error('No mocked response is queued')
    return new Response(JSON.stringify(next.body), { status: next.status ?? 200 })
  }
  return new QsProvider(signer, send)
}

let passed = 0
async function test(name, work) {
  await work()
  passed++
  console.log(`  ok   ${name}`)
}

await test('registers QS search, playlist, quality and backend mappings', async () => {
  assert.ok(common.PLATFORMS.includes('qs'))
  assert.equal(common.PLATFORM_NAMES.qs, '汽水音乐')
  assert.equal(common.PLATFORM_SHORT_TAGS.qs, 'qs')
  assert.equal(common.BACKEND_PLATFORM.qs, 'qishui')
  assert.equal(
    common.getSingerRouteId({ name: '歌手', singerId: 1, extra: '1234567890123456789' }, 'qs'),
    '1234567890123456789'
  )
  assert.equal(
    common.getMusicItemKey({
      type: 'qs',
      id: Number(track().id),
      trackId: '72623859790382856',
      title: '曲',
      artist: '歌手',
      album: '专辑',
      cover: '',
      duration: 0,
      qualities: {}
    }),
    'qs_72623859790382856'
  )
  assert.equal(
    common.getMusicItemCollectionKey({
      type: 'qs',
      id: Number(track().id),
      trackId: '72623859790382856'
    }),
    '72623859790382856_qs'
  )
})

await test('preserves snowflake IDs without unsafe numeric or SQLite collisions', async () => {
  const firstId = '9007199254740992'
  const secondId = '9007199254740993'
  assert.equal(Number(firstId), Number(secondId))
  const first = parseQsTrack(track(firstId))
  const second = parseQsTrack(track(secondId))
  assert.ok(first && second)
  assert.equal(first.trackId, firstId)
  assert.equal(second.trackId, secondId)
  assert.ok(Number.isSafeInteger(first.id))
  assert.ok(Number.isSafeInteger(second.id))
  assert.notEqual(first.id, second.id)
  assert.notEqual(getMusicItemStorageId(first), getMusicItemStorageId(second))
})

await test('signed WASM module matches the deterministic fixture', async () => {
  const wasm = readFileSync(path.join(root, 'resources/qishui-sign.wasm'))
  assert.equal(WebAssembly.validate(wasm), true)
  const signer = createQishuiSigner(
    wasm,
    (bytes) => {
      for (let index = 0; index < bytes.length; index++) bytes[index] = (index * 73 + 41) % 256
    },
    () => 1730000000
  )
  const url = buildQishuiUrl('/luna/pc/search/track', [
    ['q', 'test'],
    ['cursor', '0']
  ])
  const signature = signer(url)
  assert.ok(signature)
  assert.equal(signature.xHelios, 'MAjn5rJmyqcE9vbgopyk7xbRUmyVq5T5S6Za3GQJMF11/NaA')
  assert.equal(
    createHash('sha256').update(signature.xMedusa).digest('hex'),
    '49516c2e145a978fd0b757775ea3f1cb7ae2938c7964596a5a20c582d96e7515'
  )
})

await test('signs paginated search and preserves the exact snowflake ID', async () => {
  const first = {
    result_groups: [
      { data: [{ entity: { track: track() } }], has_more: true, next_cursor: 'cursor-page-2' }
    ]
  }
  const second = {
    result_groups: [{ data: [{ entity: { track: track('72623859790382857') } }], has_more: false }]
  }
  const provider = createProvider([response(first), response(second)])
  const page0 = await provider.search('hello world', 0, 1, { throwOnError: true })
  const page1 = await provider.search('hello world', 1, 1, { throwOnError: true })
  assert.equal(page0.result[0].type, 'qs')
  assert.equal(page0.result[0].trackId, '72623859790382856')
  assert.equal(page0.result[0].qualities.atmos.name, '空间音频')
  assert.equal(page0.result[0].qualities.hires.bitrate, 3000)
  assert.equal(page0.hasNext, true)
  assert.equal(page1.result[0].trackId, '72623859790382857')

  const firstRequest = state.requests[0]
  const secondRequest = state.requests[1]
  const firstUrl = new URL(firstRequest.url)
  const secondUrl = new URL(secondRequest.url)
  assert.equal(firstUrl.searchParams.get('q'), 'hello world')
  assert.ok(firstRequest.url.includes('q=hello+world'))
  assert.equal(secondUrl.searchParams.get('cursor'), 'cursor-page-2')
  assert.equal(secondUrl.searchParams.get('search_id'), firstUrl.searchParams.get('search_id'))
  assert.ok(firstRequest.options.headers['x-helios'])
  assert.ok(firstRequest.options.headers['x-medusa'])
})

await test('fails closed before sending when the signature module is unavailable', async () => {
  const provider = createProvider([], () => null)
  await assert.rejects(
    provider.search('query', 0, 20, { throwOnError: true }),
    /汽水音乐暂时无法搜索歌曲/
  )
  assert.equal(state.requests.length, 0)
})

await test('extracts CENC hex and Spade-A base64 keys with optional KID', async () => {
  const clearKey = '00112233445566778899aabbccddeeff'
  const kid = 'ffeeddccbbaa99887766554433221100'
  assert.deepEqual(
    parseQishuiEncryption({
      clearKey: `0x${clearKey.toUpperCase()}`,
      kid: kid.match(/.{2}/g).join('-')
    }),
    { info: { isEncrypt: true, cenc: { keyHex: clearKey, kidHex: kid } } }
  )
  assert.deepEqual(parseQishuiEncryption({ spade_a: encodeSpadeA(clearKey) }), {
    info: { isEncrypt: true, cenc: { keyHex: clearKey, kidHex: undefined } }
  })
  assert.deepEqual(
    parseQishuiEncryption({ encrypt_info: { spade_a: encodeSpadeA(clearKey), kid } }),
    { info: { isEncrypt: true, cenc: { keyHex: clearKey, kidHex: kid } } }
  )
  for (const response of [{ key: clearKey }, { ekey: clearKey }]) {
    assert.equal(parseQishuiEncryption(response).info?.cenc?.keyHex, clearKey)
  }
})

await test('fails closed for malformed CENC key or KID and explicit encryption without a key', async () => {
  assert.equal(parseQishuiEncryption({ key: 'invalid-key' }).error, '汽水音频 ClearKey 无效')
  assert.equal(
    parseQishuiEncryption({ clearKey: '00112233445566778899aabbccddeeff', kid: 'invalid' }).error,
    '汽水音频 KID 格式无效'
  )
  assert.equal(
    parseQishuiEncryption({ encrypt_info: { encrypt: true } }).error,
    '汽水加密音频缺少 ClearKey'
  )
  assert.deepEqual(parseQishuiEncryption({}), {})
})

await test('maps complete album, artist and playlist search pages', async () => {
  const album = {
    id: '9007199254740993',
    name: '专辑 A',
    release_date: 1730000000,
    count_tracks: 12,
    company: '唱片公司',
    type: '录音室专辑',
    intro: '专辑简介',
    artists: [{ id: '9007199254740994', name: '歌手甲' }],
    url_cover: { urls: ['https://img.test/'], uri: 'album', template_prefix: 'c1' }
  }
  const artist = {
    id: '9007199254740994',
    name: '歌手甲',
    count_albums: 6,
    count_tracks: 42,
    stats: { count_collected: 1234 },
    artist_profile: { intro: '歌手简介' },
    url_avatar: { urls: ['https://img.test/artist.jpg'] }
  }
  const playlist = {
    id: '9007199254740995',
    public_title: '公开歌单',
    count_tracks: 18,
    desc: '歌单简介',
    owner: { nickname: '创建者' },
    stats: { count_played: 27 },
    url_cover: { urls: ['https://img.test/playlist.jpg'] }
  }
  const provider = createProvider([
    response({ result_groups: [{ data: [{ entity: { album } }], has_more: false }] }),
    response({ result_groups: [{ data: [{ entity: { artist } }], has_more: false }] }),
    response({ result_groups: [{ data: [{ entity: { playlist } }], has_more: false }] })
  ])

  const albums = await provider.searchAlbum('专辑 A')
  const artists = await provider.searchArtist('歌手甲')
  const playlists = await provider.searchPlaylist('公开歌单')
  assert.deepEqual(albums.result[0], {
    source: 'qs',
    id: album.id,
    name: album.name,
    cover: 'https://img.test/album~c1-resize:800:800.jpg',
    artist: '歌手甲',
    artistId: '9007199254740994',
    publishTime: '1730000000000',
    company: '唱片公司',
    subType: '录音室专辑',
    description: '专辑简介',
    total: 12
  })
  assert.equal(artists.result[0].source, 'qs')
  assert.equal(artists.result[0].cover, 'https://img.test/artist.jpg')
  assert.equal(artists.result[0].fansCount, 1234)
  assert.equal(artists.result[0].description, '歌手简介')
  assert.equal(playlists.result[0].name, '公开歌单')
  assert.equal(playlists.result[0].creator, '创建者')
  assert.equal(playlists.result[0].playCount, 27)
})

await test('loads playlist pages, artist catalogs and KRC lyrics', async () => {
  const playlist = {
    id: '998877665544332211',
    title: '分享歌单',
    owner: { nickname: '创建者' },
    stats: { count_played: 27 },
    count_tracks: 1
  }
  const playlistPage = {
    playlist,
    has_more: true,
    next_cursor: 'playlist-page-2',
    media_resources: [{ entity: { track_wrapper: { track: track() } } }]
  }
  const playlistPage2 = {
    playlist,
    has_more: false,
    media_resources: [{ entity: { track: track('72623859790382857') } }]
  }
  const artistPage = {
    has_more: true,
    next_cursor: 'artist-page-2',
    albums: [{ id: '123', name: '专辑 A', release_date: 1730000000, count_tracks: 8 }]
  }
  const lyric = {
    type: 'krc',
    content: '[1000,2000]<0,500>你<500,500>好',
    translations: { cn: '您好', roma: 'ni hao' }
  }
  const provider = createProvider([
    response({ playlist }),
    response(playlistPage),
    response(playlistPage2),
    response(artistPage),
    response({ lyric })
  ])
  const info = await provider.getPlayListInfo('998877665544332211')
  const songs = await provider.getPlayListSongs('998877665544332211', 0, 20)
  const songsPage2 = await provider.getPlayListSongs('998877665544332211', 1, 20)
  const albums = await provider.getArtistAlbums('123456789', 0, 20)
  const parsedLyric = await provider.getLyric({ type: 'qs', trackId: '72623859790382856' })
  assert.equal(info?.creator, '创建者')
  assert.equal(info?.playCount, 27)
  assert.equal(songs.result[0].type, 'qs')
  assert.equal(songs.hasNext, true)
  assert.equal(songsPage2.result[0].trackId, '72623859790382857')
  assert.equal(new URL(state.requests[2].url).searchParams.get('cursor'), 'playlist-page-2')
  assert.equal(albums.result[0].source, 'qs')
  assert.equal(albums.hasNext, true)
  assert.equal(parsedLyric.lrc, '[00:01.000]你好')
  assert.equal(parsedLyric.char, '[00:01.000]<00:01.000>你<00:01.500>好<00:03.000>')
  assert.equal(parsedLyric.trans, '您好')
  const lyricRequest = state.requests[4]
  assert.equal(lyricRequest.options.method, 'POST')
  assert.equal(lyricRequest.options.headers['x-ss-stub'], 'F9C6B810B075DE54E246CC558695DAB5')
  assert.equal(JSON.parse(lyricRequest.options.body).track_id, '72623859790382856')
})

console.log(`\n${passed} QS provider tests passed.`)
