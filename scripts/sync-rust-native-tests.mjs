// MR-04 guard tests: aurora-core::sync codec/crypto/list-plan/RPC via the real .node,
// parity against the retained TS reference, switches (legacy/strict/mutex), missing-export
// fallback, production listBridge reconciliation and automated NC-184 negative control.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire, registerHooks, stripTypeScriptTypes } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { gzipSync } from 'node:zlib'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(here, '..')
const require = createRequire(import.meta.url)
const addonPath = process.env.KUNYIN_NATIVE_TEST_ADDON || join(repoRoot, 'crates', 'aurora-native', 'aurora-native.win32-x64-msvc.node')
const childScript = join(repoRoot, 'scripts', 'sync-bridge-scenario-child.mjs')
const runtimeFile = join(repoRoot, 'src', 'main', 'native', 'bridge-runtime.js')
const tsBridgeFile = join(repoRoot, 'src', 'main', 'native', 'bridge.ts')

const baseEnv = { ...process.env }
for (const key of ['KUNYIN_LEGACY_SYNC_JS', 'KUNYIN_SYNC_STRICT_NATIVE']) delete baseEnv[key]

const sha256File = (file) => createHash('sha256').update(readFileSync(file)).digest('hex')
const root = mkdtempSync(join(tmpdir(), 'kunyin-sync-native-test-'))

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
    console.log(`  ${error instanceof Error ? error.stack ?? error.message : String(error)}`)
  }
}

function runChild(script, code, env, cwd = repoRoot) {
  const run = spawnSync(process.execPath, script ? [script] : ['--experimental-strip-types', '--input-type=module', '-e', code], {
    cwd,
    env: { ...baseEnv, ...env },
    encoding: 'utf8',
    timeout: 120000
  })
  let json = null
  try {
    json = JSON.parse(run.stdout.trim().split(/\r?\n/).at(-1))
  } catch {
    // caller inspects stdout/stderr
  }
  return { status: run.status, stdout: run.stdout, stderr: run.stderr, json }
}

function runScenario(label, mode, extraEnv = {}) {
  const dir = mkdtempSync(join(root, `run-${label}-`))
  const out = join(dir, 'result.json')
  const dbFile = join(dir, 'lib.db')
  const run = spawnSync(process.execPath, ['--experimental-strip-types', childScript], {
    cwd: repoRoot,
    env: {
      ...baseEnv,
      ...extraEnv,
      SYNC_MR04_DB_FILE: dbFile,
      SYNC_MR04_OUT: out,
      SYNC_MR04_MODE: mode
    },
    encoding: 'utf8',
    timeout: 120000
  })
  if (run.status !== 0 || !existsSync(out)) {
    throw new Error(`scenario(${mode}) 失败 rc=${run.status}\n${run.stderr}\n${run.stdout}`)
  }
  return JSON.parse(readFileSync(out, 'utf8'))
}

const requiredExports = [
  'syncSongFromJson', 'syncSongToJson', 'syncDeriveAesKey', 'syncAesEncrypt', 'syncAesDecrypt',
  'syncMd5OfListData', 'syncCompressMsg', 'syncDecompressMsg', 'syncDecompressGzipBytes', 'syncIsGzipBytes',
  'syncBuildListData', 'syncPlanListData', 'syncPlanSyncAction',
  'syncRpcBuildRequest', 'syncRpcClassifyIncoming', 'syncRpcEncodeReplyOk', 'syncRpcEncodeReplyError'
]

try {
  await check('原生模块导出 17 个 MR-04 同步导出（codec/crypto/list-plan/RPC）', () => {
    assert.ok(existsSync(addonPath), `缺少原生模块：${addonPath}`)
    const addon = require(addonPath)
    for (const name of requiredExports) {
      assert.equal(typeof addon[name], 'function', `缺少导出 ${name}`)
    }
  })

  await check('codec 真实 .node 与 TS 参考实现对拍（固定边界样本 + 300 组随机四源样本，JSON 逐字节一致）', async () => {
    const child = runChild(null, `
      import { createRequire } from 'node:module'
      const require = createRequire(import.meta.url)
      const addon = require(process.env.ADDON)
      const { registerHooks, stripTypeScriptTypes } = await import('node:module')
      const { readFileSync } = await import('node:fs')
      const { fileURLToPath } = await import('node:url')
      registerHooks({
        resolve(specifier, context, next) {
          if (specifier === '@common') return { url: 'data:text/javascript,export default {}', shortCircuit: true, format: 'module' }
          try { return next(specifier, context) } catch {
            if (specifier.startsWith('.')) for (const s of ['.ts', '.js']) { try { return next(specifier + s, context) } catch {} }
            throw new Error('resolve failed: ' + specifier)
          }
        },
        load(url, context, next) {
          if (url.endsWith('.ts')) return { format: 'module', shortCircuit: true, source: stripTypeScriptTypes(readFileSync(fileURLToPath(url), 'utf8'), { mode: 'transform' }) }
          return next(url, context)
        }
      })
      const legacy = await import(process.env.LEGACY_URL)
      let seed = 0x12345678
      const rnd = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 4294967296 }
      const pick = (arr) => arr[Math.floor(rnd() * arr.length)]
      const fixed = [
        { source: 'wy', name: '歌', singer: '人', interval: '03:20', meta: { songId: '' } },
        { source: 'wy', name: '歌', interval: '0:00', meta: { songId: ' 456 ', albumId: 0 } },
        { source: 'wy', name: '歌', meta: { songId: 1e21, albumId: 12.8 } },
        { source: 'kg', name: 'k', interval: '01:02:03', meta: { songId: '0', hash: 'AB', _qualitys: { '320k': { size: '9.5MB', hash: 'H1' }, flac24bit: { size: '' }, bad: 1 } } },
        { source: 'kg', name: 'k', meta: { songId: 7, hash: '   ', _qualitys: { '128k': { hash: 'Q128' } } } },
        { source: 'kg', name: 'k', meta: { songId: 7 } },
        { source: 'tx', name: 't', meta: { id: '9007199254740993', songId: 'mid', strMediaMid: 'mm', _qualitys: { flac24bit: { size: '88.12 MB' }, hires: { size: '90 MB' }, master: {} } } },
        { source: 'kw', name: null, meta: {} },
        { source: 'kw', name: 'kw', meta: { songId: -0, _qualitys: { atmos_plus: { size: '1.25 GB' }, unknown: { size: '3 KB' } } } }
      ]
      let mismatches = 0
      const report = []
      for (const raw of fixed) {
        const a = JSON.stringify(legacy.songFromJson(raw))
        const b = addon.syncSongFromJson(JSON.stringify(raw))
        if (a !== b) { mismatches++; report.push({ kind: 'fixed-from', a, b }) }
        if (b !== 'null') {
          const ea = JSON.stringify(legacy.songToJson(JSON.parse(b)))
          const eb = addon.syncSongToJson(b)
          if (ea !== eb) { mismatches++; report.push({ kind: 'fixed-to', ea, eb }) }
        }
      }
      const keys = ['128k', '320k', 'flac', 'flac24bit', 'hires', 'master', 'atmos', 'atmos_plus', 'other']
      for (let i = 0; i < 300; i++) {
        const src = pick(['tx', 'kg', 'wy', 'kw', 'local'])
        const _q = {}
        for (const k of keys) {
          if (rnd() < 0.35) {
            _q[k] = rnd() < 0.15 ? null : { size: pick(['3.00 MB', '0.75 KB', '10GB', '', '1.125 MB', 'abc', '5']), hash: pick(['h' + i, '', '   ']) }
          }
        }
        const meta = {
          songId: pick([i, 0, -5, String(i * 10), '', ' 12 ', '1e3', '12.7', false, null, 9007199254740993]),
          id: pick([i, '123', '', 1.5, -7, 0]),
          songIdAlt: i,
          hash: pick(['H' + (i % 7), '', '  ', undefined]),
          albumName: rnd() < 0.8 ? '专辑' + i : undefined,
          picUrl: rnd() < 0.8 ? 'https://p.test/' + i : null,
          albumId: pick([undefined, 0, 12, 12.6, ' alb ', '', '0']),
          _qualitys: rnd() < 0.9 ? _q : undefined
        }
        const raw = { source: src, name: pick(['t' + i, '长标题'.repeat(3), 123, null]), singer: pick(['s', undefined, '']), interval: pick(['03:04', '1:02:03', '0', 'x:y', '5', '01:60', '']), meta: rnd() < 0.95 ? meta : null }
        const aFrom = JSON.stringify(legacy.songFromJson(raw))
        const bFrom = addon.syncSongFromJson(JSON.stringify(raw))
        if (aFrom !== bFrom) { mismatches++; report.push({ i, kind: 'rand-from', aFrom, bFrom }) }
        const sample = JSON.parse(bFrom)
        if (sample) {
          // Also feed rich internal qualities through songToJson
          sample.qualities = sample.qualities || {}
          sample.qualities['128k'] = { id: '128k', name: 'n', filesize: (i % 4) * 1048576 + 131072, displaySize: i % 3 === 0 ? ' 自定义 ' : '' }
          if (sample.type === 'local') sample.type = 'wy'
          const local = legacy.songToJson(sample)
          const ea = JSON.stringify(local)
          const eb = addon.syncSongToJson(JSON.stringify(sample))
          if (ea !== eb) { mismatches++; report.push({ i, kind: 'rand-to', ea, eb }) }
        }
      }
      // local/joox/am/qs must encode to {}
      for (const t of ['local', 'joox', 'am', 'qs']) {
        if (addon.syncSongToJson(JSON.stringify({ type: t, id: 1, title: 'x' })) !== '{}') mismatches++
      }
      console.log(JSON.stringify({ mismatches, report: report.slice(0, 5) }))
    `, {
      ADDON: addonPath,
      LEGACY_URL: pathToFileURL(join(repoRoot, 'src/main/modules/sync/codec-legacy.ts')).href
    })
    assert.equal(child.status, 0, `对拍子进程失败：${child.stderr}\n${child.stdout}`)
    assert.equal(child.json.mismatches, 0, `编解码对拍不一致：${JSON.stringify(child.json.report, null, 2)}`)
  })

  await check('crypto 真实 .node 与 Node 内建实现对拍（key/AES/MD5/gzip 往返 + 32MiB 上限）', () => {
    const addon = require(addonPath)
    for (const pw of ['123456', 'cdk-测试', '', 'x'.repeat(500)]) {
      const md5hex = require('node:crypto').createHash('md5').update(pw, 'utf-8').digest('hex')
      const expectedKey = Buffer.from(md5hex.slice(0, 16), 'ascii').toString('base64')
      assert.equal(addon.syncDeriveAesKey(pw), expectedKey)
      for (const plain of ['', 'hello', '你好'.repeat(100)]) {
        const enc = addon.syncAesEncrypt(plain, expectedKey)
        assert.equal(addon.syncAesDecrypt(enc, expectedKey), plain)
      }
    }
    assert.throws(() => addon.syncAesEncrypt('x', Buffer.from('abc').toString('base64')), /Invalid key length/)
    assert.throws(() => addon.syncAesDecrypt('AAAA', expectedBadKey()), /bad decrypt|final block length/)
    const huge = 'A'.repeat(34 * 1024 * 1024)
    const compressed = addon.syncCompressMsg(huge)
    assert.throws(() => addon.syncDecompressMsg(compressed), /larger than 33554432/)
    const normal = 'x'.repeat(5000)
    assert.equal(addon.syncDecompressMsg(addon.syncCompressMsg(normal)), normal)
    assert.equal(addon.syncCompressMsg('short'), 'short')
    const gzBuf = gzipSync(Buffer.from(normal, 'utf-8'))
    assert.equal(addon.syncIsGzipBytes(gzBuf), true)
    assert.equal(addon.syncDecompressGzipBytes(gzBuf), normal)
    assert.equal(addon.syncMd5OfListData('{"a":1}'), 'bb6cb5c68df4652941caf652a366f2d8')

    function expectedBadKey() {
      return addon.syncDeriveAesKey('k')
    }
  })

  await check('RPC 帧编解码对拍（请求帧 / 回复帧 / 进入帧分类）', () => {
    const addon = require(addonPath)
    const built = JSON.parse(addon.syncRpcBuildRequest('list.sync', 42, '[{"a":1},null]'))
    assert.equal(built.name, 'list.sync__42')
    assert.deepEqual(JSON.parse(built.frame), { name: 'list.sync__42', path: ['list', 'sync'], data: [{ a: 1 }, null] })
    assert.equal(addon.syncRpcEncodeReplyOk('n', 'null'), '{"name":"n","error":null,"data":null}')
    assert.equal(addon.syncRpcEncodeReplyError('n', 'boom'), '{"name":"n","error":"boom"}')
    assert.equal(JSON.parse(addon.syncRpcClassifyIncoming('bad json')).kind, 'ignore')
    const req = JSON.parse(addon.syncRpcClassifyIncoming('{"name":"a","path":["x","y"],"data":5}'))
    assert.deepEqual(req, { kind: 'request', name: 'a', method: 'x.y', args: [5] })
    const res = JSON.parse(addon.syncRpcClassifyIncoming('{"name":"a","error":"rpc","data":7}'))
    assert.deepEqual(res, { kind: 'response', name: 'a', error: 'rpc', data: 7 })
  })

  await check('真实桥 bridge.ts 与 bridge-runtime.js 都能取到新导出', () => {
    requireRuntimeSync()
    function requireRuntimeSync() {
      // bridge-runtime.js is ESM; load it via a tiny child to avoid module cache interference.
      const out = runChild(null, `const rt = await import(process.env.RT); const bt = await import(process.env.BT); console.log(JSON.stringify({ rt: typeof rt.nativeSyncSongFromJson, bt: typeof bt.nativeSyncSongToJson, rtOut: rt.nativeSyncSongToJson(JSON.stringify({ type: 'wy', id: 5, title: 't', duration: 1000 })) }))`, {
        RT: pathToFileURL(runtimeFile).href,
        BT: pathToFileURL(tsBridgeFile).href
      })
      assert.equal(out.status, 0, out.stderr)
      assert.equal(out.json.rt, 'function')
      assert.equal(out.json.bt, 'function')
      assert.ok(out.json.rtOut.includes('"wy_5"'))
      return out.json
    }
  })

  await check('生产 listBridge 全链路对账：legacy JS vs Rust 计划（全步骤 trace + warnings + 全表 dump 零差异 + 原生确实被调用）', () => {
    // Build template DB using legacy mode first, then clone it for both runs.
    const legacyA = runScenario('leg-a', 'legacy')
    const legacyB = runScenario('r', 'legacy')
    const rustRun = runScenario('r', 'rust', { SYNC_MR04_INSTRUMENT: '1' })
    assert.deepEqual(rustRun.trace, legacyA.trace, '步骤级 trace 不一致')
    assert.deepEqual(rustRun.warnings, legacyA.warnings, '告警日志不一致')
    assert.deepEqual(rustRun.dump, legacyA.dump, '全表 dump 不一致')
    assert.deepEqual(rustRun.trace, legacyB.trace, 'legacy 两次运行确定性检查失败')
    assert.ok(rustRun.warnings.some((w) => w.includes('injected sync reorder failure')), '失败注入未生效（warnings 缺失）')
    assert.ok(rustRun.dispatchCounts.includes('nativeSyncPlanListData'), 'Rust 列表计划未被调用')
    assert.ok(rustRun.dispatchCounts.includes('nativeSyncPlanSyncAction'), 'Rust 动作计划未被调用')
    assert.ok(rustRun.dispatchCounts.includes('nativeSyncBuildListData'), 'Rust buildListData 未被调用')
  })

  await check('开关矩阵：legacy 回退 / 严格模式缺导出拒用 / 互斥报错（子进程验证）', () => {
    const probeCode = `
      import { createRequire } from 'node:module'
      const require = createRequire(import.meta.url)
      const real = require(process.env.ADDON)
      const addon = process.env.FAKE_OLD === '1' ? new Proxy({}, { get: (_, k) => (k === 'syncSongToJson' ? real[k] : undefined) }) : real
      process.env.KUNYIN_NATIVE_TEST_ADDON = addon
      const { registerHooks, stripTypeScriptTypes } = await import('node:module')
      const { readFileSync } = await import('node:fs')
      const { fileURLToPath } = await import('node:url')
      const rtPath = process.env.RT_PATH
      const { mkdirSync, writeFileSync } = await import('node:fs')
      // Stub bridge-runtime.js via hook returning custom module
      const customRt = 'data:text/javascript,' + encodeURIComponent(
        Object.keys(real).filter(k => k.startsWith('sync')).map(k => 'export function native' + k[0].toUpperCase() + k.slice(1) + '(...a){ const f = globalThis.__fakeAddon && globalThis.__fakeAddon["' + k + '"]; return f ? f(...a) : null }').join('\\n')
      )
      registerHooks({
        resolve(specifier, context, next) {
          if (specifier === '@common') return { url: 'data:text/javascript,export default {}', shortCircuit: true, format: 'module' }
          if (specifier.endsWith('bridge-runtime.js')) return { url: customRt, shortCircuit: true }
          try { return next(specifier, context) } catch {
            if (specifier.startsWith('.')) for (const s of ['.ts', '.js']) { try { return next(specifier + s, context) } catch {} }
            throw new Error('resolve failed: ' + specifier)
          }
        },
        load(url, context, next) {
          if (url.startsWith('data:')) return { format: 'module', shortCircuit: true, source: decodeURIComponent(url.slice('data:text/javascript,'.length)) }
          if (url.endsWith('.ts')) return { format: 'module', shortCircuit: true, source: stripTypeScriptTypes(readFileSync(fileURLToPath(url), 'utf8'), { mode: 'transform' }) }
          return next(url, context)
        }
      })
      globalThis.__fakeAddon = process.env.FAKE_OLD === '1' ? new Proxy({}, { get: (_, k) => real[k] }) : real
      if (process.env.FAKE_MISSING === '1') globalThis.__fakeAddon = {}
      const codec = await import(process.env.CODEC_URL + '?v=' + Math.random())
      const crypto = await import(process.env.CRYPTO_URL + '?v=' + Math.random())
      const out = {}
      try { out.wy = codec.songFromJson({ source: 'wy', name: 'n', meta: { songId: 5 } }) } catch (e) { out.wyErr = e.message }
      try { out.aes = crypto.deriveAESKey('123456') } catch (e) { out.aesErr = e.message }
      console.log(JSON.stringify(out))
    `
    const base = {
      ADDON: addonPath,
      RT_PATH: runtimeFile,
      CODEC_URL: pathToFileURL(join(repoRoot, 'src/main/modules/sync/codec.ts')).href,
      CRYPTO_URL: pathToFileURL(join(repoRoot, 'src/main/modules/sync/crypto.ts')).href
    }
    const normal = runChild(null, probeCode, base)
    assert.equal(normal.status, 0, normal.stderr)
    assert.equal(normal.json.wy.id, 5)
    assert.equal(normal.json.aes, 'ZTEwYWRjMzk0OWJhNTlhYg==')

    const legacy = runChild(null, probeCode, { ...base, KUNYIN_LEGACY_SYNC_JS: '1' })
    assert.equal(legacy.json.wy.id, 5)
    assert.equal(legacy.json.aes, 'ZTEwYWRjMzk0OWJhNTlhYg==')

    const missingFallback = runChild(null, probeCode, { ...base, FAKE_MISSING: '1' })
    assert.equal(missingFallback.json.wy.id, 5, '缺导出时应回退 TS')
    assert.equal(missingFallback.json.aes, 'ZTEwYWRjMzk0OWJhNTlhYg==')

    const strictMissing = runChild(null, probeCode, { ...base, FAKE_MISSING: '1', KUNYIN_SYNC_STRICT_NATIVE: '1' })
    assert.match(strictMissing.json.wyErr ?? '', /Rust 同步模块不可用/)
    assert.match(strictMissing.json.aesErr ?? '', /Rust 同步模块不可用/)

    const mutex = runChild(null, probeCode, { ...base, KUNYIN_SYNC_STRICT_NATIVE: '1', KUNYIN_LEGACY_SYNC_JS: '1' })
    assert.match(mutex.json.wyErr ?? '', /不能同时启用/)
  })

  await check('bridge-runtime 在无 .node 目录下对新导出全部返回 null（不抛错）', () => {
    const emptyCwd = mkdtempSync(join(root, 'no-addon-'))
    const result = runChild(null, `
      const rt = await import(process.env.RT)
      const names = ['nativeSyncSongFromJson','nativeSyncSongToJson','nativeSyncDeriveAesKey','nativeSyncAesEncrypt','nativeSyncAesDecrypt','nativeSyncMd5OfListData','nativeSyncCompressMsg','nativeSyncDecompressMsg','nativeSyncDecompressGzipBytes','nativeSyncIsGzipBytes','nativeSyncBuildListData','nativeSyncPlanListData','nativeSyncPlanSyncAction','nativeSyncRpcBuildRequest','nativeSyncRpcClassifyIncoming','nativeSyncRpcEncodeReplyOk','nativeSyncRpcEncodeReplyError']
      const vals = names.map(n => rt[n]('x', 'y', 1))
      console.log(JSON.stringify(vals))
    `, { RT: pathToFileURL(runtimeFile).href }, emptyCwd)
    assert.equal(result.status, 0, result.stderr)
    assert.deepEqual(result.json, Array(17).fill(null))
  })

  await check('NC-184（一）负向对照：变异副本强制关闭 Rust 列表计划 → 「原生计划确实被调用」断言失败；原仓库源文件哈希不变且原目录仍走原生', () => {
    const bridgePath = join(repoRoot, 'src', 'main', 'modules', 'sync', 'listBridge.ts')
    const dispatchPath = join(repoRoot, 'src', 'main', 'modules', 'sync', 'native-dispatch.js')
    const bridgeHash = sha256File(bridgePath)
    const dispatchHash = sha256File(dispatchPath)
    const fixtureSrc = join(root, 'nc184-fixture-src-root')
    cpSync(join(repoRoot, 'src'), join(fixtureSrc, 'src'), { recursive: true })
    const dispatchFixture = join(fixtureSrc, 'src', 'main', 'modules', 'sync', 'native-dispatch.js')
    const original = readFileSync(dispatchFixture, 'utf8')
    const needle = '  if (legacySyncJsForced()) return undefined'
    assert.ok(original.includes(needle), 'NC-184 注入锚点缺失')
    writeFileSync(
      dispatchFixture,
      original.replace(needle, '  if (legacySyncJsForced() || true) return undefined'),
      'utf8'
    )
    const broken = runScenario('r', 'rust', {
      SYNC_MR04_SRC_ROOT: fixtureSrc,
      SYNC_MR04_INSTRUMENT: '1'
    })
    // Healthy run MUST call nativeSyncPlanListData; mutated fixture must NOT.
    const healthyDispatch = runScenario('r', 'rust', {
      SYNC_MR04_INSTRUMENT: '1'
    })
    assert.ok(healthyDispatch.dispatchCounts.includes('nativeSyncPlanListData'))
    assert.equal(broken.dispatchCounts.includes('nativeSyncPlanListData'), false, 'NC-184 变异后仍调用了原生计划')
    assert.equal(sha256File(bridgePath), bridgeHash)
    assert.equal(sha256File(dispatchPath), dispatchHash)
  })

  await check('NC-184（二）负向对照：同一份库副本上故意给 Rust 计划传错误的 removeMissing=true（模拟把 merge 误执行为 overwrite）→ 全表 dump 与正确 legacy merge 显著分歧（证明对账断言非空转）', async () => {
    // Use production bridge in legacy mode with merge mode (removeMissing=false on initial sync).
    const legacyMerge = runScenario('r', 'legacy')
    // Run Rust mode but mutate fixture listBridge.ts to always pass removeMissing=true on initial sync.
    const fixtureSrc = join(root, 'nc184-merge-fixture-root')
    cpSync(join(repoRoot, 'src'), join(fixtureSrc, 'src'), { recursive: true })
    const fixtureBridge = join(fixtureSrc, 'src', 'main', 'modules', 'sync', 'listBridge.ts')
    const original = readFileSync(fixtureBridge, 'utf8')
    const needle = "  private shouldRemoveMissingOnListData(): boolean {\n    return this.resolveMode() === 'overwrite_remote_local'\n  }"
    assert.ok(original.includes(needle), 'removeMissing 锚点缺失')
    writeFileSync(
      fixtureBridge,
      original.replace(needle, "  private shouldRemoveMissingOnListData(): boolean {\n    return true\n  }"),
      'utf8'
    )
    // Rust child (mode 'rust') vs legacy child with removeMissing=true (mode overwrite in legacy child? use SYNC_MR04_FORCE_LEGACY_OVERWRITE env).
    // Simpler and exact: legacy child with initialSyncActive mode forced to overwrite via env var.
    const forcedLegacyOverwrite = runScenario('r', 'legacy', {
      SYNC_MR04_FORCE_OVERWRITE: '1'
    })
    const forcedRustOverwrite = runScenario('r', 'rust', {
      SYNC_MR04_FORCE_OVERWRITE: '1'
    })
    assert.deepEqual(forcedRustOverwrite.dump, forcedLegacyOverwrite.dump, 'Rust 计划在 overwrite 分支与 JS 不一致')
    assert.notDeepEqual(
      forcedRustOverwrite.dump.playlist_songs,
      legacyMerge.dump.playlist_songs,
      '全表 diff 对「merge 被错误改成 overwrite」完全不敏感，对账形同虚设'
    )
  })
} finally {
  try {
    rmSync(root, { recursive: true, force: true })
  } catch {
    // best effort cleanup
  }
}

console.log(`\nMR-04 sync native guard: 通过 ${passed} 项，失败 ${failures.length} 项`)
if (failures.length > 0) process.exit(1)
