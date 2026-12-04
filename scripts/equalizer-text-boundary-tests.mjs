// EQ 文本边界守卫：注释不得成为曲线，完整数值不得被截取或在导出时舍入。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const {
  parseExternalEqualizerText,
  parseGraphicEqText,
  parseTenBandGainList,
  serializeEqualizerApoText
} = await import(pathToFileURL(join(root, 'src/common/domain/equalizerText.ts')).href)
const { EQ_FREQUENCIES } = await import(pathToFileURL(join(root, 'src/common/domain/equalizer.ts')).href)
const { normalizeEqualizerProfile } = await import(pathToFileURL(join(root, 'src/common/types/equalizer.ts')).href)

let pass = 0
let fail = 0
function check(name, fn) {
  try {
    fn()
    pass++
  } catch (error) {
    fail++
    console.log(`  FAIL ${name} -> ${error.message}`)
  }
}

function profile(gains = EQ_FREQUENCIES.map(() => 0), meta = {}) {
  return normalizeEqualizerProfile({
    format: 'kunyin-eq',
    version: 1,
    name: '边界探针',
    author: '本地',
    bands: EQ_FREQUENCIES.map((frequency, index) => ({ frequency, gainDb: gains[index] })),
    ...meta
  })
}
function gainsOf(text) {
  return parseExternalEqualizerText(text, 'boundary.txt').bands.map((band) => band.gainDb)
}

console.log('0. 确认生产导入、导出与设置入口调用本仓库的真实编解码器...')
check('文本导入 IPC 调用 parseExternalEqualizerText', () => {
  const source = readFileSync(join(root, 'src/main/ipc/handlers/equalizer.ts'), 'utf8')
  assert.match(source, /return parseExternalEqualizerText\(text, basename\(filePath\)\)/)
  assert.match(source, /profile: readProfile\(text, filePath\)/)
})
check('文本导出 IPC 将真实序列化结果写入文件', () => {
  const source = readFileSync(join(root, 'src/main/ipc/handlers/equalizer.ts'), 'utf8')
  assert.match(source, /writeFile\(result\.filePath, serializeEqualizerApoText\(profile\), 'utf8'\)/)
})
check('设置页导入与导出入口可达', () => {
  const source = readFileSync(join(root, 'src/renderer/src/views/settings/SettingPlay.vue'), 'utf8')
  assert.match(source, /window\.api\.equalizer\.importProfile\(\)/)
  assert.match(source, /window\.api\.equalizer\.exportProfile\(currentEqualizerProfile\(\)\)/)
})

console.log('1. GraphicEQ 的行与注释边界...')
check('后续注释中的频率增益对不污染曲线', () => {
  assert.deepEqual(gainsOf('GraphicEQ: 31 0; 16000 0\n# measurement: 1000 8\n'), EQ_FREQUENCIES.map(() => 0))
})
check('行内注释中的频率增益对不污染曲线', () => {
  assert.deepEqual(gainsOf('GraphicEQ: 31 0; 16000 0 # measurement: 1000 8'), EQ_FREQUENCIES.map(() => 0))
})
check('后续其他配置行不被读作频率点', () => {
  assert.deepEqual(gainsOf('GraphicEQ: 31 0; 16000 0\nDelay: 1000 8\n'), EQ_FREQUENCIES.map(() => 0))
})
check('BOM、CRLF、末尾分号与后置 Preamp 兼容', () => {
  const parsed = parseGraphicEqText('\uFEFF# comment\r\nGraphicEQ: 31 2; 16000 2; # 1000 8\r\nPreamp: -6.125 dB # 500 9\r\n')
  assert.deepEqual(parsed.bands.map((band) => band.gainDb), EQ_FREQUENCIES.map(() => 2))
  assert.equal(parsed.preampDb, -6.125)
})
check('前置 Preamp 与独立注释仍可解析', () => {
  const parsed = parseGraphicEqText('Preamp: -6.5 dB\n# 1000 8\nGraphicEQ: 31 1; 16000 1')
  assert.equal(parsed.preampDb, -6.5)
  assert.deepEqual(parsed.bands.map((band) => band.gainDb), EQ_FREQUENCIES.map(() => 1))
})
check('空曲线不跨行吞掉后面的数值', () => {
  assert.throws(() => parseGraphicEqText('GraphicEQ:\n31 0; 16000 0'), /GraphicEQ/)
})
check('重复 GraphicEQ 配置显式报错', () => {
  assert.throws(() => parseGraphicEqText('GraphicEQ: 31 0; 16000 0\nGraphicEQ: 31 1; 16000 1'), /重复.*GraphicEQ/)
})

console.log('2. 每个频率增益点必须完整有效...')
for (const [name, curve] of [
  ['夹杂文字', '31 0; malformed; 16000 0'],
  ['增益尾部文字', '31 1oops; 16000 0'],
  ['缺失增益', '31; 16000 0'],
  ['点内三个数', '31 0 9; 16000 0'],
  ['中间空点', '31 0;;16000 0'],
  ['不完整指数', '31 1e-; 16000 0'],
  ['非十进制数', '31 0x10; 16000 0'],
  ['非有限指数', '31 1e999; 16000 0']
]) {
  check(`${name}不能被截成合法曲线`, () => {
    assert.throws(() => parseGraphicEqText(`GraphicEQ: ${curve}`), /GraphicEQ|有效数值/)
  })
}
check('重复频率仍报错', () => {
  assert.throws(() => parseGraphicEqText('GraphicEQ: 31 0; 31 1'), /频率必须严格递增/)
})
check('零频率仍报错', () => {
  assert.throws(() => parseGraphicEqText('GraphicEQ: 0 0; 16000 0'), /频率必须大于 0/)
})
check('GraphicEQ 的错误沿用实际文件行号', () => {
  assert.throws(() => parseGraphicEqText('# header\n\nGraphicEQ: 31 bad; 16000 0'), /第 3 行/)
})
check('GraphicEQ 的 Preamp 不接受数值尾部垃圾', () => {
  assert.throws(() => parseGraphicEqText('Preamp: -6 dBjunk\nGraphicEQ: 31 0; 16000 0'), /Preamp/)
})

console.log('3. 指数数值完整解析与普通十进制导出...')
check('GraphicEQ 指数频率与增益不被部分匹配', () => {
  assert.deepEqual(gainsOf('GraphicEQ: 3.1e1 1e-7; 1.6e4 -2E-7'), [1e-7, ...gainsOf('GraphicEQ: 31 0.0000001; 16000 -0.0000002').slice(1)])
  assert.equal(gainsOf('GraphicEQ: 31 -1e-7; 16000 -1e-7')[0], -1e-7)
})
check('APO 的 Preamp、Fc、Gain、Q 支持完整指数数值', () => {
  const parsed = parseExternalEqualizerText('Preamp: -6.125e0 dB\nFilter 1: ON PK Fc 1e2 Hz Gain 1e-7 dB Q 1.4e0')
  assert.equal(parsed.preampDb, -6.125)
  assert.deepEqual(parsed.filters, [{ type: 'peaking', frequency: 100, gainDb: 1e-7, q: 1.4, enabled: true }])
})
check('APO 完整数值校验拒绝不完整指数', () => {
  assert.throws(() => parseExternalEqualizerText('Filter 1: ON PK Fc 100 Hz Gain 1e- dB Q 1'), /第 1 行/)
})
check('十段增益支持指数但拒绝十六进制', () => {
  assert.equal(parseTenBandGainList('1e-7 0 0 0 0 0 0 0 0 0').bands[0].gainDb, 1e-7)
  assert.throws(() => parseTenBandGainList('0x10 0 0 0 0 0 0 0 0 0'), /有效数值/)
})
check('小数与最小正数的十段曲线导出再导入逐位相同', () => {
  const source = profile([1e-7, -1e-7, Number.MIN_VALUE, -Number.MIN_VALUE, 0, 1.23, -2.25, 12, -12, 0.00001])
  const output = serializeEqualizerApoText(source)
  assert.doesNotMatch(output, /\d[eE][+-]?\d/)
  assert.deepEqual(gainsOf(output), source.bands.map((band) => band.gainDb))
})
check('动态滤镜所有小数属性导出再导入逐位相同', () => {
  const source = profile(undefined, { filters: [{ type: 'peaking', frequency: 1e-7, gainDb: -5e-8, q: 2e-9, enabled: false }] })
  const output = serializeEqualizerApoText(source)
  assert.doesNotMatch(output, /\d[eE][+-]?\d/)
  assert.deepEqual(parseExternalEqualizerText(output).filters, source.filters)
})

console.log('4. Preamp 导出保留精度，同时保留常见两位小数格式...')
check('图形曲线的 -6.125 dB 不被舍入', () => {
  const output = serializeEqualizerApoText(profile(undefined, { preampDb: -6.125 }))
  assert.match(output, /Preamp: -6\.125 dB/)
  assert.equal(parseExternalEqualizerText(output).preampDb, -6.125)
})
check('动态滤镜的 -6.125 dB 不被舍入', () => {
  const source = profile(undefined, { preampDb: -6.125, filters: [{ type: 'peaking', frequency: 100, gainDb: 3 }] })
  assert.equal(parseExternalEqualizerText(serializeEqualizerApoText(source)).preampDb, -6.125)
})
check('最小非零 Preamp 不被舍入为零', () => {
  const output = serializeEqualizerApoText(profile(undefined, { preampDb: Number.MIN_VALUE }))
  assert.doesNotMatch(output, /\d[eE][+-]?\d/)
  assert.equal(parseExternalEqualizerText(output).preampDb, Number.MIN_VALUE)
})
check('常见 -6.5 dB 仍输出 -6.50 dB', () => {
  assert.match(serializeEqualizerApoText(profile(undefined, { preampDb: -6.5 })), /Preamp: -6\.50 dB/)
})
check('默认 Preamp 仍输出 0.00 dB', () => {
  assert.match(serializeEqualizerApoText(profile()), /Preamp: 0\.00 dB/)
})

console.log(`均衡器文本边界：${pass} 通过，${fail} 失败`)
process.exit(fail === 0 ? 0 : 1)
