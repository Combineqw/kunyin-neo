// Exercise the production HTTP source service/codec/bridges with the actual
// .node binding. Network replies and registry files are isolated test fixtures.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import { createRequire, registerHooks, stripTypeScriptTypes } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = path.resolve(process.env.M100_FIXTURE_ROOT || process.cwd())
const nativeRoot = path.resolve(process.env.M100_NATIVE_ROOT || process.cwd())
const filename = (relative) => path.join(root, relative)
const urlOf = (relative) => pathToFileURL(filename(relative)).href
const production = [
  'src/main/sources/service.ts',
  'src/main/sources/httpCodec.ts',
  'src/main/native/bridge-runtime.js',
  'src/main/native/bridge.ts',
  'src/common/constants.ts'
].map(filename)
const loaded = new Set()
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@common')
      return { url: urlOf('src/common/constants.ts'), shortCircuit: true }
    try {
      return nextResolve(specifier, context)
    } catch (error) {
      if (!specifier.startsWith('.')) throw error
      for (const suffix of ['.ts', '/index.ts']) {
        try {
          return nextResolve(specifier + suffix, context)
        } catch {
          /* try the next TypeScript module suffix */
        }
      }
      throw error
    }
  },
  load(url, context, nextLoad) {
    if (!url.startsWith('file:')) return nextLoad(url, context)
    const file = path.resolve(fileURLToPath(url))
    if (production.includes(file)) loaded.add(file)
    if (!url.endsWith('.ts')) return nextLoad(url, context)
    assert.ok(production.includes(file), 'unexpected production module: ' + file)
    return {
      format: 'module',
      source: stripTypeScriptTypes(fs.readFileSync(file, 'utf8'), { mode: 'transform' }),
      shortCircuit: true
    }
  }
})

const temporary = await fsp.mkdtemp(path.join(os.tmpdir(), 'kunyin-http-codec-'))
const NOW = 1_700_000_000_123
const MAX_FILE = 1024 * 1024
const endpoint = 'https://example.invalid/resolve?fixture=m100'
const playUrl = 'https://example.invalid/audio/fixture.mp3'
const buildMethod = 'customSourceBuildHttpRequest'
const parseMethod = 'customSourceParseHttpResponse'
const calls = { [buildMethod]: [], [parseMethod]: [] }
const rejectedNative = new Map()
const originals = new Map()
let binding
let sequence = 0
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
const bytesOf = (value) => Buffer.from(JSON.stringify(value), 'utf8')
const responseOf = (extra = {}) => ({ code: 200, url: playUrl, ...extra })
const song = (type = 'kw', extra = {}) => ({
  type,
  id: 123,
  title: 'M100 测试歌曲',
  artist: '测试歌手',
  album: '测试专辑',
  cover: '',
  duration: 187000,
  qualities: { '128k': { id: '128k', name: '普通', filesize: 1234 } },
  ...extra
})
const requestFixtures = [
  [
    song('kg', { id: 999, hash: 'AABBccDDEEFF00112233445566778899' }),
    'kugou',
    'aabbccddeeff00112233445566778899'
  ],
  [song('kw', { id: 0 }), 'kuwo', '0'],
  [song('qq', { id: 77, mid: '003QQMID' }), 'qq', '003QQMID'],
  [song('wy', { id: '0xCAFE' }), 'wyy', '0xCAFE'],
  [song('qqc', { id: 456, mid: 'ignored-qqc-mid' }), 'qq', '456'],
  [song('joox', { id: 789, mid: 'JOOX-MID' }), 'joox', 'JOOX-MID'],
  [song('joox', { id: 0 }), 'joox', '0'],
  [song('joox', { id: 'joox-id', mid: null }), 'joox', 'joox-id']
]
const ttlFixtures = [
  ['default', undefined, 600],
  ['numeric', 42, 42],
  ['fraction', 0.125, 0.125],
  ['numeric string', '2.5', 2.5],
  ['hex string', '0x10', 16],
  ['binary string', '0b10', 2],
  ['octal string', '0o10', 8],
  ['padded number', ' 3 ', 3],
  ['array number', [4], 4],
  ['array fraction', ['1.25'], 1.25],
  ['nested array number', [[5]], 5],
  ['cap', 100000, 86400],
  ['cap exact', 86400, 86400],
  ['zero', 0, 0],
  ['negative', -1, 0],
  ['null', null, 0],
  ['empty string', '', 0],
  ['space string', ' \t\n ', 0],
  ['empty array', [], 0],
  ['null array', [null], 0],
  ['multi array', [1, 2], 0],
  ['empty object', {}, 0],
  ['serde sentinel object', { '$serde_json::private::Number': '600' }, 0],
  ['serde sentinel array object', [{ '$serde_json::private::Number': '600' }], 0],
  ['serde sentinel nested array object', [[{ '$serde_json::private::Number': '600' }]], 0],
  ['true', true, 1],
  ['false', false, 0],
  ['NaN string', 'NaN', 0],
  ['Infinity string', 'Infinity', 0],
  ['negative infinity string', '-Infinity', 0],
  ['invalid numeric string', '1seconds', 0],
  ['signed hex string', '+0x10', 0]
]
const baseUrl = 'https://example.invalid/'
const maxUrl = baseUrl + 'a'.repeat(8192 - baseUrl.length)
const maxUtf16Url =
  baseUrl +
  '😀'.repeat(Math.floor((8192 - baseUrl.length) / 2)) +
  'a'.repeat((8192 - baseUrl.length) % 2)
const invalidResponses = [
  ['invalid UTF-8', Buffer.from([0x7b, 0x22, 0xc3, 0x28, 0x22, 0x7d]), /UTF-8 JSON/],
  ['invalid JSON', Buffer.from('{"code":200,'), /UTF-8 JSON/],
  ['array', bytesOf([]), /code: 200/],
  ['null', bytesOf(null), /code: 200/],
  ['string code', bytesOf(responseOf({ code: '200' })), /code: 200/],
  [
    'serde sentinel object is not numeric code',
    bytesOf(responseOf({ code: { '$serde_json::private::Number': '200' } })),
    /code: 200/
  ],
  ['wrong code', bytesOf(responseOf({ code: 403 })), /code: 200/],
  ['missing code', bytesOf({ url: playUrl }), /code: 200/],
  ['empty URL', bytesOf(responseOf({ url: '' })), /code: 200/],
  ['numeric URL', bytesOf(responseOf({ url: 123 })), /code: 200/],
  [
    'own non-callable toString',
    bytesOf(responseOf({ _cacheTTL: { toString: 1 } })),
    /缓存时效无效/
  ],
  [
    'nested non-callable toString',
    bytesOf(responseOf({ _cacheTTL: [{ toString: {} }] })),
    /缓存时效无效/
  ],
  ['relative URL', bytesOf(responseOf({ url: '/music.mp3' })), /播放地址无效/],
  ['file URL', bytesOf(responseOf({ url: 'file:///C:/fixture.mp3' })), /播放地址无效/],
  ['javascript URL', bytesOf(responseOf({ url: 'javascript:alert(1)' })), /播放地址无效/],
  ['FTP URL', bytesOf(responseOf({ url: 'ftp://example.invalid/music.mp3' })), /播放地址无效/],
  ['username', bytesOf(responseOf({ url: 'https://user@example.invalid/a' })), /播放地址无效/],
  [
    'password',
    bytesOf(responseOf({ url: 'https://user:password@example.invalid/a' })),
    /播放地址无效/
  ],
  ['8193 characters', bytesOf(responseOf({ url: maxUrl + 'x' })), /播放地址无效/],
  ['8193 UTF-16 units', bytesOf(responseOf({ url: maxUtf16Url + 'x' })), /播放地址无效/],
  ['more than 1 MiB', Buffer.alloc(MAX_FILE + 1, 0x20), /1 MiB/]
]

function instrumentNative(method) {
  const original = binding[method]
  assert.equal(typeof original, 'function', 'rebuild the real .node module: ' + method)
  originals.set(method, original)
  binding[method] = function (...args) {
    calls[method].push(args)
    try {
      const result = Reflect.apply(original, this, args)
      if (result instanceof Promise)
        return result.catch((error) => {
          rejectedNative.set(method, error)
          throw error
        })
      return result
    } catch (error) {
      rejectedNative.set(method, error)
      throw error
    }
  }
}
async function withoutNative(work) {
  const saved = new Map([buildMethod, parseMethod].map((key) => [key, binding[key]]))
  try {
    for (const key of saved.keys()) binding[key] = undefined
    return await work()
  } finally {
    for (const [key, value] of saved) binding[key] = value
  }
}

try {
  const require = createRequire(import.meta.url)
  binding = require(path.join(nativeRoot, 'crates/aurora-native/aurora-native.win32-x64-msvc.node'))
  instrumentNative(buildMethod)
  instrumentNative(parseMethod)
  const codec = await import(urlOf('src/main/sources/httpCodec.ts'))
  const runtimeBridge = await import(urlOf('src/main/native/bridge-runtime.js'))
  const typedBridge = await import(urlOf('src/main/native/bridge.ts'))
  const { CustomSourceService } = await import(urlOf('src/main/sources/service.ts'))
  if (process.env.M100_DEPTH_WORKER) {
    const depth = Number(process.env.M100_DEPTH_WORKER)
    assert.ok([128, 129, 5000].includes(depth), 'unexpected isolated depth fixture')
    const bytes = Buffer.from(
      `{"code":200,"url":${JSON.stringify(playUrl)},"_cacheTTL":${'['.repeat(depth)}1${']'.repeat(depth)}}`
    )
    if (depth === 128) {
      const expected = { playUrl, expire: NOW + 1000 }
      assert.deepEqual(await codec.parseHttpSourceResponse(bytes, NOW), expected)
      assert.deepEqual(codec.parseHttpSourceResponseCompat(bytes, NOW), expected)
      await withoutNative(async () => {
        assert.deepEqual(await codec.parseHttpSourceResponse(bytes, NOW), expected)
      })
    } else {
      await assert.rejects(() => codec.parseHttpSourceResponse(bytes, NOW), /音源缓存时效无效/)
      assert.throws(() => codec.parseHttpSourceResponseCompat(bytes, NOW), /音源缓存时效无效/)
      await withoutNative(async () => {
        await assert.rejects(() => codec.parseHttpSourceResponse(bytes, NOW), /音源缓存时效无效/)
      })
    }
    console.log('M100_DEPTH_WORKER_OK ' + depth)
  } else {
    const makeService = async (fetchImpl = async () => Response.json(responseOf())) => {
      const holder = {
        filePath: path.join(temporary, `registry-${++sequence}.json`),
        fetchImpl,
        requests: []
      }
      holder.service = new CustomSourceService({
        filePath: () => holder.filePath,
        fetch: async (address, init) => {
          holder.requests.push({ address, init })
          return holder.fetchImpl(address, init)
        },
        inspect: async () => {
          throw new Error('unexpected LX initialization')
        },
        resolveScript: async () => {
          throw new Error('unexpected LX resolution')
        }
      })
      const state = await holder.service.addHttp('M100 受控 HTTP 源', endpoint)
      await holder.service.setActive(state.items[0].id)
      return holder
    }
    const resolve = async (holder, item = song(), quality = '128k') =>
      holder.service.resolve(await holder.service.context(), item, quality)

    await check(
      '生产 service/codec/双桥加载，真实 N-API response 为 AsyncTask Promise',
      async () => {
        for (const file of production) assert.ok(loaded.has(file), file)
        for (const key of [
          'buildHttpSourceRequest',
          'parseHttpSourceResponse',
          'buildHttpSourceRequestCompat',
          'parseHttpSourceResponseCompat'
        ])
          assert.equal(typeof codec[key], 'function', key)
        const result = binding[parseMethod](bytesOf(responseOf()), NOW)
        assert.ok(result instanceof Promise, 'real native response parsing must be asynchronous')
        assert.deepEqual(JSON.parse(await result), { playUrl, expire: NOW + 600000 })
      }
    )

    await check('六平台 ID 映射保留 QQ mid/JOOX fallback/零 ID，酷狗 hash 只转小写', async () => {
      for (const [item, platform, musicId] of requestFixtures) {
        const actual = await codec.buildHttpSourceRequest(item, 'flac')
        assert.deepEqual(actual, { platform, musicId, quality: 'flac' }, item.type)
        assert.deepEqual(actual, codec.buildHttpSourceRequestCompat(item, 'flac'))
      }
    })

    await check('错误 hash/mid/歌曲 ID 类型由 native 与缺失 fallback 一致拒绝', async () => {
      const fixtures = [
        song('kg'),
        song('kg', { hash: 12 }),
        song('qq'),
        song('qq', { mid: 12 }),
        song('joox', { mid: 12 }),
        song('wy', { id: null }),
        song('wy', { id: NaN }),
        song('wy', { id: Infinity }),
        song('wy', { id: { '$serde_json::private::Number': '123' } }),
        song('kw', { id: {} })
      ]
      for (const item of fixtures) {
        assert.throws(() => codec.buildHttpSourceRequest(item, '128k'), /歌曲标识无效/)
        assert.throws(() => codec.buildHttpSourceRequestCompat(item, '128k'), /歌曲标识无效/)
      }
      await withoutNative(async () => {
        for (const item of fixtures)
          assert.throws(() => codec.buildHttpSourceRequest(item, '128k'), /歌曲标识无效/)
      })
    })

    await check('双桥只序列化 type/id/mid/hash，不受无关循环或 BigInt 元数据影响', async () => {
      const item = song('kg', { hash: 'ABCD', unrelated: 1n })
      item.circular = item
      for (const bridge of [runtimeBridge, typedBridge]) {
        assert.deepEqual(await bridge.nativeBuildCustomHttpRequest(item, '128k'), {
          platform: 'kugou',
          musicId: 'abcd',
          quality: '128k'
        })
        const sent = JSON.parse(calls[buildMethod].at(-1)[0])
        assert.deepEqual(sent, { type: 'kg', id: 123, hash: 'ABCD' })
      }
    })

    await check('默认 TTL、分数、零负空 null 数组及进制字符串与 JS Number 契约一致', async () => {
      for (const [name, value, seconds] of ttlFixtures) {
        const bytes = bytesOf(responseOf(value === undefined ? {} : { _cacheTTL: value }))
        const actual = await codec.parseHttpSourceResponse(bytes, NOW)
        assert.deepEqual(actual, { playUrl, expire: seconds > 0 ? NOW + seconds * 1000 : 0 }, name)
        assert.deepEqual(actual, codec.parseHttpSourceResponseCompat(bytes, NOW), name)
      }
    })

    await check('ekey 仅非空且非字面 null 字符串启用加密，省略值输出无多余 key', async () => {
      for (const ekey of [
        undefined,
        '',
        'null',
        null,
        false,
        0,
        [],
        {},
        'key-fixture',
        'NULL',
        ' '
      ]) {
        const bytes = bytesOf(responseOf(ekey === undefined ? {} : { ekey }))
        const actual = await codec.parseHttpSourceResponse(bytes, NOW)
        const expected = { playUrl, expire: NOW + 600000 }
        if (typeof ekey === 'string' && ekey && ekey !== 'null')
          expected.encryptionInfo = { isEncrypt: true, ekey }
        assert.deepEqual(actual, expected, JSON.stringify(ekey))
        assert.deepEqual(actual, codec.parseHttpSourceResponseCompat(bytes, NOW))
      }
    })

    await check('UTF-8 BOM 与中文内容可解析，HTTP/HTTPS 和 8192 字符地址保留 raw URL', async () => {
      const rawUrls = [
        playUrl,
        'http://example.invalid/a.mp3',
        'HTTPS://EXAMPLE.INVALID/歌曲 a.mp3',
        maxUrl,
        maxUtf16Url
      ]
      for (const url of rawUrls) {
        const bytes = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), bytesOf(responseOf({ url }))])
        assert.deepEqual(await codec.parseHttpSourceResponse(bytes, NOW), {
          playUrl: url,
          expire: NOW + 600000
        })
      }
    })

    await check('双 BOM 兼容既有 TextDecoder 语义，超大 JSON 数字不误缓存', async () => {
      const bytes = Buffer.concat([
        Buffer.from([0xef, 0xbb, 0xbf, 0xef, 0xbb, 0xbf]),
        Buffer.from(`{"code":200,"url":${JSON.stringify(playUrl)},"_cacheTTL":1e309}`)
      ])
      assert.deepEqual(await codec.parseHttpSourceResponse(bytes, NOW), { playUrl, expire: 0 })
      assert.deepEqual(codec.parseHttpSourceResponseCompat(bytes, NOW), { playUrl, expire: 0 })
      await withoutNative(async () => {
        assert.deepEqual(await codec.parseHttpSourceResponse(bytes, NOW), { playUrl, expire: 0 })
      })
    })

    await check('非法时钟值由 native 和缺失 fallback 同样拒绝', async () => {
      const bytes = bytesOf(responseOf())
      for (const now of [NaN, Infinity, -Infinity]) {
        await assert.rejects(() => codec.parseHttpSourceResponse(bytes, now), /缓存时间无效/)
        assert.throws(() => codec.parseHttpSourceResponseCompat(bytes, now), /缓存时间无效/)
        await withoutNative(async () => {
          await assert.rejects(() => codec.parseHttpSourceResponse(bytes, now), /缓存时间无效/)
        })
      }
    })

    await check('独立子进程验证 TTL 数组128层接受，129/5000层安全固定拒绝', () => {
      for (const depth of [128, 129, 5000]) {
        const result = spawnSync(
          process.execPath,
          ['--experimental-strip-types', fileURLToPath(import.meta.url)],
          {
            cwd: process.cwd(),
            env: { ...process.env, M100_DEPTH_WORKER: String(depth) },
            encoding: 'utf8',
            timeout: 15000,
            maxBuffer: 512 * 1024,
            windowsHide: true
          }
        )
        assert.equal(result.error, undefined, `depth ${depth}: ${result.error?.message}`)
        assert.equal(result.signal, null, `depth ${depth} crashed: ${result.signal}`)
        assert.equal(result.status, 0, `depth ${depth}: ${result.stdout}\n${result.stderr}`)
        assert.match(result.stdout, new RegExp('M100_DEPTH_WORKER_OK ' + depth))
      }
    })

    await check(
      '坏 UTF-8/JSON、code 类型、URL scheme/credential/8193 均由真实 native 拒绝',
      async () => {
        for (const [name, bytes, pattern] of invalidResponses) {
          const before = calls[parseMethod].length
          await assert.rejects(() => codec.parseHttpSourceResponse(bytes, NOW), pattern, name)
          assert.equal(calls[parseMethod].length, before + 1, name)
          assert.throws(() => codec.parseHttpSourceResponseCompat(bytes, NOW), pattern, name)
        }
      }
    )

    await check('native 请求验证抛错保留实际 Error 对象，不能静默转 compat', async () => {
      rejectedNative.delete(buildMethod)
      await assert.rejects(
        async () => codec.buildHttpSourceRequest(song('local'), '128k'),
        (error) => {
          assert.ok(
            rejectedNative.get(buildMethod),
            'actual native request validation did not reject'
          )
          assert.equal(
            error,
            rejectedNative.get(buildMethod),
            'native rejection was swallowed by fallback'
          )
          return true
        }
      )
    })

    await check('native 响应验证拒绝保留实际 Error 对象，不能静默转 compat', async () => {
      rejectedNative.delete(parseMethod)
      await assert.rejects(
        () => codec.parseHttpSourceResponse(bytesOf({ code: 500 }), NOW),
        (error) => {
          assert.ok(
            rejectedNative.get(parseMethod),
            'actual native response validation did not reject'
          )
          assert.equal(
            error,
            rejectedNative.get(parseMethod),
            'native rejection was swallowed by fallback'
          )
          return true
        }
      )
    })

    await check('方法强制缺失时六平台请求完全匹配真实 native 输出', async () => {
      const expected = await Promise.all(
        requestFixtures.map(([item]) => codec.buildHttpSourceRequest(item, 'hires'))
      )
      const before = calls[buildMethod].length
      await withoutNative(async () => {
        for (let index = 0; index < requestFixtures.length; index++)
          assert.deepEqual(
            await codec.buildHttpSourceRequest(requestFixtures[index][0], 'hires'),
            expected[index]
          )
        for (const bridge of [runtimeBridge, typedBridge])
          assert.equal(await bridge.nativeBuildCustomHttpRequest(song(), '128k'), null)
      })
      assert.equal(
        calls[buildMethod].length,
        before,
        'missing-method fallback called the native implementation'
      )
    })

    await check('方法强制缺失时全部 TTL/ekey/raw URL fixture 与 native DTO 完全一致', async () => {
      const fixtures = [
        ...ttlFixtures.map(([, value]) =>
          bytesOf(responseOf(value === undefined ? {} : { _cacheTTL: value }))
        ),
        ...['key-fixture', '', 'null', null].map((ekey) => bytesOf(responseOf({ ekey }))),
        bytesOf(responseOf({ url: maxUrl })),
        bytesOf(responseOf({ url: maxUtf16Url })),
        bytesOf(responseOf({ url: 'HTTPS://EXAMPLE.INVALID/歌曲 a.mp3' }))
      ]
      const expected = []
      for (const bytes of fixtures) expected.push(await codec.parseHttpSourceResponse(bytes, NOW))
      const before = calls[parseMethod].length
      await withoutNative(async () => {
        for (let index = 0; index < fixtures.length; index++)
          assert.deepEqual(
            await codec.parseHttpSourceResponse(fixtures[index], NOW),
            expected[index],
            String(index)
          )
        for (const bridge of [runtimeBridge, typedBridge])
          assert.equal(await bridge.nativeParseCustomHttpResponse(fixtures[0], NOW), null)
      })
      assert.equal(calls[parseMethod].length, before)
    })

    await check('方法强制缺失仍拒绝所有坏响应，不将非法 URL 透传给主机', async () => {
      await withoutNative(async () => {
        for (const [name, bytes, pattern] of invalidResponses)
          await assert.rejects(() => codec.parseHttpSourceResponse(bytes, NOW), pattern, name)
      })
    })

    await check(
      'TS/runtime 双桥真实响应解析保持一致且 native 使用输入 bytes 和 nowMs',
      async () => {
        const bytes = bytesOf(responseOf({ _cacheTTL: 0.25, ekey: 'fixture-ekey' }))
        for (const bridge of [runtimeBridge, typedBridge]) {
          assert.deepEqual(await bridge.nativeParseCustomHttpResponse(bytes, NOW), {
            playUrl,
            expire: NOW + 250,
            encryptionInfo: { isEncrypt: true, ekey: 'fixture-ekey' }
          })
          const args = calls[parseMethod].at(-1)
          assert.ok(Buffer.isBuffer(args[0]))
          assert.deepEqual(args[0], bytes)
          assert.equal(args[1], NOW)
        }
      }
    )

    await check('真实 service 经 codec→bridge→native 构造六平台 POST 并解析响应', async () => {
      const holder = await makeService()
      for (const [item, platform, musicId] of requestFixtures) {
        const beforeBuild = calls[buildMethod].length
        const beforeParse = calls[parseMethod].length
        const result = await resolve(holder, item, 'flac')
        assert.equal(result.playUrl, playUrl)
        assert.equal(result.musicItem, item)
        assert.equal(result.source, item.type)
        assert.equal(result.quality, 'flac')
        assert.equal(result.isSuccess, true)
        assert.deepEqual(JSON.parse(holder.requests.at(-1).init.body), {
          platform,
          musicId,
          quality: 'flac'
        })
        assert.equal(
          calls[buildMethod].length,
          beforeBuild + 1,
          'service bypassed the native request codec'
        )
        assert.equal(
          calls[parseMethod].length,
          beforeParse + 1,
          'service bypassed the native response codec'
        )
      }
    })

    await check('主机传输维持 POST/JSON、无认证、无 Cookie、禁止重定向和 AbortSignal', async () => {
      const holder = await makeService()
      await resolve(holder)
      assert.equal(holder.requests.length, 1)
      const { address, init } = holder.requests[0]
      assert.equal(address, endpoint)
      assert.equal(init.method, 'POST')
      assert.deepEqual(init.headers, {
        'Content-Type': 'application/json',
        Accept: 'application/json'
      })
      assert.equal(init.redirect, 'manual')
      assert.equal(init.credentials, 'omit')
      assert.equal(init.cache, 'no-store')
      assert.ok(init.signal instanceof AbortSignal)
      assert.equal(init.signal.aborted, false)
      assert.deepEqual(Object.keys(JSON.parse(init.body)).sort(), [
        'musicId',
        'platform',
        'quality'
      ])
    })

    await check('service 最终统一 WHATWG URL 编码，native 与缺失 fallback 的结果相同', async () => {
      const rawUrl = 'HTTPS://EXAMPLE.INVALID/歌曲 a.mp3?质量=无损'
      const holder = await makeService(async () =>
        Response.json(responseOf({ url: rawUrl, _cacheTTL: 0 }))
      )
      const actual = await resolve(holder)
      assert.equal(actual.playUrl, new URL(rawUrl).href)
      assert.equal(actual.expire, 0)
      const fallback = await withoutNative(() => resolve(holder))
      assert.deepEqual(fallback, actual)
    })

    await check('失败解析不更改临时 registry，错误消息不泄漏 URL credential', async () => {
      const holder = await makeService(async () =>
        Response.json(responseOf({ url: 'https://secret-user:secret-pass@example.invalid/a' }))
      )
      const before = await fsp.readFile(holder.filePath)
      await assert.rejects(
        () => resolve(holder),
        (error) => {
          assert.match(error.message, /M100 受控 HTTP 源.*播放地址无效/)
          assert.doesNotMatch(error.message, /secret-user|secret-pass|https:/)
          return true
        }
      )
      assert.deepEqual(await fsp.readFile(holder.filePath), before)
    })

    await check('无效平台请求在网络前失败，不触发 fallback 或内建请求', async () => {
      const holder = await makeService()
      const context = await holder.service.context()
      context.source.sources.push('local')
      await assert.rejects(() => holder.service.resolve(context, song('local'), '128k'))
      assert.equal(holder.requests.length, 0)
    })

    await check('主机允许恰好 1 MiB JSON，超过限制在调用 native parser 前拒绝', async () => {
      const json = bytesOf(responseOf({ _cacheTTL: 0 }))
      const atLimit = Buffer.concat([json, Buffer.alloc(MAX_FILE - json.length, 0x20)])
      const holder = await makeService(async () => new Response(atLimit))
      assert.equal((await resolve(holder)).playUrl, playUrl)
      const before = calls[parseMethod].length
      holder.fetchImpl = async () => new Response(Buffer.concat([atLimit, Buffer.from(' ')]))
      await assert.rejects(() => resolve(holder), /1 MiB/)
      assert.equal(calls[parseMethod].length, before)
    })

    await check('主机 HTTP 401/403/404/302 拒绝仍在 parser 前且不泄漏 endpoint', async () => {
      const holder = await makeService()
      const before = calls[parseMethod].length
      for (const status of [401, 403, 404, 302]) {
        holder.fetchImpl = async () => new Response('', { status })
        await assert.rejects(
          () => resolve(holder),
          (error) => {
            assert.match(error.message, new RegExp('HTTP ' + status))
            assert.doesNotMatch(error.message, /https:|fixture=m100/)
            return true
          }
        )
      }
      assert.equal(calls[parseMethod].length, before)
    })

    await check('真实 12 秒主机总超时会 abort POST，未进入 native 响应解析', async () => {
      const holder = await makeService(
        (_address, init) =>
          new Promise((_resolve, reject) => {
            init.signal.addEventListener('abort', () => reject(new Error('fixture timeout')), {
              once: true
            })
          })
      )
      const before = calls[parseMethod].length
      const started = Date.now()
      await assert.rejects(() => resolve(holder), /超时/)
      const elapsed = Date.now() - started
      assert.ok(elapsed >= 11000 && elapsed < 22000, `unexpected timeout: ${elapsed}ms`)
      assert.equal(holder.requests[0].init.signal.aborted, true)
      assert.equal(calls[parseMethod].length, before)
    })

    await check('全部生产模块仍在真实调用链，临时隐藏方法已恢复', async () => {
      for (const file of production) assert.ok(loaded.has(file), file)
      for (const method of [buildMethod, parseMethod]) {
        assert.equal(typeof binding[method], 'function')
        assert.ok(calls[method].length > 10, method + ' real calls: ' + calls[method].length)
      }
    })
  }
} finally {
  if (binding) for (const [key, value] of originals) binding[key] = value
  hooks.deregister()
  assert.ok(
    path.resolve(temporary).startsWith(path.join(path.resolve(os.tmpdir()), 'kunyin-http-codec-'))
  )
  await fsp.rm(temporary, { recursive: true, force: true })
}

console.log(`M100 HTTP 音源 Rust 编解码：${pass} 通过，${fail} 失败`)
process.exit(fail === 0 ? 0 : 1)
