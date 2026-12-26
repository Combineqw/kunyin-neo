/**
 * 应用运行状态（/app/getAppStatus → 公告 / 停用 / 节日免费模式）解析与公告弹窗渲染守卫测试。
 *
 * 覆盖：
 *  - src/main/modules/app-status/parse.ts：响应解析（trim、banned、notice 身份哈希、free_mode）、
 *    自动弹窗判定、安全链接校验；
 *  - src/renderer/src/utils/noticeMarkdown.ts：先整体转义再还原白名单标记，危险链接不生成 <a>。
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { registerHooks } from 'node:module'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const hook = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('.') && !/\.[cm]?[jt]s$/.test(specifier)) {
      try {
        return nextResolve(specifier + '.ts', context)
      } catch {
        /* fall through */
      }
    }
    return nextResolve(specifier, context)
  }
})
let parseMod
let mdMod
try {
  parseMod = await import(pathToFileURL(path.join(root, 'src/main/modules/app-status/parse.ts')).href)
  mdMod = await import(pathToFileURL(path.join(root, 'src/renderer/src/utils/noticeMarkdown.ts')).href)
} finally {
  hook.deregister()
}
const { EMPTY_APP_STATUS, computeNoticeId, parseAppStatusResponse, shouldAutoShowAppStatus, isSafeNoticeUrl } = parseMod
const { renderNoticeMarkdown } = mdMod

let passed = 0
let failed = 0
function check(name, fn) {
  try {
    fn()
    passed++
    console.log('  ok   ' + name)
  } catch (error) {
    failed++
    console.log('  FAIL ' + name + ' -> ' + (error instanceof Error ? error.message : String(error)))
  }
}

const sha = (parts) => createHash('sha256').update(JSON.stringify(parts), 'utf-8').digest('hex')

check('解析 /app/getAppStatus 成功响应：公告 trim、noticeId 为 (content,uri,buttonText) SHA-256、free_mode 生效', () => {
  const raw = {
    code: '200',
    data: {
      banned: false,
      notice: { content: '  节日活动 **开启**  ', uri: ' https://example.com/act ', button_text: ' 查看详情 ' },
      free_mode: { active: true, title: ' 新春限时免费 ', description: ' 全站无损 ', start_at: '2026-02-16T00:00:00Z', end_at: '2026-02-23T00:00:00Z' }
    }
  }
  const parsed = parseAppStatusResponse(raw, 12345)
  assert.equal(parsed.banned, false)
  assert.equal(parsed.banMessage, '')
  assert.deepEqual(parsed.notice, { content: '节日活动 **开启**', uri: 'https://example.com/act', buttonText: '查看详情' })
  assert.equal(parsed.noticeId, sha(['节日活动 **开启**', 'https://example.com/act', '查看详情']))
  assert.equal(parsed.noticeId, computeNoticeId(parsed.notice))
  assert.equal(parsed.noticeId.length, 64)
  assert.deepEqual(parsed.freeMode, { active: true, title: '新春限时免费', description: '全站无损', startAt: '2026-02-16T00:00:00Z', endAt: '2026-02-23T00:00:00Z' })
  assert.equal(parsed.fetchedAt, 12345)
  // 数字型 code 200 同样接受
  assert.ok(parseAppStatusResponse({ code: 200, data: {} }, 1))
})

check('解析失败/缺省：非 200、非对象、data 缺失返回 null；空公告内容得 null notice；free_mode 未激活回落空值', () => {
  assert.equal(parseAppStatusResponse(null), null)
  assert.equal(parseAppStatusResponse([]), null)
  assert.equal(parseAppStatusResponse({ code: '500', data: {} }), null)
  assert.equal(parseAppStatusResponse({ code: '200' }), null)
  assert.equal(parseAppStatusResponse({ code: '200', data: [] }), null)
  const ok = parseAppStatusResponse({ code: '200', data: { notice: { content: '   ' }, free_mode: { active: false, title: 'x' } } })
  assert.equal(ok.notice, null)
  assert.equal(ok.noticeId, '')
  assert.deepEqual(ok.freeMode, { active: false, title: '', description: '', startAt: '', endAt: '' })
  const banned = parseAppStatusResponse({ code: '200', data: { banned: true, ban_message: ' 因不可抗力，应用当前已停用。 ', notice: { content: '公告' } } })
  assert.equal(banned.banned, true)
  assert.equal(banned.banMessage, '因不可抗力，应用当前已停用。')
  assert.equal(banned.notice.content, '公告')
  assert.equal(banned.notice.uri, '')
  assert.equal(banned.notice.buttonText, '')
  // 非布尔 active 不视为生效；非法字段按空串
  const weird = parseAppStatusResponse({ code: '200', data: { banned: 'yes', free_mode: { active: 'true', title: 123 } } })
  assert.equal(weird.banned, false)
  assert.equal(weird.freeMode.active, false)
  assert.equal(EMPTY_APP_STATUS.notice, null)
})

check('自动弹窗判定：停用必弹；公告未读或公告已换才弹；已读同一公告不弹', () => {
  const status = parseAppStatusResponse({ code: '200', data: { notice: { content: '公告 A', uri: '', button_text: '' } } })
  assert.equal(shouldAutoShowAppStatus(status, ''), true)
  assert.equal(shouldAutoShowAppStatus(status, status.noticeId), false)
  assert.equal(shouldAutoShowAppStatus(status, 'older-hash'), true)
  const banned = parseAppStatusResponse({ code: '200', data: { banned: true } })
  assert.equal(shouldAutoShowAppStatus(banned, 'whatever'), true)
  assert.equal(shouldAutoShowAppStatus(EMPTY_APP_STATUS, ''), false)
})

check('公告链接白名单：仅 http/https 且不得内嵌凭据', () => {
  assert.equal(isSafeNoticeUrl('https://example.com/path?q=1'), true)
  assert.equal(isSafeNoticeUrl(' http://example.com '), true)
  assert.equal(isSafeNoticeUrl('javascript:alert(1)'), false)
  assert.equal(isSafeNoticeUrl('file:///C:/Windows/win.ini'), false)
  assert.equal(isSafeNoticeUrl('https://user:pass@example.com/'), false)
  assert.equal(isSafeNoticeUrl('not a url'), false)
  assert.equal(isSafeNoticeUrl(''), false)
})

check('公告 Markdown：先转义 HTML，再还原标题/列表/粗体/行内代码/安全外链', () => {
  const html = renderNoticeMarkdown(
    '### 新春活动\n<script>alert(1)</script>\n- 第一项 **加粗**\n- 第二项 `code<x>`\n1. 步骤 [官网](https://example.com/a?x=1&y=2)\n\n段落 & "引号"'
  )
  assert.ok(!html.includes('<script>'), '不得产出未转义脚本标签')
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'))
  assert.ok(html.includes('<h4>新春活动</h4>'))
  assert.ok(html.includes('<ul><li>第一项 <strong>加粗</strong></li><li>第二项 <code>code&lt;x&gt;</code></li></ul>'))
  assert.ok(html.includes('<ol><li>步骤 <a href="https://example.com/a?x=1&amp;y=2" data-ext="1" rel="noreferrer">官网</a></li></ol>'))
  assert.ok(html.includes('<p>段落 &amp; &quot;引号&quot;</p>'))
})

check('公告 Markdown：javascript:/相对链接不生成 <a>，属性中的引号被转义', () => {
  const js = renderNoticeMarkdown('[点我](javascript:alert(1))')
  assert.ok(!js.includes('<a'), 'javascript: 链接不得生成 <a>')
  assert.ok(js.includes('点我'))
  const rel = renderNoticeMarkdown('[本地](/etc/passwd)')
  assert.ok(!rel.includes('<a'), '相对链接不得生成 <a>')
  assert.ok(rel.includes('本地'))
  const tricky = renderNoticeMarkdown('[x](https://e.com/"onmouseover=alert(1))')
  assert.ok(!tricky.includes('" onmouseover') && !tricky.includes('"onmouseover'), '不允许从链接里逃逸出属性')
  assert.ok(tricky.includes('href="https://e.com/&quot;onmouseover=alert(1"'))
  const multi = renderNoticeMarkdown('第一行\n第二行\n\n新段落')
  assert.equal(multi, '<p>第一行<br>第二行</p><p>新段落</p>')
  assert.equal(renderNoticeMarkdown(''), '')
})

console.log(`应用公告/停用/免费模式：${passed} 通过，${failed} 失败`)
if (failed > 0) process.exit(1)
