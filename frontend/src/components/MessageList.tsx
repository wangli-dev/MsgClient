// 消息列表：显示选中主题（含它所有下级）的历史消息，新消息到达时自动接在末尾。
// 每一行显示时间、相对上一条的变化和大小，不显示内容；鼠标停上去才取来内容，格式化后浮在旁边。
import { memo, useEffect, useRef, useState, type CSSProperties, type KeyboardEvent } from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import { b64ToBytes, svc } from '../api'
import { decodeText, fmtBytes, fmtLatency, fmtNum, fmtRate, fmtTime, hexDump, prettyJson } from '../format'
import { useStore } from '../store'
import type { MessageDigest, MessageInfo, NodeInfo } from '../types'
import { Icon } from './Icon'
import { ContextMenu, IconButton, type MenuItem } from './ui'

interface Props {
  connId: string
  /** 面板宽度，像素。 */
  width: number
  /** 选中的主题，为空时显示提示。 */
  node: NodeInfo | null
  /** 当前选中的消息流水号。 */
  selectedSeq: number
  /** 各主题的频率统计是否开着，关着时标题上不显示频率。 */
  statsOn: boolean
  /** 这个连接有没有配置延迟字段，配置了才显示延迟一栏。 */
  latency: boolean
  onSelect: (seq: number) => void
  /** 列表里实际显示的消息，供详情面板找上一条消息做对比。 */
  onItemsChange?: (items: MessageInfo[]) => void
  /** 用户要把一条消息的主题和内容填进发布表单。 */
  onReuse: (topic: string, text: string, format: string) => void
}

/** 每一行的高度。 */
const ROW = 22
/** 列表里最多留多少条，超过后最早的被挤出去。 */
const MAX_ITEMS = 5000
/** 鼠标停多久才取内容，避免快速划过时一路都在取。 */
const HOVER_MS = 180
/** 悬浮预览里最多显示多少个字符。 */
const PREVIEW_CHARS = 20000

/** 正在悬浮预览的那条消息。bytes 是取回来的载荷，取不到时 error 里是原因。 */
interface Hover {
  seq: number
  topic: string
  recvAt: number
  size: number
  /** 桌面端粗略判断的内容格式：json、xml、text、binary。 */
  format: string
  bytes: Uint8Array | null
  /** 取不到内容时的原因，取到了为空。 */
  error: string
}

/** MessageList 显示一个主题的消息，可以暂停、按内容过滤。 */
export const MessageList = memo(function MessageList({ connId, width, node, selectedSeq, statsOn, latency, onSelect, onItemsChange, onReuse }: Props) {
  const refreshMs = useStore((s) => s.settings?.uiRefreshMs ?? 250)
  const toast = useStore((s) => s.toast)
  const [items, setItems] = useState<MessageInfo[]>([])
  const [paused, setPaused] = useState(false)
  const [filter, setFilter] = useState('')
  const [dropped, setDropped] = useState(0)
  // 是不是停在列表底部。停在底部时新消息来了跟着往下走，否则只提示有几条新消息
  const [atBottom, setAtBottom] = useState(true)
  const [unseen, setUnseen] = useState(0)
  // 列表滚动的位置。自己滚到底时记一下，悬浮预览好跟着那一行挪
  const [scrollTop, setScrollTop] = useState(0)
  const [digests, setDigests] = useState<Map<number, MessageDigest>>(() => new Map())
  const [hover, setHover] = useState<Hover | null>(null)
  const [menu, setMenu] = useState<{ x: number; y: number; msg: MessageInfo } | null>(null)
  const lastSeq = useRef(0)
  const stick = useRef(true)
  const parentRef = useRef<HTMLDivElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  // 正在取变化摘要的消息
  const digestPending = useRef(new Set<number>())
  // 换了主题就加一，之前发出的请求回来后对不上号就丢掉
  const gen = useRef(0)
  const hoverTimer = useRef(0)
  const autoScrollAt = useRef(0)
  // 取回来的载荷，按流水号缓存一小会儿
  const payloadCache = useRef(new Map<number, Uint8Array>())

  const hidePreview = () => {
    window.clearTimeout(hoverTimer.current)
    setHover((h) => (h ? null : h))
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
    setDigests(new Map())
    setItems([])
    setDropped(0)
    setPaused(false)
    setFilter('')
    setUnseen(0)
    lastSeq.current = 0
    stick.current = true
    setAtBottom(true)
    hidePreview()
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

  // 定时拉取新消息
  const nodeId = node?.id ?? 0
  useEffect(() => {
    if (!nodeId) return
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
  }, [items.length])

  useEffect(() => {
    onItemsChange?.(items)
  }, [items, onItemsChange])

  useEffect(() => () => window.clearTimeout(hoverTimer.current), [])

  const q = filter.trim().toLowerCase()
  const shown = q === '' ? items : items.filter((m) => m.preview.toLowerCase().includes(q) || m.topic.toLowerCase().includes(q))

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
    const need = virtualItems.map((v) => shown[v.index].seq).filter((seq) => !digests.has(seq) && !digestPending.current.has(seq))
    if (need.length === 0) return
    const g = gen.current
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
            // 被挤出列表的消息攒多了就清一次，看得见的行会重新取
            return next.size > MAX_ITEMS + 2000 ? new Map() : next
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

  /** 鼠标停在一行上：稍等一下取来内容，浮在旁边。 */
  const startHover = (m: MessageInfo) => {
    window.clearTimeout(hoverTimer.current)
    setHover((h) => (h && h.seq === m.seq ? h : null))
    hoverTimer.current = window.setTimeout(() => {
      const g = gen.current
      const done = (bytes: Uint8Array | null, error = '') => {
        if (g === gen.current) setHover({ seq: m.seq, topic: m.topic, recvAt: m.recvAt, size: m.size, format: m.format, bytes, error })
      }
      const cached = payloadCache.current.get(m.seq)
      if (cached) return done(cached)
      svc.MessagePayload(connId, m.seq)
        .then((d) => {
          const bytes = b64ToBytes(d.payload ?? '')
          if (payloadCache.current.size > 150) payloadCache.current.clear()
          payloadCache.current.set(m.seq, bytes)
          done(bytes)
        })
        .catch(() => done(null, '这条消息已经被淘汰出历史，取不到内容了。'))
    }, HOVER_MS)
  }

  /** 取一条消息的内容文本。 */
  const payloadText = async (m: MessageInfo): Promise<string> => {
    const d = await svc.MessagePayload(connId, m.seq)
    return decodeText(b64ToBytes(d.payload ?? ''), 'utf-8')
  }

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
      title: '把这条消息的主题和内容填进下面的发布表单',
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
    else if (e.key === 'Escape') hidePreview()
    else return
    e.preventDefault()
    if (next < 0) return
    onSelect(shown[next].seq)
    virtualizer.scrollToIndex(next, { align: 'auto' })
  }

  // 选中的是父主题时，下面各个子主题的消息混在一起，每行标出它是哪个子主题的
  const merged = !!node && node.children > 0
  const prefixLen = node?.full.length ?? 0
  const previewText = hover?.bytes ? previewOf(hover.bytes, hover.size, hover.format) : ''

  // 悬浮预览的位置：贴着那一行的下方，靠右栏那边放；右边放不下就放到左边
  let previewStyle: CSSProperties | undefined
  if (hover) {
    const body = parentRef.current
    const panel = panelRef.current
    const v = virtualItems.find((x) => shown[x.index]?.seq === hover.seq)
    if (body && panel && v) {
      const rowTop = body.offsetTop + v.start - scrollTop
      const panelH = panel.clientHeight
      const rect = panel.getBoundingClientRect()
      const roomRight = window.innerWidth - rect.right - 16
      const roomLeft = rect.left - 16
      const right = roomRight >= 280 || roomRight >= roomLeft
      const top = Math.min(Math.max(4, rowTop + ROW), Math.max(4, panelH - 180))
      previewStyle = {
        top,
        maxHeight: Math.max(120, panelH - top - 6),
        width: Math.min(460, right ? roomRight : roomLeft),
        ...(right ? { left: 'calc(100% + 4px)' } : { right: 'calc(100% + 4px)' }),
      }
    }
  }

  return (
    <div className="msg-panel" ref={panelRef} style={{ width }} onMouseLeave={hidePreview}>
      <div className="msg-head" onMouseEnter={hidePreview}>
        <div className="msg-topic mono ellipsis" title={node ? `${node.full}\n本级 ${fmtNum(node.own)} 条，含下级 ${fmtNum(node.total)} 条` : undefined}>
          {node ? node.name || node.full || '(全部)' : '未选择主题'}
        </div>
        <div className="msg-tools">
          <div className="msg-filter">
            <Icon name="filter" size={13} />
            <input
              className="input"
              placeholder="过滤内容…"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape') setFilter('')
              }}
            />
            {filter && <IconButton icon="close" title="清除" onClick={() => setFilter('')} />}
          </div>
          {statsOn && node && node.rate >= 0.5 && <span className="rate">{fmtRate(node.rate)}</span>}
          <span className="msg-count" title={dropped > 0 ? `为了保证流畅，列表只保留最近的 ${fmtNum(MAX_ITEMS)} 条，较早的 ${fmtNum(dropped)} 条没有列出来` : undefined}>
            {q ? `${fmtNum(shown.length)} / ${fmtNum(items.length)}` : fmtNum(items.length)}
          </span>
          <IconButton
            icon={paused ? 'play' : 'pause'}
            active={paused}
            title={paused ? '继续接收新消息' : '暂停刷新，方便往上翻看'}
            onClick={() => setPaused((p) => !p)}
          />
        </div>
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
          // 自己把列表滚到底不算用户滚动，悬浮预览跟着那一行挪，不收起
          if (performance.now() - autoScrollAt.current < 120) setScrollTop(el.scrollTop)
          else hidePreview()
        }}
      >
        {!node && <div className="empty small">在左边的主题树里点一个主题，这里会显示它的消息。</div>}
        {node && shown.length === 0 && <div className="empty small">{items.length === 0 ? '这个主题还没有消息' : '没有符合过滤条件的消息'}</div>}
        <div style={{ height: virtualizer.getTotalSize(), position: 'relative' }}>
          {virtualItems.map((row) => {
            const m = shown[row.index]
            const d = digests.get(m.seq)
            return (
              <div
                key={m.seq}
                className={'msg-row mono' + (row.index % 2 === 1 ? ' is-odd' : '') + (m.seq === selectedSeq ? ' is-selected' : '') + (hover?.seq === m.seq ? ' is-hover' : '')}
                style={{ position: 'absolute', top: 0, left: 0, width: '100%', height: ROW, transform: `translateY(${row.start}px)` }}
                onClick={() => onSelect(m.seq)}
                onMouseEnter={() => startHover(m)}
                onContextMenu={(e) => {
                  e.preventDefault()
                  onSelect(m.seq)
                  setMenu({ x: e.clientX, y: e.clientY, msg: m })
                }}
              >
                <span className="msg-time">{fmtTime(m.recvAt, true)}</span>
                {latency && <span className={'msg-latency' + (m.latency > 5000 ? ' is-slow' : '')}>{fmtLatency(m.latency, true)}</span>}
                {m.qos > 0 && <span className="tag">q{m.qos}</span>}
                {m.retain && <span className="tag tag-retain">R</span>}
                {merged && (
                  <span className="msg-topic-cell ellipsis" title={m.topic}>
                    {m.topic.length > prefixLen ? m.topic.slice(prefixLen + 1) : '(本级)'}
                  </span>
                )}
                <span className={'msg-digest' + (d?.first ? ' is-first' : '')}>{d && <DigestText d={d} />}</span>
                <span className="msg-size">{fmtBytes(m.size)}</span>
              </div>
            )
          })}
        </div>
      </div>

      {previewStyle && hover && (
        <div className="msg-preview mono" style={previewStyle} onContextMenu={(e) => e.preventDefault()}>
          <div className="msg-preview-head small">
            <span className="ellipsis">{hover.topic}</span>
            <span className="muted">
              {fmtTime(hover.recvAt, true)} · {fmtBytes(hover.size)}
            </span>
          </div>
          <pre>{hover.error || previewText}</pre>
        </div>
      )}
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

/** DigestText 把变化摘要画成“字段=值”的样子：新冒出来的字段用强调色，没了的字段变淡。 */
function DigestText({ d }: { d: MessageDigest }) {
  if (d.same) return <span className="msg-same">同上一条</span>
  return (
    <>
      {d.text.split('  ').map((part, i) => {
        const eq = part.indexOf('=')
        // 去掉的字段没有等号，按减号开头认
        const kind = part.startsWith('+') ? ' is-add' : part.startsWith('-') ? ' is-del' : ''
        // 各项之间空两格。写成文字而不是用间距，这样整行太长时末尾才能显示省略号
        const gap = i > 0 ? '  ' : ''
        if (eq < 0)
          return (
            <span key={i} className={'msg-part' + kind}>
              {gap}
              {part}
            </span>
          )
        return (
          <span key={i} className={'msg-part' + kind}>
            {gap}
            <span className="msg-key">{part.slice(0, eq + 1)}</span>
            {part.slice(eq + 1)}
          </span>
        )
      })}
    </>
  )
}

/** 把载荷整理成悬浮预览里显示的文本：JSON 就美化，二进制给十六进制，其余原样。太长的只给开头一段。 */
function previewOf(bytes: Uint8Array, size: number, format: string): string {
  if (bytes.length === 0) return '(空)'
  if (format === 'binary') return hexDump(bytes, 1024)
  const text = decodeText(bytes, 'utf-8')
  if (text.length > PREVIEW_CHARS) return `${text.slice(0, PREVIEW_CHARS)}\n… 共 ${fmtNum(text.length)} 个字符，只显示前面一段`
  const pretty = prettyJson(text)
  if (bytes.length < size) return `${pretty ?? text}\n\n… 载荷超过存储上限，只保留了前一段`
  return pretty ?? text
}
