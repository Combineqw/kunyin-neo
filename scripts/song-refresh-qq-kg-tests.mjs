/** 纯 Node：运行实际 QQ / 酷狗 provider、签名及 TS 解析器，网络只有下方四个端点的桩。 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { registerHooks, stripTypeScriptTypes } from 'node:module'
import { afterEach, beforeEach, test } from 'node:test'
import { setImmediate } from 'node:timers/promises'

const root = new URL('../src/main/providers/', import.meta.url)
const source = (name) => new URL(`${name}.ts`, root).href
const read = (url) => readFileSync(new URL(url), 'utf8')

// 0. 防假绿：不能误测基类默认返回的全 null，也不引入主守卫的 provider 桩。
for (const [platform, anchor] of [['qq', 'CgiGetTrackInfo'], ['kg', '/v2/album_audio/audio']]) {
  const code = read(source(`${platform}/index`))
  assert.ok(code.includes('async refreshSongs(') && code.includes(anchor), `${platform} 详情刷新入口`)
}

const files = new Set([
  'base', 'albumDiscs', '../../common/types/music', 'qq/index', 'qq/item', 'qq/sign', 'qq/refresh-covers',
  'kg/index', 'kg/item', 'kg/sign'
].map(source))
const stubs = {
  '../../net/request': 'export const requestJson = globalThis.__songRefreshRequest',
  '../../native/bridge': `export const nativeParseQqTrack = () => null
    export { nativeParseQqTrack as nativeParsePlaylistEntry, nativeParseQqTrack as nativeParseAlbumEntry,
      nativeParseQqTrack as nativeParseArtistEntry }`,
  '../../native/bridge-runtime.js': 'export const nativeParseKgTrack = () => null, nativeKgSign = () => null',
  '../parseSearchTracks': 'export const parseSearchTracks = globalThis.__songRefreshForbidden',
  '../parseCatalogEntries': 'export const parseCatalogEntries = globalThis.__songRefreshForbidden',
  './lyric': `export const getKgLyric = globalThis.__songRefreshForbidden
    export { getKgLyric as decodeLegacyLyric, getKgLyric as isLyricEmpty, getKgLyric as parseTxLyric }`
}
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (files.has(context.parentURL)) {
      if (stubs[specifier]) {
        return { url: `data:text/javascript,${encodeURIComponent(stubs[specifier])}`, shortCircuit: true }
      }
      if (specifier === '@common') return { url: source('../../common/types/music'), shortCircuit: true }
      if (specifier.startsWith('.')) {
        const url = new URL(`${specifier}.ts`, context.parentURL).href
        assert.ok(files.has(url), '不能加载未隔离的依赖')
        return { url, shortCircuit: true }
      }
    }
    return nextResolve(specifier, context)
  },
  load(url, context, nextLoad) {
    if (!files.has(url)) return nextLoad(url, context)
    return { format: 'module', source: stripTypeScriptTypes(read(url)), shortCircuit: true }
  }
})

// 只记录非敏感的请求类型和标识；provider 会捕获网络错误，桩的断言另在 afterEach 抛出。
const offline = new Error('simulated network failure')
let calls, reply, failure, signal
function forbidden() {
  failure = new Error('禁止搜索或调用无关接口')
  throw failure
}
function decode(url, options) {
  const { method, body, query, headers } = options
  switch (url.split('?')[0]) {
    case 'https://u6.y.qq.com/cgi-bin/musics.fcg': {
      assert.equal(method, 'POST')
      const { req } = JSON.parse(body)
      if (req.method === 'get_song_detail_yqq') {
        assert.equal(req.module, 'music.pf_song_detail_svr')
        assert.equal(req.param.song_id, 0)
        return ['mid', req.param.song_mid]
      }
      assert.equal(req.module, 'music.trackInfo.UniformRuleCtrl')
      assert.equal(req.method, 'CgiGetTrackInfo')
      assert.deepEqual(req.param.types, req.param.ids.map(() => 1))
      return ['qq', req.param.ids]
    }
    case 'https://qplaycloud.y.qq.com/rpc_proxy/fcgi-bin/music_open_api.fcg':
      assert.equal(query.opi_cmd, 'fcg_music_custom_get_song_info_batch.fcg')
      assert.ok(query.sign)
      return ['qqCover', query.song_mid.split(',')]
    case 'http://gateway.kugou.com/v2/album_audio/audio':
      assert.equal(method, 'POST')
      assert.equal(headers['x-router'], 'kmr.service.kugou.com')
      assert.equal(body.fields, 'album_info,author_name,audio_info,ori_audio_name,base,songname')
      return ['kg', body.data.map((row) => row.hash)]
    case 'http://media.store.kugou.com/v1/get_res_privilege':
      assert.equal(method, 'POST')
      return ['kgCover', body.resource.map((row) => row.hash)]
    default:
      return forbidden()
  }
}

globalThis.__songRefreshForbidden = forbidden
globalThis.__songRefreshRequest = async (url, options) => {
  try {
    assert.equal(options.signal, signal, '详情、重试、封面均须透传取消信号')
    const call = decode(url, options)
    calls.push(call)
    return await reply(...call)
  } catch (error) {
    if (error !== offline) failure = error
    throw error
  }
}
const { QqProvider } = await import(source('qq/index'))
const { KgProvider } = await import(source('kg/index'))
hooks.deregister()
delete globalThis.__songRefreshRequest
delete globalThis.__songRefreshForbidden
const qq = new QqProvider()
const kg = new KgProvider()
qq.search = kg.search = forbidden
beforeEach(() => {
  calls = []
  failure = null
  reply = forbidden
  signal = undefined
})
afterEach(() => {
  if (failure) throw failure
})

const range = (n) => Array.from({ length: n }, (_, i) => i + 1)
const qqItem = (id, mid = '') => ({ type: 'qq', id, mid })
const kgItem = (hash, audioId) => ({ type: 'kg', hash, audioId })
const track = (id, mid = `m${id}`, albumMid = `a${id}`) => ({
  id, mid, title: `T${id}`, interval: 126,
  singer: [{ name: 'Singer', id: 17, mid: 'portrait' }],
  album: { mid: albumMid, name: 'Album' },
  file: { media_mid: `media${id}`, size_320mp3: 12000 }
})
const tracks = (rows) => ({ req: { data: { tracks: rows } } })
const single = (row) => ({ code: 0, req: { code: 0, data: { track_info: row } } })
const audio = (hash, id, cover = `image/{size}/${hash}`) => ({
  base: { album_audio_id: id, audio_name: `T${id}` },
  audio_info: { hash, filesize: 1234, timelength: 178900 },
  album_info: { sizable_cover: cover, album_name: 'Album', album_id: 12 }
})
const rows = (data) => ({ error_code: 0, data })

test('空列表、异源、缺标识、预取消均不发请求', async () => {
  for (const [provider, valid, invalid] of [
    [qq, qqItem(1), [kgItem('A'), qqItem(0), qqItem(-1)]],
    [kg, kgItem('A'), [qqItem(1), kgItem('', '1'), kgItem(42)]]
  ]) {
    assert.deepEqual(await provider.refreshSongs([]), [])
    assert.deepEqual(await provider.refreshSongs(invalid), [null, null, null])
    assert.deepEqual(await provider.refreshSongs([valid], AbortSignal.abort()), [null])
  }
  assert.equal(calls.length, 0)
})

test('QQ：去重后 50 一批，乱序、重复、缺项和无关曲目按 id / mid 精确还原', async () => {
  const ids = range(52)
  const items = [...ids.map((id) => qqItem(id)), qqItem(1, 'm4'), qqItem(2, 'm4'), kgItem('A')]
  const original = structuredClone(items)
  reply = (_, batch) => tracks([
    ...batch.filter((id) => id > 2).reverse().map((id) => track(id)),
    null, { id: 1, title: 'no file' }, track(999, 'm4'), { ...track(4), title: 'duplicate' }
  ])
  const result = await qq.refreshSongs(items)
  assert.deepEqual(calls, [['qq', ids.slice(0, 50)], ['qq', [51, 52]]])
  assert.deepEqual(result.map((it) => it?.id ?? null), [null, null, ...ids.slice(2), 4, 4, null])
  assert.deepEqual(items, original)
  const song = result[3]
  assert.equal(song.title, 'T4')
  assert.equal(song.albumMid, 'a4')
  assert.equal(song.mediaMid, 'media4')
  assert.equal(song.singers[0].singerId, 17)
  assert.equal(song.duration, 126000)
  assert.equal(song.qualities['320k'].filesize, 12000)
})

test('QQ：失败批、非数组跳过，后续批继续；id 优先于冲突的 mid', async () => {
  const items = range(102).map((id) => qqItem(id, id === 101 ? 'm102' : ''))
  reply = (_, ids) => {
    if (ids[0] === 1) throw offline
    return tracks(ids[0] === 51 ? {} : [track(102), track(101)])
  }
  const result = await qq.refreshSongs(items)
  assert.equal(calls.length, 3)
  assert.deepEqual(result.map((it) => it?.id ?? null), [...Array(100).fill(null), 101, 102])
})

test('QQ：仅缺 id 时按 mid 查，去重且最多 4 个在途，错误 mid 不串歌', async () => {
  const mids = range(8).map((n) => `m${n}`)
  let active = 0, peak = 0
  signal = new AbortController().signal
  reply = async (_, mid) => {
    peak = Math.max(peak, ++active)
    await setImmediate()
    active--
    if (mid === 'm8') throw offline
    return single(track(Number(mid.slice(1)), mid === 'm7' ? 'm1' : mid))
  }
  const result = await qq.refreshSongs([...mids, 'm1'].map((mid) => qqItem(0, mid)), signal)
  assert.equal(peak, 4)
  assert.deepEqual(calls, mids.map((mid) => ['mid', mid]))
  assert.deepEqual(result.map((it) => it?.id ?? null), [1, 2, 3, 4, 5, 6, null, null, 1])
})

test('QQ：仅无 albumMid 时按 mid 分批补封面；缺图和请求失败保留歌手图', async () => {
  signal = new AbortController().signal
  reply = (kind, ids) => {
    if (kind === 'qq') return tracks(ids.map((id) => track(id, `m${id}`, id === 52 ? 'direct' : '')))
    if (ids.length === 1) throw offline
    return { ret: 0, songlist: [
      { song_mid: 'm2', album_pic: 'http://test/R300x300M000two' },
      { song_mid: 'm1', album_pic_500x500: 'https://test/one' }
    ] }
  }
  const result = await qq.refreshSongs(range(52).map((id) => qqItem(id)), signal)
  assert.deepEqual(calls.slice(2), [['qqCover', range(50).map((n) => `m${n}`)], ['qqCover', ['m51']]])
  assert.equal(result[0].cover, 'https://test/one')
  assert.equal(result[1].cover, 'https://test/R800x800M000two')
  assert.match(result[2].cover, /portrait/)
  assert.match(result[50].cover, /portrait/)
  assert.match(result[51].cover, /direct/)
})

test('酷狗：hash 忽略大小写去重，100 一批，失败和空响应重试，嵌套与平铺乱序回填', async () => {
  const hashes = range(101).map((n) => `H${n}`)
  const items = [...hashes.map((h) => kgItem(h)), kgItem('h1'), qqItem(1)]
  const original = structuredClone(items)
  signal = new AbortController().signal
  reply = (_, batch) => {
    if (calls.length === 1) throw offline
    if (calls.length === 2) return rows([])
    return rows(batch.toReversed().map((h) => {
      const id = Number(h.slice(1))
      const row = audio(h.toLowerCase(), id)
      return id % 2 ? [row, audio('other', 1000)] : row
    }))
  }
  const result = await kg.refreshSongs(items, signal)
  assert.deepEqual(calls, [...Array(3).fill(['kg', hashes.slice(0, 100)]), ['kg', ['H101']]])
  assert.deepEqual(result.map((it) => it?.id ?? null), [...range(101), 1, null])
  assert.deepEqual(items, original)
  assert.equal(result[0].cover, 'image/480/h1')
  assert.equal(result[0].duration, 178900)
  assert.equal(result[0].albumId, '12')
})

test('酷狗：各档 hash 优先于 audioId，文件换版可按 audioId 命中，坏行与缺项不串歌', async () => {
  const first = audio('main', 91)
  Object.assign(first, {
    songname: '<em>Song</em>/Live', author_name: 'Artist', authors: [{author_name: 'Artist', author_id: 77}]
  })
  Object.assign(first.audio_info, {
    hash_128: 'wrong', filesize_128: 888, audio_id: 99,
    hash_320: 'hq', filesize_320: 4000,
    hash_flac: '0'.repeat(32), filesize_flac: 8000,
    hash_high: 'hi', filesize_high: 0
  })
  const second = {
    ori_audio_name: 'fallback', album_info: { cover: 'direct' },
    audio_info: { audio_id: 92, hash_128: 'new', filesize_128: 500, duration: 90000 }
  }
  reply = () => rows([
    second, [], null, [first], audio('duplicate', 91),
    { audio_info: { hash: 'bad', filesize: 0 } }, { audio_info: { hash: 42 } }
  ])
  const result = await kg.refreshSongs([
    kgItem('HQ', '92'), kgItem('HI'), kgItem('MAIN'), kgItem('old', '92'),
    kgItem('', '92'), kgItem('bad'), kgItem('duplicate'), kgItem('missing'), qqItem(91)
  ])
  assert.equal(calls.length, 1)
  assert.deepEqual(result.map((it) => it?.id ?? null), [91, 91, 91, 92, null, null, null, null, null])
  const song = result[0]
  assert.equal(song.title, 'Song Live')
  assert.equal(song.singers[0].singerId, 77)
  assert.equal(song.audioId, '91')
  assert.equal(song.hash, 'main')
  assert.deepEqual(song.allHash, ['main', 'hq', 'hi'])
  assert.deepEqual(Object.keys(song.qualities), ['128k', '320k'])
  assert.equal(song.qualities['128k'].filesize, 1234)
  assert.equal(song.qualities['320k'].hash, 'hq')
  assert.equal(result[3].title, 'fallback')
  assert.equal(result[3].duration, 90000)
})

test('酷狗：每批最多请求三次，耗尽后只跳过该批', async () => {
  reply = (_, batch) => {
    if (batch[0] === 'H101') return rows([audio('H101', 101)])
    return calls.length === 1 ? rows({}) : { error_code: 1, data: [audio('H1', 1)] }
  }
  const result = await kg.refreshSongs(range(101).map((n) => kgItem(`H${n}`)))
  assert.equal(calls.length, 4)
  assert.deepEqual(result.map((it) => it?.id ?? null), [...Array(100).fill(null), 101])
})

test('酷狗：封面按 50 分批，乱序、无关 hash、缺图和失败不能错贴或丢详情', async () => {
  signal = new AbortController().signal
  reply = (kind, hashes) => {
    if (kind === 'kg') return rows(hashes.map((h, i) => audio(h, i + 1, i === 51 ? 'direct' : '')))
    if (hashes.length === 1) throw offline
    return rows([
      { hash: 'h2', info: { image: 'two/{size}', imgsize: [500] } },
      { hash: 'unrelated', info: { image: 'wrong' } },
      { hash: 'h1', info: { image: 'one/{size}' } }
    ])
  }
  const hashes = range(52).map((n) => `H${n}`)
  const result = await kg.refreshSongs(hashes.map((h) => kgItem(h)), signal)
  assert.deepEqual(calls, [['kg', hashes], ['kgCover', hashes.slice(0, 50)], ['kgCover', ['H51']]])
  assert.deepEqual(result.map((it) => it.cover), ['one/240', 'two/500', ...Array(49).fill(''), 'direct'])
})

for (const provider of [qq, kg]) {
  const isQq = provider === qq
  const items = isQq ? [...range(51).map((id) => qqItem(id)), qqItem(0, 'legacy')]
    : range(101).map((n) => kgItem(`H${n}`))
  test(`${provider.source}：详情请求中取消，停止重试、下一批、mid 和封面`, async () => {
    const controller = new AbortController()
    signal = controller.signal
    reply = () => {
      controller.abort()
      return isQq ? tracks([track(1, 'm1', '')]) : rows([])
    }
    assert.deepEqual(await provider.refreshSongs(items, signal), items.map(() => null))
    assert.equal(calls.length, 1)
  })
  test(`${provider.source}：补封面时取消，丢弃已查详情且不再请求第二批封面`, async () => {
    const controller = new AbortController()
    signal = controller.signal
    reply = (kind, batch) => {
      if (kind === 'qq') return tracks(batch.map((id) => track(id, `m${id}`, '')))
      if (kind === 'kg') return rows(batch.map((hash, i) => audio(hash, i + 1, '')))
      controller.abort()
      throw offline
    }
    const batch = items.slice(0, 51)
    assert.deepEqual(await provider.refreshSongs(batch, signal), batch.map(() => null))
    assert.deepEqual(calls.map(([kind]) => kind), isQq ? ['qq', 'qq', 'qqCover'] : ['kg', 'kgCover'])
  })
}

test('QQ：mid 查询中取消，不再调度其余 mid', async () => {
  const controller = new AbortController()
  signal = controller.signal
  reply = () => {
    controller.abort()
    return single(track(1))
  }
  const items = range(7).map((n) => qqItem(0, `m${n}`))
  assert.deepEqual(await qq.refreshSongs(items, signal), items.map(() => null))
  assert.deepEqual(calls, [['mid', 'm1']])
})
