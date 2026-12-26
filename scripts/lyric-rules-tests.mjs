/**
 * 歌词净化规则守卫（MR-02 / R-03，上游 v1.1.3+ `/app/lyricRules`）。
 *
 * 1) 真实原生模块（aurora-core::lyric_rules → aurora-native N-API）导出 5 个 lyricRules 接口；
 * 2) 默认规则：Rust `lyricRulesDefaultJson()` 与渲染层 TS 默认表逐字段一致，编译计数 17=6+11、22+240+229，零跳过；
 * 3) 对拍（parity）：默认规则 / 远端规则 / 含非法正则的规则 × 4 条样例轨 × 3 种清洗 × dropCredits 开关，
 *    Rust 与 TS 参考实现 `computeTs` 输出逐字节一致；含非法正则的规则两边跳过数量一致；
 * 4) 语义断言：噪声行只清主歌词、翻译/音轨连制作信息一起清（含中文间空白折叠与 PGM 前缀）、占位行只清有前缀的行、
 *    增强 LRC 标签剥离、远端规则覆盖默认值、CRLF 归一、损坏规则被拒绝；
 * 5) 渲染层运行时：applyLyricRulesSnapshot 仅 hash 变化时自增 lyricRulesVersion；cleanLyricTracks 优先走
 *    window.api.lyricRules.compute（Rust），失败/返回 null 时回退 TS 且结果一致；initLyricRulesSync 拉取 + 订阅 + 退订；
 * 6) 接线静态契约：IPC 通道、preload、双桥、主进程 /app/lyricRules 模块（缓存/广播/启动延迟拉取/计算通道）、
 *    useLyricPlayer / PlayerView / DesktopLyrics 接入点，旧 JS 清洗实现已从 useLyricPlayer 移除；
 * 7) 负向对照（`LYRIC_RULES_FIXTURE_ROOT` 指向隔离夹具）：改坏 TS 参考实现的制作信息前缀匹配 → parity 必须变红。
 */
import assert from 'node:assert/strict'
import { createRequire, registerHooks } from 'node:module'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = process.env.LYRIC_RULES_FIXTURE_ROOT
  ? path.resolve(process.env.LYRIC_RULES_FIXTURE_ROOT)
  : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = (rel) => readFileSync(path.join(root, rel), 'utf8')
const require = createRequire(import.meta.url)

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
let rulesMod
let inspectMod
try {
  rulesMod = await import(pathToFileURL(path.join(root, 'src/renderer/src/composables/lyricRules.ts')).href)
  inspectMod = await import(pathToFileURL(path.join(root, 'src/main/modules/lyric-rules/inspect.ts')).href)
} finally {
  hook.deregister()
}
const { inspectReportAcceptable, MAX_SKIPPED_RULE_PATTERNS } = inspectMod
const {
  defaultRuleSet,
  parseRuleSet,
  compileRuleSet,
  computeTs,
  cleanLyricTracks,
  applyLyricRulesSnapshot,
  getActiveRuleSetHash,
  initLyricRulesSync,
  lyricRulesVersion,
  activeRulesJson
} = rulesMod

let passed = 0
let failed = 0
async function check(name, fn) {
  try {
    await fn()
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

const OPS = ['stripMeta', 'cleanAnnotation', 'stripPlaceholders']
function nativeCompute(rulesJson, op, text, dropCredits = false) {
  if (op === 'stripMeta') return native.lyricRulesStripMeta(rulesJson, text, dropCredits)
  if (op === 'cleanAnnotation') return native.lyricRulesCleanAnnotation(rulesJson, text)
  if (op === 'stripPlaceholders') return native.lyricRulesStripPlaceholders(rulesJson, text)
  throw new Error('unknown op ' + op)
}

// ───────────────────────── 样例轨（覆盖：制作信息/噪声/增强标签/多标签/无前缀/CRLF/占位行） ─────────────────────────

const TRACK_ORIGINAL = [
  '[00:00.00]作词 : 方文山',
  '[00:01.00]爱你孤身走暗巷',
  '[00:02.00]由 AI 工具生成',
  '[00:03.00]PGM：某团队',
  '[00:04.00]<00:04.00>你<00:04.50> 好 <00:05.00> 世界',
  '[00:05.00]和声Backing Vocals：张三',
  '[00:06.00]作曲：周杰伦',
  '[00:07.00]OP：某公司',
  '[00:08.00]//',
  '[00:09.00]作 词 : 方文山',
  '[00:10.00]以下内容由AI生成',
  'plain noise line AI生成'
].join('\n')

const TRACK_TRANSLATE = [
  '[00:01.00]//',
  '[00:02.00]英文翻译',
  '[00:03.00]作 词 : 方文山',
  '[00:04.00]/',
  '[00:05.00]PGM：某团队',
  '[00:06.00]Hello World',
  '[00:07.00]音译标注',
  '[00:08.00]///',
  ''
].join('\n')

const TRACK_ROMAN = [
  '[00:01.00]//',
  '[00:02.00]---',
  '[00:03.00]ni hao',
  '[00:04.00]作 曲 : 某某'
].join('\n')

const TRACK_CRLF =
  '[00:01.00]由 AI 工具生成\r\n[00:02.00]正文\r\n[00:03.00]作 词 : 方文山\r\n[00:04.00]//\r\n'

// 默认规则的期望输出（不依赖任何一侧实现，作为共同真值）
const EXPECT_DEFAULT_ORIGINAL = [
  '[00:00.00]作词 : 方文山',
  '[00:01.00]爱你孤身走暗巷',
  '[00:02.00]',
  '[00:03.00]PGM：某团队',
  '[00:04.00]<00:04.00>你<00:04.50> 好 <00:05.00> 世界',
  '[00:05.00]和声Backing Vocals：张三',
  '[00:06.00]作曲：周杰伦',
  '[00:07.00]OP：某公司',
  '[00:08.00]//',
  '[00:09.00]作 词 : 方文山',
  '[00:10.00]',
  ''
].join('\n')
const EXPECT_DEFAULT_ORIGINAL_STRICT = [
  '[00:00.00]',
  '[00:01.00]爱你孤身走暗巷',
  '[00:02.00]',
  '[00:03.00]',
  '[00:04.00]<00:04.00>你<00:04.50> 好 <00:05.00> 世界',
  '[00:05.00]',
  '[00:06.00]',
  '[00:07.00]',
  '[00:08.00]//',
  '[00:09.00]',
  '[00:10.00]',
  ''
].join('\n')
const EXPECT_DEFAULT_TRANSLATE = [
  '[00:01.00]',
  '[00:02.00]英文翻译',
  '[00:03.00]',
  '[00:04.00]',
  '[00:05.00]',
  '[00:06.00]Hello World',
  '[00:07.00]',
  '[00:08.00]',
  ''
].join('\n')
const EXPECT_DEFAULT_ROMAN = '[00:01.00]\n[00:02.00]---\n[00:03.00]ni hao\n[00:04.00]'

// ───────────────────────── 远端规则文档（合法 + 含 Rust 不支持的正则；非法正则文档） ─────────────────────────

const REMOTE_RULES = {
  clean: {
    mode: 'exact',
    exactCheck: 40,
    firstLineWithMusicInfo: true,
    fuzzyKeywords: [],
    exactKeywords: ['版权声明'],
    patterns: ['(?=lookahead)bad', '版权.{0,2}声明']
  },
  creator: {
    mode: 'fuzzy',
    exactCheck: 60,
    split: '&',
    replace: true,
    fuzzyPatterns: ['演唱'],
    zhPatterns: [],
    enPatterns: [],
    extraPatterns: []
  },
  text: {
    noisePatterns: ['自定义噪声'],
    creditPatterns: ['自定义制作'],
    creditPrefixPatterns: [],
    placeholderPatterns: ['^---$']
  }
}
const REMOTE_JSON = JSON.stringify(REMOTE_RULES)

// 线上实际格式：蛇形字段（2026-12-26 隔离 QA profile 实拉 /app/lyricRules v6 证实；上游主进程 parseLyricRulesData 归一化为驼峰）
const REMOTE_WIRE = {
  clean: {
    mode: 'exact',
    exact_check: 40,
    first_line_with_music_info: true,
    fuzzy_keywords: ['版权声明'],
    exact_keywords: [],
    patterns: ['版权.{0,2}声明']
  },
  creator: {
    mode: 'fuzzy',
    exact_check: 60,
    split: '&',
    replace: true,
    fuzzy_patterns: ['演唱'],
    zh_patterns: [],
    en_patterns: [],
    extra_patterns: []
  },
  text: {
    noise_patterns: ['自定义噪声'],
    credit_patterns: ['自定义制作'],
    credit_prefix_patterns: [],
    placeholder_patterns: ['^---$']
  }
}
const REMOTE_WIRE_JSON = JSON.stringify(REMOTE_WIRE)
const REMOTE_WIRE_NORMALIZED = {
  clean: { mode: 'exact', exactCheck: 40, firstLineWithMusicInfo: true, fuzzyKeywords: ['版权声明'], exactKeywords: [], patterns: ['版权.{0,2}声明'] },
  creator: { mode: 'fuzzy', exactCheck: 60, split: '&', replace: true, fuzzyPatterns: ['演唱'], zhPatterns: [], enPatterns: [], extraPatterns: [] },
  text: { noisePatterns: ['自定义噪声'], creditPatterns: ['自定义制作'], creditPrefixPatterns: [], placeholderPatterns: ['^---$'] }
}

const INVALID_RULES = {
  clean: {
    mode: 'exact',
    exactCheck: 40,
    firstLineWithMusicInfo: true,
    fuzzyKeywords: [],
    exactKeywords: ['版权声明'],
    patterns: ['[unclosed', '版权.{0,2}声明']
  },
  creator: {
    mode: 'exact',
    exactCheck: 50,
    split: '/',
    replace: true,
    fuzzyPatterns: ['(unclosed'],
    zhPatterns: [],
    enPatterns: [],
    extraPatterns: ['*bad']
  },
  text: {
    noisePatterns: ['[unclosed', '自定义噪声'],
    creditPatterns: ['(?<bad'],
    creditPrefixPatterns: ['(?!ok'],
    placeholderPatterns: ['[bad', '^---$']
  }
}
const INVALID_JSON = JSON.stringify(INVALID_RULES)

// ───────────────────────── 1) 原生导出与默认规则 ─────────────────────────

await check('原生模块导出 5 个 lyricRules 接口，默认规则编译计数与 TS 一致且零跳过', () => {
  assert.ok(native, '缺少原生模块 ' + nativePath)
  for (const name of [
    'lyricRulesStripMeta',
    'lyricRulesCleanAnnotation',
    'lyricRulesStripPlaceholders',
    'lyricRulesDefaultJson',
    'lyricRulesInspect'
  ]) {
    assert.equal(typeof native[name], 'function', '原生模块未导出 ' + name + '（需 npm run native:build）')
  }
  const ts = compileRuleSet(defaultRuleSet())
  for (const side of ['ts', 'rust']) {
    let counts
    if (side === 'ts') {
      counts = {
        cleanFuzzy: ts.cleanFuzzy.length,
        cleanExact: ts.cleanExact.length,
        creatorFuzzy: ts.creatorFuzzy.length,
        creatorExact: ts.creatorExact.length,
        noise: ts.noisePatterns.length,
        credit: ts.creditPatterns.length,
        creditPrefix: ts.creditPrefixPatterns.length,
        placeholder: ts.placeholderPatterns.length
      }
      assert.equal(ts.skipped.length, 0, 'TS 默认规则编译有跳过: ' + ts.skipped.join(' | '))
    } else {
      counts = JSON.parse(native.lyricRulesInspect(native.lyricRulesDefaultJson()))
      assert.deepEqual(counts.skipped, [], 'Rust 默认规则编译有跳过: ' + JSON.stringify(counts.skipped))
      delete counts.skipped
    }
    assert.deepEqual(counts, {
      cleanFuzzy: 6,
      cleanExact: 17,
      creatorFuzzy: 22,
      creatorExact: 491,
      noise: 1,
      credit: 1,
      creditPrefix: 1,
      placeholder: 1
    }, side + ' 默认规则计数不符')
  }
})

await check('lyricRulesDefaultJson() 与 TS defaultRuleSet() 逐字段一致（精确关键字 11 条 = 17 − 6 模糊前缀，角色 22/240/229）', () => {
  assert.ok(native, '缺少原生模块')
  const rustDefault = JSON.parse(native.lyricRulesDefaultJson())
  const tsDefault = JSON.parse(JSON.stringify(defaultRuleSet()))
  assert.deepEqual(rustDefault, tsDefault)
  assert.equal(tsDefault.clean.fuzzyKeywords.length, 6)
  assert.equal(tsDefault.clean.exactKeywords.length, 11)
  assert.equal(tsDefault.creator.fuzzyPatterns.length, 22)
  assert.equal(tsDefault.creator.zhPatterns.length, 240)
  assert.equal(tsDefault.creator.enPatterns.length, 229)
  assert.equal(tsDefault.clean.mode, 'exact')
  assert.equal(tsDefault.clean.exactCheck, 40)
  assert.equal(tsDefault.creator.exactCheck, 50)
  assert.equal(tsDefault.creator.split, '/')
  assert.equal(tsDefault.creator.replace, true)
  // 远端文档同样可被 TS 解析层规范化（三段齐全）
  assert.ok(parseRuleSet(REMOTE_RULES), 'TS parseRuleSet 应接受远端规则文档')
})

// ───────────────────────── 2) 对拍 parity ─────────────────────────

await check('parity：默认 / 远端驼峰 / 远端蛇形（线上格式）/ 含非法正则 四套规则 × 4 条样例轨 × 3 种清洗 × dropCredits 开关，Rust 与 TS 输出逐字节一致', () => {
  assert.ok(native, '缺少原生模块')
  const tracks = {
    original: TRACK_ORIGINAL,
    translate: TRACK_TRANSLATE,
    roman: TRACK_ROMAN,
    crlf: TRACK_CRLF
  }
  const ruleSets = [
    { name: 'default', json: '', ts: compileRuleSet(defaultRuleSet()) },
    { name: 'remote', json: REMOTE_JSON, ts: compileRuleSet(parseRuleSet(REMOTE_RULES)) },
    { name: 'remote-wire', json: REMOTE_WIRE_JSON, ts: compileRuleSet(parseRuleSet(REMOTE_WIRE)) },
    { name: 'invalid-skip', json: INVALID_JSON, ts: compileRuleSet(parseRuleSet(INVALID_RULES)) }
  ]
  let compared = 0
  for (const set of ruleSets) {
    for (const [trackName, text] of Object.entries(tracks)) {
      for (const op of OPS) {
        for (const dropCredits of [false, true]) {
          const rust = nativeCompute(set.json, op, text, dropCredits)
          const ts = computeTs(set.ts, op, text, dropCredits)
          assert.equal(
            rust,
            ts,
            `不一致 rules=${set.name} track=${trackName} op=${op} dropCredits=${dropCredits}\n  rust=${JSON.stringify(rust)}\n  ts  =${JSON.stringify(ts)}`
          )
          compared++
        }
      }
    }
  }
  assert.equal(compared, 4 * 4 * 3 * 2)
})

await check('非法正则跳过语义一致：TS 与 Rust 对含坏模式的文档跳过同样数量（7 条），可用模式计数一致', () => {
  assert.ok(native, '缺少原生模块')
  const ts = compileRuleSet(parseRuleSet(INVALID_RULES))
  assert.equal(ts.skipped.length, 7, 'TS skipped=' + JSON.stringify(ts.skipped))
  const rust = JSON.parse(native.lyricRulesInspect(INVALID_JSON))
  assert.equal(rust.skipped.length, 7, 'Rust skipped=' + JSON.stringify(rust.skipped))
  const counts = {
    cleanFuzzy: ts.cleanFuzzy.length,
    cleanExact: ts.cleanExact.length,
    creatorFuzzy: ts.creatorFuzzy.length,
    creatorExact: ts.creatorExact.length,
    noise: ts.noisePatterns.length,
    credit: ts.creditPatterns.length,
    creditPrefix: ts.creditPrefixPatterns.length,
    placeholder: ts.placeholderPatterns.length
  }
  delete rust.skipped
  assert.deepEqual(rust, counts)
  // 坏模式被丢弃后，好模式仍生效（Rust 侧）
  assert.equal(native.lyricRulesStripPlaceholders(INVALID_JSON, '[00:01.00]---\n[00:02.00]正文'), '[00:01.00]\n[00:02.00]正文')
  assert.equal(native.lyricRulesStripMeta(INVALID_JSON, '[00:01.00]这里有自定义噪声', false), '[00:01.00]')
})

await check('远端规则：Rust 跳过不支持的 (?=…) 前瞻并保留其余规则，远端文档计数正确', () => {
  assert.ok(native, '缺少原生模块')
  const rust = JSON.parse(native.lyricRulesInspect(REMOTE_JSON))
  assert.equal(rust.skipped.length, 1)
  assert.ok(rust.skipped[0].includes('(?=lookahead)bad'), 'skipped=' + JSON.stringify(rust.skipped))
  assert.equal(rust.cleanFuzzy, 1)
  assert.equal(rust.cleanExact, 2)
  assert.equal(rust.creatorFuzzy, 1)
  assert.equal(rust.creatorExact, 1)
  assert.equal(rust.noise, 1)
  assert.equal(rust.credit, 1)
  assert.equal(rust.creditPrefix, 0)
  assert.equal(rust.placeholder, 1)
})

await check('蛇形字段（线上 /app/lyricRules 实际格式）与驼峰归一化等价：TS parseRuleSet 归一化一致，Rust 对原始蛇形文档计数与清洗同效', () => {
  assert.ok(native, '缺少原生模块')
  const parsed = parseRuleSet(REMOTE_WIRE)
  assert.deepEqual(parsed, REMOTE_WIRE_NORMALIZED)
  assert.deepEqual(parseRuleSet(REMOTE_WIRE_NORMALIZED), REMOTE_WIRE_NORMALIZED)
  const report = JSON.parse(native.lyricRulesInspect(REMOTE_WIRE_JSON))
  assert.deepEqual(report, {
    cleanFuzzy: 2,
    cleanExact: 2,
    creatorFuzzy: 1,
    creatorExact: 1,
    noise: 1,
    credit: 1,
    creditPrefix: 0,
    placeholder: 1,
    skipped: []
  })
  // Rust 直接吃原始蛇形文档 / 吃 TS 归一化后的驼峰 JSON，输出与 TS 参考实现一致；规则真实生效（不是空规则）
  const orig = '[00:01.00]这里有自定义噪声内容\n[00:02.00]由 AI 工具生成\n[00:03.00]自定义制作 某某\n[00:04.00]爱你孤身走暗巷'
  const tsCompiled = compileRuleSet(parsed)
  for (const op of OPS) {
    for (const dropCredits of [false, true]) {
      const rustWire = nativeCompute(REMOTE_WIRE_JSON, op, orig, dropCredits)
      const rustCamel = nativeCompute(JSON.stringify(parsed), op, orig, dropCredits)
      assert.equal(rustWire, rustCamel, 'wire vs camel mismatch ' + op + ' dropCredits=' + dropCredits)
      assert.equal(rustWire, computeTs(tsCompiled, op, orig, dropCredits), 'rust vs ts mismatch ' + op + ' dropCredits=' + dropCredits)
    }
  }
  assert.equal(
    native.lyricRulesStripMeta(REMOTE_WIRE_JSON, orig, false),
    '[00:01.00]\n[00:02.00]由 AI 工具生成\n[00:03.00]自定义制作 某某\n[00:04.00]爱你孤身走暗巷'
  )
  assert.equal(
    native.lyricRulesStripMeta(REMOTE_WIRE_JSON, orig, true),
    '[00:01.00]\n[00:02.00]由 AI 工具生成\n[00:03.00]\n[00:04.00]爱你孤身走暗巷'
  )
  // 回归守卫：修复前蛇形数组全部读空 → 噪声/制作/占位规则形同虚设；现在必须真实清洗
  assert.equal(
    native.lyricRulesCleanAnnotation(REMOTE_WIRE_JSON, '[00:01.00]---\n[00:02.00]自定义制作: X\n[00:03.00]Hello'),
    '[00:01.00]\n[00:02.00]\n[00:03.00]Hello'
  )
  // 默认规则（驼峰默认 JSON）不受影响：蛇形支持没有把默认规则的字段读丢
  const defaultReport = JSON.parse(native.lyricRulesInspect(native.lyricRulesDefaultJson()))
  assert.equal(defaultReport.noise, 1)
  assert.equal(defaultReport.credit, 1)
  assert.equal(defaultReport.creditPrefix, 1)
  assert.equal(defaultReport.placeholder, 1)
  assert.equal(defaultReport.creatorExact, 491)
  // 快照直接来自线上原始蛇形文档：applyLyricRulesSnapshot 归一化为驼峰，activeRulesJson 可直接喂给 Rust
  assert.equal(applyLyricRulesSnapshot({ hash: 'wire-1', version: 6, updatedAt: 1, rules: REMOTE_WIRE }), true)
  assert.deepEqual(JSON.parse(activeRulesJson()), REMOTE_WIRE_NORMALIZED)
  assert.ok(activeRulesJson().includes('"noisePatterns":["自定义噪声"]'), '归一化后的规则 JSON 应含蛇形来源的 noise_patterns')
  // 还原为内置默认规则快照，避免全局活动规则影响后续运行时用例（默认表经归一化后再编译，与内置默认同口径）
  assert.equal(applyLyricRulesSnapshot({ hash: 'wire-restore-default', version: 1, updatedAt: 1, rules: defaultRuleSet() }), true)
  assert.deepEqual(JSON.parse(activeRulesJson()), JSON.parse(JSON.stringify(defaultRuleSet())))
})

// ───────────────────────── 3) 语义断言（原生默认规则） ─────────────────────────

await check('主歌词 stripMeta(false)：只清噪声行（保留时间标签），制作信息行原样保留；增强标签与多标签/无前缀行正确处理', () => {
  assert.ok(native, '缺少原生模块')
  const out = native.lyricRulesStripMeta('', TRACK_ORIGINAL, false)
  assert.equal(out, EXPECT_DEFAULT_ORIGINAL)
  const strict = native.lyricRulesStripMeta('', TRACK_ORIGINAL, true)
  assert.equal(strict, EXPECT_DEFAULT_ORIGINAL_STRICT)
})

await check('翻译/音译轨 cleanAnnotation：噪声 + 制作信息（中文间空白折叠、PGM/OP/和声 前缀）+ 占位行一并置空；整轨为空返回空串', () => {
  assert.ok(native, '缺少原生模块')
  assert.equal(native.lyricRulesCleanAnnotation('', TRACK_TRANSLATE), EXPECT_DEFAULT_TRANSLATE)
  assert.equal(native.lyricRulesCleanAnnotation('', TRACK_ROMAN), EXPECT_DEFAULT_ROMAN)
  assert.equal(native.lyricRulesCleanAnnotation('', '[00:01.00]//\n[00:02.00]作曲：某人'), '')
  assert.equal(native.lyricRulesCleanAnnotation('', '   '), '')
  assert.equal(native.lyricRulesCleanAnnotation('', ''), '')
  // 主歌词轨同样吃这份规则时（dropCredits=true 等价物）：制作信息被置空
  assert.equal(native.lyricRulesStripMeta('', '[00:01.00]作 词 : 方文山\n[00:02.00]爱你孤身走暗巷', false), '[00:01.00]作 词 : 方文山\n[00:02.00]爱你孤身走暗巷')
  assert.equal(native.lyricRulesStripMeta('', '[00:01.00]作 词 : 方文山\n[00:02.00]爱你孤身走暗巷', true), '[00:01.00]\n[00:02.00]爱你孤身走暗巷')
})

await check('stripPlaceholders：只清有前缀且正文为占位（//、///、/）的行；无前缀占位行不动；CRLF 输入归一并保留语义', () => {
  assert.ok(native, '缺少原生模块')
  assert.equal(
    native.lyricRulesStripPlaceholders('', '[00:01.00]//\n[00:02.00]正文\n//\n[00:03.00]///'),
    '[00:01.00]\n[00:02.00]正文\n//\n[00:03.00]'
  )
  assert.equal(native.lyricRulesStripMeta('', TRACK_CRLF, false), '[00:01.00]\n[00:02.00]正文\n[00:03.00]作 词 : 方文山\n[00:04.00]//\n')
  assert.equal(native.lyricRulesStripMeta('', TRACK_CRLF, true), '[00:01.00]\n[00:02.00]正文\n[00:03.00]\n[00:04.00]//\n')
  assert.equal(native.lyricRulesCleanAnnotation('', TRACK_CRLF), '[00:01.00]\n[00:02.00]正文\n[00:03.00]\n[00:04.00]\n')
})

await check('远端规则覆盖默认值：默认噪声/制作/占位模式失效，远端模式生效', () => {
  assert.ok(native, '缺少原生模块')
  const text = '[00:01.00]这里有自定义噪声内容\n[00:02.00]由 AI 工具生成\n[00:03.00]自定义制作 某某\n[00:04.00]爱你孤身走暗巷'
  assert.equal(
    native.lyricRulesStripMeta(REMOTE_JSON, text, false),
    '[00:01.00]\n[00:02.00]由 AI 工具生成\n[00:03.00]自定义制作 某某\n[00:04.00]爱你孤身走暗巷'
  )
  assert.equal(
    native.lyricRulesStripMeta(REMOTE_JSON, text, true),
    '[00:01.00]\n[00:02.00]由 AI 工具生成\n[00:03.00]\n[00:04.00]爱你孤身走暗巷'
  )
  // 默认规则下 `---` 不是占位、`自定义噪声` 不是噪声；远端规则下相反
  assert.equal(native.lyricRulesStripPlaceholders('', '[00:01.00]---\n[00:02.00]正文'), '[00:01.00]---\n[00:02.00]正文')
  assert.equal(native.lyricRulesStripPlaceholders(REMOTE_JSON, '[00:01.00]---\n[00:02.00]正文'), '[00:01.00]\n[00:02.00]正文')
  assert.equal(native.lyricRulesStripMeta('', '[00:01.00]这里有自定义噪声内容', false), '[00:01.00]这里有自定义噪声内容')
  // 远端规则下的音轨：默认制作信息不再被清，远端占位 + 远端制作信息被清
  assert.equal(
    native.lyricRulesCleanAnnotation(REMOTE_JSON, '[00:01.00]---\n[00:02.00]作 曲 : 某某\n[00:03.00]自定义制作: X\n[00:04.00]Hello'),
    '[00:01.00]\n[00:02.00]作 曲 : 某某\n[00:03.00]\n[00:04.00]Hello'
  )
})

await check('损坏规则被 Rust 拒绝：非法 JSON / 缺段抛错；空串与纯空白走默认规则', () => {
  assert.ok(native, '缺少原生模块')
  for (const bad of ['not json', '{"clean":{},"creator":{}}', '{"clean":[],"creator":{},"text":{}}', '[]']) {
    assert.throws(() => native.lyricRulesStripMeta(bad, '[00:01.00]x', false), '应拒绝规则: ' + bad)
    assert.throws(() => native.lyricRulesInspect(bad), '应拒绝规则: ' + bad)
  }
  // 三个清洗入口与 inspect 同样拒绝缺段文档
  for (const fn of [
    () => native.lyricRulesCleanAnnotation('{"clean":{},"creator":{}}', 'hello'),
    () => native.lyricRulesCleanAnnotation('not json', 'hello'),
    () => native.lyricRulesStripPlaceholders('[]', 'hello'),
    () => native.lyricRulesStripPlaceholders('{"text":[]}', 'hello')
  ]) {
    assert.throws(fn, '应拒绝损坏规则')
  }
  // 极简合法文档：缺省字段回落（mode=exact、exactCheck=40/50、split=/、replace=true）
  const sparse = '{"clean":{},"creator":{},"text":{}}'
  const report = JSON.parse(native.lyricRulesInspect(sparse))
  assert.deepEqual(report, {
    cleanFuzzy: 0,
    cleanExact: 0,
    creatorFuzzy: 0,
    creatorExact: 0,
    noise: 0,
    credit: 0,
    creditPrefix: 0,
    placeholder: 0,
    skipped: []
  })
  // 没有噪声/制作/占位规则时清洗不改动任何行
  assert.equal(native.lyricRulesStripMeta(sparse, '[00:01.00]由 AI 工具生成', true), '[00:01.00]由 AI 工具生成')
  // 纯空白 rulesJson → 默认规则
  assert.equal(native.lyricRulesStripMeta('   ', '[00:01.00]由 AI 工具生成', false), '[00:01.00]')
})

// ───────────────────────── 4) 渲染层运行时（快照 / 原生优先 / 回退） ─────────────────────────

const REMOTE_ORIGINAL = '[00:01.00]这里有自定义噪声内容\n[00:02.00]爱你孤身走暗巷\n[00:03.00]由 AI 工具生成\n[00:04.00]自定义制作 某某'
const REMOTE_TRANSLATE = '[00:01.00]---\n[00:02.00]Hello\n[00:03.00]自定义噪声\n[00:04.00]自定义制作: X'
const REMOTE_ROMAN = '[00:01.00]---\n[00:02.00]---'
const EXPECT_REMOTE = {
  original: '[00:01.00]\n[00:02.00]爱你孤身走暗巷\n[00:03.00]由 AI 工具生成\n[00:04.00]自定义制作 某某',
  translate: '[00:01.00]\n[00:02.00]Hello\n[00:03.00]\n[00:04.00]',
  roman: ''
}

await check('cleanLyricTracks：无 window.api 时回退 TS 参考实现，默认规则输出与 Rust 语义一致', async () => {
  assert.equal(typeof globalThis.window, 'undefined')
  const out = await cleanLyricTracks(TRACK_ORIGINAL, TRACK_TRANSLATE, TRACK_ROMAN)
  assert.deepEqual(out, {
    original: EXPECT_DEFAULT_ORIGINAL,
    translate: EXPECT_DEFAULT_TRANSLATE,
    roman: EXPECT_DEFAULT_ROMAN
  })
})

await check('applyLyricRulesSnapshot：仅 hash 变化时应用并自增 lyricRulesVersion；无效/缺段快照被忽略', () => {
  const v0 = lyricRulesVersion.value
  assert.equal(applyLyricRulesSnapshot(null), false)
  assert.equal(applyLyricRulesSnapshot(undefined), false)
  assert.equal(applyLyricRulesSnapshot({ hash: '', version: 1, updatedAt: 0, rules: null }), false)
  assert.equal(lyricRulesVersion.value, v0)
  assert.equal(applyLyricRulesSnapshot({ hash: 'h1', version: 2, updatedAt: 100, rules: REMOTE_RULES }), true)
  assert.equal(lyricRulesVersion.value, v0 + 1)
  assert.equal(getActiveRuleSetHash(), 'h1')
  assert.equal(activeRulesJson(), JSON.stringify(parseRuleSet(REMOTE_RULES)))
  // 同 hash 再应用：不生效、不自增
  assert.equal(applyLyricRulesSnapshot({ hash: 'h1', version: 2, updatedAt: 100, rules: REMOTE_RULES }), false)
  assert.equal(lyricRulesVersion.value, v0 + 1)
  // 缺 text 段：忽略且不改变当前规则/哈希
  assert.equal(applyLyricRulesSnapshot({ hash: 'h2', version: 3, updatedAt: 200, rules: { clean: {}, creator: {} } }), false)
  assert.equal(lyricRulesVersion.value, v0 + 1)
  assert.equal(getActiveRuleSetHash(), 'h1')
  // 新 hash：应用并再次自增
  assert.equal(applyLyricRulesSnapshot({ hash: 'h2', version: 3, updatedAt: 200, rules: REMOTE_RULES }), true)
  assert.equal(lyricRulesVersion.value, v0 + 2)
  assert.equal(getActiveRuleSetHash(), 'h2')
})

await check('cleanLyricTracks 原生优先：三次 compute 均携带当前规则 JSON（stripMeta×1 + cleanAnnotation×2，dropCredits=false），结果与 Rust 一致', async () => {
  assert.ok(native, '缺少原生模块')
  const calls = []
  globalThis.window = {
    api: {
      lyricRules: {
        compute: async (op, rulesJson, text, dropCredits) => {
          calls.push({ op, rulesJson, dropCredits })
          return nativeCompute(rulesJson, op, text, dropCredits)
        }
      }
    }
  }
  try {
    const out = await cleanLyricTracks(REMOTE_ORIGINAL, REMOTE_TRANSLATE, REMOTE_ROMAN)
    assert.deepEqual(out, EXPECT_REMOTE)
    assert.equal(calls.length, 3)
    assert.deepEqual(calls.map((c) => c.op), ['stripMeta', 'cleanAnnotation', 'cleanAnnotation'])
    for (const call of calls) {
      assert.equal(call.rulesJson, activeRulesJson())
      assert.ok(call.rulesJson.includes('自定义噪声'), 'compute 未携带远端规则')
      assert.equal(call.dropCredits, false)
    }
  } finally {
    delete globalThis.window
  }
})

await check('cleanLyricTracks 回退：原生抛错 / 旧主进程返回 null / useNative=false 时走 TS 参考实现，结果与 Rust 原生完全一致', async () => {
  const expected = EXPECT_REMOTE
  const originalWarn = console.warn
  let warned = 0
  console.warn = () => {
    warned++
  }
  try {
    // 1) 旧 .node 缺导出 → 主进程 compute 返回 null → 渲染层回退 TS，不应告警
    globalThis.window = { api: { lyricRules: { compute: async () => null } } }
    assert.deepEqual(await cleanLyricTracks(REMOTE_ORIGINAL, REMOTE_TRANSLATE, REMOTE_ROMAN), expected)
    assert.equal(warned, 0, 'compute 返回 null 属于正常降级，不应 warn')
    // 2) IPC 抛错 → 捕获并告警一次，回退 TS
    globalThis.window = {
      api: {
        lyricRules: {
          compute: async () => {
            throw new Error('IPC unavailable')
          }
        }
      }
    }
    assert.deepEqual(await cleanLyricTracks(REMOTE_ORIGINAL, REMOTE_TRANSLATE, REMOTE_ROMAN), expected)
    assert.equal(warned, 1)
    // 3) useNative=false：即使有可用 IPC 也不调用
    let called = 0
    globalThis.window = {
      api: {
        lyricRules: {
          compute: async () => {
            called++
            return 'should-not-be-used'
          }
        }
      }
    }
    assert.deepEqual(await cleanLyricTracks(REMOTE_ORIGINAL, REMOTE_TRANSLATE, REMOTE_ROMAN, { useNative: false }), expected)
    assert.equal(called, 0)
  } finally {
    console.warn = originalWarn
    delete globalThis.window
  }
})

await check('initLyricRulesSync：get() 拉取快照并应用、onUpdated 回调应用新快照、返回退订函数；无 api 时安全降级', async () => {
  let updateCb = null
  let unsubscribed = 0
  const snapA = { hash: 'sync-a', version: 1, updatedAt: 10, rules: REMOTE_RULES }
  const snapB = { hash: 'sync-b', version: 2, updatedAt: 20, rules: defaultRuleSet() }
  globalThis.window = {
    api: {
      lyricRules: {
        get: async () => snapA,
        onUpdated: (cb) => {
          updateCb = cb
          return () => {
            unsubscribed++
          }
        }
      }
    }
  }
  try {
    const v0 = lyricRulesVersion.value
    const stop = initLyricRulesSync()
    assert.equal(typeof stop, 'function')
    await Promise.resolve()
    await Promise.resolve()
    assert.equal(lyricRulesVersion.value, v0 + 1, 'get() 快照未被应用')
    assert.equal(getActiveRuleSetHash(), 'sync-a')
    assert.equal(typeof updateCb, 'function', '未订阅 onUpdated')
    // 同一快照重复推送不重复自增；新快照自增
    updateCb(snapA)
    assert.equal(lyricRulesVersion.value, v0 + 1)
    updateCb(snapB)
    assert.equal(lyricRulesVersion.value, v0 + 2)
    assert.equal(getActiveRuleSetHash(), 'sync-b')
    stop()
    assert.equal(unsubscribed, 1)
  } finally {
    delete globalThis.window
  }
  // 无 window.api（旧 preload）时返回空退订函数
  const noop = initLyricRulesSync()
  assert.equal(typeof noop, 'function')
  noop()
})

// ───────────────────────── 5) 接线静态契约 ─────────────────────────

await check('IPC / preload / 双桥 / N-API 导出：channel、类型、包装函数全部在位', () => {
  const ipc = read('src/common/types/ipc.ts')
  for (const token of [
    "LYRIC_RULES_GET: 'lyricRules:get'",
    "LYRIC_RULES_REFRESH: 'lyricRules:refresh'",
    "LYRIC_RULES_UPDATED: 'lyricRules:updated'",
    "LYRIC_RULES_COMPUTE: 'lyricRules:compute'",
    'export interface LyricRulesDocument',
    'export interface LyricRulesSnapshot',
    "export type LyricRulesComputeOp = 'stripMeta' | 'cleanAnnotation' | 'stripPlaceholders'",
    'rules: LyricRulesDocument | null',
    'compute(',
    'dropCredits?: boolean',
    'Promise<string | null>'
  ]) {
    assert.ok(ipc.includes(token), 'ipc.ts 缺少 ' + token)
  }
  const lyricSection = ipc.slice(ipc.indexOf('  lyricRules: {'), ipc.indexOf('  lyricRules: {') + 520)
  for (const method of ['get(): Promise<LyricRulesSnapshot>', 'refresh(): Promise<LyricRulesSnapshot>', 'onUpdated(cb: (snap: LyricRulesSnapshot) => void): Unsubscribe']) {
    assert.ok(lyricSection.includes(method), 'WindowApi.lyricRules 缺少 ' + method)
  }
  const preload = read('src/preload/index.ts')
  for (const token of [
    'lyricRules: {',
    '.LYRIC_RULES_GET)',
    '.LYRIC_RULES_REFRESH)',
    '.LYRIC_RULES_COMPUTE, op, rulesJson, text, dropCredits === true)',
    'ipcRenderer.on(',
    '.LYRIC_RULES_UPDATED, listener)',
    'ipcRenderer.off(',
    'LyricRulesSnapshot'
  ]) {
    assert.ok(preload.includes(token), 'preload 缺少 ' + token)
  }
  const runtime = read('src/main/native/bridge-runtime.js')
  for (const fn of [
    'nativeLyricRulesStripMeta',
    'nativeLyricRulesCleanAnnotation',
    'nativeLyricRulesStripPlaceholders',
    'nativeLyricRulesDefaultJson',
    'nativeLyricRulesInspect'
  ]) {
    assert.ok(runtime.includes("export function " + fn), 'bridge-runtime.js 缺少导出 ' + fn)
  }
  for (const name of ['lyricRulesStripMeta', 'lyricRulesCleanAnnotation', 'lyricRulesStripPlaceholders', 'lyricRulesDefaultJson', 'lyricRulesInspect']) {
    assert.ok(runtime.includes('?.' + name), 'bridge-runtime.js 未调用 ' + name)
  }
  const bridge = read('src/main/native/bridge.ts')
  for (const sig of [
    'lyricRulesStripMeta?(rulesJson: string, lrc: string, dropCredits: boolean): string',
    'lyricRulesCleanAnnotation?(rulesJson: string, text: string): string',
    'lyricRulesStripPlaceholders?(rulesJson: string, text: string): string',
    'lyricRulesDefaultJson?(): string',
    'lyricRulesInspect?(rulesJson: string): string',
    'export function nativeLyricRulesStripMeta',
    'export function nativeLyricRulesCleanAnnotation',
    'export function nativeLyricRulesStripPlaceholders',
    'export function nativeLyricRulesDefaultJson',
    'export function nativeLyricRulesInspect'
  ]) {
    assert.ok(bridge.includes(sig), 'bridge.ts 缺少 ' + sig)
  }
  const nativeLib = read('crates/aurora-native/src/lib.rs')
  for (const name of ['lyricRulesStripMeta', 'lyricRulesCleanAnnotation', 'lyricRulesStripPlaceholders', 'lyricRulesDefaultJson', 'lyricRulesInspect']) {
    assert.ok(nativeLib.includes(`#[napi(js_name = "${name}")]`), 'aurora-native 缺少导出 ' + name)
  }
  assert.ok(nativeLib.includes('lyric_rules::compile_default_rules()'), 'aurora-native 空 rulesJson 未回落默认规则')
  const coreLib = read('crates/aurora-core/src/lib.rs')
  assert.ok(coreLib.includes('pub mod lyric_rules;'), 'aurora-core 缺少 lyric_rules 模块')
  const generated = read('crates/aurora-native/index.js')
  for (const name of ['lyricRulesStripMeta', 'lyricRulesCleanAnnotation', 'lyricRulesStripPlaceholders', 'lyricRulesDefaultJson', 'lyricRulesInspect']) {
    assert.ok(generated.includes('module.exports.' + name + ' = ' + name), 'napi index.js 缺少 ' + name)
  }
})

await check('主进程 lyric-rules 模块：/app/lyricRules 增量拉取（hash/not_modified/明文回退/8s 超时）、缓存 lyric_rules.json、广播、计算通道、启动后 600ms 拉取、已注册', () => {
  const src = read('src/main/modules/lyric-rules/index.ts')
  for (const token of [
    "const CACHE_FILE = 'lyric_rules.json'",
    'const STARTUP_FETCH_DELAY_MS = 600',
    'const FETCH_TIMEOUT_MS = 8000',
    '`/app/lyricRules?hash=${encodeURIComponent(currentSnapshot.hash)}`',
    "'/app/lyricRules'",
    'allowPlaintextFallback: true',
    'timeout: FETCH_TIMEOUT_MS',
    'raw.not_modified === true',
    "String(raw.code ?? '') !== '200'",
    'sendToAllRenderers(IPC.LYRIC_RULES_UPDATED, cloneSnapshot())',
    'handle(IPC.LYRIC_RULES_GET, () => cloneSnapshot())',
    'handle(IPC.LYRIC_RULES_REFRESH, () => fetchLyricRules(false))',
    'IPC.LYRIC_RULES_COMPUTE,',
    'nativeLyricRulesStripMeta(rulesJson, text, dropCredits === true)',
    'nativeLyricRulesCleanAnnotation(rulesJson, text)',
    'nativeLyricRulesStripPlaceholders(rulesJson, text)',
    'nativeLyricRulesInspect(JSON.stringify(doc))',
    'win.webContents.once(\'did-finish-load\'',
    'renameSync(tmp, file)',
    'export function registerLyricRulesModule(): void'
  ]) {
    assert.ok(src.includes(token), 'lyric-rules 模块缺少 ' + token)
  }
  // 只在 hash 变化（或首次）时广播
  assert.ok(src.includes('const changed = parsed.hash !== currentSnapshot.hash || !currentSnapshot.rules'), '缺少变更判定')
  assert.ok(src.includes('if (changed) sendToAllRenderers('), '未变化时不应广播')
  // 启动拉取失败保持现状（silent 不抛）
  assert.ok(src.includes('if (!silent) throw error'), 'refesh 非静默应抛错')
  const index = read('src/main/modules/index.ts')
  assert.ok(index.includes("import { registerLyricRulesModule } from './lyric-rules'"), 'modules/index.ts 未导入')
  assert.ok(index.includes('registerLyricRulesModule()'), 'modules/index.ts 未注册')
  // 规则文档结构校验：交给纯函数 inspectReportAcceptable（会先 JSON.parse Rust 返回的原始 JSON 字符串）
  assert.ok(src.includes("import { inspectReportAcceptable } from './inspect'"), '未引入 inspectReportAcceptable')
  assert.ok(src.includes('inspectReportAcceptable(nativeLyricRulesInspect(JSON.stringify(doc)))'), 'inspectRules 未走 inspectReportAcceptable')
})

await check('inspectReportAcceptable：bridge 返回的原始 JSON 字符串被正确解析（E2E 冒烟回归：字符串曾直接被当对象拒绝）；null 放行、坏报告/超限拒绝', () => {
  assert.ok(native, '缺少原生模块')
  assert.equal(MAX_SKIPPED_RULE_PATTERNS, 64)
  // 旧 .node 缺导出：包装层返回 null → 只按 JSON 形状放行，不阻断远端规则
  assert.equal(inspectReportAcceptable(null), true)
  assert.equal(inspectReportAcceptable(undefined), true)
  // 真实 Rust 输出（字符串）必须被接受
  const defaultReport = native.lyricRulesInspect(native.lyricRulesDefaultJson())
  assert.equal(typeof defaultReport, 'string')
  assert.equal(inspectReportAcceptable(defaultReport), true)
  assert.equal(inspectReportAcceptable(native.lyricRulesInspect(REMOTE_JSON)), true)
  assert.equal(inspectReportAcceptable(native.lyricRulesInspect(INVALID_JSON)), true)
  // 已解析对象同样接受（幂等）
  assert.equal(inspectReportAcceptable(JSON.parse(defaultReport)), true)
  // 超限 / 缺 skipped / 非对象 / 非法 JSON 一律拒绝
  assert.equal(inspectReportAcceptable(JSON.stringify({ skipped: Array.from({ length: 64 }, () => 'p') })), true)
  assert.equal(inspectReportAcceptable(JSON.stringify({ skipped: Array.from({ length: 65 }, () => 'p') })), false)
  assert.equal(inspectReportAcceptable('{}'), false)
  assert.equal(inspectReportAcceptable('[]'), false)
  assert.equal(inspectReportAcceptable('not json'), false)
  assert.equal(inspectReportAcceptable('"str"'), false)
  assert.equal(inspectReportAcceptable(42), false)
  assert.equal(inspectReportAcceptable({ skipped: 'nope' }), false)
  // 回归守卫：旧写法（把字符串直接当 record）会拒绝真实 Rust 输出——证明上面的用例能抓住 E2E 发现的缺陷
  const legacyIsRecord = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
  assert.equal(legacyIsRecord(defaultReport), false, '旧实现把原始字符串当对象，必然拒绝')
})

await check('渲染层接入：useLyricPlayer 改用 cleanLyricTracks（旧 JS 清洗块已删除），PlayerView / DesktopLyrics 监听 lyricRulesVersion 并重载', () => {
  const player = read('src/renderer/src/composables/useLyricPlayer.ts')
  assert.ok(player.includes("import { cleanLyricTracks } from './lyricRules'"), 'useLyricPlayer 未引入 cleanLyricTracks')
  assert.ok(player.includes('const cleaned = await cleanLyricTracks(original, translate, roman)'), 'useLyricPlayer 未走 cleanLyricTracks')
  for (const legacy of ['META_CONTENT_RE', 'META_CREDIT_PREFIX_RE', 'function isMetaContent', 'function plainLyricBody', 'function stripMetaLines', 'function isAnnotationEmpty', 'function stripPlaceholderLines', 'function cleanAnnotationTrack']) {
    assert.ok(!player.includes(legacy), 'useLyricPlayer 仍残留旧 JS 清洗实现: ' + legacy)
  }
  assert.match(player, /async function loadLyric\(/, 'loadLyric 应为 async')
  assert.ok(player.includes('Promise<boolean>'), 'loadLyric 类型声明应为 Promise<boolean>')

  const view = read('src/renderer/src/views/PlayerView.vue')
  for (const token of [
    "import { initLyricRulesSync, lyricRulesVersion } from '../composables/lyricRules'",
    'hasLyric.value = await lyric.loadLyric(',
    'stopLyricRulesSync = initLyricRulesSync()',
    'stopLyricRulesSync?.()',
    'watch(lyricRulesVersion, () => {',
    'if (current.value) void loadLyric()'
  ]) {
    assert.ok(view.includes(token), 'PlayerView.vue 缺少 ' + token)
  }
  const desktop = read('src/renderer/src/desktop-lyrics/DesktopLyrics.vue')
  for (const token of [
    "import { initLyricRulesSync, lyricRulesVersion } from '../composables/lyricRules'",
    'hasLyric.value = await lyric.loadLyric(',
    'lastLyricState = state',
    'lyricRulesUnsub = initLyricRulesSync()',
    'lyricRulesUnsub?.()',
    'watch(lyricRulesVersion, () => {',
    'if (!lastLyricState) return',
    'void apply(lastLyricState)'
  ]) {
    assert.ok(desktop.includes(token), 'DesktopLyrics.vue 缺少 ' + token)
  }
  assert.match(desktop, /import \{[^}]*\bwatch\b[^}]*\} from 'vue'/, 'DesktopLyrics.vue 未导入 watch')
  // 渲染层不再自带一份独立正则表：默认表来自生成文件
  const defaults = read('src/renderer/src/lyric/lyricRulesDefaults.ts')
  assert.ok(defaults.includes('export const DEFAULT_FUZZY_RULES: string[] = ['), '缺少生成的默认规则表')
  assert.ok(defaults.includes('export const DEFAULT_CREATOR_EN: string[] = ['), '缺少生成的默认规则表')
})

console.log(`歌词净化规则（Rust lyric_rules 主算 · TS 回退 parity · 上游 /app/lyricRules 接入）：${passed} 通过，${failed} 失败`)
if (failed > 0) process.exitCode = 1
