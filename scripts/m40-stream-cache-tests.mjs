import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  nativeStreamCacheCreate,
  nativeStreamCacheWriteChunk,
  nativeStreamCacheWriteChunkAsync,
  nativeStreamCacheRead,
  nativeStreamCacheStats,
  nativeStreamCacheClose
} from '../src/main/native/bridge-runtime.js'

const bindingPath = 'crates/aurora-native/aurora-native.win32-x64-msvc.node'
assert.ok(existsSync(bindingPath), 'native binding must be built before M40 smoke test')
const require = createRequire(import.meta.url)
const native = require(`../${bindingPath}`)

// 1. Direct native export presence
assert.equal(typeof native.streamCacheCreate, 'function')
assert.equal(typeof native.streamCacheWriteChunk, 'function')
assert.equal(typeof native.streamCacheRead, 'function')
assert.equal(typeof native.streamCacheStats, 'function')
assert.equal(typeof native.streamCacheClose, 'function')

// 2. Direct N-API stream cache behavior
const directCacheId = 'm40-direct-cache'
// Set memory threshold to 256 KiB
const initRaw = native.streamCacheCreate(directCacheId, 256 * 1024, null)
assert.ok(initRaw)
const initStats = JSON.parse(initRaw)
assert.equal(initStats.cacheId, directCacheId)
assert.equal(initStats.totalCachedBytes, 0)
assert.equal(initStats.isSpilledToFile, false)

// Write chunk 1: 64 KiB with pattern 0x41 ('A')
const chunk1 = Buffer.alloc(64 * 1024, 0x41)
const written1 = native.streamCacheWriteChunk(directCacheId, 0, chunk1)
assert.equal(written1, 64 * 1024)

// Write chunk 2: contiguous 64 KiB with pattern 0x42 ('B')
const chunk2 = Buffer.alloc(64 * 1024, 0x42)
const written2 = native.streamCacheWriteChunk(directCacheId, 64 * 1024, chunk2)
assert.equal(written2, 64 * 1024)

// Write chunk 3: disjoint at offset 300,000 (32 KiB) with pattern 0x43 ('C')
const chunk3 = Buffer.alloc(32 * 1024, 0x43)
const written3 = native.streamCacheWriteChunk(directCacheId, 300000, chunk3)
assert.equal(written3, 32 * 1024)

const stats1Raw = native.streamCacheStats(directCacheId)
const stats1 = JSON.parse(stats1Raw)
assert.equal(stats1.totalCachedBytes, 64 * 1024 + 64 * 1024 + 32 * 1024)
assert.equal(stats1.bufferedRangeCount, 2)
assert.equal(stats1.isSpilledToFile, false)
assert.equal(stats1.memoryBytes, stats1.totalCachedBytes)

// Read slices in RAM
const read1 = native.streamCacheRead(directCacheId, 0, 4)
assert.ok(read1)
assert.deepEqual(Array.from(read1), [0x41, 0x41, 0x41, 0x41])

const readCross = native.streamCacheRead(directCacheId, 64 * 1024 - 2, 4)
assert.ok(readCross)
assert.deepEqual(Array.from(readCross), [0x41, 0x41, 0x42, 0x42])

// Read at gap returns null
const readGap = native.streamCacheRead(directCacheId, 200000, 10)
assert.equal(readGap, null)

// Trigger disk spill: write 200 KiB (total cached becomes 160 + 200 = 360 KiB > 256 KiB)
const chunk4 = Buffer.alloc(200 * 1024, 0x44)
native.streamCacheWriteChunk(directCacheId, 128 * 1024, chunk4)

const statsSpilledRaw = native.streamCacheStats(directCacheId)
const statsSpilled = JSON.parse(statsSpilledRaw)
assert.equal(statsSpilled.isSpilledToFile, true)
assert.equal(statsSpilled.memoryBytes, 0) // RAM is freed
assert.ok(statsSpilled.fileBytes >= statsSpilled.totalCachedBytes)

// Verify reading from spilled file across boundaries
const readSpilledCross = native.streamCacheRead(directCacheId, 128 * 1024 - 2, 4)
assert.ok(readSpilledCross)
assert.deepEqual(Array.from(readSpilledCross), [0x42, 0x42, 0x44, 0x44])

// Close cache
assert.equal(native.streamCacheClose(directCacheId), true)
assert.equal(native.streamCacheStats(directCacheId), null)

// 3. Verification via bridge-runtime wrappers
const runtimeCacheId = 'm40-runtime-cache'
const rInit = nativeStreamCacheCreate(runtimeCacheId, 512 * 1024, null)
assert.ok(rInit)
assert.equal(rInit.cacheId, runtimeCacheId)

const rData = Buffer.from('STREAM_CACHE_RUNTIME_TEST_PAYLOAD')
const rWritten = nativeStreamCacheWriteChunk(runtimeCacheId, 1000, rData)
assert.equal(rWritten, rData.length)

const rRead = nativeStreamCacheRead(runtimeCacheId, 1000, rData.length)
assert.ok(rRead)
assert.equal(Buffer.from(rRead).toString(), 'STREAM_CACHE_RUNTIME_TEST_PAYLOAD')

const rStats = nativeStreamCacheStats(runtimeCacheId)
assert.ok(rStats)
assert.equal(rStats.totalCachedBytes, rData.length)

assert.equal(nativeStreamCacheClose(runtimeCacheId), true)
assert.equal(nativeStreamCacheStats(runtimeCacheId), null)

// 4. Remote ingestion copies a bounded JS block and can spill without occupying the JS thread.
const workerCache = 'm40-worker-cache'
const blockSize = 256 * 1024
const block = Buffer.alloc(blockSize, 0x31)
try {
  assert.ok(nativeStreamCacheCreate(workerCache, blockSize, null))
  const first = nativeStreamCacheWriteChunkAsync(workerCache, 0, block)
  block.fill(0x32)
  assert.equal(await first, blockSize)
  assert.equal(await nativeStreamCacheWriteChunkAsync(workerCache, blockSize, block), blockSize)
  assert.equal(nativeStreamCacheStats(workerCache).isSpilledToFile, true)
  assert.deepEqual(
    Buffer.from(nativeStreamCacheRead(workerCache, blockSize - 1, 2)),
    Buffer.from([0x31, 0x32])
  )
  assert.equal(await nativeStreamCacheWriteChunkAsync(workerCache, 0, Buffer.alloc(blockSize + 1)), 0)

  const pending = nativeStreamCacheWriteChunkAsync(workerCache, blockSize * 2, block)
  assert.equal(nativeStreamCacheClose(workerCache), true)
  assert.ok(nativeStreamCacheCreate(workerCache, blockSize, null))
  await pending
  assert.equal(nativeStreamCacheStats(workerCache).totalCachedBytes, 0)
} finally {
  nativeStreamCacheClose(workerCache)
}

const directory = mkdtempSync(join(tmpdir(), 'kunyin-local-cache-'))
const path = join(directory, 'track.wav')
const loaded = 'm40-local-file'
const cancelled = 'm40-local-file-cancelled'
const invalid = 'm40-local-file-invalid'
const boundary = 4 * 1024 * 1024
const payload = Buffer.alloc(boundary + 32, 0x25)
payload.fill(0x6a, boundary)
try {
  writeFileSync(path, payload)
  await native.streamCacheLoadFile(loaded, path)
  assert.deepEqual(
    Buffer.from(native.streamCacheRead(loaded, boundary - 4, 8)),
    payload.subarray(boundary - 4, boundary + 4)
  )
  const pending = native.streamCacheLoadFile(cancelled, path)
  assert.equal(native.streamCacheCancelFileLoad(cancelled), true)
  await assert.rejects(pending, /cancelled/)
  assert.equal(native.streamCacheStats(cancelled), null)
  await assert.rejects(native.streamCacheLoadFile(invalid, directory))
  assert.equal(native.streamCacheStats(invalid), null)
} finally {
  for (const id of [loaded, cancelled, invalid]) native.streamCacheClose(id)
  rmSync(directory, { recursive: true, force: true })
}

console.log('M40 Rust stream cache, local file worker and cancellation tests passed')
