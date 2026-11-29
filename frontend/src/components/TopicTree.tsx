// 主题树：按层级显示主题。每一行分两行：上面是主题名和消息数，下面是名下最新的一条消息，后面跟着它相对上一条的变化。
// 鼠标停在一行上会浮出这条消息的完整内容。收藏的主题排在最上面。
import { memo, useEffect, useRef, useState, type KeyboardEvent } from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import { errMsg, svc } from '../api'
import { fmtAgo, fmtNum, fmtRate } from '../format'
import { useStore } from '../store'
import { levelColor, useTree } from '../tree'
import { leafOf, type MessageDigest, type NodeInfo, type Settings } from '../types'
import { DigestLoading, DigestText, TopicPath } from './bits'
import { MessagePopover, type HoverMsg } from './MessagePopover'
import { Icon } from './Icon'
import { ContextMenu, IconButton, type MenuItem } from './ui'

interface Props {
  connId: string
  /** 各主题的消息数是不是显示。数量本来就有，显示不显示只是界面上的事。 */
  counts: boolean
  /** 各主题的频率是不是显示。它和桌面端是不是在算频率是一回事。 */
  rates: boolean
  /** 选中的主题，为空表示没有选中。 */
  selected: NodeInfo | null
  /** 用户在树上选了一个主题。 */
  onSelect: (node: NodeInfo) => void
  /** 用户取消了选中（点了“当前主题”一栏上的叉）。 */
  onDeselect: () => void
  /** 用户要把某个主题填进发布表单。 */
  onPublishTopic: (topic: string) => void
  /** 用户要求订阅某个分支。 */
  onSubscribe: (filter: string) => void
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

/** 普通一行的高度：主题一行，最新消息一行。 */
const ROW = 46
/** “收藏”这个分组标题那一行的高度。 */
const HEAD = 26
/** 一次“全部展开”最多取回多少个主题。 */
const MAX_EXPAND = 3000
/** 鼠标停多久才浮出内容，避免快速划过时一路都在取。 */
const HOVER_MS = 200
/** 有新消息的行闪一下的颜色，深浅主题各一个。 */
const FRESH = { dark: 'rgba(59, 130, 246, 0.30)', light: 'rgba(37, 99, 235, 0.24)' }

/** 列表里的一行：收藏分组的标题，或者一个主题。 */
type Row = { kind: 'head' } | { kind: 'node'; node: NodeInfo; depth: number; pinned: boolean }

/** 一个订阅过滤器里写死的那一段开头：`farm/#` 是 `farm/`，`sensors` 是 `sensors`。拿它当过滤关键字，筛出来的就是这个订阅范围里的主题。
 *  第一段里就有通配符的（`#`、`+/x`）管着整棵树，返回空串。 */
function subScope(filter: string): string {
  const i = filter.search(/[+#]/)
  return i < 0 ? filter : filter.slice(0, i)
}

const emptyNode = (full: string): NodeInfo => ({
  id: 0, name: leafOf(full), full, own: 0, total: 0, leaves: 0, rate: 0, preview: '', lastAt: 0, lastSize: 0, retain: false,
  lastFull: '', lastSeq: 0, children: 0, mod: 0,
})

/** TopicTree 显示一个连接的主题树，支持按关键字过滤、键盘上下左右浏览、收藏主题和右键菜单。 */
export const TopicTree = memo(function TopicTree({
  connId, counts, rates, selected, onSelect, onDeselect, onPublishTopic, onSubscribe, onExport, onClearBranch, onShowMessages, onRecord, onClearRetain,
  onRatesChanged,
}: Props) {
  const model = useTree(connId)
  const refreshMs = useStore((s) => s.settings?.uiRefreshMs ?? 250)
  const hideSys = useStore((s) => s.settings?.hideSysTopics ?? false)
  const theme = useStore((s) => s.theme)
  const pins = useStore((s) => s.connections.find((c) => c.id === connId)?.pins ?? [])
  const subs = useStore((s) => s.connections.find((c) => c.id === connId)?.subscriptions ?? [])
  const protocol = useStore((s) => s.connections.find((c) => c.id === connId)?.protocol ?? 'mqtt')
  const toast = useStore((s) => s.toast)
  const refresh = useStore((s) => s.refreshConnections)
  const [query, setQuery] = useState('')
  const [results, setResults] = useState<NodeInfo[] | null>(null)
  const [menu, setMenu] = useState<{ x: number; y: number; node: NodeInfo } | null>(null)
  // 正在悬浮预览的那条消息和触发它的那一行
  const [hover, setHover] = useState<{ msg: HoverMsg; el: HTMLElement } | null>(null)
  const [digests, setDigests] = useState<Map<number, MessageDigest>>(() => new Map())
  const parentRef = useRef<HTMLDivElement>(null)
  // 正在取子节点的节点
  const loading = useRef(new Set<number>())
  // 正在“全部展开”，这时不重复发起
  const expanding = useRef(false)
  const digestPending = useRef(new Set<number>())
  // 取过变化摘要的消息。取过却没有结果（内容已经被淘汰）的就不再取、也不放占位
  const digestTried = useRef(new Set<number>())
  const hoverTimer = useRef(0)
  // 正在取变化摘要的那一批流水号，上一批没回来之前不发新的
  const digestBusy = useRef(false)
  const rowEls = useRef(new Map<number, HTMLElement>())
  const lastSeqs = useRef(new Map<number, number>())
  const searching = query.trim() !== ''

  const hideHover = () => {
    window.clearTimeout(hoverTimer.current)
    setHover((h) => (h ? null : h))
  }
  /** 鼠标离开一行：晚一点再收卡片，给它留出移到卡片上的时间。 */
  const hideHoverLater = () => {
    window.clearTimeout(hoverTimer.current)
    hoverTimer.current = window.setTimeout(hideHover, 180)
  }
  const keepHover = () => window.clearTimeout(hoverTimer.current)

  /** 鼠标停在一行上：稍等一下浮出这条消息的内容。el 是这一行的元素，卡片贴着它放。 */
  const startHover = (node: NodeInfo, el: HTMLElement) => {
    if (node.id === 0 || node.lastSeq === 0) return
    window.clearTimeout(hoverTimer.current)
    hoverTimer.current = window.setTimeout(() => {
      setHover({ msg: { seq: node.lastSeq, topic: node.lastFull || node.full, recvAt: node.lastAt, size: node.lastSize }, el })
    }, HOVER_MS)
  }

  // 轮询桌面端：补取展开节点的子节点，刷新有变化的节点，再取回收藏主题的状态。
  // 每个主题都显示名下最新的消息，所以节点一有变化就要刷新；按设置的刷新间隔来。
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
  }, [connId, model, refreshMs, pins])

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

  useEffect(() => () => window.clearTimeout(hoverTimer.current), [])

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
    estimateSize: (i) => (rows[i]?.kind === 'head' ? HEAD : ROW),
    overscan: 8,
  })
  const items = virtualizer.getVirtualItems()
  const visible = items.map((v) => rows[v.index]).filter((r): r is Extract<Row, { kind: 'node' }> => r.kind === 'node')

  // 给看得见的那几行取变化摘要。摘要要解析内容，所以只算显示出来的，滚动到哪儿算到哪儿
  const digestKey = visible.map((r) => r.node.lastSeq).join(',')
  useEffect(() => {
    if (digestBusy.current) return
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

  // 名下最新的一条换了，就是来了新消息：让这一行闪一下
  useEffect(() => {
    const flash = FRESH[theme]
    for (const { node } of visible) {
      if (node.id === 0) continue
      const prev = lastSeqs.current.get(node.id)
      if (prev !== undefined && node.lastSeq > 0 && prev !== node.lastSeq) {
        rowEls.current.get(node.id)?.animate?.([{ backgroundColor: flash }, { backgroundColor: 'rgba(0, 0, 0, 0)' }], { duration: 900, easing: 'ease-out' })
      }
      lastSeqs.current.set(node.id, node.lastSeq)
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
      ...(protocol === 'mqtt' ? [{ label: `订阅${branch ? '这个分支' : '这个主题'}`, icon: 'link', onClick: () => onSubscribe(node.full + (branch ? '/#' : '')) }] : []),
      { separator: true },
      { label: `录制${branch ? '这个分支' : '这个主题'}…`, icon: 'record', onClick: () => onRecord(node.full + (branch ? '/#' : '')) },
      { label: `导出${branch ? '这个分支' : '这个主题'}的消息…`, icon: 'export', onClick: () => onExport(node) },
      { label: `清空${branch ? '这个分支' : '这个主题'}的消息…`, icon: 'ban', title: '计数归零，历史消息丢掉，主题本身还留着', onClick: () => onClearBranch(node) },
      ...(node.retain && !branch
        ? [{ label: '清除保留消息…', icon: 'trash', title: '往这个主题发一条空的保留消息，Broker 就会把它存的保留消息清掉', onClick: () => onClearRetain(node.full) }]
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

  /** 保存一项设置并让界面立刻按新的来。 */
  const saveSetting = async (patch: Partial<Settings>) => {
    const st = useStore.getState().settings
    if (!st) return
    const next = { ...st, ...patch }
    useStore.setState({ settings: next })
    if (patch.hideSysTopics !== undefined) {
      // 系统主题显示不显示，取决于根节点下面取回了哪些主题，让它重新取一遍
      collapseAll()
      model.reloadRoot()
    }
    try {
      await svc.SaveSettings(next)
    } catch (e) {
      toast(`保存设置失败：${errMsg(e)}`, 'error')
    }
  }

  /** 打开或关闭各主题的频率统计。关着的时候桌面端每秒不用把活跃的节点过一遍。 */
  const toggleRates = async () => {
    const next = !rates
    try {
      await svc.SetTreeRates(connId, next)
      // 桌面端把它记成了以后新打开的连接的默认值，界面上的设置跟着改
      useStore.setState((s) => (s.settings ? { settings: { ...s.settings, treeRates: next } } : {}))
      onRatesChanged()
    } catch (e) {
      toast(errMsg(e), 'error')
    }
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
        {/* 开关放在它管的东西旁边：数量、频率、系统主题都显示在下面的树上 */}
        <IconButton icon="hash" active={counts} title={counts ? '不显示各主题的消息数' : '显示各主题的消息数（含下级）'} onClick={() => void saveSetting({ treeCounts: !counts })} />
        <IconButton
          icon="gauge"
          active={rates}
          title={rates ? '关闭各主题的频率统计' : '统计各主题的频率。主题多、消息密的时候很占处理器，看完记得关'}
          onClick={() => void toggleRates()}
        />
        <IconButton icon="sys" active={!hideSys} title={hideSys ? '显示 $ 开头的系统主题' : '隐藏 $ 开头的系统主题'} onClick={() => void saveSetting({ hideSysTopics: !hideSys })} />
        <i className="icon-sep" />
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
      {/* 这条连接的订阅。点一个就只在树上显示这个订阅范围里的主题，选中的那个高亮着，再点一下取消（借鉴同类工具里订阅和主题挨着的做法）。
          Kafka 的主题在连接的设置里选，没有订阅过滤器 */}
      {protocol === 'mqtt' && subs.length > 0 && (
        <div className="tree-subs">
          {subs.map((s) => {
            const scope = subScope(s.filter)
            const on = scope !== '' && query.trim() === scope
            return (
              <button
                key={s.filter}
                type="button"
                className={'sub-chip mono' + (on ? ' is-on' : '')}
                disabled={scope === ''}
                title={scope === '' ? `${s.filter}\n这个订阅管着全部主题，不用再筛` : `${s.filter}\n点一下只在树上显示这个订阅范围里的主题${on ? '，再点一下取消' : ''}`}
                onClick={() => setQuery(on ? '' : scope)}
              >
                {s.filter}
              </button>
            )
          })}
        </div>
      )}
      {/* 当前选中的主题写全，不只有最后一段：树上的名字只显示本级，看不出它在上面的哪一层 */}
      {selected && !searching && (
        <div className="tree-current" title={`双击复制\n${selected.full}`}>
          <span className="tree-current-dot" style={{ background: levelColor(selected.full.split('/').length - 1, theme) }} />
          <TopicPath topic={selected.full} className="ellipsis" />
          <IconButton icon="star" active={pins.includes(selected.full)} title={pins.includes(selected.full) ? '取消收藏' : '收藏主题'} onClick={() => togglePin(selected.full)} />
          <IconButton icon="close" title="取消选中" onClick={onDeselect} />
        </div>
      )}

      <div
        className="tree-body"
        ref={parentRef}
        tabIndex={0}
        onKeyDown={onKey}
        onScroll={() => hideHover()}
      >
        {rows.length === 0 && (
          <div className="empty small">{searching ? '没有匹配的主题' : pins.length > 0 ? '' : '还没有主题。先订阅一个主题过滤器，或者等消息到达。'}</div>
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
            const d = node.lastSeq > 0 ? digests.get(node.lastSeq) : undefined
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
                className={
                  'tree-row' +
                  (row.index % 2 === 1 ? ' is-odd' : '') +
                  (isSel ? ' is-selected' : '') +
                  (!known ? ' is-unknown' : '') +
                  (hover?.msg.seq === node.lastSeq && node.lastSeq > 0 ? ' is-hover' : '') +
                  (open ? ' is-open' : '')
                }
                style={{ position: 'absolute', top: 0, left: 0, width: '100%', height: ROW, transform: `translateY(${row.start}px)` }}
                onClick={() => {
                  if (pinned) return pickNode(node)
                  // 再点一次已经选中的节点，就展开或收起它
                  if (hasKids && !searching && model.selected === node.id) toggle(node)
                  model.select(node.id)
                  onSelect(node)
                }}
                onDoubleClick={() => {
                  if (pinned || searching) return
                  if (hasKids) void toggle(node)
                }}
                onMouseEnter={(e) => startHover(node, e.currentTarget)}
                onMouseLeave={hideHoverLater}
                onContextMenu={(e) => {
                  e.preventDefault()
                  hideHover()
                  if (!known) return
                  if (!pinned) model.select(node.id)
                  setMenu({ x: e.clientX, y: e.clientY, node })
                }}
              >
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
                </div>
                <div className="tree-sub" style={{ paddingLeft: subPad }}>
                  {node.lastSeq > 0 ? (
                    <>
                      {/* 父节点显示的是下级里最新的那条，写出它是哪个子主题的 */}
                      {node.lastFull && node.lastFull !== node.full && <span className="tree-sub-from">{leafOf(node.lastFull)}</span>}
                      <span className="tree-preview" title={fmtAgo(node.lastAt)}>
                        {node.preview || '(空)'}
                      </span>
                      {/* 变化跟在消息后面，是同一行的一部分。还没取回来时先放个占位，免得新消息一来这一截先空一下 */}
                      {d ? <DigestText d={d} /> : !digestTried.current.has(node.lastSeq) && <DigestLoading />}
                    </>
                  ) : (
                    <span className="tree-preview is-empty">{known ? '还没有消息' : '还没有收到过这个主题的消息'}</span>
                  )}
                </div>
              </div>
            )
          })}
        </div>
      </div>

      {hover && <MessagePopover connId={connId} msg={hover.msg} anchor={hover.el} onClose={hideHover} onKeep={keepHover} />}
      {menu && <ContextMenu x={menu.x} y={menu.y} items={nodeMenu(menu.node, pins.includes(menu.node.full))} onClose={() => setMenu(null)} />}
    </div>
  )
})
