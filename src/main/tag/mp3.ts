/**
 * MP3 ID3v2.3 标签读写（1:1 移植自 Android utils/tag/mp3/Mp3Processor.kt）。
 *
 * 读：解析头部 ID3v2 帧（v2.2/2.3/2.4，含扩展头与 unsync；TIT2/TPE1/TALB/TRCK/USLT/APIC）。
 * 写：重建整份 ID3v2.3 标签写到临时文件，跳过原文件既有 ID3 标签后复制音频数据，
 *     再原子替换。仅写 UTF-16LE(BOM) 文本帧，与 Android 输出一致。
 */
import { createReadStream, createWriteStream, existsSync } from 'node:fs'
import { open, rename, unlink } from 'node:fs/promises'
import { pipeline } from 'node:stream/promises'
import type { MusicMeta } from './meta'
import { parseImageFile } from './image'

// —— 读 ——

/**
 * ID3v2 标签硬上限。
 *
 * synchsafe 整数最大 0x0FFFFFFF ≈ 256MiB，而标签长度直接来自文件头 —— 一个 10 字节的
 * 文件就能要求分配 256MiB。标签本身只装文本帧与封面，实测音乐文件极少超过几 MB；
 * 32MiB 足够容纳大尺寸内嵌封面，同时把恶意/畸形头的分配量压到可接受范围。
 */
const MAX_ID3_TAG_SIZE = 32 * 1024 * 1024

export async function readMp3(filePath: string): Promise<MusicMeta | null> {
  const fh = await open(filePath, 'r')
  try {
    const header = Buffer.alloc(10)
    const read = (await fh.read(header, 0, 10, 0)).bytesRead
    // 没有 ID3 头不等于「读不到标签」：文件里本来就没有标签，返回空对象才能让
    // 调用方（editAudioTags / fillAudioTags）给裸 mp3 前置一份新标签；
    // 真正的「读不到」由截断头、tagSize 越界与 parseFrames 的 null 分支负责。
    if (read < 3 || header[0] !== 0x49 || header[1] !== 0x44 || header[2] !== 0x33) return {}
    if (read < 10) return null
    const tagSize = synchsafeToInt(header, 6)
    // 标签长度既不能越过文件尾（减去 10 字节头本身），也不能超过硬上限；
    // 越界即视为读不到标签，返回 null 让调用方放弃写入而不是清空原标签。
    const { size: fileSize } = await fh.stat()
    if (tagSize > Math.min(fileSize - 10, MAX_ID3_TAG_SIZE)) return null
    const tagData = Buffer.alloc(tagSize)
    let total = 0
    while (total < tagSize) {
      const { bytesRead } = await fh.read(tagData, total, tagSize - total, 10 + total)
      if (bytesRead <= 0) break
      total += bytesRead
    }
    // header[5] 的 0x80(unsync)/0x40(扩展头) 必须一起传下去：漏掉任何一个，
    // 帧边界都会整体错位，读出来的是乱码或空标签。
    return parseFrames(tagData.subarray(0, total), header[3], header[5])
  } catch {
    return null
  } finally {
    await fh.close()
  }
}

/** ID3v2.2 的三字符帧 ID → 后续版本的四字符 ID */
const V22_FRAME_IDS: Record<string, string> = {
  TT2: 'TIT2',
  TP1: 'TPE1',
  TAL: 'TALB',
  TRK: 'TRCK',
  ULT: 'USLT',
  PIC: 'APIC'
}

/**
 * @param version ID3v2 主版本号（标签头 header[3]）：2 = v2.2，3 = v2.3，4 = v2.4。
 * @param flags 标签头 header[5]：0x80 = 整段做过 unsync 填充，0x40 = 带扩展头。
 *
 * 结构解释不了时返回 null 而不是空对象：调用方把 null 当成「读不到标签」并放弃写入，
 * 而空对象会被当成「标签本来就是空的」，接着把原文件里的帧全部覆盖掉。
 */
function parseFrames(data: Buffer, version: number, flags: number): MusicMeta | null {
  if (version !== 2 && version !== 3 && version !== 4) return null
  // unsync 把原始数据里每个 0xFF 后面插了一个 0x00，不先还原的话帧长对不上实际字节数
  if ((flags & 0x80) !== 0) data = removeUnsync(data)
  let offset = 0
  if ((flags & 0x40) !== 0) {
    if (data.length < 4) return null
    // v2.3 的扩展头长度不含自身 4 字节，v2.4 是 synchsafe 且含自身
    const extSize = version === 4 ? synchsafeToInt(data, 0) : data.readUInt32BE(0)
    offset = version === 4 ? extSize : extSize + 4
    if (offset < 4 || offset > data.length) return null
  }
  const idLength = version === 2 ? 3 : 4
  const headerLength = version === 2 ? 6 : 10
  const meta: MusicMeta = {}
  let frames = 0
  while (offset + headerLength <= data.length) {
    const rawId = data.toString('latin1', offset, offset + idLength)
    if (rawId.charCodeAt(0) === 0) break
    // 首帧 ID 就不像帧 ID：整段标签结构不对，不能当成「没有标签」
    if (!/^[A-Z0-9]+$/.test(rawId)) {
      if (frames === 0) return null
      break
    }
    // v2.4 的帧长度是 synchsafe 编码（每字节只用低 7 位），v2.3 是普通 32 位大端。
    // 用错编码时，只要帧长 >= 128（内嵌封面、长歌词必然如此），读出的值就大于真实值
    // → 其后所有帧全部错位 → 等于只解析出第一帧，歌手/专辑/封面静默丢失。
    const frameSize =
      version === 2
        ? (data[offset + 3] << 16) | (data[offset + 4] << 8) | data[offset + 5]
        : version === 4
          ? synchsafeToInt(data, offset + 4)
          : data.readUInt32BE(offset + 4)
    offset += headerLength
    if (frameSize <= 0 || offset + frameSize > data.length) break
    const frameData = data.subarray(offset, offset + frameSize)
    offset += frameSize
    frames++
    const frameId = version === 2 ? V22_FRAME_IDS[rawId] : rawId
    switch (frameId) {
      case 'TIT2':
        meta.title = decodeTextFrame(frameData) ?? undefined
        break
      case 'TPE1':
        meta.artist = decodeTextFrame(frameData) ?? undefined
        break
      case 'TALB':
        meta.album = decodeTextFrame(frameData) ?? undefined
        break
      case 'TRCK':
        meta.trackNumber = Number.parseInt(decodeTextFrame(frameData)?.split('/')[0]?.trim() ?? '')
        if (Number.isNaN(meta.trackNumber)) delete meta.trackNumber
        break
      case 'USLT':
        meta.lyrics = decodeUsltFrame(frameData) ?? undefined
        break
      case 'APIC':
        if (version === 2) decodeApicFrameV22(frameData, meta)
        else decodeApicFrame(frameData, meta)
        break
    }
  }
  return meta
}

/** 还原 unsync：原始数据里 0xFF 后面被插入的 0x00 不是数据本身 */
function removeUnsync(data: Buffer): Buffer {
  const out = Buffer.allocUnsafe(data.length)
  let write = 0
  for (let read = 0; read < data.length; read++) {
    out[write++] = data[read]
    if (data[read] === 0xff && data[read + 1] === 0x00) read++
  }
  return out.subarray(0, write)
}

function decodeTextFrame(data: Buffer): string | null {
  if (data.length === 0) return null
  return decodeString(data.subarray(1), data[0])
}

function decodeUsltFrame(data: Buffer): string | null {
  if (data.length < 5) return null
  const encoding = data[0]
  let offset = 4 // skip language (3 bytes)
  offset = skipNullTerminated(data, offset, encoding)
  if (offset >= data.length) return null
  return decodeString(data.subarray(offset), encoding)
}

function decodeApicFrame(data: Buffer, meta: MusicMeta): void {
  if (data.length < 4) return
  const encoding = data[0]
  let offset = 1
  const mimeEnd = data.indexOf(0, offset)
  if (mimeEnd < 0) return
  const mimeType = data.toString('latin1', offset, mimeEnd)
  offset = mimeEnd + 1
  if (offset >= data.length) return
  const pictureType = data[offset]
  offset++
  offset = skipNullTerminated(data, offset, encoding)
  if (offset >= data.length) return
  if (pictureType === 3 || meta.pictureData == null) {
    meta.pictureData = Buffer.from(data.subarray(offset))
    meta.pictureMimeType = mimeType
  }
}

/** v2.2 的 PIC 帧：编码(1) + 图片格式(3，如 "JPG") + 图片类型(1) + 描述 + 数据 */
function decodeApicFrameV22(data: Buffer, meta: MusicMeta): void {
  if (data.length < 6) return
  const encoding = data[0]
  const format = data.toString('latin1', 1, 4).toUpperCase()
  const pictureType = data[4]
  const offset = skipNullTerminated(data, 5, encoding)
  if (offset >= data.length) return
  if (pictureType === 3 || meta.pictureData == null) {
    meta.pictureData = Buffer.from(data.subarray(offset))
    meta.pictureMimeType = format === 'PNG' ? 'image/png' : 'image/jpeg'
  }
}

/** 编码 1(UTF-16)/2(UTF-16BE) 的 null 终止是双零字节，其余是单零字节。 */
function skipNullTerminated(data: Buffer, start: number, encoding: number): number {
  if (encoding === 1 || encoding === 2) {
    let i = start
    while (i + 1 < data.length) {
      if (data[i] === 0 && data[i + 1] === 0) return i + 2
      i += 2
    }
    return data.length
  }
  let i = start
  while (i < data.length) {
    if (data[i] === 0) return i + 1
    i++
  }
  return data.length
}

function decodeString(data: Buffer, encoding: number): string {
  let text: string
  switch (encoding) {
    case 0:
      text = data.toString('latin1')
      break
    case 1:
      text = decodeUtf16WithBom(data)
      break
    case 2: {
      // 畸形帧可能给出奇数字节，而 swap16 要求长度偶数（否则抛 ERR_INVALID_BUFFER_SIZE）。
      // 文件尾多出的 1 字节本身就是无效数据，截掉即可，不要抛错。
      const swapped = Buffer.from(data.subarray(0, data.length & ~1))
      swapped.swap16()
      text = swapped.toString('utf16le')
      break
    }
    case 3:
      text = data.toString('utf8')
      break
    default:
      text = data.toString('latin1')
  }
  // 等价 Kotlin trimEnd('\u0000')：去掉尾部 null
  let end = text.length
  while (end > 0 && text.charCodeAt(end - 1) === 0) end--
  return text.slice(0, end)
}

function decodeUtf16WithBom(data: Buffer): string {
  if (data.length < 2) return ''
  if (data[0] === 0xff && data[1] === 0xfe) return data.subarray(2).toString('utf16le')
  if (data[0] === 0xfe && data[1] === 0xff) {
    const body = data.subarray(2)
    // 同上：跳过 BOM 后按偶数字节截断，避免奇数字节让 swap16 抛错
    const swapped = Buffer.from(body.subarray(0, body.length & ~1))
    swapped.swap16()
    return swapped.toString('utf16le')
  }
  return data.toString('utf16le')
}

// —— 写 ——

export async function writeMp3(filePath: string, meta: MusicMeta): Promise<void> {
  const tempFile = `${filePath}.tmp`
  try {
    const frames = buildFrames(meta)

    // 先校验再建临时文件：校验失败时临时文件已经建好、句柄还开着，删不掉，只会留下 .tmp 残骸。
    // 跳过原文件已有的 ID3v2 标签后复制音频数据
    let skipSize = 0
    const fh = await open(filePath, 'r')
    try {
      const { size: fileSize } = await fh.stat()
      const hdr = Buffer.alloc(10)
      const { bytesRead } = await fh.read(hdr, 0, 10, 0)
      if (bytesRead === 10 && hdr[0] === 0x49 && hdr[1] === 0x44 && hdr[2] === 0x33) {
        skipSize = synchsafeToInt(hdr, 6) + 10
      }
      // 标签长度是文件头自己声明的，可以远超文件大小；createReadStream 越过 EOF 不报错、
      // 只读到 0 字节，于是临时文件里只剩新标签、音频全丢，随后还替换掉了原文件。
      if (skipSize > fileSize) {
        throw new Error(`MP3 标签长度 ${skipSize} 超出文件大小 ${fileSize}，已中止写入`)
      }
    } finally {
      await fh.close()
    }
    const out = createWriteStream(tempFile)
    const header = Buffer.alloc(10)
    header.write('ID3', 0, 'latin1')
    header[3] = 3
    header[4] = 0
    header[5] = 0
    toSynchsafe(frames.length, header, 6)
    out.write(header)
    out.write(frames)

    await pipeline(createReadStream(filePath, { start: Math.max(0, skipSize) }), out)

    await replaceWithBackup(filePath, tempFile)
  } catch (e) {
    // 正式文件已经不存在时，临时文件是唯一完整副本，绝不能删。
    if (existsSync(filePath)) await unlink(tempFile).catch(() => {})
    throw e
  }
}

/**
 * 用 tempFile 原子替换 target：原文件先改名成 backup → temp 改名成正式名 → 成功后删 backup。
 *
 * 不能沿用「先 unlink 再 rename」：rename 一旦失败（文件被占用 / 权限不足），原文件已经没了，
 * 外层 catch 再把 temp 删掉，音乐文件就彻底消失。任一步失败都把 backup 回滚回原名。
 * 与 flac.ts / ogg.ts 中的同名实现保持同一套逻辑（三个文件各自独立，不共用模块）。
 */
async function replaceWithBackup(target: string, tempFile: string): Promise<void> {
  const backup = `${target}.${process.pid}.${Date.now().toString(36)}.bak`
  let backedUp = false
  try {
    await rename(target, backup)
    backedUp = true
    await rename(tempFile, target)
  } catch (e) {
    if (backedUp) await rename(backup, target).catch(() => {})
    throw e
  }
  await unlink(backup).catch(() => {})
}

function buildFrames(meta: MusicMeta): Buffer {
  const chunks: Buffer[] = []
  if (meta.title) chunks.push(buildTextFrame('TIT2', meta.title))
  if (meta.artist) chunks.push(buildTextFrame('TPE1', meta.artist))
  if (meta.album) chunks.push(buildTextFrame('TALB', meta.album))
  if (meta.trackNumber != null) chunks.push(buildTextFrame('TRCK', String(meta.trackNumber)))
  if (meta.lyrics) chunks.push(buildUsltFrame(meta.lyrics))
  if (meta.picture) {
    try {
      const img = parseImageFile(meta.picture)
      chunks.push(buildApicFrameFromData(img.data, img.mimeType))
    } catch {
      /* 图片读取失败忽略，不影响其它帧 */
    }
  } else if (meta.pictureData) {
    chunks.push(buildApicFrameFromData(meta.pictureData, meta.pictureMimeType ?? 'image/jpeg'))
  }
  return Buffer.concat(chunks)
}

function buildTextFrame(id: string, text: string): Buffer {
  const textBytes = Buffer.from(text, 'utf16le')
  return buildFrame(id, Buffer.concat([Buffer.from([1, 0xff, 0xfe]), textBytes]))
}

function buildUsltFrame(lyrics: string): Buffer {
  const textBytes = Buffer.from(lyrics, 'utf16le')
  // 1(encoding) + 3(lang "zho") + 2(描述 BOM) + 2(描述空终止) + 2(歌词 BOM) + text
  const body = Buffer.concat([
    Buffer.from([1, 0x7a, 0x68, 0x6f, 0xff, 0xfe, 0x00, 0x00, 0xff, 0xfe]),
    textBytes
  ])
  return buildFrame('USLT', body)
}

function buildApicFrameFromData(data: Buffer, mimeType: string): Buffer {
  const mimeBytes = Buffer.from(mimeType, 'latin1')
  // 1(encoding 0) + mime + 1(终止) + 1(图片类型 3) + 1(描述空终止) + data
  const body = Buffer.concat([Buffer.from([0]), mimeBytes, Buffer.from([0, 3, 0]), data])
  return buildFrame('APIC', body)
}

function buildFrame(id: string, body: Buffer): Buffer {
  const out = Buffer.alloc(10 + body.length)
  out.write(id, 0, 'latin1')
  out.writeUInt32BE(body.length, 4)
  // out[8..9] 标志位保持 0
  body.copy(out, 10)
  return out
}

function toSynchsafe(value: number, out: Buffer, offset: number): void {
  out[offset] = (value >>> 21) & 0x7f
  out[offset + 1] = (value >>> 14) & 0x7f
  out[offset + 2] = (value >>> 7) & 0x7f
  out[offset + 3] = value & 0x7f
}

function synchsafeToInt(data: Buffer, offset: number): number {
  return (
    ((data[offset] & 0x7f) << 21) |
    ((data[offset + 1] & 0x7f) << 14) |
    ((data[offset + 2] & 0x7f) << 7) |
    (data[offset + 3] & 0x7f)
  )
}
