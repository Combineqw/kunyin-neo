import { createHash, randomUUID } from 'node:crypto'
import { mkdir, open, rename, unlink } from 'node:fs/promises'
import { dirname, extname } from 'node:path'
import {
  QUALITY_IDS,
  type CustomMusicSource,
  type CustomSourceSelection,
  type CustomSourceState,
  type CustomSourceValidation,
  type MediaInfoResult,
  type MusicItem
} from '@common'
import { buildHttpSourceRequest, parseHttpSourceResponse } from './httpCodec'

const MAX_FILE = 1024 * 1024
const MAX_REGISTRY = 40 * MAX_FILE
const PLATFORMS = ['kg', 'kw', 'qq', 'wy', 'qqc', 'joox']

class SourceRequestError extends Error {}

interface SourceRecord extends CustomMusicSource {
  endpoint?: string
  script?: string
}
interface Registry {
  schemaVersion: 1
  revision: number
  activeId: string | null
  items: SourceRecord[]
}
interface LxInfo {
  name: string
  version: string
  sources: string[]
}
interface Dependencies {
  filePath: () => string
  fetch: (input: string, init: RequestInit) => Promise<Response>
  inspect: (script: string) => Promise<string>
  resolveScript: (
    script: string,
    source: string,
    musicInfo: unknown,
    quality: string
  ) => Promise<string>
}
export interface SourceContext {
  key: string
  revision: number
  source: SourceRecord | null
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}
function shortText(value: unknown, limit: number, field: string): string {
  if (
    typeof value !== 'string' ||
    !value.trim() ||
    value.length > limit ||
    Array.from(value).some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)
  ) {
    throw new Error(`${field}为空、过长或包含控制字符`)
  }
  return value.trim()
}
function endpoint(value: unknown): string {
  const address = shortText(value, 4096, '接口地址')
  let url: URL
  try {
    url = new URL(address)
  } catch {
    throw new Error('请输入完整的 HTTPS 地址')
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.hash) {
    throw new Error('音源接口仅允许 HTTPS，不能包含内嵌账号密码或片段')
  }
  return url.href
}
function platforms(value: unknown): string[] {
  if (
    !Array.isArray(value) ||
    !value.length ||
    value.length > PLATFORMS.length ||
    value.some((s) => typeof s !== 'string' || !PLATFORMS.includes(s)) ||
    new Set(value).size !== value.length
  ) {
    throw new Error('sources 需从 kg/kw/qq/wy/qqc/joox 中选择至少一个平台，且不能重复')
  }
  return [...value]
}
function identifier(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(value))
    throw new Error('音源 ID 只能包含 1–80 位字母、数字、横线或下划线')
  return value
}
async function readFileLimited(filePath: string, limit: number): Promise<Buffer> {
  const handle = await open(filePath, 'r')
  try {
    const chunks: Buffer[] = []
    let total = 0
    for (;;) {
      const chunk = Buffer.alloc(Math.min(64 * 1024, limit + 1 - total))
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, null)
      if (!bytesRead) return Buffer.concat(chunks, total)
      total += bytesRead
      if (total > limit) throw new Error(`文件超过 ${Math.round(limit / MAX_FILE)} MiB 限制`)
      chunks.push(chunk.subarray(0, bytesRead))
    }
  } finally {
    await handle.close()
  }
}
function decode(bytes: Uint8Array): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes).replace(/^\uFEFF/, '')
  } catch {
    throw new Error('音源文件必须是 UTF-8 编码')
  }
}

/** Maps real provider metadata, including per-quality Kugou hashes, to LX musicInfo. */
export function toLxMusicInfo(item: MusicItem): Record<string, unknown> {
  const qualitys: Record<string, unknown> = {}
  const types: unknown[] = []
  for (const [key, value] of Object.entries(item.qualities ?? {})) {
    const type = key === 'hires' ? 'flac24bit' : key
    const quality = {
      type,
      size: value.displaySize ?? '',
      sizeBytes: value.filesize,
      hash: value.hash,
      bitrate: value.bitrate,
      mediaInfo: value.mediaInfo
    }
    qualitys[type] = quality
    types.push(quality)
  }
  const seconds = Math.floor(item.duration / 1000)
  return {
    ...item,
    source: item.type === 'qq' ? 'tx' : item.type,
    name: item.title,
    singer: item.artist,
    albumName: item.album,
    songmid: item.type === 'qq' ? item.mid : item.id,
    strMediaMid: item.type === 'qq' ? item.mediaMid : undefined,
    interval: `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`,
    _qualitys: qualitys,
    types
  }
}

export class CustomSourceService {
  private data: Registry | null = null
  private loading: Promise<Registry> | null = null
  private mutations: Promise<unknown> = Promise.resolve()
  private activeTasks = 0

  constructor(private readonly deps: Dependencies) {}

  private async load(): Promise<Registry> {
    if (this.data) return this.data
    if (this.loading) return this.loading
    this.loading = (async () => {
      let bytes: Buffer
      try {
        bytes = await readFileLimited(this.deps.filePath(), MAX_REGISTRY)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          return (this.data = { schemaVersion: 1, revision: 0, activeId: null, items: [] })
        }
        throw error
      }
      let value: unknown
      try {
        value = JSON.parse(decode(bytes))
      } catch {
        throw new Error('音源设置已损坏，请先备份并修复 music-sources.json；未自动重置')
      }
      if (
        !record(value) ||
        value.schemaVersion !== 1 ||
        !Number.isSafeInteger(value.revision) ||
        (value.revision as number) < 0 ||
        !Array.isArray(value.items) ||
        value.items.length > 32 ||
        !(value.activeId === null || typeof value.activeId === 'string')
      ) {
        throw new Error('音源设置版本或结构无效，未自动重置')
      }
      const items: SourceRecord[] = value.items.map((item) => {
        if (
          !record(item) ||
          !['http', 'lx'].includes(String(item.kind)) ||
          typeof item.enabled !== 'boolean'
        )
          throw new Error('音源记录无效')
        const common = {
          id: identifier(item.id),
          name: shortText(item.name, 80, '音源名称'),
          version: shortText(item.version, 80, '版本'),
          sources: platforms(item.sources),
          enabled: item.enabled
        }
        if (item.kind === 'http')
          return { ...common, kind: 'http', endpoint: endpoint(item.endpoint) }
        if (
          typeof item.script !== 'string' ||
          !item.script.trim() ||
          Buffer.byteLength(item.script) > MAX_FILE
        )
          throw new Error('保存的 LX 脚本无效或过大')
        return { ...common, kind: 'lx', script: item.script }
      })
      if (
        new Set(items.map((s) => s.id)).size !== items.length ||
        (value.activeId !== null && !items.some((s) => s.id === value.activeId && s.enabled))
      )
        throw new Error('当前音源设置无效，请修复重复 ID 或失效的选择')
      this.data = {
        schemaVersion: 1,
        revision: value.revision as number,
        activeId: value.activeId as string | null,
        items
      }
      return this.data
    })()
    try {
      return await this.loading
    } finally {
      this.loading = null
    }
  }

  private snapshot(data: Registry): CustomSourceState {
    return {
      revision: data.revision,
      activeId: data.activeId,
      items: data.items.map(({ id, name, version, kind, sources, enabled }) => ({
        id,
        name,
        version,
        kind,
        sources: [...sources],
        enabled
      }))
    }
  }
  async list(): Promise<CustomSourceState> {
    return this.snapshot(await this.load())
  }

  currentKey(): string {
    return `music-source-v1:${this.data?.revision ?? 0}:${this.data?.activeId ?? 'builtin'}`
  }

  isUsingCustomSource(): boolean {
    return this.data?.activeId != null
  }

  async context(): Promise<SourceContext> {
    const data = await this.load()
    const source = data.items.find((s) => s.id === data.activeId) ?? null
    // load() may resume after a mutation commits; keep identity and source on one snapshot.
    return {
      key: `music-source-v1:${data.revision}:${data.activeId ?? 'builtin'}`,
      revision: data.revision,
      source: source ? structuredClone(source) : null
    }
  }

  async validate(
    item: MusicItem,
    quality: string,
    expected: CustomSourceSelection
  ): Promise<CustomSourceValidation> {
    const context = await this.context()
    const changed = (): CustomSourceValidation => ({
      status: 'changed',
      reason: '当前音源已变化，请重新验证'
    })
    if (!matchesSourceSelection(context, expected)) return changed()
    if (
      !item ||
      !context.source?.sources.includes(item.type) ||
      !QUALITY_IDS.some((id) => id === quality)
    ) {
      return { status: 'failed', reason: '请选择当前音源支持的在线歌曲和有效音质' }
    }
    try {
      await this.resolve(context, item, quality)
      return this.currentKey() === context.key ? { status: 'resolved' } : changed()
    } catch (error) {
      if (this.currentKey() !== context.key) return changed()
      const reason = error instanceof Error ? error.message : '解析失败，请重试'
      return {
        status: 'failed',
        reason: reason.replace(/https?:\/\/\S+/gi, '[已隐藏的地址]').slice(0, 240)
      }
    }
  }

  private mutate(operation: (data: Registry) => Promise<void> | void): Promise<CustomSourceState> {
    const task = this.mutations.then(async () => {
      const data = structuredClone(await this.load())
      await operation(data)
      if (!Number.isSafeInteger(data.revision + 1)) throw new Error('音源设置版本计数超出范围')
      data.revision++
      const bytes = Buffer.from(JSON.stringify(data, null, 2))
      if (bytes.length > MAX_REGISTRY) throw new Error('音源设置超过 40 MiB，请先移除不用的音源')
      const filePath = this.deps.filePath()
      await mkdir(dirname(filePath), { recursive: true })
      const temporary = `${filePath}.${randomUUID()}.tmp`
      try {
        const file = await open(temporary, 'wx', 0o600)
        try {
          await file.writeFile(bytes)
          await file.sync()
        } finally {
          await file.close()
        }
        await rename(temporary, filePath)
      } catch (error) {
        await unlink(temporary).catch(() => undefined)
        throw error
      }
      this.data = data
      return this.snapshot(data)
    })
    this.mutations = task.catch(() => undefined)
    return task
  }

  private async sourceFromBytes(bytes: Uint8Array, isScript: boolean): Promise<SourceRecord> {
    if (bytes.length > MAX_FILE) throw new Error('音源文件不能超过 1 MiB')
    const text = decode(bytes)
    if (isScript) {
      const info = JSON.parse(await this.boundedTask(() => this.deps.inspect(text))) as LxInfo
      return {
        id: `lx-${createHash('sha256').update(text).digest('hex').slice(0, 24)}`,
        name: shortText(info.name, 80, '音源名称'),
        version: shortText(info.version || '未标注', 80, '版本'),
        kind: 'lx',
        sources: platforms(info.sources),
        enabled: false,
        script: text
      }
    }
    let raw: unknown
    try {
      raw = JSON.parse(text)
    } catch {
      throw new Error('HTTP 音源 JSON 无效')
    }
    if (
      !record(raw) ||
      raw.schemaVersion !== 1 ||
      Object.keys(raw).some(
        (k) => !['schemaVersion', 'id', 'name', 'version', 'endpoint', 'sources'].includes(k)
      )
    )
      throw new Error('HTTP 音源需要 schemaVersion: 1 及 id/name/version/endpoint/sources 字段')
    return {
      id: identifier(raw.id),
      name: shortText(raw.name, 80, '音源名称'),
      version: shortText(raw.version, 80, '版本'),
      kind: 'http',
      endpoint: endpoint(raw.endpoint),
      sources: platforms(raw.sources),
      enabled: false
    }
  }

  private append(data: Registry, source: SourceRecord): void {
    if (data.items.length >= 32) throw new Error('最多保存 32 个音源，请先移除不用的音源')
    if (data.items.some((s) => s.id === source.id))
      throw new Error('该音源 ID 已存在，请先移除旧版后再导入')
    data.items.push(source)
  }
  async importFile(filePath: string): Promise<CustomSourceState> {
    if (typeof filePath !== 'string') throw new Error('音源文件路径无效')
    const extension = extname(filePath).toLowerCase()
    if (!['.js', '.json'].includes(extension)) throw new Error('请选择 .js 或 .json 音源文件')
    const source = await this.sourceFromBytes(
      await readFileLimited(filePath, MAX_FILE),
      extension === '.js'
    )
    return this.mutate((data) => this.append(data, source))
  }
  async importUrl(address: string): Promise<CustomSourceState> {
    const url = endpoint(address)
    const bytes = await this.request(url)
    // Download routes often have no file extension. Trust bounded UTF-8 content,
    // then retain strict JSON validation or the actual LX initialization check.
    const text = decode(bytes).trimStart()
    const header = /^\/\*([\s\S]*?)\*\//.exec(text)?.[1]
    const isScript = header !== undefined && /^\s*\**\s*@name\s+/m.test(header)
    if (!isScript && !text.startsWith('{') && !text.startsWith('[')) {
      if (text.startsWith('<'))
        throw new Error('链接返回的是网页或 HTML，不是音源文件；请使用脚本或配置的直接下载链接')
      throw new Error('链接内容不是受支持的 LX 音源脚本或 HTTP 音源 JSON，请检查直接下载链接')
    }
    const source = await this.sourceFromBytes(bytes, isScript)
    return this.mutate((data) => this.append(data, source))
  }
  async addHttp(name: string, address: string): Promise<CustomSourceState> {
    const url = endpoint(address)
    const pathname = new URL(url).pathname
    if (/\.m?js$/i.test(pathname) || /(?:^|\/)scripts?\/lx\/?$/i.test(pathname))
      throw new Error(
        '这个地址看起来是 LX 脚本下载链接，请使用“通过 HTTPS 地址导入”；HTTP 音源需要返回 JSON 的 POST 解析接口'
      )
    const source = await this.sourceFromBytes(
      Buffer.from(
        JSON.stringify({
          schemaVersion: 1,
          id: `http-${createHash('sha256').update(url).digest('hex').slice(0, 24)}`,
          name,
          version: '1.0.0',
          endpoint: url,
          sources: PLATFORMS
        })
      ),
      false
    )
    return this.mutate((data) => this.append(data, source))
  }
  setActive(id: string | null): Promise<CustomSourceState> {
    return this.mutate((data) => {
      if (id !== null) {
        identifier(id)
        const source = data.items.find((s) => s.id === id)
        if (!source) throw new Error('音源不存在')
        source.enabled = true
      }
      data.activeId = id
    })
  }
  setEnabled(id: string, enabled: boolean): Promise<CustomSourceState> {
    return this.mutate((data) => {
      identifier(id)
      if (typeof enabled !== 'boolean') throw new Error('启用状态无效')
      const source = data.items.find((s) => s.id === id)
      if (!source) throw new Error('音源不存在')
      source.enabled = enabled
      if (!enabled && data.activeId === id) data.activeId = null
    })
  }
  remove(id: string): Promise<CustomSourceState> {
    return this.mutate((data) => {
      identifier(id)
      if (!data.items.some((s) => s.id === id)) throw new Error('音源不存在')
      data.items = data.items.filter((s) => s.id !== id)
      if (data.activeId === id) data.activeId = null
    })
  }

  private async boundedTask<T>(work: () => Promise<T>): Promise<T> {
    if (this.activeTasks >= 2) throw new Error('音源解析正在忙，请稍后重试')
    this.activeTasks++
    try {
      return await work()
    } finally {
      this.activeTasks--
    }
  }

  private async request(address: string, body?: Record<string, unknown>): Promise<Uint8Array> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 12_000)
    try {
      const response = await this.deps.fetch(address, {
        method: body ? 'POST' : 'GET',
        headers: body ? { 'Content-Type': 'application/json', Accept: 'application/json' } : {},
        body: body ? JSON.stringify(body) : undefined,
        redirect: 'manual',
        credentials: 'omit',
        cache: 'no-store',
        signal: controller.signal
      })
      if (response.status !== 200) {
        await response.body?.cancel().catch(() => undefined)
        const subject = body ? 'HTTP 解析接口' : '音源下载链接'
        if (response.status === 404)
          throw new SourceRequestError(
            `${subject}返回 HTTP 404（地址或接口路径不存在）` +
              (body ? '；若这是 LX 脚本下载链接，请使用“通过 HTTPS 地址导入”' : '')
          )
        if (response.status === 401 || response.status === 403)
          throw new SourceRequestError(
            `${subject}返回 HTTP ${response.status}（访问被拒绝，请检查链接有效期或服务访问权限）`
          )
        if (response.status >= 300 && response.status < 400)
          throw new SourceRequestError(
            `${subject}返回 HTTP ${response.status}（需要直接返回 200；不接受重定向，请使用直链）`
          )
        throw new SourceRequestError(`${subject}返回 HTTP ${response.status}（需要 HTTP 200）`)
      }
      const reader = response.body?.getReader()
      if (!reader) throw new SourceRequestError('音源接口返回空响应')
      const chunks: Uint8Array[] = []
      let size = 0
      try {
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          size += value.length
          if (size > MAX_FILE) throw new SourceRequestError('音源响应超过 1 MiB 限制')
          chunks.push(value)
        }
      } finally {
        await reader.cancel().catch(() => undefined)
      }
      return Buffer.concat(chunks, size)
    } catch (error) {
      if (controller.signal.aborted) throw new Error('音源请求超时，请检查接口后重试')
      if (error instanceof SourceRequestError) throw error
      throw new Error('音源网络请求失败，请检查网络、服务状态或链接是否有效')
    } finally {
      clearTimeout(timer)
    }
  }

  async resolve(
    context: SourceContext,
    item: MusicItem,
    quality: string
  ): Promise<MediaInfoResult> {
    const source = context.source
    if (!source) throw new Error('未选择自定义音源')
    if (!source.sources.includes(item.type))
      throw new Error(`音源「${source.name}」不支持 ${item.type}，请切换音源或恢复内建`)
    return this.boundedTask(async () => {
      try {
        let address: string
        let encryptionInfo: MediaInfoResult['encryptionInfo']
        let expire = 0
        if (source.kind === 'lx') {
          address = await this.deps.resolveScript(
            source.script!,
            item.type,
            toLxMusicInfo(item),
            quality
          )
        } else {
          const bytes = await this.request(source.endpoint!, buildHttpSourceRequest(item, quality))
          const response = await parseHttpSourceResponse(bytes)
          address = response.playUrl
          expire = response.expire
          encryptionInfo = response.encryptionInfo
        }
        const url = new URL(address)
        if (
          !['http:', 'https:'].includes(url.protocol) ||
          url.username ||
          url.password ||
          address.length > 8192
        )
          throw new Error('音源返回的播放地址无效')
        return {
          source: item.type,
          isSuccess: true,
          playUrl: url.href,
          quality,
          expire,
          musicItem: item,
          encryptionInfo
        }
      } catch (error) {
        const reason = error instanceof Error ? error.message : '解析失败'
        throw new Error(`音源「${source.name}」：${reason.slice(0, 256)}`)
      }
    })
  }
}

export function matchesSourceSelection(
  context: SourceContext,
  expected: CustomSourceSelection
): boolean {
  return (
    typeof expected?.id === 'string' &&
    Number.isSafeInteger(expected.revision) &&
    context.revision === expected.revision &&
    context.source?.id === expected.id &&
    context.source.enabled
  )
}
