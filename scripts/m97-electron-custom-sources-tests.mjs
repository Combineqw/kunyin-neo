// Exercise production Electron services/IPC/preload with temporary files and the
// actual .node LX engine. HTTP replies are controlled; no public server is used.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import { createRequire, registerHooks, stripTypeScriptTypes } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = path.resolve(process.env.M97_FIXTURE_ROOT || process.cwd())
const filename = (relative) => path.join(root, relative)
const urlOf = (relative) => pathToFileURL(filename(relative)).href
const source = (relative) => fs.readFileSync(filename(relative), 'utf8')
let pass = 0
let fail = 0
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

// 0. 判据：pin the production reachability before testing injected boundaries.
await check('Electron 音源服务、getUrl、IPC 和 preload 的真实接线存在', () => {
  const service = source('src/main/sources/service.ts')
  const entry = source('src/main/sources/index.ts')
  const getUrl = source('src/main/providers/getUrl.ts')
  const ipc = source('src/main/ipc/index.ts')
  const handler = source('src/main/ipc/handlers/customSources.ts')
  const preload = source('src/preload/index.ts')
  assert.match(service, /export class CustomSourceService/)
  assert.match(entry, /new CustomSourceService\(/)
  assert.match(entry, /inspect:\s*nativeLxSourceInspect/)
  assert.match(entry, /resolveScript:\s*nativeLxSourceResolve/)
  assert.match(entry, /net\.fetch\(address,\s*init\)/)
  assert.match(getUrl, /await customSources\.context\(\)/)
  assert.match(getUrl, /await customSources\.resolve\(context,\s*item,\s*qualityId\)/)
  assert.match(getUrl, /customSources\.currentKey\(\)\s*!==\s*context\.key/)
  assert.match(ipc, /registerCustomSourceHandlers\(\)/)
  for (const action of [
    'LIST',
    'PICK_IMPORT',
    'IMPORT_URL',
    'ADD_HTTP',
    'SET_ACTIVE',
    'SET_ENABLED',
    'REMOVE',
    'VALIDATE'
  ]) {
    assert.ok(handler.includes('IpcChannels.CUSTOM_SOURCES_' + action))
    assert.ok(preload.includes('IpcChannels.CUSTOM_SOURCES_' + action))
  }
})
if (fail) process.exit(1)

const temporary = await fsp.mkdtemp(path.join(os.tmpdir(), 'kunyin-electron-sources-'))
const state = {
  sources: null,
  handlers: new Map(),
  listeners: new Map(),
  exposed: {},
  notifications: [],
  routes: [],
  cacheReads: [],
  cacheWrites: [],
  cacheDeletes: [],
  stores: [],
  loaded: new Set(),
  provider: null,
  providerCalls: 0,
  authReads: 0,
  auth: { authst: 'builtin-secret-must-not-leak', generation: 0, cacheScope: 'test-session:0' },
  backendCalls: 0,
  inspectCalls: 0,
  resolveCalls: 0,
  beforeRenameCommit: null,
  dialog: { canceled: true, filePaths: [] },
  backend: async () => {
    throw new Error('unexpected built-in backend request')
  }
}
globalThis.__m97Sources = state
process.contextIsolated = true
const production = [
  'src/main/sources/service.ts',
  'src/main/sources/httpCodec.ts',
  'src/main/providers/getUrl.ts',
  'src/main/providers/qs/media.ts',
  'src/main/cache/urlCache.ts',
  'src/main/core/events.ts',
  'src/main/ipc/handlers/customSources.ts',
  'src/preload/index.ts',
  'src/common/domain/themeFile.ts',
  'src/common/constants.ts',
  'src/common/types/music.ts',
  'src/common/types/ipc.ts'
].map(filename)
const stubs = new Map([
  [
    'm97:filesystem',
    `export * from 'node:fs/promises';
     import { rename as actualRename } from 'node:fs/promises';
     export function rename(...args) {
       const pending = actualRename(...args);
       const callback = globalThis.__m97Sources.beforeRenameCommit;
       if (!callback) return pending;
       return pending.then(() => { queueMicrotask(callback); });
     }`
  ],
  [
    'm97:common',
    `export * from ${JSON.stringify(urlOf('src/common/constants.ts'))};
     export * from ${JSON.stringify(urlOf('src/common/types/music.ts'))};
     export * from ${JSON.stringify(urlOf('src/common/types/ipc.ts'))};
     export { recoverStoredCustomThemes } from ${JSON.stringify(urlOf('src/common/domain/themeFile.ts'))};`
  ],
  [
    'm97:sources',
    `export const customSources=new Proxy({}, {get(_target,key){const source=globalThis.__m97Sources.sources;const value=source[key];return typeof value==='function'?value.bind(source):value;}});`
  ],
  [
    'm97:network',
    `export function requestJson(...args){const s=globalThis.__m97Sources;s.backendCalls++;return s.backend(...args);}
     export async function appApiPostJson(path, payload, options){const s=globalThis.__m97Sources;s.backendCalls++;const r=await s.backend('https://c.wwwweb.top'+path,{body:payload,options});return r;}`
  ],
  [
    'm97:provider',
    `export function getProvider(){const s=globalThis.__m97Sources;s.providerCalls++;return s.provider;}`
  ],
  [
    'm97:auth',
    `export function getMediaAuthContext(){const s=globalThis.__m97Sources;s.authReads++;return {...s.auth};}`
  ],
  [
    'm97:parse-bridge',
    `export function nativeExtractBackendMusicId(){return null} export function nativeParseMediaInfoResponse(){return null}`
  ],
  [
    'm97:store',
    `export class LruJsonStore{constructor(){this.map=new Map();globalThis.__m97Sources.stores.push(this)}get(k){return this.map.get(k)}set(k,v){this.map.set(k,v)}delete(k){this.map.delete(k)}clear(){this.map.clear()}size(){return this.map.size}}`
  ],
  [
    'm97:cache',
    `import * as actual from ${JSON.stringify(urlOf('src/main/cache/urlCache.ts'))}; export function getCachedMediaInfo(...args){globalThis.__m97Sources.cacheReads.push(args);return actual.getCachedMediaInfo(...args)} export function setCachedMediaInfo(...args){globalThis.__m97Sources.cacheWrites.push(args);return actual.setCachedMediaInfo(...args)} export function invalidateMediaInfo(...args){globalThis.__m97Sources.cacheDeletes.push(args);return actual.invalidateMediaInfo(...args)}`
  ],
  ['m97:windows', `export function getMainWindow(){return null}`],
  [
    'm97:helpers',
    `export function handle(channel,callback){globalThis.__m97Sources.handlers.set(channel,callback)} export function sendToAllRenderers(channel,value){const s=globalThis.__m97Sources;s.notifications.push({channel,value});for(const callback of s.listeners.get(channel)||[])callback({},value)}`
  ],
  ['m97:toolkit', `export const electronAPI={}`],
  [
    'm97:electron',
    `export const dialog={showOpenDialog:async()=>globalThis.__m97Sources.dialog}; export const contextBridge={exposeInMainWorld:(name,value)=>{globalThis.__m97Sources.exposed[name]=value}}; export const ipcRenderer={invoke:async(channel,...args)=>{const s=globalThis.__m97Sources;s.routes.push(channel);const handle=s.handlers.get(channel);if(!handle)throw Error('Unregistered IPC '+channel);return handle(...args)},sendSync:()=>${JSON.stringify(temporary)},on:(channel,callback)=>{const s=globalThis.__m97Sources;if(!s.listeners.has(channel))s.listeners.set(channel,new Set());s.listeners.get(channel).add(callback)},off:(channel,callback)=>globalThis.__m97Sources.listeners.get(channel)?.delete(callback),send(){}};`
  ]
])
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (stubs.has(specifier)) return { url: specifier, shortCircuit: true }
    if (specifier === '@common') return { url: 'm97:common', shortCircuit: true }
    if (specifier === 'electron') return { url: 'm97:electron', shortCircuit: true }
    if (specifier === '@electron-toolkit/preload') return { url: 'm97:toolkit', shortCircuit: true }
    const parent = context.parentURL || ''
    let mapped
    if (parent.endsWith('/sources/service.ts') && specifier === 'node:fs/promises')
      mapped = 'm97:filesystem'
    if (parent.endsWith('/providers/getUrl.ts'))
      mapped = new Map([
        ['../sources', 'm97:sources'],
        ['../cache/urlCache', 'm97:cache'],
        ['../net/request', 'm97:network'],
        ['../net/appApi', 'm97:network'],
        ['./index', 'm97:provider'],
        ['../auth/manager', 'm97:auth'],
        ['../native/bridge-runtime.js', 'm97:parse-bridge']
      ]).get(specifier)
    if (parent.endsWith('/ipc/handlers/customSources.ts'))
      mapped = new Map([
        ['../../sources', 'm97:sources'],
        ['../../windows/main', 'm97:windows'],
        ['../helpers', 'm97:helpers']
      ]).get(specifier)
    if (parent.endsWith('/cache/urlCache.ts') && specifier === './lruStore') mapped = 'm97:store'
    if (mapped) return { url: mapped, shortCircuit: true }
    try {
      return nextResolve(specifier, context)
    } catch (error) {
      if (!specifier.startsWith('.')) throw error
      for (const suffix of ['.ts', '/index.ts']) {
        try {
          return nextResolve(specifier + suffix, context)
        } catch {
          /* next extension */
        }
      }
      throw error
    }
  },
  load(url, context, nextLoad) {
    if (stubs.has(url)) return { format: 'module', source: stubs.get(url), shortCircuit: true }
    if (url.endsWith('.ts')) {
      const file = path.resolve(fileURLToPath(url))
      assert.ok(production.includes(file), 'unexpected production module: ' + file)
      state.loaded.add(file)
      return {
        format: 'module',
        source: stripTypeScriptTypes(fs.readFileSync(file, 'utf8'), { mode: 'transform' }),
        shortCircuit: true
      }
    }
    return nextLoad(url, context)
  }
})

let sequence = 0
const fixture = async (name, value) => {
  const file = path.join(temporary, `${++sequence}-${name}`)
  await fsp.writeFile(file, value)
  return file
}
const deferred = () => {
  let resolve
  let reject
  const promise = new Promise((yes, no) => {
    resolve = yes
    reject = no
  })
  return { promise, resolve, reject }
}
const manifest = (id = 'fixture') => ({
  schemaVersion: 1,
  id,
  name: '本地 HTTP 测试源',
  version: '1.0',
  endpoint: 'https://example.invalid/resolve',
  sources: ['kg', 'kw', 'qq', 'wy', 'qqc', 'joox']
})
const song = (type = 'kw', extra = {}) => ({
  type,
  id: 123,
  title: '测试歌曲',
  artist: '测试歌手',
  album: '测试专辑',
  cover: '',
  duration: 187000,
  qualities: { '128k': { id: '128k', name: '普通', filesize: 1234 } },
  ...extra
})
const goodInfo = (item, url = 'https://example.invalid/audio.mp3') => ({
  source: item.type,
  isSuccess: true,
  quality: '128k',
  playUrl: url,
  expire: Date.now() + 600000
})

try {
  const require = createRequire(import.meta.url)
  const native = require(filename('crates/aurora-native/aurora-native.win32-x64-msvc.node'))
  const { CustomSourceService, toLxMusicInfo } = await import(urlOf('src/main/sources/service.ts'))
  const { IpcChannels } = await import(urlOf('src/common/types/ipc.ts'))
  const getUrl = await import(urlOf('src/main/providers/getUrl.ts'))
  const cache = await import(urlOf('src/main/cache/urlCache.ts'))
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
        state.inspectCalls++
        const result = native.lxSourceInspect(script)
        assert.ok(result instanceof Promise)
        return result
      },
      resolveScript: (script, platform, info, quality) => {
        state.resolveCalls++
        const result = native.lxSourceResolve(script, platform, JSON.stringify(info), quality)
        assert.ok(result instanceof Promise)
        return result
      }
    })
    return holder
  }
  const importManifest = async (holder, value = manifest()) =>
    holder.service.importFile(await fixture('source.json', JSON.stringify(value)))

  await check('真实 N-API 提供异步 LX 接口，服务初始使用内建音源', async () => {
    assert.equal(typeof native.lxSourceInspect, 'function')
    assert.equal(typeof native.lxSourceResolve, 'function')
    const { service } = makeService()
    assert.deepEqual(await service.list(), { revision: 0, activeId: null, items: [] })
    assert.equal((await service.context()).source, null)
  })

  await check('本地 JSON 导入默认停用，状态快照不泄露脚本或接口', async () => {
    const holder = makeService()
    const result = await importManifest(holder)
    assert.equal(result.activeId, null)
    assert.equal(result.items[0].enabled, false)
    assert.equal(result.items[0].kind, 'http')
    assert.equal('endpoint' in result.items[0], false)
    assert.equal('script' in result.items[0], false)
  })

  await check('选择/重启/停用/移除/恢复内建都真实持久化', async () => {
    const holder = makeService()
    await importManifest(holder)
    await holder.service.setActive('fixture')
    const expected = await holder.service.list()
    const reopened = makeService()
    reopened.filePath = holder.filePath
    assert.deepEqual(await reopened.service.list(), expected)
    assert.equal((await reopened.service.context()).source.id, 'fixture')
    await reopened.service.setEnabled('fixture', false)
    assert.equal((await reopened.service.context()).source, null)
    await reopened.service.setEnabled('fixture', true)
    assert.equal((await reopened.service.context()).source, null, 'enable must not silently select')
    await reopened.service.setActive('fixture')
    await reopened.service.setActive(null)
    assert.equal((await reopened.service.context()).source, null)
    await reopened.service.setActive('fixture')
    assert.deepEqual((await reopened.service.remove('fixture')).items, [])
    assert.equal(JSON.parse(await fsp.readFile(holder.filePath, 'utf8')).activeId, null)
  })

  await check('非法协议、重复 ID、坏 UTF-8/JSON 和超限文件均不改变原状态', async () => {
    const holder = makeService()
    await importManifest(holder)
    const before = await holder.service.list()
    await assert.rejects(importManifest(holder), /已存在/)
    for (const endpoint of [
      'http://example.invalid',
      'file:///C:/secret',
      'https://user:secret@example.invalid',
      'https://example.invalid/#fragment'
    ]) {
      await assert.rejects(importManifest(holder, { ...manifest('other'), endpoint }))
    }
    for (const value of ['{bad}', Buffer.from([255, 254]), Buffer.alloc(1024 * 1024 + 1, 97)]) {
      await assert.rejects(holder.service.importFile(await fixture('bad.json', value)))
    }
    await assert.rejects(importManifest(holder, { ...manifest('other'), unexpected: true }))
    await assert.rejects(importManifest(holder, { ...manifest('other'), sources: ['kw', 'kw'] }))
    assert.deepEqual(await holder.service.list(), before)
  })

  await check('HTTP 六平台发送正确公共标识，不含内建 authst 或 Cookie', async () => {
    const holder = makeService(async () =>
      Response.json({ code: 200, url: 'https://example.invalid/music', _cacheTTL: 600 })
    )
    await holder.service.addHttp('六平台测试源', 'https://example.invalid/resolve')
    await holder.service.setActive((await holder.service.list()).items[0].id)
    const context = await holder.service.context()
    for (const [type, platform, extra, id] of [
      ['kg', 'kugou', { hash: 'AbCdEf' }, 'abcdef'],
      ['kw', 'kuwo', {}, '123'],
      ['qq', 'qq', { mid: 'qq-mid' }, 'qq-mid'],
      ['wy', 'wyy', {}, '123'],
      ['qqc', 'qq', {}, '123'],
      ['joox', 'joox', { mid: 'joox-mid' }, 'joox-mid']
    ]) {
      const info = await holder.service.resolve(context, song(type, extra), '128k')
      assert.equal(info.isSuccess, true)
      assert.ok(info.expire > Date.now())
      const { address, init } = holder.requests.at(-1)
      assert.equal(address, 'https://example.invalid/resolve')
      assert.deepEqual(JSON.parse(init.body), { platform, musicId: id, quality: '128k' })
      assert.deepEqual(init.headers, {
        'Content-Type': 'application/json',
        Accept: 'application/json'
      })
      assert.equal(init.credentials, 'omit')
      assert.equal(init.redirect, 'manual')
      assert.equal(init.cache, 'no-store')
      assert.ok(init.signal instanceof AbortSignal)
      assert.doesNotMatch(JSON.stringify(init), /authst|cookie|builtin-secret/i)
    }
  })

  await check('HTTP 失败、重定向、超限响应与非法音频地址均显式失败', async () => {
    const holder = makeService()
    await importManifest(holder)
    await holder.service.setActive('fixture')
    const context = await holder.service.context()
    for (const response of [
      () =>
        new Response('', {
          status: 307,
          headers: { Location: 'https://example.invalid/elsewhere' }
        }),
      () => Response.json({ code: 500, message: 'fixture failure' }),
      () => Response.json({ code: 200, url: 'file:///C:/secret' }),
      () => Response.json({ code: 200, url: 'https://user:secret@example.invalid' }),
      () => new Response(Buffer.alloc(1024 * 1024 + 1, 97))
    ]) {
      holder.fetchImpl = async () => response()
      await assert.rejects(
        holder.service.resolve(context, song(), '128k'),
        /音源「本地 HTTP 测试源」/
      )
    }
    holder.fetchImpl = async () =>
      Response.json({ code: 200, url: 'https://example.invalid/encrypted', ekey: 'fixture-ekey' })
    assert.deepEqual((await holder.service.resolve(context, song(), '128k')).encryptionInfo, {
      isEncrypt: true,
      ekey: 'fixture-ekey'
    })
  })

  await check('HTTPS 直链真实走下载/导入校验，失败不追加音源', async () => {
    const holder = makeService(async () => Response.json(manifest('online')))
    const result = await holder.service.importUrl('https://example.invalid/source.JSON?v=1')
    assert.equal(result.items[0].id, 'online')
    assert.equal(result.items[0].enabled, false)
    assert.equal(holder.requests[0].init.method, 'GET')
    const before = await holder.service.list()
    holder.fetchImpl = async () => new Response('', { status: 302 })
    await assert.rejects(holder.service.importUrl('https://example.invalid/next.js'), /302/)
    await assert.rejects(holder.service.importUrl('http://example.invalid/source.js'), /HTTPS/)
    await assert.rejects(holder.service.importUrl('https://example.invalid/source.zip'))
    assert.deepEqual(await holder.service.list(), before)
  })

  const lxScript = `/**
 * @name Electron LX 本地测试
 * @version 1.0
 */
lx.on(lx.EVENT_NAMES.request, async ({source,action,info}) => {
  await Promise.resolve()
  if(source!=='kg'||action!=='musicUrl'||info.type!=='flac24bit') throw Error('platform-quality mismatch')
  const item=info.musicInfo
  if(item.name!=='测试歌曲'||item.singer!=='测试歌手'||item.interval!=='3:07') throw Error('musicInfo mismatch')
  if(item._qualitys.flac24bit.hash!=='hires-hash'||item._qualitys['128k'].hash!=='low-hash') throw Error('quality hash lost')
  return 'https://example.invalid/'+item._qualitys.flac24bit.hash+'/'+lx.utils.crypto.md5('abc')+'.flac'
})
lx.send(lx.EVENT_NAMES.inited,{sources:{kg:{type:'music',actions:['musicUrl'],qualitys:['128k','flac24bit']}}})
`
  await check('LX 本地导入执行真实初始化，保留音质独立 hash 并解析 Promise', async () => {
    const holder = makeService()
    const imported = await holder.service.importFile(await fixture('source.js', lxScript))
    assert.equal(imported.items[0].name, 'Electron LX 本地测试')
    assert.equal(imported.items[0].enabled, false)
    assert.equal(imported.items[0].kind, 'lx')
    await holder.service.setActive(imported.items[0].id)
    const item = song('kg', {
      hash: 'base-hash',
      qualities: {
        '128k': { id: '128k', name: '普通', filesize: 1000, hash: 'low-hash' },
        hires: { id: 'hires', name: 'HiRes', filesize: 2000, hash: 'hires-hash' }
      }
    })
    assert.equal(toLxMusicInfo(item)._qualitys.flac24bit.hash, 'hires-hash')
    const result = await holder.service.resolve(await holder.service.context(), item, 'hires')
    assert.equal(
      result.playUrl,
      'https://example.invalid/hires-hash/900150983cd24fb0d6963f7d28e17f72.flac'
    )
    assert.equal(result.expire, 0)
    assert.equal(holder.requests.length, 0)
    assert.ok(state.inspectCalls > 0 && state.resolveCalls > 0)
  })

  await check('LX 坏脚本拒绝导入，缺省版本合法，错误不会伪装成功', async () => {
    const holder = makeService()
    await assert.rejects(
      holder.service.importFile(
        await fixture('bad.js', '/** @name broken */ throw Error("fixture-broken")')
      )
    )
    assert.deepEqual((await holder.service.list()).items, [])
    const noVersion = lxScript.replace(' * @version 1.0\n', '')
    const result = await holder.service.importFile(await fixture('no-version.js', noVersion))
    assert.equal(result.items[0].version, '未标注')
    await holder.service.setActive(result.items[0].id)
    await assert.rejects(
      holder.service.resolve(await holder.service.context(), song('wy'), '128k'),
      /不支持/
    )
  })

  await check('并发修改串行落盘，失败写盘不改变内存且队列可继续使用', async () => {
    const holder = makeService()
    await Promise.all([
      holder.service.addHttp('A', 'https://example.invalid/a'),
      holder.service.addHttp('B', 'https://example.invalid/b')
    ])
    assert.equal((await holder.service.list()).items.length, 2)
    const originalPath = holder.filePath
    const before = await holder.service.list()
    const diskBefore = await fsp.readFile(originalPath)
    const blocker = await fixture('blocker', 'not a directory')
    holder.filePath = path.join(blocker, 'registry.json')
    await assert.rejects(holder.service.setActive(before.items[0].id))
    assert.deepEqual(await holder.service.list(), before)
    assert.deepEqual(await fsp.readFile(originalPath), diskBefore)
    holder.filePath = originalPath
    assert.equal((await holder.service.setActive(before.items[0].id)).activeId, before.items[0].id)
  })

  await check('损坏注册表不静默清空或覆盖原文件', async () => {
    const holder = makeService()
    await fsp.writeFile(holder.filePath, '{broken}')
    await assert.rejects(holder.service.list(), /损坏/)
    await assert.rejects(holder.service.addHttp('A', 'https://example.invalid/a'), /损坏/)
    assert.equal(await fsp.readFile(holder.filePath, 'utf8'), '{broken}')
  })

  await check('解析并发上限真实生效且完成后释放槽位', async () => {
    const waiting = []
    const holder = makeService(() => new Promise((resolve) => waiting.push(resolve)))
    await importManifest(holder)
    await holder.service.setActive('fixture')
    const context = await holder.service.context()
    const first = holder.service.resolve(context, song(), '128k')
    const second = holder.service.resolve(context, song(), '128k')
    await assert.rejects(holder.service.resolve(context, song(), '128k'), /正在忙/)
    assert.equal(waiting.length, 2)
    for (const complete of waiting)
      complete(Response.json({ code: 200, url: 'https://example.invalid/audio' }))
    await Promise.all([first, second])
    holder.fetchImpl = async () =>
      Response.json({ code: 200, url: 'https://example.invalid/retry' })
    assert.equal((await holder.service.resolve(context, song(), '128k')).isSuccess, true)
  })

  await check('真实 getUrl 的自定义源错误不调用 Provider、内建后端或卡密', async () => {
    const holder = makeService(async () => Response.json({ code: 500 }))
    await importManifest(holder)
    await holder.service.setActive('fixture')
    state.sources = holder.service
    cache.clearMediaInfoCache()
    state.providerCalls = state.authReads = state.backendCalls = 0
    const result = await getUrl.resolveMediaInfo(song(), '128k')
    assert.equal(result.isSuccess, false)
    assert.match(result.rejectReason, /音源「本地 HTTP 测试源」/)
    assert.equal(state.providerCalls, 0)
    assert.equal(state.authReads, 0)
    assert.equal(state.backendCalls, 0)
  })

  await check('真实 getUrl 丢弃切源中的旧响应，不写缓存也不返回成功', async () => {
    cache.clearMediaInfoCache()
    state.cacheWrites.length = state.cacheReads.length = 0
    const started = deferred()
    const response = deferred()
    let key = 'context-old'
    state.sources = {
      context: async () => ({ key, source: { id: 'old' } }),
      currentKey: () => key,
      resolve: async () => {
        started.resolve()
        return response.promise
      }
    }
    const pending = getUrl.resolveMediaInfo(song(), '128k')
    await started.promise
    key = 'context-new'
    response.resolve(goodInfo(song()))
    const stale = await pending
    assert.equal(stale.isSuccess, false)
    assert.equal(stale.playUrl, '')
    assert.match(stale.rejectReason, /音源已切换/)
    assert.equal(state.cacheWrites.length, 0)
    assert.equal(state.cacheReads.at(-1)[2], 'context-old')
    state.sources.resolve = async () => goodInfo(song(), 'https://example.invalid/new')
    const fresh = await getUrl.resolveMediaInfo(song(), '128k')
    assert.equal(fresh.playUrl, 'https://example.invalid/new')
    assert.equal(state.cacheWrites.at(-1)[3], 'context-new')
    assert.equal(cache.getCachedMediaInfo(song(), '128k', 'context-old'), null)
    assert.equal(cache.getCachedMediaInfo(song(), '128k', 'context-new').playUrl, fresh.playUrl)
  })

  await check('真实落盘提交与 context 交错时 key/音源同快照，旧地址不污染新源', async () => {
    const holder = makeService(async (address) =>
      Response.json({ code: 200, url: address + '/audio', _cacheTTL: 600 })
    )
    await importManifest(holder, { ...manifest('old'), endpoint: 'https://example.invalid/old' })
    await importManifest(holder, { ...manifest('new'), endpoint: 'https://example.invalid/new' })
    await holder.service.setActive('old')
    const oldKey = holder.service.currentKey()
    state.sources = holder.service
    cache.clearMediaInfoCache()
    state.cacheReads.length = state.cacheWrites.length = 0
    let contextPromise
    let playback
    // Keep real rename I/O, but queue playback after it settles and before mutate's
    // continuation commits this.data. context's await then overlaps that commit.
    state.beforeRenameCommit = () => {
      contextPromise = holder.service.context()
      playback = getUrl.resolveMediaInfo(song(), '128k')
    }
    try {
      await holder.service.setActive('new')
      state.beforeRenameCommit = null
      assert.ok(contextPromise && playback, 'real rename completion hook did not execute')
      const context = await contextPromise
      const stale = await playback
      const current = await holder.service.context()
      assert.equal(context.source.id, 'old')
      assert.equal(context.key, oldKey, 'source and key must use the same loaded snapshot')
      assert.equal(current.source.id, 'new')
      assert.notEqual(current.key, oldKey)
      assert.equal(holder.requests.at(-1).address, 'https://example.invalid/old')
      assert.equal(stale.isSuccess, false)
      assert.equal(stale.playUrl, '')
      assert.match(stale.rejectReason, /音源已切换/)
      assert.equal(state.cacheReads.at(-1)[2], oldKey)
      assert.equal(state.cacheWrites.length, 0)
      assert.equal(cache.getCachedMediaInfo(song(), '128k', current.key), null)
      const fresh = await getUrl.resolveMediaInfo(song(), '128k')
      assert.equal(fresh.playUrl, 'https://example.invalid/new/audio')
      assert.equal(state.cacheWrites.at(-1)[3], current.key)
    } finally {
      state.beforeRenameCommit = null
      cache.clearMediaInfoCache()
    }
  })

  await check('真实切源提交交错时预热的旧源缓存不得越过切源检查返回', async () => {
    for (const oldId of ['old', null]) {
      const holder = makeService(async (address) =>
        Response.json({ code: 200, url: address + '/audio', _cacheTTL: 600 })
      )
      await importManifest(holder, { ...manifest('old'), endpoint: 'https://example.invalid/old' })
      await importManifest(holder, { ...manifest('new'), endpoint: 'https://example.invalid/new' })
      await holder.service.setActive(oldId)
      state.sources = holder.service
      state.provider = {
        resolveMediaInfo: async () => goodInfo(song(), 'https://example.invalid/builtin/audio')
      }
      cache.clearMediaInfoCache()
      const oldKey = holder.service.currentKey()
      const warm = await getUrl.resolveMediaInfo(song(), '128k')
      assert.equal(warm.isSuccess, true)
      const oldNamespace = state.cacheWrites.at(-1)[3]
      assert.equal(cache.getCachedMediaInfo(song(), '128k', oldNamespace).playUrl, warm.playUrl)
      const requestCount = holder.requests.length
      const providerCalls = state.providerCalls
      const authReads = state.authReads
      const backendCalls = state.backendCalls
      state.cacheReads.length = state.cacheWrites.length = 0
      let playback
      state.beforeRenameCommit = () => {
        playback = getUrl.resolveMediaInfo(song(), '128k')
      }
      try {
        await holder.service.setActive('new')
        state.beforeRenameCommit = null
        assert.ok(playback, 'real rename completion hook did not execute')
        const stale = await playback
        const current = await holder.service.context()
        assert.notEqual(current.key, oldKey)
        assert.equal(state.cacheReads.at(-1)[2], oldNamespace)
        assert.equal(
          stale.isSuccess,
          false,
          'a cached old-source URL must not escape the switch guard'
        )
        assert.equal(stale.playUrl, '')
        assert.match(stale.rejectReason, /音源已切换/)
        assert.equal(holder.requests.length, requestCount)
        assert.equal(state.providerCalls, providerCalls)
        assert.equal(state.authReads, authReads + (oldId === null ? 1 : 0))
        assert.equal(state.backendCalls, backendCalls)
        assert.equal(state.cacheWrites.length, 0)
        assert.equal(cache.getCachedMediaInfo(song(), '128k', current.key), null)
        assert.equal(cache.getCachedMediaInfo(song(), '128k', oldNamespace).playUrl, warm.playUrl)
        const fresh = await getUrl.resolveMediaInfo(song(), '128k')
        assert.equal(fresh.playUrl, 'https://example.invalid/new/audio')
        assert.equal(state.cacheWrites.at(-1)[3], current.key)
      } finally {
        state.beforeRenameCommit = null
        state.provider = null
        cache.clearMediaInfoCache()
      }
    }
  })

  await check('真实 getUrl 内建 Provider 在切源期间完成也被丢弃', async () => {
    cache.clearMediaInfoCache()
    state.cacheWrites.length = 0
    const started = deferred()
    const response = deferred()
    let key = 'builtin-before'
    state.sources = { context: async () => ({ key, source: null }), currentKey: () => key }
    state.provider = {
      resolveMediaInfo: async () => {
        started.resolve()
        return response.promise
      }
    }
    const pending = getUrl.resolveMediaInfo(song(), '128k')
    await started.promise
    key = 'custom-after'
    response.resolve(goodInfo(song()))
    assert.equal((await pending).isSuccess, false)
    assert.equal(state.cacheWrites.length, 0)
    state.provider = null
  })

  await check('生产 URL 缓存隔离配置版本和同 ID 酷狗 hash，失效只作用当前源', async () => {
    cache.clearMediaInfoCache()
    const a = song('kg', { id: 0, hash: 'hash-a' })
    const b = song('kg', { id: 0, hash: 'hash-b' })
    cache.setCachedMediaInfo(a, '128k', goodInfo(a, 'https://example.invalid/a'), 'A')
    cache.setCachedMediaInfo(b, '128k', goodInfo(b, 'https://example.invalid/b'), 'A')
    cache.setCachedMediaInfo(a, '128k', goodInfo(a, 'https://example.invalid/a2'), 'B')
    assert.equal(cache.getCachedMediaInfo(a, '128k', 'A').playUrl, 'https://example.invalid/a')
    assert.equal(cache.getCachedMediaInfo(b, '128k', 'A').playUrl, 'https://example.invalid/b')
    state.sources = { currentKey: () => 'B', isUsingCustomSource: () => true }
    getUrl.invalidateMediaUrl(a, '128k')
    assert.equal(cache.getCachedMediaInfo(a, '128k', 'B'), null)
    assert.equal(cache.getCachedMediaInfo(a, '128k', 'A').playUrl, 'https://example.invalid/a')
  })

  await check('内建直链缓存和迟到响应按卡密代次隔离，自定义源保持独立', async () => {
    const originalAuth = state.auth
    const originalBackend = state.backend
    const holder = makeService(async (address) =>
      Response.json({ code: 200, url: address + '/audio', _cacheTTL: 600 })
    )
    await importManifest(holder, { ...manifest('custom'), endpoint: 'https://example.invalid/custom' })
    state.sources = holder.service
    state.provider = null
    cache.clearMediaInfoCache()
    const a = { authst: 'fixture-cdk-a', generation: 1, cacheScope: 'test-builtin:1' }
    const b = { authst: 'fixture-cdk-b', generation: 2, cacheScope: 'test-builtin:2' }
    const anonymous = { authst: '', generation: 3, cacheScope: 'anonymous' }
    const calls = []
    state.backend = async (_url, { body }) => {
      calls.push(body.authst)
      return { code: 200, url: `https://example.invalid/${calls.length}`, _cacheTTL: 600 }
    }
    try {
      state.auth = a
      const aKey = getUrl.currentMediaResolutionKey()
      const aInfo = await getUrl.resolveMediaInfo(song(), '128k')
      assert.equal((await getUrl.resolveMediaInfo(song(), '128k')).playUrl, aInfo.playUrl)
      assert.deepEqual(calls, [a.authst])
      assert.doesNotMatch(state.cacheWrites.at(-1)[3], /fixture-cdk/)

      const started = deferred()
      const response = deferred()
      const freshBackend = state.backend
      state.backend = async (_url, { body }) => {
        assert.equal(body.authst, a.authst)
        started.resolve()
        return response.promise
      }
      const pending = getUrl.resolveMediaInfo(song(), '320k')
      await started.promise
      state.auth = b
      assert.notEqual(getUrl.currentMediaResolutionKey(), aKey)
      response.resolve({ code: 200, url: 'https://example.invalid/old-a', _cacheTTL: 600 })
      assert.match((await pending).rejectReason, /卡密已变更/)

      state.backend = freshBackend
      const bInfo = await getUrl.resolveMediaInfo(song(), '128k')
      assert.notEqual(bInfo.playUrl, aInfo.playUrl)
      assert.deepEqual(calls, [a.authst, b.authst])
      state.auth = anonymous
      const anon = await getUrl.resolveMediaInfo(song(), '128k')
      assert.notEqual(anon.playUrl, bInfo.playUrl)
      assert.deepEqual(calls, [a.authst, b.authst, ''])
      getUrl.invalidateMediaUrl(song(), '128k')
      assert.notEqual((await getUrl.resolveMediaInfo(song(), '128k')).playUrl, anon.playUrl)

      await holder.service.setActive('custom')
      const customKey = getUrl.currentMediaResolutionKey()
      const authReads = state.authReads
      assert.equal((await getUrl.resolveMediaInfo(song(), '128k')).isSuccess, true)
      state.auth = b
      assert.equal(getUrl.currentMediaResolutionKey(), customKey)
      assert.equal(state.authReads, authReads)
    } finally {
      state.auth = originalAuth
      state.backend = originalBackend
      cache.clearMediaInfoCache()
    }
  })

  await check('真实 IPC/preload 八个入口、验证解析与切源竞态', async () => {
    let response = null
    const holder = makeService(async (_url, init) =>
      init.method === 'POST'
        ? await (response?.promise ?? Promise.resolve(Response.json({
          code: 200,
          url: 'https://example.invalid/audio?secret=redacted'
        })))
        : Response.json(manifest('online-ipc'))
    )
    state.sources = holder.service
    const { registerCustomSourceHandlers } = await import(
      urlOf('src/main/ipc/handlers/customSources.ts')
    )
    registerCustomSourceHandlers()
    await import(urlOf('src/preload/index.ts'))
    const api = state.exposed.api.customSources
    assert.equal(state.handlers.size, 8)
    assert.equal((await api.list()).items.length, 0)
    const notices = []
    const unsubscribe = api.onChange((value) => notices.push(value))
    assert.equal(await api.pickImport(), null)
    assert.equal(notices.length, 0)
    state.dialog = {
      canceled: false,
      filePaths: [await fixture('ipc.json', JSON.stringify(manifest('ipc')))]
    }
    assert.equal((await api.pickImport()).items[0].enabled, false)
    const active = await api.setActive('ipc')
    assert.equal(active.activeId, 'ipc')
    const selection = { id: 'ipc', revision: active.revision }
    const validationNotices = notices.length
    const cacheReads = state.cacheReads.length
    assert.deepEqual(await api.validate(song(), '128k', selection), { status: 'resolved' })
    assert.equal(notices.length, validationNotices)
    assert.equal(state.cacheReads.length, cacheReads)
    assert.equal((await api.validate(song(), 'bad-quality', selection)).status, 'failed')
    response = deferred()
    const delayed = api.validate(song(), '128k', selection)
    const requestCount = holder.requests.length
    await api.setActive(null)
    assert.ok(holder.requests.length > requestCount, 'request must have started before the switch')
    response.resolve(Response.json({ code: 200, url: 'https://example.invalid/audio' }))
    assert.equal((await delayed).status, 'changed')
    assert.equal((await getUrl.resolveMediaInfo(song(), '128k', selection)).isSuccess, false)
    response = null
    assert.equal((await api.setEnabled('ipc', false)).activeId, null)
    assert.equal((await api.importUrl('https://example.invalid/source.json')).items.length, 2)
    const added = await api.addHttp('接口', 'https://example.invalid/ipc-resolve')
    assert.equal(added.items.length, 3)
    assert.equal((await api.remove('ipc')).items.length, 2)
    const count = notices.length
    await assert.rejects(api.addHttp('坏地址', 'http://example.invalid'))
    assert.equal(notices.length, count, 'failed mutations must not broadcast success')
    unsubscribe()
    await api.setActive(null)
    assert.equal(notices.length, count)
    for (const name of [
      'LIST',
      'PICK_IMPORT',
      'IMPORT_URL',
      'ADD_HTTP',
      'SET_ACTIVE',
      'SET_ENABLED',
      'REMOVE',
      'VALIDATE'
    ]) {
      assert.ok(state.routes.includes(IpcChannels['CUSTOM_SOURCES_' + name]), name)
    }
    assert.ok(
      state.notifications.every((entry) => entry.channel === IpcChannels.CUSTOM_SOURCES_CHANGED)
    )
  })

  await check('测试确实加载所有指定生产模块并调用真实 LX native 引擎', () => {
    for (const file of production)
      assert.ok(state.loaded.has(file), 'production module was not loaded: ' + file)
    assert.ok(state.inspectCalls >= 3)
    assert.ok(state.resolveCalls >= 1)
  })
} finally {
  hooks.deregister()
  delete globalThis.__m97Sources
  assert.ok(
    path
      .resolve(temporary)
      .startsWith(path.join(path.resolve(os.tmpdir()), 'kunyin-electron-sources-'))
  )
  await fsp.rm(temporary, { recursive: true, force: true })
}

console.log(`M97 Electron 自定义音源：${pass} 通过，${fail} 失败`)
process.exit(fail === 0 ? 0 : 1)
