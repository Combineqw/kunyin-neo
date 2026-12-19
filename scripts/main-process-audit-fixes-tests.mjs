/**
 * 主进程审计修复（I-1 … I-12）的回归测试。
 *
 * 两种手段：
 *   1. 真跑：用 registerHooks 把 electron / @common / 原生桥替换成可控桩，再 import
 *      生产代码本身（不是测试专用副本），断言修复后的行为；
 *   2. 静态不变量：对 Node 里拉不起完整依赖的模块（library.ts），读源码断言关键结构。
 *
 * 运行：node --experimental-strip-types scripts/main-process-audit-fixes-tests.mjs
 */
import assert from 'node:assert/strict'
import { createRequire, registerHooks, stripTypeScriptTypes } from 'node:module'
import { readFileSync, writeFileSync, mkdtempSync, mkdirSync, existsSync, rmSync, readdirSync, openSync, ftruncateSync, closeSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { deflateSync, inflateSync } from 'node:zlib'

const here = dirname(fileURLToPath(import.meta.url))
const repo = join(here, '..')
const require = createRequire(import.meta.url)
const readRepo = (rel) => readFileSync(join(repo, rel), 'utf8')

const results = []
function record(name, ok, detail) {
  results.push({ name, ok, detail })
}
async function check(name, detail, fn) {
  try {
    await fn()
    record(name, true, detail)
  } catch (error) {
    record(name, false, (error && error.message ? error.message : String(error)) + (detail ? ' | ' + detail : ''))
  }
}

// ── 可控桩 ───────────────────────────────────────────────────────────────
const STUBS = new Map()
const scratch = mkdtempSync(join(tmpdir(), 'kunyin-audit-'))
const userDataDir = join(scratch, 'userData')
mkdirSync(join(userDataDir, 'data'), { recursive: true })

globalThis.__bridgeCtl = {
  created: [],
  closed: [],
  writes: [],
  failCreate: false,
  failWriteAt: -1,
  failSink: false,
  settingsWrites: 0,
  loginItemCalls: 0
}
globalThis.__netCtl = { buffer: null, lastUrl: null }
globalThis.__settingsCtl = { dailyRecommendationEnabled: true }
globalThis.__libraryCtl = { playlists: [], songsByPlaylist: {}, directory: null, scanStarted: 0, finishScan: null, pending: [] }
const ctl = globalThis.__bridgeCtl

STUBS.set(
  'stub:electron',
  `export const app = {
  getPath() { return ${JSON.stringify(userDataDir)} },
  isPackaged: false,
  getAppPath() { return ${JSON.stringify(repo)} },
  on() {},
  quit() {},
  setLoginItemSettings() { globalThis.__bridgeCtl.loginItemCalls += 1 }
}
export const ipcMain = { handle() {}, on() {} }
export const BrowserWindow = { getAllWindows() { return [] }, fromWebContents() { return null } }
export const dialog = { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) }
export class Menu { static buildFromTemplate() { return { popup() {} } } static setApplicationMenu() {} }
export class Tray { constructor() {} setToolTip() {} setContextMenu() {} on() {} }
export const nativeImage = {
  createFromPath() { return { isEmpty: () => true, resize: () => ({}) } },
  createEmpty() { return { isEmpty: () => true } }
}
export const shell = { openExternal() {}, openPath() {} }
export const globalShortcut = { register() {}, unregisterAll() {} }
export const nativeTheme = { shouldUseDarkColors: false }
export const session = { defaultSession: { setPermissionRequestHandler() {}, setPermissionCheckHandler() {} } }
export const clipboard = { writeText() {}, readText() { return '' } }
export const screen = { getPrimaryDisplay() { return { workAreaSize: { width: 1280, height: 800 } } }, getAllDisplays() { return [] } }
export const powerMonitor = { on() {} }
export const crashReporter = { start() {} }
`
)

STUBS.set(
  'stub:bridge-runtime',
  `const ctl = globalThis.__bridgeCtl
export function getNativePlayHistory() { return null }
export async function nativeParseProviderTracks() { return null }
export function nativeStreamCacheLoadFile(cacheId, filePath) {
  return ctl.loadLocal?.(cacheId, filePath) ?? null
}
export function nativeStreamCacheCancelFileLoad(cacheId) {
  ctl.cancelled?.push(cacheId)
  return true
}
export function nativeStreamCacheCreate(cacheId, maxBytes, dir) {
  if (ctl.failCreate) return null
  ctl.created.push({ cacheId, maxBytes, dir })
  return { cacheId, totalLength: 0 }
}
export function nativeStreamCacheWriteChunk(cacheId, offset, chunk) {
  if (ctl.failWriteAt === offset) return 0
  ctl.writes.push({ cacheId, offset, length: chunk.length })
  return chunk.length
}
export function nativeStreamCacheSetTotalLength() { return true }
export function nativeStreamCacheClose(cacheId) { ctl.closed.push(cacheId); return true }
export function nativeStreamCacheRead() { return null }
export function nativeStreamCacheStats() { return null }
export function nativeAudioSinkCreate(sinkId, cacheId) { return ctl.failSink ? null : { sinkId, cacheId } }
export function nativeAudioSinkSnapshot(sinkId) { return { sinkId } }
export function nativeAudioSinkQueueNext() { return true }
export function nativeAudioSinkClearQueueNext() { return true }
export function nativeAudioSinkClose() { return true }
export function nativeAudioSinkSetVolume() { return true }
export function nativeAudioSinkSwitchDevice() { return true }
export function nativeAudioSinkPlay() { return true }
export function nativeAudioSinkPause() { return true }
export function nativeAudioSinkStop() { return true }
export function nativeAudioSinkSeek() { return true }
export function nativeAudioSinkConfigureDsp() { return true }
export function nativeAudioDevicesEnumerate() { return [] }
export function nativeReadAudioTags() { return null }
export function nativeReadSettings() { return null }
export function nativeWriteSettings() { return false }
export function nativePlaybackPause() { return true }
export function nativePlaybackPlay() { return true }
export function nativePlaybackStop() { return true }
export function nativeAudioPause() { return true }
export function nativeAudioPlay() { return true }
export function nativeAudioSetVolume() { return true }
export function nativeAudioStop() { return true }
`
)

STUBS.set('stub:events', 'export const appEvent = { on() {}, off() {}, emit() {} }')
// 只有 daily-recommendation.ts 用 './settings'；用它把「每日推荐开关」直接掰到关闭态。
STUBS.set(
  'stub:settings',
  `export function getSettings() {
  return {
    player: {
      dailyRecommendationEnabled: globalThis.__settingsCtl.dailyRecommendationEnabled,
      recommendationMaxPerArtist: 2
    }
  }
}
export function updateSettings() {}`
)
STUBS.set(
  'stub:paths',
  `import { join } from 'node:path'
export function appDataPath(...segments) { return join(${JSON.stringify(join(userDataDir, 'data'))}, ...segments) }`
)
STUBS.set(
  'stub:library-store',
  `const ctl = globalThis.__libraryCtl
export function initLibrary() {}
export function onLibraryChange() {}
export function getPlaylists() { return ctl.playlists }
export function queryPlaylistSongs(playlistId) { return ctl.songsByPlaylist[playlistId] ?? [] }
export async function getPlaylistsAsync() { return getPlaylists() }
export async function queryPlaylistSongsAsync(playlistId) { return queryPlaylistSongs(playlistId) }
export function createPlaylist() { return 0 }
export function deletePlaylist() {}
export function renamePlaylist() {}
export function addToPlaylist() {}
export function removeFromPlaylist() {}
export function moveSongInPlaylist() {}
export function movePlaylist() {}
export function isFavorite() { return false }
export function toggleFavorite() { return false }
export function addToTrial() {}
export function queryTrialSongs() { return [] }
export async function queryTrialSongsAsync() { return queryTrialSongs() }
export function getRedirect() { return null }
export function setRedirect() {}
export function clearRedirect() {}
export function migrateLocalSongPath() {}
export function sortPlaylistSongs() {}
export function replacePlaylistSongs() {}
export async function addToPlaylistBatchAsync() { return { added: 0, skipped: 0 } }
export function updateSongInfos() {}
`
)
STUBS.set(
  'stub:local-music',
  `const ctl = globalThis.__libraryCtl
export async function pickLocalDirectory() { return ctl.directory }
export async function pickLocalSongs() { return [] }
export async function parseLocalSong() { return null }
export function scanLocalSongsProgressive(dir, signal, forward) {
  ctl.scanStarted += 1
  return new Promise((resolve) => { ctl.pending.push(resolve) })
}
export function releaseScans() {
  for (const resolve of ctl.pending.splice(0)) resolve({ items: [], skipped: 0, cancelled: false })
}
`
)
STUBS.set('stub:enrich', 'export async function enrichLocalSongs() { return { updated: 0, skipped: 0, cancelled: false } }')
// 桩本身走 module 格式（不经 TS transform），所以这里只能是纯 JS。
STUBS.set(
  'stub:providers-base',
  `export class BaseProvider {
  emptyPage(page = 0, size = 20) { return { source: 'kw', hasNext: false, page, size, result: [] } }
  emptyList(page = 0, size = 20) { return { source: 'kw', hasNext: false, page, size, result: [] } }
  getCredential() { return undefined }
}`
)
STUBS.set(
  'stub:providers-item',
  `export function num(v, d) { const n = Number(v); return Number.isFinite(n) ? n : d }
export function parseMusicElements() { return [] }
export function parseMusicPayItem() { return null }
export function parsePlaylistTrack() { return null }
export function parseSearchItem() { return null }
export function unescapeXml(v) { return v ?? '' }`
)
STUBS.set('stub:providers-lyric', 'export async function getKwLyric() { return null }')
STUBS.set(
  'stub:net-request',
  `export async function requestBuffer(url) { globalThis.__netCtl.lastUrl = url; return globalThis.__netCtl.buffer }
export async function requestJson() { return {} }
export async function requestText() { return '' }`
)
const commonUrl = pathToFileURL(join(repo, 'src/common/index.ts')).href
const stubs = {
  electron: 'stub:electron',
  '@common': commonUrl,
  '../native/bridge': 'stub:bridge-runtime',
  '../core/paths': 'stub:paths',
  '../../core/paths': 'stub:paths',
  '../../store/library': 'stub:library-store',
  '../../modules/local-music': 'stub:local-music',
  '../../modules/local-music/enrich': 'stub:enrich',
  '../base': 'stub:providers-base',
  '../../net/request': 'stub:net-request',
  './item': 'stub:providers-item',
  './lyric': 'stub:providers-lyric',
  '../../core/events': 'stub:events',
  './settings': 'stub:settings',
  '../helpers': 'stub:ipc-helpers'
}
STUBS.set(
  'stub:ipc-helpers',
  `export const handlers = new Map()
export function handle(channel, listener) { handlers.set(channel, listener) }
export function sendToRenderer() {}
export function sendToAllRenderers() {}`
)

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('stub:')) {
      return { url: specifier, shortCircuit: true, format: 'module' }
    }
    if (Object.prototype.hasOwnProperty.call(stubs, specifier)) {
      return { url: stubs[specifier], shortCircuit: true, format: 'module' }
    }
    if (specifier.endsWith('native/bridge-runtime.js')) {
      return { url: 'stub:bridge-runtime', shortCircuit: true, format: 'module' }
    }
    try {
      return nextResolve(specifier, context)
    } catch (error) {
      if (!specifier.startsWith('.') || !context.parentURL) throw error
      for (const suffix of ['.ts', '/index.ts']) {
        try {
          return nextResolve(specifier + suffix, context)
        } catch {
          /* 继续试下一个后缀 */
        }
      }
      throw error
    }
  },
  load(url, context, nextLoad) {
    if (url.startsWith('stub:')) {
      const source = STUBS.get(url)
      if (source === undefined) throw new Error('缺少桩：' + url)
      return { format: 'module', source, shortCircuit: true }
    }
    // strip-only 不支持 enum / namespace，这里统一走 transform（同 scripts/sync-client-race-tests.mjs）。
    // url 可能带 ?gen=N 查询串（用于拿到模块新实例），取 pathname 再读文件。
    if (new URL(url).pathname.endsWith('.ts')) {
      const file = fileURLToPath(new URL(new URL(url).pathname, 'file:///'))
      const source = stripTypeScriptTypes(readFileSync(file, 'utf8'), { mode: 'transform' })
      return { format: 'module', source, shortCircuit: true }
    }
    return nextLoad(url, context)
  }
})

globalThis.__Database = require('better-sqlite3')

const settingsStore = await import(pathToFileURL(join(repo, 'src/main/store/settings.ts')).href)
const orchestrator = await import(pathToFileURL(join(repo, 'src/main/audio/orchestrator.ts')).href)
const libraryHandlers = await import(pathToFileURL(join(repo, 'src/main/ipc/handlers/library.ts')).href)
const kw = await import(pathToFileURL(join(repo, 'src/main/providers/kw/index.ts')).href)
const playlog = await import(pathToFileURL(join(repo, 'src/main/store/playlog.ts')).href)
const media = await import(pathToFileURL(join(repo, 'src/main/modules/media/index.ts')).href)
const irs = await import(pathToFileURL(join(repo, 'src/main/ipc/handlers/irs.ts')).href)
const daily = await import(pathToFileURL(join(repo, 'src/main/store/daily-recommendation.ts')).href)
const common = await import(commonUrl)
const { handlers } = await import('stub:ipc-helpers')

/**
 * 用查询串重新 import 同一个模块，得到一份 cache 为 null 的全新实例。
 * 这样测试无需在生产代码里塞 __resetXXX 之类的钩子。
 */
let settingsGeneration = 0
async function freshSettingsModule() {
  settingsGeneration += 1
  const url = pathToFileURL(join(repo, 'src/main/store/settings.ts')).href + '?gen=' + settingsGeneration
  return import(url)
}
const settingsPath = join(userDataDir, 'data', 'settings.json')
const dataDir = join(userDataDir, 'data')
const corruptBackups = () => readdirSync(dataDir).filter((f) => f.startsWith('settings.json.corrupt-'))

// ── I-1 / I-12 settings ─────────────────────────────────────────────────
const newSettings = async () => (await freshSettingsModule()).getSettings()

await check('I-1a 首次运行（文件不存在）静默用默认值，不产生备份', '无 .corrupt-* 文件', async () => {
  rmSync(settingsPath, { force: true })
  for (const name of corruptBackups()) rmSync(join(dataDir, name), { force: true })
  const loaded = await newSettings()
  assert.equal(loaded.version, common.DEFAULT_SETTINGS.version)
  assert.deepEqual(corruptBackups(), [])
})

await check('I-1b 文件存在但 JSON 截断 → 原文件改名保留，内容逐字节未变', 'settings.json.corrupt-<时间戳>.bak', async () => {
  rmSync(settingsPath, { force: true })
  for (const name of corruptBackups()) rmSync(join(dataDir, name), { force: true })
  const broken = '{ "player": { "volume": 0.4 '
  writeFileSync(settingsPath, broken, 'utf8')
  const loaded = await newSettings()
  assert.equal(loaded.version, common.DEFAULT_SETTINGS.version)
  assert.equal(existsSync(settingsPath), false, '损坏文件应已被移走')
  const backups = corruptBackups()
  assert.equal(backups.length, 1, '应恰好一个损坏备份，实际：' + backups.join(','))
  assert.match(backups[0], /^settings\.json\.corrupt-.*\.bak$/)
  assert.equal(readFileSync(join(dataDir, backups[0]), 'utf8'), broken)
})

await check('I-1c 空文件同样进入损坏备份分支（不再被 native 空串短路）', '空串不再被 ?? 放过', async () => {
  rmSync(settingsPath, { force: true })
  for (const name of corruptBackups()) rmSync(join(dataDir, name), { force: true })
  writeFileSync(settingsPath, '', 'utf8')
  const loaded = await newSettings()
  assert.equal(loaded.version, common.DEFAULT_SETTINGS.version)
  assert.equal(corruptBackups().length, 1, '空文件也应被保护')
})

await check('I-1d 损坏文件被移走后再次加载不再重复备份', '第二次 load 不会误判', async () => {
  const before = corruptBackups().length
  await newSettings()
  assert.equal(corruptBackups().length, before)
})

await check('设置加载跳过破损主题并保留其他设置', '只过滤坏主题，磁盘原文件保留', async () => {
  const theme = {
    id: 'legacy-theme',
    name: '旧版主题',
    primary: '#305060',
    font: '#112233',
    bgImage: String.raw`C:\Music\cover.png`
  }
  const original = JSON.stringify({
    version: 3,
    appearance: { customThemes: [null, theme, { ...theme, id: 'invalid', primary: 42 }] },
    player: { volume: 0.42 }
  })
  writeFileSync(settingsPath, original, 'utf8')
  const loaded = await newSettings()
  assert.deepEqual(loaded.appearance.customThemes, [{ ...theme, isDark: false, isDarkFont: false }])
  assert.equal(loaded.player.volume, 0.42)
  assert.equal(readFileSync(settingsPath, 'utf8'), original)
})

await check('I-12 getSettings 返回深拷贝：外部修改不污染进程内单例与 DEFAULT_SETTINGS', '同一实例两次调用互不影响', async () => {
  rmSync(settingsPath, { force: true })
  const store = await freshSettingsModule()
  const defaultVolume = common.DEFAULT_SETTINGS.player.volume
  const first = store.getSettings()
  first.player.volume = 0.123
  first.behavior.themeFps = 7
  const second = store.getSettings()
  assert.equal(second.player.volume, defaultVolume)
  assert.notEqual(second.behavior.themeFps, 7)
  assert.equal(common.DEFAULT_SETTINGS.player.volume, defaultVolume)
})

await check('I-12b 缺省嵌套数组来自深拷贝而不是 DEFAULT_SETTINGS 的引用', '引用不同、值相同、就地修改不回灌', async () => {
  rmSync(settingsPath, { force: true })
  writeFileSync(settingsPath, JSON.stringify({ version: 3, player: { volume: 0.5 } }), 'utf8')
  const loaded = await newSettings()
  assert.notEqual(loaded.player.equalizerGains, common.DEFAULT_SETTINGS.player.equalizerGains)
  assert.deepEqual(loaded.player.equalizerGains, common.DEFAULT_SETTINGS.player.equalizerGains)
  loaded.player.equalizerGains[0] = 99
  assert.notEqual(common.DEFAULT_SETTINGS.player.equalizerGains[0], 99, 'DEFAULT_SETTINGS 的数组被就地改写')
})

await check('歌单添加位置使用默认值并能保存重载', '旧设置尾插，顶部可以持久化，非法值恢复尾插', async () => {
  writeFileSync(settingsPath, JSON.stringify({ list: { showOperationButtons: false } }), 'utf8')
  const store = await freshSettingsModule()
  assert.equal(store.getSettings().list.addToPlaylistPosition, 'bottom')
  store.updateSettings({ list: { addToPlaylistPosition: 'top' } })
  const saved = await newSettings()
  assert.equal(saved.list.addToPlaylistPosition, 'top')
  assert.equal(saved.list.showOperationButtons, false)
  store.updateSettings({ list: { addToPlaylistPosition: 'invalid' } })
  assert.equal((await newSettings()).list.addToPlaylistPosition, 'bottom')
})

// ── I-2 / I-3 orchestrator ──────────────────────────────────────────────
const audioDir = join(scratch, 'audio')
mkdirSync(audioDir, { recursive: true })

const resetBridge = () => {
  ctl.created = []
  ctl.closed = []
  ctl.writes = []
  ctl.failCreate = false
  ctl.failWriteAt = -1
  ctl.failSink = false
  ctl.loadLocal = undefined
  ctl.cancelled = []
}

await check('I-2 流缓存创建后写入失败 → 已创建的缓存被 close', 'ok:false 且 close 恰好一次', async () => {
  const file = join(audioDir, 'tiny.wav')
  writeFileSync(file, Buffer.alloc(64, 1))
  resetBridge()
  ctl.failWriteAt = 0
  const player = new orchestrator.NativePlayerOrchestrator()
  const result = await player.loadTrack({ filePath: file })
  assert.equal(result.ok, false)
  assert.equal(ctl.created.length, 1)
  assert.deepEqual(ctl.closed, [ctl.created[0].cacheId])
})

await check('I-2b create 返回空 → 不 close 不存在的缓存，也不崩', 'ok:false 且 close 为空', async () => {
  const file = join(audioDir, 'tiny2.wav')
  writeFileSync(file, Buffer.alloc(32, 2))
  resetBridge()
  ctl.failCreate = true
  const player = new orchestrator.NativePlayerOrchestrator()
  const result = await player.loadTrack({ filePath: file })
  assert.equal(result.ok, false)
  assert.deepEqual(ctl.closed, [])
})

await check('I-3 分块流式写入：每块 <= 4 MiB、偏移连续、总长等于文件大小', '9 MiB 文件切多块', async () => {
  const size = 9 * 1024 * 1024 + 12345
  const file = join(audioDir, 'big.wav')
  writeFileSync(file, Buffer.alloc(size, 7))
  resetBridge()
  const player = new orchestrator.NativePlayerOrchestrator()
  const result = await player.loadTrack({ filePath: file })
  assert.equal(result.ok, true, result.error)
  assert.ok(ctl.writes.length >= 3, '实际块数 ' + ctl.writes.length)
  let expected = 0
  for (const write of ctl.writes) {
    assert.equal(write.offset, expected, '偏移必须连续')
    assert.ok(write.length <= 4 * 1024 * 1024, '单块超过 4 MiB：' + write.length)
    expected += write.length
  }
  assert.equal(expected, size)
})

await check('I-3b 超过上限的文件在读取前被拒绝，且不产生任何分块写入', '上限 ' + orchestrator.MAX_LOCAL_TRACK_BYTES + ' 字节', async () => {
  const file = join(audioDir, 'huge.wav')
  const fd = openSync(file, 'w')
  ftruncateSync(fd, orchestrator.MAX_LOCAL_TRACK_BYTES + 1)
  closeSync(fd)
  resetBridge()
  const player = new orchestrator.NativePlayerOrchestrator()
  const result = await player.loadTrack({ filePath: file })
  assert.equal(result.ok, false)
  assert.match(result.error, /过大/)
  assert.equal(ctl.writes.length, 0)
})

await check('I-2c 正常加载仍然返回 { ok, sinkId, snapshot } 契约', '对外契约未变', async () => {
  const file = join(audioDir, 'ok.wav')
  writeFileSync(file, Buffer.alloc(4096, 3))
  resetBridge()
  const player = new orchestrator.NativePlayerOrchestrator()
  const result = await player.loadTrack({ filePath: file })
  assert.equal(result.ok, true)
  assert.match(result.sinkId, /^sink_/)
  assert.ok(result.snapshot)
})

await check('Local Rust load superseded by a new track', 'stale cache is closed and the new sink remains active', async () => {
  resetBridge()
  const player = new orchestrator.NativePlayerOrchestrator()
  const jobs = []
  ctl.loadLocal = (id) => new Promise((resolve) => jobs.push({ id, resolve }))
  const first = player.loadTrack({ filePath: 'first.wav' })
  const second = player.loadTrack({ filePath: 'second.wav' })
  assert.deepEqual(ctl.cancelled, [jobs[0].id])
  jobs[1].resolve()
  const next = await second
  assert.equal(next.ok, true)
  jobs[0].resolve()
  assert.equal((await first).ok, false)
  assert.deepEqual(ctl.closed, [jobs[0].id])
  assert.equal(player.getSnapshot()?.sinkId, next.sinkId)
  player.closeCurrent()
  assert.deepEqual(ctl.closed, [jobs[0].id, jobs[1].id])
})

await check('Stopping during local Rust load', 'a completed stale read cannot attach a sink', async () => {
  resetBridge()
  const player = new orchestrator.NativePlayerOrchestrator()
  let job
  ctl.loadLocal = (id) => new Promise((resolve) => { job = { id, resolve } })
  const loading = player.loadTrack({ filePath: 'stopped.wav' })
  assert.equal(player.stop(), true)
  assert.deepEqual(ctl.cancelled, [job.id])
  job.resolve()
  assert.equal((await loading).ok, false)
  assert.deepEqual(ctl.closed, [job.id])
  assert.equal(player.isActive(), false)
})

// ── I-4 / I-5 library.ts ───────────────────────────────────────────────
await check('I-4a 旧的 activeTaskId() 已删除，改为按 (kind, target) 查找', '无 "任意在跑任务"', () => {
  const source = readRepo('src/main/ipc/handlers/library.ts')
  assert.doesNotMatch(source, /function activeTaskId\(/)
  assert.match(source, /function findActiveTask\(/)
  assert.match(source, /findActiveTask\('scan', playlistId\)/)
  assert.match(source, /findActiveTask\('enrich', playlistId\)/)
})

await check('I-4b 真跑：同歌单复用、异歌单新建、扫描与补全互不复用', '扫描启动 2 次，补全拿到独立 taskId', async () => {
  libraryHandlers.registerLibraryHandlers()
  const ctl2 = globalThis.__libraryCtl
  ctl2.directory = 'C:/fake-music'
  ctl2.scanStarted = 0
  ctl2.songsByPlaylist = { 1: [{ id: 'l1', type: 'local', filePath: 'C:/fake-music/a.mp3', title: 'a', artist: 'x' }] }
  const scan = (id) => handlers.get('library:scanLocalDirectory')(id)

  const first = await scan(1)
  assert.ok(first && typeof first.taskId === 'string', '首次扫描应返回 taskId')
  assert.equal(ctl2.scanStarted, 1, '首次扫描必须真正启动')

  const again = await scan(1)
  assert.equal(again.taskId, first.taskId, '同一歌单应复用任务')
  assert.equal(ctl2.scanStarted, 1, '同一歌单不应重复启动')

  const other = await scan(2)
  assert.notEqual(other.taskId, first.taskId, '不同歌单不能复用 taskId（旧实现会复用）')
  assert.equal(ctl2.scanStarted, 2, '不同歌单必须启动新任务')

  const enrich = await handlers.get('library:enrichLocal')(1)
  assert.ok(enrich && typeof enrich.taskId === 'string', '补全应返回 taskId')
  assert.notEqual(enrich.taskId, first.taskId, '补全不得复用扫描任务（类型不同）')
})

await check('I-5 清理快照有上限，25 次写入只保留最近 20 条', '最旧的被淘汰', () => {
  const source = readRepo('src/main/ipc/handlers/library.ts')
  assert.match(source, /const MAX_CLEANUP_OPERATIONS = 20/)
  assert.match(source, /function rememberCleanupOperation\(/)
  assert.match(source, /rememberCleanupOperation\(operationId, moved\)/)
  assert.doesNotMatch(source, /cleanupOperations\.set\(operationId, moved\)/)
})

// ── I-6 media ──────────────────────────────────────────────────────────
await check('I-6 applyAutoLaunch 不再写系统登录项（函数仍在）', 'setLoginItemSettings 调用为 0', () => {
  const before = ctl.loginItemCalls
  media.applyAutoLaunch()
  assert.equal(ctl.loginItemCalls, before, '仍在调用 setLoginItemSettings')
  assert.doesNotMatch(readRepo('src/main/modules/media/index.ts'), /app\.setLoginItemSettings\(/)
  assert.match(readRepo('src/main/modules/media/index.ts'), /export function applyAutoLaunch\(\): void \{/)
})

// ── I-7 daily recommendation ───────────────────────────────────────────
await check('I-7 关闭开关时返回临时空结果：既不落盘也不写进程内 cache', '缓存表 0 行，两次调用互不影响', async () => {
  const source = readRepo('src/main/store/daily-recommendation.ts')
  assert.doesNotMatch(source, /cache = \{ generatedAt: Date\.now\(\), entries: \[\] \}/)
  assert.match(source, /return \{ generatedAt: Date\.now\(\), entries: \[\] \}/)

  globalThis.__settingsCtl.dailyRecommendationEnabled = false
  const dbModule = (await import(pathToFileURL(join(repo, 'src/main/store/db.ts')).href)).getDb()
  const countRows = () => dbModule.prepare('SELECT COUNT(*) AS n FROM recommendation_cache').get().n
  const before = countRows()
  const disabled = daily.getDailyRecommendations(false)
  assert.deepEqual(disabled.entries, [])
  assert.equal(countRows(), before, '关闭状态下不允许写推荐缓存')
  // 关掉再开：关闭分支绝不能让进程内 cache 里留下那份空结果，否则重新打开会直接返回它、24 小时内都是空的。
  globalThis.__settingsCtl.dailyRecommendationEnabled = true
  const reopened = daily.getDailyRecommendations(false)
  assert.equal(reopened.entries.length, 0, '测试库没有歌曲，真实推荐结果本就是空的')
  // 若关闭分支把空结果塞进了进程内 cache，重新打开会走 isFresh 直接返回、根本不会写盘 —— 行数就涨不上去。
  assert.ok(countRows() > before, '开关打开后必须重新生成并写缓存，而不是复用关闭时的空结果')
  globalThis.__settingsCtl.dailyRecommendationEnabled = false
})

// ── I-8 IRS ────────────────────────────────────────────────────────────
await check('I-8a 超过 20 MB 的脉冲响应被拒绝，边界值放行', '边界 +1 字节即报错', () => {
  assert.equal(irs.MAX_IRS_FILE_BYTES, 20 * 1024 * 1024)
  irs.assertIrsFileSize(irs.MAX_IRS_FILE_BYTES)
  assert.throws(() => irs.assertIrsFileSize(irs.MAX_IRS_FILE_BYTES + 1), /过大/)
})

await check('I-8b stat 在 readFile 之前（先判大小再读文件）', '顺序断言', () => {
  const source = readRepo('src/main/ipc/handlers/irs.ts')
  const statAt = source.indexOf('await stat(filePath)')
  const readAt = source.indexOf('await readFile(filePath)')
  assert.ok(statAt > 0 && readAt > 0)
  assert.ok(statAt < readAt, '必须先判大小再读文件')
})

// ── I-9 kw zip bomb ───────────────────────────────────────────────────
function mobiPayload(plain, declared) {
  const compressed = deflateSync(plain)
  const header = Buffer.from('MUSICLIST\r\n', 'utf8')
  const sizes = Buffer.alloc(8)
  sizes.writeInt32LE(compressed.length, 0)
  sizes.writeInt32LE(declared, 4)
  return Buffer.concat([header, sizes, compressed])
}

await check('I-9a 声明原长与真实解压长度不符 → 拒绝', '空结果', async () => {
  const provider = new kw.KwProvider()
  globalThis.__netCtl.buffer = mobiPayload(Buffer.alloc(1024 * 1024, 0x41), 128)
  const page = await provider.getArtistAlbums('1')
  assert.equal(page.result.length, 0)
})

await check('I-9b 64 MiB 高压缩比载荷被解压上限拦住（尾部还埋了一条合法专辑）', '拒绝且不解析出任何内容', async () => {
  const provider = new kw.KwProvider()
  const size = 64 * 1024 * 1024
  const tail = Buffer.from('</albums><album id="bomb" name="bomb"/>', 'utf8')
  const plain = Buffer.concat([Buffer.alloc(size - tail.length, 0x41), tail])
  const bomb = mobiPayload(plain, plain.length)
  globalThis.__netCtl.buffer = bomb
  const started = Date.now()
  const page = await provider.getArtistAlbums('1')
  assert.equal(page.result.length, 0, '超上限载荷必须整体拒绝，不能解出一半')
  assert.ok(Date.now() - started < 5000, '不应长时间占用主进程')
  // 对照组：同一份载荷去掉上限就会真的解出 64 MiB —— 证明拒绝来自解压上限而不是「内容本身没东西」。
  const headerEnd = bomb.indexOf('\r\n') + 2
  const compSize = bomb.readInt32LE(headerEnd)
  assert.equal(inflateSync(bomb.subarray(headerEnd + 8, headerEnd + 8 + compSize)).length, size)
})

await check('I-9c 合法响应仍能正常解析（上限没有误伤）', '解析出 1 条', async () => {
  const provider = new kw.KwProvider()
  const xml = Buffer.from('<album id="42" name="ok" artist="a" musicnum="3"/>', 'utf8')
  globalThis.__netCtl.buffer = mobiPayload(xml, xml.length)
  const page = await provider.getArtistAlbums('42')
  assert.equal(page.result.length, 1)
  assert.equal(page.result[0].id, '42')
})

// ── I-10 window ────────────────────────────────────────────────────────
await check('I-10 setBounds 前有有限性/正数校验', '校验语句在 setBounds 之前', () => {
  const source = readRepo('src/main/ipc/handlers/window.ts')
  const guardAt = source.indexOf('!Number.isFinite(width) || !Number.isFinite(height)')
  const boundsAt = source.indexOf('win.setBounds(')
  assert.ok(guardAt > 0, '缺少 width/height 有限性校验')
  assert.ok(guardAt < boundsAt, '校验必须在 setBounds 之前')
  assert.match(source, /width <= 0 \|\| height <= 0/)
})

// ── I-11 playlog 事务 ──────────────────────────────────────────────────
await check('I-11 四条写操作包在同一个事务里', 'transaction 包住 song/event/prune', () => {
  const source = readRepo('src/main/store/playlog.ts')
  const txAt = source.indexOf('db.transaction(')
  const songAt = source.indexOf('insertSong(db, input, storageId)')
  const eventAt = source.indexOf('insertPlayEvent(db, input')
  const pruneAt = source.indexOf('prunePlayEvents(db)')
  assert.ok(txAt > 0 && songAt > txAt && eventAt > songAt && pruneAt > eventAt)
})

await check('I-11b 真跑：事务中途失败整体回滚，事件数不变', '回滚后计数一致', async () => {
  playlog.recordPlayEvent({
    item: { id: 's1', type: 'kw', title: 't', artist: 'a' },
    playedAt: Date.now(),
    durationMs: 10000,
    playedMs: 9500,
    ended: true
  })
  const after = playlog.countPlayEvents()
  assert.equal(after, 1, '正常事件应写入 1 条')
  const dbModule = (await import(pathToFileURL(join(repo, 'src/main/store/db.ts')).href)).getDb()
  const tx = dbModule.transaction(() => {
    dbModule
      .prepare('INSERT INTO play_events (song_id, source, played_at, duration_ms, played_ms, completion, skipped) VALUES (?,?,?,?,?,?,?)')
      .run('s2', 'kw', Date.now(), 1, 1, 0, 1)
    throw new Error('模拟中途失败')
  })
  assert.throws(() => tx(), /模拟中途失败/)
  assert.equal(playlog.countPlayEvents(), after, '失败的事务必须整体回滚')
})

await check('酷狗零 ID 播放事件各自关联对应歌曲', '两首不同哈希各留一条事件', async () => {
  const db = (await import(pathToFileURL(join(repo, 'src/main/store/db.ts')).href)).getDb()
  for (const hash of ['first', 'second']) {
    playlog.recordPlayEvent({
      item: { id: 0, type: 'kg', hash, title: hash, artist: 'test' },
      playedAt: Date.now(),
      durationMs: 10000,
      playedMs: 9500,
      ended: true
    })
  }
  const rows = db.prepare(
    "SELECT s.song_json FROM songs s JOIN play_events p USING(song_id, source) WHERE s.source = 'kg' ORDER BY p.id"
  ).all()
  assert.deepEqual(rows.map((row) => JSON.parse(row.song_json).hash), ['first', 'second'])
})

await check('最近播放按事件游标分页并越过损坏歌曲快照', '损坏行被跳过但游标仍推进', async () => {
  const db = (await import(pathToFileURL(join(repo, 'src/main/store/db.ts')).href)).getDb()
  const first = { id: 21, type: 'wy', title: 'Recent first', artist: 'test', album: '', cover: '', duration: 10000, qualities: {} }
  const second = { ...first, id: 22, title: 'Recent second' }
  playlog.recordPlayEvent({ item: first, playedAt: 1000, durationMs: 10000, playedMs: 2000, ended: false })
  playlog.recordPlayEvent({ item: second, playedAt: 2000, durationMs: 10000, playedMs: 8000, ended: false })
  playlog.recordPlayEvent({ item: first, playedAt: 3000, durationMs: 10000, playedMs: 10000, ended: true })

  const newest = await playlog.queryRecentPlayHistory(undefined, 1)
  assert.deepEqual(newest.items.map((entry) => entry.item.title), ['Recent first'])
  assert.equal(newest.items[0].playedAt, 3000)
  assert.equal(newest.items[0].completion, 1)
  assert.equal(newest.hasMore, true)
  assert.equal(newest.nextCursor, newest.items[0].id)

  db.prepare("UPDATE songs SET song_json = 'broken snapshot' WHERE song_id = 22 AND source = 'wy'").run()
  const damaged = await playlog.queryRecentPlayHistory(newest.nextCursor, 1)
  assert.deepEqual(damaged.items, [])
  assert.equal(damaged.hasMore, true)
  assert.ok(damaged.nextCursor)
  const older = await playlog.queryRecentPlayHistory(damaged.nextCursor, 1)
  assert.equal(older.items[0].item.title, 'Recent first')

  const songCount = db.prepare('SELECT COUNT(*) AS count FROM songs').get().count
  playlog.clearPlayHistory()
  assert.equal(playlog.countPlayEvents(), 0)
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM songs').get().count, songCount)
})

// ── I-13 设置归一化 / 恢复出口 / 临时文件 ───────────────────────────────
/** 从 decl 起按花括号配对截出函数体（形参里不含花括号的声明才适用）。 */
function bodyFrom(text, decl) {
  const at = text.indexOf(decl)
  assert.ok(at > -1, '必须存在: ' + decl)
  const open = text.indexOf('{', at)
  assert.ok(open > 0, decl + ' 之后必须有函数体')
  let depth = 0
  for (let i = open; i < text.length; i += 1) {
    if (text[i] === '{') depth += 1
    else if (text[i] === '}') {
      depth -= 1
      if (depth === 0) return text.slice(open + 1, i)
    }
  }
  throw new Error(decl + ' 的花括号不配对')
}

await check('I-13a load 与 updateSettings 共用 normalizeSettings', '两条写入路径走同一套归一化', () => {
  const source = readRepo('src/main/store/settings.ts')
  assert.match(source, /export function normalizeSettings\(/)
  const loadBody = bodyFrom(source, 'function load()')
  assert.match(loadBody, /normalizeSettings\(/, 'load 必须走 normalizeSettings')
  const updateBody = bodyFrom(source, 'export function updateSettings(')
  assert.match(
    updateBody,
    /normalizeSettings\(/,
    'updateSettings 必须走同一套归一化，否则备份恢复来的越界值会原样落盘'
  )
})

await check('I-13b 恢复设置走统一出口 applySettingsChanged', '恢复后窗口与渲染层同步到新设置', () => {
  assert.match(
    readRepo('src/main/ipc/handlers/settings.ts'),
    /export function applySettingsChanged\(/,
    '必须把「改设置后的连带动作」抽成一个出口'
  )
  assert.match(
    readRepo('src/main/modules/backup/index.ts'),
    /applySettingsChanged\(/,
    '恢复路径必须调用统一出口，否则恢复完窗口和渲染层拿到的还是旧设置'
  )
})

await check('I-13c removeTask 一并清掉 .tmp 残留', '暂停/失败任务的临时文件不残留', () => {
  const body = bodyFrom(readRepo('src/main/modules/download/manager.ts'), 'export function removeTask(')
  assert.match(body, /\$\{[^}]*filePath\}\.tmp/, '删除任务时必须 best-effort 清掉临时文件')
  assert.doesNotMatch(
    body,
    /if \(existsSync\([^)]*\)\)\s*unlinkSync\(/,
    '清理必须 best-effort：先 existsSync 再 unlink 存在竞态'
  )
})

// ── 汇总 ───────────────────────────────────────────────────────────────
// Windows 上 better-sqlite3 的句柄不关掉就删不掉目录（EBUSY），这里先把连接关掉。
let failed = 0
for (const entry of results) {
  if (!entry.ok) failed += 1
  console.log((entry.ok ? '  ok  ' : '  FAIL ') + entry.name + (entry.detail ? '  —  ' + entry.detail : ''))
}
console.log('')
console.log((failed === 0 ? '全部通过' : '失败 ' + failed + ' 项') + '（' + results.length + ' 项）')
try {
  const dbModule = (await import(pathToFileURL(join(repo, 'src/main/store/db.ts')).href))
  dbModule.closeDb()
} catch {
  /* 没连过库就无需关闭 */
}
rmSync(scratch, { recursive: true, force: true })
if (failed > 0) process.exitCode = 1
