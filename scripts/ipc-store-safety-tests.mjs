/**
 * IPC / store 层安全契约测试（J-1 ~ J-5）。
 *
 * 这里断言的是「跨文件、跨层一致」的契约，单测与类型检查都覆盖不到：
 *  - J-1：歌曲流派/BPM 是一条从未被写入的死轴，任何一处残留引用都会让老库能跑、新库报错；
 *  - J-2：provider 缺失与网络失败必须向上抛，不能被伪装成「搜不到」；
 *  - J-3：QQ 扫码会话的清理只能有一个出口，否则 stop 会指向已结束的会话；
 *  - J-4：Range 后缀区间没有可用的本地偏移，按 0 记账会让影子缓存命中错位数据；
 *  - J-5：本地扫描两条路径的 skipped 必须是同一套语义，否则「跳过 N 个」无法解读。
 * 纯算法正确性由各模块自己的测试覆盖，本文件不重复实现算法。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'

const read = (rel) => readFileSync(resolve(rel), 'utf-8')
const typesRec = read('src/common/types/recommendation.ts')
const domainRec = read('src/common/domain/recommendation.ts')
const storeRec = read('src/main/store/recommendation.ts')
const dbTs = read('src/main/store/db.ts')
const libraryTs = read('src/main/store/library.ts')
const searchTs = read('src/main/ipc/handlers/search.ts')
const redirectTs = read('src/main/ipc/handlers/redirect.ts')
const accountTs = read('src/main/ipc/handlers/account.ts')
const protocolTs = read('src/main/audio/protocol.ts')
const localMusicTs = read('src/main/modules/local-music/index.ts')

const failures = []
let passed = 0
function check(name, fn) {
  try {
    fn()
    passed++
    console.log('  ok   ' + name)
  } catch (error) {
    failures.push({ name, error })
    console.log('  FAIL ' + name)
    console.log('       ' + (error instanceof Error ? error.message.split('\n')[0] : String(error)))
  }
}
function section(title) {
  console.log('\n' + title)
}
/** 从 marker 处截取到 endMarker；endMarker 缺失时退化为固定长度窗口。 */
function sliceFrom(text, marker, endMarker, fallbackLength = 4000) {
  const start = text.indexOf(marker)
  assert.ok(start > -1, 'marker not found: ' + marker)
  const end = endMarker ? text.indexOf(endMarker, start + marker.length) : -1
  return end > start ? text.slice(start, end) : text.slice(start, start + fallbackLength)
}

console.log('Running IPC / store safety contract tests...')

// —— 1. J-1：genre/bpm 死轴 —— //
section('1. J-1 歌曲流派/BPM 死轴已彻底移除')

check('song_metadata 建表语句不再声明 genre / bpm 列', () => {
  const ddl = sliceFrom(
    dbTs,
    'CREATE TABLE IF NOT EXISTS ${TABLE_SONG_METADATA}',
    'CREATE TABLE IF NOT EXISTS ${TABLE_RECOMMENDATION_CACHE}'
  )
  assert.match(ddl, /tags_json TEXT NOT NULL DEFAULT '\[\]'/, '截取到的必须是 song_metadata 建表块')
  assert.doesNotMatch(ddl, /\bgenre\b/, '建表语句里不能再有 genre 列')
  assert.doesNotMatch(ddl, /\bbpm\b/, '建表语句里不能再有 bpm 列')
})

check('不再为 genre 建索引（新库会因缺列直接报错）', () => {
  assert.doesNotMatch(dbTs, /idx_song_metadata_genre/)
  assert.doesNotMatch(dbTs, /\bgenre\b/)
  assert.doesNotMatch(dbTs, /\bbpm\b/)
})

check('推荐查询不再 SELECT genre / bpm', () => {
  const sql = sliceFrom(storeRec, '`SELECT s.song_id', 'FROM ${TABLE_SONGS} s')
  assert.match(sql, /m\.tags_json/, '截取到的必须是推荐候选查询')
  assert.doesNotMatch(sql, /m\.genre/)
  assert.doesNotMatch(sql, /m\.bpm/)
})

check('推荐行类型与返回映射不再带 genre / bpm', () => {
  const rowType = sliceFrom(storeRec, 'interface RecommendationRow', '}')
  assert.match(rowType, /is_favorite: number/)
  assert.doesNotMatch(rowType, /genre|bpm/)
  const mapping = sliceFrom(storeRec, 'return rows.flatMap', 'satisfies RecommendationSong')
  assert.match(mapping, /tags: parseTags\(/)
  assert.doesNotMatch(mapping, /genre|bpm/)
  assert.doesNotMatch(storeRec, /genre|bpm/)
})

check('RecommendationMetadata 只暴露 tags', () => {
  const iface = sliceFrom(typesRec, 'export interface RecommendationMetadata', '}')
  assert.match(iface, /tags: string\[\]/)
  assert.doesNotMatch(iface, /genre|bpm/)
  assert.doesNotMatch(typesRec, /genre|bpm/)
})

check('normalizedGenres 只从 tags 取流派轴', () => {
  const fn = sliceFrom(domainRec, 'function normalizedGenres', 'function weightedPick')
  assert.match(fn, /song\.tags\.map\(/)
  assert.doesNotMatch(fn, /song\.genre/)
  assert.doesNotMatch(fn, /song\.bpm/)
  // 旧写法把可能为 undefined 的字段塞进数组再靠类型守卫剔除，正是死轴的来源
  assert.doesNotMatch(fn, /\[song\./)
})

check('BPM 打分块已删除，相似度只剩歌手 + 标签', () => {
  const sim = sliceFrom(domainRec, 'export function getSongSimilarity', 'function similarityWeight')
  assert.doesNotMatch(sim, /bpm/i)
  const artistIdx = sim.indexOf('score += 10')
  const genreIdx = sim.indexOf('sharedGenreCount * 4')
  assert.ok(artistIdx > -1, '歌手同名权重必须还在')
  assert.ok(genreIdx > artistIdx, '标签权重必须排在歌手权重之后')
  assert.ok(sim.indexOf('return score') > genreIdx, '删掉 bpm 块后仍要返回 score')
})

check('per-genre 去重与 sharedGenreCount 语义仍基于 tags', () => {
  const daily = sliceFrom(domainRec, 'export function createDailyRecommendations', 'export function getSongSimilarity')
  assert.match(daily, /normalizedGenres\(song\)\.every/)
  assert.match(daily, /for \(const genre of normalizedGenres\(picked\)\) genreCounts\.set/)
  const sim = sliceFrom(domainRec, 'export function getSongSimilarity', 'function similarityWeight')
  assert.match(sim, /normalizedGenres\(candidate\)\.filter\(\(genre\) => seedGenres\.has\(genre\)\)/)
})

check('本地歌曲改 id 时不再搬运 genre / bpm 列', () => {
  const copy = sliceFrom(
    libraryTs,
    'INSERT OR REPLACE INTO ${TABLE_SONG_METADATA}',
    "WHERE song_id = ? AND source = 'local'"
  )
  assert.match(copy, /tags_json/)
  assert.doesNotMatch(copy, /genre|bpm/)
})

// —— 2. J-2：静默返空 —— //
section('2. J-2 provider 缺失与网络失败必须向上抛')

check('搜索不再把「音源未注册」伪装成空结果', () => {
  assert.doesNotMatch(searchTs, /result: \[\]/, 'SEARCH_SONGS 不能再返回空列表')
  assert.doesNotMatch(searchTs, /\?\? \[\]/, '热搜/搜索提示不能再 ?? [] 兜底')
  assert.doesNotMatch(searchTs, /getProvider\(source\)\?\./, '不能再用可选链静默吞掉缺失的 provider')
})

check('三处搜索入口都经同一个抛错出口，消息指明是哪个 provider', () => {
  const calls = searchTs.match(/requireProvider\(source\)/g) || []
  assert.equal(calls.length, 3, 'SEARCH_SONGS / SEARCH_HOT / SEARCH_TIP 各一次')
  const helper = sliceFrom(searchTs, 'function requireProvider', 'export function registerSearchHandlers')
  assert.match(helper, /throw new Error\(`未注册的音源 provider: \${source}`\)/)
  assert.match(helper, /if \(!provider\) throw new Error/)
})

check('redirect 不再用 .catch(() => []) 吞掉网络失败', () => {
  assert.doesNotMatch(redirectTs, /\.catch\(\(\) => \[\]\)/)
  const kg = sliceFrom(redirectTs, 'IpcChannels.REDIRECT_KG_SEARCH', 'return candidates')
  assert.match(kg, /await searchKgLyricCandidates\(/, '候选搜索必须直接 await，不得兜底成 []')
  assert.match(kg, /c\.typeBadges = await probeKgLyricTypes\(c\)/, '内容类型探测失败要冒泡')
})

// —— 3. J-3：QQ 扫码会话清理 —— //
section('3. J-3 QQ 扫码会话只有一个清理出口')

check('resetQqQrSession 是唯一的 qqStop 清空点', () => {
  const resetBody = sliceFrom(accountTs, 'function resetQqQrSession', '\n}', 400)
  assert.match(resetBody, /qqStop = null/)
  assert.match(resetBody, /qqQrcodeId = null/)
  const nullWrites = accountTs.match(/qqStop = null/g) || []
  assert.equal(nullWrites.length, 1, '「清空 qqStop」只能发生一处，否则两条路径会各自漏清')
  assert.doesNotMatch(accountTs, /qqStop\?\.\(\)/, 'stop 必须由 reset 统一调用')
})

check('stop handler 走 reset', () => {
  const stopHandler = sliceFrom(accountTs, 'IpcChannels.ACCOUNT_QQ_QR_STOP', '})', 300)
  assert.match(stopHandler, /resetQqQrSession\(\)/)
})

check('扫码自然结束（终态）也走同一个 reset', () => {
  const startHandler = sliceFrom(
    accountTs,
    'IpcChannels.ACCOUNT_QQ_QR_START',
    'IpcChannels.ACCOUNT_QQ_QR_STOP'
  )
  const calls = startHandler.match(/resetQqQrSession\(\)/g) || []
  assert.ok(calls.length >= 2, 'START 既要清上一轮，也要在终态回调里清本轮')
  assert.match(startHandler, /QQ_QR_TERMINAL_STATUSES\.has\(r\.status\)/)
  assert.match(startHandler, /qqQrcodeId === qr\.qrcodeId/, '迟到回调不得清掉下一轮会话')
})

check('终态集合覆盖成功/超时/取消/失败', () => {
  const set = sliceFrom(accountTs, 'QQ_QR_TERMINAL_STATUSES', '\n])', 300)
  for (const status of ['confirmed', 'timeout', 'refused', 'error']) {
    assert.match(set, new RegExp("'" + status + "'"), '终态必须包含 ' + status)
  }
  assert.doesNotMatch(set, /'waiting'|'scanned'/, '中间态不能触发清理')
})

// —— 4. J-4：Range 后缀区间 —— //
section('4. J-4 后缀区间不再被当成 0 偏移')

check('parseRangeStart 返回可空，未知偏移落到 null', () => {
  const fn = sliceFrom(protocolTs, 'function parseRangeStart', '/** 用 Web TransformStream')
  assert.match(fn, /function parseRangeStart\(range: string \| null\): number \| null/)
  assert.match(fn, /return m \? parseInt\(m\[1\], 10\) : null/, '匹配失败必须返回 null 而不是 0')
})

check('起始偏移正则锚定 Range 头开头，bytes=-N 天然不匹配', () => {
  const fn = sliceFrom(protocolTs, 'function parseRangeStart', '/** 用 Web TransformStream')
  assert.match(fn, /\^bytes=\(\\d\+\)-/)
})

check('旧的单头正则写法已从 protocol.ts 移除', () => {
  assert.doesNotMatch(protocolTs, /\/bytes=\(\\d\+\)-\.exec/, '不得再出现未锚定的 bytes=(\\d+)- 解析')
})

check('本地文件 Range 解析改走 resolveLocalRange，bytes=N-M 仍被识别', () => {
  const fn = sliceFrom(protocolTs, 'export function resolveLocalRange', '/** 本地文件响应')
  assert.match(fn, /\^bytes=\(\\d\*\)-\(\\d\*\)\$/, 'Range 正则必须锚定，且两侧都允许为空')
  assert.match(
    protocolTs,
    /if \(start >= size \|\| end < start\) return 'unsatisfiable'/,
    '倒置区间必须判为不可满足，而不是交给 createReadStream 抛错'
  )
  assert.match(protocolTs, /const parsed = resolveLocalRange\(range, size\)/, 'serveLocalFile 必须走统一解析')
})

check('偏移未知时不记账，Range 头仍原样转发', () => {
  const call = sliceFrom(protocolTs, 'const upstreamStart = range ? parseRangeStart(range) : 0', 'let upstream: Response')
  assert.match(call, /if \(range\) headers\['Range'\] = range/, 'Range 头必须原样转发给上游')
  assert.match(call, /if \(upstreamStart != null\) nativeRemoteStreamPlanRange\(token, upstreamStart\)/)
  const forwardIdx = call.indexOf("headers['Range'] = range")
  const planIdx = call.indexOf('nativeRemoteStreamPlanRange')
  assert.ok(forwardIdx > -1 && planIdx > forwardIdx, '先转发 Range 头，再决定是否记账')
  assert.match(call, /const shadowToken = upstreamStart != null \? token : undefined/, '偏移未知时不得写影子缓存')
})

check('tapShadowStream 只在偏移已知时启用', () => {
  assert.match(
    protocolTs,
    /else if \(effectiveStart != null\) \{\s*body = tapShadowStream\(body, effectiveStart, token\)/
  )
})

// —— 5. J-5：回退路径计数粒度 —— //
section('5. J-5 本地扫描两条路径的 skipped 语义一致')

check('Node 回退路径拆成三个计数器', () => {
  const fn = sliceFrom(
    localMusicTs,
    'export async function scanLocalSongs(',
    'export async function scanLocalSongsProgressive'
  )
  for (const name of ['skippedNonAudio', 'parseFailed', 'walkErrors']) {
    assert.ok(fn.includes('let ' + name + ' = 0'), name + ' 必须有独立计数器')
  }
  assert.match(fn, /catch \{\s*walkErrors\+\+/, '目录读取失败记 walkErrors')
  assert.match(fn, /if \(entry\.isFile\(\)\) skippedNonAudio\+\+/, '非音频文件记 skippedNonAudio')
  assert.match(fn, /parseFailed\+\+/, '解析失败记 parseFailed')
})

check('回退路径的 skipped 仍是三项之和（对外契约不变）', () => {
  const fn = sliceFrom(
    localMusicTs,
    'export async function scanLocalSongs(',
    'export async function scanLocalSongsProgressive'
  )
  assert.match(fn, /skipped: skippedNonAudio \+ parseFailed \+ walkErrors/)
})

check('返回类型同时保留 skipped 与三个分项', () => {
  const type = sliceFrom(localMusicTs, 'export type LocalScanResult', 'export type LocalScanProgress')
  for (const field of ['skipped: number', 'skippedNonAudio: number', 'parseFailed: number', 'walkErrors: number']) {
    assert.match(type, new RegExp(field.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
  }
})

check('原生路径仍以三项之和作为 skipped', () => {
  assert.match(
    localMusicTs,
    /skipped: result\.skippedNonAudio \+ result\.parseFailed \+ result\.walkErrors/
  )
})

check('三个分项字段与 native bridge 的 NativeScanResult 同名', () => {
  const bridge = read('src/main/native/bridge.ts')
  const nativeType = sliceFrom(bridge, 'export type NativeScanResult', 'export type NativeLyricLine')
  for (const name of ['skippedNonAudio', 'parseFailed', 'walkErrors']) {
    assert.match(nativeType, new RegExp(name), '原生结果必须仍暴露 ' + name)
  }
})

check('渐进式扫描同样返回三个分项（类型一致性）', () => {
  const fn = localMusicTs.slice(localMusicTs.indexOf('export async function scanLocalSongsProgressive'))
  assert.match(fn, /skipped: skippedTotal\(\)/)
  assert.match(fn, /skippedNonAudio,\s*parseFailed,\s*walkErrors/)
})

// —— 6. 边界：运行时依赖 —— //
section('6. 依赖边界')

check('依赖键仅包含构建基线、TTML 解析器和 Apple Music 音频转换工具', () => {
  const keys = (value) => Object.keys(value || {}).sort()
  const union = (pkg) => keys({ ...pkg.dependencies, ...pkg.devDependencies })
  const headPkg = JSON.parse(
    execFileSync('git', ['show', 'HEAD:package.json'], { encoding: 'utf-8', cwd: resolve('.') })
  )
  const workPkg = JSON.parse(read('package.json'))
  const expected = [...new Set([...union(headPkg), '@xmldom/xmldom', 'ffmpeg-static'])].sort()
  assert.deepEqual(union(workPkg), expected)
  assert.ok(workPkg.dependencies['@xmldom/xmldom'], '主进程下载需要运行时 XML 解析器')
  assert.equal(workPkg.dependencies['ffmpeg-static'], '5.3.0', 'Apple Music 需要打包 FFmpeg')
  const overlap = keys(workPkg.dependencies).filter((key) => keys(workPkg.devDependencies).includes(key))
  assert.deepEqual(overlap, [], '同一个包不能同时出现在 dependencies 与 devDependencies')
})

check('渲染层专用的五个包必须在 devDependencies，且主进程/preload 不 import 它们', () => {
  const workPkg = JSON.parse(read('package.json'))
  // 依据：这五个包只被 src/renderer 引用，vite 构建时已把它们内联进 out/renderer。
  // 仍留在 dependencies 会让 electron-builder 把它们连同间接依赖整包塞进 app.asar。
  const rendererOnly = [
    'gl-matrix',
    '@material/material-color-utilities',
    'music-lyric-model',
    'lodash-es',
    'qrcode'
  ]
  for (const name of rendererOnly) {
    assert.ok(
      Object.prototype.hasOwnProperty.call(workPkg.devDependencies, name),
      name + ' 必须留在 devDependencies（构建期依赖，运行期由 bundle 自带）'
    )
    assert.ok(
      !Object.prototype.hasOwnProperty.call(workPkg.dependencies, name),
      name + ' 不应再出现在 dependencies，否则会重新被打进 app.asar'
    )
  }
  const rendererImport = new RegExp(
    'from\\s+[\'"](' + rendererOnly.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|') + ')[\'"]'
  )
  for (const entry of ['src/main/index.ts', 'src/preload/index.ts']) {
    const text = read(entry)
    assert.ok(!rendererImport.test(text), entry + ' 不得直接 import 渲染层专用的包')
  }
})

if (failures.length) {
  console.error('\n' + failures.length + ' 项失败，' + passed + ' 项通过')
  for (const failure of failures) {
    console.error('\n- ' + failure.name)
    console.error('  ' + (failure.error instanceof Error ? failure.error.message : String(failure.error)))
  }
  process.exitCode = 1
} else {
  console.log('\n全部 ' + passed + ' 项契约断言通过')
}
