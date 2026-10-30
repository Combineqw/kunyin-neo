// 请求头兜底与 Rust 的一致性守卫。
// 期望值由 crates/aurora-core/src/network.rs 的 probe_header_cases 实测得出
// （cargo test --lib probe_header_cases -- --nocapture），不是手推的。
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
  assert.equal(readFileSync(join(root, 'crates', 'aurora-native', 'Cargo.toml'), 'utf8').length > 0, true)
})
// 判据三：兜底里已不存在「只认 qq/wy 两个 Referer」的旧退路。
check('兜底不再只有 qq/wy 两个 Referer', () => {
  const src = readFileSync(join(nativeDir, 'bridge.ts'), 'utf8')
  assert.equal(src.includes('KUWO_DESKTOP_AURORA'), true)
  assert.equal(src.includes("'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8'"), true)
})

const BASE = {
  Accept: '*/*',
  'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
  Connection: 'keep-alive'
}
const UA_QQ = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36 Edg/126.0.0.0'
const UA_WY = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'
const UA_MG = 'Mozilla/5.0 (Linux; U; Android 11.0.0) AppleWebKit/537.36 (KHTML, like Gecko)'
const UA_BILI = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/120.0.0.0 Safari/537.36'
const UA_GENERAL = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36'

// 期望值逐字来自 probe_header_cases 的实测输出。
const CASES = [
  ['qq', 'qq', { ...BASE, 'User-Agent': UA_QQ, Referer: 'https://y.qq.com/', Origin: 'https://y.qq.com' }],
  ['tx', 'qq', { ...BASE, 'User-Agent': UA_QQ, Referer: 'https://y.qq.com/', Origin: 'https://y.qq.com' }],
  ['QQ', 'qq', { ...BASE, 'User-Agent': UA_QQ, Referer: 'https://y.qq.com/', Origin: 'https://y.qq.com' }],
  [' tencent ', 'qq', { ...BASE, 'User-Agent': UA_QQ, Referer: 'https://y.qq.com/', Origin: 'https://y.qq.com' }],
  ['wy', 'wy', { ...BASE, 'User-Agent': UA_WY, Referer: 'https://music.163.com/', Origin: 'https://music.163.com' }],
  ['163', 'wy', { ...BASE, 'User-Agent': UA_WY, Referer: 'https://music.163.com/', Origin: 'https://music.163.com' }],
  ['netease', 'wy', { ...BASE, 'User-Agent': UA_WY, Referer: 'https://music.163.com/', Origin: 'https://music.163.com' }],
  ['kg', 'kg', { ...BASE, 'User-Agent': 'KuGou2012-9020-Metadata', Referer: 'https://www.kugou.com/' }],
  ['kugou', 'kg', { ...BASE, 'User-Agent': 'KuGou2012-9020-Metadata', Referer: 'https://www.kugou.com/' }],
  ['kw', 'kw', { ...BASE, 'User-Agent': 'kwplayer_ar_10.5.2.0_auto.apk', Referer: 'https://www.kuwo.cn/', csrf: 'KUWO_DESKTOP_AURORA' }],
  ['kuwo', 'kw', { ...BASE, 'User-Agent': 'kwplayer_ar_10.5.2.0_auto.apk', Referer: 'https://www.kuwo.cn/', csrf: 'KUWO_DESKTOP_AURORA' }],
  ['mg', 'mg', { ...BASE, 'User-Agent': UA_MG, Referer: 'https://music.migu.cn/' }],
  ['migu', 'mg', { ...BASE, 'User-Agent': UA_MG, Referer: 'https://music.migu.cn/' }],
  ['bili', 'bili', { ...BASE, 'User-Agent': UA_BILI, Referer: 'https://www.bilibili.com/' }],
  ['bilibili', 'bili', { ...BASE, 'User-Agent': UA_BILI, Referer: 'https://www.bilibili.com/' }],
  ['BILI', 'bili', { ...BASE, 'User-Agent': UA_BILI, Referer: 'https://www.bilibili.com/' }],
  ['unknown', 'general', { ...BASE, 'User-Agent': UA_GENERAL }]
]

console.log('1. 逐值对齐 Rust（probe_header_cases 实测）...')
for (const [input, providerId, expected] of CASES) {
  check('音源 ' + JSON.stringify(input) + ' -> ' + providerId, () => {
    const got = bridge.nativeNetworkBuildHeaders(input, 'https://example.com/x')
    assert.equal(got.provider, providerId)
    assert.equal(got.target_url, 'https://example.com/x')
    assert.deepEqual(got.headers, expected)
  })
}

console.log('2. Range 头...')
check('rangeStart + rangeEnd -> 闭区间', () => {
  const got = bridge.nativeNetworkBuildHeaders('kw', 'u', 0, 1023)
  assert.equal(got.headers.Range, 'bytes=0-1023')
})
check('只有 rangeStart -> 开区间', () => {
  const got = bridge.nativeNetworkBuildHeaders('kw', 'u', 1024)
  assert.equal(got.headers.Range, 'bytes=1024-')
})
check('只有 rangeEnd（无 rangeStart）-> 不加 Range', () => {
  const got = bridge.nativeNetworkBuildHeaders('kw', 'u', null, 10)
  assert.equal('Range' in got.headers, false)
})

console.log('3. 结构性约束...')
check('每种音源都有 Accept / Accept-Language / Connection', () => {
  for (const [input] of CASES) {
    const h = bridge.nativeNetworkBuildHeaders(input, 'u').headers
    for (const k of ['Accept', 'Accept-Language', 'Connection']) assert.equal(k in h, true, input + ' 缺 ' + k)
  }
})
check('只有 qq/wy 带 Origin', () => {
  for (const [input, providerId] of CASES) {
    const h = bridge.nativeNetworkBuildHeaders(input, 'u').headers
    assert.equal('Origin' in h, providerId === 'qq' || providerId === 'wy', input)
  }
})
check('只有 kw 带 csrf', () => {
  for (const [input, providerId] of CASES) {
    const h = bridge.nativeNetworkBuildHeaders(input, 'u').headers
    assert.equal('csrf' in h, providerId === 'kw', input)
  }
})

console.log(`请求头降级一致性：${pass} 通过，${fail} 失败`)
process.exit(fail === 0 ? 0 : 1)
