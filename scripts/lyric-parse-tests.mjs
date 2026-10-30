#!/usr/bin/env node
/**
 * kunyin-neo 歌词解析回归测试。
 *
 * 运行： node --experimental-strip-types scripts/lyric-parse-tests.mjs
 *
 * 覆盖批次 P 修掉的歌词缺陷：
 * P-1 parseKrc 只从 <...> 内取正文，标签外文本与整行无标签的行全丢；
 * P-2 音译行判据过宽，英文唱词的整行 <0,0> 占位被当音译吞掉；
 * P-3 重复时间戳按「首行译文、次行主唱词」硬编码，主唱词与译文互换；
 * P-4 多语种译文串进同一数组，按行号对齐时整体错行。
 */
import assert from 'node:assert/strict'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { register } from 'node:module'

const HERE = dirname(fileURLToPath(import.meta.url))
const SRC = join(HERE, '..', 'src', 'main')

// 源码用无扩展名相对导入（'./qqDes'），Node ESM 不认，注册钩子补 .ts 后再动态 import。
const HOOKS = [
  'export async function resolve(specifier, context, next) {',
  '  try {',
  '    return await next(specifier, context)',
  '  } catch (e) {',
  "    if (specifier.startsWith('.') && !/\\.[cm]?[jt]s$/.test(specifier)) {",
  "      return next(specifier + '.ts', context)",
  '    }',
  '    throw e',
  '  }',
  '}'
].join('\n')
register('data:text/javascript,' + encodeURIComponent(HOOKS))

function load(rel) {
  return import(pathToFileURL(join(SRC, rel)).href)
}
let passed = 0
let failed = 0
function ok(name) {
  passed++
  console.log(`  ok ${passed} - ${name}`)
}
function section(title) {
  console.log(`\n# ${title}`)
}
function lines(s) {
  return s ? s.split('\n') : []
}
function bodyOf(line) {
  return line.replace(/^\[[^\]]*\]/, '')
}
function b64(obj) {
  return Buffer.from(JSON.stringify(obj), 'utf-8').toString('base64')
}

const { parseKrc, parseKuwo, parseTxQrc, parseYrc } = await load('crypto/lyric.ts')

section('P-1 parseKrc 不再丢正文')

{
  // 整行没有任何逐字标签：旧实现 textContent 为空，只留一个空壳时间戳。
  const r = parseKrc('[2000,500]这一行没有逐字标签')
  assert.equal(bodyOf(lines(r.lrc)[0]), '这一行没有逐字标签')
  ok('整行无逐字标签时保留正文')
}
{
  // 两字段标签 <off,dur>：旧正则要求三字段，整行匹配不到。
  const r = parseKrc('[2000,500]<0,500>两字段')
  assert.equal(bodyOf(lines(r.lrc)[0]), '两字段')
  ok('两字段标签 <off,dur> 保留正文')
}
{
  // 首个标签之前的文本不在任何 <...> 匹配里，旧实现直接丢掉。
  const r = parseKrc('[2000,500]前段<0,300,0>后段')
  assert.equal(bodyOf(lines(r.lrc)[0]), '前段后段')
  ok('首个标签之前的文本不丢')
}
{
  // 无标签行的 char 轨必须回落正文，否则下游按 char 判「有逐字」恒真。
  const r = parseKrc('[2000,500]只有正文')
  assert.ok(!/<\d{2}:\d{2}\.\d{3}>/.test(r.char), 'char 轨不应含逐字时间标签')
  ok('无逐字标签时 char 轨不含伪造的逐字时间')
}

section('P-2/P-3 parseKuwo 主唱词与音译判定')

{
  // 主唱词带逐字标签、译文不带：主轨必须是主唱词，译文进 trans。
  const r = parseKuwo(
    '[00:01.00]<0,300>He<300,300>llo\n[00:01.00]你好\n[00:02.00]<0,300>Wo<300,300>rld\n[00:02.00]世界'
  )
  assert.deepEqual(lines(r.lrc).map(bodyOf), ['Hello', 'World'])
  assert.deepEqual(lines(r.trans).map(bodyOf), ['你好', '世界'])
  ok('重复时间戳按逐字标签判主唱词，译文进 trans')
}
{
  // 译文挂到自己这一对的主行：首对译文不能丢（旧实现挂给「上一条主行」，首对无上一条）。
  const r = parseKuwo('[00:01.00]<0,300>He<300,300>llo\n[00:01.00]你好')
  assert.equal(bodyOf(lines(r.trans)[0]), '你好')
  ok('第一对译文不再丢失')
}
{
  // 英文唱词整行给 <0,0> 占位（只有一个标签），不是逐音节音译，必须留在主轨。
  const r = parseKuwo('[00:01.00]<0,300>言<300,300>字\n[00:02.00]<0,0>La la\n[00:03.00]<0,300>三<300,300>行')
  assert.deepEqual(lines(r.lrc).map(bodyOf), ['言字', 'La la', '三行'])
  ok('整行 <0,0> 占位的英文唱词不被当音译吞掉')
}
{
  // 全英文歌：旧实现每一行都被判音译且无上一条主行，整首丢失。
  const r = parseKuwo('[00:01.00]<0,0>Hello\n[00:02.00]<0,0>World')
  assert.deepEqual(lines(r.lrc).map(bodyOf), ['Hello', 'World'])
  ok('全英文歌不再整首丢失')
}
{
  // 真音译是逐音节一个标签，仍要挂回上一主行并生成逐字音译。
  const r = parseKuwo('[00:01.00]<0,300>言<300,300>字\n[00:02.00]<0,0>yan <0,0>zin')
  assert.deepEqual(lines(r.lrc).map(bodyOf), ['言字'])
  assert.equal(bodyOf(lines(r.roma)[0]), 'yan zin')
  assert.ok(/<\d{2}:\d{2}\.\d{3}>yan/.test(r.chroma), 'chroma 应含逐字音译')
  ok('逐音节标签仍识别为音译并生成 chroma')
}

section('P-4 parseKrcLanguage 多语种译文不串轨')

{
  // type 1 与 type 3 是两种语言的译文。旧实现把它们串进同一数组：第一语种只有 1 行时，
  // 第二语种的行顶到索引 1，被第 2 句歌词当成自己的译文吃掉。必须让「译文行数 < 歌词行数」
  // 才能暴露——parseKrc 的附加轨是 if (idx < transList.length) 才 push，多余的尾部永远不显形。
  const lang = b64({
    content: [
      { type: 0, lyricContent: [['y', 'a', 'n']] },
      { type: 1, lyricContent: [['你', '好']] },
      { type: 3, lyricContent: [['h', 'e', 'l', 'l', 'o']] }
    ]
  })
  const r = parseKrc(`[language:${lang}]\n[1000,500]<0,300>言<300,200>字\n[2000,500]<0,300>三<300,200>行`)
  assert.equal(lines(r.lrc).length, 2)
  assert.equal(lines(r.trans).length, 1, '第二语种的译文不得被第 2 句吃掉')
  assert.equal(bodyOf(lines(r.trans)[0]), '你好')
  ok('多语种译文只取第一个非 0 类型，不顶到后续行')
}

section('附加轨与主轨逐行对齐')

{
  // 有语言头时附加轨按行索引 1:1，行数必须与主轨相同，否则下游按索引对齐会整体错行。
  const lang = b64({
    content: [
      { type: 0, lyricContent: [['y', 'a', 'n'], ['z', 'i']] },
      { type: 1, lyricContent: [['你', '好'], ['世', '界']] }
    ]
  })
  const r = parseKrc(`[language:${lang}]\n[1000,500]<0,300>言<300,200>字\n[2000,500]<0,300>三<300,200>行`)
  assert.equal(lines(r.lrc).length, 2)
  assert.equal(lines(r.trans).length, 2)
  assert.equal(lines(r.roma).length, 2)
  assert.deepEqual(lines(r.trans).map(bodyOf), ['你好', '世界'])
  ok('有语言头时附加轨与主轨逐行对齐')
}
{
  // 没有语言头时附加轨必须是空串：空壳行会让 `if (r.trans)` 之类的存在性判断恒真。
  const r = parseKrc('[1000,500]<0,300>言<300,200>字')
  assert.equal(r.trans, '')
  assert.equal(r.roma, '')
  assert.equal(r.phonetic, '')
  ok('无语言头时附加轨为空串而不是空壳行')
}

section('未改动的格式仍正常')

{
  const r = parseTxQrc('[1000,500](0,300)你(300,200)好')
  assert.ok(r.lrc.includes('你好'), 'QRC 行级轨应含完整正文')
  ok('parseTxQrc 仍输出行级正文')
}
{
  const r = parseYrc('[1000,500](0,300,0)你(300,200,0)好')
  assert.ok(r.lyric.includes('你'), 'YRC 行级轨应含正文')
  ok('parseYrc 仍输出行级正文')
}

console.log(`\n全部通过（${passed} 项）`)
