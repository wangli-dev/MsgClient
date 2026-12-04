// 主题树：按层级显示主题。默认一行只有一个主题；打开了“最新消息”之后，每一行分两行：上面是主题名和消息数，
// 下面是名下最新的一条消息（和它的翻译、相对上一条的变化）。
// 不铺斑马纹；选中的行是蓝色，来了新消息的行闪一下青绿色，两种颜色分得开，连续来消息的行不会一直闪。
// 这条连接的订阅也在这个抽屉里管理，平时收着只留一行“已订阅 N”，点开才一个个排下来：点一下只在树上显示那个订阅范围里的主题，
// 右边的小叉退订；添加订阅、服务器主题一直露在外面。收藏的主题排在最上面。
import { memo, useEffect, useRef, useState, type KeyboardEvent } from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import { errMsg, svc } from '../api'
import { fmtNum, fmtRate } from '../format'
import { useStore } from '../store'
import { levelColor, useTree } from '../tree'
import { branchFilter, leafOf, subPlaceholder, type MessageDigest, type NodeInfo, type Settings } from '../types'
import { DigestLoading, DigestText, TopicPath } from './bits'
import { Icon } from './Icon'
import { ContextMenu, CopyButton, IconButton, Popover, Switch, type MenuItem } from './ui'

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
  /** 用户要求订阅某个过滤器。 */
  onSubscribe: (filter: string) => void
  /** 用户要求退订某个过滤器。 */
  onUnsubscribe: (filter: string) => void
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
}

/** 一行只有一个主题时的高度。 */
const ROW_ONE = 29
/** 一行分两层（主题、最新消息）时的高度。 */
const ROW_TWO = 46
/** “收藏”这个分组标题那一行的高度。 */
const HEAD = 26
/** 一次“全部展开”最多取回多少个主题。 */
const MAX_EXPAND = 3000
/** 一行接连来消息时，两次闪烁之间至少隔这么久，毫秒。 */
const FLASH_GAP = 3000
/** 有新消息的行闪一下用的颜色，深浅主题各一个。选中的行是蓝色，这里用青绿色，两种状态分得开。 */
const FRESH = { dark: 'rgba(45, 212, 191, 0.34)', light: 'rgba(13, 148, 136, 0.26)' }

/** 列表里的一行：收藏分组的标题，或者一个主题。 */
type Row = { kind: 'head' } | { kind: 'node'; node: NodeInfo; depth: number; pinned: boolean }

/** 一个订阅过滤器里写死的那一段开头：`farm/#` 是 `farm/`，`sensors` 是 `sensors`。拿它当过滤关键字，筛出来的就是这个订阅范围里的主题。
 *  第一段里就有通配符的（`#`、`+/x`）管着整棵树，返回空串。 */
function subScope(filter: string): string {
  const i = filter.search(/[+#*]/)
  return i < 0 ? filter : filter.slice(0, i)
}

const emptyNode = (full: string): NodeInfo => ({
  id: 0, name: leafOf(full), full, own: 0, total: 0, leaves: 0, rate: 0, preview: '', trans: '', lastAt: 0, lastSize: 0, retain: false,
  lastFull: '', lastSeq: 0, children: 0, mod: 0,
})

/** TopicTree 显示一个连接的主题树，支持按关键字过滤、键盘上下左右浏览、收藏主题和右键菜单。 */
export const TopicTree = memo(function TopicTree({
  connId, counts, rates, last, canSub, canList, live, selected, onSelect, onDeselect, onPublishTopic, onSubscribe, onUnsubscribe, onOpenTopics,
  onExport, onClearBranch, onShowMessages, onRecord, onClearRetain, onRatesChanged,
}: Props) {
  const model = useTree(connId)
  const refreshMs = useStore((s) => s.settings?.uiRefreshMs ?? 250)
  const hideSys = useStore((s) => s.settings?.hideSysTopics ?? false)
  const theme = useStore((s) => s.theme)
  const protocol = useStore((s) => s.connections.find((c) => c.id === connId)?.protocol ?? 'mqtt')
  const pins = useStore((s) => s.connections.find((c) => c.id === connId)?.pins ?? [])
  const subs = useStore((s) => s.connections.find((c) => c.id === connId)?.subscriptions ?? [])
  // 消息被清空之后，手里缓存的摘要都不作数了
  const clearSeq = useStore((s) => s.clears[connId] ?? 0)
  // 订阅列表是不是展开着。默认收起；同一个连接切走再切回来还照上次的样子（只在这次运行里记得）
  const [subsOpen, setSubsOpen] = useState(() => subsOpenByConn.get(connId) ?? false)
  const saveSettings = useStore((s) => s.saveSettings)
  const toast = useStore((s) => s.toast)
  const refresh = useStore((s) => s.refreshConnections)
  const [query, setQuery] = useState('')
  const [results, setResults] = useState<NodeInfo[] | null>(null)
  const [menu, setMenu] = useState<{ x: number; y: number; node: NodeInfo } | null>(null)
  // 添加订阅的输入框是不是打开了，里面填着什么
  const [adding, setAdding] = useState(false)
  const [newSub, setNewSub] = useState('')
  const [digests, setDigests] = useState<Map<number, MessageDigest>>(() => new Map())
  const parentRef = useRef<HTMLDivElement>(null)
  // 正在取子节点的节点
  const loading = useRef(new Set<number>())
  // 正在“全部展开”，这时不重复发起
  const expanding = useRef(false)
  const digestPending = useRef(new Set<number>())
  // 取过变化摘要的消息。取过却没有结果（内容已经被淘汰）的就不再取、也不放占位
  const digestTried = useRef(new Set<number>())
  // 正在取变化摘要的那一批流水号，上一批没回来之前不发新的
  const digestBusy = useRef(false)
  const rowEls = useRef(new Map<number, HTMLElement>())
  // 每个节点上一条消息的时间，和上一次闪烁的时刻。接着上一条就来的新消息不闪，隔了一会儿才来的才闪
  const lastAts = useRef(new Map<number, number>())
  const lastFlash = useRef(new Map<number, number>())
  const searching = query.trim() !== ''
  const rowH = last ? ROW_TWO : ROW_ONE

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
    void tick()
    const timer = window.setInterval(() => void tick(), Math.max(refreshMs, 250))
    return () => {
      stopped = true
      window.clearInterval(timer)
    }
  }, [connId, model, refreshMs, pins, last])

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

  const rows: Row[] = searching
    ? (results ?? []).map((node) => ({ kind: 'node', node, depth: 0, pinned: false }))
    : [
        ...(pins.length > 0 ? [{ kind: 'head' } as Row] : []),
        ...pins.map((full) => ({ kind: 'node', node: model.nodes.get(model.idOf(full)) ?? emptyNode(full), depth: 0, pinned: true }) as Row),
        ...model.visibleRows().map((r) => ({ kind: 'node', node: r.node, depth: r.depth, pinned: false }) as Row),
      ]
  const heading = searching ? `主题（匹配 ${rows.length}）` : '主题'

  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => parentRef.current,
    estimateSize: (i) => (rows[i]?.kind === 'head' ? HEAD : rowH),
    overscan: 8,
  })
  const items = virtualizer.getVirtualItems()
  const visible = items.map((v) => rows[v.index]).filter((r): r is Extract<Row, { kind: 'node' }> => r.kind === 'node')

  // 给看得见的那几行取变化摘要。摘要要解析内容，所以只算显示出来的，滚动到哪儿算到哪儿
  const digestKey = last ? visible.map((r) => r.node.lastSeq).join(',') : ''
  useEffect(() => {
    if (!last || digestBusy.current) return
    const need = [...new Set(visible.map((r) => r.node.lastSeq))].filter((seq) => seq > 0 && !digests.has(seq) && !digestPending.current.has(seq) && !digestTried.current.has(seq))
    if (need.length === 0) return
    for (const seq of need) {
      digestPending.current.add(seq)
      digestTried.current.add(seq)
    }
    digestBusy.current = true
    // 滚动过程中稍等一下再取，滚过去了的行就不用算了
    let started = false
    const t = window.setTimeout(() => {
      started = true
      svc.MessageDigests(connId, need)
        .then((got) => {
          if (!got) return
          setDigests((old) => {
            const next = new Map(old)
            for (const k in got) next.set(Number(k), got[k] as MessageDigest)
            // 攒多了就清一次，看得见的行会重新取
            if (next.size > 4000) {
              digestTried.current.clear()
              return new Map()
            }
            return next
          })
        })
        .catch(() => undefined)
        .finally(() => {
          digestBusy.current = false
          for (const seq of need) digestPending.current.delete(seq)
        })
    }, 40)
    return () => {
      window.clearTimeout(t)
      if (!started) {
        // 还没发出去就被新一轮的刷新打断了：把“正忙着”的标记也撤掉，不然之后再也不取了
        for (const seq of need) digestPending.current.delete(seq)
        digestBusy.current = false
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connId, digestKey])

  // 搜索是在整棵树里搜的，搜到的主题上面几级可能都收着、树里还没有它：先把它记下来，右边的内容才找得到它
  const pickedFromSearch = useRef<NodeInfo | null>(null)

  // 清掉关键字之后，把从搜索结果里选中的那个主题的上级一级一级取回并展开，让它在树上露出来、是选中的
  useEffect(() => {
    const node = pickedFromSearch.current
    if (searching || !node || model.selected !== node.id) return
    pickedFromSearch.current = null
    void (async () => {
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
      // 树很长时把它滚到看得见的地方。收藏的主题排在最上面
      window.setTimeout(() => {
        const at = model.visibleRows().findIndex((r) => r.node.id === node.id)
        if (at >= 0) virtualizer.scrollToIndex(at + (pins.length > 0 ? pins.length + 1 : 0), { align: 'auto' })
      }, 0)
    })()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searching, connId, model])

  useEffect(() => {
    setDigests(new Map())
    digestTried.current.clear()
    lastAts.current.clear()
  }, [clearSeq])

  /** 展开或者收起订阅列表，并记下这次的选择。 */
  const toggleSubs = () => {
    const next = !subsOpen
    subsOpenByConn.set(connId, next)
    setSubsOpen(next)
  }

  // 名下最新的一条换了，就是来了新消息。隔了一会儿才有新消息的行闪一下青绿色；接着上一条就来的（这个主题一直在发消息）不闪，
  // 免得消息一密满屏都在闪。闪的是盖在行上面的一层，行自己的底色不变，选中的行始终是蓝色。
  // 闪哪一行：消息落在哪个主题上就闪哪一行。那一行此刻没画出来（它的上级收着，或者还没取回来），就闪离它最近的、画着的那一行——
  // 也就是上级收着时闪父主题，展开着时闪子主题
  useEffect(() => {
    const now = Date.now()
    for (const { node } of visible) {
      if (node.id === 0) continue
      const prevAt = lastAts.current.get(node.id)
      if (prevAt !== undefined && node.lastSeq > 0 && node.lastAt !== prevAt && now - prevAt >= FLASH_GAP) {
        let full = node.lastFull || node.full
        let target = node.id
        for (;;) {
          const id = model.idOf(full)
          if (id && rowEls.current.has(id)) {
            target = id
            break
          }
          const at = full.lastIndexOf('/')
          if (at < 0) break
          full = full.slice(0, at)
        }
        if (now - (lastFlash.current.get(target) ?? 0) >= FLASH_GAP) {
          rowEls.current.get(target)?.querySelector('.tree-flash')?.animate?.([{ opacity: 1 }, { opacity: 0 }], { duration: 1100, easing: 'ease-out' })
          lastFlash.current.set(target, now)
        }
      }
      lastAts.current.set(node.id, node.lastAt)
    }
  })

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
      // 选中的节点被收起来了，选中挪到它身上，右边的内容跟着换过去
      if (gone.includes(model.selected)) {
        model.select(node.id)
        onSelect(node)
      }
      // 收起后这些节点不再显示，告诉桌面端不用再为它们准备刷新数据
      model.collapse(node.id)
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

  const nodeMenu = (node: NodeInfo, pinned: boolean): MenuItem[] => {
    const branch = node.children > 0
    return [
      { label: '复制主题', icon: 'copy', onClick: () => void svc.ClipboardSetText(node.full) },
      { label: pinned ? '取消收藏' : '收藏主题', icon: 'star', title: '收藏的主题排在主题树的最上面，随连接保存', onClick: () => togglePin(node.full) },
      { label: '查看这个主题的消息', icon: 'messages', onClick: () => onShowMessages(node) },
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

  /** 把输入框里的过滤器订阅上。 */
  const addSubscription = () => {
    const f = newSub.trim()
    if (f === '') return
    setNewSub('')
    setAdding(false)
    onSubscribe(f)
  }

  const countTitle = (n: NodeInfo) => `本级 ${fmtNum(n.own)} 条，含下级 ${fmtNum(n.total)} 条${n.leaves > 1 ? `，${fmtNum(n.leaves)} 个主题` : ''}`

  return (
    <div className="tree-panel">
      <div className="drawer-head">
        <span className="panel-title">
          {heading}
          {!searching && counts && model.childCount.get(0) !== undefined && <span className="badge">{fmtNum(model.visibleRows().length)}</span>}
        </span>
        <span className="spacer" />
        {/* 显示什么集中在一个弹出面板里，开关挨着它管的东西 */}
        <Popover
          icon="eye"
          inset
          active={counts || rates || last}
          title="显示哪些内容：消息数、频率、最新消息"
          width={270}
        >
          <Switch checked={counts} onChange={(on) => saveSetting({ treeCounts: on })} label="消息数" hint="每个主题收到了多少条" />
          <Switch checked={rates} onChange={(on) => void toggleRates(on)} label="频率" hint="最近的速率。主题多、消息密时很占处理器，看完记得关" />
          <Switch checked={last} onChange={(on) => saveSetting({ treeLast: on })} label="最新消息" hint="每一行下面显示名下最新的一条和它的变化" />
          <Switch checked={!hideSys} onChange={(on) => saveSetting({ hideSysTopics: !on })} label="系统主题" hint="$ 开头的主题，是 Broker 自己的状态消息" />
        </Popover>
        <IconButton icon="expandAll" title="全部展开：把所有主题的下级都展开" onClick={() => void expandBranch(0, '整棵树')} />
        <IconButton icon="collapseAll" title="全部收起：只留最上面一层" onClick={collapseAll} />
      </div>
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
          <div className="empty small">{searching ? '没有匹配的主题' : pins.length > 0 ? '' : canSub ? '还没有主题。在上面添加一个订阅，或者等消息到达。' : '还没有主题。等消息到达。'}</div>
        )}
        <div style={{ height: virtualizer.getTotalSize(), position: 'relative' }}>
          {items.map((row) => {
            const r = rows[row.index]
            if (r.kind === 'head')
              return (
                <div key="head" className="tree-head" style={{ position: 'absolute', top: 0, left: 0, width: '100%', height: HEAD, transform: `translateY(${row.start}px)` }}>
                  <Icon name="star" size={12} />
                  收藏的主题
                </div>
              )
            const { node, depth, pinned } = r
            const hasKids = node.children > 0
            const open = model.expanded.has(node.id)
            const isSel = model.selected === node.id && node.id !== 0
            const color = levelColor(searching ? node.full.split('/').length - 1 : depth, theme)
            const d = last && node.lastSeq > 0 ? digests.get(node.lastSeq) : undefined
            const known = node.id !== 0
            // 第二行和上一行的主题名对齐：缩进、展开箭头、圆点各占的地方都算进去
            const subPad = 12 + depth * 14 + 20 + (node.own > 0 ? 11 : 0)
            return (
              <div
                key={(pinned ? 'p:' : 'n:') + node.full}
                ref={(el) => {
                  if (el && node.id) rowEls.current.set(node.id, el)
                  else if (node.id) rowEls.current.delete(node.id)
                }}
                className={'tree-row' + (isSel ? ' is-selected' : '') + (!known ? ' is-unknown' : '') + (open ? ' is-open' : '')}
                style={{ position: 'absolute', top: 0, left: 0, width: '100%', height: rowH, transform: `translateY(${row.start}px)` }}
                onClick={() => {
                  if (pinned) return pickNode(node)
                  // 有下级的节点点一下就展开或收起，同时选中它（不用先点一次选中、再点一次才展开）
                  if (hasKids && !searching) toggle(node)
                  if (searching) {
                    model.putNode(node)
                    pickedFromSearch.current = node
                  }
                  model.select(node.id)
                  onSelect(node)
                }}
                onContextMenu={(e) => {
                  e.preventDefault()
                  if (!known) return
                  if (!pinned) model.select(node.id)
                  setMenu({ x: e.clientX, y: e.clientY, node })
                }}
              >
                {/* 来了新消息时闪的那一层，平时透明 */}
                <i className="tree-flash" style={{ background: FRESH[theme] }} />
                {/* 层级线：上面每一层的展开箭头下面一条竖线，上下行连起来，看得出哪几行在同一个主题下面。
                    每层的箭头在这个主题的箭头左边 14 像素，所以从 22 像素起、每 14 像素一条，画到上一层为止 */}
                {depth > 0 && <i className="tree-guides" style={{ width: (depth - 1) * 14 + 1 }} />}
                <div className="tree-line">
                  <span className="tree-indent" style={{ width: 12 + depth * 14 }} />
                  <span className={`tree-twisty${hasKids && !pinned ? '' : ' is-empty'}`} onClick={(e) => hasKids && !pinned && !searching && (e.stopPropagation(), void toggle(node))}>
                    {hasKids && !pinned && <Icon name={open ? 'chevronDown' : 'chevronRight'} size={15} />}
                  </span>
                  {/* 自己收到过消息的主题，在名字前加一个圆点 */}
                  {node.own > 0 && <i className="tree-dot" style={{ background: color }} />}
                  <span className="tree-name ellipsis" style={{ color }} title={searching || pinned ? undefined : node.full}>
                    {searching || pinned ? <TopicPath topic={node.full} /> : node.name || '(空)'}
                  </span>
                  {node.retain && <span className="tag tag-retain">R</span>}
                  <span className="spacer" />
                  {rates && <span className="tree-rate">{node.rate >= 0.5 ? fmtRate(node.rate) : ''}</span>}
                  {counts && (
                    <span className="tree-count" title={known ? countTitle(node) : '这个主题还没有收到过消息'}>
                      {fmtNum(node.total)}
                    </span>
                  )}
                  <button
                    type="button"
                    className={'tree-pin' + (pins.includes(node.full) ? ' is-on' : '')}
                    title={pins.includes(node.full) ? '取消收藏' : '收藏主题：排在主题树的最上面'}
                    onClick={(e) => {
                      e.stopPropagation()
                      togglePin(node.full)
                    }}
                  >
                    <Icon name="star" size={13} />
                  </button>
                  {/* 复制图标放到这一行的最后 */}
                  <CopyButton text={node.full} />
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
                        {d ? <DigestText d={d} /> : !digestTried.current.has(node.lastSeq) && <DigestLoading />}
                      </>
                    ) : (
                      <span className="tree-preview is-empty">{known ? '还没有消息' : '还没有收到过这个主题的消息'}</span>
                    )}
                  </div>
                )}
              </div>
            )
          })}
        </div>
      </div>

      {/* 订阅平时收着，只留一行“已订阅 N”：点开才列出每个订阅（点一个就只在树上显示它范围里的主题，小叉退订）。
          添加订阅、服务器主题一直露在外面 */}
      {canSub && subsOpen && (
        <div className="tree-subs">
          {subs.map((s) => {
            const scope = subScope(s.filter)
            const on = scope !== '' && query.trim() === scope
            return (
              <span key={s.filter} className={'sub-chip sub-chip-sub' + (on ? ' is-on' : '')}>
                <button
                  type="button"
                  className="sub-chip-main mono"
                  disabled={scope === ''}
                  title={
                    (s.qos > 0 ? `服务质量 ${s.qos}\n` : '') +
                    (scope === ''
                      ? `${s.filter}\n这个订阅管着全部主题，不用再筛`
                      : `${s.filter}\n点一下只在树上显示这个订阅范围里的主题${on ? '，再点一下取消' : ''}`)
                  }
                  onClick={() => setQuery(on ? '' : scope)}
                >
                  {s.filter}
                  {s.qos > 0 && <span className="sub-chip-q">q{s.qos}</span>}
                </button>
                <button type="button" className="sub-chip-x" title={`取消订阅 ${s.filter}`} onClick={() => onUnsubscribe(s.filter)}>
                  <Icon name="close" size={11} />
                </button>
              </span>
            )
          })}
        </div>
      )}
      {adding && (
        <div className="tree-sub-add">
          <input
            className="input mono grow"
            placeholder={subPlaceholder(protocol)}
            spellCheck={false}
            autoFocus
            value={newSub}
            disabled={!live}
            onChange={(e) => setNewSub(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') addSubscription()
              if (e.key === 'Escape') setAdding(false)
            }}
          />
          <IconButton icon="check" title="订阅上面填的过滤器" disabled={!live || newSub.trim() === ''} onClick={addSubscription} />
        </div>
      )}

      {/* 当前选中的主题写全，不只有最后一段：树上的名字只显示本级，看不出它在上面的哪一层 */}
      {selected && !searching && (
        <div className="tree-current" title={`双击复制\n${selected.full}`}>
          <span className="tree-current-dot" style={{ background: levelColor(selected.full.split('/').length - 1, theme) }} />
          <TopicPath topic={selected.full} className="ellipsis" />
          <span className="spacer" />
          <CopyButton text={selected.full} />
          <IconButton icon="star" active={pins.includes(selected.full)} title={pins.includes(selected.full) ? '取消收藏' : '收藏主题'} onClick={() => togglePin(selected.full)} />
          <IconButton icon="close" title="取消选中" onClick={onDeselect} />
        </div>
      )}

      {(canSub || canList) && (
        <div className="tree-subs-bar">
          {canSub && (
            <button type="button" className={'sub-toggle' + (subsOpen ? ' is-open' : '')} title={subsOpen ? '收起订阅列表' : '展开订阅列表'} onClick={toggleSubs}>
              <Icon name={subsOpen ? 'chevronDown' : 'chevronRight'} size={12} />
              已订阅 {subs.length}
            </button>
          )}
          <span className="spacer" />
          {canSub && (
            <button type="button" className={'sub-chip sub-chip-add' + (adding ? ' is-on' : '')} title="添加一个订阅" onClick={() => setAdding((a) => !a)}>
              <Icon name="plus" size={12} />
              订阅
            </button>
          )}
          {canList && (
            <button type="button" className="sub-chip sub-chip-add" title="列出服务器上的全部主题，挑着订阅" onClick={onOpenTopics}>
              <Icon name="list" size={12} />
              服务器主题
            </button>
          )}
        </div>
      )}

      {menu && <ContextMenu x={menu.x} y={menu.y} items={nodeMenu(menu.node, pins.includes(menu.node.full))} onClose={() => setMenu(null)} />}
    </div>
  )
})

/** 每个连接的订阅列表是展开还是收着，默认收着。 */
const subsOpenByConn = new Map<string, boolean>()

/** 把“最近一条消息是什么时候来的”写成一句话，放在鼠标提示里。 */
function fmtWhen(ms: number): string {
  if (!ms) return '还没有消息'
  const diff = Math.max(0, Date.now() - ms)
  if (diff < 5000) return '刚刚'
  if (diff < 60000) return `${Math.floor(diff / 1000)} 秒前`
  if (diff < 3600000) return `${Math.floor(diff / 60000)} 分钟前`
  return new Date(ms).toLocaleString()
}
