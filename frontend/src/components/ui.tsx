// 几个通用的小控件。
import { Component, Children, isValidElement, useEffect, useLayoutEffect, useRef, useState, type ButtonHTMLAttributes, type CSSProperties, type MouseEvent as ReactMouseEvent, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { clamp, svc } from '../api'
import { Icon } from './Icon'

/** CopyButton 是主题后面的“复制”小图标：点一下把 text 放进剪贴板，图标变成对勾一小会儿，表示复制好了。
 * text 为空时不显示。点它不算点了所在的行（不会选中那一行、不会展开）。 */
export function CopyButton({ text, title = '复制主题', className = '' }: { text: string; title?: string; className?: string }) {
  const [done, setDone] = useState(false)
  const timer = useRef(0)
  useEffect(() => () => window.clearTimeout(timer.current), [])
  if (!text) return null
  return (
    <button
      type="button"
      className={'copy-btn' + (done ? ' is-done' : '') + (className ? ' ' + className : '')}
      title={done ? '已复制' : title}
      aria-label={title}
      onClick={(e) => {
        e.stopPropagation()
        void svc.ClipboardSetText(text)
        setDone(true)
        window.clearTimeout(timer.current)
        timer.current = window.setTimeout(() => setDone(false), 900)
      }}
      onDoubleClick={(e) => e.stopPropagation()}
    >
      <Icon name={done ? 'check' : 'copy'} size={13} />
    </button>
  )
}

/** Button 是带统一外观的按钮。kind 决定强调程度，active 表示当前处于选中状态。
 * 带图标时文字包在 .btn-label 里，放不下的地方可以用样式只留图标。 */
export function Button({
  kind = 'normal',
  active = false,
  icon,
  children,
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & { kind?: 'normal' | 'primary' | 'danger' | 'danger-solid'; active?: boolean; icon?: string }) {
  return (
    <button type="button" className={`btn btn-${kind}${active ? ' is-active' : ''}`} {...rest}>
      {icon && <Icon name={icon} size={14} />}
      {icon && children ? <span className="btn-label">{children}</span> : children}
    </button>
  )
}

/** IconButton 是只有图标的按钮，title 兼作提示，active 表示当前处于选中状态。需要特别醒目时在 className 里加 has-problem。 */
export function IconButton({
  icon,
  active = false,
  className,
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & { icon: string; active?: boolean }) {
  return (
    <button type="button" className={['icon-btn', active ? 'is-active' : '', className ?? ''].filter(Boolean).join(' ')} {...rest}>
      <Icon name={icon} size={15} />
    </button>
  )
}

/** Field 是一个带标签的表单项，children 是具体的输入控件。 */
export function Field({ label, hint, children, wide = false }: { label: string; hint?: string; children: ReactNode; wide?: boolean }) {
  return (
    <label className={`field${wide ? ' field-wide' : ''}`}>
      <span className="field-label">
        {label}
        {hint && <FieldHint text={hint} />}
      </span>
      {children}
    </label>
  )
}

/** FieldHint 是字段标签后面那句说明。说明长的时候（例如“MQTT 版本”那一大段）内联会把标签挤成好几行、
   控件被压矮；这里默认收成一个问号小标，悬停才显示全文（2026-12-16 用户：这个页面优化下）。
   inline 是旧的样子：说明直接跟在标签后面，短的说明用它。 */
export function FieldHint({ text, inline = false }: { text: string; inline?: boolean }) {
  if (inline) return <span className="field-hint">{text}</span>
  return (
    <span className="field-hint is-tip" title={text} role="note" aria-label={text}>
      ?
    </span>
  )
}

/** FormSection 是设置窗口里的一组设置项，title 是组名（页签里已经写了组名就不传）。 */
export function FormSection({ title, note, children }: { title?: string; note?: ReactNode; children: ReactNode }) {
  return (
    <div className="form-section">
      {title ? <div className="form-section-title">{title}</div> : null}
      {note && <div className="muted small form-section-note">{note}</div>}
      {children}
    </div>
  )
}

/** FormRow 是一行设置项：名称在左边，控件在右边，控件后面可以跟一句说明。children 是具体的控件。 */
export function FormRow({ label, hint, children }: { label: string; hint?: ReactNode; children: ReactNode }) {
  return (
    <div className="form-row">
      <span className="form-label">{label}</span>
      <div className="form-control">
        {children}
        {hint && <span className="form-hint">{hint}</span>}
      </div>
    </div>
  )
}

/** Alert 是一条需要用户注意的提示。kind 是 warn 或 error。 */
export function Alert({ kind = 'warn', children }: { kind?: 'warn' | 'error'; children: ReactNode }) {
  return (
    <div className={`alert alert-${kind}`}>
      <Icon name={kind === 'warn' ? 'warn' : 'close'} size={15} />
      <div>{children}</div>
    </div>
  )
}

/** MenuItem 是右键菜单里的一项。separator 为 true 时在这里画一条分隔线，header 为 true 时显示一行不可点的小标题。 */
export interface MenuItem {
  label?: string
  icon?: string
  title?: string
  danger?: boolean
  disabled?: boolean
  checked?: boolean
  separator?: boolean
  header?: boolean
  onClick?: () => void
}

/** ContextMenu 是跟着鼠标弹出的右键菜单。items 是菜单项；点了菜单外面、按 Esc 或者点了一项之后调用 onClose。 */
export function ContextMenu({ x, y, items, onClose }: { x: number; y: number; items: MenuItem[]; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null)
  // 靠近窗口边缘时往回收，免得菜单被裁掉一截
  const [pos, setPos] = useState({ left: x, top: y })

  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const r = el.getBoundingClientRect()
    setPos({ left: Math.max(4, Math.min(x, window.innerWidth - r.width - 4)), top: Math.max(4, Math.min(y, window.innerHeight - r.height - 4)) })
  }, [x, y])

  useEffect(() => {
    const down = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) onClose()
    }
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    // 不监听窗口失焦：系统截图、切换输入法这类操作会让窗口短暂失焦，弹着的菜单跟着消失很烦人。
    // 点外面和 Esc 都还能关
    document.addEventListener('mousedown', down)
    document.addEventListener('keydown', key)
    return () => {
      document.removeEventListener('mousedown', down)
      document.removeEventListener('keydown', key)
    }
  }, [onClose])

  return (
    <div ref={ref} className="context-menu" style={pos} onContextMenu={(e) => e.preventDefault()}>
      {items.map((it, i) =>
        it.separator ? (
          <div key={i} className="menu-sep" />
        ) : it.header ? (
          <div key={i} className="context-header">
            {it.label}
          </div>
        ) : (
          <button
            key={i}
            type="button"
            className={'context-item' + (it.danger ? ' is-danger' : '')}
            disabled={it.disabled}
            title={it.title}
            onClick={() => {
              onClose()
              it.onClick?.()
            }}
          >
            {it.icon && <Icon name={it.icon} size={14} />}
            <span className="context-label">{it.label}</span>
            {it.checked && <Icon name="check" size={14} />}
          </button>
        ),
      )}
    </div>
  )
}

/** useDraggable 让一个弹框可以用鼠标按住标题栏拖着走。
 *  返回给标题栏用的 onMouseDown 和给弹框用的 style（平移量）。弹框关掉重新打开时回到原位。
 *  按住标题栏上的按钮（关闭、下拉框）不拖。 */
export function useDraggable() {
  const [offset, setOffset] = useState({ x: 0, y: 0 })
  const start = useRef<{ mx: number; my: number; ox: number; oy: number } | null>(null)

  useEffect(() => {
    const move = (e: MouseEvent) => {
      const s = start.current
      if (!s) return
      if (Math.abs(e.clientX - s.mx) + Math.abs(e.clientY - s.my) > 3) dragged.current = true
      setOffset({ x: s.ox + e.clientX - s.mx, y: s.oy + e.clientY - s.my })
    }
    const up = () => {
      start.current = null
      // 等这次 mouseup 引起的 click 事件过去再把标记清掉
      window.setTimeout(() => {
        dragged.current = false
      }, 0)
    }
    document.addEventListener('mousemove', move)
    document.addEventListener('mouseup', up)
    return () => {
      document.removeEventListener('mousemove', move)
      document.removeEventListener('mouseup', up)
    }
  }, [])

  // 这次打开以后有没有拖动过（哪怕只挪了几个像素）。拖动时鼠标会移到遮罩上，遮罩不能把它当成“点了外面”
  const dragged = useRef(false)

  const onMouseDown = (e: ReactMouseEvent<HTMLElement>) => {
    // 点在按钮、输入框、下拉框上时不拖
    if ((e.target as HTMLElement).closest('button, input, select, textarea, [data-no-drag]')) return
    e.preventDefault()
    start.current = { mx: e.clientX, my: e.clientY, ox: offset.x, oy: offset.y }
    // 鼠标按下时先不算拖动，真的移动了才算
    dragged.current = false
  }
  return {
    onMouseDown,
    style: { transform: `translate(${offset.x}px, ${offset.y}px)` },
    /** 刚刚是不是在拖动弹框。拖动结束后的那一下点击不应该关闭弹框。 */
    wasDragging: () => dragged.current,
    resetDragging: () => {
      dragged.current = false
    },
  }
}

/** 弹框记住的大小的存放前缀，后面接各个弹框自己的名字（见 useResizable 的 key）。 */
const SIZE_KEY = 'msgclient.modalSize.'

interface SavedSize {
  w: number
  h: number
}

/** 取出某个弹框上次拖成的大小。没拖过，或者记下来的大小不对，返回空。 */
function loadSize(key: string): SavedSize | null {
  try {
    const raw = JSON.parse(localStorage.getItem(SIZE_KEY + key) ?? 'null') as SavedSize | null
    if (!raw || !(raw.w > 0) || !(raw.h > 0)) return null
    // 记着的大小比现在的窗口还大（换了一块小屏幕）：按现在放得下的来
    return { w: Math.min(raw.w, window.innerWidth - 40), h: Math.min(raw.h, window.innerHeight - 60) }
  } catch {
    return null
  }
}

/** 记下某个弹框的大小；传空表示清掉。 */
function saveSize(key: string, size: SavedSize | null): void {
  try {
    if (size) localStorage.setItem(SIZE_KEY + key, JSON.stringify(size))
    else localStorage.removeItem(SIZE_KEY + key)
  } catch {
    // 本机存不下就算了，不影响这次使用
  }
}

type ResizeDirs = 'e' | 's' | 'se'

/** useResizable 让一个弹框可以拖着右边、下边或者右下角改大小（2026-12-10 用户：弹框支持调整大小，并且记住）。
 *  key 说的是哪个弹框：拖过之后大小记在本机，下次打开还是这么大。width 是默认宽度；没拖过时高度跟着内容走，
 *  拖过之后宽高都用记下来的。返回的 ref 给弹框最外面那一层，style 是它的宽高，start 给三个把手用，
 *  reset 清掉记下来的大小（双击右下角）。 */
export function useResizable(key: string, width: number, height?: number) {
  const [size, setSize] = useState<SavedSize | null>(() => loadSize(key))
  const ref = useRef<HTMLDivElement>(null)
  // 正在拖的时候量出来的宽高。拖动途中界面要是重画了，按它来，不会跳回拖之前的大小
  const live = useRef<SavedSize | null>(null)

  const start = (e: ReactMouseEvent<HTMLElement>, dirs: ResizeDirs) => {
    const el = ref.current
    if (!el) return
    e.preventDefault()
    e.stopPropagation()
    const r = el.getBoundingClientRect()
    const sx = e.clientX
    const sy = e.clientY
    // 最窄不低于默认宽度的一半多一点（窄了里面的表单排不开），最宽最矮不出窗口
    const minW = Math.min(width, 420)
    const minH = 240
    const maxW = window.innerWidth - 40
    const maxH = window.innerHeight - 60
    const cur: SavedSize = { w: r.width, h: r.height }
    live.current = cur
    // 记下在往哪个方向拖：样式表据此把鼠标指针换成对应的箭头，拖动的过程中指针扫过按钮也不会变回手型
    document.body.dataset.resizing = dirs
    const move = (ev: MouseEvent) => {
      if (dirs !== 's') cur.w = clamp(r.width + ev.clientX - sx, minW, maxW)
      if (dirs !== 'e') cur.h = clamp(r.height + ev.clientY - sy, minH, maxH)
      el.style.width = `${cur.w}px`
      el.style.height = `${cur.h}px`
    }
    const up = () => {
      document.removeEventListener('mousemove', move)
      document.removeEventListener('mouseup', up)
      delete document.body.dataset.resizing
      const done = live.current
      live.current = null
      if (done) {
        setSize(done)
        saveSize(key, done)
      }
    }
    document.addEventListener('mousemove', move)
    document.addEventListener('mouseup', up)
  }

  const cur = live.current ?? size
  const style: CSSProperties = { width: cur?.w ?? width }
  // 拖过就用拖出来的高度；没拖过时给了默认高度就用它（里面的内容靠它伸缩），否则高度跟着内容走
  if (cur) style.height = cur.h
  else if (height) style.height = Math.min(height, window.innerHeight - 60)

  /** 双击右下角：回到默认大小，记下来的也清掉。 */
  const reset = () => {
    live.current = null
    setSize(null)
    saveSize(key, null)
  }
  return { ref, style, start, reset }
}

/** ResizeGrip 是弹框上的三个改大小的把手：右边缘、下边缘和右下角。右下角那个盖在另外两个的角上，所以排在最后。 */
function ResizeGrip({ onStart, onReset }: { onStart: (e: ReactMouseEvent<HTMLElement>, dirs: ResizeDirs) => void; onReset: () => void }) {
  return (
    <>
      <i className="rs-handle rs-e" onMouseDown={(e) => onStart(e, 'e')} />
      <i className="rs-handle rs-s" onMouseDown={(e) => onStart(e, 's')} />
      <i className="rs-handle rs-se" title="拖动调整大小；双击恢复默认大小" onMouseDown={(e) => onStart(e, 'se')} onDoubleClick={onReset} />
    </>
  )
}

/** 分栏记住的左栏宽度的存放前缀，后面接各个分栏自己的名字（见 useSplit 的 key）。 */
const SPLIT_KEY = 'msgclient.split.'

/** 取出某个分栏上次拖出来的左栏宽度。没拖过，或者记下来的不是个正数，返回空。
 *  legacy 是这个分栏以前用的存放键：新的键下还没有记录时读它，读到就挪到新的键下（升级后不用再拖一次）。 */
function loadSplit(key: string, legacy?: string): number | null {
  try {
    const cur = Number(localStorage.getItem(SPLIT_KEY + key))
    if (Number.isFinite(cur) && cur > 0) return cur
    if (legacy) {
      const old = Number(localStorage.getItem(legacy))
      if (Number.isFinite(old) && old > 0) {
        localStorage.setItem(SPLIT_KEY + key, String(old))
        localStorage.removeItem(legacy)
        return old
      }
    }
    return null
  } catch {
    return null
  }
}

/** 记下某个分栏的左栏宽度；传空表示清掉（回到默认宽度）。 */
function saveSplit(key: string, width: number | null): void {
  try {
    if (width) localStorage.setItem(SPLIT_KEY + key, String(Math.round(width)))
    else localStorage.removeItem(SPLIT_KEY + key)
  } catch {
    // 本机存不下就算了，不影响这次使用
  }
}

/** useSplit 让弹框里左右两栏之间的边界可以拖着改（2026-12-11 用户：弹出框内的分栏的左右边界也要能修改）。
 *  key 说的是哪个分栏；width 是左栏的默认宽度；min、max 是左栏最窄、最宽；right 是右栏至少留多少（左栏再宽也不能把它挤没，
 *  弹框被拖窄时样式也按它给左栏封顶）。拖过之后宽度记在本机，下次打开还是这么宽。
 *  返回的 style 给左栏，start、reset 给紧跟在左栏后面的 SplitHandle：分隔条靠“前一个元素”找左栏，两样必须紧挨着。
 *  拖动的过程中直接改左栏的宽度，不经界面重画（清单里几百条规则时重画跟不上鼠标）。 */
export function useSplit(key: string, width: number, min: number, max: number, right: number, legacy?: string) {
  const [saved, setSaved] = useState<number | null>(() => loadSplit(key, legacy))
  // 正在拖的时候量出来的宽度。拖动途中界面要是重画了，按它来，不会跳回拖之前的样子
  const live = useRef<number | null>(null)

  const start = (e: ReactMouseEvent<HTMLElement>) => {
    const left = e.currentTarget.previousElementSibling as HTMLElement | null
    const box = left?.parentElement
    if (!left || !box) return
    e.preventDefault()
    // 以左栏的左缘为基准：光标的横坐标减去它就是新的宽度
    const origin = left.getBoundingClientRect().left
    // 上限：规定的最大宽度，同时不给右栏少于 right
    const limit = Math.max(min, Math.min(max, box.clientWidth - right))
    document.body.dataset.splitting = '1'
    const move = (ev: MouseEvent) => {
      live.current = clamp(ev.clientX - origin, min, limit)
      left.style.width = `${live.current}px`
    }
    const up = () => {
      document.removeEventListener('mousemove', move)
      document.removeEventListener('mouseup', up)
      delete document.body.dataset.splitting
      const done = live.current
      live.current = null
      if (done !== null) {
        setSaved(done)
        saveSplit(key, done)
      }
    }
    document.addEventListener('mousemove', move)
    document.addEventListener('mouseup', up)
  }

  /** 双击分隔条：回到默认宽度，记下来的也清掉。 */
  const reset = () => {
    live.current = null
    setSaved(null)
    saveSplit(key, null)
  }

  const style: CSSProperties = { width: live.current ?? saved ?? width, maxWidth: `calc(100% - ${right}px)` }
  return { style, start, reset }
}

/** SplitHandle 是弹框里左右两栏之间的分隔条，必须紧跟在左栏后面（见 useSplit）。
 *  按住往左右拖改左栏的宽度，双击回到默认宽度。 */
export function SplitHandle({ onStart, onReset, title }: { onStart: (e: ReactMouseEvent<HTMLElement>) => void; onReset: () => void; title?: string }) {
  return <i className="split-handle" title={title ?? '拖动调整左右两栏的宽度；双击恢复默认'} onMouseDown={onStart} onDoubleClick={onReset} />
}

/** SelectOption 是 Select 里的一个选项。 */
export interface SelectOption {
  value: string | number
  label: ReactNode
  disabled?: boolean
}

/** Select 是自己画的下拉框，用法和 HTML 的 select 一样（value、onChange、里面放 option），
 *  但展开的列表是自己画的：原生 select 展开的列表由操作系统画，深色主题下是一块白底（用户 2026-12-09 的截图）。
 *  列表跟着主题走，样式和别的弹出面板一致；支持键盘上下选择、回车确认、Esc 关闭。
 *  filter 为真时列表顶上多一个搜索框：选项很多时（规范的主题范围、字段）按文字过滤，先找到再选（2026-12-11 用户）。 */
export function Select({
  value,
  onChange,
  children,
  className = 'input',
  title,
  disabled = false,
  style,
  align = 'left',
  filter = false,
}: {
  value: string | number
  /** 选了另一项时调用，参数是选项的 value（字符串）。 */
  onChange: (value: string) => void
  children: ReactNode
  className?: string
  title?: string
  disabled?: boolean
  style?: CSSProperties
  /** 列表靠哪一边展开。下拉框贴近面板或窗口右缘时用 right，免得列表伸出去了。 */
  align?: 'left' | 'right'
  /** 展开的列表带一个搜索框（选项多时用）。 */
  filter?: boolean
}) {
  // 把 children 里的 <option> 读成一个数组
  const options: SelectOption[] = []
  Children.forEach(children, (child) => {
    if (!isValidElement(child)) return
    const props = child.props as { value?: string | number; children?: ReactNode; disabled?: boolean }
    options.push({ value: props.value ?? '', label: props.children ?? '', disabled: !!props.disabled })
  })
  const current = options.find((o) => String(o.value) === String(value))
  const [open, setOpen] = useState(false)
  const [active, setActive] = useState(() => Math.max(0, options.findIndex((o) => String(o.value) === String(value))))
  // 搜索框里的文字：filter 为真时用它过滤选项
  const [query, setQuery] = useState('')
  const rootRef = useRef<HTMLDivElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const searchRef = useRef<HTMLInputElement>(null)
  useDismiss(rootRef, open, () => setOpen(false))
  // 列表收起时清掉搜索词，下次展开从头过滤
  useEffect(() => {
    if (!open) setQuery('')
  }, [open])
  const text = (o: SelectOption) =>
    typeof o.label === 'string' ? o.label : String(o.value)
  const q = query.trim().toLowerCase()
  const shown = filter && q !== '' ? options.filter((o) => text(o).toLowerCase().includes(q)) : options

  useEffect(() => {
    // 打开或者换了搜索词：高亮停在选中那一项（过滤后还有它的话），过滤空了停在第一项
    setActive(Math.max(0, shown.findIndex((o) => String(o.value) === String(value))))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, query])

  // 列表展开时让当前项滚到看得见的地方（列表顶上带搜索框时，选项从第 1 个孩子开始）
  useLayoutEffect(() => {
    if (!open || !listRef.current) return
    listRef.current.children[(filter ? 1 : 0) + active]?.scrollIntoView({ block: 'nearest' })
  }, [open, active])

  const pick = (o: SelectOption) => {
    if (o.disabled) return
    onChange(String(o.value))
    setOpen(false)
  }

  return (
    <div ref={rootRef} className={'select' + (open ? ' is-open' : '') + (disabled ? ' is-disabled' : '') + (align === 'right' ? ' is-right' : '')} style={style}>
      <button
        type="button"
        data-no-drag=""
        className={className + ' select-btn'}
        title={title}
        disabled={disabled}
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault()
            if (!open) setOpen(true)
            else setActive((a) => (a + (e.key === 'ArrowDown' ? 1 : -1) + shown.length) % Math.max(1, shown.length))
          }
          if (e.key === 'Enter' && open) {
            e.preventDefault()
            pick(shown[active])
          }
          if (e.key === 'Escape' && open) {
            // 只收起列表：不让这一下 Esc 传到弹框上去把整个弹框关掉。
            // 清单没开着就不拦（选完一项以后焦点还在这颗按钮上，再按 Esc 应该关弹框）
            e.stopPropagation()
            setOpen(false)
          }
        }}
      >
        <span className="select-value ellipsis">{current?.label}</span>
        <Icon name="chevronDown" size={12} />
      </button>
      {open && (
        <div ref={listRef} className="select-list" role="listbox">
          {filter && (
            <div className="select-filter">
              <Icon name="search" size={13} />
              <input
                ref={searchRef}
                autoFocus
                className="input"
                placeholder="搜索…"
                value={query}
                onChange={(e) => {
                  setQuery(e.target.value)
                  setActive(0)
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault()
                    e.stopPropagation()
                    pick(shown[active])
                  }
                  // Esc 给搜索框自己：先清词，再按一次才收起列表；不管哪种都不传到弹框上去关弹框
                  if (e.key === 'Escape') {
                    e.stopPropagation()
                    if (query !== '') setQuery('')
                    else setOpen(false)
                  }
                }}
              />
            </div>
          )}
          {shown.map((o, i) => (
            <button
              key={o.value}
              type="button"
              data-no-drag=""
              role="option"
              aria-selected={i === active}
              disabled={o.disabled}
              className={'select-opt' + (i === active ? ' is-active' : '') + (String(o.value) === String(value) ? ' is-selected' : '')}
              onMouseEnter={() => setActive(i)}
              onClick={() => pick(o)}
            >
              <span className="ellipsis">{o.label}</span>
              {String(o.value) === String(value) && <Icon name="check" size={12} />}
            </button>
          ))}
          {shown.length === 0 && <div className="select-empty muted small">没有匹配的选项</div>}
        </div>
      )}
    </div>
  )
}

/** Modal 是居中的对话框，title 是标题，onClose 在点击遮罩、关闭按钮或者按 Esc 时调用。
 *  拖右边缘、下边缘或者右下角可以改大小，改过的大小记在本机，下次打开还是这么大（见 useResizable）；
 *  sizeKey 用来说明这是哪个弹框，不填时用标题。 */
export function Modal({
  title,
  onClose,
  children,
  width = 640,
  height,
  sizeKey,
}: {
  title: ReactNode
  onClose: () => void
  children: ReactNode
  width?: number
  /** 默认高度。不填时高度跟着内容走；填了就是固定的高度，窗口拉大拉小时里面的内容跟着伸缩（清单、编辑区这类要占满窗口的用）。 */
  height?: number
  sizeKey?: string
}) {
  // 按 Esc 关闭，和常见的对话框一样。下拉框展开着的时候 Esc 是给下拉框用的
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      // 下拉列表开着的时候 Esc 是给下拉框的（收起列表），不要顺手把弹框也关掉
      if (e.key === 'Escape' && !document.querySelector('.select.is-open') && (e.target as HTMLElement).tagName !== 'SELECT') onClose()
    }
    document.addEventListener('keydown', key)
    return () => document.removeEventListener('keydown', key)
  }, [onClose])
  // 按住标题栏可以拖着整个弹框走
  const drag = useDraggable()
  const size = useResizable(sizeKey ?? 'title:' + (typeof title === 'string' ? title : ''), width, height)

  return (
    <div
      className="modal-mask"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !drag.wasDragging()) onClose()
      }}
    >
      <div className="modal is-resizable" ref={size.ref} style={{ ...size.style, ...drag.style }}>
        <div className="modal-head" onMouseDown={drag.onMouseDown} style={{ cursor: 'move' }}>
          <span>{title}</span>
          <IconButton className="is-close" icon="close" title="关闭" onClick={onClose} />
        </div>
        <div className="modal-body">{children}</div>
        <ResizeGrip onStart={size.start} onReset={size.reset} />
      </div>
    </div>
  )
}

/** StateDot 是会话状态的小圆点和文字。 */
export function StateBadge({ state, error }: { state: string; error?: string }) {
  const text: Record<string, string> = {
    connecting: '连接中',
    connected: '已连接',
    reconnecting: '重连中',
    disconnected: '已断开',
  }
  return (
    <span className={`state state-${state}`} title={error || text[state] || state}>
      <i />
      {text[state] ?? state}
    </span>
  )
}

/** Tabs 是一行标签页，items 是可选项，value 是当前项，onChange 在切换时调用。
 * title 是鼠标停上去的提示，disabled 的项不能选。 */
export function SegTabs<T extends string>({
  items,
  value,
  onChange,
}: {
  items: { value: T; label: string; title?: string; disabled?: boolean; dot?: boolean }[]
  value: T
  onChange: (v: T) => void
}) {
  return (
    <div className="seg">
      {items.map((it) => (
        <button
          key={it.value}
          type="button"
          className={`seg-item${it.value === value ? ' is-active' : ''}`}
          title={it.title}
          disabled={it.disabled}
          onClick={() => onChange(it.value)}
        >
          {it.label}
          {it.dot && <i className="seg-dot" title="有统计结果" />}
        </button>
      ))}
    </div>
  )
}

/** Menu 是一个下拉菜单：label 是触发按钮上的文字，不填就只有一个图标，这时 title 用来说明它是什么；icon 是图标，
 * children 是菜单项。chip 为真时触发按钮做成胶囊的样子（和会话工具栏上“本地保存”那种一致），后面带一个向下的小箭头。
 * 点了菜单项或者点了菜单外面，菜单就收起。 */
export function Menu({ icon, label, title, chip = false, children }: { icon?: string; label?: string; title?: string; chip?: boolean; children: ReactNode }) {
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  // 菜单也挂到 body 上、按窗口坐标定位（2026-12-29 用户：消息抽屉窄时方向菜单被抽屉的 overflow 裁掉，只剩一个空框）
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null)
  useDismiss(ref, open, () => setOpen(false), panelRef)
  useLayoutEffect(() => {
    if (!open) {
      setPos(null)
      return
    }
    const place = () => {
      const anchorEl = ref.current
      const el = panelRef.current
      if (!anchorEl || !el) return
      const ar = anchorEl.getBoundingClientRect()
      const pr = el.getBoundingClientRect()
      const m = 8
      // 默认和按钮右边对齐、放在按钮下面；下面放不下就翻到按钮上面。
      // 先限制在所在的工具栏/面板里面（抽屉窄时不会伸到左边的主题树或右边的详情上），再限制在窗口里
      let left = ar.right - pr.width
      let top = ar.bottom + 4
      if (top + pr.height > window.innerHeight - m) {
        if (ar.top - pr.height - 4 >= m) top = ar.top - pr.height - 4
        else top = Math.max(m, window.innerHeight - m - pr.height)
      }
      const host = anchorEl.closest('.msg-tools, .detail-tools, .drawer-head') as HTMLElement | null
      const hr = host?.getBoundingClientRect()
      if (hr) {
        const minL = hr.left + 4
        const maxL = hr.right - 4 - pr.width
        left = maxL >= minL ? Math.min(Math.max(left, minL), maxL) : minL
      }
      if (left + pr.width > window.innerWidth - m) left = window.innerWidth - m - pr.width
      if (left < m) left = m
      setPos((old) => {
        const next = { left: Math.round(left), top: Math.round(top) }
        return old && old.left === next.left && old.top === next.top ? old : next
      })
    }
    place()
    window.addEventListener('resize', place)
    window.addEventListener('scroll', place, true)
    return () => {
      window.removeEventListener('resize', place)
      window.removeEventListener('scroll', place, true)
    }
  }, [open])
  return (
    <div ref={ref} className={'menu' + (label ? '' : ' icon-only') + (open ? ' is-open' : '')}>
      <button
        type="button"
        data-pop-toggle
        className={chip ? 'chip-btn menu-chip' : 'btn' + (label ? '' : ' icon-btn')}
        title={title}
        onClick={() => setOpen((o) => !o)}
      >
        {icon && <Icon name={icon} size={14} />}
        {label}
        {chip && <Icon name="chevronDown" size={11} />}
      </button>
      {open &&
        createPortal(
          <div
            ref={panelRef}
            className="menu-pop menu-pop-fixed"
            style={{ left: pos?.left ?? 0, top: pos?.top ?? 0, visibility: pos ? 'visible' : 'hidden' }}
            onClick={(e) => {
              if ((e.target as HTMLElement).closest('.menu-pop')) setOpen(false)
            }}
          >
            {children}
          </div>,
          document.body,
        )}
    </div>
  )
}

/** ConnectionIcon 是连接的图标，按连接设置的颜色着色。 */
export function ConnectionIcon({ icon, color, size = 16 }: { icon: string; color: string; size?: number }) {
  return <Icon name={icon || 'cloud'} size={size} style={{ color }} />
}

/** KvEditor 编辑“键: 值”列表，一行一条。 */
export function KvEditor({
  value,
  onChange,
  onCommit,
}: {
  value: { key: string; value: string }[]
  onChange: (v: { key: string; value: string }[]) => void
  /** 某一格输入完、离开输入框时调用，参数是这一刻的全部内容。要改动行本身的事（例如把某一行挪到别处）放在这里做：
   *  输入过程中就拿走一行的话，输入框会跟着消失、焦点丢失。 */
  onCommit?: (v: { key: string; value: string }[]) => void
}) {
  const list = value.length > 0 ? value : [{ key: '', value: '' }]
  return (
    <div className="kv-editor">
      {list.map((kv, i) => (
        <div className="kv-row" key={i}>
          <input
            className="input"
            placeholder="名称"
            value={kv.key}
            onChange={(e) => onChange(list.map((x, j) => (j === i ? { ...x, key: e.target.value } : x)))}
            onBlur={() => onCommit?.(list)}
          />
          <input
            className="input"
            placeholder="值"
            value={kv.value}
            onChange={(e) => onChange(list.map((x, j) => (j === i ? { ...x, value: e.target.value } : x)))}
            onBlur={() => onCommit?.(list)}
          />
          <IconButton
            icon="close"
            title="删除这一行"
            onClick={() => onChange(list.filter((_, j) => j !== i))}
          />
        </div>
      ))}
      <Button icon="plus" onClick={() => onChange([...list, { key: '', value: '' }])}>
        添加一行
      </Button>
    </div>
  )
}

/** usePresence 让一个组件在 open 变成 false 之后，再停留 ms 毫秒才从界面上拿掉，好把收起的动画放完。 */
export function usePresence(open: boolean, ms = 220): boolean {
  const [mounted, setMounted] = useState(open)
  useEffect(() => {
    if (open) {
      setMounted(true)
      return
    }
    const t = window.setTimeout(() => setMounted(false), ms)
    return () => window.clearTimeout(t)
  }, [open, ms])
  return mounted || open
}

interface DrawerProps {
  /** 抽出来的方向。 */
  side: 'left' | 'right' | 'bottom'
  /** 是不是开着。 */
  open: boolean
  /** 展开时的大小：左右抽屉是宽度，底部抽屉是高度，单位像素。 */
  size: number
  /** 拖动抽屉边上的分隔条时调用，参数是新的尺寸。不传就不能拖。 */
  onResize?: (size: number) => void
  /** 能拖到的最小尺寸，默认 200。 */
  min?: number
  /** 能拖到的最大尺寸，默认 1200。 */
  max?: number
  /** 加在抽屉卡片上的类名。 */
  className?: string
  /** 不占地方，浮在旁边的内容上面（带阴影）。并排放不下这么多抽屉时用。 */
  floating?: boolean
  children: ReactNode
}

/** Drawer 是一个抽屉：从窗口的一条边抽出来的一块面板。关着的时候收回到边上，把地方让给中间的内容。
 * 抽屉里的内容按展开时的尺寸排版，收起和展开的过程中只是露出来的部分在变，内容不会被挤变形。 */
export function Drawer({ side, open, size, onResize, min = 200, max = 1200, className = '', floating = false, children }: DrawerProps) {
  const mounted = usePresence(open)
  if (!mounted) return null
  const horizontal = side === 'bottom'
  const gap = 8
  const outer: CSSProperties = horizontal ? { height: open ? size + gap : 0 } : { width: open ? size + gap : 0 }
  const inner: CSSProperties = horizontal ? { height: size, marginTop: gap } : size ? { width: size } : {}
  if (!horizontal && side === 'left') inner.marginRight = gap
  if (!horizontal && side === 'right') inner.marginLeft = gap

  const startResize = (e: ReactMouseEvent) => {
    e.preventDefault()
    const startX = e.clientX
    const startY = e.clientY
    const base = size
    // 和面板之间的分隔条一样，按“按下时的尺寸加总位移”来算，不按每次移动的增量累加
    const move = (ev: MouseEvent) => {
      const delta = side === 'left' ? ev.clientX - startX : side === 'right' ? startX - ev.clientX : startY - ev.clientY
      const next = Math.min(max, Math.max(min, base + delta))
      if (next !== base) onResize?.(next)
    }
    const up = () => {
      window.removeEventListener('mousemove', move)
      window.removeEventListener('mouseup', up)
      document.body.classList.remove('is-resizing', 'is-resizing-x', 'is-resizing-y')
    }
    window.addEventListener('mousemove', move)
    window.addEventListener('mouseup', up)
    document.body.classList.add('is-resizing', horizontal ? 'is-resizing-y' : 'is-resizing-x')
  }

  return (
    <div className={`drawer drawer-${side}${open ? ' is-open' : ''}${floating ? ' is-floating' : ''}`} style={outer} aria-hidden={!open}>
      <div className={'drawer-card' + (className ? ' ' + className : '')} style={inner}>
        {/* 内容放在里面一层，由它裁掉超出圆角的部分。卡片自己不裁：拖动的把手有一半伸在卡片外面，裁了就点不到把手中间 */}
        <div className="drawer-inner">{children}</div>
        {onResize && <div className="drawer-handle" title="拖动调整大小" onMouseDown={startResize} />}
      </div>
    </div>
  )
}

/** useHoverAnchor 生成“鼠标停在一个元素上一会儿之后，在它旁边浮出一张卡片”要用的东西。
 * anchor 是触发卡片的那一个元素，为空表示没有卡片；bind 绑到可能触发卡片的元素上；
 * keep 在鼠标移进卡片时调用，卡片就不会因为离开了触发它的元素而收起；close 立刻收起卡片。
 * delay 是停多久才出来，默认 220 毫秒。 */
export function useHoverAnchor(delay = 100) {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null)
  const timer = useRef(0)
  const cancel = () => window.clearTimeout(timer.current)
  return {
    anchor,
    bind: {
      onMouseEnter: (e: ReactMouseEvent<HTMLElement>) => {
        cancel()
        // 当前元素只在事件处理期间有值，处理完就被框架清掉了，所以要在这里先存下来
        const el = e.currentTarget
        timer.current = window.setTimeout(() => setAnchor(el), delay)
      },
      onMouseLeave: () => {
        // 晚一点再收：从触发它的元素移到卡片上要跨过一条缝
        cancel()
        timer.current = window.setTimeout(() => setAnchor(null), 120)
      },
    },
    keep: cancel,
    close: () => {
      cancel()
      setAnchor(null)
    },
  }
}

interface HoverCardProps {
  /** 触发卡片的元素，为空时不显示。 */
  anchor: HTMLElement | null
  /** 卡片放在元素的哪一边：right 是右边（放不下时挪到左边），bottom 是下方。 */
  placement?: 'right' | 'bottom'
  /** 鼠标离开卡片时调用。 */
  onClose: () => void
  /** 鼠标移进卡片时调用。 */
  onKeep?: () => void
  /** 卡片的最大宽度，默认 420。 */
  width?: number
  /** 卡片放在下方时，左边缘最少离窗口左边这么远，免得盖住窗口左上角下面的东西（例如图标栏）。默认 8。 */
  minLeft?: number
  className?: string
  children: ReactNode
}

/** 悬浮卡片放在侧面时最窄到多少。再窄内容就没法看了，宁可压着一点也别再缩。 */
const SIDE_CARD_MIN = 260

/** HoverCard 是贴着一个元素浮出来的卡片，位置跟着那个元素走。内容的大小变了会重新摆放。 */
export function HoverCard({ anchor, placement = 'right', onClose, onKeep, width = 420, minLeft = 8, className = '', children }: HoverCardProps) {
  const ref = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState<CSSProperties>({ visibility: 'hidden', maxWidth: width })

  // 换了贴着的元素再摆一次；卡片里的内容载入后高度变了，由尺寸观察器通知再摆一次。
  // 不能每次渲染都摆：摆完要改状态，改了状态又要渲染，会没完没了，最后把整个界面拖垮。
  useLayoutEffect(() => {
    const el = ref.current
    if (!anchor || !el) return
    const place = () => {
      const r = anchor.getBoundingClientRect()
      const w = el.offsetWidth
      const h = el.offsetHeight
      let left: number
      let top: number
      let maxWidth = width
      if (placement === 'bottom') {
        left = Math.max(minLeft, Math.min(r.left, window.innerWidth - w - 8))
        top = r.bottom + 6
        if (top + h > window.innerHeight - 8) top = Math.max(8, r.top - h - 6)
      } else {
        // 放在元素的侧面：哪一边空的地方多就放哪一边，卡片跟着那一边的宽度收窄，不压着元素所在的那一块
        // （元素多半是一张列表里的一行，压上去就把下面的行挡住了：2026-12-10 用户）。两边都窄得放不下时才叠上去，
        // 这时贴着窗口边放，叠住的部分最少
        const roomR = window.innerWidth - 16 - r.right
        const roomL = r.left - 16
        // 右边放得下一张不算挤的卡片就放右边（看着顺眼，列表在左边时卡片就在它旁边）；两边都窄时哪边宽放哪边
        const right = roomR >= Math.min(width, 320) || roomR >= roomL
        maxWidth = Math.max(SIDE_CARD_MIN, Math.min(width, right ? roomR : roomL))
        // 取整再多让 1 像素：行的边缘常常带着半个像素，外面还有容器的边框，不留这 1 像素卡片就压在边框线上
        left = right ? Math.min(Math.ceil(r.right) + 9, window.innerWidth - 8 - maxWidth) : Math.max(8, Math.floor(r.left) - 9 - maxWidth)
        top = Math.max(8, Math.min(r.top - 4, window.innerHeight - h - 8))
      }
      setPos((old) =>
        old.left === left && old.top === top && old.maxWidth === maxWidth ? old : { left, top, visibility: 'visible', maxWidth },
      )
    }
    place()
    const observer = new ResizeObserver(place)
    observer.observe(el)
    // 滚动或者窗口大小变了，元素的位置跟着变
    window.addEventListener('resize', place)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', place)
    }
  }, [anchor, placement, width, minLeft])

  useEffect(() => {
    if (!anchor) return
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    document.addEventListener('keydown', key)
    return () => document.removeEventListener('keydown', key)
  }, [anchor, onClose])

  if (!anchor) return null
  return (
    <div ref={ref} className={'hover-card' + (className ? ' ' + className : '')} style={pos} onMouseEnter={onKeep} onMouseLeave={onClose}>
      {children}
    </div>
  )
}

/** useDismiss 在点到 ref 以外的地方、或者按 Esc 时调用 onClose。open 为 false 时什么都不做。
 * extra 是另一个也算“里面”的元素（弹出面板挂到 body 上之后不在 ref 里）。 */
export function useDismiss(ref: React.RefObject<HTMLElement>, open: boolean, onClose: () => void, extra?: React.RefObject<HTMLElement>) {
  useEffect(() => {
    if (!open) return
    const down = (e: MouseEvent) => {
      const t = e.target as HTMLElement
      // 自己的触发按钮在 ref 里面，点了不关（由按钮自己切换开/关）；点别的弹出层的按钮不在 ref 里，
      // 先把这一个关掉——以前放过了所有 data-pop-toggle，两个弹出层会同时开着叠在一起（2026-12-30 用户截图）
      const inside = !!(ref.current?.contains(t) || extra?.current?.contains(t))
      if (!inside) onClose()
    }
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    document.addEventListener('mousedown', down)
    document.addEventListener('keydown', key)
    return () => {
      document.removeEventListener('mousedown', down)
      document.removeEventListener('keydown', key)
    }
  }, [ref, extra, open, onClose])
}

/** Switch 是一个开关：左边是滑块，右边是名称和一句说明。checked 是当前状态，onChange 在切换时调用。 */
export function Switch({
  checked,
  onChange,
  label,
  hint,
  title,
  disabled = false,
}: {
  checked: boolean
  onChange: (on: boolean) => void
  label: string
  hint?: string
  title?: string
  disabled?: boolean
}) {
  return (
    <label className={'switch' + (disabled ? ' is-disabled' : '')} title={title}>
      <input type="checkbox" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
      <span className="switch-track">
        <span className="switch-thumb" />
      </span>
      <span className="switch-text">
        <span className="switch-label">{label}</span>
        {hint && <span className="switch-hint">{hint}</span>}
      </span>
    </label>
  )
}

/** Popover 是点一下按钮才浮出来的一块面板，里面可以放任何东西。点了面板外面或者按 Esc 就收起。
 * label 是触发按钮上的文字，icon 是图标，title 是提示，active 表示现在有东西是开着的（按钮高亮）。
 * strong 为真时按钮一直带着底色，留给常用的那几个。
 * inset 为真时面板贴着它所在那一栏的右边放：抽屉窄，按钮离右边近，面板跟着按钮走会伸出抽屉被裁掉。 */
export function Popover({
  label,
  icon,
  title,
  active = false,
  strong = false,
  right = true,
  inset = false,
  width,
  onOpenChange,
  children,
}: {
  label?: string
  icon?: string
  title?: string
  active?: boolean
  /** 面板打开、关上时告诉外面一声（有的面板一打开，外面就要去准备数据）。 */
  onOpenChange?: (open: boolean) => void
  /** 按钮一直带着底色，和旁边几个常用按钮排在一起。 */
  strong?: boolean
  /** 面板靠右对齐（免得伸出抽屉的右边）。面板内容比较宽、按钮又靠左时关掉它。 */
  right?: boolean
  inset?: boolean
  width?: number
  children: ReactNode
}) {
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  // 面板挂到 body 上、按窗口坐标定位（2026-12-28 用户：消息抽屉很窄时，面板被抽屉的 overflow 裁掉只剩一小条）。
  // 面板量出来之前先藏着，量完放到不超出窗口的位置；窗口缩放、滚动时重算
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null)
  // 打开、关上的变化告诉外面。第一次渲染不算
  const notify = useRef(onOpenChange)
  notify.current = onOpenChange
  const firstOpen = useRef(true)
  useEffect(() => {
    if (firstOpen.current) {
      firstOpen.current = false
      return
    }
    notify.current?.(open)
  }, [open])
  useDismiss(ref, open, () => setOpen(false), panelRef)
  useLayoutEffect(() => {
    if (!open) {
      setPos(null)
      return
    }
    const place = () => {
      const anchorEl = ref.current
      const el = panelRef.current
      if (!anchorEl || !el) return
      const m = 8
      const ar = anchorEl.getBoundingClientRect()
      // 面板挂在工具栏下面，但横向跟着触发按钮走，并限制在工具栏（抽屉）里面：
      // 抽屉窄、面板比抽屉宽时，右对齐会把整块面板推到左边的主题树上（2026-12-30 用户截图）；
      // 这时把面板最大宽度收到抽屉宽度以内，再左右夹在抽屉里面
      let hostRect: DOMRect | null = null
      if (inset) {
        const host = anchorEl.closest('.detail-tools, .msg-tools, .drawer-head') as HTMLElement | null
        hostRect = (host ?? anchorEl).getBoundingClientRect()
        el.style.maxWidth = `${Math.max(180, Math.floor(hostRect.width - 8))}px`
        el.style.minWidth = '0px'
      }
      const pr = el.getBoundingClientRect()
      const w = pr.width
      const h = pr.height
      let left = 0
      let top = 0
      if (inset && hostRect) {
        top = hostRect.bottom + 2
        left = right ? ar.right - w : ar.left
        const minL = hostRect.left + 4
        const maxL = hostRect.right - 4 - w
        left = maxL >= minL ? Math.min(Math.max(left, minL), maxL) : minL
      } else {
        top = ar.bottom + 6
        left = right ? ar.right - w : ar.left
      }
      // 默认右对齐按钮；右对齐会超出窗口或靠到窗口外时，先试左对齐按钮，再不行就夹进窗口
      if (left < m || left + w > window.innerWidth - m) {
        const leftAligned = ar.left
        const rightAligned = ar.right - w
        if (leftAligned >= m && leftAligned + w <= window.innerWidth - m) left = leftAligned
        else if (rightAligned >= m && rightAligned + w <= window.innerWidth - m) left = rightAligned
        else left = Math.max(m, Math.min(window.innerWidth - m - w, leftAligned))
      }
      if (top + h > window.innerHeight - m) top = window.innerHeight - m - h
      if (top < m) top = m
      setPos((old) => {
        const next = { left: Math.round(left), top: Math.round(top) }
        return old && old.left === next.left && old.top === next.top ? old : next
      })
    }
    place()
    window.addEventListener('resize', place)
    window.addEventListener('scroll', place, true)
    return () => {
      window.removeEventListener('resize', place)
      window.removeEventListener('scroll', place, true)
    }
  }, [open, inset, right, width])
  return (
    <div className={'anchor' + (right && !inset ? ' pop-right' : '') + (inset ? ' pop-inset' : '')} ref={ref}>
      <button type="button" data-pop-toggle className={'btn' + (active ? ' is-active' : '') + (label ? '' : ' icon-btn') + (strong ? ' tool-strong' : '')} title={title} onClick={() => setOpen((o) => !o)}>
        {icon && <Icon name={icon} size={14} />}
        {label}
        {label && <Icon name="chevronDown" size={12} />}
      </button>
      {open &&
        createPortal(
          <div
            ref={panelRef}
            className="popover settings-pop popover-fixed"
            style={{ ...(width ? { width } : {}), left: pos?.left ?? 0, top: pos?.top ?? 0, visibility: pos ? 'visible' : 'hidden' }}
          >
            {children}
          </div>,
          document.body,
        )}
    </div>
  )
}

/** PanelBoundary 把每个面板圈起来：一个面板渲染出错时只坏那一块，给重试按钮，
 *  不把整个界面换成白屏（2026-12-13 健壮性）。 */
export class PanelBoundary extends Component<{ name: string; children: ReactNode }, { err: Error | null }> {
  state: { err: Error | null } = { err: null }

  static getDerivedStateFromError(err: Error) {
    return { err }
  }

  componentDidCatch(err: Error) {
    console.error('面板渲染出错：', this.props.name, err)
  }

  render() {
    if (this.state.err) {
      return (
        <div className="panel-error">
          <Icon name="warn" size={18} />
          <div className="muted small">{this.props.name}这一块渲染出错了：{String(this.state.err.message || this.state.err)}</div>
          <Button
            onClick={() => {
              this.setState({ err: null })
            }}
          >
            重试
          </Button>
          {/* 懒加载的 chunk 失败会被 React 缓存，重试同一个 lazy 元素不会重新下载：给一条整界面刷新的出路 */}
          <Button
            onClick={() => {
              window.location.reload()
            }}
          >
            刷新界面
          </Button>
        </div>
      )
    }
    return this.props.children
  }
}

/** ConfirmOptions 是一个确认框要说的内容。 */
export interface ConfirmOptions {
  title: string
  /** 正文，可以说清楚做了会发生什么。 */
  body: ReactNode
  /** 确认按钮上的文字，默认是“确定”。 */
  ok?: string
  /** 做了就收不回来的操作：确认按钮是红色的。 */
  danger?: boolean
}

// 全局只有一个确认框（见 ConfirmHost），它把自己的实现登记在这里
let confirmImpl: ((o: ConfirmOptions) => Promise<boolean>) | null = null

/** askConfirm 弹出一个确认框，等用户点了确定或者取消之后再返回点了哪个。界面上没有挂确认框时直接当作取消。 */
export function askConfirm(o: ConfirmOptions): Promise<boolean> {
  return confirmImpl ? confirmImpl(o) : Promise.resolve(false)
}

interface Pending {
  o: ConfirmOptions
  done: (ok: boolean) => void
}

/** ConfirmHost 是整个界面共用的确认框。别的窗口里弹出的系统对话框又丑又会打断操作，换成这个：同一个时刻只显示一个，后来的排队。 */
export function ConfirmHost() {
  const [queue, setQueue] = useState<Pending[]>([])
  // 队列同时放在这里：下面收尾时要在改状态之外把结果告诉等着的那一方
  const pending = useRef<Pending[]>([])

  useEffect(() => {
    confirmImpl = (o) =>
      new Promise<boolean>((done) => {
        pending.current = [...pending.current, { o, done }]
        setQueue(pending.current)
      })
    return () => {
      confirmImpl = null
    }
  }, [])

  // 按顺序一个一个来
  const finish = (ok: boolean) => {
    const [head, ...rest] = pending.current
    pending.current = rest
    setQueue(rest)
    head?.done(ok)
  }
  const cur = queue[0]
  // hook 必须写在提前 return 的前面：确认框没弹出时也要调到它，不然弹出时比上次多一个 hook，React 直接报 #310 把界面换成错误页
  const drag = useDraggable()
  if (!cur) return null
  const close = () => finish(false)
  return (
    <div
      className="modal-mask"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !drag.wasDragging()) close()
      }}
    >
      <div className="modal confirm" style={{ width: 460, ...drag.style }}>
        <div className="confirm-main" onMouseDown={drag.onMouseDown} style={{ cursor: 'move' }}>
          <span className={'confirm-icon' + (cur.o.danger ? ' is-danger' : '')}>
            <Icon name={cur.o.danger ? 'warn' : 'help'} size={20} />
          </span>
          <div className="confirm-text">
            <div className="confirm-title">{cur.o.title}</div>
            <div className="confirm-body">{cur.o.body}</div>
          </div>
        </div>
        <div className="confirm-foot">
          <Button onClick={close}>取消</Button>
          <Button kind={cur.o.danger ? 'danger-solid' : 'primary'} onClick={() => finish(true)}>
            {cur.o.ok ?? '确定'}
          </Button>
        </div>
      </div>
    </div>
  )
}

/** SideModal 是一种左边带分类导航的对话框：左边一列是分类，右边是选中的那一类的内容。设置、采集过滤这类项目多的窗口用它，
 *  一屏只看一类，边距也能放宽。nav 是分类，value 是选中的那个，foot 是最下面一行按钮。
 *  和 Modal 一样可以拖着改大小，大小记在本机；sizeKey 用来说明这是哪个窗口，不填时用标题。 */
export function SideModal<T extends string>({
  title,
  nav,
  value,
  onChange,
  onClose,
  width = 820,
  sizeKey,
  foot,
  children,
}: {
  title: string
  nav: { value: T; label: string; icon?: string; tone?: string }[]
  value: T
  onChange: (v: T) => void
  onClose: () => void
  width?: number
  sizeKey?: string
  foot?: ReactNode
  children: ReactNode
}) {
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      // 下拉列表开着的时候 Esc 是给下拉框的（收起列表），不要顺手把弹框也关掉
      if (e.key === 'Escape' && !document.querySelector('.select.is-open') && (e.target as HTMLElement).tagName !== 'SELECT') onClose()
    }
    document.addEventListener('keydown', key)
    return () => document.removeEventListener('keydown', key)
  }, [onClose])
  const drag = useDraggable()
  const size = useResizable(sizeKey ?? 'title:' + title, width)
  // 左边导航列的宽度能拖（2026-12-11 用户：弹出框内的分栏的左右边界也要能修改），每个窗口各记各的
  const split = useSplit('sideNav:' + (sizeKey ?? title), 150, 110, 320, 420)

  return (
    <div
      className="modal-mask"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !drag.wasDragging()) onClose()
      }}
    >
      <div className="modal side-modal is-resizable" ref={size.ref} style={{ ...size.style, ...drag.style }}>
        <div className="modal-head" onMouseDown={drag.onMouseDown} style={{ cursor: 'move' }}>
          <span>{title}</span>
          <IconButton className="is-close" icon="close" title="关闭" onClick={onClose} />
        </div>
        <div className="side-body">
          <nav className="side-nav" style={split.style}>
            {nav.map((n) => (
              <button key={n.value} type="button" className={'side-nav-item' + (n.value === value ? ' is-active' : '')} data-tone={n.tone} onClick={() => onChange(n.value)}>
                {n.icon && <Icon name={n.icon} size={15} />}
                {n.label}
              </button>
            ))}
          </nav>
          <SplitHandle onStart={split.start} onReset={split.reset} />
          <div className="side-content">{children}</div>
        </div>
        {foot && <div className="dialog-foot">{foot}</div>}
        <ResizeGrip onStart={size.start} onReset={size.reset} />
      </div>
    </div>
  )
}
