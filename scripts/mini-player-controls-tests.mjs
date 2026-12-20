/**
 * 迷你播放器控件/窗口行为扩充 + 「设置 → 播放」无缝接曲入口 守卫测试（2026-12-20）。
 *
 * 约定同其它 safety 脚本：先判据（生产源码确实接线），再跑纯函数与结构测试；
 * 真实 Electron 交互由隔离 profile 的 CDP 点测另行覆盖（work/bugfix-probe/）。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
// MINI_FIXTURE_ROOT 只替换被动态加载的纯函数模块（供 NC 负向对照注入故障）；生产接线判据始终读真实仓库
const fixtureRoot = process.env.MINI_FIXTURE_ROOT ?? root
const read = (rel) => readFileSync(path.join(root, rel), 'utf8')
const load = (rel) => import(pathToFileURL(path.join(fixtureRoot, rel)).href)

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

// ───────────────────────── 1. 判据：设置模型与归一化 ─────────────────────────
await check('设置类型/默认值/归一化含迷你播放器新字段（窗口行为 + 可见控件）', () => {
  const settings = read('src/common/types/settings.ts')
  const keys = [
    'miniPlayerRadius',
    'miniPlayerAlwaysOnTop',
    'miniPlayerShowTaskbar',
    'miniPlayerLocked',
    'miniPlayerFullscreenHide',
    'miniPlayerHoverFade',
    'miniPlayerPauseFade',
    'miniPlayerShowLyric',
    'miniPlayerShowProgress',
    'miniPlayerShowVolume',
    'miniPlayerShowPlayMode',
    'miniPlayerShowFavorite',
    'miniPlayerShowOpenMain'
  ]
  for (const key of keys) {
    assert.ok(settings.includes(`${key}:`), 'settings.ts 类型缺少 ' + key)
    assert.ok(settings.includes(`${key}:`), 'settings.ts 默认值缺少 ' + key)
  }
  const store = read('src/main/store/settings.ts')
  for (const key of keys) {
    assert.ok(store.includes(`player.${key} =`), 'normalizeSettings 未归一化 ' + key)
  }
  assert.match(settings, /miniPlayerRadius: 17/)
  assert.match(settings, /miniPlayerAlwaysOnTop: true/)
  assert.match(settings, /miniPlayerShowTaskbar: false/)
  assert.match(settings, /miniPlayerLocked: false/)
  assert.match(settings, /miniPlayerFullscreenHide: true/)
  assert.match(settings, /miniPlayerShowLyric: true/)
  assert.match(settings, /miniPlayerShowProgress: true/)
  assert.match(settings, /miniPlayerShowVolume: false/)
  assert.match(settings, /miniPlayerShowPlayMode: true/)
  assert.match(settings, /miniPlayerShowFavorite: true/)
  assert.match(settings, /miniPlayerShowOpenMain: true/)
})

await check('主进程迷你窗口：协议分发、窗口行为投射、全屏隐藏与置顶刷新、getState 通道', () => {
  const win = read('src/main/modules/mini-player/window.ts')
  assert.match(win, /import \{ resolveMiniPlayerCommand \} from '\.\/protocol'/)
  assert.match(win, /const dispatch = resolveMiniPlayerCommand\(command, payload\)/)
  assert.match(win, /function applyMiniPlayerBehavior\(/)
  assert.match(win, /win\.setAlwaysOnTop\(alwaysOnTop, 'screen-saver'\)/)
  assert.match(win, /ALWAYS_ON_TOP_REFRESH_MS/)
  assert.match(win, /win\.setSkipTaskbar\(!showTaskbar\)/)
  assert.match(win, /win\.setIgnoreMouseEvents\(locked, \{ forward: true \}\)/)
  assert.match(win, /shouldHideForFullscreen/)
  assert.match(win, /'enter-full-screen'/)
  assert.match(win, /'leave-html-full-screen'/)
  assert.match(win, /showMainWindow\(\)/)
  assert.match(win, /MINI_PLAYER_GET_STATE/)
  const ipc = read('src/common/types/ipc.ts')
  assert.ok(ipc.includes("MINI_PLAYER_GET_STATE: 'miniPlayer:getState'"))
  assert.match(ipc, /seek',/)
  assert.match(ipc, /\| 'volume'/)
  const preload = read('src/preload/index.ts')
  assert.ok(preload.includes('MINI_PLAYER_GET_STATE'))
  assert.ok(preload.includes('MINI_PLAYER_COMMAND, command, payload'))
})

await check('渲染层接线：MiniPlayer.vue 控件、桥接字段、useMediaSession 扩展命令、桌面歌词合并条命令', () => {
  const vue = read('src/renderer/src/mini-player/MiniPlayer.vue')
  for (const token of [
    'progress-input',
    'onProgressCommit',
    "sendCommand('seek'",
    'volume-input',
    'onVolumeCommit',
    "sendCommand('volume'",
    "sendCommand('playmode')",
    'modeMeta',
    'lyricLine',
    'openMain',
    'getState',
    'miniPlayerRadius',
    'dimmed',
    'miniPlayerHoverFade',
    'miniPlayerPauseFade',
    'pauseFadeActive',
    'pauseFaded',
    'pause-faded',
    'miniPlayerShowLyric',
    'miniPlayerShowProgress',
    'miniPlayerShowVolume',
    'miniPlayerShowPlayMode',
    'miniPlayerShowFavorite',
    'miniPlayerShowOpenMain'
  ]) {
    assert.ok(vue.includes(token), 'MiniPlayer.vue 缺少 ' + token)
  }
  const bridge = read('src/renderer/src/window-bridges/useMiniPlayerBridge.ts')
  for (const token of ['playMode', 'volume', 'muted', 'lyricLine', 'parseLrcLines', 'activeLrcLine', 'window.api.player.lyric']) {
    assert.ok(bridge.includes(token), 'useMiniPlayerBridge.ts 缺少 ' + token)
  }
  const session = read('src/renderer/src/composables/useMediaSession.ts')
  for (const token of ["cmd === 'favorite'", "cmd === 'playmode'", "cmd === 'volumedown'", "cmd === 'volumeup'", "cmd === 'volume'", "cmd === 'seek'", "cmd === 'togglemute'", 'cyclePlayModeFromUi', 'player.setVolume(payload)', 'player.seek(payload)']) {
    assert.ok(session.includes(token), 'useMediaSession.ts 缺少 ' + token)
  }
  const store = read('src/renderer/src/stores/player.ts')
  assert.match(store, /function setPlayMode\(mode: PlayMode\): boolean/)
  assert.match(store, /async function cyclePlayModeFromUi\(\): Promise<void>/)
  assert.match(store, /const crossesOff =/)
  assert.match(store, /previousMixMode === 'off' \|\| settings\.mixMode === 'off'/)
  assert.ok(store.includes('lastAppliedMixMode'), '应记录上次下发的 mixMode 以识别跨越 Off 边界')
  const dl = read('src/renderer/src/desktop-lyrics/DesktopLyrics.vue')
  assert.ok(dl.includes("command('playmode')"))
  assert.ok(dl.includes("command('togglemute')"))
  assert.ok(dl.includes('onVolumeCommit'))
  const dlWin = read('src/main/modules/desktop-lyrics/window.ts')
  assert.ok(dlWin.includes('EXTENDED_LYRIC_COMMANDS'))
  const dlBridge = read('src/renderer/src/window-bridges/useDesktopLyricBridge.ts')
  assert.ok(dlBridge.includes('playMode: playMode.value'))
  assert.ok(dlBridge.includes('volume: volume.value'))
})

await check('设置页面板：SettingMiniPlayer.vue 覆盖全部新选项；SettingPlay.vue 提供「无缝接曲」区', () => {
  const mini = read('src/renderer/src/views/settings/SettingMiniPlayer.vue')
  for (const token of [
    'id="setting_mini_player_enabled"',
    'id="setting_mini_player_opacity"',
    'id="setting_mini_player_aurora"',
    'id="setting_mini_player_always_top"',
    'id="setting_mini_player_taskbar"',
    'id="setting_mini_player_locked"',
    'id="setting_mini_player_fullscreen_hide"',
    'id="setting_mini_player_hover_fade"',
    'id="setting_mini_player_pause_fade"',
    'id="setting_mini_player_radius"',
    'id="setting_mini_player_show_progress"',
    'id="setting_mini_player_show_lyric"',
    'id="setting_mini_player_show_play_mode"',
    'id="setting_mini_player_show_favorite"',
    'id="setting_mini_player_show_volume"',
    'id="setting_mini_player_show_open_main"',
    'resetAll',
    'resetPosition'
  ]) {
    assert.ok(mini.includes(token), 'SettingMiniPlayer.vue 缺少 ' + token)
  }
  const play = read('src/renderer/src/views/settings/SettingPlay.vue')
  assert.ok(mini.includes('label="暂停时淡出"'), 'SettingMiniPlayer.vue 的暂停选项文案应为「暂停时淡出」')
  assert.ok(mini.includes('鼠标移入未锁定窗口可临时显示。'), 'SettingMiniPlayer.vue 应说明鼠标移入未锁定窗口可临时显示')
  // 暂停淡出与桌面歌词同语义：暂停→几乎不可见（0.04），未锁定悬停恢复 1；锁定穿透时保持淡出
  const vue = read('src/renderer/src/mini-player/MiniPlayer.vue')
  assert.match(vue, /\.mini-player\.pause-faded\s*\{\s*opacity:\s*0\.04;/)
  assert.match(vue, /\.mini-player\.pause-faded:not\(\.locked\):hover\s*\{\s*opacity:\s*1;/)
  assert.match(vue, /const pauseFaded = computed\(\(\) => pauseFadeActive\.value && \(locked\.value \|\| !hovered\.value\)\)/)
  for (const token of [
    'id="play_automix"',
    'id="setting_mix_mode"',
    'id="setting_mix_max_transition"',
    'id="setting_mix_allow_tempo"',
    'id="setting_mix_loudness"',
    'mixModeList',
    '仅无缝衔接',
    '智能过渡',
    'mixMaxTransitionMs',
    'mixAllowTempoAdjust',
    'mixLoudnessBalance',
    "player.isNativeActive ? 'Rust 原生输出，无缝接曲可用'"
  ]) {
    assert.ok(play.includes(token), 'SettingPlay.vue 缺少 ' + token)
  }
})

// ───────────────────────── 2. protocol.ts 纯函数 ─────────────────────────
const protocol = await load('src/main/modules/mini-player/protocol.ts')
const { resolveMiniPlayerCommand, isMiniPlayerCommand } = protocol

await check('resolveMiniPlayerCommand：白名单、分类与负载校验', () => {
  assert.deepEqual(resolveMiniPlayerCommand('playpause'), { kind: 'basic', command: 'playpause' })
  assert.deepEqual(resolveMiniPlayerCommand('prev'), { kind: 'basic', command: 'prev' })
  assert.deepEqual(resolveMiniPlayerCommand('next'), { kind: 'basic', command: 'next' })
  assert.deepEqual(resolveMiniPlayerCommand('openmain', 123), { kind: 'self', command: 'openmain' })
  assert.deepEqual(resolveMiniPlayerCommand('favorite'), { kind: 'extended', command: 'favorite' })
  assert.deepEqual(resolveMiniPlayerCommand('playmode'), { kind: 'extended', command: 'playmode' })
  assert.deepEqual(resolveMiniPlayerCommand('volumedown'), { kind: 'extended', command: 'volumedown' })
  assert.deepEqual(resolveMiniPlayerCommand('volumeup'), { kind: 'extended', command: 'volumeup' })
  assert.deepEqual(resolveMiniPlayerCommand('togglemute'), { kind: 'extended', command: 'togglemute' })
  // 未知名/非法类型全部丢弃
  for (const bad of ['', 'quit', 'delete', 'PLAYPAUSE', null, undefined, 42, {}, []]) {
    assert.equal(resolveMiniPlayerCommand(bad), null, '非法命令应丢弃: ' + String(bad))
  }
  assert.equal(isMiniPlayerCommand('playpause'), true)
  assert.equal(isMiniPlayerCommand('nope'), false)
  // volume：必须数值，夹取 0..1 并保留三位
  assert.deepEqual(resolveMiniPlayerCommand('volume', 0.4567), { kind: 'extended', command: 'volume', payload: 0.457 })
  assert.deepEqual(resolveMiniPlayerCommand('volume', 2.5), { kind: 'extended', command: 'volume', payload: 1 })
  assert.deepEqual(resolveMiniPlayerCommand('volume', -1), { kind: 'extended', command: 'volume', payload: 0 })
  for (const bad of [undefined, null, NaN, Infinity, -Infinity, '0.5', {}]) {
    assert.equal(resolveMiniPlayerCommand('volume', bad), null, '非法音量应拒绝: ' + String(bad))
  }
  // seek：必须数值，非负取整
  assert.deepEqual(resolveMiniPlayerCommand('seek', 1234.6), { kind: 'extended', command: 'seek', payload: 1235 })
  assert.deepEqual(resolveMiniPlayerCommand('seek', -50), { kind: 'extended', command: 'seek', payload: 0 })
  for (const bad of [undefined, null, NaN, Infinity, '100']) {
    assert.equal(resolveMiniPlayerCommand('seek', bad), null, '非法 seek 应拒绝: ' + String(bad))
  }
})

// ───────────────────────── 3. lrcLine.ts 纯函数 ─────────────────────────
const lyric = await load('src/renderer/src/utils/lrcLine.ts')
const { parseLrcLines, activeLrcLine } = lyric

await check('parseLrcLines / activeLrcLine：多时间标签、两位/三位小数、逐字标签、排序与当前行', () => {
  const raw = [
    '[ti:测试]',
    '[00:01.00]第一句',
    '[00:03.50][00:20.50]副歌',
    '[00:05.125]<00:05.125>逐<00:05.500>字<00:05.900>歌词',
    '没有时间标签的行',
    '[01:02.3]一位小数'
  ].join('\n')
  const lines = parseLrcLines(raw)
  assert.deepEqual(lines, [
    { time: 1000, text: '第一句' },
    { time: 3500, text: '副歌' },
    { time: 5125, text: '逐字歌词' },
    { time: 20500, text: '副歌' },
    { time: 62300, text: '一位小数' }
  ])
  assert.equal(activeLrcLine(lines, 0), '')
  assert.equal(activeLrcLine(lines, 999), '')
  assert.equal(activeLrcLine(lines, 1000), '第一句')
  assert.equal(activeLrcLine(lines, 3499), '第一句')
  assert.equal(activeLrcLine(lines, 3500), '副歌')
  assert.equal(activeLrcLine(lines, 6000), '逐字歌词')
  assert.equal(activeLrcLine(lines, 30000), '副歌')
  assert.equal(activeLrcLine(lines, 999999), '一位小数')
  assert.deepEqual(parseLrcLines(''), [])
  assert.deepEqual(parseLrcLines(undefined), [])
  assert.deepEqual(parseLrcLines(null), [])
  // 正文中间的 [..] 不被当作时间标签
  assert.deepEqual(parseLrcLines('[00:02.00]含 [方括号] 的歌词'), [{ time: 2000, text: '含 [方括号] 的歌词' }])
})

// ───────────────────────── 4. Player store 新增动作（源码结构） ─────────────────────────
await check('player store：setPlayMode 拒绝 heartbeat 直接切换、持久化并重武装；cyclePlayModeFromUi 走稀疏兜底', () => {
  const store = read('src/renderer/src/stores/player.ts')
  const setPlay = store.slice(store.indexOf('function setPlayMode('), store.indexOf('async function cyclePlayModeFromUi'))
  assert.ok(setPlay.includes("if (!isPlayMode(mode) || mode === 'heartbeat') return false"))
  assert.ok(setPlay.includes('if (previousMode === \'heartbeat\')'))
  assert.ok(setPlay.includes('invalidateHeartbeatRequests()'))
  assert.ok(setPlay.includes('randomHistory.length = 0'))
  assert.ok(setPlay.includes('armNativeGaplessNext()'))
  assert.ok(setPlay.includes("update({ player: { playMode: mode } })"))
  const cycle = store.slice(store.indexOf('async function cyclePlayModeFromUi'), store.indexOf('async function switchAudioDevice'))
  assert.ok(cycle.includes("result === 'insufficient-data'"))
  assert.ok(cycle.includes('startHeartbeatMode(true)'))
  // 导出
  assert.ok(store.includes('    setPlayMode,\n'))
  assert.ok(store.includes('    cyclePlayModeFromUi,\n'))
})

console.log(`迷你播放器控件与无缝接曲入口：${passed} 通过，${failed} 失败`)
process.exit(failed === 0 ? 0 : 1)
