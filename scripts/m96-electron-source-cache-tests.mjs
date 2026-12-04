/**
 * Electron 音源 URL 缓存回归：实际 LX codec → urlCache → LruJsonStore。
 * 仅把 core/paths 指向临时目录；身份计算、LRU、JSON 读写均运行生产实现。
 * 运行：node scripts/m96-electron-source-cache-tests.mjs
 */
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { registerHooks, stripTypeScriptTypes } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = process.env.M96_FIXTURE_ROOT
  ? resolve(process.env.M96_FIXTURE_ROOT)
  : resolve(dirname(fileURLToPath(import.meta.url)), '..')
const commonUrl = pathToFileURL(join(root, 'src/common/types/music.ts')).href
const lruUrl = pathToFileURL(join(root, 'src/main/cache/lruStore.ts')).href
const temporary = mkdtempSync(join(tmpdir(), 'kunyin-m96-cache-'))
const cacheFile = join(temporary, 'url-cache.json')
const realNow = Date.now
let now = realNow()
let pass = 0
let fail = 0
let cache

const media = (name, overrides = {}) => ({
  source: 'kg',
  playUrl: `https://example.invalid/${name}.mp3`,
  expire: now + 600_000,
  isSuccess: true,
  quality: '320k',
  ...overrides
})
const legacy = media('legacy-wrong-song')
writeFileSync(cacheFile, JSON.stringify([['kg_0_320k', legacy]]), 'utf8')

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@common') return { url: commonUrl, shortCircuit: true, format: 'module' }
    if (specifier === '../core/paths' && context.parentURL === lruUrl) {
      return { url: 'stub:m96-paths', shortCircuit: true, format: 'module' }
    }
    try {
      return nextResolve(specifier, context)
    } catch (error) {
      if (!specifier.startsWith('.') || !context.parentURL) throw error
      for (const suffix of ['.ts', '/index.ts']) {
        try {
          return nextResolve(specifier + suffix, context)
        } catch {
          // Try the next supported TypeScript import form.
        }
      }
      throw error
    }
  },
  load(url, context, nextLoad) {
    if (url === 'stub:m96-paths') {
      return {
        format: 'module',
        shortCircuit: true,
        source: `import { join } from 'node:path'
export const DATA_CACHE_SUBDIR = 'cache'
export function appDataPath(...segments) {
  return join(${JSON.stringify(temporary)}, ...segments.slice(1))
}`
      }
    }
    if (url.endsWith('.ts')) {
      return {
        format: 'module',
        source: stripTypeScriptTypes(readFileSync(fileURLToPath(url), 'utf8'), { mode: 'transform' }),
        shortCircuit: true
      }
    }
    return nextLoad(url, context)
  }
})

function check(name, fn) {
  try {
    fn()
    pass++
    console.log('  ok   ' + name)
  } catch (error) {
    fail++
    console.error('  FAIL ' + name + ' -> ' + error.message)
  }
}

try {
  Date.now = () => now
  cache = await import(pathToFileURL(join(root, 'src/main/cache/urlCache.ts')).href)
  const { songFromJson } = await import(pathToFileURL(join(root, 'src/main/modules/sync/codec.ts')).href)
  const { LruJsonStore } = await import(lruUrl)
  const { getMusicItemKey } = await import(commonUrl)
  const song = (hash) => songFromJson({
    source: 'kg',
    name: `LX ${hash}`,
    singer: 'cache regression',
    interval: '03:20',
    meta: { songId: 0, hash, _qualitys: { '320k': { hash, size: '4.00 MB' } } }
  })
  const songA = song('hash-a')
  const songB = song('hash-b')
  assert.ok(songA && songB, '真实 LX codec 应能解码 id=0 的酷狗歌曲')
  assert.equal(songA.id, 0)
  assert.equal(songB.id, 0)
  const infoA = media('song-a')
  const infoB = media('song-b')

  check('旧版碰撞键从真实 JSON 载入后不再命中', () => {
    assert.equal(cache.countCachedMediaInfo(), 1, '应确实读取旧文件，而非空缓存假通过')
    assert.equal(cache.getCachedMediaInfo(songA, '320k'), null)
    assert.equal(cache.getCachedMediaInfo(songB, '320k'), null)
  })
  cache.clearMediaInfoCache()

  check('LX 同步两首 KG id=0 歌曲按 hash 分别命中', () => {
    cache.setCachedMediaInfo(songA, '320k', infoA)
    cache.setCachedMediaInfo(songB, '320k', infoB)
    assert.equal(cache.countCachedMediaInfo(), 2)
    assert.deepEqual(cache.getCachedMediaInfo(songA, '320k'), infoA)
    assert.deepEqual(cache.getCachedMediaInfo(songB, '320k'), infoB)
    assert.equal(cache.getCachedMediaInfo(songA, '128k'), null)
  })

  const source1 = 'custom:private@revision-1'
  const source2 = 'custom:private@revision-2'
  const source3 = 'custom:another@revision-1'
  const revision1 = media('revision-1')
  const revision2 = media('revision-2')
  const another = media('another-source')
  check('同曲的内置源、不同音源与同源不同版本互相隔离', () => {
    cache.setCachedMediaInfo(songA, '320k', revision1, source1)
    cache.setCachedMediaInfo(songA, '320k', revision2, source2)
    cache.setCachedMediaInfo(songA, '320k', another, source3)
    assert.deepEqual(cache.getCachedMediaInfo(songA, '320k'), infoA)
    assert.deepEqual(cache.getCachedMediaInfo(songA, '320k', 'builtin'), infoA)
    assert.deepEqual(cache.getCachedMediaInfo(songA, '320k', source1), revision1)
    assert.deepEqual(cache.getCachedMediaInfo(songA, '320k', source2), revision2)
    assert.deepEqual(cache.getCachedMediaInfo(songA, '320k', source3), another)
  })

  check('失效仅影响指定音源版本、歌曲及音质', () => {
    cache.setCachedMediaInfo(songA, '128k', infoA, source1)
    cache.setCachedMediaInfo(songB, '320k', infoB, source1)
    cache.invalidateMediaInfo(songA, '320k', source1)
    assert.equal(cache.getCachedMediaInfo(songA, '320k', source1), null)
    assert.deepEqual(cache.getCachedMediaInfo(songA, '128k', source1), infoA)
    assert.deepEqual(cache.getCachedMediaInfo(songB, '320k', source1), infoB)
    assert.deepEqual(cache.getCachedMediaInfo(songA, '320k', source2), revision2)
    assert.deepEqual(cache.getCachedMediaInfo(songA, '320k'), infoA)
    cache.invalidateMediaInfo(songA, '320k')
    assert.equal(cache.getCachedMediaInfo(songA, '320k', 'builtin'), null)
    assert.deepEqual(cache.getCachedMediaInfo(songA, '320k', source3), another)
  })

  check('失败、空地址与无有效时效的结果不新增或覆盖可用缓存', () => {
    const invalid = [
      media('failed', { isSuccess: false }),
      media('empty', { playUrl: '' }),
      media('no-expiry', { expire: 0 }),
      media('expired', { expire: now - 1 }),
      media('almost-expired', { expire: now + 59_999 })
    ]
    cache.setCachedMediaInfo(songA, '320k', infoA, 'valid')
    const before = cache.countCachedMediaInfo()
    for (const result of invalid) {
      cache.setCachedMediaInfo(songA, '320k', result, 'valid')
      cache.setCachedMediaInfo(songA, '320k', result, 'invalid')
      assert.deepEqual(cache.getCachedMediaInfo(songA, '320k', 'valid'), infoA)
      assert.equal(cache.getCachedMediaInfo(songA, '320k', 'invalid'), null)
    }
    assert.equal(cache.countCachedMediaInfo(), before)
  })

  check('缓存命中每次重新检查剩余时效，不返回已经过期的旧成功', () => {
    const boundary = media('boundary', { expire: now + 60_000 })
    cache.setCachedMediaInfo(songA, '320k', boundary, 'boundary')
    assert.deepEqual(cache.getCachedMediaInfo(songA, '320k', 'boundary'), boundary)
    now++
    assert.equal(cache.getCachedMediaInfo(songA, '320k', 'boundary'), null)
    now += 600_000
    cache.setCachedMediaInfo(songA, '320k', media('failed', { isSuccess: false }), 'valid')
    assert.equal(cache.getCachedMediaInfo(songA, '320k', 'valid'), null)
  })

  cache.clearMediaInfoCache()
  const track = (id) => ({ ...songA, type: 'wy', id })
  check('实际 LRU 容量仍为 200，命中会保护最近使用的歌曲', () => {
    for (let id = 0; id < 200; id++) cache.setCachedMediaInfo(track(id), '320k', media('track-' + id))
    assert.ok(cache.getCachedMediaInfo(track(0), '320k'))
    cache.setCachedMediaInfo(track(200), '320k', media('track-200'))
    assert.equal(cache.countCachedMediaInfo(), 200)
    assert.equal(cache.getCachedMediaInfo(track(1), '320k'), null)
    assert.ok(cache.getCachedMediaInfo(track(0), '320k'))
    assert.ok(cache.getCachedMediaInfo(track(200), '320k'))
  })

  // 等待生产实现的 500ms 防抖写盘，随后用另一个真实 Store 重新读取。
  await new Promise((done) => setTimeout(done, 650))
  check('版本化 namespace 身份键由实际 LruJsonStore 持久化并可重载', () => {
    const entries = JSON.parse(readFileSync(cacheFile, 'utf8'))
    assert.equal(entries.length, 200)
    const reloaded = new LruJsonStore('url-cache.json', 200)
    assert.equal(reloaded.size(), 200)
    const key = JSON.stringify(['media-v2', 'builtin', getMusicItemKey(track(200)), '320k'])
    assert.equal(reloaded.get(key).playUrl, 'https://example.invalid/track-200.mp3')
    assert.equal(reloaded.get('wy_200_320k'), undefined)
  })

  check('清空通过真实存储同步落盘，保持现有设置页语义', () => {
    cache.clearMediaInfoCache()
    assert.equal(cache.countCachedMediaInfo(), 0)
    assert.deepEqual(JSON.parse(readFileSync(cacheFile, 'utf8')), [])
  })
} finally {
  Date.now = realNow
  if (cache) cache.clearMediaInfoCache()
  rmSync(temporary, { recursive: true, force: true })
}

console.log(`\nM96 Electron 音源缓存：${pass} 通过，${fail} 失败`)
if (fail) process.exitCode = 1
