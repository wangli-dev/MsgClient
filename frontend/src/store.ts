// 全局状态：连接列表、页签、会话状态、各个会话开着哪些抽屉、弹窗和提示，以及界面布局的记住和恢复。
import { create } from 'zustand'
import { dropDraft, dropPayloads, errMsg, onEvent, svc } from './api'
import { applySyntaxColors } from './palette'
import { dropTree } from './tree'
import type { Connection, Layout, ProbeReport, SessionInfo, SessionStats, Settings, SpecMeta } from './types'

export type ToastKind = 'error' | 'info'

/** 一条提示消息。 */
export interface Toast {
  id: number
  text: string
  kind: ToastKind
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
  /** 每个打开的连接最近一次运行数据（速率、收到、存储占用）。会话页每秒取一次写进来，底部状态栏读它。 */
  sessionStats: Record<string, SessionStats>
  /** 每个打开的连接在界面上的状态：哪几列开着。 */
  sessionUi: Record<string, SessionUi>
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
  /** 正在新建或编辑的连接，为空表示没有打开编辑窗口。 */
  editing: Connection | null
  settingsOpen: boolean
  /** 界面实际使用的主题，system 会按系统设置换算成 dark 或 light。 */
  theme: 'dark' | 'light'
  /** 布局密度，设置里的 density 换算好的：compact 紧凑，cozy 宽松。在设置窗口里预览时也会跟着变 */
  density: 'compact' | 'cozy'
  /** 配色主题（设置里的 palette，没填按 blue）。在设置窗口里预览时也会跟着变 */
  palette: string
  toasts: Toast[]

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
  toast: (text: string, kind?: ToastKind) => void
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

export const useStore = create<StoreState>((set, get) => ({
  settings: null,
  connections: [],
  tabs: [],
  activeTab: null,
  sessionStates: {},
  sessionStats: {},
  sessionUi: {},
  recording: {},
  clears: {},
  cleaned: {},
  testing: {},
  statsReady: {},
  specList: [],
  specProblem: '',
  specStamp: 0,
  specDialog: null,
  editing: null,
  settingsOpen: false,
  theme: 'dark',
  density: 'cozy',
  palette: 'blue',
  toasts: [],

  init: async () => {
    // 定期整堆回收：V8 平时不主动缩堆，收消息跑久了界面进程内存一路涨（2026-12-13 实测：
    // 停流量加一次整堆回收，committed 从 61MB 回到 13MB）。启动参数给了 --expose-gc（main.go memoryArgs），
    // 这里每分钟收一次；一次几十毫秒，相对收消息的开销可忽略。没有这个函数（别的平台/旧构建）就跳过。
    const gc = (globalThis as { gc?: () => void }).gc
    if (typeof gc === 'function') window.setInterval(() => gc(), 60_000)
    try {
      set({ settings: await svc.GetSettings() })
    } catch (e) {
      get().toast(`读取设置失败：${errMsg(e)}`, 'error')
    }
    get().applyTheme()
    await Promise.all([get().refreshConnections(), get().refreshSpecs()])
    if (removeListeners.length > 0) return
    // 监听桌面端推来的会话状态和连接测试的开始、结束
    onEvent<SessionInfo>('session:state', (info) =>
      set((s) => ({ sessionStates: { ...s.sessionStates, [info.connId]: info } })),
    )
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

  applyTheme: () => {
    const st = get().settings
    const theme = resolveTheme(st?.theme ?? 'system')
    document.documentElement.dataset.theme = theme
    // 界面字体和字号：字号是基准磅数，样式表里所有文字按它等比缩放；字体认识几种预设，其它的当作用户填的字体名
    const font = st?.uiFont ?? 'default'
    const family = font === 'default' ? '' : font === 'yahei' ? "'Microsoft YaHei UI'" : font === 'simhei' ? 'SimHei' : font === 'kai' ? 'KaiTi' : `"${font}"`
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
      const family = font === 'default' ? '' : font === 'yahei' ? "'Microsoft YaHei UI'" : font === 'simhei' ? 'SimHei' : font === 'kai' ? 'KaiTi' : `"${font}"`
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
      const cleaned = { ...s.cleaned }
      delete cleaned[id]
      return { tabs, sessionUi, recording, clears, cleaned, sessionStats, activeTab: s.activeTab === id ? (tabs[tabs.length - 1] ?? null) : s.activeTab }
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

  setSettingsOpen: (open) => set({ settingsOpen: open }),

  toast: (text, kind = 'info') => {
    const id = ++toastSeq
    set((s) => ({ toasts: [...s.toasts.slice(-4), { id, text, kind }] }))
    // 几秒后自动消失，错误提示留久一点
    window.setTimeout(() => set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) })), kind === 'error' ? 6000 : 2500)
  },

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
