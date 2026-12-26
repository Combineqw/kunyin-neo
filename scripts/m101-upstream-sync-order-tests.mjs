// Upstream fedb737: remote playlist ordering, using production bridge/codec/store
// against isolated in-memory SQLite. No user data or network access is needed.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { registerHooks, stripTypeScriptTypes } from 'node:module'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const production = [
  'src/main/store/library.ts',
  'src/main/modules/sync/listBridge.ts',
  'src/main/modules/sync/codec.ts',
  'src/main/modules/sync/crypto.ts',
  'src/main/modules/sync/protocol.ts',
  'src/common/types/music.ts',
  'src/main/store/song-storage.ts',
  'src/main/store/library-write-queue.ts'
].map((file) => fileURLToPath(pathToFileURL(join(root, file))))
production.push(fileURLToPath(pathToFileURL(join(root, 'src/main/modules/sync/codec-legacy.ts')).href))
const allowed = new Set(production)
const loaded = new Set()
const raw = new DatabaseSync(':memory:')
raw.exec(`
  CREATE TABLE songs (song_id INTEGER, source TEXT, song_json TEXT, PRIMARY KEY(song_id, source));
  CREATE TABLE playlists (playlist_id INTEGER PRIMARY KEY, name TEXT, created_at INTEGER,
    remote_source TEXT, remote_id TEXT, auto_refresh INTEGER DEFAULT 0,
    is_system INTEGER DEFAULT 0, system_kind TEXT, sort_order INTEGER DEFAULT 0);
  CREATE TABLE playlist_songs (playlist_id INTEGER, song_id INTEGER, source TEXT,
    added_at INTEGER, position INTEGER, PRIMARY KEY(playlist_id, song_id, source));
  CREATE TABLE song_redirects (song_id INTEGER, source TEXT, target_song_json TEXT, created_at INTEGER);
  INSERT INTO playlists VALUES
    (1, 'trial', 2, NULL, NULL, 0, 1, 'trial', 0),
    (2, 'favorites', 1, NULL, NULL, 0, 1, 'favorites', 0),
    (3, 'Synced', 3, 'lx', 'remote-list', 0, 0, NULL, 0);
`)
let transactionDepth = 0
const db = {
  prepare: (...args) => raw.prepare(...args),
  transaction:
    (fn) =>
    (...args) => {
      const mark = `test_${transactionDepth++}`
      raw.exec(`SAVEPOINT ${mark}`)
      try {
        const result = fn(...args)
        raw.exec(`RELEASE ${mark}`)
        return result
      } catch (error) {
        raw.exec(`ROLLBACK TO ${mark}; RELEASE ${mark}`)
        throw error
      } finally {
        transactionDepth--
      }
    }
}
globalThis.__m101SyncOrder = { db, position: 'bottom' }
const stubs = new Map([
  [
    'stub:db',
    `
    export function getDb() { return globalThis.__m101SyncOrder.db }
    export const SYSTEM_KIND_FAVORITES='favorites', SYSTEM_KIND_TRIAL='trial',
      SYSTEM_FAVORITES_NAME='favorites', SYSTEM_TRIAL_NAME='trial',
      TABLE_PLAYLIST_SONGS='playlist_songs', TABLE_PLAYLISTS='playlists',
      TABLE_PLAY_EVENTS='play_events', TABLE_SONG_METADATA='song_metadata',
      TABLE_SONG_REDIRECTS='song_redirects', TABLE_SONGS='songs';
  `
  ],
  ['stub:daily', 'export function invalidateDailyRecommendations() {}'],
  ['stub:library-index', 'export function scheduleLibraryIndex() {}; export async function readIndexedLibraryPage() { return null }'],
  ['stub:library-live', 'export const readLiveLibraryPage = async () => null, readLiveLibraryPlaylists = async () => null, readLiveLibrarySongs = async () => null, readLiveLibrarySongKeys = async () => null, addLivePlaylistSongs = async () => null, replaceLivePlaylistSongs = async () => false'],
  [
    'stub:settings',
    'export function getSettings() { return { list: { addToPlaylistPosition: globalThis.__m101SyncOrder.position } } }'
  ],
  ['stub:local', 'export function localSongId() { return 0 }']
])
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === '@common')
      return { url: pathToFileURL(production[5]).href, shortCircuit: true }
    const alias = {
      './db': 'stub:db',
      './daily-recommendation': 'stub:daily',
      './library-index': 'stub:library-index',
      './library-live': 'stub:library-live',
      './settings': 'stub:settings',
      '../modules/local-music/core': 'stub:local'
    }[specifier]
    if (alias) return { url: alias, shortCircuit: true }
    try {
      return next(specifier, context)
    } catch (error) {
      if (!specifier.startsWith('.')) throw error
      for (const suffix of ['.ts', '/index.ts']) {
        try {
          return next(specifier + suffix, context)
        } catch {
          /* try next */
        }
      }
      throw error
    }
  },
  load(url, context, next) {
    if (stubs.has(url)) return { format: 'module', source: stubs.get(url), shortCircuit: true }
    if (url.endsWith('.ts')) {
      const file = fileURLToPath(url)
      assert.ok(allowed.has(file), 'Only explicit production modules may load: ' + file)
      loaded.add(file)
      return {
        format: 'module',
        source: stripTypeScriptTypes(readFileSync(file, 'utf8'), { mode: 'transform' }),
        shortCircuit: true
      }
    }
    return next(url, context)
  }
})

let passed = 0
let failed = 0
const check = (name, fn) => {
  try {
    fn()
    passed++
    console.log('ok ' + name)
  } catch (error) {
    failed++
    console.log('FAIL ' + name + ': ' + error.message)
  }
}
const bridges = []
try {
  const store = await import(pathToFileURL(production[0]).href)
  const { SyncListBridge } = await import(pathToFileURL(production[1]).href)
  const codec = await import(pathToFileURL(production[2]).href)
  const lx = (id, source = 'wy') => ({
    source,
    name: String(id),
    singer: 'fixture',
    interval: '00:01',
    meta: { songId: id }
  })
  const item = (id) => codec.songFromJson(lx(id))
  const reset = (items = [item(1), item(2), item(3)]) => {
    raw.exec('DELETE FROM playlist_songs; DELETE FROM songs')
    items.forEach((song, i) => store.addToPlaylistDirect(3, JSON.stringify(song), 100 + i, i * 5))
  }
  const rows = (playlistId = 3) =>
    raw
      .prepare(
        'SELECT song_id, source, added_at, position FROM playlist_songs WHERE playlist_id=? ORDER BY position'
      )
      .all(playlistId)
      .map((row) => ({ ...row }))
  const keys = () => rows().map((row) => `${row.song_id}_${row.source}`)
  const make = (mode = 'merge_local_remote') => {
    const callbacks = new Map()
    const bridge = new SyncListBridge(() => mode)
    bridge.registerHandlers({
      register: (name, cb) => callbacks.set(name, cb),
      call: async () => null
    })
    bridges.push(bridge)
    return { bridge, callbacks }
  }
  const data = (ids) => ({
    defaultList: [],
    loveList: [],
    userList: [
      {
        id: 'remote-list',
        name: 'Synced',
        list: ids.map((id) => (typeof id === 'number' ? lx(id) : id))
      }
    ]
  })

  check('Real bridge, repository, codec and key modules load; database is memory-only', () => {
    assert.deepEqual([...loaded].sort(), [...allowed].sort())
    assert.ok(
      raw
        .prepare('PRAGMA database_list')
        .all()
        .every((entry) => entry.file === '')
    )
  })
  check('Full remote RPC reorders existing songs and normalizes sparse positions', () => {
    reset()
    const { callbacks } = make('overwrite_remote_local')
    callbacks.get('list_sync_set_list_data')([data([3, 1, 2])])
    assert.deepEqual(keys(), ['3_wy', '1_wy', '2_wy'])
    assert.deepEqual(
      rows().map((row) => row.position),
      [0, 1, 2]
    )
    assert.deepEqual(
      rows().map((row) => row.added_at),
      [102, 100, 101]
    )
  })
  check('Merge places remote order first and preserves local-only relative order', () => {
    reset([item(1), item(2), item(3), item(4)])
    const { callbacks } = make()
    callbacks.get('list_sync_set_list_data')([data([3, 1])])
    assert.deepEqual(keys(), ['3_wy', '1_wy', '2_wy', '4_wy'])
  })
  check('Zero-ID Kugou tracks keep distinct LX membership and order', () => {
    const a = { ...lx(0, 'kg'), meta: { songId: 0, hash: 'ABCD' } }
    const b = { ...lx(0, 'kg'), meta: { songId: 0, hash: 'EFAB' } }
    reset([])
    const { callbacks } = make('overwrite_remote_local')
    callbacks.get('list_sync_set_list_data')([data([a, b])])
    assert.deepEqual(store.queryPlaylistSongs(3).map((song) => song.hash), ['ABCD', 'EFAB'])
    const lowercaseA = { ...a, meta: { ...a.meta, hash: 'abcd' } }
    callbacks.get('list_sync_set_list_data')([data([b, lowercaseA])])
    assert.deepEqual(store.queryPlaylistSongs(3).map((song) => song.hash), ['EFAB', 'ABCD'])
    callbacks.get('list_sync_set_list_data')([data([a])])
    assert.deepEqual(store.queryPlaylistSongs(3).map((song) => song.hash), ['ABCD'])
  })
  check('Overwrite action reorders, inserts new songs, removes absent syncable songs', () => {
    reset()
    const { bridge, callbacks } = make()
    bridge.initialSyncActive = false
    callbacks.get('onListSyncAction')([{ action: 'list_data_overwrite', data: data([3, 4, 1]) }])
    assert.deepEqual(keys(), ['3_wy', '4_wy', '1_wy'])
    assert.deepEqual(
      rows().map((row) => row.position),
      [0, 1, 2]
    )
  })
  check('Invalid and duplicate remote entries do not create gaps or duplicates', () => {
    reset()
    const { callbacks } = make('overwrite_remote_local')
    callbacks.get('list_sync_set_list_data')([data([3, null, { source: 'unknown' }, 3, 1])])
    assert.deepEqual(keys(), ['3_wy', '1_wy'])
    assert.deepEqual(
      rows().map((row) => row.position),
      [0, 1]
    )
  })
  check('Overwrite retains unrepresentable local/JOOX entries behind remote songs', () => {
    reset([
      item(1),
      { ...item(9), type: 'local', filePath: 'fixture.mp3' },
      { ...item(8), type: 'joox', mid: 'fixture' },
      item(2)
    ])
    const { callbacks } = make('overwrite_remote_local')
    callbacks.get('list_sync_set_list_data')([data([2])])
    assert.deepEqual(keys(), ['2_wy', '9_local', '8_joox'])
  })
  check('Reapplying the same remote order performs no SQL writes', () => {
    reset()
    const { callbacks } = make('overwrite_remote_local')
    const payload = data([3, 2, 1])
    callbacks.get('list_sync_set_list_data')([payload])
    const before = raw.prepare('SELECT total_changes() AS n').get().n
    callbacks.get('list_sync_set_list_data')([payload])
    assert.equal(raw.prepare('SELECT total_changes() AS n').get().n, before)
  })
  check('Reorder uses composite identity, ignores unknown entries and deduplicates order', () => {
    reset([item(1), { ...item(1), type: 'kw' }, item(2)])
    store.reorderPlaylistDirect(3, [
      { id: 1, source: 'kw' },
      { id: 999, source: 'wy' },
      { id: 1, source: 'kw' }
    ])
    assert.deepEqual(keys(), ['1_kw', '1_wy', '2_wy'])
  })
  check('A failed position update rolls the entire reorder back', () => {
    reset()
    const before = rows()
    raw.exec(
      "CREATE TRIGGER reject_reorder BEFORE UPDATE ON playlist_songs WHEN NEW.song_id=1 BEGIN SELECT RAISE(FAIL,'fixture reorder write failure'); END"
    )
    try {
      assert.throws(
        () =>
          store.reorderPlaylistDirect(3, [
            { id: 3, source: 'wy' },
            { id: 1, source: 'wy' }
          ]),
        /fixture reorder write failure/
      )
      assert.deepEqual(rows(), before)
    } finally {
      raw.exec('DROP TRIGGER reject_reorder')
    }
  })
  check('Failed RPC reorder preserves synchronization baseline and reports failure', () => {
    reset()
    const { bridge, callbacks } = make()
    bridge.initialSyncActive = false
    bridge.lastSyncedMd5 = 'baseline'
    raw.exec(
      "CREATE TRIGGER reject_reorder BEFORE UPDATE ON playlist_songs BEGIN SELECT RAISE(FAIL,'fixture reorder write failure'); END"
    )
    const warnings = []
    const original = console.warn
    console.warn = (...args) => warnings.push(args.join(' '))
    try {
      callbacks.get('onListSyncAction')([{ action: 'list_data_overwrite', data: data([3, 2, 1]) }])
      assert.equal(bridge.lastSyncedMd5, 'baseline')
      assert.equal(warnings.length, 1)
      assert.deepEqual(keys(), ['1_wy', '2_wy', '3_wy'])
    } finally {
      console.warn = original
      raw.exec('DROP TRIGGER reject_reorder')
    }
  })
  check('Trial keeps insertion setting and replays retain original membership and timestamp', () => {
    reset([])
    const pid = store.getTrialPlaylistId()
    store.addToPlaylistDirect(pid, JSON.stringify(item(1)), 100, 7)
    store.addToTrial(item(2))
    assert.deepEqual(store.queryTrialSongs().map((song) => song.id), [1, 2])
    globalThis.__m101SyncOrder.position = 'top'
    store.addToTrial(item(3))
    assert.deepEqual(store.queryTrialSongs().map((song) => song.id), [3, 1, 2])
    const before = rows(pid)
    store.addToTrial({ ...item(1), title: 'Updated title' })
    assert.deepEqual(rows(pid), before)
    assert.equal(store.queryTrialSongs()[1].title, 'Updated title')
  })
  check('Favorites and ordinary playlist additions use the same position setting', () => {
    reset([item(1)])
    store.addToPlaylist(3, item(2))
    assert.deepEqual(keys(), ['2_wy', '1_wy'])
    const pid = store.getFavoritesPlaylistId()
    store.addFavorite(item(1))
    store.addFavorite(item(2))
    assert.deepEqual(rows(pid).map((row) => row.song_id), [2, 1])
    assert.equal(store.isFavorite(item(2)), true)
  })
  check('Batch head insertion retains input order, skips duplicates and emits once', () => {
    reset([item(1), item(2)])
    const before = rows()
    let changes = 0
    const off = store.onLibraryChange(() => changes++)
    try {
      assert.deepEqual(store.addToPlaylistBatch(3, [item(7), item(1), item(6), item(7)]), {
        added: 2,
        skipped: 2
      })
      assert.deepEqual(keys(), ['7_wy', '6_wy', '1_wy', '2_wy'])
      assert.deepEqual(rows().slice(2), before.map((row) => ({ ...row, position: row.position + 2 })))
      assert.equal(changes, 1)
      assert.deepEqual(store.addToPlaylistBatch(3, [item(1), item(1)]), { added: 0, skipped: 2 })
      assert.equal(changes, 1)
    } finally {
      off()
    }
  })
  check('A failed single or batch head insertion rolls back membership and metadata', () => {
    reset()
    const before = rows()
    raw.exec(
      "CREATE TRIGGER reject_insert BEFORE INSERT ON playlist_songs WHEN NEW.song_id=8 BEGIN SELECT RAISE(FAIL,'fixture insertion failure'); END"
    )
    try {
      assert.throws(() => store.addToPlaylist(3, item(8)), /fixture insertion failure/)
      assert.throws(
        () => store.addToPlaylistBatch(3, [item(7), item(8)]),
        /fixture insertion failure/
      )
      assert.deepEqual(rows(), before)
      assert.equal(raw.prepare('SELECT 1 FROM songs WHERE song_id IN (7, 8)').get(), undefined)
    } finally {
      raw.exec('DROP TRIGGER reject_insert')
    }
  })
  check('Batch bottom insertion appends beyond the largest sparse position', () => {
    reset()
    globalThis.__m101SyncOrder.position = 'bottom'
    assert.deepEqual(store.addToPlaylistBatch(3, [item(8), item(7)]), { added: 2, skipped: 0 })
    assert.deepEqual(keys(), ['1_wy', '2_wy', '3_wy', '8_wy', '7_wy'])
    assert.deepEqual(rows().map((row) => row.position), [0, 5, 10, 11, 12])
  })
} finally {
  bridges.forEach((bridge) => bridge.unregisterHandlers())
  hooks.deregister()
  raw.close()
  delete globalThis.__m101SyncOrder
}
console.log(`M101 upstream sync order: ${passed} passed, ${failed} failed`)
if (failed) process.exitCode = 1
