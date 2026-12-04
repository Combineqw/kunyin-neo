import assert from 'node:assert/strict'
import { register } from 'node:module'
import { test } from 'node:test'

register('./typescript-test-loader.mjs', import.meta.url)

const { createPlaylistTrackMatcher } = await import('../src/main/providers/matchTrack.ts')

const sourceTrack = {
  type: 'wy',
  id: 27731176,
  title: '白玫瑰',
  artist: '陈奕迅',
  album: 'What’s Going On...?',
  cover: '',
  duration: 239_500,
  qualities: {}
}
const appleTrack = {
  ...sourceTrack,
  type: 'am',
  id: 1591824000,
  artist: '陳奕迅',
  duration: 239_032
}

function setup(find) {
  const calls = []
  const match = createPlaylistTrackMatcher((source) => ({
    async search(keyword, page, size, options) {
      calls.push({ source, keyword, page, size, options })
      const result = await find(keyword, source)
      return { source, hasNext: true, page, size, result }
    }
  }))
  return { match, calls }
}

test('uses the Apple catalog identity for a simplified Chinese NetEase entry', async () => {
  const { match, calls } = setup(() => [
    { ...appleTrack, id: 10, artist: '陳奕迅與他的朋友' },
    { ...appleTrack, id: 11, artist: '周杰倫' },
    { ...appleTrack, id: 12, type: 'wy' },
    appleTrack,
    { ...appleTrack, id: 13, album: '精選輯', duration: 240_000 }
  ])

  const playlistItem = { ...sourceTrack }
  assert.equal(await match('am', playlistItem), appleTrack)
  assert.deepEqual(playlistItem, sourceTrack)
  assert.deepEqual(calls, [
    { source: 'am', keyword: '白玫瑰 陈奕迅', page: 0, size: 15, options: { throwOnError: true } }
  ])
})

test('filters different versions, album-only concerts, and implausible runtimes', async () => {
  const { match, calls } = setup(() => [
    { ...appleTrack, id: 1, title: '白玫瑰 (Live)' },
    { ...appleTrack, id: 2, title: '白玫瑰 (Cover)' },
    { ...appleTrack, id: 3, title: '白玫瑰 (DJ Remix)' },
    { ...appleTrack, id: 4, album: 'DUO 陳奕迅演唱會' },
    { ...appleTrack, id: 5, duration: 266_080 }
  ])

  assert.equal(await match('am', sourceTrack), null)
  assert.deepEqual(
    calls.map(({ keyword }) => keyword),
    ['白玫瑰 陈奕迅', '白玫瑰']
  )
})

test('matches the same live version and applies the base-title fallback', async () => {
  const concertTrack = { ...appleTrack, id: 2, title: '白玫瑰 (Live)', duration: 250_000 }
  const { match, calls } = setup((keyword) =>
    keyword === '白玫瑰' ? [appleTrack, concertTrack] : []
  )

  assert.equal(
    await match('am', { ...sourceTrack, title: '白玫瑰（現場版）', duration: 250_000 }),
    concertTrack
  )
  assert.deepEqual(
    calls.map(({ keyword }) => keyword),
    ['白玫瑰（現場版） 陈奕迅', '白玫瑰']
  )
})

test('requires all artists and reconciles featured credits across catalogs', async () => {
  const source = {
    ...sourceTrack,
    title: 'Love the Way You Lie',
    artist: 'Eminem、Rihanna',
    singers: [
      { name: 'Eminem', singerId: 1 },
      { name: 'Rihanna', singerId: 2 }
    ],
    duration: 263_000
  }
  const candidate = {
    ...appleTrack,
    title: 'Love the Way You Lie (feat. Rihanna)',
    artist: 'Eminem',
    singers: [{ name: 'Eminem', singerId: 11 }],
    duration: 263_000
  }
  const { match, calls } = setup(() => [
    { ...candidate, id: 11, title: 'Love the Way You Lie' },
    { ...candidate, id: 12, title: 'Love the Way You Lie (feat. Skylar Grey)' },
    candidate
  ])

  assert.equal(await match('am', source), candidate)
  assert.equal(calls[0].keyword, 'Love the Way You Lie Eminem')
})

test('chooses the original release over compilations and skips ambiguous runtimes', async () => {
  const first = { ...appleTrack, id: 1, album: 'Collection 1', duration: 237_000 }
  const second = { ...appleTrack, id: 2, album: 'Collection 2', duration: 242_000 }
  const { match } = setup(() => [first, second, { ...first }])

  assert.equal(await match('am', sourceTrack), null)
  assert.equal(await match('am', { ...sourceTrack, album: 'Collection 2' }), second)
  assert.equal(await match('am', { ...sourceTrack, duration: 0 }), null)
})

test('keeps a same-source entry and handles the QQ cloud catalog playback identity', async () => {
  const qqTrack = { ...appleTrack, type: 'qq', id: 72, mid: 'a-track-mid' }
  const qqCloudTrack = { ...qqTrack, id: 73, mid: 'a-qq-cloud-track-mid' }
  const { match, calls } = setup(() => [qqCloudTrack])

  assert.equal(await match('qq', qqTrack), qqTrack)
  assert.equal(await match('local', sourceTrack), null)
  assert.equal(await match('am', { ...sourceTrack, artist: 'Unknown' }), null)
  assert.equal(calls.length, 0)
  assert.equal(await match('qqc', qqTrack), qqCloudTrack)
})

test('shares concurrent requests and keeps successful results by source and track identity', async () => {
  let reply
  const deferred = new Promise((resolve) => {
    reply = resolve
  })
  const { match, calls } = setup(() => deferred)

  const kgTrack = { ...sourceTrack, type: 'kg', hash: 'first-track-hash', id: 0 }
  const first = match('am', kgTrack)
  const duplicate = match('am', { ...kgTrack })
  assert.equal(calls.length, 1)
  reply([appleTrack])

  assert.deepEqual(await Promise.all([first, duplicate]), [appleTrack, appleTrack])
  assert.equal(await match('am', kgTrack), appleTrack)
  assert.equal(calls.length, 1)
  assert.equal(await match('am', { ...kgTrack, hash: 'another-track-hash' }), appleTrack)
  assert.equal(calls.length, 2)
})

test('propagates lookup failures and retries both failures and no-matches', async () => {
  const error = new Error('Apple catalog is unavailable')
  let fail = true
  let candidates = []
  const { match, calls } = setup(() => {
    if (fail) throw error
    return candidates
  })

  await assert.rejects(match('am', sourceTrack), (cause) => cause === error)
  assert.equal(calls.length, 1)
  fail = false
  assert.equal(await match('am', sourceTrack), null)
  candidates = [appleTrack]
  assert.equal(await match('am', sourceTrack), appleTrack)
  assert.equal(calls.length, 4)
})
