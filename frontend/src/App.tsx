// 程序的主界面：顶栏（兼作窗口的标题栏、页签在这里），下面是一个页签都没打开时的连接列表页，或者当前页签的会话页面。
import { useEffect } from 'react'
import { Events, System, Window } from '@wailsio/runtime'
import { CaptionButtons } from './components/CaptionButtons'
import { ConnectionDialog } from './components/ConnectionDialog'
import { ConnPopover } from './components/ConnPopover'
import { HomeView } from './components/HomeView'
import { SettingsDialog } from './components/SettingsDialog'
import { SessionView } from './components/SessionView'
import { ConnHoverCard } from './components/ConnectionList'
import { Icon } from './components/Icon'
import { ConfirmHost, HoverCard, IconButton, useHoverAnchor } from './components/ui'
import { focusSearch } from './search'
import { useStore } from './store'
import type { Layout } from './types'

/** App 是整个界面。 */
export default function App() {
  const init = useStore((s) => s.init)
  const connections = useStore((s) => s.connections)
  const tabs = useStore((s) => s.tabs)
  const activeTab = useStore((s) => s.activeTab)
  const editing = useStore((s) => s.editing)
  const settingsOpen = useStore((s) => s.settingsOpen)
  const theme = useStore((s) => s.theme)
  const toasts = useStore((s) => s.toasts)
  const setActiveTab = useStore((s) => s.setActiveTab)
  const closeTab = useStore((s) => s.closeTab)
  const newTab = useStore((s) => s.newTab)
  const setTheme = useStore((s) => s.setTheme)
  const saveLayout = useStore((s) => s.saveLayout)
  const setEditing = useStore((s) => s.setEditing)
  const setSettingsOpen = useStore((s) => s.setSettingsOpen)

  useEffect(() => {
    void init()
  }, [init])

  // Ctrl+F：把焦点送到当前面板的搜索框。面板里没有看得见的搜索框时，交给会话页面去展开主题抽屉
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.shiftKey || e.altKey || e.key.toLowerCase() !== 'f') return
      if (focusSearch()) {
        e.preventDefault()
        e.stopPropagation()
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [])

  // 窗口有没有系统标题栏：Windows 和 Linux 上没有，窗口按钮由界面自己画；macOS 用系统自带的红黄绿按钮。
  // 运行库是在启动过程中才告知操作系统的，所以要每次渲染时取，不能在模块加载时算一次就定下来。
  const ownCaption = System.IsWindows() || System.IsLinux()
  const active = connections.find((c) => c.id === activeTab) ?? null

  // 记住窗口的大小、位置和是不是最大化，下次打开时恢复。窗口移动、缩放、最大化或者还原之后记一次。
  // 拖动窗口的过程中事件一个接一个，所以等停稳一小会儿再读。
  // 最大化时窗口的大小和位置不是用户自己调的，普通窗口的大小和位置不动；这时记下“最大化”和窗口中心所在的点，
  // 下次打开时开在同一块屏幕上。
  useEffect(() => {
    let timer = 0
    const remember = async () => {
      try {
        const [size, pos, maximised, minimised] = await Promise.all([Window.Size(), Window.Position(), Window.IsMaximised(), Window.IsMinimised()])
        // 最小化时窗口报的位置和大小不是用户自己调的，这种时候什么都不记
        if (minimised || pos.x <= -30000 || pos.y <= -30000) return
        const lay: Partial<Layout> = maximised
          ? { maximized: true, maxCenterX: pos.x + Math.round(size.width / 2), maxCenterY: pos.y + Math.round(size.height / 2) }
          : { windowW: size.width, windowH: size.height, windowX: pos.x, windowY: pos.y, maximized: false }
        saveLayout(lay)
      } catch {
        // 运行库还没就绪，下一次事件再记
      }
    }
    const later = () => {
      window.clearTimeout(timer)
      timer = window.setTimeout(() => void remember(), 400)
    }
    const offs = ['common:WindowDidResize', 'common:WindowDidMove', 'common:WindowMaximise', 'common:WindowUnMaximise', 'common:WindowRestore'].map((name) =>
      Events.On(name, later),
    )
    return () => {
      window.clearTimeout(timer)
      for (const off of offs) off()
    }
  }, [saveLayout])

  return (
    <div className="app">
      <header
        className={'topbar' + (ownCaption ? '' : ' is-mac')}
        onDoubleClick={(e) => {
          // 双击顶栏的空白处最大化或还原，和普通窗口的标题栏一样；双击按钮和页签不算
          const target = e.target as HTMLElement
          if (e.target === e.currentTarget || target.classList.contains('tabbar') || target.classList.contains('spacer')) {
            void Window.ToggleMaximise()
          }
        }}
      >
        {/* 连接列表收进了页签栏：点这一下弹出整个连接列表（新建、分组、导入导出、双击打开都在里面），不再占一列 */}
        <ConnPopover />
        {tabs.length === 0 && (
          <>
            <span className="topbar-brand" />
            {/* 一个页签都没有时也能新建空白页签 */}
            <button type="button" className="tab-add" title="新建页签" onClick={newTab}>
              <Icon name="plus" size={13} />
            </button>
          </>
        )}
        {/* 页签放在顶栏里，和浏览器一样，省出单独一行标签栏的高度 */}
        {tabs.length > 0 && (
          <div className="tabbar">
            {tabs.map((id) => {
              const c = connections.find((x) => x.id === id)
              return <Tab key={id} id={id} name={c?.name ?? (id.startsWith('new:') ? '新建页签' : id)} icon={c?.icon ?? ''} color={c?.color ?? ''} active={id === activeTab} onPick={() => setActiveTab(id)} onClose={() => void closeTab(id)} />
            })}
            <button type="button" className="tab-add" title="新建页签" onClick={newTab}>
              <Icon name="plus" size={13} />
            </button>
          </div>
        )}
        {tabs.length === 0 && <span className="spacer" />}
        {/* 新建连接的加号在会话页面最左边的图标栏上（连接图标下面）；一个页签都没打开时，连接列表自己的工具栏上有“新建连接” */}
        <IconButton
          icon={theme === 'dark' ? 'sun' : 'moon'}
          title={theme === 'dark' ? '切换到浅色' : '切换到深色'}
          onClick={() => void setTheme(theme === 'dark' ? 'light' : 'dark')}
        />
        <IconButton icon="gear" title="设置" onClick={() => setSettingsOpen(true)} />
        {ownCaption && <CaptionButtons />}
      </header>

      <div className="main">
        {active ? (
          <SessionView key={active.id} connId={active.id} />
        ) : (
          // 没有打开连接（一个页签都没有，或者当前是新建的空白页签）：左边照常是连接面板
          <HomeView key={activeTab ?? 'home'} />
        )}
      </div>

      {editing && <ConnectionDialog key={editing.id || 'new'} conn={editing} onClose={() => setEditing(null)} />}
      {settingsOpen && <SettingsDialog onClose={() => setSettingsOpen(false)} />}
      {/* 各处的确认框都由它来弹 */}
      <ConfirmHost />

      <div className="toasts">
        {toasts.map((t) => (
          <div key={t.id} className={'toast toast-' + t.kind}>
            {t.text}
          </div>
        ))}
      </div>
    </div>
  )
}

interface TabProps {
  id: string
  name: string
  icon: string
  color: string
  active: boolean
  onPick: () => void
  onClose: () => void
}

/** Tab 是顶栏上的一个页签。鼠标停上去浮出这个连接的详情。 */
function Tab({ id, name, icon, color, active, onPick, onClose }: TabProps) {
  const state = useStore((s) => s.sessionStates[id]?.state ?? 'connecting')
  const hover = useHoverAnchor(120)
  const conn = useStore((s) => s.connections.find((c) => c.id === id))
  return (
    <>
      <div className={'tab' + (active ? ' is-active' : '') + ` tab-${state}`} onClick={onPick} {...hover.bind}>
        <span className="tab-name ellipsis">{name}</span>
        <button
          type="button"
          className="tab-close"
          title="关闭页签"
          onClick={(e) => {
            e.stopPropagation()
            onClose()
          }}
        >
          ×
        </button>
      </div>
      {conn && (
        // 卡片出现在页签下面。最左边的页签正对着会话页面的图标栏，卡片往右挪一点，别盖住图标栏最上面的几个按钮
        <HoverCard anchor={hover.anchor} placement="bottom" minLeft={60} onClose={hover.close} onKeep={hover.keep} width={380}>
          <ConnHoverCard conn={conn} state={state} />
        </HoverCard>
      )}
    </>
  )
}
