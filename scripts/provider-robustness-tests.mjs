import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createDeflateRaw, deflateRawSync } from 'node:zlib'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { listZipEntries, readZipEntry, readZipFile } from '../src/main/plugins/zip.ts'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const LF = String.fromCharCode(10)
const read = (rel) => readFileSync(join(ROOT, rel), 'utf8')

const MiB = 1024 * 1024
/** 必须与 src/main/plugins/zip.ts 的 MAX_ENTRY_UNCOMPRESSED 一致 */
const LIMIT = 64 * MiB

console.log('Running provider / plugin robustness tests...')

/** 造一个最小但合法的 zip（本地头 + 中央目录 + EOCD）；uncompressedSize 可故意撒谎。 */
function makeZip(files) {
  const locals = []
  const centrals = []
  let offset = 0
  for (const f of files) {
    const nameBuf = Buffer.from(f.name, 'utf8')
    const declared = f.declared === undefined ? f.size : f.declared
    const lh = Buffer.alloc(30)
    lh.writeUInt32LE(0x04034b50, 0)
    lh.writeUInt16LE(20, 4)
    lh.writeUInt16LE(0, 6)
    lh.writeUInt16LE(f.method, 8)
    lh.writeUInt32LE(0, 14) // crc32：readZipEntry 不校验，留 0
    lh.writeUInt32LE(f.data.length, 18)
    lh.writeUInt32LE(declared, 22)
    lh.writeUInt16LE(nameBuf.length, 26)
    lh.writeUInt16LE(0, 28)
    const local = Buffer.concat([lh, nameBuf, f.data])

    const ch = Buffer.alloc(46)
    ch.writeUInt32LE(0x02014b50, 0)
    ch.writeUInt16LE(20, 4)
    ch.writeUInt16LE(20, 6)
    ch.writeUInt16LE(0, 8)
    ch.writeUInt16LE(f.method, 10)
    ch.writeUInt32LE(0, 16)
    ch.writeUInt32LE(f.data.length, 20)
    ch.writeUInt32LE(declared, 24)
    ch.writeUInt16LE(nameBuf.length, 28)
    ch.writeUInt32LE(offset, 42)

    locals.push(local)
    centrals.push(Buffer.concat([ch, nameBuf]))
    offset += local.length
  }
  const cen = Buffer.concat(centrals)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(files.length, 8)
  eocd.writeUInt16LE(files.length, 10)
  eocd.writeUInt32LE(cen.length, 12)
  eocd.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, cen, eocd])
}

/** 流式压缩 totalBytes 个零字节：测试自身不持有几百 MB，压出来的条目只有几百 KB。 */
function deflateZeros(totalBytes, chunkSize = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const deflate = createDeflateRaw()
    const chunks = []
    deflate.on('data', (c) => chunks.push(c))
    deflate.on('end', () => resolve(Buffer.concat(chunks)))
    deflate.on('error', reject)
    const zero = Buffer.alloc(chunkSize)
    let written = 0
    const pump = () => {
      while (written < totalBytes) {
        const n = Math.min(chunkSize, totalBytes - written)
        written += n
        if (!deflate.write(zero.subarray(0, n))) {
          deflate.once('drain', pump)
          return
        }
      }
      deflate.end()
    }
    pump()
  })
}

function catchError(fn) {
  try {
    fn()
  } catch (err) {
    return err
  }
  return null
}

// ——— D-1 正向：正常条目仍能正确解出 ———
console.log('1. D-1 正向：1KB deflate 条目解压内容一致，且能按名取到...')
{
  const payload = Buffer.from('kunyin plugin manifest ' + 'x'.repeat(1024), 'utf8')
  const zip = makeZip([
    { name: 'manifest.json', method: 8, data: deflateRawSync(payload), size: payload.length }
  ])
  const entries = listZipEntries(zip)
  assert.equal(entries.length, 1, '中央目录应只有 1 个条目')
  assert.equal(entries[0].uncompressedSize, payload.length)
  const out = readZipEntry(zip, entries[0])
  assert.equal(out.byteLength, payload.length, '解压长度应与原文一致')
  assert.ok(out.equals(payload), '解压内容应与原文逐字节一致')
  const byName = readZipFile(zip, 'manifest.json')
  assert.ok(byName && byName.equals(payload), 'readZipFile 应能按名取到同一条目')
}

// ——— D-1 攻击面 A：声明值本身就超上限，连 zlib 都不该进 ———
console.log('2. D-1 防御：中央目录声明 200MiB 时直接拒绝，且不产生大分配...')
{
  const bomb = await deflateZeros(200 * MiB)
  const zip = makeZip([
    { name: 'bomb.js', method: 8, data: bomb, size: 200 * MiB, declared: 200 * MiB }
  ])
  const entry = listZipEntries(zip)[0]
  assert.equal(entry.uncompressedSize, 200 * MiB, '条目声明值应为 200MiB')

  const before = process.memoryUsage().arrayBuffers
  const startedAt = Date.now()
  const err = catchError(() => readZipEntry(zip, entry))
  const elapsed = Date.now() - startedAt
  const grew = process.memoryUsage().arrayBuffers - before

  assert.ok(err, '声明值超上限时必须抛错')
  assert.ok(err.message.indexOf('过大') >= 0, '错误信息应说明条目过大，实际：' + err.message)
  // 依据：这一层在 inflateRaw 之前返回，正常时 arrayBuffers 增量接近 0；
  // 若漏掉该判断，200MiB 解压结果会被真的分配出来（增量约 200MiB）。
  assert.ok(grew < 16 * MiB, '不应分配解压结果，实际 arrayBuffers 增长 ' + grew + ' 字节')
  assert.ok(elapsed < 2000, '应在 2s 内返回，实际 ' + elapsed + 'ms')
  console.log('   声明 200MiB → 拒绝，耗时 ' + elapsed + 'ms，arrayBuffers 增长 ' + grew + ' 字节')
}

// ——— D-1 攻击面 B：声明值撒谎（1KB），真实解压 200MiB ———
console.log('3. D-1 防御：声明值谎报 1KB、实际解出 200MiB 时被 maxOutputLength 拦下...')
{
  const bomb = await deflateZeros(200 * MiB)
  const zip = makeZip([{ name: 'liar.js', method: 8, data: bomb, size: 200 * MiB, declared: 1024 }])
  const entry = listZipEntries(zip)[0]
  assert.equal(entry.uncompressedSize, 1024, '条目声明值应为 1KB（谎报）')

  const before = process.memoryUsage().arrayBuffers
  const startedAt = Date.now()
  const err = catchError(() => readZipEntry(zip, entry))
  const elapsed = Date.now() - startedAt
  const grew = process.memoryUsage().arrayBuffers - before

  assert.ok(err, '声明值撒谎时必须抛错')
  // 依据：有 maxOutputLength 时 zlib 在 64MiB 处中止并抛 ERR_BUFFER_TOO_LARGE；
  // 没有它则会先把 200MiB 全部分配出来，再由「解压后大小不符」报错（code 为 undefined）。
  assert.equal(err.code, 'ERR_BUFFER_TOO_LARGE', '应由 zlib 的 maxOutputLength 中止，实际：' + err.message)
  assert.ok(
    grew < LIMIT + 32 * MiB,
    '分配应被限制在上限附近（<' + (LIMIT + 32 * MiB) + '），实际增长 ' + grew + ' 字节'
  )
  assert.ok(elapsed < 5000, '应在 5s 内返回，实际 ' + elapsed + 'ms')
  console.log('   谎报 1KB / 实际 200MiB → 拦下，耗时 ' + elapsed + 'ms，arrayBuffers 增长 ' + grew + ' 字节')
}

// ——— D-2：单条坏记录不能带走整份清单（源码不变量） ———
// readRepos 依赖 electron 的 app.getPath（core/paths.ts），纯 node 跑不起来，
// 故按任务允许的方式做源码级不变量断言。
console.log('4. D-2：readRepos 逐条 try/catch，坏记录只跳过自己...')
{
  const src = read('src/main/plugins/repos.ts')
  const start = src.indexOf('export async function readRepos')
  assert.ok(start > 0, '应能定位 readRepos')
  const fn = src.slice(start, src.indexOf(LF + '}', start))

  assert.equal(src.indexOf('.filter(isRepoRecord).map('), -1, '不应再保留 filter().map() 一次性链')
  const loopStart = fn.indexOf('raw.forEach((item, index)')
  assert.ok(loopStart > 0, '应逐条遍历（带下标便于报错）')
  const tryIdx = fn.indexOf('try {', loopStart)
  const normIdx = fn.indexOf('normalizeRepoUrl(item.url)', loopStart)
  const catchIdx = fn.indexOf('} catch', loopStart)
  assert.ok(tryIdx > loopStart && tryIdx < normIdx, 'normalizeRepoUrl 必须位于逐条 try 内')
  assert.ok(catchIdx > normIdx, '同一层必须有 catch 接住单条坏记录')
  assert.ok(fn.indexOf('console.warn(', catchIdx) > catchIdx, '坏记录应留下一条 warn')
  assert.ok(fn.indexOf('out.push(', loopStart) > loopStart, '好记录应照常收集')
  // 外层兜底仍在：文件不存在/JSON 损坏仍返回 []
  const outerCatch = fn.indexOf('} catch {')
  assert.ok(outerCatch > catchIdx, '外层 try/catch 必须保留')
  assert.ok(fn.indexOf('return []', outerCatch) > outerCatch, '外层仍返回 []')
}

// ——— D-3：QQ 两个兜底分支必须过 Array.isArray ———
console.log('5. D-3：QQ search / searchPlaylist 的兜底分支都经过 asArray...')
{
  const src = read('src/main/providers/qq/index.ts')
  assert.ok(src.indexOf('function asArray<T>(value: unknown): T[]') > 0, '应存在 asArray 工具函数')
  assert.ok(
    src.indexOf('return Array.isArray(value) ? (value as T[]) : []') > 0,
    'asArray 必须基于 Array.isArray'
  )

  const lines = src.split(LF)
  const songLine = lines.filter((l) => l.indexOf('data.body?.song?.list') >= 0)
  const playlistLine = lines.filter((l) => l.indexOf('data.body?.songlist?.list') >= 0)
  assert.equal(songLine.length, 1, '应只有一处 data.body?.song?.list')
  assert.equal(playlistLine.length, 1, '应只有一处 data.body?.songlist?.list')
  assert.ok(songLine[0].indexOf('asArray<any>(') >= 0, 'song 兜底必须包 asArray：' + songLine[0].trim())
  assert.ok(
    playlistLine[0].indexOf('asArray<any>(') >= 0,
    'songlist 兜底必须包 asArray：' + playlistLine[0].trim()
  )
  assert.equal(src.indexOf('?? []).map'), -1, '不应保留 (… ?? []).map 这种非数组兜底')
}

// ——— D-4：getArtistSongs 不得再用恒真的 more 声明还有下一页 ———
console.log('6. D-4：wy.getArtistSongs 不再把 json.more 当 hasNext...')
{
  const src = read('src/main/providers/wy/index.ts')
  const start = src.indexOf('async getArtistSongs(')
  assert.ok(start > 0, '应能定位 getArtistSongs')
  const fn = src.slice(start, src.indexOf('supportsArtistAlbums', start))

  assert.equal(fn.indexOf('json.more'), -1, '不得再用 json.more 作为 hasNext')
  // 该函数里注释也写了「恒定 hasNext: false」，必须锚到真正的 return 语句。
  assert.match(fn, /return \{ source: 'wy', hasNext: false,/, 'hasNext 必须恒定 false（该接口无法翻页）')
  assert.ok(fn.indexOf('/api/v1/artist/top/song') > 0, '接口路径应保持不变')
}

// ——— D-5：封面回填按 hash 查表，不再按下标 ———
console.log('7. D-5：kg.fetchCovers 按 hash 建表回填封面...')
{
  const src = read('src/main/providers/kg/index.ts')
  const start = src.indexOf('private async fetchCovers(')
  assert.ok(start > 0, '应能定位 fetchCovers')
  const fn = src.slice(start)

  assert.equal(fn.indexOf('items[i]'), -1, '不得再按下标回填 items[i]')
  assert.equal(fn.indexOf('(d: any, i: number)'), -1, '不应再带下标遍历响应')
  assert.ok(fn.indexOf('new Map<string, string>()') > 0, '应建立 hash → 封面 的 Map')
  assert.ok(fn.indexOf('covers.set(hash,') > 0, '响应侧应按 hash 写入')
  assert.ok(fn.indexOf('covers.get(it.hash') > 0, '请求侧应按 it.hash 查询')
  assert.ok(fn.indexOf('if (!Array.isArray(data)) return') > 0, 'data 不是数组时应直接返回')
}

console.log('All provider / plugin robustness tests passed successfully!')
