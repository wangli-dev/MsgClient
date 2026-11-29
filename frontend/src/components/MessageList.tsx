// 消息抽屉：显示选中主题（含它所有下级）的历史消息，新消息到达时自动接在末尾。
// 默认是收着的，要看的时候再抽出来。每一行显示时间、这条消息的内容和它相对上一条的变化，鼠标停上去浮出完整内容。
import { memo, useEffect, useRef, useState, type KeyboardEvent } from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import { loadPayload, svc } from '../api'
import { decodeText, fmtBytes, fmtLatency, fmtNum, fmtRate, fmtTime } from '../format'
import { useStore } from '../store'
import { type MessageDigest, type MessageInfo, type NodeInfo } from '../types'
import { DigestLoading, DigestText, TopicPath } from './bits'
import { MessagePopover, type HoverMsg } from './MessagePopover'
import { Icon } from './Icon'
import { LatencyControl } from './LatencyControl'
import { ContextMenu, IconButton, SegTabs, type MenuItem } from './ui'

interface Props {
  connId: string
  /** 选中的主题，为空时显示提示。 */
  node: NodeInfo | null
  /** 当前选中的消息流水号。 */
  selectedSeq: number
  /** 各主题的频率统计是否开着，关着时标题上不显示频率。 */
  rates: boolean
  /** 关闭这个抽屉。 */
  onClose: () => void
  onSelect: (seq: number) => void
  /** 用户要把一条消息的主题和内容填进发布表单。 */
  onReuse: (topic: string, text: string, format: string) => void
}

/** 每一行的高度。 */
const ROW = 22
/** 列表里最多留多少条，超过后最早的被挤出去。 */
const MAX_ITEMS = 5000
/** 鼠标停多久才浮出内容，避免快速划过时一路都在取。 */
const HOVER_MS = 180

/** 消息按方向筛选：全部、只看收到的、只看本机发出去的。 */
type Direction = 'all' | 'in' | 'out'

/** MessageList 显示一个主题的消息，可以暂停、按内容过滤。 */
export const MessageList = memo(function MessageList({ connId, node, selectedSeq, rates, onClose, onSelect, onReuse }: Props) {
  const refreshMs = useStore((s) => s.settings?.uiRefreshMs ?? 250)
  const latencyField = useStore((s) => s.connections.find((c) => c.id === connId)?.latencyField ?? '')
  const toast = useStore((s) => s.toast)
  const [items, setItems] = useState<MessageInfo[]>([])
  const [paused, setPaused] = useState(false)
  const [filter, setFilter] = useState('')
  const [dir, setDir] = useState<Direction>('all')
  const [dropped, setDropped] = useState(0)
  // 是不是停在列表底部。停在底部时新消息来了跟着往下走，否则只提示有几条新消息
  const [atBottom, setAtBottom] = useState(true)
  const [unseen, setUnseen] = useState(0)
  const [digests, setDigests] = useState<Map<number, MessageDigest>>(() => new Map())
  const [hover, setHover] = useState<{ msg: HoverMsg; el: HTMLElement } | null>(null)
  const [menu, setMenu] = useState<{ x: number; y: number; msg: MessageInfo } | null>(null)
  const lastSeq = useRef(0)
  const stick = useRef(true)
  const parentRef = useRef<HTMLDivElement>(null)
  // 正在取变化摘要的消息
  const digestPending = useRef(new Set<number>())
  // 取过变化摘要的消息。取过却没有结果（内容已经被淘汰）的就不再取、也不放占位
  const digestTried = useRef(new Set<number>())
  // 换了主题就加一，之前发出的请求回来后对不上号就丢掉
  const gen = useRef(0)
  const hoverTimer = useRef(0)
  const autoScrollAt = useRef(0)

  const hideHover = () => {
    window.clearTimeout(hoverTimer.current)
    setHover((h) => (h ? null : h))
  }
  const hideHoverLater = () => {
    window.clearTimeout(hoverTimer.current)
    hoverTimer.current = window.setTimeout(hideHover, 180)
  }
  const keepHover = () => window.clearTimeout(hoverTimer.current)
  /** 鼠标停在一行上：稍等一下浮出这条消息的内容。 */
  const startHover = (m: MessageInfo, el: HTMLElement) => {
    window.clearTimeout(hoverTimer.current)
    hoverTimer.current = window.setTimeout(() => setHover({ msg: { seq: m.seq, topic: m.topic, recvAt: m.recvAt, size: m.size }, el }), HOVER_MS)
  }

  const scrollToEnd = () => {
    const el = parentRef.current
    if (!el) return
    autoScrollAt.current = performance.now()
    el.scrollTop = el.scrollHeight
    stick.current = true
    setAtBottom(true)
    setUnseen(0)
  }

  // 换了主题就从头取最近的一批
  useEffect(() => {
    const id = node?.id ?? 0
    gen.current += 1
    digestPending.current.clear()
    digestTried.current.clear()
    setDigests(new Map())
    setItems([])
    setDropped(0)
    setPaused(false)
    setFilter('')
    setUnseen(0)
    lastSeq.current = 0
    stick.current = true
    setAtBottom(true)
    hideHover()
    if (!node) return
    let cancelled = false
    svc.ListMessages(connId, id, 500)
      .then((list) => {
        if (cancelled) return
        const got = list ?? []
        setItems(got)
        lastSeq.current = got.length > 0 ? got[got.length - 1].seq : 0
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
    // 主题对象每次刷新都会换一个新的，所以只看编号
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connId, node?.id])

  // 定时拉取新消息。暂停的时候不拉，新消息等恢复了再一起取回来
  const nodeId = node?.id ?? 0
  useEffect(() => {
    if (!nodeId || paused) return
    let running = false
    const tick = async () => {
      if (running) return
      running = true
      try {
        const page = await svc.MessagesAfter(connId, nodeId, lastSeq.current, 500)
        lastSeq.current = page.lastSeq
        const got = page.items ?? []
        if (got.length > 0) {
          if (!stick.current) setUnseen((n) => n + got.length)
          setItems((old) => {
            const all = old.concat(got)
            if (all.length <= MAX_ITEMS) return all
            const cut = all.length - MAX_ITEMS
            setDropped((d) => d + cut)
            return all.slice(cut)
          })
        }
      } catch {
        // 连接关闭后桌面端会报错，页签随即被收起
      } finally {
        running = false
      }
    }
    const timer = window.setInterval(() => void tick(), refreshMs)
    return () => window.clearInterval(timer)
  }, [connId, nodeId, paused, refreshMs])

  // 有新消息时，如果用户正停在底部，就跟着滚到底
  useEffect(() => {
    if (!stick.current || items.length === 0) return
    scrollToEnd()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [items.length])

  useEffect(() => () => window.clearTimeout(hoverTimer.current), [])

  const q = filter.trim().toLowerCase()
  const shown = items.filter((m) => (dir === 'all' || m.out === (dir === 'out')) && (q === '' || m.preview.toLowerCase().includes(q) || m.topic.toLowerCase().includes(q)))

  const virtualizer = useVirtualizer({
    count: shown.length,
    getScrollElement: () => parentRef.current,
    estimateSize: () => ROW,
    overscan: 15,
  })
  const virtualItems = virtualizer.getVirtualItems()

  // 给看得见的那几行取变化摘要。摘要要解析内容，所以只算显示出来的，滚动到哪儿算到哪儿
  const digestKey = `${shown.length}:${virtualItems.length ? `${virtualItems[0].index}-${virtualItems[virtualItems.length - 1].index}` : ''}`
  useEffect(() => {
    if (virtualItems.length === 0) return
    const need = virtualItems.map((v) => shown[v.index].seq).filter((seq) => !digests.has(seq) && !digestPending.current.has(seq) && !digestTried.current.has(seq))
    if (need.length === 0) return
    const g = gen.current
    for (const seq of need) digestTried.current.add(seq)
    for (const seq of need) digestPending.current.add(seq)
    let started = false
    // 滚动过程中稍等一下再取，滚过去了的行就不用算了
    const t = window.setTimeout(() => {
      started = true
      svc.MessageDigests(connId, need)
        .then((got) => {
          if (!got || g !== gen.current) return
          setDigests((old) => {
            const next = new Map(old)
            for (const k in got) next.set(Number(k), got[k] as MessageDigest)
            // 攒多了就清一次，看得见的行会重新取
            if (next.size > MAX_ITEMS + 2000) {
              digestTried.current.clear()
              return new Map()
            }
            return next
          })
        })
        .catch(() => undefined)
        .finally(() => {
          if (g === gen.current) for (const seq of need) digestPending.current.delete(seq)
        })
    }, 40)
    return () => {
      window.clearTimeout(t)
      if (!started) for (const seq of need) digestPending.current.delete(seq)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connId, digestKey])

  /** 取一条消息的内容文本。 */
  const payloadText = async (m: MessageInfo): Promise<string> => decodeText(await loadPayload(connId, m.seq), 'utf-8')

  const msgMenu = (m: MessageInfo): MenuItem[] => [
    { label: '复制主题', icon: 'copy', onClick: () => void svc.ClipboardSetText(m.topic) },
    {
      label: '复制内容',
      icon: 'clipboard',
      onClick: () =>
        void payloadText(m)
          .then((text) => svc.ClipboardSetText(text))
          .catch(() => toast('这条消息已经被淘汰出历史，取不到内容了', 'error')),
    },
    {
      label: '用作发送内容',
      icon: 'send',
      title: '把这条消息的主题和内容填进发布抽屉',
      onClick: () =>
        void payloadText(m)
          .then((text) => onReuse(m.topic, text, m.format === 'json' ? 'json' : 'text'))
          .catch(() => toast('这条消息已经被淘汰出历史，取不到内容了', 'error')),
    },
  ]

  const onKey = (e: KeyboardEvent) => {
    if (shown.length === 0) return
    const idx = shown.findIndex((m) => m.seq === selectedSeq)
    let next = -1
    if (e.key === 'ArrowDown') next = Math.min(shown.length - 1, idx < 0 ? 0 : idx + 1)
    else if (e.key === 'ArrowUp') next = Math.max(0, idx < 0 ? shown.length - 1 : idx - 1)
    else if (e.key === 'Escape') hideHover()
    else return
    e.preventDefault()
    if (next < 0) return
    onSelect(shown[next].seq)
    virtualizer.scrollToIndex(next, { align: 'auto' })
  }

  // 选中的是父主题时，下面各个子主题的消息混在一起，每行标出它是哪个子主题的
  const merged = !!node && node.children > 0
  const prefixLen = node?.full.length ?? 0
  const latency = latencyField !== ''

  return (
    <div className="msg-panel" onMouseLeave={hideHoverLater}>
      <div className="drawer-head" onMouseEnter={hideHover}>
        <span className="panel-title flex-grow" title={node ? `${node.full}\n本级 ${fmtNum(node.own)} 条，含下级 ${fmtNum(node.total)} 条` : undefined}>
          {node ? <TopicPath topic={node.full} className="ellipsis" /> : <span className="muted">未选择主题</span>}
        </span>
        {rates && node && node.rate >= 0.5 && <span className="rate">{fmtRate(node.rate)}</span>}
        <IconButton icon="close" title="收起消息抽屉" onClick={onClose} />
      </div>
      <div className="msg-tools">
        <div className="msg-filter">
          <Icon name="filter" size={13} />
          <input
            className="input"
            placeholder="过滤内容或主题…"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') setFilter('')
            }}
          />
          {filter && <IconButton icon="close" title="清除" onClick={() => setFilter('')} />}
        </div>
        <span className="msg-count" title={dropped > 0 ? `为了保证流畅，列表只保留最近的 ${fmtNum(MAX_ITEMS)} 条，较早的 ${fmtNum(dropped)} 条没有列出来` : undefined}>
          {q || dir !== 'all' ? `${fmtNum(shown.length)} / ${fmtNum(items.length)}` : fmtNum(items.length)}
        </span>
        {/* 和同类工具一样，可以只看收到的或者只看发出去的 */}
        <SegTabs<Direction>
          value={dir}
          onChange={setDir}
          items={[
            { value: 'all', label: '全部' },
            { value: 'in', label: '收到' },
            { value: 'out', label: '发出' },
          ]}
        />
        {/* 消息延迟显示在下面的每一行里，设置就放在这儿 */}
        <LatencyControl connId={connId} />
        <IconButton icon={paused ? 'play' : 'pause'} active={paused} title={paused ? '继续接收新消息' : '暂停刷新，方便往上翻看'} onClick={() => setPaused((p) => !p)} />
      </div>

      <div
        className="msg-body"
        ref={parentRef}
        tabIndex={0}
        onKeyDown={onKey}
        onScroll={(e) => {
          const el = e.currentTarget
          const bottom = el.scrollTop + el.clientHeight >= el.scrollHeight - 24
          stick.current = bottom
          setAtBottom((v) => (v === bottom ? v : bottom))
          if (bottom) setUnseen(0)
          // 自己把列表滚到底不算用户滚动，悬浮卡片不收起
          if (performance.now() - autoScrollAt.current >= 120) hideHover()
        }}
      >
        {!node && <div className="empty small">先在主题树里选一个主题，这里会显示它的消息。</div>}
        {node && shown.length === 0 && <div className="empty small">{items.length === 0 ? '这个主题还没有消息' : '没有符合过滤条件的消息'}</div>}
        <div style={{ height: virtualizer.getTotalSize(), position: 'relative' }}>
          {virtualItems.map((row) => {
            const m = shown[row.index]
            const d = digests.get(m.seq)
            return (
              <div
                key={m.seq}
                className={'msg-row' + (row.index % 2 === 1 ? ' is-odd' : '') + (m.seq === selectedSeq ? ' is-selected' : '') + (hover?.msg.seq === m.seq ? ' is-hover' : '')}
                style={{ position: 'absolute', top: 0, left: 0, width: '100%', height: ROW, transform: `translateY(${row.start}px)` }}
                onClick={() => onSelect(m.seq)}
                onMouseEnter={(e) => startHover(m, e.currentTarget)}
                onContextMenu={(e) => {
                  e.preventDefault()
                  hideHover()
                  onSelect(m.seq)
                  setMenu({ x: e.clientX, y: e.clientY, msg: m })
                }}
              >
                <span className="msg-time">{fmtTime(m.recvAt, true)}</span>
                {latency && <span className={'msg-latency' + (m.latency > 5000 ? ' is-slow' : '')}>{fmtLatency(m.latency, true)}</span>}
                {m.qos > 0 && <span className="tag">q{m.qos}</span>}
                {m.retain && <span className="tag tag-retain">R</span>}
                {m.out && <span className="tag tag-out">发出</span>}
                {merged && (
                  <span className="msg-topic-cell ellipsis" title={m.topic}>
                    {m.topic.length > prefixLen ? m.topic.slice(prefixLen + 1) : '(本级)'}
                  </span>
                )}
                {/* 内容在前，变化紧跟在后面，是同一条消息的两部分。变化还没取回来时先放个占位，免得新消息一来这一截先空一下 */}
                <span className="msg-text ellipsis">{m.preview || '(空)'}</span>
                {d ? <DigestText d={d} /> : !digestTried.current.has(m.seq) && <DigestLoading />}
                <span className="msg-size">{fmtBytes(m.size)}</span>
              </div>
            )
          })}
        </div>
      </div>

      {hover && <MessagePopover connId={connId} msg={hover.msg} anchor={hover.el} onClose={hideHover} onKeep={keepHover} />}
      {node && !paused && (!atBottom || unseen > 0) && (
        <button type="button" className="msg-jump" onClick={scrollToEnd}>
          <Icon name="arrowDown" size={13} />
          {unseen > 0 ? `${fmtNum(unseen)} 条新消息` : '回到底部'}
        </button>
      )}

      {menu && <ContextMenu x={menu.x} y={menu.y} items={msgMenu(menu.msg)} onClose={() => setMenu(null)} />}
    </div>
  )
})
