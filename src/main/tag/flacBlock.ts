/**
 * FLAC Vorbis Comment 与 PICTURE 块编解码（1:1 移植自 Android
 * utils/tag/flac/MetaDataBlockVorbisComment.kt + MetaDataBlockPicture.kt）。
 * Ogg 的评论头与之同构（METADATA_BLOCK_PICTURE 也复用 PICTURE 块格式），故放共享模块。
 */

export interface FlacPictureBlock {
  pictureType: number
  mimeType: string
  description: string
  width: number
  height: number
  bitsPerPixel: number
  colors: number
  pictureData: Buffer
}

export const PICTURE_TYPE_FRONT_COVER = 3

export interface VorbisComment {
  vendor: string
  comments: string[]
}

// —— Vorbis Comment（little-endian） ——

export function buildVorbisComment(vendor: string, comments: string[]): Buffer {
  const vendorBytes = Buffer.from(vendor, 'utf8')
  const commentBuffers = comments.map((c) => Buffer.from(c, 'utf8'))
  const total =
    4 + vendorBytes.length + 4 + commentBuffers.reduce((sum, c) => sum + 4 + c.length, 0)
  const out = Buffer.alloc(total)
  let offset = 0
  offset = out.writeUInt32LE(vendorBytes.length, offset)
  vendorBytes.copy(out, offset)
  offset += vendorBytes.length
  offset = out.writeUInt32LE(commentBuffers.length, offset)
  for (const c of commentBuffers) {
    offset = out.writeUInt32LE(c.length, offset)
    c.copy(out, offset)
    offset += c.length
  }
  return out
}

export function parseVorbisComment(data: Buffer): VorbisComment {
  // 长度字段全部来自文件本身：越界的 toString 不报错、只把结果钳到数据末尾，
  // 残缺评论会被当成正常值写回文件，所以这里一律显式报错而不是返回截断串。
  let offset = 0
  const readLength = (): number => {
    if (offset + 4 > data.length) throw new Error('Vorbis Comment 长度字段越界')
    const value = data.readUInt32LE(offset)
    offset += 4
    return value
  }
  const readString = (length: number): string => {
    if (offset + length > data.length) throw new Error('Vorbis Comment 字符串越界')
    const value = data.toString('utf8', offset, offset + length)
    offset += length
    return value
  }
  const vendor = readString(readLength())
  const commentCount = readLength()
  const comments: string[] = []
  for (let i = 0; i < commentCount; i++) {
    comments.push(readString(readLength()))
  }
  return { vendor, comments }
}

/** 从 "KEY=VALUE" 评论列表取字段（键大小写不敏感）。 */
export function commentValue(comments: string[], key: string): string | null {
  for (const comment of comments) {
    const eq = comment.indexOf('=')
    if (eq > 0 && comment.slice(0, eq).toUpperCase() === key) {
      return comment.slice(eq + 1)
    }
  }
  return null
}

// —— PICTURE 块（big-endian） ——

export function buildPictureBlock(pic: FlacPictureBlock): Buffer {
  const mimeBytes = Buffer.from(pic.mimeType, 'utf8')
  const descBytes = Buffer.from(pic.description, 'utf8')
  const out = Buffer.alloc(
    4 + 4 + mimeBytes.length + 4 + descBytes.length + 4 * 5 + pic.pictureData.length
  )
  let offset = 0
  offset = out.writeUInt32BE(pic.pictureType, offset)
  offset = out.writeUInt32BE(mimeBytes.length, offset)
  mimeBytes.copy(out, offset)
  offset += mimeBytes.length
  offset = out.writeUInt32BE(descBytes.length, offset)
  descBytes.copy(out, offset)
  offset += descBytes.length
  offset = out.writeUInt32BE(pic.width, offset)
  offset = out.writeUInt32BE(pic.height, offset)
  offset = out.writeUInt32BE(pic.bitsPerPixel, offset)
  offset = out.writeUInt32BE(pic.colors, offset)
  offset = out.writeUInt32BE(pic.pictureData.length, offset)
  pic.pictureData.copy(out, offset)
  return out
}

/**
 * 解析 PICTURE 块 payload；dataLen 越界返回 null。
 *
 * subarray 遇到越界 end 不报错、静默截断到剩余字节，调用方会把残缺封面当成完整封面写出去。
 */
export function parsePictureBlock(data: Buffer): FlacPictureBlock | null {
  // 每一次读都要先确认够 4 字节：readUInt32BE 越界会抛 RangeError，而调用方
  // （flac.ts / ogg.ts）没有 try/catch，一个残缺的 PICTURE 块就会中断整份标签写入。
  let offset = 0
  const readU32 = (): number | null => {
    if (offset + 4 > data.length) return null
    const v = data.readUInt32BE(offset)
    offset += 4
    return v
  }
  const pictureType = readU32()
  const mimeLen = readU32()
  if (pictureType == null || mimeLen == null) return null
  if (offset + mimeLen > data.length) return null
  const mimeType = data.toString('utf8', offset, offset + mimeLen)
  offset += mimeLen
  const descLen = readU32()
  if (descLen == null) return null
  if (offset + descLen > data.length) return null
  const description = data.toString('utf8', offset, offset + descLen)
  offset += descLen
  const width = readU32()
  const height = readU32()
  const bitsPerPixel = readU32()
  const colors = readU32()
  const dataLen = readU32()
  if (
    width == null ||
    height == null ||
    bitsPerPixel == null ||
    colors == null ||
    dataLen == null
  ) {
    return null
  }
  if (offset + dataLen > data.length) return null
  const pictureData = data.subarray(offset, offset + dataLen)
  return { pictureType, mimeType, description, width, height, bitsPerPixel, colors, pictureData }
}
