import { createDecipheriv } from 'node:crypto'
import { TEMARI_WASM_BASE64 } from './temariWasmBinary'

interface TemariExports {
  memory: WebAssembly.Memory
  tmpl_from_json(ptr: number, len: number): number
  tmpl_destroy(handle: number): void
  decrypt_sample_ffi(handle: number, sample: number, len: number, out: number): number
}

interface CompactAesTemplate {
  key: Buffer
  iv: Buffer
}

let cachedModule: WebAssembly.Module | undefined

function getModule(): WebAssembly.Module {
  if (cachedModule === undefined) {
    cachedModule = new WebAssembly.Module(Buffer.from(TEMARI_WASM_BASE64, 'base64'))
  }
  return cachedModule
}

function decodeBase64Flexible(value: unknown): Buffer | null {
  if (typeof value !== 'string') return null
  const cleaned = value.replace(/\s+/g, '').replace(/-/g, '+').replace(/_/g, '/')
  if (!cleaned) return null
  const unpadded = cleaned.replace(/=+$/, '')
  if (!/^[A-Za-z0-9+/]+$/.test(unpadded)) return null
  const padded = unpadded + '='.repeat((4 - (unpadded.length % 4)) % 4)
  return Buffer.from(padded, 'base64')
}

type CompactParse =
  | { kind: 'compact'; key: Buffer; iv: Buffer }
  | { kind: 'invalid-compact' }
  | null

/**
 * 服务端 /app/key 的模板除旧版 x86_64 Temari 白盒格式（ctx/state/rcx/rax/rdx/r9/rbp）外，
 * 还可能是紧凑 AES-128-CBC 模板：{"arch":"aes128cbc","key":"<b64>","iv":"<b64>"}，
 * 或在旧字段旁附加 aesKey/aesIv，或只给 key/iv（与上游 amcore-hiro-go 的 ParseTemplate 一致）。
 * 旧 WASM 的 tmpl_from_json 只认扁平白盒字段，遇到紧凑 JSON 返回 0（表现为「密钥模板无效」），
 * 因此进 WASM 之前先识别紧凑形态，改走 node:crypto 的 AES-128-CBC。
 */
export function parseCompactAesTemplate(json: string): CompactParse {
  let parsed: unknown
  try {
    parsed = JSON.parse(json)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const record = parsed as Record<string, unknown>
  const arch = typeof record.arch === 'string' ? record.arch.trim().toLowerCase() : ''
  const compactArch = arch === 'aes128cbc'
  const hasWhiteboxFields = typeof record.ctx === 'string' || typeof record.state === 'string'
  const hasAdditive = record.aesKey !== undefined || record.aesIv !== undefined
  const hasKeyIv = record.key !== undefined || record.iv !== undefined
  const isCompactShape = compactArch || hasAdditive || (hasKeyIv && !hasWhiteboxFields)
  if (!isCompactShape) return null
  const rawKey = record.aesKey !== undefined ? record.aesKey : record.key
  const rawIv = record.aesIv !== undefined ? record.aesIv : record.iv
  const key = decodeBase64Flexible(rawKey)
  const iv = decodeBase64Flexible(rawIv)
  if (!key || !iv || key.length !== 16 || iv.length !== 16) return { kind: 'invalid-compact' }
  return { kind: 'compact', key, iv }
}

export class TemariTemplate {
  private readonly exports: TemariExports | null = null
  private readonly handle: number = 0
  private readonly compact: CompactAesTemplate | null = null
  private bump = 0x80000
  private scratch = this.bump
  private closed = false

  constructor(json: string) {
    const compact = parseCompactAesTemplate(json)
    if (compact?.kind === 'compact') {
      this.compact = { key: compact.key, iv: compact.iv }
      return
    }
    if (compact?.kind === 'invalid-compact') {
      throw new Error('Temari 密钥模板无效（紧凑 AES-128-CBC 模板的 key/iv 须为 16 字节 Base64）')
    }
    const instance = new WebAssembly.Instance(getModule(), {
      env: {
        abort: () => {
          throw new Error('Temari WASM abort')
        }
      }
    })
    this.exports = instance.exports as unknown as TemariExports
    const bytes = Buffer.from(json, 'utf8')
    const ptr = this.alloc(bytes)
    this.handle = this.exports.tmpl_from_json(ptr, bytes.length)
    if (!this.handle) throw new Error('Temari 密钥模板无效')
    this.bump = (this.bump + 15) & ~15
    this.scratch = this.bump
  }

  private alloc(bytes: Uint8Array): number {
    const memory = this.exports!.memory
    const needed = this.bump + bytes.length
    if (needed > memory.buffer.byteLength) {
      const pages = Math.ceil((needed - memory.buffer.byteLength) / 65536)
      memory.grow(pages)
    }
    const ptr = this.bump
    new Uint8Array(memory.buffer, ptr, bytes.length).set(bytes)
    this.bump = ptr + ((bytes.length + 15) & ~15)
    return ptr
  }

  decrypt(sample: Uint8Array): Uint8Array {
    if (this.closed) throw new Error('Temari 模板已关闭')
    // 与白盒 WASM 的 decrypt_sample_ffi 同语义：只解密 16 字节对齐前缀，不足 16 字节的尾部原样保留；
    // 每次调用都从模板自带的 IV 重新开始（AES-128-CBC，无自动填充）。
    const length = sample.length & ~15
    const output = new Uint8Array(sample)
    if (length === 0) return output
    if (this.compact) {
      const decipher = createDecipheriv('aes-128-cbc', this.compact.key, this.compact.iv)
      decipher.setAutoPadding(false)
      const plain = Buffer.concat([decipher.update(sample.subarray(0, length)), decipher.final()])
      output.set(plain, 0)
      return output
    }
    const start = this.scratch
    this.bump = start
    try {
      const input = this.alloc(sample.subarray(0, length))
      const plainPtr = this.alloc(new Uint8Array(length))
      const written = this.exports!.decrypt_sample_ffi(this.handle, input, length, plainPtr)
      if (written !== length) throw new Error('Temari 样本解密失败')
      output.set(new Uint8Array(this.exports!.memory.buffer, plainPtr, length), 0)
      return output
    } finally {
      this.bump = start
    }
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    if (this.handle) this.exports?.tmpl_destroy(this.handle)
  }
}
