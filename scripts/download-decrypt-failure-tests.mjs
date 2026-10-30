/**
 * 下载解密失败边界测试：密文不得顶着音频文件名留在最终路径上。
 *
 * 用 node:module 的 registerHooks 就地转译 .ts，把 electron / 设置 / 音源 / 原生桥换成桩，
 * 直接驱动 addTask → executeDownload 的完整下载链路，断言落盘结果而非源码文本。
 */
import { registerHooks, stripTypeScriptTypes } from 'node:module'
import { readFileSync, writeFileSync, mkdtempSync, existsSync, rmSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const ROOT = process.cwd()
const STUBS = new Map()

const ctl = {
  settings: null,
  mediaInfo: null,
  requests: 0,
  bytes: Buffer.alloc(0),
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
    'export function nativeDownloadCreate() { return null }',
    'export function nativeDownloadWrite() { return null }',
    'export function nativeDownloadCommit() { return null }',
    'export function nativeDownloadAbort() {}',
    'export function nativeDownloadSniffAudioExtension() { return null }',
    'export function nativeDownloadParseFlacQualityTag() { return null }',
    'export function nativeDownloadNormalizeTitle(t) { return t }',
    'export function nativeDownloadSelectAlternativeCandidate() { return null }'
  ])
)

STUBS.set(
  'stub:tag',
  J([
    'export async function fillAudioTags() {}',
    "export function sniffImageMime() { return 'image/jpeg' }"
  ])
)

STUBS.set(
  'stub:request',
  J([
    'export async function requestRaw() {',
    '  const ctl = globalThis.__dlCtl',
    '  ctl.requests += 1',
    '  return new Response(ctl.bytes, {',
    "    status: 200,",
    "    headers: { 'content-length': String(ctl.bytes.length), 'content-type': 'audio/flac' }",
    '  })',
    '}',
    'export async function requestBuffer() { return Buffer.alloc(0) }'
  ])
)

STUBS.set('stub:paths', 'export function appDataPath() { return globalThis.__dlCtl.dataDir }')
STUBS.set(
  'stub:lyric',
  J(['export function buildLyrics() { return "" }', 'export function encodeLyric(s) { return s }'])
)

registerHooks({
  resolve(specifier, context, nextResolve) {
    const fix = (url) => ({ url, shortCircuit: true, format: 'module' })
    if (specifier === 'electron') return fix('stub:electron')
    if (specifier === '@common') return fix('stub:common')
    if (specifier.endsWith('native/bridge-runtime.js') || specifier.endsWith('native/bridge-runtime')) {
      return fix('stub:bridge-runtime')
    }
    if (specifier.endsWith('native/bridge')) return fix('stub:bridge')
    if (specifier.endsWith('providers/getUrl')) return fix('stub:getUrl')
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
      return { format: 'module', shortCircuit: true, source: stripTypeScriptTypes(code, { mode: 'transform' }) }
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
async function runCase({ title, ekey, existing, settingsOver }) {
  seq += 1
  const id = 'song' + seq
  const dir = join(WORK, 'case' + seq)
  mkdirSync(dir, { recursive: true })
  const base = '周杰伦 - ' + title
  if (existing) writeFileSync(join(dir, base + '.flac'), existing)
  ctl.requests = 0
  ctl.bytes = CIPHER
  ctl.settings = baseSettings(dir, settingsOver)
  ctl.mediaInfo = {
    source: 'qq',
    playUrl: 'https://cdn.example.com/' + id + '.mflac',
    expire: Date.now() + 3600_000,
    isSuccess: true,
    quality: 'flac',
    ...(ekey ? { encryptionInfo: { isEncrypt: true, ekey } } : {})
  }
  manager.addTask({
    item: {
      id,
      type: 'qq',
      title,
      artist: '周杰伦',
      album: '十一月的萧邦',
      cover: '',
      qualities: { flac: { name: 'FLAC', filesize: CIPHER.length } }
    },
    qualityId: 'flac'
  })
  const t0 = Date.now()
  let task = null
  while (Date.now() - t0 < 8000) {
    task = manager.listTasks().find((t) => t.songId === id) || null
    if (task && (task.status === 'completed' || task.status === 'failed')) break
    await new Promise((r) => setTimeout(r, 20))
  }
  if (!task) throw new Error('任务未出现')
  if (task.status !== 'completed' && task.status !== 'failed') {
    throw new Error('下载未在 8s 内结束，当前状态 ' + task.status)
  }
  return { task, dir, base, requests: ctl.requests }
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

rmSync(WORK, { recursive: true, force: true })

console.log('')
if (failures.length) {
  console.log('下载解密失败边界：' + passed + ' 通过，' + failures.length + ' 失败')
  process.exit(1)
}
console.log('下载解密失败边界：' + passed + ' 通过，0 失败')
