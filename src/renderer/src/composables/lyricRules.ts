/**
 * 歌词净化规则（上游 v1.1.3+ `/app/lyricRules`）的渲染层接入：
 * - 规则计算以 Rust 为准：N-API `lyricRulesStripMeta` / `lyricRulesCleanAnnotation` /
 *   `lyricRulesStripPlaceholders` / `lyricRulesDefaultJson` / `lyricRulesInspect`（经主进程 IPC `lyricRules.compute` 转发）；
 * - 旧 `.node` 缺导出或 IPC 失败时回退到本文件里的 TS 参考实现（与 Rust 同口径，parity 测试对拍）；
 * - `initLyricRulesSync()` 订阅 `window.api.lyricRules`，规则哈希变化时更新 `lyricRulesVersion`，播放页/桌面歌词据此重解析当前歌词。
 */
import { ref, type Ref } from 'vue'
import type { LyricRulesSnapshot } from '@common'
import {
  DEFAULT_CREATOR_EN,
  DEFAULT_CREATOR_FUZZY,
  DEFAULT_CREATOR_ZH,
  DEFAULT_CREDIT_PATTERNS,
  DEFAULT_CREDIT_PREFIX_PATTERNS,
  DEFAULT_EXACT_KEYWORD_TAIL,
  DEFAULT_FUZZY_RULES,
  DEFAULT_NOISE_PATTERNS,
  DEFAULT_PLACEHOLDER_PATTERNS
} from '../lyric/lyricRulesDefaults'

export interface LyricRuleSet {
  clean: {
    mode: 'exact' | 'fuzzy'
    exactCheck: number
    firstLineWithMusicInfo: boolean
    fuzzyKeywords: string[]
    exactKeywords: string[]
    patterns: string[]
  }
  creator: {
    mode: 'exact' | 'fuzzy'
    exactCheck: number
    split: string
    replace: boolean
    fuzzyPatterns: string[]
    zhPatterns: string[]
    enPatterns: string[]
    extraPatterns: string[]
  }
  text: {
    noisePatterns: string[]
    creditPatterns: string[]
    creditPrefixPatterns: string[]
    placeholderPatterns: string[]
  }
}

export interface CompiledLyricRules {
  cleanFuzzy: RegExp[]
  cleanExact: RegExp[]
  cleanExactCheck: number
  firstLineWithMusicInfo: boolean
  creatorFuzzy: RegExp[]
  creatorExact: RegExp[]
  creatorExactCheck: number
  creatorSplit: string
  creatorReplace: boolean
  noisePatterns: RegExp[]
  creditPatterns: RegExp[]
  creditPrefixPatterns: RegExp[]
  placeholderPatterns: RegExp[]
  skipped: string[]
}

export type LyricRulesComputeOp = 'stripMeta' | 'cleanAnnotation' | 'stripPlaceholders'

// ───────────────────────── TS 参考实现（Rust 不可用时回退；与 aurora-core::lyric_rules 同口径） ─────────────────────────

function asMode(value: unknown): 'exact' | 'fuzzy' {
  return typeof value === 'string' && value.trim().toLowerCase() === 'fuzzy' ? 'fuzzy' : 'exact'
}
function asPercent(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.max(0, Math.min(100, Math.round(value)))
    : fallback
}
function strings(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const out: string[] = []
  for (const item of value) {
    if (typeof item !== 'string') continue
    const trimmed = item.trim()
    if (trimmed) out.push(trimmed)
  }
  return out
}

export function defaultRuleSet(): LyricRuleSet {
  return {
    clean: {
      mode: 'exact',
      exactCheck: 40,
      firstLineWithMusicInfo: true,
      fuzzyKeywords: [...DEFAULT_FUZZY_RULES],
      exactKeywords: [...DEFAULT_EXACT_KEYWORD_TAIL],
      patterns: []
    },
    creator: {
      mode: 'exact',
      exactCheck: 50,
      split: '/',
      replace: true,
      fuzzyPatterns: [...DEFAULT_CREATOR_FUZZY],
      zhPatterns: [...DEFAULT_CREATOR_ZH],
      enPatterns: [...DEFAULT_CREATOR_EN],
      extraPatterns: []
    },
    text: {
      noisePatterns: [...DEFAULT_NOISE_PATTERNS],
      creditPatterns: [...DEFAULT_CREDIT_PATTERNS],
      creditPrefixPatterns: [...DEFAULT_CREDIT_PREFIX_PATTERNS],
      placeholderPatterns: [...DEFAULT_PLACEHOLDER_PATTERNS]
    }
  }
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}

/**
 * 线上 `/app/lyricRules` 的 data 是蛇形字段（`fuzzy_keywords`、`exact_check`…），上游主进程
 * parseLyricRulesData 归一化为驼峰快照；这里两种写法都接受（蛇形优先），与 Rust parse_rule_set_json 同口径。
 */
function pick(source: Record<string, unknown>, snake: string, camel: string): unknown {
  return source[snake] !== undefined ? source[snake] : source[camel]
}

/** 解析规则文档（data）；缺 clean/creator/text 任一段返回 null（与上游 parseLyricRulesData 一致）。 */
export function parseRuleSet(raw: unknown): LyricRuleSet | null {
  if (!isRecord(raw)) return null
  if (!isRecord(raw.clean) || !isRecord(raw.creator) || !isRecord(raw.text)) return null
  const clean = raw.clean
  const creator = raw.creator
  const text = raw.text
  const splitRaw = typeof creator.split === 'string' ? creator.split.trim() : ''
  return {
    clean: {
      mode: asMode(clean.mode),
      exactCheck: asPercent(pick(clean, 'exact_check', 'exactCheck'), 40),
      firstLineWithMusicInfo: pick(clean, 'first_line_with_music_info', 'firstLineWithMusicInfo') !== false,
      fuzzyKeywords: strings(pick(clean, 'fuzzy_keywords', 'fuzzyKeywords')),
      exactKeywords: strings(pick(clean, 'exact_keywords', 'exactKeywords')),
      patterns: strings(clean.patterns)
    },
    creator: {
      mode: asMode(creator.mode),
      exactCheck: asPercent(pick(creator, 'exact_check', 'exactCheck'), 50),
      split: splitRaw || '/',
      replace: creator.replace !== false,
      fuzzyPatterns: strings(pick(creator, 'fuzzy_patterns', 'fuzzyPatterns')),
      zhPatterns: strings(pick(creator, 'zh_patterns', 'zhPatterns')),
      enPatterns: strings(pick(creator, 'en_patterns', 'enPatterns')),
      extraPatterns: strings(pick(creator, 'extra_patterns', 'extraPatterns'))
    },
    text: {
      noisePatterns: strings(pick(text, 'noise_patterns', 'noisePatterns')),
      creditPatterns: strings(pick(text, 'credit_patterns', 'creditPatterns')),
      creditPrefixPatterns: strings(pick(text, 'credit_prefix_patterns', 'creditPrefixPatterns')),
      placeholderPatterns: strings(pick(text, 'placeholder_patterns', 'placeholderPatterns'))
    }
  }
}

function escapeRegexLiteral(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function compileOne(source: string, skipped: string[], tag?: string): RegExp | null {
  try {
    return new RegExp(source, 'i')
  } catch {
    skipped.push((tag ? tag + ': ' : '') + source)
    return null
  }
}

function compilePatternList(patterns: string[], skipped: string[]): RegExp[] {
  const out: RegExp[] = []
  for (const raw of patterns) {
    const trimmed = raw.trim()
    if (!trimmed) continue
    const rx = compileOne(trimmed, skipped)
    if (rx) out.push(rx)
  }
  return out
}

/** 编译规则集（对应上游 compileRemoteRules + compilePatterns；非法正则跳过并记入 skipped）。 */
export function compileRuleSet(ruleSet: LyricRuleSet): CompiledLyricRules {
  const skipped: string[] = []
  const cleanFuzzyKeywords = ruleSet.clean.fuzzyKeywords
    .map((k) => compileOne(escapeRegexLiteral(k), skipped, 'clean.fuzzyKeywords'))
    .filter((r): r is RegExp => r !== null)
  const cleanExactKeywords = ruleSet.clean.exactKeywords
    .map((k) => compileOne(escapeRegexLiteral(k), skipped, 'clean.exactKeywords'))
    .filter((r): r is RegExp => r !== null)
  const cleanPatterns = compilePatternList(ruleSet.clean.patterns, skipped)
  const creatorFuzzy = compilePatternList(ruleSet.creator.fuzzyPatterns, skipped)
  const creatorZh = compilePatternList(ruleSet.creator.zhPatterns, skipped)
  const creatorEn = compilePatternList(ruleSet.creator.enPatterns, skipped)
  const creatorExtra = compilePatternList(ruleSet.creator.extraPatterns, skipped)
  return {
    cleanFuzzy: [...cleanFuzzyKeywords, ...cleanPatterns],
    cleanExact: [...cleanFuzzyKeywords, ...cleanExactKeywords, ...cleanPatterns],
    cleanExactCheck: ruleSet.clean.exactCheck,
    firstLineWithMusicInfo: ruleSet.clean.firstLineWithMusicInfo,
    creatorFuzzy: [...creatorFuzzy, ...creatorExtra],
    creatorExact: [...creatorFuzzy, ...creatorZh, ...creatorEn, ...creatorExtra],
    creatorExactCheck: ruleSet.creator.exactCheck,
    creatorSplit: ruleSet.creator.split,
    creatorReplace: ruleSet.creator.replace,
    noisePatterns: compilePatternList(ruleSet.text.noisePatterns, skipped),
    creditPatterns: compilePatternList(ruleSet.text.creditPatterns, skipped),
    creditPrefixPatterns: compilePatternList(ruleSet.text.creditPrefixPatterns, skipped),
    placeholderPatterns: compilePatternList(ruleSet.text.placeholderPatterns, skipped),
    skipped
  }
}

function testAny(patterns: RegExp[], text: string): boolean {
  for (const rx of patterns) {
    rx.lastIndex = 0
    if (rx.test(text)) return true
  }
  return false
}

/** 与上游 plainLyricBody 一致：剥 `<...>` 标签 → 折叠空白 → trim。 */
export function plainLyricBody(text: string): string {
  return text
    .replace(/<[^>]+>/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

/** 对应上游 LINE_PREFIX_RE = /^\s*((?:\[[^\]]+\])*)(.*)$/。 */
export function splitLinePrefix(line: string): [prefix: string, content: string] {
  const m = /^\s*((?:\[[^\]]+\])*)(.*)$/.exec(line)
  return m ? [m[1], m[2]] : ['', line.trimStart()]
}

export function compactCjkSpaces(text: string): string {
  return text.replace(/([\u3400-\u4dbf\u4e00-\u9fff])\s+(?=[\u3400-\u4dbf\u4e00-\u9fff])/g, '$1')
}

export function isNoiseContent(rules: CompiledLyricRules, text: string): boolean {
  return testAny(rules.noisePatterns, text)
}
export function isCreditContent(rules: CompiledLyricRules, text: string): boolean {
  const compact = compactCjkSpaces(text)
  return testAny(rules.creditPatterns, compact) || testAny(rules.creditPrefixPatterns, compact)
}

function stripMetaLinesTs(rules: CompiledLyricRules, lrc: string, dropCredits: boolean): string {
  if (!lrc.trim()) return lrc
  return lrc
    .split('\n')
    .map((raw) => {
      const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw
      const [prefix, content] = splitLinePrefix(line)
      const text = plainLyricBody(content)
      if (text && (isNoiseContent(rules, text) || (dropCredits && isCreditContent(rules, text)))) {
        return prefix
      }
      return line
    })
    .join('\n')
}

function stripPlaceholderLinesTs(rules: CompiledLyricRules, text: string): string {
  if (!text.trim()) return text
  return text
    .split('\n')
    .map((raw) => {
      const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw
      const [prefix, content] = splitLinePrefix(line)
      if (!prefix) return line
      const body = plainLyricBody(content)
      return body && testAny(rules.placeholderPatterns, body) ? prefix : line
    })
    .join('\n')
}

function isAnnotationEmptyTs(text: string): boolean {
  if (!text.trim()) return true
  return text.split('\n').every((raw) => {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw
    return plainLyricBody(splitLinePrefix(line)[1]) === ''
  })
}

export function cleanAnnotationTrackTs(rules: CompiledLyricRules, text: string): string {
  if (!text.trim()) return ''
  const cleaned = stripPlaceholderLinesTs(rules, stripMetaLinesTs(rules, text, true))
  return isAnnotationEmptyTs(cleaned) ? '' : cleaned
}

/** TS 参考入口：op 与 Rust N-API 三个函数一一对应。 */
export function computeTs(
  rules: CompiledLyricRules,
  op: LyricRulesComputeOp,
  text: string,
  dropCredits = false
): string {
  if (op === 'stripMeta') return stripMetaLinesTs(rules, text, dropCredits)
  if (op === 'stripPlaceholders') return stripPlaceholderLinesTs(rules, text)
  return cleanAnnotationTrackTs(rules, text)
}

// ───────────────────────── 运行时状态（规则快照 + 版本号） ─────────────────────────

/** 规则版本号：与上游同名，规则变化时自增，供 PlayerView / DesktopLyrics 监听后重解析当前歌词。 */
export const lyricRulesVersion: Ref<number> = ref(0)

let activeRuleSet: LyricRuleSet | null = null
let activeCompiled: CompiledLyricRules | null = null
let appliedHash = ''

function rulesFromSnapshot(snapshot: LyricRulesSnapshot | null | undefined): LyricRuleSet | null {
  if (!snapshot || !snapshot.rules) return null
  return parseRuleSet(snapshot.rules)
}

/** 用快照编译规则；hash 未变返回 false（对应上游 applyRemoteLyricRules）。 */
export function applyLyricRulesSnapshot(snapshot: LyricRulesSnapshot | null | undefined): boolean {
  if (!snapshot) return false
  if (snapshot.hash && snapshot.hash === appliedHash) return false
  const parsed = rulesFromSnapshot(snapshot)
  if (!parsed) return false
  activeRuleSet = parsed
  activeCompiled = compileRuleSet(parsed)
  appliedHash = snapshot.hash || '__applied__'
  lyricRulesVersion.value++
  return true
}

export function getActiveLyricRules(): CompiledLyricRules {
  return activeCompiled ?? (activeCompiled = compileRuleSet(defaultRuleSet()))
}

export function getActiveRuleSetHash(): string {
  return appliedHash
}

/** 从 `window.api.lyricRules` 拉取当前快照并应用；返回停止订阅函数。 */
export function initLyricRulesSync(): () => void {
  const api = typeof window !== 'undefined' ? window.api?.lyricRules : undefined
  if (!api) return () => {}
  void api
    .get()
    .then((snap) => {
      applyLyricRulesSnapshot(snap)
    })
    .catch(() => {})
  return api.onUpdated((snap) => {
    applyLyricRulesSnapshot(snap)
  })
}

/** 规则文档 JSON（空串表示使用默认规则）——传给主进程 compute 的 rulesJson。 */
export function activeRulesJson(): string {
  return activeRuleSet ? JSON.stringify(activeRuleSet) : ''
}

function rulesForCompute(): string {
  // 快照来自远端且编译有跳过时仍传原样规则：Rust 的编译跳过语义与 TS 相同，两边对拍保证一致
  return activeRulesJson()
}

export interface CleanedLyricTracks {
  original: string
  translate: string
  roman: string
}

export interface CleanTracksOptions {
  /** 是否走 Rust（默认 true）；测试或降级时可强制 TS */
  useNative?: boolean
}

/**
 * 主路径：主歌词剥噪声行（dropCredits=false），翻译/音轨做完整清洗。
 * 优先经 IPC `lyricRules.compute` 由 Rust 计算；不可用/失败时回退 TS 参考实现，结果同口径。
 */
export async function cleanLyricTracks(
  original: string,
  translate: string,
  roman: string,
  options: CleanTracksOptions = {}
): Promise<CleanedLyricTracks> {
  const useNative = options.useNative !== false
  const api = typeof window !== 'undefined' ? window.api?.lyricRules : undefined
  if (useNative && api?.compute) {
    try {
      const rulesJson = rulesForCompute()
      const [orig, trans, rom] = await Promise.all([
        api.compute('stripMeta', rulesJson, original, false),
        api.compute('cleanAnnotation', rulesJson, translate, false),
        api.compute('cleanAnnotation', rulesJson, roman, false)
      ])
      if (
        typeof orig === 'string' &&
        typeof trans === 'string' &&
        typeof rom === 'string'
      ) {
        return { original: orig, translate: trans, roman: rom }
      }
    } catch (error) {
      console.warn('[lyricRules] Rust 净化失败，回退 TS 参考实现', error)
    }
  }
  const rules = getActiveLyricRules()
  return {
    original: stripMetaLinesTs(rules, original, false),
    translate: cleanAnnotationTrackTs(rules, translate),
    roman: cleanAnnotationTrackTs(rules, roman)
  }
}
