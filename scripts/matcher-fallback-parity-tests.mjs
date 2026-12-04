/**
 * 匹配打分降级路径与 Rust 原生的一致性守卫。
 *
 * 起因：nativeMatcherScoreMusicMatch 的兜底把 Rust 的三段权重改成了更粗的近似——
 * 「包含关系」写死 0.4（Rust 是 0.3 + 0.25 * 长度比）、「拼写近似」直接记 0
 * （Rust 是 0.5 * levenshtein）、任一侧缺时长不给保底分（Rust 给 0.05）。
 * 后果是原生可用与不可用时同一组候选排序会翻转：本地歌「Shape of You / Ed Sheeran」
 * 去匹配，Rust 选出拼写近似的「Shape of Yuo / Ed Sheeran」(0.800)，
 * 降级路径却选歌手完全不同的「Shape of You (Cover) / Someone Else」(0.500)。
 *
 * 期望值全部由 crates/aurora-core/src/matcher.rs::score_music_match 实测得出
 * （cargo test --lib probe_divergence_cases -- --nocapture）。
 *
 * 关键：本机 crates/aurora-native 下存在 .node 原生库，直接 import 会走 Rust，
 * 兜底一行都不执行。所以这里把 existsSync 桩掉，强制两份实现都走降级路径。
 */
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'
import { join } from 'node:path'

// 屏蔽原生库探测：existsSync 对 .node 一律返回 false，loadBinding 只能落到 null。
const STUB_FS = `
export function existsSync() { return false }
export { existsSync as default }
`
const STUBS = new Map([['stub:no-native-fs', STUB_FS]])

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (STUBS.has(specifier)) return { url: specifier, shortCircuit: true }
    if (specifier === 'node:fs' || specifier === 'fs') {
      return { url: 'stub:no-native-fs', shortCircuit: true }
    }
    return nextResolve(specifier, context)
  },
  load(url, context, nextLoad) {
    if (STUBS.has(url)) {
      return { format: 'module', source: STUBS.get(url), shortCircuit: true }
    }
    return nextLoad(url, context)
  }
})

const root = process.cwd()
const runtime = await import(pathToFileURL(join(root, 'src/main/native/bridge-runtime.js')).href)
const bridge = await import(pathToFileURL(join(root, 'src/main/native/bridge.ts')).href)

let passed = 0
let failed = 0
function ok(name, fn) {
  try {
    fn()
    passed++
    console.log('  ok   ' + name)
  } catch (e) {
    failed++
    console.log('  FAIL ' + name + ' -> ' + (e && e.message ? e.message.split('\n')[0] : e))
  }
}
function section(title) {
  console.log('\n' + title)
}

/** [tagTitle, tagArtist, tagDuration, candTitle, candArtist, candDuration, rustScore] */
const CASES = [
  ['Shape of You', 'Ed Sheeran', 233000, 'Shape of Yuo', 'Ed Sheeran', 233000, 0.8],
  ['Shape of You', 'Ed Sheeran', 233000, 'Shape of You (Cover)', 'Someone Else', 233000, 0.603030303030303],
  ['晴天', '周杰伦', 269000, '情天', '周杰伦', 268000, 0.65],
  ['夜曲', '周杰伦', 226000, '夜曲', '周杰伦', 0, 0.95],
  ['夜曲', '周杰伦', 226000, '夜曲 Live', '周杰伦', 226000, 0.85],
  ['Lemon', '米津玄師', 255000, 'Lemen', '米津玄師', 255000, 0.8],
  ['abc', 'xyz', 100000, 'abcdef', 'xyz', 100000, 0.825]
]

section('0. 前置：原生库必须已被屏蔽，否则下面测的是 Rust 不是兜底')
ok('existsSync 桩已生效（loadBinding 找不到任何候选）', async () => {
  // 本机 crates/aurora-native 下有真库，不桩掉的话 bridge.ts / bridge-runtime.js
  // 会走 Rust，兜底一行都不执行，改坏兜底测试也全绿。
  const { existsSync } = await import('node:fs')
  assert.equal(existsSync(join(root, 'crates/aurora-native')), false, '桩没生效，测试打的是原生')
})

section('1. 降级打分必须与 Rust score_music_match 逐值一致')
for (const c of CASES) {
  ok(`${c[0]} vs ${c[3]} = ${c[6]}`, () => {
    const got = runtime.nativeMatcherScoreMusicMatch(c[0], c[1], c[2], c[3], c[4], c[5])
    assert.ok(Math.abs(got - c[6]) < 1e-9, `期望 ${c[6]}，实际 ${got}`)
  })
}

section('2. 排序不能因降级而翻转')
ok('拼写近似 + 歌手一致 必须压过 标题包含 + 歌手不同', () => {
  const tags = { title: 'Shape of You', artist: 'Ed Sheeran' }
  const ranked = runtime.nativeMatcherRankCandidates(tags, 233000, [
    { title: 'Shape of You (Cover)', artist: 'Someone Else', duration: 233000 },
    { title: 'Shape of Yuo', artist: 'Ed Sheeran', duration: 233000 }
  ])
  assert.equal(ranked[0].item.title, 'Shape of Yuo', '降级路径把歌手不同的候选排到了第一')
  assert.ok(ranked[0].score > ranked[1].score)
})

section('3. 时长缺失时给 0.05 保底')
ok('任一侧 duration 为 0 → 与完整时长相比少 0.05', () => {
  const withDur = runtime.nativeMatcherScoreMusicMatch('abc', 'xyz', 100000, 'abcdef', 'xyz', 100000)
  const noDur = runtime.nativeMatcherScoreMusicMatch('abc', 'xyz', 0, 'abcdef', 'xyz', 0)
  assert.ok(Math.abs(withDur - noDur - 0.05) < 1e-9, `带时长 ${withDur}，不带 ${noDur}`)
})

section('4. 两份实现必须同值（bridge.ts 与 bridge-runtime.js）')
for (const c of CASES) {
  ok(`${c[3]} 两文件同值`, () => {
    const a = runtime.nativeMatcherScoreMusicMatch(c[0], c[1], c[2], c[3], c[4], c[5])
    const b = bridge.nativeMatcherScoreMusicMatch(c[0], c[1], c[2], c[3], c[4], c[5])
    assert.equal(a, b, `runtime=${a} bridge=${b}`)
  })
}

section('5. 文本归一化必须与 Rust normalize_music_text 逐值一致')
// 期望值全部由 crates/aurora-core/src/matcher.rs::normalize_music_text 实测得出
// （cargo test --lib probe_norm_cases -- --nocapture）。Rust 只折 U+3000 与
// U+FF01–U+FF5E，不做 NFKC；降级路径若用 normalize('NFKC')，下面 16 组里有 12 组会分叉。
const NORM_CASES = [
  ['夜曲①', '夜曲①'],
  ['夜曲 1', '夜曲1'],
  ['①②③', '①②③'],
  ['½', '½'],
  ['ﬁnal', 'ﬁnal'],
  ['final', 'final'],
  ['Ⅳ', 'ⅳ'],
  ['IV', 'iv'],
  ['ＡＢＣ', 'abc'],
  ['abc', 'abc'],
  ['℃', ''],
  ['ｶﾞ', 'ｶﾞ'],
  ['ﬁ', 'ﬁ'],
  ['①', '①'],
  ['㈱', ''],
  ['㎡', '']
]
for (const [input, expected] of NORM_CASES) {
  ok(`归一化 ${JSON.stringify(input)} -> ${JSON.stringify(expected)}`, () => {
    const got = runtime.nativeMatcherNormalizeMusicText(input)
    assert.equal(got, expected, `期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(got)}`)
  })
}
ok('bridge.ts 与 bridge-runtime.js 归一化同值', () => {
  for (const [input] of NORM_CASES) {
    assert.equal(
      bridge.nativeMatcherNormalizeMusicText(input),
      runtime.nativeMatcherNormalizeMusicText(input),
      `${JSON.stringify(input)} 两文件不一致`
    )
  }
})

console.log(`\n匹配打分降级一致性：${passed} 通过，${failed} 失败`)
if (failed > 0) process.exit(1)
