/**
 * LX 同步「远端动作应用失败」守卫。
 *
 * 缺陷（src/main/modules/sync/listBridge.ts:352-364 handleSyncAction）：
 *   try { this.dispatchAction(kind, data) } catch { <空 catch，异常被吞掉> }
 *   store.refreshAfterRestore()
 *   this.lastSyncedMd5 = md5OfListData(this.buildListData())
 * 服务端下发的动作没应用成功，本地却被记成「已与服务器一致」：
 * 下一次推送因 md5 相同被跳过 → 本地与服务端永久分歧；
 * 任何后续本地改动又会把服务端刚删掉的歌原样推回去（复活）。
 *
 * 断言行为（lastSyncedMd5 是否被覆盖、有无告警、失败后能否重新推送），不匹配源码文本。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { registerHooks, stripTypeScriptTypes } from 'node:module'
import { fileURLToPath } from 'node:url'

const STUBS = new Map()
STUBS.set('stub:common', "export function getMusicItemKey(item) { return String(item && item.mid) + '@' + String(item && item.type) }")
STUBS.set('stub:store', "export const ctl = { playlists: [], throwOn: null, calls: [] }\nfunction guard(name) {\n  ctl.calls.push(name)\n  if (ctl.throwOn === name) throw new Error('boom:' + name)\n}\nexport function getPlaylists() { guard('getPlaylists'); return ctl.playlists }\nexport function getTrialPlaylistId() { return 1 }\nexport function getFavoritesPlaylistId() { return 2 }\nexport function queryPlaylistSongs() { guard('queryPlaylistSongs'); return [] }\nexport function queryPlaylistSongsRaw() { guard('queryPlaylistSongsRaw'); return [] }\nexport function appendSongDirect() { guard('appendSongDirect') }\nexport function addToPlaylistDirect() { guard('addToPlaylistDirect') }\nexport function shiftPositionsDirect() { guard('shiftPositionsDirect') }\nexport function setRemoteIdDirect() { guard('setRemoteIdDirect') }\nexport function refreshAfterRestore() { guard('refreshAfterRestore') }\nexport function onLibraryChange() { return () => {} }\nexport function clearPlaylistDirect() { guard('clearPlaylistDirect') }\nexport function createPlaylistDirect() { guard('createPlaylistDirect') }\nexport function deletePlaylistDirect() { guard('deletePlaylistDirect') }\nexport function moveSongInPlaylistDirect() { guard('moveSongInPlaylistDirect') }\nexport function removeFromPlaylistDirect() { guard('removeFromPlaylistDirect') }\nexport function renamePlaylistDirect() { guard('renamePlaylistDirect') }")

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@common') return { url: 'stub:common', shortCircuit: true, format: 'module' }
    if (specifier === '../../store/library')
      return { url: 'stub:store', shortCircuit: true, format: 'module' }
    try {
      return nextResolve(specifier, context)
    } catch (error) {
      if (!specifier.startsWith('.') || !context.parentURL) throw error
      for (const suffix of ['.ts', '/index.ts']) {
        try {
          return nextResolve(specifier + suffix, context)
        } catch {
          /* 继续试下一个后缀 */
        }
      }
      throw error
    }
  },
  load(url, context, nextLoad) {
    if (url.startsWith('stub:'))
      return { format: 'module', source: STUBS.get(url), shortCircuit: true }
    if (url.endsWith('.ts')) {
      const source = stripTypeScriptTypes(readFileSync(fileURLToPath(url), 'utf8'), {
        mode: 'transform'
      })
      return { format: 'module', source, shortCircuit: true }
    }
    return nextLoad(url, context)
  }
})

const { SyncListBridge } = await import('../src/main/modules/sync/listBridge.ts')
const { ctl } = await import('stub:store')

let passed = 0
let failed = 0
function check(name, fn) {
  try {
    fn()
    passed++;
    console.log('  ok   ' + name)
  } catch (e) {
    failed++;
    console.log('  FAIL ' + name + ' -> ' + (e && e.message ? e.message.split(String.fromCharCode(10))[0] : e))
  }
}

const PL = [
  { id: 1, name: '试听', createdAt: 0, isSystem: true, systemKind: 'trial' },
  { id: 2, name: '收藏', createdAt: 0, isSystem: true, systemKind: 'favorites' },
  { id: 3, name: '我的歌单', createdAt: 1, isSystem: false }
]

const SONG = { source: 'tx', name: 'x', singer: 'y', interval: '00:30', meta: { id: 123, songId: 'm1' } }

function makeBridge() {
  ctl.playlists = PL.slice()
  ctl.throwOn = null
  ctl.calls.length = 0
  const handlers = new Map()
  const rpc = { register: (name, fn) => handlers.set(name, fn), call: async () => null }
  const bridge = new SyncListBridge(() => 'push')
  bridge.registerHandlers(rpc)
  return { bridge, rpc, dispatchAction: (action) => handlers.get('onListSyncAction')([action]) }
}

function quietly(fn) {
  const warns = []
  const orig = console.warn
  console.warn = (...args) => warns.push(args.join(' '))
  try {
    fn()
  } finally {
    console.warn = orig
  }
  return warns
}

console.log('1. 正常路径：动作应用成功后基线必须前进')
{
  const { bridge, dispatchAction } = makeBridge()
  bridge.lastSyncedMd5 = 'BASELINE'
  dispatchAction({ action: 'list_music_add', data: { listId: 'default', musicInfos: [] } })
  check('应用成功 → lastSyncedMd5 被更新', () => assert.notEqual(bridge.lastSyncedMd5, 'BASELINE'))
  check('应用成功 → 新基线是 md5 字符串', () => assert.equal(typeof bridge.lastSyncedMd5, 'string'))
}

console.log('');
console.log('2. 失败路径：动作抛错时不得把本地记成「已同步」')
{
  const { bridge, dispatchAction } = makeBridge()
  bridge.lastSyncedMd5 = 'BASELINE'
  ctl.throwOn = 'appendSongDirect'
  const warns = quietly(() =>
    dispatchAction({ action: 'list_music_add', data: { listId: 'default', musicInfos: [SONG] } })
  )
  check('store 确实抛过（失败场景构造有效）', () => assert.ok(ctl.calls.includes('appendSongDirect')))
  check('应用失败 → lastSyncedMd5 保持原值，不被覆盖', () =>
    assert.equal(bridge.lastSyncedMd5, 'BASELINE')
  )
  check('应用失败 → 必须留下告警日志', () => assert.ok(warns.length > 0, '失败被静默吞掉了'))
  check('告警里带动作名', () => assert.ok(warns.some((w) => w.includes('list_music_add'))))
  check('告警里带原始错误信息', () =>
    assert.ok(warns.some((w) => w.includes('boom:appendSongDirect')))
  )
}

console.log('');
console.log('3. 失败后本地再变更，必须能重新推送（不能因基线被污染而跳过）')
{
  const { bridge, rpc, dispatchAction } = makeBridge()
  const pushed = []
  rpc.call = async (method, args) => {
    pushed.push(method)
    return null
  }
  bridge.listReady = true
  bridge.lastSyncedMd5 = 'BASELINE'
  ctl.throwOn = 'appendSongDirect'
  quietly(() =>
    dispatchAction({ action: 'list_music_add', data: { listId: 'default', musicInfos: [SONG] } })
  )
  ctl.throwOn = null
  await bridge.tryPushListData()
  check('失败后推送不被 md5 短路，确实发出 RPC', () => assert.ok(pushed.length > 0))
}

console.log('');
console.log('同步远端动作失败处理：' + passed + ' 通过，' + failed + ' 失败')
if (failed > 0) process.exit(1)
