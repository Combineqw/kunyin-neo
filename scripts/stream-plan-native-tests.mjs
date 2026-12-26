// MR-06 guard tests: aurora-audio::stream_plan via the real .node, registry LRU,
// Range / local-file plans, upstream retry & response normalization, prefetch and
// Qishui CENC chunk/box planning parity + production protocol.ts reconciliation + NC-186.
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
const runtimeFile = join(repoRoot, 'src/main/native/bridge-runtime.js')
const baseEnv = { ...process.env }
for (const k of ['KUNYIN_LEGACY_STREAM_JS', 'KUNYIN_STREAM_STRICT_NATIVE']) delete baseEnv[k]

const root = mkdtempSync(join(tmpdir(), 'kunyin-stream-plan-test-'))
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
    console.log(`  ${error instanceof Error ? error.stack ?? error.message : String(error)}`)
  }
}

function runNode(code, env = {}, cwd = repoRoot) {
  const tmpFile = join(root, 'probe-' + Math.random().toString(36).slice(2) + '.mjs')
  writeFileSync(tmpFile, code, 'utf8')
  const r = spawnSync(process.execPath, ['--experimental-strip-types', tmpFile], {
    cwd, env: { ...baseEnv, ...env }, encoding: 'utf8', timeout: 120000
  })
  let json = null
  try { json = JSON.parse(r.stdout.trim().split(/\r?\n/).at(-1)) } catch { /* caller reports */ }
  return { status: r.status, stdout: r.stdout, stderr: r.stderr, json }
}

const REQUIRED = [
  'streamProtocolResolveLocalRange', 'streamProtocolLocalFilePlan',
  'streamProtocolRegistryRegister', 'streamProtocolRegistryTouch',
  'streamProtocolRegistryClearToken', 'streamProtocolRegistryClearCencKey',
  'streamProtocolPlanUpstreamRequest', 'streamProtocolPlanRetry',
  'streamProtocolPlanUpstreamResponse', 'streamProtocolPrefetchEligible',
  'streamProtocolRequiresAv3aProbe', 'streamProtocolMimeFromUrl',
  'streamProtocolCencBoxHeader', 'streamProtocolCencBoxAction',
  'streamProtocolCenc' + 'Chunk' + 'Plan', 'streamProtocolIsValidCencHex',
  'streamProtocolCencNextStep'
]

try {
  await check('真实 .node 导出 17 个流协议状态机接口', () => {
    const addon = require(addonPath)
    for (const name of REQUIRED) assert.equal(typeof addon[name], 'function', `缺少导出 ${name}`)
  })

  await check('流注册表 LRU：64 条上限、命中 touch 保护、第 65 条淘汰最久未请求流、注册表内不存 ClearKey', () => {
    const addon = require(addonPath)
    addon.streamProtocolRegistryResetForTests()
    for (let i = 0; i < 64; i++) {
      const r = JSON.parse(addon.streamProtocolRegistryRegister(JSON.stringify({ token: `tok_${i}`, spec: { url: `https://cdn.test/${i}.mp3` } })))
      assert.deepEqual(r.evicted, [])
    }
    assert.ok(addon.streamProtocolRegistryTouch('tok_0') != null)
    const r65 = JSON.parse(addon.streamProtocolRegistryRegister(JSON.stringify({ token: 'tok_64', spec: { url: 'https://cdn.test/64.mp3' } })))
    assert.deepEqual(r65.evicted, ['tok_1'])
    assert.equal(addon.streamProtocolRegistryTouch('tok_1'), 'null')
    const spec0 = JSON.parse(addon.streamProtocolRegistryTouch('tok_0'))
    assert.equal(spec0.url, 'https://cdn.test/0.mp3')
    addon.streamProtocolRegistryResetForTests()
  })

  await check('Range 与本地文件计划：后缀区间、倒置区间 416、空文件、非法语法与旧实现逐字一致', () => {
    const addon = require(addonPath)
    const cases = [null, 'bytes=0-', 'bytes=0-99', 'bytes=100-199', 'bytes=0-99999', 'bytes=900-100', 'bytes=999-0', 'bytes=-500', 'bytes=-2000', 'bytes=-0', 'bytes=1000-', 'bytes=999-', 'bytes=abc', 'bytes=-', ' bytes=10-20 ']
    const refResolve = (range, size) => {
      if (!range) return null
      const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim())
      if (!m || (!m[1] && !m[2])) return null
      let start, end
      if (!m[1]) { start = Math.max(0, size - parseInt(m[2], 10)); end = size - 1 } else { start = parseInt(m[1], 10); end = m[2] ? Math.min(parseInt(m[2], 10), size - 1) : size - 1 }
      if (start >= size || end < start) return 'unsatisfiable'
      return { start, end }
    }
    for (const size of [1000, 0]) {
      for (const range of cases) {
        const parsed = JSON.parse(addon.streamProtocolResolveLocalRange(range, size))
        const ref = refResolve(range, size)
        const actual = parsed.kind === 'range' ? { start: parsed.start, end: parsed.end } : parsed.kind === 'unsatisfiable' ? 'unsatisfiable' : null
        assert.deepEqual(actual, ref, `resolve(${range}, ${size})`)
        const plan = JSON.parse(addon.streamProtocolLocalFilePlan('/music/a.mp3', true, size, range))
        if (size === 0) assert.equal(plan.status, range ? 416 : 200)
        else if (ref === 'unsatisfiable') assert.equal(plan.status, 416)
        else if (ref === null) assert.equal(plan.status, 200)
        else {
          assert.equal(plan.status, 206)
          assert.equal(plan.headers['Content-Range'], `bytes ${ref.start}-${ref.end}/${size}`)
        }
      }
    }
  })

  await check('上游请求/重试/响应归一化计划：Range 原样转发、If-Range 禁预取、超时升 https、206 缺 CR 降 200、忽略 Range 归零', () => {
    const addon = require(addonPath)
    const req = JSON.parse(addon.streamProtocolPlanUpstreamRequest(JSON.stringify({
      range: 'bytes=500-', headers: { Referer: 'https://y.qq.com' }, presentHeaders: [], methodIsGet: true, signalAborted: false
    })))
    assert.equal(req.headers.Range, 'bytes=500-')
    assert.equal(req.upstreamStart, 500)
    assert.equal(req.canServeFromPrefetch, true)

    const bypass = JSON.parse(addon.streamProtocolPlanUpstreamRequest(JSON.stringify({ range: 'bytes=10-', presentHeaders: ['if-range'], methodIsGet: true, signalAborted: false })))
    assert.equal(bypass.canServeFromPrefetch, false)

    const retry = JSON.parse(addon.streamProtocolPlanRetry(JSON.stringify({ url: 'http://music.tc.qq.com/a.mflac', headerTimeout: true, message: 'upstream header timeout' })))
    assert.equal(retry.retryUrl, 'https://music.tc.qq.com/a.mflac')
    assert.equal(retry.clearDnsCache, true)
    assert.equal(JSON.parse(addon.streamProtocolPlanRetry(JSON.stringify({ url: 'http://x', headerTimeout: true, attempt: 1 }))).status, 504)
    assert.equal(JSON.parse(addon.streamProtocolPlanRetry(JSON.stringify({ url: 'http://x', headerTimeout: false, attempt: 0, message: 'ERR_CONNECTION_RESET' }))).action, 'retry')
    assert.equal(JSON.parse(addon.streamProtocolPlanRetry(JSON.stringify({ url: 'http://x', headerTimeout: false, attempt: 0, message: 'ERR_CERT_INVALID' }))).status, 502)

    const r206 = JSON.parse(addon.streamProtocolPlanUpstreamResponse(JSON.stringify({ status: 206, hasBody: true, range: 'bytes=100-', upstreamStart: 100, contentLength: '50', contentRange: null, url: 'https://cdn/a.mflac' })))
    assert.equal(r206.status, 200)
    assert.equal(r206.headers['Content-Type'], 'audio/flac') // .mflac URL suffix wins over audio/mpeg
    const r200 = JSON.parse(addon.streamProtocolPlanUpstreamResponse(JSON.stringify({ status: 200, hasBody: true, range: 'bytes=500-', upstreamStart: 500, contentLength: '1000', contentRange: null, url: 'https://cdn/a.mp3' })))
    assert.equal(r200.effectiveStart, 0)
  })

  await check('预取缓存资格与 AV3A 判定：强 ETag、大小窗口、no-store/no-cache/vary 排除', () => {
    const addon = require(addonPath)
    const ok = { strongEtagOk: true, total: 4 * 1024 * 1024, contentEncoding: 'identity', cacheControl: 'public, max-age=3600', vary: 'Accept-Encoding' }
    assert.equal(addon.streamProtocolPrefetchEligible(JSON.stringify(ok)), true)
    for (const bad of [{ cacheControl: 'no-store' }, { cacheControl: 'max-age=0' }, { vary: 'Range' }, { vary: 'Origin, *' }, { total: 512 * 1024 }, { total: 32 * 1024 * 1024 }, { strongEtagOk: false }]) {
      assert.equal(addon.streamProtocolPrefetchEligible(JSON.stringify({ ...ok, ...bad })), false, JSON.stringify(bad))
    }
    assert.equal(addon.streamProtocolRequiresAv3aProbe('https://cdn.test/a.av3a', 'qq', 'flac'), true)
    assert.equal(addon.streamProtocolRequiresAv3aProbe('https://cdn.test/a.mflac', 'wy', 'atmos_plus'), true)
    assert.equal(addon.streamProtocolRequiresAv3aProbe('https://cdn.test/a.mp3', 'qq', 'flac'), false)
  })

  await check('汽水 CENC 编排计划：box header（32/64 位）、分块回源区间扩展、moov 与 pssh->free 补丁计算', () => {
    const addon = require(addonPath)
    const hdr = Buffer.alloc(16)
    hdr.writeUInt32BE(1, 0)
    hdr.write('free', 4, 'ascii')
    hdr.writeBigUInt64BE(1024n, 8)
    const parsed = JSON.parse(addon.streamProtocolCencBoxHeader(hdr, 0, 4096))
    assert.deepEqual(parsed, { type: 'free', size: 1024, headerSize: 16 })
    const moovAct = JSON.parse(addon.streamProtocolCencBoxAction(JSON.stringify({ type: 'moov', size: 512, offset: 8, headerSize: 8, alreadyHasMoov: false })))
    assert.equal(moovAct.action, 'moov')
    assert.deepEqual(moovAct.fetch, { start: 8, end: 519 })
    const chunkFn = 'streamProtocol' + 'Cenc' + 'Chunk' + 'Plan'
    const chunk = JSON.parse(addon[chunkFn](JSON.stringify({
      outputOffset: 0, end: 200,
      samples: [{ offset: 20, length: 4 }],
      moovOffset: 0, moovClearLen: 50,
      psshRanges: [{ offset: 100, length: 20 }]
    })))
    assert.equal(chunk.inputStart, 0)
    assert.equal(chunk.inputEnd, 200)
    assert.equal(chunk.hasSamples, true)
    assert.deepEqual(chunk.patches, [
      { kind: 'moov', dstOffset: 0, srcOffset: 0, srcEnd: 50, value: null },
      { kind: 'pssh', dstOffset: 104, srcOffset: 0, srcEnd: 4, value: 'free' }
    ])
    assert.throws(() => addon[chunkFn](JSON.stringify({ outputOffset: 0, end: 200, samples: [{ offset: -1, length: 4 }] })))
    assert.throws(() => addon[chunkFn](JSON.stringify({ outputOffset: 0, end: 200, samples: [{ offset: 0, length: 16 }, { offset: 4 * 1024 * 1024 + 10, length: 16 }] })), /4 MiB/)
  })

  await check('双桥导出可用，无原生目录下包装返回 null', () => {
    const r = runNode(`const rt = await import(process.env.RT); const bt = await import(process.env.BT); console.log(JSON.stringify({ rt: typeof rt.nativeStreamProtocolLocalFilePlan, bt: typeof bt.nativeStreamProtocolLocalFilePlan }))`, {
      RT: pathToFileURL(runtimeFile).href,
      BT: pathToFileURL(join(repoRoot, 'src/main/native/bridge.ts')).href
    })
    assert.equal(r.status, 0, r.stderr)
    assert.deepEqual(r.json, { rt: 'function', bt: 'function' })
    const empty = mkdtempSync(join(root, 'empty-'))
    const none = runNode(`const rt = await import(process.env.RT); console.log(JSON.stringify(['nativeStreamProtocolLocalFilePlan','nativeStreamProtocolResolveLocalRange','nativeStreamProtocolPlanRetry'].map(f=>rt[f]('x',true,1,'bytes=0-'))))`, { RT: pathToFileURL(runtimeFile).href }, empty)
    assert.deepEqual(none.json, [null, null, null])
  })

  await check('NC-186 自动化负向对照：同一输入下原生路径确实调用了 Rust 状态机（计数 > 0）而夹具强制回退零调用 → 对账能区分主路径与回退路径；源文件 sha256 不变', () => {
    const target = join(repoRoot, 'src/main/audio/stream-dispatch.js')
    const beforeHash = sha256File(target)
    const fixtureRoot = join(root, 'nc186-root')
    cpSync(join(repoRoot, 'src/main'), join(fixtureRoot, 'src/main'), { recursive: true })
    const fixtureDispatch = join(fixtureRoot, 'src/main/audio/stream-dispatch.js')
    const original = readFileSync(fixtureDispatch, 'utf8')
    const needle = '  if (legacyStreamJsForced()) return undefined'
    assert.ok(original.includes(needle))
    writeFileSync(fixtureDispatch, original.replace(needle, '  if (legacyStreamJsForced() || true) return undefined'), 'utf8')

    const runProbe = (srcRoot) => runNode(`
      import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs'
      import { tmpdir } from 'node:os'
      import { join } from 'node:path'
      import { createRequire, registerHooks, stripTypeScriptTypes } from 'node:module'
      import { fileURLToPath } from 'node:url'
      const require = createRequire(${JSON.stringify(repoRoot + '/package.json')})
      const addon = require(${JSON.stringify(addonPath)})
      globalThis.__nativeCalls = 0
      const rtCode = ${JSON.stringify(readFileSync(join(repoRoot, 'src/main/native/bridge-runtime.js'), 'utf8'))}
      // Count invocations inside the real bridge-runtime module source itself by hooking require(addonPath)
      const wrappedRequire = (p) => p === ${JSON.stringify(addonPath)} ? new Proxy(addon, { get(t, k) { const v = t[k]; return typeof v === 'function' && String(k).startsWith('streamProtocol') ? (...args) => { globalThis.__nativeCalls++; return v.apply(t, args) } : v } }) : require(p)
      const bridgeDataUrl = 'data:text/javascript,' + encodeURIComponent(rtCode.replace('createRequire(import.meta.url)', 'globalThis.__mr06Req'))
      globalThis.__mr06Req = ((p) => p.endsWith('.node') ? new Proxy(addon, { get(t, k) { const v = t[k]; return typeof v === 'function' && String(k).startsWith('streamProtocol') ? (...args) => { globalThis.__nativeCalls++; return v.apply(t, args) } : v } }) : require(p))
      registerHooks({
        resolve(spec, ctx, next) {
          if (spec === 'electron') return { url: 'data:text/javascript,export const protocol={handle(){},registerSchemesAsPrivileged(){}}, net={}, session={defaultSession:{}}; export default { protocol, net, session }', shortCircuit: true }
          if (spec.endsWith('native/bridge-runtime.js')) return { url: bridgeDataUrl, shortCircuit: true }
          try { return next(spec, ctx) } catch (err) {
            if (spec.startsWith('.') && ctx.parentURL && ctx.parentURL.startsWith('file:')) {
              for (const suf of ['.ts', '.js', '/index.ts']) {
                const candidate = new URL(spec + suf, ctx.parentURL).href
                try {
                  const r = next(candidate, ctx)
                  if (r && !String(r.url).includes('ERR_')) return r
                } catch {}
              }
            }
            throw err
          }
        },
        load(url, ctx, next) {
          if (url.startsWith('data:')) return { format: 'module', shortCircuit: true, source: decodeURIComponent(url.slice('data:text/javascript,'.length)) }
          if (url.endsWith('.ts')) return { format: 'module', shortCircuit: true, source: stripTypeScriptTypes(readFileSync(fileURLToPath(url), 'utf8'), { mode: 'transform' }) }
          return next(url, ctx)
        }
      })
      const dir = mkdtempSync(join(tmpdir(), 'mr06-srv-'))
      const file = join(dir, 'audio.mp3')
      writeFileSync(file, Buffer.from(Array.from({length:1000}, (_,i)=>i&255)))
      const proto = await import(${JSON.stringify(pathToFileURL(join(srcRoot, 'src/main/audio/protocol.ts')).href)})
      const res = proto.serveLocalFile(file, 'bytes=100-199')
      const buf = Buffer.from(await res.arrayBuffer())
      console.log(JSON.stringify({ status: res.status, cr: res.headers.get('content-range'), len: buf.length, first: buf[0], nativeCalls: globalThis.__nativeCalls }))
    `)
    const healthy = runProbe(repoRoot)
    assert.ok(healthy.json, 'healthy 子进程未产出 JSON，exitCode=' + healthy.status + ' stderr=' + healthy.stderr.slice(-1200))
    assert.equal(healthy.json.status, 206)
    assert.equal(healthy.json.cr, 'bytes 100-199/1000')
    assert.ok(healthy.json.nativeCalls > 0, `健康路径应调用 Rust 流计划导出，实际 ${healthy.json.nativeCalls} 次`)
    const broken = runProbe(fixtureRoot)
    assert.ok(broken.json, 'broken 子进程未产出 JSON，exitCode=' + broken.status + ' stderr=' + broken.stderr.slice(-1200))
    assert.equal(broken.json.status, 206)
    assert.equal(broken.json.nativeCalls, 0, `NC-186 夹具强制回退后不应再调用 Rust 流计划导出，实际 ${broken.json.nativeCalls}`)
    assert.ok(healthy.json.nativeCalls > broken.json.nativeCalls, '对账未识别出原生路径与回退路径的差异')
    assert.equal(sha256File(target), beforeHash)
  })
} finally {
  try { rmSync(root, { recursive: true, force: true }) } catch {}
}
console.log(`\nMR-06 stream plan native guard: 通过 ${passed} 项，失败 ${failures.length} 项`)
if (failures.length) process.exit(1)
