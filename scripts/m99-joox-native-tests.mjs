// Real Electron JOOX provider -> production bridges -> actual .node -> Rust.
// HTTP and unrelated lyric decryption are controlled boundaries, not oracles.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { createRequire, registerHooks, stripTypeScriptTypes } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { performance } from 'node:perf_hooks'

const root = path.resolve(process.env.M99_FIXTURE_ROOT || process.cwd())
const nativeRoot = path.resolve(process.env.M99_NATIVE_ROOT || process.cwd())
const filename = (relative) => path.join(root, relative)
const urlOf = (relative) => pathToFileURL(filename(relative)).href
const production = [
  'src/main/providers/joox/index.ts',
  'src/main/providers/joox/item.ts',
  'src/main/providers/joox/sign.ts',
  'src/main/providers/base.ts',
  'src/main/native/bridge.ts',
  'src/main/native/bridge-runtime.js',
  'src/common/types/music.ts'
].map(filename)
const state = {
  loaded: new Set(),
  requests: [],
  reply: null,
  networkError: null,
  nativeTrackCalls: 0,
  nativeBatchCalls: 0,
  nativeBatchPromises: 0
}
globalThis.__m99Joox = state
const stubs = new Map([
  [
    'm99:request',
    `export async function requestJson(address,options){const s=globalThis.__m99Joox;s.requests.push({address,options});if(s.networkError)throw s.networkError;return structuredClone(s.reply)}`
  ],
  [
    'm99:lyric',
    `export function decryptQrc(){throw Error('unexpected lyric call')} export function parseTxQrc(){throw Error('unexpected lyric call')}`
  ]
])
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (stubs.has(specifier)) return { url: specifier, shortCircuit: true }
    if (specifier === '@common')
      return { url: urlOf('src/common/types/music.ts'), shortCircuit: true }
    if (context.parentURL?.endsWith('/joox/index.ts')) {
      if (specifier === '../../net/request') return { url: 'm99:request', shortCircuit: true }
      if (specifier === '../../crypto/lyric') return { url: 'm99:lyric', shortCircuit: true }
    }
    try {
      return nextResolve(specifier, context)
    } catch (error) {
      if (!specifier.startsWith('.')) throw error
      try {
        return nextResolve(specifier + '.ts', context)
      } catch {
        throw error
      }
    }
  },
  load(url, context, nextLoad) {
    if (stubs.has(url)) return { format: 'module', source: stubs.get(url), shortCircuit: true }
    if (url.endsWith('.ts') || url.endsWith('/native/bridge-runtime.js')) {
      const file = path.resolve(fileURLToPath(url))
      assert.ok(production.includes(file), 'unexpected production module: ' + file)
      state.loaded.add(file)
      const source = fs.readFileSync(file, 'utf8')
      return {
        format: 'module',
        source: file.endsWith('.ts') ? stripTypeScriptTypes(source, { mode: 'transform' }) : source,
        shortCircuit: true
      }
    }
    return nextLoad(url, context)
  }
})

let pass = 0
let fail = 0
async function check(name, work) {
  try {
    await work()
    pass++
    console.log('  ok   ' + name)
  } catch (error) {
    fail++
    console.log('  FAIL ' + name + ' -> ' + (error instanceof Error ? error.stack : error))
  }
}
const b64 = (value) => Buffer.from(value, 'utf8').toString('base64')
const song = (id = 42, extra = {}) => ({
  songid: id,
  songmid: `jx-${id}`,
  songname: b64('中文歌曲'),
  singername: b64('預設歌手'),
  albumname: b64('專輯'),
  album_url: 'https://example.invalid/cover',
  playtime: '187.5',
  kbps_map: JSON.stringify({
    128: 100,
    320: '200',
    flac: 300,
    hires: 400,
    master_tape: 500,
    stereo_atmos: 600
  }),
  ...extra
})
const pageOf = (songs, sum = songs.length) => ({
  sum,
  song_aggregation_list: [{ item_list: songs.map((song_info) => ({ song_info })) }]
})
const require = createRequire(import.meta.url)
const native = require(
  path.join(nativeRoot, 'crates/aurora-native/aurora-native.win32-x64-msvc.node')
)
const originals = {
  providerParseJooxTrack: native.providerParseJooxTrack,
  providerParseJooxSearchPage: native.providerParseJooxSearchPage
}

try {
  await check('真实 .node 同时导出 JOOX 单曲与异步批量入口', () => {
    assert.equal(typeof originals.providerParseJooxTrack, 'function')
    assert.equal(typeof originals.providerParseJooxSearchPage, 'function')
  })
  if (fail)
    throw new Error(
      'M99 native exports unavailable: build the native module before running this suite'
    )
  native.providerParseJooxTrack = (...args) => {
    state.nativeTrackCalls++
    return originals.providerParseJooxTrack(...args)
  }
  native.providerParseJooxSearchPage = (...args) => {
    state.nativeBatchCalls++
    const result = originals.providerParseJooxSearchPage(...args)
    assert.ok(result instanceof Promise, 'actual batch N-API must return a Promise')
    state.nativeBatchPromises++
    return result
  }
  const wrapped = {
    track: native.providerParseJooxTrack,
    batch: native.providerParseJooxSearchPage
  }
  const jsBridge = await import(urlOf('src/main/native/bridge-runtime.js'))
  const tsBridge = await import(urlOf('src/main/native/bridge.ts'))
  const { JooxProvider } = await import(urlOf('src/main/providers/joox/index.ts'))
  const { parseSongInfo, parseSongInfoFallback } = await import(
    urlOf('src/main/providers/joox/item.ts')
  )
  const provider = new JooxProvider()
  async function search(reply, page = 0, size = 20) {
    state.reply = reply
    return provider.search('M99 合成搜索', page, size)
  }
  async function withoutNative(work) {
    native.providerParseJooxTrack = undefined
    native.providerParseJooxSearchPage = undefined
    try {
      return await work()
    } finally {
      native.providerParseJooxTrack = wrapped.track
      native.providerParseJooxSearchPage = wrapped.batch
    }
  }
  async function comparePage(reply, page = 0, size = 20) {
    const actual = await search(reply, page, size)
    const fallback = await withoutNative(() => search(reply, page, size))
    assert.deepEqual(actual, fallback, 'real production provider native/fallback differ')
    return actual
  }

  await check('生产 Provider 一次真实 batch 调用完成整页，无逐首 N-API 往返', async () => {
    const tracks = state.nativeTrackCalls
    const batches = state.nativeBatchCalls
    const reply = pageOf([song(3), song(1), song(3)], 4)
    const result = await search(reply)
    assert.equal(
      state.nativeBatchCalls,
      batches + 1,
      'production search must reach actual batch N-API'
    )
    assert.equal(state.nativeTrackCalls, tracks, 'batch search must not call N-API per item')
    assert.deepEqual(
      result.result.map((item) => item.id),
      [3, 1, 3]
    )
    assert.equal(result.hasNext, true)
  })

  await check('生产搜索请求 URL/header/body 与分页输入保持原契约', async () => {
    await search(pageOf([song()]), 2, 30)
    const { address, options } = state.requests.at(-1)
    assert.equal(address, 'http://avatar.api.joox.com/commonCgi/search/get')
    assert.equal(options.method, 'POST')
    assert.deepEqual(options.headers, { 'Content-Type': 'application/json' })
    assert.equal(options.body.keyword, 'M99 合成搜索')
    assert.equal(options.body.sin, 60)
    assert.equal(options.body.ein, 30)
    assert.equal(options.body.header.sCountry, 'HK')
    assert.equal(options.body.header.iCv, 671154790)
    assert.equal(options.body.header.iUid, '0')
    assert.equal('Referer' in options.headers, false)
  })

  await check('双桥和生产单曲入口都执行真实 Rust 并保持六音质元数据', () => {
    const expected = parseSongInfoFallback(song())
    const before = state.nativeTrackCalls
    for (const bridge of [jsBridge, tsBridge])
      assert.deepEqual(bridge.nativeParseJooxTrack(song()), expected)
    const parsed = parseSongInfo(song())
    assert.deepEqual(parsed, expected)
    assert.equal(state.nativeTrackCalls, before + 3)
    assert.equal(parsed.title, '中文歌曲')
    assert.equal(parsed.artist, '預設歌手')
    assert.equal(parsed.album, '專輯')
    assert.equal(parsed.duration, 187500)
    assert.deepEqual(Object.keys(parsed.qualities), [
      '128k',
      '320k',
      'flac',
      'hires',
      'master',
      'atmos'
    ])
    assert.equal(parsed.qualities.atmos.filesize, 600)
    assert.equal('singers' in parsed, false)
  })

  await check('双桥 batch 都返回 Promise 并与生产 fallback 的完整页面一致', async () => {
    const reply = pageOf([song()], 100)
    const fallback = await withoutNative(() => search(reply, 1.5, 2.5))
    for (const bridge of [jsBridge, tsBridge]) {
      const before = state.nativeBatchCalls
      const pending = bridge.nativeParseJooxSearchPage(reply, 1.5, 2.5)
      assert.ok(pending instanceof Promise)
      assert.deepEqual(await pending, fallback)
      assert.equal(state.nativeBatchCalls, before + 1)
    }
  })

  await check('宽松 base64/URL-safe/缺 padding/截断/UTF-16/坏 UTF-8 与 Node 一致', async () => {
    const values = [
      'SGV!sbG8',
      'SGVsbG8',
      'SGVsbG8=trailer',
      '_w',
      'Y',
      'wyg=',
      '5L it\n5paH',
      'SGVsbG8Ł',
      'SGVsbG8😄',
      'S=GVsbG8',
      'AA=A'
    ]
    const items = values.map((songname, index) => song(index + 1, { songname }))
    const result = await comparePage(pageOf(items))
    assert.deepEqual(
      result.result.map((item) => item.title),
      values.map((value) => Buffer.from(value, 'base64').toString('utf8'))
    )
    for (const item of items)
      assert.deepEqual(jsBridge.nativeParseJooxTrack(item), parseSongInfoFallback(item))
  })

  await check('歌手数组优先、空数组回退、空歌手及原始 JSON 字段不捏造', async () => {
    const input = [
      song(1, {
        singerInfo: [null, { singername: b64('甲') }, { singername: '' }, { singername: b64('乙') }]
      }),
      song(2, { singerInfo: [], singername: '' }),
      song(3, {
        songname: 123,
        albumname: true,
        album_url: false,
        songmid: { id: 'raw' },
        singerInfo: [{ singername: { x: 1 } }, { singername: 123 }]
      }),
      song(4, {
        songname: [65, 256, -1, 1.9, '66', null],
        albumname: { type: 'Buffer', data: [65, 255] },
        singername: { length: 2, 0: 65, 1: 66 }
      })
    ]
    const result = await comparePage(pageOf(input))
    assert.equal(result.result[0].artist, '甲、乙')
    assert.equal(result.result[1].artist, '')
    assert.equal(result.result[2].title, 123)
    assert.equal(result.result[2].cover, false)
    assert.equal(result.result[2].artist, '[object Object]、123')
    assert.equal(result.result[3].title, 'A\0�\x01B\0')
    assert.equal(result.result[3].artist, 'AB')
  })

  await check('Number 的进制/JS 空白/数组/有限值转换与旧 TS 语义一致', async () => {
    const ids = [
      '0x10',
      '0b101',
      '0o10',
      '\uFEFF 3 \uFEFF',
      ['12'],
      true,
      -2,
      1.5,
      '0x20000000000001',
      '0x20000000000003'
    ]
    const result = await comparePage(
      pageOf(ids.map((songid, index) => song(index + 1, { songid, playtime: -1 })))
    )
    assert.deepEqual(
      result.result.map((item) => item.id),
      ids.map(Number)
    )
    assert.ok(result.result.every((item) => item.duration === -1000))
    for (const songid of [
      null,
      false,
      [],
      [null],
      [[true]],
      {},
      'Infinity',
      '1e309',
      '\u008512',
      'not-a-number',
      0
    ]) {
      assert.equal(jsBridge.nativeParseJooxTrack(song(1, { songid })), null)
      assert.equal(parseSongInfoFallback(song(1, { songid })), null)
    }
  })

  await check('kbps_map null/非对象/坏 JSON 不丢好歌且音质 size 仅保留正有限值', async () => {
    const maps = [
      'null',
      'false',
      '3',
      '[]',
      null,
      'bad',
      {},
      JSON.stringify({
        128: 0,
        320: -1,
        flac: 'bad',
        hires: '0x10',
        master_tape: true,
        stereo_atmos: '1e309'
      })
    ]
    const result = await comparePage(
      pageOf(maps.map((kbps_map, index) => song(index + 1, { kbps_map })))
    )
    assert.equal(result.result.length, maps.length)
    assert.ok(result.result.slice(0, -1).every((item) => Object.keys(item.qualities).length === 0))
    assert.deepEqual(result.result.at(-1).qualities, {
      hires: { id: 'hires', name: '无损音质 HiRes', filesize: 16 },
      master: { id: 'master', name: '臻品母带', filesize: 1 }
    })
  })

  await check('serde 私有 Number 标签保持普通对象，不能变为歌曲 ID 或音质尺寸', async () => {
    const tagged = { '$serde_json::private::Number': '42' }
    const invalid = song(1, { songid: tagged })
    assert.equal(parseSongInfoFallback(invalid), null)
    for (const bridge of [jsBridge, tsBridge])
      assert.equal(bridge.nativeParseJooxTrack(invalid), null)
    const valid = song(2, {
      kbps_map: JSON.stringify({ 128: tagged, 320: 200 })
    })
    const result = await comparePage(pageOf([invalid, valid]))
    assert.deepEqual(
      result.result.map((item) => item.id),
      [2]
    )
    assert.deepEqual(result.result[0].qualities, {
      '320k': { id: '320k', name: '高品音质 320K', filesize: 200 }
    })
    assert.equal('128k' in result.result[0].qualities, false)
  })

  await check('混合 aggregation 保留原顺序和重复，hasNext 使用有效 result 数', async () => {
    const reply = {
      sum: 4,
      song_aggregation_list: [
        null,
        { item_list: false },
        {
          item_list: [
            null,
            { song_info: song(3) },
            { song_info: {} },
            { song_info: song(1, { kbps_map: 'null' }) }
          ]
        },
        { item_list: [{ song_info: song(3) }] }
      ]
    }
    const result = await comparePage(reply)
    assert.deepEqual(
      result.result.map((item) => item.id),
      [3, 1, 3]
    )
    assert.equal(result.hasNext, true)
    assert.equal((await comparePage(reply, 1, 20)).hasNext, false)
  })

  await check('空/异常响应 shape 与请求失败都经生产路径返回准确空页', async () => {
    for (const reply of [
      null,
      false,
      [],
      {},
      { sum: 100 },
      { sum: 100, song_aggregation_list: [] },
      { sum: 100, song_aggregation_list: 'bad' }
    ]) {
      const result = await comparePage(reply, 2, 30)
      assert.deepEqual(result, { source: 'joox', hasNext: false, page: 2, size: 30, result: [] })
    }
    state.networkError = new Error('M99 controlled network failure')
    try {
      assert.deepEqual(await search(null, 3, 20), {
        source: 'joox',
        hasNext: false,
        page: 3,
        size: 20,
        result: []
      })
    } finally {
      state.networkError = null
    }
  })

  await check('仅旧 .node 缺 batch 导出时才回退整页，且不会逐首调 native', async () => {
    const reply = pageOf([song(1, { kbps_map: 'null' }), song(2)])
    const before = state.nativeTrackCalls
    native.providerParseJooxSearchPage = undefined
    try {
      const result = await search(reply)
      assert.equal(result.result.length, 2)
      assert.equal(state.nativeTrackCalls, before)
    } finally {
      native.providerParseJooxSearchPage = wrapped.batch
    }
    await withoutNative(() => {
      assert.deepEqual(parseSongInfo(song()), parseSongInfoFallback(song()))
      assert.equal(jsBridge.nativeParseJooxTrack(song()), null)
      assert.equal(tsBridge.nativeParseJooxTrack(song()), null)
    })
  })

  await check('已存在 native batch 的异常显式传播，不偷偷重跑 TS fallback', async () => {
    native.providerParseJooxSearchPage = async () => {
      throw new Error('M99 native batch failed')
    }
    try {
      for (const bridge of [jsBridge, tsBridge])
        await assert.rejects(
          bridge.nativeParseJooxSearchPage(pageOf([song()]), 0, 20),
          /M99 native batch failed/
        )
      await assert.rejects(search(pageOf([song()])), /M99 native batch failed/)
    } finally {
      native.providerParseJooxSearchPage = wrapped.batch
    }
  })

  await check('伪造巨大 array-like length 与超过 1 MiB 的解码均有界且双路径一致', async () => {
    const start = performance.now()
    const input = song(1, {
      songname: { length: 1e100 },
      albumname: { length: 1048577 },
      singername: { length: '999999999999' }
    })
    const parsed = await comparePage(pageOf([input]))
    assert.deepEqual(parsed.result[0].title, { length: 1e100 })
    assert.deepEqual(parsed.result[0].album, { length: 1048577 })
    assert.equal(parsed.result[0].artist, '')
    assert.ok(
      performance.now() - start < 3000,
      'forged length must not trigger allocation/iteration proportional to declared length'
    )
    for (const length of [1398104, 1398105]) {
      const value = song(1, { songname: 'A'.repeat(length) })
      const nativeValue = jsBridge.nativeParseJooxTrack(value)
      assert.deepEqual(nativeValue, parseSongInfoFallback(value))
      assert.equal(nativeValue.title, value.songname)
    }
  })

  await check('双桥与原生 API 都在解析前拒绝超过 8 MiB 的 JSON 输入', async () => {
    const huge = { extra: 'x'.repeat(8 * 1024 * 1024) }
    const before = state.nativeBatchCalls
    for (const bridge of [jsBridge, tsBridge]) {
      assert.throws(() => bridge.nativeParseJooxTrack(huge), /8 MiB/)
      await assert.rejects(bridge.nativeParseJooxSearchPage(huge, 0, 20), /8 MiB/)
    }
    assert.equal(state.nativeBatchCalls, before, 'bridge must reject before crossing N-API')
    const bytes = JSON.stringify(huge)
    assert.throws(() => originals.providerParseJooxTrack(bytes), /8 MiB/)
    await assert.rejects(async () => originals.providerParseJooxSearchPage(bytes, 0, 20), /8 MiB/)
  })

  await check('所有指定生产模块均已加载，异步 N-API 与 fallback 对照确已执行', () => {
    for (const file of production) assert.ok(state.loaded.has(file), file)
    assert.ok(state.nativeTrackCalls >= 20)
    assert.ok(state.nativeBatchCalls >= 15)
    assert.equal(state.nativeBatchPromises, state.nativeBatchCalls)
    assert.ok(state.requests.length >= 20)
  })
} finally {
  native.providerParseJooxTrack = originals.providerParseJooxTrack
  native.providerParseJooxSearchPage = originals.providerParseJooxSearchPage
  hooks.deregister()
  delete globalThis.__m99Joox
}

console.log(`M99 JOOX Rust 生产迁移：${pass} 通过，${fail} 失败`)
process.exit(fail === 0 ? 0 : 1)
