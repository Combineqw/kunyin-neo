import assert from 'node:assert/strict'
import { createCipheriv } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const native = require('../crates/aurora-native')
const scratch = await mkdtemp(join(tmpdir(), 'kunyin-cenc-native-'))

function box(type, body) {
  const header = Buffer.alloc(8)
  header.writeUInt32BE(body.length + header.length, 0)
  header.write(type, 4, 4, 'ascii')
  return Buffer.concat([header, body])
}

function fullBox(type, flags, body, version = 0) {
  const fullHeader = Buffer.alloc(4)
  fullHeader.writeUInt32BE((version << 24) | flags)
  return box(type, Buffer.concat([fullHeader, body]))
}

function uint32(value) {
  const bytes = Buffer.alloc(4)
  bytes.writeUInt32BE(value)
  return bytes
}

function buildClearMoov(sampleSize, keyId, chunkOffset) {
  const tencBody = Buffer.concat([
    Buffer.from([0, 1, 8]),
    Buffer.from(keyId, 'hex')
  ])
  const tenc = fullBox('tenc', 0, tencBody)
  const schi = box('schi', tenc)
  const schm = fullBox('schm', 0, Buffer.concat([Buffer.from('cenc'), uint32(0x00010000)]))
  const frma = box('frma', Buffer.from('mp4a'))
  const sinf = box('sinf', Buffer.concat([frma, schm, schi]))
  const sampleEntryHeader = Buffer.alloc(28)
  sampleEntryHeader.writeUInt16BE(1, 6)
  const enca = box('enca', Buffer.concat([sampleEntryHeader, sinf]))
  const stsd = fullBox('stsd', 0, Buffer.concat([uint32(1), enca]))

  const stts = fullBox('stts', 0, Buffer.concat([uint32(1), uint32(1), uint32(1024)]))
  const stsc = fullBox('stsc', 0, Buffer.concat([uint32(1), uint32(1), uint32(1), uint32(1)]))
  const stsz = fullBox('stsz', 0, Buffer.concat([uint32(0), uint32(1), uint32(sampleSize)]))
  const stco = fullBox('stco', 0, Buffer.concat([uint32(1), uint32(chunkOffset)]))
  const iv = Buffer.from('0102030405060708', 'hex')
  const senc = fullBox('senc', 2, Buffer.concat([uint32(1), iv, Buffer.from([0, 0])]))
  const stbl = box('stbl', Buffer.concat([stsd, stts, stsc, stsz, stco, senc]))

  const dataReference = fullBox('url ', 1, Buffer.alloc(0))
  const dref = fullBox('dref', 0, Buffer.concat([uint32(1), dataReference]))
  const dinf = box('dinf', dref)
  const minf = box('minf', Buffer.concat([dinf, stbl]))

  const hdlrBody = Buffer.concat([uint32(0), Buffer.from('soun'), Buffer.alloc(12)])
  const hdlr = fullBox('hdlr', 0, hdlrBody)
  const mdhdBody = Buffer.concat([
    uint32(0),
    uint32(0),
    uint32(44100),
    uint32(1024),
    Buffer.from([0x55, 0xc4, 0, 0])
  ])
  const mdhd = fullBox('mdhd', 0, mdhdBody)
  const mdia = box('mdia', Buffer.concat([hdlr, mdhd, minf]))

  const tkhdBody = Buffer.concat([uint32(0), uint32(0), uint32(9), Buffer.alloc(60)])
  const tkhd = fullBox('tkhd', 3, tkhdBody)
  const trak = box('trak', Buffer.concat([tkhd, mdia]))
  return box('moov', trak)
}

function buildEncryptedMp4(keyId, key, plainSample) {
  const iv = Buffer.from('0102030405060708', 'hex')
  const counter = Buffer.concat([iv, Buffer.alloc(8)])
  const cipher = createCipheriv('aes-128-ctr', Buffer.from(key, 'hex'), counter)
  const encryptedSample = Buffer.concat([cipher.update(plainSample), cipher.final()])
  const ftyp = box('ftyp', Buffer.concat([Buffer.from('M4A '), uint32(0), Buffer.from('M4A isom')]))
  const mdatHeaderSize = 8
  let moov = buildClearMoov(encryptedSample.length, keyId, 0)
  const chunkOffset = ftyp.length + moov.length + mdatHeaderSize
  moov = buildClearMoov(encryptedSample.length, keyId, chunkOffset)
  const mdat = box('mdat', encryptedSample)
  return {
    bytes: Buffer.concat([ftyp, moov, mdat]),
    moovLength: moov.length,
    sampleOffset: chunkOffset,
    plainSample
  }
}

try {
  const keyId = 'ffeeddccbbaa99887766554433221100'
  const key = '00112233445566778899aabbccddeeff'
  const fixture = buildEncryptedMp4(keyId, key, Buffer.from('Synthetic AAC sample payload'))
  const inputPath = join(scratch, 'encrypted.m4a')
  const withKidPath = join(scratch, 'clear-with-kid.m4a')
  const withoutKidPath = join(scratch, 'clear-without-kid.m4a')
  const wrongKidPath = join(scratch, 'wrong-kid.m4a')
  await writeFile(inputPath, fixture.bytes)

  const withKidMetadata = JSON.parse(
    await native.audioCencClassicFileClear(inputPath, withKidPath, key, keyId)
  )
  const withKid = await readFile(withKidPath)
  assert.equal(withKid.length, fixture.bytes.length)
  assert.deepEqual(
    withKid.subarray(fixture.sampleOffset, fixture.sampleOffset + fixture.plainSample.length),
    fixture.plainSample
  )
  assert.ok(withKid.includes(Buffer.from('mp4a')))
  assert.equal(withKid.includes(Buffer.from('enca')), false)
  assert.equal(withKid.includes(Buffer.from('senc')), false)
  assert.equal(withKidMetadata.sampleFormat, 'mp4a')
  assert.equal(withKidMetadata.timeScale, 44100)
  assert.equal(withKidMetadata.sampleCount, 1)
  assert.equal(withKidMetadata.durationTicks, 1024)

  const withoutKidMetadata = JSON.parse(
    await native.audioCencClassicFileClear(inputPath, withoutKidPath, key)
  )
  const withoutKid = await readFile(withoutKidPath)
  assert.deepEqual(
    withoutKid.subarray(fixture.sampleOffset, fixture.sampleOffset + fixture.plainSample.length),
    fixture.plainSample
  )
  assert.deepEqual(withoutKidMetadata, withKidMetadata)

  const ftypLength = fixture.bytes.readUInt32BE(0)
  const moovOffset = ftypLength
  const moov = fixture.bytes.subarray(moovOffset, moovOffset + fixture.moovLength)
  const encryptedSample = fixture.bytes.subarray(
    fixture.sampleOffset,
    fixture.sampleOffset + fixture.plainSample.length
  )
  const sessionId = await native.audioCencClassicSessionCreate(
    moov,
    fixture.bytes.length,
    JSON.stringify([{ offset: fixture.sampleOffset, length: encryptedSample.length }]),
    Buffer.from(keyId, 'hex'),
    Buffer.from(key, 'hex')
  )
  try {
    const info = JSON.parse(native.audioCencClassicSessionInfo(sessionId))
    assert.deepEqual(info, withKidMetadata)
    const indexed = JSON.parse(
      native.audioCencClassicSamplesForRange(sessionId, fixture.sampleOffset + 4, 3)
    )
    assert.equal(indexed.length, 1)
    assert.equal(indexed[0].offset, fixture.sampleOffset)
    assert.equal(indexed[0].length, encryptedSample.length)
    const clearMoov = native.audioCencClassicMoovClear(sessionId, Buffer.from(moov))
    assert.equal(clearMoov.length, moov.length)
    assert.ok(clearMoov.includes(Buffer.from('mp4a')))
    assert.equal(clearMoov.includes(Buffer.from('enca')), false)
    const decrypted = await native.audioCencClassicRangeDecrypt(
      sessionId,
      fixture.sampleOffset,
      encryptedSample
    )
    assert.deepEqual(decrypted, fixture.plainSample)
  } finally {
    assert.equal(native.audioCencSessionClose(sessionId), true)
  }

  await assert.rejects(
    native.audioCencClassicFileClear(inputPath, wrongKidPath, key, '00000000000000000000000000000000')
  )
  await assert.rejects(readFile(wrongKidPath), { code: 'ENOENT' })
  console.log('Native classic CENC file-clear tests passed for supplied and tenc-discovered KIDs.')
} finally {
  await rm(scratch, { recursive: true, force: true })
}
