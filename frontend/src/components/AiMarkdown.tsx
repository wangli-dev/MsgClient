// AI 助手回答里的 Markdown：一个轻量的写法，认标题、段落、列表、引用、代码块、表格和几种行内记号
// （代码、粗体、斜体、删除线、链接）。回答一般不长，不值得引一个库；按行扫一遍，行内再按记号切。
// 回答是从模型来的，按文字显示（React 自己转义），只有链接能点：只认 http 和 https 的网址，交给桌面端用浏览器打开。
import { memo, useMemo, useState, type ReactNode } from 'react'
import { svc } from '../api'
import { Icon } from './Icon'

/** 一段回答里的块。 */
type Block =
  | { t: 'h'; level: number; text: string }
  | { t: 'p'; text: string }
  | { t: 'code'; lang: string; text: string }
  | { t: 'quote'; text: string }
  | { t: 'hr' }
  | { t: 'table'; head: string[]; rows: string[][] }
  | { t: 'list'; ordered: boolean; items: Item[] }

interface Item {
  text: string
  items?: Item[]
}

/** 列表项的开头：缩进、记号（- * + 或者数字）、内容。 */
const ITEM = /^(\s*)(?:([-*+])|(\d+)[.)])\s+(.*)$/
/** 行内的记号：代码、粗体、链接、删除线、斜体、光秃秃的网址。 */
const INLINE = /(`[^`\n]+`|\*\*[^*\n]+\*\*|__[^_\n]+__|\[[^\]\n]+\]\([^)\s]+\)|~~[^~\n]+~~|\*[^*\n]+\*|https?:\/\/[^\s<>()\[\]"]+)/g
/** 表格第二行的样子：| --- | :--: |。 */
const TABLE_RULE = /^\s*\|?\s*:?-{1,}:?\s*(\|\s*:?-{1,}:?\s*)*\|?\s*$/

const cells = (line: string) => line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((s) => s.trim().replace(/^"+|"+$/g, ''))

/** 把一段列表的行按缩进挂成嵌套的项。ind 是这一层的缩进。 */
function buildList(rows: { ind: number; item: boolean; text: string }[], pos: { i: number }, ind: number): Item[] {
  const items: Item[] = []
  while (pos.i < rows.length) {
    const r = rows[pos.i]
    if (r.ind < ind) break
    if (r.item && r.ind === ind) {
      items.push({ text: r.text })
      pos.i++
    } else if (r.item) {
      // 缩进更深的一项挂在上一项下面；上面没有项可挂就当同级的
      const parent = items[items.length - 1]
      if (parent) parent.items = buildList(rows, pos, r.ind)
      else {
        items.push({ text: r.text })
        pos.i++
      }
    } else {
      // 缩进的续行接在上一项的后面
      const parent = items[items.length - 1]
      if (parent) parent.text += '\n' + r.text
      pos.i++
    }
  }
  return items
}

/** 读一段列表：从 lines[i] 的第一项起，到不再像这一段为止。返回这一段和最后一行的下标。 */
function readList(lines: string[], i: number): [Block, number] {
  const first = ITEM.exec(lines[i])
  if (!first) return [{ t: 'p', text: lines[i] }, i]
  const base = first[1].length
  const ordered = first[3] !== undefined
  const rows: { ind: number; item: boolean; text: string }[] = []
  for (; i < lines.length; i++) {
    const line = lines[i]
    if (line.trim() === '') {
      // 空行后面还是这一段的列表项才接着读，不然列表到这里就完了
      const next = lines[i + 1]
      if (next !== undefined && (ITEM.exec(next)?.[1].length ?? -1) >= base) continue
      break
    }
    const m = ITEM.exec(line)
    if (m) rows.push({ ind: m[1].length, item: true, text: m[4] })
    else if (/^\s+\S/.test(line)) rows.push({ ind: line.length - line.trimStart().length, item: false, text: line.trim() })
    else break
  }
  const pos = { i: 0 }
  const items = buildList(rows, pos, base)
  return [{ t: 'list', ordered, items }, i - 1]
}

/** parse 把一段回答拆成块。 */
function parse(src: string): Block[] {
  const lines = src.replace(/\r\n?/g, '\n').split('\n')
  const out: Block[] = []
  let para: string[] = []
  const flush = () => {
    if (para.length > 0) {
      out.push({ t: 'p', text: para.join('\n') })
      para = []
    }
  }
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const fence = /^ {0,3}(`{3,}|~{3,})\s*([\w+#.-]*)/.exec(line)
    if (fence) {
      // 代码块：到同样记号的一行为止；回答还在往外流的时候围栏还没合上，到底就算完
      flush()
      const body: string[] = []
      const mark = fence[1][0]
      i++
      for (; i < lines.length; i++) {
        if (new RegExp(`^ {0,3}\\${mark}{3,}\\s*$`).test(lines[i])) break
        body.push(lines[i])
      }
      out.push({ t: 'code', lang: fence[2], text: body.join('\n') })
      continue
    }
    const h = /^ {0,3}(#{1,6})\s+(.*)$/.exec(line)
    if (h) {
      flush()
      out.push({ t: 'h', level: h[1].length, text: h[2].replace(/\s+#+\s*$/, '') })
      continue
    }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
      flush()
      out.push({ t: 'hr' })
      continue
    }
    if (/^ {0,3}>/.test(line)) {
      flush()
      const quote: string[] = []
      for (; i < lines.length && /^ {0,3}>/.test(lines[i]); i++) quote.push(lines[i].replace(/^ {0,3}> ?/, ''))
      i--
      out.push({ t: 'quote', text: quote.join('\n') })
      continue
    }
    if (line.includes('|') && i + 1 < lines.length && lines[i + 1].includes('|') && TABLE_RULE.test(lines[i + 1])) {
      flush()
      const head = cells(line)
      const rows: string[][] = []
      i += 2
      for (; i < lines.length && lines[i].includes('|') && lines[i].trim() !== ''; i++) rows.push(cells(lines[i]))
      i--
      out.push({ t: 'table', head, rows })
      continue
    }
    if (ITEM.test(line)) {
      flush()
      const [list, last] = readList(lines, i)
      out.push(list)
      i = last
      continue
    }
    if (line.trim() === '') {
      flush()
      continue
    }
    para.push(line.trim())
  }
  flush()
  return out
}

/** inline 把一段文字里的记号画出来。 */
function inline(text: string): ReactNode[] {
  const out: ReactNode[] = []
  let last = 0
  let key = 0
  for (const m of text.matchAll(INLINE)) {
    const at = m.index ?? 0
    if (at > last) out.push(text.slice(last, at))
    const tok = m[0]
    const k = key++
    if (tok.startsWith('`')) out.push(<code className="ai-code-inline">{tok.slice(1, -1)}</code>)
    else if (tok.startsWith('**') || tok.startsWith('__')) out.push(<strong key={k}>{tok.slice(2, -2)}</strong>)
    else if (tok.startsWith('~~')) out.push(<del key={k}>{tok.slice(2, -2)}</del>)
    else if (tok.startsWith('[')) {
      const cut = tok.indexOf('](')
      out.push(
        <a
          key={k}
          href={tok.slice(cut + 2, -1)}
          title={tok.slice(cut + 2, -1)}
          onClick={(e) => {
            e.preventDefault()
            void svc.OpenLink(tok.slice(cut + 2, -1)).catch(() => undefined)
          }}
        >
          {tok.slice(1, cut)}
        </a>,
      )
    } else if (tok.startsWith('http')) {
      out.push(
        <a key={k} href={tok} title={tok} onClick={(e) => {
          e.preventDefault()
          void svc.OpenLink(tok).catch(() => undefined)
        }}>
          {tok}
        </a>,
      )
    } else out.push(<em key={k}>{tok.slice(1, -1)}</em>)
    last = at + tok.length
  }
  if (last < text.length) out.push(text.slice(last))
  return out
}

/** ItemList 画一层列表。 */
function ItemList({ items, ordered }: { items: Item[]; ordered: boolean }) {
  const Tag = ordered ? 'ol' : 'ul'
  return (
    <Tag className="ai-list">
      {items.map((it, i) => {
        const [first, ...rest] = it.text.split('\n')
        return (
          <li key={i}>
            {inline(first)}
            {rest.length > 0 && (
              <div className="ai-list-rest">
                {rest.map((l, j) => (
                  <p key={j}>{inline(l)}</p>
                ))}
              </div>
            )}
            {it.items && it.items.length > 0 && <ItemList items={it.items} ordered={false} />}
          </li>
        )
      })}
    </Tag>
  )
}

/** CodeBlock 是一段代码，右上角可以复制。 */
function CodeBlock({ lang, text }: { lang: string; text: string }) {
  const [done, setDone] = useState(false)
  return (
    <div className="ai-codeblock">
      <div className="ai-code-head">
        <span>{lang || '代码'}</span>
        <button
          type="button"
          className="copy-btn"
          title={done ? '已复制' : '复制代码'}
          onClick={() => {
            void svc.ClipboardSetText(text)
            setDone(true)
            window.setTimeout(() => setDone(false), 900)
          }}
        >
          <Icon name={done ? 'check' : 'copy'} size={13} />
        </button>
      </div>
      <pre>
        <code>{text}</code>
      </pre>
    </div>
  )
}

/** AiMarkdown 把一段回答按 Markdown 画出来。text 没变就不重画：回答往外流的时候只有正在变的那一块重画。 */
export const AiMarkdown = memo(function AiMarkdown({ text }: { text: string }) {
  const blocks = useMemo(() => parse(text), [text])
  return (
    <div className="ai-md">
      {blocks.map((b, i) => {
        switch (b.t) {
          case 'h': {
            const Tag = ('h' + Math.min(6, b.level + 2)) as 'h3' | 'h4' | 'h5' | 'h6'
            return <Tag key={i}>{inline(b.text)}</Tag>
          }
          case 'p':
            return <p key={i}>{inline(b.text)}</p>
          case 'code':
            return <CodeBlock key={i} lang={b.lang} text={b.text} />
          case 'quote':
            return (
              <blockquote key={i}>
                {inline(b.text)}
              </blockquote>
            )
          case 'hr':
            return <hr key={i} />
          case 'table':
            return (
              <div key={i} className="ai-table-wrap">
                <table className="ai-table">
                  <thead>
                    <tr>
                      {b.head.map((c, j) => (
                        <th key={j}>{inline(c)}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {b.rows.map((r, j) => (
                      <tr key={j}>
                        {b.head.map((_, c) => (
                          <td key={c}>{inline(r[c] ?? '')}</td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )
          default:
            return <ItemList key={i} items={b.items} ordered={b.ordered} />
        }
      })}
    </div>
  )
})
