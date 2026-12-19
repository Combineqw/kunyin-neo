import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { nativeParseContentRange as jsBridge } from '../src/main/native/bridge-runtime.js'
import { nativeParseContentRange as tsBridge } from '../src/main/native/bridge.ts'
import { parseContentRange, strongEtag } from '../src/main/net/contentRange.ts'

const require = createRequire(import.meta.url)
const native = require(
  fileURLToPath(
    new URL('../crates/aurora-native/aurora-native.win32-x64-msvc.node', import.meta.url)
  )
)
const parseNative = native.networkParseContentRange

const valid = [
  ['bytes 0-0/1', { start: 0, end: 0, total: 1 }],
  ['\t BYTES 001-002/003 \t', { start: 1, end: 2, total: 3 }],
  [
    'bytes 9007199254740990-9007199254740990/9007199254740991',
    { start: 9007199254740990, end: 9007199254740990, total: Number.MAX_SAFE_INTEGER }
  ]
]
const invalid = [
  '',
  'bytes */0',
  'bytes 0-9/*',
  'bytes 2-1/3',
  'bytes 0-3/3',
  'bytes 0-0/0',
  'bytes 0-0/9007199254740992',
  'bytes 0-0/18446744073709551616',
  'bytes +0-0/1',
  'bytes 0-0/1e2',
  'bytes 0-0/1\n',
  'bytes 0-0/1, bytes 0-0/1',
  'bytes  0-0/1',
  'bytes ０-0/1',
  'items 0-0/1',
  `bytes ${'0'.repeat(130)}-0/1`
]

test('native parser validates satisfied bytes and both bridges preserve the result', () => {
  assert.equal(typeof parseNative, 'function', 'rebuild the native addon')
  for (const [header, expected] of valid) {
    assert.deepEqual({ ...parseNative(header) }, expected, header)
    assert.deepEqual({ ...jsBridge(header) }, expected, header)
    assert.deepEqual({ ...tsBridge(header) }, expected, header)
  }
  for (const header of invalid) {
    assert.equal(parseNative(header) ?? null, null, header)
    assert.equal(jsBridge(header), null, header)
    assert.equal(tsBridge(header), null, header)
  }
})

test('the production adapter calls native once and bypasses missing or oversized headers', () => {
  assert.equal(typeof parseNative, 'function')
  let calls = 0
  try {
    native.networkParseContentRange = (header) => {
      calls++
      return parseNative(header)
    }
    for (const [header, expected] of valid) {
      assert.deepEqual({ ...parseContentRange(header) }, expected)
    }
    assert.equal(calls, valid.length)
    assert.equal(parseContentRange(null), null)
    assert.equal(parseContentRange(' '.repeat(129)), null)
    assert.equal(calls, valid.length)
  } finally {
    native.networkParseContentRange = parseNative
  }
})

test('the production adapter falls back only when the native method is absent', () => {
  assert.equal(typeof parseNative, 'function')
  try {
    native.networkParseContentRange = () => null
    assert.equal(parseContentRange(valid[0][0]), null)
    const error = new Error('native parser failure')
    native.networkParseContentRange = () => {
      throw error
    }
    assert.throws(
      () => parseContentRange(valid[0][0]),
      (cause) => cause === error
    )
    native.networkParseContentRange = undefined
    assert.equal(jsBridge(valid[0][0]), undefined)
    assert.equal(tsBridge(valid[0][0]), undefined)
    for (const [header, expected] of valid) {
      assert.deepEqual(parseContentRange(header), expected, header)
    }
    for (const header of invalid) assert.equal(parseContentRange(header), null, header)
  } finally {
    native.networkParseContentRange = parseNative
  }
})

test('only strong entity tags can identify the same representation', () => {
  assert.equal(strongEtag(' "range-42"\t'), '"range-42"')
  assert.equal(strongEtag('""'), '""')
  assert.equal(strongEtag('"a,b"'), '"a,b"')
  assert.equal(strongEtag('"café"'), '"café"')
  for (const header of [
    null,
    '*',
    'W/"range-42"',
    '"a", "b"',
    '"a b"',
    'range-42',
    '"a\u007f"',
    '"中"',
    '"range-42"\n'
  ]) {
    assert.equal(strongEtag(header), null, header ?? '<missing>')
  }
})
