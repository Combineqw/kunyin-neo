// R-05：node scripts/download-album-grouping-tests.mjs。只读生产源码和已有 .node；配置和队列仅在内存中。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import { compileFunction } from 'node:vm'
import * as pinia from 'pinia'
import ts from 'typescript'
import { ref } from 'vue'
import * as runtime from '../src/main/native/bridge-runtime.js'
import * as upstream from './fixtures/upstream-album-naming-reference.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))

// 加载完整生产模块，不抽取/改写函数。仅允许显式提供的依赖，避免带起 Electron 和真实 I/O。
const modules = new Map()
function load(file, imports = {}, globals = {}) {
  const filename = path.join(root, 'src', file)
  if (!modules.has(file)) {
    const { outputText } = ts.transpileModule(readFileSync(filename, 'utf8'), {
      fileName: filename,
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS }
    })
    modules.set(
      file,
      compileFunction(outputText, ['exports', 'require', ...Object.keys(globals)], { filename })
    )
  }
  const exports = {}
  const require = (id) => {
    assert.ok(Object.hasOwn(imports, id), `${file}: 未声明的依赖 ${id}`)
    return imports[id]
  }
  modules.get(file)(exports, require, ...Object.values(globals))
  return exports
}

const common = {
  ...load('common/constants.ts'),
  ...load('common/format.ts'),
  ...load('common/domain/themeFile.ts'),
  ...load('common/types/settings.ts', { './animation': load('common/types/animation.ts') })
}
const files = new Map()
const paths = { appDataPath: (name = '') => `memory:/${name}` }
const fs = {
  existsSync: (name) => name === paths.appDataPath() || files.has(name),
  readFileSync: (name) => files.get(name),
  writeFileSync: (name, data) => files.set(name, data),
  renameSync(from, to) {
    assert.ok(files.has(from))
    files.set(to, files.get(from))
    files.delete(from)
  }
}
const configPath = paths.appDataPath('settings.json')
function openSettings() {
  return load('main/store/settings.ts', {
    '@common': common,
    'node:fs': fs,
    '../core/paths': paths,
    '../native/bridge': { nativeReadSettings: () => null, nativeWriteSettings: () => false }
  })
}

const defaults = {
  albumFolderNamingStyle: 'year_artist_album',
  albumFolderTemplate: '{year} {artist} - {album} WEB {platform} [{sampleRate}] {format}',
  discSubDir: true
}
function checkDownload({ download }, expected) {
  for (const [key, value] of Object.entries(expected)) assert.equal(download[key], value, key)
}
function testSettings() {
  checkDownload(common.DEFAULT_SETTINGS, defaults)
  checkDownload(openSettings().getSettings(), defaults)
  assert.equal(files.size, 0, '首次启动不应生成配置')
  const custom = {
    albumFolderNamingStyle: 'custom',
    albumFolderTemplate: '{album}',
    discSubDir: false
  }
  for (const [raw, expected] of [
    [
      { albumFolderNamingStyle: 'invalid', albumFolderTemplate: ' \t ', discSubDir: 'false' },
      defaults
    ],
    [{ albumFolderNamingStyle: null, albumFolderTemplate: 123, discSubDir: 0 }, defaults],
    [{ ...custom, albumFolderTemplate: '  {album} \t' }, custom],
    [
      { albumFolderNamingStyle: 'artist_album' },
      { ...defaults, albumFolderNamingStyle: 'artist_album' }
    ]
  ]) {
    // 用非默认字段区分“正常归一化”和“加载失败后整份回退默认值”。
    files.set(
      configPath,
      JSON.stringify({ version: 3, download: { trackNumberPrefix: false, ...raw } })
    )
    const settings = openSettings()
    checkDownload(settings.getSettings(), { ...expected, trackNumberPrefix: false })
    settings.updateSettings({ download: expected === defaults ? custom : defaults })
    checkDownload(settings.updateSettings({ download: raw }), expected)
    checkDownload(JSON.parse(files.get(configPath)), expected)
    checkDownload(openSettings().getSettings(), expected)
  }
  for (const old of [{ version: 3 }, { version: 3, download: { trackNumberPrefix: false } }]) {
    files.set(configPath, JSON.stringify(old))
    const settings = openSettings()
    for (const snapshot of [
      settings.getSettings(),
      settings.updateSettings({ download: { groupByListName: true } }),
      JSON.parse(files.get(configPath)),
      openSettings().getSettings()
    ]) {
      assert.ok(
        !Object.hasOwn(snapshot.download, 'albumFolderNamingStyle'),
        '旧配置应保留缺字段语义'
      )
      checkDownload(snapshot, {
        albumFolderTemplate: defaults.albumFolderTemplate,
        discSubDir: true
      })
    }
  }
  checkDownload(common.DEFAULT_SETTINGS, defaults)
  console.log('ok - 默认设置、加载/更新归一化、持久化与旧配置重启')
}

const grouping = load('renderer/src/utils/downloadGrouping.ts')
async function testGroups() {
  const { taskProgress, groupDownloadTasks, canRunAlbumAction, albumActionKeys } = grouping
  assert.deepEqual(groupDownloadTasks([]), [])
  for (const [progress, expected] of [
    [-1, 0],
    [2, 1],
    [NaN, 0],
    [Infinity, 0]
  ]) {
    assert.equal(taskProgress({ status: 'downloading', progress }), expected)
  }
  const track = (taskKey, status, progress, albumKey = 'wy:1') => ({
    taskKey,
    albumKey,
    album: '同名专辑',
    status,
    progress,
    totalBytes: taskKey === 'd' ? 999 : 0
  })
  const single = { taskKey: 'old', album: '同名专辑', status: 'waiting' }
  const blank = track('blank', 'waiting', 0, '  ')
  const other = track('other', 'completed', 0, 'kw:1')
  const members = [
    track('w', 'waiting', 0, ' wy:1 '),
    track('d', 'downloading', 0.5),
    track('p', 'paused', 0.25),
    track('f', 'failed', NaN),
    track('c', 'completed', 0)
  ]
  const entries = groupDownloadTasks([single, members[0], blank, other, ...members.slice(1)])
  const [, album, , done] = entries
  assert.deepEqual(entries, [
    { kind: 'single', task: single },
    {
      kind: 'album',
      albumKey: 'wy:1',
      tasks: members,
      progress: 0.35,
      counts: { waiting: 1, downloading: 1, paused: 1, failed: 1, completed: 1 }
    },
    { kind: 'single', task: blank },
    {
      kind: 'album',
      albumKey: 'kw:1',
      tasks: [other],
      progress: 1,
      counts: { waiting: 0, downloading: 0, paused: 0, failed: 0, completed: 1 }
    }
  ])

  const calls = []
  let changed
  const record =
    (method) =>
    async (...args) => {
      calls.push([method, ...args])
      changed()
      if (method === 'remove' && args[0] === 'd') throw new Error('合成的单曲失败')
    }
  const download = {
    pause: record('pause'),
    resume: record('resume'),
    retry: record('retry'),
    remove: record('remove'),
    onChange(cb) {
      changed = cb
      return () => {
        changed = null
      }
    },
    async list() {
      calls.push(['list'])
      return []
    }
  }
  const { useDownloadStore } = load(
    'renderer/src/stores/download.ts',
    {
      pinia,
      vue: { ref },
      '../utils/downloadGrouping': grouping
    },
    { window: { api: { download } } }
  )
  const store = useDownloadStore(pinia.createPinia())
  const unsubscribe = store.subscribe()
  const all = ['w', 'd', 'p', 'f', 'c']
  for (const [action, keys] of Object.entries({
    pause: ['w', 'd'],
    resume: ['p'],
    retry: ['f'],
    cancel: all,
    delete: all
  })) {
    const removing = action === 'cancel' || action === 'delete'
    assert.equal(canRunAlbumAction(album, action), true)
    assert.equal(canRunAlbumAction(done, action), removing)
    assert.deepEqual(albumActionKeys(album.tasks, action), keys)
    assert.equal(await store.runAlbumAction(album, action), removing ? 1 : 0)
    assert.deepEqual(
      calls.splice(0),
      [
        ...keys.map((key) => (removing ? ['remove', key, action === 'delete'] : [action, key])),
        ['list']
      ],
      `${action} 只派发目标曲目，失败不漏后续曲目，广播合并刷新`
    )
  }
  assert.equal(await store.runAlbumAction(done, 'pause'), 0)
  assert.deepEqual(calls, [])
  unsubscribe()
  console.log('ok - 归组顺序、等权进度、状态计数、组操作 IPC 与广播合并')
}

// 唯一截断的下载调度：允许实际入队和重载，永远不启动取流。命名、摘要、路径必须经过真实 .node。
const dispatch = load(
  'main/modules/download/dispatch.js',
  {
    '../../native/bridge-runtime.js': {
      ...runtime,
      nativeDownloadPlanQueueSchedule: () => '{"start":[]}'
    }
  },
  { process: { env: { KUNYIN_DOWNLOAD_STRICT_NATIVE: '1' } } }
)
assert.equal(dispatch.strictDownloadNativeForced(), true, '禁止静默回退到 JS 命名')
const nativeCalls = new Set()
const traced = {
  callNativeDownloadRaw(name, ...args) {
    const result = dispatch.callNativeDownloadRaw(name, ...args)
    nativeCalls.add(name)
    return result
  }
}
const downloadPaths = load('main/modules/download/paths.ts', {
  'node:path': path,
  'node:fs': fs,
  './dispatch.js': traced
})
function openManager(settings) {
  return load('main/modules/download/manager.ts', {
    '@common': common,
    electron: { app: { on() {} } },
    'node:fs': fs,
    'node:path': path,
    'node:crypto': {},
    'node:stream': {},
    'node:stream/promises': {},
    '../../core/paths': paths,
    '../../store/settings': settings,
    '../../native/bridge-runtime.js': runtime,
    './dispatch.js': traced,
    './paths': downloadPaths,
    'music-metadata': {},
    '../../native/bridge': {},
    '../../providers': {},
    '../../providers/getUrl': {},
    '../../crypto/decryptor': {},
    '../../tag': {},
    '../../net/request': {},
    '../../net/abortable': {},
    './lyric': {},
    './segmented': {}
  })
}

function testNaming(manager, settings) {
  const flac = {
    source: 'wy',
    status: 'completed',
    qualityId: 'hires',
    actualExtension: '.flac',
    actualBitsPerSample: 24,
    actualSampleRate: 96000
  }
  const failed = { ...flac, status: 'failed', actualSampleRate: 192000 }
  const lossy = { source: 'wy', status: 'completed', qualityId: '320k', actualExtension: 'mp3' }
  const samples = [
    {
      year: '2024',
      artist: '甲,乙、甲',
      albumName: '夜:光/卷?..',
      source: 'wy',
      tasks: [flac, failed]
    },
    { year: '', artist: '甲/乙/丙/丁', albumName: '合辑', source: 'wy', tasks: [flac, lossy] },
    {
      year: '1999',
      artist: '',
      albumName: '空歌手',
      source: 'am',
      tasks: [{ ...flac, source: 'am', actualExtension: 'm4a', actualSampleRate: 44100 }]
    },
    { year: '', artist: '歌手', albumName: '未完成', source: 'kw', tasks: [failed] },
    { year: '2023', artist: '甲', albumName: '长名🎵'.repeat(32), source: 'qq', tasks: [] },
    { year: '', artist: '', albumName: '..', source: '', tasks: [] }
  ]
  let matched = 0
  for (const [style, customTemplate] of [
    ['artist_album', defaults.albumFolderTemplate],
    ['year_artist_album', defaults.albumFolderTemplate],
    ['custom', defaults.albumFolderTemplate],
    ['custom', '【{source}】{album} ({sampleRate}) [{format}] - {artist}']
  ]) {
    settings.updateSettings({
      download: { albumFolderNamingStyle: style, albumFolderTemplate: customTemplate }
    })
    for (const { tasks, ...meta } of samples) {
      const expectedFor = (tracks) =>
        upstream.buildAlbumSubDir({
          ...meta,
          style,
          customTemplate,
          ...upstream.resolveAlbumAudioSummary(tracks)
        })
      assert.equal(
        manager.buildAlbumFolderName({ ...meta, tasks }),
        expectedFor(tasks),
        `${style} / ${meta.albumName}`
      )
      if (tasks[0]?.status === 'completed') {
        const task = {
          ...tasks[0],
          taskKey: 'a',
          albumKey: 'wy:test',
          subDir: '',
          artist: '曲目艺人',
          album: '曲目专辑'
        }
        // 该 key 没有已入队的兄弟任务，目录解析只应汇总当前曲目。
        const info = { year: meta.year, artist: meta.artist, name: meta.albumName }
        assert.equal(manager.resolveAlbumSubDir(task, info), expectedFor([task]))
      }
      matched++
    }
  }
  assert.ok(nativeCalls.has('nativeDownloadResolveAlbumAudioSummary'))
  assert.ok(nativeCalls.has('nativeDownloadBuildAlbumSubDir'))
  console.log(`ok - manager → Rust 整专目录和音频摘要：上游 1.1.4 逐字对拍 ${matched} 例`)
}

const disc = { no: 2, name: '现场:/返场?..', trackNumber: 3 }
const input = {
  item: {
    id: 101,
    type: 'wy',
    title: '样本曲',
    artist: '单曲歌手',
    album: '轨道专辑',
    cover: '',
    qualities: { flac: { name: 'FLAC' } }
  },
  qualityId: 'flac',
  albumKey: ' wy:101 ',
  albumInfo: { year: '2025', artist: '专辑歌手', name: '整专' },
  subDir: '旧目录',
  listName: '歌单',
  disc,
  trackNumber: 17
}

function testQueue(manager, settings) {
  // 旧配置来自实际设置加载，显式选择新样式前不应重命名已有入口提供的目录。
  const legacy = {
    taskKey: 'old',
    albumKey: 'wy:old',
    source: 'wy',
    album: '整专',
    artist: '歌手',
    status: 'waiting',
    qualityId: 'flac',
    subDir: '旧目录'
  }
  assert.equal(manager.buildAlbumFolderName({ artist: '歌手', albumName: '整专' }), null)
  assert.equal(manager.resolveAlbumSubDir(legacy, input.albumInfo), '旧目录')
  settings.updateSettings({ download: { ...defaults, enabled: true, groupByListName: true } })
  checkDownload(openSettings().getSettings(), defaults)
  assert.equal(
    manager.resolveAlbumSubDir({ ...legacy, albumKey: undefined }, input.albumInfo),
    '旧目录'
  )
  assert.equal(
    manager.resolveAlbumSubDir({ ...legacy, subDir: '2020 甲、乙 - 整专' }),
    '2020 甲&乙 - 整专'
  )
  assert.equal(
    manager.resolveAlbumSubDir({ ...legacy, subDir: '2020 合唱团 - 另一张' }),
    '歌手 - 整专'
  )
  const expected = upstream.buildAlbumSubDir({
    year: '2025',
    artist: '专辑歌手',
    albumName: '整专',
    source: 'wy',
    style: 'year_artist_album'
  })
  manager.addTask(input)
  settings.updateSettings({
    download: { albumFolderNamingStyle: 'custom', albumFolderTemplate: '{album} [{platform}]' }
  })
  const next = {
    ...input,
    albumKey: 'wy:101',
    item: { ...input.item, id: 102, artist: '另一位' },
    disc: { no: 3, trackNumber: 1 }
  }
  manager.addTask(next)
  manager.addTask({ ...next, item: { ...next.item, id: 103 }, albumKey: 'wy:102' })
  manager.addTask({ ...next, item: { ...next.item, id: 104 }, albumKey: '  ', disc: undefined })
  manager.flushDownloadTasks()
  const tasks = manager.listTasks()
  assert.equal(tasks.length, 4)
  const [first, second, separate, single] = tasks
  assert.equal(first.albumKey, 'wy:101')
  assert.deepEqual(first.disc, disc)
  assert.notEqual(first.disc, disc)
  assert.equal(first.trackNumber, 17)
  assert.equal(first.subDir, expected)
  assert.equal(second.subDir, expected, '同组后续入队不得因设置变化或跨碟拆目录')
  assert.equal(separate.subDir, '整专 [网易]')
  assert.equal(single.albumKey, undefined)
  assert.equal(single.subDir, '旧目录')
  assert.ok(tasks.every((task) => task.status === 'waiting'))
  const reopened = openManager(openSettings())
  reopened.loadTasks()
  assert.deepEqual(reopened.listTasks(), tasks, '重启后保留组键、目录及碟内曲号')
  console.log('ok - 旧目录兼容、元数据优先、实际入队归组、跨碟复用与队列重载')
  return first
}

function testDisc(manager, settings, task) {
  const base = path.resolve(root, 'virtual-downloads') // 仅作路径运算，不创建目录
  const albumDir = path.join(base, task.subDir)
  const discs = [
    disc,
    { no: 1 },
    { no: 3, name: '../a\\b:*?"<>|...' },
    { no: 4, name: '长碟名🎵'.repeat(30) }
  ]
  settings.updateSettings({ download: { discSubDir: true, groupByListName: true } })
  for (const d of discs) {
    const expected = upstream.sanitizeDiscFolderName(d)
    assert.equal(manager.sanitizeDiscFolderName(d), expected)
    assert.equal(
      manager.resolveTaskDownloadDir(base, { ...task, disc: d }),
      path.join(albumDir, expected)
    )
  }
  assert.equal(manager.resolveTaskDownloadDir(base, { ...task, disc: undefined }), albumDir)
  const listTrack = { ...task, subDir: '', disc: undefined }
  assert.equal(manager.resolveTaskDownloadDir(base, listTrack), path.join(base, '歌单'))
  settings.updateSettings({ download: { discSubDir: false, groupByListName: false } })
  assert.equal(manager.resolveTaskDownloadDir(base, task), albumDir)
  assert.equal(manager.resolveTaskDownloadDir(base, listTrack), base)
  assert.ok(nativeCalls.has('nativeDownloadSanitizeDiscFolder'))
  assert.ok(nativeCalls.has('nativeDownloadSanitizeName'))

  let matched = 0
  for (const namingStyle of ['artist-title', 'title-artist', 'title-only']) {
    for (const discSubDir of [true, false]) {
      for (const trackNumberPrefix of [true, false]) {
        const download = { namingStyle, discSubDir, trackNumberPrefix }
        settings.updateSettings({ download })
        globalThis.__upDownloadSettings = download // 现成 fixture 的 getSettings 读取此字段
        for (const d of [disc, { no: 2 }, undefined]) {
          const sample = { ...task, disc: d }
          assert.equal(
            manager.buildFileName(sample),
            upstream.buildTrackFileName(sample),
            JSON.stringify({ ...download, disc: d })
          )
          matched++
        }
      }
    }
  }
  assert.ok(nativeCalls.has('nativeDownloadBuildTrackFileName'))
  console.log(`ok - 分碟路径 ${discs.length} 例、曲号/前缀开关与上游文件名对拍 ${matched} 例`)
}

testSettings()
await testGroups()
const cwd = process.cwd()
const previous = globalThis.__upDownloadSettings
try {
  process.chdir(root) // 生产 bridge-runtime.js 在 cwd/crates/aurora-native 查找现有 .node
  files.set(configPath, JSON.stringify({ version: 3, download: { trackNumberPrefix: true } }))
  const settings = openSettings()
  const manager = openManager(settings)
  const task = testQueue(manager, settings)
  testNaming(manager, settings)
  testDisc(manager, settings, task)
} finally {
  process.chdir(cwd)
  if (previous === undefined) delete globalThis.__upDownloadSettings
  else globalThis.__upDownloadSettings = previous
}


function source(relative) {
  return readFileSync(path.join(root, 'src', relative), 'utf8')
}

function testAlbumDownloadOptions() {
  const { buildAlbumDownloadOptions } = load('renderer/src/utils/albumDownload.ts', {
    '@common': common
  })
  const songs = {
    result: [
      { type: 'wy', id: 1, title: '一', artist: '曲手甲', album: '合辑' },
      { type: 'wy', id: 2, title: '二', artist: '曲手乙', album: '合辑' },
      { type: 'wy', id: 3, title: '三', artist: '曲手丙', album: '合辑' }
    ],
    discs: [
      { no: 1, name: 'CD1', count: 2 },
      { no: 2, name: 'Bonus', count: 1 }
    ]
  }
  const options = buildAlbumDownloadOptions(
    { source: 'wy', id: '  42 ', name: '  合辑 ', artist: '专辑艺人', publishTime: '2024-05-01' },
    songs
  )
  assert.deepEqual(
    options.map(({ albumKey, albumInfo, subDir, trackNumber, disc }) => ({
      albumKey,
      albumInfo,
      subDir,
      trackNumber,
      disc
    })),
    [
      {
        albumKey: 'wy:42',
        albumInfo: { name: '合辑', artist: '专辑艺人', year: '2024' },
        subDir: '2024 专辑艺人 - 合辑',
        trackNumber: 1,
        disc: { no: 1, name: undefined, trackNumber: 1 }
      },
      {
        albumKey: 'wy:42',
        albumInfo: { name: '合辑', artist: '专辑艺人', year: '2024' },
        subDir: '2024 专辑艺人 - 合辑',
        trackNumber: 2,
        disc: { no: 1, name: undefined, trackNumber: 2 }
      },
      {
        albumKey: 'wy:42',
        albumInfo: { name: '合辑', artist: '专辑艺人', year: '2024' },
        subDir: '2024 专辑艺人 - 合辑',
        trackNumber: 3,
        disc: { no: 2, name: 'Bonus', trackNumber: 1 }
      }
    ]
  )

  const qq = buildAlbumDownloadOptions(
    { source: 'qq', id: '42', name: '合辑', artist: '专辑艺人' },
    songs
  )
  assert.notEqual(qq[0].albumKey, options[0].albumKey, '不同平台的同 ID 不得归为同一专辑组')

  const inferredA = buildAlbumDownloadOptions(
    { source: 'kw', name: '  同名  专辑 ', artist: '艺人 甲' },
    { result: songs.result, discs: undefined }
  )
  const inferredB = buildAlbumDownloadOptions(
    { source: 'kw', name: '同名 专辑', artist: '艺人 甲' },
    { result: songs.result, discs: undefined }
  )
  assert.equal(inferredA[0].albumKey, inferredB[0].albumKey, '无专辑 ID 时 key 应稳定归一化')
  assert.ok(inferredA.every((item) => item.disc === undefined), '无有效分碟信息时应降级为无 disc')

  const invalid = buildAlbumDownloadOptions(
    { source: 'am', id: 'a1', name: '不完整' },
    {
      result: songs.result,
      discs: [
        { no: 1, count: 1 },
        { no: 2, count: 1 }
      ]
    }
  )
  assert.ok(invalid.every((item) => item.disc === undefined), '分碟计数不能覆盖全专时不得猜测碟号')
  console.log('ok - 入口归组 key、专辑级元数据、连续曲号与碟内曲号/无效降级')
}

async function testProviderDiscParsing() {
  const { buildWyAlbumDiscs, buildQqAlbumDiscs, readAlbumDiscs } = load(
    'main/providers/albumDiscs.ts'
  )
  assert.deepEqual(buildWyAlbumDiscs(['1', '1', '2']), [
    { no: 1, name: 'CD1', count: 2 },
    { no: 2, name: 'CD2', count: 1 }
  ])
  assert.deepEqual(buildQqAlbumDiscs([0, 0, 1], { 1: '主碟', 2: 'Bonus' }, 1), [
    { no: 1, name: '主碟', count: 2 },
    { no: 2, name: 'Bonus', count: 1 }
  ])
  assert.equal(buildWyAlbumDiscs(['1', '1', '1']), undefined, '单碟不应伪造多碟信息')
  assert.equal(buildQqAlbumDiscs(['bad', 'bad'], {}, 0), undefined, '无效 QQ 碟号不应伪造分碟')

  const parsedRows = [
    { cd: '1', ok: true, id: 1 },
    { cd: '1', ok: false, id: 2 },
    { cd: '1', ok: true, id: 3 },
    { cd: '2', ok: true, id: 4 }
  ]
  const callbackTags = []
  const parser = load('main/providers/parseSearchTracks.ts', {
    '../native/bridge-runtime.js': { nativeParseProviderTracks: async () => null }
  })
  const result = await parser.parseSearchTracks(
    'wy',
    parsedRows,
    (row) =>
      row.ok
        ? { type: 'wy', id: row.id, title: `song-${row.id}`, artist: 'A', album: 'B' }
        : null,
    (row) => callbackTags.push(row.cd)
  )
  assert.deepEqual(result.map((item) => item.id), [1, 3, 4])
  assert.deepEqual(callbackTags, ['1', '1', '2'], '坏行不得让 cd 标签与成功曲目错位')
  assert.deepEqual(buildWyAlbumDiscs(callbackTags), [
    { no: 1, name: 'CD1', count: 2 },
    { no: 2, name: 'CD2', count: 1 }
  ])

  const complete = [
    { no: 1, name: 'A', count: 2 },
    { no: 2, name: 'B', count: 1 }
  ]
  assert.deepEqual(readAlbumDiscs(complete, 3), complete)
  assert.equal(
    readAlbumDiscs([{ no: 1, count: 2 }, { no: 2, count: 1 }], 4),
    undefined,
    'Apple Music 分页/解析不完整时不得采用部分分碟'
  )
  assert.equal(readAlbumDiscs([{ no: 1, count: 3 }], 3), undefined, '单碟信息不作为多碟目录')

  const wySource = source('main/providers/wy/index.ts')
  const qqSource = source('main/providers/qq/index.ts')
  const amSource = source('main/providers/am/index.ts')
  const kgSource = source('main/providers/kg/index.ts')
  const kwSource = source('main/providers/kw/index.ts')
  assert.match(wySource, /tags\.push\(typeof cd === 'string' \? cd : ''\)/)
  assert.match(wySource, /buildWyAlbumDiscs\(tags\)/)
  assert.match(qqSource, /indices\.push\(index_cd\)/)
  assert.match(qqSource, /buildQqAlbumDiscs\(indices, data\?\.cdNameMap, data\?\.cdNewStyle\)/)
  assert.match(amSource, /allRowsParsed &&= parsed\.length === rows\.length/)
  assert.match(
    amSource,
    /readAlbumDiscs\(response\.discs, songs\.length\) \?\? readAlbumDiscs\(first\.discs, songs\.length\)/
  )
  assert.doesNotMatch(kgSource, /build(?:Wy|Qq)AlbumDiscs/)
  assert.doesNotMatch(kwSource, /build(?:Wy|Qq)AlbumDiscs/)
  console.log('ok - 网易云/QQ 分碟字段、坏行对齐、Apple 完整性与酷狗/酷我无猜测')
}

function testDownloadEntrances() {
  const albumView = source('renderer/src/views/AlbumView.vue')
  const artistView = source('renderer/src/views/ArtistView.vue')
  const qualityDialog = source('renderer/src/components/QualityDialog.vue')
  const albumDownload = source('renderer/src/utils/albumDownload.ts')
  const mvPlayer = source('renderer/src/components/MvPlayer.vue')

  assert.match(albumDownload, /return songs\.result\.map\(\(_, index\) => \(\{[\s\S]*albumKey, albumInfo,[\s\S]*disc: discs\[index\]/)
  assert.match(albumView, /buildAlbumDownloadOptions\(\{ \.\.\.album\.value, \.\.\.loaded\.key \}, loaded\.songs\)/)
  assert.match(albumView, /<QualityDialog[\s\S]*:album-options="albumOptions"/)
  assert.match(artistView, /buildAlbumDownloadOptions\(\{ \.\.\.album, artist: album\.artist \|\| info\.value\?\.name \}, res\)/)
  assert.match(artistView, /download\.add\(song, qualityId, options\[i\]\)/)
  assert.match(
    qualityDialog,
    /download\.add\(item, id, \{ listName: props\.listName, \.\.\.props\.albumOptions\?\.\[i\] \}\)/
  )

  const selectedDialog = artistView.match(/<QualityDialog[\s\S]*?:items="selection"[\s\S]*?\/>/)?.[0]
  assert.ok(selectedDialog, '歌手页普通选曲入口应存在')
  assert.doesNotMatch(selectedDialog, /album-options/, '普通选曲不得传整专归组参数')
  assert.match(mvPlayer, /api\.download\.add\(\{ item: plain\(current\.value\), mvQuality:/)
  assert.doesNotMatch(mvPlayer, /albumKey|albumInfo|disc:/, 'MV 入口不得传整专归组参数')
  console.log('ok - 专辑页/歌手页真实入口传递 albumKey、albumInfo、disc，普通选曲与 MV 不归组')
}

testAlbumDownloadOptions()
await testProviderDiscParsing()
testDownloadEntrances()
console.log('ok - R-05 整专归组入口与分碟守卫完成')
