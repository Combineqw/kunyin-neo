// MR-05 guard tests: aurora-core::download naming / album-folder grouping / master
// extension / queue & segment planning, parity against upstream v1.1.4 verbatim
// functions, production manager legacy-vs-Rust download reconciliation and NC-185.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire, registerHooks, stripTypeScriptTypes } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(here, '..')
const require = createRequire(import.meta.url)
const addonPath = process.env.KUNYIN_NATIVE_TEST_ADDON || join(repoRoot, 'crates', 'aurora-native', 'aurora-native.win32-x64-msvc.node')
const childScript = join(repoRoot, 'scripts', 'download-rust-scenario-child.mjs')
const runtimeFile = join(repoRoot, 'src', 'main', 'native', 'bridge-runtime.js')
const baseEnv = { ...process.env }
for (const k of ['KUNYIN_LEGACY_DOWNLOAD_JS', 'KUNYIN_DOWNLOAD_STRICT_NATIVE']) delete baseEnv[k]

const root = mkdtempSync(join(tmpdir(), 'kunyin-dl-native-test-'))
const sha256File = (file) => createHash('sha256').update(readFileSync(file)).digest('hex')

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

function runChild(code, env = {}, cwd = repoRoot) {
  const result = spawnSync(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e', code], {
    cwd,
    env: { ...baseEnv, ...env },
    encoding: 'utf8',
    timeout: 120000
  })
  let json = null
  try {
    json = JSON.parse(result.stdout.trim().split(/\r?\n/).at(-1))
  } catch {
    // reported by caller
  }
  return { status: result.status, stdout: result.stdout, stderr: result.stderr, json }
}

const NAMES = [
  'downloadSanitizeName', 'downloadBuildAlbumSubDir', 'downloadResolveAlbumAudioSummary',
  'downloadSanitizeDiscFolder', 'downloadRequiresAudioInspection', 'downloadBuildTrackFileName',
  'downloadExtForQuality', 'downloadPlanQueueSchedule', 'downloadPlanTaskTransition',
  'downloadPlanLoadTasks', 'downloadPlanSegmentRanges', 'downloadShouldTrySegmented'
]

function runScenario(label, mode, extraEnv = {}, srcRootOverride = null) {
  const workDir = mkdtempSync(join(root, `run-${label}-`))
  const run = spawnSync(process.execPath, ['--experimental-strip-types', childScript], {
    cwd: repoRoot,
    env: {
      ...baseEnv,
      ...extraEnv,
      ...(srcRootOverride ? { SYNC_MR05_SRC_ROOT: srcRootOverride } : {}),
      SYNC_MR05_WORK_DIR: workDir,
      SYNC_MR05_MODE: mode
    },
    encoding: 'utf8',
    timeout: 120000
  })
  if (run.status !== 0) {
    throw new Error(`scenario(${mode}) 失败 rc=${run.status}\n${run.stderr.slice(-1500)}`)
  }
  return JSON.parse(readFileSync(join(workDir, 'out.json'), 'utf8'))
}

try {
  await check('原生模块导出 12 个 MR-05 下载命名/整专/队列/分段接口', () => {
    assert.ok(existsSync(addonPath), `缺少原生模块 ${addonPath}`)
    const addon = require(addonPath)
    for (const name of NAMES) assert.equal(typeof addon[name], 'function', `缺少导出 ${name}`)
  })

  await check('整专命名模板 / 采样率与格式摘要 / 多碟目录与上游 v1.1.4 原版函数逐字对拍', () => {
    const result = runChild(`
      import { createRequire } from 'node:module'
      const require = createRequire(import.meta.url)
      const addon = require(process.env.ADDON)
      globalThis.__upDownloadSettings = { namingStyle: 'artist-title', trackNumberPrefix: true, discSubDir: true }
      const up = await import(process.env.ORACLE)
      let mismatches = 0
      const diffs = []
      const artists = ['周杰伦', 'A、B', 'A、B、C、D', 'A/B & C，D；E', '', '  ', '同名、同名、第三人']
      const albums = ['范特西', 'A/B:C*D?', ' 尾部点点... ', '.', '', '长专辑名'.repeat(40)]
      const styles = ['artist_album', 'year_artist_album', 'custom', 'invalid']
      const templates = [undefined, '', '{year} {artist} - {album} WEB {platform} [{sampleRate}] {format}', '[{sampleRate}] {artist} - {album} ({format})', '【{source}】{album} - {artist}', '{unknown} - {album}']
      for (const artist of artists) {
        for (const album of albums) {
          for (const style of styles) {
            for (const customTemplate of templates) {
              for (const source of ['wy', 'qq', 'kg', 'kw', 'am', 'qs', 'other']) {
                const opts = { year: '2024', artist, albumName: album, source, style, customTemplate, sampleRateLabel: mismatches % 2 === 0 ? '24Bit-96kHz' : '', formatLabel: 'FLAC' }
                const a = up.buildAlbumSubDir(opts)
                const b = addon.downloadBuildAlbumSubDir(JSON.stringify(opts))
                if (a !== b) { mismatches++; diffs.push({ opts, a, b }) }
              }
            }
          }
        }
      }
      const taskSets = [
        [],
        [{ status: 'completed', qualityId: 'flac', actualExtension: '.flac', actualBitsPerSample: 24, actualSampleRate: 96000, source: 'qq' }],
        [{ status: 'completed', qualityId: 'flac', actualExtension: 'flac', actualBitsPerSample: 16, actualSampleRate: 44100, source: 'qq' }, { status: 'completed', qualityId: '320k', source: 'qq' }],
        [{ status: 'completed', qualityId: 'hires', actualExtension: 'm4a', actualBitsPerSample: 24, actualSampleRate: 48000, source: 'am' }],
        [{ status: 'completed', qualityId: 'master', actualExtension: '', source: 'am' }, { status: 'completed', qualityId: 'flac', actualExtension: '', source: 'am' }],
        [{ status: 'failed', qualityId: 'flac', source: 'qq' }],
        [{ status: 'completed', qualityId: 'dolby', actualExtension: 'mp4', source: 'wy' }, { status: 'completed', qualityId: 'x', actualExtension: 'wav', source: 'wy' }]
      ]
      for (const set of taskSets) {
        const a = JSON.stringify(up.resolveAlbumAudioSummary(set))
        const b = addon.downloadResolveAlbumAudioSummary(JSON.stringify(set))
        if (a !== b) { mismatches++; diffs.push({ kind: 'summary', a, b }) }
      }
      for (const disc of [{ no: 1, name: '' }, { no: 2, name: 'Disc:Two' }, { no: 3, name: '长碟名'.repeat(40) }]) {
        const a = up.sanitizeDiscFolderName(disc)
        const b = addon.downloadSanitizeDiscFolder(JSON.stringify(disc))
        if (a !== b) { mismatches++; diffs.push({ kind: 'disc', a, b }) }
      }
      // Upstream track filename vs Rust with useUpstreamArtistCollapse=true
      globalThis.__upDownloadSettings = { namingStyle: 'title-artist', trackNumberPrefix: true, discSubDir: true }
      for (const artist of artists) {
        for (const title of ['歌名', 'A/B:*? 尾部.', '长标题'.repeat(50)]) {
          const task = { title, artist, songId: 99, trackNumber: 7 }
          const a = up.buildTrackFileName(task)
          const b = addon.downloadBuildTrackFileName(JSON.stringify({ namingStyle: 'title-artist', trackNumberPrefix: true, title, artist, trackNumber: 7, fallbackId: 99, useUpstreamArtistCollapse: true }))
          if (a !== b) { mismatches++; diffs.push({ kind: 'track', a, b }) }
        }
      }
      console.log(JSON.stringify({ mismatches, sample: diffs.slice(0, 5) }))
    `, {
      ADDON: addonPath,
      ORACLE: pathToFileURL(join(repoRoot, 'scripts/fixtures/upstream-album-naming-reference.mjs')).href
    })
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.json.mismatches, 0, JSON.stringify(result.json.sample, null, 2))
  })

  await check('路径净化 sanitize 与旧 TS 逐字对拍 + paths.ts 薄转发生效', async () => {
    const result = runChild(`
      const addon = (await import('node:module')).createRequire(import.meta.url)(process.env.ADDON)
      const { sanitize, sanitizeLegacy } = await import(process.env.PATHS_URL)
      const samples = ['a/b', '..', '../../etc', '专辑/../2024', '  name.  ', 'a:b*c?d"e<f>g|h', 'AUX', 'con.mp3', 'COM1', 'LPT9', 'CONSOLE', 'COM10', '...', 'a\\\\\\\\b//c']
      const out = samples.map(s => [s, addon.downloadSanitizeName(s), sanitizeLegacy(s), sanitize(s)])
      console.log(JSON.stringify(out))
    `, { ADDON: addonPath, PATHS_URL: pathToFileURL(join(repoRoot, 'src/main/modules/download/paths.ts')).href })
    assert.equal(result.status, 0, result.stderr)
    for (const [input, native, legacy, ts] of result.json) {
      assert.equal(native, legacy, `sanitize 不一致: ${input}`)
      assert.equal(ts, native, `paths.sanitize 未走原生一致结果: ${input}`)
    }
  })

  await check('队列状态机 / 重启恢复 / 分段区间计划（覆盖无重叠、阈值与续传排除）', () => {
    const addon = require(addonPath)
    const tasks = [
      { taskKey: 'a', status: 'downloading', hasController: true },
      { taskKey: 'b', status: 'waiting', hasController: false },
      { taskKey: 'c', status: 'waiting', hasController: true },
      { taskKey: 'd', status: 'waiting', hasController: false },
      { taskKey: 'e', status: 'paused', hasController: false }
    ]
    const sched = JSON.parse(addon.downloadPlanQueueSchedule(JSON.stringify({ tasks, maxConcurrent: 2 })))
    assert.deepEqual(sched, { start: ['b'] })
    const onlyPaused = JSON.parse(addon.downloadPlanTaskTransition('paused', 'resume'))
    assert.equal(onlyPaused.patch.status, 'waiting')
    assert.equal(JSON.parse(addon.downloadPlanTaskTransition('completed', 'pause')).changed, false)
    assert.equal(JSON.parse(addon.downloadPlanTaskTransition('failed', 'retry')).patch.errorMessage, '')
    const loaded = JSON.parse(addon.downloadPlanLoadTasks(JSON.stringify([
      { taskKey: 'x', status: 'downloading', progress: 0.4, downloadedBytes: 4000 },
      { taskKey: 'y', status: 'paused', progress: 0.2, downloadedBytes: 100 }
    ])))
    assert.equal(loaded[0].status, 'waiting')
    assert.equal(loaded[0].downloadedBytes, 0)
    assert.equal(loaded[1].status, 'paused')
    assert.equal(loaded[1].downloadedBytes, 100)

    const seg = JSON.parse(addon.downloadPlanSegmentRanges(JSON.stringify({ totalBytes: 5 * 1024 * 1024 + 7, segmentBytes: 1024 * 1024 })))
    let expectStart = 0
    for (const [s, e] of seg.ranges) {
      assert.equal(s, expectStart)
      expectStart = e + 1
    }
    assert.equal(expectStart, 5 * 1024 * 1024 + 7)
    assert.equal(addon.downloadShouldTrySegmented(JSON.stringify({ resumeFrom: 0, fallbackTotal: 2 * 1024 * 1024, probeUnknownSize: false })), true)
    assert.equal(addon.downloadShouldTrySegmented(JSON.stringify({ resumeFrom: 100, fallbackTotal: 3 * 1024 * 1024, probeUnknownSize: false })), false)
    assert.equal(addon.downloadExtForQuality('viper_master', 'kg', '{}'), '.flac')
    assert.equal(addon.downloadExtForQuality('master', 'qq', '{"qqMasterSuperResolution":true}'), '.flac')
    assert.equal(addon.downloadExtForQuality('dolby', 'wy', '{}'), '.mp4')
  })

  await check('生产下载全链路对账：legacy vs Rust（状态 trace / 落盘文件 sha256 / 分段区间请求 / sanitize 零差异，且插桩确认原生计划被调用）', () => {
    const legacy = runScenario('leg', 'legacy')
    const rust = runScenario('rs', 'rust', { SYNC_MR05_INSTRUMENT: '1' })
    assert.deepEqual(rust.trace, legacy.trace, '任务状态 trace 不一致')
    assert.deepEqual(rust.byteChecks, legacy.byteChecks, '下载落盘文件大小/sha256 不一致')
    assert.deepEqual(rust.sanResults, legacy.sanResults, 'sanitize 结果不一致')
    for (const entry of rust.byteChecks) {
      assert.ok(!entry.name.includes('.enc'), `不应产生密文隔离文件: ${entry.name}`)
    }
    assert.ok(rust.byteChecks.some((b) => b.name === '03.歌手 - 母带歌.flac'), `母带/曲目命名不符: ${JSON.stringify(rust.byteChecks)}`)
    assert.ok(rust.dispatchCalls.includes('nativeDownloadPlanQueueSchedule'), '未调用 Rust 队列调度计划')
    assert.ok(rust.dispatchCalls.includes('nativeDownloadPlanTaskTransition'), '未调用 Rust 状态迁移计划')
    assert.ok(rust.dispatchCalls.includes('nativeDownloadShouldTrySegmented'), '未调用 Rust 分段前置判定')
    assert.ok(rust.dispatchCalls.includes('nativeDownloadPlanSegmentRanges'), '大文件分段下载未调用 Rust 区间计划')
  })

  await check('开关矩阵：legacy 回退 / 严格模式缺导出报错 / 互斥开关报错 / 缺导出非严格自动回退', () => {
    const code = `
      import { registerHooks, stripTypeScriptTypes } from 'node:module'
      import { readFileSync } from 'node:fs'
      import { fileURLToPath } from 'node:url'
      const customRt = 'data:text/javascript,' + encodeURIComponent(
        'export function nativeDownloadSanitizeName(s) { return globalThis.__fakeRt ? globalThis.__fakeRt.sanitize(s) : null }'
      )
      registerHooks({
        resolve(specifier, context, next) {
          if (specifier.endsWith('bridge-runtime.js')) return { url: customRt, shortCircuit: true }
          try { return next(specifier, context) } catch {
            if (specifier.startsWith('.')) for (const s of ['.ts', '.js']) { try { return next(specifier + s, context) } catch {} }
            throw new Error('resolve ' + specifier)
          }
        },
        load(url, context, next) {
          if (url.startsWith('data:')) return { format: 'module', shortCircuit: true, source: decodeURIComponent(url.slice('data:text/javascript,'.length)) }
          if (url.endsWith('.ts')) return { format: 'module', shortCircuit: true, source: stripTypeScriptTypes(readFileSync(fileURLToPath(url), 'utf8'), { mode: 'transform' }) }
          return next(url, context)
        }
      })
      globalThis.__fakeRt = process.env.NO_EXPORT === '1' ? null : { sanitize: (s) => 'NATIVE:' + s }
      const { sanitize } = await import(process.env.PATHS_URL + '?t=' + Math.random())
      try { console.log(JSON.stringify({ result: sanitize('hello') })) } catch (e) { console.log(JSON.stringify({ error: e.message })) }
    `
    const base = { PATHS_URL: pathToFileURL(join(repoRoot, 'src/main/modules/download/paths.ts')).href }
    const normal = runChild(code, { ...base, NO_EXPORT: '0' })
    assert.equal(normal.json.result, 'NATIVE:hello', `默认应走原生包装：${JSON.stringify(normal.json)}`)
    const noExportFallback = runChild(code, { ...base, NO_EXPORT: '1' })
    assert.equal(noExportFallback.json.result, 'hello', '缺导出非严格模式应回退 TS')
    const legacy = runChild(code, { ...base, NO_EXPORT: '0', KUNYIN_LEGACY_DOWNLOAD_JS: '1' })
    assert.equal(legacy.json.result, 'hello')
    const strictMissing = runChild(code, { ...base, NO_EXPORT: '1', KUNYIN_DOWNLOAD_STRICT_NATIVE: '1' })
    assert.match(strictMissing.json.error ?? '', /Rust 下载模块不可用/)
    const mutex = runChild(code, { ...base, NO_EXPORT: '0', KUNYIN_LEGACY_DOWNLOAD_JS: '1', KUNYIN_DOWNLOAD_STRICT_NATIVE: '1' })
    assert.match(mutex.json.error ?? '', /不能同时启用/)
  })

  await check('bridge.ts / bridge-runtime.js 新导出在真模块与无原生目录下行为正确', () => {
    const out = runChild(`
      const rt = await import(process.env.RT)
      const bt = await import(process.env.BT)
      console.log(JSON.stringify({ rt: typeof rt.nativeDownloadSanitizeName, bt: typeof bt.nativeDownloadBuildAlbumSubDir }))
    `, { RT: pathToFileURL(runtimeFile).href, BT: pathToFileURL(join(repoRoot, 'src/main/native/bridge.ts')).href })
    assert.equal(out.status, 0, out.stderr)
    assert.deepEqual(out.json, { rt: 'function', bt: 'function' })

    const emptyDir = mkdtempSync(join(root, 'empty-cwd-'))
    const none = runChild(`
      const rt = await import(process.env.RT)
      const fns = ['nativeDownloadSanitizeName','nativeDownloadBuildAlbumSubDir','nativeDownloadResolveAlbumAudioSummary','nativeDownloadSanitizeDiscFolder','nativeDownloadRequiresAudioInspection','nativeDownloadBuildTrackFileName','nativeDownloadExtForQuality','nativeDownloadPlanQueueSchedule','nativeDownloadPlanTaskTransition','nativeDownloadPlanLoadTasks','nativeDownloadPlanSegmentRanges','nativeDownloadShouldTrySegmented']
      console.log(JSON.stringify(fns.map(f => rt[f]('{}'))))
    `, { RT: pathToFileURL(runtimeFile).href }, emptyDir)
    assert.equal(none.status, 0, none.stderr)
    assert.deepEqual(none.json, Array(12).fill(null))
  })

  await check('NC-185 自动化负向对照：隔离副本让队列调度恒返回空列表（不再下载任何任务）→ 与正常 Rust 下载对账显著分歧；仓库源文件哈希不变', () => {
    const target = join(repoRoot, 'src/main/modules/download/dispatch.js')
    const beforeHash = sha256File(target)
    const fixtureSrc = join(root, 'nc185-fixture-root')
    cpSync(join(repoRoot, 'src'), join(fixtureSrc, 'src'), { recursive: true })
    const dispatchFixture = join(fixtureSrc, 'src/main/modules/download/dispatch.js')
    const original = readFileSync(dispatchFixture, 'utf8')
    const needle = '  if (legacyDownloadJsForced()) return undefined'
    assert.ok(original.includes(needle))
    writeFileSync(
      dispatchFixture,
      original.replace(
        needle,
        needle + "\n  if (name === 'nativeDownloadPlanQueueSchedule') return JSON.stringify({ start: [] })"
      ),
      'utf8'
    )
    const broken = runScenario('nc185', 'rust', {}, fixtureSrc)
    assert.ok(broken.trace[0].rows.every((row) => row.status === 'waiting'), 'NC-185 变异后所有任务应停在 waiting：' + JSON.stringify(broken.trace[0].rows))
    assert.equal(broken.byteChecks.length, 0, 'NC-185 变异后不应有下载完成的文件')
    // Also verify healthy run has completed tasks:
    const healthy = runScenario('nc185-ok', 'rust')
    assert.ok(healthy.trace[0].rows.length > 0 && healthy.byteChecks.length >= 3, '健康对照组应有下载完成的任务')
    assert.notDeepEqual(broken.trace, healthy.trace, '对账比较器未识别出「零下载」异常')
    assert.equal(sha256File(target), beforeHash)
  })
} finally {
  try {
    rmSync(root, { recursive: true, force: true })
  } catch {
    // best effort
  }
}

console.log(`\nMR-05 download native guard: 通过 ${passed} 项，失败 ${failures.length} 项`)
if (failures.length > 0) process.exit(1)
