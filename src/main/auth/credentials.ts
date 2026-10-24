/**
 * 平台登录凭据管理（对应 Android manager/CredentialManager.kt）。
 * 按 provider key（qq/wy/kg/kw）存各平台 cookie/凭据，safeStorage 加密持久化到
 * userData/credentials.bin（单文件 JSON），启动时与登录后注入 `getProvider(src).credentials`。
 */
import { safeStorage } from 'electron'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { getProvider } from '../providers'
import type { ProviderCredentials } from '../providers/base'
import { appDataPath } from '../core/paths'

export type CredProviderKey = 'qq' | 'wy' | 'kg' | 'kw'
const KEYS: CredProviderKey[] = ['qq', 'wy', 'kg', 'kw']

/**
 * 载荷格式：4 字节魔数 + 1 字节标志位 + 1 字节版本号，其后为载荷本体。
 * 加头是为了把「safeStorage 密文」与「加密不可用时的明文」区分开 —— 旧实现两种
 * 载荷写在同一路径、同一种读法，换机器或系统 keyring 变更后必然误读。
 */
const MAGIC = Buffer.from('KYCR', 'latin1')
const HEADER_SIZE = 6
const FORMAT_VERSION = 1
/** 标志位 bit0：载荷经 safeStorage 加密；为 0 表示明文（加密不可用时的降级路径）。 */
const FLAG_ENCRYPTED = 0x01

/**
 * 读到「无法解密 / 无法解析」时为真。
 *
 * 此时内存 store 是空的，而磁盘上可能躺着用户真实的凭证：任何一次 saveCredential
 * 都会把磁盘覆盖成空表，且若加密恰好不可用，写出去的还是明文 —— 凭证就此永久丢失。
 * 故置位后 saveToDisk 直接拒绝写入。用户主动登出（clearCredential）会重置该标记：
 * 那是明确的清空意图，必须允许覆盖，否则用户想清都清不掉。
 */
let loadFailed = false

/** 内存态：providerKey → 凭据 JSON 对象 */
const store = new Map<CredProviderKey, ProviderCredentials>()
let loaded = false

type ChangeCb = () => void
const listeners = new Set<ChangeCb>()

export function onCredentialsChange(cb: ChangeCb): () => void {
  listeners.add(cb)
  return () => listeners.delete(cb)
}
function emitChange(): void {
  for (const cb of listeners) cb()
}

function filePath(): string {
  return appDataPath('credentials.bin')
}

/** 记一次读取失败并返回空 store —— 绝不静默当成「没有凭证」。 */
function failLoad(reason: string, detail?: unknown): Record<string, ProviderCredentials> {
  loadFailed = true
  const extra = detail instanceof Error ? detail.message : detail == null ? '' : String(detail)
  console.error(
    `[credentials] ${reason}${extra ? `：${extra}` : ''}；已进入保护模式，后续写入将被拒绝，以免覆盖磁盘上原有的凭证`
  )
  return {}
}

/** 按魔数区分新旧格式并取出载荷文本；任何一步失败都抛错，由 loadFromDisk 转成 failLoad。 */
function decodePayload(raw: Buffer): string {
  if (raw.length >= HEADER_SIZE && raw.subarray(0, 4).equals(MAGIC)) {
    const version = raw[5]
    if (version !== FORMAT_VERSION) throw new Error(`不支持的凭证文件版本 ${version}`)
    const body = raw.subarray(HEADER_SIZE)
    if ((raw[4] & FLAG_ENCRYPTED) !== 0) {
      if (!safeStorage.isEncryptionAvailable()) throw new Error('系统加密不可用，无法解密该凭证文件')
      return safeStorage.decryptString(body)
    }
    return body.toString('utf-8')
  }
  // 旧文件没有头：沿用既有规则（有 safeStorage 就按密文解，否则当明文读）。
  return safeStorage.isEncryptionAvailable()
    ? safeStorage.decryptString(raw)
    : raw.toString('utf-8')
}

function loadFromDisk(): Record<string, ProviderCredentials> {
  let raw: Buffer
  try {
    raw = readFileSync(filePath())
  } catch (e) {
    // 文件不存在＝首次运行，是正常的空状态；其它 IO 错误才按读取失败处理。
    if ((e as { code?: string }).code === 'ENOENT') return {}
    return failLoad('读取凭证文件失败', e)
  }
  // saveToDisk 至少写 HEADER_SIZE 字节头，空文件只能是截断/损坏。
  if (raw.length === 0) return failLoad('凭证文件为空')
  try {
    const parsed: unknown = JSON.parse(decodePayload(raw))
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('内容不是 JSON 对象')
    }
    return parsed as Record<string, ProviderCredentials>
  } catch (e) {
    return failLoad('解析凭证文件失败', e)
  }
}

function saveToDisk(): void {
  if (loadFailed) {
    const msg = '读取凭证文件失败，为避免覆盖已有凭证，本次不写入'
    console.error(`[credentials] ${msg}`)
    throw new Error(msg)
  }
  const path = filePath()
  const dir = appDataPath()
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  const obj: Record<string, ProviderCredentials> = {}
  for (const [k, v] of store) obj[k] = v
  const text = JSON.stringify(obj)
  const encrypted = safeStorage.isEncryptionAvailable()
  const body = encrypted ? safeStorage.encryptString(text) : Buffer.from(text, 'utf-8')
  const header = Buffer.alloc(HEADER_SIZE)
  MAGIC.copy(header, 0)
  header[4] = encrypted ? FLAG_ENCRYPTED : 0
  header[5] = FORMAT_VERSION
  const tmp = `${path}.tmp`
  // 明文载荷必须限权：同一台机器上的其它账户不该读得到音乐源凭证。
  writeFileSync(tmp, Buffer.concat([header, body]), { mode: 0o600 })
  renameSync(tmp, path)
}

function ensureLoaded(): void {
  if (loaded) return
  const obj = loadFromDisk()
  for (const k of KEYS) {
    if (obj[k]) store.set(k, obj[k])
  }
  loaded = true
}

/** 把内存态注入到对应 provider（启动、登录、登出后调用）。对应 applyToProviders。 */
function applyToProvider(key: CredProviderKey): void {
  const p = getProvider(key)
  if (p) p.credentials = store.get(key) ?? null
}

/** 启动时载入并注入所有 provider（在 registerIpc 后、创建窗口前调用）。 */
export function initCredentials(): void {
  ensureLoaded()
  for (const k of KEYS) applyToProvider(k)
}

/** 保存某平台凭据（登录成功时调用），持久化并注入 provider。 */
export function saveCredential(key: CredProviderKey, creds: ProviderCredentials): void {
  ensureLoaded()
  store.set(key, creds)
  saveToDisk()
  applyToProvider(key)
  emitChange()
}

/**
 * 清除某平台凭据（登出）。
 *
 * 这是用户主动发起的清空，属于明确意图，必须能落盘：先解除「读取失败保护」，
 * 否则磁盘文件一旦损坏，用户连清空都做不到。代价是清空后写入的是当前内存态
 * （此时为空表），这正是用户要的结果。
 */
export function clearCredential(key: CredProviderKey): void {
  ensureLoaded()
  loadFailed = false
  store.delete(key)
  saveToDisk()
  applyToProvider(key)
  emitChange()
}

/** 读取某平台当前凭据（null 表示未登录）。 */
export function getCredential(key: CredProviderKey): ProviderCredentials | null {
  ensureLoaded()
  return store.get(key) ?? null
}

/** 已登录的平台 key 列表。 */
export function loggedInKeys(): CredProviderKey[] {
  ensureLoaded()
  return KEYS.filter((k) => store.has(k))
}
