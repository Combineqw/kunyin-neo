import assert from 'node:assert/strict'
import { register } from 'node:module'
import { test } from 'node:test'

register('./typescript-test-loader.mjs', import.meta.url)

const { createPlaylistTrackMatcher } = await import('../src/main/providers/matchTrack.ts')
const { regionalSearchVariants } = await import('../src/main/providers/regionalSearch.ts')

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
    ['白玫瑰 陈奕迅', '白玫瑰 陳奕迅', '白玫瑰 Eason Chan', '白玫瑰']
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
    [
      '白玫瑰（現場版） 陈奕迅',
      '白玫瑰（现场版） 陈奕迅',
      '白玫瑰（現場版） 陳奕迅',
      '白玫瑰 陈奕迅',
      '白玫瑰 陳奕迅',
      '白玫瑰 Eason Chan',
      '白玫瑰'
    ]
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
  assert.equal(calls.length, 6)
})

const easonMandarin = {
  ...sourceTrack,
  title: 'K歌之王 (国语)',
  album: '反正是我',
  duration: 218_060
}
const easonMandarinAlbum = {
  ...appleTrack,
  id: 542592145,
  title: 'K歌之王',
  artist: 'Eason Chan',
  album: '反正是我 (國)',
  duration: 218_050
}
const easonCantonese = {
  ...appleTrack,
  id: 542594345,
  title: 'K歌之王',
  album: '打得火熱',
  duration: 222_351
}

test('sends actual Traditional queries and finds the unlabelled Mandarin recording by its album', async () => {
  const { match, calls } = setup((keyword) =>
    keyword === 'K歌之王 (國語) 陳奕迅'
      ? [easonCantonese, easonMandarinAlbum]
      : [easonCantonese]
  )
  assert.equal(await match('am', easonMandarin), easonMandarinAlbum)
  assert.deepEqual(calls.map(({ keyword }) => keyword), [
    'K歌之王 (国语) 陈奕迅',
    'K歌之王 (國語) 陳奕迅'
  ])
})

test('same-language title aliases match while live, Cantonese and unproven versions are skipped', async () => {
  const compilation = {
    ...easonMandarinAlbum,
    artist: '陳奕迅',
    id: 667921993,
    title: 'K歌之王 (國)',
    album: '2013 陳奕迅 Music Life 精選',
    duration: 218_667
  }
  const wrong = [
    easonCantonese,
    { ...easonMandarinAlbum, id: 1, album: '未註明語言的精選' },
    { ...compilation, id: 2, album: '陳奕迅演唱會' },
    { ...compilation, id: 3, title: 'K歌之王 (粵語)' },
    { ...compilation, id: 4, title: 'K歌之王 AIR (Day Version)' }
  ]
  assert.equal(await setup(() => wrong).match('am', easonMandarin), null)
  for (const suffix of ['（普通話版）', ' Mandarin Version', ' 国语版本']) {
    const track = { ...easonMandarin, title: 'K歌之王' + suffix }
    assert.equal(await setup(() => [...wrong, compilation]).match('am', track), compilation)
  }
  assert.equal(
    await setup(() => [...wrong, compilation]).match('am', { ...easonCantonese, type: 'wy' }),
    easonCantonese
  )
})

test('a Mandarin album clue is limited to the documented recording and exact artist', async () => {
  const source = { ...easonMandarin, title: '別首歌曲 (国语版)' }
  const candidate = { ...easonMandarinAlbum, title: '別首歌曲' }
  assert.equal(await setup(() => [candidate]).match('am', source), null)
  assert.equal(
    await setup(() => [{ ...easonMandarinAlbum, artist: 'Eason Chan Orchestra' }]).match('am', easonMandarin),
    null
  )
})

test('uses documented regional title and artist pairs without conflating re-recordings', async () => {
  const source = {
    ...sourceTrack, title: '光年之外', artist: '邓紫棋', duration: 235_500
  }
  const original = {
    ...appleTrack,
    id: 1190070744,
    title: 'Light Years Away (Theme from Movie "Passengers")',
    artist: 'G.E.M.',
    duration: 235_505
  }
  const { match, calls } = setup((keyword) =>
    keyword === 'Light Years Away G.E.M.'
      ? [
          { ...original, id: 1818539844, title: 'Light Years Away (G.E.M. Version)' },
          { ...original, id: 1, artist: 'G.E.M. Orchestra' },
          original
        ]
      : []
  )
  assert.equal(await match('am', source), original)
  assert.ok(calls.some(({ keyword }) => keyword === '光年之外 鄧紫棋'))
  assert.equal(calls.at(-1).keyword, 'Light Years Away G.E.M.')
  assert.equal(await setup(() => [original]).match('am', { ...source, artist: '王菲' }), null)
  assert.equal(await setup(() => [
    { ...original, title: '光年之外 (電影《Passengers》中國區主題曲)', artist: '鄧紫棋' }
  ]).match('am', source).then((song) => song?.id), 1190070744)
})

test('generates simplified, HK and TW spellings without duplicating the original', () => {
  assert.deepEqual(regionalSearchVariants('台湾故事'), ['台湾故事', '台灣故事', '臺灣故事'])
  assert.equal(regionalSearchVariants('台灣故事')[0], '台灣故事')
  assert.deepEqual(regionalSearchVariants('Eason Chan'), ['Eason Chan'])
  assert.deepEqual(regionalSearchVariants('  '), [])
})
