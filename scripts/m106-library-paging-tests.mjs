import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { registerHooks, stripTypeScriptTypes } from 'node:module'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const libraryPath = fileURLToPath(pathToFileURL(join(root, 'src/main/store/library.ts')))
const commonPath = fileURLToPath(pathToFileURL(join(root, 'src/common/types/music.ts')))
const storagePath = fileURLToPath(pathToFileURL(join(root, 'src/main/store/song-storage.ts')))
const queuePath = fileURLToPath(pathToFileURL(join(root, 'src/main/store/library-write-queue.ts')))
const allowed = new Set([libraryPath, commonPath, storagePath, queuePath])
const loaded = new Set()
const raw = new DatabaseSync(':memory:')
raw.function('kunyin_lower', { deterministic: true }, (value) =>
  typeof value === 'string' ? value.toLowerCase() : ''
)
raw.exec(`
  CREATE TABLE songs (song_id INTEGER NOT NULL, source TEXT NOT NULL, song_json TEXT NOT NULL,
    PRIMARY KEY(song_id, source));
  CREATE TABLE playlists (playlist_id INTEGER PRIMARY KEY, name TEXT NOT NULL, created_at INTEGER NOT NULL,
    remote_source TEXT, remote_id TEXT, auto_refresh INTEGER DEFAULT 0, is_system INTEGER DEFAULT 0,
    system_kind TEXT, sort_order INTEGER DEFAULT 0);
  CREATE TABLE playlist_songs (playlist_id INTEGER NOT NULL, song_id INTEGER NOT NULL, source TEXT NOT NULL,
    added_at INTEGER NOT NULL, position INTEGER NOT NULL, PRIMARY KEY(playlist_id, song_id, source));
  CREATE TABLE song_redirects (song_id INTEGER NOT NULL, source TEXT NOT NULL, target_song_json TEXT NOT NULL,
    created_at INTEGER NOT NULL, PRIMARY KEY(song_id, source));
  INSERT INTO playlists VALUES (77, 'Fixture', 0, NULL, NULL, 0, 0, NULL, 0);
`)
let transactionDepth = 0
const db = {
  prepare: (...args) => raw.prepare(...args),
  function: (...args) => raw.function(...args),
  transaction(fn) {
    return (...args) => {
      const name = `m106_page_${transactionDepth++}`
      raw.exec(`SAVEPOINT ${name}`)
      try {
        const result = fn(...args)
        raw.exec(`RELEASE ${name}`)
        return result
      } catch (error) {
        raw.exec(`ROLLBACK TO ${name}; RELEASE ${name}`)
        throw error
      } finally {
        transactionDepth--
      }
    }
  }
}

globalThis.__m106LibraryPages = {
  db,
  requested: [],
  async readIndexed(revision, playlistId, options) {
    this.requested.push({ revision, playlistId, options })
    return this.indexedResult?.(revision, playlistId, options) ?? null
  },
  async readLive(playlistId, options) {
    return this.liveResult?.(playlistId, options) ?? null
  },
  invalidateDailyRecommendations() {}
}

const stubs = new Map([
  [
    'stub:db',
    `
    export function getDb() { return globalThis.__m106LibraryPages.db }
    export const SYSTEM_KIND_FAVORITES='favorites', SYSTEM_KIND_TRIAL='trial',
      SYSTEM_FAVORITES_NAME='Favorites', SYSTEM_TRIAL_NAME='Trial',
      TABLE_PLAYLIST_SONGS='playlist_songs', TABLE_PLAYLISTS='playlists',
      TABLE_PLAY_EVENTS='play_events', TABLE_SONG_METADATA='song_metadata',
      TABLE_SONG_REDIRECTS='song_redirects', TABLE_SONGS='songs';
  `
  ],
  [
    'stub:daily',
    'export function invalidateDailyRecommendations() { globalThis.__m106LibraryPages.invalidateDailyRecommendations() }'
  ],
  [
    'stub:settings',
    'export function getSettings() { return { list: { addToPlaylistPosition: "bottom" } } }'
  ],
  ['stub:local', 'export function localSongId() { return 1 }'],
  [
    'stub:live',
    `
    export function readLiveLibraryPage(...args) { return globalThis.__m106LibraryPages.readLive(...args) }
    export async function readLiveLibraryPlaylists() { return null }
    export async function readLiveLibrarySongKeys(id) {
      return globalThis.__m106LibraryPages.readFavoriteKeys?.(id) ?? null
    }
    export async function readLiveLibrarySongs() { return null }
    export async function addLivePlaylistSongs(...args) {
      return globalThis.__m106LibraryPages.addSongs?.(...args) ?? null
    }
    export async function replaceLivePlaylistSongs(...args) {
      return globalThis.__m106LibraryPages.replaceSongs?.(...args) ?? false
    }
  `
  ],
  [
    'stub:index',
    `
    export function scheduleLibraryIndex(revision) { globalThis.__m106LibraryPages.scheduledRevision = revision }
    export function readIndexedLibraryPage(...args) { return globalThis.__m106LibraryPages.readIndexed(...args) }
  `
  ]
])

const hooks = registerHooks({
  resolve(specifier, context, next) {
    const aliases = {
      '@common': 'stub:common',
      './db': 'stub:db',
      './daily-recommendation': 'stub:daily',
      './settings': 'stub:settings',
      './library-index': 'stub:index',
      './library-live': 'stub:live',
      '../modules/local-music/core': 'stub:local'
    }
    if (aliases[specifier]) return { url: aliases[specifier], shortCircuit: true }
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
    if (url === 'stub:common')
      return {
        format: 'module',
        source: 'export function getMusicItemKey(item) { return `${item.id}_${item.type}` }',
        shortCircuit: true
      }
    if (stubs.has(url)) return { format: 'module', source: stubs.get(url), shortCircuit: true }
    if (url.endsWith('.ts')) {
      const file = fileURLToPath(url)
      assert.ok(
        allowed.has(file),
        'Only the production library store and its identity helper may load: ' + file
      )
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

const checks = []
let checkChain = Promise.resolve()
function check(name, fn) {
  const running = checkChain.then(fn).then(
    () => console.log(`ok ${name}`),
    (error) => {
      console.error(`FAIL ${name}: ${error.stack || error}`)
      throw error
    }
  )
  checkChain = running
  checks.push(running)
}

try {
  const store = await import(pathToFileURL(libraryPath).href)
  function seed(rows) {
    raw.exec('DELETE FROM playlist_songs; DELETE FROM songs')
    const insertSong = raw.prepare('INSERT INTO songs VALUES (?, ?, ?)')
    const insertRow = raw.prepare('INSERT INTO playlist_songs VALUES (77, ?, ?, ?, ?)')
    for (const [id, title, artist, album, position] of rows) {
      insertSong.run(id, 'wy', JSON.stringify({ id, type: 'wy', title, artist, album }))
      insertRow.run(id, 'wy', id + 1000, position)
    }
  }

  seed([
    [18, 'River moon', 'Lumen', 'Night walk', 5],
    [7, 'Moon river', 'Aster', 'Blue hour', 5],
    [3, 'Field notes', 'River', 'Moon', 5],
    [4, 'Literal 50%_input', 'Lumen', 'Night', 8]
  ])
  check('page boundary keeps stable ordered composite identity and true total', async () => {
    const first = await store.queryPlaylistPage(77, { query: '', offset: 0, limit: 2 })
    const second = await store.queryPlaylistPage(77, { query: '', offset: 2, limit: 2 })
    assert.equal(first.total, 4)
    assert.equal(second.total, 4)
    assert.deepEqual(
      first.songs.map(({ id }) => id),
      [3, 7]
    )
    assert.deepEqual(
      second.songs.map(({ id }) => id),
      [18, 4]
    )
    assert.equal(first.revision, second.revision)
  })
  check(
    'multiterm literal substring search, locate index, and percent underscore remain literal',
    async () => {
      const found = await store.queryPlaylistPage(77, {
        query: 'M O O N  rIvEr',
        offset: 0,
        limit: 10,
        locate: { id: 3, type: 'wy' }
      })
      assert.equal(found.total, 3)
      assert.equal(found.position, 0)
      assert.deepEqual(
        found.songs.map(({ id }) => id),
        [3, 7, 18]
      )
      const symbols = await store.queryPlaylistPage(77, { query: '%_', offset: 0, limit: 10 })
      assert.deepEqual(
        symbols.songs.map(({ id }) => id),
        [4]
      )
    }
  )
  check('invalid IDs, offsets, or limits reject before SQL', async () => {
    for (const args of [
      [0, { query: '', offset: 0, limit: 2 }],
      [77, { query: '', offset: -1, limit: 2 }],
      [77, { query: '', offset: 0, limit: 1001 }],
      [77, { query: '', offset: NaN, limit: 2 }]
    ])
      await assert.rejects(store.queryPlaylistPage(...args))
  })
  check('stale sidecar result falls back to current SQLite revision', async () => {
    const stale = JSON.parse(
      JSON.stringify({
        scheduled: globalThis.__m106LibraryPages.scheduledRevision,
        ...(await store.queryPlaylistPage(77, { query: '', offset: 0, limit: 2 }))
      })
    )
    let release
    globalThis.__m106LibraryPages.indexedResult = async () =>
      new Promise((resolve) => {
        release = resolve
      })
    const pending = store.queryPlaylistPage(77, {
      query: '',
      offset: 0,
      limit: 2,
      revision: stale.revision
    })
    while (!release) await new Promise((resolve) => setImmediate(resolve))
    seed([
      [100, 'New item', 'Anemone', 'Fresh', 0],
      [18, 'River moon', 'Lumen', 'Night walk', 5]
    ])
    release(stale)
    const page = await pending
    globalThis.__m106LibraryPages.indexedResult = undefined
    assert.equal(page.total, 2)
    assert.deepEqual(
      page.songs.map(({ id }) => id),
      [100, 18]
    )
    assert.notEqual(page.revision, stale.revision)
  })
  check('live page read is retried when Electron commits while the worker runs', async () => {
    const fixture = globalThis.__m106LibraryPages
    let release
    let calls = 0
    fixture.liveResult = async () => {
      calls++
      if (calls === 1) return new Promise((resolve) => { release = resolve })
      return { total: 1, position: null, songs: ['{"id":200,"type":"wy","title":"Latest"}'] }
    }
    const priorRevision = fixture.scheduledRevision
    const pending = store.queryPlaylistPage(77, { query: '', offset: 0, limit: 2 })
    while (!release) await new Promise((resolve) => setImmediate(resolve))
    seed([[200, 'Latest', '', '', 0]])
    release({ total: 2, position: null, songs: ['{"id":100}', '{"id":18}'] })
    try {
      const page = await pending
      assert.equal(calls, 2)
      assert.ok(page.revision > priorRevision)
      assert.deepEqual(page.songs.map(({ id }) => id), [200])
    } finally {
      fixture.liveResult = undefined
    }
  })
  check('query delegates only to the exact library modules', () => {
    assert.deepEqual(new Set(loaded), allowed)
  })
  check('favorite keys discard a worker result taken before a committed update', async () => {
    raw.exec(`
      INSERT INTO playlists VALUES (78, 'Favorites', 1, NULL, NULL, 0, 1, 'favorites', 0);
      INSERT INTO playlist_songs VALUES (78, 200, 'wy', 0, 1);
    `)
    const fixture = globalThis.__m106LibraryPages
    let release
    fixture.readFavoriteKeys = (id) => {
      assert.equal(id, 78)
      return new Promise((resolve) => { release = resolve })
    }
    try {
      const pending = store.queryFavoriteKeysAsync()
      raw.exec("DELETE FROM playlist_songs WHERE playlist_id = 78")
      release(['200_wy'])
      assert.deepEqual(await pending, [])
      fixture.readFavoriteKeys = () => ['300_qq']
      assert.deepEqual(await store.queryFavoriteKeysAsync(), ['300_qq'])
    } finally {
      fixture.readFavoriteKeys = undefined
    }
  })
  check('two zero-ID Kugou tracks are independently located by hash', async () => {
    const a = { id: 0, type: 'kg', hash: 'ABCD', title: 'First' }
    const b = { id: 0, type: 'kg', hash: '1234', title: 'Second' }
    assert.deepEqual(store.addToPlaylistBatch(77, [a, b, { ...a, hash: 'abcd' }]),
      { added: 2, skipped: 1 })
    const aPage = await store.queryPlaylistPage(77, { query: '', offset: 0, limit: 0, locate: a })
    const bPage = await store.queryPlaylistPage(77, { query: '', offset: 0, limit: 0, locate: b })
    assert.notEqual(aPage.position, null)
    assert.equal(bPage.position, aPage.position + 1)
    store.setRedirect(a, { id: 300, type: 'wy', cover: 'redirected' })
    assert.equal(store.getRedirect(b), undefined)
    store.moveSongInPlaylist(77, b, 0)
    assert.equal(store.queryPlaylistSongs(77)[0].hash, '1234')
    store.addFavorite(a)
    store.addFavorite(b)
    const fixture = globalThis.__m106LibraryPages
    fixture.readFavoriteKeys = () => ['0_kg', '0_kg']
    try {
      assert.deepEqual(await store.queryFavoriteKeysAsync(), ['0_kg_abcd', '0_kg_1234'])
    } finally {
      fixture.readFavoriteKeys = undefined
    }
  })
  check('remote playlist replacement queues later writes without repeating a native error', async () => {
    const fixture = globalThis.__m106LibraryPages
    const { runLibraryWrite } = await import(pathToFileURL(queuePath).href)
    const events = []
    const off = store.onLibraryChange(() => events.push('committed'))
    const refreshSong = { id: 521, type: 'wy', title: 'Latest replacement' }
    const addedSong = { id: 522, type: 'wy', title: 'Later queued write' }
    const before = store.queryPlaylistSongs(77).map((item) => item.id)
    let finish
    fixture.replaceSongs = () => new Promise((_resolve, reject) => { finish = reject })
    try {
      const failed = store.replacePlaylistSongs(77, [refreshSong])
      const add = runLibraryWrite(() => store.addToPlaylist(77, addedSong))
      assert.deepEqual(store.queryPlaylistSongs(77).map((item) => item.id), before)
      finish(new Error('injected native write error'))
      await assert.rejects(failed, /injected native write error/)
      await add
      assert.deepEqual(store.queryPlaylistSongs(77).map((item) => item.id), [...before, 522])
      assert.deepEqual(events, ['committed'])
      fixture.replaceSongs = undefined
      await store.replacePlaylistSongs(77, [refreshSong])
      assert.deepEqual(store.queryPlaylistSongs(77).map((item) => item.id), [521])
      assert.deepEqual(events, ['committed', 'committed'])
    } finally {
      fixture.replaceSongs = undefined
      off()
    }
  })
  check('batch completion and notification follow committed writes in queue order', async () => {
    const fixture = globalThis.__m106LibraryPages
    const { runLibraryWrite } = await import(pathToFileURL(queuePath).href)
    const batch = { id: 530, type: 'wy', title: 'Batch' }
    const queued = { id: 531, type: 'wy', title: 'Queued' }
    const events = []
    const off = store.onLibraryChange(() => {
      events.push(store.queryPlaylistSongs(77).map(({ id }) => id))
    })
    let finish
    fixture.addSongs = (playlistId, items, addedAt, atTop) => {
      assert.equal(playlistId, 77)
      assert.deepEqual(items, [batch, batch])
      assert.ok(addedAt > 0)
      assert.equal(atTop, false)
      return new Promise((resolve) => {
        finish = () => {
          raw.prepare('INSERT INTO songs VALUES (530, ?, ?)').run('wy', JSON.stringify(batch))
          raw.prepare('INSERT INTO playlist_songs VALUES (77, 530, ?, ?, 1)').run('wy', addedAt)
          resolve([batch])
        }
      })
    }
    try {
      const added = runLibraryWrite(() => store.addToPlaylistBatchAsync(77, [batch, batch]))
      const later = runLibraryWrite(() => store.addToPlaylist(77, queued))
      assert.deepEqual(events, [])
      assert.deepEqual(store.queryPlaylistSongs(77).map(({ id }) => id), [521])
      finish()
      assert.deepEqual(await added, { added: 1, skipped: 1 })
      await later
      assert.deepEqual(events, [[521, 530], [521, 530, 531]])

      fixture.addSongs = () => { throw new Error('injected batch write error') }
      const failed = { id: 532, type: 'wy', title: 'Failed' }
      await assert.rejects(
        runLibraryWrite(() => store.addToPlaylistBatchAsync(77, [failed])),
        /injected batch write error/
      )
      assert.equal(store.queryPlaylistSongs(77).some(({ id }) => id === failed.id), false)
      assert.equal(events.length, 2)
      fixture.addSongs = undefined
      assert.deepEqual(
        await runLibraryWrite(() => store.addToPlaylistBatchAsync(77, [failed])),
        { added: 1, skipped: 0 }
      )
      assert.deepEqual(events[2], [521, 530, 531, 532])
    } finally {
      fixture.addSongs = undefined
      off()
    }
  })
} finally {
  await Promise.all(checks)
  hooks.deregister()
  raw.close()
}

console.log('M106 library paging, favorite keys and write queue: 10 passed, 0 failed')
