// 均衡器文本导出的往返守卫。
// 回归：只带 bands 的十段图形预设导出 .txt 时曾经只写 Preamp 一行，
// 文件再导入会把整条曲线读成 0 dB，用户看不到任何报错。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')

const {
  parseEqualizerApoText,
  parseExternalEqualizerText,
  parseGraphicEqText,
  parseTenBandGainList,
  serializeEqualizerApoText
} = await import(pathToFileURL(join(root, 'src', 'common', 'domain', 'equalizerText.ts')).href)
const { EQ_FREQUENCIES } = await import(pathToFileURL(join(root, 'src', 'common', 'domain', 'equalizer.ts')).href)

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

function bandsOnly(gains, meta = {}) {
  return {
    format: 'kunyin-eq',
    version: 1,
    name: '图形预设',
    author: '本地',
    source: 'local',
    ...meta,
    bands: EQ_FREQUENCIES.map((frequency, index) => ({ frequency, gainDb: gains[index] }))
  }
}

console.log('0. 确认测的是本仓库的实现...')
check('序列化函数源码含 GraphicEQ 分支', () => {
  const text = readFileSync(join(root, 'src', 'common', 'domain', 'equalizerText.ts'), 'utf8')
  assert.match(text, /GraphicEQ: \$\{curve\}/)
})
check('文本路由优先把 GraphicEQ 交给图形解析器', () => {
  const profile = parseExternalEqualizerText('GraphicEQ: 31 1.5; 16000 -1.5', 'x.txt')
  assert.equal(profile.bands[0].gainDb, 1.5)
  assert.equal(profile.bands[9].gainDb, -1.5)
})

console.log('1. 十段图形预设导出再导入不丢曲线...')
// 第一对相邻增益（7 -> 1.23）在 IEEE754 下满足 7 + (1.23 - 7) * 1 !== 1.23，
// 所以这组数据能证明「精确命中取原点」确实在起作用，而不是碰巧相等。
const gains = [7, 1.23, 5.5, 0, -1.25, 2, -3.75, 1, 4.5, -6]
const graphicText = serializeEqualizerApoText(bandsOnly(gains))
check('导出文本含 GraphicEQ 行', () => {
  assert.match(graphicText, /^GraphicEQ: /m)
})
check('导出文本不止两行（旧缺陷只有标题与 Preamp）', () => {
  assert.ok(graphicText.trimEnd().split('\n').length >= 3, '实际 ' + graphicText.trimEnd().split('\n').length + ' 行')
})
check('再导入后十个频段增益逐位相同', () => {
  const back = parseExternalEqualizerText(graphicText, 'roundtrip.txt')
  assert.deepEqual(
    back.bands.map((band) => band.gainDb),
    gains
  )
})
check('再导入后频点仍是固定的十段', () => {
  const back = parseExternalEqualizerText(graphicText, 'roundtrip.txt')
  assert.deepEqual(
    back.bands.map((band) => band.frequency),
    [...EQ_FREQUENCIES]
  )
})
check('再导入后没有凭空多出动态滤镜', () => {
  const back = parseExternalEqualizerText(graphicText, 'roundtrip.txt')
  assert.equal(back.filters?.length ?? 0, 0)
})

console.log('2. Preamp 一起往返...')
const preampText = serializeEqualizerApoText(bandsOnly(gains, { preampDb: -6.5 }))
check('导出文本含 Preamp -6.50 dB', () => {
  assert.match(preampText, /Preamp: -6\.50 dB/)
})
check('再导入读到 -6.5', () => {
  const back = parseExternalEqualizerText(preampText, 'roundtrip.txt')
  assert.equal(back.preampDb, -6.5)
})
check('没有 Preamp 行时 preampDb 为 undefined', () => {
  const back = parseGraphicEqText('GraphicEQ: 31 1; 16000 -1', 'x.txt')
  assert.equal(back.preampDb, undefined)
})

console.log('3. 带动态滤镜的 APO 预设行为不变...')
const apoText = [
  '# AutoEq',
  'Preamp: -5.25 dB',
  'Filter 1: ON PK Fc 100 Hz Gain 3 dB Q 1.41',
  'Filter 2: OFF LSC Fc 80 Hz Gain 2.5 dB',
  'Filter 3: ON HSC Fc 8000 Hz Gain -2 dB Q 0.7'
].join('\n')
const apoProfile = parseEqualizerApoText(apoText, 'headphones.txt')
const apoOut = serializeEqualizerApoText(apoProfile)
check('有滤镜时不写 GraphicEQ 行', () => {
  assert.doesNotMatch(apoOut, /GraphicEQ:/)
})
check('有滤镜时三条 Filter 行原样保留', () => {
  assert.match(apoOut, /Filter 1: ON PK Fc 100 Hz Gain 3 dB Q 1\.41/)
  assert.match(apoOut, /Filter 2: OFF LSC Fc 80 Hz Gain 2\.5 dB/)
  assert.match(apoOut, /Filter 3: ON HSC Fc 8000 Hz Gain -2 dB Q 0\.7/)
})
check('有滤镜时滤镜链往返完全一致', () => {
  assert.deepEqual(parseEqualizerApoText(apoOut, 'rt.txt').filters, apoProfile.filters)
})

console.log('4. 十段增益列表的单位词...')
check('「3.5 dB」这类带单位写法不再被算成 20 个数值', () => {
  const profile = parseTenBandGainList(gains.map((gain) => gain + ' dB').join(', '), 'ten.txt')
  assert.deepEqual(
    profile.bands.map((band) => band.gainDb),
    gains
  )
})
check('不带单位仍然可用', () => {
  const profile = parseTenBandGainList('0, 1, 2, 3, 4, 5, 6, 7, 8, 9', 'ten.txt')
  assert.equal(profile.bands[9].gainDb, 9)
})
check('紧贴数字的单位（3.5dB）仍然可用', () => {
  const profile = parseTenBandGainList(gains.map((gain) => gain + 'dB').join(' '), 'ten.txt')
  assert.deepEqual(
    profile.bands.map((band) => band.gainDb),
    gains
  )
})
check('真的多给一个数值仍然报错', () => {
  assert.throws(() => parseTenBandGainList('0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10', 'ten.txt'), /必须包含 10 个数值/)
})

console.log('5. 精确频点不做插值...')
check('每个频点单独取点都能逐位还原', () => {
  for (const [index, frequency] of EQ_FREQUENCIES.entries()) {
    // 邻点取 7、目标取 1.23：不精确命中就会插值出 1.2300000000000004。
    const text = 'GraphicEQ: ' + EQ_FREQUENCIES.map((f) => f + ' ' + (f === frequency ? '1.23' : '7')).join('; ')
    const profile = parseGraphicEqText(text, 'p.txt')
    assert.equal(profile.bands[index].gainDb, 1.23, frequency + ' Hz 处取到 ' + profile.bands[index].gainDb)
  }
})
check('点之间仍然按对数频率插值（500 Hz 处为两端中点附近的线性插值）', () => {
  const profile = parseGraphicEqText('GraphicEQ: 250 0; 1000 10', 'p.txt')
  const value = profile.bands.find((band) => band.frequency === 500).gainDb
  const expected = (Math.log(500) - Math.log(250)) / (Math.log(1000) - Math.log(250))
  assert.ok(Math.abs(value - expected * 10) < 1e-9, '实际 ' + value)
})

console.log('均衡器文本往返：' + pass + ' 通过，' + fail + ' 失败')
process.exit(fail === 0 ? 0 : 1)
