/**
 * 远端歌词净化规则的校验判定（纯函数，供主进程 lyric-rules 模块与守卫测试共用）。
 *
 * `bridge-runtime.nativeLyricRulesInspect` 返回的是 Rust `lyricRulesInspect` 的**原始 JSON 字符串**
 * （`{"cleanFuzzy":…,"skipped":[…]}`），不是已解析对象；旧 `.node` 缺导出或异常时返回 null。
 * 2026-12-26 CDP 实机冒烟发现：主进程曾把字符串直接当对象判断 `isRecord`，导致所有合法远端规则被拒、
 * `lyricRules.refresh()` 报「歌词净化规则无法被解析」——这里显式解析并单测覆盖。
 */

/** 最多容忍的跳过正则数量（超出视为规则文档损坏或与本引擎严重不兼容）。 */
export const MAX_SKIPPED_RULE_PATTERNS = 64

export function inspectReportAcceptable(raw: unknown): boolean {
  // null/undefined：旧 .node 没有 lyricRulesInspect 导出（或调用异常被包装层吞掉）→ 只按 JSON 形状放行
  if (raw == null) return true
  let report: unknown = raw
  if (typeof raw === 'string') {
    try {
      report = JSON.parse(raw)
    } catch {
      return false
    }
  }
  if (report === null || typeof report !== 'object' || Array.isArray(report)) return false
  const skipped = (report as { skipped?: unknown }).skipped
  return Array.isArray(skipped) && skipped.length <= MAX_SKIPPED_RULE_PATTERNS
}
