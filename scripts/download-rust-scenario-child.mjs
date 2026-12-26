// Scenario child for MR-05 download reconciliation: runs production download/manager.ts
// twice against identical on-disk initial state + local HTTP range server.
import { createRequire, registerHooks, stripTypeScriptTypes } from 'node:module'
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync, mkdirSync, rmSync, existsSync } from 'node:fs'
import http from 'node:http'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(here, '..')
const require = createRequire(import.meta.url)
const root = mkdtempDir()
function mkdtempDir() {
  const base = process.env.SYNC_MR05_WORK_DIR
  if (!base) throw new Error('SYNC_MR05_WORK_DIR required')
  mkdirSync(base, { recursive: true })
  return base
}

const srcRoot = process.env.SYNC_MR05_SRC_ROOT ? resolve(process.env.SYNC_MR05_SRC_ROOT) : repoRoot
const mode = process.env.SYNC_MR05_MODE ?? 'rust'
const instrument = process.env.SYNC_MR05_INSTRUMENT === '1'
if (mode === 'legacy') process.env.KUNYIN_LEGACY_DOWNLOAD_JS = '1'
else delete process.env.KUNYIN_LEGACY_DOWNLOAD_JS
if (process.env.SYNC_MR05_FORCE_STRICT === '1') process.env.KUNYIN_DOWNLOAD_STRICT_NATIVE = '1'

const outPath = join(root, 'out.json')
const profileDir = join(root, 'profile')
const musicDir = join(profileDir, 'music')
mkdirSync(musicDir, { recursive: true })

const BIG = Buffer.alloc(3 * 1024 * 1024 + 1234)
for (let i = 0; i < BIG.length; i++) BIG[i] = (i * 31 + 7) & 0xff
const SMALL = Buffer.from('small-audio-content-'.repeat(40), 'utf8')

const server = http.createServer((req, res) => {
  const isBig = req.url.startsWith('/big')
  const body = isBig ? BIG : SMALL
  const range = req.headers.range
  if (range) {
    const m = /bytes=(\d+)-(\d*)/.exec(range)
    const start = Number(m?.[1] ?? 0)
    const end = m && m[2] ? Math.min(Number(m[2]), body.length - 1) : body.length - 1
    if (isBig) {
      res.writeHead(206, {
        'Content-Length': String(end - start + 1),
        'Content-Range': `bytes ${start}-${end}/${body.length}`,
        'Accept-Ranges': 'bytes',
        'ETag': '"mr05-fixture-etag"',
        'Content-Encoding': 'identity'
      })
      res.end(body.subarray(start, end + 1))
      return
    }
  }
  res.writeHead(200, {
    'Content-Length': String(body.length),
    'Accept-Ranges': 'bytes',
    'ETag': '"mr05-fixture-etag"',
    'Content-Type': 'audio/flac'
  })
  res.end(body)
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const baseUrl = `http://127.0.0.1:${server.address().port}`

const dataUrl = (s) => 'data:text/javascript,' + encodeURIComponent(s)
const dispatchPath = join(srcRoot, 'src/main/modules/download/dispatch.js')
const runtimeAbsUrl = pathToFileURL(join(repoRoot, 'src/main/native/bridge-runtime.js')).href
const dispatchSrc = readFileSync(dispatchPath, 'utf8').replace('../../native/bridge-runtime.js', runtimeAbsUrl)
globalThis.__mr05DispatchCalls = []
const dispatchInstrumented = dispatchSrc.replace(
  '  if (legacyDownloadJsForced()) return undefined',
  '  if (legacyDownloadJsForced()) return undefined; globalThis.__mr05DispatchCalls.push(name);'
)

const STUBS = {
  electron: dataUrl(`export const app = { on() {}, getPath() { return ${JSON.stringify(musicDir)} } }; export default { app }`),
  '@common': dataUrl(`
    export const QUALITY_IDS = ['128k','320k','flac','hires','master','viper_master','dolby']
    export const QUALITY_NAMES = { '128k':'普通音质 128K', '320k':'高品音质 320K', flac:'无损音质 FLAC', master:'臻品母带' }
    export function blockedQualityIds() { return [] }
    export function qualityFallbackOrder(id) { return [id] }
    export function qualityUpgradeOrder() { return [] }
  `),
  'store/settings': dataUrl(`export function getSettings() { return globalThis.__mr05Settings }`),
  'providers/getUrl': dataUrl(`export async function resolveMediaInfo(song, q) { return { source: song.type, playUrl: ${JSON.stringify(baseUrl)} + (q === 'flac' && song.title.includes('分段') ? '/big.flac' : '/small.flac'), expire: 0, isSuccess: true, quality: q, codec: 'flac' } }`),
  'providers': dataUrl(`export function getProvider() { return null }`),
  'crypto/decryptor': dataUrl(`export async function decryptAudioFile() { throw new Error('no decrypt in MR-05 test') }`),
  'native/bridge': dataUrl(`export function nativeAudioDecryptQmc2File() { return false }`),
  'tag': dataUrl(`export async function fillAudioTags() {}; export function sniffImageMime() { return 'image/jpeg' }`),
  './lyric': dataUrl(`export function buildLyrics() { return '' }; export function encodeLyric(s) { return s }`),
  'net/request': dataUrl(`export async function requestRaw(url, options = {}) { const res = await fetch(url, { method: options.method || 'GET', headers: options.headers }); return { ok: res.ok, status: res.status, headers: res.headers, body: res.body, text: () => res.text() } }\nexport async function requestBuffer(url) { const res = await fetch(url); return Buffer.from(await res.arrayBuffer()) }`),
  'core/paths': dataUrl(`export function appDataPath(...parts) { return ${JSON.stringify(profileDir)} + '/' + parts.join('/') }`)
}

registerHooks({
  resolve(specifier, context, next) {
    if (specifier === 'electron') return { url: STUBS.electron, shortCircuit: true }
    if (specifier === '@common') return { url: STUBS['@common'], shortCircuit: true }
    if (instrument && specifier.endsWith('dispatch.js')) {
      return { url: dataUrl(dispatchInstrumented), shortCircuit: true }
    }
    for (const [suffix, url] of Object.entries(STUBS)) {
      if (specifier.endsWith(suffix)) return { url, shortCircuit: true }
    }
    try {
      return next(specifier, context)
    } catch (err) {
      if (!specifier.startsWith('.')) {
        const reqFromRepo = createRequire(join(repoRoot, 'package.json'))
        try {
          return { url: pathToFileURL(reqFromRepo.resolve(specifier)).href, shortCircuit: true }
        } catch { throw err }
      }
      if (specifier.startsWith('.')) {
        for (const s of ['.ts', '.js']) {
          try { return next(specifier + s, context) } catch {}
        }
      }
      throw new Error('unresolved ' + specifier + ' from ' + context.parentURL)
    }
  },
  load(url, context, next) {
    if (url.startsWith('data:')) {
      return { format: 'module', shortCircuit: true, source: decodeURIComponent(url.slice('data:text/javascript,'.length)) }
    }
    if (url.endsWith('.ts')) {
      return {
        format: 'module',
        shortCircuit: true,
        source: stripTypeScriptTypes(readFileSync(fileURLToPath(url), 'utf8'), { mode: 'transform' })
      }
    }
    return next(url, context)
  }
})

globalThis.__mr05Settings = {
  download: {
    enabled: true,
    path: musicDir,
    preferredQuality: 'flac',
    maxConcurrent: 2,
    namingStyle: 'artist-title',
    trackNumberPrefix: true,
    groupByListName: false,
    overwriteExisting: false,
    skipExistFile: false,
    appendQualityTag: false,
    appleAlacToFlac: true,
    embedCover: false,
    embedLyric: false,
    embedLyricLx: false,
    embedLyricT: false,
    embedLyricR: false,
    saveLrcFile: false,
    saveAlbumCover: false,
    useOtherSource: false
  },
  quality: { blockAi: false, qqMasterSuperResolution: true }
}

const manager = await import(pathToFileURL(join(srcRoot, 'src/main/modules/download/manager.ts')).href)
const paths = await import(pathToFileURL(join(srcRoot, 'src/main/modules/download/paths.ts')).href)

const makeItem = (id, title, qualityKeys = ['flac']) => {
  const qualities = {}
  for (const k of qualityKeys) qualities[k] = { id: k, name: k, filesize: title.includes('分段') ? 3 * 1024 * 1024 + 1234 : 0 }
  return { type: 'wy', id, title, artist: '歌手', album: '专辑', cover: '', duration: 180000, qualities }
}

const trace = []
const snapshot = (label) => {
  const rows = manager.listTasks().map((t) => ({
    taskKey: t.taskKey,
    status: t.status,
    fileName: t.filePath ? t.filePath.split(/[\\/]/).pop() : '',
    progress: t.status === 'completed' ? 1 : t.status === 'paused' ? -1 : t.progress,
    error: t.errorMessage ? t.errorMessage.slice(0, 20) : ''
  })).sort((a, b) => a.taskKey.localeCompare(b.taskKey))
  trace.push({ label, rows })
}
const waitUntil = async (pred, timeoutMs = 15000) => {
  const end = Date.now() + timeoutMs
  while (!pred()) {
    if (Date.now() > end) return false
    await new Promise((r) => setTimeout(r, 25))
  }
}

// 1) sanitize via paths.ts
const sanSamples = ['a/b', '..', '../../etc', 'CON', 'con.mp3', '  x.  ', 'COM10', 'a:b*c?d"e<f>g|h', 'AUX.txt']
const sanResults = sanSamples.map((s) => [s, paths.sanitize(s)])

// 2) regular + master quality downloads (master extension must be .flac)
manager.addTask({ item: makeItem(1, '普通歌', ['flac']), qualityId: 'flac' })
manager.addTask({ item: makeItem(2, '母带歌', ['viper_master', '320k']), qualityId: 'viper_master', subDir: '母带专辑', trackNumber: 3 })
manager.addTask({ item: makeItem(3, '分段歌', ['flac']), qualityId: 'flac' })
await waitUntil(() => manager.listTasks().length === 3 && manager.listTasks().every((t) => t.status === 'completed' || t.status === 'failed'))
snapshot('after_initial_batch')

// Verify actual file bytes match served fixtures.
const completed = manager.listTasks().filter((t) => t.status === 'completed')
const byteChecks = completed.map((t) => {
  const content = readFileSync(t.filePath)
  return { name: t.filePath.split(/[\\/]/).pop(), size: content.length, sha: createHash('sha256').update(content).digest('hex') }
}).sort((a, b) => a.name.localeCompare(b.name))

// 3) state machine transitions: pause (non-active completed task should remain completed), retry completed (unchanged)
for (const t of completed.slice(0, 1)) {
  manager.pauseTask(t.taskKey)
  snapshot('after_pause_completed')
  manager.retryTask(t.taskKey)
  snapshot('after_retry_completed')
}
manager.clearCompleted()
snapshot('after_clear_completed')
manager.flushDownloadTasks()

const persisted = JSON.parse(readFileSync(join(profileDir, 'download_tasks.json'), 'utf8'))
server.closeAllConnections?.()
await new Promise((r) => server.close(r))
rmSync(musicDir, { recursive: true, force: true })

writeFileSync(
  outPath,
  JSON.stringify({
    mode,
    sanResults,
    trace,
    byteChecks,
    persistedCount: persisted.length,
    dispatchCalls: globalThis.__mr05DispatchCalls,
    reservedClean: !paths.isPathReserved(completed[0]?.filePath ?? '')
  }, null, 2),
  'utf8'
)
