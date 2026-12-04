import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readNativeAudioRange } from '../src/main/audio/nativeRemoteRanges.ts'

const requestUrl = 'https://fixture.invalid/sample.flac'
const fullSize = 9
const step = 4
const noAbort = new AbortController().signal

function response(start, end, { fields = {}, url = requestUrl, status = 206, body, total = fullSize } = {}) {
  const result = new Response(body ?? new Uint8Array(end - start + 1).fill(start), {
    status,
    headers: {
      'Content-Range': `bytes ${start}-${end}/${total}`,
      'Content-Type': 'audio/flac',
      'Content-Length': end - start + 1,
      ETag: '"v1"',
      ...fields
    }
  })
  Object.defineProperty(result, 'url', { value: url })
  return result
}

test('uses exact ranges and If-Range, with a shorter final block', async () => {
  const calls = []
  const transport = async (headers) => {
    calls.push(headers)
    if (calls.length === 1) return response(0, 3)
    return response(8, 8)
  }
  const first = await readNativeAudioRange(transport, 0, step, 64, noAbort)
  assert.equal(first.total, fullSize)
  assert.equal(first.url, requestUrl)
  assert.equal(first.mime, 'audio/flac')
  assert.deepEqual(first.bytes, new Uint8Array(4))
  const last = await readNativeAudioRange(transport, 8, step, 64, noAbort, first)
  assert.deepEqual(last.bytes, Uint8Array.of(8))
  assert.deepEqual(calls, [
    { Range: 'bytes=0-3', 'Accept-Encoding': 'identity' },
    { Range: 'bytes=8-8', 'Accept-Encoding': 'identity', 'If-Range': '"v1"' }
  ])
})

test('accepts a representation shorter than the first requested block', async () => {
  const result = await readNativeAudioRange(async () => response(0, 1, { total: 2 }), 0, step, 64, noAbort)
  assert.equal(result.bytes.length, 2)
})

test('rejects changed origin, validator and total in a subsequent block', async () => {
  const known = { url: requestUrl, etag: '"v1"', total: fullSize }
  for (const options of [
    { url: 'https://other.invalid/sample.flac' },
    { fields: { ETag: '"v2"' } },
    { total: 10 }
  ]) {
    await assert.rejects(
      readNativeAudioRange(async () => response(4, 7, options), 4, step, 64, noAbort, known),
      /区间/
    )
  }
})

test('rejects a range lie, overflow, weak validator, encoding and invalid framing', async () => {
  for (const fixture of [
    () => response(0, 3, { status: 200 }),
    () => response(0, 2),
    () => response(1, 3),
    () => response(0, 3, { fields: { ETag: 'W/"v1"' } }),
    () => response(0, 3, { fields: { 'Content-Encoding': 'gzip' } }),
    () => response(0, 3, { fields: { 'Content-Length': 5 } }),
    () => response(0, 3, { total: 65 }),
    () => response(0, 3, { body: Uint8Array.of(0, 1, 2) }),
    () => response(0, 3, { body: Uint8Array.of(0, 1, 2, 3, 4) })
  ]) {
    await assert.rejects(readNativeAudioRange(async () => fixture(), 0, step, 64, noAbort), /区间/)
  }
})

test('aborts the active response body and skips already-cancelled work', async () => {
  const abort = new AbortController()
  let transportCalls = 0
  let cancelled = false
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(Uint8Array.of(0))
    },
    cancel() {
      cancelled = true
    }
  })
  const transport = async (_headers, signal) => {
    transportCalls += 1
    assert.equal(signal.aborted, false)
    return response(0, 3, { body })
  }
  const getting = readNativeAudioRange(transport, 0, step, 64, abort.signal)
  await new Promise((resolve) => setImmediate(resolve))
  abort.abort()
  await assert.rejects(getting, { name: 'AbortError' })
  assert.equal(cancelled, true)
  await assert.rejects(readNativeAudioRange(transport, 0, step, 64, abort.signal), { name: 'AbortError' })
  assert.equal(transportCalls, 1)
})
