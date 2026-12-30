// Markdown as elements: headings, paragraphs, lists, tables, quotes, code, bold, italics and links. Everything goes in as
// text, never as HTML, as agents wrote it. What it doesn't know stays as typed.

/** `link(label, href)` makes a link that isn't a web address; without it, its words stay as text. */
export function renderMarkdown(h, text, { link = label => label } = {}) {
  const inline = value =>
    value.split(/(`[^`]+`|\*\*[^*]+\*\*|(?<![\w*])\*[^*\s][^*]*\*(?![\w*])|\[[^\]]*\]\([^)\s]+\)|https?:\/\/[^\s<>)\]]*[^\s<>)\].,;:!?'"])/).filter(Boolean).map(part => {
      if (/^`[^`]+`$/.test(part)) return h('code', {}, part.slice(1, -1))
      if (/^\*\*[^*]+\*\*$/.test(part)) return h('strong', {}, inline(part.slice(2, -2)))
      if (/^\*[^*]+\*$/.test(part)) return h('em', {}, part.slice(1, -1))
      const web = (label, href) => h('a', { href, target: '_blank', rel: 'noreferrer noopener' }, label)
      if (/^https?:\/\//.test(part)) return web(part, part)
      const match = /^\[([^\]]*)\]\(([^)\s]+)\)$/.exec(part)
      if (!match) return part
      return /^https?:\/\//i.test(match[2]) ? web(match[1], match[2]) : link(match[1], match[2])
    })

  const root = []
  let para = []
  let lists = [] // the open lists, outermost first: { indent, node }
  const endPara = () => {
    if (para.length) root.push(h('p', {}, inline(para.join(' '))))
    para = []
  }
  const flush = () => {
    endPara()
    lists = []
  }
  const lines = text.replace(/\r\n/g, '\n').split('\n')
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const fence = /^(\s*)(`{3,}|~{3,})/.exec(line)
    if (fence) {
      const code = []
      for (i += 1; i < lines.length && !lines[i].trimStart().startsWith(fence[2]); i++) code.push(lines[i].startsWith(fence[1]) ? lines[i].slice(fence[1].length) : lines[i])
      const block = h('pre', {}, h('code', {}, code.join('\n')))
      if (fence[1] && lists.length) lists.at(-1).node.lastChild.append(block)
      else {
        flush()
        root.push(block)
      }
      continue
    }
    if (!line.trim()) {
      endPara()
      // A list goes on after an empty line when more of it follows.
      if (lists.length && !/^\s*(?:[-*+]|\d+[.)])\s|^\s{2,}\S/.test(lines[i + 1] ?? '')) lists = []
      continue
    }
    const heading = /^(#{1,6})\s+(.*?)\s*#*$/.exec(line)
    if (heading) {
      flush()
      root.push(h(heading[1].length <= 2 ? 'h4' : 'h5', {}, inline(heading[2])))
      continue
    }
    if (/^\s*([-*_])(?:\s*\1){2,}\s*$/.test(line)) {
      flush()
      root.push(h('hr', {}))
      continue
    }
    const cells = row => row.trim().replace(/^\||\|$/g, '').split(/(?<!\\)\|/).map(cell => cell.trim().replaceAll('\\|', '|'))
    if (line.includes('|') && /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/.test(lines[i + 1] ?? '') && lines[i + 1].includes('|')) {
      flush()
      const head = cells(line)
      const rows = []
      for (i += 2; i < lines.length && lines[i].includes('|') && lines[i].trim(); i++) rows.push(cells(lines[i]))
      i -= 1
      root.push(h('div', { class: 'md__table' }, h('table', {}, h('thead', {}, h('tr', {}, head.map(cell => h('th', {}, inline(cell))))), h('tbody', {}, rows.map(row => h('tr', {}, head.map((_, n) => h('td', {}, inline(row[n] ?? '')))))))))
      continue
    }
    const quote = /^\s*>\s?(.*)$/.exec(line)
    if (quote) {
      flush()
      const quoted = [quote[1]]
      while (/^\s*>/.test(lines[i + 1] ?? '')) quoted.push(lines[(i += 1)].replace(/^\s*>\s?/, ''))
      root.push(h('blockquote', {}, renderMarkdown(h, quoted.join('\n'), { link })))
      continue
    }
    const item = /^(\s*)([-*+]|(\d+)[.)])\s+(.*)$/.exec(line)
    if (item) {
      endPara()
      const indent = item[1].length
      while (lists.length && lists.at(-1).indent > indent) lists.pop()
      if (!lists.length || lists.at(-1).indent < indent) {
        const node = h(item[3] ? 'ol' : 'ul', item[3] ? { start: item[3] } : {})
        if (lists.length) lists.at(-1).node.lastChild.append(node)
        else root.push(node)
        lists.push({ indent, node })
      }
      lists.at(-1).node.append(h('li', {}, inline(item[4])))
      continue
    }
    if (lists.length && !para.length) lists.at(-1).node.lastChild.append(' ', ...inline(line.trim()))
    else para.push(line.trim())
  }
  flush()
  return root
}
