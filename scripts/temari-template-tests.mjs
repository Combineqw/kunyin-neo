/**
 * Temari 密钥模板守卫测试（2026-12-20）。
 *
 * 背景：服务端 /app/key 模板升级为紧凑 AES-128-CBC（{"arch":"aes128cbc","key","iv"} 或
 * aesKey/aesIv），旧 WASM 的 tmpl_from_json 只认扁平白盒字段（ctx/state/...），
 * 遇到紧凑 JSON 返回 0 → 用户侧表现为「Temari 密钥模板无效」。
 * 本测试离线验证：
 *  1) 紧凑模板被识别并走 AES-128-CBC，解密结果与 Node 原生 AES-CBC（无填充）逐字节一致；
 *     仅解密 16 字节对齐前缀、尾部原样保留；每次调用重置 IV。
 *  2) aesKey/aesIv 附加字段、base64url、带空白/填充的 Base64 均可解析。
 *  3) 非法紧凑模板（缺 key/iv、长度不对）抛明确错误。
 *  4) 旧扁平白盒模板仍走 WASM：合成 ctx(0x8000)/state(0x2000) 可得到有效句柄并正常 close。
 *  5) 负向基线：合成紧凑 JSON 直接喂 WASM tmpl_from_json 会得 0（证明修复必须在进 WASM 前识别）。
 */
import assert from 'node:assert/strict'
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

// TEMARI_FIXTURE_ROOT 仅供 NC 负向对照指向隔离夹具；默认用真实仓库根目录。
const root = process.env.TEMARI_FIXTURE_ROOT
  ? path.resolve(process.env.TEMARI_FIXTURE_ROOT)
  : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const hook = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === './temariWasmBinary' && context.parentURL?.endsWith('/audio/temari.ts')) {
      return { url: pathToFileURL(path.join(root, 'src/main/audio/temariWasmBinary.ts')).href, shortCircuit: true }
    }
    return nextResolve(specifier, context)
  }
})
let mod
try {
  mod = await import(pathToFileURL(path.join(root, 'src/main/audio/temari.ts')).href)
} finally {
  hook.deregister()
}
const { TemariTemplate, parseCompactAesTemplate } = mod
const wasmSource = readFileSync(path.join(root, 'src/main/audio/temariWasmBinary.ts'), 'utf8')
const wasmB64 = [...wasmSource.matchAll(/'([A-Za-z0-9+/=]+)'/g)].map((m) => m[1]).join('')
const wasmModule = new WebAssembly.Module(Buffer.from(wasmB64, 'base64'))

let passed = 0
let failed = 0
function check(name, fn) {
  try {
    fn()
    passed++
    console.log('  ok   ' + name)
  } catch (error) {
    failed++
    console.log('  FAIL ' + name + ' -> ' + (error instanceof Error ? error.message : String(error)))
  }
}

function aesCbcDecryptReference(key, iv, sample) {
  const aligned = sample.length & ~15
  const out = Buffer.from(sample)
  if (aligned === 0) return out
  const decipher = createDecipheriv('aes-128-cbc', key, iv)
  decipher.setAutoPadding(false)
  const plain = Buffer.concat([decipher.update(sample.subarray(0, aligned)), decipher.final()])
  return Buffer.concat([plain, sample.subarray(aligned)])
}

function encryptCbc(key, iv, plain) {
  const aligned = plain.length & ~15
  const out = Buffer.from(plain)
  if (aligned === 0) return out
  const cipher = createCipheriv('aes-128-cbc', key, iv)
  cipher.setAutoPadding(false)
  const enc = Buffer.concat([cipher.update(plain.subarray(0, aligned)), cipher.final()])
  return Buffer.concat([enc, plain.subarray(aligned)])
}

const key = randomBytes(16)
const iv = randomBytes(16)
const keyB64 = key.toString('base64')
const ivB64 = iv.toString('base64')
const arch = process.arch === 'x64' ? 'x64' : process.arch

check('判据：temari.ts 在进 WASM 前识别紧凑模板并用 node:crypto AES-128-CBC', () => {
  const src = readFileSync(path.join(root, 'src/main/audio/temari.ts'), 'utf8')
  assert.match(src, /import \{ createDecipheriv \} from 'node:crypto'/)
  assert.match(src, /export function parseCompactAesTemplate\(json: string\)/)
  assert.match(src, /arch === 'aes128cbc'/)
  assert.match(src, /aesKey/)
  assert.match(src, /aesIv/)
})

check('arch=aes128cbc + key/iv：解密结果与 Node AES-128-CBC 一致，且往返（加密→模板解密）还原明文', () => {
  const tpl = new TemariTemplate(JSON.stringify({ arch: 'aes128cbc', key: keyB64, iv: ivB64 }))
  const plain = Buffer.alloc(64 * 3 + 7, 0)
  for (let i = 0; i < plain.length; i++) plain[i] = (i * 37 + 11) & 0xff
  const cipher = createCipheriv('aes-128-cbc', key, iv)
  cipher.setAutoPadding(false)
  const encrypted = Buffer.concat([cipher.update(plain.subarray(0, 192)), cipher.final(), plain.subarray(192)])
  const out = Buffer.from(tpl.decrypt(new Uint8Array(encrypted)))
  assert.equal(out.length, encrypted.length)
  assert.deepEqual(out.subarray(0, 192), plain.subarray(0, 192), '对齐前缀应还原为明文')
  assert.deepEqual(out.subarray(192), encrypted.subarray(192), '不足 16 字节的尾部原样保留（密文尾部）')
  assert.deepEqual(Buffer.from(tpl.decrypt(new Uint8Array(encrypted))), out, '多次调用从同一 IV 重新开始')
  const short = Buffer.from([1, 2, 3, 4, 5])
  assert.deepEqual(Buffer.from(tpl.decrypt(new Uint8Array(short))), short, '不足一块的样本原样返回')
  // 与参考实现逐字节一致
  const ref = aesCbcDecryptReference(key, iv, encrypted)
  assert.deepEqual(Buffer.from(tpl.decrypt(new Uint8Array(encrypted))), ref)
  assert.equal(tpl.decrypt(new Uint8Array(encrypted)).length, encrypted.length, '输出长度与输入一致')
  tpl.close()
  assert.throws(() => tpl.decrypt(new Uint8Array(encrypted)), /Temari 模板已关闭/)
})

check('aesKey/aesIv 附加字段、仅 key/iv、base64url 与带空白/填充的 Base64 均可解析', () => {
  const variants = [
    { arch: 'tpl-v2', ctx: 'ignored', state: 'ignored', aesKey: keyB64, aesIv: ivB64 },
    { arch: 'aes128cbc', aesKey: keyB64.replace(/=+$/, ''), aesIv: ivB64.replace(/=+$/, '') },
    { key: keyB64, iv: ivB64 },
    { arch: 'aes128cbc', key: keyB64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''), iv: ivB64 },
    { arch: 'AES128CBC', key: ` ${keyB64.slice(0, 8)}\n${keyB64.slice(8)} `, iv: ivB64 }
  ]
  const sample = randomBytes(48)
  const encryptedSample = encryptCbc(key, iv, sample)
  const expected = aesCbcDecryptReference(key, iv, encryptedSample)
  for (const variant of variants) {
    const parsed = parseCompactAesTemplate(JSON.stringify(variant))
    assert.ok(parsed && parsed.kind === 'compact', '应识别为紧凑模板: ' + JSON.stringify(Object.keys(variant)))
    const tpl = new TemariTemplate(JSON.stringify(variant))
    assert.deepEqual(Buffer.from(tpl.decrypt(new Uint8Array(encryptedSample))), expected)
    tpl.close()
  }
  assert.equal(parseCompactAesTemplate('{"ctx":"AAAA","state":"AAAA"}'), null, '白盒模板不归紧凑路径')
  assert.equal(parseCompactAesTemplate('not json'), null)
  assert.equal(parseCompactAesTemplate('[]'), null)
})

check('非法紧凑模板（缺 iv、长度不是 16 字节、非 Base64）抛明确错误而不是静默成功', () => {
  const bad = [
    { arch: 'aes128cbc', key: keyB64 },
    { arch: 'aes128cbc', key: keyB64, iv: ivB64 },
    { arch: 'aes128cbc', key: Buffer.alloc(15).toString('base64'), iv: ivB64 },
    { aesKey: keyB64, aesIv: Buffer.alloc(32).toString('base64') },
    { key: '!!!not-base64!!!', iv: ivB64 }
  ]
  // 第二项其实是合法模板，单独剔除后检查其余项
  for (const [index, variant] of bad.entries()) {
    if (index === 1) {
      const ok = parseCompactAesTemplate(JSON.stringify(variant))
      assert.equal(ok?.kind, 'compact')
      continue
    }
    let threw = null
    try {
      new TemariTemplate(JSON.stringify(variant))
    } catch (error) {
      threw = error
    }
    assert.ok(threw instanceof Error, '应抛错: ' + JSON.stringify(variant).slice(0, 60))
    assert.match(threw.message, /Temari/)
  }
})

check('旧扁平白盒模板仍走 WASM：合成 ctx(0x8000)/state(0x2000) 得到有效句柄并可关闭', () => {
  const ctx = Buffer.alloc(0x8000, 7).toString('base64')
  const state = Buffer.alloc(0x2000, 9).toString('base64')
  const tpl = new TemariTemplate(JSON.stringify({ ctx, state, rcx: '0x1', rax: '0x2', rdx: '0x3', r9: '0x4', rbp: '0x5' }))
  assert.equal(parseCompactAesTemplate(JSON.stringify({ ctx, state })), null)
  // 白盒样本走 WASM 解密（随机数据仅验证不抛错且长度保持；WASM 只解 16 字节对齐前缀）
  const sample = randomBytes(32)
  const out = tpl.decrypt(new Uint8Array(sample))
  assert.equal(out.length, 32)
  assert.equal(out instanceof Uint8Array, true)
  tpl.close()
  // 缺少 ctx/state 的普通 JSON 仍是旧错误文案
  assert.throws(() => new TemariTemplate('{"a":1}'), /Temari 密钥模板无效/)
})

check('负向基线：紧凑 JSON 直接喂 WASM tmpl_from_json 返回 0（证明必须在进 WASM 前拦截）', () => {
  // 只验证 WASM 层对紧凑形状的拒绝：这不依赖 arch，任何 x64 环境都能复现「模板无效」的根因
  const inst = new WebAssembly.Instance(wasmModule, { env: { abort: () => { throw new Error('abort') } } })
  const ex = inst.exports
  const bytes = Buffer.from(JSON.stringify({ arch: 'aes128cbc', key: keyB64, iv: ivB64 }), 'utf8')
  const ptr = 0x80000
  if (ex.memory.buffer.byteLength < ptr + bytes.length) ex.memory.grow(Math.ceil((ptr + bytes.length - ex.memory.buffer.byteLength) / 65536))
  new Uint8Array(ex.memory.buffer, ptr, bytes.length).set(bytes)
  assert.equal(ex.tmpl_from_json(ptr, bytes.length), 0, '旧 WASM 不认紧凑模板，这正是修复要绕开的路径')
  void arch
})

// NIST SP 800-38A F.2.1 AES-128-CBC 向量（16 字节 IV、无填充）：验证紧凑模板逐块解出已知明文且每次调用重置 IV。
const nistKey = Buffer.from('2b7e151628aed2a6abf7158809cf4f3c', 'hex')
const nistIv = Buffer.from('000102030405060708090a0b0c0d0e0f', 'hex')
const nistPlain = Buffer.from('6bc1bee22e409f96e93d7e117393172aae2d8a571e03ac9c9eb76fac45af8e5130c81c46a35ce411e5fbc1191a0a52eff69f2445df4f9b17ad2b417be66c3710', 'hex')
const nistCipher = (() => { const c = createCipheriv('aes-128-cbc', nistKey, nistIv); c.setAutoPadding(false); return Buffer.concat([c.update(nistPlain), c.final()]) })()
check('NIST AES-128-CBC 向量：紧凑模板解出已知明文，重复解密从同一 IV 重新开始（不串联）', () => {
  const tpl = new TemariTemplate(JSON.stringify({ arch: 'aes128cbc', key: nistKey.toString('base64'), iv: nistIv.toString('base64') }))
  const out = Buffer.from(tpl.decrypt(new Uint8Array(nistCipher)))
  assert.deepEqual(out, nistPlain)
  const again = Buffer.from(tpl.decrypt(new Uint8Array(nistCipher)))
  assert.deepEqual(again, nistPlain, '重复解密必须从同一 IV 重新开始')
  tpl.close()
})

console.log(`Temari 密钥模板（紧凑 AES-128-CBC + 白盒回退）：${passed} 通过，${failed} 失败`)

process.exit(failed === 0 ? 0 : 1)
