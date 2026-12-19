import type { NativeContentRange } from '../native/bridge'
import { nativeParseContentRange } from '../native/bridge-runtime.js'

/** Both ends are inclusive. Bulk readers need the complete representation size. */
export function parseContentRange(header: string | null): NativeContentRange | null {
  if (header === null || header.length > 128) return null
  const native = nativeParseContentRange(header) as NativeContentRange | null | undefined
  if (native !== undefined) return native

  // The end assertion consumes no characters and also rejects a trailing newline.
  const match = /^[ \t]*bytes ([0-9]+)-([0-9]+)\/([0-9]+)[ \t]*(?![\s\S])/i.exec(header)
  if (!match) return null
  const start = Number(match[1])
  const end = Number(match[2])
  const total = Number(match[3])
  return start <= end && end < total && Number.isSafeInteger(total) ? { start, end, total } : null
}

/** Extract the strong validator used for If-Range and representation identity. */
export function strongEtag(header: string | null): string | null {
  if (header === null) return null
  const value = header.replace(/^[ \t]+|[ \t]+$/g, '')
  if (value.length < 2 || value[0] !== '"' || !value.endsWith('"')) return null
  return /[^!#-~\u0080-\u00ff]/.test(value.slice(1, -1)) ? null : value
}
