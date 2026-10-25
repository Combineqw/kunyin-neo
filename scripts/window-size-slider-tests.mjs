/**
 * 无级窗口尺寸（设置 → 外观与界面 → 窗口尺寸）的源码级回归测试。
 *
 * 只读源码做静态断言：不启动 Electron、不连网、不依赖原生模块，
 * 所以 Windows 上 node 直接可跑。
 *
 * 断言的落点是语义而不是排版：先去掉全部空白再比对表达式，
 * prettier 重新换行不会让测试变红。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const read = (rel) => readFileSync(join(root, rel), 'utf8')

/** 去掉全部空白：断言盯语义，不盯换行与缩进 */
const tight = (text) => text.replace(/\s+/g, '')
/** 空白折叠成单空格：用于跨行但仍需保留可读边界的文案断言 */
const flat = (text) => text.replace(/\s+/g, ' ')
/** 子串出现次数 */
const countOf = (haystack, needle) => haystack.split(needle).length - 1

const constantsSrc = read('src/common/constants.ts')
const settingsTypesSrc = read('src/common/types/settings.ts')
const basicSrc = read('src/renderer/src/views/settings/SettingBasic.vue')
const mainWindowSrc = read('src/main/windows/main.ts')
const windowIpcSrc = read('src/main/ipc/handlers/window.ts')
const settingsStoreSrc = read('src/main/store/settings.ts')
const pkg = JSON.parse(read('package.json'))

const tightBasic = tight(basicSrc)
const flatBasic = flat(basicSrc)

console.log('Running Window Size Slider Verification Tests...')

// ── 1. 常量区间：滑杆的合法取值范围 ─────────────────────────────────────
assert.match(
  constantsSrc,
  /WINDOW_WIDTH_RANGE\s*=\s*\{\s*min:\s*828\s*,\s*max:\s*1920\s*\}/,
  'constants.ts 必须导出 WINDOW_WIDTH_RANGE = { min: 828, max: 1920 }'
)
assert.match(
  constantsSrc,
  /WINDOW_HEIGHT_RANGE\s*=\s*\{\s*min:\s*540\s*,\s*max:\s*1200\s*\}/,
  'constants.ts 必须导出 WINDOW_HEIGHT_RANGE = { min: 540, max: 1200 }'
)

// ── 2. 设置形状与默认值 ─────────────────────────────────────────────────
assert.match(
  settingsTypesSrc,
  /windowSize\s*:\s*\{\s*width\s*:\s*number\s*;?\s*height\s*:\s*number\s*\}/,
  'appearance.windowSize 必须是 { width: number; height: number }'
)
assert.match(
  settingsTypesSrc,
  /windowSize\s*:\s*\{\s*width\s*:\s*1114\s*,\s*height\s*:\s*718\s*\}/,
  'DEFAULT_SETTINGS 的默认窗口尺寸必须是 { width: 1114, height: 718 }'
)

// ── 3. 设置页滑杆上限被本机工作区收窄，草稿值同步夹紧 ───────────────────
const maxBindings = [...basicSrc.matchAll(/:\s*max="([^"]*)"/g)].map((m) => m[1].trim())
assert.equal(maxBindings.length, 2, '宽度与高度两条滑杆都必须绑定 :max')
assert.ok(
  !maxBindings.includes('WINDOW_WIDTH_RANGE.max'),
  '宽度滑杆的 :max 不能直接绑 WINDOW_WIDTH_RANGE.max（会给出 OS 截断得到的不可达值）'
)
assert.ok(
  !maxBindings.includes('WINDOW_HEIGHT_RANGE.max'),
  '高度滑杆的 :max 不能直接绑 WINDOW_HEIGHT_RANGE.max（会给出 OS 截断得到的不可达值）'
)

/** 取 :max 绑定的表达式片段：标识符取它的 const 声明，内联表达式取它本身 */
function boundExpression(expr) {
  if (!/^[A-Za-z_$][\w$]*$/.test(expr)) return tight(expr)
  const marker = 'const' + expr + '='
  const at = tightBasic.indexOf(marker)
  assert.ok(at >= 0, ':max 绑定的 ' + expr + ' 必须有 const 声明')
  const rest = tightBasic.slice(at + marker.length)
  const end = rest.indexOf('const')
  return end >= 0 ? rest.slice(0, end) : rest
}

const bindings = maxBindings.map((expr) => ({ expr, body: boundExpression(expr) }))
const widthBinding = bindings.find((b) => b.body.includes('screen.availWidth'))
const heightBinding = bindings.find((b) => b.body.includes('screen.availHeight'))
assert.ok(widthBinding, '宽度滑杆上限必须被 screen.availWidth 收窄')
assert.ok(heightBinding, '高度滑杆上限必须被 screen.availHeight 收窄')
assert.ok(
  widthBinding.body.includes('WINDOW_WIDTH_RANGE.max') &&
    widthBinding.body.includes('WINDOW_WIDTH_RANGE.min') &&
    widthBinding.body.includes('Math.min(') &&
    widthBinding.body.includes('Math.max('),
  '宽度上限必须同时夹在 WINDOW_WIDTH_RANGE 的 min/max 之间（Math.min + Math.max）'
)
assert.ok(
  heightBinding.body.includes('WINDOW_HEIGHT_RANGE.max') &&
    heightBinding.body.includes('WINDOW_HEIGHT_RANGE.min') &&
    heightBinding.body.includes('Math.min(') &&
    heightBinding.body.includes('Math.max('),
  '高度上限必须同时夹在 WINDOW_HEIGHT_RANGE 的 min/max 之间（Math.min + Math.max）'
)

const clampFn =
  /function\s+(\w+)\s*\(\s*value:\s*number\s*,\s*min:\s*number\s*,\s*max:\s*number\s*\)/.exec(
    basicSrc
  )
assert.ok(clampFn, '草稿值必须有夹紧函数（value/min/max 三参）')
const clampName = clampFn[1]
const clampBody = tight(basicSrc.slice(clampFn.index, clampFn.index + 200))
assert.ok(
  clampBody.includes('Math.max(') && clampBody.includes('Math.min('),
  '夹紧函数必须同时用 Math.min 与 Math.max 守住上下界'
)
assert.ok(
  tightBasic.includes('constdraftWidth=ref(' + clampName + '('),
  'draftWidth 初值必须经过 ' + clampName + '()，否则历史遗留的超大值会显示成 px'
)
assert.ok(
  tightBasic.includes('constdraftHeight=ref(' + clampName + '('),
  'draftHeight 初值必须经过 ' + clampName + '()，否则历史遗留的超大值会显示成 px'
)
for (const field of ['draftWidth', 'draftHeight']) {
  const assignments = countOf(tightBasic, field + '.value=')
  assert.ok(assignments > 0, field + '.value 应有赋值点')
  assert.equal(
    countOf(tightBasic, field + '.value=' + clampName + '('),
    assignments,
    field + ' 的每一次赋值都必须经过 ' + clampName + '()，否则草稿会超出滑杆上限'
  )
}
assert.ok(
  countOf(tightBasic, ',' + widthBinding.expr + ')') >= 3,
  '草稿初值、watch 回填、拖动三处都必须用收窄后的宽度上限 ' + widthBinding.expr
)
assert.ok(
  countOf(tightBasic, ',' + heightBinding.expr + ')') >= 3,
  '草稿初值、watch 回填、拖动三处都必须用收窄后的高度上限 ' + heightBinding.expr
)

// ── 4. 交互契约不变：拖动只 setSize，松手才落盘 ─────────────────────────
assert.ok(
  !/from\s+'electron'/.test(basicSrc),
  '渲染层不能引 electron 的 screen，直接用全局 window.screen'
)
assert.ok(flatBasic.includes('id="basic_window_size"'), '窗口尺寸分组的 h3 id 不能改')
assert.ok(flatBasic.includes('宽度 <b>{{ draftWidth }} px</b>'), '宽度文案必须保留「宽度 N px」')
assert.ok(flatBasic.includes('高度 <b>{{ draftHeight }} px</b>'), '高度文案必须保留「高度 N px」')
assert.equal(countOf(basicSrc, 'type="range"'), 2, '两条滑杆都必须仍是 type="range"')
assert.equal(countOf(basicSrc, 'step="1"'), 2, '两条滑杆都必须仍是 step="1"')
assert.equal(countOf(basicSrc, '@input="onWidthInput"'), 1, '宽度滑杆必须保留 @input 实时调整')
assert.equal(countOf(basicSrc, '@input="onHeightInput"'), 1, '高度滑杆必须保留 @input 实时调整')
assert.equal(countOf(basicSrc, '@change="commitWindowSize"'), 2, '两条滑杆都必须保留 @change 落盘')
const widthInputFn = /function onWidthInput\([^)]*\): void \{([\s\S]*?)\n\}/.exec(basicSrc)
assert.ok(widthInputFn, 'onWidthInput 必须存在')
assert.ok(
  !widthInputFn[1].includes('store.update'),
  '@input 只能实时 setSize，不能落盘（落盘只允许发生在 @change）'
)
const commitFn = /function commitWindowSize\(\): void \{([\s\S]*?)\n\}/.exec(basicSrc)
assert.ok(commitFn, 'commitWindowSize 必须存在')
assert.ok(commitFn[1].includes('store.update'), 'commitWindowSize 必须落盘')

// ── 5. 主进程建窗与 IPC 同样夹在区间内 ──────────────────────────────────
const tightMain = tight(mainWindowSrc)
assert.ok(
  mainWindowSrc.includes('WINDOW_WIDTH_RANGE') && mainWindowSrc.includes('WINDOW_HEIGHT_RANGE'),
  'main.ts 建窗必须引用宽高区间常量'
)
assert.ok(
  tightMain.includes('Math.max(WINDOW_WIDTH_RANGE.min,Math.min(WINDOW_WIDTH_RANGE.max,'),
  'main.ts 建窗必须把宽度夹在 WINDOW_WIDTH_RANGE 内'
)
assert.ok(
  tightMain.includes('Math.max(WINDOW_HEIGHT_RANGE.min,Math.min(WINDOW_HEIGHT_RANGE.max,'),
  'main.ts 建窗必须把高度夹在 WINDOW_HEIGHT_RANGE 内'
)

const tightIpc = tight(windowIpcSrc)
assert.ok(
  windowIpcSrc.includes('IpcChannels.WINDOW_SET_SIZE'),
  'window.ts 必须处理 WINDOW_SET_SIZE'
)
assert.ok(
  tightIpc.includes('Math.max(WINDOW_WIDTH_RANGE.min,Math.min(WINDOW_WIDTH_RANGE.max,'),
  'WINDOW_SET_SIZE 处理里必须把宽度夹在 WINDOW_WIDTH_RANGE 内'
)
assert.ok(
  tightIpc.includes('Math.max(WINDOW_HEIGHT_RANGE.min,Math.min(WINDOW_HEIGHT_RANGE.max,'),
  'WINDOW_SET_SIZE 处理里必须把高度夹在 WINDOW_HEIGHT_RANGE 内'
)

// ── 6. 设置存储：旧档位迁移与读取时的夹紧 ───────────────────────────────
assert.match(
  settingsStoreSrc,
  /function\s+clampWindowSize\s*\(/,
  'settings.ts 必须有 clampWindowSize'
)
assert.ok(
  tight(settingsStoreSrc).includes('clampWindowSize(merged)'),
  '读设置合并后必须调用 clampWindowSize(merged)'
)
assert.ok(
  tight(settingsStoreSrc).includes('clampWindowSize(cache)'),
  '更新设置落盘前必须调用 clampWindowSize(cache)'
)
assert.ok(settingsStoreSrc.includes('windowSizeId'), '必须保留旧 windowSizeId 字段的迁移读取')
assert.ok(
  settingsStoreSrc.includes('WINDOW_SIZE_LIST'),
  '旧档位迁移必须按 WINDOW_SIZE_LIST 解析尺寸'
)
assert.match(
  settingsStoreSrc,
  /windowSizeId[\s\S]{0,400}?windowSize\s*=\s*\{/,
  '旧 windowSizeId 必须迁移成 appearance.windowSize 对象'
)
assert.match(
  settingsStoreSrc,
  /delete[\s\S]{0,120}?windowSizeId/,
  '迁移后必须删除遗留的 windowSizeId 字段'
)

// ── 7. 本测试接入 npm test 链 ───────────────────────────────────────────
assert.equal(
  pkg.scripts['test:window-size'],
  'node scripts/window-size-slider-tests.mjs',
  'package.json 必须有 test:window-size 脚本指向本文件'
)
assert.ok(
  pkg.scripts.test.includes('npm run test:window-size'),
  'npm run test 必须包含 test:window-size'
)
assert.ok(
  pkg.scripts.test.trim().endsWith('npm run test:window-size'),
  'test:window-size 必须追加在 test 链末尾'
)

console.log('Window size slider tests passed.')
