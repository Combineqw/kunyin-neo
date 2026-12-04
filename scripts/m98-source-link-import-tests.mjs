// Test the production source-link service with controlled HTTP responses and the
// real .node LX engine. Only isolated temporary registries are read or written.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import { createRequire, registerHooks, stripTypeScriptTypes } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = path.resolve(process.env.M98_FIXTURE_ROOT || process.cwd())
const nativeRoot = path.resolve(process.env.M98_NATIVE_ROOT || process.cwd())
const filename = (relative) => path.join(root, relative)
const urlOf = (relative) => pathToFileURL(filename(relative)).href
const production = [
  'src/main/sources/service.ts',
  'src/main/sources/httpCodec.ts',
  'src/common/constants.ts'
].map(filename)
const loaded = new Set()
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@common')
      return { url: urlOf('src/common/constants.ts'), shortCircuit: true }
    if (specifier === './httpCodec' && context.parentURL?.endsWith('/sources/service.ts'))
      return { url: urlOf('src/main/sources/httpCodec.ts'), shortCircuit: true }
    return nextResolve(specifier, context)
  },
  load(url, context, nextLoad) {
    if (!url.endsWith('.ts')) return nextLoad(url, context)
    const file = path.resolve(fileURLToPath(url))
    assert.ok(production.includes(file), 'unexpected production module: ' + file)
    loaded.add(file)
    return {
      format: 'module',
      source: stripTypeScriptTypes(fs.readFileSync(file, 'utf8'), { mode: 'transform' }),
      shortCircuit: true
    }
  }
})

const temporary = await fsp.mkdtemp(path.join(os.tmpdir(), 'kunyin-source-link-'))
const token = 'M98_QUERY_SECRET_9f134a'
const credential = 'M98_PASSWORD_SECRET_481c'
const secretUrl = `https://example.invalid/api/script/lx?key=${token}`
const lxScript = `/**
 * @name M98 直链 LX 测试
 * @version 1.0
 */
lx.on(lx.EVENT_NAMES.request, async ({source,action,info}) => {
  await Promise.resolve()
  if(source!=='kg'||action!=='musicUrl'||info.type!=='128k') throw Error('M98 request mismatch')
  return 'https://example.invalid/audio/'+info.musicInfo.hash+'.mp3'
})
lx.send(lx.EVENT_NAMES.inited,{sources:{kg:{type:'music',actions:['musicUrl'],qualitys:['128k']}}})
`
const manifest = (id = 'm98-fixture') => ({
  schemaVersion: 1,
  id,
  name: 'M98 HTTP 测试源',
  version: '1.0',
  endpoint: 'https://example.invalid/resolve',
  sources: ['kg', 'kw', 'qq', 'wy', 'qqc', 'joox']
})
const song = {
  type: 'kg',
  id: 0,
  hash: 'fixture-hash',
  title: '测试歌曲',
  artist: '测试歌手',
  album: '测试专辑',
  cover: '',
  duration: 187000,
  qualities: { '128k': { id: '128k', name: '普通', filesize: 1234 } }
}

let sequence = 0
let pass = 0
let fail = 0
let inspectCalls = 0
let resolveCalls = 0
async function check(name, work) {
  try {
    await work()
    pass++
    console.log('  ok   ' + name)
  } catch (error) {
    fail++
    console.log('  FAIL ' + name + ' -> ' + (error instanceof Error ? error.stack : error))
  }
}
async function readRegistry(holder) {
  try {
    return await fsp.readFile(holder.filePath)
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
}
function noSecrets(value) {
  assert.doesNotMatch(String(value), new RegExp(`${token}|${credential}`))
  assert.doesNotMatch(String(value), /https:\/\/example\.invalid|key=/)
}
async function rejected(work, pattern) {
  let reason
  await assert.rejects(work, (error) => {
    assert.ok(error instanceof Error)
    reason = error.message
    if (pattern) assert.match(reason, pattern)
    noSecrets(reason)
    return true
  })
  return reason
}
async function unchanged(holder, work) {
  const state = await holder.service.list()
  const bytes = await readRegistry(holder)
  await work()
  assert.deepEqual(await holder.service.list(), state, 'failed operation changed public state')
  assert.deepEqual(await readRegistry(holder), bytes, 'failed operation changed registry bytes')
}

try {
  const require = createRequire(import.meta.url)
  const native = require(
    path.join(nativeRoot, 'crates/aurora-native/aurora-native.win32-x64-msvc.node')
  )
  const { CustomSourceService } = await import(urlOf('src/main/sources/service.ts'))
  const makeService = (
    fetchImpl = async () => {
      throw new Error('unexpected network')
    }
  ) => {
    const holder = {
      filePath: path.join(temporary, `registry-${++sequence}.json`),
      fetchImpl,
      requests: []
    }
    holder.service = new CustomSourceService({
      filePath: () => holder.filePath,
      fetch: async (address, init) => {
        holder.requests.push({ address, init })
        return holder.fetchImpl(address, init)
      },
      inspect: (script) => {
        inspectCalls++
        const result = native.lxSourceInspect(script)
        assert.ok(result instanceof Promise, 'inspection must use the real asynchronous N-API')
        return result
      },
      resolveScript: (script, platform, info, quality) => {
        resolveCalls++
        const result = native.lxSourceResolve(script, platform, JSON.stringify(info), quality)
        assert.ok(result instanceof Promise, 'resolution must use the real asynchronous N-API')
        return result
      }
    })
    return holder
  }
  const seed = async (holder) => {
    holder.fetchImpl = async () => Response.json(manifest())
    await holder.service.importUrl('https://example.invalid/seed.json')
  }

  await check('生产 service 与真实异步 LX N-API 被加载，初始无自定义源', async () => {
    for (const file of production) assert.ok(loaded.has(file), file)
    assert.equal(typeof native.lxSourceInspect, 'function')
    assert.equal(typeof native.lxSourceResolve, 'function')
    assert.deepEqual(await makeService().service.list(), {
      revision: 0,
      activeId: null,
      items: []
    })
  })

  await check('无后缀 script/lx 链接按内容导入并真实初始化、解析播放地址', async () => {
    const holder = makeService(
      async () => new Response(lxScript, { headers: { 'Content-Type': 'application/javascript' } })
    )
    const state = await holder.service.importUrl(secretUrl)
    assert.equal(state.items[0].name, 'M98 直链 LX 测试')
    assert.equal(state.items[0].kind, 'lx')
    assert.equal(state.items[0].enabled, false)
    assert.equal(state.activeId, null)
    noSecrets(JSON.stringify(state))
    const { address, init } = holder.requests[0]
    assert.equal(address, secretUrl, 'download must preserve a valid query for the server')
    assert.equal(init.method, 'GET')
    assert.equal(init.redirect, 'manual')
    assert.equal(init.credentials, 'omit')
    assert.equal(init.cache, 'no-store')
    assert.deepEqual(init.headers, {})
    assert.ok(init.signal instanceof AbortSignal)
    await holder.service.setActive(state.items[0].id)
    const resolved = await holder.service.resolve(await holder.service.context(), song, '128k')
    assert.equal(resolved.playUrl, 'https://example.invalid/audio/fixture-hash.mp3')
    assert.equal(
      holder.requests.length,
      1,
      'synthetic LX resolution must not use the HTTP resolver'
    )
  })

  await check('无后缀 JSON 下载按内容严格导入，不依赖 Content-Type', async () => {
    const holder = makeService(
      async () =>
        new Response(JSON.stringify(manifest()), { headers: { 'Content-Type': 'text/plain' } })
    )
    const state = await holder.service.importUrl('https://example.invalid/download?key=' + token)
    assert.equal(state.items[0].id, 'm98-fixture')
    assert.equal(state.items[0].kind, 'http')
    assert.equal(state.items[0].enabled, false)
    noSecrets(JSON.stringify(state))
  })

  await check('大写 JS/JSON 后缀与查询参数均可导入', async () => {
    for (const [suffix, body, kind] of [
      ['SOURCE.JS', lxScript, 'lx'],
      ['SOURCE.JSON', JSON.stringify(manifest()), 'http']
    ]) {
      const holder = makeService(async () => new Response(body))
      const state = await holder.service.importUrl(`https://example.invalid/${suffix}?key=${token}`)
      assert.equal(state.items[0].kind, kind)
    }
  })

  await check('query 内的 .js 不把 JSON 配置误判成脚本', async () => {
    const holder = makeService(async () => Response.json(manifest()))
    const before = inspectCalls
    const state = await holder.service.importUrl('https://example.invalid/download?file=source.js')
    assert.equal(state.items[0].kind, 'http')
    assert.equal(inspectCalls, before, 'JSON must not be executed as JavaScript')
  })

  await check('有效 LX/JSON 内容可覆盖不匹配的扩展名与响应类型', async () => {
    for (const [suffix, body, contentType, kind] of [
      ['source.json', lxScript, 'application/octet-stream', 'lx'],
      ['source.js', JSON.stringify(manifest()), 'application/javascript', 'http'],
      ['download', lxScript, 'text/html', 'lx']
    ]) {
      const holder = makeService(
        async () => new Response(body, { headers: { 'Content-Type': contentType } })
      )
      const state = await holder.service.importUrl('https://example.invalid/' + suffix)
      assert.equal(state.items[0].kind, kind)
    }
  })

  await check('UTF-8 BOM 与前导空白不影响内容识别', async () => {
    for (const [body, kind] of [
      ['\uFEFF\n  ' + lxScript, 'lx'],
      ['\uFEFF\r\n  ' + JSON.stringify(manifest()), 'http']
    ]) {
      const holder = makeService(async () => new Response(body))
      assert.equal((await holder.service.importUrl(secretUrl)).items[0].kind, kind)
    }
  })

  await check('伪装为 JS 的 HTML 网页明确拒绝，原状态与磁盘字节不变', async () => {
    const holder = makeService()
    await seed(holder)
    holder.fetchImpl = async () =>
      new Response(` \n<!doctype html><title>${token}</title><script>${lxScript}</script>`, {
        headers: { 'Content-Type': 'application/javascript' }
      })
    const before = inspectCalls
    await unchanged(holder, () => rejected(() => holder.service.importUrl(secretUrl), /网页|HTML/))
    assert.equal(inspectCalls, before, 'HTML must not execute in the LX engine')
  })

  await check('坏 JSON 与不符合 schema 的 JSON 不降级为脚本且不追加音源', async () => {
    const holder = makeService()
    await seed(holder)
    const before = inspectCalls
    for (const body of [
      '{bad json',
      '[]',
      JSON.stringify({ ...manifest('other'), unexpected: token }),
      JSON.stringify({ ...manifest('other'), sources: ['kw', 'kw'] })
    ]) {
      holder.fetchImpl = async () => new Response(body)
      await unchanged(holder, () =>
        rejected(() => holder.service.importUrl(secretUrl), /JSON|sources/)
      )
    }
    assert.equal(inspectCalls, before)
  })

  await check('只有元数据但初始化失败的脚本经真实 native 拒绝且不落盘', async () => {
    const holder = makeService()
    await seed(holder)
    const before = inspectCalls
    holder.fetchImpl = async () =>
      new Response('/** @name M98 invalid */\nthrow Error("M98-invalid-init")')
    await unchanged(holder, () => rejected(() => holder.service.importUrl(secretUrl)))
    assert.equal(inspectCalls, before + 1, 'LX candidates must pass actual native inspection')
  })

  await check('未知正文与非法 UTF-8 拒绝且不改变原注册表', async () => {
    const holder = makeService()
    await seed(holder)
    for (const body of ['plain text ' + token, Buffer.from([255, 254, 253])]) {
      holder.fetchImpl = async () => new Response(body)
      await unchanged(holder, () =>
        rejected(() => holder.service.importUrl(secretUrl), /不.*支持|UTF-8/)
      )
    }
  })

  await check('下载超过 1 MiB 时停止读取并保持状态和磁盘不变', async () => {
    const holder = makeService()
    await seed(holder)
    let cancelled = false
    holder.fetchImpl = async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array(1024 * 1024 + 1))
          },
          cancel() {
            cancelled = true
          }
        })
      )
    await unchanged(holder, () => rejected(() => holder.service.importUrl(secretUrl), /1 MiB/))
    assert.equal(cancelled, true)
  })

  await check('301/302/307/308 拒绝重定向且不跟随 Location 或泄露 token', async () => {
    const holder = makeService()
    await seed(holder)
    for (const status of [301, 302, 307, 308]) {
      let cancelled = false
      holder.fetchImpl = async () =>
        new Response(
          new ReadableStream({
            cancel() {
              cancelled = true
            }
          }),
          { status, headers: { Location: secretUrl, 'X-Secret': token } }
        )
      const calls = holder.requests.length
      await unchanged(holder, () =>
        rejected(() => holder.service.importUrl(secretUrl), new RegExp(`${status}.*重定向`))
      )
      assert.equal(holder.requests.length, calls + 1, 'redirect must not trigger a second fetch')
      assert.equal(holder.requests.at(-1).init.redirect, 'manual')
      assert.equal(cancelled, true)
    }
  })

  await check('下载 404 指明路径不存在，不能误称重定向且不泄露地址', async () => {
    const holder = makeService()
    await seed(holder)
    holder.fetchImpl = async () => new Response(token, { status: 404 })
    await unchanged(holder, async () => {
      const message = await rejected(() => holder.service.importUrl(secretUrl), /404.*不存在/)
      assert.doesNotMatch(message, /重定向/)
    })
  })

  await check('HTTP POST 404 引导脚本导入，3xx 单独提示直链与重定向', async () => {
    const holder = makeService()
    await holder.service.addHttp('M98 解析测试', 'https://example.invalid/resolve?key=' + token)
    await holder.service.setActive((await holder.service.list()).items[0].id)
    const context = await holder.service.context()
    for (const status of [404, 302]) {
      holder.fetchImpl = async () =>
        new Response(token, { status, headers: { Location: secretUrl } })
      await unchanged(holder, async () => {
        const message = await rejected(() => holder.service.resolve(context, song, '128k'))
        assert.match(message, new RegExp(String(status)))
        if (status === 404) {
          assert.match(message, /不存在/)
          assert.match(message, /通过 HTTPS 地址导入/)
          assert.doesNotMatch(message, /重定向/)
        } else {
          assert.match(message, /重定向.*直链/)
          assert.doesNotMatch(message, /不存在/)
        }
      })
      assert.equal(holder.requests.at(-1).init.method, 'POST')
      assert.equal(holder.requests.at(-1).init.credentials, 'omit')
    }
  })

  await check('HTTP 200 误返回 JS/HTML 时错误不回显响应中的签名 URL', async () => {
    const holder = makeService()
    await holder.service.addHttp('M98 响应校验', 'https://example.invalid/resolve')
    await holder.service.setActive((await holder.service.list()).items[0].id)
    const context = await holder.service.context()
    for (const body of [`<html>${secretUrl}</html>`, `const endpoint = '${secretUrl}'`]) {
      holder.fetchImpl = async () => new Response(body)
      await unchanged(holder, () =>
        rejected(() => holder.service.resolve(context, song, '128k'), /JSON|接口/)
      )
    }
  })

  await check('401/403 权限错误与 500 状态错误不回显响应正文或 URL', async () => {
    for (const status of [401, 403, 500]) {
      const holder = makeService(async () => new Response(token, { status }))
      const message = await rejected(
        () => holder.service.importUrl(secretUrl),
        new RegExp(String(status))
      )
      if (status === 401 || status === 403) assert.match(message, /权限|访问被拒绝/)
      assert.doesNotMatch(message, /重定向/)
      assert.deepEqual((await holder.service.list()).items, [])
    }
  })

  await check('明显脚本下载 URL 误填 HTTP 接口时引导导入且不存储', async () => {
    const holder = makeService()
    for (const pathname of ['/source.js', '/SOURCE.MJS', '/api/script/lx', '/api/scripts/LX/']) {
      await unchanged(holder, () =>
        rejected(
          () =>
            holder.service.addHttp(
              '错误入口测试',
              `https://example.invalid${pathname}?key=${token}`
            ),
          /通过 HTTPS 地址导入.*POST/
        )
      )
    }
    assert.equal(holder.requests.length, 0, 'manual source validation must not fetch the script')
  })

  await check('HTTP endpoint 查询参数含 .js 仍能保存，公共状态隐藏敏感地址', async () => {
    const holder = makeService()
    const state = await holder.service.addHttp(
      'M98 正确解析接口',
      'https://example.invalid/resolve?file=source.js&key=' + token
    )
    assert.equal(state.items[0].kind, 'http')
    assert.equal(state.items[0].enabled, false)
    noSecrets(JSON.stringify(state))
    const context = await holder.service.context()
    assert.equal(context.source, null)
  })

  await check('非法协议和内嵌账号密码提前拒绝且不回显凭据', async () => {
    const holder = makeService()
    for (const address of [
      `https://user:${credential}@example.invalid/source.js?key=${token}`,
      `http://example.invalid/source.js?key=${token}`,
      `https://example.invalid/source.js?key=${token}#fragment`,
      `not-a-url-${token}`
    ]) {
      await unchanged(holder, () =>
        rejected(() => holder.service.importUrl(address), /HTTPS|账号密码|片段/)
      )
    }
    assert.equal(holder.requests.length, 0)
  })

  await check('fetch 与响应读取异常中的签名 URL 不泄露且不改变原状态', async () => {
    const holder = makeService()
    await seed(holder)
    for (const fetchImpl of [
      async () => {
        throw new Error('network failed for ' + secretUrl)
      },
      async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.error(new Error('read failed for ' + secretUrl))
            }
          })
        )
    ]) {
      holder.fetchImpl = fetchImpl
      await unchanged(holder, () =>
        rejected(() => holder.service.importUrl(secretUrl), /网络|连接|下载/)
      )
    }
  })

  await check('实际 12 秒下载超时会终止请求且不改变状态', async () => {
    const holder = makeService(
      (_address, init) =>
        new Promise((_resolve, reject) => {
          init.signal.addEventListener('abort', () => reject(new Error(token)), { once: true })
        })
    )
    const started = Date.now()
    await unchanged(holder, () => rejected(() => holder.service.importUrl(secretUrl), /超时/))
    const elapsed = Date.now() - started
    assert.ok(elapsed >= 11_000 && elapsed < 20_000, `unexpected timeout duration: ${elapsed}`)
    assert.equal(holder.requests[0].init.signal.aborted, true)
  })

  await check('全部指定生产模块与真实 LX 初始化、解析均已执行', () => {
    for (const file of production) assert.ok(loaded.has(file), file)
    assert.ok(inspectCalls >= 6, `actual native inspect calls: ${inspectCalls}`)
    assert.ok(resolveCalls >= 1, `actual native resolve calls: ${resolveCalls}`)
  })
} finally {
  hooks.deregister()
  assert.ok(
    path.resolve(temporary).startsWith(path.join(path.resolve(os.tmpdir()), 'kunyin-source-link-'))
  )
  await fsp.rm(temporary, { recursive: true, force: true })
}

console.log(`M98 音源直链导入：${pass} 通过，${fail} 失败`)
process.exit(fail === 0 ? 0 : 1)
