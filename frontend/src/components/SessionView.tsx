// 会话页面：一个打开的连接对应一页。内容从左到右按“连接 → 主题 → 消息 → 详情（统计）”的顺序排开，而且可以同时开着：
// 最左边一条竖向的图标栏管着它们的开和关。连接、主题、消息是从左边抽出来的三个抽屉；最右边一列放详情、统计、客户端、录制、日志，
// 发布在它下面；这一列关着的时候，那里显示这条连接的概览。
// 哪一列开着、多宽、右边显示哪一页都记着。抽屉是推开内容的，互相不遮挡。窗口不够宽、四列放不下时让位的是连接抽屉：它先收起来，
// 需要时从图标栏叫出来，浮在主题抽屉上面，选完连接自己收回；窗口拉宽、放得下了，它自动回到并排的位置。
import { Suspense, lazy, useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { loadRailOrder, moveRailKey, saveRailOrder } from '../rail'
import { clamp, dropPayloads, errMsg, svc } from '../api'
import { fmtNum } from '../format'
import { defaultUi, useRefreshMs, useStore, useUiInterval, type MainPane } from '../store'
import { useTree } from '../tree'
import { LAYOUT_DEFAULTS, LAYOUT_LIMITS, canListTopics, canSubscribe, newConnection, panelSize, type HistoryInfo, type MessageDetail, type NodeInfo, type SessionStats } from '../types'
import { BrokerTopicsDialog } from './BrokerTopicsDialog'
import type { CleanKind, CleanResult } from './CleanDialog'
const CleanDialog = lazy(() => import('./CleanDialog').then((m) => ({ default: m.CleanDialog })))
const ClientsPanel = lazy(() => import('./ClientsPanel').then((m) => ({ default: m.ClientsPanel })))
import { ExportDialog } from './ExportDialog'
import { FilterDialog } from './FilterDialog'
import { Icon } from './Icon'
const LogPanel = lazy(() => import('./LogPanel').then((m) => ({ default: m.LogPanel })))
import { MessageDetail as DetailPanel, TopicPicker } from './MessageDetail'
import { DETAIL_FIND } from '../search'
import { MessageList } from './MessageList'
import { Overview } from './Overview'
const PublishPanel = lazy(() => import('./PublishPanel').then((m) => ({ default: m.PublishPanel })))
const RecordPanel = lazy(() => import('./RecordPanel').then((m) => ({ default: m.RecordPanel })))
const StatsPanel = lazy(() => import('./StatsPanel').then((m) => ({ default: m.StatsPanel })))
import { SubsBar } from './SubsBar'
import { TopicTree } from './TopicTree'
import { askConfirm, CopyButton, Drawer, IconButton, Menu, PanelBoundary, SegTabs, StateBadge } from './ui'

/** 抽屉和旁边的内容之间留的间隙，单位像素。 */
const GAP = 8
/** 右边一列最窄留多宽。再窄下去详情和发布就排不开了，所以四列放不下时先让连接抽屉浮起来。
 *  以前是 400，详情的工具栏刚好排成两行；调到 320 是为了给左边的抽屉多让出地方，工具栏在窄的时候会多折一行。 */
const MAIN_MIN = 320
/** 窗口不够宽时，三个抽屉各自最多占整个宽度的多少。 */
const SHARE = { tree: 0.4, messages: 0.6 }

/** 另外三个页面是整条连接的（客户端、录制、日志），不属于哪个主题：从最左边的图标栏打开，
 *  不再和详情、统计排在一起当页签（2026-12-10 用户）。这里是它们的标题，打开时写在页签的后面。 */
const CONN_PANE_LABEL: Record<string, string> = { clients: '客户端', record: '录制', log: '日志' }

/** SessionView 显示一个打开的连接：左边的几个抽屉和右边的详情。 */
export function SessionView({ connId }: { connId: string }) {
  const conn = useStore((s) => s.connections.find((c) => c.id === connId))
  const pushedInfo = useStore((s) => s.sessionStates[connId])
  const refresh = useStore((s) => s.refreshConnections)
  const toast = useStore((s) => s.toast)
  const saveLayout = useStore((s) => s.saveLayout)
  const setUi = useStore((s) => s.setUi)
  const setEditing = useStore((s) => s.setEditing)
  const setSpecDialog = useStore((s) => s.setSpecDialog)
  const layout = useStore((s) => s.settings?.layout)
  const refreshMs = useRefreshMs(connId)
  // 界面刷新的节拍：窗口在后台时放慢，最小化或者离开久了就停（0 表示停，见 store 的 UiCadence）
  const statMs = useUiInterval(1000)
  const recordMs = useUiInterval(2000)
  const detailMs = useUiInterval(Math.max(refreshMs, 500))
  const clearSeq = useStore((s) => s.clears[connId] ?? 0)
  const treeLast = useStore((s) => s.settings?.treeLast ?? false)
  const defaultRates = useStore((s) => s.settings?.treeRates ?? false)
  const model = useTree(connId)
  // 选主题的回调要用到树模型，放在 ref 里让回调不跟着每次渲染换新
  const modelRef = useRef(model)
  modelRef.current = model
  const ui = useStore((s) => s.sessionUi[connId] ?? defaultUi(s.settings?.layout))
  const protocol = conn?.protocol ?? 'mqtt'
  const [stats, setStats] = useState<SessionStats | null>(null)
  // 详情跟着的那条最新消息，概览和详情共用
  const [latest, setLatest] = useState<MessageDetail | null>(null)
  // 用户在消息列表里点了一条消息时，详情停在它上面
  const [pinnedSeq, setPinnedSeq] = useState(0)
  // 详情是不是暂停刷新了：暂停时手上那条不换，继续时再取最新的。默认跟着最新走（行级 memo 后只有变了的行重画，
  // 原来的“实时动态展示”总开关作用不大，2026-12-13 去掉）；要停在手上那条就点“暂停”。
  const [detailPaused, setDetailPaused] = useState(false)
  const pausedRef = useRef(false)
  pausedRef.current = detailPaused
  const [filterOpen, setFilterOpen] = useState(false)
  // 服务器上的主题列表（挑着订阅用）
  const [topicsOpen, setTopicsOpen] = useState(false)
  const bodyRef = useRef<HTMLDivElement>(null)
  const [bodyW, setBodyW] = useState(0)
  // 主题树按订阅范围筛着显示的过滤词：工具栏的订阅栏里点一个订阅就设置它
  const [treeScope, setTreeScope] = useState('')
  // 消息面板点“在主题树里定位当前主题”时发给主题树的请求（nonce 每次点都换）
  const [locateReq, setLocateReq] = useState<{ node: NodeInfo; nonce: number } | null>(null)
  const onLocateTopic = useCallback((node: NodeInfo) => {
    setUi(connId, { tree: true })
    setLocateReq({ node, nonce: Date.now() })
  }, [connId, setUi])
  // 要导出的范围；node 是主题树里选中的节点，决定“当前主题”导出哪一段
  const [exporting, setExporting] = useState<{ scope: 'topic' | 'recent'; node: NodeInfo | null } | null>(null)
  // 发给发布面板的指令：填主题，必要时连内容一起填。text 为空串表示只填主题、不动内容。
  const [reuse, setReuse] = useState<{ seq: number; topic: string; text?: string; format?: string } | null>(null)
  const reuseSeq = useRef(0)
  // 带着范围打开录制、带着字段打开统计时用的两个“指令”
  const [recordPreset, setRecordPreset] = useState<{ filter: string; nonce: number } | null>(null)
  const [statWant, setStatWant] = useState<{ path: string; nonce: number } | null>(null)
  const presetSeq = useRef(0)
  const lastSeq = useRef(0)

  const publishH = panelSize(layout?.publish, LAYOUT_DEFAULTS.publish, LAYOUT_LIMITS.publish[0], LAYOUT_LIMITS.publish[1])
  // 打开发送历史之前发布抽屉的高度：关历史时抽屉缩回这个高度（见下面 onHistoryToggle）
  const publishHBeforeHistory = useRef<number | undefined>(undefined)
  const savedTree = panelSize(layout?.tree, LAYOUT_DEFAULTS.tree, LAYOUT_LIMITS.tree[0], LAYOUT_LIMITS.tree[1])
  const savedMsg = panelSize(layout?.messages, LAYOUT_DEFAULTS.messages, LAYOUT_LIMITS.messages[0], LAYOUT_LIMITS.messages[1])

  // 三列并排（连接列表收进了页签栏的弹出面板，不再占一列）。窗口不够宽时主题、消息两个抽屉按比例收窄，右边一列至少留下 MAIN_MIN
  let treeW = savedTree
  let msgW = savedMsg
  if (bodyW > 0) {
    treeW = Math.max(LAYOUT_LIMITS.tree[0], Math.min(savedTree, Math.round(bodyW * SHARE.tree)))
    msgW = Math.max(LAYOUT_LIMITS.messages[0], Math.min(savedMsg, Math.round(bodyW * SHARE.messages)))
    const width = (open: boolean, size: number) => (open ? size + GAP : 0)
    const lack = width(ui.tree, treeW) + width(ui.messages, msgW) + MAIN_MIN - bodyW
    if (lack > 0) {
      // 两个抽屉按同样的比例收窄，各自不低于最小宽度
      const total = width(ui.tree, treeW) + width(ui.messages, msgW)
      const k = Math.max(0, 1 - lack / total)
      if (ui.tree) treeW = Math.max(LAYOUT_LIMITS.tree[0], Math.round(treeW * k))
      if (ui.messages) msgW = Math.max(LAYOUT_LIMITS.messages[0], Math.round(msgW * k))
    }
  }

  // 连接成功的事件和连接请求的返回值几乎同时到达，后到的返回值里可能还是“连接中”。
  // 每秒轮询到的状态总是最新的，所以有轮询结果时以它为准。
  const info = stats?.info ?? pushedInfo ?? { connId, state: 'connecting', error: '' }
  const state = info.state
  const live = state === 'connected' || state === 'reconnecting'
  // 各主题的消息数是不是显示，是个纯界面上的开关；频率是不是显示以桌面端报回来的为准，还没报回来时用设置里的默认值
  const counts = useStore((s) => s.settings?.treeCounts ?? true)
  const rates = stats?.treeRates ?? defaultRates

  /** 量一下会话区域有多宽，抽屉的宽度上限跟着变。 */
  useEffect(() => {
    const el = bodyRef.current
    if (!el) return
    const ro = new ResizeObserver((entries) => setBodyW(Math.floor(entries[0].contentRect.width)))
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  // 工具栏上的当前主题和消息列表的左沿对齐（2026-12-30 用户：主题还在顶部，只是跟列表对齐）。
  // 消息抽屉开着时量出“消息面板左沿 − 主题组本来所在的左沿”，差多少往右挪多少；量不出来或者要往左挪时不挪。
  // 抽屉的开合有 0.2 秒的宽度过渡，所以除了布局变化之外再按帧跟一小段时间，过渡走完时位置也是对的
  const topicRef = useRef<HTMLSpanElement>(null)
  const [topicShift, setTopicShift] = useState(0)
  useEffect(() => {
    const topic = topicRef.current
    if (!ui.messages || !topic) {
      setTopicShift(0)
      return
    }
    const measure = () => {
      const panel = bodyRef.current?.querySelector<HTMLElement>('.msg-panel')
      if (!panel) return
      // 先按没有外边距时它本来的位置算：量的时候把已有的挪动去掉
      const shift = topic.style.marginLeft ? Number.parseInt(topic.style.marginLeft, 10) : 0
      const natural = topic.getBoundingClientRect().left - shift
      setTopicShift(Math.max(0, Math.round(panel.getBoundingClientRect().left - natural)))
    }
    const ro = new ResizeObserver(() => measure())
    if (bodyRef.current) ro.observe(bodyRef.current)
    // 布局变了（抽屉开合、拖宽）位置会跟着变：订阅 body 的尺寸，再按帧跟一小段时间等过渡走完
    ro.observe(topic)
    let frames = 0
    const follow = () => {
      measure()
      if (++frames < 40) raf = requestAnimationFrame(follow)
    }
    let raf = requestAnimationFrame(follow)
    return () => {
      ro.disconnect()
      cancelAnimationFrame(raf)
    }
  }, [ui.messages, ui.tree, treeW, msgW, bodyW])

  // 第一次打开时给这个会话建一条界面状态
  useEffect(() => {
    setUi(connId, {})
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connId])

  // 每秒取一次运行数据，显示速率和存储占用。
  // 断开、切换频率统计这类动作做完时会自己取一份最新的（见 refreshStats）；在那之前发出去的轮询结果已经过时，不能盖回去
  const epoch = useRef(0)
  useEffect(() => {
    let stopped = false
    const tick = async () => {
      const e = epoch.current
      try {
        const st = await svc.SessionStats(connId)
        if (!stopped && e === epoch.current) {
          setStats(st)
          // 底部状态栏也要看这份运行数据，写进全局 store
          useStore.setState((s) => ({ sessionStats: { ...s.sessionStats, [connId]: st } }))
        }
      } catch {
        // 连接关闭后会话被释放，页签随即被收起
      }
    }
    void tick()
    if (statMs === 0) return
    const timer = window.setInterval(() => void tick(), statMs)
    return () => {
      stopped = true
      window.clearInterval(timer)
    }
  }, [connId, statMs])

  /** 做完一个会改变运行状态的动作，马上取一份最新的数据，并作废途中发出的轮询结果。 */
  const refreshStats = async () => {
    epoch.current += 1
    try {
      setStats(await svc.SessionStats(connId))
    } catch {
      // 会话已经关了，页签随即被收起
    }
  }

  // 是不是在录制：图标栏上“录制”的图标有个红点。录制页开始或停止时会马上更新它；录制页没开着的时候靠这里每两秒问一次兜底
  // （录制器自己停下来，例如文件到了上限，只有桌面端知道）。
  // 没在录制、录制页也没开着时只问一次，不留定时器（2026-12-12 用户：关着的模块不要后台处理）
  const recording = useStore((s) => s.recording[connId] ?? false)
  const recordPane = ui.main && ui.pane === 'record'
  const watchRecord = recording || recordPane
  useEffect(() => {
    let stopped = false
    const tick = async () => {
      try {
        const st = await svc.RecordState(connId)
        if (!stopped) useStore.getState().markRecording(connId, !!st?.on)
      } catch {
        // 连接关闭了
      }
    }
    void tick()
    if (!watchRecord || recordMs === 0) return
    const timer = window.setInterval(() => void tick(), recordMs)
    return () => {
      stopped = true
      window.clearInterval(timer)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connId, watchRecord, recordMs])

  // Ctrl+F 把焦点送到主题抽屉的过滤框上，抽屉没开就先打开
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.key.toLowerCase() !== 'f') return
      // Ctrl+Shift+F 在任何地方都开详情的查找框（详情切到别的页时也要能开，所以判定放在一直挂着的这里）
      if (e.shiftKey) {
        e.preventDefault()
        e.stopImmediatePropagation()
        useStore.getState().setUi(connId, { main: true, pane: 'detail' })
        window.dispatchEvent(new CustomEvent(DETAIL_FIND))
        return
      }
      const tag = ((e.target as HTMLElement).tagName ?? '').toLowerCase()
      // 已经在输入框里的时候，留给浏览器自己处理
      if (tag === 'input' || tag === 'textarea') return
      // 鼠标正停在详情上，或者焦点在详情里：这次 Ctrl+F 是给详情的（2026-12-12 用户：详情支持 Ctrl+F 查字段，不再放查找图标）
      const detail = document.querySelector('.detail-panel')
      if (detail && (detail.matches(':hover') || detail.contains(document.activeElement))) {
        e.preventDefault()
        // 拦下后面 App 里那个“找当前面板搜索框”的捕获监听，免得它又把焦点抢去消息/主题过滤框
        e.stopImmediatePropagation()
        window.dispatchEvent(new CustomEvent(DETAIL_FIND))
        return
      }
      // 鼠标停在消息列表上，或者焦点在消息列表里：Ctrl+F 归消息列表的过滤框（2026-12-30 用户：消息列表支持 Ctrl+F）
      const msgPanel = document.querySelector('.msg-panel')
      if (msgPanel && (msgPanel.matches(':hover') || msgPanel.contains(document.activeElement))) {
        e.preventDefault()
        e.stopImmediatePropagation()
        const input = msgPanel.querySelector<HTMLInputElement>('.msg-filter input')
        if (input) {
          input.focus()
          input.select()
        }
        return
      }
      e.preventDefault()
      e.stopImmediatePropagation()
      useStore.getState().setUi(connId, { tree: true })
      window.setTimeout(() => document.getElementById('tree-filter')?.focus(), 80)
    }
    // 挂在 window 的捕获阶段：Ctrl+F 这类组合键在 WebView2 里到不了 document 的冒泡阶段（2026-12-12 实测）
    window.addEventListener('keydown', key, true)
    return () => window.removeEventListener('keydown', key, true)
  }, [connId])

  const selected = model.selected ? (model.nodes.get(model.selected) ?? null) : null
  const nodeId = selected?.id ?? 0
  // 图标栏的顺序：按住一个图标拖到另一个图标上就能调换，顺序记在本机
  const [railOrder, setRailOrder] = useState<string[]>(loadRailOrder)
  // 正拖着的那一个、此刻停在哪个图标上，只用来画出提示
  const [railDrag, setRailDrag] = useState('')
  const [railOver, setRailOver] = useState('')
  const railOrderOf = (key: string) => railOrder.indexOf(key) * 10
  const railDragProps = (key: string) => ({
    style: { order: railOrderOf(key) },
    draggable: true,
    'data-drag': railDrag === key ? 'src' : railOver === key ? 'over' : undefined,
    onDragStart: (e: React.DragEvent<HTMLElement>) => {
      e.dataTransfer.effectAllowed = 'move'
      setRailDrag(key)
    },
    onDragOver: (e: React.DragEvent<HTMLElement>) => {
      e.preventDefault()
      e.dataTransfer.dropEffect = 'move'
      if (railOver !== key) setRailOver(key)
    },
    onDragLeave: () => {
      if (railOver === key) setRailOver('')
    },
    onDrop: (e: React.DragEvent<HTMLElement>) => {
      e.preventDefault()
      // 松手的位置在目标图标的上半截就放到它前面，下半截放到后面
      if (railDrag && railDrag !== key) {
        const r = e.currentTarget.getBoundingClientRect()
        const next = moveRailKey(railOrder, railDrag, key, e.clientY > r.top + r.height / 2)
        setRailOrder(next)
        saveRailOrder(next)
      }
      setRailDrag('')
      setRailOver('')
    },
    onDragEnd: () => {
      setRailDrag('')
      setRailOver('')
    },
  })
  // 当前主题有没有统计结果：统计页签上会亮一个小圆点
  const statsDot = useStore((s) => s.statsReady[`${connId}:${nodeId}`] ?? false)

  // 详情跟着选中主题名下最新的一条消息走，定时去取。手上那条还是最新的时桌面端只回一个很小的应答。
  // 没有选中任何主题时不取：右边不放一条不知道属于哪个主题的消息
  // 最新的一条只有详情和概览要用。右边看的是统计、客户端、录制、日志时不去取：
  // 取了也没人看，消息密的时候每来一条都要把整份内容搬过来、再让整个会话页面重画一遍
  // 看得见详情（或者概览）时才留定时器；看统计、客户端、录制、日志时什么都不留
  const wantLatest = !ui.main || ui.pane === 'detail'
  // 暂停着的时候，换了主题仍然把那个主题当前最新的一条取回来一次，只是之后不再跟着换
  // 分成两个效应：这个只管“换了主题、消息被清空、右边改看别的面板”，这时手上那条作废、从头取；下面那个只管定时器。
  // 原来写在一起，而刷新间隔按速率分档（10 条/秒、30 条/秒两个阈值），速率在档位附近时间隔会来回切，
  // 每切一次就把详情清空、取回后再重建：整个面板闪一下“这个主题名下还没有消息”（2026-12-14 隐藏桌面实测抓到）
  const latestTick = useRef<() => void>(() => undefined)
  useEffect(() => {
    let stopped = false
    let running = false
    let primed = false
    lastSeq.current = 0
    setLatest(null)
    if (!nodeId || !wantLatest) {
      latestTick.current = () => undefined
      return
    }
    const tick = async () => {
      if (running || stopped || (pausedRef.current && primed)) return
      running = true
      try {
        const d = await svc.LatestMessage(connId, nodeId, lastSeq.current)
        if (!stopped && d && d.info && d.info.seq > 0) {
          // 桌面端手上那条还是最新时本来就回小应答；轮询到同一条时（例如没有新消息的空闲主题）
          // 不再 setLatest——set 了新对象会把详情/概览整个重画一遍（2026-12-13 用户：刷新不必每次都读设置重画）
          if (d.info.seq !== lastSeq.current || !primed) setLatest(d)
          lastSeq.current = d.info.seq
          // 取到过消息才算“取过一次”：空主题第一次取是空的，之后来了消息还要能取到
          primed = true
        }
      } catch {
        // 连接关闭了
      } finally {
        running = false
      }
    }
    latestTick.current = tick
    void tick()
    return () => {
      stopped = true
    }
    // 刷新间隔不在这里：它变了只换定时器，不动手上那条
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connId, nodeId, clearSeq, wantLatest])

  // 定时取最新的一条。跟着最新走时也不必每条都重画详情：半秒一次足够看值，分配和重画减半（2026-12-13 用户：动态渲染优化）
  useEffect(() => {
    if (!nodeId || !wantLatest || detailMs === 0) return
    const timer = window.setInterval(() => void latestTick.current(), detailMs)
    return () => window.clearInterval(timer)
  }, [nodeId, wantLatest, detailMs])

  // 消息被清空（整条连接或者某个范围）之后：停在那一条上的消息已经没了，取过的内容缓存也作废
  useEffect(() => {
    if (clearSeq === 0) return
    dropPayloads(connId)
    setPinnedSeq(0)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [clearSeq])

  /** 暂停或者继续详情的刷新。继续的时候把手上那条作废，下一次轮询就把最新的取回来。 */
  const toggleDetailPause = () => {
    if (detailPaused) lastSeq.current = 0
    setDetailPaused(!detailPaused)
  }

  // 旧版本“本地保存”留下的历史文件（现在持久化合并到日志里了，这里只为了清理弹框里还能清掉旧文件）
  const [local, setLocal] = useState<HistoryInfo | null>(null)
  const loadLocal = async () => {
    try {
      setLocal(await svc.SessionHistory(connId))
    } catch {
      // 连接已经删掉了
    }
  }
  useEffect(() => {
    void loadLocal()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connId])

  const subscribe = async (filter: string, qos = 0) => {
    const f = filter.trim()
    if (f === '') return
    // RabbitMQ 里消费一个已有的队列会把消息取走，和线上正在跑的消费者抢。这是用户自己的选择，但先说清楚
    if (protocol === 'rabbitmq' && f.startsWith('@')) {
      const ok = await askConfirm({
        title: '订阅已有的队列',
        body: (
          <>
            订阅队列 <b className="mono">{f.slice(1)}</b> 之后，队列里的消息会被这个工具取走并确认，线上正在消费这个队列的程序就收不到了。
            只是想看发到某个交换机的消息，请按“交换机/路由键”来订阅。
          </>
        ),
        ok: '仍然订阅',
        danger: true,
      })
      if (!ok) return
    }
    try {
      await svc.Subscribe(connId, f, qos)
    } catch (e) {
      toast(errMsg(e), 'error')
    } finally {
      // 订不上也要刷新：桌面端会把刚加的这条从保存的列表里撤掉，列表要跟着变
      await refresh()
    }
  }

  const unsubscribe = async (filter: string) => {
    try {
      await svc.Unsubscribe(connId, filter)
    } catch (e) {
      toast(errMsg(e), 'error')
    } finally {
      // 退订报错也刷新：保存的列表里这条已经去掉了，芯片要跟着消失（2026-12-11 用户：订阅报错后删除不掉）
      await refresh()
    }
  }

  /** 清掉一个主题（或者一个分支）的消息，不问。要问的由调用方先问。 */
  const doClearBranch = async (node: NodeInfo) => {
    await svc.ClearBranch(connId, node.id)
    setPinnedSeq(0)
    lastSeq.current = 0
    setLatest(null)
  }

  const clearBranch = async (node: NodeInfo) => {
    const what = node.children > 0 ? `“${node.full || '(根)'}”这个分支` : `主题“${node.full}”`
    const ok = await askConfirm({
      title: '清空一个范围的消息',
      body: (
        <>
          清空{what}的消息：计数归零，历史消息丢掉，主题本身和订阅都还留着。发送历史不受影响。
          <br />
          清空之后收不回来。
        </>
      ),
      ok: '清空',
      danger: true,
    })
    if (!ok) return
    try {
      await doClearBranch(node)
      toast(`已经清空${what}的消息`)
    } catch (e) {
      toast(errMsg(e), 'error')
    }
  }

  // “清理”弹框：原来散在工具栏、消息面板、发送面板、日志面板的清空按钮合成这一个入口（2026-12-12 用户：清理按钮有点多）
  const [cleanOpen, setCleanOpen] = useState(false)

  /** 清理弹框里勾中的各项，依次清掉，返回每一项的结果（成功的写清了什么，失败的写原因）。 */
  const cleanKinds = async (kinds: CleanKind[]): Promise<CleanResult[]> => {
    const out: CleanResult[] = []
    for (const kind of kinds) {
      try {
        switch (kind) {
          case 'messages':
            await svc.ClearMessages(connId)
            model.reset()
            model.select(0)
            useStore.setState((st) => ({ resumeTopic: { ...st.resumeTopic, [connId]: '' } }))
            setPinnedSeq(0)
            setLatest(null)
            out.push({ text: '收到的消息已清空', ok: true })
            break
          case 'branch':
            if (selected) {
              await doClearBranch(selected)
              out.push({ text: '当前主题的消息已清空', ok: true })
            }
            break
          case 'sendHistory':
          case 'logs':
            // 发送历史和日志是各自面板里的东西：清完记一笔，面板看着它重新取一遍
            if (kind === 'sendHistory') await svc.ClearHistoryItems(connId)
            else await svc.ClearLogs(connId)
            useStore.setState((st) => ({ cleaned: { ...st.cleaned, [connId]: (st.cleaned[connId] ?? 0) + 1 } }))
            out.push({ text: kind === 'sendHistory' ? '发送历史已清空' : '日志已清空', ok: true })
            break
          case 'localHistory':
            await svc.ClearSessionHistory(connId)
            out.push({ text: '这条连接旧版本留下的本地历史已清理', ok: true })
            break
          case 'allHistory':
            await svc.ClearAllSessionHistory()
            out.push({ text: '所有连接旧版本留下的本地历史已清理', ok: true })
            break
        }
      } catch (e) {
        out.push({ text: errMsg(e), ok: false })
      }
    }
    await Promise.all([loadLocal(), refreshStats()])
    return out
  }

  const onClean = async (kinds: CleanKind[]): Promise<CleanResult[]> => {
    const out = await cleanKinds(kinds)
    setCleanOpen(false)
    toast(out.map((r) => r.text).join('；'), out.some((r) => !r.ok) ? 'error' : undefined)
    return out
  }

  /** 清除一个主题上的保留消息：往它发一条内容为空的保留消息。这是协议规定的做法，发之前一定让用户确认。 */
  const clearRetain = async (topic: string) => {
    const ok = await askConfirm({
      title: '清除保留消息',
      body: (
        <>
          往主题 <b className="mono">{topic}</b> 发一条内容为空的保留消息。发出去之后，Broker 就不再把这个主题的保留消息发给新连上来的客户端了。
        </>
      ),
      ok: '发出去',
      danger: true,
    })
    if (!ok) return
    try {
      const rec = await svc.Publish(connId, { topic, payload: '', encoding: 'utf8', format: 'text', qos: 0, retain: true, binary: false })
      if (rec.error) toast(`清除失败：${rec.error}`, 'error')
      else toast('已经发出清除保留消息的请求')
    } catch (e) {
      toast(errMsg(e), 'error')
    }
  }

  const toggleConnect = async () => {
    try {
      if (live) await svc.Disconnect(connId)
      else await svc.Connect(connId)
      await refreshStats()
    } catch (e) {
      toast(errMsg(e), 'error')
    }
  }

  // 主题树和消息列表只在各自的参数变了的时候才重画，工具栏上每秒刷新的数字不影响它们
  /** 在主题树里选了一个主题：详情换成跟着它名下最新的消息。 */
  const onTreeSelect = useCallback((node: NodeInfo) => {
    setPinnedSeq(0)
    // 让详情立刻换成新主题：等下一次轮询取到消息之前先不显示上一个主题的
    lastSeq.current = 0
    setLatest((old) => (old && old.info.topic.startsWith(node.full) ? old : null))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  const onTreeDeselect = useCallback(() => {
    model.select(0)
    useStore.setState((st) => ({ resumeTopic: { ...st.resumeTopic, [connId]: '' } }))
    setPinnedSeq(0)
    lastSeq.current = 0
    setLatest(null)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connId])
  const onPublishTopic = useCallback(
    (topic: string) => {
      // 和“用作发送内容”走同一条通道，让发布抽屉把主题填上；不带内容，所以不会动已填好的发送内容
      reuseSeq.current += 1
      setReuse({ seq: reuseSeq.current, topic })
      setUi(connId, { publish: true })
    },
    [connId, setUi],
  )
  const onExportNode = useCallback((node: NodeInfo) => setExporting({ scope: 'topic', node }), [])
  const onSubscribe = useCallback((filter: string) => void subscribe(filter), [connId])
  const onUnsubscribe = useCallback((filter: string) => void unsubscribe(filter), [connId])
  const onReuse = useCallback(
    (topic: string, text: string, format: string) => {
      reuseSeq.current += 1
      setReuse({ seq: reuseSeq.current, topic, text, format })
      setUi(connId, { publish: true })
    },
    [connId, setUi],
  )
  /** 在消息列表里点了一条消息：详情停在它上面。 */
  const onPickMessage = useCallback(
    (seq: number) => {
      setPinnedSeq(seq)
      setUi(connId, { main: true, pane: 'detail' })
    },
    [connId, setUi],
  )
  // 工具栏上主题的中文名（topic 翻译）。只取当前选中的这一个，换主题、规范变了重取
  const specStamp = useStore((s) => s.specStamp)
  const selectedFull = selected?.full ?? ''
  const [barTname, setBarTname] = useState('')
  useEffect(() => {
    setBarTname('')
    if (!selectedFull) return
    let cancelled = false
    void svc.TopicNames(connId, [selectedFull])
      .then((got) => {
        if (!cancelled) setBarTname(got?.[selectedFull] ?? '')
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [connId, selectedFull, specStamp])

  // 选中的主题记到 store 里：界面内存超限自动重载、程序重新打开恢复页签之后按它把选中的主题恢复回来（2026-12-14 用户）。
  // 刚挂上时树里可能还没有选中（程序重新打开时连接刚建立、消息还没收回来），这时不能用空串把要恢复的主题冲掉；
  // 用户真的取消选中或者清空消息时由下面两处把它清掉
  useEffect(() => {
    if (!useStore.getState().tabs.includes(connId)) return
    if (selectedFull === '' && useStore.getState().resumeTopic[connId]) return
    useStore.setState((st) => (st.resumeTopic[connId] === selectedFull ? st : { resumeTopic: { ...st.resumeTopic, [connId]: selectedFull } }))
  }, [connId, selectedFull])

  /** 加载程序关闭前收到的消息：把这次会话开始以前的日志消息装回主题树和消息列表（2026-12-30 用户）。
   *  按钮只在日志里还有关闭前的消息、而且这次会话还没装过时显示（桌面端在运行数据里带着 ClosedPending） */
  const [closedBusy, setClosedBusy] = useState(false)
  // 加载完关闭前的消息后加一：主题树看到它就再试着把上次选中的主题选回来（原来树里找不到它、已经放弃了的情形）
  const [closedResumeNonce, setClosedResumeNonce] = useState(0)
  const onLoadClosed = useCallback(async () => {
    setClosedBusy(true)
    try {
      const r = await svc.LoadClosedMessages(connId)
      if (r.already) return
      // 装回来的消息已经算进主题树和历史：主题树从头重取一遍，消息列表、详情按新内容重来
      modelRef.current.rewatch()
      useStore.setState((st) => ({ clears: { ...st.clears, [connId]: (st.clears[connId] ?? 0) + 1 } }))
      // 上次选中、现在还没选回来的主题：装完就能在树上找到它了，让主题树再试一次
      if (useStore.getState().resumeTopic[connId] && modelRef.current.selected === 0) setClosedResumeNonce((n) => n + 1)
      toast(r.loaded > 0 ? `已加载关闭前的 ${fmtNum(r.loaded)} 条消息（${fmtNum(r.topics)} 个主题）` : '日志里没有关闭前的消息')
      void refreshStats()
    } catch (e) {
      toast(`加载关闭前的消息失败：${errMsg(e)}`, 'error')
    } finally {
      setClosedBusy(false)
    }
  }, [connId, toast, refreshStats])
  /** 在详情里自己选了要显示哪个主题：主题树里也跟着选中它。 */
  const onPickTopic = useCallback(
    async (full: string) => {
      try {
        const found = await svc.TreeByTopics(connId, [full])
        const node = found?.[0]
        if (!node) {
          toast('这个主题在树上还没有出现过')
          return
        }
        modelRef.current.reveal(node.id)
        modelRef.current.select(node.id)
        onTreeSelect(node)
      } catch (e) {
        toast(errMsg(e), 'error')
      }
    },
    [connId, onTreeSelect, toast],
  )
  /** 在详情里右键一个字段点了“统计这个字段”。 */
  const onStatField = useCallback(
    (path: string) => {
      presetSeq.current += 1
      setStatWant({ path, nonce: presetSeq.current })
      setUi(connId, { main: true, pane: 'stats' })
    },
    [connId, setUi],
  )
  /** 要录制某个范围的消息：打开右边一列的录制页，范围预先填好。 */
  const onRecord = useCallback(
    (filter: string) => {
      presetSeq.current += 1
      setRecordPreset({ filter, nonce: presetSeq.current })
      setUi(connId, { main: true, pane: 'record' })
    },
    [connId, setUi],
  )
  /** 用户要管翻译规范。规范是全局的，窗口只有一个：带着字段进来（右键一个值选了“翻译这个字段…”）的停在“逐条编辑”，
   *  规则的主题范围和字段预先填好；只带着主题进来的（工具栏上的齿轮）停在“规范库”。 */
  const onSpecs = useCallback(
    (topic: string, field?: string) => {
      if (field !== undefined) setSpecDialog({ tab: 'rules', connId, topic, field, nonce: Date.now() })
      else setSpecDialog({ tab: 'library', connId, topic, nonce: Date.now() })
    },
    [connId, setSpecDialog],
  )

  const filterActive =
    !!conn &&
    ((conn.filter.include?.length ?? 0) + (conn.filter.exclude?.length ?? 0) + (conn.filter.containsAny?.length ?? 0) > 0 ||
      conn.filter.regex !== '' ||
      conn.filter.expr !== '' ||
      conn.filter.minSize > 0 ||
      conn.filter.maxSize > 0)
  // 采集过滤里有写错的项，或者条件表达式在一些消息上算不出来时，桌面端会给出说明
  const filterProblem = stats?.filterProblem ?? ''

  /** 点图标栏上管右边一列的按钮：这一列开着、显示的正是这一页时就收起来，否则打开并切到这一页。 */
  const toggleMain = (pane: MainPane, ...alike: MainPane[]) => {
    const showing = ui.main && (ui.pane === pane || alike.includes(ui.pane))
    setUi(connId, showing ? { main: false } : { main: true, pane })
  }

  // 右边一列开着时概览看不见了，运行数据挪到工具栏上

  // 右边这一列的第一行：页签（详情、统计）在左，导出和收起在右。页签只有跟着选中主题走的这两页；
  // 客户端、录制、日志是整条连接的，从图标栏打开，这里只写一个标题。
  // 详情和统计把这一行的两头接进自己最上面的一行里（主题、条数那些和页签同一行），不再单独占一行（2026-12-10 用户：三行合成两行）
  const topicPane = ui.pane === 'detail' || ui.pane === 'stats'
  const head: ReactNode = (
    <>
      <SegTabs<MainPane>
        value={(topicPane ? ui.pane : 'none') as MainPane}
        onChange={(pane) => setUi(connId, { pane })}
        items={[
          { value: 'detail', label: '详情' },
          { value: 'stats', label: '统计', dot: statsDot },
        ]}
      />
      {!topicPane && <span className="main-pane-title">{CONN_PANE_LABEL[ui.pane] ?? ''}</span>}
    </>
  )
  // 导出和收起包成一组：第一行放不下、要折行时两个一起折到下一行，不会把收起的叉单独甩出去（2026-12-11 用户：注意所有面板的换行问题）
  const tail: ReactNode = (
    <span className="topic-tail">
      {topicPane && (
        <Menu icon="download" title="导出消息">
          {selected && (
            <button type="button" onClick={() => setExporting({ scope: 'topic', node: selected })}>
              {selected.children > 0 ? '导出这个分支的消息…' : '导出这个主题的消息…'}
            </button>
          )}
          <button type="button" onClick={() => setExporting({ scope: 'recent', node: selected })}>
            导出最近消息…
          </button>
        </Menu>
      )}
      <IconButton className="is-close" icon="close" title="收起这一列，改看概览" onClick={() => setUi(connId, { main: false })} />
    </span>
  )
  // 当前选中的主题只在工具栏上写一处（原来在消息列表的标题和详情的头部各写一遍，2026-12-14 用户：重复）。
  // 消息抽屉开着时，这一组往右挪到和下面消息列表的左沿对齐（2026-12-30 用户：顶部的主题跟消息列表左对齐，主题还在顶部）：
  // 对齐量出来写进 marginLeft，挪出来的地方用一条竖线隔开
  const topicFull = selected?.full ?? ''
  const topicGroup = (
    <span className="bar-topic" data-bar-topic="" ref={topicRef} style={ui.messages ? { marginLeft: topicShift } : undefined} title={topicFull ? `${topicFull}\n本级 ${fmtNum(selected?.own ?? 0)} 条，含下级 ${fmtNum(selected?.total ?? 0)} 条` : undefined}>
      <TopicPicker connId={connId} current={topicFull} onPick={(full) => void onPickTopic(full)} />
      {topicFull && barTname && <span className="bar-topic-name ellipsis" title={`${barTname}\n来自翻译规范`}>{barTname}</span>}
      {topicFull && <CopyButton text={topicFull} />}
    </span>
  )

  return (
    <div className="session">
      {/* 竖向的图标栏，从上到下就是界面从左到右的顺序：主题、消息，然后是右边的详情、客户端、录制、日志，最下面是发布。
          连接列表收进了页签栏（点页签栏上的“连接”弹出），图标栏上不再有它 */}
      <nav className="rail" title="按住一个图标拖到另一个上面，可以调整顺序">
        {/* 新建连接的加号放在最上面。新连接默认用当前这条连接的协议：在 Kafka 连接上点的，多半是想再建一条 Kafka */}
        <button type="button" className="rail-add" title="新建连接" style={{ order: railOrderOf('conn') + 5 }} onClick={() => setEditing(newConnection(protocol))}>
          <Icon name="plus" size={15} />
          <span className="rail-label">新建</span>
        </button>
        <RailButton {...railDragProps('tree')} icon="tree" label="主题" active={ui.tree} onClick={() => setUi(connId, { tree: !ui.tree })} />
        {/* 消息抽屉不跟着“有没有选主题”禁用（2026-12-16 用户：消息按钮没有高亮）：
            抽屉开着、按钮却是灰的，看着像没选中。没选主题时抽屉自己会写一句“先在主题树里点一个主题” */}
        <RailButton {...railDragProps('messages')} icon="messages" label="消息" active={ui.messages} onClick={() => setUi(connId, { messages: !ui.messages })} />
        <RailButton {...railDragProps('main')} icon="panelRight" label="详情" active={ui.main && (ui.pane === 'detail' || ui.pane === 'stats')} onClick={() => toggleMain('detail', 'stats')} />
        <RailButton {...railDragProps('publish')} icon="send" label="发布" active={ui.publish} onClick={() => setUi(connId, { publish: !ui.publish })} />
        <RailButton {...railDragProps('clients')} icon="users" label="客户端" active={ui.main && ui.pane === 'clients'} onClick={() => toggleMain('clients')} />
        <RailButton {...railDragProps('record')} icon="record" label="录制" active={ui.main && ui.pane === 'record'} live={recording} onClick={() => toggleMain('record')} />
        <RailButton {...railDragProps('log')} icon="log" label="日志" active={ui.main && ui.pane === 'log'} onClick={() => toggleMain('log')} />
      </nav>

      <div className="workspace">
        {/* 一行放下连接状态和常用操作。连接的名称和图标已经在页签上，这里不再重复；订阅挪进了主题抽屉 */}
        <div className="session-bar">
          {/* 主题树收着、消息抽屉开着时，消息列表从最左边开始：主题组排到订阅栏前面，才能往左贴齐列表的左沿；
              其它时候保持“订阅栏 → 主题”的原有顺序（2026-12-30 用户：主题还在顶部，只是跟消息列表左对齐） */}
          {ui.messages && !ui.tree && topicGroup}
          {!(ui.messages && !ui.tree) && (
            <SubsBar connId={connId} canSub={canSubscribe(protocol)} canList={canListTopics(protocol)} live={live} activeScope={treeScope} onScope={setTreeScope} onSubscribe={onSubscribe} onUnsubscribe={onUnsubscribe} onOpenTopics={() => setTopicsOpen(true)} />
          )}
          <i className="bar-sep" />
          {/* 录制状态、运行数据、采集过滤和清空都是这条连接的：紧跟在连接状态后面，
              中间一条细线隔开，一眼看得出这一组是给当前连接用的（以前隔着一大段空白，分不清属于谁） */}
          {ui.messages && !ui.tree && (
            <SubsBar connId={connId} canSub={canSubscribe(protocol)} canList={canListTopics(protocol)} live={live} activeScope={treeScope} onScope={setTreeScope} onSubscribe={onSubscribe} onUnsubscribe={onUnsubscribe} onOpenTopics={() => setTopicsOpen(true)} />
          )}
          {/* 当前选中的主题：一直留在工具栏上的这个位置（2026-12-30 用户：主题还在顶部，不要放到消息列表内，只是跟列表对齐）。
              消息抽屉开着时，这一组按量出来的差值往右挪，左沿和下面消息列表的左沿对齐（见 topicShift）；
              列表的左沿比它还靠左时（比如订阅栏很长）不挪。点它可以搜一个主题换过去，复制按钮跟在它后面 */}
          {!(ui.messages && !ui.tree) && topicGroup}
          <i className="bar-sep" title="下面是这条连接的运行数据和操作" />
          {/* 程序重新打开、恢复连接以后内存里还没有消息：按一下把关闭前记在日志里的消息装回来（主题树、消息列表、详情都能看） */}
          {/* 日志里还有这次打开以前的消息、还没装回来时显示（装过就不再出现；清空日志后重新判断） */}
          {(stats?.closedPending ?? false) && (
            <button type="button" className="chip-btn load-closed-btn" disabled={closedBusy} title="把上次关闭前记在日志里的消息装回主题树和消息列表（最近 2000 条，更早的用消息列表底部的“加载更多”接着看）" onClick={() => void onLoadClosed()}>
              <Icon name="history" size={13} />
              {closedBusy ? '加载中…' : '加载关闭前消息'}
            </button>
          )}
          {recording && (
            <button type="button" className="chip-btn is-live" title="正在录制这条连接的消息，点击打开录制" onClick={() => setUi(connId, { main: true, pane: 'record' })}>
              <i className="live-dot" />
              录制中
            </button>
          )}
          <IconButton
            icon="filter"
            active={filterActive}
            className={filterProblem ? 'has-problem' : undefined}
            title={filterProblem || '采集过滤：这条连接里匹配的消息在计数和存储之前就被丢弃'}
            onClick={() => setFilterOpen(true)}
          />
          {info?.error && (
            <span className="session-error ellipsis" title={info.error}>
              {info.error}
            </span>
          )}
          <span className="spacer" />
          {/* 清理放在右边、紧挨着断开（原来这里还有“本地保存”开关：日志现在自动保存每条消息并按天保留，
              重启后消息列表直接从日志读回，本地保存和日志重复，已经合并进日志，2026-12-29 用户要求优化重复功能） */}
          <span className="keep-history">
            <button type="button" className="chip-btn clean-btn" title="清理：勾选要清空的内容（收到的消息、当前主题的消息、发送历史、日志）" onClick={() => setCleanOpen(true)}>
              <Icon name="trash" size={15} />
              清理
            </button>
          </span>
          {/* 连接状态（已连接/连接中/已断开）挪到后面，和断开/连接按钮挨在一起（2026-12-30 用户） */}
          <StateBadge state={state} error={info?.error} />
          {/* 断开放在最右、贴着右边框：原来在左边，和旁边的图标离得近，容易误点 */}
          <button
            type="button"
            className={'power-btn' + (live ? ' is-on' : '')}
            title={live ? '断开连接。收到的主题和历史消息会留着，再点一下可以在原页面接着连' : state === 'connecting' ? '正在连接…' : '连接'}
            disabled={state === 'connecting'}
            onClick={() => void toggleConnect()}
          >
            <Icon name="power" size={13} />
            <span>{live ? '断开' : '连接'}</span>
          </button>
        </div>

        <div className="session-body" ref={bodyRef}>
          {/* 主题树（连接列表收进了页签栏的弹出面板，这一列不再有它） */}
          <Drawer
            side="left"
            open={ui.tree}
            size={treeW}
            min={LAYOUT_LIMITS.tree[0]}
            max={LAYOUT_LIMITS.tree[1]}
            onResize={(size) => saveLayout({ tree: clamp(size, LAYOUT_LIMITS.tree[0], LAYOUT_LIMITS.tree[1]) })}
          >
            <PanelBoundary name="主题树">
            <TopicTree
              connId={connId}
              counts={counts}
              rates={rates}
              last={treeLast}
              canSub={canSubscribe(protocol)}
              canList={canListTopics(protocol)}
              live={live}
              selected={selected}
              onSelect={onTreeSelect}
              onDeselect={onTreeDeselect}
              onPublishTopic={onPublishTopic}
              treeQuery={treeScope}
              onScope={setTreeScope}
              onSubscribe={onSubscribe}
              onOpenTopics={() => setTopicsOpen(true)}
              onExport={onExportNode}
              onClearBranch={(node) => void clearBranch(node)}
              onShowMessages={(node) => {
                onTreeSelect(node)
                setUi(connId, { messages: true })
              }}
              onRecord={onRecord}
              onClearRetain={(topic) => void clearRetain(topic)}
              onRatesChanged={() => void refreshStats()}
              locate={locateReq}
              resumeNonce={closedResumeNonce}
            />
            </PanelBoundary>
          </Drawer>

          {/* ③ 消息：默认收着，耗性能，要看的时候再抽出来 */}
          <Drawer
            side="left"
            open={ui.messages}
            size={msgW}
            min={LAYOUT_LIMITS.messages[0]}
            max={LAYOUT_LIMITS.messages[1]}
            onResize={(size) => saveLayout({ messages: clamp(size, LAYOUT_LIMITS.messages[0], LAYOUT_LIMITS.messages[1]) })}
          >
            <PanelBoundary name="消息列表">
              <MessageList connId={connId} node={selected} selectedSeq={pinnedSeq} rates={rates} onClose={() => setUi(connId, { messages: false })} onSelect={onPickMessage} onReuse={onReuse} onLocate={onLocateTopic} onLoadClosed={onLoadClosed} />
            </PanelBoundary>
          </Drawer>

          {/* ④ 详情（统计），下面是发布。这一列关着的时候显示概览 */}
          <div className="main-col">
            {ui.main ? (
              <div className="main-card">
                {!topicPane && (
                  <div className="drawer-tabs">
                    {head}
                    <span className="spacer" />
                    {tail}
                  </div>
                )}
                {ui.pane === 'stats' ? (
                  <PanelBoundary key="stats" name="统计"><Suspense fallback={null}><StatsPanel connId={connId} node={selected} want={statWant} head={head} tail={tail} /></Suspense></PanelBoundary>
                ) : ui.pane === 'clients' ? (
                  <PanelBoundary key="clients" name="客户端"><Suspense fallback={null}><ClientsPanel connId={connId} /></Suspense></PanelBoundary>
                ) : ui.pane === 'record' ? (
                  <PanelBoundary key="record" name="录制"><Suspense fallback={null}><RecordPanel connId={connId} preset={recordPreset} /></Suspense></PanelBoundary>
                ) : ui.pane === 'log' ? (
                  <PanelBoundary key="log" name="日志"><Suspense fallback={null}><LogPanel connId={connId} onOpenClients={() => setUi(connId, { main: true, pane: 'clients' })} /></Suspense></PanelBoundary>
                ) : (
                  <PanelBoundary key="detail" name="详情"><DetailPanel
                    connId={connId}
                    node={selected}
                    latest={latest}
                    pinnedSeq={pinnedSeq}
                    paused={detailPaused}
                    head={head}
                    tail={tail}
                    onTogglePause={toggleDetailPause}
                    onUnpin={() => setPinnedSeq(0)}
                    onReuse={onReuse}
                    onStatField={onStatField}
                    onSpecs={onSpecs}
                    onPickSeq={setPinnedSeq}
                  /></PanelBoundary>
                )}
              </div>
            ) : (
              <div className="canvas-cell">
                <PanelBoundary key="overview" name="概览"><Overview
                  connId={connId}
                  node={selected}
                  stats={stats}
                  latest={latest}
                  onOpenMain={() => setUi(connId, { main: true, pane: 'detail' })}
                  onOpenMessages={() => setUi(connId, { messages: true })}
                  onOpenPublish={() => setUi(connId, { publish: true })}
                  onPublishTopic={onPublishTopic}
                  onSubscribe={onSubscribe}
                  onRecord={onRecord}
                  onExport={() => setExporting({ scope: 'topic', node: selected })}
                  onOpenFilter={() => setFilterOpen(true)}
                /></PanelBoundary>
              </div>
            )}

            <Drawer
              className="publish-drawer"
              side="bottom"
              open={ui.publish}
              size={publishH}
              min={LAYOUT_LIMITS.publish[0]}
              max={LAYOUT_LIMITS.publish[1]}
              onResize={(size) => saveLayout({ publish: clamp(size, LAYOUT_LIMITS.publish[0], LAYOUT_LIMITS.publish[1]) })}
            >
              <PanelBoundary key="publish" name="发布"><Suspense fallback={null}><PublishPanel
                connId={connId}
                protocol={protocol}
                live={live}
                topicHint={selected?.full ?? null}
                reuse={reuse}
                onClose={() => setUi(connId, { publish: false })}
                // 发送历史和表单上下分这块高度，表单太矮时历史只剩一条缝，打开历史时先把抽屉拉高；
                // 关历史时再缩回拉高之前的高度（用户中途自己拖过抽屉的话，保留用户拖的）。
                // 原来关了历史抽屉不缩回去，内容框比打开历史之前大出一截（2026-12-17 用户：发送历史关闭后内容框大小不能恢复）
                onHistoryToggle={(open) => {
                  if (open) {
                    publishHBeforeHistory.current = publishH < 380 ? publishH : undefined
                    if (publishH < 380) saveLayout({ publish: 380 })
                  } else {
                    const before = publishHBeforeHistory.current
                    publishHBeforeHistory.current = undefined
                    if (before !== undefined && publishH === 380) saveLayout({ publish: before })
                  }
                }}
                // 内容框上面的横杠调的也是抽屉的高度
                height={publishH}
                onResize={(size) => saveLayout({ publish: clamp(size, LAYOUT_LIMITS.publish[0], LAYOUT_LIMITS.publish[1]) })}
              /></Suspense></PanelBoundary>
            </Drawer>
          </div>
        </div>
      </div>

      {filterOpen && conn && <FilterDialog connId={connId} filter={conn.filter} problem={filterProblem} onClose={() => setFilterOpen(false)} />}
      {exporting && <ExportDialog connId={connId} scope={exporting.scope} node={exporting.node} onClose={() => setExporting(null)} />}
      {topicsOpen && <BrokerTopicsDialog connId={connId} onClose={() => setTopicsOpen(false)} />}
      {cleanOpen && (
        <Suspense fallback={null}><CleanDialog connId={connId} topic={selected} received={stats?.store?.usedMsgs ?? 0} local={local?.messages !== undefined ? { messages: local.messages, bytes: local.bytes } : null} onClose={() => setCleanOpen(false)} onClean={onClean} /></Suspense>
      )}
    </div>
  )
}

interface RailProps {
  icon: string
  label: string
  /** 鼠标停上去的提示。不填就只显示名字。 */
  title?: string
  active: boolean
  /** 有正在进行的事情时，在图标上点一个红点，例如正在录制。 */
  live?: boolean
  disabled?: boolean
  onClick: () => void
}

/** RailButton 是图标栏上的一个按钮：只有图标，名字放在提示里。 */
function RailButton({ icon, label, title, active, live = false, disabled = false, onClick, ...rest }: RailProps & React.ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button
      type="button"
      className={'rail-btn' + (active ? ' is-active' : '') + (live ? ' is-live' : '')}
      {...rest}
      title={(title ?? label) + (live ? '（正在进行）' : '')}
      disabled={disabled}
      onClick={onClick}
    >
      <Icon name={icon} size={20} />
      {/* 功能名显示在图标下面（2026-12-11 用户）：字号小一点，栏宽加到放得下三个字 */}
      <span className="rail-label">{label}</span>
      {live && <i className="rail-dot" />}
    </button>
  )
}
