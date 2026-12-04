import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { createRequire, registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { backup, DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'

const require = createRequire(import.meta.url)

const windowsX64 = process.platform === 'win32' && process.arch === 'x64'
const defaultOptions = { query: '南 50%_', offset: 0, limit: 1, locate: { id: 10, type: 'wy' } }

test('Rust library sidecar validates a WAL snapshot and falls back on invalid results', { skip: !windowsX64 }, async () => {
  const addon = require('../crates/aurora-native/aurora-native.win32-x64-msvc.node')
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
      return badResult ? '{"total":2,"position":3,"songs":["{}"]}' : addon.readLibraryPage(...args)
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
      raw.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name='song_search_fields'").get().n,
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
})
