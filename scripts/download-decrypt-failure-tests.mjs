/**
 * 下载解密失败边界测试：密文不得顶着音频文件名留在最终路径上。
 *
 * 用 node:module 的 registerHooks 就地转译 .ts，把 electron / 设置 / 音源 / 原生桥换成桩，
 * 直接驱动 addTask → executeDownload 的完整下载链路，断言落盘结果而非源码文本。
 */
import { registerHooks, stripTypeScriptTypes } from 'node:module'
import { strict as assertStrict } from 'node:assert'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import ffmpegPath from 'ffmpeg-static'
import {
  readFileSync,
  writeFileSync,
  mkdtempSync,
  existsSync,
  readdirSync,
  rmSync,
  mkdirSync
} from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { pathToFileURL } from 'node:url'

const ROOT = process.cwd()
const STUBS = new Map()

const ctl = {
  settings: null,
  mediaInfo: null,
  requests: 0,
  bytes: Buffer.alloc(0),
  cencClearAvailable: false,
  cencClearBytes: Buffer.alloc(0),
  musicDir: '',
  dataDir: ''
}
globalThis.__dlCtl = ctl

const J = (lines) => lines.join(String.fromCharCode(10))

STUBS.set(
  'stub:electron',
  J([
    'const ctl = globalThis.__dlCtl',
    'export const app = { on() {}, getPath() { return ctl.musicDir } }',
    'export const net = { fetch(url, options) {',
    '  if (!ctl.network) throw new Error("Fixture network not active")',
    '  return fetch(url, options)',
    '} }',
    'export default { app }'
  ])
)

STUBS.set(
  'stub:common',
  J([
    "export const QUALITY_IDS = ['128', '320', 'flac', 'hires']",
    'export const QUALITY_NAMES = { 128: "128K", 320: "320K", flac: "FLAC", hires: "HiRes" }',
    'export function blockedQualityIds(list) { return list || [] }',
    'export function qualityFallbackOrder(id) { return [id] }',
    'export function qualityUpgradeOrder() { return [] }'
  ])
)

STUBS.set('stub:settings', 'export function getSettings() { return globalThis.__dlCtl.settings }')
STUBS.set(
  'stub:getUrl',
  'export async function resolveMediaInfo() { return globalThis.__dlCtl.mediaInfo }'
)
STUBS.set('stub:providers', 'export function getProvider() { return null }')

STUBS.set(
  'stub:decryptor',
  J([
    'export async function decryptAudioFile() {',
    "  throw new Error('解密结果不是可识别的音频容器（ekey 可能不正确），已保留原始文件')",
    '}'
  ])
)

STUBS.set('stub:bridge', 'export function nativeAudioDecryptQmc2File() { return false }')

STUBS.set(
  'stub:bridge-runtime',
  J([
    "import { writeFileSync } from 'node:fs'",
    'export function nativeDownloadCreate() { return null }',
    'export function nativeDownloadWrite() { return null }',
    'export function nativeDownloadCommit() { return null }',
    'export function nativeDownloadAbort() {}',
    'export function nativeDownloadSniffAudioExtension() { return null }',
    'export function nativeDownloadParseFlacQualityTag() { return null }',
    'export function nativeParseContentRange() { return undefined }',
    'export function nativeDownloadNormalizeTitle(t) { return t }',
    'export function nativeDownloadSelectAlternativeCandidate() { return null }',
    'export function nativeAudioCencClassicFileClearAvailable() { return globalThis.__dlCtl.cencClearAvailable }',
    'export async function nativeAudioCencClassicFileClear(_input, outputPath) {',
    '  const ctl = globalThis.__dlCtl',
    '  if (!ctl.cencClearAvailable) return null',
    '  writeFileSync(outputPath, ctl.cencClearBytes)',
    '  return JSON.stringify({ sampleFormat: "mp4a", timeScale: 44100, sampleCount: 1, durationTicks: 44100 })',
    '}'
  ])
)

STUBS.set(
  'stub:tag',
  J([
    'export async function fillAudioTags(...args) { await globalThis.__dlCtl.writeTags?.(...args) }',
    "export function sniffImageMime() { return 'image/jpeg' }"
  ])
)

STUBS.set(
  'stub:request',
  J([
    'export async function requestRaw(url, options) {',
    '  const ctl = globalThis.__dlCtl',
    '  if (ctl.network) return ctl.network(url, options)',
    '  ctl.requests += 1',
    '  return new Response(ctl.bytes, {',
    '    status: 200,',
    "    headers: { 'content-length': String(ctl.bytes.length), 'content-type': 'audio/flac' }",
    '  })',
    '}',
    'export async function requestBuffer() { return Buffer.alloc(0) }'
  ])
)

STUBS.set(
  'stub:paths',
  `import { join } from 'node:path'
   export const DATA_CACHE_SUBDIR = 'cache'
   export function appDataPath(...parts) { return join(globalThis.__dlCtl.dataDir, ...parts) }`
)
STUBS.set(
  'stub:apple-api',
  `export async function amPost(endpoint, payload, signal) {
    signal.throwIfAborted()
    globalThis.__dlCtl.appleKeys.push({ endpoint, ...payload })
    return { data: {} }
  }`
)
// The fixtures contain clear audio. Keep HLS key selection and MP4 rewriting real,
// and replace the provider-specific transformation with an identity operation.
STUBS.set(
  'stub:apple-template',
  'export class TemariTemplate { decrypt(sample) { return sample } close() {} }'
)
STUBS.set(
  'stub:lyric',
  J(['export function buildLyrics() { return "" }', 'export function encodeLyric(s) { return s }'])
)

registerHooks({
  resolve(specifier, context, nextResolve) {
    const fix = (url) => ({ url, shortCircuit: true, format: 'module' })
    if (specifier === 'electron') return fix('stub:electron')
    if (specifier === '@common') return fix('stub:common')
    if (
      specifier.endsWith('native/bridge-runtime.js') ||
      specifier.endsWith('native/bridge-runtime')
    ) {
      return fix('stub:bridge-runtime')
    }
    if (specifier.endsWith('native/bridge')) return fix('stub:bridge')
    if (specifier.endsWith('providers/getUrl')) return fix('stub:getUrl')
    if (specifier.endsWith('providers/am/api')) return fix('stub:apple-api')
    if (specifier === './temari') return fix('stub:apple-template')
    if (specifier.endsWith('providers')) return fix('stub:providers')
    if (specifier.endsWith('store/settings')) return fix('stub:settings')
    if (specifier.endsWith('crypto/decryptor')) return fix('stub:decryptor')
    if (specifier.endsWith('/tag')) return fix('stub:tag')
    if (specifier.endsWith('net/request')) return fix('stub:request')
    if (specifier.endsWith('core/paths')) return fix('stub:paths')
    if (specifier === './lyric') return fix('stub:lyric')
    if (specifier.startsWith('.') && !/\.[cm]?[jt]s$/.test(specifier)) {
      try {
        return nextResolve(specifier + '.ts', context)
      } catch {}
    }
    return nextResolve(specifier, context)
  },
  load(url, context, nextLoad) {
    if (STUBS.has(url)) return { format: 'module', shortCircuit: true, source: STUBS.get(url) }
    if (url.endsWith('.ts')) {
      const code = readFileSync(new URL(url), 'utf8')
      return {
        format: 'module',
        shortCircuit: true,
        source: stripTypeScriptTypes(code, { mode: 'transform' })
      }
    }
    return nextLoad(url, context)
  }
})

const manager = await import(pathToFileURL(join(ROOT, 'src/main/modules/download/manager.ts')).href)

let passed = 0
const failures = []
function check(name, fn) {
  try {
    fn()
    passed += 1
    console.log('  ok   ' + name)
  } catch (e) {
    failures.push(name + ' :: ' + (e && e.message ? e.message : String(e)))
    console.log('  FAIL ' + name + ' :: ' + (e && e.message ? e.message : String(e)))
  }
}
function assert(cond, msg) {
  if (!cond) throw new Error(msg)
}
function assertEq(actual, expected, msg) {
  if (actual !== expected) throw new Error(msg + '（期望 ' + expected + '，实际 ' + actual + '）')
}

const WORK = mkdtempSync(join(tmpdir(), 'kunyin-dl-'))
ctl.musicDir = join(WORK, 'music')
ctl.dataDir = join(WORK, 'data')
mkdirSync(ctl.musicDir, { recursive: true })
mkdirSync(ctl.dataDir, { recursive: true })

const CIPHER = Buffer.alloc(500, 0xab)
const VALID_FLAC = Buffer.concat([Buffer.from('fLaC', 'latin1'), Buffer.alloc(400, 0x00)])

function baseSettings(dir, over) {
  return {
    download: {
      enabled: true,
      path: dir,
      namingStyle: 'artist-title',
      skipExistFile: false,
      overwriteExisting: false,
      appendQualityTag: false,
      embedLyric: false,
      saveLrcFile: false,
      embedCover: false,
      saveAlbumCover: false,
      groupByListName: false,
      trackNumberPrefix: false,
      useOtherSource: false,
      blockedQualities: [],
      preferredQuality: 'flac',
      maxConcurrent: 1,
      ...over
    }
  }
}

let seq = 0
async function runCase({
  title,
  ekey,
  cenc,
  existing,
  settingsOver,
  extension = '.mflac',
  bytes = CIPHER
}) {
  seq += 1
  const id = 'song' + seq
  const dir = join(WORK, 'case' + seq)
  mkdirSync(dir, { recursive: true })
  const base = '周杰伦 - ' + title
  if (existing) writeFileSync(join(dir, base + (extension === '.m4a' ? '.m4a' : '.flac')), existing)
  ctl.requests = 0
  ctl.bytes = bytes
  ctl.settings = baseSettings(dir, settingsOver)
  ctl.mediaInfo = {
    source: 'qq',
    playUrl: 'https://cdn.example.com/' + id + extension,
    expire: Date.now() + 3600_000,
    isSuccess: true,
    quality: 'flac',
    ...(cenc
      ? { encryptionInfo: { isEncrypt: true, cenc: { keyHex: '00112233445566778899aabbccddeeff' } } }
      : ekey
        ? { encryptionInfo: { isEncrypt: true, ekey } }
        : {})
  }
  manager.addTask({
    item: {
      id,
      type: 'qq',
      title,
      artist: '周杰伦',
      album: '十一月的萧邦',
      cover: '',
      qualities: { flac: { name: 'FLAC', filesize: bytes.length } }
    },
    qualityId: 'flac'
  })
  const task = await waitForTask(id, (t) => t.status === 'completed' || t.status === 'failed')
  return { task, dir, base, requests: ctl.requests }
}

// CENC metadata must stop before the generic downloader writes any ciphertext.
{
  const { task, dir, requests } = await runCase({ title: 'CENC 密文', ekey: null, cenc: true })
  check('CENC 下载显式失败，不会调用通用下载流', () => {
    assertEq(task.status, 'failed', '任务状态')
    assert(/CENC/.test(task.errorMessage || ''), '错误文案：' + task.errorMessage)
    assertEq(requests, 0, '请求次数')
    assertEq(readdirSync(dir).length, 0, '落盘文件数')
  })
}

{
  ctl.cencClearAvailable = true
  ctl.cencClearBytes = readFileSync(
    new URL('./fixtures/synthetic-clear-aac.m4a', import.meta.url)
  )
  const { task, dir, base, requests } = await runCase({
    title: 'CENC 解密',
    ekey: null,
    cenc: true,
    extension: '.m4a'
  })
  check('CENC 文件经 Rust 清理后再提交，标签和完成状态落在 clear M4A', () => {
    assertStrict.equal(task.status, 'completed', task.errorMessage)
    assertEq(requests, 1, '密文下载请求数')
    assertStrict.deepEqual(
      readFileSync(join(dir, base + '.m4a')),
      ctl.cencClearBytes,
      '应提交清理后的明文 MP4'
    )
    assertStrict.deepEqual(readdirSync(dir), [base + '.m4a'])
  })
  ctl.cencClearAvailable = false
}

async function waitForTask(id, matches) {
  const t0 = Date.now()
  while (Date.now() - t0 < 8000) {
    const task = manager.listTasks().find((t) => t.songId === id)
    if (task && matches(task)) return task
    await new Promise((r) => setTimeout(r, 20))
  }
  throw new Error('下载未在 8s 内达到预期状态')
}

console.log('下载解密失败边界')

// 1. 解密失败：密文挪到 .enc，最终文件名不再残留一段「假 FLAC」
{
  const { task, dir, base } = await runCase({ title: '夜曲', ekey: 'bad-ekey' })
  check('解密失败后任务标 failed 且带上解密错误', () => {
    assertEq(task.status, 'failed', '任务状态')
    assert(/不是可识别的音频容器/.test(task.errorMessage || ''), '错误文案：' + task.errorMessage)
  })
  check('密文被挪到 .enc（换对 ekey 还能救）', () => {
    assert(existsSync(join(dir, base + '.flac.enc')), '应存在 ' + base + '.flac.enc')
  })
  check('最终文件名上不再残留密文', () => {
    assert(!existsSync(join(dir, base + '.flac')), '不应存在 ' + base + '.flac')
  })
}

// 2. skipExistFile 开着时，磁盘上的密文不能被当成「已下载完成」
{
  const { task, requests } = await runCase({
    title: '晴天',
    ekey: 'bad-ekey',
    existing: CIPHER,
    settingsOver: { skipExistFile: true }
  })
  check('skipExistFile 不会把残留密文判成下载完成', () => {
    assert(task.status !== 'completed', '任务被误判为 completed，filePath=' + task.filePath)
  })
  check('残留密文不会被跳过，仍然真的去拉流', () => {
    assert(requests > 0, '没有发起任何请求，说明被当成已完成跳过了')
  })
}

// 3. 真正的音频文件仍然享受 skipExistFile（别把这条修成永远重下）
{
  const { task, requests } = await runCase({
    title: '七里香',
    ekey: 'some-ekey',
    existing: VALID_FLAC,
    settingsOver: { skipExistFile: true }
  })
  check('已解密的合法 FLAC 仍被 skipExistFile 判为完成', () => {
    assertEq(task.status, 'completed', '任务状态')
  })
  check('合法 FLAC 命中跳过后不再发起请求', () => {
    assertEq(requests, 0, '请求次数')
  })
}

// 4. 非加密任务维持原有语义：只看大小
{
  const { task, requests } = await runCase({
    title: '搁浅',
    ekey: null,
    existing: CIPHER,
    settingsOver: { skipExistFile: true }
  })
  check('非加密任务仍按 >100 字节判为已完成（原语义不变）', () => {
    assertEq(task.status, 'completed', '任务状态')
    assertEq(requests, 0, '请求次数')
  })
}

for (const codec of ['aac', 'alac']) {
  const bytes = readFileSync(
    new URL('./fixtures/synthetic-clear-' + codec + '.m4a', import.meta.url)
  )
  const { task, dir, base } = await runCase({ title: codec, extension: '.m4a', bytes })
  check('验证并保留明文 ' + codec.toUpperCase() + ' 的 M4A 容器', () => {
    assertStrict.equal(task.status, 'completed', task.errorMessage)
    assertStrict.deepEqual(readFileSync(join(dir, base + '.m4a')), bytes)
    assertStrict.deepEqual(readdirSync(dir), [base + '.m4a'])
  })
}
{
  const existing = readFileSync(new URL('./fixtures/synthetic-clear-alac.m4a', import.meta.url))
  const { task, dir, base } = await runCase({
    title: 'malformed',
    extension: '.m4a',
    existing,
    settingsOver: { overwriteExisting: true }
  })
  check('无效 M4A 失败并清理临时文件，保留已有有效文件', () => {
    assertStrict.equal(task.status, 'failed')
    assertStrict.deepEqual(readFileSync(join(dir, base + '.m4a')), existing)
    assertStrict.deepEqual(readdirSync(dir), [base + '.m4a'])
  })
}

const { box } = await import('../src/main/audio/fairplayMp4.ts')
const { prepareAppleAudio, clearAppleAudio } = await import('../src/main/audio/appleMusic.ts')
const pcmHash = (path) =>
  createHash('sha256')
    .update(
      execFileSync(ffmpegPath, [
        '-v',
        'error',
        '-i',
        path,
        '-map',
        '0:a:0',
        '-f',
        's32le',
        '-c:a',
        'pcm_s32le',
        'pipe:1'
      ])
    )
    .digest('hex')
const applePublicKey = 'skd://itunes.apple.com/P000000000/s1/e1'
const appleTrackKey = 'skd://itunes.apple.com/P000000123/s1/e1'

function appleFixture(codec) {
  const path = join(WORK, `fixture-clear-fragmented-${codec}.mp4`)
  execFileSync(ffmpegPath, [
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=750:sample_rate=44100:duration=0.65',
    '-c:a',
    codec,
    '-movflags',
    '+empty_moov+default_base_moof',
    '-frag_duration',
    '180000',
    '-f',
    'mp4',
    path
  ])
  const bytes = readFileSync(path)
  const offsets = []
  let mediaEnd = bytes.length
  for (let pos = 0; pos < bytes.length;) {
    const current = box(bytes, pos)
    if (current.type === 'moof') offsets.push(pos)
    if (current.type === 'mfra') {
      mediaEnd = pos
      break
    }
    pos = current.end
  }
  offsets.push(mediaEnd)
  assertStrict.ok(offsets.length > 2, 'The fixture must have multiple fragments')
  const playlist = ['#EXTM3U', '#EXT-X-VERSION:7']
  for (let i = 0; i < offsets.length - 1; i++) {
    if (i < 2)
      playlist.push(
        `#EXT-X-KEY:METHOD=SAMPLE-AES,KEYFORMAT="com.apple.streamingkeydelivery",URI="${i === 0 ? applePublicKey : appleTrackKey}"`
      )
    const offset = i === 0 ? `@${offsets[0]}` : ''
    playlist.push(`#EXT-X-BYTERANGE:${offsets[i + 1] - offsets[i]}${offset}`, 'audio.mp4')
  }
  return { path, bytes, playlist: playlist.join('\n') }
}

function serveAppleFixture(fixture) {
  ctl.appleKeys = []
  ctl.appleMediaRequests = 0
  ctl.network = async (url, options) => {
    options.signal.throwIfAborted()
    if (url.endsWith('/playlist.m3u8')) return new Response(fixture.playlist)
    assertStrict.ok(url.endsWith('/audio.mp4'), url)
    ctl.appleMediaRequests++
    return new Response(fixture.bytes, {
      headers: { 'content-length': String(fixture.bytes.length) }
    })
  }
}

function queueApple(codec, settingsOver, existing, suffix = '') {
  const id = ++seq
  const dir = join(WORK, `apple-${id}`)
  const base = `Fixture - Apple ${id}`
  mkdirSync(dir)
  if (existing) writeFileSync(join(dir, base + suffix), existing)
  ctl.settings = baseSettings(dir, settingsOver)
  ctl.mediaInfo = {
    source: 'am',
    playUrl: 'https://apple.example.test/playlist.m3u8',
    kind: 'apple-hls',
    codec,
    isSuccess: true,
    quality: '320k'
  }
  manager.addTask({
    item: {
      id,
      type: 'am',
      title: `Apple ${id}`,
      artist: 'Fixture',
      album: '',
      cover: '',
      qualities: { '320k': { id: '320k', name: 'AAC', filesize: 0 } }
    },
    qualityId: '320k'
  })
  return { id, dir, base, taskKey: `am_${id}_320k` }
}

const alacFixture = appleFixture('alac')
const aacFixture = appleFixture('aac')
for (const [codec, fixture, convert, extension] of [
  ['alac', alacFixture, true, '.flac'],
  ['alac', alacFixture, false, '.m4a'],
  ['aac', aacFixture, true, '.m4a']
]) {
  serveAppleFixture(fixture)
  const { id, dir, base } = queueApple(codec, { appleAlacToFlac: convert })
  const task = await waitForTask(id, (item) => ['completed', 'failed'].includes(item.status))
  check(`Apple ${codec.toUpperCase()} 下载为 ${extension} 并保留完整 PCM`, () => {
    assertStrict.equal(task.status, 'completed', task.errorMessage)
    assertStrict.equal(task.filePath, join(dir, base + extension))
    assertStrict.equal(pcmHash(task.filePath), pcmHash(fixture.path))
    assertStrict.deepEqual(readdirSync(dir), [base + extension])
    assertStrict.deepEqual(ctl.appleKeys, [
      { endpoint: '/music/key', source: 'am', musicId: '0', uri: applePublicKey },
      { endpoint: '/music/key', source: 'am', musicId: String(id), uri: appleTrackKey }
    ])
  })
}

{
  serveAppleFixture(alacFixture)
  const { id, dir, base } = queueApple(
    'alac',
    {
      appleAlacToFlac: true,
      appendQualityTag: true,
      overwriteExisting: false
    },
    CIPHER,
    ' [16Bit-44.1kHz].flac'
  )
  const task = await waitForTask(id, (item) => ['completed', 'failed'].includes(item.status))
  check('Apple FLAC 采样率后缀遇到重名时保留原文件并追加编号', () => {
    assertStrict.equal(task.status, 'completed', task.errorMessage)
    assertStrict.deepEqual(readFileSync(join(dir, base + ' [16Bit-44.1kHz].flac')), CIPHER)
    assertStrict.equal(basename(task.filePath), base + ' [16Bit-44.1kHz] (1).flac')
    assertStrict.equal(pcmHash(task.filePath), pcmHash(alacFixture.path))
  })
}

{
  serveAppleFixture(alacFixture)
  let releaseTagWrite
  const waitForTagWrite = new Promise((resolve) => {
    ctl.writeTags = (filePath) =>
      new Promise((release) => {
        releaseTagWrite = release
        resolve(filePath)
      })
  })
  const { id, dir, base, taskKey } = queueApple(
    'alac',
    {
      appleAlacToFlac: false,
      overwriteExisting: true
    },
    CIPHER,
    '.m4a'
  )
  const stage = await Promise.race([
    waitForTagWrite,
    waitForTask(id, (item) => item.status === 'failed').then((item) => {
      throw new Error(item.errorMessage)
    })
  ])
  manager.pauseTask(taskKey)
  delete ctl.writeTags
  releaseTagWrite()
  const stopBy = Date.now() + 3000
  while (existsSync(stage) && Date.now() < stopBy)
    await new Promise((resolve) => setTimeout(resolve, 20))
  check('Apple 下载在写标签时暂停会清理临时文件并保留原文件', () => {
    assertStrict.equal(manager.listTasks().find((item) => item.songId === id).status, 'paused')
    assertStrict.deepEqual(readdirSync(dir), [base + '.m4a'])
    assertStrict.deepEqual(readFileSync(join(dir, base + '.m4a')), CIPHER)
  })
  manager.resumeTask(taskKey)
  const task = await waitForTask(id, (item) => ['completed', 'failed'].includes(item.status))
  check('重试后 Apple 下载原子替换原文件', () => {
    assertStrict.equal(task.status, 'completed', task.errorMessage)
    assertStrict.deepEqual(readdirSync(dir), [base + '.m4a'])
    assertStrict.equal(pcmHash(task.filePath), pcmHash(alacFixture.path))
  })
}

{
  serveAppleFixture(alacFixture)
  const spec = {
    url: 'https://apple.example.test/playlist.m3u8',
    adamId: '123',
    keyEndpoint: '/music/key'
  }
  const signal = new AbortController().signal
  const first = await prepareAppleAudio(spec, signal)
  const requestsAfterFirst = ctl.appleMediaRequests
  const second = await prepareAppleAudio(spec, signal)
  check('Apple ALAC 播放使用 FLAC 并复用本地音频', () => {
    assertStrict.match(first, /\.flac$/)
    assertStrict.equal(pcmHash(first), pcmHash(alacFixture.path))
    assertStrict.equal(second, first)
    assertStrict.equal(ctl.appleMediaRequests, requestsAfterFirst)
  })
  await clearAppleAudio()
  check('清理 Apple 播放缓存移除已准备的音频', () => {
    assertStrict.equal(existsSync(first), false)
  })
}

// Range transfer tests use a real loopback server and the same requestRaw wrapper as Electron.
const { requestRaw } = await import('../src/main/net/request.ts')
ctl.network = requestRaw
const part = 1024 * 1024
const media = Buffer.alloc(part * 5 + 31)
for (let pos = 0; pos < media.length; pos++) media[pos] = (pos * 71 + Math.floor(pos / 257)) % 256
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex')
const expected = digest(media)
let requests = []
let active = 0
let peak = 0
let hitTruncation = false
let cancelTriggered = false
let rangedActivity
const firstParallelResponses = new Map()
const server = createServer((req, res) => {
  const route = req.url
  const header = req.headers.range
  const range = /^bytes=(\d+)-(\d*)$/.exec(header ?? '')
  const start = range ? Number(range[1]) : 0
  const end = range && range[2] ? Number(range[2]) : media.length - 1
  const content = media.subarray(start, end + 1)
  requests.push({ header, validator: req.headers['if-range'] })
  active += 1
  peak = Math.max(peak, active)
  const holdResponse = route === '/parallel' && requests.length <= 4
  const send = holdResponse
    ? undefined
    : setTimeout(
        () => res.end(content),
        range && route === '/pause' && start > 0 && !cancelTriggered ? 1000 : 50
      )
  res.on('close', () => {
    clearTimeout(send)
    firstParallelResponses.delete(res)
    active -= 1
  })
  if (route === '/redirect') {
    clearTimeout(send)
    res.writeHead(302, { location: 'http://localhost:' + server.address().port + '/sequential' })
    res.end()
    return
  }
  if (!range || route === '/unsupported') {
    clearTimeout(send)
    res.writeHead(200, { 'content-length': media.length })
    res.end(media)
    return
  }
  const tag = route === '/changed' && start > 0 ? '"other"' : '"fixture"'
  const servedStart = route === '/mismatch' && start > 0 ? start - 1 : start
  const servedEnd = route === '/end-mismatch' && start > 0 ? end - 1 : end
  const servedTotal = route === '/length-mismatch' && start > 0 ? media.length + 1 : media.length
  res.writeHead(206, {
    'content-range': 'bytes ' + servedStart + '-' + servedEnd + '/' + servedTotal,
    'content-length': content.length,
    etag: tag
  })
  res.flushHeaders()
  if (holdResponse) {
    // Keep the probe body open until all four workers have requested data.
    firstParallelResponses.set(res, content)
    if (firstParallelResponses.size === 4) {
      for (const [response, body] of firstParallelResponses) response.end(body)
      firstParallelResponses.clear()
    }
  }
  if (route === '/truncate' && start === part && !hitTruncation) {
    clearTimeout(send)
    hitTruncation = true
    res.write(content.subarray(0, 42_011))
    const socketDrop = setTimeout(() => res.destroy(), 75)
    res.once('close', () => clearTimeout(socketDrop))
  }
  if (route === '/pause' && start > 0 && !cancelTriggered) rangedActivity?.()
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const origin = 'http://127.0.0.1:' + server.address().port

function queueRange(route, startFrom = 0) {
  const id = 'song' + ++seq
  const dir = join(WORK, 'case' + seq)
  mkdirSync(dir)
  const destination = join(dir, 'Fixture - ' + id + '.flac')
  if (startFrom > 0) writeFileSync(destination + '.tmp', media.subarray(0, startFrom))
  ctl.settings = baseSettings(dir, {})
  ctl.mediaInfo = { playUrl: origin + route, isSuccess: true }
  requests = []
  peak = 0
  manager.addTask({
    item: {
      id,
      type: 'qq',
      title: id,
      artist: 'Fixture',
      cover: '',
      qualities: { flac: { name: 'FLAC', filesize: media.length } }
    },
    qualityId: 'flac'
  })
  return { id, dir, destination }
}

async function verifyRange(name, route, inspect, startFrom = 0) {
  try {
    const { id, dir, destination } = queueRange(route, startFrom)
    const task = await waitForTask(id, (t) => t.status === 'completed' || t.status === 'failed')
    check(name, () => {
      assertStrict.equal(task.status, 'completed', task.errorMessage)
      assertStrict.equal(digest(readFileSync(destination)), expected)
      assertStrict.deepEqual(readdirSync(dir), [basename(destination)])
      inspect()
    })
  } catch (error) {
    check(name, () => {
      throw error
    })
  }
}

try {
  await verifyRange('范围下载完成并匹配原始哈希，同时只占用四条连接', '/parallel', () => {
    assertStrict.equal(requests.length, 6)
    assertStrict.equal(peak, 4)
    assertStrict.ok(requests.slice(1).every((r) => r.validator === '"fixture"'))
  })
  await verifyRange('服务端忽略 Range 时回退单连接', '/unsupported', () => {
    assertStrict.deepEqual(
      requests.map((r) => r.header),
      ['bytes=0-1048575', undefined]
    )
  })
  await verifyRange('重定向交给单连接，避免分段跨主机占用连接额度', '/redirect', () => {
    assertStrict.deepEqual(
      requests.map((r) => r.header),
      ['bytes=0-1048575', undefined, undefined]
    )
  })
  for (const route of ['/changed', '/mismatch', '/end-mismatch', '/length-mismatch']) {
    await verifyRange('区间或版本不符时丢弃分段结果 ' + route, route, () => {
      assertStrict.ok(requests.some((r) => r.validator === '"fixture"'))
      assertStrict.equal(requests.at(-1).header, undefined)
    })
  }
  await verifyRange('中途断流从同一分段的真实写入位置重试', '/truncate', () => {
    assertStrict.ok(hitTruncation)
    assertStrict.ok(requests.some((r) => r.header === 'bytes=1090587-2097151'))
    assertStrict.ok(requests.every((r) => r.header !== undefined))
  })
  await verifyRange(
    '保留现有顺序下载的 .tmp 和断点续传',
    '/resume',
    () => {
      assertStrict.deepEqual(
        requests.map((r) => r.header),
        ['bytes=23561-']
      )
    },
    23_561
  )

  const waiting = new Promise((resolve) => {
    rangedActivity = resolve
  })
  const { id, dir, destination } = queueRange('/pause')
  const paused = await Promise.race([
    waiting.then(() => true),
    waitForTask(id, (t) => t.status === 'completed' || t.status === 'failed').then(() => false)
  ])
  if (!paused) throw new Error('未进入可以暂停的分段传输')
  cancelTriggered = true
  manager.pauseTask('qq_' + id + '_flac')
  await waitForTask(id, (t) => t.status === 'paused')
  const finishBy = Date.now() + 3500
  while ((active > 0 || readdirSync(dir).length > 0) && Date.now() < finishBy)
    await new Promise((resolve) => setTimeout(resolve, 20))
  check('暂停会取消全部分段，清理临时文件且不回退单连接', () => {
    assertStrict.equal(active, 0)
    assertStrict.deepEqual(readdirSync(dir), [])
    assertStrict.equal(existsSync(destination), false)
    assertStrict.ok(requests.every((r) => r.header !== undefined))
  })
} finally {
  server.closeAllConnections()
  await new Promise((resolve) => server.close(resolve))
  rmSync(WORK, { recursive: true, force: true })
}

console.log('')
if (failures.length) {
  console.log('下载解密失败边界：' + passed + ' 通过，' + failures.length + ' 失败')
  process.exit(1)
}
console.log('下载解密失败边界：' + passed + ' 通过，0 失败')
