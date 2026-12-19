import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import ts from 'typescript'

const root = process.cwd()
const playerPath = path.join(root, 'src', 'renderer', 'src', 'stores', 'player.ts')
const player = fs.readFileSync(playerPath, 'utf8')
const sourceFile = ts.createSourceFile(
  playerPath,
  player,
  ts.ScriptTarget.Latest,
  true,
  ts.ScriptKind.TS
)
const names = new Set([
  'invalidateHeartbeatRequests',
  'playItem',
  'playInTrial',
  'startHeartbeatMode',
  'rebuildHeartbeatQueue',
  'cyclePlayMode'
])
const declarations = new Map()
let heartbeatTokenDecl
let playModesDecl
let randomHistoryDecl

function visit(node) {
  if (ts.isFunctionDeclaration(node) && node.name && names.has(node.name.text)) {
    assert.ok(!declarations.has(node.name.text), `生产函数必须唯一: ${node.name.text}`)
    declarations.set(node.name.text, node.getText(sourceFile))
  }
  if (ts.isVariableStatement(node)) {
    for (const declaration of node.declarationList.declarations) {
      if (!ts.isIdentifier(declaration.name)) continue
      if (declaration.name.text === 'heartbeatToken') heartbeatTokenDecl = node.getText(sourceFile)
      if (declaration.name.text === 'PLAY_MODES') playModesDecl = node.getText(sourceFile)
      if (declaration.name.text === 'randomHistory') randomHistoryDecl = node.getText(sourceFile)
    }
  }
  ts.forEachChild(node, visit)
}
visit(sourceFile)

for (const name of names) assert.ok(declarations.has(name), `必须从生产源码提取 ${name}`)
assert.ok(heartbeatTokenDecl, '必须从生产源码提取 heartbeatToken 声明')
assert.ok(playModesDecl, '必须从生产源码提取 PLAY_MODES 声明')
assert.ok(randomHistoryDecl, '必须从生产源码提取 randomHistory 声明')

const extracted = [
  playModesDecl,
  heartbeatTokenDecl,
  randomHistoryDecl,
  ...names.values().map((name) => declarations.get(name)),
  'globalThis.sut = { playItem, playInTrial, startHeartbeatMode, rebuildHeartbeatQueue, cyclePlayMode }'
].join('\n')
const compiled = ts.transpileModule(extracted, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None }
}).outputText

function deferred() {
  let resolve
  const promise = new Promise((done) => {
    resolve = done
  })
  return { promise, resolve }
}

function row(item) {
  return { item, isFavorite: true }
}

function makeRuntime(seed) {
  const state = {
    current: { value: seed },
    queue: { value: [seed] },
    index: { value: 0 },
    playMode: { value: 'listLoop' },
    heartbeatSeed: { value: null },
    queueSource: { value: null },
    trialSongs: [seed]
  }
  let recommendationProvider = async () => []
  let loadAndPlayCalls = 0
  const sandbox = {
    ...state,
    loadToken: 0,
    // M107：cyclePlayMode 末尾按原生播放状态决定是否重设无缝接曲预设，沙箱需提供同名模块级状态与函数。
    nativeAudioActive: false,
    nativeRemoteSessionId: undefined,
    armNativeGaplessNext: async () => undefined,
    playlistSkippedTrack: { value: '' },
    playlistMediaLoadToken: undefined,
    retriedAfterError: false,
    console,
    JSON,
    useSettingsStore: () => ({
      settings: { player: { heartbeatEnabled: true } },
      update: async () => undefined
    }),
    window: {
      api: {
        recommendation: { songs: () => recommendationProvider() },
        library: {
          addToTrial: async () => undefined,
          trialSongs: async () => state.trialSongs
        }
      }
    },
    enableAudioSpectrum: () => undefined,
    beginPlaySession: () => undefined,
    applyAudioSettings: () => undefined,
    schedulePersist: () => undefined,
    loadAndPlay: async () => {
      loadAndPlayCalls += 1
    },
    getMusicItemKey: (item) => `${item.type}:${item.id}`,
    createHeartbeatRecommendations: (seedRow, songs) =>
      songs.filter((song) => song !== seedRow).map((song) => ({ song }))
  }
  const context = vm.createContext(sandbox)
  vm.runInContext(compiled, context, { filename: 'player-heartbeat-extracted.js' })
  return {
    state,
    sut: sandbox.sut,
    getLoadAndPlayCalls() {
      return loadAndPlayCalls
    },
    setRecommendations(provider) {
      recommendationProvider = provider
    }
  }
}

async function testPlayItemSupersedesHeartbeatStart() {
  const seed = { id: 1, type: 'platform' }
  const chosen = { id: 2, type: 'platform' }
  const gate = deferred()
  const runtime = makeRuntime(seed)
  runtime.setRecommendations(() => gate.promise)

  const starting = runtime.sut.startHeartbeatMode(true)
  runtime.sut.playItem(chosen, [chosen])
  gate.resolve([row(seed), row({ id: 3, type: 'platform' })])

  assert.equal(await starting, 'superseded')
  assert.equal(runtime.state.current.value, chosen, '旧启动请求不得覆盖新选曲')
  assert.deepEqual(runtime.state.queue.value, [chosen], '旧启动请求不得替换新队列')
}

async function testPlayItemSupersedesHeartbeatRebuild() {
  const seed = { id: 10, type: 'platform' }
  const chosen = { id: 11, type: 'platform' }
  const gate = deferred()
  const runtime = makeRuntime(seed)
  runtime.setRecommendations(() => gate.promise)

  const rebuilding = runtime.sut.rebuildHeartbeatQueue(seed, true)
  runtime.sut.playItem(chosen, [chosen])
  gate.resolve([row(seed), row({ id: 12, type: 'platform' })])

  assert.equal(await rebuilding, 'stale')
  assert.equal(runtime.state.current.value, chosen, '旧重建不得覆盖新选曲')
  assert.deepEqual(runtime.state.queue.value, [chosen], '旧重建不得替换新队列')
}

async function testCyclePlayModeSupersedesHeartbeatRebuild() {
  const seed = { id: 15, type: 'platform' }
  const candidate = { id: 16, type: 'platform' }
  const gate = deferred()
  const runtime = makeRuntime(seed)
  runtime.state.playMode.value = 'heartbeat'
  runtime.state.queue.value = [seed, candidate]
  runtime.state.queueSource.value = { kind: 'heartbeat', name: '心动模式' }
  runtime.setRecommendations(() => gate.promise)

  const rebuilding = runtime.sut.rebuildHeartbeatQueue(seed, true)
  runtime.sut.cyclePlayMode()
  gate.resolve([row(seed), row(candidate)])

  assert.equal(await rebuilding, 'stale', '切换播放模式必须使在途心动重建过期')
  assert.equal(runtime.state.playMode.value, 'listLoop', '模式切换结果不得被旧重建覆盖')
  assert.equal(runtime.state.current.value, seed, '旧重建不得启动候选曲')
  assert.deepEqual(runtime.state.queue.value, [seed, candidate], '旧重建不得替换当前队列')
  assert.equal(runtime.state.queueSource.value.kind, 'heartbeat', '旧重建不得改写队列来源')
  assert.equal(runtime.getLoadAndPlayCalls(), 0, '旧重建不得调用播放加载')
}

async function testPlayInTrialSupersedesHeartbeatStart() {
  const seed = { id: 20, type: 'platform' }
  const trialTrack = { id: 21, type: 'platform' }
  const gate = deferred()
  const runtime = makeRuntime(seed)
  runtime.state.trialSongs = [seed, trialTrack]
  runtime.setRecommendations(() => gate.promise)

  const starting = runtime.sut.startHeartbeatMode(true)
  const trial = runtime.sut.playInTrial(trialTrack)
  gate.resolve([row(seed), row({ id: 22, type: 'platform' })])

  assert.equal(await starting, 'superseded')
  await trial
  assert.equal(runtime.state.current.value.id, trialTrack.id, '试听意图必须使旧心动启动让位')
  assert.equal(runtime.state.queueSource.value.kind, 'trial')
}

async function testHeartbeatPlaybackStillSucceeds() {
  const seed = { id: 30, type: 'platform' }
  const candidate = { id: 31, type: 'platform' }
  const runtime = makeRuntime(seed)
  runtime.setRecommendations(async () => [row(seed), row(candidate)])

  assert.equal(await runtime.sut.startHeartbeatMode(true), 'started')
  assert.equal(runtime.state.playMode.value, 'heartbeat')
  assert.deepEqual(
    Array.from(runtime.state.queue.value, (item) => item.id),
    [seed.id, candidate.id]
  )

  assert.equal(await runtime.sut.rebuildHeartbeatQueue(seed, true), 'rebuilt')
  assert.equal(runtime.state.current.value, candidate, '有效重建仍可启动下一首推荐曲')
}

await testPlayItemSupersedesHeartbeatStart()
await testPlayItemSupersedesHeartbeatRebuild()
await testCyclePlayModeSupersedesHeartbeatRebuild()
await testPlayInTrialSupersedesHeartbeatStart()
await testHeartbeatPlaybackStillSucceeds()
console.log('Renderer heartbeat intent race tests passed (5 scenarios).')
