import type { EncryptionInfo } from '@common'

export interface QishuiMediaFields {
  ekey?: string
  type?: string
  scheme?: string
  encryption_method?: string
  spade_a?: string
  clearKey?: string
  key?: string
  kid?: string
  keyId?: string
  isEncrypt?: boolean
  encrypt_info?: {
    encrypt?: boolean
    encryption_method?: string
    spade_a?: string
    kid?: string
  }
}

interface QishuiEncryptionResult {
  info?: EncryptionInfo
  error?: string
}

const HEX_128 = /^[0-9a-fA-F]{32}$/

function nonBlankString(value: unknown): string | undefined {
  if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') {
    return undefined
  }
  const result = String(value).trim()
  return result && result !== 'null' ? result : undefined
}

function stripHexDecorations(value: string): string {
  return value.replace(/^0[xX]/, '').replace(/-/g, '')
}

function bitCount(value: number): number {
  let remaining = value
  let count = 0
  while (remaining) {
    remaining &= remaining - 1
    count++
  }
  return count
}

function decodeBase36(value: number): number {
  if (value >= 48 && value <= 57) return value - 48
  if (value >= 97 && value <= 122) return value - 97 + 10
  return 255
}

function decodeBase64Flexible(input: string): Uint8Array | null {
  const cleaned = input.replace(/[\s]/g, '').replace(/-/g, '+').replace(/_/g, '/')
  if (!cleaned || cleaned.length % 4 === 1 || !/^[A-Za-z0-9+/]*={0,2}$/.test(cleaned)) return null
  const unpadded = cleaned.replace(/=+$/, '')
  const padded = unpadded + '='.repeat((4 - (unpadded.length % 4)) % 4)
  try {
    return Buffer.from(padded, 'base64')
  } catch {
    return null
  }
}

function spadeDecryptInner(spadeKey: Uint8Array): Uint8Array {
  const prefix = [0xfa, 0x55]
  const result = new Uint8Array(spadeKey.length)
  for (let index = 0; index < spadeKey.length; index++) {
    const mask = index < prefix.length ? prefix[index] : spadeKey[index - 2]
    let value = (spadeKey[index] ^ mask) - bitCount(index) - 21
    while (value < 0) value += 255
    result[index] = value & 0xff
  }
  return result
}

function spadeADecrypt(value: string): string | null {
  const bytes = decodeBase64Flexible(value)
  if (!bytes || bytes.length < 3) return null

  let paddingLength = (bytes[0] ^ bytes[1] ^ bytes[2]) - 48
  if (paddingLength < 0) paddingLength = 0
  if (bytes.length < paddingLength + 2) return null

  const innerLength = bytes.length - 1 - paddingLength
  if (innerLength <= 0) return null
  const inner = spadeDecryptInner(bytes.subarray(1, 1 + innerLength))
  const skipBytes = decodeBase36(inner[0])
  if (skipBytes === 255) return null

  const decodedMessageLength = bytes.length - paddingLength - 2
  const endIndex = 1 + decodedMessageLength - skipBytes
  if (endIndex > inner.length || endIndex < 1) return null
  return Buffer.from(inner.subarray(1, endIndex)).toString('utf8')
}

function resolveClearKeyHex(raw: string | undefined): string | null {
  if (!raw) return null
  const direct = stripHexDecorations(raw)
  if (HEX_128.test(direct)) return direct.toLowerCase()
  const decrypted = spadeADecrypt(raw)?.trim()
  if (decrypted == null) return null
  const normalized = stripHexDecorations(decrypted)
  return HEX_128.test(normalized) ? normalized.toLowerCase() : null
}

function normalizeKidHex(raw: string | undefined): string | null {
  if (!raw) return null
  const normalized = stripHexDecorations(raw)
  return HEX_128.test(normalized) ? normalized.toLowerCase() : null
}

/** Parse the upstream CENC key envelope without treating it as a QQ ekey. */
export function parseQishuiEncryption(response: QishuiMediaFields): QishuiEncryptionResult {
  const encrypted = response.encrypt_info
  const encryptionLabel = [
    response.type,
    response.scheme,
    response.encryption_method,
    encrypted?.encryption_method
  ]
    .filter((value): value is string => typeof value === 'string')
    .join(' ')
    .toLowerCase()
  const explicitEncrypt =
    typeof encrypted?.encrypt === 'boolean'
      ? encrypted.encrypt
      : typeof response.isEncrypt === 'boolean'
        ? response.isEncrypt
        : undefined
  const rawKey =
    nonBlankString(response.spade_a) ??
    nonBlankString(response.clearKey) ??
    nonBlankString(response.key) ??
    nonBlankString(encrypted?.spade_a) ??
    nonBlankString(response.ekey)

  if (rawKey === undefined) {
    const cencMarker =
      encryptionLabel.includes('cenc') ||
      nonBlankString(response.spade_a) !== undefined ||
      nonBlankString(encrypted?.spade_a) !== undefined ||
      nonBlankString(response.kid) !== undefined ||
      nonBlankString(response.keyId) !== undefined ||
      nonBlankString(encrypted?.kid) !== undefined
    return explicitEncrypt === true || cencMarker
      ? { error: '汽水加密音频缺少 ClearKey' }
      : {}
  }

  const keyHex = resolveClearKeyHex(rawKey)
  if (!keyHex) return { error: '汽水音频 ClearKey 无效' }

  const rawKid =
    nonBlankString(response.kid) ?? nonBlankString(response.keyId) ?? nonBlankString(encrypted?.kid)
  let kidHex: string | undefined
  if (rawKid !== undefined) {
    const normalizedKid = normalizeKidHex(rawKid)
    if (!normalizedKid) return { error: '汽水音频 KID 格式无效' }
    kidHex = normalizedKid
  }

  return { info: { isEncrypt: true, cenc: { keyHex, kidHex } } }
}
