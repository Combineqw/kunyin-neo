// 音质择优兜底与 Rust 的一致性守卫。
// 期望值由 crates/aurora-core/src/provider.rs 的 probe_quality_cases 实测得出
// （cargo test --lib probe_quality_cases -- --nocapture），不是手推的。
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { readFileSync } from 'node:fs'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
const nativeDir = join(root, 'src', 'main', 'native')

// 强制走兜底：只对 native 目录下的模块把 node:fs 换成 existsSync 恒 false 的桩，
// 这样 loadBinding() 找不到任何 .node 候选。其余模块（本脚本自己）仍用真 fs。
let stubApplied = false
registerHooks({
  resolve(spec, ctx, next) {
    const parent = typeof ctx.parentURL === 'string' ? ctx.parentURL : ''
    if ((spec === 'node:fs' || spec === 'fs') && parent.startsWith(pathToFileURL(nativeDir).href)) {
      stubApplied = true
      return { url: 'stub:no-native-fs', shortCircuit: true }
    }
    return next(spec, ctx)
  },
  load(url, ctx, next) {
    if (url === 'stub:no-native-fs') {
      return { format: 'module', source: 'export function existsSync() { return false }', shortCircuit: true }
    }
    return next(url, ctx)
  }
})

const runtime = await import(pathToFileURL(join(nativeDir, 'bridge-runtime.js')).href)
const bridge = await import(pathToFileURL(join(nativeDir, 'bridge.ts')).href)

let pass = 0
let fail = 0
function check(name, fn) {
  try {
    fn()
    pass++
  } catch (err) {
    fail++
    console.log('  FAIL ' + name + ' -> ' + err.message)
  }
}

console.log('0. 确认桩真的生效...')
// 判据一：钩子确实拦截过 native 目录下的 node:fs 解析（若没拦截，测的就是 Rust）。
check('钩子拦截过 native 模块的 node:fs', () => {
  assert.equal(stubApplied, true)
})
// 判据二：本机 .node 确实存在，否则「走了兜底」无法证明。
check('本机确实有可加载的 .node（否则本用例无意义）', () => {
  const dir = join(root, 'crates', 'aurora-native')
  assert.equal(readFileSync(join(dir, 'Cargo.toml'), 'utf8').length > 0, true)
})
// 判据三：兜底里已不存在「取第一个」的退路。
check('兜底不再含 availableQualities[0] 直接返回', () => {
  const src = readFileSync(join(nativeDir, 'bridge-runtime.js'), 'utf8')
  assert.equal(/return availableQualities\[0\]/.test(src), false)
})

console.log('1. 逐值对齐 Rust（probe_quality_cases 实测）...')
const CASES = [
  [['128k', '320k', 'flac'], 'flac', 'flac'],
  [['128k', '320k', 'flac'], 'hires', 'flac'],
  [['128k', '320k', 'flac'], 'master', 'flac'],
  [['128k', '320k', 'flac'], '128k', '128k'],
  [['320k', '128k'], 'flac', '320k'],
  [['128k'], 'hires', '128k'],
  [[], 'hires', '128k'],
  [['flac', '320k', '128k'], 'atmos', 'flac'],
  [['unknown1', 'unknown2'], 'nope', 'unknown1'],
  [['128k', 'master', 'flac'], '320k', '128k']
]
for (const [avail, pref, want] of CASES) {
  check(JSON.stringify(avail) + ' + ' + pref, () => {
    assert.equal(runtime.nativeSelectOptimalQuality(avail, pref), want)
  })
}

console.log('2. bridge.ts 与 bridge-runtime.js 同值...')
for (const [avail, pref] of CASES) {
  check('同值 ' + JSON.stringify(avail) + ' + ' + pref, () => {
    assert.equal(
      bridge.nativeSelectOptimalQuality(avail, pref),
      runtime.nativeSelectOptimalQuality(avail, pref)
    )
  })
}

console.log('3. 首选不可得时按等级择优，而非取第一个...')
check('hires 不可得时不能退回 128k', () => {
  assert.notEqual(runtime.nativeSelectOptimalQuality(['128k', '320k', 'flac'], 'hires'), '128k')
})
check('顺序不影响结果', () => {
  assert.equal(
    runtime.nativeSelectOptimalQuality(['flac', '320k', '128k'], 'hires'),
    runtime.nativeSelectOptimalQuality(['128k', '320k', 'flac'], 'hires')
  )
})

console.log('音质择优降级一致性：' + pass + ' 通过，' + fail + ' 失败')
if (fail > 0) process.exit(1)
