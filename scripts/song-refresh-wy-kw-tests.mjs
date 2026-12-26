// node scripts/song-refresh-wy-kw-tests.mjs — 只加载真实 provider、基类与解析器，不加载 Electron、设备配置或网络层。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { registerHooks, stripTypeScriptTypes } from 'node:module'
import { beforeEach, test } from 'node:test'

const root = new URL('../src/main/providers/', import.meta.url)
const calls = []
const replies = []
function request(api, data, signal) {
  calls.push({ api, data, signal })
  assert.ok(replies.length, 'unexpected provider request')
  const reply = replies.shift()
  return typeof reply === 'function' ? reply(signal) : Promise.resolve(reply)
}

globalThis.__refreshWyKw = {
  weapiPost: (path, data, _user, signal) => request('weapi', [path, data], signal),
  eapiPost: (path, data, _user, signal) => request('eapi', [path, data], signal),
  requestText: (url, options) => request('text', url, options?.signal)
}
const stubs = {
  '@common': 'export const EMPTY_LYRIC = {}',
  '../../net/request': `export const { requestText } = globalThis.__refreshWyKw
    export const requestJson = null, requestBuffer = null`,
  '../../crypto/netease': `export const { weapiPost, eapiPost } = globalThis.__refreshWyKw
    export const extractMusicU = null`,
  '../../crypto/lyric': 'export const parseYrc = null',
  './lyric': 'export const getKwLyric = null',
  '../parseCatalogEntries': 'export const parseCatalogEntries = null',
  '../../native/bridge': `export const nativeParseWyTrack = () => null
    export const nativeParsePlaylistEntry = null, nativeParseArtistEntry = null, nativeParseAlbumEntry = null`,
  '../native/bridge-runtime.js': 'export const nativeParseProviderTracks = () => null',
  '../../native/bridge-runtime.js': 'export const nativeParseKwTrack = () => null'
}
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (!context.parentURL?.startsWith(root.href) || specifier === 'node:zlib') {
      return nextResolve(specifier, context)
    }
    if (['../base', '../parseSearchTracks', '../albumDiscs', './item'].includes(specifier)) {
      return { shortCircuit: true, url: new URL(`${specifier}.ts`, context.parentURL).href }
    }
    assert.ok(stubs[specifier], `unmocked provider import: ${specifier}`)
    return {
      shortCircuit: true,
      url: `data:text/javascript,${encodeURIComponent(stubs[specifier])}`
    }
  },
  load(url, context, nextLoad) {
    if (!url.startsWith(root.href)) return nextLoad(url, context)
    const source = readFileSync(new URL(url), 'utf8')
    return { shortCircuit: true, format: 'module', source: stripTypeScriptTypes(source) }
  }
})
const { WyProvider } = await import('../src/main/providers/wy/index.ts')
const { KwProvider } = await import('../src/main/providers/kw/index.ts')
hooks.deregister()
delete globalThis.__refreshWyKw

const wy = new WyProvider()
const kw = new KwProvider()
const ids = (count) => Array.from({ length: count }, (_, i) => i + 1)
const song = (type, id) => Object.freeze({ type, id, title: 'old' })
const details = (list) => ({
  code: 200,
  songs: list.map((id) => ({
    id,
    name: `wy-${id}`,
    dt: 123000,
    mv: 21,
    l: { size: 11 },
    ar: [{ id: 7, name: 'Artist' }],
    al: { id: 8, name: 'Album', picUrl: 'cover' }
  }))
})
const key = (index) => '/api/song/music/detail/get' + '/'.repeat(index)
const quality = (list) => ({
  code: 200,
  ...Object.fromEntries(
    list.map((id, i) => [key(i), { data: { jm: { size: id * 10 } } }]).reverse()
  )
})
const kwRow = (id) => ({
  id: String(id),
  name: `kw-${id}`,
  artist: 'A&B',
  allartistid: '7&8',
  album: 'Album',
  albumid: 9,
  albumPic: 'albumcover/120/image',
  duration: '123',
  N_MINFO: 'level:ff,bitrate:2000,format:flac,size:12.5m'
})
const musicPay = (list) => JSON.stringify({ songs: list.map(kwRow) })
const failed = () => Promise.reject(new Error('synthetic failure'))

beforeEach(() => {
  calls.length = replies.length = 0
})

for (const provider of [wy, kw]) {
  const type = provider.source
  test(`${type}: empty, invalid, foreign and pre-aborted inputs never issue a request`, async () => {
    assert.ok(Object.hasOwn(Object.getPrototypeOf(provider), 'refreshSongs'))
    assert.deepEqual(await provider.refreshSongs([]), [])
    const invalid = [song('local', 1), ...[0, -1, NaN, 1.5, '2'].map((id) => song(type, id))]
    assert.deepEqual(
      await provider.refreshSongs(invalid),
      invalid.map(() => null)
    )
    assert.deepEqual(await provider.refreshSongs([song(type, 1)], AbortSignal.abort()), [null])
    assert.equal(calls.length, 0)
  })
}

test('wy: 100 IDs per detail request, 30 per quality request, remap both unordered responses', async () => {
  const signal = new AbortController().signal
  const list = ids(102)
  const input = [...list.map((id) => song('wy', id)), song('kw', 1), song('wy', 1)]
  const reversed = ids(100).reverse()
  const batches = [
    reversed.slice(0, 30),
    reversed.slice(30, 60),
    reversed.slice(60, 90),
    [...reversed.slice(90), 102]
  ]
  replies.push(details([...reversed, 101]), details([102]), ...batches.map(quality))
  const result = await wy.refreshSongs(input, signal)
  assert.deepEqual(
    calls.map((c) => c.api),
    ['weapi', 'weapi', 'eapi', 'eapi', 'eapi', 'eapi']
  )
  assert.ok(calls.every((call) => call.signal === signal))
  for (const [i, batch] of [ids(100), [101, 102]].entries()) {
    assert.deepEqual(calls[i].data, [
      '/api/v3/song/detail',
      { c: JSON.stringify(batch.map((id) => ({ id }))) }
    ])
  }
  for (const [i, batch] of batches.entries()) {
    const [path, body] = calls[i + 2].data
    assert.equal(path, '/api/batch')
    assert.deepEqual(
      JSON.parse(body),
      Object.fromEntries(batch.map((id, j) => [key(j), `{'songId':${id}}`]))
    )
  }
  assert.deepEqual(
    result.map((s) => s?.id ?? null),
    [...ids(100), null, 102, null, 1]
  )
  for (const item of result.filter(Boolean)) {
    assert.equal(item.type, 'wy')
    assert.equal(item.title, `wy-${item.id}`)
    assert.equal(item.qualities.master.filesize, item.id * 10)
    assert.equal(item.qualities['128k'].filesize, 11)
  }
  const { artist, album, albumId, cover, duration, singers, mvid } = result[0]
  assert.deepEqual(
    [artist, album, albumId, cover, duration, singers[0].singerId, mvid],
    ['Artist', 'Album', '8', 'cover', 123000, 7, '21']
  )
})

test('wy: skip failed quality batches, retain a song on a missing subkey and keep fromId fallback', async () => {
  replies.push(details(ids(62)), { code: 503 }, failed, quality([61]))
  const result = await wy.refreshSongs(ids(62).map((id) => song('wy', id)))
  assert.deepEqual(result.slice(0, 60), Array(60).fill(null))
  assert.equal(result[60].qualities.master.filesize, 610)
  assert.equal(result[61].qualities['128k'].filesize, 11)
  assert.equal(result[61].qualities.master, undefined)
  replies.push(details([1]), failed)
  assert.equal((await wy.fromId(1)).title, 'wy-1')
})

test('wy: detail failure does not suppress the next batch', async () => {
  replies.push(failed, { code: 403, songs: details([101]).songs }, details([201]), quality([201]))
  const result = await wy.refreshSongs(ids(201).map((id) => song('wy', id)))
  assert.deepEqual(result.slice(0, 200), Array(200).fill(null))
  assert.equal(result[200].id, 201)
})

test('wy: abort discards the in-flight quality response but keeps already completed batches', async () => {
  const controller = new AbortController()
  const list = ids(61)
  replies.push(details(list), quality(list.slice(0, 30)), () => {
    controller.abort()
    return Promise.resolve(quality(list.slice(30, 60)))
  })
  const result = await wy.refreshSongs(
    list.map((id) => song('wy', id)),
    controller.signal
  )
  assert.deepEqual(
    result.map((item) => item?.id ?? null),
    [...ids(30), ...Array(31).fill(null)]
  )
  assert.equal(calls.length, 3)
})

test('kw: musicpay by 50 distinct IDs, missing and foreign entries stay null', async () => {
  const signal = new AbortController().signal
  const input = [...ids(52).map((id) => song('kw', id)), song('wy', 1), song('kw', 1)]
  replies.push(
    musicPay([...ids(50).reverse(), 51]),
    JSON.stringify({ songs: [null, { ...kwRow(51), N_MINFO: '' }, kwRow(52)] })
  )
  const result = await kw.refreshSongs(input, signal)
  assert.equal(calls.length, 2)
  for (const [i, batch] of [ids(50), [51, 52]].entries()) {
    assert.equal(calls[i].api, 'text')
    assert.equal(calls[i].signal, signal)
    assert.equal(
      calls[i].data,
      `https://musicpay.kuwo.cn/music.pay?ver=MUSIC_9.1.1.2_BCS2&src=mbox&op=query&signver=new&action=play&ids=${batch.join(',')}&accttype=1&appuid=38668888`
    )
  }
  assert.deepEqual(
    result.map((s) => s?.id ?? null),
    [...ids(50), null, 52, null, 1]
  )
  const { type, title, artist, album, albumId, cover, duration, singers, qualities } = result[0]
  assert.deepEqual(
    [type, title, artist, album, albumId, cover, duration],
    ['kw', 'kw-1', 'A&B', 'Album', '9', 'albumcover/500/image', 123000]
  )
  assert.deepEqual(
    singers.map((s) => s.singerId),
    [7, 8]
  )
  assert.equal(qualities.flac.displaySize, '12.5M')
})

test('kw: malformed rows cannot discard a valid neighbour with a numeric artist ID', async () => {
  const input = [song('kw', 3), song('kw', 2), song('kw', 3)]
  replies.push(
    JSON.stringify({
      songs: [
        { ...kwRow(2), N_MINFO: {} },
        { ...kwRow(3), artist: 'Artist', allartistid: undefined, artistid: 42 }
      ]
    })
  )
  const result = await kw.refreshSongs(input)
  assert.equal(new URL(calls[0].data).searchParams.get('ids'), '3,2')
  assert.deepEqual(
    result.map((s) => s?.singers[0].singerId ?? null),
    [42, null, 42]
  )
})

test('kw: continue after a network error or invalid response', async () => {
  replies.push(failed, 'not json', '{"songs":{}}', musicPay([151]))
  const result = await kw.refreshSongs(ids(151).map((id) => song('kw', id)))
  assert.deepEqual(result.slice(0, 150), Array(150).fill(null))
  assert.equal(result[150].id, 151)
})

for (const [provider, stage, count] of [
  [wy, 'detail', 101],
  [wy, 'quality', 31],
  [kw, 'musicpay', 101]
]) {
  test(`${provider.source}: cancel during ${stage} and do not start later requests`, async () => {
    const controller = new AbortController()
    if (stage === 'quality') replies.push(details(ids(count)))
    if (stage === 'musicpay') replies.push(musicPay([1]))
    replies.push((signal) => {
      assert.equal(signal, controller.signal)
      controller.abort()
      return Promise.reject(signal.reason)
    })
    const expectedRequests = replies.length
    const input = ids(count).map((id) => song(provider.source, id))
    assert.deepEqual(
      await provider.refreshSongs(input, controller.signal),
      input.map(() => null)
    )
    assert.equal(calls.length, expectedRequests)
  })
}
