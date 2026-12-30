// 全局状态：连接列表、页签、会话状态、各个会话开着哪些抽屉、弹窗和提示，以及界面布局的记住和恢复。
import { create } from 'zustand'
import { dropDraft, dropPayloads, errMsg, onEvent, svc } from './api'
import { applySyntaxColors } from './palette'
import { dropTree } from './tree'
import type { Connection, Layout, ProbeReport, ResumeState, SessionInfo, SessionStats, Settings, SpecMeta, UpdateInfo } from './types'

export type ToastKind = 'error' | 'info'

/** 一条提示消息。action 是跟在文字后面的小按钮（例如“打开文件夹”），有它时停留久一点。 */
export interface Toast {
  id: number
  text: string
  kind: ToastKind
  action?: { label: string; run: () => void }
}

/** 连接列表上一条测试结束的事件。 */
interface TestEvent {
  connId: string
  report: ProbeReport
}

/** 翻译规范窗口打开时的参数。规范是全局的，窗口只有一个，这些参数只认打开时的这一次。 */
export interface SpecDialogState {
  /** 打开时停在哪个页签：规范库、逐条编辑、给 AI 的规范说明。 */
  tab: 'library' | 'rules' | 'guide'
  /** 打开“逐条编辑”时先选中的规范。为空时桌面端按主题挑一份合适的。 */
  specId?: string
  /** 从哪条连接的详情里进来的（右键一个值选了“翻译这个字段”）：预先填上主题范围和字段，收集取值时也看这条连接的消息。 */
  connId?: string
  topic?: string
  field?: string
  /** 每次打开加一：窗口按它重建，上一次留下的编辑状态不会带到下一次。 */
  nonce: number
}

/** 右边一列里显示的内容。详情和统计跟着选中的主题走，客户端、录制和日志是针对整条连接的。 */
export type MainPane = 'detail' | 'stats' | 'clients' | 'record' | 'log'

/** 一个会话在界面上的状态：哪几列开着、右边一列显示什么。切到别的页签再切回来时照旧。 */
export interface SessionUi {
  /** 连接、主题、消息三个抽屉是不是开着。它们从左到右排在一起，可以同时开着。 */
  conn: boolean
  tree: boolean
  messages: boolean
  /** 右边一列（详情、统计、客户端、录制）是不是开着。关着时那里显示概览。 */
  main: boolean
  pane: MainPane
  /** 底部的发布抽屉是不是开着。 */
  publish: boolean
}

export interface StoreState {
  settings: Settings | null
  connections: Connection[]
  /** 打开的页签，按打开顺序。 */
  tabs: string[]
  activeTab: string | null
  /** 每个连接的会话状态。 */
  sessionStates: Record<string, SessionInfo>
  /** 每个连接最近一次收到消息的时间（毫秒时间戳，桌面端发来一次记一次）：页签上的小图标据此变绿 */
  traffic: Record<string, number>
  /** 每个打开的连接最近一次运行数据（速率、收到、存储占用）。会话页每秒取一次写进来，底部状态栏读它。 */
  sessionStats: Record<string, SessionStats>
  /** 每个打开的连接在界面上的状态：哪几列开着。 */
  sessionUi: Record<string, SessionUi>
  /** 界面内存超限自动重载之后要恢复的“选中的主题”：连接编号 → 主题。SessionView 挂上之后用一次（2026-12-14 用户） */
  resumeTopic: Record<string, string>
  /** 界面内存超限、用户闲下来（或者窗口在后台）时把界面重载一次 */
  reloadIfIdle: () => Promise<void>
  /** 重载界面释放内存（现场先记到桌面端，重新起来之后恢复页签和选中的主题）。状态栏的按钮和超限时都走它 */
  reloadUi: () => Promise<void>
  /** 界面重载之后：按桌面端记下的现场重新打开页签（见 restoreAfterReload 的注释）。返回有没有恢复现场 */
  restoreAfterReload: () => Promise<boolean>
  /** 程序重新打开时读到的、上次关闭时的连接页签：等着问用户要不要恢复，问完清空 */
  pendingRestore: ResumeState | null
  /** 启动流程做完了没有：保存“上次关闭时的页签”要等它做完，免得把刚读到的那份冲掉 */
  initDone: boolean
  /** 回答启动时“是否恢复上次关闭时的连接”：恢复就重新打开那些页签并连接，不恢复就从首页开始 */
  resolveRestore: (ok: boolean) => Promise<void>
  reloaded: boolean
  /** 界面刷新的节拍（见 UiCadence）：窗口不在前台时放慢或停掉，回到前台照常（2026-12-15 用户） */
  uiCadence: UiCadence
  /** 每个连接是不是正在录制。录制页和图标栏上的红点都看它。 */
  recording: Record<string, boolean>
  /** 每个连接的消息被清空过几次。清空之后消息列表、详情都要跟着重来，它们看着这个数字。 */
  clears: Record<string, number>
  /** 各连接被“清理”弹框清过东西（发送历史、日志）的次数。发送面板和日志面板看着它重新取一遍 */
  cleaned: Record<string, number>
  /** 正在测试的连接，以桌面端发来的开始和结束事件为准。 */
  testing: Record<string, boolean>
  /** 每个“连接:主题”现在有没有统计结果。统计页签上的小圆点看它。 */
  statsReady: Record<string, boolean>
  /** 规范库里的全部翻译规范。规范是全局的，按主题匹配，哪条连接用哪几份记在连接的 specs 里。 */
  specList: SpecMeta[]
  /** 规范库里有文件读不出来时桌面端给回的说明，没有时为空。规范窗口里显示。 */
  specProblem: string
  /** 规范库变过几次（导入、删除、停用、逐条保存都会加一）。详情按它决定要不要重新取这个主题的翻译。 */
  specStamp: number
  /** 翻译规范窗口开着时的参数，为空表示没开。 */
  specDialog: SpecDialogState | null
  /** 刚保存的一条新连接：连接列表要选中它并滚到看得见的位置（2026-12-16 用户：保存的连接在连接列表找不到）。
   *  nonce 每次都变，同一条连接连着保存两次也会再滚一次 */
  revealConn: { id: string; nonce: number } | null
  /** 正在新建或编辑的连接，为空表示没有打开编辑窗口。 */
  editing: Connection | null
  settingsOpen: boolean
  /** 打开设置窗口时先停在哪一页（空表示默认的外观页）；由 openSettings(page) 设 */
  settingsOpenPage: string
  /** AI 助手的面板开着没有（顶栏右边的按钮开关它）。 */
  aiOpen: boolean
  /** AI 助手的设置存过几次：面板看着它重新取供应商、本地 agent 和默认模型。 */
  aiConfigStamp: number
  /** “打开设置并停在 AI 助手那一页”按过几次：设置窗口每次打开时看它一眼。 */
  aiSettingsNonce: number
  /** 打开设置窗口并停到指定页（例如消息列表的“更多显示设置”）。 */
  openSettings: (page: string) => void
  /** 界面实际使用的主题，system 会按系统设置换算成 dark 或 light。 */
  theme: 'dark' | 'light'
  /** 布局密度，设置里的 density 换算好的：compact 紧凑，cozy 宽松。在设置窗口里预览时也会跟着变 */
  density: 'compact' | 'cozy'
  /** 配色主题（设置里的 palette，没填按 blue）。在设置窗口里预览时也会跟着变 */
  palette: string
  toasts: Toast[]
  /** 新版本检测的状态（见 internal/app/update.go）：顶栏的“新版本”提示和设置里的“关于与更新”都用它。 */
  update: UpdateInfo | null

  init: () => Promise<void>
  refreshConnections: () => Promise<void>
  /** 重新读一遍规范库。 */
  refreshSpecs: () => Promise<void>
  /** 规范库变了（或者某几条连接改了用哪几份规范）：重新读一遍规范库，给详情、统计发个信号让它们重新取这个主题的翻译，
   *  并让打开着的连接把消息列表重新取一遍（历史消息的翻译已经按新规范重算过，列表手里的是旧的）。
   *  connIds 是受影响的连接；不填表示所有打开着的连接。 */
  bumpSpec: (connIds?: string[]) => Promise<void>
  /** 打开（或者关掉）翻译规范窗口。 */
  setSpecDialog: (next: SpecDialogState | null) => void
  /** 让连接列表选中并滚到这条连接。 */
  revealConnection: (id: string) => void
  applyTheme: () => void
  /** 设置窗口里选了配色主题、布局密度时先换给用户看，不动保存着的设置 */
  previewLook: (patch: { palette?: string; density?: string; uiFont?: string; uiFontSize?: number }) => void
  setTheme: (theme: string) => Promise<void>
  openTab: (id: string) => Promise<void>
  /** 新建一个空白页签：页签里是连接列表，双击一条连接就在这个页签里打开。 */
  newTab: () => void
  closeTab: (id: string) => Promise<void>
  setActiveTab: (id: string) => void
  setEditing: (conn: Connection | null) => void
  setSettingsOpen: (open: boolean) => void
  setAiOpen: (open: boolean) => void
  /** 打开设置窗口，停在“AI 助手”那一页。 */
  openAiSettings: () => void
  /** AI 助手的设置存过了：让面板重新取一遍。 */
  bumpAiConfig: () => void
  toast: (text: string, kind?: ToastKind, action?: Toast['action']) => void
  /** 收起一条提示（点了提示上的动作按钮之后用）。 */
  dismissToast: (id: number) => void
  /** 开始或取消一条连接的测试。 */
  toggleTest: (id: string) => Promise<void>
  /** 记住界面某个部分的大小或位置。界面会频繁调用，真正写盘的地方做了延后。 */
  saveLayout: (patch: Partial<Layout>) => void
  /** 按给定的顺序重新排列连接列表。 */
  reorderConnections: (ids: string[]) => Promise<void>
  /** 取一个会话的界面状态。还没打开过的，按上次记住的样子给默认值。 */
  uiOf: (id: string) => SessionUi
  /** 改一个会话的界面状态。各个抽屉、右边一列和发布抽屉开没关、右边显示哪一页，都会记下来，以后新打开的连接照这个来。 */
  setUi: (id: string, patch: Partial<SessionUi>) => void
  /** 记下某个连接现在是不是在录制。值没变的时候什么都不做，不触发重画。 */
  markRecording: (id: string, on: boolean) => void
  /** 记下一个“连接:主题”有没有统计结果。 */
  markStats: (key: string, on: boolean) => void
  /** 改一项全局设置：界面立刻按新的来，然后存盘。 */
  saveSettings: (patch: Partial<Settings>) => Promise<void>
  /** 整份设置换掉（设置弹框保存之后），后台刷新的节拍按新设置马上重算 */
  setSettings: (st: Settings) => void
}

let toastSeq = 0
// 设置存到第几次了、存盘排队到哪了：见 saveSettings
let settingsSeq = 0
let settingsChain: Promise<void> = Promise.resolve()
// 空白页签的编号。页签里没有连接，用 new: 开头的编号和连接编号区分开
let newTabSeq = 0

/** 界面轮询间隔：设置里的值为下限；流量大时自动放慢（2026-12-13 用户：性能优先）。
 *  每秒几十条时还按 250ms 重画，界面进程的分配和重画量翻倍、内存跟着涨；放慢到 500ms/1s 人眼看不出差别。 */
export function useRefreshMs(connId: string): number {
  const base = useStore((s) => s.settings?.uiRefreshMs ?? 250)
  const rate = useStore((s) => s.sessionStats[connId]?.pipe.rate ?? 0)
  if (rate >= 30) return Math.max(base, 1000)
  if (rate >= 10) return Math.max(base, 500)
  return base
}

/** 把 system 换算成实际主题。 */
function resolveTheme(theme: string): 'dark' | 'light' {
  if (theme === 'light') return 'light'
  if (theme === 'dark') return 'dark'
  return window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark'
}

let removeListeners: (() => void)[] = []

// 布局大小在拖动的过程中每一帧都会变，攒一小段时间再写盘
let layoutTimer = 0
let layoutDraft: Partial<Layout> | null = null

/** 按上次的布局给一个会话的界面状态定默认值：连接和主题抽屉默认开着；消息抽屉耗性能，默认关着，上回开着就还开着；
 *  右边一列和发布抽屉上回开着就还开着，右边显示上回看的那一页。 */
export function defaultUi(layout: Layout | undefined): SessionUi {
  const pane = (layout?.pane ?? '') as MainPane
  return { conn: !layout?.connClosed, tree: !layout?.treeClosed, messages: !!layout?.messagesOpen, main: !layout?.detailClosed, pane: pane === 'stats' || pane === 'clients' || pane === 'record' || pane === 'log' ? pane : 'detail', publish: !layout?.publishClosed }
}

/** 界面刷新的节拍（2026-12-15 用户：页面不聚焦时不处理前端页面渲染，聚焦使用时持续渲染）。
 *  active：窗口在前台，照设置的间隔刷新；slow：窗口看得见但没有焦点，放慢到 UI_SLOW_MS 一次；
 *  paused：最小化（隐藏）了，或者离开超过 UI_AWAY_MS 还没有回来，界面完全不再取数和重画。
 *  渲染进程的内存是跟着界面干的活涨的（每秒几次取数、文字更新都是要等内核回收的垃圾），所以不在前台时不干活就不会涨。
 *  桌面端的会话不受影响，消息照收；回到前台后各处接着取，消息列表先把最新的一页并进来。 */
export type UiCadence = 'active' | 'slow' | 'paused'

/** 后台（看得见、没有焦点）时两次刷新之间至少隔这么久。 */
export const UI_SLOW_MS = 2000
/** 离开这么久还没有回来，界面彻底停掉刷新。 */
export const UI_AWAY_MS = 5 * 60 * 1000

/** 界面定时刷新用的间隔：前台是 base，后台放慢，停了是 0（调用处拿到 0 就不起定时器）。 */
export function useUiInterval(base: number): number {
  const cadence = useStore((st) => st.uiCadence)
  if (cadence === 'paused') return 0
  return cadence === 'slow' ? Math.max(base, UI_SLOW_MS) : base
}

/** 上一次鼠标或键盘操作的时刻。界面内存超限的重载只在用户闲下来之后做，免得打断正在看的东西 */
let lastInputAt = Date.now()

/** 界面刷新的节拍按窗口焦点和可见性算（见 UiCadence）。装在 window 上，页面里只有一份 */
let awayTimer = 0
let cadenceInstalled = false

/** 重新算一次节拍：前台 active、看得见没焦点 slow（离开 5 分钟以上暂停）、最小化或设置成“切走就停”时 paused。 */
export function computeCadence() {
  window.clearTimeout(awayTimer)
  // 后台自动优化内存关掉时一直照常刷新
  if (useStore.getState().settings?.bgOptimize === false) {
    applyCadence('active')
    return
  }
  const mode = useStore.getState().settings?.bgMode || 'slow'
  // 最小化、被别的窗口完全挡住：内核把页面标成隐藏，这时直接停
  if (document.visibilityState === 'hidden') {
    applyCadence('paused')
    return
  }
  if (document.hasFocus()) {
    applyCadence('active')
    return
  }
  if (mode === 'pause') {
    applyCadence('paused')
    return
  }
  applyCadence('slow')
  // 离开久了还没有回来：彻底停掉。中途回来过（焦点、可见性变了）会重算，这个定时器就被清掉了
  awayTimer = window.setTimeout(() => {
    awayTimer = 0
    if (document.hasFocus() || document.visibilityState !== 'visible') return
    applyCadence('paused')
  }, UI_AWAY_MS)
}

/** 记下新的节拍，并在变了的时候告诉桌面端：不在前台时它会顺手把界面各进程的工作集清掉（见 SetUiCadence），
 *  把物理内存还给系统。没变就不必再调一次（切窗口时这个函数会连调好几次）。 */
function applyCadence(next: UiCadence) {
  const prev = useStore.getState().uiCadence
  if (prev === next) return
  useStore.setState({ uiCadence: next })
  void svc.SetUiCadence(next).catch(() => undefined)
}

/** 装上焦点、可见性的监听（页面里只装一次）。 */
function installCadenceWatcher() {
  if (cadenceInstalled) return
  cadenceInstalled = true
  window.addEventListener('focus', computeCadence)
  window.addEventListener('blur', computeCadence)
  document.addEventListener('visibilitychange', computeCadence)
}

/** 多久没操作算闲下来。界面在空闲时重载，看消息的人不会被突然闪一下 */
const RELOAD_IDLE_MS = 5 * 60 * 1000

/** restoreTabs 按记下的现场重新打开连接页签（界面重载后的恢复和启动时用户点“恢复”共用）。
 *  state.tabs 里已经被删掉的连接不打开；选中的主题记在 resumeTopic 里，页签挂上之后主题树自己去选中。 */
async function restoreTabs(state: ResumeState) {
  const tabs = (state.tabs ?? []).filter((t) => useStore.getState().connections.some((c) => c.id === t.id))
  if (tabs.length === 0) return
  const resumeTopic: Record<string, string> = {}
  for (const t of tabs) if (t.topic) resumeTopic[t.id] = t.topic
  useStore.setState({ resumeTopic })
  for (const t of tabs) await useStore.getState().openTab(t.id)
  const active = state.active && tabs.some((t) => t.id === state.active) ? state.active : tabs[tabs.length - 1].id
  useStore.setState({ activeTab: active })
}

export const useStore = create<StoreState>((set, get) => ({
  settings: null,
  connections: [],
  tabs: [],
  activeTab: null,
  sessionStates: {},
  traffic: {},
  sessionStats: {},
  sessionUi: {},
  resumeTopic: {},
  pendingRestore: null,
  initDone: false,
  reloaded: false,
  uiCadence: 'active',
  recording: {},
  clears: {},
  cleaned: {},
  testing: {},
  statsReady: {},
  specList: [],
  specProblem: '',
  specStamp: 0,
  specDialog: null,
  revealConn: null,
  editing: null,
  settingsOpen: false,
  settingsOpenPage: '',
  aiOpen: false,
  aiConfigStamp: 0,
  aiSettingsNonce: 0,
  theme: 'dark',
  density: 'cozy',
  palette: 'blue',
  toasts: [],
  update: null,

  init: async () => {
    // 这里原来每分钟调一次 gc()：实测它只清垃圾，V8 已经占着的内存和进程占用都不降（2026-12-14），
    // 而且“每分钟整堆回收”这个定时器本身每分钟多一次停顿。界面进程的内存现在靠浏览器的启动参数管（main.go memoryArgs）。
    try {
      set({ settings: await svc.GetSettings() })
    } catch (e) {
      get().toast(`读取设置失败：${errMsg(e)}`, 'error')
    }
    get().applyTheme()
    await Promise.all([get().refreshConnections(), get().refreshSpecs()])
    // 启动流程只在第一次 init 时做：设置窗口保存后会再调一次 init 刷新设置，不能每次都弹“恢复上次关闭时的连接”
    // （2026-12-28 用户：设置点保存怎么弹这个窗）。界面重载时 initDone 也是假，照常先走 restoreAfterReload
    if (!get().initDone) {
      const restored = await get().restoreAfterReload()
      if (!restored) {
        // 程序重新打开（不是界面内存超限重载）：读上次关闭时落盘的连接页签，有就弹框问要不要恢复
        try {
          const last = await svc.GetLastSession()
          const tabs = (last?.tabs ?? []).filter((t) => get().connections.some((c) => c.id === t.id))
          if (tabs.length > 0) set({ pendingRestore: { tabs, active: last.active ?? '', savedAt: last.savedAt ?? 0 } })
        } catch {
          // 读不到就不提示，照常从首页开始
        }
      }
    }
    set({ initDone: true })
    if (removeListeners.length > 0) return
    // 监听桌面端推来的会话状态和连接测试的开始、结束
    onEvent<SessionInfo>('session:state', (info) =>
      set((s) => ({ sessionStates: { ...s.sessionStates, [info.connId]: info } })),
    )
    onEvent<string>('session:traffic', (connId) => set((s) => ({ traffic: { ...s.traffic, [connId]: Date.now() } }))),
    onEvent<{ connId: string; node: number }>('session:clear', (ev) =>
      set((s) => ({ clears: { ...s.clears, [ev.connId]: (s.clears[ev.connId] ?? 0) + 1 } })),
    )
    onEvent<string>('connection:teststart', (connId) => set((s) => ({ testing: { ...s.testing, [connId]: true } })))
    onEvent<TestEvent>('connection:test', (ev) => {
      set((s) => {
        const testing = { ...s.testing }
        delete testing[ev.connId]
        return { testing }
      })
      void get().refreshConnections()
    })
    // 跟随系统主题时，系统切换了也要跟着变
    const media = window.matchMedia('(prefers-color-scheme: light)')
    const onSchemeChange = () => get().applyTheme()
    media.addEventListener('change', onSchemeChange)
    removeListeners = [() => media.removeEventListener('change', onSchemeChange)]
    // 界面内存超过上限：桌面端每半分钟提醒一次，这里看用户是不是有一阵没操作了，闲下来才真的重载
    onEvent<number>('ui:memlimit', () => void get().reloadIfIdle())
    const bumpInput = () => {
      lastInputAt = Date.now()
    }
    window.addEventListener('pointerdown', bumpInput, true)
    window.addEventListener('keydown', bumpInput, true)
    window.addEventListener('wheel', bumpInput, { capture: true, passive: true })
    removeListeners.push(
      () => window.removeEventListener('pointerdown', bumpInput, true),
      () => window.removeEventListener('keydown', bumpInput, true),
      () => window.removeEventListener('wheel', bumpInput, true),
    )
    // 窗口在不在前台：按焦点和可见性重算界面刷新的节拍（见 UiCadence）。
    // 用模块级的函数：设置弹框里改了“后台自动优化内存 / 后台时”也要马上按新设置重算（见 setSettings）
    installCadenceWatcher()
    computeCadence()
  },

  /** 界面内存超限自动重载之后：把重载前打开的页签重新打开、选中的主题记下来，各页签挂上之后自己选中它。
   *  返回有没有恢复（没有时启动流程才去检查“上次关闭时的连接”的提示）。 */
  restoreAfterReload: async () => {
    let state
    try {
      state = await svc.GetResume()
    } catch {
      return false
    }
    const tabs = (state?.tabs ?? []).filter((t) => get().connections.some((c) => c.id === t.id))
    if (tabs.length === 0) return false
    await restoreTabs({ tabs, active: state.active ?? '', savedAt: state.savedAt ?? 0 })
    set({ reloaded: true })
    get().toast('界面内存超过了上限，刚才在你空闲时自动重载了一次：打开的页签和选中的主题已经恢复')
    return true
  },

  resolveRestore: async (ok) => {
    const pending = get().pendingRestore
    if (!pending) return
    set({ pendingRestore: null })
    if (ok) await restoreTabs(pending)
  },

  reloadIfIdle: async () => {
    // 窗口在前台、用户正在操作时先不打断：桌面端每半分钟还会再提醒，等人闲下来（RELOAD_IDLE_MS 没有鼠标键盘操作）再重载。
    // 窗口在后台（没有焦点、最小化了）时不等：反正没人看着，直接重载把内存放掉（后台自动优化内存，2026-12-15 用户）
    if (get().uiCadence === 'active' && Date.now() - lastInputAt < RELOAD_IDLE_MS) return
    await get().reloadUi()
  },

  reloadUi: async () => {
    // 先把现场（页签和每个页签选中的主题）记到桌面端，重载回来按它恢复；重载不影响桌面端收消息
    const s = get()
    try {
      await svc.SaveResume({ tabs: s.tabs.map((id) => ({ id, topic: s.resumeTopic[id] ?? '' })), active: s.activeTab ?? '', savedAt: Date.now() })
    } catch {
      return
    }
    window.location.reload()
  },

  refreshConnections: async () => {
    try {
      const list = await svc.ListConnections()
      set({ connections: list ?? [] })
    } catch (e) {
      get().toast(`读取连接列表失败：${errMsg(e)}`, 'error')
    }
  },

  refreshSpecs: async () => {
    try {
      const lib = await svc.ListSpecs()
      set({ specList: lib?.specs ?? [], specProblem: lib?.problem ?? '' })
    } catch (e) {
      get().toast(`读取翻译规范失败：${errMsg(e)}`, 'error')
    }
  },

  bumpSpec: async (connIds) => {
    set((s) => {
      // 借用“消息被清空”的那个信号让消息列表从头重取；它只在列表和详情里起作用，不会真的清掉消息
      const affected = connIds ?? s.tabs.filter((t) => s.connections.some((c) => c.id === t))
      const clears = { ...s.clears }
      for (const id of affected) clears[id] = (clears[id] ?? 0) + 1
      return { specStamp: s.specStamp + 1, clears }
    })
    await get().refreshSpecs()
  },

  setSpecDialog: (next) => set({ specDialog: next }),
  revealConnection: (id) => set({ revealConn: { id, nonce: Date.now() } }),

  applyTheme: () => {
    const st = get().settings
    const theme = resolveTheme(st?.theme ?? 'system')
    document.documentElement.dataset.theme = theme
    // 界面字体和字号：字号是基准磅数，样式表里所有文字按它等比缩放；字体认识几种预设，其它的当作用户填的字体名
    const font = st?.uiFont ?? 'default'
    const family = font === 'default' ? '-apple-system' : font === 'yahei' ? "'Microsoft YaHei UI'" : font === 'simhei' ? 'SimHei' : font === 'kai' ? 'KaiTi' : `"${font}"`
    document.documentElement.style.setProperty('--ui-font', family)
    // 字号没有存过（旧配置）或者非法时按 14 算，不能按 0 算——那样整个界面的文字都是 0px
    const size = !st?.uiFontSize || st.uiFontSize < 13 || st.uiFontSize > 20 ? 14 : st.uiFontSize
    document.documentElement.style.setProperty('--font-scale', String(Math.round((size / 14) * 100) / 100))
    // 配色主题和布局密度也记在根元素上，样式表按它们换强调色、行高
    const palette = st?.palette || 'blue'
    document.documentElement.dataset.palette = palette
    // 带语法色的配色主题（IDEA、VS Code、One Dark、GitHub）把代码的着色一起换掉
    applySyntaxColors(palette, theme)
    const density = st?.density === 'compact' ? 'compact' : 'cozy'
    document.documentElement.dataset.density = density
    set({ theme, density, palette })
  },

  previewLook: (patch) => {
    if (patch.uiFont !== undefined || patch.uiFontSize !== undefined) {
      const font = patch.uiFont ?? 'default'
      const family = font === 'default' ? '-apple-system' : font === 'yahei' ? "'Microsoft YaHei UI'" : font === 'simhei' ? 'SimHei' : font === 'kai' ? 'KaiTi' : `"${font}"`
      document.documentElement.style.setProperty('--ui-font', family)
      const size2 = !patch.uiFontSize || patch.uiFontSize < 13 || patch.uiFontSize > 20 ? 14 : patch.uiFontSize
      document.documentElement.style.setProperty('--font-scale', String(Math.round((size2 / 14) * 100) / 100))
    }
    if (patch.palette) {
      document.documentElement.dataset.palette = patch.palette
      applySyntaxColors(patch.palette, get().theme)
      set({ palette: patch.palette })
    }
    if (patch.density) {
      document.documentElement.dataset.density = patch.density
      set({ density: patch.density === 'compact' ? 'compact' : 'cozy' })
    }
  },

  setTheme: async (theme) => {
    // 和别的设置走同一条保存队列，免得和排队中的保存互相盖
    await get().saveSettings({ theme })
  },

  openTab: async (id) => {
    const { tabs, activeTab } = get()
    // 当前是一个空白页签：双击连接就在这个页签里打开，不再多出一个
    const blank = activeTab && activeTab.startsWith('new:') ? activeTab : null
    if (!tabs.includes(id)) set({ tabs: blank ? tabs.map((t) => (t === blank ? id : t)) : [...tabs, id], activeTab: id })
    else set({ activeTab: id })
    try {
      const info = await svc.Connect(id)
      set((s) => ({ sessionStates: { ...s.sessionStates, [id]: info } }))
    } catch (e) {
      get().toast(errMsg(e), 'error')
      // 连接没建立起来就不留一个空页签；连接列表上的状态也不能停在“连接中”
      set((s) => {
        const tabs = s.tabs.filter((t) => t !== id)
        return {
          tabs,
          sessionStates: { ...s.sessionStates, [id]: { connId: id, state: 'disconnected', error: errMsg(e) } },
          activeTab: s.activeTab === id ? (tabs[tabs.length - 1] ?? null) : s.activeTab,
        }
      })
    }
  },

  newTab: () => {
    newTabSeq += 1
    const id = `new:${newTabSeq}`
    set((s) => ({ tabs: [...s.tabs, id], activeTab: id }))
  },

  closeTab: async (id) => {
    // 空白页签没有会话可关，直接收起来
    const blank = id.startsWith('new:')
    if (!blank) {
      dropTree(id)
      dropPayloads(id)
      dropDraft(id)
    }
    set((s) => {
      const tabs = s.tabs.filter((t) => t !== id)
      const sessionUi = { ...s.sessionUi }
      delete sessionUi[id]
      const recording = { ...s.recording }
      delete recording[id]
      const clears = { ...s.clears }
      delete clears[id]
      const sessionStats = { ...s.sessionStats }
      delete sessionStats[id]
      const traffic = { ...s.traffic }
      delete traffic[id]
      const cleaned = { ...s.cleaned }
      delete cleaned[id]
      return { tabs, sessionUi, recording, clears, cleaned, sessionStats, traffic, activeTab: s.activeTab === id ? (tabs[tabs.length - 1] ?? null) : s.activeTab }
    })
    if (blank) return
    try {
      await svc.ReleaseSession(id)
    } catch (e) {
      get().toast(`关闭页签失败：${errMsg(e)}`, 'error')
    }
  },

  setActiveTab: (id) => set({ activeTab: id }),

  setEditing: (conn) => set({ editing: conn }),

  // 从别处打开设置窗口落在第一页：把“直接落到 AI 助手那一页”的记号清掉
  setSettingsOpen: (open) => set((s) => (open ? { settingsOpen: true, aiSettingsNonce: 0, settingsOpenPage: '' } : { settingsOpen: false })),
  openSettings: (page) => set({ settingsOpen: true, aiSettingsNonce: 0, settingsOpenPage: page }),
  setAiOpen: (open) => set({ aiOpen: open }),
  openAiSettings: () => set((s) => ({ settingsOpen: true, aiSettingsNonce: s.aiSettingsNonce + 1 })),
  bumpAiConfig: () => set((s) => ({ aiConfigStamp: s.aiConfigStamp + 1 })),

  toast: (text, kind = 'info', action) => {
    const id = ++toastSeq
    set((s) => ({ toasts: [...s.toasts.slice(-4), { id, text, kind, action }] }))
    // 几秒后自动消失，错误提示和带按钮的提示留久一点
    window.setTimeout(() => set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) })), action ? 8000 : kind === 'error' ? 6000 : 2500)
  },

  dismissToast: (id) => set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) })),

  toggleTest: async (id) => {
    try {
      await svc.ToggleTestConnection(id)
    } catch (e) {
      get().toast(errMsg(e), 'error')
    }
  },

  saveLayout: (patch) => {
    layoutDraft = { ...layoutDraft, ...patch }
    const settings = get().settings
    if (settings) set({ settings: { ...settings, layout: { ...settings.layout, ...layoutDraft } as Layout } })
    window.clearTimeout(layoutTimer)
    layoutTimer = window.setTimeout(() => {
      const draft = layoutDraft
      const current = get().settings?.layout
      layoutDraft = null
      if (draft && current) void svc.SaveLayout({ ...current, ...draft }).catch(() => undefined)
    }, 600)
  },

  reorderConnections: async (ids) => {
    // 先把新顺序显示出来，拖动之后不用等写盘
    const { connections } = get()
    const byId = new Map(connections.map((c) => [c.id, c]))
    const next = ids.map((id) => byId.get(id)).filter((c): c is Connection => !!c)
    for (const c of connections) if (!ids.includes(c.id)) next.push(c)
    set({ connections: next })
    try {
      await svc.ReorderConnections(ids)
    } catch (e) {
      get().toast(`保存连接顺序失败：${errMsg(e)}`, 'error')
      await get().refreshConnections()
    }
  },

  uiOf: (id) => useStore.getState().sessionUi[id] ?? defaultUi(useStore.getState().settings?.layout),

  setUi: (id, patch) => {
    set((s) => {
      const sessionUi = { ...s.sessionUi }
      // 没记录过的会话先按默认值建一条，免得补上去的这一项把别的项冲成零值
      sessionUi[id] = { ...defaultUi(s.settings?.layout), ...(sessionUi[id] ?? {}), ...patch }
      return { sessionUi }
    })
    // 这几块开着还是关着、右边显示哪一页，都记成以后新打开的连接的默认样子
    if (patch.conn !== undefined) get().saveLayout({ connClosed: !patch.conn })
    if (patch.tree !== undefined) get().saveLayout({ treeClosed: !patch.tree })
    if (patch.messages !== undefined) get().saveLayout({ messagesOpen: patch.messages })
    if (patch.main !== undefined) get().saveLayout({ detailClosed: !patch.main })
    if (patch.publish !== undefined) get().saveLayout({ publishClosed: !patch.publish })
    if (patch.pane !== undefined) get().saveLayout({ pane: patch.pane })
  },

  markRecording: (id, on) => {
    if (useStore.getState().recording[id] === on) return
    set((s) => ({ recording: { ...s.recording, [id]: on } }))
  },

  markStats: (key, on) => {
    if ((useStore.getState().statsReady[key] ?? false) === on) return
    set((s) => ({ statsReady: { ...s.statsReady, [key]: on } }))
  },

  /** 整份设置换掉（设置弹框点保存）。后台刷新的节拍要按新设置马上重算，不用等下一次焦点变化 */
  setSettings: (st) => {
    set({ settings: st })
    get().applyTheme()
    computeCadence()
  },

  saveSettings: async (patch) => {
    const st = get().settings
    if (!st) return
    const next = { ...st, ...patch }
    // 先按新的显示，不用等写盘
    const seq = ++settingsSeq
    set({ settings: next })
    get().applyTheme()
    try {
      // 一次接着一次存，后发的不会先到。队列本身要把失败吞掉：不然一次存失败（磁盘满、会话没了）
      // 会让后面所有的保存都挂在这条已经拒绝的链上，再也不写盘（复查 2026-12-12 抓出）
      const p = settingsChain.then(() => svc.SaveSettings(next))
      settingsChain = p.catch(() => undefined)
      await p
      // 桌面端存的时候会整理一遍（去掉空的高亮规则之类），以它存下来的为准；布局那一项界面手里的是最新的，不覆盖。
      // 存的途中又有新的保存时，这一份已经是旧的，不拿它盖回去：原来会盖，连续改两下（勾一个字段、马上点清空）
      // 后一次的改动就在界面上被前一次取回来的设置撤掉了，存盘的却是新的，界面和存盘对不上（2026-12-12 用户：清除排除字段后没有恢复）
      if (seq !== settingsSeq) return
      const saved = await svc.GetSettings()
      if (saved && seq === settingsSeq) set((s) => ({ settings: { ...saved, layout: s.settings?.layout ?? saved.layout } }))
    } catch (e) {
      get().toast(`保存设置失败：${errMsg(e)}`, 'error')
    }
  },
}))
