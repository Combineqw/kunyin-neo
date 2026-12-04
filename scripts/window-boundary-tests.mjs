/**
 * 窗口与 IPC 边界的真跑测试。
 *
 * 这里 import 的是生产代码本身（src/main/windows/navigation-guard.ts），
 * 靠 Node 的类型擦除直接执行，不是测试专用的副本。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  evaluateExternalOpen,
  evaluateNavigation,
  isPathInsideDirectory
} from '../src/main/windows/navigation-guard.ts'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const rendererRoot = join(root, 'out', 'renderer')
const read = (rel) => readFileSync(join(root, rel), 'utf8')

const prod = { isDev: false, devServerUrl: null, rendererRoot }
const dev = { isDev: true, devServerUrl: 'http://localhost:5173', rendererRoot }

const appIndexUrl = pathToFileURL(join(rendererRoot, 'index.html')).href
const rendererDirUrl = pathToFileURL(rendererRoot).href

const results = []
function record(name, ok, detail) {
  results.push({ name, ok, detail })
}

/** 断言导航判定结果。 */
function nav(name, url, policy, expected) {
  const verdict = evaluateNavigation(url, policy)
  record(name, verdict.allowed === expected, (verdict.allowed ? 'ALLOW' : 'DENY') + '(' + verdict.reason + ')')
}

/** 断言外链判定结果。 */
function ext(name, url, expected) {
  const verdict = evaluateExternalOpen(url)
  record(name, verdict.allowed === expected, (verdict.allowed ? 'ALLOW' : 'DENY') + '(' + verdict.reason + ')')
}

// ── 正向：应用自己的页面放行 ────────────────────────────────────────────
nav('P1 生产 file:// 应用页放行', appIndexUrl, prod, true)
nav('P2 开发态 dev server 同源页放行', 'http://localhost:5173/index.html', dev, true)
nav('P3 开发态 file:// 应用页仍放行', appIndexUrl, dev, true)
nav('P4 协议大小写混写 FILE:// 仍放行', appIndexUrl.replace(/^file:/i, 'FiLe:'), prod, true)
nav('P5 带 query/hash 的应用页放行', appIndexUrl + '?a=1#/player', prod, true)

// ── 负向：远端页面与伪协议 ──────────────────────────────────────────────
nav('N1 https 远端页拒绝', 'https://evil.example/payload.html', prod, false)
nav('N2 https 远端页在开发态同样拒绝', 'https://evil.example/payload.html', dev, false)
nav('N3 查询串里藏 file:// 拒绝', 'https://evil.com/?p=file:///C:/app/out/renderer/index.html', prod, false)
nav('N4 协议大小写混写 HtTpS 拒绝', 'HtTpS://EvIl.ExAmPlE/x', prod, false)
nav('N5 带 userinfo 的远端 URL 拒绝', 'https://app@evil.example/', prod, false)
nav('N6 带 userinfo 的 dev 同源伪装拒绝', 'http://localhost:5173@evil.example/', dev, false)
nav('N7 javascript: 协议拒绝', 'javascript:alert(1)', prod, false)
nav('N8 data: 协议拒绝', 'data:text/html,<script>alert(1)</script>', prod, false)
nav('N9 blob: 协议拒绝', 'blob:http://localhost:5173/abc', dev, false)
nav('N10 about:blank 拒绝', 'about:blank', prod, false)

// ── 负向：file:// 越界 ─────────────────────────────────────────────────
nav('N11 file:// 指向应用目录之外的文件拒绝', pathToFileURL(join(root, 'package.json')).href, prod, false)
nav('N12 file:// 用 .. 穿越出 renderer 拒绝', rendererDirUrl + '/../package.json', prod, false)
nav('N13 同前缀兄弟目录 renderer-evil 拒绝', pathToFileURL(join(rendererRoot + '-evil', 'index.html')).href, prod, false)
nav('N14 file:// 指向远端 host（UNC）拒绝', 'file://evil.example/C:/Windows/System32/drivers/etc/hosts', prod, false)
nav('N15 file:// 指向系统文件拒绝', 'file:///C:/Windows/System32/drivers/etc/hosts', prod, false)

// ── 负向：开发态同源边界 ───────────────────────────────────────────────
nav('N16 非开发态不接受 dev server URL', 'http://localhost:5173/index.html', prod, false)
nav('N17 dev 同源伪装主机 localhost.evil.example:5173 拒绝', 'http://localhost.evil.example:5173/index.html', dev, false)
nav('N17b dev 端口字段里塞主机的畸形 URL 拒绝', 'http://localhost:5173.evil.example/index.html', dev, false)
nav('N18 dev 换协议 https://localhost:5173 拒绝', 'https://localhost:5173/index.html', dev, false)
nav('N19 dev 换端口拒绝', 'http://localhost:5174/index.html', dev, false)

// ── 负向：非法输入 ─────────────────────────────────────────────────────
nav('N20 空串拒绝', '', prod, false)
nav('N21 纯空白拒绝', '   ', prod, false)
nav('N22 非字符串拒绝', null, prod, false)
nav('N23 非 URL 字符串拒绝', 'not a url', prod, false)

// ── 外链协议白名单 ─────────────────────────────────────────────────────
ext('E1 https 外链放行', 'https://github.com/ikunshare/kunyin-desktop/releases', true)
ext('E2 http 外链放行', 'http://example.com/help', true)
ext('E3 file: 外链拒绝', 'file:///C:/Windows/System32/calc.exe', false)
ext('E4 mailto: 外链拒绝', 'mailto:someone@example.com', false)
ext('E5 javascript: 外链拒绝', 'javascript:alert(1)', false)
ext('E6 自定义协议拒绝', 'ms-msdt:/id', false)
ext('E7 带 userinfo 的 https 外链拒绝', 'https://user:pass@example.com/', false)
ext('E8 空外链拒绝', '  ', false)

// ── 目录包含判定（防「字符串包含」式误判） ──────────────────────────────
record('D1 同目录文件在目录内', isPathInsideDirectory(rendererRoot, join(rendererRoot, 'index.html'), true), '')
record('D2 目录自身在目录内', isPathInsideDirectory(rendererRoot, rendererRoot, true), '')
record('D3 兄弟前缀目录不在目录内', !isPathInsideDirectory(rendererRoot, join(rendererRoot + '-evil', 'index.html'), true), '')
record('D4 父目录不在目录内', !isPathInsideDirectory(rendererRoot, join(rendererRoot, '..'), true), '')

// ── 接线检查：守卫必须真的装在三个窗口上 ────────────────────────────────
const mainSrc = read('src/main/windows/main.ts')
const guardSrc = read('src/main/windows/navigation-guard.ts')
const shellSrc = read('src/main/ipc/handlers/shell.ts')
const lyricSrc = read('src/main/modules/desktop-lyrics/window.ts')
const miniSrc = read('src/main/modules/mini-player/window.ts')

record('W1 主窗口安装了导航边界', mainSrc.includes('installWindowBoundary(win, {'), '')
record('W2 主窗口不再裸调 shell.openExternal(details.url)', !mainSrc.includes('shell.openExternal(details.url)'), '')
record('W3 边界模块注册了 will-navigate', guardSrc.includes("'will-navigate'"), '')
record('W4 边界模块注册了 will-redirect', guardSrc.includes("'will-redirect'"), '')
record('W5 边界模块拒绝时调用 preventDefault', guardSrc.includes('event.preventDefault()'), '')
record('W6 桌面歌词窗安装了导航边界', lyricSrc.includes('installWindowBoundary(win, {'), '')
record('W7 迷你播放器窗安装了导航边界', miniSrc.includes('installWindowBoundary(win, {'), '')
record('W8 shell 打开路径做了类型校验', shellSrc.includes("typeof input !== 'string'"), '')
record('W9 shell 打开路径做了 NUL 校验', /input\.includes\('\\0'\)/.test(shellSrc), '')
record('W10 shell 打开路径做了存在性校验', shellSrc.includes('statSync('), '')
record('W11 shell 不再直接透传参数', !shellSrc.includes('shell.openPath(path)'), '')

// ── 汇总 ──────────────────────────────────────────────────────────────
for (const item of results) {
  console.log((item.ok ? 'PASS' : 'FAIL') + '  ' + item.name + (item.detail ? '  -> ' + item.detail : ''))
}
const failed = results.filter((item) => !item.ok)
console.log('')
console.log('CASES=' + results.length + ' PASSED=' + (results.length - failed.length) + ' FAILED=' + failed.length)
if (failed.length > 0) {
  console.log('FAILED CASES: ' + failed.map((item) => item.name).join(', '))
  process.exit(1)
}
assert.equal(failed.length, 0)
