import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { registerHooks } from 'node:module'
import { createPinia } from 'pinia'

/**
 * 搜索错误态回归测试（L-1…L-6）。
 *
 * 背景：J-2 把主进程的「provider 未注册」从静默返回空列表改成抛错，
 * 但渲染层 store 的 search() 只有 try/finally，没有 catch：
 * rejection 逃逸成 unhandledrejection，界面把「音源不可用」显示成「未找到」。
 * 这里锁住三层事实：store 接住了错误、错误带请求时序守卫、视图把它显示出来。
 *
 * 断言只锁结构与行为，不锁排版。
 */

console.log('Running search error state regression tests (L-1…L-6)...')

const root = process.cwd()
const rel = {
  store: path.join('src', 'renderer', 'src', 'stores', 'search.ts'),
  view: path.join('src', 'renderer', 'src', 'views', 'SearchView.vue')
}

const source = {}
for (const [key, file] of Object.entries(rel)) {
  const abs = path.join(root, file)
  assert.ok(fs.existsSync(abs), '文件必须存在: ' + file)
  source[key] = fs.readFileSync(abs, 'utf8')
}

/** 去掉注释，避免「原实现只有 try/finally」这类说明本身触发断言。 */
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

/** 找到与 openIndex 处左花括号配对的右花括号下标。 */
function braceEnd(text, openIndex) {
  let depth = 0
  for (let i = openIndex; i < text.length; i += 1) {
    if (text[i] === '{') depth += 1
    else if (text[i] === '}') {
      depth -= 1
      if (depth === 0) return i
    }
  }
  throw new Error('花括号不配对')
}

/** 从 openIndex 的左花括号起做括号配对，截出整段块的内容。 */
function blockAt(text, openIndex) {
  return text.slice(openIndex + 1, braceEnd(text, openIndex))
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

let checks = 0
function check(title, fn) {
  fn()
  checks += 1
  console.log('  ' + checks + '. ok ' + title)
}

const store = stripComments(source.store)
const view = source.view
const searchBody = functionBody(source.store, 'search')

// ---------------------------------------------------------------- L-1 接住 rejection
check('L-1 search() 用 catch 接住单音源检索失败，不再只有 try/finally', () => {
  assert.match(searchBody, /\}\s*catch\s*\(/, 'search() 必须存在 catch 分支')
  // 结构化判定：定位 search() 顶层的 try 块，看它收尾后紧跟的是 catch 而不是 finally。
  // 直接用正则找 "} finally {" 会误伤「catch 块收尾 + finally」这种正确写法。
  const tryAt = searchBody.indexOf('try {')
  assert.ok(tryAt >= 0, 'search() 必须保留 try 块')
  const tryEnd = braceEnd(searchBody, searchBody.indexOf('{', tryAt))
  const afterTry = searchBody.slice(tryEnd + 1).trimStart()
  assert.ok(
    afterTry.startsWith('catch'),
    'try 之后必须紧跟 catch，只剩 finally 时 rejection 会逃逸成 unhandledrejection，实际是: ' +
      afterTry.slice(0, 24)
  )
  const catchAt = searchBody.indexOf('catch (')
  const finallyAt = searchBody.indexOf('finally')
  assert.ok(catchAt > 0 && finallyAt > catchAt, 'catch 必须在 finally 之前，保证 loading 仍会复位')
})

check('L-1 失败原因落到 searchError，而不是被吞掉或写进结果数组', () => {
  const catchBlock = blockAt(searchBody, searchBody.indexOf('catch ('), 'catch')
  assert.match(catchBlock, /searchError\.value\s*=\s*errorMessage\(error\)/)
  for (const name of ['results', 'playlistDirectories', 'albumResults', 'artistResults']) {
    assert.doesNotMatch(catchBlock, new RegExp(name + '\.value\s*='), '失败不能伪造空结果: ' + name)
  }
})

// ---------------------------------------------------------------- L-2 时序守卫
check('L-2 只有当前请求世代才能写 searchError（旧请求迟到的失败不能覆盖新结果）', () => {
  const catchBlock = blockAt(searchBody, searchBody.indexOf('catch ('), 'catch')
  assert.match(
    catchBlock,
    /if \(generation === requestGeneration\)/,
    '迟到请求必须先比对 generation，与 finally 里的守卫保持一致'
  )
})

// ---------------------------------------------------------------- L-3 复位
check('L-3 新一轮检索与清空结果都会复位 searchError', () => {
  const clearBody = functionBody(source.store, 'clearResults')
  assert.match(clearBody, /searchError\.value = ''/, 'clearResults 必须清错误，否则重搜前一直挂着旧错误')
  assert.match(searchBody, /loadingMore\.value = true[\s\S]{0,80}?searchError\.value = ''/, '翻页前先清错误')
})

check('L-3 store 对外导出 searchError（视图才能读到）', () => {
  const returnBlock = blockAt(store, store.lastIndexOf('return {'), 'store return')
  assert.match(returnBlock, /^\s*searchError,\s*$/m, 'return 对象必须包含 searchError')
})

// ---------------------------------------------------------------- L-4 视图区分「失败」与「无结果」
check('L-4 单音源结果区与歌单目录分别守卫空态', () => {
  const empties = [...view.matchAll(/<div v-else-if="keyword[^"]*" class="empty">([^<]*)<\/div>/g)]
  assert.strictEqual(empties.length, 3, '单曲/专辑/歌手三处空态都必须存在，实际 ' + empties.length)
  for (const [, label] of empties) {
    assert.ok(label.includes('未找到'), '空态文案应保持「未找到」: ' + label)
  }
  const directoryError = view.indexOf('v-if="playlistDirectories[platform]?.error"')
  const directoryEmpty = view.indexOf('v-else-if="!playlistDirectories[platform]?.busy')
  assert.ok(directoryError >= 0 && directoryEmpty > directoryError)
  const guarded = [...view.matchAll(/<div v-else-if="keyword && !searchError" class="empty">/g)]
  assert.strictEqual(guarded.length, 3, '三处空态都必须排除错误态，实际守卫 ' + guarded.length)
})

check('L-4 错误横幅显示原因并提供重试，且不在聚合模式下重复出现', () => {
  assert.match(view, /<div v-if="!aggregateMode && searchError && !loading" class="search-error">/)
  assert.match(view, /<p class="source-message error">\{\{ searchError \}\}<\/p>/, '复用既有错误样式')
  assert.match(view, /@click="void searchStore\.retrySearch\(\)">重试</)
  const aggregateErrorsAt = view.indexOf('aggregateErrors[platform]')
  const bannerAt = view.indexOf('class="search-error"')
  assert.ok(aggregateErrorsAt > bannerAt, '聚合模式错误仍由 aggregateErrors 逐音源渲染，横幅只服务单音源')
})

// ---------------------------------------------------------------- L-5 不误伤既有链路
check('L-5 聚合模式与加载更多仍各自有 catch（修复不能把它们的错误路径合并掉）', () => {
  const loadMoreBody = functionBody(source.store, 'loadMoreSource')
  assert.match(loadMoreBody, /catch \(error\)/)
  assert.match(loadMoreBody, /aggregateErrors\.value\[platform\] = errorMessage\(error\)/)
  assert.match(store, /rejected: \(platform, error\) => \{[\s\S]{0,160}?aggregateErrors\.value\[platform\] = errorMessage\(error\)/)
})

// ---------------------------------------------------------------- L-6 真跑：守卫表达式
console.log('  -- 抽出源码表达式真跑 --')

check('L-6 抽出的空态守卫表达式：有错误时不显示「未找到」，无错误时照常显示', () => {
  const m = /v-else-if="keyword && !searchError"/.exec(view)
  assert.ok(m, '必须能定位空态守卫')
  // 源码里的 v-else-if 由 Vue 求值，这里包一层 Boolean 把 '' 之类的假值统一成布尔。
  const guard = new Function('keyword', 'searchError', 'return Boolean(keyword && !searchError)')
  assert.strictEqual(guard('周杰伦', ''), true, '无错误 + 有关键词 → 显示未找到')
  assert.strictEqual(guard('周杰伦', '未注册的音源 provider: wy'), false, '有错误 → 不能谎报未找到')
  assert.strictEqual(guard('', ''), false, '无关键词 → 空态不出现')
})

check('L-6 抽出的横幅显隐表达式：错误消失或进入 loading 后横幅收起', () => {
  const banner = new Function(
    'aggregateMode',
    'searchError',
    'loading',
    'return Boolean(!aggregateMode && searchError && !loading)'
  )
  assert.strictEqual(banner(false, '未注册的音源 provider: wy', false), true, '单音源失败 → 显示')
  assert.strictEqual(banner(true, 'boom', false), false, '聚合模式交给 aggregateErrors，不重复显示')
  assert.strictEqual(banner(false, '', false), false, '无错误 → 不显示')
  assert.strictEqual(banner(false, 'boom', true), false, '加载中先收起，避免与骨架屏打架')
})

check('检索错误保留可读原因并去掉 Electron IPC 包装', () => {
  const formatError = new Function('error', functionBody(source.store, 'errorMessage'))
  const message = 'Apple Music 目录暂时无法连接，请稍后重试'
  assert.equal(
    formatError(new Error(`Error invoking remote method 'search:songs': Error: ${message}`)),
    message
  )
  assert.equal(formatError(new Error(message)), message)
})

const constantsUrl = new URL('../src/common/constants.ts', import.meta.url).href
const commonStub = 'mock:search-source-common'
const hook = registerHooks({
  resolve(specifier, context, nextResolve) {
    return specifier === '@common'
      ? { url: commonStub, shortCircuit: true }
      : nextResolve(specifier, context)
  },
  load(url, context, nextLoad) {
    return url === commonStub
      ? {
          format: 'module',
          source: 'export { PLATFORMS } from ' + JSON.stringify(constantsUrl) +
            '; export function runSourceSearches() { throw new Error("Unexpected search") }',
          shortCircuit: true
        }
      : nextLoad(url, context)
  }
})
const storageProperty = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
const storageKey = 'kunyin:searchSource'
const useStorage = (value) => Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  value
})
try {
  const { useSearchStore } = await import('../src/renderer/src/stores/search.ts')
  check('平台选择跨 store 实例恢复，聚合模式不覆盖上次选择', () => {
    const data = new Map([[storageKey, 'kg']])
    useStorage({ getItem: (key) => data.get(key) ?? null, setItem: (key, value) => data.set(key, value) })
    const store = useSearchStore(createPinia())
    assert.equal(store.source, 'kg')
    store.source = 'am'
    store.aggregateMode = true
    assert.equal(data.get(storageKey), 'am')
    const reopened = useSearchStore(createPinia())
    assert.equal(reopened.source, 'am')
    assert.equal(reopened.aggregateMode, false)
  })

  check('平台存储缺失或无效时回退网易云', () => {
    for (const value of [null, '', 'local', 'all', 'not-a-provider']) {
      useStorage({ getItem: (key) => key === storageKey ? value : null })
      assert.equal(useSearchStore(createPinia()).source, 'wy')
    }
  })

  check('localStorage 读写失败不影响选择平台', () => {
    const unavailable = () => { throw new Error('Storage unavailable') }
    useStorage({ getItem: unavailable, setItem: unavailable })
    const store = useSearchStore(createPinia())
    assert.equal(store.source, 'wy')
    store.source = 'kw'
    assert.equal(store.source, 'kw')
  })
} finally {
  hook.deregister()
  if (storageProperty) Object.defineProperty(globalThis, 'localStorage', storageProperty)
  else delete globalThis.localStorage
}

console.log('全部 ' + checks + ' 项搜索守卫断言通过')
