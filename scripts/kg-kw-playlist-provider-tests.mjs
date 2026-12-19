import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { fileURLToPath } from 'node:url'

const live = process.argv.includes('--live')
const requests = []
const replies = []
const networkKey = '__playlistProviderNetFetch'
const electron = `data:text/javascript,${encodeURIComponent(
  `export const net = { fetch: globalThis.${networkKey} }`
)}`

globalThis[networkKey] = async (url, options) => {
  requests.push(new URL(url))
  if (live) return fetch(url, options)
  assert.ok(replies.length, `Unexpected request ${url}`)
  return Response.json(replies.shift())
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'electron') return { url: electron, shortCircuit: true }
    if (specifier === '@common') {
      const module = new URL('../src/common/types/music.ts', import.meta.url)
      return { url: module.href, shortCircuit: true }
    }
    if (specifier.startsWith('.') && context.parentURL?.startsWith('file:')) {
      for (const suffix of ['.ts', '/index.ts']) {
        const module = new URL(specifier + suffix, context.parentURL)
        if (existsSync(fileURLToPath(module))) return { url: module.href, shortCircuit: true }
      }
    }
    return nextResolve(specifier, context)
  }
})

const { KgProvider } = await import('../src/main/providers/kg/index.ts')
const { KwProvider } = await import('../src/main/providers/kw/index.ts')

const kg = new KgProvider()
const kw = new KwProvider()

if (live) {
  const size = 100
  await Promise.all(
    [kg, kw].map(async (provider) => {
      const first = await provider.searchPlaylist('周杰伦', 0, 10)
      assert.ok(first.hasNext)
      const next = await provider.searchPlaylist('周杰伦', 1, 10)
      assert.ok(next.result.length && next.result[0].id !== first.result[0]?.id)
      for (const hit of first.result) {
        if (hit.total <= size) continue
        const detail = await provider.getPlayListInfo(hit.id)
        if (!detail || detail.total <= size) continue
        const tracks = []
        for (let page = 0; page * size < detail.total; page++) {
          const result = await provider.getPlayListSongs(hit.id, page, size)
          assert.equal(result.hasNext, (page + 1) * size < detail.total)
          assert.notEqual(result.result[0]?.id, tracks.at(-size)?.id)
          tracks.push(...result.result)
        }
        assert.equal(tracks.length, detail.total)
        assert.ok(tracks.every((track) => track.type === provider.source && track.title.length > 0))
        console.log(`${provider.source} ${detail.id} ${detail.name}: ${tracks.length} tracks`)
        return
      }
      assert.fail(`No ${provider.source} search hit exposed a full multi-page playlist`)
    })
  )
} else {
  const kgInfo = { specialid: 13, specialname: '<em>春天</em>', songcount: 3 }
  const kgTrack = {
    album_audio_id: 27,
    filename: '乐队 - 歌名 - 现场',
    duration: 123,
    hash: 'primary-hash',
    '320hash': 'secondary-hash',
    filesize: 100000,
    '320filesize': 150000
  }
  replies.push(
    { errcode: 0, data: { total: 4, info: [kgInfo, null] } },
    { errcode: 0, data: kgInfo },
    { errcode: 0, data: { total: 3, info: [kgTrack] } },
    { errcode: 0, data: { total: 3, info: [{ ...kgTrack, hash: '', filesize: 0 }] } },
    { errcode: 7 }
  )
  const kgSearch = await kg.searchPlaylist('春 & 夏', 1, 1)
  assert.deepEqual(
    kgSearch.result.map((hit) => [hit.source, hit.id, hit.name]),
    [['kg', '13', '春天']]
  )
  assert.equal(kgSearch.hasNext, true)
  assert.equal(requests[0].searchParams.get('keyword'), '春 & 夏')
  assert.equal(requests[0].searchParams.get('page'), '2')
  assert.equal(
    (await kg.getPlayListInfo('https://www.kugou.com/yy/special/single/13.html')).total,
    3
  )
  const kgSongs = await kg.getPlayListSongs('13', 1, 1)
  assert.equal(kgSongs.hasNext, true)
  assert.equal(kgSongs.result[0].title, '歌名 - 现场')
  assert.equal(kgSongs.result[0].artist, '乐队')
  assert.equal(kgSongs.result[0].duration, 123000)
  assert.equal(kgSongs.result[0].qualities['320k'].hash, 'secondary-hash')
  assert.equal(requests.at(-1).searchParams.get('page'), '2')
  const kgLastPage = await kg.getPlayListSongs('13', 2, 1)
  assert.equal(kgLastPage.hasNext, false)
  assert.equal(kgLastPage.result[0].id, 27)
  await assert.rejects(kg.searchPlaylist('失败'), /酷狗歌单目录暂不可用/)

  const kwHit = { playlistid: '13', name: '夏天&nbsp;歌单', songnum: '3' }
  const kwTrack = {
    id: '14',
    name: '夏&amp;秋',
    artist: '甲&乙',
    artistid: '6&7',
    duration: '200',
    N_MINFO: 'level:p,bitrate:320,format:mp3,size:9.31Mb'
  }
  replies.push(
    { TOTAL: '4', abslist: [kwHit, null] },
    { result: 'ok', title: kwHit.name, total: 3 },
    { result: 'ok', total: 3, musiclist: [kwTrack] },
    { result: 'ok', total: 3, musiclist: [{ ...kwTrack, N_MINFO: undefined }] },
    { TOTAL: '0', abslist: [] },
    { result: 'error' }
  )
  const kwSearch = await kw.searchPlaylist('夏天', 1, 1)
  assert.deepEqual(
    kwSearch.result.map((hit) => [hit.source, hit.id, hit.name]),
    [['kw', '13', '夏天 歌单']]
  )
  assert.equal(kwSearch.hasNext, true)
  assert.equal(requests.at(-1).searchParams.get('pcjson'), '1')
  assert.equal(requests.at(-1).searchParams.get('pn'), '1')
  assert.equal((await kw.getPlayListInfo('https://www.kuwo.cn/playlist_detail/13')).total, 3)
  const kwSongs = await kw.getPlayListSongs('13', 1, 1)
  assert.equal(kwSongs.result[0].title, '夏&秋')
  assert.deepEqual(
    kwSongs.result[0].singers.map((singer) => singer.singerId),
    [6, 7]
  )
  assert.equal(kwSongs.result[0].duration, 200000)
  assert.equal(kwSongs.result[0].qualities['320k'].bitrate, 320)
  assert.equal(kwSongs.hasNext, true)
  const kwLastPage = await kw.getPlayListSongs('13', 2, 1)
  assert.equal(kwLastPage.hasNext, false)
  assert.deepEqual(kwLastPage.result[0].qualities, {})
  assert.deepEqual((await kw.searchPlaylist('无结果')).result, [])
  await assert.rejects(kw.getPlayListSongs('13'), /暂时无法读取酷我歌单曲目/)
  assert.equal(await kg.getPlayListInfo('非法 ID'), null)
  assert.equal(await kw.getPlayListInfo('非法 ID'), null)
  assert.equal(replies.length, 0)
}
console.log('酷狗、酷我歌单 Provider 检查通过')
