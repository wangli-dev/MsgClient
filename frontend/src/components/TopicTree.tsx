// 主题树：按层级显示主题。点箭头或双击展开、收起；统计开着时右边显示数量和频率。
import { memo, useEffect, useRef, useState, type KeyboardEvent } from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import { errMsg, svc } from '../api'
import { fmtNum, fmtRate } from '../format'
import { useStore } from '../store'
import { levelColor, useTree } from '../tree'
import type { NodeInfo } from '../types'
import { Icon } from './Icon'
import { ContextMenu, IconButton, type MenuItem } from './ui'

interface Props {
  connId: string
  /** 面板宽度，像素。 */
  width: number
  /** 各主题的频率和数量统计是否开着。关着时不显示数量和频率，桌面端也不去算。 */
  statsOn: boolean
  /** 用户在树上选了一个主题。 */
  onSelect: (node: NodeInfo) => void
  /** 用户要把某个主题填进发布表单。 */
  onPublishTopic: (topic: string) => void
  /** 用户要求订阅某个分支。 */
  onSubscribe: (filter: string) => void
  /** 用户要导出某个节点及其下级的历史消息。 */
  onExport: (node: NodeInfo) => void
}

/** 主题树每一行的高度。字号是 14 像素，行高留出一些空隙。 */
const ROW = 26
/** 一次“全部展开”最多取回多少个主题。 */
const MAX_EXPAND = 3000
/** 统计关着时，隔多久看一眼有没有新冒出来的下级。 */
const QUIET_POLL_MS = 700

/** TopicTree 显示一个连接的主题树，支持按关键字过滤、键盘上下键和右键菜单。 */
export const TopicTree = memo(function TopicTree({ connId, width, statsOn, onSelect, onPublishTopic, onSubscribe, onExport }: Props) {
  const model = useTree(connId)
  const refreshMs = useStore((s) => s.settings?.uiRefreshMs ?? 250)
  const theme = useStore((s) => s.theme)
  const toast = useStore((s) => s.toast)
  const [query, setQuery] = useState('')
  const [results, setResults] = useState<NodeInfo[] | null>(null)
  const [menu, setMenu] = useState<{ x: number; y: number; node: NodeInfo } | null>(null)
  const parentRef = useRef<HTMLDivElement>(null)
  // 正在取子节点的节点
  const loading = useRef(new Set<number>())
  // 正在“全部展开”，这时不重复发起
  const expanding = useRef(false)
  const searching = query.trim() !== ''

  // 轮询桌面端：补取展开节点的子节点，刷新有变化的节点。
  // 统计开着时节点每次变化都要刷新，按设置的刷新间隔来，最慢不低于一秒；关着时只有新冒出下级才要刷新，隔久一点看一眼就行。
  const pollMs = statsOn ? Math.max(refreshMs, 1000) : QUIET_POLL_MS
  useEffect(() => {
    let stopped = false
    let running = false
    const tick = async () => {
      if (running || stopped) return
      running = true
      try {
        // 先看哪些节点变了。有的节点下面新冒出了下级，要把它的子节点重新取一遍
        const ups = await svc.TreeUpdates(connId)
        if (stopped) return
        // 再把该取的子节点都取回来，和上面的变化一起写进树里：每写一个节点都会让界面重画一次，
        // 分开写的话展开的节点一多就一卡一卡的
        model.beginBatch()
        try {
          if (ups && ups.length > 0) model.applyUpdates(ups)
          const fetched: [number, NodeInfo[]][] = []
          for (const p of model.nodesToLoad()) {
            if (loading.current.has(p)) continue
            const kids = await svc.TreeChildren(connId, p)
            if (stopped) return
            fetched.push([p, kids ?? []])
          }
          for (const [p, kids] of fetched) model.setChildren(p, kids)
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
    const timer = window.setInterval(() => void tick(), pollMs)
    return () => {
      stopped = true
      window.clearInterval(timer)
    }
  }, [connId, model, pollMs])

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

  const rows = searching ? (results ?? []).map((node) => ({ node, depth: 0 })) : model.visibleRows()
  const heading = searching ? `主题（匹配 ${rows.length}）` : '主题'
  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => parentRef.current,
    estimateSize: () => ROW,
    overscan: 10,
  })
  const items = virtualizer.getVirtualItems()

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

  /** 选中第 index 行并把它滚到看得见的地方。 */
  const pick = (index: number) => {
    const r = rows[Math.min(rows.length - 1, Math.max(0, index))]
    if (!r) return
    model.select(r.node.id)
    onSelect(r.node)
    virtualizer.scrollToIndex(index, { align: 'auto' })
  }

  const onKey = (e: KeyboardEvent) => {
    if (searching || rows.length === 0) return
    const idx = rows.findIndex((r) => r.node.id === model.selected)
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      pick(idx < 0 ? 0 : idx + 1)
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      pick(idx < 0 ? rows.length - 1 : idx - 1)
    } else if (e.key === 'ArrowRight' && idx >= 0) {
      e.preventDefault()
      // 没展开就展开，已经展开就走到第一个下级
      if (model.expanded.has(rows[idx].node.id)) pick(idx + 1)
      else if (rows[idx].node.children > 0) toggle(rows[idx].node)
    } else if (e.key === 'ArrowLeft' && idx >= 0) {
      e.preventDefault()
      // 展开着就收起，否则回到上一级
      if (model.expanded.has(rows[idx].node.id)) toggle(rows[idx].node)
      else for (let j = idx - 1; j >= 0; j--) if (rows[j].depth < rows[idx].depth) return pick(j)
    }
  }

  const nodeMenu = (node: NodeInfo): MenuItem[] => {
    const branch = node.children > 0
    return [
      { label: '复制主题', icon: 'copy', onClick: () => void svc.ClipboardSetText(node.full) },
      { label: `订阅${branch ? '这个分支' : '这个主题'}`, icon: 'link', onClick: () => onSubscribe(node.full + (branch ? '/#' : '')) },
      { label: '发布到这个主题', icon: 'send', onClick: () => onPublishTopic(node.full) },
      { label: `导出${branch ? '这个分支' : '这个主题'}的消息…`, icon: 'export', onClick: () => onExport(node) },
      ...(branch && !searching
        ? [
            { label: '展开这个分支', icon: 'chevronDown', onClick: () => void expandBranch(node.id, `“${node.name || '(空)'}”`) },
            { label: '收起这个分支', icon: 'chevronUp', disabled: !model.expanded.has(node.id), onClick: () => toggle(node) },
          ]
        : []),
    ]
  }

  return (
    <div className={'tree-panel' + (statsOn ? ' is-stats' : '')} style={{ width }}>
      <div className="panel-head">
        <span className="panel-title">
          {heading}
          {!searching && statsOn && model.childCount.get(0) !== undefined && <span className="badge">{fmtNum(rows.length)}</span>}
        </span>
        <span className="spacer" />
        <IconButton icon="expandAll" title="全部展开：把所有主题的下级都展开" onClick={() => void expandBranch(0, '整棵树')} />
        <IconButton icon="collapseAll" title="全部收起：只留最上面一层" onClick={collapseAll} />
      </div>
      <div className="tree-filter">
        <Icon name="search" size={14} />
        <input
          className="input"
          placeholder="过滤主题…"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') setQuery('')
          }}
        />
        {query && <IconButton icon="close" title="清除" onClick={() => setQuery('')} />}
      </div>

      <div className="tree-body" ref={parentRef} tabIndex={0} onKeyDown={onKey}>
        {rows.length === 0 && <div className="empty small">{searching ? '没有匹配的主题' : '还没有主题。先订阅一个主题过滤器，或者等消息到达。'}</div>}
        <div style={{ height: virtualizer.getTotalSize(), position: 'relative' }}>
          {items.map((row) => {
            const { node, depth } = rows[row.index]
            const hasKids = node.children > 0
            const open = model.expanded.has(node.id)
            const color = levelColor(searching ? node.full.split('/').length - 1 : depth, theme)
            return (
              <div
                key={node.id}
                className={
                  'tree-row' +
                  (row.index % 2 === 1 ? ' is-odd' : '') +
                  (model.selected === node.id ? ' is-selected' : '') +
                  (node.children === 0 ? ' is-leaf' : '') +
                  (open ? ' is-open' : '')
                }
                style={{ position: 'absolute', top: 0, left: 0, width: '100%', height: ROW, transform: `translateY(${row.start}px)` }}
                onClick={() => {
                  // 再点一次已经选中的节点，就展开或收起它
                  if (hasKids && !searching && model.selected === node.id) toggle(node)
                  model.select(node.id)
                  onSelect(node)
                }}
                onDoubleClick={() => {
                  if (hasKids && !searching) void toggle(node)
                }}
                onContextMenu={(e) => {
                  e.preventDefault()
                  model.select(node.id)
                  onSelect(node)
                  setMenu({ x: e.clientX, y: e.clientY, node })
                }}
                title={`${node.full}\n本级 ${fmtNum(node.own)} 条，含下级 ${fmtNum(node.total)} 条${node.leaves > 1 ? `，${fmtNum(node.leaves)} 个主题` : ''}`}
              >
                <span className="tree-indent" style={{ width: 12 + depth * 14 }} />
                <span className={`tree-twisty${hasKids ? '' : ' is-empty'}`} onClick={(e) => hasKids && !searching && (e.stopPropagation(), void toggle(node))}>
                  {hasKids && <Icon name={open ? 'chevronDown' : 'chevronRight'} size={15} />}
                </span>
                {/* 自己收到过消息的主题，在名字前加一个圆点 */}
                {node.own > 0 && <i className="tree-dot" style={{ background: color }} />}
                <span className="tree-name" style={{ color }}>
                  {searching ? node.full : node.name || '(空)'}
                </span>
                {node.retain && <span className="tag tag-retain">R</span>}
                {/* 统计关着时不显示数量和频率，省得看花眼，也省掉桌面端每秒的计算 */}
                {statsOn && (
                  <>
                    <span className="tree-rate">{node.rate >= 0.5 ? fmtRate(node.rate) : ''}</span>
                    <span className="tree-count" title={`本级 ${fmtNum(node.own)} 条，含下级 ${fmtNum(node.total)} 条${node.leaves > 1 ? `，${fmtNum(node.leaves)} 个主题` : ''}`}>
                      {fmtNum(node.total)}
                    </span>
                  </>
                )}
              </div>
            )
          })}
        </div>
      </div>

      {menu && <ContextMenu x={menu.x} y={menu.y} items={nodeMenu(menu.node)} onClose={() => setMenu(null)} />}
    </div>
  )
})
