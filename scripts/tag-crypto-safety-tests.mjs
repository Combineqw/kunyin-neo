#!/usr/bin/env node
/**
 * kunyin-neo 标签 / 加密安全回归测试。
 *
 * 运行： node --experimental-strip-types scripts/tag-crypto-safety-tests.mjs
 *
 * 覆盖审计缺陷 C-1（凭证格式）、C-2（读失败不写）、C-3（奇数 UTF-16）、
 * C-4（ID3 标签长度上限）、C-5（解密结果魔数校验）、C-6（PICTURE 块越界）、
 * C-7（伪 PNG 尺寸）、C-8（替换失败可回滚）、C-11/C-12（有意保留的上游行为）、
 * C-13（inflate 输出上限）、C-14（v2.4 synchsafe 帧长）。
 */
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createHash, createDecipheriv } from 'node:crypto'
import { deflateSync } from 'node:zlib'
import { register } from 'node:module'

const HERE = dirname(fileURLToPath(import.meta.url))
const SRC = join(HERE, '..', 'src', 'main')
const TMP = mkdtempSync(join(tmpdir(), 'ky-tag-crypto-'))

// 源码用无扩展名相对导入（'./image'），Node ESM 不认，注册钩子补 .ts 后再动态 import。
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
function src(rel) {
  return readFileSync(join(SRC, rel), 'utf8')
}

let passed = 0
function ok(name) {
  passed++
  console.log('  ok ' + passed + ' - ' + name)
}
function section(title) {
  console.log('\n' + title)
}

// —— ID3 构造小工具 ——
function toSynchsafe(value, out, offset) {
  out[offset] = (value >>> 21) & 0x7f
  out[offset + 1] = (value >>> 14) & 0x7f
  out[offset + 2] = (value >>> 7) & 0x7f
  out[offset + 3] = value & 0x7f
}
function id3Tag(version, frames) {
  const body = Buffer.concat(frames)
  const header = Buffer.alloc(10)
  header.write('ID3', 0, 'latin1')
  header[3] = version
  header[4] = 0
  header[5] = 0
  toSynchsafe(body.length, header, 6)
  return Buffer.concat([header, body])
}
function frameV23(id, body) {
  const header = Buffer.alloc(10)
  header.write(id, 0, 'latin1')
  header.writeUInt32BE(body.length, 4)
  return Buffer.concat([header, body])
}
function frameV24(id, body) {
  const header = Buffer.alloc(10)
  header.write(id, 0, 'latin1')
  toSynchsafe(body.length, header, 4)
  return Buffer.concat([header, body])
}
function writeTemp(name, buf) {
  const p = join(TMP, name)
  writeFileSync(p, buf)
  return p
}

try {
  const { readMp3 } = await load('tag/mp3.ts')

  // ————————————————————————————————————————————————
  section('1. C-3 奇数长度 UTF-16 帧不得让整份标签读成 null')
  // encoding=2（UTF-16BE）帧体 5 字节：0x00 0x41 0x00 0x42 0x00，末字节悬空
  const oddBe = writeTemp(
    'odd-be.mp3',
    id3Tag(3, [frameV23('TIT2', Buffer.from([2, 0x00, 0x41, 0x00, 0x42, 0x00]))])
  )
  const metaBe = await readMp3(oddBe)
  assert.notEqual(metaBe, null, '奇数 UTF-16BE 帧不应让 readMp3 返回 null')
  assert.equal(metaBe.title, 'AB', '悬空的半字节应被截掉，保留完整字符')
  ok('encoding=2 奇数字节 → 截断为偶数后解出 "AB"，未抛 ERR_INVALID_BUFFER_SIZE')

  // encoding=1（UTF-16 + FE FF BOM）帧体 4 字节：BOM + 0x00 0x41 0x00，末字节悬空
  const oddBom = writeTemp(
    'odd-bom.mp3',
    id3Tag(3, [frameV23('TIT2', Buffer.from([1, 0xfe, 0xff, 0x00, 0x41, 0x00]))])
  )
  const metaBom = await readMp3(oddBom)
  assert.notEqual(metaBom, null)
  assert.equal(metaBom.title, 'A', 'FE FF 分支同样要截断为偶数')
  ok('FE FF BOM 奇数字节 → 截断后解出 "A"')

  // ————————————————————————————————————————————————
  section('2. C-4 伪造 ID3 头声明的 256MiB 标签长度必须被拒绝')
  const declared = 0x0fffffff
  const tiny = writeTemp('tiny.mp3', Buffer.from('ID3\x04\x00\x00\x7f\x7f\x7f\x7f', 'latin1'))
  const heapBefore = process.memoryUsage().heapUsed
  const started = process.hrtime.bigint()
  const tinyMeta = await readMp3(tiny)
  const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6
  const heapDelta = process.memoryUsage().heapUsed - heapBefore
  assert.equal(declared, 268435455, 'synchsafe 0x7f7f7f7f 应解出 256MiB-1')
  assert.equal(tinyMeta, null, '声明长度超出文件时应返回 null（旧实现返回 {}，会触发清空原标签）')
  // 依据：分配 256MiB 需要真实时间与堆；这里以「耗时 < 500ms 且堆增长 < 8MiB」为界。
  assert.ok(elapsedMs < 500, '耗时 ' + elapsedMs.toFixed(1) + 'ms 超过 500ms，疑似发生了大分配')
  assert.ok(heapDelta < 8 * 1024 * 1024, '堆增长 ' + heapDelta + ' 字节超过 8MiB')
  ok('10 字节文件 → readMp3 返回 null，耗时 ' + elapsedMs.toFixed(1) + 'ms / 堆增长 ' + heapDelta + 'B')

  // ————————————————————————————————————————————————
  section('3. C-14 ID3v2.4 帧长按 synchsafe 解析（>127 字节帧不得错位）')
  const longTitle = 'A'.repeat(100) // 帧体 = 1 + 2 + 200 = 203 字节，> 127
  const bigBody = Buffer.concat([Buffer.from([1, 0xff, 0xfe]), Buffer.from(longTitle, 'utf16le')])
  assert.equal(bigBody.length, 203)
  assert.ok(bigBody.length > 127)
  const v24 = writeTemp(
    'v24.mp3',
    id3Tag(4, [
      frameV24('TIT2', bigBody),
      frameV24('TPE1', Buffer.concat([Buffer.from([1, 0xff, 0xfe]), Buffer.from('Artist', 'utf16le')]))
    ])
  )
  const meta24 = await readMp3(v24)
  assert.notEqual(meta24, null)
  assert.equal(meta24.title, longTitle, '第一帧（203 字节）应完整解出')
  assert.equal(meta24.artist, 'Artist', '第一帧之后的帧不得因错位而丢失')
  ok('v2.4 双帧（首帧 203 字节）→ 标题与艺术家都解析出来')

  // v2.3 同一份数据仍按普通 32 位大端解析（行为不变）
  const v23 = writeTemp('v23.mp3', id3Tag(3, [frameV23('TIT2', bigBody), frameV23('TPE1', Buffer.concat([Buffer.from([1, 0xff, 0xfe]), Buffer.from('Artist', 'utf16le')]))]))
  const meta23 = await readMp3(v23)
  assert.equal(meta23.title, longTitle)
  assert.equal(meta23.artist, 'Artist')
  ok('v2.3 同一组帧仍按 readUInt32BE 解析，未回归')

  // ————————————————————————————————————————————————
  section('4. C-2 读标签失败时不得用空对象覆盖原标签（源码不变量）')
  const indexSrc = src('tag/index.ts')
  assert.ok(!/\?\?\s*\{\}/.test(indexSrc), 'index.ts 中不应再出现 readAudioTags(...) ?? {} 的兜底')
  assert.ok(/existing\s*==\s*null/.test(indexSrc), 'index.ts 必须显式区分「读失败」与「空标签」')
  assert.ok(/console\.warn/.test(indexSrc), '跳过写入时应留下 warn 日志')
  const nullGuard = indexSrc.slice(indexSrc.indexOf('existing == null'))
  assert.ok(/return/.test(nullGuard.slice(0, 400)), 'null 分支必须在写入前 return')
  ok('index.ts：无 ?? {} 兜底，有 existing == null 分支 + warn + 提前 return')

  // ————————————————————————————————————————————————
  section('5. C-5 解密结果魔数校验（真实 ekey 走完整 decryptFile）')
  const { createMflacDecryptor, decryptFile } = await load('crypto/mflac.ts')
  const DELTA = 0x9e3779b9
  const EKEY_SIMPLE_KEY = [105, 86, 70, 56, 43, 32, 21, 11]
  function b2i(p, o) {
    return ((p[o] << 24) | (p[o + 1] << 16) | (p[o + 2] << 8) | p[o + 3]) >>> 0
  }
  function i2b(v, p, o) {
    p[o] = (v >>> 24) & 0xff
    p[o + 1] = (v >>> 16) & 0xff
    p[o + 2] = (v >>> 8) & 0xff
    p[o + 3] = v & 0xff
  }
  // 与 qqDes 无关，这里只是 mflac 的 TEA 加密方向，用于自造一份合法 ekey。
  function teaEncryptBlock(block, off, k) {
    let y = b2i(block, off)
    let z = b2i(block, off + 4)
    let sum = 0
    for (let r = 0; r < 16; r++) {
      sum = (sum + DELTA) >>> 0
      y = (y + ((((z << 4) + k[0]) ^ (z + sum) ^ ((z >>> 5) + k[1])) >>> 0)) >>> 0
      z = (z + ((((y << 4) + k[2]) ^ (y + sum) ^ ((y >>> 5) + k[3])) >>> 0)) >>> 0
    }
    i2b(y, block, off)
    i2b(z, block, off + 4)
  }
  function teaEncrypt(payload, key16) {
    const k = [b2i(key16, 0), b2i(key16, 4), b2i(key16, 8), b2i(key16, 12)]
    const total = 3 + payload.length + 7
    const pad = (8 - (total % 8)) % 8
    const hdr = 3 + pad
    const len = hdr + payload.length + 7
    const buf = Buffer.alloc(len)
    buf[0] = pad // 解密端读 dec[0] & 7 作为填充长度
    payload.copy(buf, hdr)
    const iv1 = Buffer.alloc(8)
    const iv2 = Buffer.alloc(8)
    for (let i = 0; i < len; i += 8) {
      const plain = Buffer.from(buf.subarray(i, i + 8))
      const w = Buffer.alloc(8)
      for (let j = 0; j < 8; j++) w[j] = plain[j] ^ iv1[j]
      teaEncryptBlock(w, 0, k)
      const c = Buffer.alloc(8)
      for (let j = 0; j < 8; j++) c[j] = w[j] ^ iv2[j]
      buf.set(c, i)
      iv2.set(w)
      iv1.set(c)
    }
    return buf
  }
  function makeV1Ekey(keyBytes) {
    const prefix = Buffer.from([1, 2, 3, 4, 5, 6, 7, 8])
    const teaKey = Buffer.alloc(16)
    for (let i = 0; i < 8; i++) {
      teaKey[i * 2] = EKEY_SIMPLE_KEY[i]
      teaKey[i * 2 + 1] = prefix[i]
    }
    return Buffer.concat([prefix, teaEncrypt(keyBytes, teaKey)]).toString('base64')
  }
  const ekey = makeV1Ekey(Buffer.from('ky-test-mflac-key-0123456789abcdef', 'latin1'))
  const decryptor = createMflacDecryptor(ekey)
  assert.notEqual(decryptor, null, '自造的 V1 ekey 应能构造解密器（否则本组断言失去意义）')
  const keystream = decryptor.decrypt(Buffer.alloc(64), 0)
  function seal(plain) {
    const out = Buffer.alloc(plain.length)
    for (let i = 0; i < plain.length; i++) out[i] = plain[i] ^ keystream[i]
    return out
  }

  // 5a：解密出来不是音频容器 → 抛错且原文件一个字节都不变
  const garbage = Buffer.from('this is definitely not audio!!!!', 'latin1')
  const sealedGarbage = seal(garbage)
  const badPath = writeTemp('bad.mflac', sealedGarbage)
  await assert.rejects(() => decryptFile(badPath, ekey), /不是可识别的音频容器/)
  assert.deepEqual(readFileSync(badPath), sealedGarbage, '解密失败后原文件必须保持不变')
  assert.equal(existsSync(badPath + '.dec.tmp'), false, '失败后不得残留 .dec.tmp')
  ok('错误 ekey 解出垃圾 → 抛中文错误、原文件逐字节未变、无临时文件残留')

  // 5b：解密出 fLaC 头 → 正常替换
  const flacPlain = Buffer.concat([Buffer.from('fLaC', 'latin1'), Buffer.alloc(60, 0x11)])
  const sealedFlac = seal(flacPlain)
  const goodPath = writeTemp('good.mflac', sealedFlac)
  await decryptFile(goodPath, ekey)
  assert.deepEqual(readFileSync(goodPath), flacPlain, '解密结果应原子替换原文件')
  assert.equal(existsSync(goodPath + '.dec.tmp'), false)
  ok('合法 fLaC 结果 → 原文件被替换为明文，无临时文件残留')

  // 5c：MPEG 同步字（FF FB）同样视为合法音频
  const mp3Plain = Buffer.concat([Buffer.from([0xff, 0xfb, 0x90, 0x00]), Buffer.alloc(60, 0x22)])
  const mp3Path = writeTemp('good-mp3.mflac', seal(mp3Plain))
  await decryptFile(mp3Path, ekey)
  assert.deepEqual(readFileSync(mp3Path), mp3Plain)
  ok('MP3 同步字 FF FB 被识别为合法音频容器')

  // ————————————————————————————————————————————————
  section('6. C-13 inflate 输出上限（deflate 炸弹）')
  const lyricSrc = src('crypto/lyric.ts')
  const inflateCalls = lyricSrc.match(/inflateSync\s*\(/g) || []
  assert.equal(inflateCalls.length, 1, 'inflateSync 只应出现在 readInflated 内部，实际 ' + inflateCalls.length + ' 处')
  assert.ok(/maxOutputLength/.test(lyricSrc), '必须传 maxOutputLength 限制输出')
  const readInflatedUses = lyricSrc.match(/readInflated\s*\(/g) || []
  assert.equal(readInflatedUses.length, 4, 'readInflated 应为 1 处定义 + 3 处调用，实际 ' + readInflatedUses.length)
  ok('lyric.ts：inflateSync 仅 1 处且带 maxOutputLength，三处解密共用 readInflated')

  const { decryptKrc } = await load('crypto/lyric.ts')
  const KRC_KEY = Buffer.from([64, 71, 97, 119, 94, 50, 116, 71, 81, 54, 49, 45, 206, 210, 110, 105])
  const bomb = deflateSync(Buffer.alloc(20 * 1024 * 1024, 0x41)) // 解压后 20MiB > 16MiB 上限
  const bombBody = Buffer.alloc(bomb.length)
  for (let i = 0; i < bomb.length; i++) bombBody[i] = bomb[i] ^ KRC_KEY[i % 16]
  const bombData = Buffer.concat([Buffer.from([1, 2, 3, 4]), bombBody])
  assert.ok(bomb.length < 64 * 1024, '炸弹本体应很小，实际 ' + bomb.length + 'B')
  assert.equal(decryptKrc(bombData), '', '超限应作为「解不出」返回空串，而不是抛错或返回 20MiB')
  ok('20MiB 解压炸弹（密文仅 ' + bomb.length + 'B）→ decryptKrc 返回空串，未 OOM')

  // ————————————————————————————————————————————————
  section('7. C-1 凭证文件格式与写入保护（源码不变量）')
  const credSrc = src('auth/credentials.ts')
  assert.ok(credSrc.includes("Buffer.from('KYCR'"), '需要固定 magic 区分加密/明文')
  assert.ok(/loadFailed/.test(credSrc), '需要模块级 loadFailed 标记读失败')
  assert.ok(/读取凭证文件失败/.test(credSrc), '读失败后保存应拒绝并给出中文错误')
  assert.ok(/mode:\s*0o600/.test(credSrc), '明文分支必须以 0600 写入')
  const clearBlock = credSrc.slice(credSrc.indexOf('clearCredential'))
  assert.ok(/loadFailed\s*=\s*false/.test(clearBlock.slice(0, 800)), '用户主动清除必须重置 loadFailed 以便落盘')
  ok('credentials.ts：KYCR magic + loadFailed 拒绝覆盖 + 明文 0600 + clear 重置标记')

  // ————————————————————————————————————————————————
  section('8. C-8 替换失败必须可回滚（源码不变量）')
  for (const name of ['tag/flac.ts', 'tag/ogg.ts', 'tag/mp3.ts']) {
    const s = src(name)
    assert.ok(/function replaceWithBackup/.test(s), name + ' 缺少 replaceWithBackup')
    assert.ok(!/await unlink\(filePath\)/.test(s), name + ' 仍在用「先删原文件再 rename」')
    assert.ok(/existsSync\(filePath\)/.test(s), name + ' 异常路径必须先确认正式文件存在才删临时文件')
  }
  ok('flac.ts / ogg.ts / mp3.ts：均改用 replaceWithBackup，且异常路径保留唯一副本')

  // ————————————————————————————————————————————————
  section('8b. 标签读写守卫（T-1/T-3/T-4/T-5/T-6/T-7/T-9/T-10 回归）')
  const { parseVorbisComment, buildVorbisComment, buildPictureBlock, parsePictureBlock } = await load(
    'tag/flacBlock.ts'
  )

  // 越界时 Buffer.toString 不报错、只钳到末尾，残缺评论会被当成正常值写回
  const truncatedComment = Buffer.alloc(12)
  truncatedComment.writeUInt32LE(0, 0) // vendor 长度 0
  truncatedComment.writeUInt32LE(1, 4) // 声明 1 条评论
  truncatedComment.writeUInt32LE(100, 8) // 但这条评论的长度字段本身已越界
  assert.throws(() => parseVorbisComment(truncatedComment), /Vorbis Comment/, '评论长度越界必须抛错')
  ok('flacBlock.parseVorbisComment：长度字段越界 → 抛错，不再返回截断串')

  // v2.3 扩展头的长度字段不含自身，故前缀共 4 + 6 = 10 字节
  const extHeader = Buffer.alloc(10)
  extHeader.writeUInt32BE(6, 0)
  const extFrames = Buffer.concat([
    extHeader,
    frameV23('TIT2', Buffer.from([0, ...Buffer.from('Keep Me', 'latin1')]))
  ])
  const extTag = Buffer.alloc(10)
  extTag.write('ID3', 0, 'latin1')
  extTag[3] = 3
  extTag[5] = 0x40
  toSynchsafe(extFrames.length, extTag, 6)
  const extMeta = await readMp3(writeTemp('ext-header.mp3', Buffer.concat([extTag, extFrames])))
  assert.notEqual(extMeta, null, '带扩展头的 v2.3 标签不能被当成「空标签」')
  assert.equal(extMeta.title, 'Keep Me', '必须跳过扩展头再解析帧')
  ok('readMp3：v2.3 扩展头（flags=0x40）→ 正确读出 TIT2，不再返回 {}')

  function frameV22(id, body) {
    const head = Buffer.alloc(6)
    head.write(id, 0, 'latin1')
    head[3] = (body.length >>> 16) & 0xff
    head[4] = (body.length >>> 8) & 0xff
    head[5] = body.length & 0xff
    return Buffer.concat([head, body])
  }
  const v22Meta = await readMp3(
    writeTemp('v22.mp3', id3Tag(2, [frameV22('TT2', Buffer.from([0, ...Buffer.from('Old Title', 'latin1')]))]))
  )
  assert.notEqual(v22Meta, null, 'v2.2 标签不能返回 {}')
  assert.equal(v22Meta.title, 'Old Title')
  ok('readMp3：ID3v2.2（3 字节帧 ID）→ 正确读出 TT2，不再返回 {}')

  const { writeMp3 } = await load('tag/mp3.ts')
  const hugeFile = writeTemp(
    'huge-declared.mp3',
    Buffer.concat([Buffer.from('ID3\x03\x00\x00\x7f\x7f\x7f\x7f', 'latin1'), Buffer.alloc(200, 0xaa)])
  )
  const hugeBefore = readFileSync(hugeFile)
  await assert.rejects(() => writeMp3(hugeFile, { title: 'X' }), /超出文件大小/, '声明长度超文件必须抛错')
  assert.ok(readFileSync(hugeFile).equals(hugeBefore), '抛错后原文件必须原样保留')
  assert.ok(!existsSync(hugeFile + '.tmp'), '异常路径不能留下临时文件')
  ok('writeMp3：头声明 268435455 字节 > 文件 210 字节 → 抛错，原文件原样保留')

  const { readFlacMeta, writeFlac } = await load('tag/flac.ts')
  function flacBlock(type, payload, last) {
    const head = Buffer.alloc(4)
    head[0] = (last ? 0x80 : 0) | type
    head.writeUIntBE(payload.length, 1, 3)
    return Buffer.concat([head, payload])
  }
  // 读侧每遇到一个 VC 块 / 一个 type=3 PICTURE 都整份覆盖，故多块文件里只有最后一块生效
  const artistPhoto = Buffer.from([0xff, 0xd8, 0xaa, 0xaa, 0xff, 0xd9])
  const newCover = Buffer.from([0xff, 0xd8, 0xcc, 0xcc, 0xcc, 0xff, 0xd9])
  const multiFlac = writeTemp(
    'multi.flac',
    Buffer.concat([
      Buffer.from('fLaC', 'latin1'),
      flacBlock(0, Buffer.alloc(34), false),
      flacBlock(4, buildVorbisComment('vendor', ['TITLE=First VC']), false),
      flacBlock(
        6,
        buildPictureBlock({
          pictureType: 8,
          mimeType: 'image/jpeg',
          description: '',
          width: 1,
          height: 1,
          bitsPerPixel: 24,
          colors: 0,
          pictureData: artistPhoto
        }),
        false
      ),
      flacBlock(4, buildVorbisComment('vendor', ['TITLE=Second VC']), true),
      Buffer.alloc(64, 0x11)
    ])
  )
  await writeFlac(multiFlac, { title: 'New Title', pictureData: newCover })
  const multiBytes = readFileSync(multiFlac)
  const multiMeta = await readFlacMeta(multiFlac)
  assert.equal(multiMeta.title, 'New Title', '读侧最后一个 VC 块必须已是新值')
  assert.deepEqual(multiMeta.pictureData, newCover, '封面必须换成新图')
  assert.ok(multiBytes.includes(artistPhoto), '艺人照（type=8）不得被顶掉')
  function walkFlacBlocks(bytes) {
    const out = []
    let offset = 4
    for (;;) {
      const type = bytes[offset] & 0x7f
      const length = (bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3]
      out.push({ type, payload: bytes.subarray(offset + 4, offset + 4 + length) })
      const last = (bytes[offset] & 0x80) !== 0
      offset += 4 + length
      if (last) break
    }
    return out
  }
  const multiBlocks = walkFlacBlocks(multiBytes)
  assert.equal(multiBlocks.filter((b) => b.type === 4).length, 1, '多 VC 块必须收敛为一块')
  const covers = multiBlocks.filter((b) => b.type === 6 && parsePictureBlock(b.payload)?.pictureType === 3)
  assert.equal(covers.length, 1, '不得出现两个 type=3 封面')
  ok('writeFlac：多 VC / 多 PICTURE → 读回即新值，艺人照保留，VC 与 type=3 封面各只剩一块')

  // fillAudioTags 只补 artist 时 meta 里没有 pictureData：写侧必须原样留住旧封面。
  // 旧实现把 pictureIndex 停在 -1，kept 循环把所有 type=3 块都判成「不是要保留的那块」而丢弃。
  const fillFlac = writeTemp(
    'fill-cover.flac',
    Buffer.concat([
      Buffer.from('fLaC', 'latin1'),
      flacBlock(0, Buffer.alloc(34), false),
      flacBlock(4, buildVorbisComment('vendor', ['TITLE=Old']), false),
      flacBlock(
        6,
        buildPictureBlock({
          pictureType: 3,
          mimeType: 'image/jpeg',
          description: '',
          width: 1,
          height: 1,
          bitsPerPixel: 24,
          colors: 0,
          pictureData: artistPhoto
        }),
        true
      ),
      Buffer.alloc(64, 0x11)
    ])
  )
  await writeFlac(fillFlac, { artist: 'New Artist' })
  const fillMeta = await readFlacMeta(fillFlac)
  assert.equal(fillMeta.artist, 'New Artist', '新字段必须写进去')
  assert.deepEqual(fillMeta.pictureData, artistPhoto, '没有新封面时必须原样留住旧封面')
  ok('writeFlac：不带 pictureData 只补其它字段 → 旧封面保留，不被顺手删掉')

  const guardFlac = writeTemp(
    'guard.flac',
    Buffer.concat([Buffer.from('fLaC', 'latin1'), flacBlock(0, Buffer.alloc(34), true), Buffer.alloc(64, 0x11)])
  )
  const guardBefore = readFileSync(guardFlac)
  const bigJpeg = Buffer.alloc(17 * 1024 * 1024)
  bigJpeg[0] = 0xff
  bigJpeg[1] = 0xd8
  await assert.rejects(
    () => writeFlac(guardFlac, { title: 'Keep', pictureData: bigJpeg }),
    /16MiB/,
    '超过 16MiB 的 PICTURE 必须抛错'
  )
  assert.ok(readFileSync(guardFlac).equals(guardBefore), '抛错后 FLAC 必须原样保留')
  assert.ok(!existsSync(guardFlac + '.lxmtemp'), '异常路径不能留下临时文件')
  ok('writeFlac：17MiB PICTURE → 抛错，FLAC 未被改写（块长只有 24 位）')

  // ogg.ts 用 TS 参数属性，--experimental-strip-types 下 import 即抛错，只能做源码不变量
  const oggSrc = src('tag/ogg.ts')
  assert.ok(/MAX_COMMENT_PACKET_SIZE = 32 \* 1024 \* 1024/.test(oggSrc), '评论包必须有总长上限')
  assert.ok(/total > MAX_COMMENT_PACKET_SIZE/.test(oggSrc), '拼包过程中必须逐页检查上限')
  assert.ok(/headerType: continued \? 0x01 : 0x00/.test(oggSrc), '续包标志必须按上一页末段 lacing 推导')
  assert.ok(
    /serialNumber === page0\.serialNumber/.test(oggSrc),
    '序号平移只能作用于同一条逻辑流，链式 ogg 的后续流从 0 重新计数'
  )
  ok('ogg.ts：评论包上限 32MiB、续包标志按包边界、序号平移仅限本流')

  // ————————————————————————————————————————————————
  section('9. C-6 / C-7 越界数据不得中断整份标签写入')
  // 完整 32 字节前缀：pictureType/mimeLen/descLen/width/height/bitsPerPixel/colors/dataLen
  const picOk = Buffer.alloc(32)
  picOk.writeUInt32BE(3, 0)
  picOk.writeUInt32BE(0, 4)
  picOk.writeUInt32BE(0, 8)
  picOk.writeUInt32BE(0, 12)
  picOk.writeUInt32BE(0, 16)
  picOk.writeUInt32BE(0, 20)
  picOk.writeUInt32BE(0, 24)
  picOk.writeUInt32BE(9999, 28) // dataLen 远超剩余 0 字节
  assert.equal(parsePictureBlock(picOk), null, 'dataLen 越界应返回 null 而不是静默截断')
  ok('flacBlock.parsePictureBlock：dataLen 越界 → null')

  // 前缀本身就被截断：readUInt32BE 越界会抛 RangeError，必须返回 null 而不是抛错
  const picShort = Buffer.alloc(20)
  assert.equal(parsePictureBlock(picShort), null, '前缀不足 32 字节应返回 null，不得抛 RangeError')
  ok('flacBlock.parsePictureBlock：前缀被截断 → null，未抛 RangeError')

  const { parseImage } = await load('tag/image.ts')
  const fakePng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00])
  let shortPng = null
  assert.doesNotThrow(() => {
    shortPng = parseImage(fakePng)
  }, '9 字节伪 PNG 不得抛 RangeError 打断标签写入')
  // isPng 现在要求 >= 24 字节，故该样本落入「未知格式」兜底分支（占位 500x500）
  assert.equal(shortPng.mimeType, 'image/jpeg')
  assert.equal(shortPng.width, 500)
  assert.equal(shortPng.height, 500)
  assert.equal(shortPng.data, fakePng)
  ok('image.parseImage：9 字节伪 PNG 不再抛 RangeError（降级到未知格式兜底，不中断写入）')

  // 24 字节合法签名 PNG：宽高必须从 16/20 偏移读出
  const realPng = Buffer.alloc(24)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(realPng, 0)
  realPng.writeUInt32BE(321, 16)
  realPng.writeUInt32BE(123, 20)
  const realParsed = parseImage(realPng)
  assert.equal(realParsed.mimeType, 'image/png')
  assert.equal(realParsed.width, 321)
  assert.equal(realParsed.height, 123)
  ok('image.parseImage：24 字节合法 PNG 仍从 16/20 偏移读出宽高（未回归）')

  // ————————————————————————————————————————————————
  section('10. C-11 / C-12 有意保留的上游行为（回归锁）')
  const desSrc = src('crypto/qqDes.ts')
  const rows = (desSrc.match(/\[[0-9,\s]+\]/g) || [])
    .map((s) => JSON.parse(s.replace(/\s+/g, '')))
    .filter((a) => a.length === 64)
  assert.equal(rows.length, 8, '应解析出 8 个 S-box，实际 ' + rows.length)
  assert.equal(rows[1][23], 15, 'S2[23] 上游值为 15（标准 DES 为 14），不得擅自改动')
  assert.equal(rows[3][53], 10, 'S4[53] 上游值为 10（标准 DES 为 1），不得擅自改动')
  function counts(row) {
    const c = {}
    for (const v of row) c[v] = (c[v] || 0) + 1
    return c
  }
  const c2 = counts(rows[1])
  const c4 = counts(rows[3])
  assert.equal(c2[14], 3)
  assert.equal(c2[15], 5)
  assert.equal(c4[1], 3)
  assert.equal(c4[10], 5)
  ok('qqDes.ts：S2[23]=15 / S4[53]=10 保持上游值，第 2/4 行存在已知的置换失衡')

  const { qqQrcDecrypt } = await load('crypto/qqDes.ts')
  const DES_KEY = Buffer.from('!@#)(*$%123ZXC!@!@#)(NHL', 'latin1')
  assert.equal(DES_KEY.length, 24)
  const sample = Buffer.from('0123456789abcdef01234567', 'latin1')
  const standard = (() => {
    const d = createDecipheriv('des-ede3', DES_KEY, null)
    d.setAutoPadding(false)
    return Buffer.concat([d.update(sample), d.final()])
  })()
  const ours = qqQrcDecrypt(sample)
  assert.equal(ours.length, sample.length)
  assert.ok(!ours.equals(standard), '本实现与标准 des-ede3 输出本就不同——正因如此不能只改两处 S-box')
  ok('qqQrcDecrypt 输出 != 标准 des-ede3 输出，佐证「改 S-box 无法验证对错」')

  const signSrc = src('providers/qq/sign.ts')
  assert.ok(/const PART_1_INDEXES = \[23, 14, 6, 36, 16, 40, 7, 19\]/.test(signSrc), 'PART_1_INDEXES 必须保持上游取值')
  const { zzcSign } = await load('providers/qq/sign.ts')
  const hash = createHash('sha1').update('hello').digest('hex')
  const expectedPart1 = [23, 14, 6, 36, 16, 40, 7, 19].map((i) => hash[i]).join('')
  assert.equal(expectedPart1.length, 7, '索引 40 越界导致 part1 只有 7 个字符')
  assert.ok(zzcSign('hello').startsWith('zzc' + expectedPart1), '签名前缀必须与上游一致')
  ok('sign.ts：PART_1_INDEXES 保留越界索引 40，part1 仍为 7 字符')

  console.log('\n全部通过：' + passed + ' 组断言')
} finally {
  rmSync(TMP, { recursive: true, force: true })
}
