/**
 * 桌面版更新器（GitHub Releases 渠道）纯逻辑守卫测试 —— 对齐上游 v1.1.3 起的更新迁移。
 *
 * 覆盖 src/main/modules/updater/release.ts：
 *  1) 真实上游索引快照（scripts/fixtures/updater-desktop-updates-version.json，摘自
 *     Combineqw/kunyin-neo desktop-updates 分支）：能从 1.1.2 挑出 desktop-v1.1.4 的
 *     Windows 安装包，大小与 SHA-256 与已下载并核对过的 1.1.4 安装包一致；对 1.2.0-alpha.x 不误报；
 *  2) 正式版过滤（draft/prerelease 跳过）、语义化数值比较、资产缺 size/digest 时 fail-closed；
 *  3) 平台 → 安装包目标与文件名、发布说明节选、URL 拼装。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const hook = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('.') && !/\.[cm]?[jt]s$/.test(specifier)) {
      try {
        return nextResolve(specifier + '.ts', context)
      } catch {
        /* fall through */
      }
    }
    return nextResolve(specifier, context)
  }
})
let mod
try {
  mod = await import(pathToFileURL(path.join(root, 'src/main/modules/updater/release.ts')).href)
} finally {
  hook.deregister()
}
const {
  RELEASE_REPO,
  RELEASES_URL,
  UPDATE_API_URL,
  UPDATE_INDEX_URL,
  installerFor,
  installerName,
  changelog,
  newer,
  selectUpdate
} = mod

let passed = 0
let failed = 0
function check(name, fn) {
  try {
    fn()
    passed++
    console.log('  ok   ' + name)
  } catch (error) {
    failed++
    console.log('  FAIL ' + name + ' -> ' + (error instanceof Error ? error.message : String(error)))
  }
}

const fixture = JSON.parse(
  readFileSync(path.join(root, 'scripts/fixtures/updater-desktop-updates-version.json'), 'utf8')
)
// 已下载并核对过的上游 1.1.4 Windows 安装包（work/upstream-sync-20261225/dl/kunyin-desktop-1.1.4-setup.exe）
const V114_SIZE = 139015625
const V114_SHA256 = '1fc6a43c8d7d768c30afd65c85c125b9b5a0ba72cb663dccf6d2f07dccc0ef15'

check('渠道常量：发布仓与索引/API/发布页 URL 对齐 Combineqw/kunyin-neo', () => {
  assert.equal(RELEASE_REPO, 'Combineqw/kunyin-neo')
  assert.equal(RELEASES_URL, 'https://github.com/Combineqw/kunyin-neo/releases')
  assert.equal(
    UPDATE_INDEX_URL,
    'https://raw.githubusercontent.com/Combineqw/kunyin-neo/desktop-updates/version.json'
  )
  assert.equal(
    UPDATE_API_URL,
    'https://api.github.com/repos/Combineqw/kunyin-neo/releases?per_page=100'
  )
})

check('真实索引快照：从 1.1.2 挑选 desktop-v1.1.4 Windows 安装包，大小与 SHA-256 与实包一致', () => {
  const info = selectUpdate(fixture, '1.1.2', 'nsis')
  assert.ok(info, '应发现 1.1.4')
  assert.equal(info.version, '1.1.4')
  assert.equal(info.fileName, 'kunyin-desktop-1.1.4-setup.exe')
  assert.equal(info.size, V114_SIZE)
  assert.equal(info.sha256, V114_SHA256)
  assert.equal(info.downUrl, `${RELEASES_URL}/download/desktop-v1.1.4/kunyin-desktop-1.1.4-setup.exe`)
  assert.equal(info.releaseUrl, `${RELEASES_URL}/tag/desktop-v1.1.4`)
  assert.ok(info.logs.includes('节日免费模式'), '更新说明应来自「## 📋 更新内容」一节')
  assert.ok(!info.logs.includes('## 📦 下载与校验'), '更新说明不得包含下载校验段')
  // 其它平台目标也能命中同一 release 的对应资产
  assert.equal(selectUpdate(fixture, '1.1.2', 'dmg').fileName, 'kunyin-desktop-1.1.4.dmg')
  assert.equal(selectUpdate(fixture, '1.1.2', 'AppImage').fileName, 'kunyin-desktop-1.1.4.AppImage')
  assert.equal(selectUpdate(fixture, '1.1.2', 'deb').fileName, 'kunyin-desktop_1.1.4_amd64.deb')
})

check('1.2.0-alpha.x 预发布不降级到 1.1.4；1.2.0 正式版不再提示更新', () => {
  assert.equal(selectUpdate(fixture, '1.2.0-alpha.12', 'nsis'), null)
  assert.equal(selectUpdate(fixture, '1.2.0-alpha.1', 'nsis'), null)
  assert.equal(selectUpdate(fixture, '1.2.0', 'nsis'), null)
})

check('只接受 desktop-vX.Y.Z 正式版：draft / prerelease / 其它 tag 一律跳过，取最新', () => {
  const asset = (v) => ({
    name: `kunyin-desktop-${v}-setup.exe`,
    state: 'uploaded',
    size: 1000,
    digest: 'sha256:' + 'a'.repeat(64)
  })
  const releases = [
    { tag_name: 'desktop-v1.1.2', body: 'b', assets: [asset('1.1.2')] },
    { tag_name: 'desktop-v1.1.4-beta.4', body: 'b', assets: [asset('1.1.4-beta.4')] },
    { tag_name: 'desktop-v1.1.4', prerelease: true, body: 'b', assets: [asset('1.1.4')] },
    { tag_name: 'desktop-v1.2.0', draft: true, body: 'b', assets: [asset('1.2.0')] },
    { tag_name: 'v9.9.9', body: 'b', assets: [asset('9.9.9')] },
    { tag_name: 'desktop-v1.1.10', body: 'b', assets: [asset('1.1.10')] },
    { tag_name: 'desktop-v1.1.3', body: 'b', assets: [asset('1.1.3')] }
  ]
  const info = selectUpdate(releases, '1.1.2', 'nsis')
  assert.equal(info.version, '1.1.10', '数值比较：1.1.10 > 1.1.9 类版本号')
  assert.equal(selectUpdate([], '1.1.2', 'nsis'), null)
  assert.equal(selectUpdate(releases.filter((r) => r.tag_name === 'desktop-v1.1.4'), '1.1.2', 'nsis'), null)
})

check('资产校验 fail-closed：缺 digest / 非法 digest / size 非正 / 清单畸形都抛中文错误', () => {
  const base = { tag_name: 'desktop-v1.2.0', body: '', assets: [] }
  const withAsset = (asset) => [{ ...base, assets: [asset] }]
  const good = { name: 'kunyin-desktop-1.2.0-setup.exe', state: 'uploaded', size: 10, digest: 'sha256:' + 'b'.repeat(64) }
  assert.throws(() => selectUpdate({}, '1.1.2', 'nsis'), /更新清单格式无效/)
  assert.throws(() => selectUpdate([{ body: '' }], '1.1.2', 'nsis'), /缺少版本标签/)
  assert.throws(() => selectUpdate([{ tag_name: 'desktop-v1.2.0', body: '' }], '1.1.2', 'nsis'), /缺少安装包列表/)
  assert.throws(() => selectUpdate(withAsset({ ...good, digest: '' }), '1.1.2', 'nsis'), /缺少有效的大小或 SHA-256 校验值/)
  assert.throws(() => selectUpdate(withAsset({ ...good, digest: 'sha256:xyz' }), '1.1.2', 'nsis'), /SHA-256/)
  assert.throws(() => selectUpdate(withAsset({ ...good, size: 0 }), '1.1.2', 'nsis'), /SHA-256/)
  assert.throws(() => selectUpdate(withAsset({ ...good, size: 1.5 }), '1.1.2', 'nsis'), /SHA-256/)
  // 资产未上传完成（state 非 uploaded）视作不可用，不选中
  assert.equal(selectUpdate(withAsset({ ...good, state: 'starter' }), '1.1.2', 'nsis'), null)
  assert.equal(selectUpdate(withAsset(good), '1.1.2', 'nsis').sha256, 'b'.repeat(64))
})

check('newer()：数值比较、预发布升级到同主干正式版、带 v 前缀', () => {
  assert.equal(newer('1.1.10', '1.1.9'), true)
  assert.equal(newer('1.1.4', '1.1.4'), false)
  assert.equal(newer('1.2.0', '1.2.0-alpha.12'), true)
  assert.equal(newer('1.1.4', '1.2.0-alpha.12'), false)
  assert.equal(newer('1.1.4', 'v1.1.3'), true)
  assert.equal(newer('1.1.4', '1.1.4+build.5'), false)
})

check('installerFor / installerName：平台与架构映射及不支持架构的报错', () => {
  assert.equal(installerFor('win32', 'x64', false), 'nsis')
  assert.equal(installerFor('darwin', 'arm64', false), 'dmg')
  assert.equal(installerFor('linux', 'x64', false), 'AppImage')
  assert.equal(installerFor('linux', 'x64', true), 'deb')
  assert.throws(() => installerFor('darwin', 'x64', false), /没有对应的安装包/)
  assert.throws(() => installerFor('linux', 'arm64', false), /没有对应的安装包/)
  assert.equal(installerName('1.2.0', 'nsis'), 'kunyin-desktop-1.2.0-setup.exe')
  assert.equal(installerName('1.2.0', 'dmg'), 'kunyin-desktop-1.2.0.dmg')
  assert.equal(installerName('1.2.0', 'AppImage'), 'kunyin-desktop-1.2.0.AppImage')
  assert.equal(installerName('1.2.0', 'deb'), 'kunyin-desktop_1.2.0_amd64.deb')
})

check('changelog()：截取「## 📋 更新内容」到「## 📦 下载与校验」之间；无小节时退回全文', () => {
  const body = 'intro\n## 📋 更新内容\r\n- 修复 A\r\n- 修复 B\r\n## 📦 下载与校验\r\n平台 | 文件\r\n## 💡 安装说明\r\nx'
  assert.equal(changelog(body), '- 修复 A\r\n- 修复 B')
  assert.equal(changelog('just text'), 'just text')
  assert.equal(changelog(null), '')
  assert.equal(changelog(42), '')
})

console.log(`桌面版更新器（GitHub Releases）：${passed} 通过，${failed} 失败`)
if (failed > 0) process.exit(1)
