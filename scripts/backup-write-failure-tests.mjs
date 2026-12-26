// Backup/LX write-failure guard. Production DB, settings and backup files stay in memory.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { registerHooks, stripTypeScriptTypes } from 'node:module'
import { resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(import.meta.dirname, '..')
const expectedModules = [
  'src/main/store/library.ts',
  'src/main/modules/backup/index.ts',
  'src/main/modules/sync/codec.ts',
  'src/preload/index.ts',
  'src/common/types/music.ts',
  'src/main/store/song-storage.ts',
  'src/main/store/library-write-queue.ts',
  'src/common/domain/themeFile.ts'
].map((name) => resolve(root, name))
expectedModules.push(resolve(root, 'src/main/modules/sync/codec-legacy.ts'))
const loadedModules = new Set()
const handlers = new Map()
const routes = []
const backupFiles = new Map()
const exposed = {}
const legacyTheme = {
  id: 'old-custom-theme',
  name: '旧版主题',
  isDark: false,
  primary: '#305060',
  font: 'rgb(20, 35, 40)',
  bgImage: String.raw`C:\Music\cover.png`
}
const state = {
  handlers,
  routes,
  backupFiles,
  exposed,
  dbCalls: 0,
  reads: 0,
  writes: 0,
  rejectedWrites: 0,
  rejectWrites: false,
  rejectSongId: null,
  libraryNotifications: 0,
  settingsNotifications: 0,
  rejectSettingsWrite: false,
  settings: {}
}
globalThis.__backupWriteFailureTests = state
globalThis.window = {}
process.contextIsolated = true

const rawDb = new DatabaseSync(':memory:')
rawDb.exec(`
  CREATE TABLE songs (
    song_id INTEGER, source TEXT, song_json TEXT, PRIMARY KEY(song_id, source)
  );
  CREATE TABLE playlists (
    playlist_id INTEGER PRIMARY KEY, name TEXT, created_at INTEGER,
    remote_source TEXT, remote_id TEXT, auto_refresh INTEGER DEFAULT 0,
    is_system INTEGER DEFAULT 0, system_kind TEXT, sort_order INTEGER DEFAULT 0
  );
  CREATE TABLE playlist_songs (
    playlist_id INTEGER, song_id INTEGER, source TEXT, added_at INTEGER,
    position INTEGER, PRIMARY KEY(playlist_id, song_id, source)
  );
  CREATE TABLE song_redirects (
    song_id INTEGER, source TEXT, target_song_json TEXT, created_at INTEGER
  );
  INSERT INTO playlists VALUES
    (1, '试听列表', 2, NULL, NULL, 0, 1, 'trial', 0),
    (2, '我的收藏', 1, NULL, NULL, 0, 1, 'favorites', 0);
`)
rawDb.function('probe_reject_write', (songId) => {
  if (!state.rejectWrites || (state.rejectSongId != null && state.rejectSongId !== songId)) return 0
  state.rejectedWrites++
  return 1
})
rawDb.exec(`
  CREATE TRIGGER reject_playlist_song BEFORE INSERT ON playlist_songs
  WHEN probe_reject_write(NEW.song_id)
  BEGIN SELECT RAISE(FAIL, 'injected database write failure'); END;
`)

let nextTransactionId = 0
const db = {
  prepare: (...args) => rawDb.prepare(...args),
  exec: (...args) => rawDb.exec(...args),
  transaction(fn) {
    return (...args) => {
      const savepoint = `backup_test_${nextTransactionId++}`
      rawDb.exec(`SAVEPOINT ${savepoint}`)
      try {
        const value = fn(...args)
        rawDb.exec(`RELEASE ${savepoint}`)
        return value
      } catch (error) {
        rawDb.exec(`ROLLBACK TO ${savepoint}`)
        rawDb.exec(`RELEASE ${savepoint}`)
        throw error
      }
    }
  }
}

const channels = {
  APP_USERDATA_PATH: 'app:userdataPath',
  BACKUP_EXPORT_FULL: 'backup:exportFull',
  BACKUP_EXPORT_PLAYLISTS: 'backup:exportPlaylists',
  BACKUP_PARSE: 'backup:parse',
  BACKUP_RESTORE: 'backup:restore',
  BACKUP_LX_PARSE: 'backup:lxParse',
  BACKUP_LX_IMPORT: 'backup:lxImport',
  BACKUP_PICK_SAVE: 'backup:pickSave',
  BACKUP_PICK_OPEN: 'backup:pickOpen'
}
const ipcRenderer = {
  async invoke(channel, ...args) {
    routes.push(channel)
    const listener = handlers.get(channel)
    if (!listener) throw new Error('no ipc handler: ' + channel)
    return listener(...args)
  },
  sendSync(channel) {
    return channel === channels.APP_USERDATA_PATH ? '/memory-only' : undefined
  },
  on() {},
  off() {},
  send() {}
}

const stubs = new Map([
  ['stub:common', `
    export { getMusicItemCollectionKey } from '${pathToFileURL(expectedModules[4]).href}'
    export { recoverStoredCustomThemes, themeConfigFromJson } from '${pathToFileURL(expectedModules[7]).href}'
    export const IpcChannels = ${JSON.stringify(channels)}
    export const DEFAULT_SETTINGS = {
      list: { addToPlaylistPosition: 'top' },
      network: { proxy: { enable: false } }
    }
  `],
  ['stub:electron-main', 'export const dialog = {}'],
  ['stub:electron-preload', `
    export const ipcRenderer = globalThis.__backupWriteFailureTests.ipcRenderer;
    export const contextBridge = { exposeInMainWorld: (name, value) => { globalThis.__backupWriteFailureTests.exposed[name] = value } };
  `],
  ['stub:toolkit-preload', 'export const electronAPI = {}'],
  ['stub:windows', 'export function getMainWindow() { return null }'],
  ['stub:helpers', 'export function handle(channel, callback) { globalThis.__backupWriteFailureTests.handlers.set(channel, callback) }'],
  ['stub:settings-handler', `
    export function applySettingsChanged() {
      globalThis.__backupWriteFailureTests.settingsNotifications++
    }
  `],
  ['stub:settings', `
    const state = globalThis.__backupWriteFailureTests
    export function getSettings() { return state.settings }
    export function updateSettings(patch) {
      if (state.rejectSettingsWrite) throw new Error('injected settings write failure')
      state.settings = { ...state.settings, ...patch }
      return state.settings
    }
  `],
  ['stub:daily', 'export function invalidateDailyRecommendations() {}'],
  ['stub:library-index', 'export function scheduleLibraryIndex() {}; export async function readIndexedLibraryPage() { return null }'],
  ['stub:library-live', 'export const readLiveLibraryPage = async () => null, readLiveLibraryPlaylists = async () => null, readLiveLibrarySongs = async () => null, readLiveLibrarySongKeys = async () => null, addLivePlaylistSongs = async () => null, replaceLivePlaylistSongs = async () => false'],
  ['stub:core', 'export function localSongId() { return 0 }'],
  ['stub:fs', `
    export function readFileSync(path, encoding) {
      const state = globalThis.__backupWriteFailureTests;
      state.reads++;
      if (String(path).endsWith('settings.json')) {
        return JSON.stringify({ appearance: { customThemes: [null, ${JSON.stringify(legacyTheme)}] } });
      }
      if (!state.backupFiles.has(path)) throw new Error('Only memory backup inputs are readable');
      const value = state.backupFiles.get(path);
      return encoding ? value.toString(encoding) : value;
    }
    export function writeFileSync() {
      globalThis.__backupWriteFailureTests.writes++;
      throw new Error('Disk writes forbidden by this test');
    }
  `],
  ['stub:db', `
    export function getDb() {
      globalThis.__backupWriteFailureTests.dbCalls++;
      return globalThis.__backupWriteFailureTests.db;
    }
    export const SYSTEM_KIND_FAVORITES = 'favorites', SYSTEM_KIND_TRIAL = 'trial',
      SYSTEM_FAVORITES_NAME = '我的收藏', SYSTEM_TRIAL_NAME = '试听列表',
      TABLE_PLAYLIST_SONGS = 'playlist_songs', TABLE_PLAYLISTS = 'playlists',
      TABLE_PLAY_EVENTS = 'play_events', TABLE_SONG_METADATA = 'song_metadata',
      TABLE_SONG_REDIRECTS = 'song_redirects', TABLE_SONGS = 'songs';
  `]
])
state.db = db
state.ipcRenderer = ipcRenderer

const redirects = new Map([
  ['@common', 'stub:common'],
  ['@electron-toolkit/preload', 'stub:toolkit-preload'],
  ['../../windows/main', 'stub:windows'],
  ['../../ipc/helpers', 'stub:helpers'],
  ['../../ipc/handlers/settings', 'stub:settings-handler'],
  ['../../store/settings', 'stub:settings'],
  ['./settings', 'stub:settings'],
  ['./daily-recommendation', 'stub:daily'],
  ['./library-index', 'stub:library-index'],
  ['./library-live', 'stub:library-live'],
  ['../modules/local-music/core', 'stub:core'],
  ['./db', 'stub:db'],
  ['../../store/db', 'stub:db']
])
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (stubs.has(specifier)) return { url: specifier, shortCircuit: true }
    if (specifier === 'electron') {
      return {
        url: context.parentURL?.endsWith('/src/preload/index.ts')
          ? 'stub:electron-preload'
          : 'stub:electron-main',
        shortCircuit: true
      }
    }
    if (specifier === 'node:fs' && context.parentURL?.endsWith('/modules/backup/index.ts')) {
      return { url: 'stub:fs', shortCircuit: true }
    }
    if (specifier === 'node:fs' && context.parentURL?.endsWith('/src/preload/index.ts')) {
      return { url: 'stub:fs', shortCircuit: true }
    }
    if (redirects.has(specifier)) return { url: redirects.get(specifier), shortCircuit: true }
    try {
      return nextResolve(specifier, context)
    } catch (error) {
      if (!specifier.startsWith('.')) throw error
      for (const suffix of ['.ts', '/index.ts']) {
        try { return nextResolve(specifier + suffix, context) } catch { /* try the other convention */ }
      }
      throw error
    }
  },
  load(url, context, nextLoad) {
    if (stubs.has(url)) return { format: 'module', source: stubs.get(url), shortCircuit: true }
    if (url.endsWith('.ts')) {
      const path = fileURLToPath(url)
      assert.ok(expectedModules.includes(resolve(path)), 'Unexpected production module loaded: ' + path)
      loadedModules.add(resolve(path))
      return {
        format: 'module',
        source: stripTypeScriptTypes(readFileSync(path, 'utf8'), { mode: 'transform' }),
        shortCircuit: true
      }
    }
    return nextLoad(url, context)
  }
})

let passed = 0
let failed = 0
async function check(name, fn) {
  try {
    await fn()
    passed++
    console.log('  ok   ' + name)
  } catch (error) {
    failed++
    console.log('  FAIL ' + name + ' -> ' + (error instanceof Error ? error.message : String(error)))
  }
}
function section(title) {
  console.log('\n' + title)
}

try {
  const library = await import(pathToFileURL(expectedModules[0]).href)
  const backup = await import(pathToFileURL(expectedModules[1]).href)
  const codec = await import(pathToFileURL(expectedModules[2]).href)
  await import(pathToFileURL(expectedModules[3]).href)
  backup.registerBackupHandlers()
  library.onLibraryChange(() => state.libraryNotifications++)

  const song = (id, title = `song-${id}`) => ({
    id,
    type: 'wy',
    title,
    artist: 'test artist',
    album: '',
    cover: '',
    duration: 1000,
    qualities: {}
  })
  const lxSong = (id) => ({
    source: 'wy',
    name: `song-${id}`,
    singer: 'test artist',
    interval: '00:01',
    meta: { songId: id }
  })
  const playlist = (name, songs) => ({
    name,
    created_at: 10,
    songs: songs.map((value, index) => ({
      song_json: typeof value === 'string' ? value : JSON.stringify(value),
      added_at: 20 + index,
      position: index
    }))
  })
  function reset() {
    state.rejectWrites = false
    state.rejectSongId = null
    state.settingsNotifications = 0
    state.rejectSettingsWrite = false
    state.settings = { list: { addToPlaylistPosition: 'top' } }
    rawDb.exec('DELETE FROM playlist_songs; DELETE FROM songs; DELETE FROM song_redirects; DELETE FROM playlists;')
    rawDb.exec(`
      INSERT INTO playlists VALUES
        (1, '试听列表', 2, NULL, NULL, 0, 1, 'trial', 0),
        (2, '我的收藏', 1, NULL, NULL, 0, 1, 'favorites', 0);
    `)
    library.refreshAfterRestore()
    state.libraryNotifications = 0
  }
  function backupInput(value) {
    backupFiles.set('memory.backup.json', Buffer.from(JSON.stringify(value)))
  }
  function lxInput(lists) {
    backupFiles.set('memory.lxmc', Buffer.from(JSON.stringify({ type: 'playList_v2', data: lists })))
  }
  function ids(playlistId) {
    return rawDb.prepare('SELECT song_id FROM playlist_songs WHERE playlist_id = ? ORDER BY position').all(playlistId).map((row) => row.song_id)
  }
  function songRows() {
    return rawDb.prepare('SELECT song_id FROM songs ORDER BY song_id').all().map((row) => row.song_id)
  }

  section('1. 渲染层 → preload → IPC → 备份模块路径')
  await check('设置页调用备份 API，useApi 将其映射到 window.api', () => {
    const vue = readFileSync(resolve(root, 'src/renderer/src/views/settings/SettingBackup.vue'), 'utf8')
    const useApi = readFileSync(resolve(root, 'src/renderer/src/composables/useApi.ts'), 'utf8')
    assert.match(vue, /api\.backup\.restore\(/)
    assert.match(vue, /api\.backup\.lxImport\(/)
    assert.match(useApi, /return window\.api/)
  })
  await check('真实 preload 将 restore/LX import 转发到对应 IPC channel', async () => {
    const api = exposed.api
    assert.ok(api?.backup)
    reset()
    backupInput({ version: 1, type: 'playlists_only', playlists: [playlist('IPC', [song(91)])] })
    const result = await api.backup.restore('memory.backup.json', { restoreSettings: false, restorePlaylists: true })
    assert.equal(result.songsAdded, 1)
    assert.equal(routes.at(-1), channels.BACKUP_RESTORE)
    reset()
    lxInput([{ id: 'default', name: '试听列表', list: [lxSong(92)] }])
    const imported = await api.backup.lxImport('memory.lxmc')
    assert.equal(imported.trialAdded, 1)
    assert.equal(routes.at(-1), channels.BACKUP_LX_IMPORT)
  })
  await check('首屏读取设置时跳过坏主题并保留旧版 Windows 本地背景图', () => {
    assert.equal(exposed.__INITIAL_APPEARANCE__.customThemes.length, 1)
    const [theme] = exposed.__INITIAL_APPEARANCE__.customThemes
    assert.equal(theme.id, legacyTheme.id)
    assert.equal(theme.bgImage, legacyTheme.bgImage)
  })
  await check('备份模块已通过 IPC helper 注册实际恢复与导入处理器', () => {
    assert.equal(typeof handlers.get(channels.BACKUP_RESTORE), 'function')
    assert.equal(typeof handlers.get(channels.BACKUP_LX_IMPORT), 'function')
    assert.ok(readFileSync(resolve(root, 'src/main/ipc/helpers.ts'), 'utf8').includes('ipcMain.handle(channel'))
  })

  section('2. 按 SQLite 实际写入结果统计')
  await check('成功恢复、重复和坏 JSON 分别计入新增与跳过', () => {
    reset()
    backupInput({
      version: 1,
      type: 'playlists_only',
      playlists: [playlist('恢复歌单', [song(1), song(1), '{bad json'])]
    })
    const result = handlers.get(channels.BACKUP_RESTORE)('memory.backup.json', {
      restoreSettings: false,
      restorePlaylists: true
    })
    assert.equal(result.playlistsCreated, 1)
    assert.equal(result.songsAdded, 1)
    assert.equal(result.songsSkipped, 2)
    const created = rawDb.prepare('SELECT playlist_id FROM playlists WHERE is_system = 0').get()
    assert.deepEqual(ids(created.playlist_id), [1])
  })
  await check('LX trial/favorites/custom 列表成功导入并去重', () => {
    reset()
    assert.equal(codec.songFromJson(lxSong(10)).id, 10)
    assert.equal(codec.songFromJson(lxSong(10)).id, 10)
    lxInput([
      { id: 'default', name: '试听', list: [lxSong(11), lxSong(11)] },
      { id: 'love', name: '收藏', list: [lxSong(12)] },
      { id: 'custom', name: '自建', list: [lxSong(13)] }
    ])
    const result = handlers.get(channels.BACKUP_LX_IMPORT)('memory.lxmc')
    assert.equal(result.trialAdded, 1)
    assert.equal(result.favoritesAdded, 1)
    assert.equal(result.playlistsCreated, 1)
    assert.equal(result.songsAdded, 3)
    assert.equal(result.songsSkipped, 1)
    assert.deepEqual(ids(1), [11])
    assert.deepEqual(ids(2), [12])
  })
  await check('LX 酷狗同零 ID 不同哈希可共存，后续导入不会改写别的歌曲', () => {
    reset()
    const fromHash = (name, hash) => ({
      source: 'kg',
      name,
      singer: 'test artist',
      interval: '00:01',
      meta: { songId: 0, hash }
    })
    const first = fromHash('第一首', 'hash-a')
    const second = fromHash('第二首', 'hash-b')
    lxInput([{ id: 'default', name: '试听', list: [first, second, first] }])
    const firstImport = handlers.get(channels.BACKUP_LX_IMPORT)('memory.lxmc')
    assert.equal(firstImport.trialAdded, 2)
    assert.equal(firstImport.songsSkipped, 1)
    assert.deepEqual(library.queryPlaylistSongs(1).map(({ id, hash }) => ({ id, hash })), [
      { id: 0, hash: 'hash-a' },
      { id: 0, hash: 'hash-b' }
    ])

    lxInput([{ id: 'love', name: '收藏', list: [second] }])
    handlers.get(channels.BACKUP_LX_IMPORT)('memory.lxmc')
    assert.deepEqual(library.queryPlaylistSongs(1).map(({ hash }) => hash), ['hash-a', 'hash-b'])
    assert.deepEqual(library.queryPlaylistSongs(2).map(({ hash }) => hash), ['hash-b'])
  })
  await check('非法 JSON 或无效歌条目跳过，数据库异常不被当成坏 JSON 吞掉', () => {
    reset()
    assert.equal(library.addToPlaylistDirect(1, '{broken', 1, 0), false)
    assert.equal(library.addToPlaylistDirect(1, '{}', 1, 0), false)
    state.rejectWrites = true
    assert.throws(() => library.addToPlaylistDirect(1, JSON.stringify(song(20)), 1, 0), /injected database write failure/)
    assert.deepEqual(ids(1), [])
    assert.deepEqual(songRows(), [], 'failed playlist write must roll back the song upsert')
  })

  section('3. 拒写异常不产生成功计数，界面显示失败状态')
  await check('备份恢复遇到 SQLite 拒写时 IPC 拒绝且不遗留部分歌曲写入', () => {
    reset()
    backupInput({ version: 1, type: 'playlists_only', playlists: [playlist('拒写', [song(31)])] })
    state.rejectWrites = true
    assert.throws(() => handlers.get(channels.BACKUP_RESTORE)('memory.backup.json', {
      restoreSettings: false,
      restorePlaylists: true
    }), /injected database write failure/)
    assert.deepEqual(songRows(), [])
    assert.equal(rawDb.prepare('SELECT playlist_id FROM playlists WHERE is_system = 0').get(), undefined)
  })
  await check('LX 导入遇到 SQLite 拒写时 IPC 拒绝且不会返回新增结果', () => {
    reset()
    lxInput([{ id: 'default', name: '试听', list: [lxSong(32)] }])
    state.rejectWrites = true
    assert.throws(() => handlers.get(channels.BACKUP_LX_IMPORT)('memory.lxmc'), /injected database write failure/)
    assert.deepEqual(ids(1), [])
    assert.deepEqual(songRows(), [])
  })
  await check('备份中途拒写时整批回滚，重试只新建一次歌单', () => {
    reset()
    backupInput({
      version: 1,
      type: 'full',
      settings: { list: { addToPlaylistPosition: 'bottom' } },
      favorites: [
        { song_json: JSON.stringify(song(41)), added_at: 1 }
      ],
      playlists: [playlist('可重试', [song(42)])]
    })
    state.libraryNotifications = 0
    state.rejectWrites = true
    state.rejectSongId = 42
    const restore = () => handlers.get(channels.BACKUP_RESTORE)('memory.backup.json', {
      restoreSettings: true,
      restorePlaylists: true
    })
    assert.throws(restore, /injected database write failure/)
    assert.deepEqual(ids(2), [])
    assert.equal(library.isFavorite(song(41)), false)
    assert.deepEqual(songRows(), [])
    assert.equal(rawDb.prepare('SELECT playlist_id FROM playlists WHERE is_system = 0').get(), undefined)
    assert.equal(state.libraryNotifications, 0)
    assert.equal(state.settingsNotifications, 0)
    assert.equal(state.settings.list.addToPlaylistPosition, 'top')

    state.rejectWrites = false
    const result = restore()
    assert.equal(result.playlistsCreated, 1)
    assert.equal(result.settingsRestored, true)
    assert.deepEqual(ids(2), [41])
    assert.equal(library.isFavorite(song(41)), true)
    assert.deepEqual(songRows(), [41, 42])
    assert.equal(rawDb.prepare('SELECT COUNT(*) AS n FROM playlists WHERE is_system = 0').get().n, 1)
    assert.equal(state.libraryNotifications, 1)
    assert.equal(state.settingsNotifications, 1)
    assert.equal(state.settings.list.addToPlaylistPosition, 'bottom')
  })
  await check('LX 跨列表拒写时整批回滚，重试保留导入顺序', () => {
    reset()
    lxInput([
      { id: 'default', name: '试听', list: [lxSong(43), lxSong(45)] },
      { id: 'custom', name: '自建', list: [lxSong(44)] }
    ])
    state.libraryNotifications = 0
    state.rejectWrites = true
    state.rejectSongId = 44
    assert.throws(() => handlers.get(channels.BACKUP_LX_IMPORT)('memory.lxmc'), /injected database write failure/)
    assert.deepEqual(ids(1), [])
    assert.deepEqual(songRows(), [])
    assert.equal(rawDb.prepare('SELECT playlist_id FROM playlists WHERE is_system = 0').get(), undefined)
    assert.equal(state.libraryNotifications, 0)

    state.rejectWrites = false
    const result = handlers.get(channels.BACKUP_LX_IMPORT)('memory.lxmc')
    assert.equal(result.songsAdded, 3)
    assert.deepEqual(ids(1), [43, 45])
    assert.equal(state.libraryNotifications, 1)
  })
  await check('备份结构无效时解析和恢复均在写入前拒绝', () => {
    reset()
    const restore = () => handlers.get(channels.BACKUP_RESTORE)('memory.backup.json', {
      restoreSettings: true,
      restorePlaylists: true
    })
    const usable = { version: 1, type: 'full', playlists: [playlist('有效', [song(81)])] }
    for (const malformed of [
      { ...usable, version: 2 },
      { ...usable, version: '1' },
      { ...usable, trial: {} },
      { ...usable, playlists: [...usable.playlists, { name: '坏歌单', created_at: 10 }] },
      { ...usable, settings: { network: { proxy: null } } },
      { ...usable, settings: { appearance: { customThemes: [null] } } },
      { ...usable, settings: { appearance: { customThemes: 'invalid' } } },
      { ...usable, settings: { appearance: { customThemes: [{ ...legacyTheme, bgImage: 'https://example.invalid/img' }] } } }
    ]) {
      backupInput(malformed)
      assert.throws(() => handlers.get(channels.BACKUP_PARSE)('memory.backup.json'))
      assert.throws(restore)
    }
    assert.deepEqual(songRows(), [])
    assert.equal(state.libraryNotifications, 0)
    assert.equal(state.settingsNotifications, 0)
  })
  await check('合法旧主题备份可以恢复，允许缺少后来增加的可选字段', () => {
    reset()
    backupInput({ version: 1, type: 'full', settings: { appearance: { customThemes: [legacyTheme] } } })
    const result = handlers.get(channels.BACKUP_RESTORE)('memory.backup.json', {
      restoreSettings: true,
      restorePlaylists: false
    })
    assert.equal(result.settingsRestored, true)
    assert.equal(state.settings.appearance.customThemes[0].bgImage, legacyTheme.bgImage)
  })
  await check('歌单已保存但设置拒写时单独报告设置失败，保留旧设置', () => {
    reset()
    backupInput({
      version: 1,
      type: 'full',
      settings: { list: { addToPlaylistPosition: 'bottom' } },
      playlists: [playlist('已提交', [song(82)])]
    })
    state.rejectSettingsWrite = true
    const result = handlers.get(channels.BACKUP_RESTORE)('memory.backup.json', {
      restoreSettings: true,
      restorePlaylists: true
    })
    assert.equal(result.settingsRestored, false)
    assert.equal(result.settingsError, 'write-failed')
    assert.equal(result.playlistsCreated, 1)
    assert.deepEqual(songRows(), [82])
    assert.equal(state.settings.list.addToPlaylistPosition, 'top')
    assert.equal(state.settingsNotifications, 0)
    assert.equal(state.libraryNotifications, 1)
  })
  await check('恢复/LX UI 清空旧状态、捕获拒绝并写入可见错误消息', () => {
    const vue = readFileSync(resolve(root, 'src/renderer/src/views/settings/SettingBackup.vue'), 'utf8')
    assert.match(vue, /async function restoreBackup[\s\S]*?backupMsg\.value = ''[\s\S]*?try \{[\s\S]*?api\.backup\.restore[\s\S]*?catch \{[\s\S]*?备份恢复失败，歌单未更改/)
    assert.match(vue, /r\.settingsError[\s\S]*?设置写入失败，原设置已保留/)
    assert.match(vue, /async function importLxFile[\s\S]*?backupMsg\.value = ''[\s\S]*?try \{[\s\S]*?api\.backup\.lxImport[\s\S]*?catch \{[\s\S]*?LX 导入失败，歌单未更改/)
    assert.match(vue, /<p v-if="backupMsg" class="msg">\{\{ backupMsg \}\}<\/p>/)
  })
  await check('只加载允许的生产模块，数据库和备份读写全部留在内存', () => {
    assert.deepEqual([...loadedModules].sort(), [...expectedModules].sort())
    assert.equal(rawDb.prepare('PRAGMA database_list').all().every((entry) => entry.file === ''), true)
    assert.equal(state.writes, 0)
    assert.ok(state.reads > 0)
    assert.ok(state.dbCalls > 0)
    assert.ok(state.rejectedWrites >= 4)
    assert.equal(backupFiles.has('memory.backup.json'), true)
  })
} finally {
  hooks.deregister()
  rawDb.close()
  delete globalThis.__backupWriteFailureTests
}

console.log(`备份写入失败防护：${passed} 通过，${failed} 失败`)
process.exitCode = failed === 0 ? 0 : 1
