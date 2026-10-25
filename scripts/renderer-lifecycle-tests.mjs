import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

/**
 * 渲染层生命周期与状态机回归测试（F-1…F-12）。
 *
 * player / library 两个 store 依赖 Vue、Pinia 与 window.api，裸 node 无法实例化，
 * 所以这里走两条腿：
 * 1. 源码不变量断言——锁住「必须存在 / 必须不存在 / 顺序正确」的结构事实；
 * 2. 抽出源码里的纯表达式真跑——随机抽签与滤镜形状判定这两处逻辑不依赖运行时，
 *    直接把源文件里的表达式取出来放进 Function 里执行，验证的是真实发布的代码而不是复述。
 *
 * 断言只锁结构与行为，不锁排版，重命名局部变量或改缩进不应造成假失败。
 */

console.log('Running renderer lifecycle regression tests (F-1…F-12)...')

const root = process.cwd()
const rel = {
  player: path.join('src', 'renderer', 'src', 'stores', 'player.ts'),
  library: path.join('src', 'renderer', 'src', 'stores', 'library.ts'),
  playerBar: path.join('src', 'renderer', 'src', 'components', 'PlayerBar.vue'),
  contextMenu: path.join('src', 'renderer', 'src', 'components', 'ContextMenu.vue'),
  bridge: path.join('src', 'renderer', 'src', 'window-bridges', 'useDesktopLyricBridge.ts'),
  audioGraph: path.join('src', 'renderer', 'src', 'audio', 'audioGraph.ts'),
  accountLogin: path.join('src', 'renderer', 'src', 'components', 'AccountLoginDialog.vue'),
  playlists: path.join('src', 'renderer', 'src', 'views', 'PlaylistsView.vue')
}

const source = {}
for (const [key, file] of Object.entries(rel)) {
  const abs = path.join(root, file)
  assert.ok(fs.existsSync(abs), '文件必须存在: ' + file)
  // 跨行正则按 LF 书写，Windows 检出可能是 CRLF，读入即归一化。
  source[key] = fs.readFileSync(abs, 'utf8').replace(/\r\n/g, '\n')
}

/**
 * 去掉注释后只剩可执行代码。
 * 断言「必须不存在」时注释里的旧实现说明会误伤，所以先把注释清掉，
 * 否则「原实现无条件 removeFromQueue」这种说明本身会让 test 变红。
 * 字符串字面量里的 // 与 /* 不能当注释，扫描时按引号状态跳过。
 */
function stripComments(text) {
  let out = ''
  let quote = ''
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    const next = text[i + 1]
    if (quote) {
      out += ch
      if (ch === '\\') {
        out += next ?? ''
        i += 1
      } else if (ch === quote) {
        quote = ''
      }
      continue
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch
      out += ch
      continue
    }
    if (ch === '/' && next === '/') {
      while (i < text.length && text[i] !== '\n') i += 1
      out += '\n'
      continue
    }
    if (ch === '/' && next === '*') {
      i += 2
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i += 1
      i += 1
      out += ' '
      continue
    }
    out += ch
  }
  return out
}

/** 从 name 处的左花括号起做括号配对，截出整段块。 */
function blockAt(text, openIndex, label) {
  let depth = 0
  for (let i = openIndex; i < text.length; i += 1) {
    if (text[i] === '{') depth += 1
    else if (text[i] === '}') {
      depth -= 1
      if (depth === 0) return text.slice(openIndex + 1, i)
    }
  }
  throw new Error(label + ' 的花括号不配对')
}

/** 截取 function 声明（含 async）的函数体。 */
function functionBody(text, name) {
  const decl = new RegExp('(?:^|\\n)[ \\t]*(?:async\\s+)?function\\s+' + name + '\\s*\\(')
  const found = decl.exec(text)
  assert.ok(found, '必须声明函数 ' + name)
  const open = text.indexOf('{', found.index + found[0].length)
  assert.ok(open > 0, name + ' 必须有函数体')
  return stripComments(blockAt(text, open, name))
}

/** 截取方法定义（含 private / async 修饰与返回类型）的方法体。 */
function methodBody(text, name) {
  // 返回类型不允许跨行：interface 里的同名成员声明后面跟着的{}在几十行外，
  // 用 [^{\n]+ 才不会把接口声明误认成实现。
  const decl = new RegExp(
    '(?:^|\\n)[ \\t]*(?:private\\s+|public\\s+|protected\\s+|async\\s+|readonly\\s+)*' +
      name +
      '\\s*\\([^)]*\\)\\s*(?::\\s*[^{\\n]+)?\\{'
  )
  let found = null
  let last = null
  const all = new RegExp(decl.source, 'g')
  while ((found = all.exec(text)) !== null) last = found
  assert.ok(last, '必须声明方法 ' + name)
  return stripComments(blockAt(text, last.index + last[0].length - 1, name))
}

/** 截取 interface / 对象字面量这类没有参数列表的块。 */
function blockAfter(text, needle) {
  const at = text.indexOf(needle)
  assert.ok(at >= 0, '必须存在片段: ' + needle)
  const open = text.indexOf('{', at + needle.length - 1)
  assert.ok(open > 0, needle + ' 之后必须有块')
  return stripComments(blockAt(text, open, needle))
}

let checks = 0
function check(title, fn) {
  fn()
  checks += 1
  console.log('  ' + checks + '. ok ' + title)
}

// ---------------------------------------------------------------- F-1 TDZ
const player = source.player
const volumeDeclAt = player.indexOf('let nativeAudioActive = false')
const applyVolumeAt = player.indexOf('function applyAudioVolume')
const immediateWatch = /watch\(\s*\(\)\s*=>\s*useSettingsStore\(\)\.settings\.player\.volume|watch\(\s*\(\)\s*=>\s*settings\.player\.volume/

check('F-1 nativeAudioActive 声明在 applyAudioVolume 之前（immediate watch 不会撞 TDZ）', () => {
  assert.ok(volumeDeclAt > 0, '必须存在 let nativeAudioActive = false')
  assert.ok(applyVolumeAt > 0, '必须存在 applyAudioVolume')
  assert.ok(
    volumeDeclAt < applyVolumeAt,
    'nativeAudioActive 必须声明在 applyAudioVolume 之前，否则 immediate watch 首次触发会抛 ReferenceError'
  )
  for (const name of ['let audioGraph', 'let spectrumBytes', 'let transitionToken']) {
    const at = player.indexOf(name)
    assert.ok(at > 0 && at < applyVolumeAt, name + ' 也必须位于 applyAudioVolume 之前')
  }
})

check('F-1 音量 immediate watch 仍然存在（修复不能靠删掉 watch 蒙混）', () => {
  assert.ok(
    /player\.volume[\s\S]{0,120}?immediate:\s*true/.test(player),
    '必须保留 settings.player.volume 的 immediate watch'
  )
})

check('F-1 applyAudioVolume 仍然读 nativeAudioActive（否则原生静音路径断掉）', () => {
  const body = functionBody(player, 'applyAudioVolume')
  assert.match(body, /if \(nativeAudioActive\)/)
  assert.match(body, /nativePlayer\.setVolume\(/)
})

// ---------------------------------------------------------------- F-2 原生分支显式停播
check('F-2 loadForResume 在 autoplay=false 时显式 pause 原生播放器', () => {
  const body = functionBody(player, 'loadForResume')
  assert.match(
    body,
    /if \(!autoplay\) \{\s*void window\.api\.nativePlayer\.pause\(\)/,
    '主进程 PLAYER_STREAM 返回 native:true 前已 play()，autoplay=false 必须补 pause()'
  )
  const pauseAt = body.indexOf('nativePlayer.pause()')
  const seekAt = body.indexOf('if (positionMs > 0)')
  assert.ok(pauseAt > 0 && pauseAt < seekAt, 'pause 必须发生在 seek 之前，避免恢复时先出声再定位')
})

// ---------------------------------------------------------------- F-3 删歌单不动播放队列
const libraryBody = functionBody(source.library, 'removeFromPlaylist')
check('F-3 从歌单移除不再调用 removeFromQueue（不打断正在播放的上下文）', () => {
  assert.doesNotMatch(
    libraryBody,
    /removeFromQueue/,
    'delete-from-playlist 必须与播放队列解耦，否则删歌单会把正在听的歌摘走'
  )
  assert.match(libraryBody, /window\.api\.library\.removeFromPlaylist\(/, '主进程调用必须保留')
})

check('F-3 library 仍然保留 usePlayerStore 导入（refreshHeartbeatAfterFavoriteChange 依赖它）', () => {
  assert.match(source.library, /import \{ usePlayerStore \} from '\.\/player'/)
  assert.match(source.library, /refreshHeartbeatAfterFavoriteChange/)
})

// ---------------------------------------------------------------- F-4 playInTrial 竞态
const trialBody = functionBody(player, 'playInTrial')
check('F-4 playInTrial 在第一个 await 之前取令牌，并在每个 await 之后校验', () => {
  const tokenAt = trialBody.search(/const token = \+\+loadToken/)
  const firstAwaitAt = trialBody.indexOf('await ')
  assert.ok(tokenAt >= 0, 'playInTrial 必须取代次令牌')
  assert.ok(tokenAt < firstAwaitAt, '令牌必须在第一个 await 之前取得，否则并发两路都能通过校验')
  const guards = [...trialBody.matchAll(/if \(token !== loadToken\) return/g)].map((m) => m.index)
  assert.ok(guards.length >= 2, '两个 await 之后各需要一次令牌校验，实际只有 ' + guards.length + ' 次')
  const commitAt = trialBody.indexOf('current.value = item')
  assert.ok(commitAt > 0, 'playInTrial 必须写 current')
  for (const at of guards) assert.ok(at < commitAt, '每次令牌校验都必须早于写 current/queue/index')
})

// ---------------------------------------------------------------- F-5 随机步进
const stepBody = functionBody(player, 'step')
check('F-5 随机「下一首」排除当前曲，不再有 1/n 概率原地重播', () => {
  assert.doesNotMatch(stepBody, /Math\.random\(\) \* n\b/, '旧实现 Math.random() * n 必须消失')
  assert.match(stepBody, /Math\.floor\(Math\.random\(\) \* \(n - 1\)\)/)
  assert.match(stepBody, /pool < index\.value \? pool : pool \+ 1/)
})

check('F-5 随机「上一首」取历史，而不是再随机一次', () => {
  assert.match(stepBody, /randomHistory\[randomHistory\.length - 1\]/)
  assert.match(stepBody, /randomHistory\.push\(index\.value\)/)
  assert.match(stepBody, /randomHistory\.pop\(\)/)
})

check('F-5 离开随机模式时清空历史（防止把别的模式的轨迹当成随机走过的路）', () => {
  const cycle = functionBody(player, 'cyclePlayMode')
  assert.match(cycle, /randomHistory\.length = 0/)
})

// ---------------------------------------------------------------- F-6 进度条拖拽
const barSrc = source.playerBar
check('F-6 进度条拖拽期间只改显示值，不 seek', () => {
  const inputBody = functionBody(barSrc, 'onProgressInput')
  assert.doesNotMatch(inputBody, /player\.seek\(/, '每次 input 都 seek 会同步写 localStorage 并触发主进程 seek')
  assert.match(inputBody, /dragTime\.value = Number\(/, 'input 只记录拖拽目标位置')
})

check('F-6 松手（change）才真正 seek，并先清掉拖拽态', () => {
  const commitBody = functionBody(barSrc, 'onProgressCommit')
  assert.match(commitBody, /player\.seek\(/, 'change 必须提交 seek')
  const clearAt = commitBody.indexOf('dragTime.value = null')
  const seekAt = commitBody.indexOf('player.seek(')
  assert.ok(clearAt >= 0 && clearAt < seekAt, '必须先清 dragTime 再 seek，否则 seek 失败会卡在悬空值上')
})

check('F-6 模板绑定 displayTime 且挂了 change', () => {
  assert.match(barSrc, /const displayTime = computed/)
  assert.match(barSrc, /:value="displayTime"/)
  assert.match(barSrc, /@change="onProgressCommit"/)
  assert.doesNotMatch(barSrc, /:value="currentTime"\s*[\s\S]{0,80}@input="onProgressInput"/)
})

// ---------------------------------------------------------------- F-7 ContextMenu resize
const menuSrc = source.contextMenu
check('F-7 resize 监听具名且在卸载时退订', () => {
  assert.match(menuSrc, /function onWindowResize\(\): void/)
  assert.match(menuSrc, /window\.addEventListener\('resize', onWindowResize\)/)
  assert.match(
    menuSrc,
    /window\.removeEventListener\('resize', onWindowResize\)/,
    '匿名箭头拿不到引用，卸载时删不掉，每开一次菜单就永久多一个监听器'
  )
  assert.doesNotMatch(stripComments(menuSrc), /addEventListener\('resize',\s*\(\)\s*=>/, '不能再用内联箭头注册 resize')
})

// ---------------------------------------------------------------- F-8 桌面歌词桥
const bridgeSrc = source.bridge
check('F-8 走时推送改用节流后的 pushTick，而不是 10Hz 全量 push', () => {
  assert.match(bridgeSrc, /subscribeRuntimeSync\(pushTick\)/)
  assert.doesNotMatch(stripComments(bridgeSrc), /subscribeRuntimeSync\(push\)/, '100ms 全量推整段 LRC + 频谱是纯浪费')
})

check('F-8 节流间隔随频谱开关分档', () => {
  const tickBody = functionBody(bridgeSrc, 'pushTick')
  assert.match(tickBody, /desktopAudioVisualization/, '开频谱时用更短的间隔，关频谱时只做低频率纠偏')
  assert.match(tickBody, /performance\.now\(\)/)
  assert.match(tickBody, /lastTickPushAt/)
  assert.match(bridgeSrc, /TICK_INTERVAL_VISUAL_MS = \d+/)
  assert.match(bridgeSrc, /TICK_INTERVAL_IDLE_MS = \d+/)
})

check('F-8 状态变化仍立即推送（不能把切歌/暂停也节流掉）', () => {
  assert.match(bridgeSrc, /watch\(current, \(\) => void loadLyric\(\)\)/)
  assert.match(bridgeSrc, /watch\(playing,/)
  assert.match(bridgeSrc, /watch\(duration, push\)/)
})

check('F-8 兼容既有 m35 断言：push() 里 cover/duration 两行字面量必须保留', () => {
  assert.match(bridgeSrc, /cover: c\?\.cover/)
  assert.match(bridgeSrc, /duration: duration\.value/)
})

// ---------------------------------------------------------------- F-9 滤镜链
const graph = source.audioGraph
check('F-9 三个 EQ 设置入口都改走 commitProfile，不再无条件重建', () => {
  for (const name of ['setBandGain', 'setBandGains', 'setEqualizerProfile']) {
    const body = methodBody(graph, name)
    assert.match(body, /this\.commitProfile\(\)/, name + ' 必须经 commitProfile 决定是否重建')
    assert.doesNotMatch(body, /this\.rebuildFilterChain\(\)/, name + ' 不能直接重建整条链')
  }
})

check('F-9 commitProfile 结构不变时只改参数，结构变了才重建', () => {
  const body = methodBody(graph, 'commitProfile')
  assert.match(body, /this\.desiredFilterShape\(\) === this\.filterShape\(\)/)
  assert.match(body, /this\.applyFilterParameters\(\)/)
  assert.match(body, /this\.rebuildFilterChain\(\)/)
  const guardAt = body.indexOf('applyFilterParameters()')
  const rebuildAt = body.indexOf('rebuildFilterChain()')
  assert.ok(guardAt < rebuildAt, '参数快路径必须在重建兜底之前')
})

check('F-9 参数就地更新用 setTargetAtTime，且同时更新 frequency/Q', () => {
  const body = methodBody(graph, 'applyFilterParameters')
  assert.match(body, /frequency\.setTargetAtTime\(/)
  assert.match(body, /\.Q\.setTargetAtTime\(/)
  assert.match(body, /this\.applyEqualizer\(\)/, '就地改参数后仍需重放增益，否则改预设不生效')
})

// ---------------------------------------------------------------- F-10 存档拆分
check('F-10 队列与进度分开存，队列只在签名变化时落盘', () => {
  assert.match(player, /const QUEUE_KEY = 'kunyin:playback:queue'/)
  const body = functionBody(player, 'persistState')
  assert.match(body, /currentQueueSignature\(\)/, '必须先用签名判断队列是否真的变了')
  assert.match(body, /setItem\(QUEUE_KEY,/)
  assert.match(body, /setItem\(SAVE_KEY,/)
  const scalar = blockAfter(body, 'const state: SavedPlayback = ')
  assert.doesNotMatch(scalar, /^\s*queue\??:/m, 'SAVE_KEY 里不能再内联整条队列')
})

check('F-10 旧存档兼容：读不到 QUEUE_KEY 时回落内联 queue', () => {
  assert.match(player, /function readSavedQueue\(/)
  const body = functionBody(player, 'readSavedQueue')
  assert.match(body, /localStorage\.getItem\(QUEUE_KEY\)/)
  assert.match(body, /Array\.isArray\(saved\.queue\)/, '老版本存档的 queue 仍要能恢复')
  const restoreBody = functionBody(player, 'restore')
  assert.match(restoreBody, /readSavedQueue\(saved\)/, 'restore 必须经由 readSavedQueue')
  assert.match(restoreBody, /restoredQueue\.queue/)
})

// ---------------------------------------------------------------- F-11 重复 seek
check('F-11 native 分支只发一条 seek，不再重复走同一个 orchestrator', () => {
  const body = functionBody(player, 'seek')
  assert.match(body, /window\.api\.nativePlayer\.seek\(/, 'nativePlayer.seek 是保留的那一条')
  assert.doesNotMatch(body, /window\.api\.nativeAudio\.seek\(/, 'nativeAudio.seek 与 nativePlayer.seek 在主进程落到同一个 orchestrator')
})

// ---------------------------------------------------------------- F-12 错误横幅复位
check('F-12 loadForResume 入口复位 error（恢复成功不该留着上次的失败横幅）', () => {
  const body = functionBody(player, 'loadForResume')
  assert.match(body, /error\.value = ''/, '应在 loading 置位后立刻清空 error')
  const clearAt = body.indexOf("error.value = ''")
  const loopAt = body.indexOf('for (const q of order)')
  assert.ok(clearAt >= 0 && clearAt < loopAt, 'error 复位必须早于取流循环')
})

// ---------------------------------------------------------------- F-13 扫码轮询
check('F-13 二维码轮询不会在卸载之后才建立（disposed 守卫早于 setInterval）', () => {
  const login = source.accountLogin
  assert.match(login, /let disposed = false/, '必须声明卸载标记')
  const unmountAt = login.indexOf('onBeforeUnmount(')
  assert.ok(unmountAt > -1, '必须用 onBeforeUnmount 收尾')
  const unmountBody = blockAt(login, login.indexOf('{', unmountAt), 'onBeforeUnmount')
  assert.match(unmountBody, /disposed = true/, '卸载时必须置位 disposed')
  assert.match(unmountBody, /clearWy\(/, '卸载时必须停掉微信轮询')
  // setInterval 要带括号：定时器的类型标注（ReturnType<typeof setInterval>）里也有这个词。
  const guardAt = login.search(/if \(disposed\)/)
  const timerAt = login.search(/setInterval\(/)
  assert.ok(guardAt > -1, 'await 之后必须有 if (disposed) 守卫')
  assert.ok(timerAt > -1, '轮询定时器仍须创建')
  assert.ok(
    guardAt < timerAt,
    '守卫必须早于 setInterval：二维码生成期间卸载时，不能把轮询再建起来'
  )
})

// ---------------------------------------------------------------- F-14 曲库刷新防抖
check('F-14 曲库变更事件走防抖，不再每条事件跑一次全量 refresh', () => {
  const library = source.library
  assert.doesNotMatch(
    library,
    /onChange\(\s*\(\)\s*=>\s*void\s+refresh\(\)/,
    '每个变更事件都直接 refresh 会把扫描期间的事件放大成 N 次全量拉取'
  )
  const subscribeBody = functionBody(library, 'subscribe')
  assert.doesNotMatch(subscribeBody, /onChange\(\s*\(\)\s*=>\s*void\s+refresh\(\)/)
  assert.match(subscribeBody, /onChange\(/, '订阅仍然要接上')
  // 防抖定时器就在 subscribe 的邻域；helper 允许改名，所以按行窗口而不是按函数名找。
  const lines = library.split('\n')
  const at = lines.findIndex((line) => line.includes('function subscribe('))
  assert.ok(at > 0, '必须声明 subscribe')
  const near = lines.slice(Math.max(0, at - 20), at + 40).join('\n')
  assert.match(near, /setTimeout\(/, '必须用 setTimeout 合并刷新')
  assert.match(near, /clearTimeout\(/, '必须用 clearTimeout 取消挂起的刷新')
})

// ---------------------------------------------------------------- F-15 拖拽落位
check('F-15 向下拖拽落位把目标下标减一（主进程先删再插，否则落位晚一位）', () => {
  const body = functionBody(source.playlists, 'onDrop')
  assert.match(
    body,
    /targetIndex\s*\?\s*targetIndex\s*-\s*1/,
    '向下拖拽必须把目标下标减一，否则落位晚一位'
  )
  assert.match(body, /movePlaylist\(/, '仍须调用 movePlaylist')
  assert.doesNotMatch(
    body,
    /movePlaylist\(\s*from\s*,\s*targetIndex\s*\)/,
    '不能把未修正的 targetIndex 直接传下去'
  )
})

// ------------------------------------------------- Fourier: 抽取源码真跑
console.log('  -- 抽出源码表达式真跑 --')

const poolExpr = /const pool = (Math\.floor\(Math\.random\(\) \* \(n - 1\)\))/.exec(stepBody)
const pickExpr = /i = (pool < index\.value \? pool \+ 1 : pool|pool < index\.value \? pool : pool \+ 1)/.exec(stepBody)

check('F-5 抽出的抽签表达式在全部 RNG 取值下都不会选中当前曲', () => {
  assert.ok(poolExpr, '必须能从 step() 里抽出 pool 表达式')
  assert.ok(pickExpr, '必须能从 step() 里抽出 pick 表达式')
  // 源码里的 Math.random() 换成注入的 random，否则这里测的就是真实随机，枚举无意义。
  const poolSource = poolExpr[1].replace(/Math\.random\(\)/g, 'random')
  const pick = new Function(
    'n',
    'cur',
    'random',
    [
      'const index = { value: cur }',
      'let i',
      'const pool = ' + poolSource,
      'i = ' + pickExpr[1],
      'return i'
    ].join('\n')
  )
  for (let n = 2; n <= 12; n += 1) {
    for (let cur = 0; cur < n; cur += 1) {
      const seen = new Set()
      for (let k = 0; k <= n - 1; k += 1) {
        // 覆盖 n-1 个等分区间内的每个桶，取边界与桶内点
        for (const frac of [k / (n - 1), (k + 0.5) / (n - 1)]) {
          const random = Math.min(frac, 0.999999)
          const got = pick(n, cur, random)
          assert.notStrictEqual(got, cur, 'n=' + n + ' cur=' + cur + ' 抽到了当前曲')
          assert.ok(got >= 0 && got < n, '抽签结果必须落在队列范围内: ' + got)
          seen.add(got)
        }
      }
      assert.strictEqual(seen.size, n - 1, '必须覆盖除当前曲以外的全部 ' + (n - 1) + ' 首')
    }
  }
})

check('F-6 抽出的 displayTime 表达式：未拖拽跟随播放进度，拖拽中锁定目标值', () => {
  const m = /const displayTime = computed\(\(\) => \((.+?)\)\)\n/.exec(barSrc)
  assert.ok(m, '必须能抽出 displayTime 表达式')
  const display = new Function(
    's',
    'return (' + m[1].replace(/\b(dragTime|currentTime)\b\.value/g, 's.$1') + ')'
  )
  assert.strictEqual(display({ dragTime: null, currentTime: 7000 }), 7000, '未拖拽必须跟随播放进度')
  assert.strictEqual(display({ dragTime: 42000, currentTime: 7000 }), 42000, '拖拽中必须显示手指位置')
})

check('F-9 抽出的 filterShape/desiredFilterShape 判定：同构走参数，异构走重建', () => {
  const shapeBody = methodBody(graph, 'filterShape')
  const desiredBody = methodBody(graph, 'desiredFilterShape')
  const shapeOf = new Function(
    'self',
    'return (' + /return (.+)/.exec(shapeBody)[1].replace(/this\./g, 'self.') + ')'
  )
  const desiredOf = new Function(
    'self',
    'return (' + /return (.+)/.exec(desiredBody)[1].replace(/this\./g, 'self.') + ')'
  )
  const commitBody = methodBody(graph, 'commitProfile')
  const condSource = /if \((this\.filters\.length && this\.desiredFilterShape\(\) === this\.filterShape\(\))\)/.exec(
    commitBody
  )
  assert.ok(condSource, '必须能抽出 commitProfile 的快路径条件')
  // 空链时条件返回 0 而不是 false，统一收敛成布尔。
  const shouldReuse = new Function(
    'self',
    'return Boolean(' + condSource[1].replace(/this\./g, 'self.') + ')'
  )
  // 被测对象自带两个形状函数——它们本身就是从源码抽出来的表达式，
  // 这样 commitProfile 的条件真能调到真实现，而不是被桩函数糊过去。
  const fixture = (filterTypes, profileTypes) => {
    const self = {
      filters: filterTypes.map((type) => ({ type })),
      profileFilters: profileTypes.map((type) => ({ type }))
    }
    self.filterShape = function () {
      return shapeOf(self)
    }
    self.desiredFilterShape = function () {
      return desiredOf(self)
    }
    return self
  }
  const sameTypes = fixture(['lowshelf', 'peaking', 'highshelf'], ['lowshelf', 'peaking', 'highshelf'])
  assert.strictEqual(shapeOf(sameTypes), 'lowshelf,peaking,highshelf')
  assert.strictEqual(desiredOf(sameTypes), 'lowshelf,peaking,highshelf')
  assert.strictEqual(shouldReuse(sameTypes), true, '切歌重放同一套 EQ 必须走参数快路径，不能拆链')

  assert.strictEqual(shouldReuse(fixture(['peaking'], ['peaking', 'peaking'])), false, '滤镜数量变化必须重建')
  assert.strictEqual(shouldReuse(fixture(['peaking'], ['lowshelf'])), false, '滤镜类型变化必须重建')
  assert.strictEqual(shouldReuse(fixture([], ['peaking'])), false, '空链必须重建')
})

console.log('All ' + checks + ' renderer lifecycle regression checks passed successfully.')
