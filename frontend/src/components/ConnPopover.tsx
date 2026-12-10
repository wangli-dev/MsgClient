// 连接列表的弹出面板：挂在顶栏页签的右边，点一下按钮弹出整个连接列表（新建、分组、导入导出、右键菜单、拖动排序、悬浮卡片都在里面），
// 点外面或者按 Esc 收起。连接列表不再占一列，那一块的宽度让给主题树和消息。
// 首页上连接列表是固定摆着的（见 HomeView），那里的弹出面板不自动展开，免得同一个列表出现两份。
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { ConnectionList } from './ConnectionList'
import { Icon } from './Icon'
import { useDismiss } from './ui'
import { useStore } from '../store'

/** ConnPopover 是顶栏上“连接”按钮和它弹出的连接列表。 */
export function ConnPopover() {
  const [open, setOpen] = useState(false)
  // 现在显示的是不是首页（一个页签都没打开，或者当前是空白页签）。首页上连接列表固定摆在页面里，这里不自动弹出
  const atHome = useStore((s) => {
    const { tabs, activeTab, connections } = s
    return !connections.some((c) => c.id === activeTab) && tabs.every((t) => !connections.some((c) => c.id === t))
  })
  const anchorRef = useRef<HTMLDivElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  useDismiss(anchorRef, open, () => setOpen(false))

  // 从会话页面回到首页时把弹出的面板收起来：首页上已经有固定的一份了
  useEffect(() => {
    if (atHome) setOpen(false)
  }, [atHome])

  // 面板的高度：窗口高的时候多列几行，窗口矮的时候最多到窗口下边
  const [maxH, setMaxH] = useState(640)
  useLayoutEffect(() => {
    if (!open || atHome) return
    const update = () => {
      const btn = anchorRef.current?.getBoundingClientRect()
      setMaxH(Math.max(240, window.innerHeight - (btn?.bottom ?? 44) - 16))
    }
    update()
    window.addEventListener('resize', update)
    return () => window.removeEventListener('resize', update)
  }, [open, atHome])

  // 打开之后把焦点放到筛选框里，直接打字就能筛
  useEffect(() => {
    if (!open) return
    const t = window.setTimeout(() => panelRef.current?.querySelector<HTMLInputElement>('.conn-search input')?.focus(), 30)
    return () => window.clearTimeout(t)
  }, [open])

  return (
    <div className="conn-pop-anchor" ref={anchorRef}>
      <button
        type="button"
        data-pop-toggle=""
        className={'btn conn-pop-btn' + (open ? ' is-active' : '')}
        title={atHome ? '连接列表就摆在页面中间，双击一条连接打开它的会话' : '连接：打开、新建、整理连接。点这里弹出连接列表'}
        onClick={() => setOpen((o) => !o)}
      >
        <Icon name="link" size={14} />
        <span className="conn-pop-label">连接</span>
      </button>
      {open && !atHome && (
        <div className="conn-pop" ref={panelRef} style={{ maxHeight: maxH }}>
          <ConnectionList onBeforeOpen={() => setOpen(false)} />
        </div>
      )}
    </div>
  )
}
