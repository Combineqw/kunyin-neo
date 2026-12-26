import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { registerHooks, stripTypeScriptTypes } from 'node:module'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, test } from 'node:test'

const root = new URL('../', import.meta.url)
const library = new URL('src/main/store/library.ts', root).href
const refresh = new URL('src/main/modules/library/song-refresh.ts', root).href
const base = new URL('src/main/providers/base.ts', root).href
const music = new URL('src/common/types/music.ts', root).href
const data = (source) => `data:text/javascript,${encodeURIComponent(source)}`
const app = new EventEmitter()
const appEvent = new EventEmitter()
const providers = new Map()
const writes = []
const fixture = { app, appEvent, providers, writes, native: null, db: null }
const noRead = 'export const read = () => null'
const libraryStubs = {
  './daily-recommendation': 'export const invalidateDailyRecommendations = () => {}',
  './settings': 'export const getSettings = () => ({})',
  '../modules/local-music/core': 'export const localSongId = () => 0',
  './library-index': `${noRead}; export { read as readIndexedLibraryPage, read as scheduleLibraryIndex }`,
  './library-write-queue': `${noRead}; export { read as runLibraryWrite }`,
  './song-storage': `export const getMusicItemStorageId = (item) => item.id
    export const assertSongStorageId = () => {}`,
  './library-live': `${noRead}; export { read as addLivePlaylistSongs, read as readLiveLibraryPage,
    read as readLiveLibraryPlaylists, read as readLiveLibrarySongKeys, read as readLiveLibrarySongs,
    read as replaceLivePlaylistSongs }
    export function runLiveLibraryWrite(name, args) {
      const { writes, native } = globalThis.__songRefreshFixture
      writes.push({ name, args: args() })
      return native ? native(name, args()) : { done: false }
    }`,
  './db': `export const getDb = () => globalThis.__songRefreshFixture.db
    export const SYSTEM_KIND_FAVORITES = 'favorites', SYSTEM_KIND_TRIAL = 'trial'
    export const SYSTEM_FAVORITES_NAME = 'Favorites', SYSTEM_TRIAL_NAME = 'Trial'
    export const TABLE_PLAYLIST_SONGS = 'playlist_songs', TABLE_PLAYLISTS = 'playlists'
    export const TABLE_PLAY_EVENTS = 'play_events', TABLE_SONG_METADATA = 'song_metadata'
    export const TABLE_SONG_REDIRECTS = 'song_redirects', TABLE_SONGS = 'songs'`
}

Object.defineProperty(globalThis, '__songRefreshFixture', { value: fixture })
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (context.parentURL === library) {
      if (specifier === '../../common/types/music') return { url: music, shortCircuit: true }
      const source = libraryStubs[specifier]
      if (source) return { url: data(source), shortCircuit: true }
    }
    if (context.parentURL === refresh) {
      const stubs = {
        electron: 'export const { app } = globalThis.__songRefreshFixture',
        '../../core/events': 'export const { appEvent } = globalThis.__songRefreshFixture',
        '../../providers':
          'export const getProvider = (s) => globalThis.__songRefreshFixture.providers.get(s)'
      }
      if (specifier === '../../store/library') return { url: library, shortCircuit: true }
      if (stubs[specifier]) return { url: data(stubs[specifier]), shortCircuit: true }
    }
    if (context.parentURL === base && specifier === '@common') {
      return { url: music, shortCircuit: true }
    }
    return nextResolve(specifier, context)
  },
  load(url, context, nextLoad) {
    if ([library, refresh, base, music].includes(url)) {
      const source = readFileSync(new URL(url), 'utf8')
      return { format: 'module', source: stripTypeScriptTypes(source), shortCircuit: true }
    }
    return nextLoad(url, context)
  }
})
const { queryAllPlaylistSongsRaw, updateSongsInfoBatch, onLibraryChange } = await import(library)
const { mergeRefreshedSong, jsonEqual, registerSongRefresh, refreshAllLocalPlaylistSongs } =
  await import(refresh)
const { BaseProvider } = await import(base)
hooks.deregister()

let sql
beforeEach(() => {
  sql = new DatabaseSync(':memory:')
  sql.exec(`CREATE TABLE songs (song_id INTEGER, source TEXT, song_json TEXT,
                              PRIMARY KEY (song_id, source));
            CREATE TABLE playlist_songs (playlist_id INTEGER, song_id INTEGER, source TEXT,
                                       PRIMARY KEY (playlist_id, song_id, source));`)
  providers.clear()
  writes.length = 0
  fixture.native = null
  fixture.db = {
    prepare: (statement) => sql.prepare(statement),
    transaction: (fn) => () => {
      sql.exec('BEGIN IMMEDIATE')
      try {
        const result = fn()
        sql.exec('COMMIT')
        return result
      } catch (error) {
        sql.exec('ROLLBACK')
        throw error
      }
    }
  }
})
afterEach(() => sql.close())

const song = (type, id = 1) => ({
  type,
  id,
  title: '旧歌名',
  artist: '歌手',
  album: '专辑',
  cover: 'old',
  duration: 1234,
  qualities: { '128k': { id: '128k', name: '标准', filesize: 3 } }
})
function insert(item, { source = item.type, id = item.id, member = true, json } = {}) {
  sql.prepare('INSERT INTO songs VALUES (?, ?, ?)').run(id, source, json ?? JSON.stringify(item))
  if (member) sql.prepare('INSERT INTO playlist_songs VALUES (1, ?, ?)').run(id, source)
}
function read(source, id = 1) {
  const row = sql
    .prepare('SELECT song_json FROM songs WHERE song_id = ? AND source = ?')
    .get(id, source)
  return row && JSON.parse(row.song_json)
}

test('raw query deduplicates playlists, keeps storage IDs, and ignores invalid JSON/unknown sources', () => {
  const kg = { ...song('kg', 0), hash: 'AbC' }
  insert(kg, { id: -123 })
  sql.prepare('INSERT INTO playlist_songs VALUES (2, -123, ?)').run('kg')
  insert(song('wy', 2), { json: '{' })
  insert(song('wy', 3), { json: 'null' })
  insert(song('wy', 4), { source: 'unknown' })
  insert(song('unknown', 5), { source: 'wy' })
  insert(song('wy', 6), { member: false })
  assert.deepEqual(queryAllPlaylistSongsRaw(), [{ songId: -123, source: 'kg', item: kg }])
})

test('SQLite updates atomically by original key without inserting or changing playlist membership', () => {
  const wy = song('wy')
  insert(wy)
  insert(song('qq'))
  assert.equal(updateSongsInfoBatch([]), 0)
  assert.equal(writes.length, 0)
  let notices = 0
  const unsubscribe = onLibraryChange(() => notices++)
  try {
    const next = { ...wy, title: 'new' }
    const updates = [
      { songId: 1, source: 'wy', item: next },
      { songId: 2, source: 'wy', item: next }
    ]
    assert.equal(updateSongsInfoBatch(updates), 1)
    assert.equal(read('wy', 2), undefined)
    assert.deepEqual(read('wy'), next)
    assert.deepEqual(read('qq'), song('qq'))
    assert.equal(sql.prepare('SELECT COUNT(*) AS total FROM playlist_songs').get().total, 2)
    assert.equal(notices, 1)
    assert.equal(updateSongsInfoBatch(updates.slice(1)), 0)
    assert.equal(notices, 1)

    sql.exec(`CREATE TRIGGER reject_refresh BEFORE UPDATE ON songs WHEN NEW.source = 'qq'
                  BEGIN SELECT RAISE(ABORT, 'reject refresh'); END;`)
    assert.throws(
      () =>
        updateSongsInfoBatch([
          { songId: 1, source: 'wy', item: wy },
          { songId: 1, source: 'qq', item: song('qq') }
        ]),
      /reject refresh/
    )
    assert.deepEqual(read('wy'), next)
    assert.equal(notices, 1)
  } finally {
    unsubscribe()
  }
})

test('native writer receives the original storage key and its change count drives one notification', () => {
  const item = { ...song('kg', 0), hash: 'ABC' }
  insert(item, { id: -25 })
  fixture.native = () => ({ done: true, value: 2 })
  let notices = 0
  const unsubscribe = onLibraryChange(() => notices++)
  try {
    assert.equal(updateSongsInfoBatch([{ songId: -25, source: 'kg', item }]), 2)
    assert.deepEqual(writes, [
      { name: 'updateSongsInfoBatch', args: { songs: [{ storageId: -25, source: 'kg', item }] } }
    ])
    assert.equal(notices, 1)
    fixture.native = () => ({ done: true, value: 0 })
    assert.equal(updateSongsInfoBatch([{ songId: -25, source: 'kg', item }]), 0)
    assert.equal(notices, 1)
  } finally {
    unsubscribe()
  }
})

test('merge follows field precedence and preserves the original Kugou hash casing and lyric identity', () => {
  const existing = {
    ...song('kg', 0),
    hash: 'AbC',
    allHash: ['AbC'],
    audioId: 'old',
    mixsongmid: 7,
    lyricAccessKey: 'fixture',
    lyricDownloadId: '9',
    singers: [{ name: '歌手', singerId: 7 }],
    tags: ['tag'],
    albumId: '12',
    mvid: '2'
  }
  const fresh = {
    type: 'kg',
    id: 999,
    title: '',
    artist: 'New artist',
    duration: 0,
    qualities: {},
    hash: 'new',
    allHash: ['abc', 'new'],
    audioId: '',
    mixsongmid: 0,
    lyricAccessKey: 'discard',
    lyricDownloadId: 'discard',
    singers: [],
    tags: [],
    albumId: '',
    mvid: null
  }
  assert.deepEqual(mergeRefreshedSong(existing, fresh), {
    ...existing,
    artist: 'New artist',
    allHash: ['abc', 'new'],
    mixsongmid: 0,
    tags: [],
    albumId: ''
  })
  assert.equal(mergeRefreshedSong(existing, { ...fresh, allHash: [] }).hash, 'new')
  const qqc = { ...song('qqc'), extra: true, mid: 'old', mediaMid: 'media', sizeNew: [5] }
  assert.ok(
    jsonEqual(mergeRefreshedSong(qqc, { ...song('qq'), mid: 'new', sizeNew: [] }), {
      ...qqc,
      mid: 'new',
      albumMid: '',
      sizeNew: []
    })
  )
  const local = { ...song('local'), filePath: 'fixture.wav' }
  assert.equal(mergeRefreshedSong(local, fresh), local)
  assert.ok(jsonEqual({ a: [{ b: 1 }], z: undefined }, { a: [{ z: undefined, b: 1 }] }))
  assert.ok(!jsonEqual([1, 2], [2, 1]))
})

test('no-op refresh never calls batch writer and local rows never reach a provider', async () => {
  insert(song('wy'))
  insert({ ...song('local'), filePath: 'fixture.wav' })
  providers.set('wy', {
    refreshSongs: async (items) => items.map((item) => ({ ...item, tags: undefined }))
  })
  providers.set('local', { refreshSongs: () => assert.fail('local rows must not be refreshed') })
  assert.deepEqual(await refreshAllLocalPlaylistSongs(), { total: 1, updated: 0, failed: 0 })
  assert.equal(writes.length, 0)
  assert.deepEqual(await new BaseProvider().refreshSongs([song('wy'), song('qq')]), [null, null])
})

test('source groups run concurrently; a source failing does not hide nulls or block successful writes', async () => {
  insert(song('wy'))
  insert(song('kw'))
  insert(song('kw', 2))
  const { promise, resolve } = Promise.withResolvers()
  providers.set('wy', { refreshSongs: () => promise })
  providers.set('kw', {
    refreshSongs: async ([item]) => {
      resolve(null)
      return [{ ...item, title: 'Fresh' }, null]
    }
  })
  providers.get('wy').refreshSongs = async () => {
    await promise
    throw new Error('synthetic provider failure')
  }
  assert.deepEqual(await refreshAllLocalPlaylistSongs(), { total: 3, updated: 1, failed: 2 })
  assert.equal(read('kw').title, 'Fresh')
  assert.equal(writes.length, 1)
})

test('inflight shares the same Promise; abort suppresses writes from pending requests', async () => {
  insert(song('wy'))
  const controller = new AbortController()
  const { promise, resolve } = Promise.withResolvers()
  let calls = 0
  providers.set('wy', {
    refreshSongs: (items, signal) => {
      calls++
      assert.equal(signal, controller.signal)
      assert.equal(items.length, 1)
      return promise
    }
  })
  const first = refreshAllLocalPlaylistSongs(controller.signal)
  assert.equal(refreshAllLocalPlaylistSongs(), first)
  controller.abort()
  resolve([{ ...song('wy'), title: 'Too late' }])
  assert.deepEqual(await first, { total: 1, updated: 0, failed: 0 })
  assert.equal(calls, 1)
  assert.equal(writes.length, 0)
  const aborted = refreshAllLocalPlaylistSongs(controller.signal)
  assert.notEqual(aborted, first)
  assert.deepEqual(await aborted, { total: 0, updated: 0, failed: 0 })
})

test('startup schedules only once after 4000 ms, and quit cancels the queued refresh', (context) => {
  const timer = {}
  const schedule = context.mock.method(globalThis, 'setTimeout', () => timer)
  const cancel = context.mock.method(globalThis, 'clearTimeout', () => {})
  registerSongRefresh()
  registerSongRefresh()
  appEvent.emit('app-inited')
  appEvent.emit('app-inited')
  assert.equal(schedule.mock.callCount(), 1)
  assert.equal(schedule.mock.calls[0].arguments[1], 4000)
  app.emit('before-quit')
  assert.equal(cancel.mock.callCount(), 1)
  assert.deepEqual(cancel.mock.calls[0].arguments, [timer])
})
