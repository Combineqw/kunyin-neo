import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

/**
 * 渲染层播放状态机的源码级不变量测试。
 *
 * player store 依赖 Vue/Pinia 与 window.api，裸 node 无法实例化，所以这里不启动运行时，
 * 而是对源码做结构性断言（与 scripts/m53-tauri-migration-tests.mjs 同一路数）。
 * 断言刻意只锁「结构存在且顺序正确」，不锁具体排版，避免 prettier/重命名造成假失败。
 */

console.log('Running renderer player state invariant tests...')

const root = process.cwd()
const playerPath = path.join(root, 'src', 'renderer', 'src', 'stores', 'player.ts')
const mediaSessionPath = path.join(root, 'src', 'renderer', 'src', 'composables', 'useMediaSession.ts')

for (const file of [playerPath, mediaSessionPath]) {
  assert.ok(fs.existsSync(file), `文件必须存在: ${path.relative(root, file)}`)
}

const player = fs.readFileSync(playerPath, 'utf8')
const mediaSession = fs.readFileSync(mediaSessionPath, 'utf8')

/**
 * 从 `function <name>` 的签名处起，按花括号配对截出整个函数体。
 * 只做括号计数（跳过字符串/注释会过度工程），对当前代码风格足够稳。
 */
function functionBody(source, name) {
  const decl = new RegExp(`(?:^|\\n)\\s*(?:async\\s+)?function\\s+${name}\\s*\\(`)
  const found = decl.exec(source)
  assert.ok(found, `必须声明函数 ${name}`)
  const open = source.indexOf('{', found.index + found[0].length)
  assert.ok(open > 0, `${name} 必须有函数体`)
  let depth = 0
  for (let i = open; i < source.length; i += 1) {
    if (source[i] === '{') depth += 1
    else if (source[i] === '}') {
      depth -= 1
      if (depth === 0) return source.slice(open + 1, i)
    }
  }
  throw new Error(`${name} 的函数体花括号不配对`)
}

const restoreBody = functionBody(player, 'restore')
const playNextBody = functionBody(player, 'playNext')
const toggleBody = functionBody(player, 'toggle')
const nextBody = functionBody(player, 'next')
const rebuildBody = functionBody(player, 'rebuildHeartbeatQueue')
const startHeartbeatBody = functionBody(player, 'startHeartbeatMode')
const fadeOutBody = functionBody(player, 'fadeOutForTransition')
const pauseWithFadeOutBody = functionBody(player, 'pauseWithFadeOut')

// 1. playMode 必须能从设置回填，否则重启恒定回落到 listLoop
console.log('1. 验证 restore() 回填 playMode...')
assert.match(restoreBody, /playMode\.value\s*=/, 'restore() 函数体内必须给 playMode.value 赋值')
assert.match(
  restoreBody,
  /isPlayMode\(|PLAY_MODES\.(some|includes|indexOf)/,
  'restore() 必须用白名单守卫校验存档值，而不是直接信任设置'
)
const playModesDeclAt = player.search(/const\s+PLAY_MODES\s*(:\s*[^=]+)?=/)
const restoreAt = player.search(/async\s+function\s+restore\s*\(/)
assert.ok(playModesDeclAt > 0, '必须声明 PLAY_MODES 常量')
assert.ok(
  playModesDeclAt < restoreAt,
  'PLAY_MODES 必须声明在 restore() 之前：const 不提升，放在后面回填时会踩 TDZ'
)

// 2. playNext 不能把 index 打成 -1，且必须复用统一键函数
console.log('2. 验证 playNext() 的去重与 index 不变式...')
assert.ok(!/dup\s*<=\s*index\.value/.test(player), 'playNext 不得存在 dup <= index.value：dup === index 时会把 index 打成 -1')
assert.match(playNextBody, /getMusicItemKey/, 'playNext 必须用 getMusicItemKey 去重（kg 重定向条目有两套特例键）')
assert.ok(
  !/\`\$\{m\.id\}_\$\{m\.type\}\`/.test(playNextBody),
  'playNext 不得手写 id_type 作为去重键'
)
// 自减只能出现在 dup 的比较分支里，不能无条件执行
const decrement = /if\s*\([^)]*dup\s*<\s*index\.value[^)]*\)\s*index\.value\s*-=\s*1/.test(playNextBody)
const guardedElsewhere = /if\s*\(\s*dup\s*<\s*index\.value\s*\)\s*index\.value\s*-=\s*1/.test(playNextBody)
assert.ok(
  decrement || guardedElsewhere,
  'playNext 里 index 的自减必须被 dup < index.value 保护'
)

// 3. toggle() 在 loading 期间必须早退回，且不得递增 transitionToken
console.log('3. 验证 toggle() 不会作废在途加载...')
assert.match(
  toggleBody,
  /if\s*\(\s*loading\.value\s*\)\s*(\{\s*)?return/,
  'toggle() 必须在 loading.value 为真时提前返回'
)
assert.ok(!/\+\+\s*transitionToken|transitionToken\s*\+=\s*1/.test(toggleBody), 'toggle() 不得递增 transitionToken：那会让在途 loadAndPlay 判 stale 后静默 return')
assert.match(fadeOutBody, /\+\+\s*transitionToken/, 'fadeOutForTransition 仍须递增 transitionToken（暂停/取消是唯一合法的推进点）')
assert.match(pauseWithFadeOutBody, /fadeOutForTransition/, 'pauseWithFadeOut 仍须经 fadeOutForTransition 推进代次')

// 4. 心动队列重建失败必须收尾播放状态
console.log('4. 验证心动模式耗尽后的状态收尾...')
assert.match(nextBody, /heartbeat'/, "next() 必须保留 heartbeat 分支")
assert.ok(/rebuildHeartbeatQueue\(/.test(nextBody), 'next() 的 heartbeat 分支必须调用 rebuildHeartbeatQueue')
assert.ok(
  /await\s+rebuildHeartbeatQueue\(|rebuildHeartbeatQueue\([^)]*\)\s*\.then\(/.test(nextBody),
  'next() 必须接收 rebuildHeartbeatQueue 的返回值（await 或 .then）'
)
assert.match(
  nextBody,
  /\.then\(\s*\(?\s*\w+\s*\)?\s*=>|const\s+\w+\s*=\s*await\s+rebuildHeartbeatQueue/,
  'next() 必须把 rebuildHeartbeatQueue 的返回值绑定到变量后再判断'
)
assert.match(nextBody, /playing\.value\s*=\s*false/, '重建失败必须把 playing 置 false，否则界面停在「播放中」却没声音')
assert.match(nextBody, /error\.value\s*=\s*'[^']+'/, '重建失败必须写 error 文案')
// 收尾前必须确认当前曲仍是刚才播完的那首，否则会误停用户刚点开的新歌
assert.match(nextBody, /=== 'rebuilt'\) return/, "rebuilt 成功时必须直接返回，不能停播")
assert.match(
  nextBody,
  /getMusicItemKey\(current\.value\)\s*!==\s*endedKey\)\s*return/,
  'next() 必须按当前曲身份判断是否还要收尾（stale 时不能误停新歌）'
)
assert.match(nextBody, /catch\(/, '重建是后台任务，必须消费 Promise 拒绝')

// 5. 心跳队列重建必须有代次校验
console.log('5. 验证心跳队列重建的 stale 校验...')
assert.match(player, /let\s+heartbeatToken\s*=\s*0/, '必须声明模块级 heartbeatToken')
assert.match(rebuildBody, /\+\+\s*heartbeatToken/, 'rebuildHeartbeatQueue 进入时必须取新代次')
assert.match(rebuildBody, /token\s*!==\s*heartbeatToken/, 'rebuildHeartbeatQueue 在 await 之后必须校验代次')
assert.match(
  rebuildBody,
  /token\s*!==\s*heartbeatToken\)\s*return\s*'stale'/,
  "stale 必须与 empty 分开返回：被取代时不能误报「没有更多推荐歌曲」并停播"
)
assert.match(
  player,
  /async\s+function\s+rebuildHeartbeatQueue\([\s\S]{0,200}?\)\s*:\s*Promise<[^>]+>/,
  'rebuildHeartbeatQueue 必须声明结构化返回值（区分 stale 与 empty）'
)
assert.match(startHeartbeatBody, /\+\+\s*heartbeatToken/, 'startHeartbeatMode 进入时必须取新代次')
assert.match(startHeartbeatBody, /token\s*!==\s*heartbeatToken/, 'startHeartbeatMode 在 await 之后必须校验代次')
assert.ok(
  player.search(/let\s+heartbeatToken/) < player.search(/async\s+function\s+rebuildHeartbeatQueue/),
  'heartbeatToken 必须声明在 rebuildHeartbeatQueue 之前（const/let 不提升）'
)
// 被取代时不能复用 'no-match'：三个调用点都会把它弹成「缺少推荐数据」，与实际原因不符
assert.match(
  startHeartbeatBody,
  /token\s*!==\s*heartbeatToken\)\s*return\s*'superseded'/,
  "startHeartbeatMode 被取代时必须返回独立的 'superseded'"
)
assert.match(
  player,
  /Promise<'started'[^>]*'superseded'/,
  'startHeartbeatMode 的返回类型必须包含 superseded'
)
// 调用点只需处理自己关心的分支，新增返回值不得让它们失配
for (const caller of [
  'src/renderer/src/components/PlayerBar.vue',
  'src/renderer/src/views/PlayerView.vue',
  'src/renderer/src/views/RecommendationsView.vue'
]) {
  const file = path.join(root, caller.split('/').join(path.sep))
  const src = fs.readFileSync(file, 'utf8')
  assert.ok(
    src.includes("=== 'no-match'") && src.includes("=== 'insufficient-data'") && src.includes("=== 'disabled'"),
    `${caller} 只需按 eq 比较既有返回值；新增 superseded 不应破坏这些分支`
  )
}

// 6. useMediaSession 的媒体命令必须可退订
console.log('6. 验证 useMediaSession 退订...')
assert.match(mediaSession, /const\s+\w+\s*=\s*window\.api\.media\.onCommand\(/, 'onCommand 的返回值必须被接住')
assert.match(mediaSession, /onUnmounted\(/, '必须用 onUnmounted 退订，否则 HMR/重建会叠加 handler')
assert.match(mediaSession, /import\s*\{[^}]*onUnmounted[^}]*\}\s*from\s*'vue'/, "必须从 'vue' 引入 onUnmounted")
assert.match(mediaSession, /onUnmounted\(\s*off\w*\s*\)/, '必须把 onCommand 返回的退订函数交给 onUnmounted')

// 7. step() 必须把算好的落点回传给 playItem（队列里的重复项不再无限重播）
console.log('7. 验证 step() → playItem() 的落点回传...')

/**
 * 从 `function <name>` 声明起截到下一个同级函数声明为止。
 * functionBody 是从参数列表之后的第一个 '{' 开始配对的，遇到对象字面量类型的形参
 * （playItem 的 opts）会截进类型里就停，所以这里改按「下一个声明」定界。
 */
function declBlock(source, name) {
  const decl = new RegExp('(?:^|\\n)[ \\t]*(?:async\\s+)?function\\s+' + name + '\\s*\\(')
  const found = decl.exec(source)
  assert.ok(found, `必须声明函数 ${name}`)
  const rest = source.slice(found.index + found[0].length)
  const next = /(?:^|\n)[ \t]*(?:async\s+)?function\s+\w+\s*\(/.exec(rest)
  return next ? rest.slice(0, next.index) : rest
}

const playItemBlock = declBlock(player, 'playItem')
const stepBody = functionBody(player, 'step')

// 参数类型要收得住 indexHint：step() 传了，playItem 得能接。
// 只匹配「类型声明」这一种形态，函数体里没有 indexHint: number，所以不会被正文蹭过去。
assert.match(playItemBlock, /indexHint\s*\??\s*:\s*number/, 'playItem 的 opts 必须声明 indexHint?: number')
assert.match(stepBody, /indexHint/, 'step() 必须把算好的落点传给 playItem')
assert.match(
  stepBody,
  /playItem\([\s\S]{0,400}?indexHint\s*:\s*i\b/,
  '落点必须是本轮的 i：换成别的值等于没传'
)

// 落点分支要早于 findIndex 兜底。注释里也写着 findIndex，所以匹配调用形态而不是裸词。
const hintAt = playItemBlock.indexOf('opts?.indexHint')
const findIndexAt = playItemBlock.search(/findIndex\s*\(/)
assert.ok(hintAt > -1, 'playItem 必须识别 opts.indexHint')
assert.ok(findIndexAt > -1, 'playItem 的兜底路径仍须按歌曲身份 findIndex')
assert.ok(hintAt < findIndexAt, 'indexHint 分支必须在 findIndex 兜底之前，否则落点还是被打回第一份')

console.log('All renderer player state invariant tests passed successfully!')
