// 消息抽屉：显示选中主题（含它所有下级）的历史消息，新消息到达时自动接在最新的一头。
// 默认是收着的，要看的时候再抽出来。每一行显示时间、这条消息的内容和它的翻译，鼠标停上去浮出完整内容。
// 默认最新的排在最上面（时间倒序），这几样显示方式都能改，改了记下来：顺序、显示不显示主题、显示不显示内容、字号、内容的长度、要不要悬浮预览。
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent as ReactMouseEvent, type ReactNode } from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import { loadPayload, loadTexts, svc } from '../api'
import { UI_BASE_FONT, msgBodyLineHeight, msgHeadHeight } from '../density'
import { decodeText, fmtClock, fmtNum, fmtRate } from '../format'
import { useRefreshMs, useStore } from '../store'
import { MSG_FIELDS, type MessageInfo, type MsgFieldRule, type NodeInfo } from '../types'
import { topicMatch, topicSpecificity } from '../mqtt'
import { TopicPath } from './bits'
import { Icon } from './Icon'
import { Select, ContextMenu, CopyButton, IconButton, Menu, Popover, Switch, type MenuItem } from './ui'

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

/** 列表里最多留多少条，超过后最早的被挤出去。活跃主题的新消息不断追加，封在这里才不会越堆越多
 *  （2026-12-10 用户：最多 100 条；2026-12-12 用户：性能优先，改成 50 条）。 */
const MAX_ITEMS = 50

/** 消息的方向筛选。只画箭头，收起来是个不带边框的小菜单（2026-12-11 用户：顶部的按钮只要图标、挨紧一点，省出地方显示主题）。 */
const DIRS: { id: Direction; label: string; icon: string }[] = [
  { id: 'all', label: '全部', icon: 'arrowsBoth' },
  { id: 'in', label: '只看收到的', icon: 'arrowDown' },
  { id: 'out', label: '只看本机发出的', icon: 'arrowUp' },
]
/** 一屏先取多少条历史：默认最新的 50 条，“加载更早”每次再往前翻 50 条，不一次把几千条全搬进界面。 */
const PAGE_SIZE = 50
/** 字号能选的范围。 */
/** 空列表的固定引用：设置里没有这一项时用它，免得每次渲染都造一个新的。 */
const EMPTY: string[] = []
const EMPTY_RULES: MsgFieldRule[] = []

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

/** 消息行用到的事件回调。父组件每次渲染更新 ref，memo 的行里取到的始终是最新闭包。 */
interface MsgRowHandlers {
  select: (seq: number) => void
  menu: (e: ReactMouseEvent, seq: number) => void
  copyContent: (seq: number) => void
}

/** MessageRow 的入参：全是基本值，外加两个固定引用（量高的回调、事件 ref）。逐项浅比较即可。 */
interface MsgRowProps {
  seq: number
  index: number
  start: number
  headH: number
  odd: boolean
  selected: boolean
  topicFull: string
  topicText: string
  needTopic: boolean
  qos: number
  retain: boolean
  out: boolean
  noTags: boolean
  noTime: boolean
  /** 和同主题上一条的间隔毫秒数，null 表示不显示。 */
  gapMs: number | null
  recvAt: number
  /** 到达日期（天桶）：跨天时让 memo 行重渲染，时间格式从“时分秒”换回带日期（2026-12-13 复查） */
  day: string
  showContent: boolean
  allContent: boolean
  msgLines: number
  body: string
  trans: string
  noTrans: boolean
  q: string
  measure: (el: HTMLDivElement | null) => void
  handlers: { current: MsgRowHandlers }
}

/** 行有没有变化：入参全是基本值和固定引用，逐项浅比较。没变就跳过重渲染——新消息到达时大多数行没变。 */
function msgRowEqual(a: MsgRowProps, b: MsgRowProps): boolean {
  for (const k of Object.keys(a) as (keyof MsgRowProps)[]) {
    if (a[k] !== b[k]) return false
  }
  return true
}

/** MessageRow 画消息列表里的一行：上面是主题、标签、间隔、时间和复制，下面是内容和翻译。memo 住没变化的行。 */
const MessageRow = memo(function MessageRow(p: MsgRowProps) {
  return (
    <div
      className={'msg-row' + (p.odd ? ' is-odd' : '') + (p.selected ? ' is-selected' : '')}
      ref={p.measure}
      data-index={p.index}
      style={{ position: 'absolute', top: 0, left: 0, width: '100%', minHeight: p.headH + 4, transform: `translateY(${p.start}px)` }}
      onClick={() => p.handlers.current.select(p.seq)}
      onContextMenu={(e) => {
        e.preventDefault()
        p.handlers.current.select(p.seq)
        p.handlers.current.menu(e, p.seq)
      }}
    >
      {/* 第一行：主题靠左，主题用强调色；时间靠右，写到毫秒，时间是次要色，内容是正文色。两个复制按钮在最右边，一直显示 */}
      <div className="msg-head">
        {p.needTopic && (
          <span className="msg-topic-cell ellipsis" title={p.topicFull}>
            <HitText text={p.topicText} q={p.q} />
          </span>
        )}
        {!p.noTags && p.qos > 0 && <span className="tag">q{p.qos}</span>}
        {!p.noTags && p.retain && <span className="tag tag-retain">R</span>}
        {!p.noTags && p.out && <span className="tag tag-out">发出</span>}
        <span className="spacer" />
        {/* 和同一个主题上一条消息之间隔了多久，写在时间前面的括号里（见 gapText）。这个主题的第一条消息没有上一条，
            不写；显不显示看设置里的“消息间隔”开关，或者在“显示方式”里把“间隔”这一字段藏掉 */}
        {p.gapMs !== null && (
          <span className="msg-gap" title="和同一个主题上一条消息之间隔了多久">
            (-{gapText(p.gapMs)})
          </span>
        )}
        {!p.noTime && (
          <span className="msg-time" title={new Date(p.recvAt).toLocaleString()}>
            {fmtClock(p.recvAt, true)}
          </span>
        )}
        <CopyButton text={p.topicFull} />
        <IconButton
          icon="copyText"
          className="msg-copy"
          title="复制这条消息的内容"
          onClick={(e) => {
            e.stopPropagation()
            p.handlers.current.copyContent(p.seq)
          }}
        />
      </div>
      {/* 第二块：内容，最多显示设置的行数（选“全部”时不限，按完整内容换行），后面跟着翻译；过滤时只显示命中处附近的一段。
          内容字段按“显示方式”里的设置过滤（只显示选中的，或者去掉选中的）；翻译也是可以单独藏掉的字段 */}
      {p.showContent && (
        <div className={'msg-main' + (p.allContent ? ' is-all' : '')} style={p.allContent ? undefined : { WebkitLineClamp: p.msgLines }}>
          <span className="msg-text">
            <HitText text={p.body} q={p.q} />
          </span>
          {!p.noTrans && p.trans && (
            <span className="msg-trans" title={p.trans}>
              <HitText text={p.trans} q={p.q} />
            </span>
          )}
        </div>
      )}
    </div>
  )
}, msgRowEqual)

export const MessageList = memo(function MessageList({ connId, node, selectedSeq, rates, onClose, onSelect, onReuse }: Props) {
  const refreshMs = useRefreshMs(connId)
  const desc = useStore((s) => s.settings?.msgDesc ?? true)
  const showContent = useStore((s) => s.settings?.msgContent ?? true)
  const density = useStore((s) => s.density)
  // 全局字号的缩放比：界面字号 / 基准字号。行高和虚拟列表的量高都用它
  const fontScale = useStore((s) => (s.settings?.uiFontSize ?? 14) / UI_BASE_FONT)
  // 每一行下面显示几行内容，0 表示全部（最多预览里的 240 个字符）
  const msgLines = useStore((s) => s.settings?.msgLines ?? 2)
  const saveSettings = useStore((s) => s.saveSettings)
  const clearSeq = useStore((s) => s.clears[connId] ?? 0)
  const toast = useStore((s) => s.toast)
  // 界面上的字段哪些不显示（用户在“显示方式”里挑的），内容里的字段按 pick/hide 过滤
  // 注意：选择器里不能写 `?? []`。store 里这一项为空时每次都返回一个新数组，zustand 分不出变化，
  // 组件就会一遍遍地重渲染（在渲染里触发更新，React 直接报错 #185 把界面换成错误页）。先取设置对象，再从它上面读
  const settings = useStore((s) => s.settings)
  const hidden: readonly string[] = settings?.msgFields ?? EMPTY
  // 内容字段的过滤按“连接 + 主题”记（2026-12-12 用户：加了要自动保存，下次打开这条连接还看得到）。
  // 这个主题记过就用它自己的；没记过用全局的默认值（MsgPickMode、MsgPick）
  const topicFull = node?.full ?? ''
  const rules: readonly MsgFieldRule[] = settings?.msgRules ?? EMPTY_RULES
  // 管当前主题的规则：主题范围可以写通配符（+ / #）。几条都匹配时挑最具体的，一样具体时后记的为准
  const ownRule = useMemo(() => {
    let best: MsgFieldRule | null = null
    let bestScore = -1
    for (const r of rules) {
      if (r.conn !== connId || !topicMatch(r.topic, topicFull)) continue
      const score = r.topic === topicFull ? 100000 : topicSpecificity(r.topic)
      if (score >= bestScore) {
        best = r
        bestScore = score
      }
    }
    return best
  }, [rules, connId, topicFull])
  // 面板里先选了模式、还没勾字段时的临时状态：不写盘（没有字段的记录后端会丢掉），
  // 但下拉框要停在用户选的模式上、字段列表要出来让人勾（2026-12-13 用户：排除选中点了没反应）
  const [modeDraft, setModeDraft] = useState<'off' | 'pick' | 'hide' | null>(null)
  useEffect(() => setModeDraft(null), [connId, topicFull])
  const pickMode = modeDraft ?? ownRule?.mode ?? settings?.msgPickMode ?? 'off'
  // 记了“不过滤”的主题就是不过滤，不再落回全局默认或通配符规则（2026-12-13 复查抓出）
  const pickList: readonly string[] = ownRule ? (ownRule.mode === 'off' ? EMPTY : (ownRule.paths ?? EMPTY)) : (settings?.msgPick ?? EMPTY)
  const noTime = hidden.includes('time')
  const noGap = hidden.includes('gap')
  const noTags = hidden.includes('tags')
  const noTrans = hidden.includes('trans')
  const noTopic = hidden.includes('topic')
  // 主题、间隔原来各有一个开关（设置项 msgTopic、msgGap），现在并进了“显示的字段”清单：勾上就显示。
  // 桌面端读配置时会把旧开关的状态并进清单，这里只看清单
  const showGap = !noGap
  // 内容字段的过滤：mode 是 pick 时内容里只留下选中的字段，hide 时把选中的去掉。在界面上对载荷的文本做
  const fieldMode = pickMode === 'off' || pickList.length === 0 ? 'off' : (pickMode as 'pick' | 'hide')
  const pickModeTyped = pickMode === 'pick' || pickMode === 'hide' ? pickMode : 'off'
  // 按到达的先后排着（旧的在前），显示时再按顺序设置决定要不要倒过来
  const [items, setItems] = useState<MessageInfo[]>([])
  // “显示方式”里“内容里的字段”那一块正开着：开着时要把最近一些消息的完整内容取回来，从里面认出有哪些字段
  const [fieldsOpen, setFieldsOpen] = useState(false)
  const [paused, setPaused] = useState(false)
  const [filter, setFilter] = useState('')
  const [dir, setDir] = useState<Direction>('all')
  // 用户是不是停在“最新”的那一头：时间倒序时是最上面，正序时是最下面。停在那儿时新消息来了跟着走，否则只提示有几条新消息
  const [atEdge, setAtEdge] = useState(true)
  const [unseen, setUnseen] = useState(0)
  // 在完整内容里命中的消息：流水号 → 命中处附近的一段文字。列表里的缩略内容只有前 240 个字符，后面的字段要靠桌面端在完整载荷里找
  const [fieldHits, setFieldHits] = useState<Map<number, string>>(() => new Map())
  // “全部”行数时要显示完整内容：取回来的原文按流水号存着
  const [fullTexts, setFullTexts] = useState<Map<number, string>>(() => new Map())
  // “加载更早”翻页：是不是正在取、是不是已经翻到最早（没有更早的了）
  const [loadingMore, setLoadingMore] = useState(false)
  const [noMore, setNoMore] = useState(false)
  const [menu, setMenu] = useState<{ x: number; y: number; msg: MessageInfo } | null>(null)
  const lastSeq = useRef(0)
  const stick = useRef(true)
  // 停放期间攒下的空档：手动滚回最新那一头时要补取一次，不然列表中间缺一段（2026-12-13 复查）
  const gap = useRef(false)
  // 开始停放那一刻的最新 seq：补取只取这之后的空档，追加而不替换，保住“加载更早/全部”翻出来的历史
  const parkSeq = useRef(0)
  const parentRef = useRef<HTMLDivElement>(null)
  // 行组件是 memo 的：父组件刷新时没变化的行不重渲染，事件回调经这个每次渲染都更新的 ref 取最新闭包，不会拿到旧的
  const rowHandlers = useRef<MsgRowHandlers>({ select: () => undefined, menu: () => undefined, copyContent: () => undefined })
  // 工具行的折法（2026-12-11 用户：搜索框单独一行，换行样式不对）：够宽时第一行是主题、复制、方向、显示方式、
  // 操作和状态，关键字过滤框自己占第二行。第一行放不下时“操作和状态”整组折到第二行（暂停清空在左、速率在右），
  // 过滤框仍然单独占一行——不再把过滤框插进操作和状态中间，那样窄的时候速率会一个人掉到第三行。
  // 换了主题、换了顺序就加一，之前发出的请求回来后对不上号就丢掉
  const gen = useRef(0)
  // 完整内容查找的代号：字敲得快时，先发出去的请求回来后对不上号就丢掉
  const matchGen = useRef(0)
  const autoScrollAt = useRef(0)
  // 刚刚“加载更早”接上了多少条：它们加在旧的一头，不会推走眼前看的内容，下一次统计新增条数时要扣掉
  // 用户点“加载更早”累计翻出来多少条。自动追新时的上限不越过这一段（见下面的裁剪）
  const loadedMore = useRef(0)

  // 行高跟着字号走：上面一行是时间、标签和主题，下面最多两行内容
  const HEAD_H = msgHeadHeight(fontScale, density)
  const BODY_LH = msgBodyLineHeight(fontScale, density)
  const allContent = showContent && msgLines === 0
  const ROW = showContent ? HEAD_H + BODY_LH * (msgLines || 6) + 8 : HEAD_H + 8


  /** 是不是停在“最新”的那一头。 */
  const atLatest = (el: HTMLDivElement) => (desc ? el.scrollTop <= 24 : el.scrollTop + el.clientHeight >= el.scrollHeight - 24)

  /** 只滚到最新那一头，不取数：跟着最新走时每次追加后用。 */
  const scrollToEdge = () => {
    const el = parentRef.current
    if (!el) return
    autoScrollAt.current = performance.now()
    el.scrollTop = desc ? 0 : el.scrollHeight
  }

  /** 补取停放期间的空档：从 parkSeq 往后取、追加到列表（不替换，保住翻出来的旧历史），再滚到最新那一头。 */
  const catchUp = () => {
    gap.current = false
    stick.current = true
    setAtEdge(true)
    const from = parkSeq.current
    const g = gen.current
    void svc.MessagesAfter(connId, nodeId, from, PAGE_SIZE).then((page) => {
      if (g !== gen.current) return
      const got = page.items ?? []
      if (got.length > 0) {
        setItems((old) => {
          const all = old.concat(got)
          const cap = MAX_ITEMS + loadedMore.current
          return all.length <= cap ? all : all.slice(all.length - cap)
        })
      }
      // 不回退 lastSeq：取数期间可能又有新消息被 tick 接走了
      lastSeq.current = Math.max(lastSeq.current, page.lastSeq)
      setUnseen(0)
      window.requestAnimationFrame(scrollToEdge)
    }).catch(() => undefined)
  }

  /** 点“N 条新消息/回到最新”。 */
  const jumpToLatest = () => {
    catchUp()
  }

  /** 往更早的方向翻一页：取手上最旧那条之前的一批，接在列表最旧的一头。
   *  正序时新批插在最上面，会把正看着的内容往下推，把滚动位置补回来；倒序时新批在最下面，不影响眼前。 */
  const loadOlder = async () => {
    const el = parentRef.current
    if (!node || loadingMore || items.length === 0) return
    const g = gen.current
    setLoadingMore(true)
    try {
      const page = await svc.MessagesBefore(connId, node.id, items[0].seq, PAGE_SIZE)
      if (g !== gen.current) return
      const got = page.items ?? []
      if (got.length === 0) {
        setNoMore(true)
        return
      }
      prepend(got, el)
    } catch {
      toast('加载更早的消息失败，它们可能已经被淘汰出历史', 'error')
    } finally {
      setLoadingMore(false)
    }
  }

  // 换了主题或者换了顺序，就从头取最近的一批
  useEffect(() => {
    const id = node?.id ?? 0
    gen.current += 1
    setItems([])
    setPaused(false)
    setFilter('')
    setUnseen(0)
    setLoadingMore(false)
    setNoMore(false)
    lastSeq.current = 0
    stick.current = true
    setAtEdge(true)
    gap.current = false
    parkSeq.current = 0
    loadedMore.current = 0
    if (!node) return
    let cancelled = false
    svc.ListMessages(connId, id, PAGE_SIZE)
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
        const page = await svc.MessagesAfter(connId, nodeId, lastSeq.current, PAGE_SIZE)
        lastSeq.current = page.lastSeq
        const got = page.items ?? []
        if (got.length > 0) {
          if (!stick.current) {
            // 没停在最新那一头：新消息不插进列表（插了就会把正看着的内容推走、滚动条固定不住），
            // 只攒“N 条新消息”提示；点跳转或滚回那头时重新取最新一页（2026-12-13 用户：滚动条无法固定）
            gap.current = true
            setUnseen((n) => n + got.length)
          } else setItems((old) => {
            const all = old.concat(got)
            // 用户点“加载更早”翻出来的那一段不动（loadedMore）：上限 100 只管自动追进来的部分，
            // 所以总共最多留 100 + 翻出来的条数。否则正在往上翻的时候新消息一到，刚翻出来的旧消息就被挤出列表
            const cap = MAX_ITEMS + loadedMore.current
            if (all.length <= cap) return all
            const cut = all.length - cap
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
        .MatchMessages(connId, items.slice(-2000).map((m) => m.seq).reverse(), query)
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

  // 给“显示方式”里认字段用的：手上那几条消息的完整内容（接口取回来的文字），按取回的先后
  const fieldTexts = useMemo(() => [...fullTexts.values()].slice(-40), [fullTexts])

  /** 改这个主题的内容字段过滤：记到这个主题自己名下（下次打开这条连接还看得到），同时当成以后新打开的主题的默认值。
   *  改完立刻存盘。 */
  const savePick = (mode: 'off' | 'pick' | 'hide', list: string[], pattern?: string) => {
    const st = useStore.getState().settings
    if (!st) return
    const pat = (pattern ?? ownRule?.topic ?? topicFull).trim()
    const rest = (st.msgRules ?? []).filter((r) => !(r.conn === connId && r.topic === pat))
    // 不过滤、也没选字段：这条范围不用留记录。只记这条范围，不动全局默认——
    // 在一个主题上排除字段不该悄悄改掉别的主题的显示（复查 2026-12-12 指出）
    // “不过滤”也留一条记录（墓碑）：不然盖不住全局默认和通配符规则，用户在这个主题上关不掉过滤
    const msgRules = [...rest, { conn: connId, topic: pat, mode, paths: mode === 'off' ? [] : list }]
    void saveSettings({ msgRules })
  }

  /** 把当前这套过滤设成“没单独设置过的主题”的默认值。显式点才改全局。 */
  const savePickAsDefault = () => {
    void saveSettings({ msgPickMode: pickModeTyped, msgPick: [...pickList] })
  }

  // 筛过的内容按“流水号 + 模式 + 字段”记一份：同一条消息在同一种筛法下只解析一次，
  // 别的状态变化引起的重画不再重复解析（2026-12-12 用户：性能优先）
  const filteredCache = useRef(new Map<string, string>())
  const filteredBytes = useRef(0)
  const filterKey = `${fieldMode}|${pickList.join(',')}`
  const filteredText = (seq: number, text: string): string => {
    if (fieldMode === 'off') return text
    const key = `${seq}|${filterKey}`
    const hit = filteredCache.current.get(key)
    if (hit !== undefined) return hit
    const out = filterPreview(text)
    // 按字节限（4MB）：每条可能是几百 KB 的完整内容，按条数限会撑爆 V8 上限
    filteredCache.current.set(key, out)
    filteredBytes.current += out.length
    while (filteredBytes.current > 4 * 1024 * 1024) {
      const oldest = filteredCache.current.keys().next().value
      if (oldest === undefined) break
      filteredBytes.current -= filteredCache.current.get(oldest)?.length ?? 0
      filteredCache.current.delete(oldest)
    }
    return out
  }

  /** 按内容字段的过滤设置处理一段预览文本：mode 是 pick 时只留下选中的字段，hide 时去掉选中的字段。
   *  内容看着是 JSON 才动手（和发送框的着色判断同一套思路），不是 JSON 原样返回。 */
  const filterPreview = useCallback(
    (preview: string): string => {
      if (fieldMode === 'off') return preview
      const trimmed = preview.trim()
      if (trimmed[0] !== '{' && trimmed[0] !== '[') return preview
      let root: unknown
      try {
        root = JSON.parse(trimmed)
      } catch {
        return preview
      }
      if (root === null || typeof root !== 'object') return preview
      const wanted = (path: string) => pickList.includes(path)
      // 它上面的某一层有没有被选中
      const parentHit = (path: string) => {
        const parts = path.split('.')
        for (let i = 1; i < parts.length; i++) if (wanted(parts.slice(0, i).join('.'))) return true
        return false
      }
      const walk = (v: unknown, prefix: string, insideKept: boolean): unknown => {
        if (v === null || typeof v !== 'object') return v
        const isArray = Array.isArray(v)
        const out: Record<string, unknown> | unknown[] = isArray ? [] : {}
        for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
          const path = isArray ? `${prefix}[]` : prefix === '' ? k : `${prefix}.${k}`
          // 这个键自己被选中了：pick 时整块原样保留（选中了 BatteryInfo 就连它里面的全部一起显示），hide 时整块去掉
          if (wanted(path)) {
            if (fieldMode === 'pick') (out as Record<string, unknown>)[k] = val
            continue
          }
          // 上面的某一层被选中了：pick 时这一块本来就留着，hide 时整块去掉
          if (insideKept || parentHit(path)) {
            if (fieldMode === 'pick') (out as Record<string, unknown>)[k] = val
            continue
          }
          // 到这里它自己和上面都没被选中：hide 时留着（它不在排除名单里，里面的还要接着筛）；
          // pick 时它不在名单里，本身不留，只有它是对象或数组时才往里找被选中的
          if (fieldMode === 'hide') {
            ;(out as Record<string, unknown>)[k] = walk(val, path, false)
            continue
          }
          if (val === null || typeof val !== 'object') continue
          const inner = walk(val, path, false) as Record<string, unknown> | unknown[]
          // 里面的东西全被挑走了，这个空壳也不留
          if (Object.keys(inner).length === 0) continue
          ;(out as Record<string, unknown>)[k] = inner
        }
        return out
      }
      const filtered = walk(root, '', false)
      const text = JSON.stringify(filtered)
      // 过滤之后什么都没剩（整个内容都被排除掉了）：显示一段占位，免得这一行空着
      return text === '{}' || text === '[]' ? '(字段已按显示设置隐藏)' : text
    },
    [fieldMode, pickList],
  )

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
    // 行按 seq 认：插入新消息后量高缓存跟着消息走，不会把上一条的高度安到下一条头上（2026-12-13 复查）
    getItemKey: (i) => shown[i]?.seq ?? i,
  })
  const virtualItems = virtualizer.getVirtualItems()
  // 量行的回调固定一个引用：memo 的行不因它变化而重挂 ref
  const measureRow = useCallback((el: HTMLDivElement | null) => virtualizer.measureElement(el), [virtualizer])

  // 要看完整内容的几种情况，都只给看得见的那几行取（一批一次取回）：“全部”行数、内容按字段筛、
  // “显示方式”里的字段那一块开着（这时再带上最新的几十条，用来认字段）。取回来之后虚拟列表自己会重新量高度。
  // 按字段筛必须看完整的文字：列表里带的缩略内容只有前 240 个字符，长一点的内容解析不出字段，筛不动（2026-12-12 用户：字段排除不起作用）
  const needTexts = allContent || fieldMode !== 'off' || fieldsOpen
  useEffect(() => {
    if (!needTexts) return
    const want = virtualItems.map((v) => shown[v.index]).filter((m): m is MessageInfo => !!m && !fullTexts.has(m.seq))
    // 只是打开“显示方式”看看顺序、行数时不必取完整内容；配了过滤才多取最新几十条用来认字段
    if (fieldsOpen && pickModeTyped !== 'off') {
      for (let i = items.length - 1; i >= 0 && i >= items.length - 40; i--) {
        const m = items[i]
        if (!fullTexts.has(m.seq) && !want.includes(m)) want.push(m)
      }
    }
    if (want.length === 0) return
    let cancelled = false
    void loadTexts(connId, want.map((m) => m.seq))
      .then((got) => {
        if (cancelled || got.size === 0) return
        setFullTexts((old) => {
          const next = new Map(old)
          for (const [seq, text] of got) next.set(seq, text)
          // 只留最近取回的几百条、总量不超过 4MB：内容可能很长，一路滚下去不能都攒在手里
          let bytes = 0
          for (const t of next.values()) bytes += t.length
          const visible = new Set(virtualItems.map((v) => shown[v.index]?.seq))
          while (next.size > 400 || bytes > 4 * 1024 * 1024) {
            // 看得见的行不挤掉：挤掉了又不会重取，会退回到 240 字符的缩略内容
            let oldest: number | undefined
            for (const k of next.keys()) {
              if (!visible.has(k)) {
                oldest = k
                break
              }
            }
            if (oldest === undefined) break
            bytes -= next.get(oldest)?.length ?? 0
            next.delete(oldest)
          }
          return next
        })
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [needTexts, fieldsOpen, virtualItems.map((v) => shown[v.index]?.seq).join(',')])

  // 字号或者“显示内容”变了，行高跟着变，让虚拟列表按新的行高重新量一遍
  useLayoutEffect(() => {
    virtualizer.measure()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ROW])

  // 有新消息时，如果用户正停在“最新”的那一头，就跟着走到最新
  useEffect(() => {
    if (!stick.current || items.length === 0) return
    scrollToEdge()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [items.length, desc, ROW])

  /** 取一条消息的内容文本。 */
  const payloadText = async (m: MessageInfo): Promise<string> => decodeText(await loadPayload(connId, m.seq), 'utf-8')

  rowHandlers.current = {
    select: onSelect,
    menu: (e, seq) => {
      const m = items.find((x) => x.seq === seq)
      if (m) setMenu({ x: e.clientX, y: e.clientY, msg: m })
    },
    copyContent: (seq) =>
      void loadPayload(connId, seq)
        .then((b) => decodeText(b, 'utf-8'))
        .then((text) => svc.ClipboardSetText(text))
        .catch(() => toast('这条消息已经被淘汰出历史，取不到内容了', 'error')),
  }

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

  // 还有多少更早的消息没加载：用这个主题名下（含下级）的总条数减去手上的估算。
  // 历史可能已经被淘汰，所以只是个约数；真取回来是空的就当作翻到最早了
  const olderLeft = node ? Math.max(0, node.total - items.length) : 0
  /** 一次把这个主题名下存着的历史都接上（最多一万条，再早的继续用“加载更早”）。 */
  /** 把一批更早的消息接到旧的一头；正序时按实际高度差补滚动位置（行高不统一，不能按条数估）。 */
  const prepend = (got: MessageInfo[], el: HTMLDivElement | null) => {
    loadedMore.current += got.length
    // 跟着最新走的人不要补：补了会把人从底部拽走
    const follow = stick.current
    const h0 = el?.scrollHeight ?? 0
    const t0 = el?.scrollTop ?? 0
    setItems((old) => got.concat(old))
    if (!desc && el && !follow) {
      window.requestAnimationFrame(() => {
        el.scrollTop = t0 + (el.scrollHeight - h0)
      })
    }
  }

  const loadAll = async () => {
    const el = parentRef.current
    if (!node || loadingMore || items.length === 0) return
    const g = gen.current
    setLoadingMore(true)
    try {
      let before = items[0].seq
      let acc: MessageInfo[] = []
      let capped = false
      for (;;) {
        const page = await svc.MessagesBefore(connId, node.id, before, 500)
        if (g !== gen.current) return
        const got = page.items ?? []
        if (got.length === 0) {
          setNoMore(true)
          break
        }
        acc = got.concat(acc)
        before = got[0].seq
        if (got.length < 500) {
          setNoMore(true)
        }
        if (acc.length >= 10000) {
          capped = acc.length > 10000
          acc = acc.slice(acc.length - 10000)
          break
        }
        if (got.length < 500) break
      }
      if (g !== gen.current) return
      if (acc.length > 0) prepend(acc, el)
      if (capped) toast('一次最多加载一万条，更早的再用“加载更早”翻')
    } catch {
      toast('加载全部消息失败，它们可能已经被淘汰出历史', 'error')
    } finally {
      setLoadingMore(false)
    }
  }

  const canMore = !!node && items.length > 0 && !noMore && olderLeft > 0

  /** 翻页条：放在滚动区内部更早的那一头（倒序在下、正序在上），跟着内容滚，
   *  不会和浮动的“N 条新消息”叠在一起。没有更早的了写一句说明，让人知道不是没画。 */
  const moreBar = (
    <div className="msg-more msg-more-in">
      {canMore ? (
        <>
          <button type="button" className="btn" disabled={loadingMore} onClick={() => void loadOlder()}>
            <Icon name={desc ? 'arrowUp' : 'arrowDown'} size={13} />
            {loadingMore ? '加载中…' : `加载更早的消息（约还有 ${fmtNum(olderLeft)} 条）`}
          </button>
          <button type="button" className="btn" disabled={loadingMore} title="把这个主题名下存着的历史一次都接上（最多一万条）" onClick={() => void loadAll()}>
            <Icon name="expandAll" size={13} />
            加载全部
          </button>
        </>
      ) : (
        node && <span className="muted small">已经是这个主题最早的消息了</span>
      )}
    </div>
  )

  return (
    <div className={'msg-panel' + (canMore ? ' has-more' : '')}>
      <div className="msg-tools">
        {/* 第一行：主题占满剩下的宽度（能多显示一截主题），后面是复制、显示方式、速率；收起的叉固定在右上角。
            按钮都不带边框、只留图标、图标大一点、挨着排（2026-12-11 用户） */}
        <div className="msg-tools-row">
        <span className="panel-title msg-title" title={node ? `${node.full}\n本级 ${fmtNum(node.own)} 条，含下级 ${fmtNum(node.total)} 条` : undefined}>
          {node ? <TopicPath topic={node.full} className="ellipsis" /> : <span className="muted">未选择主题</span>}
        </span>
        {node && <CopyButton text={node.full} />}
        {/* 顺序、字段、内容、字号、内容行数，都放在这一个弹出面板里，改了就记下来。
            字段就是“显示哪些”的开关，和以前的“主题”“消息间隔”两个开关是一回事（那是它们的旧写法，已经并进来了） */}
        <Popover
          inset
          icon="eye"
          title="显示方式：顺序、字段、内容、字号、内容行数"
          active={!desc || !showContent || msgLines !== 2 || hidden.length > 0 || fieldMode !== 'off'}
          width={340}
          onOpenChange={setFieldsOpen}
        >
          <Switch checked={desc} onChange={(on) => void saveSettings({ msgDesc: on })} label="时间倒序" hint="最新的排在最上面；关掉就是最新的在最下面" />
          <Switch checked={showContent} onChange={(on) => void saveSettings({ msgContent: on })} label="消息内容" hint="每一行显示内容的前一段" />
          <div className="settings-row">
            <span className="muted small nowrap">文字大小在 设置 → 外观 → 界面字号 里改</span>
          </div>
          <div className="settings-row">
            <span className="settings-label">内容行数</span>
            <Select className="input input-sm" value={msgLines} onChange={(v) => void saveSettings({ msgLines: Number(v) })}>
              {[1, 2, 3, 4, 0].map((n) => (
                <option key={n} value={n}>{n === 0 ? '全部' : n + ' 行'}</option>
              ))}
            </Select>
          </div>
          <div className="settings-sub-title">显示的字段</div>
          <div className="field-picks">
            {MSG_FIELDS.map((f) => {
              const shownField = !hidden.includes(f.id)
              return (
                <label key={f.id} className="field-pick" title={f.hint}>
                  <input
                    type="checkbox"
                    checked={shownField}
                    onChange={(e) => {
                      // 主题、间隔两个勾和旧设置是同一件事：勾选状态写进 msgFields；旧的两个开关跟着勾选状态走
                      if (f.id === 'topic') void saveSettings({ msgFields: e.target.checked ? hidden.filter((x) => x !== 'topic') : [...hidden, 'topic'], msgTopic: e.target.checked })
                      else if (f.id === 'gap') void saveSettings({ msgFields: e.target.checked ? hidden.filter((x) => x !== 'gap') : [...hidden, 'gap'], msgGap: e.target.checked })
                      else {
                        const next = e.target.checked ? hidden.filter((x) => x !== f.id) : [...hidden, f.id]
                        // 全部隐藏的话列表就什么都看不到了，至少留着时间
                        void saveSettings({ msgFields: next.length === MSG_FIELDS.length ? MSG_FIELDS.map((x) => x.id).filter((x) => x !== 'time') : next })
                      }
                    }}
                  />
                  {f.label}
                </label>
              )
            })}
          </div>
          <ContentFields
            mode={pickModeTyped}
            pick={pickList}
            texts={fieldTexts}
            rules={rules}
            connId={connId}
            topic={topicFull}
            ruleTopic={ownRule?.topic ?? topicFull}
            onApply={(r) => {
              setModeDraft(null)
              savePick(r.mode === 'pick' ? 'pick' : 'hide', [...(r.paths ?? [])], topicFull)
            }}
            onChange={(m, list, pat) => {
              // 先选模式、还没勾字段：模式只留在面板里（没有字段的记录存不住），勾了字段才落盘
              setModeDraft(list.length === 0 ? m : null)
              savePick(m, list, pat)
            }}
            onMakeDefault={savePickAsDefault}
            globalMode={settings?.msgPickMode ?? 'off'}
            globalCount={settings?.msgPick?.length ?? 0}
          />
        </Popover>
          {/* 速率：这个主题最近每秒几条，不到 0.5 条不显示。条数不显示（列表最多 50 条，“50”没有信息量） */}
          {rates && node && node.rate >= 0.5 && <span className="rate" title="这个主题最近的速率">{fmtRate(node.rate)}</span>}
        </div>
        {/* 第二行：关键字过滤框，后面紧跟暂停刷新、清空、方向（2026-12-11 用户）。这一行不折行，过滤框跟着面板伸缩 */}
        <div className="msg-tools-row is-filter">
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
          <IconButton icon={paused ? 'play' : 'pause'} active={paused} title={paused ? '继续接收新消息' : '暂停刷新，方便往上翻看'} onClick={() => setPaused((p) => !p)} />
          <Menu chip icon={DIRS.find((d) => d.id === dir)?.icon ?? 'arrowsBoth'} title="显示哪些消息：全部、只显示收到的、只显示本机发出的">
            {DIRS.map((d) => (
              <button key={d.id} type="button" className={dir === d.id ? 'is-checked' : ''} onClick={() => setDir(d.id)}>
                {d.label}
              </button>
            ))}
          </Menu>
        </div>
        {/* 收起：固定在工具行的右上角，不占排版的位（2026-12-11 用户：红色、固定、不换行） */}
        <IconButton className="is-close msg-close" icon="close" title="收起消息抽屉" onClick={onClose} />
      </div>

      <div
        className="msg-body"
        ref={parentRef}
        tabIndex={0}
        onKeyDown={onKey}
        onScroll={(e) => {
          const el = e.currentTarget
          const edge = atLatest(el)
          if (!edge && stick.current) parkSeq.current = lastSeq.current
          stick.current = edge
          // 手动滚回最新那一头：把停放期间攒的空档补取一次（追加，不丢翻出来的历史）
          if (edge && gap.current) catchUp()
          setAtEdge((v) => (v === edge ? v : edge))
          if (edge) setUnseen(0)
        }}
      >
        {/* 正序时更早的在最上面：翻页条放进滚动区的开头，跟着内容滚 */}
        {!desc && moreBar}
        {!node && <div className="empty small">先在主题树里点一个主题，这里会显示它的消息。</div>}
        {node && shown.length === 0 && <div className="empty small">{items.length === 0 ? '这个主题还没有消息' : '没有符合过滤条件的消息'}</div>}
        <div style={{ height: virtualizer.getTotalSize(), position: 'relative' }}>
          {virtualItems.map((row) => {
            const m = shown[row.index]
            // 完整内容里命中时用桌面端给的那一段，命中处才看得见；否则显示缩略内容
            // 按字段筛的时候用完整的文字（还没取回来的那几行先空着，不闪一下没筛过的缩略内容）
            const full = fullTexts.get(m.seq)
            const body = showContent
              ? allContent
                ? filteredText(m.seq, full || m.preview || '(空)')
                : fieldHits.get(m.seq) ||
                  (fieldMode !== 'off' && full === undefined ? '' : snippet(filteredText(m.seq, fieldMode !== 'off' ? full || m.preview || '(空)' : m.preview || '(空)')))
              : ''
            // 主题这一格：和选中的主题比一比。一样（选的是末级主题）只写最后一段；
            // 不一样（选的是父主题）把公共的前缀折成 ~/，只写多出来的那一段，例如选中 thing/product、消息
            // thing/product/1581/osd 时写 ~/1581/osd
            const topicText = topicDiffText(m.topic, node?.full ?? '')
            // 主题那格显不显示：“显示的字段”里取消了主题就不标（标题里仍有完整主题）。不显示内容时一定要标，不然一行只剩时间
            const needTopic = !showContent || !noTopic
            return (
              <MessageRow
                key={m.seq}
                day={new Date().toDateString()}
                seq={m.seq}
                index={row.index}
                start={row.start}
                headH={HEAD_H}
                odd={row.index % 2 === 1}
                selected={m.seq === selectedSeq}
                topicFull={m.topic}
                topicText={topicText}
                needTopic={needTopic}
                qos={m.qos}
                retain={m.retain}
                out={m.out}
                noTags={noTags}
                noTime={noTime}
                gapMs={showGap && gaps.has(m.seq) ? gaps.get(m.seq)! : null}
                recvAt={m.recvAt}
                showContent={showContent}
                allContent={allContent}
                msgLines={msgLines}
                body={body}
                trans={m.trans ?? ''}
                noTrans={noTrans}
                q={q}
                measure={measureRow}
                handlers={rowHandlers}
              />
            )
          })}
        </div>
        {/* 倒序时更早的在最下面：翻页条放进滚动区的末尾，跟着内容滚，
            不和浮动的“N 条新消息”叠（那层浮贴在列表底边，正好压住外面的翻页条） */}
        {desc && moreBar}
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

/** 从一段完整内容的文字里认出字段路径，按出现的先后交给 add。只认 JSON 对象和数组，最深 4 层。
 *  数组统一记成 []（和过滤时的写法一致），例如 items[].id。 */
function pathsOfText(raw: string, add: (p: string) => void) {
  const t = raw.trim()
  if (t[0] !== '{' && t[0] !== '[') return
  let root: unknown
  try {
    root = JSON.parse(t)
  } catch {
    return
  }
  const walk = (v: unknown, prefix: string, depth: number) => {
    if (depth > 4 || v === null || typeof v !== 'object') return
    const isArray = Array.isArray(v)
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      const path = isArray ? `${prefix}[]` : prefix === '' ? k : `${prefix}.${k}`
      add(path)
      walk(val, path, depth + 1)
    }
  }
  walk(root, '', 0)
}

/** ContentFields 是“显示方式”里管内容字段的那个块：内容是 JSON 时，可以只显示选中的字段，或者把选中的去掉。
 *  字段是从最近几条消息的**完整内容**里认出来的（2026-12-12 用户：原来认不出字段——用的是缩略内容，长一点的内容解析不了）；
 *  手动加上的字段列在后面，别的主题设过的也提示一下，一点就能套用。改了立刻按主题存盘。 */
function ContentFields({
  mode,
  pick,
  texts,
  rules,
  connId,
  topic,
  ruleTopic,
  onApply,
  onChange,
  onMakeDefault,
  globalMode,
  globalCount,
}: {
  mode: 'off' | 'pick' | 'hide'
  pick: readonly string[]
  /** 手上那几条消息的完整内容 */
  texts: string[]
  /** 各个主题已经记下的过滤 */
  rules: readonly MsgFieldRule[]
  connId: string
  topic: string
  /** 管当前主题的那条规则写的主题范围（可能是通配符） */
  ruleTopic: string
  /** 把别的主题的那一份套用到这个主题 */
  onApply: (rule: MsgFieldRule) => void
  onChange: (mode: 'off' | 'pick' | 'hide', list: string[], pattern?: string) => void
  /** 把当前这套设成没单独设置过的主题的默认值 */
  onMakeDefault: () => void
  globalMode: string
  globalCount: number
}) {
  // 从完整内容里认出的字段，按出现的先后，最多 120 个。同一段文字只解析一次（消息不断进来时不重复解析整窗）
  const pathsCache = useRef(new Map<string, string[]>())
  const pathsBytes = useRef(0)
  const known = useMemo(() => {
    const seen: string[] = []
    const has = new Set<string>()
    for (const raw of texts) {
      let ps = pathsCache.current.get(raw)
      if (!ps) {
        ps = []
        pathsOfText(raw, (p) => ps!.push(p))
        // 键是完整内容文字，按字节限（4MB），不然几百条大消息就把 V8 上限撑爆
        pathsCache.current.set(raw, ps)
        pathsBytes.current += raw.length
        while (pathsBytes.current > 4 * 1024 * 1024) {
          const oldest = pathsCache.current.keys().next().value
          if (oldest === undefined) break
          pathsBytes.current -= oldest.length
          pathsCache.current.delete(oldest)
        }
      }
      for (const p of ps) {
        if (!has.has(p)) {
          has.add(p)
          seen.push(p)
        }
      }
      if (seen.length >= 120) break
    }
    return seen
  }, [texts])
  // 手动加上、最近的消息里还没见到的字段：也要列出来，不然看不到自己加了什么，也没法去掉
  const manual = pick.filter((p) => !known.includes(p))
  // 别的主题（别的连接的也在内）已经设过的：最近记下的四个在前面
  const others = useMemo(
    () => rules.filter((r) => r.mode !== 'off' && (r.paths?.length ?? 0) > 0 && !(r.conn === connId && r.topic === topic)).slice(-4).reverse(),
    [rules, connId, topic],
  )

  const [typing, setTyping] = useState('')
  // 字段多的时候（几十上百个）靠搜 narrowing，不然一屏翻不完（2026-12-13 用户：截图页易用性）
  const [fieldQuery, setFieldQuery] = useState('')
  // 这条规则管的主题范围：默认是当前主题，可以改成通配符（thing/product/+/osd、thing/#），
  // 改了就按这个范围记，匹配到的主题都用这套过滤（2026-12-13 用户：主题支持写通配符）
  const [pat, setPat] = useState(ruleTopic)
  useEffect(() => setPat(ruleTopic), [ruleTopic])
  const toggle = (path: string) => {
    const next = pick.includes(path) ? pick.filter((x) => x !== path) : [...pick, path]
    // 勾选、取消勾选都不改模式；模式只由上面那个下拉框决定。一个都没勾时不起过滤作用
    onChange(mode, next, pat)
  }
  const last = (t: string) => t.slice(t.lastIndexOf('/') + 1) || t
  return (
    <div className="content-fields">
      <div className="settings-sub-title">内容里的字段</div>
      <div className="settings-row">
        <Select className="input input-sm" value={mode} onChange={(v) => onChange(v as 'off' | 'pick' | 'hide', [...pick], pat)}>
          <option value="off">不过滤</option>
          <option value="pick">只显示选中的</option>
          <option value="hide">排除选中的</option>
        </Select>
        <input
          className="input input-sm mono field-pattern"
          spellCheck={false}
          title="主题范围：这套过滤管哪些主题。可以写通配符，+ 匹配一级、# 匹配剩下的所有级；留空表示这条连接的所有主题"
          placeholder={topic}
          value={pat}
          onChange={(e) => setPat(e.target.value)}
          onBlur={() => {
            if (pat.trim() !== ruleTopic && (pick.length > 0 || mode !== 'off')) onChange(mode, [...pick], pat.trim())
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') onChange(mode, [...pick], pat.trim())
            if (e.key === 'Escape') e.stopPropagation()
          }}
        />
        {pick.length > 0 && <IconButton icon="broom" title="清空选中的字段" onClick={() => onChange('off', [], pat)} />}
      </div>
      <div className="settings-row field-default-row">
        <span className="muted small ellipsis" title="没单独设置过的主题用哪套过滤">
          {globalMode === 'off' || globalCount === 0 ? '没单独设置过的主题：不过滤' : `没单独设置过的主题：${globalMode === 'hide' ? '排除' : '只显示'} ${globalCount} 个`}
        </span>
        <IconButton icon="bookmark" title="把当前这套过滤设成没单独设置过的主题的默认值" onClick={onMakeDefault} />
      </div>
      {mode !== 'off' && (
        <>
          {/* 选中的字段一个个列出来：点一下就去掉 */}
          {pick.length > 0 && (
            <div className="field-chosen">
              {pick.map((p) => (
                <button key={p} type="button" className="field-chip" title={`${p}（点一下去掉）`} onClick={() => toggle(p)}>
                  <span className="mono ellipsis">{p}</span>
                  <Icon name="close" size={11} />
                </button>
              ))}
            </div>
          )}
          <input
            className="input input-sm content-fields-filter"
            placeholder="搜字段路径…"
            value={fieldQuery}
            onChange={(e) => setFieldQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                e.stopPropagation()
                setFieldQuery('')
              }
            }}
          />
          <div className="content-fields-list">
            {known.length === 0 && <div className="muted small">{texts.length === 0 ? '正在从最近的消息里认字段…' : '最近的消息里没有认出 JSON 字段。可以在下面按路径手动加上'}</div>}
            {known.filter((p) => fieldQuery.trim() === '' || p.toLowerCase().includes(fieldQuery.trim().toLowerCase())).map((p) => (
              <label key={p} className={'field-pick' + (pick.includes(p) ? ' is-on' : '')} title={p}>
                <input type="checkbox" checked={pick.includes(p)} onChange={() => toggle(p)} />
                <span className="mono ellipsis">{p}</span>
              </label>
            ))}
            {manual.filter((p) => fieldQuery.trim() === '' || p.toLowerCase().includes(fieldQuery.trim().toLowerCase())).map((p) => (
              <label key={p} className={'field-pick is-manual' + (pick.includes(p) ? ' is-on' : '')} title={`${p}（手动添加的，最近的消息里还没见到）`}>
                <input type="checkbox" checked onChange={() => toggle(p)} />
                <span className="mono ellipsis">{p}</span>
                <span className="muted small nowrap">手动</span>
              </label>
            ))}
          </div>
          <input
            className="input input-sm content-fields-input"
            placeholder="字段路径，回车加上，例如 data.state、items[].id"
            value={typing}
            onChange={(e) => setTyping(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && typing.trim() !== '') {
                if (!pick.includes(typing.trim())) toggle(typing.trim())
                setTyping('')
              }
              if (e.key === 'Escape') {
                // 只清输入框，不把整个“显示方式”面板关掉（和 Select 的 Esc 约定一致）
                e.stopPropagation()
                setTyping('')
              }
            }}
          />
          {others.length > 0 && (
            <div className="field-others">
              <div className="muted small">其他主题设过的（点一下套用到这里）：</div>
              {others.map((r) => (
                <button key={r.conn + '|' + r.topic} type="button" className="field-other" title={`${r.topic || '(根)'}：${(r.paths ?? []).join('、')}`} onClick={() => onApply(r)}>
                  <span className="ellipsis">{last(r.topic) || '(根)'}</span>
                  <span className="muted small nowrap">
                    {r.mode === 'hide' ? '排除' : '只显示'} {r.paths?.length ?? 0} 个
                  </span>
                </button>
              ))}
            </div>
          )}
        </>
      )}
    </div>
  )
}
