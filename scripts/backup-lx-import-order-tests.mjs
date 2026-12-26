// LX 试听导入追加顺序守卫：真实备份/曲库/编解码实现，所有数据仅在内存 SQLite。
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { readFileSync } from 'node:fs'
import { registerHooks, stripTypeScriptTypes } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const productionPaths = [
  'src/main/store/library.ts',
  'src/main/modules/backup/index.ts',
  'src/main/modules/sync/codec.ts',
  'src/main/store/song-storage.ts',
  'src/common/types/music.ts',
  'src/main/store/library-write-queue.ts',
  'src/common/domain/themeFile.ts'
].map((name) => join(root, name))
productionPaths.push(join(root, 'src/main/modules/sync/codec-legacy.ts'))
const allowedModules = new Set(productionPaths)
const loadedModules = new Set()
const handlers = new Map()
const db = new DatabaseSync(':memory:')
let transactionDepth = 0
db.transaction = (fn) => (...args) => {
  const point = `import_${transactionDepth++}`
  db.exec(`SAVEPOINT ${point}`)
  try {
    const value = fn(...args)
    db.exec(`RELEASE ${point}`)
    return value
  } catch (error) {
    db.exec(`ROLLBACK TO ${point}; RELEASE ${point}`)
    throw error
  } finally {
    transactionDepth--
  }
}
const testState = { db, handlers, input: null, reads: 0, writes: 0, dbCalls: 0 }
globalThis.__backupLxOrderTests = testState

db.exec(`
  CREATE TABLE songs (
    song_id INTEGER, source TEXT, song_json TEXT, PRIMARY KEY(song_id, source)
  );
  CREATE TABLE playlists (
    playlist_id INTEGER PRIMARY KEY, name TEXT, created_at INTEGER,
    auto_refresh INTEGER DEFAULT 0, is_system INTEGER DEFAULT 0,
    system_kind TEXT, sort_order INTEGER DEFAULT 0
  );
  CREATE TABLE playlist_songs (
    playlist_id INTEGER, song_id INTEGER, source TEXT, added_at INTEGER,
    position INTEGER, PRIMARY KEY(playlist_id, song_id, source)
  );
  CREATE TABLE song_redirects (
    song_id INTEGER, source TEXT, target_song_json TEXT, created_at INTEGER
  );
`)

const stubs = new Map([
  ['stub:common', `export { getMusicItemCollectionKey } from ${JSON.stringify(pathToFileURL(productionPaths[4]).href)};
    export { themeConfigFromJson } from ${JSON.stringify(pathToFileURL(productionPaths[6]).href)};
    export const DEFAULT_SETTINGS = {};
    export const IpcChannels = new Proxy({}, { get: (_, name) => String(name) })`],
  ['stub:electron', 'export const dialog = {}'],
  ['stub:windows', 'export function getMainWindow() { return null }'],
  ['stub:helpers', 'export function handle(channel, callback) { globalThis.__backupLxOrderTests.handlers.set(channel, callback) }'],
  ['stub:settings-handler', 'export function applySettingsChanged() {}'],
  ['stub:settings', 'export function getSettings() { return { list: { addToPlaylistPosition: "bottom" } } }; export function updateSettings(x) { return x }'],
  ['stub:daily', 'export function invalidateDailyRecommendations() {}'],
  ['stub:library-index', 'export function scheduleLibraryIndex() {}; export async function readIndexedLibraryPage() { return null }'],
  ['stub:library-live', 'export const readLiveLibraryPage = async () => null, readLiveLibraryPlaylists = async () => null, readLiveLibrarySongs = async () => null, readLiveLibrarySongKeys = async () => null, addLivePlaylistSongs = async () => null, replaceLivePlaylistSongs = async () => false'],
  ['stub:core', 'export function localSongId() { return 0 }'],
  ['stub:fs', `
    export function readFileSync(path) {
      if (path !== 'memory.lxmc') throw new Error('Only the in-memory LX input is readable');
      globalThis.__backupLxOrderTests.reads++;
      return globalThis.__backupLxOrderTests.input;
    }
    export function writeFileSync() {
      globalThis.__backupLxOrderTests.writes++;
      throw new Error('Disk writes forbidden by this test');
    }
  `],
  ['stub:db', `
    export function getDb() {
      globalThis.__backupLxOrderTests.dbCalls++;
      return globalThis.__backupLxOrderTests.db;
    }
    export const SYSTEM_KIND_FAVORITES = 'favorites', SYSTEM_KIND_TRIAL = 'trial',
      SYSTEM_FAVORITES_NAME = 'favorites', SYSTEM_TRIAL_NAME = 'trial',
      TABLE_PLAYLIST_SONGS = 'playlist_songs', TABLE_PLAYLISTS = 'playlists',
      TABLE_PLAY_EVENTS = 'play_events', TABLE_SONG_METADATA = 'song_metadata',
      TABLE_SONG_REDIRECTS = 'song_redirects', TABLE_SONGS = 'songs';
  `,
]
])
const redirects = new Map([
  ['@common', 'stub:common'], ['electron', 'stub:electron'],
  ['../../windows/main', 'stub:windows'], ['../../ipc/helpers', 'stub:helpers'],
  ['../../ipc/handlers/settings', 'stub:settings-handler'],
  ['../../store/settings', 'stub:settings'], ['./daily-recommendation', 'stub:daily'],
  ['./settings', 'stub:settings'],
  ['./library-live', 'stub:library-live'],
  ['../modules/local-music/core', 'stub:core'], ['./db', 'stub:db'],
  ['../../store/db', 'stub:db'], ['./library-index', 'stub:library-index']
])
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (stubs.has(specifier)) return { url: specifier, shortCircuit: true }
    if (specifier === 'node:fs' && context.parentURL?.endsWith('/modules/backup/index.ts')) {
      return { url: 'stub:fs', shortCircuit: true }
    }
    if (redirects.has(specifier)) return { url: redirects.get(specifier), shortCircuit: true }
    try {
      return nextResolve(specifier, context)
    } catch (error) {
      if (!specifier.startsWith('.')) throw error
      for (const suffix of ['.ts', '/index.ts']) {
        try { return nextResolve(specifier + suffix, context) } catch { /* try next suffix */ }
      }
      throw error
    }
  },
  load(url, context, nextLoad) {
    if (stubs.has(url)) return { format: 'module', source: stubs.get(url), shortCircuit: true }
    if (url.endsWith('.ts')) {
      const path = fileURLToPath(url)
      assert.ok(allowedModules.has(path), 'Must not load user DB/settings or other production modules: ' + path)
      loadedModules.add(path)
      return {
        format: 'module',
        source: stripTypeScriptTypes(readFileSync(path, 'utf8'), { mode: 'transform' }),
        shortCircuit: true
      }
    }
    return nextLoad(url, context)
  }
})

let pass = 0
let fail = 0
function check(name, fn) {
  try {
    fn()
    pass++
  } catch (error) {
    fail++
    console.log(`  FAIL ${name} -> ${error.message}`)
  }
}

try {
  const store = await import(pathToFileURL(productionPaths[0]).href)
  const backup = await import(pathToFileURL(productionPaths[1]).href)
  const codec = await import(pathToFileURL(productionPaths[2]).href)
  const { getMusicItemStorageId, migrateZeroIdKugouSong } = await import(pathToFileURL(productionPaths[3]).href)
  const lxSong = (id, source = 'wy') => ({
    source, name: String(id), singer: 'test', interval: '00:01', meta: { songId: id }
  })
  const song = (id, source = 'wy') => codec.songFromJson(lxSong(id, source))
  const playlist = (id, ids, source = 'wy') => ({ id, name: id, list: ids.map((id) => lxSong(id, source)) })
  function reset() {
    db.exec(`
      DELETE FROM playlist_songs; DELETE FROM songs; DELETE FROM song_redirects; DELETE FROM playlists;
      INSERT INTO playlists VALUES
        (1, 'trial', 2, 0, 1, 'trial', 0), (2, 'favorites', 1, 0, 1, 'favorites', 0);
    `)
    store.refreshAfterRestore()
  }
  function importLists(lists, type = 'playList_v2') {
    testState.input = Buffer.from(JSON.stringify({ type, data: lists }))
    return backup.importLx('memory.lxmc')
  }
  const order = (pid = 1) => store.queryPlaylistSongs(pid).map((item) => `${item.id}_${item.type}`)
  const positions = (pid = 1) => db.prepare('SELECT position FROM playlist_songs WHERE playlist_id = ? ORDER BY position').all(pid).map((row) => row.position)
  function makeSparse(pid = 1) {
    for (let id = 1; id <= 10; id++) store.addToPlaylist(pid, song(id))
    for (let id = 2; id <= 9; id++) store.removeFromPlaylist(pid, song(id))
    assert.deepEqual(positions(pid), [0, 9], 'Real add/remove must produce sparse positions')
  }
  const resultOf = (overrides = {}) => ({ favoritesAdded: 0, trialAdded: 0, playlistsCreated: 0, songsAdded: 0, songsSkipped: 0, ...overrides })

  console.log('0. 确认真实实现、生产接线与内存边界...')
  check('实际加载曲库、备份与 LX 编解码三个生产模块', () => {
    assert.deepEqual([...loadedModules].sort(), [...allowedModules].sort())
    assert.equal(typeof store.appendSongDirect, 'function')
    assert.equal(typeof backup.importLx, 'function')
  })
  check('真实备份 IPC 注册到 importLx，preload 与设置页调用可达', () => {
    const source = readFileSync(productionPaths[1], 'utf8')
    assert.match(source, /handle\(IpcChannels\.BACKUP_LX_IMPORT, \(filePath: string\) =>\s+runLibraryWrite\(\(\) => importLx\(filePath\)\)/)
    assert.match(readFileSync(join(root, 'src/preload/index.ts'), 'utf8'), /lxImport: \(filePath\) => ipcRenderer\.invoke\(IpcChannels\.BACKUP_LX_IMPORT, filePath\)/)
    assert.match(readFileSync(join(root, 'src/renderer/src/views/settings/SettingBackup.vue'), 'utf8'), /await api\.backup\.lxImport\(path\)/)
    backup.registerBackupHandlers()
    assert.equal(typeof handlers.get('BACKUP_LX_IMPORT'), 'function')
  })
  check('数据库只在内存，文件边界禁止实际读写', () => {
    assert.ok(db.prepare('PRAGMA database_list').all().every((entry) => entry.file === ''))
    assert.equal(testState.writes, 0)
    assert.equal(loadedModules.has(join(root, 'src/main/store/db.ts')), false)
    assert.equal(loadedModules.has(join(root, 'src/main/store/settings.ts')), false)
  })

  console.log('1. 试听导入始终追加到既有列表尾部...')
  check('真实删除留下 0/9 位置时，新歌追加到 10，旧歌位置不变', () => {
    reset(); makeSparse()
    assert.deepEqual(importLists([playlist('default', [11])]), resultOf({ trialAdded: 1, songsAdded: 1 }))
    assert.deepEqual(order(), ['1_wy', '10_wy', '11_wy'])
    assert.deepEqual(positions(), [0, 9, 10])
  })
  check('稀疏列表一次导入多首保持输入顺序', () => {
    reset(); makeSparse()
    assert.deepEqual(importLists([playlist('default', [13, 11, 12])]), resultOf({ trialAdded: 3, songsAdded: 3 }))
    assert.deepEqual(order(), ['1_wy', '10_wy', '13_wy', '11_wy', '12_wy'])
    assert.deepEqual(positions(), [0, 9, 10, 11, 12])
  })
  check('连续非空列表仍正常尾部追加', () => {
    reset(); store.addToPlaylist(1, song(1)); store.addToPlaylist(1, song(2))
    importLists([playlist('default', [3, 4])])
    assert.deepEqual(order(), ['1_wy', '2_wy', '3_wy', '4_wy'])
    assert.deepEqual(positions(), [0, 1, 2, 3])
  })
  check('空试听列表从位置 0 开始按输入顺序导入', () => {
    reset()
    assert.deepEqual(importLists([playlist('default', [3, 1, 2])]), resultOf({ trialAdded: 3, songsAdded: 3 }))
    assert.deepEqual(order(), ['3_wy', '1_wy', '2_wy'])
    assert.deepEqual(positions(), [0, 1, 2])
  })
  check('从真实 IPC 回调导入同样保持稀疏列表顺序', () => {
    reset(); makeSparse()
    testState.input = Buffer.from(JSON.stringify({ type: 'playList_v2', data: [playlist('default', [11])] }))
    assert.deepEqual(handlers.get('BACKUP_LX_IMPORT')('memory.lxmc'), resultOf({ trialAdded: 1, songsAdded: 1 }))
    assert.deepEqual(order(), ['1_wy', '10_wy', '11_wy'])
  })

  console.log('2. 去重、统计与跨源身份...')
  check('重复导入不增加歌曲、不改原顺序和位置', () => {
    reset(); makeSparse()
    importLists([playlist('default', [11, 12])])
    assert.deepEqual(importLists([playlist('default', [11, 12])]), resultOf({ songsSkipped: 2 }))
    assert.deepEqual(order(), ['1_wy', '10_wy', '11_wy', '12_wy'])
    assert.deepEqual(positions(), [0, 9, 10, 11])
  })
  check('同批重复与现存歌曲跳过，新歌保持首次出现的顺序', () => {
    reset(); makeSparse()
    assert.deepEqual(importLists([playlist('default', [1, 11, 11, 10, 12, 11])]), resultOf({ trialAdded: 2, songsAdded: 2, songsSkipped: 4 }))
    assert.deepEqual(order(), ['1_wy', '10_wy', '11_wy', '12_wy'])
    assert.deepEqual(positions(), [0, 9, 10, 11])
  })
  check('同一文件的多个试听段接续追加并跨段去重', () => {
    reset(); makeSparse()
    assert.deepEqual(importLists([playlist('default', [11]), playlist('default', [11, 12])]), resultOf({ trialAdded: 2, songsAdded: 2, songsSkipped: 1 }))
    assert.deepEqual(order(), ['1_wy', '10_wy', '11_wy', '12_wy'])
  })
  check('不同音源同 ID 不误判重复，重复的同源 ID 仍跳过', () => {
    reset(); store.addToPlaylist(1, song(1, 'wy'))
    const input = playlist('default', [])
    input.list = [lxSong(1, 'kw'), lxSong(1, 'wy'), lxSong(1, 'kw')]
    assert.deepEqual(importLists([input]), resultOf({ trialAdded: 1, songsAdded: 1, songsSkipped: 2 }))
    assert.deepEqual(order(), ['1_wy', '1_kw'])
  })
  check('单歌单 playListPart_v2 经过同一追加逻辑', () => {
    reset(); makeSparse()
    assert.deepEqual(importLists(playlist('default', [11]), 'playListPart_v2'), resultOf({ trialAdded: 1, songsAdded: 1 }))
    assert.deepEqual(order(), ['1_wy', '10_wy', '11_wy'])
  })

  console.log('3. 相邻导入路径保持原语义...')
  check('收藏列表稀疏位置也保持尾部追加和去重', () => {
    reset(); makeSparse(2)
    assert.deepEqual(importLists([playlist('love', [1, 11, 11, 12])]), resultOf({ favoritesAdded: 2, songsAdded: 2, songsSkipped: 2 }))
    assert.deepEqual(order(2), ['1_wy', '10_wy', '11_wy', '12_wy'])
    assert.deepEqual(positions(2), [0, 9, 10, 11])
    assert.deepEqual(order(), [])
  })
  check('酷狗零 ID 的不同哈希分别保存，同一哈希重复导入跳过', () => {
    reset()
    const first = { ...lxSong(0, 'kg'), name: '第一首', meta: { songId: 0, hash: 'ABCD' } }
    const second = { ...lxSong(0, 'kg'), name: '第二首', meta: { songId: 0, hash: 'EFAB' } }
    const duplicate = { ...first, meta: { ...first.meta, hash: 'abcd' } }
    assert.deepEqual(importLists([{ ...playlist('love', []), list: [first, second, duplicate] }]),
      resultOf({ favoritesAdded: 2, songsAdded: 2, songsSkipped: 1 }))
    const songs = store.queryPlaylistSongs(2)
    assert.deepEqual(songs.map((item) => [item.id, item.hash, item.title]),
      [[0, 'ABCD', '第一首'], [0, 'EFAB', '第二首']])
    const ids = db.prepare("SELECT song_id FROM songs WHERE source = 'kg'").all()
    assert.equal(ids.length, 2)
    assert.ok(ids.every(({ song_id }) => song_id < 0 && Number.isSafeInteger(song_id)))
    assert.equal(store.isFavorite(songs[0]), true)
    assert.equal(store.isFavorite(songs[1]), true)
    store.removeFavorite(songs[0])
    assert.equal(store.isFavorite(songs[1]), true)
    assert.deepEqual(store.queryPlaylistSongs(2).map((item) => item.hash), ['EFAB'])
  })
  check('v9 迁移保留原曲目、歌单顺序、标签、重定向和播放记录', () => {
    const legacyDb = new Database(':memory:')
    try {
      legacyDb.exec(`
        PRAGMA user_version = 9;
        CREATE TABLE songs (song_id INTEGER, source TEXT, song_json TEXT, PRIMARY KEY(song_id, source));
        CREATE TABLE playlist_songs (playlist_id INTEGER, song_id INTEGER, source TEXT,
          added_at INTEGER, position INTEGER, PRIMARY KEY(playlist_id, song_id, source));
        CREATE TABLE song_redirects (song_id INTEGER, source TEXT, target_song_json TEXT,
          created_at INTEGER, PRIMARY KEY(song_id, source));
        CREATE TABLE song_metadata (song_id INTEGER, source TEXT, tags_json TEXT,
          updated_at INTEGER, PRIMARY KEY(song_id, source));
        CREATE TABLE play_events (id INTEGER PRIMARY KEY, song_id INTEGER, source TEXT);
        CREATE TABLE recommendation_cache (cache_key TEXT);
        INSERT INTO playlist_songs VALUES (1, 0, 'kg', 300, 12), (2, 0, 'kg', 400, 7);
        INSERT INTO song_redirects VALUES (0, 'kg', '{"id":10,"type":"wy"}', 500);
        INSERT INTO song_metadata VALUES (0, 'kg', '["fixture"]', 600);
        INSERT INTO play_events VALUES (1, 0, 'kg'), (2, 0, 'wy');
        INSERT INTO recommendation_cache VALUES ('old-cache');
      `)
      const item = { id: 0, type: 'kg', hash: 'ABC123', title: 'legacy' }
      const id = getMusicItemStorageId(item)
      const payload = JSON.stringify(item)
      legacyDb.prepare("INSERT INTO songs VALUES (0, 'kg', ?), (0, 'wy', '{}')").run(payload)
      legacyDb.exec(`
        CREATE TRIGGER migration_failure BEFORE UPDATE ON play_events BEGIN
          SELECT RAISE(ABORT, 'fixture failure');
        END;
      `)
      assert.throws(() => migrateZeroIdKugouSong(legacyDb), /fixture failure/)
      assert.equal(legacyDb.prepare("SELECT song_id FROM songs WHERE source = 'kg'").pluck().get(), 0)
      assert.equal(legacyDb.prepare("SELECT count(*) FROM recommendation_cache").pluck().get(), 1)
      legacyDb.exec('DROP TRIGGER migration_failure')
      migrateZeroIdKugouSong(legacyDb)
      assert.equal(legacyDb.pragma('user_version', { simple: true }), 9)
      const equals = (select, expected) => assert.deepEqual(legacyDb.prepare(select).raw().all(), expected)
      equals('SELECT * FROM songs ORDER BY source', [[id, 'kg', payload], [0, 'wy', '{}']])
      equals('SELECT * FROM playlist_songs ORDER BY playlist_id', [[1, id, 'kg', 300, 12], [2, id, 'kg', 400, 7]])
      equals('SELECT * FROM song_redirects', [[id, 'kg', '{"id":10,"type":"wy"}', 500]])
      equals('SELECT * FROM song_metadata', [[id, 'kg', '["fixture"]', 600]])
      equals('SELECT * FROM play_events ORDER BY id', [[1, id, 'kg'], [2, 0, 'wy']])
      equals('SELECT * FROM recommendation_cache', [])
      const afterMigration = legacyDb.prepare('SELECT total_changes()').pluck().get()
      migrateZeroIdKugouSong(legacyDb)
      assert.equal(legacyDb.prepare('SELECT total_changes()').pluck().get(), afterMigration)
    } finally {
      legacyDb.close()
    }
  })
  check('自建歌单仍创建独立列表并保持输入顺序', () => {
    reset()
    assert.deepEqual(importLists([playlist('custom-1', [3, 1, 2])]), resultOf({ playlistsCreated: 1, songsAdded: 3 }))
    const created = db.prepare('SELECT playlist_id, name FROM playlists WHERE is_system = 0').all()
    assert.equal(created.length, 1)
    assert.equal(created[0].name, 'custom-1')
    assert.deepEqual(order(created[0].playlist_id), ['3_wy', '1_wy', '2_wy'])
    assert.deepEqual(positions(created[0].playlist_id), [0, 1, 2])
    assert.deepEqual(order(), [])
  })
  check('混合三种歌单各自导入，返回合计与去重统计正确', () => {
    reset(); makeSparse()
    store.addToPlaylist(2, song(20))
    assert.deepEqual(importLists([
      playlist('default', [1, 11]), playlist('love', [20, 21]), playlist('custom-2', [31, 30])
    ]), resultOf({ trialAdded: 1, favoritesAdded: 1, playlistsCreated: 1, songsAdded: 4, songsSkipped: 2 }))
    assert.deepEqual(order(), ['1_wy', '10_wy', '11_wy'])
    assert.deepEqual(order(2), ['20_wy', '21_wy'])
    const custom = db.prepare('SELECT playlist_id FROM playlists WHERE is_system = 0').get()
    assert.deepEqual(order(custom.playlist_id), ['31_wy', '30_wy'])
  })
  check('所有用例确实经过内存 DB 与备份读取，未实际写文件', () => {
    assert.ok(testState.reads > 10)
    assert.ok(testState.dbCalls > 100)
    assert.equal(testState.writes, 0)
    assert.ok(db.prepare('PRAGMA database_list').all().every((entry) => entry.file === ''))
    assert.deepEqual([...loadedModules].sort(), [...allowedModules].sort())
  })
} finally {
  hooks.deregister()
  db.close()
  delete globalThis.__backupLxOrderTests
}

console.log(`LX 导入追加顺序：${pass} 通过，${fail} 失败`)
process.exit(fail === 0 ? 0 : 1)
