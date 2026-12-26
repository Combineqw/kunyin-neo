// Local LX-protocol-compatible sync server + real SyncClient/SyncListBridge/store E2E smoke (MR-04).
import http from 'node:http'
import { createRequire, registerHooks, stripTypeScriptTypes } from 'node:module'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import assert from 'node:assert/strict'

const repoRoot = resolve(import.meta.dirname, '..')
const require = createRequire(import.meta.url)
const WebSocketPkg = require('ws')
const { WebSocketServer } = WebSocketPkg

const userData = mkdtempSync(join(tmpdir(), 'kunyin-mr04-e2e-profile-'))
const dbPath = join(userData, 'kunyin_music.db')
const rawDb = new DatabaseSync(dbPath)
rawDb.exec(`
  PRAGMA journal_mode = WAL;
  CREATE TABLE songs (song_id INTEGER, source TEXT, song_json TEXT, PRIMARY KEY(song_id, source));
  CREATE TABLE playlists (playlist_id INTEGER PRIMARY KEY, name TEXT, created_at INTEGER,
    remote_source TEXT, remote_id TEXT, auto_refresh INTEGER DEFAULT 0,
    is_system INTEGER DEFAULT 0, system_kind TEXT, sort_order INTEGER DEFAULT 0);
  CREATE TABLE playlist_songs (playlist_id INTEGER, song_id INTEGER, source TEXT,
    added_at INTEGER, position INTEGER, PRIMARY KEY(playlist_id, song_id, source));
  CREATE TABLE song_redirects (song_id INTEGER, source TEXT, target_song_json TEXT, created_at INTEGER);
  CREATE TABLE song_metadata (song_id INTEGER, source TEXT, tags_json TEXT, updated_at INTEGER, PRIMARY KEY(song_id, source));
  CREATE TABLE play_events (id INTEGER PRIMARY KEY AUTOINCREMENT, song_id INTEGER, source TEXT, played_at INTEGER);
  INSERT INTO playlists VALUES
    (1, '试听列表', 1, NULL, NULL, 0, 1, 'trial', 0),
    (2, '我的收藏', 2, NULL, NULL, 0, 1, 'favorites', 0);
`)
const dbFacade = {
  name: dbPath,
  prepare: (...a) => rawDb.prepare(...a),
  transaction: (fn) => (...a) => {
    rawDb.exec('BEGIN IMMEDIATE')
    try {
      const r = fn(...a)
      rawDb.exec('COMMIT')
      return r
    } catch (e) {
      rawDb.exec('ROLLBACK')
      throw e
    }
  }
}
globalThis.__mr04E2e = { db: dbFacade, storeRef: null }

const stubs = new Map([
  ['stub:db', `
    export function getDb() { return globalThis.__mr04E2e.db }
    export const SYSTEM_KIND_FAVORITES='favorites', SYSTEM_KIND_TRIAL='trial',
      SYSTEM_FAVORITES_NAME='favorites', SYSTEM_TRIAL_NAME='试听列表',
      TABLE_PLAYLIST_SONGS='playlist_songs', TABLE_PLAYLISTS='playlists',
      TABLE_PLAY_EVENTS='play_events', TABLE_SONG_METADATA='song_metadata',
      TABLE_SONG_REDIRECTS='song_redirects', TABLE_SONGS='songs';
  `],
  ['stub:daily', 'export function invalidateDailyRecommendations() {}'],
  ['stub:library-index', 'export function scheduleLibraryIndex() {}; export async function readIndexedLibraryPage() { return null }'],
  ['stub:library-live', 'export const readLiveLibraryPage = async () => null, readLiveLibraryPlaylists = async () => null, readLiveLibrarySongs = async () => null, readLiveLibrarySongKeys = async () => null, addLivePlaylistSongs = async () => null, replaceLivePlaylistSongs = async () => false, runLiveLibraryWrite = undefined, runLiveLibraryBatch = undefined'],
  ['stub:settings', 'export function getSettings() { return { list: { addToPlaylistPosition: "bottom" } } }'],
  ['stub:local', 'export function localSongId() { return 0 }'],
  ['stub:request', 'export async function requestRaw(url, init = {}) { const r = await fetch(url, { method: init.method, headers: init.headers }); return { ok: r.ok, status: r.status, text: () => r.text() } }']
])
const alias = {
  './db': 'stub:db',
  './daily-recommendation': 'stub:daily',
  './library-index': 'stub:library-index',
  './library-live': 'stub:library-live',
  './settings': 'stub:settings',
  '../modules/local-music/core': 'stub:local',
  '../../net/request': 'stub:request'
}
const commonUrl = pathToFileURL(join(repoRoot, 'src/common/types/music.ts')).href
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === '@common') return { url: commonUrl, shortCircuit: true }
    if (alias[specifier]) return { url: alias[specifier], shortCircuit: true }
    try {
      return next(specifier, context)
    } catch {
      if (!specifier.startsWith('.')) throw new Error('resolve: ' + specifier)
      for (const s of ['.ts', '.js', '/index.ts']) {
        try { return next(specifier + s, context) } catch {}
      }
      throw new Error('cannot resolve ' + specifier + ' from ' + context.parentURL)
    }
  },
  load(url, context, next) {
    if (stubs.has(url)) return { format: 'module', source: stubs.get(url), shortCircuit: true }
    if (url.endsWith('.ts')) {
      return { format: 'module', shortCircuit: true, source: stripTypeScriptTypes(readFileSync(fileURLToPath(url), 'utf8'), { mode: 'transform' }) }
    }
    return next(url, context)
  }
})

const store = await import(pathToFileURL(join(repoRoot, 'src/main/store/library.ts')).href)
const { SyncListBridge } = await import(pathToFileURL(join(repoRoot, 'src/main/modules/sync/listBridge.ts')).href)
const { SyncClient } = await import(pathToFileURL(join(repoRoot, 'src/main/modules/sync/client.ts')).href)

const CRYPTO = await import(pathToFileURL(join(repoRoot, 'src/main/modules/sync/crypto.ts')).href)
const HELLO = 'Hello~::^-^::~v4~'
const CDK = 'e2e-test-cdk'
const SESSION_AES = CRYPTO.deriveAESKey('server-session-secret')
const CLIENT_ID = 'e2e-client-1'
const log = []

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1')
  if (url.pathname === '/hello') {
    res.writeHead(200)
    res.end(HELLO)
    return
  }
  if (url.pathname === '/ah') {
    const msgB64 = req.headers.m
    const clientId = req.headers.i
    if (clientId) {
      try {
        const plain = CRYPTO.aesDecrypt(String(msgB64), SESSION_AES)
        log.push('auth_saved:' + plain.startsWith('lx-music auth::'))
        res.writeHead(200)
        res.end(CRYPTO.aesEncrypt(HELLO, SESSION_AES))
        return
      } catch (e) {
        res.writeHead(401)
        res.end('')
        return
      }
    }
    const plain = CRYPTO.aesDecrypt(String(msgB64), CRYPTO.deriveAESKey(CDK))
    log.push('auth_cdk:' + plain.startsWith('lx-music auth::\n'))
    const parts = plain.split('\n')
    const publicDer = Buffer.from(parts[1], 'base64')
    const payload = Buffer.from(JSON.stringify({ clientId: CLIENT_ID, key: SESSION_AES, serverName: 'E2E-Local-Server' }), 'utf8')
    const { constants, publicEncrypt } = await import('node:crypto')
    const enc = publicEncrypt({ key: require('node:crypto').createPublicKey({ key: publicDer, format: 'der', type: 'spki' }), padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha1' }, payload)
    res.writeHead(200)
    res.end(enc.toString('base64'))
    return
  }
  res.writeHead(404)
  res.end()
})

const wssRaw = new WebSocketServer({ noServer: true })
server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url, 'http://127.0.0.1')
  if (url.pathname !== '/socket') return socket.destroy()
  const token = url.searchParams.get('t')
  let tokenOk = false
  try { tokenOk = CRYPTO.aesDecrypt(token, SESSION_AES) === 'lx-music connect' } catch {}
  log.push('ws_token_ok:' + tokenOk)
  if (!tokenOk || url.searchParams.get('i') !== CLIENT_ID) {
    socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n')
    socket.destroy()
    return
  }
  wssRaw.handleUpgrade(req, socket, head, (ws) => wssRaw.emit('connection', ws, req))
})

const serverReceived = { clientList: null, pushedActions: [] }
let serverSocket = null
wssRaw.on('connection', (ws) => {
  serverSocket = ws
  ws.on('message', (data, isBinary) => {
    let text
    if (isBinary) {
      text = data[0] === 0x1f && data[1] === 0x8b ? require('node:zlib').gunzipSync(data).toString('utf8') : data.toString('utf8')
    } else text = data.toString()
    if (text === 'ping') { ws.send('pong'); return }
    const plain = CRYPTO.decompressMsg(text)
    let obj
    try { obj = JSON.parse(plain) } catch { log.push('nonjson:' + plain); return }
    if (obj.path) {
      log.push('server_rpc_req:' + obj.path.join('.'))
      if (obj.path.join('.') === 'list_sync_get_list_data' || obj.path.join('.') === 'list_sync_get_md5') {
        // handled by reply branch below
      }
      return
    }
    log.push('server_reply:' + obj.name + ':' + String(obj.error))
  })
  ws.on('message', (data, isBinary) => {
    const text = isBinary ? data.toString('utf8') : data.toString()
    if (text === 'ping') return
    const plain = CRYPTO.decompressMsg(text)
    try {
      const obj = JSON.parse(plain)
      if (Array.isArray(obj.path) && obj.path.join('.') === 'onListSyncAction') {
        serverReceived.pushedActions.push(obj.data)
      }
    } catch {}
  })
})

const sendRpc = (method, ...args) =>
  new Promise((resolveP, rejectP) => {
    const name = `srv_${method}_${Date.now()}_${Math.random()}`
    const frame = JSON.stringify({ name, path: method.split('.'), data: args })
    const timer = setTimeout(() => rejectP(new Error('server rpc timeout: ' + method)), 8000)
    const onMsg = (data, isBinary) => {
      let text = isBinary ? require('node:zlib').gunzipSync(data).toString('utf8') : data.toString()
      text = CRYPTO.decompressMsg(text)
      try {
        const obj = JSON.parse(text)
        if (!obj.path && obj.name === name) {
          clearTimeout(timer)
          serverSocket.off('message', onMsg)
          resolveP(obj.error ? { error: obj.error } : obj.data)
        }
      } catch {}
    }
    serverSocket.on('message', onMsg)
    // compress if > 1024 bytes to exercise client decompressMsg
    const payload = CRYPTO.compressMsg(frame)
    serverSocket.send(payload)
  })

await new Promise((r) => server.listen(0, '127.0.0.1', r))
const port = server.address().port
const stateFile = join(userData, 'lx_sync_session.json')
const state = {
  load: () => {
    try { return JSON.parse(readFileSync(stateFile, 'utf8')) } catch { return null }
  },
  save: (s) => require('node:fs').writeFileSync(stateFile, JSON.stringify(s)),
  clearSession: () => {}
}

const bridge = new SyncListBridge(() => 'merge_local_remote')
const client = new SyncClient(state, bridge)
let finishedStatus = null
client.onStatus((s, err) => {
  if (s === 'failed') finishedStatus = { s, err }
})
client.connect(`http://127.0.0.1:${port}`, CDK, 'e2e-device')

const deadline = Date.now() + 10000
while (!serverSocket && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50))
assert.ok(serverSocket, `WS not connected; log=${JSON.stringify(log)} status=${JSON.stringify(finishedStatus)}`)
// Give client handshake handlers time to register
await sendRpc('getEnabledFeatures')
await new Promise((r) => setTimeout(r, 300))
assert.equal(client.status, 'connected')

const enabled = await sendRpc('getEnabledFeatures')
assert.deepEqual(enabled, { list: '1' })

// Server pushes a song to client's "love" (favorites) list via list_music_add
const pushResult = await sendRpc('onListSyncAction', {
  action: 'list_music_add',
  data: {
    id: 'love',
    addMusicLocationType: 'bottom',
    musicInfos: [{ source: 'wy', name: '来自服务端', singer: '歌手A', interval: '04:20', meta: { songId: 8888, albumName: '专', picUrl: '' } }]
  }
})
assert.equal(pushResult, null)
await new Promise((r) => setTimeout(r, 300))
const favSongs = store.queryPlaylistSongs(store.getFavoritesPlaylistId())
assert.equal(favSongs.length, 1, '服务端推送歌曲应入库到收藏')
assert.equal(favSongs[0].title, '来自服务端')
assert.equal(favSongs[0].id, 8888)

// Ask client to send full list_data_overwrite after local modification
store.addFavorite({ type: 'qq', id: 7777, mid: 'm7777', albumMid: 'am', mediaMid: 'mm', title: '本地推送到远端', artist: 'B', album: '', cover: '', duration: 65000, qualities: {} })
client.disconnect()
await new Promise((r) => setTimeout(r, 100))

// Reconnect using persisted session (fast /ah path with session AES key)
const bridge2 = new SyncListBridge(() => 'merge_local_remote')
const client2 = new SyncClient(state, bridge2)
let err2 = null
client2.onStatus((s, e) => { if (s === 'failed') err2 = e })
client2.connect(`http://127.0.0.1:${port}`, CDK, 'e2e-device')
serverSocket = null
const deadline2 = Date.now() + 10000
while (!serverSocket && Date.now() < deadline2) {
  await new Promise((r) => setTimeout(r, 50))
}
await sendRpc('getEnabledFeatures')
await new Promise((r) => setTimeout(r, 300))
assert.equal(client2.status, 'connected', `第二次连接失败: ${err2}`)
const listData = await sendRpc('list_sync_get_list_data')
assert.ok(listData && Array.isArray(listData.loveList), 'list_sync_get_list_data 返回结构正确')
assert.ok(listData.loveList.some((s) => s.id === 'tx_m7777'), '第二次读取列表包含本地新增 QQ 歌曲')
const clientMd5 = await sendRpc('list_sync_get_md5')
assert.match(clientMd5, /^[0-9a-f]{32}$/)

client2.disconnect()
wssRaw.close()
server.close()
rawDb.close()
try { rmSync(userData, { recursive: true, force: true }) } catch {}

console.log('\nE2E 同步协议冒烟：CDK 激活、RSA-OAEP-SHA1 握手、WS 帧压缩、远端写歌到收藏、会话重连、列表拉取与 MD5 全部通过')
console.log(JSON.stringify({
  ok: true,
  log,
  serverReplyChecks: {
    enabled,
    favAfterPush: favSongs.map((s) => s.title),
    secondListLoveCount: listData.loveList.length,
    clientMd5
  }
}, null, 2))
