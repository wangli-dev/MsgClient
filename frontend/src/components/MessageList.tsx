// 消息抽屉：显示选中主题（含它所有下级）的历史消息，新消息到达时自动接在最新的一头。
// 默认是收着的，要看的时候再抽出来。每一行显示时间、这条消息的内容和它的翻译，鼠标停上去浮出完整内容。
// 默认最新的排在最上面（时间倒序），这几样显示方式都能改，改了记下来：顺序、显示不显示主题、显示不显示内容、字号、内容的长度、要不要悬浮预览。
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type MouseEvent as ReactMouseEvent, type ReactNode } from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import { loadPayload, loadTexts, svc } from '../api'
import { MSG_MAIN_GAP, MSG_MAIN_PAD_Y, MSG_ROW_PAD_BOTTOM, msgBodyLineHeight, msgHeadHeight, msgPadY, uiFontScale } from '../density'
import { decodeText, fmtClock, fmtDateTime, fmtNum, fmtRate } from '../format'
import { useRefreshMs, useStore, useUiInterval } from '../store'
import { type MessageInfo, type MsgFieldRule, type NodeInfo } from '../types'
import { Icon } from './Icon'
import { FieldsDialog, ruleLists, ruleForTopic } from './FieldsDialog'
import { ContextMenu, IconButton, Menu, Popover, Select, Switch, type MenuItem } from './ui'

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
  /** 用户要在主题树里定位当前主题（打开主题抽屉、展开上级并滚到它）。 */
  onLocate: (node: NodeInfo) => void
  /** 用户要把程序关闭前收到的消息（在日志里）装回主题树和消息列表。 */
  onLoadClosed: () => void
}

/** 列表里最多留多少条，超过后最早的被挤出去。活跃主题的新消息不断追加，封在这里才不会越堆越多
 *  （2026-12-10 用户：最多 100 条；2026-12-12 用户：性能优先，改成 50 条）。 */
const MAX_ITEMS = 50

/** 停在最新那一头时，两次重排之间至少隔这么久。新消息来得再密，列表也按这个节奏一批一批地接进来：
 *  每来一条就整列重排一次的话，上面的行不停地整体下移，看着就是闪（2026-12-15 用户：新消息渲染时页面整体闪烁）。
 *  60 毫秒一批，肉眼是连续的，一秒钟最多重排十六七次；往上看（没停在最新）时不受影响，照常攒“N 条新消息”。 */
const MIN_COMMIT_MS = 60

/** 列表的状态：按到达先后排的消息，和斑马纹的基准位（两者必须一起变，见 commitList）。 */
interface ListState {
  items: MessageInfo[]
  base: number
}
const EMPTY_LIST: ListState = { items: [], base: 0 }

/** 换一份列表。新的一份可能两头各接上或去掉了几条（来了新消息、裁掉最早的、“加载更早”往前接）。
 *  斑马纹按“消息在列表里的位置”算，位置整体挪了几位就用基准位补回来：还在的消息底色不变，相邻的两条永远一深一浅。
 *  不能改成按行号或者按消息发号：按虚拟列表的行号，倒序时每来一条新消息整列底色翻一遍；按消息第一次出现时发号，
 *  视口底部新露出来的行也会占号，顶部新来的那条和它下面那条的奇偶就对不上（2026-12-13、12-14 用户两次报：闪烁、斑马纹错乱）。
 *  prev 为空，或者和 next 没有重合（旧的全被裁掉了）时基准位从头算。
 *  基准位只留 0 或 1：裁掉的多了它会变成负数，而 JavaScript 里负数取模还是负的（-338 % 2 是 -0、-337 % 2 是 -1）。 */
function commitList(prev: ListState, next: MessageInfo[]): ListState {
  let base = 0
  for (let j = 0; j < prev.items.length; j++) {
    const k = next.indexOf(prev.items[j])
    if (k >= 0) {
      base = (((prev.base + k - j) % 2) + 2) % 2
      break
    }
  }
  return { items: next, base }
}

/** 过滤结果的斑马纹基准位，道理和 commitList 一样，只是列表换成了过滤后的那一份：位置按过滤后的先后算，
 *  还在的行底色不变。不能直接拿不过滤时的位置：中间滤掉几条，相邻的两行常常同色（2026-12-15 用户：过滤结果的斑马纹也要处理）。
 *  也不能从头固定 0：倒序时新来的、符合条件的那条插在最上面，下面的行都往下挪一位，每来一条整列翻一遍底色。
 *  index 是新列表里“流水号 → 位置”，行按流水号认。上一份里一条都不在（换了关键字）时从头算。 */
function filterBase(prev: MessageInfo[], base: number, index: Map<number, number>): number {
  for (let j = 0; j < prev.length; j++) {
    const k = index.get(prev[j].seq)
    if (k !== undefined) return (((base + k - j) % 2) + 2) % 2
  }
  return 0
}

/** 超过 cap 时去掉最早的，留最后 cap 条。 */
function capTail(all: MessageInfo[], cap: number): MessageInfo[] {
  return all.length <= cap ? all : all.slice(all.length - cap)
}

/** 把一批消息归并进列表：两边都按流水号升序，线性归并、按流水号去重（重复的留列表里原来那个对象，
 *  斑马纹的基准位靠对象认，见 commitList）。
 *  不能直接 concat：“补取空档”和定时取数是并发的，谁先回来不定，补取回来的一批可能接在更新的几批后面
 *  （时间倒序），还和已经接上的重复（React 的 key 也跟着重复）。2026-12-14 隐藏桌面实测：40 次“滚走再滚回”
 *  里 29 次时间倒序、9 次同一时间出现两条。归并之后不管谁先回来，顺序都对、也不会重复。 */
function mergeItems(prev: MessageInfo[], got: MessageInfo[]): MessageInfo[] {
  if (prev.length === 0) return got
  if (got.length === 0) return prev
  // 桌面端按流水号升序给，万一不是（接口换了实现）先排一下，归并的前提不能破
  let ordered = got
  for (let i = 1; i < got.length; i++) {
    if (got[i].seq < got[i - 1].seq) {
      ordered = got.slice().sort((a, b) => a.seq - b.seq)
      break
    }
  }
  const out: MessageInfo[] = []
  let i = 0
  let j = 0
  while (i < prev.length && j < ordered.length) {
    const a = prev[i]
    const b = ordered[j]
    if (a.seq < b.seq) {
      out.push(a)
      i++
    } else if (b.seq < a.seq) {
      out.push(b)
      j++
    } else {
      out.push(a)
      i++
      j++
    }
  }
  while (i < prev.length) out.push(prev[i++])
  while (j < ordered.length) out.push(ordered[j++])
  return out
}

/** 消息的方向筛选。只画箭头，收起来是个不带边框的小菜单（2026-12-11 用户：顶部的按钮只要图标、挨紧一点，省出地方显示主题）。 */
const DIRS: { id: Direction; label: string; icon: string }[] = [
  { id: 'all', label: '全部', icon: 'arrowsBoth' },
  { id: 'in', label: '只看收到的', icon: 'arrowDown' },
  { id: 'out', label: '只看本机发出的', icon: 'arrowUp' },
]
/** 一屏先取多少条历史：默认最新的 50 条，“加载更早”每次再往前翻 50 条，不一次把几千条全搬进界面。 */
const PAGE_SIZE = 50
/** 补取积压时一次要多少条：桌面端的 MessagesAfter 一次最多给 500 条（`defaultPage`），取满一页接着追。 */
const CATCH_PAGE = 500
/** 补取最多追这么多页（500×8 = 4000 条）：停得太久、积压更多时改用最新的一页替换列表，
 *  不在界面里一口气搬几万条（那些消息还在桌面端的历史里，可以重新“加载更早”）。 */
const CATCH_MAX_PAGES = 8
/** 字号能选的范围。 */
/** 空列表的固定引用：设置里没有这一项时用它，免得每次渲染都造一个新的。 */
const EMPTY: string[] = []
const EMPTY_RULES: MsgFieldRule[] = []
const EMPTY_ROWS: MessageInfo[] = []

/** 消息按方向筛选：全部、只看收到的、只看本机发出去的。 */
type Direction = 'all' | 'in' | 'out'

/** 消息内容预览的着色：整段同色的灰字在一屏里读不出结构（2026-12-15 用户：消息列表样式不好看）。
 *  按写法认 JSON 的几个记号——键名、"字符串"、数字、true/false/null、括号和逗号，各用一种颜色（和详情同一套 --j-* 变量）。
 *  预览只有 240 个字符、可能被截断，所以不解析、只按正则扫；认不出就是普通文字，不会比原来更差。
 *  正在按关键字过滤时不用它：那时要用 HitText 把命中的地方标出来。 */
const JSON_TOK = /("(?:\\.|[^"\\])*")(\s*:)?|\b(true|false|null)\b|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)|([{}[\],])/g

function previewTokens(text: string): ReactNode[] {
  const out: ReactNode[] = []
  let at = 0
  let key = 0
  JSON_TOK.lastIndex = 0
  for (let m = JSON_TOK.exec(text); m !== null; m = JSON_TOK.exec(text)) {
    if (m.index > at) out.push(text.slice(at, m.index))
    if (m[1] !== undefined) {
      // 后面跟着冒号的是键名，否则是字符串值
      out.push(
        <span key={key++} className={m[2] ? 'j-key' : 'j-string'}>
          {m[1]}
        </span>,
      )
      if (m[2]) out.push(<span key={key++} className="j-punct">{m[2]}</span>)
    } else if (m[3] !== undefined) {
      out.push(
        <span key={key++} className={m[3] === 'null' ? 'j-null' : 'j-bool'}>
          {m[3]}
        </span>,
      )
    } else if (m[4] !== undefined) {
      out.push(
        <span key={key++} className="j-number">
          {m[4]}
        </span>,
      )
    } else {
      out.push(
        <span key={key++} className="j-punct">
          {m[5]}
        </span>,
      )
    }
    at = m.index + m[0].length
  }
  if (at < text.length) out.push(text.slice(at))
  return out
}

/** 内容预览：过滤时标命中处，不过滤时按 JSON 记号着色。 */
function BodyText({ text, q }: { text: string; q: string }) {
  if (q) return <HitText text={text} q={q} />
  return <>{previewTokens(text)}</>
}

/** 在文本里把命中的关键字标出来，过滤之后一眼能看到是哪里匹配上的。 */
function HitText({ text, q }: { text: string; q: string }) {  if (!q) return <>{text}</>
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
  /** 行序号：在已加载消息里按时间从旧到新排第几（最旧的是 1），增减消息和过滤时已有行的序号不乱跳 */
  no: number
  start: number
  headH: number
  odd: boolean
  selected: boolean
  topicText: string
  /** 完整主题，鼠标停在主题上时看全（列表里主题长了会截短） */
  topicTitle: string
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
  /** body 这一行放的是翻译里命中处那一段（内容里没有、翻译里才有，例如搜的是中文名），用翻译的颜色画 */
  bodyIsTrans: boolean
  trans: string
  noTrans: boolean
  q: string
  /** 量这一行的高度。行高统一时不用量，为 undefined（见 virtualizer 的说明） */
  measure?: (el: HTMLDivElement | null) => void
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
      {/* 最左边是行号栏（像内容编辑器左边那一栏）：从行顶铺到行底、带自己的底色，数字靠左贴着面板左边；
          右边才是主题、时间和内容。行号不再挤在标题行里跟着主题缩进（2026-12-29 用户：行号靠左、贴近左边、给个背景色） */}
      <span className="msg-no" title={`第 ${p.no} 条`}>{p.no}</span>
      <div className="msg-col">
      {/* 第一行：主题靠左，主题用强调色；时间靠右，写到毫秒，时间是次要色，内容是正文色。两个复制按钮在最右边，一直显示 */}
      <div className="msg-head">
        {p.needTopic && (
          <span className="msg-topic-cell ellipsis" title={p.topicTitle}>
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
          <span className="msg-time" title={fmtDateTime(p.recvAt)}>
            {fmtClock(p.recvAt, true)}
          </span>
        )}
        {/* 复制主题在面板标题旁已经有一个，行里不再重复（2026-12-13 用户）；只留复制内容 */}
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
          按关键字过滤时内容关着也显示这一块（只占一行），不然一行只剩主题和时间，看不出命中在哪（2026-12-15 用户）。
          内容字段按“显示方式”里的设置过滤（只显示选中的，或者去掉选中的）；翻译也是可以单独藏掉的字段 */}
      {p.showContent && (
        <div className={'msg-main' + (p.allContent ? ' is-all' : '')} style={p.allContent ? undefined : { WebkitLineClamp: p.msgLines }}>
          <span className={p.bodyIsTrans ? 'msg-trans msg-trans-body' : 'msg-text'}>
            <BodyText text={p.body} q={p.q} />
          </span>
          {!p.bodyIsTrans && !p.noTrans && p.trans && (
            <span className="msg-trans" title={p.trans}>
              <HitText text={p.trans} q={p.q} />
            </span>
          )}
        </div>
      )}
      </div>
    </div>
  )
}, msgRowEqual)

export const MessageList = memo(function MessageList({ connId, node, selectedSeq, rates, onClose, onSelect, onReuse, onLocate, onLoadClosed }: Props) {
  const refreshMs = useRefreshMs(connId)
  // 界面刷新的节拍：窗口在后台时放慢，最小化或者离开久了就停（0，见 store 的 UiCadence）
  const tickMs = useUiInterval(refreshMs)
  const desc = useStore((s) => s.settings?.msgDesc ?? true)
  const showContent = useStore((s) => s.settings?.msgContent ?? true)
  const density = useStore((s) => s.density)
  // 全局字号的缩放比：界面字号 / 基准字号。行高和虚拟列表的量高都用它
  const fontScale = useStore((s) => uiFontScale(s.settings?.uiFontSize))
  // 每一行下面显示几行内容，0 表示全部（最多预览里的 240 个字符）
  const msgLines = useStore((s) => s.settings?.msgLines ?? 2)
  // 行间线开关（设置项还是 msgZebra）：默认画细分隔线（2026-12-29 用户：斑马纹不好做就用横线隔开）
  const showZebra = useStore((s) => s.settings?.msgZebra ?? true)
  const saveSettings = useStore((s) => s.saveSettings)
  const clearSeq = useStore((s) => s.clears[connId] ?? 0)
  const toast = useStore((s) => s.toast)
  // 界面上的字段哪些不显示（用户在“显示方式”里挑的），内容里的字段按 pick/hide 过滤
  // 注意：选择器里不能写 `?? []`。store 里这一项为空时每次都返回一个新数组，zustand 分不出变化，
  // 组件就会一遍遍地重渲染（在渲染里触发更新，React 直接报错 #185 把界面换成错误页）。先取设置对象，再从它上面读
  const settings = useStore((s) => s.settings)
  const hidden: readonly string[] = settings?.msgFields ?? EMPTY
  // 内容字段的过滤规则是全局的（2026-12-14 用户：一处添加，所有连接都能用），按主题匹配：
  // 管当前主题的那条（几条都匹配时最具体的、一样具体时后记的为准，见 ruleForTopic），
  // 没有规则管着时用全局默认（msgPickMode/msgPick，在 设置 → 消息列表 里）
  const topicFull = node?.full ?? ''
  const rules: readonly MsgFieldRule[] = settings?.msgRules ?? EMPTY_RULES
  const protocol = useStore((s) => s.connections.find((c) => c.id === connId)?.protocol ?? '')
  const ownRule = useMemo(() => ruleForTopic(rules, protocol, topicFull), [rules, protocol, topicFull])
  // 内容字段的两个清单：只显示（include）和排除（exclude），可以同时用；off 的主题明确不过滤，不再落回全局默认或通配符规则
  const fieldFilter = useMemo(() => {
    if (ownRule) {
      if (ownRule.mode === 'off') return { include: EMPTY, exclude: EMPTY, active: false }
      const l = ruleLists(ownRule)
      return { include: l.include, exclude: l.exclude, active: l.include.length > 0 || l.exclude.length > 0 }
    }
    const mode = settings?.msgPickMode ?? 'off'
    if (mode === 'off') return { include: EMPTY, exclude: EMPTY, active: false }
    if (mode === 'hide') {
      const ex = [...(settings?.msgPickExclude ?? EMPTY), ...(settings?.msgPick ?? EMPTY)]
      return { include: EMPTY, exclude: ex, active: ex.length > 0 }
    }
    const inc = settings?.msgPick ?? EMPTY
    const ex = settings?.msgPickExclude ?? EMPTY
    return { include: inc, exclude: ex, active: inc.length > 0 || ex.length > 0 }
  }, [ownRule, settings])
  const includeList = fieldFilter.include
  const excludeList = fieldFilter.exclude
  const noTime = hidden.includes('time')
  const noGap = hidden.includes('gap')
  const noTags = hidden.includes('tags')
  const noTrans = hidden.includes('trans')
  const noTopic = hidden.includes('topic')
  // 主题、间隔原来各有一个开关（设置项 msgTopic、msgGap），现在并进了“显示的字段”清单：勾上就显示。
  // 桌面端读配置时会把旧开关的状态并进清单，这里只看清单
  const showGap = !noGap
  // 内容字段的过滤：先按“只显示”清单保留，再按“排除”清单去掉；两个清单都可以为空，但至少有一个非空才过滤。在界面上对载荷的文本做
  const fieldFiltered = fieldFilter.active
  // 按到达的先后排着（旧的在前），显示时再按顺序设置决定要不要倒过来。
  // 斑马纹的基准位和消息放在同一个状态里，两个必须一起变（见 commitList）
  const [list, setList] = useState<ListState>(EMPTY_LIST)
  const items = list.items
  // “显示方式”里“内容里的字段”那一块正开着：开着时要把最近一些消息的完整内容取回来，从里面认出有哪些字段
  const [fieldsOpen, setFieldsOpen] = useState(false)
  // “显示方式”弹层的 key：点里面的“管理字段规则/更多显示设置”把弹层关掉，免得它盖在打开的弹框上面
  const [eyeKey, setEyeKey] = useState(0)
  const [paused, setPaused] = useState(false)
  const [filter, setFilter] = useState('')
  // 关键字过滤：去掉首尾空白、不分大小写。行高和斑马纹都要看它，所以在它们之前算
  const q = filter.trim().toLowerCase()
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
  // 正在补取空档：这期间定时取数让一让，免得两边取同一段（见 catchUp）
  const catching = useRef(false)
  // 界面停过一阵（窗口最小化、离开久了）：回来的时候先把最新的一页并进来
  const stale = useRef(false)
  // 攒着还没接进列表的新消息（停在最新那一头时按 MIN_COMMIT_MS 一批一批地接，见 MIN_COMMIT_MS 的说明）
  const pending = useRef<MessageInfo[]>([])
  const commitTimer = useRef(0)
  const lastCommitAt = useRef(0)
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
  // 还有多少更早的消息没加载（约数）。只在真的加载了更早的消息、或者取数结果表明到底了的时候才变，
  // 不按“主题总数减去手上的条数”每次渲染现算：新消息到达后主题树的计数先更新、列表稍后才取回，
  // 这几百毫秒里新消息被当成“更早的消息”，翻页条冒出来又收回去，每来一条消息闪一次（2026-12-14 实测 6 秒闪 7 次）
  const olderLeft = useRef(0)
  // 斑马纹的底色 = （消息在列表里的位置 + list.base）的奇偶，见 commitList 和下面 seqIndex 的说明

  // 行高跟着字号走：上面一行是时间、标签和主题，下面最多两行内容。
  // 估算的一行高度必须和样式表画出来的一样（虚拟列表先按它摆新行，量出实际高度后再摆一次；两者不等时
  // 每来一条新消息，下面的行都要再挪一次）。所以这一行的每一项都和 .msg-panel 上的 CSS 变量是同一组数，
  // 样式表只管读（2026-12-14 实测原来估 74、实际 69.6）。行上下的留白用的是 --msg-pad-y（density.ts 的 msgPadY）
  const padY = msgPadY(density)
  const HEAD_H = msgHeadHeight(fontScale)
  const BODY_LH = msgBodyLineHeight(fontScale, density)
  const allContent = showContent && msgLines === 0
  // 按关键字过滤时每行多显示一行命中处，“显示内容”关着也一样（见下面 body 的说明）
  const bodyLines = showContent ? msgLines || 6 : q !== '' ? 1 : 0
  // 行自身的最小高度是 HEAD_H + 4（见 MessageRow 的 minHeight）：紧凑布局不留内容时上下留白比它小，以它为准。
  // 底部比顶部多留 MSG_ROW_PAD_BOTTOM：内容块原来贴着行底，看着像粘在下一条的底色上（2026-12-14 用户截图）
  const ROW = Math.max(padY + HEAD_H + (bodyLines ? MSG_MAIN_GAP + BODY_LH * bodyLines + MSG_MAIN_PAD_Y * 2 : 0) + padY + MSG_ROW_PAD_BOTTOM, HEAD_H + 4)
  // 这几个数同时交给样式表：.msg-head 的高度、.msg-main 的行距和留白、行底部的留白都从这里取
  // 行号栏宽度跟着最大行号的位数走（2026-12-29 用户：行号区有点宽，按最大行号长度自适应）：两位数的号不用留 42px
  const noDigits = Math.max(2, String(Math.max(items.length, 1)).length)
  const boxVars = {
    '--msg-head-h': `${HEAD_H}px`,
    '--msg-line-h': `${BODY_LH}px`,
    '--msg-main-gap': `${MSG_MAIN_GAP}px`,
    '--msg-main-py': `${MSG_MAIN_PAD_Y}px`,
    '--msg-row-pb': `${padY + MSG_ROW_PAD_BOTTOM}px`,
    '--msg-no-w': `calc(${noDigits}ch + 10px)`,
  } as CSSProperties


  /** 是不是停在“最新”的那一头。 */
  const atLatest = (el: HTMLDivElement) => (desc ? el.scrollTop <= 24 : el.scrollTop + el.clientHeight >= el.scrollHeight - 24)

  /** 只滚到最新那一头，不取数：跟着最新走时每次追加后用。 */
  const scrollToEdge = () => {
    const el = parentRef.current
    if (!el) return
    autoScrollAt.current = performance.now()
    el.scrollTop = desc ? 0 : el.scrollHeight
  }

  /** 从 from 往后把积压的消息一页一页追上来，攒进 pending 一起接进列表。
   *  桌面端一次最多给 500 条（`defaultPage`），取满一页说明后面还有，接着追——原来只取一页（50 条），
   *  后台暂停、最小化一段时间之后回来的那段空档永远补不上（20 条/秒时两秒半就超过一页），
   *  列表里会留下一段对不上的时间（“加载更早”翻过历史时最明显）。
   *  追到上限还没追完（停了很久）：直接换成最新的一页——中间那段还在桌面端的历史里，可以重新“加载更早”，
   *  不在界面里一口气搬几千条。 */
  const fillGap = (from: number, done?: () => void) => {
    const g = gen.current
    const cap = MAX_ITEMS + loadedMore.current
    catching.current = true
    let pages = 0
    const step = (after: number) => {
      void svc
        .MessagesAfter(connId, nodeId, after, CATCH_PAGE)
        .then((page) => {
          if (g !== gen.current) {
            catching.current = false
            return
          }
          const got = page.items ?? []
          pages += 1
          if (got.length > 0) {
            // 只留列表装得下的那一截：更早的反正会被 capTail 挤掉
            pending.current = capTail(pending.current.concat(got), cap)
            lastSeq.current = Math.max(lastSeq.current, page.lastSeq)
          }
          if (got.length >= CATCH_PAGE && pages < CATCH_MAX_PAGES) {
            step(page.lastSeq)
            return
          }
          if (got.length >= CATCH_PAGE) {
            // 追到上限还没追完：换成最新的一页，别在界面里堆几千条
            pending.current = []
            void svc
              .ListMessages(connId, nodeId, PAGE_SIZE)
              .then((list) => {
                if (g !== gen.current) return
                const fresh = list ?? []
                if (fresh.length > 0) {
                  setList((prev) => commitList(prev, fresh))
                  lastSeq.current = Math.max(lastSeq.current, fresh[fresh.length - 1].seq)
                  setNoMore(false)
                }
                catching.current = false
                done?.()
              })
              .catch(() => {
                catching.current = false
              })
            return
          }
          catching.current = false
          flushPending(true)
          done?.()
        })
        .catch(() => {
          catching.current = false
        })
    }
    step(from)
  }

  /** 补取停放期间的空档：从 parkSeq 往后取、追加到列表（不替换，保住翻出来的旧历史），再滚到最新那一头。
   *  补取期间定时取数先让一让（catching）：两边同时取会重复取同一段，归并虽然能保证顺序，但白跑一趟。 */
  const catchUp = () => {
    gap.current = false
    stick.current = true
    setAtEdge(true)
    fillGap(parkSeq.current, () => {
      setUnseen(0)
      window.requestAnimationFrame(scrollToEdge)
    })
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
      // 取回来不满一页（含空的）就是最早的了
      const end = got.length < PAGE_SIZE
      olderLeft.current = end ? 0 : Math.max(1, olderLeft.current - got.length)
      if (end) setNoMore(true)
      if (got.length === 0) return
      prepend(got, el)
    } catch {
      toast('加载更早的消息失败，它们可能已经被淘汰出历史', 'error')
    } finally {
      setLoadingMore(false)
    }
  }

  // 换了主题或者换了顺序，就从头取最近的一批。
  // 用 useLayoutEffect：在画出来之前就把旧列表清掉，免得切换主题那一帧把旧消息配上新主题名画出来（旧字残留叠在新字上）
  useLayoutEffect(() => {
    const id = node?.id ?? 0
    gen.current += 1
    setList(EMPTY_LIST)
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
    catching.current = false
    pending.current = []
    if (commitTimer.current !== 0) {
      window.clearTimeout(commitTimer.current)
      commitTimer.current = 0
    }
    loadedMore.current = 0
    olderLeft.current = 0
    setFullTexts(new Map())
    setFieldHits(new Map())
    if (!node) return
    let cancelled = false
    svc.ListMessages(connId, id, PAGE_SIZE)
      .then((list) => {
        if (cancelled) return
        const got = list ?? []
        setList({ items: got, base: 0 })
        lastSeq.current = got.length > 0 ? got[got.length - 1].seq : 0
        // 取不满一页说明更早的没有了，以取数结果为准；取满一页时更早的“大约还有几条”先用主题的总数估，
        // 至少算还有（到底没有要等真去取了才知道）
        const end = got.length < PAGE_SIZE
        setNoMore(end)
        olderLeft.current = end ? 0 : Math.max(1, (node?.total ?? 0) - got.length)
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
  /** 把攒着的新消息接进列表。到点了（离上一次接至少 MIN_COMMIT_MS）就现在接，否则等一会儿再接。 */
  const flushPending = (now = false) => {
    if (pending.current.length === 0) return
    const wait = MIN_COMMIT_MS - (performance.now() - lastCommitAt.current)
    if (!now && wait > 0) {
      if (commitTimer.current === 0) {
        commitTimer.current = window.setTimeout(() => {
          commitTimer.current = 0
          flushPending(true)
        }, wait)
      }
      return
    }
    if (commitTimer.current !== 0) {
      window.clearTimeout(commitTimer.current)
      commitTimer.current = 0
    }
    const got = pending.current
    pending.current = []
    lastCommitAt.current = performance.now()
    setList((prev) => commitList(prev, capTail(mergeItems(prev.items, got), MAX_ITEMS + loadedMore.current)))
  }

  /** 停了一阵之后回来（窗口最小化过、离开久了）：从上次取到的位置往后把积压的都追上来。
   *  不能只并最新的一页：中间那段就成了永远补不上的空档（见 fillGap）。 */
  const resync = () => {
    fillGap(lastSeq.current)
  }

  useEffect(() => {
    if (!nodeId || paused || tickMs === 0) {
      // 停了：记一笔，回来的时候补上停着的这一段
      if (tickMs === 0) stale.current = true
      return
    }
    let running = false
    const tick = async () => {
      if (running || catching.current) return
      running = true
      try {
        // 一拍里把积压的都取上来：原来一拍只取 50 条，后台放慢到 2 秒一拍时追赶能力只有 25 条/秒，
        // 流量高于它列表就一直落后、越落越多（追到上限就记下空档，等跳转时整体补）。
        let after = lastSeq.current
        for (let pages = 0; pages < CATCH_MAX_PAGES; pages++) {
          const page = await svc.MessagesAfter(connId, nodeId, after, CATCH_PAGE)
          const got = page.items ?? []
          if (got.length > 0) {
            after = Math.max(after, page.lastSeq)
            if (!stick.current) {
              // 没停在最新那一头：新消息不插进列表（插了就会把正看着的内容推走、滚动条固定不住），
              // 只攒“N 条新消息”提示；点跳转或滚回那头时重新取最新一页（2026-12-13 用户：滚动条无法固定）
              gap.current = true
              setUnseen((n) => n + got.length)
            } else {
              // 停在最新这一头：先攒着，按 MIN_COMMIT_MS 一批一批接进列表，不每来一条就整列重排。
              // 用户点“加载更早”翻出来的那一段不动（loadedMore）：上限只管自动追进来的部分，
              // 所以总共最多留 50 + 翻出来的条数。否则正在往上翻的时候新消息一到，刚翻出来的旧消息就被挤出列表
              pending.current = capTail(pending.current.concat(got), MAX_ITEMS + loadedMore.current)
            }
          }
          if (got.length < CATCH_PAGE) break
          if (pages === CATCH_MAX_PAGES - 1) gap.current = true
        }
        lastSeq.current = Math.max(lastSeq.current, after)
        if (stick.current) flushPending()
      } catch {
        // 连接关闭后桌面端会报错，页签随即被收起
      } finally {
        running = false
      }
    }
    const timer = window.setInterval(() => void tick(), tickMs)
    // 停了一阵之后回来：停着的这段时间可能来了很多条，一页一页追要好几拍，先把最新的一页并进来。
    // 停放着（用户正往上看旧消息）时不并：并了会把眼前的内容推走，照常攒“N 条新消息”
    if (stale.current) {
      stale.current = false
      if (stick.current) void resync()
    }
    return () => window.clearInterval(timer)
  }, [connId, nodeId, paused, tickMs])

  // 卸下时把攒着的定时器清掉
  useEffect(
    () => () => {
      if (commitTimer.current !== 0) window.clearTimeout(commitTimer.current)
    },
    [],
  )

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

  // 筛过的内容按“流水号 + 模式 + 字段”记一份：同一条消息在同一种筛法下只解析一次，
  // 别的状态变化引起的重画不再重复解析（2026-12-12 用户：性能优先）
  const filteredCache = useRef(new Map<string, string>())
  const filteredBytes = useRef(0)
  // 换主题/换连接时旧主题的筛过内容不再有用，立刻丢掉，不用等缓存预算慢慢挤
  useEffect(() => {
    filteredCache.current.clear()
    filteredBytes.current = 0
  }, [connId, node?.id])
  const filterKey = `${includeList.join(',')}|${excludeList.join(',')}`
  const filteredText = (seq: number, text: string): string => {
    if (!fieldFiltered) return text
    const key = `${seq}|${filterKey}`
    const hit = filteredCache.current.get(key)
    if (hit !== undefined) return hit
    const out = filterPreview(text)
    // 按字节限（1MB，2026-12-30 再收紧一档）：每条可能是几百 KB 的完整内容，按条数限会撑爆 V8 上限
    filteredCache.current.set(key, out)
    filteredBytes.current += out.length
    while (filteredBytes.current > 1 * 1024 * 1024) {
      const oldest = filteredCache.current.keys().next().value
      if (oldest === undefined) break
      filteredBytes.current -= filteredCache.current.get(oldest)?.length ?? 0
      filteredCache.current.delete(oldest)
    }
    return out
  }

  /** 按内容字段的过滤设置处理一段预览文本：mode 是 pick 时只留下选中的字段，hide 时去掉选中的字段。
   *  内容看着是 JSON 才动手（和发送框的着色判断同一套思路），不是 JSON 原样返回。 */
  /** 按内容字段规则处理一段预览文本：include 是只显示的字段（空=不限制），exclude 是排除的字段（从结果里再去掉）。
   *  只对看着像 JSON/数组的文本动手，不是 JSON 原样返回。勾父字段会连它的下级一起保留/去掉。 */
  const filterPreview = useCallback(
    (preview: string): string => {
      if (!fieldFiltered) return preview
      const trimmed = preview.trim()
      if (trimmed[0] !== '{' && trimmed[0] !== '[') return preview
      let root: unknown
      try {
        root = JSON.parse(trimmed)
      } catch {
        return preview
      }
      if (root === null || typeof root !== 'object') return preview
      const incActive = includeList.length > 0
      const incSet = new Set(includeList)
      const excSet = new Set(excludeList)
      const isObj = (v: unknown): v is Record<string, unknown> | unknown[] => v !== null && typeof v === 'object'
      const childPath = (prefix: string, isArray: boolean, key: string) => (isArray ? `${prefix}[]` : prefix === '' ? key : `${prefix}.${key}`)
      // 把一整块保留下来，只去掉里面命中排除清单的字段
      const prune = (v: unknown, prefix: string): unknown => {
        if (!isObj(v)) return v
        const isArray = Array.isArray(v)
        const out: Record<string, unknown> | unknown[] = isArray ? [] : {}
        for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
          const p = childPath(prefix, isArray, k)
          if (excSet.has(p)) continue
          ;(out as Record<string, unknown>)[k] = isObj(val) ? prune(val, p) : val
        }
        return out
      }
      // 只保留命中只显示清单的字段（还没命中时继续往里找），同时应用排除清单
      const walk = (v: Record<string, unknown> | unknown[], prefix: string, insideKept: boolean): Record<string, unknown> | unknown[] => {
        const isArray = Array.isArray(v)
        const out: Record<string, unknown> | unknown[] = isArray ? [] : {}
        for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
          const p = childPath(prefix, isArray, k)
          if (excSet.has(p)) continue
          if (incSet.has(p)) {
            ;(out as Record<string, unknown>)[k] = isObj(val) ? prune(val, p) : val
            continue
          }
          if (insideKept || !incActive) {
            ;(out as Record<string, unknown>)[k] = isObj(val) ? prune(val, p) : val
            continue
          }
          if (isObj(val)) {
            const inner = walk(val, p, false)
            const n = Array.isArray(inner) ? inner.length : Object.keys(inner).length
            if (n > 0) (out as Record<string, unknown>)[k] = inner
          }
        }
        return out
      }
      const filtered = walk(root as Record<string, unknown> | unknown[], '', false)
      const text = JSON.stringify(filtered)
      // 过滤之后什么都没剩（整个内容都被排除掉了）：显示一段占位，免得这一行空着
      return text === '{}' || text === '[]' ? '(字段已按显示设置隐藏)' : text
    },
    [fieldFiltered, includeList, excludeList],
  )

  const matched = items.filter(
    (m) => (dir === 'all' || m.out === (dir === 'out')) && (q === '' || m.preview.toLowerCase().includes(q) || m.topic.toLowerCase().includes(q) || (m.trans ?? '').toLowerCase().includes(q) || fieldHits.has(m.seq)),
  )
  // 显示的顺序按设置来：时间倒序就把最新的排在最上面
  const shown = desc ? matched.slice().reverse() : matched

  // 斑马纹的位置：不过滤时是消息在列表里的位置（加基准位，见 commitList）；过滤时按“过滤后的第几条”算，也加基准位（见 filterBase）。
  // 过滤后中间被滤掉几条，按原来的位置算，相邻两行常常同色（2026-12-15 用户：过滤结果的斑马纹也要处理）。
  // 值直接是这一行底色的奇偶（位置加基准位），行上比是不是 1。
  // 上一份结果和它的基准位画完才记下来（下面的 useLayoutEffect）：渲染中途被放弃、或者同一个状态画了两遍时，
  // 算基准位用的始终是“已经画出来的那一份”，不会把同一次挪动补两遍
  const filtering = q !== '' || dir !== 'all'
  const zebraState = useRef<{ shown: MessageInfo[]; base: number }>({ shown: EMPTY_ROWS, base: 0 })
  const zebraIndex = useMemo(() => {
    if (!filtering) return null
    const index = new Map<number, number>()
    shown.forEach((m, i) => index.set(m.seq, i))
    const base = filterBase(zebraState.current.shown, zebraState.current.base, index)
    shown.forEach((m, i) => index.set(m.seq, (i + base) % 2))
    return { index, base }
  }, [filtering, shown])
  useLayoutEffect(() => {
    zebraState.current = filtering && zebraIndex ? { shown, base: zebraIndex.base } : { shown: EMPTY_ROWS, base: 0 }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [zebraIndex])

  // 行高是不是统一的：内容按固定行数截断时，每行都是 ROW 那么高，估算就是实际。
  // 这时不要挂 measureElement：它会在每行画出来之后再量一次、再摆一次位置，新消息一来整列都要重排两遍，
  // 看着就是“整体闪一下”（2026-12-15 用户：新消息渲染时页面整体闪烁，要顺滑）。只有“全部”行数时高度才不统一，那时才量。
  const dynamicRows = allContent
  const virtualizer = useVirtualizer({
    count: shown.length,
    getScrollElement: () => parentRef.current,
    estimateSize: () => ROW,
    overscan: 15,
    // 行按 seq 认：插入新消息后量高缓存跟着消息走，不会把上一条的高度安到下一条头上（2026-12-13 复查）
    getItemKey: (i) => shown[i]?.seq ?? i,
    measureElement: dynamicRows ? undefined : () => ROW,
  })
  const virtualItems = virtualizer.getVirtualItems()
  // 量行的回调固定一个引用：memo 的行不因它变化而重挂 ref
  const measureRow = useCallback((el: HTMLDivElement | null) => virtualizer.measureElement(el), [virtualizer])

  // 要看完整内容的几种情况，都只给看得见的那几行取（一批一次取回）：“全部”行数、内容按字段筛、
  // “显示方式”里的字段那一块开着（这时再带上最新的几十条，用来认字段）。取回来之后虚拟列表自己会重新量高度。
  // 按字段筛必须看完整的文字：列表里带的缩略内容只有前 240 个字符，长一点的内容解析不出字段，筛不动（2026-12-12 用户：字段排除不起作用）
  const needTexts = allContent || fieldFiltered
  useEffect(() => {
    if (!needTexts) return
    const want = virtualItems.map((v) => shown[v.index]).filter((m): m is MessageInfo => !!m && !fullTexts.has(m.seq))
    if (want.length === 0) return
    let cancelled = false
    void loadTexts(connId, want.map((m) => m.seq))
      .then((got) => {
        if (cancelled || got.size === 0) return
        setFullTexts((old) => {
          const next = new Map(old)
          for (const [seq, text] of got) next.set(seq, text)
          // 只留最近取回的一百条、总量不超过 1MB（2026-12-30 再收紧一档）：内容可能很长，一路滚下去不能都攒在手里
          let bytes = 0
          for (const t of next.values()) bytes += t.length
          const visible = new Set(virtualItems.map((v) => shown[v.index]?.seq))
          while (next.size > 100 || bytes > 1 * 1024 * 1024) {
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
  }, [needTexts, virtualItems.map((v) => shown[v.index]?.seq).join(',')])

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
  // 流水号 → 在列表里的位置。斑马纹按这个位置加基准位的奇偶算（见 commitList）
  const seqIndex = useMemo(() => {
    const out = new Map<number, number>()
    items.forEach((m, i) => out.set(m.seq, i))
    return out
  }, [items])
  /** 一行里显示的内容：超过设定长度的截掉。 */
  const clip = (text: string) => (text.length > 240 ? text.slice(0, 240) + '…' : text)
  /** 过滤时把命中处附近的一段显示出来：命中处可能在内容后面，只显示开头会让人看不出为什么匹配上了。 */
  const snippet = (text: string) => {
    if (!q) return clip(text)
    const at = text.toLowerCase().indexOf(q)
    if (at < 0) return clip(text)
    // 命中处前面只留一小段（和桌面端 matchSnippet 的 before 一致）：留多了命中的词会被挤出这一行，看着像没命中
    // （2026-12-30 用户：搜索结果展示的不对）
    const start = Math.max(0, at - 16)
    const end = Math.min(text.length, at + 176)
    return (start > 0 ? '…' : '') + text.slice(start, end) + (end < text.length ? '…' : '')
  }

  /** 一次把这个主题名下存着的历史都接上（最多一万条，再早的继续用“加载更早”）。 */
  /** 把一批更早的消息接到旧的一头；正序时按实际高度差补滚动位置（行高不统一，不能按条数估）。 */
  const prepend = (got: MessageInfo[], el: HTMLDivElement | null) => {
    loadedMore.current += got.length
    // 跟着最新走的人不要补：补了会把人从底部拽走
    const follow = stick.current
    const h0 = el?.scrollHeight ?? 0
    const t0 = el?.scrollTop ?? 0
    setList((prev) => commitList(prev, mergeItems(got, prev.items)))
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
      // 翻到底了就没有更早的了；到一万条上限停下的，更早的还剩多少只能接着用“加载更早”翻才知道
      olderLeft.current = capped ? Math.max(1, olderLeft.current - acc.length) : 0
      if (capped) toast('一次最多加载一万条，更早的再用“加载更早”翻')
    } catch {
      toast('加载全部消息失败，它们可能已经被淘汰出历史', 'error')
    } finally {
      setLoadingMore(false)
    }
  }

  const canMore = !!node && items.length > 0 && !noMore && olderLeft.current > 0
  // 消息总数：内存里记着的累计数，或者已经列出来的行数（内存历史淘汰了、从日志文件里读出来的更早消息也算上）
  const totalCount = node ? Math.max(node.total, items.length) : 0

  /** 底部一条固定的操作栏（2026-12-29 用户：底栏内容水平居中）：
   *  消息总数（有过滤或方向筛选时再跟一个命中条数）、“新消息”按钮、翻页按钮或者“已经到最早的消息了”在一行里居中排。
   *  放在滚动区外面，不随列表滚走，也不压在最后一条消息上。 */
  const footBar =
    node ? (
      <div className="msg-foot">
        <span className="msg-foot-count" title={items.length > node.total ? `这个主题名下的消息总数（含下级，已加上从日志文件里读出的更早消息）：${fmtNum(totalCount)} 条` : `这个主题名下的消息总数（含下级，累计收到）：${fmtNum(node.total)} 条`}>
          共 {fmtNum(totalCount)} 条
        </span>
        {/* 已经加载出来的条数：翻历史（内存 + 日志文件里的）时能看到一共多少、手上已经有多少（2026-12-29 用户） */}
        <span className="msg-foot-count msg-foot-loaded" title="已经从内存和日志文件里加载出来的消息条数">
          已加载 {fmtNum(items.length)} 条
        </span>
        {/* “N 条新消息 / 回到最新”放在底部栏里（2026-12-29 用户：消息列表底部布局优化一下）：
            原来是上面单独占一整行、高高的一条，底部只留一条紧凑的操作栏；它仍在滚动区外面，不会压住最后一条消息 */}
        {!paused && (!atEdge || unseen > 0) && (
          <span className="msg-jump-row">
            <button type="button" className="msg-jump" onClick={jumpToLatest}>
              <Icon name={desc ? 'arrowUp' : 'arrowDown'} size={12} />
              {unseen > 0 ? `${fmtNum(unseen)} 条新消息` : desc ? '回到最新' : '回到底部'}
            </button>
          </span>
        )}
        {filtering && (
          <span className="msg-foot-count msg-foot-hit" title="按当前过滤关键字和方向筛选后命中的条数">
            命中 {fmtNum(matched.length)} 条
          </span>
        )}
        {canMore ? (
          <span className="msg-foot-more">
            <button type="button" className="msg-foot-btn" disabled={loadingMore} title="再往前加载更早的消息；内存历史翻完后会接着从日志文件里读" onClick={() => void loadOlder()}>
              <Icon name={desc ? 'arrowUp' : 'arrowDown'} size={12} />
              {loadingMore ? '加载中…' : '加载更多'}
            </button>
            <button type="button" className="msg-foot-btn" disabled={loadingMore} title="把这个主题名下存着的历史一次都接上（最多一万条）" onClick={() => void loadAll()}>
              <Icon name="expandAll" size={12} />
              加载全部
            </button>
          </span>
        ) : (
          items.length > 0 && noMore && <span className="msg-foot-note">已经是这个主题最早的消息了</span>
        )}
      </div>
    ) : null

  return (
    <div className={'msg-panel' + (canMore ? ' has-more' : '')} style={boxVars}>
      <div className="msg-tools">
        {/* 第一行放按钮：显示方式、暂停、方向、速率，收起的叉固定在右上角（2026-12-15 用户：输入框放下面，其他按钮放上边）。
            按钮都不带边框、只留图标、挨着排 */}
        <div className="msg-tools-row">
        {/* 顺序、字段、内容、字号、内容行数，都放在这一个弹出面板里，改了就记下来。
            字段就是“显示哪些”的开关，和以前的“主题”“消息间隔”两个开关是一回事（那是它们的旧写法，已经并进来了） */}
        <Popover
          key={eyeKey}
          inset
          icon="eye"
          title="显示方式：顺序和内容里的字段"
          active={!desc || fieldFiltered}
          width={340}
        >
          <Switch checked={desc} onChange={(on) => void saveSettings({ msgDesc: on })} label="时间倒序" hint="最新的排在最上面；关掉就是最新的在最下面" />
          {/* 消息内容、内容行数、斑马纹也放在这里（2026-12-16 用户：这几个给快捷开关也放出来）：
              和设置 → 消息列表 里的同名项是同一份设置，改哪边都立刻生效 */}
          <Switch checked={showContent} onChange={(on) => void saveSettings({ msgContent: on })} label="消息内容" hint="每一行显示内容的前一段；关掉之后每行只有时间、标签和翻译" />
          <div className="settings-row">
            <span className="muted small">内容行数</span>
            <Select className="input input-sm msg-lines-select" value={msgLines} onChange={(v) => void saveSettings({ msgLines: Number(v) })} title="每一行下面最多显示几行内容；选“全部”时把预览里的内容都列出来">
              {[1, 2, 3, 4, 0].map((n) => (
                <option key={n} value={n}>
                  {n === 0 ? '全部' : n + ' 行'}
                </option>
              ))}
            </Select>
          </div>
          <Switch checked={showZebra} onChange={(on) => void saveSettings({ msgZebra: on })} label="行间线" hint="每一条消息下面画一条细分隔线，看长列表时不容易串行" />
          <div className="popover-sep" />
          <div className="msg-fields-entry">
            <div className="msg-fields-head">
              <span className="msg-fields-title">内容里的字段</span>
              {fieldFiltered && (
                <span className="tag msg-fields-state">
                  {includeList.length > 0 && excludeList.length > 0
                    ? `只显示 ${includeList.length} · 排除 ${excludeList.length}`
                    : includeList.length > 0
                      ? `只显示 ${includeList.length}`
                      : `排除 ${excludeList.length}`}
                </span>
              )}
            </div>
            <div className="muted small msg-fields-desc">
              {ownRule
                ? `当前主题由规则“${ownRule.topic || '所有主题'}”管理：${ownRule.mode === 'off' ? '不过滤' : includeList.length > 0 && excludeList.length > 0 ? `只显示 ${includeList.length} 个字段、排除 ${excludeList.length} 个字段` : includeList.length > 0 ? `只显示 ${includeList.length} 个字段` : excludeList.length > 0 ? `排除 ${excludeList.length} 个字段` : '还没有选字段，暂不过滤'}`
                : `当前主题没有专门的规则，按默认：${includeList.length > 0 || excludeList.length > 0 ? includeList.length > 0 && excludeList.length > 0 ? `只显示 ${includeList.length} 个字段、排除 ${excludeList.length} 个字段` : includeList.length > 0 ? `只显示 ${includeList.length} 个字段` : `排除 ${excludeList.length} 个字段` : '不过滤'}`}
            </div>
            <div className="msg-fields-actions">
              <button
                type="button"
                className="btn btn-primary msg-fields-btn"
                onClick={() => {
                  setFieldsOpen(true)
                  setEyeKey((k) => k + 1)
                }}
              >
                <Icon name="filter" size={13} />
                管理字段规则…
              </button>
              <button
                type="button"
                className="btn msg-fields-btn"
                title="打开 设置 → 消息列表，修改默认显示哪些字段、内容行数和内容字段默认值"
                onClick={() => {
                  useStore.getState().openSettings('messages')
                  setEyeKey((k) => k + 1)
                }}
              >
                更多显示设置
              </button>
            </div>
          </div>
        </Popover>
        {fieldsOpen && <FieldsDialog connId={connId} topic={topicFull} onClose={() => setFieldsOpen(false)} />}
          <IconButton icon={paused ? 'play' : 'pause'} active={paused} title={paused ? '继续接收新消息' : '暂停刷新，方便往上翻看'} onClick={() => setPaused((p) => !p)} />
          {/* 定位到主题树（2026-12-30 用户：定位到主题树的功能不见了）：把当前主题在左边主题树里展开并滚到眼前 */}
          <IconButton icon="target" title={node ? `在主题树里定位：${node.full}` : '先在主题树里选一个主题'} disabled={!node} onClick={() => node && onLocate(node)} />
          <Menu chip icon={DIRS.find((d) => d.id === dir)?.icon ?? 'arrowsBoth'} title="显示哪些消息：全部、只显示收到的、只显示本机发出的">
            {DIRS.map((d) => (
              <button key={d.id} type="button" className={dir === d.id ? 'is-checked' : ''} onClick={() => setDir(d.id)}>
                {d.label}
              </button>
            ))}
          </Menu>
          {/* 速率：这个主题最近每秒几条，不到 0.5 条不显示。消息总数放到最下面那一条操作栏里（2026-12-28 用户） */}
          {rates && node && node.rate >= 0.5 && <span className="rate" title="这个主题最近的速率">{fmtRate(node.rate)}</span>}
        </div>
        {/* 第二行只放过滤框，占满整行（2026-12-15 用户：输入框放下面） */}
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
        </div>
        {/* 收起：固定在工具行的右上角，不占排版的位（2026-12-11 用户：红色、固定、不换行） */}
        <IconButton className="is-close msg-close" icon="close" title="收起消息抽屉" onClick={onClose} />
      </div>

      <div
        className={'msg-body' + (showZebra ? ' has-row-lines' : '')}
        ref={parentRef}
        tabIndex={0}
        onKeyDown={onKey}
        onScroll={(e) => {
          const el = e.currentTarget
          // 刚刚是我们自己滚到最新那一头的：这一两百毫秒里的滚动事件不算用户操作，
          // 不然新消息一到，位置还没摆稳就被判成“离开了最新”，跳转按钮冒出来又收回去（2026-12-15 用户：整体闪烁）
          if (performance.now() - autoScrollAt.current < 200) return
          const edge = atLatest(el)
          if (!edge && stick.current) parkSeq.current = lastSeq.current
          stick.current = edge
          // 手动滚回最新那一头：把停放期间攒的空档补取一次（追加，不丢翻出来的历史）
          if (edge && gap.current) catchUp()
          setAtEdge((v) => (v === edge ? v : edge))
          if (edge) setUnseen(0)
        }}
      >
        {!node && <div className="empty small">先在主题树里点一个主题，这里会显示它的消息。</div>}
        {node && shown.length === 0 && <div className="empty small">{items.length === 0 ? '这个主题还没有消息' : '没有符合过滤条件的消息'}</div>}
        <div style={{ height: virtualizer.getTotalSize(), position: 'relative' }}>
          {virtualItems.map((row) => {
            const m = shown[row.index]
            // 这条消息的完整内容（“全部”行数、按字段筛时才取，见 needTexts）
            const full = fullTexts.get(m.seq)
            // 命中处那一段：完整内容里命中时用桌面端给的那一段（命中处在前 240 个字符之后，缩略内容里看不到）；
            // 否则从要显示的文字里截。按字段筛的时候用完整的文字（还没取回来的那几行先空着，不闪一下没筛过的缩略内容）
            const hitPart =
              fieldHits.get(m.seq) ||
              (fieldFiltered && full === undefined ? '' : snippet(filteredText(m.seq, fieldFiltered ? full || m.preview || '(空)' : m.preview || '(空)')))
            // 这一行放的内容：“全部”行数时是整段，其余是命中处那一段。
            // 按关键字过滤时“显示内容”关着也放（只占一行，行高按 bodyLines 算）：不然一行只剩主题和时间，
            // 看不出命中的是哪段内容（2026-12-15 用户：搜索过滤结果样式需要优化）
            let body = allContent ? filteredText(m.seq, full || m.preview || '(空)') : showContent || q !== '' ? hitPart : ''
            const trans = m.trans ?? ''
            // 内容里找不到、翻译里才有（搜的是中文名或含义，例如“推流”）：命中处得从翻译里标出来，不然看不出为什么命中。
            // “显示的字段”里藏了翻译时也放：藏的是平时跟在内容后面的那一段，不是命中的原因
            const transHit = q !== '' && trans.toLowerCase().includes(q) && !body.toLowerCase().includes(q)
            // 限行数时内容和翻译挤在同一行里，翻译跟在后面会被截掉：这一行直接放翻译里命中处那一段
            const bodyIsTrans = transHit && !allContent
            if (bodyIsTrans) body = snippet(trans)
            // 主题这一格：和选中的主题比一比。一样（选的是末级主题）只写最后一段；
            // 不一样（选的是父主题）把公共的前缀折成 ~/，只写多出来的那一段，例如选中 thing/product、消息
            // thing/product/1581/osd 时写 ~/1581/osd
            const topicText = topicDiffText(m.topic, node?.full ?? '')
            // 主题那格显不显示：“显示的字段”里取消了主题就不标（标题里仍有完整主题）。
            // 不显示内容（也不是在过滤）时一定要标，不然一行只剩时间
            const needTopic = !noTopic || !(showContent || q !== '')
            return (
              <MessageRow
                key={`${node?.id ?? 0}:${m.seq}`}
                day={new Date().toDateString()}
                seq={m.seq}
                index={row.index}
                no={(seqIndex.get(m.seq) ?? 0) + 1}
                start={row.start}
                headH={HEAD_H}
                odd={showZebra && (zebraIndex ? zebraIndex.index.get(m.seq) === 1 : ((seqIndex.get(m.seq) ?? 0) + list.base) % 2 === 1)}
                selected={m.seq === selectedSeq}
                topicText={topicText}
                topicTitle={m.topic}
                needTopic={needTopic}
                qos={m.qos}
                retain={m.retain}
                out={m.out}
                noTags={noTags}
                noTime={noTime}
                gapMs={showGap && gaps.has(m.seq) ? gaps.get(m.seq)! : null}
                recvAt={m.recvAt}
                showContent={showContent || q !== ''}
                allContent={allContent}
                msgLines={showContent ? msgLines : 1}
                body={body}
                bodyIsTrans={bodyIsTrans}
                trans={trans}
                noTrans={noTrans && !transHit}
                q={q}
                measure={dynamicRows ? measureRow : undefined}
                handlers={rowHandlers}
              />
            )
          })}
        </div>
      </div>

      {footBar}

      {menu && <ContextMenu x={menu.x} y={menu.y} items={msgMenu(menu.msg)} onClose={() => setMenu(null)} />}
    </div>
  )
})
