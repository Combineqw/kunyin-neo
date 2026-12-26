// MR-03 guard tests: Rust library-write command surface, JS-vs-Rust reconciliation,
// strict/legacy switches, bridge-runtime graceful fallback, native C4 snapshot, NC-183.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { createRequire, registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(here, '..')
const childScript = join(repoRoot, 'scripts', 'library-write-scenario-child.mjs')
const runtimeFile = join(repoRoot, 'src', 'main', 'native', 'bridge-runtime.js')
const addonPath =
  process.env.KUNYIN_NATIVE_TEST_ADDON ||
  join(repoRoot, 'crates', 'aurora-native', 'aurora-native.win32-x64-msvc.node')
const windowsX64 = process.platform === 'win32' && process.arch === 'x64'
const require = createRequire(import.meta.url)
const sha256 = (file) => createHash('sha256').update(readFileSync(file)).digest('hex')

const root = mkdtempSync(join(tmpdir(), 'kunyin-library-write-test-'))
const baseEnv = { ...process.env }
for (const key of [
  'KUNYIN_LEGACY_SQLITE',
  'KUNYIN_LIBRARY_STRICT_NATIVE',
  'KUNYIN_LW_SCENARIO',
  'KUNYIN_LW_CLOCK',
  'KUNYIN_LW_OUT',
  'KUNYIN_LW_BRIDGE_STUB',
  'KUNYIN_LW_PROBE_NATIVE',
  'LIBRARY_WRITE_FIXTURE_ROOT',
  'KUNYIN_TEST_USER_DATA'
]) {
  delete baseEnv[key]
}

let passed = 0
const failures = []
async function check(name, fn) {
  try {
    await fn()
    passed += 1
    console.log(`ok - ${name}`)
  } catch (error) {
    failures.push({ name, error })
    console.log(`FAIL - ${name}`)
    console.log(`  ${error instanceof Error ? error.message : String(error)}`)
  }
}

function runScenario(scenario, options = {}) {
  const userData = options.userData ?? mkdtempSync(join(root, `${scenario}-profile-`))
  const out = options.out ?? join(root, `${scenario}-${Math.random().toString(36).slice(2)}.json`)
  const result = spawnSync(process.execPath, ['--experimental-transform-types', childScript], {
    cwd: options.cwd ?? repoRoot,
    env: {
      ...baseEnv,
      ...(process.env.LIBRARY_WRITE_FIXTURE_ROOT
        ? { LIBRARY_WRITE_FIXTURE_ROOT: process.env.LIBRARY_WRITE_FIXTURE_ROOT }
        : {}),
      ...(options.env ?? {}),
      KUNYIN_TEST_USER_DATA: userData,
      KUNYIN_LW_OUT: out,
      KUNYIN_LW_SCENARIO: scenario,
      KUNYIN_LW_CLOCK: options.clock ?? '1700000000000'
    },
    encoding: 'utf8',
    timeout: 60000
  })
  let payload = null
  try {
    payload = JSON.parse(readFileSync(out, 'utf8'))
  } catch {
    // Leave payload null; the caller reports stderr/exit details.
  }
  return { userData, out, status: result.status, stderr: result.stderr, stdout: result.stdout, payload }
}

function runNodeScript(code, env, cwd) {
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', code], {
    cwd,
    env: { ...baseEnv, ...env },
    encoding: 'utf8',
    timeout: 30000
  })
  let json = null
  const lines = (result.stdout ?? '').trim().split(/\r?\n/).filter(Boolean)
  try {
    json = JSON.parse(lines.at(-1))
  } catch {
    // Reported by caller.
  }
  return { status: result.status, stdout: result.stdout, stderr: result.stderr, json }
}

try {
  await check('原生模块导出 MR-03 曲库写入与快照命令', () => {
    assert.ok(existsSync(addonPath), `缺少原生模块：${addonPath}`)
    const addon = require(addonPath)
    for (const name of [
      'executeLiveLibraryWrite',
      'beginLiveLibraryWrite',
      'commitLiveLibraryWrite',
      'rollbackLiveLibraryWrite',
      'closeLiveLibraryConnections',
      'snapshotLiveLibraryIndex'
    ]) {
      assert.equal(typeof addon[name], 'function', `缺少导出 ${name}`)
    }
  })

  if (!windowsX64) {
    console.log('skip - 非 win32-x64 环境跳过真实 .node 对账')
  } else {
    let templateDir = ''
    let templateFile = ''
    let templateHash = ''
    let legacyResult = null
    let rustResult = null

    await check('遗留 JS 写入与 Rust 写入逐项对账（145 步 + 全表 diff）', () => {
      const template = runScenario('template', {
        clock: '1600000000000',
        env: { KUNYIN_LEGACY_SQLITE: '1' }
      })
      assert.equal(template.status, 0, `template 失败：${template.stderr}`)
      assert.equal(template.payload?.ok, true, `template payload：${JSON.stringify(template.payload)}`)
      templateDir = template.userData
      templateFile = join(templateDir, 'data', 'kunyin_music.db')
      assert.ok(existsSync(templateFile), 'template 未创建数据库')
      templateHash = sha256(templateFile)

      const legacyDir = join(root, 'reconcile-legacy')
      const rustDir = join(root, 'reconcile-rust')
      cpSync(templateDir, legacyDir, { recursive: true })
      cpSync(templateDir, rustDir, { recursive: true })
      legacyResult = runScenario('reconcile', {
        userData: legacyDir,
        env: { KUNYIN_LEGACY_SQLITE: '1' }
      })
      rustResult = runScenario('reconcile', { userData: rustDir })
      assert.equal(legacyResult.status, 0, `legacy 失败：${legacyResult.stderr}`)
      assert.equal(rustResult.status, 0, `rust 失败：${rustResult.stderr}`)
      const legacy = legacyResult.payload
      const rust = rustResult.payload
      assert.ok(legacy && rust && !legacy.fatal && !rust.fatal, `fatal：${legacy?.fatal ?? rust?.fatal}`)
      assert.equal(legacy.steps.length, 145)
      assert.equal(rust.steps.length, 145)

      const expectedErrors = new Map([
        ['addToPlaylistBatch.missing', '歌单不存在'],
        ['addToPlaylistBatchAsync.invalidId', '无效歌单'],
        ['addToPlaylistBatchAsync.missing', '歌单不存在'],
        ['replacePlaylistTrack.invalidArgs', '无效的换源请求'],
        ['identity.kugouCollision', '酷狗歌曲的本地标识冲突'],
        ['identity.qishuiCollision', '汽水歌曲的本地标识冲突'],
        ['identity.kugouCollisionBatch', '酷狗歌曲的本地标识冲突'],
        ['migrateLocal.wrongType', '只有本地歌曲可以迁移路径'],
        ['migrateLocal.conflict', '目标路径对应的歌曲已存在'],
        ['playlog.queryInvalidCursor', '最近播放分页游标无效']
      ])
      for (const side of [legacy, rust]) {
        const failures = side.steps.filter((step) => !step.ok)
        assert.equal(failures.length, expectedErrors.size, `失败步骤数量不符：${JSON.stringify(failures)}`)
        for (const step of failures) {
          assert.equal(step.error, expectedErrors.get(step.name), `错误文案不符：${step.name}`)
        }
      }

      for (let index = 0; index < legacy.steps.length; index++) {
        assert.deepEqual(rust.steps[index], legacy.steps[index], `步骤 ${index} ${legacy.steps[index].name} 不一致`)
      }
      assert.deepEqual(rust.dump, legacy.dump, '全表 diff 不一致')
      assert.equal(rust.dump.user_version, 9, '曲库 schema 版本应保持 v9')
      assert.equal(sha256(templateFile), templateHash, '模板库副本被原地改动')

      // Backend evidence: legacy writes bump the JS connection; Rust writes stay off it.
      assert.equal(legacy.evidence.jsTotalChangesDelta, 1)
      assert.equal(rust.evidence.jsTotalChangesDelta, 0)
      assert.equal(legacy.evidence.dataVersionAfterCreate, 0)
      assert.equal(rust.evidence.dataVersionAfterCreate, 1)
      assert.equal(legacy.evidence.reorderCrossConnectionVisible, false)
      assert.equal(rust.evidence.reorderCrossConnectionVisible, true)
      assert.equal(legacy.evidence.reorderSecondVisible, false)
      assert.equal(rust.evidence.reorderSecondVisible, true)

      const step = (side, name) => side.steps.find((entry) => entry.name === name)
      assert.deepEqual(step(legacy, 'addToPlaylistBatch.bottom').value, { added: 4, skipped: 3 })
      assert.deepEqual(step(legacy, 'addToPlaylistBatch.top').value, { added: 4, skipped: 2 })
      assert.deepEqual(step(legacy, 'addToPlaylistBatchAsync.success').value.result, { added: 3, skipped: 1 })
      assert.deepEqual(step(legacy, 'replacePlaylistTrack.missingOriginal').value, { status: 'missing' })
      assert.deepEqual(step(legacy, 'replacePlaylistTrack.duplicate').value, { status: 'duplicate' })
      assert.deepEqual(step(legacy, 'replacePlaylistTrack.replaced').value.result, { status: 'replaced' })
      assert.equal(step(legacy, 'reorder.apply').value.wroteOnSecond, false)
      assert.equal(step(legacy, 'batch.commit').ok, true)
      assert.equal(step(legacy, 'batch.rollbackThrow').value.message, 'batch boom')
      assert.equal(step(legacy, 'batch.rollbackThrow').value.songRows, 0)
      assert.equal(step(legacy, 'batch.triggerRollback').value.message, 'injected database write failure')
      assert.equal(step(legacy, 'batch.triggerRollback').value.songRows, 0)
      assert.equal(step(legacy, 'batch.triggerRollback').value.memberRows, 0)
      assert.equal(step(legacy, 'reject.addToPlaylist').value.message, 'injected single insert')
      assert.equal(step(legacy, 'reject.addToPlaylist').value.songRows, 0)
      assert.equal(step(legacy, 'reject.addToPlaylistBatch').value.message, 'injected single insert')
      assert.equal(step(legacy, 'reject.addToPlaylistBatch').value.afterSongRows, 0)
      assert.equal(step(legacy, 'reject.updateSongInfosRollback').value.message, 'injected song upsert failure')
      assert.equal(step(legacy, 'reject.updateSongInfosRollback').value.firstRows, 0)
      assert.equal(step(legacy, 'playlog.triggerReject').value.message, 'injected play event failure')
      assert.equal(step(legacy, 'playlog.triggerReject').value.songRows, 0)
      assert.ok(rust.dump.songs.length > 30, '样本歌曲数量不足')
      assert.ok(rust.dump.play_events.length > 0, '最终播放事件不应为空')
    })

    const probeCases = [
      {
        name: '默认 Rust 写入真实生效（JS 连接零改动）',
        native: 'real',
        env: {},
        expect: { createOk: true, playOk: true, delta: 0, probeRow: true, events: 1, songs: 1, liveReadNull: false }
      },
      {
        name: '严格模式 + 真实原生导出可写',
        native: 'real',
        env: { KUNYIN_LIBRARY_STRICT_NATIVE: '1' },
        expect: { createOk: true, playOk: true, delta: 0, probeRow: true, events: 1, songs: 1, liveReadNull: false }
      },
      {
        name: 'KUNYIN_LEGACY_SQLITE=1 回退 better-sqlite3',
        native: 'real',
        env: { KUNYIN_LEGACY_SQLITE: '1' },
        expect: { createOk: true, playOk: true, delta: 1, probeRow: true, events: 1, songs: 1, liveReadNull: true }
      },
      {
        name: '旧版原生模块缺导出时优雅回退',
        native: 'old',
        env: {},
        expect: { createOk: true, playOk: true, delta: 1, probeRow: true, events: 1, songs: 1 }
      },
      {
        name: '严格模式 + 旧版原生模块：拒绝写入且零改动',
        native: 'old',
        env: { KUNYIN_LIBRARY_STRICT_NATIVE: '1' },
        createError: 'Rust 曲库写入不可用：原生模块缺少 executeLiveLibraryWrite 导出（createPlaylist）',
        playError: 'Rust 播放记录写入不可用：原生模块缺少 executeLiveLibraryWrite 导出',
        expect: { createOk: false, playOk: false, delta: 0, probeRow: false, events: 0, songs: 0 }
      },
      {
        name: '严格模式 + 无原生模块：拒绝写入且零改动',
        native: 'none',
        env: { KUNYIN_LIBRARY_STRICT_NATIVE: 'true' },
        createError: 'Rust 曲库写入不可用：原生模块缺少 executeLiveLibraryWrite 导出（createPlaylist）',
        playError: 'Rust 播放记录写入不可用：原生模块缺少 executeLiveLibraryWrite 导出',
        expect: { createOk: false, playOk: false, delta: 0, probeRow: false, events: 0, songs: 0 }
      },
      {
        name: '回退开关与严格开关互斥',
        native: 'real',
        env: { KUNYIN_LEGACY_SQLITE: '1', KUNYIN_LIBRARY_STRICT_NATIVE: '1' },
        createError: 'KUNYIN_LEGACY_SQLITE 与 KUNYIN_LIBRARY_STRICT_NATIVE 不能同时启用',
        playError: 'KUNYIN_LEGACY_SQLITE 与 KUNYIN_LIBRARY_STRICT_NATIVE 不能同时启用',
        expect: { createOk: false, playOk: false, delta: 0, probeRow: false, events: 0, songs: 0, liveReadNull: true }
      }
    ]
    for (const testCase of probeCases) {
      await check(testCase.name, () => {
        const run = runScenario('probe', {
          env: {
            KUNYIN_LW_BRIDGE_STUB: '1',
            KUNYIN_LW_PROBE_NATIVE: testCase.native,
            ...testCase.env
          }
        })
        assert.equal(run.status, 0, `probe 失败：${run.stderr}`)
        const result = run.payload
        assert.ok(result && !result.fatal, `probe fatal：${result?.fatal}`)
        assert.equal(result.create.ok, testCase.expect.createOk)
        assert.equal(result.play.ok, testCase.expect.playOk)
        assert.equal(result.jsTotalChangesDelta, testCase.expect.delta)
        assert.equal(result.names.includes('Strict probe'), testCase.expect.probeRow)
        assert.equal(result.events, testCase.expect.events)
        assert.equal(result.songs, testCase.expect.songs)
        if (testCase.createError) assert.equal(result.create.error, testCase.createError)
        if (testCase.playError) assert.equal(result.play.error, testCase.playError)
        if (testCase.expect.liveReadNull !== undefined) {
          assert.equal(result.liveReadNull, testCase.expect.liveReadNull)
        }
      })
    }

    await check('bridge-runtime 缺少原生模块时新导出返回空值而非抛错', () => {
      const empty = mkdtempSync(join(root, 'runtime-empty-'))
      const run = runNodeScript(
        `const rt = await import(process.env.KUNYIN_LW_RUNTIME)
         const out = {
           write: rt.nativeExecuteLiveLibraryWrite('x.db', null, 'createPlaylistDirect', '{}'),
           begin: rt.nativeBeginLiveLibraryWrite('x.db'),
           commit: rt.nativeCommitLiveLibraryWrite(1),
           rollback: rt.nativeRollbackLiveLibraryWrite(1),
           close: rt.nativeCloseLiveLibraryConnections(),
           snapshot: await rt.nativeSnapshotLiveLibraryIndex('a.db', 'b.db')
         }
         console.log(JSON.stringify(out))`,
        { KUNYIN_LW_RUNTIME: pathToFileURL(runtimeFile).href },
        empty
      )
      assert.equal(run.status, 0, `runtime fallback child 失败：${run.stderr}`)
      assert.deepEqual(run.json, { write: null, begin: null, commit: false, rollback: false, close: false, snapshot: null })
    })

    await check('bridge-runtime 会话/快照包装走真实原生模块', () => {
      const profile = join(root, 'runtime-real')
      cpSync(templateDir, profile, { recursive: true })
      const dbPath = join(profile, 'data', 'kunyin_music.db')
      const snapshotSource = join(root, 'runtime-snapshot-source.db')
      const snapshotDestDir = join(root, 'runtime-snapshot-dest')
      mkdirSync(snapshotDestDir, { recursive: true })
      const snapshotDest = join(snapshotDestDir, 'search.db')
      cpSync(join(templateDir, 'data', 'kunyin_music.db'), snapshotSource)
      const run = runNodeScript(
        `const rt = await import(process.env.KUNYIN_LW_RUNTIME)
         const path = process.env.KUNYIN_LW_DB
         const session = rt.nativeBeginLiveLibraryWrite(path)
         const raw = rt.nativeExecuteLiveLibraryWrite(
           path, session, 'createPlaylistDirect', JSON.stringify({ name: 'Runtime probe', createdAt: 5 })
         )
         const commit = rt.nativeCommitLiveLibraryWrite(session)
         let commitAgain = null
         try {
           commitAgain = rt.nativeCommitLiveLibraryWrite(session)
         } catch (error) {
           commitAgain = 'error:' + error.message
         }
         let rollbackAfterCommit = null
         try {
           rollbackAfterCommit = rt.nativeRollbackLiveLibraryWrite(session)
         } catch (error) {
           rollbackAfterCommit = 'error:' + error.message
         }
         const second = rt.nativeBeginLiveLibraryWrite(path)
         const rawSecond = rt.nativeExecuteLiveLibraryWrite(
           path, second, 'createPlaylistDirect', JSON.stringify({ name: 'Rolled back', createdAt: 6 })
         )
         const rollbackSecond = rt.nativeRollbackLiveLibraryWrite(second)
         const snapshot = await rt.nativeSnapshotLiveLibraryIndex(
           process.env.KUNYIN_LW_SOURCE, process.env.KUNYIN_LW_DEST
         )
         const { DatabaseSync } = await import('node:sqlite')
         const verify = new DatabaseSync(path, { readOnly: true })
         const verifyCounts = {
           probeRows: verify.prepare("SELECT COUNT(*) AS c FROM playlists WHERE name = 'Runtime probe'").get().c,
           rolledBackRows: verify.prepare("SELECT COUNT(*) AS c FROM playlists WHERE name = 'Rolled back'").get().c
         }
         verify.close()
         const closed = rt.nativeCloseLiveLibraryConnections()
         const { rmSync } = await import('node:fs')
         rmSync(process.env.KUNYIN_LW_DB_DIR, { recursive: true, force: true })
         console.log(JSON.stringify({
           session, raw, commit, commitAgain, rollbackAfterCommit, second, rawSecond, rollbackSecond, snapshot, verifyCounts,
           closed, dirRemoved: !(await import('node:fs')).existsSync(process.env.KUNYIN_LW_DB_DIR)
         }))`,
        {
          KUNYIN_LW_RUNTIME: pathToFileURL(runtimeFile).href,
          KUNYIN_LW_DB: dbPath,
          KUNYIN_LW_DB_DIR: join(profile, 'data'),
          KUNYIN_LW_SOURCE: snapshotSource,
          KUNYIN_LW_DEST: snapshotDest
        },
        repoRoot
      )
      assert.equal(run.status, 0, `runtime real child 失败：${run.stderr}`)
      const output = run.json
      assert.equal(typeof output.session, 'number')
      const envelope = JSON.parse(output.raw)
      assert.equal(envelope.ok, true)
      assert.equal(typeof envelope.value.id, 'number')
      assert.equal(output.commit, true)
      assert.match(output.commitAgain, /live write session 1 is not active/)
      assert.match(output.rollbackAfterCommit, /live write session 1 is not active/)
      assert.equal(typeof output.second, 'number')
      assert.equal(JSON.parse(output.rawSecond).ok, true)
      assert.equal(output.rollbackSecond, true)
      assert.deepEqual(output.snapshot, [7, 7, 7])
      assert.equal(output.verifyCounts.probeRows, 1)
      assert.equal(output.verifyCounts.rolledBackRows, 0, '回滚会话不应落盘')
      assert.equal(output.closed, true)
      assert.equal(output.dirRemoved, true, 'closeLiveLibraryConnections 后 Windows 应能立即删除库文件')
    })

    await check('C4 库索引快照：原生 backup+FTS 在副本内完成，源库保持 v9', async () => {
      const directory = mkdtempSync(join(root, 'c4-index-'))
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
      const addon = require(addonPath)
      const state = {
        snapshotCalls: 0,
        snapshotArgs: [],
        backupCalls: 0,
        prepareCalls: 0,
        db: {
          name: canonicalPath,
          async backup() {
            state.backupCalls += 1
            throw new Error('JS backup must not run when snapshotLiveLibraryIndex exists')
          }
        },
        native: {
          prepareLibraryIndex: async () => {
            state.prepareCalls += 1
            return [0, 0, 0]
          },
          readLibraryPage: (...args) => addon.readLibraryPage(...args),
          snapshotLiveLibraryIndex: async (sourcePath, destPath) => {
            state.snapshotCalls += 1
            state.snapshotArgs.push([sourcePath, destPath])
            assert.equal(existsSync(destPath), false, '快照目标不应预先存在')
            return addon.snapshotLiveLibraryIndex(sourcePath, destPath)
          }
        }
      }
      globalThis.__c4State = state
      const indexUrl = pathToFileURL(join(repoRoot, 'src', 'main', 'store', 'library-index.ts'))
      const stubs = {
        './db': 'export const getDb = () => globalThis.__c4State.db',
        '../native/bridge':
          'export const getNativeLibraryIndex = () => globalThis.__c4State.native'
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
      const previousLegacy = process.env.KUNYIN_LEGACY_SQLITE
      delete process.env.KUNYIN_LEGACY_SQLITE
      try {
        const index = await import(indexUrl.href)
        const options = { query: '南 50%_', offset: 0, limit: 1, locate: { id: 10, type: 'wy' } }
        index.scheduleLibraryIndex(1)
        let page = null
        for (let attempt = 0; !page && attempt < 200; attempt++) {
          await delay(25)
          if (state.snapshotCalls > 0) page = await index.readIndexedLibraryPage(1, 5, options)
        }
        assert.equal(state.snapshotCalls, 1)
        assert.equal(state.backupCalls, 0)
        assert.equal(state.prepareCalls, 0)
        assert.equal(state.snapshotArgs[0][0], canonicalPath)
        assert.ok(state.snapshotArgs[0][1].endsWith('search.db'))
        assert.deepEqual(page, {
          songs: ['{"id":10,"type":"qq","title":"江南 50%_"}'],
          total: 2,
          position: 1
        })
        assert.equal(raw.prepare('PRAGMA user_version').get().user_version, 9)
        assert.equal(
          raw.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name='song_search_fields'").get().n,
          0,
          '源库不应出现 FTS 表'
        )
        process.env.KUNYIN_LEGACY_SQLITE = '1'
        index.scheduleLibraryIndex(2)
        assert.equal(await index.readIndexedLibraryPage(2, 5, options), null)
        await delay(450)
        assert.equal(state.snapshotCalls, 1, '回退开关下不得触发原生快照')
      } finally {
        hooks.deregister()
        if (previousLegacy === undefined) delete process.env.KUNYIN_LEGACY_SQLITE
        else process.env.KUNYIN_LEGACY_SQLITE = previousLegacy
        raw.close()
        delete globalThis.__c4State
      }
    })

    await check('NC-183 负向对照：禁用原生写入调度 → 探针/对账失败；仓库源文件哈希不变且恢复后转绿', () => {
      const liveFile = join(repoRoot, 'src', 'main', 'store', 'library-live.ts')
      const originalHash = sha256(liveFile)
      const fixtureRoot = join(root, 'nc183-fixture')
      cpSync(join(repoRoot, 'src'), join(fixtureRoot, 'src'), { recursive: true })
      const mutatedFile = join(fixtureRoot, 'src', 'main', 'store', 'library-live.ts')
      const original = readFileSync(mutatedFile, 'utf8')
      const needle =
        '  if (legacySqliteForced()) return { done: false }\n  const execute = getNativeLiveLibrary()?.executeLiveLibraryWrite'
      const replacement =
        '  if (legacySqliteForced() || true) return { done: false }\n  const execute = getNativeLiveLibrary()?.executeLiveLibraryWrite'
      assert.ok(original.includes(needle), 'NC-183 注入锚点缺失')
      const mutated = original.replace(needle, replacement)
      assert.notEqual(mutated, original)
      writeFileSync(mutatedFile, mutated, 'utf8')
      const fixtureEnv = { KUNYIN_LW_BRIDGE_STUB: '1', KUNYIN_LW_PROBE_NATIVE: 'real', LIBRARY_WRITE_FIXTURE_ROOT: fixtureRoot }

      const broken = runScenario('probe', { env: fixtureEnv })
      assert.equal(broken.status, 0, `NC 变异探针异常：${broken.stderr}`)
      assert.ok(broken.payload && !broken.payload.fatal, `NC 变异探针 fatal：${broken.payload?.fatal}`)
      // The guard assertion "Rust write keeps the JS connection untouched" must go red.
      assert.equal(broken.payload.jsTotalChangesDelta, 1, 'NC-183 失效：禁用原生调度后 JS 连接仍显示零改动')
      assert.equal(broken.payload.create.ok, true)
      // And the real reconciliation must go red as well (Rust child equals legacy child).
      const brokenTemplate = join(root, 'nc183-template')
      let brokenLegacy = null
      let brokenRust = null
      if (existsSync(templateDir)) {
        cpSync(templateDir, brokenTemplate, { recursive: true })
        cpSync(templateDir, join(root, 'nc183-rust'), { recursive: true })
        brokenLegacy = runScenario('reconcile', { userData: brokenTemplate, env: { KUNYIN_LEGACY_SQLITE: '1', LIBRARY_WRITE_FIXTURE_ROOT: fixtureRoot } })
        brokenRust = runScenario('reconcile', { userData: join(root, 'nc183-rust'), env: { LIBRARY_WRITE_FIXTURE_ROOT: fixtureRoot } })
        assert.equal(brokenRust.status, 0, `NC 变异对账子进程异常：${brokenRust.stderr}`)
        assert.ok(brokenRust.payload && !brokenRust.payload.fatal, `NC 变异对账 fatal：${brokenRust.payload?.fatal}`)
        // The mutation routes single writes back to the JS connection, so the Rust evidence flips to 1.
        assert.equal(brokenRust.payload.evidence.jsTotalChangesDelta, 1, 'NC-183 对账证据应显示走了 JS 路径')
        assert.equal(rustResult.payload.evidence.jsTotalChangesDelta, 0, '健康 Rust 对账应保持 JS 零改动')
        const mismatchedSteps = brokenRust.payload.steps.filter(
          (entry, index) => JSON.stringify(entry) !== JSON.stringify(legacyResult.payload.steps[index])
        )
        assert.ok(mismatchedSteps.length > 0 || JSON.stringify(brokenRust.payload.dump) !== JSON.stringify(legacyResult.payload.dump), 'NC-183 失效：变异后与遗留实现的逐项对账/全表 diff 仍全绿')
        assert.equal(sha256(liveFile), originalHash, '负向对照不得改动仓库源文件')
      }

      rmSync(fixtureRoot, { recursive: true, force: true })
      assert.equal(sha256(liveFile), originalHash, '清理后仓库源文件哈希应保持不变')
      const restored = runScenario('probe', { env: { KUNYIN_LW_BRIDGE_STUB: '1', KUNYIN_LW_PROBE_NATIVE: 'real' } })
      assert.equal(restored.status, 0, `NC 恢复探针异常：${restored.stderr}`)
      assert.equal(restored.payload?.jsTotalChangesDelta, 0, '移除变异并恢复后探针应重新转绿')
      assert.equal(sha256(liveFile), originalHash, '恢复后仓库源文件哈希应保持不变')
    })

    await check('closeLiveLibraryConnections 释放池化 Rust 写连接（Windows 可删除库目录）', () => {
      const profile = join(root, 'close-probe')
      cpSync(templateDir, profile, { recursive: true })
      const real = runScenario('close', { userData: profile, env: { KUNYIN_LW_CLOSE_CALL: 'real' } })
      assert.equal(real.status, 0, `close 探针失败：${real.stderr}`)
      assert.ok(real.payload && !real.payload.fatal, `close 探针 fatal：${real.payload?.fatal}`)
      assert.equal(real.payload.envelopeOk, true)
      assert.equal(real.payload.removedBeforeClose, false, '池化写连接持有期间不应能删除库目录')
      assert.equal(real.payload.closed, true)
      assert.equal(real.payload.removedAfterClose, true, 'closeLiveLibraryConnections 后应可立即删除库目录')

      const control = join(root, 'close-control')
      cpSync(templateDir, control, { recursive: true })
      const noClose = runScenario('close', { userData: control, env: { KUNYIN_LW_CLOSE_CALL: 'none' } })
      assert.equal(noClose.status, 0, `close 对照失败：${noClose.stderr}`)
      assert.equal(noClose.payload?.closed, false)
      assert.equal(noClose.payload?.removedAfterClose, false, '不调用关闭钩子时库目录仍应被占用')
    })
  }
} finally {
  rmSync(root, { recursive: true, force: true })
}

console.log(`\n通过 ${passed} 项，失败 ${failures.length} 项`)
if (failures.length) {
  for (const failure of failures) console.error(`- ${failure.name}: ${failure.error?.stack ?? failure.error}`)
  process.exitCode = 1
}
