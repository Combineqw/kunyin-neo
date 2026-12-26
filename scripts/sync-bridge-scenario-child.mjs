// Scenario child for scripts/sync-rust-native-tests.mjs (MR-04).
// Runs production store/library.ts + sync/listBridge.ts + sync/codec.ts + sync/crypto.ts
// against an isolated on-disk SQLite v9 database with either the native list planner
// or the legacy JS reference (KUNYIN_LEGACY_SYNC_JS=1), then dumps all tables.
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { createRequire, registerHooks, stripTypeScriptTypes } from 'node:module'
import { DatabaseSync } from 'node:sqlite'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(here, '..')
const require = createRequire(import.meta.url)
const BetterSqlite = require(join(repoRoot, 'node_modules', 'better-sqlite3'))

const srcRoot = process.env.SYNC_MR04_SRC_ROOT
  ? resolve(process.env.SYNC_MR04_SRC_ROOT)
  : repoRoot
const dbFile = process.env.SYNC_MR04_DB_FILE
const outFile = process.env.SYNC_MR04_OUT
const mode = process.env.SYNC_MR04_MODE ?? 'rust'
const dispatchCalls = { build: 0, planList: 0, planAction: 0, codecFrom: 0 }

assert.ok(dbFile && outFile, 'SYNC_MR04_DB_FILE and SYNC_MR04_OUT are required')
if (mode === 'legacy') process.env.KUNYIN_LEGACY_SYNC_JS = '1'
else delete process.env.KUNYIN_LEGACY_SYNC_JS

// Deterministic clock for row timestamps across the two runs.
Date.now = () => 1700000000000

const bridgeFile = pathToFileURL(join(srcRoot, 'src/main/native/bridge-runtime.js')).href
const rawDb = new DatabaseSync(dbFile)
rawDb.exec(`
  CREATE TABLE IF NOT EXISTS songs (song_id INTEGER, source TEXT, song_json TEXT, PRIMARY KEY(song_id, source));
  CREATE TABLE IF NOT EXISTS playlists (playlist_id INTEGER PRIMARY KEY, name TEXT, created_at INTEGER,
    remote_source TEXT, remote_id TEXT, auto_refresh INTEGER DEFAULT 0,
    is_system INTEGER DEFAULT 0, system_kind TEXT, sort_order INTEGER DEFAULT 0);
  CREATE TABLE IF NOT EXISTS playlist_songs (playlist_id INTEGER, song_id INTEGER, source TEXT,
    added_at INTEGER, position INTEGER, PRIMARY KEY(playlist_id, song_id, source));
  CREATE TABLE IF NOT EXISTS song_redirects (song_id INTEGER, source TEXT, target_song_json TEXT, created_at INTEGER);
  CREATE TABLE IF NOT EXISTS play_events (id INTEGER PRIMARY KEY AUTOINCREMENT, song_id INTEGER, source TEXT, played_at INTEGER);
  CREATE TABLE IF NOT EXISTS song_metadata (song_id INTEGER, source TEXT, tags_json TEXT, updated_at INTEGER, PRIMARY KEY(song_id, source));
`)

const dbFacade = {
  name: dbFile,
  prepare: (...args) => rawDb.prepare(...args),
  transaction:
    (fn) =>
    (...args) => {
      rawDb.exec('BEGIN IMMEDIATE')
      try {
        const result = fn(...args)
        rawDb.exec('COMMIT')
        return result
      } catch (error) {
        rawDb.exec('ROLLBACK')
        throw error
      }
    }
}

// Patch library.ts's is-onchange SQL probe (pragma_data_version works on node:sqlite too).
globalThis.__syncMr04Db = dbFacade
const stubs = new Map([
  [
    'stub:db',
    `
    export function getDb() { return globalThis.__syncMr04Db }
    export const SYSTEM_KIND_FAVORITES='favorites', SYSTEM_KIND_TRIAL='trial',
      SYSTEM_FAVORITES_NAME='favorites', SYSTEM_TRIAL_NAME='trial',
      TABLE_PLAYLIST_SONGS='playlist_songs', TABLE_PLAYLISTS='playlists',
      TABLE_PLAY_EVENTS='play_events', TABLE_SONG_METADATA='song_metadata',
      TABLE_SONG_REDIRECTS='song_redirects', TABLE_SONGS='songs';
  `
  ],
  ['stub:daily', 'export function invalidateDailyRecommendations() {}'],
  ['stub:library-index', 'export function scheduleLibraryIndex() {}; export async function readIndexedLibraryPage() { return null }'],
  ['stub:library-live', 'export const readLiveLibraryPage = async () => null, readLiveLibraryPlaylists = async () => null, readLiveLibrarySongs = async () => null, readLiveLibrarySongKeys = async () => null, addLivePlaylistSongs = async () => null, replaceLivePlaylistSongs = async () => false, runLiveLibraryWrite = undefined, runLiveLibraryBatch = undefined'],
  ['stub:settings', 'export function getSettings() { return { list: { addToPlaylistPosition: "bottom" } } }'],
  ['stub:local', 'export function localSongId() { return 0 }']
])
// Provide dispatch wrapper only when explicitly requested for instrumentation.
const instrument = process.env.SYNC_MR04_INSTRUMENT === '1'
const dispatchPath = join(srcRoot, 'src/main/modules/sync/native-dispatch.js')
const dispatchSource = readFileSync(dispatchPath, 'utf8')
const dispatchInstrumented = dispatchSource.replace(
  '  if (legacySyncJsForced()) return undefined',
  '  if (legacySyncJsForced()) return undefined; globalThis.__syncMr04DispatchCalls.push(name);'
)
globalThis.__syncMr04DispatchCalls = []

const alias = {
  './db': 'stub:db',
  './daily-recommendation': 'stub:daily',
  './library-index': 'stub:library-index',
  './library-live': 'stub:library-live',
  './settings': 'stub:settings',
  '../modules/local-music/core': 'stub:local'
}

registerHooks({
  resolve(specifier, context, next) {
    if (specifier === '@common') {
      return { url: pathToFileURL(join(srcRoot, 'src/common/types/music.ts')).href, shortCircuit: true }
    }
    if (instrument && context.parentURL && (specifier === './native-dispatch.js' || specifier.endsWith('/native-dispatch.js'))) {
      return { url: 'data:text/javascript,' + encodeURIComponent(dispatchInstrumented), shortCircuit: true }
    }
    if (specifier.endsWith('/native/bridge-runtime.js') || specifier === '../../native/bridge-runtime.js') {
      return { url: bridgeFile, shortCircuit: true }
    }
    if (alias[specifier]) return { url: alias[specifier], shortCircuit: true }
    try {
      return next(specifier, context)
    } catch {
      if (!specifier.startsWith('.')) throw new Error('unresolved ' + specifier)
      for (const suffix of ['.ts', '.js', '/index.ts']) {
        try {
          return next(specifier + suffix, context)
        } catch {
          /* next */
        }
      }
      throw new Error('cannot resolve ' + specifier + ' from ' + context.parentURL)
    }
  },
  load(url, context, next) {
    if (stubs.has(url)) return { format: 'module', source: stubs.get(url), shortCircuit: true }
    if (url.startsWith('data:')) return next(url, context)
    if (url.endsWith('.ts')) {
      const source = stripTypeScriptTypes(readFileSync(fileURLToPath(url), 'utf8'), { mode: 'transform' })
      return { format: 'module', source, shortCircuit: true }
    }
    return next(url, context)
  }
})

const store = await import(pathToFileURL(join(srcRoot, 'src/main/store/library.ts')).href)
const { SyncListBridge } = await import(pathToFileURL(join(srcRoot, 'src/main/modules/sync/listBridge.ts')).href)
const codec = await import(pathToFileURL(join(srcRoot, 'src/main/modules/sync/codec.ts')).href)

const lx = (id, source = 'wy', extraMeta = {}, extra = {}) => ({
  source,
  name: '歌' + id,
  singer: '歌手' + (id % 3),
  interval: '03:05',
  meta: { songId: id, ...extraMeta },
  ...extra
})

const resetAll = () => {
  rawDb.exec('DELETE FROM playlist_songs; DELETE FROM songs; DELETE FROM playlists;')
  rawDb.exec(`INSERT INTO playlists VALUES
    (1, '试听列表', 100, NULL, NULL, 0, 1, 'trial', 0),
    (2, '我的收藏', 101, NULL, NULL, 0, 1, 'favorites', 0),
    (3, 'Synced', 102, 'lx', 'remote-list', 0, 0, NULL, 0),
    (4, '本地歌单', 103, NULL, NULL, 0, 0, NULL, 1),
    (5, '酷狗单', 104, NULL, NULL, 0, 0, NULL, 2);`)
  const seed = [
    [1, 11, 0], [1, 12, 5],
    [2, 21, 0],
    [3, 31, 0], [3, 32, 10], [3, 33, 20],
    [4, 41, 0],
    [5, 51, 0]
  ]
  for (const [pid, id, pos] of seed) {
    const item = codec.songFromJson(lx(id, 'wy'))
    store.addToPlaylistDirect(pid, JSON.stringify(item), 500 + id, pos)
  }
  // zero-id Kugou + local/joox entries to exercise synthetic id and retention rules
  const kg0 = codec.songFromJson({ source: 'kg', name: '酷狗零', meta: { songId: 0, hash: 'ABCDEF12', _qualitys: { '320k': { size: '8.2 MB', hash: 'H320' } } } })
  store.addToPlaylistDirect(3, JSON.stringify(kg0), 900, 30)
  store.addToPlaylistDirect(4, JSON.stringify({ type: 'local', id: 777, title: '本地文件', artist: '本地', album: '', cover: '', duration: 1000, qualities: {}, filePath: 'C:/music/a.flac' }), 901, 10)
  store.addToPlaylistDirect(4, JSON.stringify({ type: 'joox', id: 888, mid: 'j1', title: 'JOOX', artist: 'j', album: '', cover: '', duration: 1000, qualities: {} }), 902, 20)
}

const warnings = []
const originalWarn = console.warn
console.warn = (...args) => {
  warnings.push(args.map(String).join(' '))
  originalWarn(...args)
}

resetAll()
const callbacks = new Map()
const sent = []
let failNextRpc = false
const rpc = {
  register: (name, fn) => callbacks.set(name, fn),
  call: async (method, payload) => {
    sent.push({ method, payload })
    if (failNextRpc) throw new Error('injected push failure')
    return null
  }
}
const bridge = new SyncListBridge(() => process.env.SYNC_MR04_FORCE_OVERWRITE === '1' ? 'overwrite_remote_local' : 'merge_local_remote')
bridge.registerHandlers(rpc)
bridge.listReady = true
bridge.lastSyncedMd5 = 'initial-baseline'

const trace = []
const record = async (label, fn) => {
  try {
    const value = await fn()
    trace.push({ label, ok: true, value: value === undefined ? null : value, md5: bridge.lastSyncedMd5 })
  } catch (error) {
    trace.push({ label, ok: false, error: error.message, md5: bridge.lastSyncedMd5 })
  }
}

await record('get_features', () => callbacks.get('getEnabledFeatures')([]))
await record('get_md5', () => callbacks.get('list_sync_get_md5')([]))
const firstData = await callbacks.get('list_sync_get_list_data')([])
await record('get_list_data', () => ({
  keys: Object.keys(firstData),
  userIds: firstData.userList.map((entry) => entry.id),
  userCount: firstData.userList.length,
  defaultCount: firstData.defaultList.length
}))

await record('set_list_data_merge', () => {
  callbacks.get('list_sync_set_list_data')([
    {
      defaultList: [lx(12), lx(13)],
      loveList: [lx(22)],
      userList: [
        { id: 'remote-list', name: 'Synced', list: [lx(33), lx(31), lx(32), lx(31), lx(99, 'tx', { id: 7001, songId: 'txmid1' })] },
        { id: 'brand-new', name: '远端新歌单', list: [lx(55, 'kw'), { source: 'unknown', name: 'bad' }, null] }
      ]
    }
  ])
})

bridge.initialSyncActive = false
const actions = [
  { action: 'list_music_add', data: { id: 'remote-list', musicInfos: [lx(101), lx(102, 'kg', { hash: 'KGHASH1' })], addMusicLocationType: 'top' } },
  { action: 'list_music_add', data: { id: 'brand-new', musicInfos: [lx(103, 'kw')] } },
  { action: 'list_music_remove', data: { id: 'remote-list', ids: ['wy_31', 'kg_0_KGHASH1'] } },
  { action: 'list_music_update', data: { id: 'remote-list', musicInfos: [{ ...lx(32), name: '改名32' }] } },
  { action: 'list_music_move', data: { fromId: 'remote-list', toId: 'brand-new', musicInfos: [{ id: 'wy_33' }] } },
  { action: 'list_music_update_position', data: { id: 'brand-new', position: 0, ids: ['wy_33'] } },
  { action: 'list_add', data: { list: [{ id: 'extra-list', name: '追加列表', list: [lx(201), lx(202)] }, { id: 'brand-new', name: '重复远端id应跳过' }] } },
  { action: 'list_update', data: { list: [{ id: 'extra-list', name: '改名追加列表' }] } },
  { action: 'list_music_overwrite', data: { id: 'extra-list', musicInfos: [lx(301), lx(302)] } },
  { action: 'list_data_overwire', data: { defaultList: [lx(12)], loveList: [lx(21)], userList: [{ id: 'extra-list', name: '改名追加列表', list: [lx(302)] }] } },
  { action: 'list_music_clear', data: { id: 'brand-new' } },
  { action: 'list_remove', data: { ids: ['extra-list'] } }
]
for (const [index, action] of actions.entries()) {
  await record('action_' + index + '_' + action.action, () => callbacks.get('onListSyncAction')([action]))
}

// Overwrite-mode full sync on a fresh bridge (removeMissing=true during initial sync).
const overwriteBridge = new SyncListBridge(() => 'overwrite_remote_local')
overwriteBridge.registerHandlers({
  register: (name, fn) => callbacks.set('ov_' + name, fn),
  call: async () => null
})
bridge.initialSyncActive = false
await record('overwrite_mode_set', () => {
  overwriteBridge.initialSyncActive = true
  callbacks.get('ov_list_sync_set_list_data')([
    { defaultList: [lx(11)], loveList: [lx(21)], userList: [{ id: 'brand-new', name: '远端新歌单', list: [lx(55, 'kw')] }] }
  ])
  overwriteBridge.unregisterHandlers()
})

// Failure path: injected trigger on reorder must abort the action and preserve baseline.
rawDb.exec(`CREATE TRIGGER reject_reorder BEFORE UPDATE ON playlist_songs WHEN NEW.position != OLD.position BEGIN SELECT RAISE(FAIL, 'injected sync reorder failure'); END;`)
await record('action_fail_reorder', () =>
  callbacks.get('onListSyncAction')([{ action: 'list_data_overwrite', data: { defaultList: [lx(12), lx(11)], loveList: [], userList: [{ id: 'brand-new', name: '远端新歌单', list: [lx(32), lx(33)] }] } }])
)
rawDb.exec('DROP TRIGGER reject_reorder')
bridge.unregisterHandlers()

const tables = ['playlists', 'playlist_songs', 'songs']
const dump = {}
for (const table of tables) {
  const orderCol = table === 'songs' ? 'song_id, source' : table === 'playlists' ? 'playlist_id' : 'playlist_id, position, song_id'
  dump[table] = rawDb.prepare(`SELECT * FROM ${table} ORDER BY ${orderCol}`).all().map((r) => ({ ...r }))
}
console.warn = originalWarn
writeFileSync(
  outFile,
  JSON.stringify(
    {
      mode,
      trace,
      warnings,
      sent,
      dump,
      dispatchCounts: globalThis.__syncMr04DispatchCalls,
      distinctDispatchCount: dispatchCalls
    },
    null,
    2
  ),
  'utf8'
)
rawDb.close()
