/**
 * 歌词净化规则模块（/app/lyricRules）—— 对齐上游 v1.1.3+ lyricRules 模块。
 *
 * - 数据源：GET /app/lyricRules（带当前 hash 做增量；not_modified 视为未变化），经加密信封，握手失败允许明文；
 * - 本地缓存 data/lyric_rules.json（{hash, version, updated_at, data}），启动即读，拉取失败保持现状；
 * - 规则文档的结构校验与默认规则由 Rust core（aurora-core::lyric_rules）负责：writeCache 前调用 N-API
 *   `lyricRulesInspect` 确认可解析；缺导出时按 JSON 形状兜底；
 * - 规则变化时向全部渲染窗口广播 LYRIC_RULES_UPDATED（渲染层据此重解析当前歌词）。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { IpcChannels as IPC } from '@common'
import type { LyricRulesComputeOp, LyricRulesDocument, LyricRulesSnapshot } from '@common'
import { appApiGetJson } from '../../net/appApi'
import { appDataPath } from '../../core/paths'
import { appEvent } from '../../core/events'
import { handle, sendToAllRenderers } from '../../ipc/helpers'
import {
  nativeLyricRulesCleanAnnotation,
  nativeLyricRulesInspect,
  nativeLyricRulesStripMeta,
  nativeLyricRulesStripPlaceholders
} from '../../native/bridge-runtime.js'
import { inspectReportAcceptable } from './inspect'

const CACHE_FILE = 'lyric_rules.json'
const STARTUP_FETCH_DELAY_MS = 600
const FETCH_TIMEOUT_MS = 8000

interface CachedDoc {
  hash?: unknown
  version?: unknown
  updated_at?: unknown
  data?: unknown
}

let currentSnapshot: LyricRulesSnapshot = { hash: '', version: 0, updatedAt: 0, rules: null }
let inflight: Promise<LyricRulesSnapshot> | null = null
let startupScheduled = false

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}

function asPercentInt(v: unknown, fallback: number): number {
  return typeof v === 'number' && Number.isFinite(v) ? Math.max(0, Math.round(v)) : fallback
}

function validRulesDoc(data: unknown): data is LyricRulesDocument {
  return isRecord(data) && isRecord(data.clean) && isRecord(data.creator) && isRecord(data.text)
}

function cloneSnapshot(): LyricRulesSnapshot {
  return {
    hash: currentSnapshot.hash,
    version: currentSnapshot.version,
    updatedAt: currentSnapshot.updatedAt,
    rules: currentSnapshot.rules ? (JSON.parse(JSON.stringify(currentSnapshot.rules)) as LyricRulesDocument) : null
  }
}

function parseCached(raw: unknown): LyricRulesSnapshot | null {
  if (!isRecord(raw)) return null
  const doc = raw as CachedDoc
  if (!validRulesDoc(doc.data)) return null
  return {
    hash: typeof doc.hash === 'string' ? doc.hash.trim() : '',
    version: asPercentInt(doc.version, 1),
    updatedAt: asPercentInt(doc.updated_at, 0),
    rules: doc.data
  }
}

function loadCache(): void {
  try {
    const file = appDataPath(CACHE_FILE)
    if (!existsSync(file)) return
    const parsed = JSON.parse(readFileSync(file, 'utf-8')) as unknown
    const cached = parseCached(parsed)
    if (cached) {
      currentSnapshot = cached
      console.info('[lyricRules] 已加载本地歌词净化规则缓存', {
        version: cached.version,
        hash: cached.hash.slice(0, 12)
      })
    }
  } catch (error) {
    console.warn('[lyricRules] 读取歌词净化规则缓存失败，使用内置默认规则', error)
  }
}

function saveCache(rawEnvelope: Record<string, unknown>): void {
  try {
    const dir = appDataPath()
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
    const file = appDataPath(CACHE_FILE)
    const tmp = `${file}.tmp`
    const payload = {
      hash: typeof rawEnvelope.hash === 'string' ? rawEnvelope.hash : currentSnapshot.hash,
      version: rawEnvelope.version ?? currentSnapshot.version,
      updated_at: rawEnvelope.updated_at ?? currentSnapshot.updatedAt,
      data: rawEnvelope.data
    }
    writeFileSync(tmp, JSON.stringify(payload), 'utf-8')
    renameSync(tmp, file)
  } catch (error) {
    console.warn('[lyricRules] 保存歌词净化规则缓存失败', error)
  }
}

/** 规则文档能否被 Rust lyric_rules 解析（缺 N-API 时只按形状判断；判定逻辑见 ./inspect）。 */
function inspectRules(doc: LyricRulesDocument): boolean {
  try {
    return inspectReportAcceptable(nativeLyricRulesInspect(JSON.stringify(doc)))
  } catch {
    return false
  }
}

interface ParsedResponse {
  notModified: boolean
  hash: string
  version: number
  updatedAt: number
  rules: LyricRulesDocument | null
}

function parseResponse(raw: unknown): ParsedResponse | null {
  if (!isRecord(raw)) return null
  if (String(raw.code ?? '') !== '200') return null
  const notModified = raw.not_modified === true
  const hash = typeof raw.hash === 'string' ? raw.hash.trim() : ''
  const version = asPercentInt(raw.version, 1)
  const updatedAt = asPercentInt(raw.updated_at, 0)
  if (notModified) return { notModified: true, hash, version, updatedAt, rules: null }
  if (!validRulesDoc(raw.data)) return null
  return { notModified: false, hash, version, updatedAt, rules: raw.data }
}

async function fetchLyricRules(silent = true): Promise<LyricRulesSnapshot> {
  if (!inflight) {
    inflight = (async () => {
      const path = currentSnapshot.hash
        ? `/app/lyricRules?hash=${encodeURIComponent(currentSnapshot.hash)}`
        : '/app/lyricRules'
      const raw = await appApiGetJson<unknown>(path, {
        allowPlaintextFallback: true,
        timeout: FETCH_TIMEOUT_MS
      })
      const parsed = parseResponse(raw)
      if (!parsed) throw new Error('歌词净化规则响应格式无效')
      if (parsed.notModified) {
        if (parsed.hash && parsed.hash !== currentSnapshot.hash) {
          currentSnapshot = { ...currentSnapshot, hash: parsed.hash }
        }
        return cloneSnapshot()
      }
      if (!parsed.rules) throw new Error('歌词净化规则响应缺少 rules 数据')
      const changed = parsed.hash !== currentSnapshot.hash || !currentSnapshot.rules
      if (!inspectRules(parsed.rules)) throw new Error('歌词净化规则无法被解析')
      currentSnapshot = {
        hash: parsed.hash,
        version: parsed.version,
        updatedAt: parsed.updatedAt,
        rules: parsed.rules
      }
      if (isRecord(raw)) saveCache(raw)
      console.info('[lyricRules] 已同步远端歌词净化规则', {
        version: parsed.version,
        hash: parsed.hash.slice(0, 12)
      })
      if (changed) sendToAllRenderers(IPC.LYRIC_RULES_UPDATED, cloneSnapshot())
      return cloneSnapshot()
    })().finally(() => {
      inflight = null
    })
  }
  try {
    return await inflight
  } catch (error) {
    console.warn('[lyricRules] 拉取远端歌词净化规则失败，保持现有规则', error instanceof Error ? error.message : error)
    if (!silent) throw error
    return cloneSnapshot()
  }
}

const DEFAULT_JSON = ''

function computeLyric(
  op: LyricRulesComputeOp,
  rulesJson: string,
  text: string,
  dropCredits = false
): string | null {
  try {
    if (op === 'stripMeta') return nativeLyricRulesStripMeta(rulesJson, text, dropCredits === true)
    if (op === 'cleanAnnotation') return nativeLyricRulesCleanAnnotation(rulesJson, text)
    if (op === 'stripPlaceholders') return nativeLyricRulesStripPlaceholders(rulesJson, text)
    return null
  } catch (error) {
    console.warn('[lyricRules] Rust 计算歌词清洗失败', error instanceof Error ? error.message : error)
    return null
  }
}

export function registerLyricRulesModule(): void {
  loadCache()
  handle(IPC.LYRIC_RULES_GET, () => cloneSnapshot())
  handle(IPC.LYRIC_RULES_REFRESH, () => fetchLyricRules(false))
  handle(
    IPC.LYRIC_RULES_COMPUTE,
    (op: LyricRulesComputeOp, rulesJson: string, text: string, dropCredits?: boolean): string | null => {
      if (typeof op !== 'string' || typeof text !== 'string') return null
      const rules = typeof rulesJson === 'string' ? rulesJson : DEFAULT_JSON
      return computeLyric(op, rules, text, dropCredits === true)
    }
  )

  if (startupScheduled) return
  startupScheduled = true
  appEvent.on('main-window-created', (win) => {
    win.webContents.once('did-finish-load', () => {
      const timer = setTimeout(() => {
        void fetchLyricRules(true)
      }, STARTUP_FETCH_DELAY_MS)
      timer.unref?.()
    })
  })
}
