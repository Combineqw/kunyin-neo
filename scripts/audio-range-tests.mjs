/**
 * kunyin:// 本地文件 Range 边界守卫。
 *
 * 起因：serveLocalFile 只钳制了 end 的上界，既不校验 end >= start，也不处理 0 字节文件。
 * 实测（改动前）：Range: bytes=900-100 让 createReadStream 抛 ERR_OUT_OF_RANGE
 * （The value of "start" is out of range. It must be <= "end" (here: 100)），
 * 空文件则 end 算成 -1 同样抛错；两种情况下 protocol.handle 的回调都变成 rejected promise，
 * 请求直接失败而不是回 416 / 200，Content-Length 还会被算成负数（-49）。
 */
import assert from 'node:assert/strict'
import { register } from 'node:module'
import { pathToFileURL } from 'node:url'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const HOOKS = "export async function resolve(specifier, context, next) {\n  if (specifier === 'electron') return { url: 'stub:electron', shortCircuit: true, format: 'module' }\n  if (specifier.startsWith('.') && !/\\.[cm]?[jt]s$/.test(specifier)) {\n    try { return await next(specifier + '.ts', context) } catch {}\n  }\n  return next(specifier, context)\n}\nexport async function load(url, context, next) {\n  if (url === 'stub:electron') {\n    return {\n      format: 'module',\n      shortCircuit: true,\n      source: [\n        'export const protocol = { handle() {}, registerSchemesAsPrivileged() {} }',\n        'export const net = {}',\n        'export const session = { defaultSession: { webRequest: { onBeforeSendHeaders() {} } } }',\n        'export default { protocol, net, session }'\n      ].join(String.fromCharCode(10))\n    }\n  }\n  return next(url, context)\n}"
register('data:text/javascript,' + encodeURIComponent(HOOKS))

const { resolveLocalRange, serveLocalFile } = await import(
  pathToFileURL(join(process.cwd(), 'src/main/audio/protocol.ts')).href
)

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

section('1. resolveLocalRange 区间解析')
ok('无 Range → null（按整文件）', () => assert.equal(resolveLocalRange(null, 1000), null))
ok('bytes=0- → 整文件', () => assert.deepEqual(resolveLocalRange('bytes=0-', 1000), { start: 0, end: 999 }))
ok('bytes=0-99 → 闭区间', () => assert.deepEqual(resolveLocalRange('bytes=0-99', 1000), { start: 0, end: 99 }))
ok('bytes=100- → 到尾', () => assert.deepEqual(resolveLocalRange('bytes=100-', 1000), { start: 100, end: 999 }))
ok('bytes=0-99999 → end 钳到 size-1', () => assert.deepEqual(resolveLocalRange('bytes=0-99999', 1000), { start: 0, end: 999 }))

section('2. A-1 倒置区间必须判为不可满足（改动前抛 ERR_OUT_OF_RANGE）')
ok('bytes=900-100 → unsatisfiable', () => assert.equal(resolveLocalRange('bytes=900-100', 1000), 'unsatisfiable'))
ok('bytes=999-0 → unsatisfiable', () => assert.equal(resolveLocalRange('bytes=999-0', 1000), 'unsatisfiable'))

section('3. A-3 后缀区间必须被识别（改动前静默按整文件返回）')
ok('bytes=-500 → 末尾 500 字节', () => assert.deepEqual(resolveLocalRange('bytes=-500', 1000), { start: 500, end: 999 }))
ok('bytes=-2000 → 超长后缀钳到 0', () => assert.deepEqual(resolveLocalRange('bytes=-2000', 1000), { start: 0, end: 999 }))
ok('bytes=-0 → 不可满足', () => assert.equal(resolveLocalRange('bytes=-0', 1000), 'unsatisfiable'))

section('4. 越界与非法语法')
ok('bytes=1000- → start >= size 不可满足', () => assert.equal(resolveLocalRange('bytes=1000-', 1000), 'unsatisfiable'))
ok('bytes=999- → 最后一个字节', () => assert.deepEqual(resolveLocalRange('bytes=999-', 1000), { start: 999, end: 999 }))
ok('bytes=abc → 认不出，按整文件', () => assert.equal(resolveLocalRange('bytes=abc', 1000), null))
ok('bytes=- → 两侧都空，按整文件', () => assert.equal(resolveLocalRange('bytes=-', 1000), null))

const dir = mkdtempSync(join(tmpdir(), 'ky-range-'))
const audio = join(dir, 'a.mp3')
const empty = join(dir, 'b.mp3')
const blob = join(dir, 'c.bin')
const body = Buffer.alloc(1000)
for (let i = 0; i < 1000; i++) body[i] = i & 0xff
writeFileSync(audio, body)
writeFileSync(empty, Buffer.alloc(0))
writeFileSync(blob, body)

section('5. A-2 空文件不再抛错')
{
  const res = serveLocalFile(empty, null)
  ok('空文件无 Range → 200', () => assert.equal(res.status, 200))
  ok('空文件无 Range → Content-Length: 0', () => assert.equal(res.headers.get('content-length'), '0'))
  const res2 = serveLocalFile(empty, 'bytes=0-')
  ok('空文件带 Range → 416', () => assert.equal(res2.status, 416))
  ok('空文件带 Range → Content-Range: bytes */0', () => assert.equal(res2.headers.get('content-range'), 'bytes */0'))
}

section('6. A-1 倒置区间回 416 而不是抛错')
{
  const res = serveLocalFile(audio, 'bytes=900-100')
  ok('bytes=900-100 → 416', () => assert.equal(res.status, 416))
  ok('bytes=900-100 → Content-Range: bytes */1000', () => assert.equal(res.headers.get('content-range'), 'bytes */1000'))
  ok('bytes=900-100 → 不产生负 Content-Length', () => assert.equal(res.headers.get('content-length'), null))
}

section('7. 正常区间行为不变')
{
  const res = serveLocalFile(audio, null)
  ok('无 Range → 200', () => assert.equal(res.status, 200))
  ok('无 Range → Content-Length 1000', () => assert.equal(res.headers.get('content-length'), '1000'))
  ok('无 Range → mime audio/mpeg', () => assert.equal(res.headers.get('content-type'), 'audio/mpeg'))

  const r206 = serveLocalFile(audio, 'bytes=100-199')
  ok('bytes=100-199 → 206', () => assert.equal(r206.status, 206))
  ok('bytes=100-199 → Content-Range', () => assert.equal(r206.headers.get('content-range'), 'bytes 100-199/1000'))
  ok('bytes=100-199 → Content-Length 100', () => assert.equal(r206.headers.get('content-length'), '100'))

  const rsuffix = serveLocalFile(audio, 'bytes=-100')
  ok('bytes=-100 → 206', () => assert.equal(rsuffix.status, 206))
  ok('bytes=-100 → Content-Range 900-999', () => assert.equal(rsuffix.headers.get('content-range'), 'bytes 900-999/1000'))
}

section('8. 其它边界')
{
  ok('文件不存在 → 404', () => assert.equal(serveLocalFile(join(dir, 'nope.mp3'), null).status, 404))
  ok('未知扩展名 → application/octet-stream', () => assert.equal(serveLocalFile(blob, null).headers.get('content-type'), 'application/octet-stream'))
  ok('bytes=1000- → 416', () => assert.equal(serveLocalFile(audio, 'bytes=1000-').status, 416))
}

section('9. 响应体切片正确')
{
  const res = serveLocalFile(audio, 'bytes=100-199')
  const got = Buffer.from(await res.arrayBuffer())
  ok('bytes=100-199 实际字节数 100', () => assert.equal(got.length, 100))
  ok('bytes=100-199 内容与源文件一致', () => assert.deepEqual(got, body.subarray(100, 200)))

  const rsuffix = serveLocalFile(audio, 'bytes=-100')
  const got2 = Buffer.from(await rsuffix.arrayBuffer())
  ok('bytes=-100 实际字节数 100', () => assert.equal(got2.length, 100))
  ok('bytes=-100 内容为末尾 100 字节', () => assert.deepEqual(got2, body.subarray(900)))
}

rmSync(dir, { recursive: true, force: true })

console.log('')
console.log('音频 Range 边界：' + passed + ' 通过，' + failed + ' 失败')
if (failed > 0) process.exit(1)
