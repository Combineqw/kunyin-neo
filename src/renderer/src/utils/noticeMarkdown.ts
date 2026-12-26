/**
 * 公告内容的极简 Markdown → 安全 HTML（先整体转义，再还原白名单标记）。
 * 仅支持：标题（#~####）、无序/有序列表、段落换行、**粗体**、`行内代码`、[文字](http/https 链接)。
 * 其余一律按纯文本显示，不产生任何可执行标记。
 */
function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function unescapeBasic(text: string): string {
  return text
    .replace(/&amp;/g, '&')
    .replace(/&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
}

function inline(text: string): string {
  let out = text.replace(/`([^`\n]+)`/g, '<code>$1</code>')
  out = out.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
  out = out.replace(/\[([^\]\n]+)\]\(([^)\s]+)\)/g, (_match: string, label: string, rawUrl: string) => {
    const decoded = unescapeBasic(rawUrl).trim()
    if (!/^https?:\/\//i.test(decoded)) return label
    return `<a href="${rawUrl}" data-ext="1" rel="noreferrer">${label}</a>`
  })
  return out
}

export function renderNoticeMarkdown(source: string): string {
  const lines = escapeHtml(source.replace(/\r\n?/g, '\n')).split('\n')
  const out: string[] = []
  let list: 'ul' | 'ol' | null = null
  let paragraph: string[] = []
  const flushParagraph = (): void => {
    if (paragraph.length) {
      out.push(`<p>${paragraph.map(inline).join('<br>')}</p>`)
      paragraph = []
    }
  }
  const closeList = (): void => {
    if (list) {
      out.push(`</${list}>`)
      list = null
    }
  }
  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (!line) {
      flushParagraph()
      closeList()
      continue
    }
    const heading = /^(#{1,4})\s+(.+)$/.exec(line)
    if (heading) {
      flushParagraph()
      closeList()
      out.push(`<h4>${inline(heading[2])}</h4>`)
      continue
    }
    const bullet = /^[-*•]\s+(.+)$/.exec(line)
    if (bullet) {
      flushParagraph()
      if (list !== 'ul') {
        closeList()
        out.push('<ul>')
        list = 'ul'
      }
      out.push(`<li>${inline(bullet[1])}</li>`)
      continue
    }
    const ordered = /^\d+[.、)]\s+(.+)$/.exec(line)
    if (ordered) {
      flushParagraph()
      if (list !== 'ol') {
        closeList()
        out.push('<ol>')
        list = 'ol'
      }
      out.push(`<li>${inline(ordered[1])}</li>`)
      continue
    }
    if (list) closeList()
    paragraph.push(line)
  }
  flushParagraph()
  closeList()
  return out.join('')
}
