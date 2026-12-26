// MR-03 benchmark: 100k-song library write latency, better-sqlite3 (KUNYIN_LEGACY_SQLITE=1)
// vs Rust live-write dispatcher (default). Not part of test:safety; run manually:
//   node --experimental-strip-types scripts/library-write-bench.mjs
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { performance } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(here, '..')
const childScript = join(repoRoot, 'scripts', 'library-write-scenario-child.mjs')
const addonPath = join(repoRoot, 'crates', 'aurora-native', 'aurora-native.win32-x64-msvc.node')
const require = createRequire(import.meta.url)
const clock = '1700000000000'
const bigCount = 100000
const sortCount = 150

const root = mkdtempSync(join(tmpdir(), 'kunyin-library-write-bench-'))
const baseEnv = { ...process.env }
for (const key of [
  'KUNYIN_LEGACY_SQLITE',
  'KUNYIN_LIBRARY_STRICT_NATIVE',
  'KUNYIN_LW_SCENARIO',
  'KUNYIN_LW_CLOCK',
  'KUNYIN_LW_OUT',
  'KUNYIN_LW_BRIDGE_STUB',
  'KUNYIN_LW_PROBE_NATIVE'
]) {
  delete baseEnv[key]
}

function runChild(scenario, userData, env = {}, scenarioClock = clock) {
  const out = join(root, `${scenario}-${Math.random().toString(36).slice(2)}.json`)
  const result = spawnSync(process.execPath, ['--experimental-transform-types', childScript], {
    cwd: repoRoot,
    env: {
      ...baseEnv,
      ...env,
      KUNYIN_TEST_USER_DATA: userData,
      KUNYIN_LW_OUT: out,
      KUNYIN_LW_SCENARIO: scenario,
      KUNYIN_LW_CLOCK: scenarioClock
    },
    encoding: 'utf8',
    timeout: 300000
  })
  let payload = null
  if (existsSync(out)) {
    try {
      payload = JSON.parse(readFileSync(out, 'utf8'))
    } catch {
      payload = null
    }
  }
  if (result.status !== 0 || !payload || payload.fatal) {
    throw new Error(
      `${scenario} failed (status=${result.status}): ${payload?.fatal ?? ''}\n${result.stderr ?? ''}`
    )
  }
  return payload
}

function seedLargeLibrary() {
  const template = join(root, 'seed-template')
  runChild('template', template, { KUNYIN_LEGACY_SQLITE: '1' }, '1600000000000')
  const seed = join(root, 'seed')
  cpSync(template, seed, { recursive: true })
  const db = new DatabaseSync(join(seed, 'data', 'kunyin_music.db'))
  let names
  let targetId
  try {
    db.exec('BEGIN IMMEDIATE')
    const insertPlaylist = db.prepare(
      'INSERT INTO playlists (name, created_at, auto_refresh, is_system, sort_order) VALUES (?, 1600000001000, 0, 0, ?)'
    )
    const ids = {}
    let order = 1
    for (const name of ['Big list', 'Bench target', 'Bench async', 'Batch target', 'Direct target', 'Sort list']) {
      ids[name] = Number(insertPlaylist.run(name, order++).lastInsertRowid)
    }
    const insertSong = db.prepare("INSERT OR REPLACE INTO songs (song_id, source, song_json) VALUES (?, 'wy', ?)")
    const insertMembership = db.prepare(
      "INSERT INTO playlist_songs (playlist_id, song_id, source, added_at, position) VALUES (?, ?, 'wy', 1600000001000, ?)"
    )
    for (let i = 0; i < bigCount; i++) {
      const id = 100000 + i
      insertSong.run(
        id,
        JSON.stringify({
          type: 'wy',
          id,
          title: `歌曲 ${i}`,
          artist: `歌手 ${i % 97}`,
          album: `专辑 ${i % 23}`,
          cover: '',
          duration: 180000 + (i % 60) * 1000,
          qualities: {}
        })
      )
      insertMembership.run(ids['Big list'], id, i)
    }
    for (let j = 0; j < sortCount; j++) {
      const id = 300000 + j
      insertSong.run(
        id,
        JSON.stringify({
          type: 'wy',
          id,
          title: `Sort ${(j * 37) % sortCount} 歌曲`,
          artist: `歌手 ${(j * 13) % 17}`,
          album: `专辑 ${j % 7}`,
          cover: '',
          duration: 180000 + ((j * 29) % 60) * 1000,
          qualities: {}
        })
      )
      insertMembership.run(ids['Sort list'], id, j)
    }
    db.exec('COMMIT')
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    names = ids
    targetId = ids['Big list']
  } finally {
    db.close()
  }
  return { seed, names, targetId }
}

function dbSummary(profile) {
  const db = new DatabaseSync(join(profile, 'data', 'kunyin_music.db'), { readOnly: true })
  try {
    return {
      userVersion: db.prepare('PRAGMA user_version').get().user_version,
      songs: db.prepare('SELECT COUNT(*) AS c FROM songs').get().c,
      playlistSongs: db.prepare('SELECT COUNT(*) AS c FROM playlist_songs').get().c,
      playlists: db.prepare('SELECT COUNT(*) AS c FROM playlists').get().c,
      playEvents: db.prepare('SELECT COUNT(*) AS c FROM play_events').get().c,
      metadata: db.prepare('SELECT COUNT(*) AS c FROM song_metadata').get().c
    }
  } finally {
    db.close()
  }
}

async function measureSnapshotAsync(seed) {
  const addon = require(addonPath)
  const source = join(root, 'snapshot-source.db')
  cpSync(join(seed, 'data', 'kunyin_music.db'), source)
  const samples = []
  let counts = null
  for (let run = 0; run < 3; run++) {
    const destDir = join(root, `snapshot-dest-${run}`)
    mkdirSync(destDir)
    const dest = join(destDir, 'search.db')
    const start = performance.now()
    counts = await addon.snapshotLiveLibraryIndex(source, dest)
    samples.push(performance.now() - start)
  }
  samples.sort((a, b) => a - b)
  return { medianMs: samples[1], samples, counts }
}

function fmt(value) {
  return Number(value).toFixed(3)
}

try {
  assert.ok(existsSync(addonPath), `缺少原生模块：${addonPath}`)
  const startedAt = performance.now()
  const { seed } = seedLargeLibrary()
  const seedTime = performance.now() - startedAt
  console.log(`10 万首样本库：${bigCount} 首大歌单 + ${sortCount} 首排序歌单（建库 ${fmt(seedTime)} ms）`)

  const legacyDir = join(root, 'profile-legacy')
  const rustDir = join(root, 'profile-rust')
  cpSync(seed, legacyDir, { recursive: true })
  cpSync(seed, rustDir, { recursive: true })
  const legacy = runChild('bench', legacyDir, { KUNYIN_LEGACY_SQLITE: '1' }).ops
  const rust = runChild('bench', rustDir).ops
  assert.deepEqual(Object.keys(rust), Object.keys(legacy))

  const legacyDb = dbSummary(legacyDir)
  const rustDb = dbSummary(rustDir)
  assert.deepEqual(rustDb, legacyDb, '10 万首基准结束后的库统计应完全一致')
  assert.equal(rustDb.userVersion, 9)
  // After closeDb() the native hook must release pooled writers so Windows frees the files.
  const legacyDirRemoved = rmSync(legacyDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }) === undefined
  const rustRemoved = (() => {
    try {
      rmSync(rustDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
      return !existsSync(rustDir)
    } catch {
      return false
    }
  })()
  console.log(`基准 profile 清理：legacy 删除 ok=${legacyDirRemoved}；rust 删除并释放句柄 ok=${rustRemoved}`)

  const rows = []
  console.log('')
  console.log('| 操作 | 样本 | better-sqlite3 p50/p95 (ms) | Rust p50/p95 (ms) | p95 变化 |')
  console.log('| --- | ---: | ---: | ---: | ---: |')
  for (const name of Object.keys(legacy)) {
    const old = legacy[name]
    const next = rust[name]
    const change = old.p95 > 0 ? `${(next.p95 / old.p95).toFixed(2)}x` : 'n/a'
    rows.push({ name, iterations: old.iterations, legacyP50: old.p50, legacyP95: old.p95, rustP50: next.p50, rustP95: next.p95, p95Ratio: old.p95 > 0 ? next.p95 / old.p95 : null })
    console.log(
      `| ${name} | ${old.iterations} | ${fmt(old.p50)} / ${fmt(old.p95)} | ${fmt(next.p50)} / ${fmt(next.p95)} | ${change} |`
    )
  }
  const snapshot = await measureSnapshotAsync(seed)
  assert.deepEqual(snapshot.counts, [bigCount + 7 + sortCount, bigCount + 7 + sortCount, bigCount + 7 + sortCount])
  console.log('')
  console.log(
    `C4 原生快照（10 万首，backup+FTS 副本）：中位 ${fmt(snapshot.medianMs)} ms，计数 ${snapshot.counts.join('/')}`
  )
  console.log('基准结束库统计（两种后端一致）：' + JSON.stringify(rustDb))
  console.log('BENCH_JSON ' + JSON.stringify({ bigCount, sortCount, rows, snapshot }))
} finally {
  rmSync(root, { recursive: true, force: true })
}
