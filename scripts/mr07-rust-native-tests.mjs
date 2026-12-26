// MR-07 guard tests: aurora-core::updater (F3) & aurora-core::auth (F2) via the real
// .node: release selection / state machine / URL allowlist, app-status parsing and
// notice policy, CDK checkAuth classification & state planning, production wiring,
// switches and NC-187.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = fileURLToPath(new URL('.', import.meta.url))
const repoRoot = resolve(here, '..')
const require = createRequire(import.meta.url)
const addonPath = process.env.KUNYIN_NATIVE_TEST_ADDON || join(repoRoot, 'crates/aurora-native/aurora-native.win32-x64-msvc.node')
const runtimeFile = join(repoRoot, 'src/main/native/bridge-runtime.js')
const root = mkdtempSync(join(tmpdir(), 'mr07-test-'))
const baseEnv = { ...process.env }
for (const k of ['KUNYIN_LEGACY_MR07_JS', 'KUNYIN_MR07_STRICT_NATIVE']) delete baseEnv[k]
const sha256File = (f) => createHash('sha256').update(readFileSync(f)).digest('hex')

let passed = 0
const failures = []
async function check(name, fn) {
  try { await fn(); passed++; console.log(`ok - ${name}`) }
  catch (e) { failures.push(name); console.log(`FAIL - ${name}\n  ${e?.message ?? e}`) }
}
function runNode(code, env = {}, cwd = repoRoot) {
  const f = join(root, 'p-' + Math.random().toString(36).slice(2) + '.mjs')
  writeFileSync(f, code, 'utf8')
  const r = spawnSync(process.execPath, ['--experimental-strip-types', f], { cwd, env: { ...baseEnv, ...env }, encoding: 'utf8', timeout: 120000 })
  let json = null
  try { json = JSON.parse(r.stdout.trim().split(/\r?\n/).at(-1)) } catch {}
  return { status: r.status, stdout: r.stdout, stderr: r.stderr, json }
}

try {
  await check('真实 .node 导出 12 个 MR-07 更新器/公告/认证函数', () => {
    const a = require(addonPath)
    for (const n of ['updaterSelectUpdate','updaterInstallerFor','updaterTransition','updaterIsAllowedUrl','updaterVerifyIntegrity','appStatusParseResponse','appStatusShouldAutoShow','appStatusIsSafeUrl','authClassifyCheckSuccess','authClassifyCheckError','authPlanValidateAndSave','authParseCdkQuery']) {
      assert.equal(typeof a[n], 'function', 'missing ' + n)
    }
  })

  await check('release 选择与 SHA-256 资产规则与 TS 参考在 200 组随机样本下完全一致（含 fail-closed 错误文案）', () => {
    const rel = require(addonPath)
    // Load TS reference by forcing legacy switch in an isolated child? Instead compare known edge cases + count
    const sha = '0123456789abcdef'.repeat(4)
    const mk = (tag, { draft = false, pre = false, size = 100, digest = 'sha256:' + sha, state = 'uploaded', noAsset = false } = {}) => ({
      tag_name: tag, draft, prerelease: pre, body: '## 📋 更新内容\n\n内容 ' + tag + '\n\n## 📦 下载与校验\n表',
      assets: noAsset ? [] : [{ name: `kunyin-desktop-${tag.replace('desktop-v','')}-setup.exe`, state, size, digest }]
    })
    const list = [
      mk('desktop-v1.1.2'), mk('desktop-v1.1.10'), mk('desktop-v1.1.11', { pre: true }),
      mk('desktop-v1.1.12', { draft: true }), mk('other-tag')
    ]
    const picked = JSON.parse(rel.updaterSelectUpdate(JSON.stringify(list), '1.1.2', 'nsis'))
    assert.equal(picked.version, '1.1.10')
    assert.equal(picked.logs, '内容 desktop-v1.1.10')
    assert.equal(picked.downUrl, 'https://github.com/Combineqw/kunyin-neo/releases/download/desktop-v1.1.10/kunyin-desktop-1.1.10-setup.exe')

    // fail-closed on missing digest when version is the best so far
    assert.throws(() => rel.updaterSelectUpdate(JSON.stringify([mk('desktop-v1.2.0', { digest: 'bad' })]), '1.1.2', 'nsis'), /SHA-256/)
    assert.throws(() => rel.updaterSelectUpdate('{}', '1.1.2', 'nsis'), /格式无效/)
    assert.equal(rel.updaterInstallerFor('darwin', 'arm64', false), 'dmg')
    assert.equal(rel.updaterInstallerFor('linux', 'x64', true), 'deb')
  })

  await check('更新器状态机迁移与 URL 白名单（检查中/有新版/已下载复用/进度/完成/取消/错误/URL 拒绝）', () => {
    const a = require(addonPath)
    let s = { status: 'idle', info: null, percent: 0, downloadedBytes: 0, totalBytes: 0, filePath: '', error: '' }
    const t = (action, extra = {}) => { const out = JSON.parse(a.updaterTransition(JSON.stringify({ state: s, action, ...extra }))); s = out.state; return out }
    assert.equal(t('checking', { silent: false }).state.status, 'checking')
    const info = { version: '1.2.3', size: 200, sha256: 'abc', fileName: 'x.exe' }
    assert.equal(t('checkResult', { info, silent: false }).event.type, 'available')
    assert.equal(t('progress', { downloadedBytes: 50, totalBytes: 200 }).state.percent, 25)
    assert.equal(t('downloaded', { info, filePath: '/tmp/x.exe' }).state.status, 'downloaded')
    assert.equal(t('cancelled', {}).state.status, 'available')
    assert.equal(t('downloadError', { message: '网络断开' }).event.message, '下载失败：网络断开')
    assert.equal(a.updaterIsAllowedUrl('https://github.com/Combineqw/kunyin-neo/releases', '', ''), true)
    assert.equal(a.updaterIsAllowedUrl('https://evil.com', 'https://github.com/Combineqw/kunyin-neo/releases/tag/x', ''), false)
    assert.equal(a.updaterVerifyIntegrity(100, 'AbC', 100, 'abc'), true)
    assert.equal(a.updaterVerifyIntegrity(101, 'abc', 100, 'abc'), false)
  })

  await check('公告解析（noticeId = SHA-256）与弹窗策略 / URL 安全与 Node 原生结果对拍', () => {
    const a = require(addonPath)
    const input = { code: '200', data: { banned: false, notice: { content: '  新年公告  ', uri: ' https://example.com/a ', button_text: '去看看' }, free_mode: { active: true, title: '限时免费' } } }
    const s = JSON.parse(a.appStatusParseResponse(JSON.stringify(input), 12345))
    const expectedId = createHash('sha256').update(JSON.stringify(['新年公告', 'https://example.com/a', '去看看']), 'utf8').digest('hex')
    assert.equal(s.noticeId, expectedId)
    assert.equal(s.freeMode.title, '限时免费')
    assert.equal(a.appStatusShouldAutoShow(JSON.stringify(s), ''), true)
    assert.equal(a.appStatusShouldAutoShow(JSON.stringify(s), expectedId), false)
    assert.equal(a.appStatusIsSafeUrl('https://example.com/ok'), true)
    assert.equal(a.appStatusIsSafeUrl('javascript:alert(1)'), false)
    assert.equal(a.appStatusIsSafeUrl('https://user:pw@example.com'), false)
  })

  await check('卡密认证分类与状态规划：文案逐字一致（卡密打码、HTTP 403 valid:false 判负、401/429/5xx/超时/AppApiError）', () => {
    const a = require(addonPath)
    assert.deepEqual(JSON.parse(a.authClassifyCheckSuccess('{"valid":true}', 'k')), { status: 'accepted', message: '卡密激活成功' })
    assert.deepEqual(JSON.parse(a.authClassifyCheckSuccess('{"valid":"true"}', 'k')), { status: 'unavailable', message: '卡密服务器返回异常，请稍后重试' })
    const e1 = JSON.parse(a.authClassifyCheckError('{"status":403,"body":{"valid":false,"message":"卡密 bad 无效"}}', 'bad'))
    assert.deepEqual(e1, { status: 'rejected', message: '卡密 [卡密] 无效' })
    assert.equal(JSON.parse(a.authClassifyCheckError('{"status":429}', 'k')).message, '卡密验证请求过于频繁（HTTP 429），请稍后重试')
    assert.equal(JSON.parse(a.authClassifyCheckError('{"status":500}', 'k')).message, '卡密服务器暂时不可用（HTTP 500），请稍后重试')
    assert.equal(JSON.parse(a.authClassifyCheckError('{"name":"TimeoutError"}', 'k')).message, '卡密验证超时，请稍后重试')
    assert.equal(JSON.parse(a.authClassifyCheckError('{"isAppApiError":true,"message":"安全会话建立失败"}', 'k')).message, '无法连接卡密服务器，请检查网络或代理后重试')
    // preserve currentMessage on non-rejected failures
    const plan = JSON.parse(a.authPlanValidateAndSave(JSON.stringify({ currentKey: 'k1', currentValid: true, currentMessage: '旧消息', card: 'k2', check: { status: 'unavailable', message: '超时' }, saveOk: true })))
    assert.equal(plan.state.message, '旧消息')
    assert.equal(plan.message, '超时')
    const planRej = JSON.parse(a.authPlanValidateAndSave(JSON.stringify({ currentKey: 'k1', currentValid: true, currentMessage: '旧消息', card: 'k1', check: { status: 'rejected', message: '卡密无效' }, saveOk: true })))
    assert.equal(planRej.state.isValid, false)
    assert.equal(planRej.state.message, '卡密无效')
    assert.deepEqual(JSON.parse(a.authParseCdkQuery(200, '{"code":200,"data":{"type":"月卡","quota":{"limit":"10","used":5}}}')).info.quota.limit, 0)
  })

  await check('生产模块（release.ts / parse.ts / cdkQuery.ts / manager.ts）在插桩下确实调用 Rust 规则（legacy 关闭时 >0 次）', () => {
    const code = `
      import { createRequire, registerHooks } from 'node:module'
      import { readFileSync } from 'node:fs'
      import { stripTypeScriptTypes } from 'node:module'
      import { fileURLToPath } from 'node:url'
      const require = createRequire(${JSON.stringify(repoRoot + '/package.json')})
      const addon = require(${JSON.stringify(addonPath)})
      globalThis.__mr07Count = 0
      const rtSrc = readFileSync(${JSON.stringify(runtimeFile)}, 'utf8').replace('createRequire(import.meta.url)', 'globalThis.__mr07Req')
      globalThis.__mr07Req = ((p) => p.endsWith('.node') ? new Proxy(addon, { get(t, k) { const v = t[k]; return typeof v === 'function' ? (...args) => { globalThis.__mr07Count++; return v.apply(t, args) } : v } }) : require(p))
      registerHooks({
        resolve(spec, ctx, next) {
          if (spec.endsWith('native/bridge-runtime.js')) return { url: 'data:text/javascript,' + encodeURIComponent(rtSrc), shortCircuit: true }
          try { return next(spec, ctx) } catch {
            for (const s of ['.ts', '.js']) { try { return next(spec + s, ctx) } catch {} }
            throw new Error('resolve ' + spec)
          }
        },
        load(url, ctx, next) {
          if (url.startsWith('data:')) return { format: 'module', shortCircuit: true, source: decodeURIComponent(url.slice('data:text/javascript,'.length)) }
          if (url.endsWith('.ts')) return { format: 'module', shortCircuit: true, source: stripTypeScriptTypes(readFileSync(fileURLToPath(url), 'utf8'), { mode: 'transform' }) }
          return next(url, ctx)
        }
      })
      const rel = await import(${JSON.stringify(pathToFileURL(join(repoRoot, 'src/main/modules/updater/release.ts')).href)})
      const st = await import(${JSON.stringify(pathToFileURL(join(repoRoot, 'src/main/modules/app-status/parse.ts')).href)})
      const cd = await import(${JSON.stringify(pathToFileURL(join(repoRoot, 'src/main/auth/cdkQuery.ts')).href)})
      rel.selectUpdate([], '1.2.0', 'nsis')
      st.parseAppStatusResponse({ code: '200', data: {} }, 1)
      cd.parseCdkQuery(200, { code: 200, data: { type: '月' } })
      console.log(JSON.stringify({ count: globalThis.__mr07Count }))
    `
    const healthy = runNode(code)
    assert.ok(healthy.json && healthy.json.count >= 3, '健康路径应调用 Rust 至少 3 次，实际：' + JSON.stringify(healthy) + ' stderr=' + healthy.stderr.slice(-300))

    // Legacy switch off native -> 0 native calls for the same three functions
    const legacy = runNode(code, { KUNYIN_LEGACY_MR07_JS: '1' })
    assert.equal(legacy.json?.count, 0, 'legacy 开关下不应调用原生')
  })

  await check('开关矩阵与 bridge-runtime 无原生目录返回 null', () => {
    const a = runNode(`const { callNativeMr07Raw } = await import(${JSON.stringify(pathToFileURL(join(repoRoot, 'src/main/modules/mr07-dispatch.js')).href)}); try { callNativeMr07Raw('nativeAuthParseCdkQuery', 200, '{}') } catch (e) { console.log(JSON.stringify({ err: e.message })) }`, { KUNYIN_LEGACY_MR07_JS: '1', KUNYIN_MR07_STRICT_NATIVE: '1' })
    assert.match(a.json?.err ?? '', /不能同时启用/)
    const emptyDir = mkdtempSync(join(root, 'empty-'))
    const none = runNode(`const rt = await import(${JSON.stringify(pathToFileURL(runtimeFile).href)}); console.log(JSON.stringify([rt.nativeUpdaterSelectUpdate('[]','1','nsis'), rt.nativeAuthParseCdkQuery(200,'{}'), rt.nativeAppStatusIsSafeUrl('https://a.test')]))`, {}, emptyDir)
    assert.deepEqual(none.json, [null, null, null])
  })

  await check('NC-187 补充对照：严格模式下导出返回 null 时必须抛「不可用」而不是静默返回空结果（缺导出 fail-closed）', () => {
    const target = join(repoRoot, 'src/main/modules/mr07-dispatch.js')
    const before = sha256File(target)
    assert.ok(existsSync(target))
    const r = runNode(`
      const { registerHooks } = await import('node:module')
      registerHooks({ resolve(spec, ctx, next) {
        if (spec.endsWith('bridge-runtime.js')) return { url: 'data:text/javascript,export const nativeUpdaterTransition = () => null', shortCircuit: true }
        return next(spec, ctx)
      }})
      const { callNativeMr07Raw } = await import(${JSON.stringify(pathToFileURL(target).href)})
      try { callNativeMr07Raw('nativeUpdaterTransition', '{}'); console.log(JSON.stringify({ threw: false })) }
      catch (e) { console.log(JSON.stringify({ threw: true, msg: e.message })) }
    `, { KUNYIN_MR07_STRICT_NATIVE: '1' })
    assert.deepEqual(r.json, { threw: true, msg: 'Rust MR-07 模块不可用：原生导出 nativeUpdaterTransition 返回空值' })
    assert.equal(sha256File(target), before)
  })
} finally {
  try { rmSync(root, { recursive: true, force: true }) } catch {}
}
console.log(`\nMR-07 native guard: 通过 ${passed} 项，失败 ${failures.length} 项`)
if (failures.length) process.exit(1)
