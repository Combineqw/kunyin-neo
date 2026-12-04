/**
 * FLAC 元数据读写（1:1 移植自 Android utils/tag/flac/FlacHandler.kt + FlacProcessor.kt）。
 *
 * 写：流式重写到临时文件 —— 原位替换 VORBIS_COMMENT/PICTURE 块（无则追加在最后一块之后），
 *     其余块原样透传并维护 last 标志位，音频帧按流复制（不整文件载入内存）。
 */
import { createReadStream, createWriteStream, existsSync } from 'node:fs'
import { open, rename, unlink } from 'node:fs/promises'
import { pipeline } from 'node:stream/promises'
import type { Writable } from 'node:stream'
import type { FileHandle } from 'node:fs/promises'
import type { MusicMeta } from './meta'
import { parseImage, parseImageFile } from './image'
import {
  buildPictureBlock,
  buildVorbisComment,
  commentValue,
  parsePictureBlock,
  parseVorbisComment,
  PICTURE_TYPE_FRONT_COVER
} from './flacBlock'

const MDB_TYPE_VORBIS_COMMENT = 4
const MDB_TYPE_PICTURE = 6
const VENDOR = 'reference libFLAC 1.2.1 20070917'

// —— 读 ——

export async function readFlacMeta(filePath: string): Promise<MusicMeta | null> {
  const fh = await open(filePath, 'r')
  try {
    const marker = Buffer.alloc(4)
    if ((await fh.read(marker, 0, 4, 0)).bytesRead < 4) return null
    if (marker.toString('latin1') !== 'fLaC') return null

    const meta: MusicMeta = {}
    let offset = 4
    let isLastBlock = false
    while (!isLastBlock) {
      const header = Buffer.alloc(4)
      if ((await fh.read(header, 0, 4, offset)).bytesRead < 4) break
      isLastBlock = (header[0] & 0x80) !== 0
      const type = header[0] & 0x7f
      const length = (header[1] << 16) | (header[2] << 8) | header[3]
      offset += 4
      if (type === MDB_TYPE_VORBIS_COMMENT) {
        const payload = Buffer.alloc(length)
        await readFully(fh, payload, offset)
        const vc = parseVorbisComment(payload)
        meta.title = commentValue(vc.comments, 'TITLE') ?? undefined
        meta.artist = commentValue(vc.comments, 'ARTIST') ?? undefined
        meta.album = commentValue(vc.comments, 'ALBUM') ?? undefined
        const track = Number.parseInt(commentValue(vc.comments, 'TRACKNUMBER')?.trim() ?? '')
        if (!Number.isNaN(track)) meta.trackNumber = track
        meta.lyrics = commentValue(vc.comments, 'LYRICS') ?? undefined
      } else if (type === MDB_TYPE_PICTURE) {
        const payload = Buffer.alloc(length)
        await readFully(fh, payload, offset)
        const pic = parsePictureBlock(payload)
        if (pic && pic.pictureType === PICTURE_TYPE_FRONT_COVER) {
          meta.pictureData = pic.pictureData
          meta.pictureMimeType = pic.mimeType
        }
      }
      offset += length
    }
    return meta
  } catch {
    return null
  } finally {
    await fh.close()
  }
}

async function readFully(fh: FileHandle, buf: Buffer, position: number): Promise<void> {
  let total = 0
  while (total < buf.length) {
    const { bytesRead } = await fh.read(buf, total, buf.length - total, position + total)
    if (bytesRead <= 0) throw new Error('Unexpected EOF')
    total += bytesRead
  }
}

// —— 写 ——

/** 从图片字节构造 FLAC PICTURE 块 payload（type=3 封面） */
function buildPictureFromImage(img: {
  width: number
  height: number
  mimeType: string
  data: Buffer
}): Buffer {
  return buildPictureBlock({
    pictureType: PICTURE_TYPE_FRONT_COVER,
    mimeType: img.mimeType,
    description: '',
    width: img.width,
    height: img.height,
    bitsPerPixel: img.mimeType === 'image/png' ? 32 : 24,
    colors: 0,
    pictureData: img.data
  })
}

function resolvePicture(meta: MusicMeta): Buffer | null {
  if (meta.picture) {
    try {
      return buildPictureFromImage(parseImageFile(meta.picture))
    } catch {
      return null
    }
  }
  if (meta.pictureData) {
    return buildPictureFromImage(parseImage(meta.pictureData))
  }
  return null
}

/**
 * 用 tempFile 原子替换 target：原文件先改名成 backup → temp 改名成正式名 → 成功后删 backup。
 *
 * 不能沿用「先 unlink 再 rename」：rename 一旦失败（文件被占用 / 权限不足），原文件已经没了，
 * 外层 catch 再把 temp 删掉，音乐文件就彻底消失。任一步失败都把 backup 回滚回原名。
 * 与 ogg.ts 中的同名实现保持同一套逻辑（两个文件各自独立，不共用模块）。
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

export async function writeFlac(filePath: string, meta: MusicMeta): Promise<void> {
  const comments: string[] = []
  if (meta.title) comments.push(`TITLE=${meta.title}`)
  if (meta.artist) comments.push(`ARTIST=${meta.artist}`)
  if (meta.album) comments.push(`ALBUM=${meta.album}`)
  if (meta.trackNumber != null) comments.push(`TRACKNUMBER=${meta.trackNumber}`)
  if (meta.lyrics) comments.push(`LYRICS=${meta.lyrics}`)
  const vorbis = buildVorbisComment(VENDOR, comments)
  const picture = resolvePicture(meta)

  const tempFile = `${filePath}.lxmtemp`
  const fh = await open(filePath, 'r')
  let openStream: ReturnType<typeof createWriteStream> | null = null
  try {
    const marker = Buffer.alloc(4)
    if ((await fh.read(marker, 0, 4, 0)).bytesRead < 4) throw new Error('Not a valid FLAC file')
    if (marker.toString('latin1') !== 'fLaC') throw new Error('Not a valid FLAC file')
    const { size: fileSize } = await fh.stat()

    const out = createWriteStream(tempFile)
    openStream = out
    out.write(marker)

    // 先把 metadata 块整体读进内存再决定怎么写：PICTURE 要按 pictureType 匹配、
    // VORBIS_COMMENT 要落在读侧最终生效的那一块，不看清全部块就没法判断替换哪一块。
    const blocks: { type: number; payload: Buffer }[] = []
    let offset = 4
    for (;;) {
      const header = Buffer.alloc(4)
      if ((await fh.read(header, 0, 4, offset)).bytesRead < 4) throw new Error('Unexpected EOF')
      const type = header[0] & 0x7f
      const length = (header[1] << 16) | (header[2] << 8) | header[3]
      offset += 4
      // 块长来自文件本身且是 24 位无符号数，最坏可声明 16MiB；越界时 createReadStream
      // 会静默读到文件尾，产出一个「看起来成功」但内容被截断的临时文件，随后覆盖原文件。
      if (offset + length > fileSize) throw new Error('FLAC 元数据块长度超出文件大小，已中止写入')
      const payload = Buffer.alloc(length)
      if (length > 0) await readFully(fh, payload, offset)
      blocks.push({ type, payload })
      offset += length
      if ((header[0] & 0x80) !== 0) break
    }
    const audioOffset = offset

    // 读侧每遇到一个 VC 块都整份覆盖、每遇到一个 type=3 的 PICTURE 也都覆盖，
    // 也就是「最后一个生效」；新值写在前面的块上会被后面的旧块盖回去。
    const isFrontCover = (block: { type: number; payload: Buffer }): boolean =>
      block.type === MDB_TYPE_PICTURE &&
      parsePictureBlock(block.payload)?.pictureType === PICTURE_TYPE_FRONT_COVER
    let vorbisIndex = -1
    let pictureIndex = -1
    for (let i = 0; i < blocks.length; i++) {
      if (blocks[i].type === MDB_TYPE_VORBIS_COMMENT) vorbisIndex = i
      else if (isFrontCover(blocks[i])) pictureIndex = i
    }

    // 只保留一个 VC 块和一个 type=3 的 PICTURE 块：同类块留多份会让读侧取到旧值，
    // 而 FLAC 规范本身也只允许每种类型各一块。
    const kept: { type: number; payload: Buffer }[] = []
    for (let i = 0; i < blocks.length; i++) {
      const block = blocks[i]
      if (block.type === MDB_TYPE_VORBIS_COMMENT) {
        if (i === vorbisIndex) kept.push({ type: block.type, payload: vorbis })
      } else if (isFrontCover(block)) {
        // 没有新封面时（只补其它字段）必须原样留住旧封面，否则「补齐」会顺手删掉封面
        if (i === pictureIndex) kept.push({ type: block.type, payload: picture ?? block.payload })
      } else {
        kept.push(block)
      }
    }
    // 原文件没有可原位替换的块 → 追加在最后一个块之后
    if (vorbisIndex < 0) kept.push({ type: MDB_TYPE_VORBIS_COMMENT, payload: vorbis })
    if (picture && pictureIndex < 0) kept.push({ type: MDB_TYPE_PICTURE, payload: picture })

    for (let i = 0; i < kept.length; i++) {
      writeBlock(out, kept[i].type, kept[i].payload, i === kept.length - 1)
    }

    // 音频帧流式复制
    await pipeline(createReadStream(filePath, { start: audioOffset }), out)
    openStream = null

    // Windows 不允许在仍有读句柄时替换源文件；关闭后再执行原子替换。
    await fh.close()

    await replaceWithBackup(filePath, tempFile)
  } catch (e) {
    // 异常路径上写流可能还开着：Windows 上句柄没释放就删不掉临时文件。
    if (openStream && !openStream.closed) {
      openStream.destroy()
      await new Promise<void>((resolve) => openStream!.once('close', () => resolve()))
    }
    // 正式文件已经不存在时，临时文件是唯一完整副本，绝不能删。
    if (existsSync(filePath)) await unlink(tempFile).catch(() => {})
    throw e
  } finally {
    await fh.close().catch(() => {})
  }
}

function writeBlock(out: Writable, type: number, payload: Buffer, isLast: boolean): void {
  // 块长只有 24 位：超出的高位被静默丢弃，写出的块与内存里的 payload 长度对不上，
  // 播放器会按错位的边界解析后面的块，整份 FLAC 直接报废。
  if (payload.length > 0xffffff) {
    throw new Error(`FLAC 元数据块最大 16MiB，当前 ${payload.length} 字节，已中止写入`)
  }
  const header = Buffer.alloc(4)
  header[0] = (type & 0x7f) | (isLast ? 0x80 : 0)
  header[1] = (payload.length >>> 16) & 0xff
  header[2] = (payload.length >>> 8) & 0xff
  header[3] = payload.length & 0xff
  out.write(header)
  out.write(payload)
}
