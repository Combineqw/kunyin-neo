/**
 * Miuix 设计令牌守卫（Rust 拥有设计决策，Vue 只做投影）。
 *
 * 1) 真实原生模块 `uiMiuixTokens` 输出与 TS 参考实现 `theme/miuixTokens.ts` 逐字段一致（parity）；
 * 2) 调色对比度契约（WCAG）：onSurface/surface ≥ 7、onPrimary/primary ≥ 4.5、容器/危险色 ≥ 4.5；
 * 3) 令牌 → `--mx-*` CSS 变量投影正确；
 * 4) 组件静态契约：MxSwitch/MxSlider 的尺寸/颜色/时长全部引用 `--mx-*` 变量，不写死十六进制颜色；
 * 5) 负向对照（`MIUIX_FIXTURE_ROOT` 指向隔离夹具）：改坏 TS 参考实现的一个色值 → parity 必须变红。
 */
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { readFileSync, existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = process.env.MIUIX_FIXTURE_ROOT
  ? path.resolve(process.env.MIUIX_FIXTURE_ROOT)
  : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = (rel) => readFileSync(path.join(root, rel), 'utf8')
const require = createRequire(import.meta.url)

const { fallbackMiuixTokens, miuixCssVariables, contrastRatio, mixHex } = await import(
  pathToFileURL(path.join(root, 'src/renderer/src/theme/miuixTokens.ts')).href
)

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

const nativePath = path.join(root, 'crates/aurora-native/aurora-native.win32-x64-msvc.node')
let native = null
try {
  native = require(nativePath)
} catch (error) {
  console.log('  note native module unavailable: ' + (error instanceof Error ? error.message : error))
}

const CASES = [
  {},
  { themeId: 'aurora_winter' },
  { themeId: 'aurora_polar_night', dark: true, density: 'compact', reducedMotion: true, primarySeed: '#8b5cf6' },
  { themeId: 'black', primarySeed: '#f43f5e' },
  { dark: true, primarySeed: '#00b8a9' },
  { dark: false, primarySeed: '#eab308' },
  { dark: false, primarySeed: '#3b82f6', density: 'compact' },
  { dark: true, primarySeed: '#00B8A9', density: 'COMPACT' },
  { dark: false, primarySeed: 'not-a-color' },
  { themeId: 'aurora_spring', reducedMotion: false, primarySeed: '#8b5cf6' },
  { themeId: 'aurora_night_sky', density: 'unknown' }
]

check('真实原生模块导出 uiMiuixTokens，且与 TS 参考实现对全部用例逐字段一致（parity）', () => {
  assert.ok(native, '缺少原生模块 ' + nativePath)
  assert.equal(typeof native.uiMiuixTokens, 'function', '原生模块未导出 uiMiuixTokens（需 npm run native:build）')
  for (const request of CASES) {
    const ts = fallbackMiuixTokens(request)
    const raw = native.uiMiuixTokens(JSON.stringify(request))
    assert.equal(typeof raw, 'string', '原生返回值不是字符串: ' + JSON.stringify(request))
    const rust = JSON.parse(raw)
    assert.deepEqual(rust, JSON.parse(JSON.stringify(ts)), 'Rust 与 TS 令牌不一致: ' + JSON.stringify(request))
  }
  // 空串 / 缺省请求也要一致
  const fromEmpty = JSON.parse(native.uiMiuixTokens(''))
  assert.deepEqual(fromEmpty, JSON.parse(JSON.stringify(fallbackMiuixTokens({}))))
})

check('原生入口拒绝非法 JSON，而不是静默成功', () => {
  assert.ok(native, '缺少原生模块')
  assert.throws(() => native.uiMiuixTokens('not json'), /Miuix/)
})

check('对比度契约：所有主题/深浅/种子组合满足 WCAG（onSurface ≥ 7、主色/容器/危险 ≥ 4.5）', () => {
  for (const request of CASES) {
    const { colors: c, dark } = fallbackMiuixTokens(request)
    const tag = JSON.stringify(request)
    assert.ok(contrastRatio(c.onSurface, c.surface) >= 7.0, 'onSurface/surface ' + tag + ' ' + contrastRatio(c.onSurface, c.surface))
    assert.ok(contrastRatio(c.onPrimary, c.primary) >= 4.5, 'onPrimary/primary ' + tag)
    assert.ok(contrastRatio(c.onPrimaryContainer, c.primaryContainer) >= 4.5, 'onPrimaryContainer/primaryContainer ' + tag)
    assert.ok(contrastRatio(c.onSurfaceVariant, c.surface) >= 4.5, 'onSurfaceVariant/surface ' + tag)
    assert.ok(contrastRatio(c.onDanger, c.danger) >= 4.5, 'onDanger/danger ' + tag)
    // 表面色层级：container 与 containerHigh 依次更偏离 base（过渡色不能相等）
    assert.notEqual(c.surfaceContainer, c.surface)
    assert.notEqual(c.surfaceContainerHigh, c.surfaceContainer)
    assert.equal(dark, Boolean(fallbackMiuixTokens(request).dark))
  }
  // 主题 id 派生深浅：night/dark/black/polar 视为深色
  assert.equal(fallbackMiuixTokens({ themeId: 'aurora_polar_night' }).dark, true)
  assert.equal(fallbackMiuixTokens({ themeId: 'aurora_winter' }).dark, false)
  // mixHex 线性混合确定性
  assert.equal(mixHex('#000000', '#ffffff', 0.5), '#808080')
})

check('弹簧动效：正常模式由欠阻尼弹簧参数推导 overshoot 与 cubic-bezier；减少动效归零', () => {
  const normal = fallbackMiuixTokens({ reducedMotion: false }).motion
  assert.equal(normal.durationBaseMs, 260)
  assert.ok(normal.switchOvershoot > 0.1 && normal.switchOvershoot < 0.4, 'overshoot=' + normal.switchOvershoot)
  assert.match(normal.easeSpring, /^cubic-bezier\(0\.34, 1\.\d{3}, 0\.64, 1\)$/)
  assert.equal(normal.pressScale, 1)
  const reduced = fallbackMiuixTokens({ reducedMotion: true }).motion
  assert.equal(reduced.switchOvershoot, 0)
  assert.equal(reduced.pressScale, 1)
  assert.ok(reduced.durationFastMs <= 1 && reduced.durationBaseMs <= 1)
  assert.equal(reduced.easeSpring, reduced.easeStandard)
  const compact = fallbackMiuixTokens({ density: 'compact' }).metrics
  const comfortable = fallbackMiuixTokens({}).metrics
  assert.ok(compact.spaceMd < comfortable.spaceMd && compact.controlHeight < comfortable.controlHeight)
})

check('--mx-* CSS 变量投影：颜色/度量/时长/缓动逐项正确', () => {
  const tokens = fallbackMiuixTokens({ dark: true, primarySeed: '#8b5cf6' })
  const vars = miuixCssVariables(tokens)
  assert.equal(vars['--mx-color-primary'], tokens.colors.primary)
  assert.equal(vars['--mx-color-on-surface'], tokens.colors.onSurface)
  assert.equal(vars['--mx-color-switch-track-on'], tokens.colors.switchTrackOn)
  assert.equal(vars['--mx-switch-width'], '40px')
  assert.equal(vars['--mx-switch-height'], '22px')
  assert.equal(vars['--mx-switch-thumb'], '18px')
  assert.equal(vars['--mx-switch-travel'], '18px')
  assert.equal(vars['--mx-slider-thumb'], '16px')
  assert.equal(vars['--mx-radius-card'], '20px')
  assert.equal(vars['--mx-radius-pill'], '999px')
  assert.equal(vars['--mx-dur-fast'], '150ms')
  assert.equal(vars['--mx-dur-base'], '260ms')
  assert.equal(vars['--mx-dur-slow'], '420ms')
  assert.equal(vars['--mx-ease-spring'], tokens.motion.easeSpring)
  assert.equal(vars['--mx-press-scale'], '1')
  // 所有键必须以 --mx- 开头，组件只能消费这些变量
  for (const key of Object.keys(vars)) assert.ok(key.startsWith('--mx-'), '非法变量名 ' + key)
})

check('MxSwitch.vue：尺寸/颜色/时长全部引用 --mx-* 令牌，带 role=switch 与 aria-checked，不写死十六进制颜色', () => {
  const src = read('src/renderer/src/components/miuix/MxSwitch.vue')
  for (const token of [
    'role="switch"',
    ':aria-checked="modelValue"',
    'var(--mx-switch-width)',
    'var(--mx-switch-height)',
    'var(--mx-switch-thumb)',
    'var(--mx-switch-travel)',
    'var(--mx-color-switch-track-on)',
    'var(--mx-color-switch-track-off)',
    'var(--mx-color-switch-thumb)',
    'var(--mx-dur-fast)',
    'var(--mx-dur-base)',
    'var(--mx-ease-spring)',
    'var(--mx-press-scale)'
  ]) {
    assert.ok(src.includes(token), 'MxSwitch.vue 缺少 ' + token)
  }
  assert.ok(!/#[0-9a-fA-F]{3,8}\b/.test(src), 'MxSwitch.vue 不得写死十六进制色值')
  assert.ok(!/\b\d+ms\b/.test(src), 'MxSwitch.vue 不得写死毫秒时长')
})

check('MxSlider.vue：拖拽只 update:modelValue，松手/键盘才 change；度量与颜色引用 --mx-* 令牌', () => {
  const src = read('src/renderer/src/components/miuix/MxSlider.vue')
  for (const token of [
    'role="slider"',
    'aria-valuemin',
    'aria-valuemax',
    'aria-valuenow',
    'var(--mx-slider-track)',
    'var(--mx-slider-thumb)',
    'var(--mx-slider-thumb-active)',
    'var(--mx-color-primary)',
    'var(--mx-color-outline-variant)',
    'var(--mx-dur-fast)',
    'var(--mx-ease-spring)',
    'setPointerCapture'
  ]) {
    assert.ok(src.includes(token), 'MxSlider.vue 缺少 ' + token)
  }
  assert.ok(!/#[0-9a-fA-F]{3,8}\b/.test(src), 'MxSlider.vue 不得写死十六进制色值')
  assert.ok(!/\b\d+ms\b/.test(src), 'MxSlider.vue 不得写死毫秒时长')
  // 拖动过程（onPointerMove）不得 emit change
  const move = /function onPointerMove\([\s\S]*?\n\}/.exec(src)
  assert.ok(move, '缺少 onPointerMove')
  assert.ok(!move[0].includes("emit('change'"), '拖动过程不得触发 change（落盘只允许松手）')
  const finish = /function finish\([\s\S]*?\n\}/.exec(src)
  assert.ok(finish && finish[0].includes("emit('change'"), '松手必须触发 change')
})

check('SettingMiniPlayer.vue 接入：13 个开关为 MxSwitch、圆角滑杆为 MxSlider，既有 id/label token 保留', () => {
  const src = read('src/renderer/src/views/settings/SettingMiniPlayer.vue')
  assert.equal((src.match(/<MxSwitch\b/g) || []).length, 13, 'MxSwitch 数量')
  assert.ok(!/<BaseCheckbox\b/.test(src), 'SettingMiniPlayer 不应再直接用 BaseCheckbox')
  assert.ok(src.includes('<MxSlider'), '缺少 MxSlider')
  assert.ok(src.includes('id="setting_mini_player_radius"'))
  assert.ok(src.includes('@change="setRadius($event)"'))
  assert.ok(src.includes('label="暂停时淡出"'))
  assert.ok(src.includes('鼠标移入未锁定窗口可临时显示。'))
  const app = read('src/renderer/src/App.vue')
  assert.ok(app.includes('startMiuixEnvironmentSync'), 'App.vue 未启动 Miuix 令牌同步')
})
check('IPCs 接线：channel、preload、主进程 handler、双桥导出均在位', () => {
  const ipc = read('src/common/types/ipc.ts')
  assert.ok(ipc.includes("THEME_MIUIX_TOKENS: 'theme:miuixTokens'"))
  assert.ok(ipc.includes('miuixTokens(request: MiuixTokensRequest): Promise<MiuixTokens | null>'))
  const preload = read('src/preload/index.ts')
  assert.ok(preload.includes('.THEME_MIUIX_TOKENS'))
  const runtime = read('src/main/native/bridge-runtime.js')
  assert.ok(runtime.includes('export function nativeUiMiuixTokens'))
  assert.ok(runtime.includes('uiMiuixTokens'))
  const bridge = read('src/main/native/bridge.ts')
  assert.ok(bridge.includes('export function nativeUiMiuixTokens'))
  const handler = read('src/main/ipc/handlers/theme.ts')
  assert.ok(handler.includes('.THEME_MIUIX_TOKENS'))
  assert.ok(handler.includes('nativeUiMiuixTokens'))
})

console.log(`Miuix 设计令牌（Rust 拥有 · TS 回退 parity）：${passed} 通过，${failed} 失败`)
if (failed > 0) process.exitCode = 1
