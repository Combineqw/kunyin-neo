// Scenario child for scripts/library-write-tests.mjs (MR-03 reconciliation harness).
// Executes real store modules under scripts/library-write-test-loader.mjs in an isolated profile.
import { createHash } from 'node:crypto'
import { createRequire, register } from 'node:module'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(here, '..')
const sourceRoot = process.env.LIBRARY_WRITE_FIXTURE_ROOT
  ? resolve(process.env.LIBRARY_WRITE_FIXTURE_ROOT)
  : repoRoot
// Fixture roots (NC-183) carry only src/; native addon + lockfile stay in the repo.
const nativeRoot = repoRoot
const userData = process.env.KUNYIN_TEST_USER_DATA
const outPath = process.env.KUNYIN_LW_OUT
const scenario = process.env.KUNYIN_LW_SCENARIO ?? 'reconcile'

if (!userData || !outPath) throw new Error('KUNYIN_TEST_USER_DATA and KUNYIN_LW_OUT are required')
mkdirSync(join(userData, 'data'), { recursive: true })

register('./library-write-test-loader.mjs', import.meta.url)

// Deterministic clocks: rows created by the template carry 1600000000000, reconcile rows 17e11.
const fixedNow = Number(process.env.KUNYIN_LW_CLOCK ?? 1700000000000)
Date.now = () => fixedNow
let randomState = 0x9e3779b9
Math.random = () => {
  randomState = (Math.imul(randomState, 1664525) + 1013904223) >>> 0
  return randomState / 4294967296
}

const importStore = async (relative) => {
  const file = join(sourceRoot, relative)
  // Native-only modules (bridge/bridge-runtime/node_modules) are resolved from the repo root
  // while everything else (and all store code) comes from the fixture/src.
  return import(pathToFileURL(relative.startsWith('src/main/native/') ? join(nativeRoot, relative) : file).href)
}

const mk = (type, id, extra = {}) => ({
  type,
  id,
  title: extra.title ?? `${type}-${id}`,
  artist: extra.artist ?? `artist-${id % 7}`,
  album: extra.album ?? `album-${id % 3}`,
  cover: extra.cover ?? `https://cover.test/${type}/${id}`,
  duration: extra.duration ?? 180000 + (id % 13) * 1000,
  qualities: {},
  ...extra
})

const jsonSafe = (value) => (value === undefined ? null : JSON.parse(JSON.stringify(value)))
const messageOf = (error) => (error instanceof Error ? error.message : String(error))
const localIdOf = (filePath) =>
  parseInt(createHash('sha1').update(filePath).digest('hex').slice(0, 13), 16)

function writeResult(result) {
  writeFileSync(outPath, JSON.stringify(result, null, 2), 'utf8')
}

const localOld = {
  type: 'local',
  id: 0,
  filePath: '/music/old.flac',
  title: '旧本地',
  artist: '本地歌手',
  album: '',
  cover: '',
  duration: 1000,
  qualities: {}
}

async function runTemplate() {
  const dbModule = await importStore('src/main/store/db.ts')
  const library = await importStore('src/main/store/library.ts')
  const playlog = await importStore('src/main/store/playlog.ts')
  const oldLocal = { ...localOld, id: localIdOf(localOld.filePath) }

  globalThis.__lwPosition = 'bottom'
  library.initLibrary()
  const existing = library.createPlaylist('Existing', {
    remoteSource: 'lx',
    remoteId: 'existing-1',
    autoRefresh: true
  })
  const oldWy1 = mk('wy', 501, { title: '旧歌一', tags: ['old', 'rock'] })
  const oldWy2 = mk('wy', 502, { title: '旧歌二' })
  const oldQq = mk('qq', 503, { title: '旧歌三' })
  const oldKgA = mk('kg', 0, { hash: 'oldhash', title: '旧酷狗' })
  const oldQs = mk('qs', 0, { trackId: '7001', title: '旧汽水' })
  const oldTrial = mk('wy', 504, { title: '旧试听' })
  library.addToPlaylistBatch(existing, [oldWy1, oldQq, oldKgA])
  library.addToPlaylist(existing, oldWy2)
  library.removeFromPlaylist(existing, oldQq)
  library.addFavorite(oldQs)
  library.addToTrial(oldTrial)
  library.updateSongInfo(oldLocal)
  library.addToPlaylistDirect(existing, JSON.stringify(oldLocal), 1600000000100, 7)
  library.setRedirect(oldLocal, { id: 42, type: 'wy', title: 'Target', cover: 'https://target.test/42' })
  library.setRedirect(oldWy1, { id: 4242, type: 'wy', title: 'Target2', cover: 'https://target.test/4242' })
  playlog.recordPlayEvent({ item: oldLocal, playedAt: 1600000000200, durationMs: 1000, playedMs: 1000, ended: true })
  playlog.recordPlayEvent({ item: oldWy1, playedAt: 1600000000300, durationMs: 200000, playedMs: 50000, ended: false })
  playlog.recordPlayEvent({ item: oldWy1, playedAt: 1600000000400, durationMs: 200000, playedMs: 200000, ended: true })
  dbModule.closeDb()
  writeResult({ scenario: 'template', ok: true, existing })
}

async function runReconcile() {
  const dbModule = await importStore('src/main/store/db.ts')
  const library = await importStore('src/main/store/library.ts')
  const playlog = await importStore('src/main/store/playlog.ts')
  const storage = await importStore('src/main/store/song-storage.ts')
  const steps = []
  const evidence = {}

  const record = (name, fn) => {
    try {
      steps.push({ name, ok: true, value: jsonSafe(fn()) })
    } catch (error) {
      steps.push({ name, ok: false, error: messageOf(error) })
    }
  }
  const recordAsync = async (name, fn) => {
    try {
      steps.push({ name, ok: true, value: jsonSafe(await fn()) })
    } catch (error) {
      steps.push({ name, ok: false, error: messageOf(error) })
    }
  }
  const query = (playlistId) =>
    library.queryPlaylistSongs(playlistId).map((song) => ({
      type: song.type,
      id: song.id,
      title: song.title,
      cover: song.cover
    }))
  const rows = (sql, ...params) => dbModule.getDb().prepare(sql).all(...params).map((row) => ({ ...row }))
  const orderedPairs = (playlistId) =>
    rows(
      'SELECT song_id, source, position FROM playlist_songs WHERE playlist_id = ? ORDER BY position ASC, song_id ASC, source ASC',
      playlistId
    )
  const scalar = (sql, ...params) => Object.values(dbModule.getDb().prepare(sql).get(...params))[0]

  let notifications = 0
  library.onLibraryChange(() => {
    notifications += 1
  })

  library.initLibrary()
  steps.push({ name: 'initLibrary', ok: true, value: null })

  // Backend evidence: the JS connection stays untouched when Rust performs the write.
  const db = dbModule.getDb()
  const changesBefore = scalar('SELECT total_changes() AS c')
  const versionBefore = scalar('SELECT data_version AS v FROM pragma_data_version')
  const probeId = library.createPlaylistDirect('__probe__', 1)
  const changesAfter = scalar('SELECT total_changes() AS c')
  const versionAfterCreate = scalar('SELECT data_version AS v FROM pragma_data_version')
  library.deletePlaylistDirect(probeId)
  const versionAfterDelete = scalar('SELECT data_version AS v FROM pragma_data_version')
  evidence.probeId = probeId
  evidence.jsTotalChangesDelta = changesAfter - changesBefore
  evidence.dataVersionAfterCreate = versionAfterCreate - versionBefore
  evidence.dataVersionAfterDelete = versionAfterDelete - versionAfterCreate

  const wy1 = mk('wy', 101, { title: '晴天', artist: '周杰伦', album: '叶惠美', duration: 269000 })
  const wy2 = mk('wy', 102, { title: '夜曲', artist: '周杰伦', album: '十一月的萧邦', duration: 226000 })
  const wy3 = mk('wy', 103, { title: '七里香', artist: '周杰伦', album: '七里香', duration: 299000 })
  const wy4 = mk('wy', 104, { title: '稻香', artist: '周杰伦', album: '魔杰座', duration: 223000 })
  const wy5 = mk('wy', 105, { title: '10年', artist: '陈奕迅', album: 'U87', duration: 205000 })
  const wy6 = mk('wy', 106, { title: '2首歌', artist: '测试', album: 'A', duration: 120000 })
  const wy7 = mk('wy', 107, { title: '爱你', artist: '王心凌', album: '爱你', duration: 215000 })
  const wy8 = mk('wy', 108, { title: '北京欢迎你', artist: '群星', album: '北京2008', duration: 250000 })
  const wy9 = mk('wy', 109, { title: '苹果', artist: '测试', album: 'B', duration: 199000 })
  const qq1 = mk('qq', 201, { title: '青花瓷', artist: '周杰伦', album: '我很忙', duration: 239000 })
  const qq2 = mk('qq', 202, { title: '告白气球', artist: '周杰伦', album: '周杰伦的床边故事', duration: 215000 })
  const qq3 = mk('qq', 203, { title: '晴天', artist: '翻唱', album: '翻唱集', duration: 100000 })
  const kg1 = mk('kg', 310, { hash: 'abcdef', title: '啊朋友再见', artist: '测试', album: 'C', duration: 5000 })
  const kgZeroA = mk('kg', 0, { hash: 'HASHAAA', title: '酷狗零标识甲', artist: '歌手甲' })
  const kgZeroACase = mk('kg', 0, { hash: 'hashaaa', title: '酷狗零标识甲-刷新', artist: '歌手甲' })
  const kgZeroB = mk('kg', 0, { hash: 'HASHBBB', title: '酷狗零标识乙' })
  const qsOld = mk('qs', 0, { trackId: '7001', title: '旧汽水' })
  const qs1 = mk('qs', 0, { trackId: '9001', title: '汽水一', artist: '汽水歌手' })
  const qs2 = mk('qs', 0, { trackId: '9002', title: '汽水二', artist: '汽水歌手' })
  const qs3 = mk('qs', 0, { trackId: '9003', title: '汽水三', artist: '汽水歌手' })
  const wyTriggerBatch = mk('wy', 888002, { title: '触发器批量' })
  const wyTriggerSingle = mk('wy', 888003, { title: '触发器单条' })
  const wyAfterTrigger = mk('wy', 888004, { title: '触发器后' })
  const wyEventTrigger = mk('wy', 888001, { title: '事件触发器' })
  const favWy1 = mk('wy', 601, { title: '收藏一' })
  const favQs1 = mk('qs', 0, { trackId: '7101', title: '收藏汽水' })
  const oldLocal = { ...localOld, id: localIdOf(localOld.filePath) }

  record('getPlaylists.initial', () => library.getPlaylists())
  record('getPlaylist.existing', () => library.getPlaylist(3) ?? null)

  record('createPlaylist.basic', () => library.createPlaylist('New list'))
  const pNew = 5
  record('createPlaylist.remote', () =>
    library.createPlaylist('Remote list', { remoteSource: 'lx', remoteId: 'rid-1', autoRefresh: true })
  )
  const pRemote = 6
  record('createPlaylist.duplicateName', () => library.createPlaylist('New list'))
  const pDup = 7
  record('getPlaylists.afterCreate', () => library.getPlaylists().map((p) => p.id))
  record('renamePlaylist.custom', () => library.renamePlaylist(pNew, 'Renamed list'))
  record('renamePlaylist.system', () => library.renamePlaylist(2, 'Hack'))
  record('renamePlaylist.missing', () => library.renamePlaylist(99999, 'x'))
  record('getPlaylists.afterRename', () => library.getPlaylists().map((p) => [p.id, p.name]))
  record('setAutoRefresh.remoteOff', () => library.setAutoRefresh(pRemote, false))
  record('setAutoRefresh.customOn', () => library.setAutoRefresh(pDup, true))
  record('setAutoRefresh.missing', () => library.setAutoRefresh(99999, true))
  record('setAutoRefresh.state', () =>
    rows('SELECT playlist_id, auto_refresh, remote_source, remote_id FROM playlists ORDER BY playlist_id')
  )
  record('movePlaylist.toFront', () => {
    library.movePlaylist(pDup, 0)
    return library.getPlaylists().map((p) => p.id)
  })
  record('movePlaylist.toEnd', () => {
    library.movePlaylist(pNew, 99)
    return library.getPlaylists().map((p) => p.id)
  })
  record('movePlaylist.middle', () => {
    library.movePlaylist(pNew, 1)
    return library.getPlaylists().map((p) => p.id)
  })
  record('movePlaylist.missing', () => {
    library.movePlaylist(99999, 0)
    return library.getPlaylists().map((p) => p.id)
  })
  record('movePlaylist.system', () => {
    library.movePlaylist(2, 0)
    return library.getPlaylists().map((p) => p.id)
  })

  let tempId = 0
  record('deletePlaylist.setup', () => {
    tempId = library.createPlaylist('Temp list')
    library.addToPlaylistBatch(tempId, [mk('wy', 700, { title: '临时' })])
    return tempId
  })
  record('deletePlaylist.custom', () => library.deletePlaylist(tempId))
  record('deletePlaylist.again', () => library.deletePlaylist(tempId))
  record('deletePlaylist.system', () => library.deletePlaylist(2))
  record('deletePlaylist.missing', () => library.deletePlaylist(99999))
  record('getPlaylists.afterDelete', () => library.getPlaylists().map((p) => p.id))

  globalThis.__lwPosition = 'bottom'
  record('addToPlaylist.bottom1', () => {
    library.addToPlaylist(pNew, wy1)
    return query(pNew)
  })
  record('addToPlaylist.bottom2', () => {
    library.addToPlaylist(pNew, wy2)
    return query(pNew)
  })
  record('addToPlaylist.duplicateRefresh', () => {
    library.addToPlaylist(pNew, { ...wy1, title: '晴天-刷新', cover: 'https://cover.test/new' })
    return query(pNew)
  })
  globalThis.__lwPosition = 'top'
  record('addToPlaylist.topNew', () => {
    library.addToPlaylist(pNew, wy3)
    return query(pNew)
  })
  record('addToPlaylist.topDuplicate', () => {
    library.addToPlaylist(pNew, wy2)
    return query(pNew)
  })
  globalThis.__lwPosition = 'bottom'
  record('addToPlaylistBatch.bottom', () =>
    library.addToPlaylistBatch(pNew, [qq1, wy1, qq1, kgZeroA, qs1, qs2, kgZeroA])
  )
  record('addToPlaylistBatch.bottomState', () => query(pNew))
  globalThis.__lwPosition = 'top'
  record('addToPlaylistBatch.top', () =>
    library.addToPlaylistBatch(pNew, [wy5, qq2, wy5, kgZeroB, qs1, qq3])
  )
  record('addToPlaylistBatch.topState', () => query(pNew))
  globalThis.__lwPosition = 'bottom'
  record('addToPlaylistBatch.empty', () => library.addToPlaylistBatch(pNew, []))
  record('addToPlaylistBatch.missing', () => library.addToPlaylistBatch(99999, [wy9]))
  record('addToPlaylistBatch.existingCasing', () => library.addToPlaylistBatch(pNew, [kgZeroACase]))
  record('addToPlaylistBatch.existingCasingState', () => query(pNew))
  record('addToPlaylist.existingCasing', () => {
    library.addToPlaylist(pNew, kgZeroACase)
    return query(pNew)
  })

  await recordAsync('addToPlaylistBatchAsync.success', async () => {
    const result = await library.addToPlaylistBatchAsync(pRemote, [wy6, qq1, wy6, wy7])
    return { result, state: query(pRemote) }
  })
  await recordAsync('addToPlaylistBatchAsync.empty', () =>
    library.addToPlaylistBatchAsync(pRemote, [])
  )
  await recordAsync('addToPlaylistBatchAsync.invalidId', () =>
    library.addToPlaylistBatchAsync(0, [wy6])
  )
  await recordAsync('addToPlaylistBatchAsync.missing', () =>
    library.addToPlaylistBatchAsync(99999, [wy6])
  )
  globalThis.__lwPosition = 'top'
  await recordAsync('addToPlaylistBatchAsync.top', async () => {
    const result = await library.addToPlaylistBatchAsync(pRemote, [wy8, wy8, wy9])
    return { result, state: query(pRemote) }
  })
  globalThis.__lwPosition = 'bottom'

  record('removeFromPlaylist.existing', () => {
    library.removeFromPlaylist(pNew, wy2)
    return query(pNew)
  })
  record('removeFromPlaylist.missing', () => {
    library.removeFromPlaylist(pNew, wy2)
    return query(pNew)
  })
  record('removeFromPlaylist.missingPlaylist', () => {
    library.removeFromPlaylist(99999, wy1)
    return query(pNew)
  })

  record('replacePlaylistTrack.invalidArgs', () =>
    library.replacePlaylistTrack(pNew, { ...wy1, id: 1.5 }, wy9)
  )
  record('replacePlaylistTrack.missingPlaylist', () =>
    library.replacePlaylistTrack(99999, wy1, wy9)
  )
  record('replacePlaylistTrack.missingOriginal', () =>
    library.replacePlaylistTrack(pNew, wy9, wy1)
  )
  record('replacePlaylistTrack.duplicate', () => library.replacePlaylistTrack(pNew, wy1, qq1))
  record('replacePlaylistTrack.replaced', () => {
    const result = library.replacePlaylistTrack(pNew, wy1, wy9)
    return { result, state: query(pNew) }
  })
  record('replacePlaylistTrack.sameIdentityRefresh', () => {
    const result = library.replacePlaylistTrack(pNew, wy9, { ...wy9, title: '苹果-换源刷新' })
    return { result, state: query(pNew) }
  })

  record('moveSongInPlaylist.toFront', () => {
    library.moveSongInPlaylist(pNew, wy5, 0)
    return query(pNew)
  })
  record('moveSongInPlaylist.toEnd', () => {
    library.moveSongInPlaylist(pNew, wy5, 999)
    return query(pNew)
  })
  record('moveSongInPlaylist.fraction', () => {
    library.moveSongInPlaylist(pNew, qq2, 1.9)
    return query(pNew)
  })
  record('moveSongInPlaylist.negative', () => {
    library.moveSongInPlaylist(pNew, wy3, -4)
    return query(pNew)
  })
  record('moveSongInPlaylist.missingSong', () => {
    library.moveSongInPlaylist(pNew, wy2, 0)
    return query(pNew)
  })

  let sortId = 0
  record('sort.setup', () => {
    sortId = library.createPlaylist('Sort list')
    const result = library.addToPlaylistBatch(sortId, [
      wy1,
      wy2,
      wy3,
      wy4,
      wy5,
      wy6,
      wy7,
      wy8,
      wy9,
      qq1,
      qq2,
      kg1
    ])
    return { id: sortId, result }
  })
  record('sort.titleAsc', () => {
    library.sortPlaylistSongs(sortId, 'title', 'asc')
    return library.queryPlaylistSongs(sortId).map((s) => s.title)
  })
  record('sort.titleDesc', () => {
    library.sortPlaylistSongs(sortId, 'title', 'desc')
    return library.queryPlaylistSongs(sortId).map((s) => s.title)
  })
  record('sort.artistAsc', () => {
    library.sortPlaylistSongs(sortId, 'artist', 'asc')
    return library.queryPlaylistSongs(sortId).map((s) => `${s.artist}:${s.title}`)
  })
  record('sort.albumDesc', () => {
    library.sortPlaylistSongs(sortId, 'album', 'desc')
    return library.queryPlaylistSongs(sortId).map((s) => `${s.album}:${s.title}`)
  })
  record('sort.durationAsc', () => {
    library.sortPlaylistSongs(sortId, 'duration', 'asc')
    return library.queryPlaylistSongs(sortId).map((s) => `${s.duration}:${s.title}`)
  })
  record('sort.sourceAsc', () => {
    library.sortPlaylistSongs(sortId, 'source', 'asc')
    return library.queryPlaylistSongs(sortId).map((s) => `${s.type}:${s.title}`)
  })
  record('sort.sourceDesc', () => {
    library.sortPlaylistSongs(sortId, 'source', 'desc')
    return library.queryPlaylistSongs(sortId).map((s) => `${s.type}:${s.title}`)
  })
  record('sort.random', () => {
    library.sortPlaylistSongs(sortId, 'title', 'random')
    return library.queryPlaylistSongs(sortId).map((s) => `${s.type}:${s.id}:${s.title}`)
  })

  record('updateSongInfo.single', () => {
    library.updateSongInfo({ ...wy3, title: '七里香-更新', cover: 'https://cover.test/updated3' })
    return query(pNew).find((s) => s.type === 'wy' && s.id === 103) ?? null
  })
  record('updateSongInfo.syntheticCasing', () => {
    library.updateSongInfo({ ...kgZeroACase, title: '酷狗零标识甲-大小写刷新' })
    return query(pNew).filter((s) => s.type === 'kg' && s.id === 0)
  })
  record('updateSongInfos.empty', () => library.updateSongInfos([]))
  record('updateSongInfos.batch', () => {
    library.updateSongInfos([
      { ...wy4, title: '稻香-批量' },
      { ...qq1, title: '青花瓷-批量', artist: '周杰伦' },
      kgZeroB
    ])
    return query(pNew)
  })
  record('identity.syntheticSetup', () => {
    const kgTarget = { type: 'kg', id: 0, hash: 'collide-right', title: '撞库酷狗' }
    const qsTarget = { type: 'qs', id: 0, trackId: '9555', title: '撞库汽水' }
    const storedKg = JSON.stringify({ type: 'kg', id: 0, hash: 'collide-wrong', title: '已被占用' })
    const storedQs = JSON.stringify({ type: 'qs', id: 0, trackId: '9556', title: '已被占用' })
    const kgId = storage.getMusicItemStorageId(kgTarget)
    const qsId = storage.getMusicItemStorageId(qsTarget)
    dbModule.getDb().prepare("INSERT INTO songs (song_id, source, song_json) VALUES (?, 'kg', ?)").run(kgId, storedKg)
    dbModule.getDb().prepare("INSERT INTO songs (song_id, source, song_json) VALUES (?, 'qs', ?)").run(qsId, storedQs)
    return { kgId, qsId }
  })
  record('identity.kugouCollision', () =>
    library.updateSongInfo({ type: 'kg', id: 0, hash: 'collide-right', title: '撞库酷狗' })
  )
  record('identity.qishuiCollision', () =>
    library.updateSongInfo({ type: 'qs', id: 0, trackId: '9555', title: '撞库汽水' })
  )
  record('identity.kugouCollisionBatch', () =>
    library.addToPlaylistBatch(pNew, [{ type: 'kg', id: 0, hash: 'collide-right', title: '撞库酷狗' }])
  )

  const existingId = 3
  record('migrateLocal.wrongType', () => library.migrateLocalSongPath(wy1, '/music/x.flac'))
  record('migrateLocal.samePath', () => {
    const next = library.migrateLocalSongPath(oldLocal, '/music/old.flac')
    return { next, redirect: library.getRedirect(next) ?? null, state: query(existingId) }
  })
  let movedLocal = oldLocal
  record('migrateLocal.move', () => {
    movedLocal = library.migrateLocalSongPath(oldLocal, '/music/new.flac')
    return {
      item: movedLocal,
      oldRedirectGone: library.hasRedirect(oldLocal),
      newRedirect: library.getRedirect(movedLocal) ?? null,
      state: query(existingId)
    }
  })
  record('migrateLocal.stateAfterMove', () =>
    rows(
      'SELECT \'ps\' AS t, playlist_id AS a, song_id AS b, source AS c FROM playlist_songs WHERE source = \'local\' ORDER BY playlist_id, song_id'
    )
  )
  record('migrateLocal.conflictSetup', () => {
    const target = '/music/conflict.flac'
    const id = localIdOf(target)
    library.updateSongInfo({
      type: 'local',
      id,
      filePath: target,
      title: '冲突目标',
      artist: '',
      album: '',
      cover: '',
      duration: 1000,
      qualities: {}
    })
    return id
  })
  record('migrateLocal.conflict', () => library.migrateLocalSongPath(movedLocal, '/music/conflict.flac'))

  let directId = 0
  record('direct.create', () => {
    directId = library.createPlaylistDirect('Direct list', 1600000000999)
    return directId
  })
  record('direct.addInvalid', () => [
    library.addToPlaylistDirect(directId, '{broken', 1, 0),
    library.addToPlaylistDirect(directId, '{}', 1, 0),
    library.addToPlaylistDirect(directId, '{"id":1}', 1, 0)
  ])
  record('direct.addValid', () => {
    const result = [
      library.addToPlaylistDirect(directId, JSON.stringify(wy1), 111, 5),
      library.addToPlaylistDirect(directId, JSON.stringify(wy1), 112, 5),
      library.addToPlaylistDirect(directId, JSON.stringify(wy2), 113, 2)
    ]
    return { result, state: query(directId).map((s) => [s.type, s.id]) }
  })
  record('direct.append', () => {
    const result = [
      library.appendSongDirect(directId, JSON.stringify(wy3), 115),
      library.appendSongDirect(directId, JSON.stringify(wy3), 116),
      library.appendSongDirect(directId, 'nope', 117),
      library.appendSongDirect(directId, JSON.stringify({ type: 'wy' }), 118)
    ]
    return { result, state: query(directId).map((s) => [s.type, s.id]), positions: orderedPairs(directId) }
  })
  record('direct.remove', () => {
    library.removeFromPlaylistDirect(directId, wy1.id, 'wy')
    library.removeFromPlaylistDirect(directId, wy1.id, 'wy')
    return { state: query(directId).map((s) => [s.type, s.id]), positions: orderedPairs(directId) }
  })
  record('direct.shiftZero', () => {
    library.shiftPositionsDirect(directId, 0)
    return orderedPairs(directId)
  })
  record('direct.shiftThree', () => {
    library.shiftPositionsDirect(directId, 3)
    return orderedPairs(directId)
  })
  record('direct.move', () => {
    library.moveSongInPlaylistDirect(directId, wy3.id, 'wy', 0)
    return orderedPairs(directId)
  })
  record('direct.moveFraction', () => {
    library.moveSongInPlaylistDirect(directId, wy2.id, 'wy', 1.7)
    return orderedPairs(directId)
  })
  record('direct.moveMissing', () => {
    library.moveSongInPlaylistDirect(directId, 99999, 'wy', 0)
    return orderedPairs(directId)
  })
  record('direct.renameRemote', () => {
    library.renamePlaylistDirect(directId, 'Direct renamed')
    library.renamePlaylistDirect(2, 'Direct system hack')
    library.setRemoteIdDirect(directId, 'lx', 'direct-remote')
    return rows('SELECT playlist_id, name, remote_source, remote_id FROM playlists WHERE playlist_id IN (2, ?) ORDER BY playlist_id', directId)
  })
  record('direct.deleteSystemAndClear', () => {
    library.deletePlaylistDirect(2)
    library.clearPlaylistDirect(directId)
    library.removeFromPlaylistDirect(directId, wy2.id, 'wy')
    return { state: query(directId), playlists: library.getPlaylists().map((p) => p.id) }
  })
  record('direct.deleteCustom', () => {
    library.deletePlaylistDirect(directId)
    return library.getPlaylists().map((p) => p.id)
  })

  let reorderId = 0
  const directLocal = {
    type: 'local',
    id: localIdOf('/music/direct.flac'),
    filePath: '/music/direct.flac',
    title: '直写本地',
    artist: '',
    album: '',
    cover: '',
    duration: 1000,
    qualities: {}
  }
  record('reorder.setup', () => {
    directLocal.id = localIdOf(directLocal.filePath)
    reorderId = library.createPlaylistDirect('Reorder list', 5)
    const result = [
      library.appendSongDirect(reorderId, JSON.stringify(wy1), 1),
      library.appendSongDirect(reorderId, JSON.stringify(wy2), 2),
      library.appendSongDirect(reorderId, JSON.stringify(wy3), 3),
      library.appendSongDirect(reorderId, JSON.stringify(wy4), 4),
      library.appendSongDirect(reorderId, JSON.stringify(wy5), 5),
      library.appendSongDirect(reorderId, JSON.stringify(directLocal), 6)
    ]
    return { id: reorderId, result, positions: orderedPairs(reorderId) }
  })
  record('reorder.apply', () => {
    const ordered = [
      { id: wy3.id, source: 'wy' },
      { id: wy1.id, source: 'wy' },
      { id: wy3.id, source: 'wy' },
      { id: 99999, source: 'wy' },
      { id: wy2.id, source: 'wy' }
    ]
    const vBefore = scalar('SELECT data_version AS v FROM pragma_data_version')
    library.reorderPlaylistDirect(reorderId, ordered)
    const vAfterFirst = scalar('SELECT data_version AS v FROM pragma_data_version')
    library.reorderPlaylistDirect(reorderId, ordered)
    const vAfterSecond = scalar('SELECT data_version AS v FROM pragma_data_version')
    evidence.reorderCrossConnectionVisible = vAfterFirst !== vBefore
    return {
      positions: orderedPairs(reorderId),
      wroteOnSecond: vAfterSecond !== vAfterFirst
    }
  })
  record('reorder.sparseNoop', () => {
    // Sparse positions without reorder must be normalized on first apply, then skipped.
    const vBefore = scalar('SELECT data_version AS v FROM pragma_data_version')
    library.reorderPlaylistDirect(reorderId, [
      { id: wy2.id, source: 'wy' },
      { id: wy3.id, source: 'wy' },
      { id: wy1.id, source: 'wy' },
      { id: wy4.id, source: 'wy' },
      { id: wy5.id, source: 'wy' },
      { id: directLocal.id, source: 'local' }
    ])
    const vAfterFirst = scalar('SELECT data_version AS v FROM pragma_data_version')
    library.reorderPlaylistDirect(reorderId, [
      { id: wy2.id, source: 'wy' },
      { id: wy3.id, source: 'wy' },
      { id: wy1.id, source: 'wy' },
      { id: wy4.id, source: 'wy' },
      { id: wy5.id, source: 'wy' },
      { id: directLocal.id, source: 'local' }
    ])
    const vAfterSecond = scalar('SELECT data_version AS v FROM pragma_data_version')
    evidence.reorderSecondVisible = vAfterFirst !== vBefore
    return { positions: orderedPairs(reorderId), wroteOnSecond: vAfterSecond !== vAfterFirst }
  })

  record('redirect.setAndRead', () => {
    library.setRedirect(qq1, { id: 9999, type: 'wy', cover: 'https://redirect.test/qq1' })
    return { has: library.hasRedirect(qq1), target: library.getRedirect(qq1) ?? null }
  })
  record('redirect.coverOverride', () =>
    library.queryPlaylistSongs(pNew).find((s) => s.type === 'qq' && s.id === 201) ?? null
  )
  record('redirect.clearTwice', () => {
    library.clearRedirect(qq1)
    const afterFirst = library.hasRedirect(qq1)
    library.clearRedirect(qq1)
    return { afterFirst, afterSecond: library.hasRedirect(qq1) }
  })
  record('redirect.kgIdentity', () => {
    library.setRedirect(kgZeroA, { id: 8888, type: 'wy', cover: 'https://redirect.test/kgzero' })
    const has = library.hasRedirect(kgZeroA)
    const cover = library.queryPlaylistSongs(pNew).find(
      (s) => s.type === 'kg' && s.id === storage.getMusicItemStorageId(kgZeroA)
    )?.cover
    library.clearRedirect(kgZeroACase)
    return { has, cover, afterClear: library.hasRedirect(kgZeroA) }
  })

  record('system.ids', () => [
    library.getTrialPlaylistId(),
    library.getFavoritesPlaylistId(),
    library.queryTrialSongs().map((s) => [s.type, s.id]),
    query(2)
  ])

  record('favorites.addSet', () => {
    library.addFavorite(qs1)
    library.addFavorite(kgZeroA)
    library.addFavorite(kgZeroB)
    library.addFavorite(qsOld)
    return {
      state: query(2),
      flags: [library.isFavorite(qs1), library.isFavorite(kgZeroA), library.isFavorite(kgZeroB), library.isFavorite(qsOld)]
    }
  })
  await recordAsync('favorites.keys', async () => ({
    keys: await library.queryFavoriteKeysAsync(),
    flags: [library.isFavorite(qs1), library.isFavorite(kgZeroA), library.isFavorite(qsOld)]
  }))
  record('favorites.replaceTrack', () => {
    const result = library.replacePlaylistTrack(2, qs1, qs3)
    return {
      result,
      state: query(2),
      flags: [library.isFavorite(qs1), library.isFavorite(qs3), library.isFavorite(kgZeroA)]
    }
  })
  await recordAsync('favorites.replaceTrackKeys', async () => library.queryFavoriteKeysAsync())
  await recordAsync('favorites.replaceAll', async () => {
    await library.replacePlaylistSongs(2, [favWy1, favQs1, favWy1])
    return {
      state: query(2),
      keys: await library.queryFavoriteKeysAsync(),
      flags: [library.isFavorite(favWy1), library.isFavorite(favQs1), library.isFavorite(qs3)]
    }
  })
  record('favorites.toggle', () => {
    const first = library.toggleFavorite(favQs1)
    const second = library.toggleFavorite(favQs1)
    library.removeFavorite(favWy1)
    library.removeFavorite(favWy1)
    return { first, second, state: query(2), flags: [library.isFavorite(favQs1), library.isFavorite(favWy1)] }
  })

  record('trial.addExistingRefresh', () => {
    library.addToTrial({ ...mk('wy', 504, { title: '旧试听-刷新' }) })
    return library.queryTrialSongs().map((s) => [s.type, s.id, s.title])
  })
  record('trial.addNew', () => {
    library.addToTrial(wy8)
    return library.queryTrialSongs().map((s) => [s.type, s.id, s.title])
  })
  await recordAsync('trial.songsAsync', async () =>
    (await library.queryTrialSongsAsync()).map((s) => [s.type, s.id, s.title])
  )

  record('playlog.countInitial', () => playlog.countPlayEvents())
  const played = (item, playedAt, durationMs, playedMs, ended) => {
    playlog.recordPlayEvent({ item, playedAt, durationMs, playedMs, ended })
    return playlog.countPlayEvents()
  }
  record('playlog.recordEnded', () =>
    played({ ...wy1, tags: ['pop', 'night'] }, 1700000000100, 269000, 269000, true)
  )
  record('playlog.recordPartialSkip', () => played(wy2, 1700000000200, 226000, 20000, false))
  record('playlog.recordTooShort', () => played(wy3, 1700000000300, 200000, 500, false))
  record('playlog.recordZeroDurationEnded', () => played(wy4, 1700000000400, 0, 5000, true))
  record('playlog.recordZeroDurationSkip', () => played(wy5, 1700000000500, 0, 6000, false))
  record('playlog.recordOverPlayed', () => played(wy6, 1700000000600, 100000, 150000, true))
  record('playlog.recordKgZeroA', () =>
    played({ ...kgZeroA, tags: ['kugou'] }, 1700000000700, 200000, 90000, false)
  )
  record('playlog.recordKgZeroB', () => played(kgZeroB, 1700000000800, 200000, 200000, true))
  record('playlog.recordLocalMoved', () =>
    played({ ...movedLocal, tags: ['local'] }, 1700000000900, 120000, 120000, true)
  )
  record('playlog.recordFraction', () => played(wy7, 1700000001000, 75000, 50000, false))
  record('playlog.recordNegative', () => played(wy8, 1700000001100, -5, -10, false))
  record('playlog.recordNaN', () => played(wy8, 1700000001200, NaN, 1500, false))

  const pageView = (page) => ({
    items: page.items.map((entry) => ({
      id: entry.id,
      type: entry.item.type,
      songId: entry.item.id,
      title: entry.item.title,
      tags: entry.item.tags ?? null,
      playedAt: entry.playedAt,
      durationMs: entry.durationMs,
      playedMs: entry.playedMs,
      completion: entry.completion,
      skipped: entry.skipped
    })),
    nextCursor: page.nextCursor,
    hasMore: page.hasMore
  })
  await recordAsync('playlog.queryFirstPage', async () =>
    pageView(await playlog.queryRecentPlayHistory(undefined, 4))
  )
  let cursor = null
  await recordAsync('playlog.querySecondPage', async () => {
    const first = await playlog.queryRecentPlayHistory(undefined, 4)
    cursor = first.nextCursor
    return pageView(await playlog.queryRecentPlayHistory(cursor ?? undefined, 5))
  })
  await recordAsync('playlog.queryLimitClampLow', async () =>
    pageView(await playlog.queryRecentPlayHistory(undefined, 0))
  )
  await recordAsync('playlog.queryLimitClampHigh', async () =>
    pageView(await playlog.queryRecentPlayHistory(undefined, 999))
  )
  await recordAsync('playlog.queryInvalidCursor', () => playlog.queryRecentPlayHistory(0, 5))
  record('playlog.metadataRows', () =>
    rows('SELECT song_id, source, tags_json, updated_at FROM song_metadata ORDER BY updated_at, song_id, source')
  )
  record('playlog.clear', () => {
    playlog.clearPlayHistory()
    return playlog.countPlayEvents()
  })
  record('playlog.triggerReject', () => {
    const connection = dbModule.getDb()
    connection.exec(
      "CREATE TRIGGER reject_event BEFORE INSERT ON play_events WHEN NEW.song_id = 888001 BEGIN SELECT RAISE(FAIL, 'injected play event failure'); END"
    )
    let message = null
    try {
      playlog.recordPlayEvent({
        item: wyEventTrigger,
        playedAt: 1700000001500,
        durationMs: 10000,
        playedMs: 10000,
        ended: true
      })
    } catch (error) {
      message = messageOf(error)
    } finally {
      connection.exec('DROP TRIGGER IF EXISTS reject_event')
    }
    return {
      message,
      count: playlog.countPlayEvents(),
      songRows: scalar('SELECT COUNT(*) AS c FROM songs WHERE song_id = 888001'),
      metaRows: scalar('SELECT COUNT(*) AS c FROM song_metadata WHERE song_id = 888001')
    }
  })
  record('playlog.recordAfterClear', () => {
    playlog.recordPlayEvent({ item: { ...wy1, tags: ['final'] }, playedAt: 1700000002000, durationMs: 269000, playedMs: 269000, ended: true })
    playlog.recordPlayEvent({ item: qq1, playedAt: 1700000002100, durationMs: 239000, playedMs: 120000, ended: false })
    playlog.recordPlayEvent({ item: { ...movedLocal, tags: ['local', 'final'] }, playedAt: 1700000002200, durationMs: 120000, playedMs: 120000, ended: true })
    return playlog.countPlayEvents()
  })
  await recordAsync('playlog.queryAfterClear', async () =>
    pageView(await playlog.queryRecentPlayHistory(undefined, 10))
  )

  record('batch.commit', () => {
    const pid = library.runLibraryBatch(() => {
      const id = library.createPlaylistDirect('Batch committed', 1700000003000)
      library.addToPlaylistDirect(id, JSON.stringify(wy1), 1700000003001, 0)
      library.appendSongDirect(id, JSON.stringify(wy2), 1700000003002)
      return id
    })
    return { pid, state: query(pid).map((s) => [s.type, s.id]) }
  })
  record('batch.nested', () => {
    const outer = library.runLibraryBatch(() => {
      const inner = library.runLibraryBatch(() => 41)
      const id = library.createPlaylistDirect('Batch nested', 1700000003050)
      library.appendSongDirect(id, JSON.stringify(wy3), 1700000003051)
      return { inner, id }
    })
    return { ...outer, state: query(outer.id).map((s) => [s.type, s.id]) }
  })
  record('batch.rollbackThrow', () => {
    let message = null
    try {
      library.runLibraryBatch(() => {
        const id = library.createPlaylistDirect('Batch rolled back', 1700000003100)
        library.addToPlaylistDirect(id, JSON.stringify(mk('wy', 801, { title: '回滚歌' })), 1700000003101, 0)
        throw new Error('batch boom')
      })
    } catch (error) {
      message = messageOf(error)
    }
    return {
      message,
      names: rows("SELECT playlist_id, name FROM playlists WHERE name = 'Batch rolled back'"),
      songRows: scalar('SELECT COUNT(*) AS c FROM songs WHERE song_id = 801')
    }
  })
  record('batch.triggerRollback', () => {
    const connection = dbModule.getDb()
    connection.exec(
      "CREATE TRIGGER reject_batch BEFORE INSERT ON playlist_songs WHEN NEW.song_id = 888002 BEGIN SELECT RAISE(FAIL, 'injected database write failure'); END"
    )
    let message = null
    let pid = 0
    try {
      library.runLibraryBatch(() => {
        pid = library.createPlaylistDirect('Batch trigger rollback', 1700000003200)
        library.addToPlaylistDirect(pid, JSON.stringify(wy1), 1700000003201, 0)
        library.addToPlaylistDirect(pid, JSON.stringify(wyTriggerBatch), 1700000003202, 1)
      })
    } catch (error) {
      message = messageOf(error)
    } finally {
      connection.exec('DROP TRIGGER IF EXISTS reject_batch')
    }
    return {
      message,
      names: rows("SELECT playlist_id, name FROM playlists WHERE name = 'Batch trigger rollback'"),
      songRows: scalar('SELECT COUNT(*) AS c FROM songs WHERE song_id = 888002'),
      memberRows: pid > 0 ? scalar('SELECT COUNT(*) AS c FROM playlist_songs WHERE playlist_id = ?', pid) : -1
    }
  })

  record('reject.addToPlaylist', () => {
    const connection = dbModule.getDb()
    connection.exec(
      "CREATE TRIGGER reject_single BEFORE INSERT ON playlist_songs WHEN NEW.song_id = 888003 BEGIN SELECT RAISE(FAIL, 'injected single insert'); END"
    )
    let message = null
    try {
      library.addToPlaylist(pNew, wyTriggerSingle)
    } catch (error) {
      message = messageOf(error)
    } finally {
      connection.exec('DROP TRIGGER IF EXISTS reject_single')
    }
    return {
      message,
      songRows: scalar('SELECT COUNT(*) AS c FROM songs WHERE song_id = 888003'),
      memberRows: scalar('SELECT COUNT(*) AS c FROM playlist_songs WHERE song_id = 888003')
    }
  })
  record('reject.addToPlaylistBatch', () => {
    const connection = dbModule.getDb()
    connection.exec(
      "CREATE TRIGGER reject_single BEFORE INSERT ON playlist_songs WHEN NEW.song_id = 888003 BEGIN SELECT RAISE(FAIL, 'injected single insert'); END"
    )
    let message = null
    try {
      library.addToPlaylistBatch(pNew, [wyAfterTrigger, wyTriggerSingle])
    } catch (error) {
      message = messageOf(error)
    } finally {
      connection.exec('DROP TRIGGER IF EXISTS reject_single')
    }
    return {
      message,
      afterSongRows: scalar('SELECT COUNT(*) AS c FROM songs WHERE song_id = 888004'),
      afterMemberRows: scalar('SELECT COUNT(*) AS c FROM playlist_songs WHERE song_id = 888004'),
      triggerSongRows: scalar('SELECT COUNT(*) AS c FROM songs WHERE song_id = 888003'),
      triggerMemberRows: scalar('SELECT COUNT(*) AS c FROM playlist_songs WHERE song_id = 888003')
    }
  })
  record('reject.updateSongInfosRollback', () => {
    const connection = dbModule.getDb()
    connection.exec(
      "CREATE TRIGGER reject_song BEFORE INSERT ON songs WHEN NEW.song_id = 888005 BEGIN SELECT RAISE(FAIL, 'injected song upsert failure'); END"
    )
    const first = mk('wy', 888006, { title: '批量前一首' })
    const second = mk('wy', 888005, { title: '批量失败' })
    let message = null
    try {
      library.updateSongInfos([first, second])
    } catch (error) {
      message = messageOf(error)
    } finally {
      connection.exec('DROP TRIGGER IF EXISTS reject_song')
    }
    return {
      message,
      firstRows: scalar('SELECT COUNT(*) AS c FROM songs WHERE song_id = 888006'),
      secondRows: scalar('SELECT COUNT(*) AS c FROM songs WHERE song_id = 888005')
    }
  })

  record('refreshAfterRestore', () => {
    library.refreshAfterRestore()
    return {
      favorites: [library.isFavorite(favQs1), library.isFavorite(favWy1)],
      redirect: library.getRedirect(movedLocal) ?? null
    }
  })

  record('final.playlists', () => library.getPlaylists())
  record('final.counters', () => ({
    notifications,
    dailyInvalidations: globalThis.__lwDailyInvalidations ?? 0,
    indexScheduleCount: (globalThis.__lwIndexSchedule ?? []).length,
    indexSchedules: globalThis.__lwIndexSchedule ?? []
  }))

  dbModule.closeDb()

  const { DatabaseSync } = await import('node:sqlite')
  const raw = new DatabaseSync(join(userData, 'data', 'kunyin_music.db'), { readOnly: true })
  const read = (sql) => raw.prepare(sql).all().map((row) => ({ ...row }))
  const dump = {
    user_version: raw.prepare('PRAGMA user_version').get().user_version,
    songs: read('SELECT song_id, source, song_json FROM songs ORDER BY song_id, source').map((row) => ({
      ...row,
      song_json: JSON.parse(row.song_json)
    })),
    playlists: read('SELECT * FROM playlists ORDER BY playlist_id'),
    playlist_songs: read(
      'SELECT playlist_id, song_id, source, added_at, position FROM playlist_songs ORDER BY playlist_id, position, song_id, source'
    ),
    song_redirects: read('SELECT song_id, source, target_song_json, created_at FROM song_redirects ORDER BY song_id, source').map(
      (row) => ({ ...row, target_song_json: JSON.parse(row.target_song_json) })
    ),
    song_metadata: read('SELECT song_id, source, tags_json, updated_at FROM song_metadata ORDER BY song_id, source').map(
      (row) => ({ ...row, tags_json: JSON.parse(row.tags_json) })
    ),
    play_events: read(
      'SELECT id, song_id, source, played_at, duration_ms, played_ms, completion, skipped FROM play_events ORDER BY id'
    ),
    recommendation_cache: read('SELECT * FROM recommendation_cache ORDER BY cache_key'),
    sqlite_sequence: read('SELECT name, seq FROM sqlite_sequence ORDER BY name')
  }
  raw.close()
  writeResult({ scenario: 'reconcile', evidence, steps, dump })
}

async function runProbe() {
  const nativeKind = process.env.KUNYIN_LW_PROBE_NATIVE ?? 'none'
  const addonPath = join(repoRoot, 'crates', 'aurora-native', 'aurora-native.win32-x64-msvc.node')
  let bridge = { live: null, index: null, history: null }
  if (nativeKind !== 'none') {
    const require = createRequire(import.meta.url)
    const addon = require(addonPath)
    if (nativeKind === 'real') {
      bridge = {
        live: addon,
        index: {
          prepareLibraryIndex: addon.prepareLibraryIndex,
          readLibraryPage: addon.readLibraryPage,
          snapshotLiveLibraryIndex: addon.snapshotLiveLibraryIndex
        },
        history: {
          readRecentPlayHistory: addon.readRecentPlayHistory,
          executeLiveLibraryWrite: addon.executeLiveLibraryWrite
        }
      }
    } else {
      const old = {
        readLiveLibraryPlaylists: addon.readLiveLibraryPlaylists,
        readLiveLibrarySongs: addon.readLiveLibrarySongs,
        readLiveLibrarySongKeys: addon.readLiveLibrarySongKeys,
        readLiveLibraryPage: addon.readLiveLibraryPage,
        replaceLivePlaylistSongs: addon.replaceLivePlaylistSongs,
        addLivePlaylistSongs: addon.addLivePlaylistSongs,
        prepareLibraryIndex: addon.prepareLibraryIndex,
        readLibraryPage: addon.readLibraryPage,
        readRecentPlayHistory: addon.readRecentPlayHistory
      }
      bridge = {
        live: old,
        index: { prepareLibraryIndex: addon.prepareLibraryIndex, readLibraryPage: addon.readLibraryPage },
        history: { readRecentPlayHistory: addon.readRecentPlayHistory }
      }
    }
  }
  globalThis.__lwNativeBridge = bridge

  const dbModule = await importStore('src/main/store/db.ts')
  const library = await importStore('src/main/store/library.ts')
  const libraryLive = await importStore('src/main/store/library-live.ts')
  const playlog = await importStore('src/main/store/playlog.ts')
  const db = dbModule.getDb()
  const t0 = db.prepare('SELECT total_changes() AS c').get().c
  let create
  try {
    create = { ok: true, id: library.createPlaylist('Strict probe') }
  } catch (error) {
    create = { ok: false, error: messageOf(error) }
  }
  const t1 = db.prepare('SELECT total_changes() AS c').get().c
  let play
  try {
    playlog.recordPlayEvent({
      item: mk('wy', 1001, { title: '探针歌曲' }),
      playedAt: 1700000000000,
      durationMs: 1000,
      playedMs: 1000,
      ended: true
    })
    play = { ok: true }
  } catch (error) {
    play = { ok: false, error: messageOf(error) }
  }
  const liveRead = await libraryLive.readLiveLibraryPlaylists()
  const names = db.prepare('SELECT name FROM playlists ORDER BY playlist_id').all().map((row) => row.name)
  const events = db.prepare('SELECT COUNT(*) AS c FROM play_events').get().c
  const songs = db.prepare('SELECT COUNT(*) AS c FROM songs').get().c
  const result = {
    scenario: 'probe',
    nativeKind,
    create,
    play,
    liveReadNull: liveRead === null,
    liveReadCount: liveRead === null ? null : liveRead.length,
    jsTotalChangesDelta: t1 - t0,
    names,
    events,
    songs
  }
  dbModule.closeDb()
  writeResult(result)
}


async function runBench() {
  const dbModule = await importStore('src/main/store/db.ts')
  const library = await importStore('src/main/store/library.ts')
  const playlog = await importStore('src/main/store/playlog.ts')
  library.initLibrary()
  const db = dbModule.getDb()
  const playlistId = (name) => db.prepare('SELECT playlist_id FROM playlists WHERE name = ?').get(name).playlist_id
  const bigId = playlistId('Big list')
  const targetId = playlistId('Bench target')
  const asyncId = playlistId('Bench async')
  const batchId = playlistId('Batch target')
  const directId = playlistId('Direct target')
  const sortId = playlistId('Sort list')
  const ops = {}
  const measure = async (name, iterations, warmups, fn) => {
    let slot = 0
    for (let i = 0; i < warmups; i++) await fn(slot++)
    const samples = []
    for (let i = 0; i < iterations; i++) {
      const start = process.hrtime.bigint()
      await fn(slot++)
      const end = process.hrtime.bigint()
      samples.push(Number(end - start) / 1e6)
    }
    samples.sort((a, b) => a - b)
    const pct = (p) => samples[Math.min(samples.length - 1, Math.ceil(p * samples.length) - 1)]
    const mean = samples.reduce((sum, value) => sum + value, 0) / samples.length
    ops[name] = {
      iterations,
      p50: pct(0.5),
      p95: pct(0.95),
      mean,
      min: samples[0],
      max: samples[samples.length - 1]
    }
  }
  const benchItem = (id) => ({ type: 'wy', id, title: 'Bench ' + id, artist: 'Bench', album: 'Bench', cover: '', duration: 180000, qualities: {} })

  await measure('addToPlaylist.single', 60, 3, (slot) => {
    library.addToPlaylist(bigId, benchItem(500000 + slot))
  })
  await measure('addToPlaylistBatch.20', 25, 2, (slot) => {
    const items = []
    for (let j = 0; j < 20; j++) items.push(benchItem(510000 + slot * 20 + j))
    library.addToPlaylistBatch(targetId, items)
  })
  await measure('addToPlaylistBatchAsync.20', 25, 2, async (slot) => {
    const items = []
    for (let j = 0; j < 20; j++) items.push(benchItem(520000 + slot * 20 + j))
    await library.addToPlaylistBatchAsync(asyncId, items)
  })
  await measure('recordPlayEvent', 60, 3, (slot) => {
    playlog.recordPlayEvent({
      item: benchItem(530000 + slot),
      playedAt: 1700000000000 + slot,
      durationMs: 200000,
      playedMs: 150000,
      ended: false
    })
  })
  await measure('updateSongInfos.100', 15, 1, (slot) => {
    const items = []
    for (let j = 0; j < 100; j++) items.push(benchItem(540000 + slot * 100 + j))
    library.updateSongInfos(items)
  })
  await measure('runLibraryBatch.append6', 30, 2, (slot) => {
    library.runLibraryBatch(() => {
      for (let j = 0; j < 6; j++) {
        library.appendSongDirect(batchId, JSON.stringify(benchItem(550000 + slot * 6 + j)), 1700000000000 + slot)
      }
    })
  })
  await measure('direct.appendSong', 60, 3, (slot) => {
    library.appendSongDirect(directId, JSON.stringify(benchItem(560000 + slot)), 1700000000000 + slot)
  })
  let sortFlip = 0
  await measure('sortPlaylist.150', 15, 1, () => {
    sortFlip += 1
    library.sortPlaylistSongs(sortId, 'title', sortFlip % 2 === 0 ? 'asc' : 'desc')
  })
  dbModule.closeDb()
  writeResult({ scenario: 'bench', ops })
}

async function runCloseProbe() {
  const { rmSync } = await import('node:fs')
  const requireRepo = createRequire(import.meta.url)
  const addon = requireRepo(join(repoRoot, 'crates', 'aurora-native', 'aurora-native.win32-x64-msvc.node'))
  const dbPath = join(userData, 'data', 'kunyin_music.db')
  const dataDir = join(userData, 'data')
  const envelope = JSON.parse(
    addon.executeLiveLibraryWrite(dbPath, null, 'createPlaylistDirect', JSON.stringify({ name: 'Close probe', createdAt: 1 }))
  )
  let removedBeforeClose = false
  try {
    rmSync(dataDir, { recursive: true, force: true })
    removedBeforeClose = true
  } catch {
    removedBeforeClose = false
  }
  const close = process.env.KUNYIN_LW_CLOSE_CALL === 'real' ? addon.closeLiveLibraryConnections : undefined
  let closed = false
  if (typeof close === 'function') {
    close()
    closed = true
  }
  let removedAfterClose = false
  try {
    rmSync(dataDir, { recursive: true, force: true })
    removedAfterClose = true
  } catch {
    removedAfterClose = false
  }
  writeResult({ scenario: 'close', envelopeOk: envelope.ok, removedBeforeClose, closed, removedAfterClose })
}

try {
  if (scenario === 'template') await runTemplate()
  else if (scenario === 'reconcile') await runReconcile()
  else if (scenario === 'probe') await runProbe()
  else if (scenario === 'bench') await runBench()
  else if (scenario === 'close') await runCloseProbe()
  else throw new Error(`unknown scenario: ${scenario}`)
} catch (error) {
  writeResult({
    scenario,
    fatal: messageOf(error),
    stack: error instanceof Error ? error.stack : null
  })
  process.exitCode = 1
}
