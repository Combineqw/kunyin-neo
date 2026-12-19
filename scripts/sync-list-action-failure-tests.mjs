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
 * 另一个缺陷（同文件 tryPushListData，:140-156）：推送失败时只置 pendingLocalPush = true，
 * 而这个标志唯一的消费点是 scheduleReadyFlush（:185-198），只在 listReady 由假转真那一次
 * 发生。listReady 已为真时它再没人接，这次本地变更就永久丢了——直到用户再改一次歌单。
 *
 * 断言行为（lastSyncedMd5 是否被覆盖、有无告警、失败后能否自动重试），不匹配源码文本。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { registerHooks, stripTypeScriptTypes } from 'node:module'
import { fileURLToPath } from 'node:url'

const STUBS = new Map()
STUBS.set('stub:common', "export function getMusicItemKey(item) { return String(item && item.mid) + '@' + String(item && item.type) }; export function getZeroIdKugouHash() { return undefined }")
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

const liveBridges = []

function makeBridge() {
  ctl.playlists = PL.slice()
  ctl.throwOn = null
  ctl.calls.length = 0
  const handlers = new Map()
  const rpc = { register: (name, fn) => handlers.set(name, fn), call: async () => null }
  const bridge = new SyncListBridge(() => 'push')
  bridge.registerHandlers(rpc)
  liveBridges.push(bridge)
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
console.log('4. 推送失败后必须自动重试，不能等到用户再改一次歌单')
{
  const { bridge, rpc } = makeBridge();
  let fail = true;
  const attempts = [];
  rpc.call = async (method, args) => {
    attempts.push(args && args.action);
    if (fail) throw new Error('network down');
    return null;
  };
  bridge.listReady = true;
  bridge.lastSyncedMd5 = null;
  await bridge.tryPushListData();
  check('首次推送确实尝试过', () => assert.ok(attempts.length === 1));
  check('失败后 lastSyncedMd5 没有被推进', () => assert.equal(bridge.lastSyncedMd5, null));
  check('失败后已排入重试定时器', () => assert.ok(bridge.retryTimer, '没有任何重试定时器'));
  fail = false;
  const timer = bridge.retryTimer;
  if (timer) {
    bridge.retryTimer = null;
    await timer._onTimeout();
    await new Promise((r) => setImmediate(r));
  }
  check('重试成功后确实把列表推上去了', () => assert.ok(attempts.length >= 2, '只尝试了 ' + attempts.length + ' 次'));
  check('重试成功后 lastSyncedMd5 被推进', () => assert.equal(typeof bridge.lastSyncedMd5, 'string'));
  check('重试成功后定时器被清掉，不会继续空转', () => assert.equal(bridge.retryTimer, null));
}

console.log('');
console.log('5. 断开时重试定时器必须被清掉，不能留着打空 RPC')
{
  const { bridge, rpc } = makeBridge();
  rpc.call = async () => {
    throw new Error('network down');
  };
  bridge.listReady = true;
  bridge.lastSyncedMd5 = null;
  await bridge.tryPushListData();
  check('失败后已排入重试定时器', () => assert.ok(bridge.retryTimer));
  bridge.unregisterHandlers();
  check('断开后重试定时器被清掉', () => assert.equal(bridge.retryTimer, null));
  check('断开后重试计数复位', () => assert.equal(bridge.retryAttempts, 0));
}

console.log('');
console.log('6. 服务端不发握手结束通知时，本地变更不能永远排队')
{
  const { bridge, rpc } = makeBridge();
  const pushed = [];
  rpc.call = async (method, args) => {
    pushed.push(args && args.action);
    return null;
  };
  bridge.listReady = false;
  bridge.pendingLocalPush = true;
  await bridge.tryPushListData();
  check('listReady 为假时本地变更只能排队，不推送', () => assert.equal(pushed.length, 0));

  const dog = bridge.readyWatchdogTimer;
  check('registerHandlers 之后就排入了握手看门狗', () => assert.ok(dog, '没有看门狗定时器'));
  if (dog) {
    bridge.readyWatchdogTimer = null;
    await dog._onTimeout();
    // markHandshakeFinished 内部还会排一个 setTimeout(0) 的 readyFlush，必须等真实定时器
    await new Promise((r) => setTimeout(r, 20));
  }
  check('看门狗超时后 listReady 被置真', () => assert.equal(bridge.listReady, true));
  check('攒下的本地变更被推出去', () => assert.ok(pushed.length >= 1, '排队中的变更被丢了'));
  bridge.unregisterHandlers();
}

for (const b of liveBridges) b.unregisterHandlers()

console.log('');
console.log('同步远端动作失败处理：' + passed + ' 通过，' + failed + ' 失败')
if (failed > 0) process.exit(1)
