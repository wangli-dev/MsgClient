// 带行号和 JSON 着色的文本编辑框，发送内容用的。外观和输入框一样：左边一栏行号，内容看着是 JSON 时键、字符串、数字、括号各有颜色。
// 做法是一个可以滚动的容器，里面放着行号和一个不折行的文本框；文本框自己的文字是透明的，下面垫着一层用同样的字体排好的着色文字。
// 光标、选中、输入都还是文本框自己的，着色的那一层只管显示。
import { useMemo, type KeyboardEvent } from 'react'

interface Props {
  value: string
  onChange: (value: string) => void
  /** 内容看着是 JSON 时着色 */
  json: boolean
  placeholder?: string
  title?: string
  className?: string
  onKeyDown?: (e: KeyboardEvent<HTMLTextAreaElement>) => void
}

/** 上下的留白，三处相同 */
const PAD_Y = 6
/** 内容超过这个长度就不着色了，免得每敲一个字都要重排几万个片段 */
const MAX_HIGHLIGHT = 100_000

type Token = { cls: string; text: string }

/** 一段文字占多少个字符宽：汉字这类全角的字符按两个算，制表符按四个算，其余一个 */
function textWidth(text: string): number {
  let n = 0
  for (const ch of text) n += ch === '\t' ? 4 : ch.codePointAt(0)! > 0x2e7f ? 2 : 1
  return n
}

/** 把一段（不一定写完的）JSON 切成带类型的片段：键、字符串、数字、true/false/null、括号、冒号逗号，其余原样。
 * 写错了也不报错，认不出的地方当作普通文字。 */
function highlightJson(text: string): Token[] {
  const raw = text.match(/"(?:[^"\\\n]|\\.)*"?|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null|[{}[\]]|[:,]|[ \t\r\n]+|./g) ?? []
  const out: Token[] = []
  for (let i = 0; i < raw.length; i++) {
    const part = raw[i]
    let cls = ''
    const c = part[0]
    if (c === '"') {
      // 引号后面（隔着空白）是冒号的，这是一个键
      let j = i + 1
      while (j < raw.length && /^[ \t\r\n]+$/.test(raw[j])) j++
      cls = j < raw.length && raw[j] === ':' ? 'key' : 'str'
    } else if (c === '{' || c === '}' || c === '[' || c === ']') cls = 'brace'
    else if (c === ',' || c === ':') cls = 'punct'
    else if (part === 'true' || part === 'false') cls = 'bool'
    else if (part === 'null') cls = 'null'
    else if (c === '-' || (c >= '0' && c <= '9')) cls = 'num'
    // 相邻的普通文字合成一段，片段数少一些
    const last = out[out.length - 1]
    if (!cls && last && last.cls === '') last.text += part
    else out.push({ cls, text: part })
  }
  return out
}

/** CodeEditor 是一个带行号和着色的单列文本框（不折行，长了横向滚动）。 */
export function CodeEditor({ value, onChange, json, placeholder, title, className = '', onKeyDown }: Props) {
  const lines = useMemo(() => value.split('\n'), [value])
  const tokens = useMemo(() => (json && value.length <= MAX_HIGHLIGHT ? highlightJson(value) : null), [json, value])
  // 行号那一栏的宽度：够写下最大的行号，再留一点
  const gutter = `${String(lines.length).length + 1}ch`
  // 文本框的宽度：够写下最长的一行，再留出几个字符的余量（边框算在宽度里）。放不下时由外面的容器横向滚动
  const cols = useMemo(() => {
    let max = 8
    for (const line of lines) {
      const w = textWidth(line)
      if (w > max) max = w
    }
    return max
  }, [lines])
  // 高度按样式表里的行高（--j-lh，布局密度会改它）算：行号、着色的那一层、文本框三处同高，字才能一行对一行
  const height = `calc(${lines.length} * var(--j-lh) + ${PAD_Y * 2}px)`
  const areaW = `${cols + 4}ch`

  return (
    <div className={'code-editor mono ' + className + (tokens ? '' : ' is-plain')} title={title}>
      <div className="code-inner" style={{ minWidth: `calc(${gutter} + ${areaW} + 12px)` }}>
        <pre className="code-gutter" style={{ width: gutter }} aria-hidden="true">
          {lines.map((_, i) => i + 1).join('\n')}
        </pre>
        <div className="code-area" style={{ width: areaW, minHeight: height }}>
          {/* 着色的那一层：和文本框里的字一一对应。末尾补一个换行，文本框里最后那行是空行时高度才对得上 */}
          {tokens && (
            <pre className="code-hl" aria-hidden="true">
              {tokens.map((t, i) =>
                t.cls ? (
                  <span key={i} className={'tok-' + t.cls}>
                    {t.text}
                  </span>
                ) : (
                  t.text
                ),
              )}
              {'\n'}
            </pre>
          )}
          <textarea
            className="code-input"
            style={{ height }}
            wrap="off"
            spellCheck={false}
            autoComplete="off"
            placeholder={placeholder}
            value={value}
            onChange={(e) => onChange(e.target.value)}
            onKeyDown={onKeyDown}
          />
        </div>
      </div>
    </div>
  )
}
