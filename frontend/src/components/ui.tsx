// 几个通用的小控件。
import { useEffect, useLayoutEffect, useRef, useState, type ButtonHTMLAttributes, type ReactNode } from 'react'
import { Icon } from './Icon'

/** Button 是带统一外观的按钮。kind 决定强调程度，active 表示当前处于选中状态。 */
export function Button({
  kind = 'normal',
  active = false,
  icon,
  children,
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & { kind?: 'normal' | 'primary' | 'danger'; active?: boolean; icon?: string }) {
  return (
    <button type="button" className={`btn btn-${kind}${active ? ' is-active' : ''}`} {...rest}>
      {icon && <Icon name={icon} size={14} />}
      {children}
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
        {hint && <span className="field-hint">{hint}</span>}
      </span>
      {children}
    </label>
  )
}

/** FormSection 是设置窗口里的一组设置项，title 是组名。 */
export function FormSection({ title, note, children }: { title: string; note?: ReactNode; children: ReactNode }) {
  return (
    <div className="form-section">
      <div className="form-section-title">{title}</div>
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
    document.addEventListener('mousedown', down)
    document.addEventListener('keydown', key)
    window.addEventListener('blur', onClose)
    return () => {
      document.removeEventListener('mousedown', down)
      document.removeEventListener('keydown', key)
      window.removeEventListener('blur', onClose)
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

/** Modal 是居中的对话框，title 是标题，onClose 在点击遮罩、关闭按钮或者按 Esc 时调用。 */
export function Modal({ title, onClose, children, width = 640 }: { title: string; onClose: () => void; children: ReactNode; width?: number }) {
  // 按 Esc 关闭，和常见的对话框一样。下拉框展开着的时候 Esc 是给下拉框用的
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && (e.target as HTMLElement).tagName !== 'SELECT') onClose()
    }
    document.addEventListener('keydown', key)
    return () => document.removeEventListener('keydown', key)
  }, [onClose])

  return (
    <div
      className="modal-mask"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
    >
      <div className="modal" style={{ width }}>
        <div className="modal-head">
          <span>{title}</span>
          <IconButton icon="close" title="关闭" onClick={onClose} />
        </div>
        <div className="modal-body">{children}</div>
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
  items: { value: T; label: string; title?: string; disabled?: boolean }[]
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
        </button>
      ))}
    </div>
  )
}

/** Menu 是一个下拉菜单：label 是触发按钮上的文字，不填就只有一个图标，这时 title 用来说明它是什么；icon 是图标，
 * children 是菜单项。点了菜单项或者点了菜单外面，菜单就收起。 */
export function Menu({ icon, label, title, children }: { icon?: string; label?: string; title?: string; children: ReactNode }) {
  const ref = useRef<HTMLDetailsElement>(null)

  useEffect(() => {
    const close = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) ref.current.open = false
    }
    document.addEventListener('mousedown', close)
    return () => document.removeEventListener('mousedown', close)
  }, [])

  return (
    <details
      ref={ref}
      className={'menu' + (label ? '' : ' icon-only')}
      onClick={(e) => {
        if ((e.target as HTMLElement).closest('.menu-pop') && ref.current) ref.current.open = false
      }}
    >
      <summary className={'btn' + (label ? '' : ' icon-btn')} role="button" title={title} onMouseDown={(e) => e.preventDefault()}>
        {icon && <Icon name={icon} size={14} />}
        {label}
      </summary>
      <div className="menu-pop">{children}</div>
    </details>
  )
}

/** ConnectionIcon 是连接的图标，按连接设置的颜色着色。 */
export function ConnectionIcon({ icon, color, size = 16 }: { icon: string; color: string; size?: number }) {
  return <Icon name={icon || 'cloud'} size={size} style={{ color }} />
}

/** KvEditor 编辑“键: 值”列表，一行一条。 */
export function KvEditor({ value, onChange }: { value: { key: string; value: string }[]; onChange: (v: { key: string; value: string }[]) => void }) {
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
          />
          <input
            className="input"
            placeholder="值"
            value={kv.value}
            onChange={(e) => onChange(list.map((x, j) => (j === i ? { ...x, value: e.target.value } : x)))}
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
