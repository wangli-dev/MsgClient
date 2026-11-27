// 程序的主界面：顶栏（兼作窗口的标题栏）、左侧连接列表和当前页签的内容。
import { useEffect } from 'react'
import { Events, System, Window } from '@wailsio/runtime'
import { CaptionButtons } from './components/CaptionButtons'
import { ConnectionDialog } from './components/ConnectionDialog'
import { ConnectionList } from './components/ConnectionList'
import { SettingsDialog } from './components/SettingsDialog'
import { SessionView } from './components/SessionView'
import { ConnectionIcon, IconButton } from './components/ui'
import { useStore } from './store'
import { LAYOUT_DEFAULTS, newConnection, panelSize, type Layout } from './types'

/** 会话状态的中文说法，用在页签的提示里。 */
const STATE_TEXT: Record<string, string> = {
  connecting: '连接中',
  connected: '已连接',
  reconnecting: '重连中',
  disconnected: '已断开',
}

/** App 是整个界面。 */
export default function App() {
  const init = useStore((s) => s.init)
  const connections = useStore((s) => s.connections)
  const tabs = useStore((s) => s.tabs)
  const activeTab = useStore((s) => s.activeTab)
  const sidebarOpen = useStore((s) => s.sidebarOpen)
  const sessionStates = useStore((s) => s.sessionStates)
  const editing = useStore((s) => s.editing)
  const settingsOpen = useStore((s) => s.settingsOpen)
  const theme = useStore((s) => s.theme)
  const toasts = useStore((s) => s.toasts)
  const settings = useStore((s) => s.settings)
  const toggleSidebar = useStore((s) => s.toggleSidebar)
  const setActiveTab = useStore((s) => s.setActiveTab)
  const closeTab = useStore((s) => s.closeTab)
  const openTab = useStore((s) => s.openTab)
  const setEditing = useStore((s) => s.setEditing)
  const setSettingsOpen = useStore((s) => s.setSettingsOpen)
  const setTheme = useStore((s) => s.setTheme)
  const saveLayout = useStore((s) => s.saveLayout)

  useEffect(() => {
    void init()
  }, [init])

  // 一个页签都没打开时，连接列表就是主界面
  const showSidebar = sidebarOpen || tabs.length === 0
  const active = connections.find((c) => c.id === activeTab) ?? null
  // 窗口有没有系统标题栏：Windows 和 Linux 上没有，窗口按钮由界面自己画；macOS 用系统自带的红黄绿按钮。
  // 运行库是在启动过程中才告知操作系统的，所以要每次渲染时取，不能在模块加载时算一次就定下来。
  const ownCaption = System.IsWindows() || System.IsLinux()
  const sidebarW = panelSize(settings?.layout?.sidebar, LAYOUT_DEFAULTS.sidebar, 240, 680)

  // 记住窗口的大小、位置和是不是最大化，下次打开时恢复。窗口移动、缩放、最大化或者还原之后记一次。
  // 拖动窗口的过程中事件一个接一个，所以等停稳一小会儿再读。
  // 最大化时窗口的大小和位置不是用户自己调的，这种时候只记“最大化”这一项。
  useEffect(() => {
    let timer = 0
    const remember = async () => {
      try {
        const [size, pos, maximised, minimised] = await Promise.all([Window.Size(), Window.Position(), Window.IsMaximised(), Window.IsMinimised()])
        // 最小化时窗口报的位置和大小不是用户自己调的，这种时候什么都不记
        if (minimised || pos.x <= -30000 || pos.y <= -30000) return
        const lay: Partial<Layout> = maximised
          ? { maximized: true }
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
        <button
          type="button"
          className={'btn btn-normal' + (showSidebar ? ' is-active' : '')}
          onClick={() => toggleSidebar()}
          disabled={tabs.length === 0}
          title="显示或隐藏连接列表"
        >
          连接列表
        </button>
        {/* 页签放在顶栏里，和浏览器一样，省出单独一行标签栏的高度 */}
        {tabs.length > 0 && (
          <div className="tabbar">
            {tabs.map((id) => {
              const c = connections.find((x) => x.id === id)
              const state = sessionStates[id]?.state ?? 'connecting'
              return (
                <div
                  key={id}
                  className={'tab' + (id === activeTab ? ' is-active' : '') + ` tab-${state}`}
                  onClick={() => setActiveTab(id)}
                  title={c ? `${c.name}\n${STATE_TEXT[state] ?? state}` : id}
                >
                  {c && <ConnectionIcon icon={c.icon} color={c.color} size={14} />}
                  <span className="tab-name ellipsis">{c?.name ?? id}</span>
                  <button
                    type="button"
                    className="tab-close"
                    title="关闭页签"
                    onClick={(e) => {
                      e.stopPropagation()
                      void closeTab(id)
                    }}
                  >
                    ×
                  </button>
                </div>
              )
            })}
          </div>
        )}
        {tabs.length === 0 && <span className="spacer" />}
        <IconButton icon="plus" title="新建连接" onClick={() => setEditing(newConnection())} />
        <IconButton
          icon={theme === 'dark' ? 'sun' : 'moon'}
          title={theme === 'dark' ? '切换到浅色' : '切换到深色'}
          onClick={() => void setTheme(theme === 'dark' ? 'light' : 'dark')}
        />
        <IconButton icon="gear" title="设置" onClick={() => setSettingsOpen(true)} />
        {ownCaption && <CaptionButtons />}
      </header>

      <div className="main">
        {showSidebar && (
          <>
            <aside className="sidebar" style={{ width: sidebarW }}>
              <ConnectionList />
            </aside>
            {/* 拖动这条可以调宽连接列表 */}
            <div
              className="vsplitter"
              onMouseDown={(e) => {
                e.preventDefault()
                const startX = e.clientX
                const startW = sidebarW
                const move = (ev: MouseEvent) => {
                  saveLayout({ sidebar: Math.min(680, Math.max(240, startW + ev.clientX - startX)) })
                }
                const up = () => {
                  window.removeEventListener('mousemove', move)
                  window.removeEventListener('mouseup', up)
                  document.body.classList.remove('is-resizing')
                }
                window.addEventListener('mousemove', move)
                window.addEventListener('mouseup', up)
                document.body.classList.add('is-resizing')
              }}
            />
          </>
        )}

        <section className="content">
          {active ? (
            <SessionView key={active.id} connId={active.id} />
          ) : (
            <div className="welcome">
              <div className="welcome-title">从左边选一个连接，双击打开</div>
              <div className="muted">还没有连接的话，点“新建连接”。支持 MQTT 3.1.1、MQTT 5.0、经 WebSocket 传输的 MQTT，以及通用 WebSocket 收发。</div>
              <div className="welcome-recent">
                {connections.slice(0, 6).map((c) => (
                  <button key={c.id} type="button" className="welcome-item" onClick={() => void openTab(c.id)}>
                    <ConnectionIcon icon={c.icon} color={c.color} size={16} />
                    {c.name}
                  </button>
                ))}
              </div>
            </div>
          )}
        </section>
      </div>

      {editing && <ConnectionDialog key={editing.id || 'new'} conn={editing} onClose={() => setEditing(null)} />}
      {settingsOpen && <SettingsDialog onClose={() => setSettingsOpen(false)} />}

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
