import { randomFillSync } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { resolve, join } from 'node:path'

export interface QishuiSignature {
  xMedusa: string
  xHelios: string
  xSsStub: string
}

interface QishuiWasmExports extends WebAssembly.Exports {
  memory: WebAssembly.Memory
  qs_alloc(length: number): number
  qs_free(pointer: number, length: number): void
  qs_sign(
    urlPointer: number,
    urlLength: number,
    bodyPointer: number,
    bodyLength: number,
    kh: number,
    rw: number
  ): number
  qs_out_ptr(): number
  qs_out_len(): number
}

type RandomFill = (bytes: Uint8Array) => void
type QishuiSigner = (url: string, body?: string, kh?: number, rw?: number) => QishuiSignature | null

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function writeBytes(exports: QishuiWasmExports, bytes: Buffer): number {
  if (bytes.length === 0) return 0
  const pointer = exports.qs_alloc(bytes.length)
  if (!pointer) throw new Error('汽水签名 wasm 内存分配失败')
  new Uint8Array(exports.memory.buffer, pointer, bytes.length).set(bytes)
  return pointer
}

/** 构造可注入随机源和时钟的签名器，便于用固定输入回归签名输出。 */
export function createQishuiSigner(
  wasmBytes: Uint8Array,
  randomFill: RandomFill = (bytes) => randomFillSync(bytes),
  unixNow: () => number = () => Math.floor(Date.now() / 1000)
): QishuiSigner {
  const moduleBytes = new Uint8Array(wasmBytes.length)
  moduleBytes.set(wasmBytes)
  const module = new WebAssembly.Module(moduleBytes.buffer)
  const exportReference: { current?: QishuiWasmExports } = {}
  const instance = new WebAssembly.Instance(module, {
    kunyin: {
      random_fill(pointer: number, length: number): number {
        try {
          if (!exportReference.current) return 0
          randomFill(new Uint8Array(exportReference.current.memory.buffer, pointer, length))
          return 1
        } catch {
          return 0
        }
      },
      unix_now(): number {
        return Math.floor(unixNow())
      }
    }
  })
  const wasmExports = instance.exports as QishuiWasmExports
  exportReference.current = wasmExports

  return (url, body = '', kh = -1, rw = -1) => {
    const urlBytes = Buffer.from(url, 'utf8')
    const bodyBytes = Buffer.from(body, 'utf8')
    let urlPointer = 0
    let bodyPointer = 0
    try {
      urlPointer = writeBytes(wasmExports, urlBytes)
      bodyPointer = writeBytes(wasmExports, bodyBytes)
      if (
        wasmExports.qs_sign(urlPointer, urlBytes.length, bodyPointer, bodyBytes.length, kh, rw) !==
        0
      ) {
        return null
      }
      const outputPointer = wasmExports.qs_out_ptr()
      const outputLength = wasmExports.qs_out_len()
      const output = Buffer.from(
        new Uint8Array(wasmExports.memory.buffer, outputPointer, outputLength)
      ).toString('utf8')
      const parsed: unknown = JSON.parse(output)
      if (!isRecord(parsed)) return null
      const xMedusa = typeof parsed['x-medusa'] === 'string' ? parsed['x-medusa'] : ''
      const xHelios = typeof parsed['x-helios'] === 'string' ? parsed['x-helios'] : ''
      const xSsStub = typeof parsed['x-ss-stub'] === 'string' ? parsed['x-ss-stub'] : ''
      if (!xMedusa || !xHelios) return null
      return { xMedusa, xHelios, xSsStub }
    } catch {
      return null
    } finally {
      if (urlPointer) wasmExports.qs_free(urlPointer, urlBytes.length)
      if (bodyPointer) wasmExports.qs_free(bodyPointer, bodyBytes.length)
    }
  }
}

let cachedSigner: QishuiSigner | null | undefined

function loadSigner(): QishuiSigner | null {
  if (cachedSigner !== undefined) return cachedSigner
  try {
    const candidates = [
      ...(process.resourcesPath ? [join(process.resourcesPath, 'qishui-sign.wasm')] : []),
      resolve(process.cwd(), 'resources/qishui-sign.wasm'),
      resolve(process.cwd(), 'src/main/providers/qs/qishui-sign.wasm')
    ]
    const assetPath = candidates.find((candidate) => existsSync(candidate))
    if (!assetPath) throw new Error('未找到汽水音乐签名模块')
    cachedSigner = createQishuiSigner(readFileSync(assetPath))
  } catch {
    cachedSigner = null
  }
  return cachedSigner
}

/** 签名模块不可用时返回 null，由请求层 fail closed。 */
export function signQishui(url: string, body = '', kh = -1, rw = -1): QishuiSignature | null {
  return loadSigner()?.(url, body, kh, rw) ?? null
}
