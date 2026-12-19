import { DOMParser, onErrorStopParsing, type Element, type Node } from '@xmldom/xmldom'

export const MAX_TTML_BYTES = 1024 * 1024
const METADATA_NS = 'http://www.w3.org/ns/ttml#metadata'
const ANNOTATION_ROLES = new Set(['x-bg', 'x-translation', 'x-roman'])
const NO_SPACE_END = /[\p{Ideographic}\p{Script=Hiragana}\p{Script=Katakana}\u3000-\u303f]$/u
const NO_SPACE_START = /^[\p{Ideographic}\p{Script=Hiragana}\p{Script=Katakana}\u3000-\u303f]/u
const OFFSET_MS = { ms: 1, s: 1000, m: 60_000, h: 3_600_000 } as const
// XML 1.0 permits tab, LF and CR below U+0020, plus the ranges below.
const INVALID_XML_CHAR = /[^\t\n\r\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/u

interface Word {
  start: number
  end: number
  text: string
}

/** Apple TTML uses clock time and offset time, with absolute timestamps. */
function timeInMs(raw: string | null): number {
  const value = raw?.trim() ?? ''
  const offset = /^(\d+(?:\.\d+)?)(ms|s|m|h)?$/.exec(value)
  if (offset) return Number(offset[1]) * OFFSET_MS[(offset[2] || 's') as keyof typeof OFFSET_MS]
  if (!/^(?:\d+:)?\d+:\d{1,2}(?:\.\d+)?$/.test(value)) return NaN
  return value.split(':').reduce((seconds, part) => seconds * 60 + Number(part), 0) * 1000
}

function timeTag(ms: number): string {
  const rounded = Math.round(ms)
  const minutes = String(Math.floor(rounded / 60_000)).padStart(2, '0')
  const seconds = ((rounded % 60_000) / 1000).toFixed(3).padStart(6, '0')
  return minutes + ':' + seconds
}

function element(node: Node): Element | null {
  return node.nodeType === 1 ? (node as Element) : null
}

function isAnnotation(node: Element): boolean {
  const role =
    node.getAttributeNS(METADATA_NS, 'role') ??
    node.getAttribute('ttm:role') ??
    node.getAttribute('role')
  return (
    role
      ?.trim()
      .split(/\s+/)
      .some((value) => ANNOTATION_ROLES.has(value)) ?? false
  )
}

function pushChildren(node: Node, stack: Node[]): void {
  for (let child = node.lastChild; child; child = child.previousSibling) stack.push(child)
}

function wordEnd(span: Element, start: number): number {
  const end = timeInMs(span.getAttribute('end'))
  if (Number.isFinite(end)) return Math.max(start, end)
  const duration = timeInMs(span.getAttribute('dur'))
  return Number.isFinite(duration) ? start + duration : start
}

function readLine(line: Element, wordTiming: boolean): string {
  const start = timeInMs(line.getAttribute('begin'))
  if (!Number.isSafeInteger(Math.round(start))) return ''
  const pending: { node: Node; word: Word | null }[] = []
  const words: Word[] = []
  let plain = ''
  let between = ''

  function appendText(text: string, word: Word | null): void {
    if (word) word.text += text
    else between += text
    plain += text
  }

  function appendChildren(parent: Node, word: Word | null): void {
    for (let node = parent.lastChild; node; node = node.previousSibling)
      pending.push({ node, word })
  }

  appendChildren(line, null)
  while (pending.length) {
    const { node, word } = pending.pop()!
    if (node.nodeType === 3 || node.nodeType === 4) {
      appendText(node.nodeValue ?? '', word)
      continue
    }
    const child = element(node)
    if (!child || isAnnotation(child)) continue
    if (child.localName === 'br') appendText(' ', word)
    const begin = child.localName === 'span' ? timeInMs(child.getAttribute('begin')) : NaN
    if (!word && Number.isSafeInteger(Math.round(begin))) {
      const next = { start: Math.max(start, begin), end: wordEnd(child, begin), text: between }
      between = ''
      words.push(next)
      appendChildren(child, next)
    } else {
      appendChildren(child, word)
    }
  }
  if (!plain.trim() || INVALID_XML_CHAR.test(plain)) return ''
  const lineTag = '[' + timeTag(start) + ']'
  if (!wordTiming || !words.length) return lineTag + plain.trim().replace(/\s+/g, ' ')
  words[words.length - 1].text += between

  let output = lineTag
  let lastEnd = start
  let previousText = ''
  let gap = false
  for (const word of words) {
    const text = word.text.trim().replace(/\s+/g, ' ')
    if (!text) {
      gap ||= /\s/.test(word.text)
      continue
    }
    if (
      previousText &&
      (gap || /^\s/.test(word.text)) &&
      !(NO_SPACE_END.test(previousText) && NO_SPACE_START.test(text))
    ) {
      output += ' '
    }
    output += '<' + timeTag(word.start) + '>' + text
    previousText = text
    gap = /\s$/.test(word.text)
    if (Number.isSafeInteger(Math.round(word.end))) lastEnd = Math.max(lastEnd, word.end)
    lastEnd = Math.max(lastEnd, word.start)
  }
  return previousText ? output + '<' + timeTag(lastEnd) + '>' : ''
}

/** Convert timed vocal lines to ELRC. Translation and romanization are separate lyric tracks. */
export function ttmlToElrc(ttml: string, wordTiming = true): string {
  if (!ttml || Buffer.byteLength(ttml) > MAX_TTML_BYTES || /<!DOCTYPE/i.test(ttml)) return ''
  try {
    const root = new DOMParser({ onError: onErrorStopParsing }).parseFromString(
      ttml,
      'application/xml'
    ).documentElement
    if (!root || root.localName !== 'tt') return ''
    const pending: Node[] = []
    pushChildren(root, pending)
    const lines: string[] = []
    // Search for the body among the TT root children. Metadata can carry a second text track.
    const body = pending.find((node) => element(node)?.localName === 'body')
    if (!body) return ''
    pending.length = 0
    pushChildren(body, pending)
    while (pending.length) {
      const entry = element(pending.pop()!)
      if (!entry || isAnnotation(entry)) continue
      if (entry.localName === 'p') {
        const line = readLine(entry, wordTiming)
        if (line) lines.push(line)
      } else {
        pushChildren(entry, pending)
      }
    }
    return lines.join('\n')
  } catch {
    return ''
  }
}
