/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * 网易云加密核心（移植自 Android platform/wy/utils/NeteaseCrypto.kt）。
 * eapi：AES-128-ECB；weapi：两层 AES-128-CBC + 裸 RSA。数值 1:1 照源码。
 */
import { createCipheriv, createHash, randomBytes } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { requestRawWithHeaders } from '../net/request'
import { appDataPath } from '../core/paths'

const EAPI_KEY = 'e82ckenh8dichen8'
const WEAPI_PRESET_KEY = '0CoJUm6Qyw8W8jud'
const WEAPI_IV = '0102030405060708'

const RSA_N = BigInt(
  '0x00e0b509f6259df8642dbc35662901477df22677ec152b5ff68ace615bb7b725' +
    '152b3ab17a876aea8a5aa76d2e417629ec4ee341f56135fccf695280104e0312' +
    'ecbda92557c93870114af6c9d05c4f7f0c3685b7a46bee255932575cce10b424' +
    'd813cfe4875d3e82047b97ddef52741d546b8e289dc6935b3ece0462db0a22b8e7'
)
const RSA_E = 0x10001n

const APP_VER = '3.1.17.204416'
const VERSION_CODE = '140'
const OS_VER = 'Microsoft-Windows-10-Professional-build-19045-64bit'
const RESOLUTION = '1920x1080'
const CHANNEL = 'netease'

const EAPI_HEADERS: Record<string, string> = {
  'User-Agent': 'NeteaseMusic 9.0.90/5038 (iPhone; iOS 16.2; zh_CN)',
  Accept: 'application/json, text/plain, */*'
}
const WEAPI_HEADERS: Record<string, string> = {
  'User-Agent':
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36 Edg/124.0.0.0',
  Referer: 'https://music.163.com/'
}
const FORM = 'application/x-www-form-urlencoded'

// —— 底层 ——
function md5Hex(s: string): string {
  return createHash('md5').update(s, 'utf-8').digest('hex')
}
function aesEcb(text: string, key: string): Buffer {
  const c = createCipheriv('aes-128-ecb', Buffer.from(key, 'utf-8'), null)
  return Buffer.concat([c.update(Buffer.from(text, 'utf-8')), c.final()])
}
function aesCbcBase64(text: string, key: string | Buffer): string {
  const k = typeof key === 'string' ? Buffer.from(key, 'utf-8') : key
  const c = createCipheriv('aes-128-cbc', k, Buffer.from(WEAPI_IV, 'utf-8'))
  return Buffer.concat([c.update(Buffer.from(text, 'utf-8')), c.final()]).toString('base64')
}
function modPow(base: bigint, exp: bigint, mod: bigint): bigint {
  let result = 1n
  base %= mod
  while (exp > 0n) {
    if (exp & 1n) result = (result * base) % mod
    exp >>= 1n
    base = (base * base) % mod
  }
  return result
}
function rsaEncryptHex(text: string): string {
  const bytes = Buffer.from(text, 'utf-8')
  const padded = Buffer.alloc(128)
  bytes.copy(padded, 128 - bytes.length) // 右对齐，左侧补 0
  let m = 0n
  for (const b of padded) m = (m << 8n) | BigInt(b)
  return modPow(m, RSA_E, RSA_N).toString(16).padStart(256, '0')
}
function randomSecKey(): string {
  const chars = 'abcdefghijklmnopqrstuvwxyz0123456789'
  return Array.from(randomBytes(16))
    .map((b) => chars[b % 36])
    .join('')
}

// —— deviceId（52 位大写 hex，持久化复用）——
let deviceIdCache: string | null = null
function getDeviceId(): string {
  if (deviceIdCache) return deviceIdCache
  const path = appDataPath('wy_device.txt')
  try {
    if (existsSync(path)) {
      const v = readFileSync(path, 'utf-8').trim()
      if (v) return (deviceIdCache = v)
    }
  } catch {
    /* ignore */
  }
  const chars = '0123456789ABCDEF'
  deviceIdCache = Array.from(randomBytes(52))
    .map((b) => chars[b % 16])
    .join('')
  try {
    writeFileSync(path, deviceIdCache)
  } catch {
    /* ignore */
  }
  return deviceIdCache
}

export interface NeteaseAuthToken {
  musicU?: string
  musicA?: string
}

function authToHeaderFields(auth?: string | NeteaseAuthToken): Record<string, string> {
  if (!auth) return {}
  if (typeof auth === 'string') {
    const m = /MUSIC_(U|A)=([^;\s]+)/.exec(auth)
    if (m) return { [`MUSIC_${m[1]}`]: m[2] }
    return { MUSIC_U: auth }
  }
  if (auth.musicU?.trim()) return { MUSIC_U: auth.musicU.trim() }
  if (auth.musicA?.trim()) return { MUSIC_A: auth.musicA.trim() }
  return {}
}

function buildEapiHeader(auth?: string | NeteaseAuthToken): Record<string, string> {
  const now = Math.floor(Date.now() / 1000)
  const rand = String(Math.floor(Math.random() * 10000)).padStart(4, '0')
  const h: Record<string, string> = {
    osver: OS_VER,
    deviceId: getDeviceId(),
    os: 'pc',
    appver: APP_VER,
    versioncode: VERSION_CODE,
    mobilename: '',
    buildver: String(now),
    resolution: RESOLUTION,
    __csrf: '',
    channel: CHANNEL,
    requestId: `${now}_${rand}`
  }
  Object.assign(h, authToHeaderFields(auth))
  return h
}

/** 从 cookie 提取 MUSIC_U，提不到返回 null */
export function extractMusicU(cookie: string): string | null {
  const m = /MUSIC_U=([^;\s]+)/.exec(cookie)
  return m ? m[1] : null
}

/** eapi 请求（返回 body JSON + 响应 Set-Cookie，供需要读登录 cookie 的轮询用）。 */
export async function eapiPostRaw<T = any>(
  path: string,
  data: unknown,
  auth?: string | NeteaseAuthToken,
  signal?: AbortSignal
): Promise<{ json: T; setCookie: string[] }> {
  const header = buildEapiHeader(auth)
  const base = typeof data === 'string' ? JSON.parse(data) : { ...(data as object) }
  const params = JSON.stringify({ ...base, header })
  const digest = md5Hex(`nobody${path}use${params}md5forencrypt`)
  const payload = `${path}-36cd479b6b5-${params}-36cd479b6b5-${digest}`
  const enc = aesEcb(payload, EAPI_KEY).toString('hex').toUpperCase()
  const url = `https://interface3.music.163.com/eapi${path.replace(/^\/api/, '')}`
  const cookie = Object.entries(header)
    .map(([k, v]) => `${k}=${v}`)
    .join('; ')
  const resp = await requestRawWithHeaders(url, {
    method: 'POST',
    signal,
    headers: { ...EAPI_HEADERS, 'Content-Type': FORM, Cookie: cookie },
    body: `params=${enc}`
  })
  const json = JSON.parse(resp.body.toString('utf-8')) as T
  const sc = resp.headers['set-cookie']
  const setCookie = Array.isArray(sc) ? sc : sc ? [sc] : []
  return { json, setCookie }
}

/** eapi 请求。path 为带 /api 的完整内部路径。 */
export async function eapiPost<T = any>(
  path: string,
  data: unknown,
  musicU?: string,
  signal?: AbortSignal
): Promise<T> {
  if (musicU?.trim()) {
    const { json } = await eapiPostRaw<T>(path, data, musicU.trim(), signal)
    return json
  }
  return eapiPostWithAnonFallback<T>(path, data, signal)
}

/** weapi 请求。 */
interface WeapiRawResult<T> {
  json: T
  setCookie: string[]
}

async function weapiPostWithCookieHeaders<T = any>(
  path: string,
  data: unknown,
  cookie: string,
  signal?: AbortSignal
): Promise<WeapiRawResult<T>> {
  const params = typeof data === 'string' ? data : JSON.stringify(data)
  const secKey = randomSecKey()
  const step1 = aesCbcBase64(params, WEAPI_PRESET_KEY)
  const step2 = aesCbcBase64(step1, secKey)
  const encSecKey = rsaEncryptHex(secKey.split('').reverse().join(''))
  const url = `https://music.163.com/weapi${path.replace(/^\/api/, '')}`
  const body = `params=${encodeURIComponent(step2)}&encSecKey=${encodeURIComponent(encSecKey)}`
  const resp = await requestRawWithHeaders(url, {
    method: 'POST',
    signal,
    headers: { ...WEAPI_HEADERS, 'Content-Type': FORM, Cookie: cookie },
    body
  })
  const json = JSON.parse(resp.body.toString('utf-8')) as T
  const sc = resp.headers['set-cookie']
  const setCookie = Array.isArray(sc) ? sc : sc ? [sc] : []
  return { json, setCookie }
}

export async function weapiPost<T = any>(
  path: string,
  data: unknown,
  musicU?: string,
  signal?: AbortSignal
): Promise<T> {
  const cookie = musicU ? `os=pc; MUSIC_U=${musicU}` : 'os=pc'
  const { json } = await weapiPostWithCookieHeaders<T>(path, data, cookie, signal)
  return json
}

// —— 匿名 Cookie 注册 / 缓存 / 失效重试（1:1 移植上游 v1.1.3+ 策略，纯函数部分便于守卫测试） ——

const ID_XOR_KEY_1 = '3go8&$8*3*3h0k(2)2'
const DEFAULT_ANON_TTL_MS = 30 * 24 * 60 * 60 * 1000
const ANON_REFRESH_MARGIN_MS = 24 * 60 * 60 * 1000
const ANON_FILE_NAME = 'wy_anon.json'

export interface AnonymousCookieRecord {
  key: 'MUSIC_A' | 'MUSIC_U'
  value: string
  expiresAt: number
}

export function generateAnonymousDeviceId(): string {
  const hexChars = '0123456789ABCDEF'
  return Array.from(randomBytes(52))
    .map((b) => hexChars[b % hexChars.length])
    .join('')
}

export function isValidAnonymousDeviceId(id: string): boolean {
  return /^[0-9A-F]{52}$/.test(id)
}

export function cloudmusicDllEncodeId(deviceId: string): string {
  let xored = ''
  for (let i = 0; i < deviceId.length; i++) {
    const code = deviceId.charCodeAt(i) ^ ID_XOR_KEY_1.charCodeAt(i % ID_XOR_KEY_1.length)
    xored += String.fromCharCode(code)
  }
  return createHash('md5').update(xored, 'utf-8').digest('base64')
}

export function buildAnonymousUsername(deviceId: string): string {
  return Buffer.from(`${deviceId} ${cloudmusicDllEncodeId(deviceId)}`, 'utf-8').toString('base64')
}

export function parseCookieExpiry(cookieLine: string, now: number): number {
  const maxAgeMatch = /;\s*Max-Age=(\d+)/i.exec(cookieLine)
  if (maxAgeMatch) return now + Number(maxAgeMatch[1]) * 1000
  const expiresMatch = /;\s*Expires=([^;]+)/i.exec(cookieLine)
  if (expiresMatch) {
    const ts = Date.parse(expiresMatch[1].trim())
    if (Number.isFinite(ts)) return ts
  }
  return now + DEFAULT_ANON_TTL_MS
}

export function parseAnonRegisterCookie(
  setCookie: string[],
  now = Date.now()
): AnonymousCookieRecord | null {
  let fallback: AnonymousCookieRecord | null = null
  for (const line of setCookie) {
    const first = line.split(';', 1)[0]?.trim()
    if (!first) continue
    const eqIdx = first.indexOf('=')
    if (eqIdx <= 0) continue
    const key = first.slice(0, eqIdx).trim()
    const value = first.slice(eqIdx + 1).trim()
    if (!value) continue
    if (key === 'MUSIC_A') return { key: 'MUSIC_A', value, expiresAt: parseCookieExpiry(line, now) }
    if (key === 'MUSIC_U' && !fallback) {
      fallback = { key: 'MUSIC_U', value, expiresAt: parseCookieExpiry(line, now) }
    }
  }
  return fallback
}

export function isAnonRecordUsable(record: AnonymousCookieRecord | null, now = Date.now()): boolean {
  return Boolean(
    record &&
      record.value &&
      Number.isFinite(record.expiresAt) &&
      now < record.expiresAt - ANON_REFRESH_MARGIN_MS
  )
}

export function shouldRetryWithFreshAnon(json: unknown): boolean {
  if (!json || typeof json !== 'object') return true
  const code = (json as { code?: unknown }).code
  return typeof code !== 'number' || code !== 200
}

function anonFilePath(): string {
  return appDataPath(ANON_FILE_NAME)
}

let anonCache: AnonymousCookieRecord | null = null
let anonLoaded = false
let anonInflight: Promise<AnonymousCookieRecord | null> | null = null

function loadAnonFromDisk(): AnonymousCookieRecord | null {
  try {
    const file = anonFilePath()
    if (!existsSync(file)) return null
    const parsed = JSON.parse(readFileSync(file, 'utf-8')) as Partial<AnonymousCookieRecord>
    if (
      (parsed.key === 'MUSIC_A' || parsed.key === 'MUSIC_U') &&
      typeof parsed.value === 'string' &&
      parsed.value.length > 0 &&
      typeof parsed.expiresAt === 'number' &&
      Number.isFinite(parsed.expiresAt)
    ) {
      return { key: parsed.key, value: parsed.value, expiresAt: parsed.expiresAt }
    }
  } catch {
    /* 损坏文件按无缓存处理 */
  }
  return null
}

function saveAnonToDisk(record: AnonymousCookieRecord): void {
  try {
    writeFileSync(anonFilePath(), JSON.stringify(record), 'utf-8')
  } catch {
    /* 落盘失败不影响本次内存缓存使用 */
  }
}

function clearAnonOnDisk(): void {
  try {
    rmSync(anonFilePath(), { force: true })
  } catch {
    /* ignore */
  }
}

async function registerAnonymousOnce(deviceId: string): Promise<AnonymousCookieRecord | null> {
  const { json, setCookie } = await weapiPostWithCookieHeaders<{ code?: number }>(
    '/api/register/anonimous',
    { username: buildAnonymousUsername(deviceId) },
    'os=pc'
  )
  if (json?.code !== 200) return null
  return parseAnonRegisterCookie(setCookie)
}

export async function getAnonymousAuth(options?: {
  forceRefresh?: boolean
}): Promise<{ auth: NeteaseAuthToken; fromCache: boolean } | null> {
  if (!options?.forceRefresh) {
    if (!anonLoaded) {
      anonLoaded = true
      anonCache = loadAnonFromDisk()
    }
    if (isAnonRecordUsable(anonCache)) {
      return {
        auth: anonCache!.key === 'MUSIC_A' ? { musicA: anonCache!.value } : { musicU: anonCache!.value },
        fromCache: true
      }
    }
  }
  if (!anonInflight) {
    anonInflight = (async (): Promise<AnonymousCookieRecord | null> => {
      try {
        const existing = getDeviceId()
        const primary = !options?.forceRefresh && isValidAnonymousDeviceId(existing) ? existing : generateAnonymousDeviceId()
        let record = await registerAnonymousOnce(primary)
        if (!record) record = await registerAnonymousOnce(generateAnonymousDeviceId())
        if (!record) return null
        anonLoaded = true
        anonCache = record
        saveAnonToDisk(record)
        console.info('[wy] 网易云匿名 Cookie 已更新', { key: record.key, expiresAt: record.expiresAt })
        return record
      } catch (error) {
        console.warn('[wy] 网易云匿名 Cookie 获取失败', error instanceof Error ? error.message : error)
        return null
      }
    })().finally(() => {
      anonInflight = null
    })
  }
  const record = await anonInflight
  return record
    ? {
        auth: record.key === 'MUSIC_A' ? { musicA: record.value } : { musicU: record.value },
        fromCache: false
      }
    : null
}

export function invalidateAnonymousAuth(expectedValue?: string): void {
  if (anonCache && (!expectedValue || anonCache.value === expectedValue)) {
    anonCache = null
    clearAnonOnDisk()
  }
}

async function eapiPostWithAnonFallback<T = any>(
  path: string,
  data: unknown,
  signal?: AbortSignal
): Promise<T> {
  const anon = await getAnonymousAuth()
  const json = await eapiPostRaw<T>(path, data, anon?.auth ?? undefined, signal).then((r) => r.json)
  if (anon?.fromCache && shouldRetryWithFreshAnon(json)) {
    invalidateAnonymousAuth(anon.auth.musicA ?? anon.auth.musicU)
    const fresh = await getAnonymousAuth({ forceRefresh: true })
    if (fresh && (fresh.auth.musicA ?? fresh.auth.musicU) !== (anon.auth.musicA ?? anon.auth.musicU)) {
      return eapiPostRaw<T>(path, data, fresh.auth, signal).then((r) => r.json)
    }
  }
  return json
}

/** 测试专用：重置内存匿名缓存状态（不清磁盘文件）。 */
export function resetAnonymousCacheForTests(): void {
  anonCache = null
  anonLoaded = false
  anonInflight = null
}
