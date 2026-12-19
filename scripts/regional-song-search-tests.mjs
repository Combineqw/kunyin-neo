import assert from 'node:assert/strict'
import { register, registerHooks } from 'node:module'
import { test } from 'node:test'
import { createPinia } from 'pinia'

register('./typescript-test-loader.mjs', import.meta.url)
const { searchSongs } = await import('../src/main/providers/searchSongs.ts')

const simplified = '陈奕迅 K歌之王'
const traditional = '陳奕迅 K歌之王'
const taiwan = '計程車'
const song = { type: 'qq', id: 42, title: 'K歌之王', artist: '陳奕迅' }

function providerWithResults(keyword) {
  const calls = []
  return {
    calls,
    async search(query, page, size, options) {
      assert.equal(options.throwOnError, true)
      calls.push([query, page, size])
      const found = query === keyword
      return { source: 'qq', page, size, hasNext: found && page === 0, result: found ? [song] : [] }
    }
  }
}

test('keeps a non-empty primary query and its pagination', async () => {
  const provider = providerWithResults(simplified)
  const result = await searchSongs(provider, simplified, 0, 20)
  assert.equal(result.matchedKeyword, undefined)
  assert.deepEqual(provider.calls, [[simplified, 0, 20]])
})

test('retries a Traditional catalog spelling and exposes the query for the next page', async () => {
  const provider = providerWithResults(traditional)
  const first = await searchSongs(provider, simplified, 0, 20)
  assert.deepEqual(first.result, [song])
  assert.equal(first.matchedKeyword, traditional)
  assert.equal(first.hasNext, true)
  const second = await searchSongs(provider, first.matchedKeyword, 1, 20)
  assert.equal(second.page, 1)
  assert.deepEqual(provider.calls, [[simplified, 0, 20], [traditional, 0, 20], [traditional, 1, 20]])
})

test('tries the Taiwan phrase form only on an empty first page', async () => {
  const provider = providerWithResults(taiwan)
  assert.equal((await searchSongs(provider, '出租车', 0, 20)).matchedKeyword, taiwan)
  const pageTwo = providerWithResults(taiwan)
  assert.deepEqual((await searchSongs(pageTwo, '出租车', 1, 20)).result, [])
  assert.deepEqual(pageTwo.calls, [['出租车', 1, 20]])
})

test('keeps a request failure distinct from an empty catalog result', async () => {
  const failure = new Error('Music catalog unavailable')
  const provider = { search: async () => { throw failure } }
  await assert.rejects(searchSongs(provider, simplified, 0, 20), failure)
})

test('album and artist search preserve the successful provider spelling through pagination and retry', async () => {
  const fixture = { handlers: new Map(), provider: null }
  globalThis.catalogSearchFixture = fixture
  const channelUrl = new URL('../src/common/types/ipc.ts', import.meta.url).href
  const modules = new Map([
    ['mock:catalog-common', `
      export { IpcChannels } from ${JSON.stringify(channelUrl)}
      export const PLATFORMS = ['qq']
      export function runSourceSearches() { throw new Error('Unexpected aggregate search') }
    `],
    ['mock:catalog-handlers', `
      export function handle(channel, handler) {
        globalThis.catalogSearchFixture.handlers.set(channel, handler)
      }
    `],
    ['mock:catalog-provider', `
      export function getProvider(source) {
        return source === 'qq' ? globalThis.catalogSearchFixture.provider : undefined
      }
    `]
  ])
  const imports = new Map([
    ['@common', 'mock:catalog-common'],
    ['../helpers', 'mock:catalog-handlers'],
    ['../../providers', 'mock:catalog-provider']
  ])
  const hook = registerHooks({
    resolve(specifier, context, nextResolve) {
      const url = imports.get(specifier)
      return url ? { url, shortCircuit: true } : nextResolve(specifier, context)
    },
    load(url, context, nextLoad) {
      const source = modules.get(url)
      return source ? { format: 'module', source, shortCircuit: true } : nextLoad(url, context)
    }
  })
  try {
    const { IpcChannels } = await import(channelUrl)
    const { registerDiscoverHandlers } = await import('../src/main/ipc/handlers/discover.ts')
    const { useSearchStore } = await import('../src/renderer/src/stores/search.ts')
    registerDiscoverHandlers()
    globalThis.window = {
      api: {
        discover: {
          searchAlbum: fixture.handlers.get(IpcChannels.DISCOVER_SEARCH_ALBUM),
          searchArtist: fixture.handlers.get(IpcChannels.DISCOVER_SEARCH_ARTIST)
        }
      }
    }
    for (const [kind, method, results] of [
      ['album', 'searchAlbum', 'albumResults'],
      ['artist', 'searchArtist', 'artistResults']
    ]) {
      const calls = []
      const name = kind === 'album' ? '陳奕迅 K歌之王' : '陳奕迅'
      const original = kind === 'album' ? simplified : '陈奕迅'
      const failure = new Error('Catalog offline')
      let failPage = false
      let failPrimary = false
      fixture.provider = {
        async [method](query, page, size, options) {
          assert.equal(options.throwOnError, true)
          calls.push([query, page, size])
          if (failPrimary || (failPage && page === 1)) throw failure
          return {
            source: 'qq',
            page,
            size,
            hasNext: query === name && page === 0,
            result: query === name ? [{ id: String(page + 1), name }] : []
          }
        }
      }
      const store = useSearchStore(createPinia())
      store.source = 'qq'
      await store.switchType(kind)
      store.keyword = original
      await store.search()
      assert.deepEqual(store[results], [{ id: '1', name }])
      assert.equal(store.keyword, original)
      assert.equal(store.hasNext, true)
      assert.deepEqual(calls, [[original, 0, 20], [name, 0, 20]])

      failPage = true
      await store.loadMore()
      assert.equal(store.searchError, failure.message)
      assert.deepEqual(store[results], [{ id: '1', name }])
      failPage = false
      await store.retrySearch()
      assert.equal(store.searchError, '')
      assert.deepEqual(store[results], [{ id: '1', name }, { id: '2', name }])
      assert.deepEqual(calls.slice(-2), [[name, 1, 20], [name, 1, 20]])

      failPrimary = true
      const beforeFailure = calls.length
      await store.search()
      assert.equal(store.searchError, failure.message)
      assert.deepEqual(calls.slice(beforeFailure), [[original, 0, 20]])
    }
  } finally {
    hook.deregister()
    delete globalThis.catalogSearchFixture
    delete globalThis.window
  }
})
