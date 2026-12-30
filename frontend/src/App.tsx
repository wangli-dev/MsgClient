// 程序的主界面：顶栏（兼作窗口的标题栏、页签在这里），下面是一个页签都没打开时的连接列表页，或者当前页签的会话页面。
import { Suspense, lazy, useEffect, useRef, useState } from 'react'
import { Events, System, Window } from '@wailsio/runtime'
import { CaptionButtons } from './components/CaptionButtons'
import { PanelBoundary } from './components/ui'
const ConnectionDialog = lazy(() => import('./components/ConnectionDialog').then((m) => ({ default: m.ConnectionDialog })))
import { ConnPopover } from './components/ConnPopover'
import { HomeView } from './components/HomeView'
const SettingsDialog = lazy(() => import('./components/SettingsDialog').then((m) => ({ default: m.SettingsDialog })))
import { SessionView } from './components/SessionView'
import { UpdateButton } from './components/UpdateButton'
// AI 助手的面板只在打开时才加载
const AiPanel = lazy(() => import('./components/AiPanel').then((m) => ({ default: m.AiPanel })))
import { AiEntry } from './components/AiEntry'
const SpecDialog = lazy(() => import('./components/SpecDialog').then((m) => ({ default: m.SpecDialog })))
import { ConnHoverCard } from './components/ConnectionList'
import { Icon } from './components/Icon'
import { askConfirm, ConfirmHost, HoverCard, IconButton, useHoverAnchor } from './components/ui'
import { fmtBytes, fmtNum, fmtRate } from './format'
import { svc } from './api'
import { focusSearch } from './search'
import { useStore, useUiInterval } from './store'
import type { Connection, Layout } from './types'
import { aliyunUser } from './types'

/** App 是整个界面。 */
export default function App() {
  const init = useStore((s) => s.init)
  const connections = useStore((s) => s.connections)
  const tabs = useStore((s) => s.tabs)
  const activeTab = useStore((s) => s.activeTab)
  const editing = useStore((s) => s.editing)
  const settingsOpen = useStore((s) => s.settingsOpen)
  const aiOpen = useStore((s) => s.aiOpen)
  const theme = useStore((s) => s.theme)
  const toasts = useStore((s) => s.toasts)
  const specDialog = useStore((s) => s.specDialog)
  const setActiveTab = useStore((s) => s.setActiveTab)
  const closeTab = useStore((s) => s.closeTab)
  const newTab = useStore((s) => s.newTab)
  const setTheme = useStore((s) => s.setTheme)
  const saveLayout = useStore((s) => s.saveLayout)
  const setEditing = useStore((s) => s.setEditing)
  const setSettingsOpen = useStore((s) => s.setSettingsOpen)
  const setSpecDialog = useStore((s) => s.setSpecDialog)
  const initDone = useStore((s) => s.initDone)
  const pendingRestore = useStore((s) => s.pendingRestore)
  const resolveRestore = useStore((s) => s.resolveRestore)
  const resumeTopic = useStore((s) => s.resumeTopic)
  const restoreAsked = useRef<object | null>(null)

  useEffect(() => {
    void init()
  }, [init])

  // 程序重新打开时：启动流程读到了上次关闭时的连接页签，弹框问用户要不要恢复（2026-12-28 用户）。
  // 放在 App 里用全局确认框，和别的确认框走同一个通道；弹一次就用 restoreAsked 记住，免得连接刷新时重复弹
  useEffect(() => {
    if (!pendingRestore || restoreAsked.current === pendingRestore) return
    restoreAsked.current = pendingRestore
    const conns = useStore.getState().connections
    const names = pendingRestore.tabs.map((t) => conns.find((c) => c.id === t.id)?.name || t.id)
    const shown = names.slice(0, 12).join('、') + (names.length > 12 ? ` 等 ${names.length} 条` : '')
    void askConfirm({
      title: '恢复上次关闭时的连接？',
      body: (
        <>
          上次关闭时打开了 {names.length} 条连接：{shown}。
          <br />
          点“恢复”会重新打开这些页签并连接；点“取消”从首页开始。
        </>
      ),
      ok: '恢复',
    }).then((ok) => void resolveRestore(ok))
  }, [pendingRestore, resolveRestore])

  // 记下当前打开的连接页签（和每个页签选中的主题）：页签、当前页签或选中的主题变了就防抖写一次；
  // 关窗口时再立刻写一次。启动流程还没做完、或者正在问“要不要恢复”时不写，免得把刚读到的那份冲掉
  useEffect(() => {
    if (!initDone || pendingRestore) return
    const t = window.setTimeout(() => saveLastTabs(), 350)
    return () => window.clearTimeout(t)
  }, [initDone, pendingRestore, tabs, activeTab, resumeTopic, connections])
  useEffect(() => {
    const flush = () => saveLastTabs()
    window.addEventListener('pagehide', flush)
    window.addEventListener('beforeunload', flush)
    return () => {
      window.removeEventListener('pagehide', flush)
      window.removeEventListener('beforeunload', flush)
    }
  }, [])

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

  // Ctrl+W 关闭当前页签（2026-12-21 用户：支持 Ctrl+W 关闭页签）。在 window 的捕获阶段拦下来，
  // 不然 WebView2 会把它当成关闭窗口；没开页签时也拦着，只当没按，不把整个窗口关掉
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.shiftKey || e.altKey || e.key.toLowerCase() !== 'w') return
      e.preventDefault()
      e.stopPropagation()
      if (e.repeat) return
      const st = useStore.getState()
      if (st.activeTab) void st.closeTab(st.activeTab)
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
        {/* 页签栏右边原来有一小块“连接 几条连着/总数、页签几个”的概况：数字对使用没有帮助，去掉了（用户 2026-12-10） */}
        {tabs.length === 0 && <span className="spacer" />}
        {/* 新建连接的加号在会话页面最左边的图标栏上（连接图标下面）；一个页签都没打开时，连接列表自己的工具栏上有“新建连接” */}
        {/* 翻译规范是全局的（按主题匹配），入口放在顶栏：导入协议规范、管理规范库 */}
        {/* 有新版本时才出现的提示：点开可以下载、安装（2026-12-20 用户：自动检测新版本并在右上角提示） */}
        <UpdateButton />
        {/* AI 助手：右上角的按钮，开关贴着右边的一块面板（2026-12-20 用户） */}
        <AiEntry />
        <IconButton icon="translate" title="翻译规范：导入协议规范、管理规范库（按主题匹配，所有连接都生效）" onClick={() => setSpecDialog({ tab: 'library', nonce: Date.now() })} />
        <IconButton
          icon={theme === 'dark' ? 'sun' : 'moon'}
          title={theme === 'dark' ? '切换到浅色' : '切换到深色'}
          onClick={() => void setTheme(theme === 'dark' ? 'light' : 'dark')}
        />
        <IconButton icon="gear" title="设置" onClick={() => setSettingsOpen(true)} />
        {ownCaption && <CaptionButtons />}
      </header>

      {/* AI 助手的面板停在右边时主区域让出同样宽的一截：不然它会盖住右边一列的后半截 */}
      <div className={'main' + (aiOpen ? ' has-ai' : '')}>
        {active ? (
          <SessionView key={active.id} connId={active.id} />
        ) : (
          // 没有打开连接（一个页签都没有，或者当前是新建的空白页签）：左边照常是连接面板
          <HomeView key={activeTab ?? 'home'} />
        )}
      </div>

      <StatusBar />
      {editing && <PanelBoundary key="conn" name="编辑连接"><Suspense fallback={null}><ConnectionDialog key={editing.id || 'new'} conn={editing} onClose={() => setEditing(null)} /></Suspense></PanelBoundary>}
      {settingsOpen && <PanelBoundary key="settings" name="设置"><Suspense fallback={null}><SettingsDialog onClose={() => setSettingsOpen(false)} /></Suspense></PanelBoundary>}
      {aiOpen && <PanelBoundary key="ai" name="AI 助手"><Suspense fallback={null}><AiPanel /></Suspense></PanelBoundary>}
      {specDialog && <PanelBoundary key="spec" name="翻译规范"><Suspense fallback={null}><SpecDialog key={specDialog.nonce} initial={specDialog} onClose={() => setSpecDialog(null)} /></Suspense></PanelBoundary>}
      {/* 各处的确认框都由它来弹 */}
      <ConfirmHost />

      <div className="toasts">
        {toasts.map((t) => (
          <div key={t.id} className={'toast toast-' + t.kind}>
            <span className="toast-text">{t.text}</span>
            {t.action && (
              <button
                type="button"
                className="toast-action"
                onClick={() => {
                  t.action?.run()
                  useStore.getState().dismissToast(t.id)
                }}
              >
                {t.action.label}
              </button>
            )}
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
  // 连接页签上的小图标：连着的看最近有没有消息进来（有消息亮绿色，没有消息灰色）；
  // 连接中/重连中黄色，断开红色（2026-12-30 用户：有消息进来绿色、没有消息灰色、断开用断开的颜色，图标放到标签名称后面）
  const lastTraffic = useStore((s) => s.traffic[id] ?? 0)
  const [now, setNow] = useState(() => Date.now())
  const tick = useUiInterval(1000)
  useEffect(() => {
    if (lastTraffic > 0) setNow(Date.now())
  }, [lastTraffic])
  useEffect(() => {
    if (state !== 'connected' || tick === 0) return
    setNow(Date.now())
    const timer = window.setInterval(() => setNow(Date.now()), tick)
    return () => window.clearInterval(timer)
  }, [state, tick])
  const hasTraffic = state === 'connected' && lastTraffic > 0 && now - lastTraffic < 4000
  const dotState = state === 'connected' ? (hasTraffic ? 'connected' : 'idle') : state
  const dotTitle =
    state === 'connected' ? (hasTraffic ? '已连接，最近有消息进来' : '已连接，暂时没有新消息') : state === 'connecting' ? '连接中' : state === 'reconnecting' ? '重连中' : '已断开'
  return (
    <>
      <div className={'tab' + (active ? ' is-active' : '') + ` tab-${state}`} onClick={onPick} {...hover.bind}>
        <span className="tab-name ellipsis">{name}</span>
        {/* 状态小图标放在标签名称后面：绿=最近有消息进来，灰=连接着但没有消息，黄=连接中/重连中，红=断开。空白页签没有连接，不点灯 */}
        {conn && <i className={'tab-dot tab-dot-' + dotState} title={dotTitle} />}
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


/** saveLastTabs 把当前打开的连接页签和每个页签选中的主题写进桌面端配置，下次启动时据此问要不要恢复。 */
function saveLastTabs() {
  const s = useStore.getState()
  if (!s.initDone || s.pendingRestore) return
  const ids = s.tabs.filter((id) => s.connections.some((c) => c.id === id))
  void svc
    .SaveLastSession({
      tabs: ids.map((id) => ({ id, topic: s.resumeTopic[id] ?? '' })),
      active: s.activeTab && ids.includes(s.activeTab) ? s.activeTab : '',
      savedAt: Date.now(),
    })
    .catch(() => undefined)
}

/** 状态栏上显示的当前用户名：各协议取自己那份认证用户名，没填就不显示。 */
function connUser(c: Connection): string {
  switch (c.protocol) {
    case 'mqtt':
      return c.mqtt?.username ?? ''
    case 'aliyun':
      // 阿里云的用户名是按签名规则算出来的（Signature|AccessKey ID|实例 ID），连接里没有存这一项
      return aliyunUser(c)
    case 'kafka':
      return c.kafka?.username ?? ''
    case 'redis':
      return c.redis?.username ?? ''
    case 'rabbitmq':
      return c.rabbitmq?.username ?? ''
    case 'rocketmq':
      // accessKey 是 ACL 钥匙不是用户名，状态栏不拿它当用户显示
      return ''
    default:
      return ''
  }
}

/** 连接的接入点地址，按协议取第一个能写的字段，放在状态栏里一眼看到连的是哪。 */
function connAddr(c: Connection): string {
  switch (c.protocol) {
    case 'mqtt':
      return c.mqtt?.broker ?? ''
    case 'aliyun':
      // 阿里云的连接和 MQTT 存在同一个地方；原来漏了这一种，状态栏上协议名后面是空的（2026-12-17 用户：状态展示不全）
      return c.mqtt?.broker ?? ''
    case 'ws':
      return c.ws?.url ?? ''
    case 'kafka':
      return (c.kafka?.brokers ?? []).join(',')
    case 'redis':
      return c.redis?.address ?? ''
    case 'rabbitmq':
      return c.rabbitmq?.url ?? ''
    case 'rocketmq':
      return (c.rocketmq?.namesrv ?? []).join(',')
    case 'serial':
      return c.serial?.port ?? ''
    case 'modbus':
      return c.modbus?.address || c.modbus?.serial?.port || ''
    default:
      return ''
  }
}

/** StatusBar 是窗口底部的状态栏：当前页签的状态、接入点、订阅数、运行数据和错误信息。
 *  最左边原来还有“连接几条 · 在线几条”：这两个数对使用没有帮助，去掉了（用户 2026-12-10）。 */
function StatusBar() {
  const connections = useStore((s) => s.connections)
  const activeTab = useStore((s) => s.activeTab)
  const states = useStore((s) => s.sessionStates)
  const stats = useStore((s) => (activeTab ? s.sessionStats[activeTab] : undefined))
  const active = connections.find((c) => c.id === activeTab) ?? null
  const info = active ? states[active.id] : undefined
  const st = stats?.store
  const historyPct = st ? Math.max(st.budgetMsgs > 0 ? (st.usedMsgs / st.budgetMsgs) * 100 : 0, st.maxBytes > 0 ? (st.usedBytes / st.maxBytes) * 100 : 0) : 0
  const stateText = info?.state === 'connected' ? '已连接' : info?.state === 'connecting' ? '连接中' : info?.state === 'reconnecting' ? '重连中' : '已断开'
  return (
    <div className="statusbar">
      {active && (
        <>
          <span className="statusbar-item ellipsis" title={active.name}>
            {active.name}
          </span>
          <span className={'statusbar-item statusbar-state is-' + (info?.state ?? 'connecting')}>{stateText}</span>
          <span className="statusbar-sep" />
          <span className="statusbar-item mono ellipsis" title={`协议 ${active.protocol}，接入点 ${connAddr(active)}`}>
            {active.protocol} {connAddr(active)}
          </span>
          <span className="statusbar-item" title="这条连接保存的订阅数">订阅 {active.subscriptions?.length ?? 0}</span>
          {connUser(active) && (
            <span className="statusbar-item statusbar-user mono ellipsis" title={`当前用户名 ${connUser(active)}`}>用户 {connUser(active)}</span>
          )}
          {stats && (
            <>
              <span className="statusbar-item" title="最近一秒收到的消息数">速率 {fmtRate(stats.pipe?.rate ?? 0)}</span>
              <span className="statusbar-item" title="这条连接一共收到的消息数">收到 {fmtNum(stats.total ?? 0)}</span>
              <span className="statusbar-item" title="收到过消息的主题数">主题 {fmtNum(stats.leaves ?? 0)}</span>
              <span className="statusbar-item" title={`历史里存着 ${fmtNum(st?.usedMsgs ?? 0)} 条、${fmtBytes(st?.usedBytes ?? 0)}`}>历史 {Math.round(Math.min(100, historyPct))}%</span>
            </>
          )}
        </>
      )}
      <span className="spacer" />
      {info?.error && (
        <span className="statusbar-error ellipsis" title={info.error}>
          {info.error}
        </span>
      )}
      <UiMemoryItem />
    </div>
  )
}

/** UiMemoryItem 是状态栏最右边的“界面内存 + 重载界面”：界面（WebView2）的内存随界面干活慢慢涨，
 *  这里显示现在多少、给一个随时可点的“重载界面”把内存放掉（打开的页签和选中的主题会恢复）。
 *  窗口在后台时这里也写一句刷新已放慢/暂停（2026-12-15 用户：内存持续增长、给一个重启界面的按钮；后台自动优化内存）。 */
function UiMemoryItem() {
  const cadence = useStore((s) => s.uiCadence)
  const reloadUi = useStore((s) => s.reloadUi)
  const [mb, setMb] = useState(0)
  // 每 5 秒取一次；窗口在后台时跟着停（见 store 的 UiCadence）
  const every = useUiInterval(5000)
  useEffect(() => {
    if (every === 0) return
    let stopped = false
    const load = () => {
      void svc
        .UiMemoryMB()
        .then(([m, ok]) => {
          if (!stopped && ok) setMb(m)
        })
        .catch(() => undefined)
    }
    load()
    const timer = window.setInterval(load, every)
    return () => {
      stopped = true
      window.clearInterval(timer)
    }
  }, [every])
  const reload = async () => {
    const ok = await askConfirm({
      title: '重载界面',
      body: <>重载界面释放内存？打开的页签和每个页签选中的主题会恢复，正在收的消息不受影响；弹框里没保存的内容会丢。</>,
      ok: '重载',
    })
    if (ok) await reloadUi()
  }
  /** 释放内存：把界面各进程的工作集清掉（换出到页面文件），不重建页面、不丢任何现场。
   *  切走看别的窗口时程序自己也会做（见 SetUiCadence）；这里是给“现在就想腾一点”的人一个按钮。 */
  const trim = async () => {
    try {
      await svc.TrimUiMemory()
      // 清完立刻重新量一次，数字当场掉下来
      window.setTimeout(() => void svc.UiMemoryMB().then(([m, ok]) => ok && setMb(m)).catch(() => undefined), 400)
    } catch {
      // 量不成就算了，下次定时器还会再量
    }
  }
  const bg = cadence === 'slow' ? '刷新已放慢' : cadence === 'paused' ? '刷新已暂停' : ''
  return (
    <span className="statusbar-mem">
      {bg && (
        <span className="statusbar-item statusbar-bg" title="窗口不在前台：界面不再频繁取数和重画，各进程的工作集也已经清掉，内存不再随消息增长。点一下窗口回到前台就恢复，停着的这段时间的消息也会补回来">
          {bg}
        </span>
      )}
      {mb > 0 && (
        <span className="statusbar-item" title="界面进程（WebView2 各进程）现在占用的内存，专用工作集口径，和任务管理器一致">
          界面 {Math.round(mb)} MB
        </span>
      )}
      <button type="button" className="statusbar-reload" title="释放内存：把界面各进程的工作集换出到页面文件，内存当场降下来。不重建页面、不丢现场，回到界面时缺的页自己读回来" onClick={() => void trim()}>
        <Icon name="broom" size={11} />
        释放内存
      </button>
      <button type="button" className="statusbar-reload" title="重载界面：重新建一次页面，内存回到刚启动时的大小；打开的页签和选中的主题会恢复，正在收的消息不受影响" onClick={() => void reload()}>
        <Icon name="refresh" size={11} />
        重载界面
      </button>
    </span>
  )
}
