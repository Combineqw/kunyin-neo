import { parseContentRange, strongEtag } from '../net/contentRange'

const HEAD_BYTES = 64 * 1024
const MAX_MOOV_BYTES = 512 * 1024
const MAX_REQUESTS = 4
const PROBE_MS = 1200

interface Box {
  type: string
  payload: number
  end: number
}

function fourcc(bytes: Buffer, start: number): string {
  return bytes.toString('latin1', start, start + 4)
}

function readBox(bytes: Buffer, start: number, limit: number): Box {
  if (start + 8 > bytes.length) throw new Error('Truncated MP4 box header')
  let size = bytes.readUInt32BE(start)
  let header = 8
  if (size === 1) {
    size = Number(bytes.readBigUInt64BE(start + 8))
    header = 16
  } else if (size === 0) {
    size = limit - start
  }
  if (!Number.isSafeInteger(size) || size < header || size > limit - start) {
    throw new Error('Invalid MP4 box length')
  }
  return { type: fourcc(bytes, start + 4), payload: start + header, end: start + size }
}

function* boxes(bytes: Buffer, start: number, limit: number): Generator<Box> {
  for (let pos = start; pos < limit;) {
    const box = readBox(bytes, pos, limit)
    yield box
    pos = box.end
  }
}

function child(bytes: Buffer, parent: Box, type: string): Box | undefined {
  for (const box of boxes(bytes, parent.payload, parent.end)) {
    if (box.type === type) return box
  }
  return undefined
}

/** Require AV3A audio sample entries in each identifiable audio track. */
function av3aOnly(bytes: Buffer, moov: Box): boolean {
  let found = false
  for (const trak of boxes(bytes, moov.payload, moov.end)) {
    if (trak.type !== 'trak') continue
    const mdia = child(bytes, trak, 'mdia')
    const hdlr = mdia && child(bytes, mdia, 'hdlr')
    if (!mdia || !hdlr || hdlr.end < hdlr.payload + 12) return false
    if (fourcc(bytes, hdlr.payload + 8) !== 'soun') continue
    const minf = child(bytes, mdia, 'minf')
    const stbl = minf && child(bytes, minf, 'stbl')
    const stsd = stbl && child(bytes, stbl, 'stsd')
    if (!stsd || stsd.end < stsd.payload + 8) return false
    const count = bytes.readUInt32BE(stsd.payload + 4)
    let entries = 0
    for (const sample of boxes(bytes, stsd.payload + 8, stsd.end)) {
      if (sample.type !== 'av3a' || sample.end - sample.payload < 28) return false
      entries++
    }
    if (entries === 0 || entries !== count) return false
    found = true
  }
  return found
}

async function readPrefix(body: ReadableStream<Uint8Array>, limit: number): Promise<Buffer> {
  const reader = body.getReader()
  const bytes = Buffer.allocUnsafe(limit)
  let offset = 0
  try {
    while (offset < limit) {
      const { done, value } = await reader.read()
      if (done) break
      const prefix = value.subarray(0, limit - offset)
      bytes.set(prefix, offset)
      offset += prefix.length
    }
    return bytes.subarray(0, offset)
  } finally {
    void reader.cancel().catch(() => {})
  }
}

interface ProbeRange {
  bytes: Buffer
  total: number
}

/** Probe only the container metadata. Inconclusive responses keep their normal playback path. */
export async function probeAv3aAudio(
  fetchRange: (headers: Record<string, string>, signal: AbortSignal) => Promise<Response>
): Promise<boolean> {
  const signal = AbortSignal.timeout(PROBE_MS)
  let requests = 0
  let etag: string | null = null
  let total: number | undefined
  const read = async (start: number, size: number): Promise<ProbeRange | 'av3a' | null> => {
    if (requests >= MAX_REQUESTS || signal.aborted) return null
    requests++
    const end = start + size - 1
    if (!Number.isSafeInteger(end)) return null
    const headers: Record<string, string> = { Range: `bytes=${start}-${end}` }
    if (etag) headers['If-Range'] = etag
    const response = await fetchRange(headers, signal)
    if (!response.body) return null
    const cancel = (): void => {
      void response.body?.cancel().catch(() => {})
    }
    if (!response.ok || signal.aborted) {
      cancel()
      return null
    }
    const encoding = response.headers.get('Content-Encoding')?.toLowerCase()
    const type = response.headers.get('Content-Type')?.split(';', 1)[0].trim().toLowerCase()
    if (start === 0 && type === 'audio/av3a') {
      cancel()
      return 'av3a'
    }
    if (encoding && encoding !== 'identity') {
      cancel()
      return null
    }
    const validator = strongEtag(response.headers.get('ETag'))
    if (requests === 1 && response.status === 200) {
      const length = Number(response.headers.get('Content-Length'))
      const bytes = await readPrefix(response.body, size)
      total = Number.isSafeInteger(length) && length >= bytes.length ? length : bytes.length
      etag = validator
      return { bytes, total }
    }
    const range =
      response.status === 206 ? parseContentRange(response.headers.get('Content-Range')) : null
    if (
      !range ||
      range.start !== start ||
      range.end !== Math.min(end, range.total - 1) ||
      (total !== undefined && total !== range.total) ||
      (etag && etag !== validator)
    ) {
      cancel()
      return null
    }
    total = range.total
    etag ??= validator
    const expected = range.end - range.start + 1
    const bytes = await readPrefix(response.body, expected)
    return bytes.length === expected ? { bytes, total } : null
  }

  try {
    const first = await read(0, HEAD_BYTES)
    if (first === 'av3a') return true
    if (!first || first.bytes.length < 8) return false
    const size = first.total
    let buffer = first.bytes
    let base = 0
    for (let pos = 0; pos + 8 <= size;) {
      if (buffer.length < Math.min(size - base, pos - base + 16)) {
        const next = await read(pos, HEAD_BYTES)
        if (!next || next === 'av3a' || next.total !== size) return false
        buffer = next.bytes
        base = pos
      }
      const offset = pos - base
      const box = readBox(buffer, offset, size - base)
      if (box.type === 'moov') {
        if (box.end <= buffer.length) return av3aOnly(buffer, box)
        const boxSize = box.end - offset
        if (boxSize > MAX_MOOV_BYTES) return false
        const complete = await read(pos, boxSize)
        if (!complete || complete === 'av3a' || complete.total !== size) return false
        const moov = readBox(complete.bytes, 0, boxSize)
        return moov.type === 'moov' && moov.end === boxSize && av3aOnly(complete.bytes, moov)
      }
      pos = base + box.end
    }
  } catch {
    // Transport failures and malformed files are handled by ordinary playback.
  }
  return false
}
