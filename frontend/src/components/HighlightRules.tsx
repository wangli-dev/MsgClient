// 高亮规则的一小块编辑界面：详情里的“显示”弹出面板和设置窗口共用。
// 每条规则是要找的文字、要不要区分大小写、用哪种颜色。颜色都是蓝、青、靛这一族的冷色。
import { useState } from 'react'
import { HIGHLIGHT_COLORS, HIGHLIGHT_NAMES, type Highlight } from '../types'
import { Icon } from './Icon'
import { IconButton } from './ui'

/** 最多配多少条，和桌面端一致。 */
const MAX_RULES = 50

/** HighlightRules 编辑详情里的高亮规则：内容里出现规则里的文字的地方就着色。value 是现在的规则，onChange 在增、删、改之后带上新的规则。 */
export function HighlightRules({ value, onChange }: { value: Highlight[]; onChange: (next: Highlight[]) => void }) {
  const rules = value ?? []
  /** 改第 i 条规则。 */
  const patch = (i: number, p: Partial<Highlight>) => onChange(rules.map((r, j) => (j === i ? { ...r, ...p } : r)))
  /** 添一条。没指定颜色时轮流用各种颜色，和已经有的规则错开。 */
  const add = (text: string, color?: string) => {
    const t = text.trim()
    if (t === '' || rules.length >= MAX_RULES) return
    onChange([...rules, { text: t, ignoreCase: true, color: color ?? HIGHLIGHT_COLORS[rules.length % HIGHLIGHT_COLORS.length] }])
  }
  const nextColor = (c: string) => HIGHLIGHT_COLORS[(HIGHLIGHT_COLORS.indexOf(c as (typeof HIGHLIGHT_COLORS)[number]) + 1) % HIGHLIGHT_COLORS.length]

  return (
    <div className="hl-rules">
      {rules.length === 0 && <div className="muted small hl-empty">还没有规则。在下面填一段文字，内容里出现它的地方就会着色，方便在一大段里找。</div>}
      {rules.map((r, i) => (
        <div key={i} className="hl-row">
          <span className={'hl-swatch hl-' + r.color} />
          <input className="input hl-text" spellCheck={false} value={r.text} placeholder="要着色的文字" onChange={(e) => patch(i, { text: e.target.value })} />
          <button
            type="button"
            className={'hl-opt' + (r.ignoreCase ? ' is-on' : '')}
            title={r.ignoreCase ? '现在不区分英文字母的大小写，点一下改成区分' : '现在区分英文字母的大小写，点一下改成不区分'}
            onClick={() => patch(i, { ignoreCase: !r.ignoreCase })}
          >
            Aa
          </button>
          <button type="button" className={'hl-btn-color hl-' + r.color} title={`颜色：${HIGHLIGHT_NAMES[r.color] ?? r.color}，点一下换一种`} onClick={() => patch(i, { color: nextColor(r.color) })}>
            <Icon name="refresh" size={13} />
          </button>
          <IconButton icon="close" title="删除这条规则" onClick={() => onChange(rules.filter((_, j) => j !== i))} />
        </div>
      ))}
      {rules.length < MAX_RULES && <HighlightAdd onAdd={add} />}
    </div>
  )
}

/** HighlightAdd 是添加一条规则的输入框：回车添加（颜色自动挑），点右边某个色块就用那个颜色添加。 */
function HighlightAdd({ onAdd }: { onAdd: (text: string, color?: string) => void }) {
  const [text, setText] = useState('')
  const submit = (color?: string) => {
    onAdd(text, color)
    setText('')
  }
  return (
    <div className="hl-row">
      <span className="hl-swatch is-blank" />
      <input
        className="input hl-text"
        spellCheck={false}
        placeholder="添一段要着色的文字，回车添加"
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') submit()
        }}
      />
      {HIGHLIGHT_COLORS.map((c) => (
        <button key={c} type="button" className={'hl-swatch hl-' + c} title={`用${HIGHLIGHT_NAMES[c]}添加`} onClick={() => submit(c)} />
      ))}
    </div>
  )
}

/** HighlightBadge 是详情工具栏上“高亮”开关前的小色条，一眼看出配了几种颜色。 */
export function HighlightBadge({ value }: { value: Highlight[] }) {
  const colors = [...new Set((value ?? []).map((r) => r.color))]
  if (colors.length === 0) return <Icon name="sparkles" size={14} />
  return (
    <span className="hl-badge" title={`高亮规则：${(value ?? []).map((r) => r.text).join('、')}`}>
      {colors.slice(0, 3).map((c) => (
        <i key={c} className={'hl-' + c} />
      ))}
    </span>
  )
}
