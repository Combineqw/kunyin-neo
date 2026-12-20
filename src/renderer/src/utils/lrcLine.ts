/**
 * 轻量 LRC 行级解析：迷你播放器只显示「当前一行歌词」，不需要完整的逐字引擎。
 * 输入为普通 LRC / 增强 LRC / QRC 归一化后的带时间标签文本；输出按时间升序的行数组。
 */
export interface LrcLine {
  /** 该行开始时间（毫秒） */
  time: number
  /** 去掉时间标签与逐字标记后的纯文本 */
  text: string
}

const TIME_TAG = /\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g
const WORD_TAG = /<[^>]+>/g

function fractionToMs(frac: string | undefined): number {
  if (!frac) return 0
  // LRC 常见两位（百分秒）或三位（毫秒）；一位按十分之一秒
  if (frac.length === 3) return Number(frac)
  if (frac.length === 2) return Number(frac) * 10
  return Number(frac) * 100
}

export function parseLrcLines(raw: string | undefined | null): LrcLine[] {
  if (!raw) return []
  const lines: LrcLine[] = []
  for (const row of raw.split(/\r?\n/)) {
    TIME_TAG.lastIndex = 0
    const times: number[] = []
    let match: RegExpExecArray | null
    let lastIndex = 0
    while ((match = TIME_TAG.exec(row)) !== null) {
      // 只认行首连续的时间标签；正文里出现的 [..] 不当时间
      if (match.index !== lastIndex) break
      lastIndex = TIME_TAG.lastIndex
      times.push(Number(match[1]) * 60_000 + Number(match[2]) * 1_000 + fractionToMs(match[3]))
    }
    if (!times.length) continue
    const text = row.slice(lastIndex).replace(WORD_TAG, '').trim()
    if (!text) continue
    for (const time of times) lines.push({ time, text })
  }
  lines.sort((a, b) => a.time - b.time)
  return lines
}

/** 返回 timeMs 时刻应显示的一行（最后一条 time <= timeMs）；尚无歌词时返回空串 */
export function activeLrcLine(lines: readonly LrcLine[], timeMs: number): string {
  let found = ''
  for (const line of lines) {
    if (line.time > timeMs) break
    found = line.text
  }
  return found
}
