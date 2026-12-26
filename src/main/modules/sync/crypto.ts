/**
 * LX 同步加密/压缩工具（Rust 主路径 + Node 内建 crypto/zlib 回退）。
 *
 * deriveAESKey、AES-128-ECB、MD5 与 gzip 压缩解压优先走 `aurora-core::sync::crypto`；
 * RSA 密钥对生成与 RSA-OAEP 解密继续使用 Node OpenSSL（`node:crypto`）。
 */
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  privateDecrypt,
  generateKeyPairSync,
  constants as cryptoConstants,
  type KeyObject
} from 'node:crypto'
import { gunzipSync, gzipSync } from 'node:zlib'
import { SyncProtocol } from './protocol'
import { callNativeSyncRaw } from './native-dispatch.js'

export function deriveAESKey(password: string): string {
  const raw = callNativeSyncRaw('nativeSyncDeriveAesKey', password)
  if (typeof raw === 'string') return raw
  const md5hex = createHash('md5').update(password, 'utf-8').digest('hex')
  return Buffer.from(md5hex.substring(0, 16), 'ascii').toString('base64')
}

export function aesEncrypt(plain: string, keyB64: string): string {
  const raw = callNativeSyncRaw('nativeSyncAesEncrypt', plain, keyB64)
  if (typeof raw === 'string') return raw
  const key = Buffer.from(keyB64, 'base64')
  const cipher = createCipheriv('aes-128-ecb', key, null)
  cipher.setAutoPadding(true)
  return Buffer.concat([cipher.update(plain, 'utf-8'), cipher.final()]).toString('base64')
}

export function aesDecrypt(cipherB64: string, keyB64: string): string {
  const raw = callNativeSyncRaw('nativeSyncAesDecrypt', cipherB64, keyB64)
  if (typeof raw === 'string') return raw
  const key = Buffer.from(keyB64, 'base64')
  const data = Buffer.from(cipherB64, 'base64')
  const decipher = createDecipheriv('aes-128-ecb', key, null)
  decipher.setAutoPadding(true)
  return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf-8')
}

export function rsaDecrypt(cipherB64: string, privateKey: KeyObject): Buffer {
  const data = Buffer.from(cipherB64, 'base64')
  return privateDecrypt(
    {
      key: privateKey,
      padding: cryptoConstants.RSA_PKCS1_OAEP_PADDING,
      oaepHash: 'sha1'
    },
    data
  )
}

export interface SyncKeyPair {
  privateKey: KeyObject
  /** SPKI DER 的 base64（对应 Android kp.public.encoded → base64 NO_WRAP） */
  publicKeyPem: string
}

export function generateRsa(): SyncKeyPair {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const spkiDer = publicKey.export({ type: 'spki', format: 'der' })
  return {
    privateKey,
    publicKeyPem: Buffer.from(spkiDer).toString('base64')
  }
}

const MAX_INFLATED_BYTES = 32 * 1024 * 1024

export function compressMsg(msg: string): string {
  const raw = callNativeSyncRaw('nativeSyncCompressMsg', msg)
  if (typeof raw === 'string') return raw
  const bytes = Buffer.from(msg, 'utf-8')
  if (bytes.length <= SyncProtocol.COMPRESS_THRESH) return msg
  return SyncProtocol.COMPRESS_PREFIX + gzipSync(bytes).toString('base64')
}

export function decompressMsg(msg: string): string {
  const raw = callNativeSyncRaw('nativeSyncDecompressMsg', msg)
  if (typeof raw === 'string') return raw
  if (!msg.startsWith(SyncProtocol.COMPRESS_PREFIX)) return msg
  const payload = msg.substring(SyncProtocol.COMPRESS_PREFIX.length)
  return gunzipSync(Buffer.from(payload, 'base64'), {
    maxOutputLength: MAX_INFLATED_BYTES
  }).toString('utf-8')
}

export function decompressGzipBytes(data: Buffer): string {
  const raw = callNativeSyncRaw('nativeSyncDecompressGzipBytes', data)
  if (typeof raw === 'string') return raw
  return gunzipSync(data, { maxOutputLength: MAX_INFLATED_BYTES }).toString('utf-8')
}

export function isGzipBytes(data: Buffer): boolean {
  const raw = callNativeSyncRaw('nativeSyncIsGzipBytes', data)
  if (typeof raw === 'boolean') return raw
  return data.length >= 2 && data[0] === 0x1f && data[1] === 0x8b
}

export function md5OfListData(json: unknown): string {
  const serialized = JSON.stringify(json)
  const raw = callNativeSyncRaw('nativeSyncMd5OfListData', serialized)
  if (typeof raw === 'string') return raw
  return createHash('md5').update(serialized, 'utf-8').digest('hex')
}
