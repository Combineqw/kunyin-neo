#!/usr/bin/env node
/**
 * kunyin-neo LX 同步编解码 / 加解密回归测试。
 *
 * 运行： node --experimental-strip-types scripts/sync-codec-roundtrip-tests.mjs
 *
 * 覆盖批次 O 的 7 处修复：
 *  O-1 asLong 只认安全整数（空串 / false / [] / 科学计数不再退化成 id=0 撞键）
 *  O-2 酷狗音质档的 hash 往返（_qualitys[k].hash → Quality.hash → allHash 重建）
 *  O-3 缺 size 的音质档不再整档消失
 *  O-4 hires / flac24bit 键名在四源间保持一致
 *  O-5 songToJson 对 local / joox 显式返回 {}，穷尽性交给 never 断言
 *  O-6 gunzip 输出上限（文本帧与二进制帧）
 *  O-7 零引用的 generateAESKey 已删除
 */
import assert from 'node:assert/strict'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { gzipSync } from 'node:zlib'
import { register } from 'node:module'

const HERE = dirname(fileURLToPath(import.meta.url))
const SRC = join(HERE, '..', 'src')

// 源码用无扩展名相对导入（'./protocol'），Node ESM 不认，注册钩子补 .ts 后再动态 import。
const HOOKS = [
  'export async function resolve(specifier, context, next) {',
  '  try {',
  '    return await next(specifier, context)',
  '  } catch (e) {',
  "    if (specifier.startsWith('.') && !/\\.[cm]?[jt]s$/.test(specifier)) {",
  "      return next(specifier + '.ts', context)",
  '    }',
  '    throw e',
  '  }',
  '}'
].join('\n')
register('data:text/javascript,' + encodeURIComponent(HOOKS))

function load(rel) {
  return import(pathToFileURL(join(SRC, rel)).href)
}

let passed = 0
function ok(name) {
  passed++
  console.log('  ok ' + passed + ' - ' + name)
}
function section(title) {
  console.log('\n' + title)
}
function has(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key)
}

const codec = await load('main/modules/sync/codec.ts')
const crypto = await load('main/modules/sync/crypto.ts')
const { getMusicItemKey } = await load('common/types/music.ts')

section('O-1 asLong：缺 id 的远端歌曲整条丢弃，不再退化成 0')

const wyRaw = (songId) => ({
  source: 'wy',
  name: '歌',
  singer: '人',
  interval: '03:20',
  meta: { songId }
})

const badIds = ['', '   ', false, [], {}, 'abc', '1e3', '0x10', '12.7', 12.7, 1e300, NaN, Infinity, null, undefined]
for (const bad of badIds) {
  assert.equal(codec.songFromJson(wyRaw(bad)), null, 'songId=' + String(bad) + ' 应返回 null')
}
ok('15 种非法 songId 全部返回 null（空串 / 空白 / false / [] / 对象 / 非数字 / 科学计数 / 十六进制 / 小数 / 非安全整数 / NaN / Infinity / 缺省）')

assert.equal(codec.songFromJson(wyRaw(123)).id, 123)
assert.equal(codec.songFromJson(wyRaw(' 456 ')).id, 456)
assert.equal(codec.songFromJson(wyRaw(-7)).id, -7)
assert.equal(codec.songFromJson(wyRaw('0')).id, 0)
ok('合法整数（含前后空白、负数与 0）照常解析')

const keyA = getMusicItemKey(codec.songFromJson(wyRaw(1)))
const keyB = getMusicItemKey(codec.songFromJson(wyRaw(2)))
assert.notEqual(keyA, keyB)
ok('两首不同歌曲的唯一键不同：' + keyA + ' / ' + keyB)

section('O-2 酷狗音质档的 hash 往返')

const kgRaw = {
  source: 'kg',
  name: '酷狗歌',
  singer: '人',
  interval: '04:05',
  meta: {
    songId: 42,
    hash: 'h1',
    albumName: '专辑',
    picUrl: 'https://example.invalid/y.jpg',
    _qualitys: {
      '128k': { size: '3.00 MB', hash: 'h1' },
      '320k': { size: '9.00 MB', hash: 'h2' },
      flac: { size: '30.00 MB', hash: 'h3' }
    }
  }
}
const kg = codec.songFromJson(kgRaw)
assert.equal(kg.qualities['128k'].hash, 'h1')
assert.equal(kg.qualities.flac.hash, 'h3')
assert.deepEqual(kg.allHash.slice().sort(), ['h1', 'h2', 'h3'])
ok('解码时逐档取到 hash，allHash 收齐 3 个')

const kgBack = codec.songToJson(kg)
assert.equal(kgBack.meta._qualitys['128k'].hash, 'h1')
assert.equal(kgBack.meta._qualitys.flac.hash, 'h3')
assert.equal(kgBack.meta.qualitys.find((q) => q.type === 'flac').hash, 'h3')
ok('编码回写 _qualitys 与 qualitys 两处的 hash')

const kgAgain = codec.songFromJson(kgBack)
assert.deepEqual(kgAgain.allHash.slice().sort(), ['h1', 'h2', 'h3'])
assert.equal(kgAgain.hash, 'h1')
ok('整趟往返后 allHash 与主 hash 不退化')

section('O-3 缺 size 的音质档不再整档消失')

const kgNoSize = {
  source: 'kg',
  name: 'n',
  singer: 's',
  interval: '01:00',
  meta: { songId: 7, hash: 'only', _qualitys: { '320k': { hash: 'only' } } }
}
const kgNoSizeItem = codec.songFromJson(kgNoSize)
assert.equal(kgNoSizeItem.qualities['320k'].filesize, 0)
assert.equal(kgNoSizeItem.qualities['320k'].displaySize, undefined)
const kgNoSizeBack = codec.songToJson(kgNoSizeItem)
assert.ok(has(kgNoSizeBack.meta._qualitys, '320k'), '缺 size 的档位不能整档消失')
assert.equal(kgNoSizeBack.meta._qualitys['320k'].size, '')
ok('酷狗：filesize=0 且无 displaySize 的档位仍以 size="" 下发')

const wyNoSize = {
  source: 'wy',
  name: 'n',
  singer: 's',
  interval: '01:00',
  meta: { songId: 8, _qualitys: { '128k': { size: '' }, flac: {} } }
}
const wyNoSizeBack = codec.songToJson(codec.songFromJson(wyNoSize))
assert.ok(has(wyNoSizeBack.meta._qualitys, '128k'))
assert.ok(has(wyNoSizeBack.meta._qualitys, 'flac'))
assert.equal(wyNoSizeBack.meta._qualitys['128k'].size, '')
assert.equal(wyNoSizeBack.meta._qualitys.flac.size, '')
ok('网易：size 为空串与整个字段缺席，都不会丢档')

const kgKeepSize = codec.songToJson(codec.songFromJson(kgRaw))
assert.equal(kgKeepSize.meta._qualitys['128k'].size, '3.00 MB')
assert.equal(kgKeepSize.meta._qualitys.flac.size, '30.00 MB')
ok('带 size 的档位原样保留显示串')

section('O-4 hires / flac24bit 键名一致')

const tx = codec.songFromJson({
  source: 'tx',
  name: 't',
  singer: 's',
  interval: '01:00',
  meta: {
    id: 11,
    songId: 'mid1',
    strMediaMid: 'mm1',
    _qualitys: { flac24bit: { size: '50.00 MB' } }
  }
})
assert.ok(tx.qualities.hires)
const txBack = codec.songToJson(tx)
assert.ok(has(txBack.meta._qualitys, 'flac24bit'))
assert.ok(!has(txBack.meta._qualitys, 'hires'))
ok('QQ：解码 flac24bit → 内部 hires → 编码回 flac24bit')

const wyHires = codec.songFromJson({
  source: 'wy',
  name: 't',
  singer: 's',
  interval: '01:00',
  meta: { songId: 12, _qualitys: { hires: { size: '60.00 MB' } } }
})
assert.ok(wyHires.qualities.hires)
assert.ok(has(codec.songToJson(wyHires).meta._qualitys, 'flac24bit'))
ok('网易：解码 hires → 内部 hires → 编码 flac24bit')

const kgHires = codec.songFromJson({
  source: 'kg',
  name: 't',
  singer: 's',
  interval: '01:00',
  meta: { songId: 13, hash: 'hh', _qualitys: { hires: { size: '70.00 MB', hash: 'hh' } } }
})
assert.ok(has(codec.songToJson(kgHires).meta._qualitys, 'hires'))
ok('酷狗：保持 hires 键（与远端 kg 口径一致）')

const wyFlac24 = codec.songFromJson({
  source: 'wy',
  name: 't',
  singer: 's',
  interval: '01:00',
  meta: { songId: 14, _qualitys: { flac24bit: { size: '1.00 MB' } } }
})
assert.ok(wyFlac24.qualities.hires)
ok('flac24bit 与 hires 两种写法都能解出 hires')

section('O-5 local / joox 显式返回 {}')

assert.deepEqual(
  codec.songToJson({
    type: 'local',
    id: 1,
    title: 't',
    artist: 'a',
    album: '',
    cover: '',
    duration: 0,
    qualities: {},
    filePath: 'C:/x.mp3'
  }),
  {}
)
assert.deepEqual(
  codec.songToJson({
    type: 'joox',
    id: 2,
    title: 't',
    artist: 'a',
    album: '',
    cover: '',
    duration: 0,
    qualities: {}
  }),
  {}
)
ok('local / joox 编码为空对象，调用方的 id/source 守卫据此跳过')

section('O-6 gunzip 输出上限')

const HUGE = 34 * 1024 * 1024
const gz = gzipSync(Buffer.from('A'.repeat(HUGE), 'utf-8'))
assert.ok(gz.length < 64 * 1024, 'gzip 压缩比异常高，正是需要上限的原因')
assert.throws(
  () => crypto.decompressMsg('cg_' + gz.toString('base64')),
  /larger than|ERR_BUFFER_TOO_LARGE/
)
ok('文本帧：' + gz.length + ' 字节的帧能放出 34MiB → 抛错而不是先分配')

assert.throws(() => crypto.decompressGzipBytes(gz), /larger than|ERR_BUFFER_TOO_LARGE/)
ok('二进制帧：同样受 maxOutputLength 约束')

const small = 'x'.repeat(4000)
assert.ok(crypto.compressMsg(small).startsWith('cg_'))
assert.equal(crypto.decompressMsg(crypto.compressMsg(small)), small)
assert.equal(crypto.compressMsg('short'), 'short')
ok('未超限的压缩 / 解压往返正常，短消息不加前缀')

const oneMb = 'y'.repeat(1024 * 1024)
assert.equal(crypto.decompressMsg(crypto.compressMsg(oneMb)), oneMb)
ok('1MiB 的真实规模载荷不受上限误伤')

assert.equal(crypto.isGzipBytes(gz), true)
assert.equal(crypto.isGzipBytes(Buffer.from('plain')), false)
ok('gzip 魔数识别正确')

section('O-7 加解密与死代码清理')

assert.equal(crypto.generateAESKey, undefined)
ok('零引用的 generateAESKey 已删除')

const aesKey = crypto.deriveAESKey('123456')
assert.equal(aesKey, 'ZTEwYWRjMzk0OWJhNTlhYg==')
ok('deriveAESKey 与 Go 端口径一致（md5 hex 前 16 字节 ascii → base64）')

const cipherText = crypto.aesEncrypt('hello', aesKey)
assert.equal(crypto.aesDecrypt(cipherText, aesKey), 'hello')
assert.equal(crypto.aesEncrypt('hello', aesKey), cipherText)
ok('AES-128-ECB 往返正确且无 IV（同明文同密文，线格式不变）')

assert.equal(crypto.md5OfListData({ a: 1 }), 'bb6cb5c68df4652941caf652a366f2d8')
ok('md5OfListData 稳定')

console.log('\n全部通过（' + passed + ' 项）')
