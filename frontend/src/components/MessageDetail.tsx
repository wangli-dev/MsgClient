// 详情：显示一个主题名下最新的一条消息，来了新的就跟着换；用户在消息列表里点了某一条时，就停在那一道上。没有选中主题时这里不放消息。
// 内容可以按格式化、文本、十六进制、Base64 查看，能和同主题的上一条对比，也能左右分栏着看原始内容和按翻译规范翻出来的中文。
// 格式化视图是一棵可以折起来的内容树：默认展开前几层，能全部展开、全部收起，也能单独折起某一个键；可以显示行号、隔行铺底色，
// 可以查找（上一个、下一个），还能按自己配的规则把某些文字着色高亮。
// 最上面一行是右边这一列的页签（详情、统计）、这条消息的主题和几项数据、这一列的导出和收起；第二行是查看方式和各种操作
// （2026-12-10 用户：上边三行功能区合成两行，客户端、录制、日志是连接级的，不放在这里的页签里）。
import { createContext, memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type MouseEvent as ReactMouseEvent, type ReactNode, type UIEvent } from 'react'
import { b64ToBytes, bytesToB64, clamp, svc } from '../api'
import { decodeText, diffLines, fmtDateTime, fmtTimestampValue, hexDump, prettyJson, tryJson, type DiffLine } from '../format'
import { useStore } from '../store'
import { useTree } from '../tree'
import { HIGHLIGHT_COLORS, type Highlight, type MessageDetail as MessageDetailModel, type MessageInfo, type NodeInfo, type TopicSpec, type TransField } from '../types'
import { TopicPath } from './bits'
import { Icon } from './Icon'
import { HighlightRules } from './HighlightRules'
import { LEVEL_COLORS, levelVar } from '../palette'
import { DETAIL_FIND } from '../search'
import { Button, Select, ContextMenu, IconButton, Modal, Popover, SegTabs, Switch, useDismiss, type MenuItem } from './ui'

type View = 'pretty' | 'text' | 'hex' | 'b64' | 'diff' | 'trans'


type Encoding = 'utf-8' | 'gb18030'

/** 默认展开的层数能调的范围。 */
const DEPTH_MIN = 0
const DEPTH_MAX = 12
/** 一个对象或数组超过这么多项时先收成一行，点一下才全部列出，免得一个几千项的数组把界面拖住。 */
const MAX_ITEMS = 300
/** 格式化视图里一次最多画这么多行。再多的内容只列出前面这些，把展开层数调小一点就都列出来了。 */
const MAX_ROWS = 6000
/** 着色高亮最多配多少条，和桌面端、HighlightRules 里的上限一致。 */
const MAX_HIGHLIGHTS = 50

/** 翻译页签里左栏占的宽度比例记在本机的这个名字下面（拖中间的分隔条会改它）。 */
const SPLIT_KEY = 'msgclient.detailSplit'
const SPLIT_MIN = 0.2
const SPLIT_MAX = 0.8

/** 取出上次两栏的宽度比例，没记过或者记得不合理时对半分。 */
function loadSplit(): number {
  try {
    const v = Number(localStorage.getItem(SPLIT_KEY))
    return v >= SPLIT_MIN && v <= SPLIT_MAX ? v : 0.5
  } catch {
    return 0.5
  }
}

interface Props {
  connId: string
  /** 跟着的主题，为空表示没有选。 */
  node: NodeInfo | null
  /** 这个主题名下最新的一条，由外面定时取回来；名下还没有消息时为空。 */
  latest: MessageDetailModel | null
  /** 用户在消息列表里点了某一条时是它的流水号，详情停在那一道上；0 表示跟着最新的走。 */
  pinnedSeq: number
  /** 是不是暂停了刷新：暂停时来了新消息也不换。 */
  paused: boolean
  /** 用户点了“暂停刷新 / 继续刷新”。 */
  onTogglePause: () => void
  onUnpin: () => void
  /** 用户要把这条消息的主题和内容填进发布抽屉。 */
  onReuse: (topic: string, text: string, format: string) => void
  /** 用户要统计某个字段，path 是字段在载荷里的路径。 */
  onStatField: (path: string) => void
  /** 用户要管翻译规范：带着这条消息的主题（右键一个字段选“翻译这个字段”时还带着字段的路径）。 */
  onSpecs: (topic: string, field?: string) => void
  /** 切到上一条或下一条消息；dir 为 -1 是上一条，1 是下一条。 */
  onPickSeq: (seq: number) => void
  /** 最上面一行左边的页签（详情、统计），由外面给：页签是右边这一列的，不是详情自己的。 */
  head?: ReactNode
  /** 最上面一行右边的操作（导出、收起这一列），由外面给。 */
  tail?: ReactNode
}

/** 查找到的一处：在第几行、哪个标记、在哪一栏（翻译页签有原始、翻译两栏，别的视图只有原始栏）。 */
interface Match {
  row: number
  mark: Mark
  pane: 'raw' | 'trans'
}

/** MessageDetail 显示一条消息的详情。 */
export function MessageDetail({ connId, node, latest, pinnedSeq, paused, onTogglePause, onUnpin, onReuse, onStatField, onSpecs, onPickSeq, head, tail }: Props) {
  const [view, setView] = useState<View>('text')
  const [encoding, setEncoding] = useState<Encoding>('utf-8')
  const [pinned, setPinned] = useState<{ info: MessageInfo; bytes: Uint8Array } | null>(null)
  const [pinnedMissing, setPinnedMissing] = useState(false)
  const [prevBytes, setPrevBytes] = useState<Uint8Array | null>(null)
  const [menu, setMenu] = useState<{ x: number; y: number; path: string; value: string; hlText: string } | null>(null)
  // 内容树的展开状态：auto 按层数设置来，all 全部展开，none 全部收起；force 是用户单独折起或者展开过的键
  const [mode, setMode] = useState<'auto' | 'all' | 'none'>('auto')
  const [force, setForce] = useState<Map<string, boolean>>(() => new Map())
  const [showAll, setShowAll] = useState<Set<string>>(() => new Set())
  const [find, setFind] = useState('')
  const [findIdx, setFindIdx] = useState(0)
  // 查找框是不是展开着。平时只留一个放大镜，点了才铺开来，工具栏才挤得进一行
  const [finding, setFinding] = useState(false)
  const [hlOn, setHlOn] = useState(true)
  const depth = useStore((s) => s.settings?.detailDepth ?? 3)
  // 行号默认是显示的，设置里记的是“不显示”
  const hideLines = useStore((s) => s.settings?.detailLinesOff ?? false)
  const lineNo = !hideLines
  const zebra = useStore((s) => s.settings?.detailZebra ?? false)
  // 内容里的时间戳要不要换成年月日时分秒（开关在工具栏上，随设置保存）。只在格式化和翻译两个视图里生效
  const tsOn = useStore((s) => s.settings?.detailTs ?? false)
  // 实时翻译（2026-12-11 用户：翻译拆成实时翻译和对比翻译；2026-12-12 用户：改成开关、默认关闭）：开着时格式化视图里每一行的内容后面直接跟着中文名和含义
  const transOn = useStore((s) => s.settings?.detailTransOn ?? false)
  // 实时翻译的样式：line 行尾注释（默认）、tag 只在有翻译的行后面跟一个小标签（2026-12-15 用户：翻译可选、样式优化）
  const transStyle = useStore((s) => s.settings?.transStyle ?? 'line')
  const fmtTs = tsOn && (view === 'pretty' || view === 'trans')
  // 选择器里不写 `?? []`（空时每次返回新数组，组件会不停重渲染），用同一个固定的空数组
  const highlights = useStore((s) => s.settings?.highlights ?? NO_HIGHLIGHTS)
  const saveSettings = useStore((s) => s.saveSettings)
  const findRef = useRef<HTMLInputElement>(null)
  const bodyRef = useRef<HTMLDivElement>(null)
  // 翻译页签里两栏中间的分隔条和两栏的宽度比例
  const splitRef = useRef<HTMLDivElement>(null)
  const [split, setSplit] = useState(loadSplit)
  // 上一次是按哪条消息挑的查看方式
  const lastPick = useRef('')

  // 点了某一条消息就取它的内容
  useEffect(() => {
    let cancelled = false
    setPinnedMissing(false)
    if (!pinnedSeq) {
      setPinned(null)
      return
    }
    svc.MessagePayload(connId, pinnedSeq)
      .then((d) => {
        if (!cancelled) setPinned({ info: d.info, bytes: b64ToBytes(d.payload ?? '') })
      })
      .catch(() => {
        if (!cancelled) setPinnedMissing(true)
      })
    return () => {
      cancelled = true
    }
  }, [connId, pinnedSeq])

  const latestBytes = useMemo(() => (latest ? b64ToBytes(latest.payload ?? '') : null), [latest])
  // 停在某条上就显示它，否则跟着最新的走
  const info: MessageInfo | null = pinnedSeq ? (pinned?.info ?? null) : (latest?.info ?? null)
  const bytes = pinnedSeq ? (pinned?.bytes ?? null) : latestBytes
  const topic = info?.topic ?? ''

  // 只有换了主题才按内容挑一个合适的查看方式。上一条/下一条、停在这一条/回到最新、暂停/继续
  // 都不换查看方式，也不清折起的状态——用户刚挑好的方式不能被这些按钮改回去（2026-12-12 用户）。
  const pickKey = topic
  useEffect(() => {
    if (!info || pickKey === lastPick.current) return
    lastPick.current = pickKey
    setView(info.format === 'json' ? 'pretty' : info.format === 'binary' ? 'hex' : 'text')
    // 换了一条消息，上一个内容树上折起过的地方不再作数
    setForce(new Map())
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pickKey, info])

  // 对比视图才去取同主题的上一条
  useEffect(() => {
    let cancelled = false
    setPrevBytes(null)
    if (view !== 'diff' || !info || pinnedSeq) return
    svc.PrevSeq(connId, info.seq)
      .then((seq) => (seq ? svc.MessagePayload(connId, seq) : null))
      .then((d) => {
        if (!cancelled && d) setPrevBytes(b64ToBytes(d.payload ?? ''))
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [connId, view, info, pinnedSeq])

  const text = useMemo(() => (bytes ? decodeText(bytes, encoding) : ''), [bytes, encoding])
  const json = useMemo(() => tryJson(text), [text])
  const pretty = useMemo(() => prettyJson(text), [text])

  const diff: DiffLine[] = useMemo(() => {
    if (view !== 'diff' || !prevBytes || !bytes) return []
    const prevText = decodeText(prevBytes, encoding)
    return diffLines(prettyJson(prevText) ?? prevText, pretty ?? text)
  }, [view, prevBytes, bytes, encoding, text, pretty])

  /** 现在生效的高亮规则。总开关关着，或者一条都没配时是空的。 */
  const rules: Highlight[] = hlOn ? highlights : NO_HIGHLIGHTS

  // 翻译用的规范按这条消息自己的主题取（选的是父主题时，这条消息可能来自某个子主题）：换了主题再取，不把整份规范发给界面。
  // 规范是全局的、按主题匹配，桌面端已经把这条连接用得上的几份合好
  // 字段对照表的弹框开着没有
  const [tableOpen, setTableOpen] = useState(false)
  const [spec, setSpec] = useState<TopicSpec | null>(null)
  // 规范库变过几次：导入、删除、停用之后加一，这里据此重新取
  const specStamp = useStore((s) => s.specStamp)
  // 上一回是按哪个主题、第几版规范库取的，没变就不重取（跟着最新走时消息换得很勤，主题多半不变）
  const specKey = useRef('')
  const curSpecKey = `${specStamp}|${topic}`
  useEffect(() => {
    if (specKey.current === curSpecKey) return
    if (!topic) {
      specKey.current = curSpecKey
      setSpec(null)
      return
    }
    let cancelled = false
    svc.TopicSpec(connId, topic)
      .then((got) => {
        if (cancelled) return
        specKey.current = curSpecKey
        setSpec(got ?? null)
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connId, curSpecKey])
  /** 这个主题有没有用得上的翻译规则。 */
  const hasTrans = !!spec && spec.rules > 0
  // 规范库是不是空的：是的话右栏提示“去导入”，不是的话提示“这个主题没有匹配的规则”
  const specListEmpty = useStore((s) => s.specList.length === 0)

  // 内容树的各行：每一行的文字、在哪里着色、有没有查找到的地方。格式化和翻译两个视图共用这一棵树（翻译视图左右两栏是同一批行）。
  // 对比视图也走这里：每一行对比出来的文字照样算高亮和查找，查找的上一个、下一个、滚动定位在几个视图里是同一套
  // 键名怎么排（2026-12-11 用户）：内容本来的顺序、按名称升序、降序。只对格式化和翻译两个视图的树生效，记在本机
  const [keySort, setKeySort] = useState<KeySort>(() => {
    const v = localStorage.getItem('msgclient.detailSort')
    return v === 'az' || v === 'za' ? v : 'default'
  })
  const pickKeySort = (v: string) => {
    const s = v === 'az' || v === 'za' ? v : 'default'
    setKeySort(s)
    try {
      localStorage.setItem('msgclient.detailSort', s)
    } catch {
      // 存不下就算了
    }
  }
  const tree = useMemo(
    () => (json === undefined ? null : buildTree(json as JsonValue, { mode, force, openDepth: depth, showAll }, find, rules, fmtTs, keySort)),
    [json, mode, force, depth, showAll, find, rules, fmtTs, keySort],
  )
  const model = useMemo<RowModel>(() => {
    if (view === 'pretty' || view === 'trans') return tree ?? { rows: [], matches: [], truncated: false }
    if (view === 'text') return buildPlain(text, find, rules)
    if (view === 'diff') return buildDiff(diff, find, rules)
    return { rows: [], matches: [], truncated: false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view, tree, text, diff, find, rules])

  // 翻译栏的各行：和原始栏同一批行，键名换成规范里的中文名、值换成含义，没翻译的照原样
  // 对比翻译（分栏的右栏）和实时翻译（格式化视图每行后面的注释）用的是同一份逐行翻译。
  // 翻译放到内容画出来以后再算、分小片推进：先显示原文（新消息来了立刻替换），再一行一行把翻译补上，
  // 不一次算完整个内容把界面卡住；算到一半换了消息、规范或查找词，旧结果马上作废，定时器和数组一并丢掉
  //（2026-12-29 用户：翻译等展示完再翻译、新消息直接替换、注意内存）。
  const transWanted = !!tree && (view === 'trans' || (view === 'pretty' && transOn))
  const transFields = spec?.fields ?? null
  const transRows = tree?.rows
  const [transOut, setTransOut] = useState<TransOut | null>(null)
  useEffect(() => {
    if (!transWanted || !transRows) {
      setTransOut(null)
      return
    }
    // 旧消息的翻译结果马上放开（新消息先显示原文，翻译算好了再补上），内存不替旧内容留着
    setTransOut((prev) => (prev ? null : prev))
    const out: TransOut = { src: transRows, fields: transFields, find, rows: [], matches: [], done: false }
    let i = 0
    let timer = 0
    let cancelled = false
    // 每片最多算这么多行，算完就刷一次界面再让出主线程：翻译一行一行补上来，
    // 不把整棵树攒到最后一次重画（大消息一次重画几千行会把界面卡住，新消息也得等它画完才能换上）
    const SLICE = 150
    const step = () => {
      if (cancelled) return
      const started = performance.now()
      const end = Math.min(i + SLICE, transRows.length)
      while (i < end && performance.now() - started < 6) {
        const one = transOneRow(transRows[i], i, transFields, find)
        out.rows.push(one.row)
        if (one.matches.length > 0) for (const m of one.matches) out.matches.push(m)
        i++
      }
      if (i >= transRows.length) {
        out.done = true
        setTransOut({ ...out })
        return
      }
      setTransOut({ ...out })
      // 这一片算满了 150 行但没超时就接着下一拍（每拍让一下，新消息、点击、滚动都能插进来）
      timer = window.setTimeout(step, 0)
    }
    timer = window.setTimeout(step, 0)
    return () => {
      cancelled = true
      if (timer !== 0) window.clearTimeout(timer)
    }
    // transRows、transFields 换了才算新的一份；transWanted 变了（视图、实时翻译开关）也重算
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [transWanted, transRows, transFields, find])
  // 只认当前这批行、这份规范、这个查找词算出来的结果：一换就当没有翻译，旧翻译不会贴到新消息上
  const trans = transWanted && transOut && transOut.src === transRows && transOut.fields === transFields && transOut.find === find ? transOut : null
  const inlineTrans = view === 'pretty' ? trans?.rows : undefined

  // 查找到的各处：原始栏和翻译栏合在一起，按行的先后排，同一行里原始栏的在前。别的视图只有原始栏
  const matches = useMemo<Match[]>(() => {
    const out: Match[] = model.matches.map((m) => ({ row: m.row, mark: m.mark, pane: 'raw' }))
    // 只有分栏的对比翻译才有“翻译栏”里的命中处；实时翻译的注释跟着原始栏的那一行走，不单独算
    if (trans && view === 'trans') {
      for (const m of trans.matches) out.push({ row: m.row, mark: m.mark, pane: 'trans' })
      out.sort((a, b) => a.row - b.row || (a.pane === b.pane ? a.mark.start - b.mark.start : a.pane === 'raw' ? -1 : 1))
    }
    return out
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [model.matches, trans])

  // 查找的文字变了，回到第一处；匹配的处数变了（例如来了新消息），把当前位置限制在范围内
  useEffect(() => {
    setFindIdx((i) => (matches.length === 0 ? 0 : Math.min(i, matches.length - 1)))
  }, [matches.length, find])

  // 当前这一处滚动到看得见的地方。用户自己滚动去看别处之后就不再跟着拽回来，换到下一处时再跟
  const cur = matches[Math.min(findIdx, matches.length - 1)]
  const followFind = useRef(true)
  useEffect(() => {
    if (!find || !cur || !followFind.current) return
    followFind.current = false
    bodyRef.current?.querySelector(`[data-pane="${cur.pane}"] [data-line="${model.rows[cur.row]?.n}"]`)?.scrollIntoView({ block: 'nearest' })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cur?.row, cur?.pane, view])

  // 翻译页签里两栏一起滚：按行对齐，不是按像素。原文和译文换行后每行高低不一样（译文长会折成两行），
  // 直接把另一栏的 scrollTop 设成一样的像素会越滚越错、两栏的行对不上。
  // 滚动哪一栏就找它最上面露出来的那一行、露出到这一行的哪儿，再把另一栏的同一行对到同样的位置。
  const syncRef = useRef<{ pane: HTMLElement; at: number } | null>(null)
  const syncSet = (pane: HTMLElement, at: number) => {
    const max = Math.max(0, pane.scrollHeight - pane.clientHeight)
    const v = Math.min(max, Math.max(0, at))
    if (Math.abs(pane.scrollTop - v) < 0.5) return
    pane.scrollTop = v
    // 这次滚动是自己设的，回来那个 scroll 事件不要再反向同步一遍
    syncRef.current = { pane, at: pane.scrollTop }
  }
  const syncScroll = (e: UIEvent<HTMLDivElement>) => {
    const from = e.currentTarget
    const other = from.parentElement?.querySelector<HTMLElement>(`.j-split-pane:not([data-pane="${from.dataset.pane}"])`)
    if (!other) return
    const lock = syncRef.current
    if (lock && lock.pane === from && Math.abs(from.scrollTop - lock.at) <= 1) {
      syncRef.current = null
      return
    }
    const tree = from.querySelector<HTMLElement>('.j-tree')
    const rows = tree?.children
    const otherTree = other.querySelector<HTMLElement>('.j-tree')
    if (!tree || !rows || rows.length === 0 || !otherTree || otherTree.children.length === 0) {
      // 还没画出行来（比如翻译还没开始）：按滚动比例对齐
      const max = from.scrollHeight - from.clientHeight
      const oMax = Math.max(0, other.scrollHeight - other.clientHeight)
      if (max > 0) syncSet(other, (from.scrollTop / max) * oMax)
      return
    }
    // 两栏顶上钉着一条小标题（sticky，top:-10px 正好抵掉分栏的 padding-top:10px，粘住后贴住分栏上沿），
    // 可视内容的顶边是它的下沿（分栏上沿 + 小标题高度）：
    // 用粘住以后的位置算，另一栏还没滚动时小标题还在原位、量出来的下沿会偏低十几像素，按它对齐就错半行
    const stuckTop = (pane: HTMLElement): number => {
      const pt = pane.getBoundingClientRect().top
      const l = pane.querySelector<HTMLElement>('.j-split-label')
      return l ? pt + l.offsetHeight : pt
    }
    const top = stuckTop(from)
    // 二分找第一条压住可视区顶边的行（再往前的都已经滚出去看不见了）
    let lo = 0
    let hi = rows.length - 1
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      if (rows[mid].getBoundingClientRect().bottom <= top) lo = mid + 1
      else hi = mid
    }
    const row = rows[lo] as HTMLElement
    const rr = row.getBoundingClientRect()
    const frac = rr.height > 0 ? Math.min(1, Math.max(0, (top - rr.top) / rr.height)) : 0
    // 两栏的行是同一批、行号一一对应：按行号直接找另一栏的那一行
    const n = Number(row.dataset.line)
    const otherRow = n > 0 ? (otherTree.children[n - 1] as HTMLElement | undefined) : undefined
    if (!otherRow) {
      const max = from.scrollHeight - from.clientHeight
      const oMax = Math.max(0, other.scrollHeight - other.clientHeight)
      if (max > 0) syncSet(other, (from.scrollTop / max) * oMax)
      return
    }
    const otherTop = stuckTop(other)
    const orr = otherRow.getBoundingClientRect()
    // 目标：另一栏的这一行露出同样的比例（行高不同也对得上同一行）
    syncSet(other, other.scrollTop + (orr.top - otherTop) + frac * orr.height)
  }

  /** 拖翻译页签中间的分隔条，改两栏的宽度比例。松手后记在本机，下次打开还是这个比例。 */
  const startSplit = (e: ReactMouseEvent) => {
    e.preventDefault()
    const el = splitRef.current
    if (!el) return
    const r = el.getBoundingClientRect()
    let ratio = split
    document.body.dataset.resizing = 'e'
    const move = (ev: MouseEvent) => {
      ratio = clamp((ev.clientX - r.left) / r.width, SPLIT_MIN, SPLIT_MAX)
      el.style.setProperty('--split', `${(ratio * 100).toFixed(2)}%`)
    }
    const up = () => {
      document.removeEventListener('mousemove', move)
      document.removeEventListener('mouseup', up)
      delete document.body.dataset.resizing
      setSplit(ratio)
      try {
        localStorage.setItem(SPLIT_KEY, String(ratio))
      } catch {
        // 本机存不下就算了，这次用着没问题
      }
    }
    document.addEventListener('mousemove', move)
    document.addEventListener('mouseup', up)
  }

  // 打开查找框：快捷键的判定在会话页（它一直挂着，详情切到别的页时也在），这里只响应事件
  useEffect(() => {
    const open = () => {
      // 查找框平时收着，先展开，等它画出来再把焦点放进去
      setFinding(true)
      window.setTimeout(() => findRef.current?.focus(), 60)
    }
    window.addEventListener(DETAIL_FIND, open)
    return () => window.removeEventListener(DETAIL_FIND, open)
  }, [connId])

  /** 在当前主题的消息里往前或往后走一条。 */
  const stepMessage = async (dir: number) => {
    if (!node || !info) return
    try {
      // 只取相邻的一条：停在那种“加载全部”翻出来的旧消息上时，最新 500 条里没有它，原来会点了没反应
      const page = dir < 0 ? await svc.MessagesBefore(connId, node.id, info.seq, 1) : await svc.MessagesAfter(connId, node.id, info.seq, 1)
      const next = (page.items ?? [])[0]
      if (next) onPickSeq(next.seq)
    } catch {
      // 消息已经被淘汰时不用提示
    }
  }

  /** 改默认展开的层数，立刻生效并且记下来。delta 是加几层。 */
  const changeDepth = async (delta: number) => {
    setForce(new Map())
    setMode('auto')
    await saveSettings({ detailDepth: Math.min(DEPTH_MAX, Math.max(DEPTH_MIN, depth + delta)) })
  }

  /** 折起或者展开一个键下面的内容。path 是这个键的路径。 */
  const toggleKey = (path: string, open: boolean) => {
    setForce((old) => {
      const next = new Map(old)
      next.set(path, !open)
      return next
    })
  }

  /** 把收成一行的内容展开一层。项数太多的先全部列出来。 */
  const expandInline = (r: DetailRow) => {
    if (r.big) {
      setShowAll((old) => new Set(old).add(r.path))
    }
    setForce((old) => new Map(old).set(r.path, true))
  }

  /** 右键“高亮显示”：把这段文字加进着色高亮规则，已经有同一条规则时再去掉（总开关关着时先打开）。 */
  const toggleHighlight = (text: string) => {
    const t = text.trim()
    if (t === '') return
    const list = highlights ?? NO_HIGHLIGHTS
    const at = list.findIndex((r) => r.text === t)
    if (at >= 0) {
      if (!hlOn) {
        setHlOn(true)
        return
      }
      void saveSettings({ highlights: list.filter((_, i) => i !== at) })
      return
    }
    if (list.length >= MAX_HIGHLIGHTS) return
    setHlOn(true)
    void saveSettings({ highlights: [...list, { text: t, ignoreCase: true, color: HIGHLIGHT_COLORS[list.length % HIGHLIGHT_COLORS.length] }] })
  }

  /** 右键菜单：复制路径、复制值、高亮显示（有可高亮的文字时才有），以及统计和翻译这个字段。 */
  const keyMenu = (path: string, value: string, hlText: string): MenuItem[] => {
    const t = hlText.trim()
    const short = t.length > 24 ? t.slice(0, 24) + '…' : t
    const has = t !== '' && (highlights ?? NO_HIGHLIGHTS).some((r) => r.text === t)
    const full = t !== '' && !has && (highlights ?? NO_HIGHLIGHTS).length >= MAX_HIGHLIGHTS
    return [
      { label: '复制路径', icon: 'copy', onClick: () => void svc.ClipboardSetText(path) },
      { label: '复制值', icon: 'copy', onClick: () => void svc.ClipboardSetText(value) },
      ...(t !== ''
        ? [
            {
              label: has && hlOn ? '取消高亮' : '高亮显示',
              icon: 'highlighter',
              checked: has && hlOn,
              disabled: full,
              title: full
                ? `高亮规则最多 ${MAX_HIGHLIGHTS} 条，先在“着色高亮”里删掉一些`
                : has
                  ? `取消「${short}」的着色高亮`
                  : `把「${short}」加入着色高亮，内容里出现它的地方都会着色`,
              onClick: () => toggleHighlight(t),
            },
          ]
        : []),
      {
        label: '统计这个字段',
        icon: 'chart',
        title: '到统计抽屉里看这个字段的出现次数、取值和变化',
        onClick: () => onStatField(statPath(path)),
      },
      {
        label: '翻译这个字段…',
        icon: 'translate',
        title: '在翻译规范里给这个字段配一张对照表，之后“翻译”页签的右栏就能看到它的含义',
        onClick: () => onSpecs(topic, statPath(path)),
      },
    ]
  }

  // 格式化视图里的各个值右键时，把菜单交给这里来弹。固定一个引用：它经 MenuCtx 传给每一行的键名和值，
  // 每次渲染换新的会让所有消费上下文的行跟着重渲染，memo 就白做了（setMenu 本身是稳定的）
  const openMenu = useCallback((e: ReactMouseEvent, path: string, value: JsonValue, hlText = '') => {
    e.preventDefault()
    e.stopPropagation()
    setMenu({ x: e.clientX, y: e.clientY, path, value: JSON.stringify(value), hlText })
  }, [])

  const searchable = view === 'pretty' || view === 'text' || view === 'diff' || view === 'trans'
  const canSearch = searchable && !!info && (view === 'text' || view === 'diff' || json !== undefined)
  // 内容树的展开、查找、高亮这些对格式化和翻译两个视图都管用
  const treeish = (view === 'pretty' || view === 'trans') && json !== undefined

  // 对比视图里当前查找的是第几行的哪一处：对比的每一行在 model.rows 里按顺序一一对应，
  // cur.row 是行号（从 0 起），这里换成对比行的下标。其它视图用不到
  const diffFind = useMemo(() => {
    if (view !== 'diff' || !cur) return { row: -1, mark: undefined as Mark | undefined }
    const row = model.rows[cur.row]
    return { row: row ? row.n - 1 : -1, mark: cur.mark }
  }, [view, cur, model.rows])

  // 字段对照表：这个主题的规范里配了、这条消息里也确实有的字段，一行一个，原文和含义并排看。
  // 翻译页签的右栏是整棵翻译后的内容树，这里再给一张表，字段多的时候一眼能看全
  const specRows = useMemo(() => {
    if (!spec?.fields || json === undefined) return []
    const out: { path: string; name: string; raw: string; text: string; unmapped: boolean }[] = []
    for (const [path, f] of Object.entries(spec.fields)) {
      if (!f) continue
      const texts = valuesAt(json as JsonValue, splitSpecPath(path))
      if (texts.length === 0) continue
      const t = translateValues(f, texts)
      out.push({ path, name: f.name?.trim() ?? '', raw: texts.join('、'), text: t.text, unmapped: t.unmapped })
    }
    return out.sort((a, b) => a.path.localeCompare(b.path))
  }, [spec, json])

  /** 查找框里按回车找下一处，Shift+回车找上一处。换了位置就把它滚到看得见的地方。 */
  const stepFind = (delta: number) => {
    const n = matches.length
    if (n === 0) return
    followFind.current = true
    setFindIdx((i) => (i + delta + n) % n)
  }

  /** 当前查找到的那一处在这一栏时的文字标记，和它所在的行（另一栏里只给这一行加标线）。 */
  const markIn = (pane: Match['pane']) => (cur && cur.pane === pane ? { row: cur.row, mark: cur.mark } : undefined)
  const curRow = cur?.row

  let body: ReactNode
  if (!info || !bytes) {
    body = (
      <div className="empty detail-empty">
        {pinnedSeq && pinnedMissing ? (
          '这条消息已经被淘汰出历史，取不到内容了。'
        ) : node ? (
          '这个主题名下还没有消息。'
        ) : (
          <>
            <Icon name="panelRight" size={28} />
            <div>还没有选中主题</div>
            <div className="small">在左边的主题抽屉里点一个主题，这里显示它最新的一条消息；也可以点上面的按钮挑一个。</div>
          </>
        )}
      </div>
    )
  } else if (view === 'trans' && tree) {
    // 翻译：左右分栏，左边原始内容、右边翻译后的，两栏是同一批行，行号一一对应。中间的分隔条可以拖着改两栏的宽度。
    // 右栏不给右键菜单（复制路径、统计这些是对原文的操作，左栏有）
    body = (
      <div className="j-split" ref={splitRef} style={{ '--split': `${(split * 100).toFixed(2)}%` } as CSSProperties}>
        <div className="j-split-pane" data-pane="raw" onScroll={syncScroll}>
          <div className="j-split-label">原始内容</div>
          <TreeRows model={model} view="pretty" lineNo={lineNo} zebra={zebra} cur={markIn('raw')} curRow={curRow} onToggle={toggleKey} onExpand={expandInline} onMenu={openMenu} />
        </div>
        <i className="j-split-bar" title="拖动调整两栏的宽度" onMouseDown={startSplit} />
        <div className="j-split-pane" data-pane="trans" onScroll={syncScroll}>
          <div className="j-split-label">
            翻译
            {hasTrans && (
              <span className="muted small j-split-specs" title={`用到 ${spec?.rules ?? 0} 条规则：${(spec?.specs ?? []).join('、')}`}>
                · {(spec?.specs ?? []).join('、')}
              </span>
            )}
          </div>
          {hasTrans ? (
            <MenuCtx.Provider value={NO_MENU}>
              <TreeRows model={model} view="pretty" lineNo={lineNo} zebra={zebra} trans={trans?.rows} cur={markIn('trans')} curRow={curRow} onToggle={toggleKey} onExpand={expandInline} onMenu={openMenu} />
            </MenuCtx.Provider>
          ) : (
            <div className="empty small j-split-empty">
              <div>{specListEmpty ? '还没有导入翻译规范。' : '这个主题没有匹配的翻译规则。'}</div>
              <div className="muted">把协议文档交给 AI 生成规范，导入后所有连接都生效。</div>
              <button type="button" className="btn" onClick={() => onSpecs(topic)}>
                <Icon name="translate" size={14} />
                <span className="btn-label">打开翻译规范</span>
              </button>
            </div>
          )}
        </div>
      </div>
    )
  } else if (view === 'pretty' && json === undefined) {
    body = <pre>{text || '(空)'}</pre>
  } else if (view === 'pretty' || view === 'text') {
    body = <TreeRows model={model} view={view} lineNo={lineNo} zebra={zebra} inlineTrans={inlineTrans} inlineTag={transStyle === 'tag'} cur={canSearch ? markIn('raw') : undefined} onToggle={toggleKey} onExpand={expandInline} onMenu={openMenu} />
  } else if (view === 'hex') {
    body = <pre>{hexDump(bytes) || '(空)'}</pre>
  } else if (view === 'b64') {
    body = <pre className="wrap">{bytesToB64(bytes) || '(空)'}</pre>
  } else if (diff.length > 0 || bytes.length === 0) {
    // 对比视图也要着色：高亮规则和查找对每一行照样生效（2026-12-10 用户：对比页面没有高亮）。
    // 查找命中的处数和格式化、文本视图共用 matches 里的位置——对比视图不建树，这里按行现算
    body = (
      <pre>
        {diff.map((l, i) => {
          // 标记用 buildDiff 算好的那一份，不要在这里重新算：当前查找到的那一处是按对象认的，重新算出来的对不上
          const marks = model.rows[i]?.textMarks ?? []
          const curMark = diffFind.row === i ? diffFind.mark : undefined
          return (
            <div key={i} className={`diff-line diff-${l.kind}`} data-line={i + 1}>
              {l.kind === 'add' ? '+ ' : l.kind === 'del' ? '- ' : '  '}
              <Marked text={l.text} marks={marks} current={ownMark(marks, curMark)} />
            </div>
          )
        })}
      </pre>
    )
  } else {
    body = <span className="muted">这是这个主题在历史里最早的一条，没有可以对比的消息。</span>
  }

  // 内容框的滚动位置：用户滚到哪儿就记在哪儿。同一条内容刷新（跟着最新走、内容没变）时不动它，
  // 内容变了才回到最上面（2026-12-12 用户：滚动位置不变，除非消息内容变了）
  const scrollPos = useRef(0)
  const onBodyScroll = (e: UIEvent<HTMLDivElement>) => {
    scrollPos.current = e.currentTarget.scrollTop
  }
  useLayoutEffect(() => {
    const el = bodyRef.current
    if (!el) return
    // 内容变了也保持用户看的位置（2026-12-12 用户：滚动位置内容变更也不会到顶部）；
    // 内容变短了浏览器自己会夹到能滚到的地方
    if (el.scrollTop !== scrollPos.current) el.scrollTop = scrollPos.current
  }, [text])

  return (
    <div className="detail-panel">
      {/* 第一行：这一列的页签（详情、统计）、跟不跟着最新走、这条消息的几项数据、这一列的导出和收起。
          显示的是哪个主题原来也在这里（选主题的按钮和复制），和消息列表的标题、主题树里的选中重复了，
          2026-12-14 用户：挪到会话工具栏上，只写一处。放不下时整体折行：页签在第一行，其余的掉到下一行 */}
      <div className="detail-topic">
        {head}
        {pinnedSeq ? (
          <button type="button" className="follow-pill is-pinned" title="现在停在点中的这一条上。点一下回到跟着最新消息走" onClick={onUnpin}>
            <Icon name="bookmark" size={12} />
            停在这一条
            <span className="follow-back">回到最新</span>
          </button>
        ) : node ? (
          <button
            type="button"
            className={'follow-pill is-pause' + (paused ? ' is-paused' : '')}
            title={
              paused
                ? '刷新已经暂停：来了新消息也不换。点一下继续刷新，接着跟着最新的一条走'
                : '现在跟着最新的一条走：来了新消息就换。点一下暂停刷新；在消息列表里点一条，可以停在它上面'
            }
            onClick={onTogglePause}
          >
            {paused ? <Icon name="play" size={11} /> : <Icon name="pause" size={11} />}
            {paused ? '继续刷新' : '暂停刷新'}
          </button>
        ) : null}
        {/* 主题够短就整条写出来，剩下的地方空着；只有放不下时才截短主题 */}
        <span className="spacer" />
        {info && (
          <span className="detail-meta">
            {info.out && <span className="tag tag-out">发出</span>}
            {info.retain && <span className="tag tag-retain">retain</span>}
            <span className="tag">QoS {info.qos}</span>
            <span className="muted nowrap ellipsis" title={fmtDateTime(info.recvAt)}>
              {fmtDateTime(info.recvAt)} · {info.size} 字节
            </span>
            {info.truncated && <span className="warn-text">载荷超过存储上限，只保留了前一段</span>}
          </span>
        )}
        {tail}
      </div>
      {/* 翻译出来的说明原来在这里铺一行胶囊（“舱门状态: 关闭”这些）。现在翻译是和格式化同级的查看方式，
          在“翻译”页签里左右分栏着看（2026-12-10 用户：不要展示在详细信息顶部） */}
      {info && (
        // 东西都排在一行里：查找框打开时铺满这一行，其余的控件先让开。is-pretty 表示带着展开层数那一组控件
        <div className={'detail-tools' + (treeish ? ' is-pretty' : '')}>
          {/* 查看方式：格式化、文本、十六进制、Base64、对比，翻译排在最后（和格式化同级，2026-12-10 用户） */}
          <SegTabs<View>
            value={view}
            onChange={setView}
            items={[
              { value: 'pretty', label: '格式化' },
              { value: 'text', label: '文本' },
              { value: 'hex', label: 'Hex' },
              { value: 'b64', label: 'Base64' },
              { value: 'diff', label: '对比', title: '和同主题的上一条消息对比' },
              {
                value: 'trans',
                label: '对比翻译',
                title: hasTrans
                  ? `左边是原始内容，右边按翻译规范翻成中文（字段名换成中文名、取值换成含义），一行对一行。用到：${(spec?.specs ?? []).join('、')}`
                  : '左边是原始内容，右边按翻译规范翻成中文。这个主题还没有匹配的翻译规则',
              },
            ]}
          />
          {/* 管“内容怎么显示”的一组：展开的层数、全部展开和收起、显示方式。不常用的几样收进“显示方式”里
              （字段排序、文本编码、着色高亮、翻译规范；2026-12-12 用户：很多按钮可以收到显示方式面板）。
              这一组在不在只看视图，不看内容——内容一变就重新算按钮的状态很费（2026-12-12 用户）。包成一组不折开 */}
          <span className="detail-view">
              {treeish && (
                <>
                  <span className="depth-step" title="展开的层数：前几层按层展开、格式化，更深的层收成一行能换行的文字">
                    <IconButton icon="minus" title="少展开一层" disabled={depth <= DEPTH_MIN} onClick={() => void changeDepth(-1)} />
                    {/* 面板够宽时写出这是干什么的，窄了只留减号、层数和加号 */}
                    <span className="depth-label">展开</span>
                    <span className="depth-num">{depth} 层</span>
                    <IconButton icon="plus" title="多展开一层" disabled={depth >= DEPTH_MAX} onClick={() => void changeDepth(1)} />
                  </span>
                  {/* 朝下的箭头是展开，朝上的是收起 */}
                  <IconButton icon="unfold" active={mode === 'all'} title="全部展开：每一层都展开" onClick={() => (setForce(new Map()), setMode('all'))} />
                  <IconButton
                    icon="fold"
                    active={mode === 'none'}
                    title="全部收起：只留最上面一层，下面都收成一行"
                    onClick={() => {
                      setForce(new Map())
                      setMode('none')
                    }}
                  />
                </>
              )}
              <Popover
                inset
                icon="eye"
                active={!lineNo || zebra || tsOn || transOn || keySort !== 'default' || encoding !== 'utf-8' || (hlOn && highlights.length > 0)}
                title="显示方式：行号、斑马纹、时间戳格式化、实时翻译、字段排序、文本编码、着色高亮"
                width={360}
              >
                <Switch checked={lineNo} onChange={(on) => void saveSettings({ detailLinesOff: !on })} label="行号" />
                <Switch checked={zebra} onChange={(on) => void saveSettings({ detailZebra: on })} label="斑马纹" hint="隔一行铺一层淡底色，看长内容时不容易串行" />
                <Switch checked={tsOn} onChange={(on) => void saveSettings({ detailTs: on })} label="时间戳格式化" hint="把内容里的时间戳换成年月日时分秒。秒、毫秒、微秒、纳秒的数字，常见写法的时间字符串都认；鼠标停上去能看到原值" />
                {/* 实时翻译做成下拉可选（2026-12-15 用户：翻译可选）：关闭 / 行尾注释 / 小标签；旁边选样式 */}
                <div className="settings-row">
                  <span className="settings-label" title="格式化视图里每一行后面跟着翻译规范里的中文名和含义。每条消息都要解析一遍内容并逐行生成翻译，消息量大时会多占一些 CPU 和内存，所以默认关闭；左右分栏对照的在“对比翻译”页签里">实时翻译</span>
                  <Select className="input input-sm" value={transOn ? (transStyle === 'tag' ? 'tag' : 'line') : 'off'} onChange={(v) => void saveSettings({ detailTransOn: v !== 'off', transStyle: v === 'tag' ? 'tag' : 'line' })}>
                    <option value="off">关闭</option>
                    <option value="line">行尾注释</option>
                    <option value="tag">小标签</option>
                  </Select>
                </div>
                <div className="settings-sub-title">字段与编码</div>
                <div className="settings-row">
                  <span className="settings-label">字段名排序</span>
                  <Select className="input input-sm detail-sort" title="按内容本来的顺序，或者按名称升序、降序。只换同一层里字段的先后" value={keySort} onChange={pickKeySort}>
                    <option value="default">不排序</option>
                    <option value="az">A→Z</option>
                    <option value="za">Z→A</option>
                  </Select>
                </div>
                <div className="settings-row">
                  <span className="settings-label">文本编码</span>
                  <Select className="input input-sm" title="按哪种编码把字节读成文字" value={encoding} onChange={(v) => setEncoding(v as Encoding)}>
                    <option value="utf-8">UTF-8</option>
                    <option value="gb18030">GB18030</option>
                  </Select>
                </div>
                <div className="settings-row">
                  <Button icon="gear" title="导入协议规范、管理规范库。规范是全局的，按主题匹配" onClick={() => onSpecs(topic)}>
                    翻译规范…
                  </Button>
                  <span className="muted small nowrap">查找：Ctrl+F</span>
                </div>
              </Popover>
              {/* 时间戳格式化收进了上面的“显示方式”里（2026-12-28 用户），工具栏上不再单独放一个按钮 */}
              {searchable && (
                <Popover inset strong icon="highlighter" active={hlOn && highlights.length > 0} title="着色高亮：把指定的文字换成别的颜色，方便在一大段内容里一眼找到" width={360}>
                  <Switch checked={hlOn} onChange={setHlOn} label="着色高亮" hint="只改文字的颜色，不铺底色。规则在下面，随设置保存" />
                  {hlOn && <HighlightRules value={highlights} onChange={(next) => void saveSettings({ highlights: next })} />}
                </Popover>
              )}
          </span>
          {/* 详情不够宽、一行放不下时从这里分成两行 */}
          <span className="tools-break" />
          {/* 字段对照表只在对比翻译里出现 */}
          {view === 'trans' && specRows.length > 0 && (
            <IconButton className="tool-strong" icon="list" active={tableOpen} title={`字段对照表：这个主题有 ${specRows.length} 个字段配了翻译`} onClick={() => setTableOpen(true)} />
          )}
          {/* 右边这几个是一组（上一条下一条、复制、发送）：详情窄了要折行时整组一起折 */}
          <span className="detail-actions">
            <IconButton icon="arrowLeftSm" title="上一条消息" onClick={() => void stepMessage(-1)} />
            <IconButton icon="arrowRightSm" title="下一条消息" onClick={() => void stepMessage(1)} />
            {/* 复制内容：直接放剪贴板 */}
            <IconButton icon="copy" title="复制这条消息的内容" onClick={() => void svc.ClipboardSetText(text)} />
            <IconButton icon="send" title="用作发送内容：把这条消息的主题和内容填进发布抽屉" onClick={() => onReuse(info.topic, text, info.format === 'json' ? 'json' : 'text')} />
          </span>
        </div>
      )}
      <div className={'detail-body' + (view === 'trans' && info && bytes && tree ? ' is-split' : '')} ref={bodyRef} onScroll={onBodyScroll}>
        {/* 查找框浮在内容框的右上角（2026-12-12 用户：不要放在工具栏挡别的按钮）。
            零高度的一行 sticky：不占内容的位置，往下滚也一直贴在内容框顶上 */}
        {canSearch && finding && (
          <div className="j-find-float">
              <div className="j-find">
              <Icon name="search" size={13} />
              <input
                ref={findRef}
                autoFocus
                className="input"
                placeholder="查找…（回车下一处，Shift+回车上一处，Esc 关闭）"
                spellCheck={false}
                value={find}
                onChange={(e) => {
                  setFind(e.target.value)
                  setFindIdx(0)
                  followFind.current = true
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') stepFind(e.shiftKey ? -1 : 1)
                  if (e.key === 'Escape') {
                    setFind('')
                    setFinding(false)
                  }
                }}
              />
              {find && (
                <>
                  <IconButton icon="arrowLeftSm" title="上一处（Shift+回车）" disabled={matches.length === 0} onClick={() => stepFind(-1)} />
                  <span className="j-find-count" title={matches.length === 0 ? '没有找到' : '第几处 / 一共几处'}>
                    {matches.length === 0 ? '0' : `${Math.min(findIdx, matches.length - 1) + 1}/${matches.length}`}
                  </span>
                  <IconButton icon="arrowRightSm" title="下一处（回车）" disabled={matches.length === 0} onClick={() => stepFind(1)} />
                </>
              )}
              <IconButton icon="close" title="关闭查找" onClick={() => (setFind(''), setFinding(false))} />
            </div>
          </div>
        )}
        {info && model.truncated && <div className="j-note">内容太大，只列出了前 {MAX_ROWS} 行。把“展开”的层数调小一点，或者全部收起后再单独展开要看的部分。</div>}
        <MenuCtx.Provider value={openMenu}>{body}</MenuCtx.Provider>
      </div>

      {menu && <ContextMenu x={menu.x} y={menu.y} items={keyMenu(menu.path, menu.value, menu.hlText)} onClose={() => setMenu(null)} />}

      {/* 字段对照表：这个主题的规范里配了、这条消息里也确实有的字段，一行一个，原文和含义并排看。
          放在弹框里，不受详情面板宽度的限制 */}
      {tableOpen && (
        <Modal title="字段对照表" sizeKey="spec-table" onClose={() => setTableOpen(false)} width={560}>
          <div className="dialog-page spec-table-page">
            <div className="muted small">
              {topic} · {specRows.length} 个字段
            </div>
            <div className="spec-table">
              <div className="spec-table-head">
                <span>字段</span>
                <span>原文</span>
                <span>含义</span>
              </div>
              {specRows.map((r) => (
                <div key={r.path} className="spec-table-row">
                  <span className="spec-table-name" title={r.path}>
                    {r.name || r.path}
                    {r.name && <span className="muted small spec-table-path">{r.path}</span>}
                  </span>
                  <span className="spec-table-raw mono" title={r.raw}>
                    {r.raw}
                  </span>
                  <span className={'spec-table-text' + (r.unmapped ? ' is-unmapped' : '')}>{r.text || '—'}</span>
                </div>
              ))}
            </div>
          </div>
        </Modal>
      )}
    </div>
  )
}

/** 把格式化视图里的路径换成字段统计和翻译用的写法：去掉开头的 $.，数组下标写成 []。 */
function statPath(jsonPath: string): string {
  if (jsonPath === '$') return '$'
  return jsonPath.replace(/^\$\.?/, '').replace(/\[\d+\]/g, '[]')
}

/** 没有高亮规则时用的空列表。固定一个引用，见下面的 highlights。 */
const NO_HIGHLIGHTS: Highlight[] = []

type JsonValue = null | boolean | number | string | JsonValue[] | { [k: string]: JsonValue }

/** 判断一个值是不是可以直接显示的基本值。 */
function isPrimitive(v: unknown): v is null | boolean | number | string {
  return v === null || typeof v !== 'object'
}

/** 一个值显示用的文字：字符串带引号写成一行，数字和布尔值照写，空值是 null。 */
function valueText(v: JsonValue): string {
  if (v === null) return 'null'
  if (typeof v === 'string') return JSON.stringify(v)
  return String(v)
}

/** 收成一行的对象、数组写成一行 JSON。fmtTs 开着时里面的时间戳也换成 年-月-日 时:分:秒，都写成带引号的（和字符串一样），
 *  这样一行里看得出哪些是换过来的；右键复制值、拿去统计用的仍然是原值。 */
function inlineText(v: JsonValue, fmtTs: boolean, sort: KeySort = 'default'): string {
  if (!fmtTs && sort === 'default') return JSON.stringify(v)
  const one = (x: JsonValue): string => {
    if (x !== null && typeof x === 'object') return inlineText(x, fmtTs, sort)
    if (!fmtTs) return JSON.stringify(x)
    const ts = fmtTimestampValue(x)
    return ts === null ? valueText(x) : JSON.stringify(ts)
  }
  if (v === null || typeof v !== 'object') return one(v)
  if (Array.isArray(v)) return '[' + v.map(one).join(',') + ']'
  return '{' + sortedKeys(v as { [k: string]: JsonValue }, sort).map((k) => JSON.stringify(k) + ':' + one((v as { [k: string]: JsonValue })[k])).join(',') + '}'
}

/** 字段名的排序（2026-12-11 用户：详细信息支持按字段名称排序）：default 是内容本来的顺序，az、za 是按键名升序、降序。 */
type KeySort = 'default' | 'az' | 'za'

/** 比较两个键名：不分大小写，数字按数值比（item2 排在 item10 前面）；读起来一样时按原文字节序，保证结果稳定。 */
function compareKeys(a: string, b: string): number {
  const c = a.localeCompare(b, 'en', { numeric: true, sensitivity: 'base' })
  return c !== 0 ? c : a < b ? -1 : a > b ? 1 : 0
}

/** 一个对象的键按排序方式排好。数组不排（下标有含义）。 */
function sortedKeys(v: { [k: string]: JsonValue }, sort: KeySort): string[] {
  const keys = Object.keys(v)
  if (sort === 'default') return keys
  return keys.sort((a, b) => (sort === 'za' ? -compareKeys(a, b) : compareKeys(a, b)))
}

/** Mark 是文字里要着色的一段：find 是查找到的，其余是高亮规则配的。 */
interface Mark {
  start: number
  end: number
  cls: string
  find: boolean
}

/** 把内容树里一行的路径换成翻译规范里的写法：数组的下标换成 []（items[0].state → items[].state）。 */
function specPath(path: string): string {
  if (!path.includes('[')) return path
  return path.replace(/\[\d+\]/g, '[]')
}

/** 把规范里的字段路径拆成一级一段：data.state → [data, state]，items[].id → [items, id]。 */
function splitSpecPath(path: string): string[] {
  return path
    .replace(/^\$\.?/, '')
    .replace(/\[\]/g, '')
    .split('.')
    .filter((s) => s !== '')
}

/** 一个基本值在对照表里比对用的文字，和桌面端 valueText 一致：字符串去掉首尾空白，数字按最简写法，对象数组写成一行 JSON。 */
function specValueText(v: JsonValue): string {
  if (v === null) return 'null'
  if (typeof v === 'string') return v.trim()
  if (typeof v === 'number') return String(Number(v))
  return JSON.stringify(v)
}

/** 沿着字段路径找出各个基本值，按出现的先后排列。路径上遇到数组时取全部元素（和桌面端的 walkField 一样）。 */
function valuesAt(v: JsonValue, segs: string[]): string[] {
  const out: string[] = []
  const walk = (x: JsonValue, i: number) => {
    if (i >= segs.length) {
      out.push(specValueText(x))
      return
    }
    if (Array.isArray(x)) {
      for (const it of x) walk(it, i)
      return
    }
    if (x !== null && typeof x === 'object') {
      const child = (x as { [k: string]: JsonValue })[segs[i]]
      if (child !== undefined) walk(child, i + 1)
    }
  }
  walk(v, 0)
  return out
}

/** 把几个原值按对照表翻成含义，用顿号连起来。有一个对不上就记下来，界面上标成琥珀色。 */
function translateValues(f: TransField, texts: string[]): { text: string; unmapped: boolean } {
  const values = f.values
  const unit = f.unit?.trim() ?? ''
  if (texts.length === 0) return { text: '', unmapped: false }
  // 只有单位没有对照表：原值后面带单位，和对比翻译、实时翻译一致
  if (!values) return { text: unit ? texts.map((t) => t + ' ' + unit).join('、') : '', unmapped: false }
  let unmapped = false
  const out = texts.map((t) => {
    const hit = values[t]
    if (hit !== undefined && hit !== '') return hit
    // 规范里原值写的是数字、消息里是文本（或者反过来）时也能对上：01、1.0 和 1 当成同一个值
    if (!Number.isNaN(Number(t))) {
      const n = String(Number(t))
      for (const k of Object.keys(values)) {
        if (k.trim() !== '' && !Number.isNaN(Number(k)) && String(Number(k)) === n && values[k]) return values[k] as string
      }
    }
    if (unit) return t + ' ' + unit
    unmapped = true
    return '?' + t
  })
  return { text: out.join('、'), unmapped }
}

/** 一行在翻译规范里的翻译：字段名的中文名和值的含义，没有的就是空串。 */
interface RowTrans {
  name: string
  value: string
  /** 这个值在规范的对照表里没找到（显示成 ?原值），提醒用户规范还缺这一项。 */
  unmapped: boolean
  /** 规范里这个字段的备注，鼠标停上去看。 */
  desc: string
}

/** 按翻译规范算出一个字段名的翻译。路径用规范里的写法（见 specPath）。 */
function transName(fields: Record<string, TransField | undefined> | null | undefined, specKey: string): string {
  return fields?.[specKey]?.name?.trim() ?? ''
}

/** 按翻译规范算出一个值（JSON 基本值）的翻译。原值的写法和后端 valueText 一致：字符串去掉首尾空白，数字用最简写法。 */
function transValue(fields: Record<string, TransField | undefined> | null | undefined, specKey: string, v: JsonValue): RowTrans {
  const f = fields?.[specKey]
  const values = f?.values
  const name = f?.name?.trim() ?? ''
  // 数值的单位（2026-12-12 用户：规范要能带备注、单位）：对照表里没有的取值，原值后面带上单位，不算“没翻译”
  const unit = f?.unit?.trim() ?? ''
  const desc = f?.desc?.trim() ?? ''
  const raw = v === null ? 'null' : typeof v === 'object' ? JSON.stringify(v) : typeof v === 'string' ? v.trim() : String(v)
  if (raw === '') return { name, value: '', unmapped: false, desc }
  if (!values) return { name, value: unit ? raw + ' ' + unit : '', unmapped: false, desc }
  let hit = values[raw]
  if ((hit === undefined || hit === '') && !Number.isNaN(Number(raw))) {
    // 规范里原值写的是数字、消息里是文本（或者反过来）时也能对上：01、1.0 和 1 当成同一个值
    const n = String(Number(raw))
    for (const k of Object.keys(values)) {
      if (k.trim() !== '' && !Number.isNaN(Number(k)) && String(Number(k)) === n) {
        hit = values[k]
        break
      }
    }
  }
  if (hit === undefined) return { name, value: unit ? raw + ' ' + unit : '?' + raw, unmapped: !unit, desc }
  return { name, value: hit, unmapped: false, desc }
}

/** DetailRow 是内容里的一行（格式化视图的、文本视图的都算）。 */
interface DetailRow {
  /** 行号，从 1 起，也是这一行的标识。 */
  n: number
  path: string
  /** 缩进几层：最外面一层键是 1，整个内容自己的括号是 0。 */
  depth: number
  /** 这一行自己的括号用第几种层级色：同一层里的兄弟容器按先后轮换（2026-12-12 用户：同等级的括号也用不同颜色）。文本、对比视图的行没有。 */
  tone?: number
  /** 从外到内每条层级线的颜色序号，个数等于 depth-1。 */
  tones?: number[]
  /** 键名的文字（已经带引号）；数组的元素、收尾的括号和文本视图的行没有。 */
  label: string
  /** head 是展开着的容器那一行（键名加开括号），close 是它收尾的括号那一行。 */
  kind: 'leaf' | 'inline' | 'empty' | 'head' | 'close' | 'plain'
  /** 值的文字：基本值、收成一行的内容、空的容器、收尾的括号、文本视图里的一行。 */
  text: string
  /** 这一行是一个被换成了 年-月-日 时:分:秒 的时间戳（“时间戳格式化”开着时才有）。 */
  time?: boolean
  /** 收成一行的内容和展开着的容器有几项。 */
  count?: number
  /** 项数太多先不列出的那种。 */
  big?: boolean
  /** 这个键下面的容器此刻是不是展开着（只对 head 行有意义）。 */
  open?: boolean
  value?: JsonValue
  labelMarks: Mark[]
  textMarks: Mark[]
}

interface RowModel {
  rows: DetailRow[]
  /** 查找到的每一处：在第几行、是哪个标记。 */
  matches: { row: number; mark: Mark }[]
  truncated: boolean
}

/** collectMarks 找出一段文字里要着色的所有地方：查找的文字，和高亮规则里的文字。互相压着的只留优先级高的（查找优先，其次是排在前面的规则）。 */
function collectMarks(text: string, find: string, rules: Highlight[]): Mark[] {
  const marks: Mark[] = []
  const add = (needle: string, cls: string, ignoreCase: boolean, isFind: boolean) => {
    if (!needle) return
    const hay = ignoreCase ? text.toLowerCase() : text
    const n = ignoreCase ? needle.toLowerCase() : needle
    if (n.length > hay.length) return
    for (let i = hay.indexOf(n); i >= 0; i = hay.indexOf(n, i + n.length)) marks.push({ start: i, end: i + n.length, cls, find: isFind })
  }
  add(find, 'is-find', true, true)
  for (const r of rules) add(r.text, 'hl-' + r.color, r.ignoreCase, false)
  if (marks.length < 2) return marks
  marks.sort((a, b) => a.start - b.start || b.end - a.end || Number(b.find) - Number(a.find))
  const out: Mark[] = []
  let last = -1
  for (const m of marks) {
    if (m.start >= last) {
      out.push(m)
      last = m.end
    }
  }
  return out
}

/** 内容树的展开状态。 */
interface TreeState {
  mode: 'auto' | 'all' | 'none'
  force: Map<string, boolean>
  openDepth: number
  showAll: Set<string>
}

/** buildTree 按展开状态把一个 JSON 值摊平成一行一行，顺便找出每行里要着色的地方。排出来就是一段格式化过的 JSON：
 * 展开着的容器占一行（键名加开括号），它里面的内容缩进一层排在下面，最后单独一行是收尾的括号；整个内容自己的括号也这样。
 * 默认展开不到设置里的层数就收成一行；全部展开、全部收起是整体覆盖；用户单独折起或者展开过的键，以用户的为准。
 * fmtTs 开着时，值里的时间戳换成 年-月-日 时:分:秒。sort 是键名的排序方式：只换同一层里键的先后，行数、缩进、收尾括号都不变。 */
function buildTree(root: JsonValue, st: TreeState, find: string, rules: Highlight[], fmtTs = false, sort: KeySort = 'default'): RowModel {
  const rows: DetailRow[] = []
  const matches: { row: number; mark: Mark }[] = []
  let truncated = false
  // level 是嵌套的第几层（最上面一层键是 0），只用来看展开到第几层；depth 是画出来的缩进，比 level 多一层，
  // 因为整个内容自己的括号也占缩进。“展开 N 层”指的是前 N 层键按层展开：所以整个内容和它下面第 N 层键的容器都展开，
  // 再深一层的收起来
  const isOpen = (path: string, level: number) => {
    const f = st.force.get(path)
    if (f !== undefined) return f
    if (st.mode === 'all') return true
    if (st.mode === 'none') return path === '$'
    return (path === '$' ? 0 : level + 1) < st.openDepth
  }
  const push = (r: Omit<DetailRow, 'n' | 'labelMarks' | 'textMarks'>) => {
    if (rows.length >= MAX_ROWS) {
      truncated = true
      return
    }
    const row: DetailRow = { ...r, n: rows.length + 1, labelMarks: collectMarks(r.label, find, rules), textMarks: collectMarks(r.text, find, rules) }
    rows.push(row)
    for (const m of row.textMarks) if (m.find) matches.push({ row: rows.length - 1, mark: m })
    for (const m of row.labelMarks) if (m.find) matches.push({ row: rows.length - 1, mark: m })
  }
  // guideTones 是从外到内各层容器的颜色序号（画在这一行左边的层级线就用它们）；sib 是这个容器在同一层兄弟容器里排第几。
  // 容器的颜色按“层 + 兄弟序号”轮换：同一层的兄弟容器颜色各不相同，嵌套的也和上一层不一样（2026-12-12 用户：同等级的括号也用不同颜色）
  const walk = (v: JsonValue, path: string, level: number, key: string | null, depth: number, guideTones: number[], sib = 0) => {
    if (truncated) return
    const label = key === null ? '' : JSON.stringify(key)
    const ownTone = (depth + sib) % LEVEL_COLORS
    if (isPrimitive(v)) {
      // 时间戳换成 年-月-日 时:分:秒：数字的不带引号、字符串的带引号，看得出原来是哪一种
      const ts = fmtTs ? fmtTimestampValue(v) : null
      push({ path, depth, tone: ownTone, tones: guideTones, label, kind: 'leaf', text: ts === null ? valueText(v) : typeof v === 'string' ? JSON.stringify(ts) : ts, value: v, time: ts !== null })
      return
    }
    const isArray = Array.isArray(v)
    const count = isArray ? v.length : Object.keys(v).length
    if (count === 0) {
      push({ path, depth, tone: ownTone, tones: guideTones, label, kind: 'empty', text: isArray ? '[]' : '{}', value: v })
      return
    }
    // 项数太多的先收成一行：一个几千项的数组展开会把界面拖住。点一下才全部列出
    const big = count > MAX_ITEMS && !st.showAll.has(path)
    const open = isOpen(path, level) && !big
    if (!open) {
      push({ path, depth, tone: ownTone, tones: guideTones, label, kind: 'inline', text: inlineText(v, fmtTs, sort), count, big, value: v })
      return
    }
    // 开括号跟着键名在同一行，项数写在括号后面当提示
    push({ path, depth, tone: ownTone, tones: guideTones, label, kind: 'head', text: '', count, open: true, value: v })
    const childLevel = key !== null ? level + 1 : level
    // 整个内容自己的括号（depth 0）下面不画线，所以它的颜色不进 guideTones
    const childTones = depth >= 1 ? [...guideTones, ownTone] : guideTones
    let childSib = 0
    if (isArray) {
      for (let i = 0; i < v.length && !truncated; i++) {
        const val = v[i]
        if (!isPrimitive(val)) childSib++
        walk(val, `${path}[${i}]`, childLevel, null, depth + 1, childTones, childSib - 1)
      }
    } else {
      for (const k of sortedKeys(v as { [k: string]: JsonValue }, sort)) {
        if (truncated) break
        const val = (v as { [k: string]: JsonValue })[k]
        if (!isPrimitive(val)) childSib++
        walk(val, path === '$' ? k : `${path}.${k}`, childLevel, k, depth + 1, childTones, childSib - 1)
      }
    }
    if (!truncated) push({ path, depth, tone: ownTone, tones: guideTones, label: '', kind: 'close', text: isArray ? ']' : '}', value: v })
  }
  walk(root, '$', 0, null, 0, [])
  return { rows, matches, truncated }
}

/** buildPlain 把文本视图的内容按行拆开，同样找出要着色的地方。 */
function buildPlain(text: string, find: string, rules: Highlight[]): RowModel {
  const lines = text === '' ? [''] : text.split('\n')
  const truncated = lines.length > MAX_ROWS
  const rows: DetailRow[] = lines.slice(0, MAX_ROWS).map((line, i) => ({
    n: i + 1, path: '', depth: 0, label: '', kind: 'plain' as const, text: line,
    labelMarks: [], textMarks: collectMarks(line, find, rules),
  }))
  const matches: { row: number; mark: Mark }[] = []
  rows.forEach((r, i) => r.textMarks.forEach((m) => m.find && matches.push({ row: i, mark: m })))
  return { rows, matches, truncated }
}

/** buildDiff 把对比出来的各行当成文本视图的行：每一行照样算高亮规则和查找，查找到的处数接进同一套上一个、下一个。
 *  行号就是对比里的第几行（从 1 起），对比视图渲染时用 n-1 取对应的那一行。 */
function buildDiff(diff: DiffLine[], find: string, rules: Highlight[]): RowModel {
  const rows: DetailRow[] = diff.map((l, i) => ({
    n: i + 1, path: '', depth: 0, label: '', kind: 'plain' as const, text: l.text,
    labelMarks: [], textMarks: collectMarks(l.text, find, rules),
  }))
  const matches: { row: number; mark: Mark }[] = []
  rows.forEach((r, i) => r.textMarks.forEach((m) => m.find && matches.push({ row: i, mark: m })))
  return { rows, matches, truncated: false }
}

/** 两个标记是不是同一处：按位置和种类比，不比对象引用。行被 memo 住时手里可能还是上一次建树的标记对象，
 *  内容没变的那一处需要照样认成“当前”。同一行里的标记互不重叠，位置和种类足以唯一认定。 */
function sameMark(a: Mark, b: Mark | undefined): boolean {
  return !!b && a.start === b.start && a.end === b.end && a.cls === b.cls && a.find === b.find
}

/** Marked 把一段文字按着色标记切成几截，要着色的地方包成 <mark>。 */
function Marked({ text, marks, current }: { text: string; marks: Mark[]; current?: Mark }) {
  if (marks.length === 0) return <>{text}</>
  const out: ReactNode[] = []
  let pos = 0
  marks.forEach((m, i) => {
    if (m.start > pos) out.push(text.slice(pos, m.start))
    out.push(
      <mark key={i} className={'mk ' + m.cls + (sameMark(m, current) ? ' is-current' : '')}>
        {text.slice(m.start, m.end)}
      </mark>,
    )
    pos = m.end
  })
  if (pos < text.length) out.push(text.slice(pos))
  return <>{out}</>
}

/** TransRow 是翻译栏里的一行：键名换成规范里的中文名，值换成含义；规范里没有的照原样。和原始栏的行一一对应。 */
interface TransRow {
  /** 键名显示成的文字（不带引号）：规范里的中文名，没有时是原字段名。数组元素、收尾的括号这些没有键名的行是空串。 */
  key: string
  /** 这个键在规范里没有中文名，显示的是原字段名。 */
  keyRaw: boolean
  /** 基本值的含义；这个字段没有取值对照表时是空串（值照原样显示）。对不上对照表时是“?原值”。 */
  value: string
  /** 这个取值在规范的对照表里没找到（显示成 ?原值），提醒用户规范还缺这一项。 */
  unmapped: boolean
  /** 规范里这个字段的备注，鼠标停在中文名或者注释上看。 */
  desc: string
  labelMarks: Mark[]
  textMarks: Mark[]
}

/** 翻译结果：第一批算的行、算完了没有，以及它是按哪一批内容行、哪份规范、哪个查找词算的。
 *  换了其中任何一样，这份结果立刻作废（见 trans 的取用），不拿旧翻译配新消息。 */
interface TransOut {
  src: DetailRow[]
  fields: Record<string, TransField | undefined> | null
  find: string
  rows: TransRow[]
  matches: { row: number; mark: Mark }[]
  done: boolean
}

/** 没有查找词时每一行都不必建着色标记数组，共用这一个空数组（翻大消息时省掉几千个小数组） */
const NO_MARKS: Mark[] = []

/** transOneRow 给内容树的一行算出翻译栏里显示的文字，并且找出其中的查找命中处（在翻译栏里也能按中文名、含义查找）。
 *  只管键名和基本值：收起来的内容、空容器照原样。 */
function transOneRow(r: DetailRow, i: number, fields: Record<string, TransField | undefined> | null | undefined, find: string): { row: TransRow; matches: { row: number; mark: Mark }[] } {
  const key = r.path !== '' && r.kind !== 'plain' && r.kind !== 'close' ? specPath(r.path) : ''
  const name = key ? transName(fields, key) : ''
  const tv = key && r.kind === 'leaf' ? transValue(fields, key, r.value as JsonValue) : null
  const row: TransRow = {
    key: r.label === '' ? '' : name || r.label.slice(1, -1),
    keyRaw: r.label !== '' && name === '',
    value: tv?.value ?? '',
    unmapped: !!tv?.unmapped,
    desc: tv?.desc ?? (key ? (fields?.[key]?.desc?.trim() ?? '') : ''),
    labelMarks: NO_MARKS,
    textMarks: NO_MARKS,
  }
  const matches: { row: number; mark: Mark }[] = []
  if (find) {
    row.labelMarks = collectMarks(row.key, find, NO_HIGHLIGHTS)
    row.textMarks = collectMarks(row.value, find, NO_HIGHLIGHTS)
    for (const m of row.labelMarks) if (m.find) matches.push({ row: i, mark: m })
    for (const m of row.textMarks) if (m.find) matches.push({ row: i, mark: m })
  }
  return { row, matches }
}

interface RowsProps {
  model: RowModel
  view: View
  lineNo: boolean
  zebra: boolean
  /** 翻译栏里每一行的中文名和含义，和 model.rows 一一对应。原始栏（格式化、文本视图和对比翻译页签的左栏）不传。 */
  trans?: TransRow[]
  /** 实时翻译：格式化视图里每行内容后面的注释（中文名和含义），和 model.rows 一一对应；关着时不传。 */
  inlineTrans?: TransRow[]
  /** 实时翻译用小标签（只写一个“译”字，悬停看全部），不铺在行尾 */
  inlineTag?: boolean
  /** 当前查找到的那一处：文字上的标记和整行的标线。这一处不在这一栏时为空。 */
  cur?: { row: number; mark: Mark }
  /** 当前查找到的那一行（那一处在另一栏里）：这一行只加标线。 */
  curRow?: number
  onToggle: (path: string, open: boolean) => void
  onExpand: (r: DetailRow) => void
  onMenu: (e: ReactMouseEvent, path: string, value: JsonValue) => void
}

/** 层级线的画法：tones 里一个序号一条线，每条一个 1 像素宽的色条，第 k 条在 k×14 像素处。
 *  一条线一种颜色：这条线是它上面那个容器下面的线，用那个容器的颜色——同一层的兄弟容器颜色各不相同（2026-12-12 用户）。 */
function guideLayers(tones: number[]): string {
  return tones.map((t, k) => `linear-gradient(${levelVar(t)}, ${levelVar(t)}) ${k * 14}px 0 / 1px 100% no-repeat`).join(', ')
}

/** TreeRows 画出内容树的各行（文本视图的各行、对比翻译页签右栏的各行也走这里）。隔行铺底色；最左边一栏是加入统计、行号和展开的箭头，
 * 后面每一层一条竖向的层级线，再后面才是内容，排出来像编辑器里格式化过的 JSON。
 *  传了 trans 就是翻译栏：键名换成中文名、值换成含义，不给右键菜单（外面的上下文给的是空的）。
 *  传了 inlineTrans 就是开着实时翻译的格式化视图：每行内容后面跟一段注释。
 *  每一行是 memo 的 DetailRowView：查找换位置、外层刷新时没变化的行不重渲染。 */
function TreeRows({ model, view, lineNo, zebra, trans, inlineTrans, inlineTag, cur, curRow, onToggle, onExpand, onMenu }: RowsProps) {
  const plain = view === 'text'
  // 左边那一栏的宽度：展开的箭头，显示行号时再多一栏行号（2026-12-29 用户：统计图标可以不要了）。和样式表里 .j-line 的 padding-left 是同一个数
  const pad = lineNo ? 45 : 20
  // 行组件是 memo 的：事件回调经这个每次渲染都更新的 ref 取最新闭包，不会拿到旧的
  const handlersRef = useRef<DetailRowHandlers>({ toggle: () => undefined, expand: () => undefined, menu: () => undefined })
  handlersRef.current = { toggle: onToggle, expand: onExpand, menu: onMenu }
  const isTrans = !!trans
  return (
    <div className={'j-tree' + (lineNo ? ' has-line-no' : '') + (trans ? ' is-trans' : '')}>
      {model.rows.map((r, i) => {
        const hit = !!cur && cur.row === i
        return (
          <DetailRowView
            key={r.n}
            r={r}
            isTrans={isTrans}
            t={trans?.[i]}
            it={inlineTrans?.[i]}
            itTag={inlineTag}
            plain={plain}
            hit={hit}
            isCur={hit || curRow === i}
            curMark={cur && cur.row === i ? cur.mark : undefined}
            lineNo={lineNo}
            odd={zebra && i % 2 === 1}
            pad={pad}
            handlers={handlersRef}
          />
        )
      })}
    </div>
  )
}

/** 详情行用到的事件回调。父组件每次渲染更新 ref，memo 的行里取到的始终是最新闭包。 */
interface DetailRowHandlers {
  toggle: (path: string, open: boolean) => void
  expand: (r: DetailRow) => void
  menu: (e: ReactMouseEvent, path: string, value: JsonValue, hlText?: string) => void
}

/** DetailRowView 的入参：行对象、翻译行和这一行的显示状态。 */
interface DetailRowViewProps {
  r: DetailRow
  /** 这一行画在翻译栏里（外面传了 trans）。 */
  isTrans: boolean
  /** 翻译栏里这一行的中文名和含义。 */
  t?: TransRow
  /** 实时翻译里这一行内容后面的注释。 */
  it?: TransRow
  /** 实时翻译用小标签（只写一个“译”字，悬停看全部），不铺在行尾（2026-12-15 用户：翻译可选、样式优化） */
  itTag?: boolean
  plain: boolean
  hit: boolean
  isCur: boolean
  /** 当前查找到的那一处的标记（hit 为 true 时才有）。 */
  curMark?: Mark
  lineNo: boolean
  odd: boolean
  pad: number
  handlers: { current: DetailRowHandlers }
}

/** 两组着色标记是否一样：逐项比位置和种类。树重建后标记对象是新的，内容没变就不该重渲染。 */
function marksEq(a: Mark[], b: Mark[]): boolean {
  if (a === b) return true
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (!sameMark(a[i], b[i])) return false
  return true
}

/** 两组层级线的颜色序号是否一样。 */
function tonesEq(a: number[] | undefined, b: number[] | undefined): boolean {
  if (a === b) return true
  if (!a || !b || a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
  return true
}

/** 两行的翻译是否一样：文字、标志和着色标记都比。 */
function transRowEq(a: TransRow | undefined, b: TransRow | undefined): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return a.key === b.key && a.keyRaw === b.keyRaw && a.value === b.value && a.unmapped === b.unmapped && a.desc === b.desc && marksEq(a.labelMarks, b.labelMarks) && marksEq(a.textMarks, b.textMarks)
}

/** 行有没有变化：行对象逐字段比（文字、层级、颜色序号、着色标记），翻译行和显示状态也比。
 *  value 对基本值按值比（===），对象、数组按引用比——容器行在树重建时保守地重渲染，右键复制的值不会陈旧；
 *  占大多数的基本值行内容没变就整个跳过。 */
function detailRowEqual(a: DetailRowViewProps, b: DetailRowViewProps): boolean {
  const x = a.r
  const y = b.r
  return (
    x.n === y.n && x.path === y.path && x.depth === y.depth && x.kind === y.kind &&
    x.label === y.label && x.text === y.text && x.count === y.count && x.big === y.big &&
    x.open === y.open && x.time === y.time && x.tone === y.tone && x.value === y.value &&
    tonesEq(x.tones, y.tones) && marksEq(x.labelMarks, y.labelMarks) && marksEq(x.textMarks, y.textMarks) &&
    transRowEq(a.t, b.t) && transRowEq(a.it, b.it) &&
    a.isTrans === b.isTrans && a.plain === b.plain && a.hit === b.hit && a.isCur === b.isCur && a.itTag === b.itTag &&
    sameMark2(a.curMark, b.curMark) && a.lineNo === b.lineNo && a.odd === b.odd && a.pad === b.pad &&
    a.handlers === b.handlers
  )
}

/** 两个“当前查找处”的标记是否一样（都可能为空）。 */
/** 当前命中只传给“拥有”它的那一组标记：键和值可能长得一样（都叫 status），
 *  按值比较时不能把两处都点亮（2026-12-13 复查）。 */
function ownMark(marks: Mark[], cur: Mark | undefined): Mark | undefined {
  if (!cur) return undefined
  return marks.some((m) => sameMark(m, cur)) ? cur : undefined
}

function sameMark2(a: Mark | undefined, b: Mark | undefined): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return sameMark(a, b)
}

/** DetailRowView 画内容树里的一行。memo 住：查找换位置、外层刷新时没变化的行整个跳过。
 *  行的排版不变：悬挂缩进做在 text-indent 上，全选出来一行是一行；收尾括号、没有键名的行、层级线都在原来的分支里。 */
const DetailRowView = memo(function DetailRowView({ r, isTrans, t, it, itTag, plain, hit, isCur, curMark, lineNo, odd, pad, handlers }: DetailRowViewProps) {
  // 文本视图里保留系统自己的右键菜单，选中的文字可以直接复制；翻译栏不给右键菜单
  // 右键行的空白处时拿这一行的键名或基本值去高亮（键和值本身被点中时由 Key / Primitive 各自传更准确的文字）
  const rowHlText = (): string => {
    if (r.label !== '') return rawKey(r.label)
    if (isPrimitive(r.value as JsonValue)) return typeof r.value === 'string' ? r.value : valueText(r.value as JsonValue)
    return ''
  }
  const ctx = (e: ReactMouseEvent) => {
    if (!plain && !isTrans) handlers.current.menu(e, r.path, r.value as JsonValue, rowHlText())
  }
  // 这一行自己的括号和左边各条层级线用哪几种颜色。文本、对比视图的行没有记，按层数退回去
  const tones = r.tones ?? Array.from({ length: Math.max(0, r.depth - 1) }, (_, k) => k + 1)
  const ownTone = r.tone ?? r.depth
  // 键名：原始栏是带引号的原字段名，点一下复制路径、右键有菜单；翻译栏是规范里的中文名（没配的写原字段名，淡一些）
  const keyNode =
    r.label === ''
      ? null
      : isTrans ? (
          <span className={'j-key' + (t && t.keyRaw ? ' is-raw' : '')} title={t?.desc ? `${t.desc}\n${r.path}` : r.path} onClick={() => void svc.ClipboardSetText(r.path)}>
            <Marked text={t ? t.key : r.label} marks={t?.labelMarks ?? []} current={ownMark(t?.labelMarks ?? [], curMark)} />
          </span>
        ) : (
          <Key path={r.path} label={r.label} value={r.value as JsonValue} marks={r.labelMarks} current={ownMark(r.labelMarks, curMark)} />
        )
  // 基本值：原始栏照原样；翻译栏里有含义的写含义，没有的照原样
  const leaf =
    isTrans && t && t.value !== '' ? (
      <span
        className={'j-tval' + (t.unmapped ? ' is-unmapped' : '')}
        title={t.unmapped ? '这个取值在翻译规范里还没有对应的含义。右键左栏的原值，选“翻译这个字段…”可以补上' : `原值 ${r.text}`}
      >
        <Marked text={t.value} marks={t.textMarks} current={ownMark(t.textMarks, curMark)} />
      </span>
    ) : (
      <Primitive value={r.value as JsonValue} text={r.text} time={!!r.time} path={r.path} marks={isTrans ? [] : r.textMarks} current={hit && !isTrans ? ownMark(r.textMarks, curMark) : undefined} />
    )
  // 实时翻译的注释：跟在内容后面，写成 // 中文名: 含义。只给配了中文名的行；取值在对照表里对不上时注释是琥珀色的，提醒规范还缺这一项
  // 只写了单位、没写中文名的字段也要出注释（用原字段名），不然实时翻译里看不到单位
  const note =
    it && it.key !== '' && (it.value !== '' || !it.keyRaw)
      ? it.value !== ''
        ? `${it.key}: ${it.value}`
        : it.key
      : ''
  // 行尾注释（默认）或者一个小标签：小标签只写“译”，完整的翻译在提示里，长内容不会被一行注释挤得看不见。
  // **只有真的翻出了含义（值翻译过、或者取值没对上要提醒）才出小标签**：像 cellTemp: 32.5 这种只有中文名和单位、
  // 没有对照表的行，提示里就一句“电芯温度（℃）”，每一行都挂个“译”只是噪音（2026-12-16 用户：新的翻译样式你也看下）
  const tagWorth = !!it && (it.value !== '' || it.unmapped)
  const transNote = note ? (
    itTag ? (
      tagWorth ? (
        <span className={'j-trans-tag' + (it?.unmapped ? ' is-unmapped' : '')} title={[note, it?.desc].filter(Boolean).join('\n')}>
          译
        </span>
      ) : null
    ) : (
      <span className={'j-trans-note' + (it?.unmapped ? ' is-unmapped' : '')} title={it?.desc || undefined}>
        {note}
      </span>
    )
  ) : null
  // 键名后面的那一段：值、开括号和项数、收成一行的内容
  const valuePart = (
    <>
      {r.kind === 'leaf' && leaf}
      {r.kind === 'empty' && <span className="j-punct">{r.text}</span>}
      {r.kind === 'head' && (
        <>
          <span className="j-brace" style={{ color: levelVar(ownTone) }}>{Array.isArray(r.value) ? '[' : '{'}</span>
          <span className="j-count">{fmtCount(r.count ?? 0)}</span>
        </>
      )}
      {/* 收成一行的对象、数组。前面没有键名的（数组里的一项）是一整块：最多占到这一行的末尾、给前面的缩进留出地方。
          不留的话内容一长它就放不进第一行，整个掉到下一行顶格显示，行号那一行成了空的，看起来就是收起以后缩进不管用。
          前面有键名的是行内文字（is-flow），跟着键名往后排、到了行尾自然换行。收起来的内容里不翻译，两栏写的一样 */}
      {r.kind === 'inline' && (
        <span
          className={'j-inline' + (r.big ? ' is-big' : '') + (r.label !== '' ? ' is-flow' : '')}
          style={r.label === '' ? { maxWidth: `calc(100% - ${r.depth * 14 + 1}px)` } : undefined}
          title={r.big ? `${r.count} 项。点一下全部列出` : `${r.count} 项。点一下展开`}
          onClick={() => handlers.current.expand(r)}
        >
          <Marked text={r.text} marks={isTrans ? [] : r.textMarks} current={hit && !isTrans ? ownMark(r.textMarks, curMark) : undefined} />
        </span>
      )}
      {/* 行内元素，不设成行内块：这一行用 text-indent 做悬挂缩进，行里再出现块级的元素要把它的 text-indent 设回 0 */}
      {transNote}
    </>
  )
  // 悬挂缩进有多少个字符宽：有键名的行按键名加冒号算，没有键名的行是 0。翻译栏按中文名的宽度算
  const hang = r.label !== '' && r.kind !== 'plain' ? (isTrans ? textCh(t ? t.key : r.label) + 2 : labelCh(r.label)) : 0
  return (
    <div
      data-line={r.n}
      data-depth={r.depth}
      className={'j-line' + (odd ? ' is-odd' : '') + (r.kind === 'inline' ? ' is-inline' : '') + (r.kind === 'close' ? ' is-close' : '') + (isCur ? ' is-cur' : '')}
      onContextMenu={ctx}
    >
      {/* 最左边一栏：行号和展开的箭头（加入统计的小图标已经去掉，统计字段还是走右键菜单）。和右边的内容是两个并排的区域（flex），不叠加 */}
      <span className="j-gix">
        {lineNo && <span className="j-ln">{r.n}</span>}
        {/* 展开的箭头紧跟在行号后面；收尾的括号那一行空出同样的位置，括号才和上面的键名对齐 */}
        <span className="j-gutter">
          {r.kind === 'head' && (
            <button
              type="button"
              className="j-twisty"
              title={r.open ? '折起这个键下面的内容' : '展开这个键下面的内容'}
              onClick={() => handlers.current.toggle(r.path, !!r.open)}
            >
              <Icon name={r.open ? 'chevronDown' : 'chevronRight'} size={12} />
            </button>
          )}
          {/* 被收成一行的对象、数组：也给一个展开按钮，点了才列出全部 */}
          {r.kind === 'inline' && (
            <button type="button" className="j-twisty" title={r.big ? `${r.count} 项，点一下全部列出` : `${r.count} 项，点一下展开`} onClick={() => handlers.current.expand(r)}>
              <Icon name="chevronRight" size={12} />
            </button>
          )}
        </span>
      </span>
      {/* 层级线：这一行上面每两层之间一条，画在上一层内容和这一层内容的正中间，上下行连起来，看得出哪几行是同一个键下面的。
          深度是 d 的行画 d-1 条（第二层 1 条、第三层 2 条）。宽度按 (d-2)×14+1 给：再宽 1 像素，渐变就会多画一条，正好压在这一行自己文字的第一个字符上。
          它是这一行的直接子元素、上下撑满，行高有一点出入（21 或 22 像素）时线也不会断开；画在文字的下面，折行以后的文字压过它 */}
      {r.depth > 1 && <i className="j-guides" style={{ left: pad + 21, width: (r.depth - 2) * 14 + 1, background: guideLayers(tones) }} />}
      {/* 内容区：和左边行号栏分开的独立区域（.j-body）。缩进和悬挂缩进做在这一区的左内边距和 text-indent 上：
          左内边距 = 这一层的缩进 + 键名的宽度，第一行再往回缩一个键名的宽度。放不下时换行，换行以后的文字对齐到值的开头。
          text-indent 会被行里别的块级元素继承，左栏（.j-gix）和括号、项数那两小块里都把它设回 0 了（见样式表） */}
      <div className="j-body" style={{ paddingLeft: `calc(${r.depth * 14}px + ${hang}ch)`, textIndent: `-${hang}ch` }}>
        {/* 收尾的括号自己占一行，和开括号缩进相同 */}
        {r.kind === 'close' && <span className="j-brace" style={{ color: levelVar(ownTone) }}>{r.text}</span>}
        {/* 没有键名的行：最外面一层的括号、数组里的一项。只有括号、值，或者收成一行的内容 */}
        {r.kind !== 'close' && r.kind !== 'plain' && r.label === '' && valuePart}
        {/* 有键名的行：键名、冒号、后面的内容，都是行内元素。换行以后的文字靠 .j-body 的左内边距对齐到值的开头 */}
        {r.kind !== 'close' && r.kind !== 'plain' && r.label !== '' && (
          <>
            {keyNode}
            <span className="j-punct">: </span>
            {valuePart}
          </>
        )}
        {r.kind === 'plain' && <Marked text={r.text} marks={r.textMarks} current={ownMark(r.textMarks, curMark)} />}
      </div>
    </div>
  )
}, detailRowEqual)

/** textCh 算一段文字在等宽字体下占多少个字符宽（不带引号）。汉字这类全角字符在一个等宽字符格里放不下，按 1.67 个算。
 *  翻译栏里键名显示的是中文名，悬挂缩进要按它的宽度算 */
function textCh(text: string): number {
  let n = 0
  for (const ch of text) n += ch.codePointAt(0)! > 0x2e7f ? 1.67 : 1
  return n
}

/** fmtCount 把项数写成简短的文字。 */
function fmtCount(n: number): string {
  return n >= 10000 ? `${(n / 10000).toFixed(1)} 万项` : `${n} 项`
}

/** labelCh 算一个键名连同它后面的冒号、空格在等宽字体下占多少个字符宽（键名是带引号的）。
 *  用来给收起来的内容定悬挂缩进：换行以后的文字对齐到内容的开头。汉字这类全角字符在一个等宽字符格里放不下，按 1.67 个算 */
function labelCh(label: string): number {
  let n = 2
  for (const ch of label) n += ch.codePointAt(0)! > 0x2e7f ? 1.67 : 1
  return n
}

/** Key 是一个键名。点一下复制它的路径，右键有复制值、高亮显示、统计这个字段、翻译这个字段。value 是这个键下面的值。 */
function Key({ path, label, value, marks, current }: { path: string; label: string; value: JsonValue; marks: Mark[]; current?: Mark }) {
  const openMenu = useContext(MenuCtx)
  return (
    <span className="j-key" title={`${path}\n点击复制路径`} onClick={() => void svc.ClipboardSetText(path)} onContextMenu={(e) => openMenu(e, path, value, rawKey(label))}>
      <Marked text={label} marks={marks} current={current} />
    </span>
  )
}

/** Primitive 显示一个基本值。右键可以复制路径、复制值、高亮显示，或者拿它去做统计、翻译。
 *  text 是这一行显示用的文字，time 为 true 表示它是换过来的时间戳：用时间的颜色，鼠标停上去能看到原值。右键菜单里用的始终是原值。 */
function Primitive({ value, text, time, path, marks, current }: { value: JsonValue; text: string; time: boolean; path: string; marks: Mark[]; current?: Mark }) {
  const openMenu = useContext(MenuCtx)
  let cls = 'j-bool'
  if (time) cls = 'j-time'
  else if (value === null) cls = 'j-null'
  else if (typeof value === 'string') cls = 'j-string'
  else if (typeof value === 'number') cls = 'j-number'
  // 高亮规则匹配的是显示出来的文字：字符串用原值本身（不要带引号），其它基本值照原样写
  const hl = typeof value === 'string' ? value : valueText(value)
  return (
    <span className={'j-val ' + cls} title={time ? `时间戳，原值 ${valueText(value)}` : undefined} onContextMenu={(e) => openMenu(e, path, value, hl)}>
      <Marked text={text} marks={marks} current={current} />
    </span>
  )
}

/** 格式化视图里右键一个值时的回调：参数是鼠标事件、这个值的路径、值本身和右键时可以高亮的文字。 */
type MenuFn = (e: ReactMouseEvent, path: string, value: JsonValue, hlText?: string) => void

/** MenuCtx 把右键菜单从树的深处交给最外面一层去弹，免得一层层往下传回调。 */
const MenuCtx = createContext<MenuFn>(() => undefined)

/** rawKey 把显示用的键名（带引号的 JSON 字符串）还原成原字段名。 */
function rawKey(label: string): string {
  try {
    const k: unknown = JSON.parse(label)
    return typeof k === 'string' ? k : label
  } catch {
    return label
  }
}

/** 翻译栏不给右键菜单：固定一个空回调，免得每次渲染换新的让消费上下文的行跟着重渲染。 */
const NO_MENU: MenuFn = () => undefined

/** TopicPicker 是详情上选主题的按钮和弹出层：在这里选了哪个主题，详情就显示它的最新消息，主题树里也跟着选中。 */
/** 选主题的下拉按钮：显示当前主题，点开可以搜一个主题换过去（在会话工具栏上，2026-12-14 起详情头部不再重复显示）。 */
export function TopicPicker({ connId, current, onPick }: { connId: string; current: string; onPick: (full: string) => void }) {
  const model = useTree(connId)
  const [open, setOpen] = useState(false)
  const [q, setQ] = useState('')
  const [results, setResults] = useState<NodeInfo[]>([])
  const ref = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  useDismiss(ref, open, () => setOpen(false))

  // 打开时先列出树上最近有消息的主题；输入了关键字就到整棵树里找
  useEffect(() => {
    if (!open) return
    const query = q.trim()
    if (query === '') {
      setResults([...model.nodes.values()].filter((n) => n.own > 0).sort((a, b) => b.lastAt - a.lastAt).slice(0, 60))
      return
    }
    let cancelled = false
    const t = window.setTimeout(() => {
      svc.TreeSearch(connId, query, 100)
        .then((r) => {
          if (!cancelled) setResults(r ?? [])
        })
        .catch(() => undefined)
    }, 200)
    return () => {
      cancelled = true
      window.clearTimeout(t)
    }
    // 树的数据每次刷新都是新的，只跟着弹出层和关键字走
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, q, connId])

  return (
    <div className={'anchor topic-picker' + (current ? '' : ' is-empty')} ref={ref}>
      <button
        type="button"
        data-pop-toggle
        className="topic-picker-btn mono"
        title={current ? `显示的是这个主题名下最新的消息：\n${current}\n点击换一个主题` : '点这里选一个主题，显示它名下最新的消息'}
        onClick={() => {
          setQ('')
          setOpen((o) => !o)
          window.setTimeout(() => inputRef.current?.focus(), 30)
        }}
      >
        {current ? <TopicPath topic={current} className="ellipsis" /> : <span className="muted">选一个主题…</span>}
        <Icon name="chevronDown" size={13} />
      </button>
      {open && (
        <div className="popover topic-pop">
          <div className="tree-filter">
            <Icon name="search" size={14} />
            <input ref={inputRef} className="input" placeholder="搜主题的任意一段…" value={q} onChange={(e) => setQ(e.target.value)} />
            {q && <IconButton icon="close" title="清除" onClick={() => setQ('')} />}
          </div>
          <div className="topic-pop-list">
            {results.length === 0 && <div className="muted small topic-pop-item">{q ? '没有匹配的主题' : '还没有收到消息'}</div>}
            {results.map((n) => (
              <button
                key={n.id}
                type="button"
                className={'topic-pop-item' + (n.full === current ? ' is-active' : '')}
                title={n.full}
                onClick={() => {
                  setOpen(false)
                  onPick(n.full)
                }}
              >
                <TopicPath topic={n.full} className="ellipsis" />
                <span className="muted small nowrap">{ago(n.lastAt)}</span>
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  )
}

/** 最近一条消息离现在多久，写成简短的说法。 */
function ago(ms: number): string {
  if (!ms) return '还没有消息'
  const diff = Math.max(0, Date.now() - ms)
  if (diff < 5000) return '刚刚'
  if (diff < 60000) return `${Math.floor(diff / 1000)} 秒前`
  if (diff < 3600000) return `${Math.floor(diff / 60000)} 分钟前`
  if (diff < 86400000) return `${Math.floor(diff / 3600000)} 小时前`
  return fmtDateTime(ms)
}
