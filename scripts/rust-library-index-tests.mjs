import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { createRequire, registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { backup, DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)

const windowsX64 = process.platform === 'win32' && process.arch === 'x64'
const addonPath =
  process.env.KUNYIN_NATIVE_TEST_ADDON ||
  fileURLToPath(
    new URL('../crates/aurora-native/aurora-native.win32-x64-msvc.node', import.meta.url)
  )
const defaultOptions = { query: '南 50%_', offset: 0, limit: 1, locate: { id: 10, type: 'wy' } }

test(
  'Rust library sidecar validates a WAL snapshot and falls back on invalid results',
  { skip: !windowsX64 },
  async () => {
    const addon = require(addonPath)
    const directory = mkdtempSync(join(tmpdir(), 'kunyin-library-index-test-'))
    const canonicalPath = join(directory, 'canonical.db')
    const raw = new DatabaseSync(canonicalPath)
    raw.exec(`
    PRAGMA journal_mode=WAL;
    CREATE TABLE songs (song_id INTEGER NOT NULL, source TEXT NOT NULL, song_json TEXT NOT NULL,
      PRIMARY KEY(song_id, source));
    CREATE TABLE song_metadata (song_id INTEGER NOT NULL, source TEXT NOT NULL,
      tags_json TEXT NOT NULL DEFAULT '[]', updated_at INTEGER NOT NULL, PRIMARY KEY(song_id, source));
    CREATE TABLE playlist_songs (playlist_id INTEGER NOT NULL, song_id INTEGER NOT NULL, source TEXT NOT NULL,
      added_at INTEGER NOT NULL, position INTEGER NOT NULL, PRIMARY KEY(playlist_id, song_id, source));
    INSERT INTO songs VALUES
      (10, 'wy', '{"id":10,"type":"wy","title":"春江南雨","album":"50%_"}'),
      (10, 'qq', '{"id":10,"type":"qq","title":"江南 50%_"}'),
      (20, 'qq', 'broken-json');
    INSERT INTO playlist_songs VALUES (5, 10, 'wy', 1, 3), (5, 10, 'qq', 3, 3), (5, 20, 'qq', 4, 4);
    PRAGMA user_version=9;
  `)
    assert.ok(existsSync(canonicalPath + '-wal'))
    let backupCount = 0
    let badResult = false
    let badCoverage = true
    let finishedPreparation = false
    globalThis.__rustLibraryIndexTest = {
      async backup(path) {
        backupCount++
        return await backup(raw, path)
      },
      async prepare(path) {
        const counts = await addon.prepareLibraryIndex(path)
        finishedPreparation = true
        return badCoverage && counts.length === 3 ? [counts[0], counts[1], 1] : counts
      },
      read(...args) {
        return badResult
          ? '{"total":2,"position":3,"songs":["{}"]}'
          : addon.readLibraryPage(...args)
      }
    }
    const indexUrl = new URL('../src/main/store/library-index.ts', import.meta.url)
    const stubs = {
      './db': 'export const getDb = () => globalThis.__rustLibraryIndexTest',
      '../native/bridge': `
      export const getNativeLibraryIndex = () => ({
        prepareLibraryIndex: (...args) => globalThis.__rustLibraryIndexTest.prepare(...args),
        readLibraryPage: (...args) => globalThis.__rustLibraryIndexTest.read(...args)
      })
    `
    }
    const hooks = registerHooks({
      resolve(specifier, context, next) {
        if (context.parentURL === indexUrl.href && Object.hasOwn(stubs, specifier)) {
          return {
            url: `data:text/javascript,${encodeURIComponent(stubs[specifier])}`,
            shortCircuit: true
          }
        }
        return next(specifier, context)
      }
    })

    try {
      const index = await import(indexUrl.href)
      index.scheduleLibraryIndex(1)
      for (let attempt = 0; !finishedPreparation && attempt < 160; attempt++) await delay(25)
      assert.equal(finishedPreparation, true)
      assert.equal(backupCount, 1)
      assert.equal(await index.readIndexedLibraryPage(1, 5, defaultOptions), null)
      index.scheduleLibraryIndex(1)
      await delay(500)
      assert.equal(backupCount, 1, 'a failed revision does not rebuild on every page')

      badCoverage = false
      index.scheduleLibraryIndex(2)
      let page = null
      for (let attempt = 0; !page && attempt < 160; attempt++) {
        await delay(25)
        page = await index.readIndexedLibraryPage(2, 5, defaultOptions)
      }
      assert.deepEqual(page, {
        songs: ['{"id":10,"type":"qq","title":"江南 50%_"}'],
        total: 2,
        position: 1
      })
      assert.equal(raw.prepare('PRAGMA user_version').get().user_version, 9)
      assert.equal(
        raw.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name='song_search_fields'").get()
          .n,
        0
      )

      badResult = true
      assert.equal(await index.readIndexedLibraryPage(2, 5, defaultOptions), null)
      badResult = false
      assert.equal(await index.readIndexedLibraryPage(2, 5, defaultOptions), null)
    } finally {
      hooks.deregister()
      raw.close()
      rmSync(directory, { recursive: true, force: true })
      delete globalThis.__rustLibraryIndexTest
    }
  }
)

test(
  'live Rust library reads committed v9 WAL data with canonical playlist semantics',
  { skip: !windowsX64 },
  async () => {
    const addon = require(addonPath)
    const directory = mkdtempSync(join(tmpdir(), 'kunyin-library-live-test-'))
    const canonicalPath = join(directory, 'canonical.db')
    const raw = new DatabaseSync(canonicalPath)
    const liveUrl = new URL('../src/main/store/library-live.ts', import.meta.url)
    const stubs = {
      './db': 'export const getDb = () => ({ name: globalThis.__rustLiveLibraryTest.path })',
      '../native/bridge':
        'export const getNativeLiveLibrary = () => globalThis.__rustLiveLibraryTest.native'
    }
    globalThis.__rustLiveLibraryTest = { path: canonicalPath, native: addon }
    const hooks = registerHooks({
      resolve(specifier, context, next) {
        if (context.parentURL === liveUrl.href && Object.hasOwn(stubs, specifier)) {
          return {
            url: `data:text/javascript,${encodeURIComponent(stubs[specifier])}`,
            shortCircuit: true
          }
        }
        try {
          return next(specifier, context)
        } catch (error) {
          if (!specifier.startsWith('.') || !context.parentURL?.includes('/src/main/store/')) {
            throw error
          }
          return next(specifier + '.ts', context)
        }
      }
    })

    try {
      raw.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA wal_autocheckpoint=0;
      PRAGMA user_version=9;
      CREATE TABLE songs (song_id INTEGER NOT NULL, source TEXT NOT NULL, song_json TEXT NOT NULL,
        PRIMARY KEY(song_id, source));
      CREATE TABLE playlists (playlist_id INTEGER PRIMARY KEY, name TEXT NOT NULL, created_at INTEGER NOT NULL,
        remote_source TEXT, remote_id TEXT, auto_refresh INTEGER NOT NULL, is_system INTEGER NOT NULL,
        system_kind TEXT, sort_order INTEGER NOT NULL);
      CREATE TABLE playlist_songs (playlist_id INTEGER NOT NULL, song_id INTEGER NOT NULL, source TEXT NOT NULL,
        added_at INTEGER NOT NULL, position INTEGER NOT NULL, PRIMARY KEY(playlist_id, song_id, source));
      CREATE INDEX idx_playlist_songs_order ON playlist_songs (playlist_id, position, song_id, source);
      INSERT INTO playlists VALUES
        (1, 'Favorites', 1, NULL, NULL, 0, 1, 'favorites', 0),
        (2, 'Trial', 2, NULL, NULL, 0, 1, 'trial', 0),
        (5, 'Remote', 50, 'qq', 'upstream-42', 1, 0, NULL, 0),
        (8, 'Later', 80, NULL, NULL, 0, 0, NULL, 1);
    `)
      raw.exec('PRAGMA wal_checkpoint(TRUNCATE)')
      const wy =
        '{"id":10,"type":"wy","title":"春江南雨","artist":"NÉON ΟΣ","album":"50%_","cover":"original"}'
      const qq = '{"id":10,"type":"qq","title":"江南 50%_","artist":"NÉON ΟΣ"}'
      const added = '{"id":30,"type":"wy","title":"Later write"}'
      const invalid = 'broken-json'
      const firstKg = '{"id":0,"type":"kg","hash":"ABCDE","title":"Zero-ID Kugou A"}'
      const secondKg = '{"id":0,"type":"kg","hash":"F0123","title":"Zero-ID Kugou B"}'
      const insert = raw.prepare('INSERT INTO songs VALUES (?, ?, ?)')
      const place = raw.prepare('INSERT INTO playlist_songs VALUES (5, ?, ?, 0, ?)')
      raw.exec('BEGIN')
      insert.run(10, 'wy', wy)
      insert.run(10, 'qq', qq)
      insert.run(20, 'qq', invalid)
      place.run(10, 'wy', 0)
      place.run(10, 'qq', 3)
      place.run(20, 'qq', 3)
      place.run(99, 'qq', 4)
      raw.exec('COMMIT')
      assert.ok(existsSync(canonicalPath + '-wal'))

      const live = await import(liveUrl.href)
      const summaries = await live.readLiveLibraryPlaylists()
      assert.deepEqual(
        summaries.map((playlist) => playlist.id),
        [2, 1, 5, 8]
      )
      assert.equal(summaries[1].systemKind, 'favorites')
      assert.deepEqual(
        Object.fromEntries(
          ['name', 'songCount', 'coverUrl', 'remoteSource', 'remoteId', 'autoRefresh'].map(
            (key) => [key, summaries[2][key]]
          )
        ),
        {
          name: 'Remote',
          songCount: 4,
          coverUrl: 'original',
          remoteSource: 'qq',
          remoteId: 'upstream-42',
          autoRefresh: true
        }
      )
      assert.deepEqual(await live.readLiveLibrarySongs(5), [wy, qq, invalid])
      assert.deepEqual(await live.readLiveLibrarySongs(5, 1, 1), [qq])
      assert.deepEqual(await live.readLiveLibrarySongs(5, 1, 2), [invalid])
      assert.deepEqual(await live.readLiveLibrarySongKeys(5), ['10_wy', '10_qq'])

      const options = { ...defaultOptions, query: 'NÉON ΟΣ 50%_', locate: { id: 10, type: 'qq' } }
      assert.deepEqual(await live.readLiveLibraryPage(5, options), {
        songs: [wy],
        total: 2,
        position: 1
      })
      assert.deepEqual(await live.readLiveLibraryPage(5, { ...options, limit: 0 }), {
        songs: [],
        total: 2,
        position: 1
      })
      assert.deepEqual(await live.readLiveLibraryPage(5, { ...options, offset: 2 }), {
        songs: [],
        total: 2,
        position: 1
      })

      raw.exec('BEGIN')
      insert.run(30, 'wy', added)
      place.run(30, 'wy', 4)
      assert.deepEqual(await live.readLiveLibraryPage(5, { ...options, query: 'Later' }), {
        songs: [],
        total: 0,
        position: null
      })
      raw.exec('COMMIT')
      assert.deepEqual(await live.readLiveLibrarySongKeys(5), ['10_wy', '10_qq', '30_wy'])
      assert.deepEqual(await live.readLiveLibraryPage(5, { ...options, query: 'Later' }), {
        songs: [added],
        total: 1,
        position: null
      })
      assert.equal(raw.prepare('PRAGMA user_version').get().user_version, 9)
      assert.equal(
        raw.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name='song_search_fields'").get()
          .n,
        0
      )
      insert.run(-101, 'kg', firstKg)
      insert.run(-102, 'kg', secondKg)
      raw.prepare("INSERT INTO playlist_songs VALUES (1, -101, 'kg', 0, 1), (1, -102, 'kg', 0, 2)").run()
      assert.deepEqual(await live.readLiveLibrarySongKeys(1), ['0_kg_abcde', '0_kg_f0123'])

      globalThis.__rustLiveLibraryTest.native = null
      assert.equal(await live.readLiveLibraryPlaylists(), null)
      assert.equal(await live.readLiveLibrarySongKeys(5), null)
      assert.equal(await live.readLiveLibrarySongs(5), null)
      assert.equal(await live.readLiveLibraryPage(5, options), null)

      globalThis.__rustLiveLibraryTest.native = addon
      raw.exec('BEGIN')
      for (let id = 100; id < 10100; id += 1) {
        const item = JSON.stringify({
          id, type: 'wy', title: `Track ${id}`, artist: 'Fixture artist', album: 'Fixture album',
          cover: `https://fixtures.invalid/music/cover-${id}/resolution-640x640.png`,
          duration: 215000, qualities: { flac: { size: 25000000 }, mp3: { size: 3500000 } }
        })
        insert.run(id, 'wy', item)
        place.run(id, 'wy', id)
      }
      raw.exec('COMMIT')
      const compact = await live.readLiveLibrarySongKeys(5)
      const songs = (await live.readLiveLibrarySongs(5)).filter((item) => item !== invalid).map(JSON.parse)
      assert.deepEqual(compact, songs.map((item) => `${item.id}_${item.type}`))
      const compactSize = Buffer.byteLength(JSON.stringify(compact))
      const songSize = Buffer.byteLength(JSON.stringify(songs))
      assert.ok(compactSize * 10 < songSize)
      console.log(`10k-song fixture IPC JSON: ${songSize} -> ${compactSize} bytes`)
      globalThis.__rustLiveLibraryTest.path = join(directory, 'absent.db')
      assert.equal(await live.readLiveLibraryPage(5, options), null)
      assert.equal(await live.readLiveLibrarySongKeys(5), null)
      assert.equal(
        existsSync(globalThis.__rustLiveLibraryTest.path),
        false,
        'A read must never create a database'
      )
    } finally {
      hooks.deregister()
      raw.close()
      rmSync(directory, { recursive: true, force: true })
      delete globalThis.__rustLiveLibraryTest
    }
  }
)

test('live Rust playlist writes preserve v9, identities, order and rollback', {
  skip: !windowsX64
}, async () => {
  const addon = require(addonPath)
  const directory = mkdtempSync(join(tmpdir(), 'kunyin-library-write-'))
  const path = join(directory, 'live.db')
  const db = new DatabaseSync(path)
  const liveUrl = new URL('../src/main/store/library-live.ts', import.meta.url)
  const fixtures = new Map([
    ['./db', 'export const getDb = () => ({ name: globalThis.__rustLibraryWrite.path })'],
    ['../native/bridge', 'export const getNativeLiveLibrary = () => globalThis.__rustLibraryWrite.addon']
  ])
  globalThis.__rustLibraryWrite = { path, addon }
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (context.parentURL === liveUrl.href && fixtures.has(specifier)) {
        return {
          url: `data:text/javascript,${encodeURIComponent(fixtures.get(specifier))}`,
          shortCircuit: true
        }
      }
      try {
        return next(specifier, context)
      } catch (error) {
        if (!specifier.startsWith('.') || !context.parentURL?.includes('/src/main/store/')) throw error
        return next(specifier + '.ts', context)
      }
    }
  })
  try {
    db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA user_version=9;
      CREATE TABLE songs (song_id INTEGER NOT NULL, source TEXT NOT NULL, song_json TEXT NOT NULL,
        PRIMARY KEY(song_id, source));
      CREATE TABLE playlists (playlist_id INTEGER PRIMARY KEY);
      CREATE TABLE playlist_songs (playlist_id INTEGER NOT NULL, song_id INTEGER NOT NULL,
        source TEXT NOT NULL, added_at INTEGER NOT NULL, position INTEGER NOT NULL,
        PRIMARY KEY(playlist_id, song_id, source));
      INSERT INTO playlists VALUES (1), (2);
      INSERT INTO songs VALUES (10, 'wy', '{"id":10,"type":"wy","title":"Old"}');
      INSERT INTO playlist_songs VALUES (1, 10, 'wy', 1, 0), (2, 10, 'wy', 2, 0);
    `)
    liveUrl.searchParams.set('test', 'write')
    const { addLivePlaylistSongs, readLiveLibrarySongKeys, replaceLivePlaylistSongs } =
      await import(liveUrl.href)
    const rows = () => db.prepare(`
      SELECT p.song_id, p.source, p.position, p.added_at, s.song_json FROM playlist_songs p
      JOIN songs s USING (song_id, source) WHERE playlist_id = 1 ORDER BY position
    `).all().map((row) => ({ ...row }))
    const version = () => db.prepare('PRAGMA data_version').get().data_version
    const first = { id: 0, type: 'kg', hash: 'FIRST', title: 'First' }
    const second = { id: 0, type: 'kg', hash: 'SECOND', title: 'Second' }
    const updated = { ...first, title: 'Metadata updated by duplicate' }
    const previous = rows()
    const before = version()
    db.exec(`CREATE TRIGGER fail_second BEFORE INSERT ON playlist_songs
      WHEN NEW.playlist_id = 1 AND NEW.position = 1 BEGIN
        SELECT RAISE(ABORT, 'test failure midway');
      END`)
    await assert.rejects(replaceLivePlaylistSongs(1, [first, second], 902), /test failure midway/)
    assert.deepEqual(rows(), previous)
    assert.equal(db.prepare('SELECT count(*) AS n FROM songs').get().n, 1)
    assert.equal(version(), before)
    db.exec('DROP TRIGGER fail_second')
    assert.equal(await replaceLivePlaylistSongs(1, [first, second, updated], 903), true)
    const replaced = rows()
    assert.equal(replaced.length, 2)
    assert.ok(replaced.every((row) => row.song_id < 0))
    assert.deepEqual(replaced.map((row) => row.added_at), [903, 903])
    assert.deepEqual(replaced.map((row) => row.position), [0, 1])
    assert.deepEqual(replaced.map((row) => row.song_json), [JSON.stringify(updated), JSON.stringify(second)])
    assert.notEqual(version(), before)
    assert.deepEqual(await addon.readLiveLibrarySongKeys(path, 1).then(JSON.parse),
      ['0_kg_first', '0_kg_second'])
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, 9)
    assert.equal(db.prepare('SELECT count(*) AS n FROM playlist_songs WHERE playlist_id=2').get().n, 1)
    assert.equal(db.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE name LIKE 'song_search_%'").get().n, 0)
    await assert.rejects(replaceLivePlaylistSongs(99, [first], 904), /playlist does not exist/)
    assert.equal(db.prepare('SELECT count(*) AS n FROM playlist_songs WHERE playlist_id=99').get().n, 0)

    const qsA = { id: 42, type: 'qs', trackId: '7234567890123456781', title: 'First Qishui' }
    const qsB = { id: 42, type: 'qs', trackId: '7234567890123456782', title: 'Second Qishui' }
    const qishuiDuplicate = { ...qsA, title: 'Keep the first payload' }
    const pinned = await addLivePlaylistSongs(1, [qsA, first, qsB, qishuiDuplicate], 905, true)
    assert.deepEqual(pinned, [qsA, qsB])
    const pinnedRows = rows()
    assert.deepEqual(pinnedRows.map((row) => row.position), [0, 1, 2, 3])
    assert.deepEqual(pinnedRows.slice(0, 2).map((row) => row.song_json),
      [JSON.stringify(qsA), JSON.stringify(qsB)])
    assert.deepEqual(await readLiveLibrarySongKeys(1),
      [`${qsA.trackId}_qs`, `${qsB.trackId}_qs`, '0_kg_first', '0_kg_second'])
    assert.deepEqual(await addLivePlaylistSongs(1, [qsA, qsB], 906, true), [])
    assert.deepEqual(rows(), pinnedRows)

    db.exec(`CREATE TRIGGER fail_batch BEFORE INSERT ON playlist_songs
      WHEN NEW.playlist_id = 1 AND NEW.position = 1 BEGIN
        SELECT RAISE(ABORT, 'test batch failure midway');
      END`)
    const bottom = { id: 12, type: 'wy', title: 'Append after sparse positions' }
    const another = { id: 13, type: 'wy', title: 'Second new row' }
    await assert.rejects(
      addLivePlaylistSongs(1, [bottom, another], 907, true), /test batch failure midway/)
    assert.deepEqual(rows(), pinnedRows)
    assert.equal(db.prepare('SELECT count(*) AS n FROM songs WHERE song_id IN (12, 13)').get().n, 0)
    db.exec('DROP TRIGGER fail_batch')
    db.prepare("UPDATE playlist_songs SET position=20 WHERE playlist_id=1 AND position=3").run()
    assert.deepEqual(await addLivePlaylistSongs(1, [qsA, bottom], 908, false), [bottom])
    assert.deepEqual(rows().map((row) => row.position), [0, 1, 2, 20, 21])
    await assert.rejects(addLivePlaylistSongs(99, [another], 909, false), /playlist does not exist/)
    assert.equal(db.prepare('SELECT count(*) AS n FROM songs WHERE song_id=13').get().n, 0)

    const saved = rows()
    const collision = JSON.stringify([{
      storageId: pinnedRows[0].song_id,
      source: 'qs',
      item: qsB,
      collectionKey: `${qsB.trackId}_qs`
    }])
    await assert.rejects(
      addon.addLivePlaylistSongs(path, 1, collision, 910, true), /Qishui storage ID collision/)
    await assert.rejects(
      addon.replaceLivePlaylistSongs(path, 1, collision, 910), /Qishui storage ID collision/)
    assert.deepEqual(rows(), saved)
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, 9)

    globalThis.__rustLibraryWrite.addon = { readLiveLibrarySongKeys: async () => '["42_qs"]' }
    assert.equal(await readLiveLibrarySongKeys(1), null)
    globalThis.__rustLibraryWrite.addon = {}
    assert.equal(await addLivePlaylistSongs(1, [another], 911, false), null)
    assert.equal(await replaceLivePlaylistSongs(1, [], 911), false)
    assert.deepEqual(rows(), saved)
  } finally {
    hooks.deregister()
    db.close()
    rmSync(directory, { recursive: true, force: true })
    delete globalThis.__rustLibraryWrite
  }
})
