import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { registerHooks, stripTypeScriptTypes } from 'node:module'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const libraryPath = fileURLToPath(pathToFileURL(join(root, 'src/main/store/library.ts')))
const commonPath = fileURLToPath(pathToFileURL(join(root, 'src/common/types/music.ts')))
const allowed = new Set([libraryPath, commonPath])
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
    assert.equal(page.total, 2)
    assert.deepEqual(
      page.songs.map(({ id }) => id),
      [100, 18]
    )
    assert.notEqual(page.revision, stale.revision)
  })
  check('query delegates only to the exact library modules', () => {
    assert.deepEqual(new Set(loaded), new Set([libraryPath]))
  })
} finally {
  await Promise.all(checks)
  hooks.deregister()
  raw.close()
}

console.log('M106 library paging: 5 passed, 0 failed')
