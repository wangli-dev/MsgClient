// 主题树：按层级显示主题。默认一行只有一个主题；打开了“最新消息”之后，每一行分两行：上面是主题名和消息数，
// 下面是名下最新的一条消息（和它的翻译）。
// 树形视图不铺斑马纹，平铺列表视图铺；选中的行是蓝色，来了新消息的行闪一下青绿色，两种颜色分得开，连续来消息的行不会一直闪。
// 订阅在页签下的工具栏（SubsBar）里管理；这个抽屉可以在树形 / 平铺列表两种视图间切换。收藏的主题排在最上面（树形视图）。
import { memo, useEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent as ReactMouseEvent } from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import { errMsg, svc } from '../api'
import { fmtDateTime, fmtNum, fmtRate } from '../format'
import { useRefreshMs, useStore, useUiInterval } from '../store'
import { levelColor, useTree } from '../tree'
import { isCompact, treeRowHeights, uiFontScale } from '../density'
import { branchFilter, leafOf, subPlaceholder, type CaptureFilter, type NodeInfo, type Settings } from '../types'
import { TopicPath } from './bits'
import { Icon } from './Icon'
import { Button, ContextMenu, CopyButton, IconButton, Popover, Switch, type MenuItem } from './ui'

interface Props {
  connId: string
  /** 各主题的消息数是不是显示。数量本来就有，显示不显示只是界面上的事。 */
  counts: boolean
  /** 各主题的频率是不是显示。它和桌面端是不是在算频率是一回事。 */
  rates: boolean
  /** 每一行下面是不是显示名下最新的一条消息。 */
  last: boolean
  /** 这个协议能不能在连上之后随时加订阅。 */
  canSub: boolean
  /** 能不能列出服务器上的全部主题。 */
  canList: boolean
  /** 连接是不是连着。没连着时可以退订，不能加新的订阅。 */
  live: boolean
  /** 选中的主题，为空表示没有选中。 */
  selected: NodeInfo | null
  /** 用户在树上选了一个主题。 */
  onSelect: (node: NodeInfo) => void
  /** 用户取消了选中（点了“当前主题”一栏上的叉）。 */
  onDeselect: () => void
  /** 用户要把某个主题填进发布表单。 */
  onPublishTopic: (topic: string) => void
  /** 外面（工具栏的订阅栏）设置的过滤词：只显示某个订阅范围里的主题。空串表示不筛。 */
  treeQuery: string
  /** 用户点了一个订阅（或取消），树上按这个范围显示。 */
  onScope: (scope: string) => void
  /** 用户要求订阅某个过滤器（右键菜单里的“订阅这个主题”）。 */
  onSubscribe: (filter: string) => void
  /** 用户要看服务器上的全部主题。 */
  onOpenTopics: () => void
  /** 用户要导出某个节点及其下级的历史消息。 */
  onExport: (node: NodeInfo) => void
  /** 用户要清空某个节点及其下级的消息。 */
  onClearBranch: (node: NodeInfo) => void
  /** 用户要在消息抽屉里看某个主题的消息。 */
  onShowMessages: (node: NodeInfo) => void
  /** 用户要把某个分支设成录制范围，打开录制抽屉。 */
  onRecord: (filter: string) => void
  /** 用户要清除某个主题上的保留消息。 */
  onClearRetain: (topic: string) => void
  /** 频率统计的开关变了，外面据此马上取一份最新的运行数据。 */
  onRatesChanged: () => void
  /** 消息面板的“在主题树里定位当前主题”发出的请求（node 是要露出来的主题，nonce 每次点都换）。 */
  locate?: { node: NodeInfo; nonce: number } | null
  /** 外面加载了关闭前的消息之后加一：上次选中的主题现在可能在树上了，再试着把它选回来 */
  resumeNonce?: number
}

/** 一次“全部展开”最多取回多少个主题。 */
const MAX_EXPAND = 3000

/** 列表里的一行：收藏分组的标题，或者一个主题。 */
type Row = { kind: 'head' } | { kind: 'node'; node: NodeInfo; depth: number; pinned: boolean }

/** topicMatches 按 MQTT 的主题过滤器规则看一个主题在不在范围里（和桌面端 core.TopicMatch 一样：+ 匹配一层，# 匹配后面所有层）。 */
function topicMatches(filter: string, topic: string): boolean {
  let f = filter
  let t = topic
  for (;;) {
    const fi = f.indexOf('/')
    const ti = t.indexOf('/')
    const fs = fi < 0 ? f : f.slice(0, fi)
    const ts = ti < 0 ? t : t.slice(0, ti)
    if (fs === '#') return true
    if (fs !== '+' && fs !== ts) return false
    if (ti < 0) return fi < 0 || f.slice(fi + 1) === '#'
    if (fi < 0) return false
    f = f.slice(fi + 1)
    t = t.slice(ti + 1)
  }
}

const emptyNode = (full: string): NodeInfo => ({
  id: 0, name: leafOf(full), full, own: 0, total: 0, leaves: 0, rate: 0, preview: '', trans: '', lastAt: 0, lastSize: 0, retain: false,
  lastFull: '', lastSeq: 0, children: 0, mod: 0,
})

/** TopicTree 显示一个连接的主题树，支持按关键字过滤、键盘上下左右浏览、收藏主题和右键菜单。 */
export const TopicTree = memo(function TopicTree({
  connId, counts, rates, last, canSub, canList, live, selected, onSelect, onDeselect, onPublishTopic, onOpenTopics,
  onExport, onClearBranch, onShowMessages, onRecord, onClearRetain, onRatesChanged, treeQuery, onScope, onSubscribe, locate, resumeNonce,
}: Props) {
  const model = useTree(connId)
  const refreshMs = useRefreshMs(connId)
  // 界面刷新的节拍：窗口在后台时放慢，最小化或者离开久了就停（0 表示停，见 store 的 UiCadence）
  const pollMs = useUiInterval(Math.max(refreshMs, 250))
  const flatMs = useUiInterval(Math.max(refreshMs, 500))
  const hideSys = useStore((s) => s.settings?.hideSysTopics ?? false)
  // 主题树里的中文名（topic 翻译）默认不显示（2026-12-15 用户）：只对规范里起了名字的主题有用，
  // 开着时每一行都多一段文字，树窄了更挤。开关在主题抽屉的“显示”里，也记在设置里给新连接用
  const showNames = useStore((s) => s.settings?.treeTopicNames ?? false)
  // 主题数（“(N topic, M msg)”里的 N）：默认关着（2026-12-30 用户：主题数给个开关，默认关闭）
  const showTopicCounts = useStore((s) => s.settings?.treeTopicCounts ?? false)
  // 新消息闪点：有新消息进来时在数量旁边闪一下小圆点，不闪数字。默认开着（2026-12-30 用户：做成开关）
  const dotFlash = useStore((s) => s.settings?.treeDotFlash ?? true)
  const theme = useStore((s) => s.theme)
  const palette = useStore((s) => s.palette)
  // 一行多高跟着布局密度和全局字号走：紧凑时行矮一些，字调大时行也跟着高一点
  const density = useStore((s) => s.density)
  const compact = isCompact(density)
  const fontScale = useStore((s) => uiFontScale(s.settings?.uiFontSize))
  const heights = useMemo(() => treeRowHeights(density, fontScale), [density, fontScale])
  const protocol = useStore((s) => s.connections.find((c) => c.id === connId)?.protocol ?? 'mqtt')
  const connFilter = useStore((s) => s.connections.find((c) => c.id === connId)?.filter)
  const refreshConnections = useStore((s) => s.refreshConnections)
  const pins = useStore((s) => s.connections.find((c) => c.id === connId)?.pins ?? [])
  // 消息被清空之后，手里缓存的摘要都不作数了
  const clearSeq = useStore((s) => s.clears[connId] ?? 0)
  // 各主题的中文名（topic 翻译，2026-12-14 用户）：按看得见的主题一批一批取，取过的存着；规范变了重取
  const specStamp = useStore((s) => s.specStamp)
  const [tnames, setTnames] = useState<Map<string, string>>(() => new Map())
  const saveSettings = useStore((s) => s.saveSettings)
  const toast = useStore((s) => s.toast)
  const refresh = useStore((s) => s.refreshConnections)
  // 过滤词有两个来源：本组件的搜索框（搜整棵树），和工具栏订阅栏选中的订阅范围（treeQuery）。
  // 订阅栏选中的时候搜索框是空的，两个不会打架
  const [searchText, setSearchText] = useState('')
  const query = treeQuery !== '' ? treeQuery : searchText
  const setQuery = (v: string) => { setSearchText(v); if (v === '') onScope('') }
  const [results, setResults] = useState<NodeInfo[] | null>(null)
  const [menu, setMenu] = useState<{ x: number; y: number; node: NodeInfo } | null>(null)
  // 主题树最下面的快速订阅框（2026-12-30 用户）：输入主题过滤器回车就订阅，清空并保持焦点，可以连续输入
  const [quickSub, setQuickSub] = useState('')
  const quickSubRef = useRef<HTMLInputElement>(null)
  const parentRef = useRef<HTMLDivElement>(null)
  // 行组件是 memo 的：父组件刷新时没变化的行不重渲染，事件回调经这个每次渲染都更新的 ref 取最新闭包，不会拿到旧的
  const handlersRef = useRef<TreeRowHandlers>({ click: () => undefined, menu: () => undefined, toggle: () => undefined, togglePin: () => undefined })
  // 正在取子节点的节点
  const loading = useRef(new Set<number>())
  // 正在“全部展开”，这时不重复发起
  const expanding = useRef(false)
  // 正在取变化摘要的那一批流水号，上一批没回来之前不发新的
  const searching = query.trim() !== ''
  const rowH = last ? heights.two : heights.one

  // 抽屉关掉（或者换了连接）之后告诉桌面端：界面上不再显示任何节点，不用再记着它们等刷新
  // （2026-12-12 用户：关着的模块不要后台处理）。重新打开时把展开着的节点重新登记一遍，
  // 不然树模型还在、子节点都“取过”，桌面端那边却已经清空，计数和最新消息就不刷新了
  useEffect(() => {
    model.rewatch()
    return () => void svc.TreeUnwatchAll(connId).catch(() => undefined)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connId])

  // 轮询桌面端：补取展开节点的子节点，刷新有变化的节点，再取回收藏主题的状态。按设置的刷新间隔来。
  useEffect(() => {
    let stopped = false
    let running = false
    const tick = async () => {
      if (running || stopped) return
      running = true
      try {
        const ups = await svc.TreeUpdates(connId)
        if (stopped) return
        const fetched: [number, NodeInfo[]][] = []
        for (const p of model.nodesToLoad()) {
          if (loading.current.has(p)) continue
          loading.current.add(p)
          try {
            const kids = await svc.TreeChildren(connId, p)
            if (stopped) return
            fetched.push([p, kids ?? []])
          } catch {
            // 连接已经关闭时桌面端会报错，页签随即被收起，这里不用提示
          } finally {
            loading.current.delete(p)
          }
        }
        let pinned: NodeInfo[] = []
        if (pins.length > 0) pinned = (await svc.TreeByTopics(connId, pins).catch(() => [])) ?? []
        if (stopped) return
        // 全部取回来再一次性写进树里：每写一个节点都会让界面重画一次，分开写的话展开的节点一多就一卡一卡的
        model.beginBatch()
        try {
          if (ups && ups.length > 0) model.applyUpdates(ups)
          for (const [p, kids] of fetched) model.setChildren(p, kids)
          // 收藏的主题可能不在当前展开的范围里，单独记下它们的摘要
          for (const info of pinned) model.putNode(info)
        } finally {
          model.commit()
        }
      } catch {
        // 连接已经关闭时桌面端会报错，页签随即被收起，这里不用提示
      } finally {
        running = false
      }
    }
    // 停着的时候（窗口最小化、离开久了）连第一次也不取：回来的时候这个效应会重跑
    if (pollMs === 0) return
    void tick()
    const timer = window.setInterval(() => void tick(), pollMs)
    return () => {
      stopped = true
      window.clearInterval(timer)
    }
  }, [connId, model, pollMs, pins, last])

  // 输入关键字后在整棵树里搜索，稍等一下再发请求，避免每敲一个字都查一遍
  useEffect(() => {
    const q = query.trim()
    if (q === '') {
      setResults(null)
      return
    }
    let cancelled = false
    const t = window.setTimeout(() => {
      svc.TreeSearch(connId, q, 500)
        .then((r) => {
          if (!cancelled) setResults(r ?? [])
        })
        .catch(() => {
          if (!cancelled) setResults([])
        })
    }, 200)
    return () => {
      cancelled = true
      window.clearTimeout(t)
    }
  }, [connId, query])

  // 平铺列表视图：把所有收到过消息的主题拉平成一列（斑马纹），不按层级缩进
  const [flat, setFlat] = useState(loadTreeView)
  const [flatNodes, setFlatNodes] = useState<NodeInfo[] | null>(null)

  /** 算出当前要显示的行。搜索时是匹配结果；平铺时是全部末级主题；否则是收藏 + 展开着的树。 */
  const buildRows = (): Row[] =>
    searching
      ? (results ?? []).map((node) => ({ kind: 'node', node, depth: 0, pinned: false }))
      : flat
        ? (flatNodes ?? []).map((node) => ({ kind: 'node', node, depth: 0, pinned: false }) as Row)
        : [
            ...(pins.length > 0 ? [{ kind: 'head' } as Row] : []),
            ...pins.map((full) => ({ kind: 'node', node: model.nodes.get(model.idOf(full)) ?? emptyNode(full), depth: 0, pinned: true }) as Row),
            ...model.visibleRows().map((r) => ({ kind: 'node', node: r.node, depth: r.depth, pinned: false }) as Row),
          ]
  const rows = buildRows()
  // 平铺列表：不缩进、不画层级线，行与行之间铺斑马纹
  const flatRow = flat && !searching
  const heading = searching ? `主题（匹配 ${rows.length}）` : flat ? `主题（列表 ${rows.length}）` : '主题'

  // 平铺视图定时拉一份全部末级主题；搜索时不用（搜索结果是另一份）
  useEffect(() => {
    if (!flat || searching) {
      setFlatNodes(null)
      return
    }
    let stopped = false
    const tick = async () => {
      const r = await svc.TreeFlat(connId, MAX_EXPAND).catch(() => null)
      if (!stopped && r) setFlatNodes(r)
    }
    if (flatMs === 0) return
    void tick()
    const timer = window.setInterval(() => void tick(), flatMs)
    return () => {
      stopped = true
      window.clearInterval(timer)
    }
  }, [connId, flat, searching, flatMs, clearSeq])

  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => parentRef.current,
    estimateSize: (i) => (rows[i]?.kind === 'head' ? heights.head : rowH),
    overscan: 8,
  })
  // 行是按位置摆的，布局密度换了（紧凑、宽松）或者“最新消息”开关切换了（单行高变两行高），
// 要让列表按新的高度重新摆一遍，不然行和行会叠在一起
  useEffect(() => {
    virtualizer.measure()
  }, [virtualizer, heights, rowH])
  const items = virtualizer.getVirtualItems()


  // 搜索是在整棵树里搜的，搜到的主题上面几级可能都收着、树里还没有它：先把它记下来，右边的内容才找得到它
  const pickedFromSearch = useRef<NodeInfo | null>(null)

  /** 把一个树里可能还没有的主题的上级一级一级取回并展开（搜索结果里选中的、自动重载后恢复的都是这样），
   *  最后把它滚到看得见的地方。收藏的主题排在最上面。 */
  const revealPath = async (node: NodeInfo, center = false) => {
    const parts = node.full.split('/')
    let parent = 0
    for (let i = 0; i < parts.length; i++) {
      // 这一级的子节点还没取回来就先取
      if (!model.loaded.has(parent)) {
        const kids = await svc.TreeChildren(connId, parent).catch(() => null)
        if (kids === null) return
        model.setChildren(parent, kids)
      }
      const id = model.idOf(parts.slice(0, i + 1).join('/'))
      if (!id) return
      // 最后一级是它自己，不用展开
      if (i < parts.length - 1) model.expand(id)
      parent = id
    }
    // 树很长时把它滚到看得见的地方。收藏的主题排在最上面。
    // 上级刚展开时行数还没随 React 重画交给虚拟列表（它的 count 还是旧的），等它跟上再滚，
    // 滚完再看一眼目标行是不是真的到了视口中间（虚拟列表按新行数重新量过高度后会再调一次）
    // 虚拟列表按新的行数重新量高度前，scrollToIndex 会按旧的总高度把滚动位置夹住（目标在树底部时停在半路），
    // 所以这里直接按行号设滚动条位置，再按目标行实际画出来的位置补到视口中间（靠底时浏览器自己夹到最底）
    const nudge = (tries = 0) => {
      const host = parentRef.current
      if (!host) return
      const rowEl = host.querySelector('.tree-row.is-selected') as HTMLElement | null
      if (rowEl) {
        const hr = host.getBoundingClientRect()
        const rr = rowEl.getBoundingClientRect()
        let delta = 0
        if (center) delta = rr.top + rr.height / 2 - (hr.top + hr.height / 2)
        else if (rr.top < hr.top) delta = rr.top - hr.top
        else if (rr.bottom > hr.bottom) delta = rr.bottom - hr.bottom
        if (Math.abs(delta) > 1) host.scrollTop += delta
      }
      // 树面板的高度可能刚展开后还在变（例如底部的快速订阅条刚出来），
      // 连续几帧都按目标行的实际位置校正，不能调一次就停
      if (tries < 15) requestAnimationFrame(() => nudge(tries + 1))
    }
    let settle: ResizeObserver | null = null
    const scroll = (tries = 0) => {
      const host = parentRef.current
      const at = model.visibleRows().findIndex((r) => r.node.id === node.id)
      if (host && at >= 0 && virtualizer.options.count > at) {
        const rowEl = host.querySelector('.tree-row.is-selected') as HTMLElement | null
        const rr = rowEl?.getBoundingClientRect()
        const hr = host.getBoundingClientRect()
        const shown = !!rr && rr.top >= hr.top && rr.bottom <= hr.bottom
        if (center || !shown) {
          const index = at + (pins.length > 0 ? pins.length + 1 : 0)
          const target = center ? index * rowH - (host.clientHeight - rowH) / 2 : index * rowH
          host.scrollTop = Math.max(0, target)
          requestAnimationFrame(() => nudge())
          // 树面板刚展开时高度可能晚一点才定下来，尺寸变了再校正一次
          if (center && !settle && typeof ResizeObserver !== 'undefined') {
            settle = new ResizeObserver(() => requestAnimationFrame(() => nudge(15)))
            settle.observe(host)
            window.setTimeout(() => settle?.disconnect(), 5000)
          }
        }
        return
      }
      if (tries < 30) requestAnimationFrame(() => scroll(tries + 1))
    }
    // 定位过来的等两帧（行按新的展开状态画出来、抽屉展开的过渡也起了步）再滚，停在视口中间
    if (center) requestAnimationFrame(() => requestAnimationFrame(() => scroll()))
    else window.setTimeout(() => scroll(), 0)
  }

  // 清掉关键字之后，把从搜索结果里选中的那个主题的上级一级一级取回并展开，让它在树上露出来、是选中的
  useEffect(() => {
    const node = pickedFromSearch.current
    if (searching || !node || model.selected !== node.id) return
    pickedFromSearch.current = null
    void revealPath(node)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searching, connId, model])

  // 消息面板点“在主题树里定位当前主题”：回到完整树形视图（清掉搜索/订阅范围、退出平铺列表），
  // 把上级一级一级取回并展开，再滚到视口中间（2026-12-30 用户：定位到主题树的功能不见了）
  const locatePending = useRef<NodeInfo | null>(null)
  useEffect(() => {
    if (!locate) return
    if (query !== '') setQuery('')
    if (flat) {
      setFlat(false)
      saveTreeView(false)
    }
    locatePending.current = locate.node
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [locate?.nonce])
  useEffect(() => {
    const node = locatePending.current
    if (!node || searching || flat) return
    locatePending.current = null
    model.select(node.id)
    void revealPath(node, true)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searching, flat, locate?.nonce, connId, model])

  // 界面内存超限自动重载或程序重新打开恢复页签之后：把之前选中的主题选回来（2026-12-14 用户；2026-12-28 恢复上次连接时也要）。
  // 树是刚重新起来的，那个主题上面几级可能还没取回，所以和搜索结果一样逐级取回、展开。
  // 程序重新打开时连接刚建立、树里还一条消息都没有，TreeByTopics 头几次会是空的：隔一会儿再试，直到取到、用户自己选了别的主题或者超时。
  // 主题抽屉关着时不做，等它打开、这个组件挂上再做；用户已经自己选了别的主题就不抢
  const resumeTopic = useStore((st) => st.resumeTopic[connId] ?? '')
  const resumed = useRef('')
  useEffect(() => {
    // resumeNonce 变了（外面刚加载完关闭前的消息）时把“已经试过”的记号清掉，再试一次
    if (resumeNonce) resumed.current = ''
    if (resumeTopic === '' || resumed.current === resumeTopic || model.selected !== 0) return
    let cancelled = false
    let timer = 0
    let tries = 0
    const attempt = async () => {
      const node = (await svc.TreeByTopics(connId, [resumeTopic]).catch(() => null))?.[0]
      if (cancelled || model.selected !== 0) return
      if (!node) {
        // 连接刚建立时树里还没有消息：最多等约 18 秒，还没收到就放弃，不打扰用户
        if (tries++ < 60) timer = window.setTimeout(() => void attempt(), 300)
        return
      }
      resumed.current = resumeTopic
      model.putNode(node)
      model.select(node.id)
      onSelect(node)
      await revealPath(node)
    }
    void attempt()
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connId, resumeTopic, resumeNonce])

  /** 立刻取回一个节点的子节点。展开的时候不等下一次轮询，点了就出来。 */
  const loadChildren = async (id: number) => {
    if (loading.current.has(id)) return
    loading.current.add(id)
    try {
      const kids = await svc.TreeChildren(connId, id)
      model.setChildren(id, kids ?? [])
    } catch {
      // 连接已经关闭时桌面端会报错，页签随即被收起，这里不用提示
    } finally {
      loading.current.delete(id)
    }
  }

  const toggle = (node: NodeInfo) => {
    if (model.expanded.has(node.id)) {
      const gone = model.descendants(node.id)
      // 选中的节点被收起来了也不改选中：消息面板正在看的主题不该因为树收起而变。
      // 这一个节点的数据留着，其余的丢掉，下次展开时重新取
      model.collapse(node.id, model.selected)
      if (gone.length > 0) svc.TreeUnwatch(connId, gone).catch(() => undefined)
    } else {
      model.expand(node.id)
      if (!model.loaded.has(node.id)) void loadChildren(node.id)
    }
  }

  const collapseAll = () => {
    const gone = model.collapseAll()
    if (gone.length > 0) svc.TreeUnwatch(connId, gone).catch(() => undefined)
  }

  /** 一次展开一个节点名下的整棵子树。node 是节点编号，0 表示整棵树；what 用在提示里。 */
  const expandBranch = async (node: number, what: string) => {
    if (expanding.current) return
    expanding.current = true
    try {
      const [levels, truncated] = await svc.TreeBranch(connId, node, MAX_EXPAND)
      if (levels) model.applyBranch(levels)
      if (truncated) toast(`${what}下的主题太多，只展开了前 ${fmtNum(MAX_EXPAND)} 个。可以在某个分支上点右键，只展开它。`)
    } catch (e) {
      toast(errMsg(e), 'error')
    } finally {
      expanding.current = false
    }
  }

  /** 选中一个节点：主题树里选中它，并把它的上级都展开，让它在树上露出来。 */
  const pickNode = (node: NodeInfo) => {
    if (node.id === 0) return
    model.reveal(node.id)
    model.select(node.id)
    onSelect(node)
  }

  /** 选中第 index 行并把它滚到看得见的地方。 */
  const pick = (index: number) => {
    const r = rows[Math.min(rows.length - 1, Math.max(0, index))]
    if (!r || r.kind !== 'node') return
    model.select(r.node.id)
    onSelect(r.node)
    virtualizer.scrollToIndex(index, { align: 'auto' })
  }

  const onKey = (e: KeyboardEvent) => {
    if (searching || rows.length === 0) return
    const idx = rows.findIndex((r) => r.kind === 'node' && r.node.id === model.selected)
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      pick(idx < 0 ? 0 : idx + 1)
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      pick(idx < 0 ? rows.length - 1 : idx - 1)
    } else if (e.key === 'ArrowRight' && idx >= 0) {
      e.preventDefault()
      const row = rows[idx]
      if (row.kind !== 'node') return
      // 没展开就展开，已经展开就走到第一个下级
      if (model.expanded.has(row.node.id)) pick(idx + 1)
      else if (row.node.children > 0) toggle(row.node)
    } else if (e.key === 'ArrowLeft' && idx >= 0) {
      e.preventDefault()
      const row = rows[idx]
      if (row.kind !== 'node') return
      // 展开着就收起，否则回到上一级
      if (model.expanded.has(row.node.id)) toggle(row.node)
      else
        for (let j = idx - 1; j >= 0; j--) {
          const prev = rows[j]
          if (prev.kind === 'node' && prev.depth < row.depth) return pick(j)
        }
    }
  }

  const togglePin = (topic: string) => void svc.TogglePin(connId, topic).then(refresh).catch((e) => toast(errMsg(e), 'error'))

  /** 行上的点击：收藏的直接选中；有下级的点一下就展开或收起，同时选中它；搜索/平铺里的主题先记进树里。 */
  const clickRow = (node: NodeInfo, pinned: boolean) => {
    if (pinned) return pickNode(node)
    // 有下级的节点点一下就展开或收起，同时选中它（不用先点一次选中、再点一次才展开）；平铺视图没有层级，不展开
    if (node.children > 0 && !searching && !flatRow) toggle(node)
    if (searching) {
      model.putNode(node)
      pickedFromSearch.current = node
    } else if (flatRow) {
      // 平铺里的主题可能不在当前展开的树里，先记下来，右边的内容才找得到它
      model.putNode(node)
    }
    model.select(node.id)
    onSelect(node)
  }

  /** 行上的右键：选中它（收藏的不改选中）并弹出菜单。还没收到过消息的主题不弹。 */
  const menuRow = (e: ReactMouseEvent, node: NodeInfo, pinned: boolean) => {
    e.preventDefault()
    if (node.id === 0) return
    if (!pinned) model.select(node.id)
    setMenu({ x: e.clientX, y: e.clientY, node })
  }

  handlersRef.current = { click: clickRow, menu: menuRow, toggle, togglePin }

  /** 排除 / 取消排除一个主题范围：把它加进（或从）这条连接的采集过滤的“丢弃这些主题”里。
   *  匹配的消息在计数和存储之前就被丢掉，已有消息不动；在会话工具栏的“采集过滤”里也能看到和修改。 */
  const toggleReject = async (pattern: string, add: boolean) => {
    const cur: CaptureFilter = connFilter ?? { include: [], exclude: [], containsAny: [], regex: '', minSize: 0, maxSize: 0, expr: '' }
    const excl = cur.exclude ?? []
    const nextExclude = add ? (excl.includes(pattern) ? excl : [...excl, pattern]) : excl.filter((p) => p !== pattern)
    try {
      await svc.SetFilter(connId, { ...cur, exclude: nextExclude, include: cur.include ?? [], containsAny: cur.containsAny ?? [] })
      await refreshConnections()
      toast(add ? `已排除 ${pattern}：之后收到的消息不再计数和存储` : `已取消排除 ${pattern}`)
    } catch (e) {
      await refreshConnections().catch(() => undefined)
      toast(`操作失败：${errMsg(e)}`, 'error')
    }
  }

  const nodeMenu = (node: NodeInfo, pinned: boolean): MenuItem[] => {
    const branch = node.children > 0
    const rejectPat = branch ? branchFilter(protocol, node.full) : node.full
    const excl = connFilter?.exclude ?? []
    const exactRejected = excl.includes(rejectPat)
    const coveredRejected = !exactRejected && excl.some((p) => topicMatches(p, node.full))
    const rejectItem: MenuItem = exactRejected
      ? {
          label: `取消排除${branch ? '这个分支' : '这个主题'}`,
          icon: 'ban',
          title: `从采集过滤的丢弃主题里去掉 ${rejectPat}，之后这个主题范围的消息重新接收`,
          onClick: () => void toggleReject(rejectPat, false),
        }
      : coveredRejected
        ? { label: '已被采集过滤排除', icon: 'ban', disabled: true, title: '已有采集过滤条件把这个主题范围丢掉了；可在会话工具栏的“采集过滤”里改' }
        : {
            label: `排除${branch ? '这个分支' : '这个主题'}`,
            icon: 'ban',
            title: `把 ${rejectPat} 加进采集过滤的丢弃主题：之后匹配的消息在计数和存储之前丢掉（已有消息不动）；可在会话工具栏的采集过滤里查看`,
            onClick: () => void toggleReject(rejectPat, true),
          }
    return [
      { label: '复制主题', icon: 'copy', onClick: () => void svc.ClipboardSetText(node.full) },
      { label: pinned ? '取消收藏' : '收藏主题', icon: 'star', title: '收藏的主题排在主题树的最上面，随连接保存', onClick: () => togglePin(node.full) },
      { label: '查看这个主题的消息', icon: 'messages', onClick: () => onShowMessages(node) },
      rejectItem,
      { label: '发布到这个主题', icon: 'send', onClick: () => onPublishTopic(node.full) },
      ...(canSub ? [{ label: `订阅${branch ? '这个分支' : '这个主题'}`, icon: 'link', onClick: () => onSubscribe(branch ? branchFilter(protocol, node.full) : node.full) }] : []),
      { separator: true },
      { label: `录制${branch ? '这个分支' : '这个主题'}…`, icon: 'record', onClick: () => onRecord(branch ? branchFilter(protocol, node.full) : node.full) },
      { label: `导出${branch ? '这个分支' : '这个主题'}的消息…`, icon: 'export', onClick: () => onExport(node) },
      { label: `清空${branch ? '这个分支' : '这个主题'}的消息…`, icon: 'broom', title: '计数归零，历史消息丢掉，主题本身还留着', onClick: () => onClearBranch(node) },
      ...(node.retain && !branch
        ? [{ label: '清除保留消息…', icon: 'broom', title: '往这个主题发一条空的保留消息，Broker 就会把它存的保留消息清掉', onClick: () => onClearRetain(node.full) }]
        : []),
      ...(branch && !searching && !pinned
        ? [
            { separator: true },
            { label: '展开这个分支', icon: 'chevronDown', onClick: () => void expandBranch(node.id, `“${node.name || '(空)'}”`) },
            { label: '收起这个分支', icon: 'chevronUp', disabled: !model.expanded.has(node.id), onClick: () => toggle(node) },
          ]
        : []),
    ]
  }

  /** 改一项显示设置：界面立刻按新的来，然后存盘。 */
  const saveSetting = (patch: Partial<Settings>) => {
    void saveSettings(patch)
    if (patch.hideSysTopics !== undefined) {
      // 系统主题显示不显示，取决于根节点下面取回了哪些主题，让它重新取一遍
      collapseAll()
      model.reloadRoot()
    }
  }

  // 看得见的主题里还没有中文名的，去桌面端取一批（只挑规范里起了名字的）。规范变了、连接换了就重取。
  // 开关关着时一个都不取：桌面端不用按主题查规范，树大时省掉这一趟（2026-12-15 用户：主题翻译要开关、默认关）
  const visibleTopics = useMemo(() => (showNames ? rows.filter((r) => r.kind === 'node').map((r) => (r as { node: NodeInfo }).node.full) : []), [rows, showNames])
  const nameKey = visibleTopics.filter((t) => !tnames.has(t)).join('\n')
  useEffect(() => {
    if (nameKey === '') return
    let cancelled = false
    const topics = nameKey.split('\n')
    // 一批最多 200 个：树很大时不用一次把几千个主题都送过去
    void svc.TopicNames(connId, topics.slice(0, 200))
      .then((got) => {
        if (cancelled) return
        const out = got ?? {}
        if (Object.keys(out).length === 0) return
        setTnames((old) => {
          const next = new Map(old)
          for (const [t, n] of Object.entries(out)) if (n) next.set(t, n)
          return next
        })
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connId, nameKey, specStamp])

  /** 打开或关闭各主题的频率统计。关着的时候桌面端每秒不用把活跃的节点过一遍。 */
  const toggleRates = async (on: boolean) => {
    try {
      await svc.SetTreeRates(connId, on)
      // 桌面端把它记成了以后新打开的连接的默认值，界面上的设置跟着改
      useStore.setState((s) => (s.settings ? { settings: { ...s.settings, treeRates: on } } : {}))
      onRatesChanged()
    } catch (e) {
      toast(errMsg(e), 'error')
    }
  }

  /** 快速订阅：回车订阅输入的主题过滤器，清空输入框并保持焦点，方便连续加。 */
  const addQuickSub = () => {
    if (!live) return
    const f = quickSub.trim()
    if (f === '') return
    setQuickSub('')
    window.setTimeout(() => quickSubRef.current?.focus(), 0)
    onSubscribe(f)
  }

  return (
    <div className="tree-panel">
      <div className="drawer-head">
        <span className="panel-title">
          {heading}
          {/* 右边的数字徽标数的是树形视图里展开着的行数；列表视图的行数已经写在标题里，不再重复 */}
          {!searching && !flat && counts && model.childCount.get(0) !== undefined && <span className="badge">{fmtNum(model.visibleRows().length)}</span>}
        </span>
        <span className="spacer" />
        {/* 树形 / 列表视图切换：列表把所有主题拉平、斑马纹，一眼扫完 */}
        <IconButton
          icon={flat ? 'tree' : 'list'}
          active={flat}
          title={flat ? '换成树形视图：按层级显示主题' : '换成列表视图：所有主题拉平显示，斑马纹'}
          onClick={() => {
            const next = !flat
            setFlat(next)
            saveTreeView(next)
          }}
        />
        {/* 显示什么集中在一个弹出面板里，开关挨着它管的东西 */}
        <Popover
          icon="eye"
          inset
          active={counts || rates || last}
          title="显示哪些内容：消息数、频率、最新消息"
          width={270}
        >
          <Switch checked={counts} onChange={(on) => saveSetting({ treeCounts: on })} label="消息数" hint="每个主题收到了多少条" />
          <Switch
            checked={showTopicCounts}
            onChange={(on) => saveSetting({ treeTopicCounts: on })}
            disabled={!counts}
            label="主题数"
            hint="紧凑模式在消息数前面带上名下有多少个主题（2t·971m）；默认关着"
          />
          <Switch
            checked={dotFlash}
            onChange={(on) => saveSetting({ treeDotFlash: on })}
            label="新消息闪烁"
            hint="有新消息进来时在主题名后面闪一下小圆点（整棵树 2 秒内最多一次）；不闪数字，数字照常更新。默认开着"
          />
          <Switch checked={rates} onChange={(on) => void toggleRates(on)} label="频率" hint="最近的速率。主题多、消息密时很占处理器，看完记得关" />
          <Switch checked={last} onChange={(on) => saveSetting({ treeLast: on })} label="最新消息" hint="每一行下面显示名下最新的一条消息" />
          <Switch checked={showNames} onChange={(on) => saveSetting({ treeTopicNames: on })} label="主题中文名" hint="按翻译规范给主题显示中文名（规范里起了名字的才有）。只对配了规范的主题有用，默认关着" />
          <Switch checked={!hideSys} onChange={(on) => saveSetting({ hideSysTopics: !on })} label="系统主题" hint="$ 开头的主题，是 Broker 自己的状态消息" />
        </Popover>
        {/* 一键全部收起、全部展开：有展开着的就全部收起（只留最上面一层），全都收着就把整棵树展开。面板窄时只留图标。
            用 data 属性来认这个按钮：给 Button 传 className 会把它本来的 btn 类替换掉 */}
        {!flat && (
          <Button
            data-tree-fold=""
            icon={model.expanded.size <= 1 ? 'expandAll' : 'collapseAll'}
            title={model.expanded.size <= 1 ? '全部展开：把所有主题的下级都展开' : '全部收起：只留最上面一层'}
            onClick={model.expanded.size <= 1 ? () => void expandBranch(0, '整棵树') : collapseAll}
          >
            {model.expanded.size <= 1 ? '展开' : '折叠'}
          </Button>
        )}
      </div>
      {/* 订阅栏挪到了页签下的工具栏（SubsBar）；树按 treeQuery 这个外部过滤词显示订阅范围 */}
      <div className="tree-filter">
        <Icon name="search" size={14} />
        <input
          id="tree-filter"
          className="input"
          placeholder="过滤主题…（Ctrl+F）"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') setQuery('')
          }}
        />
        {query && <IconButton icon="close" title="清除" onClick={() => setQuery('')} />}
      </div>
      <div className="tree-body" ref={parentRef} tabIndex={0} onKeyDown={onKey}>
        {rows.length === 0 && (
          <div className="empty small">{searching ? '没有匹配的主题' : flat ? '还没有收到过消息的主题。' : pins.length > 0 ? '' : canSub ? '还没有主题。在下面的快速订阅框里加一个订阅，或者等消息到达。' : '还没有主题。等消息到达。'}</div>
        )}
        <div style={{ height: virtualizer.getTotalSize(), position: 'relative' }}>
          {items.map((row) => {
            const r = rows[row.index]
            if (r.kind === 'head')
              return (
                <div key="head" className="tree-head" style={{ position: 'absolute', top: 0, left: 0, width: '100%', height: heights.head, transform: `translateY(${row.start}px)` }}>
                  <Icon name="star" size={12} />
                  收藏的主题
                </div>
              )
            const { node, depth, pinned } = r
            return (
              <TreeRow
                key={(pinned ? 'p:' : 'n:') + node.full}
                node={node}
                depth={depth}
                pinned={pinned}
                isSel={model.selected === node.id && node.id !== 0}
                open={model.expanded.has(node.id)}
                flatRow={flatRow}
                searching={searching}
                counts={counts}
                showTopicCounts={showTopicCounts}
                dotFlash={dotFlash}
                rates={rates}
                last={last}
                compact={compact}
                pinsOn={pins.includes(node.full)}
                color={levelColor(searching || flatRow ? node.full.split('/').length - 1 : depth, theme, palette)}
                rowH={rowH}
                start={row.start}
                odd={row.index % 2 === 1}
                tname={showNames ? (tnames.get(node.full) ?? '') : ''}
                handlers={handlersRef}
              />
            )
          })}
        </div>
      </div>

      {/* 快速订阅框（2026-12-30 用户）：常驻在主题树最下面，输入主题过滤器回车订阅 */}
      {canSub && (
        <div className="tree-quick-sub">
          <Icon name="plus" size={12} />
          <input
            ref={quickSubRef}
            className="input input-sm mono"
            placeholder={subPlaceholder(protocol)}
            spellCheck={false}
            disabled={!live}
            title={live ? '快速订阅：输入主题过滤器，回车订阅；输入框会清空并保持焦点，可以连续输入' : '连接后才能添加订阅'}
            value={quickSub}
            onChange={(e) => setQuickSub(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && quickSub.trim() !== '') addQuickSub()
              if (e.key === 'Escape') setQuickSub('')
            }}
          />
        </div>
      )}

      {menu && <ContextMenu x={menu.x} y={menu.y} items={nodeMenu(menu.node, pins.includes(menu.node.full))} onClose={() => setMenu(null)} />}
    </div>
  )
})

/** 主题树行用到的事件回调。父组件每次渲染更新 ref，memo 的行里取到的始终是最新闭包。 */
interface TreeRowHandlers {
  click: (node: NodeInfo, pinned: boolean) => void
  menu: (e: ReactMouseEvent, node: NodeInfo, pinned: boolean) => void
  toggle: (node: NodeInfo) => void
  togglePin: (topic: string) => void
}

/** TreeRow 的入参：节点对象加上一批基本值。除 handlers（固定的 ref）外全部参与相等比较。 */
interface TreeRowProps {
  /** 这个主题的中文名（topic 翻译，来自翻译规范），没起名字时为空。 */
  tname: string
  node: NodeInfo
  depth: number
  pinned: boolean
  isSel: boolean
  open: boolean
  flatRow: boolean
  searching: boolean
  counts: boolean
  /** 消息数里带不带主题个数（主题数开关） */
  showTopicCounts: boolean
  /** 有新消息时在数量旁边闪一下小圆点（新消息闪点开关） */
  dotFlash: boolean
  rates: boolean
  last: boolean
  compact: boolean
  pinsOn: boolean
  color: string
  rowH: number
  start: number
  odd: boolean
  handlers: { current: TreeRowHandlers }
}

/** 数量徽标的鼠标提示：本级、含下级各多少条；开了“主题数”再写几个主题。 */
const countTitle = (n: NodeInfo, showTopics: boolean) =>
  `本级 ${fmtNum(n.own)} 条，含下级 ${fmtNum(n.total)} 条${showTopics && n.leaves > 1 ? `，${fmtNum(n.leaves)} 个主题` : ''}`

/** 行有没有变化：节点的修订号（mod，桌面端每次变化加一，缩略内容、翻译、最新一条的变化都算）加上几个便宜的计数，
 *  再加上这一行的显示状态。都没变就跳过重渲染——消息密集时树里大多数行每次轮询都没变。 */
function treeRowEqual(a: TreeRowProps, b: TreeRowProps): boolean {
  if (a.tname !== b.tname) return false
  const x = a.node
  const y = b.node
  return (
    x.id === y.id && x.full === y.full && x.name === y.name && x.mod === y.mod &&
    x.total === y.total && x.own === y.own && x.leaves === y.leaves && x.rate === y.rate &&
    x.retain === y.retain && x.children === y.children && x.lastSeq === y.lastSeq &&
    a.depth === b.depth && a.pinned === b.pinned && a.isSel === b.isSel && a.open === b.open &&
    a.flatRow === b.flatRow && a.searching === b.searching && a.counts === b.counts &&
    a.showTopicCounts === b.showTopicCounts && a.dotFlash === b.dotFlash && a.rates === b.rates && a.last === b.last && a.compact === b.compact && a.pinsOn === b.pinsOn &&
    a.color === b.color && a.rowH === b.rowH && a.start === b.start && a.odd === b.odd
  )
}

/** 新消息闪点的节流：点在主题名后面闪一下（2026-12-30 用户：整行闪效果不行，闪点放到主题后面、留点间距，
 *  闪烁 2 秒内最多一次）。整棵树 2 秒内最多闪一行、同一行 4 秒内不重复，只有自己直接收到消息的节点闪
 *  （父节点只是汇总，闪父节点反而离实际主题远）。动画时长 0.45 秒，期间行重画点也留着不重启。 */
const TREE_FLASH_COOLDOWN_MS = 2000
const ROW_FLASH_COOLDOWN_MS = 4000
const FLASH_DOT_MS = 450
let lastTreeFlashAt = 0

/** TreeRow 画主题树里的一行（收藏分组的标题行不在这里）。memo 住：轮询刷新时没变化的行整个跳过。 */
const TreeRow = memo(function TreeRow({ node, depth, pinned, isSel, open, flatRow, searching, counts, showTopicCounts, dotFlash, rates, last, compact, pinsOn, color, rowH, start, odd, tname, handlers }: TreeRowProps) {
  const hasKids = node.children > 0
  // 有新消息进来时数量会变：变大的那一下在主题名后面闪个小圆点（2026-12-30 用户：闪点放到主题后面、留间距，2 秒内最多一次）。
  // 不在 effect/state 里再触发一次重渲染：按 node.total 是否变大决定要不要记下这次闪烁，0.45 秒内行重画点都保留，
  // 闪一下由 CSS 自己完成（闪点不用实时时效，闪了就行，省性能）
  const prevTotal = useRef(node.total)
  const flashAt = useRef(0)
  const grew = node.total > prevTotal.current
  if (node.total !== prevTotal.current) prevTotal.current = node.total
  const now = performance.now()
  if (
    grew &&
    dotFlash &&
    node.own > 0 &&
    now - lastTreeFlashAt >= TREE_FLASH_COOLDOWN_MS &&
    now - flashAt.current >= ROW_FLASH_COOLDOWN_MS
  ) {
    lastTreeFlashAt = now
    flashAt.current = now
  }
  const showFlash = dotFlash && flashAt.current > 0 && now - flashAt.current < FLASH_DOT_MS
  const known = node.id !== 0
  // 第二行和上一行的主题名对齐：缩进、展开箭头、小叶子图标各占的地方都算进去（叶子图标 12 + 左右边距 1/3）
  const subPad = flatRow ? 8 : 12 + depth * 14 + 20 + (node.own > 0 ? 16 : 0)
  return (
    <div
      className={'tree-row' + (isSel ? ' is-selected' : '') + (!known ? ' is-unknown' : '') + (open ? ' is-open' : '') + (flatRow && odd ? ' is-odd' : '')}
      style={{ position: 'absolute', top: 0, left: 0, width: '100%', height: rowH, transform: `translateY(${start}px)` }}
      onClick={() => handlers.current.click(node, pinned)}
      onContextMenu={(e) => handlers.current.menu(e, node, pinned)}
    >
      {/* 层级线：上面每一层的展开箭头下面一条竖线，上下行连起来，看得出哪几行在同一个主题下面。
          每层的箭头在这个主题的箭头左边 14 像素，所以从 22 像素起、每 14 像素一条，画到上一层为止 */}
      {depth > 0 && <i className="tree-guides" style={{ width: (depth - 1) * 14 + 1 }} />}
      <div className="tree-line">
        <span className="tree-indent" style={{ width: flatRow ? 8 : 12 + depth * 14 }} />
        <span className={`tree-twisty${hasKids && !pinned && !flatRow ? '' : ' is-empty'}`} onClick={(e) => hasKids && !pinned && !searching && !flatRow && (e.stopPropagation(), void handlers.current.toggle(node))}>
          {hasKids && !pinned && !flatRow && <Icon name={open ? 'chevronDown' : 'chevronRight'} size={15} />}
        </span>
        {/* 自己收到过消息的主题，在名字前加一个小叶子图标（2026-12-30 用户：原来的圆点没用、没居中，还和闪烁点太像） */}
        {node.own > 0 && (
          <span className="tree-leaf" aria-hidden="true">
            <Icon name="leaf" size={12} style={{ color }} />
          </span>
        )}
        <span className="tree-name ellipsis" style={{ color }} title={searching || pinned || flatRow ? undefined : node.full}>
          {searching || pinned || flatRow ? <TopicPath topic={node.full} /> : node.name || '(空)'}
        </span>
        {/* 新消息闪点：跟在主题名后面、留 4px 间隔；2 秒最多闪一次，只闪一下不常驻 */}
        {showFlash && <i key={Math.round(flashAt.current)} className="tree-flash-dot" aria-hidden="true" />}
        {/* 主题的中文名（topic 翻译，2026-12-14 用户）：有名字才占地方，跟在主题名后面，最多占半行（紧凑模式也显示） */}
        {tname && (
          <span className="tree-tname ellipsis" title={`${tname}\n来自翻译规范`}>
            {tname}
          </span>
        )}
        {node.retain && <span className="tag tag-retain">R</span>}
        <span className="spacer" />
        {rates && <span className="tree-rate">{node.rate >= 0.5 ? fmtRate(node.rate) : ''}</span>}
        <button
          type="button"
          className={'tree-pin' + (pinsOn ? ' is-on' : '')}
          title={pinsOn ? '取消收藏' : '收藏主题：排在主题树的最上面'}
          onClick={(e) => {
            e.stopPropagation()
            handlers.current.togglePin(node.full)
          }}
        >
          <Icon name="star" size={13} />
        </button>
        {/* 复制图标放在数量左边。紧凑模式下收藏和复制平时藏着，收藏了/悬停才出现；数量始终在这一行最右边，
            不会因为星号或复制图标出现而往左挪，上下行的数量右沿才能对齐 */}
        <CopyButton text={node.full} />
        {/* 数量靠右排：紧凑模式用 t（主题）/ m（消息）单个字母代替 topic/msg，省宽度，右沿对齐 */}
        {compact && counts && (
          <span className="tree-inline-count" title={known ? countTitle(node, showTopicCounts) : '这个主题还没有收到过消息'}>
            {node.leaves > 1 && showTopicCounts ? `${fmtNum(node.leaves)}t·${fmtNum(node.total)}m` : `${fmtNum(node.total)}m`}
          </span>
        )}
        {!compact && counts && (
          <span className="tree-count" title={known ? countTitle(node, showTopicCounts) : '这个主题还没有收到过消息'}>
            {fmtNum(node.total)}
          </span>
        )}
      </div>
      {last && (
        <div className="tree-sub" style={{ paddingLeft: subPad }}>
          {node.lastSeq > 0 ? (
            <>
              {/* 父节点显示的是下级里最新的那条，写出它是哪个子主题的 */}
              {node.lastFull && node.lastFull !== node.full && <span className="tree-sub-from">{leafOf(node.lastFull)}</span>}
              <span className="tree-preview" title={fmtWhen(node.lastAt)}>
                {node.preview || '(空)'}
              </span>
              {/* 翻译紧跟在消息后面：配了字段翻译的，这里直接看到“设备状态: 运行” */}
              {node.trans && <span className="tree-trans">{node.trans}</span>}
              {/* 变化也跟在后面，是同一行的一部分。还没取回来时先放个占位，免得新消息一来这一截先空一下 */}
            </>
          ) : (
            <span className="tree-preview is-empty">{known ? '还没有消息' : '还没有收到过这个主题的消息'}</span>
          )}
        </div>
      )}
    </div>
  )
}, treeRowEqual)

/** 主题树视图（树形 / 平铺列表）记在本机，下次打开照旧。 */
const TREE_VIEW_KEY = 'msgclient.treeView'

/** 读出记住的视图：是不是平铺列表。 */
function loadTreeView(): boolean {
  try {
    return localStorage.getItem(TREE_VIEW_KEY) === 'list'
  } catch {
    return false
  }
}

/** 记下视图选择。 */
function saveTreeView(flat: boolean): void {
  try {
    localStorage.setItem(TREE_VIEW_KEY, flat ? 'list' : 'tree')
  } catch {
    // 存不下就算了，下次打开回到树形
  }
}

/** 把“最近一条消息是什么时候来的”写成一句话，放在鼠标提示里。 */
function fmtWhen(ms: number): string {
  if (!ms) return '还没有消息'
  const diff = Math.max(0, Date.now() - ms)
  if (diff < 5000) return '刚刚'
  if (diff < 60000) return `${Math.floor(diff / 1000)} 秒前`
  if (diff < 3600000) return `${Math.floor(diff / 60000)} 分钟前`
  return fmtDateTime(ms)
}
