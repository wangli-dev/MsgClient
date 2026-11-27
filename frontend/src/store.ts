// 全局状态：连接列表、页签、会话状态、弹窗和提示，以及界面布局的记住和恢复。
import { create } from 'zustand'
import { errMsg, onEvent, svc } from './api'
import { dropTree } from './tree'
import type { Connection, Layout, ProbeReport, SessionInfo, Settings } from './types'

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

export interface StoreState {
  settings: Settings | null
  connections: Connection[]
  /** 打开的页签，按打开顺序。 */
  tabs: string[]
  activeTab: string | null
  /** 每个连接的会话状态。 */
  sessionStates: Record<string, SessionInfo>
  /** 正在测试的连接，以桌面端发来的开始和结束事件为准。 */
  testing: Record<string, boolean>
  sidebarOpen: boolean
  /** 正在新建或编辑的连接，为空表示没有打开编辑窗口。 */
  editing: Connection | null
  settingsOpen: boolean
  /** 界面实际使用的主题，system 会按系统设置换算成 dark 或 light。 */
  theme: 'dark' | 'light'
  toasts: Toast[]

  init: () => Promise<void>
  refreshConnections: () => Promise<void>
  applyTheme: () => void
  setTheme: (theme: string) => Promise<void>
  openTab: (id: string) => Promise<void>
  closeTab: (id: string) => Promise<void>
  setActiveTab: (id: string) => void
  toggleSidebar: (open?: boolean) => void
  setEditing: (conn: Connection | null) => void
  setSettingsOpen: (open: boolean) => void
  toast: (text: string, kind?: ToastKind) => void
  /** 开始或取消一条连接的测试。 */
  toggleTest: (id: string) => Promise<void>
  /** 记住界面某个部分的大小或位置。界面会频繁调用，真正写盘的地方做了延后。 */
  saveLayout: (patch: Partial<Layout>) => void
  /** 按给定的顺序重新排列连接列表。 */
  reorderConnections: (ids: string[]) => Promise<void>
}

let toastSeq = 0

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

export const useStore = create<StoreState>((set, get) => ({
  settings: null,
  connections: [],
  tabs: [],
  activeTab: null,
  sessionStates: {},
  testing: {},
  sidebarOpen: true,
  editing: null,
  settingsOpen: false,
  theme: 'dark',
  toasts: [],

  init: async () => {
    try {
      set({ settings: await svc.GetSettings() })
    } catch (e) {
      get().toast(`读取设置失败：${errMsg(e)}`, 'error')
    }
    get().applyTheme()
    await get().refreshConnections()
    if (removeListeners.length > 0) return
    // 监听桌面端推来的会话状态和连接测试的开始、结束
    onEvent<SessionInfo>('session:state', (info) =>
      set((s) => ({ sessionStates: { ...s.sessionStates, [info.connId]: info } })),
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

  applyTheme: () => {
    const theme = resolveTheme(get().settings?.theme ?? 'system')
    document.documentElement.dataset.theme = theme
    set({ theme })
  },

  setTheme: async (theme) => {
    const st = get().settings
    if (!st) return
    const next = { ...st, theme }
    set({ settings: next })
    get().applyTheme()
    try {
      await svc.SaveSettings(next)
    } catch (e) {
      get().toast(`保存设置失败：${errMsg(e)}`, 'error')
    }
  },

  openTab: async (id) => {
    const { tabs } = get()
    if (!tabs.includes(id)) set({ tabs: [...tabs, id], activeTab: id })
    else set({ activeTab: id })
    try {
      const info = await svc.Connect(id)
      // 连接列表只是启动器，页签打开后收起来，把宽度让给会话页面
      set((s) => ({ sessionStates: { ...s.sessionStates, [id]: info }, sidebarOpen: false }))
    } catch (e) {
      get().toast(errMsg(e), 'error')
      // 连接没建立起来就不留一个空页签
      set((s) => {
        const tabs = s.tabs.filter((t) => t !== id)
        return { tabs, activeTab: s.activeTab === id ? (tabs[tabs.length - 1] ?? null) : s.activeTab }
      })
    }
  },

  closeTab: async (id) => {
    dropTree(id)
    set((s) => {
      const tabs = s.tabs.filter((t) => t !== id)
      return { tabs, activeTab: s.activeTab === id ? (tabs[tabs.length - 1] ?? null) : s.activeTab }
    })
    try {
      await svc.ReleaseSession(id)
    } catch (e) {
      get().toast(`关闭页签失败：${errMsg(e)}`, 'error')
    }
  },

  setActiveTab: (id) => set({ activeTab: id }),

  toggleSidebar: (open) => set((s) => ({ sidebarOpen: open ?? !s.sidebarOpen })),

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
}))
