// 消息抽屉：显示选中主题（含它所有下级）的历史消息，新消息到达时自动接在最新的一头。
// 默认是收着的，要看的时候再抽出来。每一行显示时间、这条消息的内容、它的翻译和它相对上一条的变化，鼠标停上去浮出完整内容。
// 默认最新的排在最上面（时间倒序），这几样显示方式都能改，改了记下来：顺序、显示不显示主题、显示不显示内容、字号、内容的长度、要不要悬浮预览。
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import { loadPayload, svc } from '../api'
import { msgBodyLineHeight, msgHeadHeight } from '../density'
import { decodeText, fmtNum, fmtRate, fmtTime } from '../format'
import { useStore } from '../store'
import { type MessageDigest, type MessageInfo, type NodeInfo } from '../types'
import { DigestLoading, DigestText, TopicPath } from './bits'
import { Icon } from './Icon'
import { ContextMenu, CopyButton, IconButton, Popover, Switch, type MenuItem } from './ui'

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

/** 列表里最多留多少条，超过后最早的被挤出去。 */
const MAX_ITEMS = 5000
/** 字号能选的范围。 */
const FONT_MIN = 11
const FONT_MAX = 16

/** 消息按方向筛选：全部、只看收到的、只看本机发出去的。 */
type Direction = 'all' | 'in' | 'out'

/** 在文本里把命中的关键字标出来，过滤之后一眼能看到是哪里匹配上的。 */
function HitText({ text, q }: { text: string; q: string }) {
  if (!q) return <>{text}</>
  const lower = text.toLowerCase()
  const out: ReactNode[] = []
  let at = 0
  for (;;) {
    const i = lower.indexOf(q, at)
    if (i < 0) {
      out.push(text.slice(at))
      break
    }
    if (i > at) out.push(text.slice(at, i))
    out.push(
      <mark key={i} className="msg-hit">
        {text.slice(i, i + q.length)}
      </mark>,
    )
    at = i + q.length
  }
  return <>{out}</>
}

/** MessageList 显示一个主题的消息，可以暂停、按内容过滤。 */
/** 和上一条消息隔了多久，写成 MQTT Explorer 那样的一个数（前面带负号，界面放在括号里），单位统一用秒，保留一位小数。 */
function gapText(ms: number): string {
  return `${(ms / 1000).toFixed(1)} s`
}

/** 一行里写的主题：和选中的主题比一比。一样时只写最后一段（选中的是末级主题，标题里已经有全名）；
 * 不一样时把公共的前缀折成 ~/，只写多出来的那一段，例如选中 thing/product、消息是 thing/product/1581/osd 时写 ~/1581/osd。
 * 消息主题不在选中主题下面（例如选中的是 thing/product，消息是 $SYS/broker/version）时也一样写 ~/加差集，title 里总有完整主题。 */
function topicDiffText(topic: string, selected: string): string {
  if (!selected || topic === selected) return topic.slice(topic.lastIndexOf('/') + 1)
  // 公共前缀按整段算：选中 thing/product 和消息 thing/product2 不是一个前缀，不能折
  const a = selected.split('/')
  const b = topic.split('/')
  let i = 0
  while (i < a.length && i < b.length && a[i] === b[i]) i++
  const rest = b.slice(i).join('/')
  return rest === '' ? '(本级)' : `~/${rest}`
}

export const MessageList = memo(function MessageList({ connId, node, selectedSeq, rates, onClose, onSelect, onReuse }: Props) {
  const refreshMs = useStore((s) => s.settings?.uiRefreshMs ?? 250)
  const desc = useStore((s) => s.settings?.msgDesc ?? true)
  const showContent = useStore((s) => s.settings?.msgContent ?? true)
  // 括号里的间隔显不显示（设置里的“消息间隔”开关）
  const showGap = useStore((s) => s.settings?.msgGap ?? true)
  // 每一行要不要标出主题。选的是父主题、或者不显示内容时，主题是非标不可的，不看这个开关
  const showTopic = useStore((s) => s.settings?.msgTopic ?? true)
  const font = useStore((s) => s.settings?.msgFont ?? 13)
  const density = useStore((s) => s.density)
  // 每一行下面显示几行内容，0 表示全部（最多预览里的 240 个字符）
  const msgLines = useStore((s) => s.settings?.msgLines ?? 2)
  const saveSettings = useStore((s) => s.saveSettings)
  const clearSeq = useStore((s) => s.clears[connId] ?? 0)
  const toast = useStore((s) => s.toast)
  // 按到达的先后排着（旧的在前），显示时再按顺序设置决定要不要倒过来
  const [items, setItems] = useState<MessageInfo[]>([])
  const [paused, setPaused] = useState(false)
  const [filter, setFilter] = useState('')
  const [dir, setDir] = useState<Direction>('all')
  const [dropped, setDropped] = useState(0)
  // 用户是不是停在“最新”的那一头：时间倒序时是最上面，正序时是最下面。停在那儿时新消息来了跟着走，否则只提示有几条新消息
  const [atEdge, setAtEdge] = useState(true)
  const [unseen, setUnseen] = useState(0)
  const [digests, setDigests] = useState<Map<number, MessageDigest>>(() => new Map())
  // 在完整内容里命中的消息：流水号 → 命中处附近的一段文字。列表里的缩略内容只有前 240 个字符，后面的字段要靠桌面端在完整载荷里找
  const [fieldHits, setFieldHits] = useState<Map<number, string>>(() => new Map())
  // “全部”行数时要显示完整内容：取回来的原文按流水号存着
  const [fullTexts, setFullTexts] = useState<Map<number, string>>(() => new Map())
  const [menu, setMenu] = useState<{ x: number; y: number; msg: MessageInfo } | null>(null)
  const lastSeq = useRef(0)
  const stick = useRef(true)
  const parentRef = useRef<HTMLDivElement>(null)
  // 正在取变化摘要的消息
  const digestPending = useRef(new Set<number>())
  // 取过变化摘要的消息。取过却没有结果（内容已经被淘汰）的就不再取、也不放占位
  const digestTried = useRef(new Set<number>())
  // 换了主题、换了顺序就加一，之前发出的请求回来后对不上号就丢掉
  const gen = useRef(0)
  // 完整内容查找的代号：字敲得快时，先发出去的请求回来后对不上号就丢掉
  const matchGen = useRef(0)
  const autoScrollAt = useRef(0)
  // 上一回有多少条消息。时间倒序时新消息插在最上面，会把正看着的内容往下推，要把滚动位置补回来
  const prevCount = useRef(0)

  // 行高跟着字号走：上面一行是时间、标签和主题，下面最多两行内容
  const HEAD_H = msgHeadHeight(font, density)
  const BODY_LH = msgBodyLineHeight(font, density)
  const allContent = showContent && msgLines === 0
  const ROW = showContent ? HEAD_H + BODY_LH * (msgLines || 6) + 8 : HEAD_H + 8


  /** 是不是停在“最新”的那一头。 */
  const atLatest = (el: HTMLDivElement) => (desc ? el.scrollTop <= 24 : el.scrollTop + el.clientHeight >= el.scrollHeight - 24)

  const jumpToLatest = () => {
    const el = parentRef.current
    if (!el) return
    autoScrollAt.current = performance.now()
    el.scrollTop = desc ? 0 : el.scrollHeight
    stick.current = true
    setAtEdge(true)
    setUnseen(0)
  }

  // 换了主题或者换了顺序，就从头取最近的一批
  useEffect(() => {
    const id = node?.id ?? 0
    gen.current += 1
    digestPending.current.clear()
    digestTried.current.clear()
    setDigests(new Map())
    setItems([])
    prevCount.current = 0
    setDropped(0)
    setPaused(false)
    setFilter('')
    setUnseen(0)
    lastSeq.current = 0
    stick.current = true
    setAtEdge(true)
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
  }, [connId, node?.id, desc, clearSeq])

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

  const q = filter.trim().toLowerCase()
  // 过滤时让桌面端在完整内容里找一遍：列表只带了前 240 个字符，内容靠后的字段靠这里补上
  useEffect(() => {
    const query = filter.trim()
    const g = (matchGen.current += 1)
    if (query === '' || items.length === 0) {
      setFieldHits(new Map())
      return
    }
    // 每敲一个字就查一遍太费，停一下再查
    const t = window.setTimeout(() => {
      svc
        .MatchMessages(connId, items.map((m) => m.seq), query)
        .then((list) => {
          if (g !== matchGen.current) return
          setFieldHits(new Map((list ?? []).map((x) => [x.seq, x.snippet])))
        })
        .catch(() => {
          if (g === matchGen.current) setFieldHits(new Map())
        })
    }, 180)
    return () => window.clearTimeout(t)
  }, [connId, filter, items])

  const matched = items.filter(
    (m) => (dir === 'all' || m.out === (dir === 'out')) && (q === '' || m.preview.toLowerCase().includes(q) || m.topic.toLowerCase().includes(q) || (m.trans ?? '').toLowerCase().includes(q) || fieldHits.has(m.seq)),
  )
  // 显示的顺序按设置来：时间倒序就把最新的排在最上面
  const shown = desc ? matched.slice().reverse() : matched

  const virtualizer = useVirtualizer({
    count: shown.length,
    getScrollElement: () => parentRef.current,
    estimateSize: () => ROW,
    overscan: 15,
  })
  const virtualItems = virtualizer.getVirtualItems()

  // 显示全部内容时，给看得见的那几行取回完整载荷，取回来之后虚拟列表自己会重新量高度
  useEffect(() => {
    if (!allContent) return
    const need = virtualItems.map((v) => shown[v.index]).filter((m): m is MessageInfo => !!m && !fullTexts.has(m.seq))
    if (need.length === 0) return
    let cancelled = false
    void Promise.all(
      need.map((m) =>
        loadPayload(connId, m.seq)
          .then((bytes) => [m.seq, decodeText(bytes, 'utf-8')] as const)
          .catch(() => null),
      ),
    ).then((got) => {
      if (cancelled) return
      const add = got.filter((x): x is readonly [number, string] => !!x)
      if (add.length === 0) return
      setFullTexts((old) => {
        const next = new Map(old)
        for (const [seq, text] of add) next.set(seq, text)
        // 只留最近取回的几百条：内容可能很长，一路滚下去不能都攒在手里
        while (next.size > 400) {
          const oldest = next.keys().next().value
          if (oldest === undefined) break
          next.delete(oldest)
        }
        return next
      })
    })
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [allContent, virtualItems.map((v) => shown[v.index]?.seq).join(',')])

  // 字号或者“显示内容”变了，行高跟着变，让虚拟列表按新的行高重新量一遍
  useLayoutEffect(() => {
    virtualizer.measure()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ROW])

  // 有新消息时，如果用户正停在“最新”的那一头，就跟着走到最新
  useEffect(() => {
    if (!stick.current || items.length === 0) return
    jumpToLatest()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [items.length, desc, ROW])

  // 时间倒序时新消息插在最上面，会把正看着的内容往下推。没停在最新那一头的话，把滚动位置补回来，眼前的内容不动
  useLayoutEffect(() => {
    const el = parentRef.current
    const added = items.length - prevCount.current
    prevCount.current = items.length
    if (el && desc && !stick.current && added > 0) el.scrollTop += added * ROW
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [items.length, shown.length])


  // 给看得见的那几行取变化摘要。摘要要解析内容，所以只算显示出来的，滚动到哪儿算到哪儿；不显示内容时不算
  const digestKey = showContent ? virtualItems.map((v) => shown[v.index]?.seq).join(',') : ''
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
      icon: 'copy',
      onClick: () =>
        void payloadText(m)
          .then((text) => svc.ClipboardSetText(text))
          .catch(() => toast('这条消息已经被淘汰出历史，取不到内容了', 'error')),
    },
    ...(m.trans ? [{ label: '复制翻译', icon: 'copy', onClick: () => void svc.ClipboardSetText(m.trans ?? '') }] : []),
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
    // 上下键的方向跟着排序走：时间倒序时往下是更早的消息
    const older = desc ? 'ArrowDown' : 'ArrowUp'
    const newer = desc ? 'ArrowUp' : 'ArrowDown'
    if (e.key === older) next = Math.min(shown.length - 1, idx < 0 ? 0 : idx + 1)
    else if (e.key === newer) next = Math.max(0, idx < 0 ? shown.length - 1 : idx - 1)
    else if (e.key === 'Escape') setFilter('')
    else return
    e.preventDefault()
    if (next < 0) return
    onSelect(shown[next].seq)
    virtualizer.scrollToIndex(next, { align: 'auto' })
  }

  // 选中的是父主题时，下面各个子主题的消息混在一起，每行标出它是哪个子主题的
  const merged = !!node && node.children > 0
  // 每条消息和同一个主题上一条之间隔了多久。和 MQTT Explorer 的算法一样：只用客户端自己记下的接收时间相减，不看消息的内容。
  const gaps = useMemo(() => {
    const out = new Map<number, number>()
    const last = new Map<string, number>()
    for (const m of items) {
      const prev = last.get(m.topic)
      if (prev !== undefined) out.set(m.seq, m.recvAt - prev)
      last.set(m.topic, m.recvAt)
    }
    return out
  }, [items])
  /** 一行里显示的内容：超过设定长度的截掉。 */
  const clip = (text: string) => (text.length > 240 ? text.slice(0, 240) + '…' : text)
  /** 过滤时把命中处附近的一段显示出来：命中处可能在内容后面，只显示开头会让人看不出为什么匹配上了。 */
  const snippet = (text: string) => {
    if (!q) return clip(text)
    const at = text.toLowerCase().indexOf(q)
    if (at < 0) return clip(text)
    const start = Math.max(0, at - 40)
    const end = Math.min(text.length, start + 200)
    return (start > 0 ? '…' : '') + text.slice(start, end) + (end < text.length ? '…' : '')
  }

  return (
    <div className="msg-panel">
      <div className="drawer-head">
        <span className="panel-title" title={node ? `${node.full}\n本级 ${fmtNum(node.own)} 条，含下级 ${fmtNum(node.total)} 条` : undefined}>
          {node ? <TopicPath topic={node.full} className="ellipsis" /> : <span className="muted">未选择主题</span>}
        </span>
        {/* 选中的主题后面跟一个复制的小图标 */}
        {node && <CopyButton text={node.full} />}
        {/* 暂停放最上面一排：翻历史消息时手不用挪到下面一排去找它 */}
        <IconButton icon={paused ? 'play' : 'pause'} active={paused} title={paused ? '继续接收新消息' : '暂停刷新，方便往上翻看'} onClick={() => setPaused((p) => !p)} />
        <span className="spacer" />
        <span className="msg-count" title={dropped > 0 ? `为了保证流畅，列表只保留最近的 ${fmtNum(MAX_ITEMS)} 条，较早的 ${fmtNum(dropped)} 条没有列出来` : undefined}>
          {q || dir !== 'all' ? `${fmtNum(shown.length)} / ${fmtNum(items.length)}` : fmtNum(items.length)}
        </span>
        {rates && node && node.rate >= 0.5 && <span className="rate">{fmtRate(node.rate)}</span>}
        <IconButton icon="close" title="收起消息抽屉" onClick={onClose} />
      </div>
      <div className="msg-tools">
        <div className="msg-filter">
          <Icon name="filter" size={13} />
          <input
            className="input"
            placeholder="过滤内容、翻译或主题…"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') setFilter('')
            }}
          />
          {filter && <IconButton icon="close" title="清除" onClick={() => setFilter('')} />}
        </div>
        {/* 方向和同类工具一样可以筛：全部、只看收到的、只看本机发出去的。收起来做成下拉，工具栏能省出地方 */}
        <select className="input input-sm msg-dir" title="显示哪些消息：全部、只显示收到的、只显示本机发出的" value={dir} onChange={(e) => setDir(e.target.value as Direction)}>
          <option value="all">全部</option>
          <option value="in">收到</option>
          <option value="out">发出</option>
        </select>
        {/* 顺序、主题、内容、字号、内容行数都放在这一个弹出面板里，改了就记下来 */}
        <Popover inset icon="eye" title="显示方式：顺序、主题、内容、字号、内容行数" active={!desc || !showTopic || !showContent || !showGap || font !== 13 || msgLines !== 2} width={280}>
          <Switch checked={desc} onChange={(on) => void saveSettings({ msgDesc: on })} label="时间倒序" hint="最新的排在最上面；关掉就是最新的在最下面" />
          <Switch checked={showTopic} onChange={(on) => void saveSettings({ msgTopic: on })} label="主题" hint="选的是父主题时，控制每一行标不标这条消息属于哪个子主题；选的是末级主题时一直只写最后一段，不受这个开关影响" />
          <Switch checked={showGap} onChange={(on) => void saveSettings({ msgGap: on })} label="消息间隔" hint="时间前面括号里和同一个主题上一条消息隔了多久，单位是秒、保留一位小数。这个主题的第一条消息没有上一条，不写" />
          <Switch checked={showContent} onChange={(on) => void saveSettings({ msgContent: on })} label="消息内容" hint="每一行显示内容的前一段和它的变化" />
          <div className="settings-row">
            <span className="settings-label">字号</span>
            <span className="settings-step">
              <IconButton icon="minus" title="小一号" disabled={font <= FONT_MIN} onClick={() => void saveSettings({ msgFont: font - 1 })} />
              <b>{font}</b>
              <IconButton icon="plus" title="大一号" disabled={font >= FONT_MAX} onClick={() => void saveSettings({ msgFont: font + 1 })} />
            </span>
          </div>
          <div className="settings-row">
            <span className="settings-label">内容行数</span>
            <select className="input input-sm" value={msgLines} onChange={(e) => void saveSettings({ msgLines: Number(e.target.value) })}>
              {[1, 2, 3, 4, 0].map((n) => (
                <option key={n} value={n}>{n === 0 ? '全部' : n + ' 行'}</option>
              ))}
            </select>
          </div>
        </Popover>
      </div>

      <div
        className="msg-body"
        style={{ fontSize: font }}
        ref={parentRef}
        tabIndex={0}
        onKeyDown={onKey}
        onScroll={(e) => {
          const el = e.currentTarget
          const edge = atLatest(el)
          stick.current = edge
          setAtEdge((v) => (v === edge ? v : edge))
          if (edge) setUnseen(0)
        }}
      >
        {!node && <div className="empty small">先在主题树里点一个主题，这里会显示它的消息。</div>}
        {node && shown.length === 0 && <div className="empty small">{items.length === 0 ? '这个主题还没有消息' : '没有符合过滤条件的消息'}</div>}
        <div style={{ height: virtualizer.getTotalSize(), position: 'relative' }}>
          {virtualItems.map((row) => {
            const m = shown[row.index]
            const d = showContent ? digests.get(m.seq) : undefined
            // 完整内容里命中时用桌面端给的那一段，命中处才看得见；否则显示缩略内容
            const body = showContent ? (allContent ? fullTexts.get(m.seq) ?? m.preview ?? '(空)' : fieldHits.get(m.seq) || snippet(m.preview || '(空)')) : ''
            // 主题这一格：和选中的主题比一比。一样（选的是末级主题）只写最后一段；
            // 不一样（选的是父主题）把公共的前缀折成 ~/，只写多出来的那一段，例如选中 thing/product、消息
            // thing/product/1581/osd 时写 ~/1581/osd。末级主题的简化一直显示（标题里已经有完整的主题），
            // 不受这个开关影响；开关管的是选父主题时标不标子主题。不显示内容时一定要标，不然一行只剩时间
            const topicText = topicDiffText(m.topic, node?.full ?? '')
            const needTopic = !showContent || !merged || showTopic
            return (
              <div
                key={m.seq}
                className={'msg-row' + (row.index % 2 === 1 ? ' is-odd' : '') + (m.seq === selectedSeq ? ' is-selected' : '')}
                ref={(el) => virtualizer.measureElement(el)}
                data-index={row.index}
                style={{ position: 'absolute', top: 0, left: 0, width: '100%', minHeight: HEAD_H + 4, transform: `translateY(${row.start}px)` }}
                onClick={() => onSelect(m.seq)}
                onContextMenu={(e) => {
                  e.preventDefault()
                  onSelect(m.seq)
                  setMenu({ x: e.clientX, y: e.clientY, msg: m })
                }}
              >
                {/* 第一行：主题靠左，主题用强调色；时间靠右，写到毫秒，时间是次要色，内容是正文色。两个复制按钮在最右边，一直显示 */}
                <div className="msg-head">
                  {needTopic && (
                    <span className="msg-topic-cell ellipsis" title={m.topic}>
                      <HitText text={topicText} q={q} />
                    </span>
                  )}
                  {m.qos > 0 && <span className="tag">q{m.qos}</span>}
                  {m.retain && <span className="tag tag-retain">R</span>}
                  {m.out && <span className="tag tag-out">发出</span>}
                  <span className="spacer" />
                  {/* 和同一个主题上一条消息之间隔了多久，写在时间前面的括号里（见 gapText）。这个主题的第一条消息没有上一条，
                      不写；显不显示看设置里的“消息间隔”开关 */}
                  {showGap && gaps.has(m.seq) && (
                    <span className="msg-gap" title="和同一个主题上一条消息之间隔了多久">
                      (-{gapText(gaps.get(m.seq)!)})
                    </span>
                  )}
                  <span className="msg-time" title={new Date(m.recvAt).toLocaleString()}>
                    {fmtTime(m.recvAt, true)}
                  </span>
                  <CopyButton text={m.topic} />
                  <IconButton
                    icon="copyText"
                    className="msg-copy"
                    title="复制这条消息的内容"
                    onClick={(e) => {
                      e.stopPropagation()
                      void payloadText(m)
                        .then((text) => svc.ClipboardSetText(text))
                        .catch(() => toast('这条消息已经被淘汰出历史，取不到内容了', 'error'))
                    }}
                  />
                </div>
                {/* 第二块：内容，最多显示设置的行数（选“全部”时不限，按完整内容换行），后面跟着翻译和变化摘要；过滤时只显示命中处附近的一段 */}
                {showContent && (
                  <div className={'msg-main' + (allContent ? ' is-all' : '')} style={allContent ? undefined : { WebkitLineClamp: msgLines }}>
                    <span className="msg-text">
                      <HitText text={body} q={q} />
                    </span>
                    {m.trans && (
                      <span className="msg-trans" title={m.trans}>
                        <HitText text={m.trans} q={q} />
                      </span>
                    )}
                    {d ? <DigestText d={d} /> : !digestTried.current.has(m.seq) && <DigestLoading />}
                  </div>
                )}
              </div>
            )
          })}
        </div>
      </div>

      {node && !paused && (!atEdge || unseen > 0) && (
        <button type="button" className="msg-jump" onClick={jumpToLatest}>
          <Icon name={desc ? 'arrowUp' : 'arrowDown'} size={13} />
          {unseen > 0 ? `${fmtNum(unseen)} 条新消息` : desc ? '回到最新' : '回到底部'}
        </button>
      )}

      {menu && <ContextMenu x={menu.x} y={menu.y} items={msgMenu(menu.msg)} onClose={() => setMenu(null)} />}
    </div>
  )
})
