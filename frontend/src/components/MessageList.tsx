// 消息抽屉：显示选中主题（含它所有下级）的历史消息，新消息到达时自动接在最新的一头。
// 默认是收着的，要看的时候再抽出来。每一行显示时间、这条消息的内容和它的翻译，鼠标停上去浮出完整内容。
// 默认最新的排在最上面（时间倒序），这几样显示方式都能改，改了记下来：顺序、显示不显示主题、显示不显示内容、字号、内容的长度、要不要悬浮预览。
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import { loadPayload, svc } from '../api'
import { UI_BASE_FONT, msgBodyLineHeight, msgHeadHeight } from '../density'
import { decodeText, fmtClock, fmtNum, fmtRate } from '../format'
import { useStore } from '../store'
import { MSG_FIELDS, type MessageInfo, type NodeInfo } from '../types'
import { TopicPath } from './bits'
import { Icon } from './Icon'
import { Select, ContextMenu, CopyButton, IconButton, Popover, Switch, type MenuItem } from './ui'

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
  /** 清空当前选中主题（含下级）的消息，和主题树右键菜单里的“清空这个分支的消息”是同一件事。 */
  onClear: () => void
}

/** 列表里最多留多少条，超过后最早的被挤出去。活跃主题的新消息不断追加，封在这里才不会越堆越多（2026-12-10 用户：最多 100 条）。 */
const MAX_ITEMS = 100
/** 一屏先取多少条历史：默认最新的 100 条，“加载更早”每次再往前翻 100 条，不一次把几千条全搬进界面。 */
const PAGE_SIZE = 100
/** 字号能选的范围。 */
/** 空列表的一个固定引用：设置里没有这一项时用它，免得每次渲染都造一个新的。 */
const EMPTY: string[] = []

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

export const MessageList = memo(function MessageList({ connId, node, selectedSeq, rates, onClose, onSelect, onReuse, onClear }: Props) {
  const refreshMs = useStore((s) => s.settings?.uiRefreshMs ?? 250)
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
  const pickMode = settings?.msgPickMode ?? 'off'
  const pickList: readonly string[] = settings?.msgPick ?? EMPTY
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
  // 给“显示方式”里挑字段用的：最新 200 条消息的预览。按消息的流水号记下来，消息没变就不重新造数组
  const fieldPreviews = useMemo(() => items.slice(-200).map((m) => m.preview), [items.length, items[items.length - 1]?.seq])
  const [paused, setPaused] = useState(false)
  const [filter, setFilter] = useState('')
  const [dir, setDir] = useState<Direction>('all')
  const [dropped, setDropped] = useState(0)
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
  const parentRef = useRef<HTMLDivElement>(null)
  // 表头里“操作和状态”那一组（.msg-tools-tail）折到了第二行时，让它撑满这一行（暂停清空在左、条数收起在右）。
  // 这个类由这里直接加减，不经 React 渲染：量之前必须先撤掉它（带着它这一组占满整行，量出来永远是“折行了”，抽屉拉宽也回不到一行）。
  // 过滤框固定占第二行，第一行是主题、复制、方向、显示方式和这一组，所以量的是第一行里有没有折行
  const toolsRef = useRef<HTMLDivElement>(null)
  // 工具行的折法。够宽时是一整行：主题、复制、方向、显示方式、操作和状态（都在第一行），关键字过滤框自己占第二行。
  // 第一行放不下时操作和状态那一组会折到第二行去：这时把这一组摊开，让过滤框插进第二行的中间
  // （操作按钮 ｜ 过滤框 ｜ 条数、速率、收起），第二行就填满了，过滤框也还在第二行，不会掉到第三行去（2026-12-10 用户）。
  // is-join 由这里直接加减，不经 React 渲染：量之前必须先撤掉它（摊开之后这一组就不成一整块了，量不出“折没折行”）
  useEffect(() => {
    const tools = toolsRef.current
    const tail = tools?.querySelector<HTMLElement>('.msg-tools-tail')
    if (!tools || !tail) return
    const check = () => {
      const first = tools.firstElementChild as HTMLElement | null
      tools.classList.remove('is-join')
      const wrapped = !!first && tail.offsetTop > first.offsetTop + 4
      if (wrapped) tools.classList.add('is-join')
    }
    check()
    const ro = new ResizeObserver(check)
    ro.observe(tools)
    ro.observe(tail)
    return () => ro.disconnect()
  }, [])
  // 换了主题、换了顺序就加一，之前发出的请求回来后对不上号就丢掉
  const gen = useRef(0)
  // 完整内容查找的代号：字敲得快时，先发出去的请求回来后对不上号就丢掉
  const matchGen = useRef(0)
  const autoScrollAt = useRef(0)
  // 上一回有多少条消息。时间倒序时新消息插在最上面，会把正看着的内容往下推，要把滚动位置补回来
  const prevCount = useRef(0)
  // 刚刚“加载更早”接上了多少条：它们加在旧的一头，不会推走眼前看的内容，下一次统计新增条数时要扣掉
  const prepended = useRef(0)
  // 用户点“加载更早”累计翻出来多少条。自动追新时的上限不越过这一段（见下面的裁剪）
  const loadedMore = useRef(0)

  // 行高跟着字号走：上面一行是时间、标签和主题，下面最多两行内容
  const HEAD_H = msgHeadHeight(fontScale, density)
  const BODY_LH = msgBodyLineHeight(fontScale, density)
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

  /** 往更早的方向翻一页：取手上最旧那条之前的一批，接在列表最旧的一头。
   *  正序时新批插在最上面，会把正看着的内容往下推，把滚动位置补回来；倒序时新批在最下面，不影响眼前。 */
  const loadOlder = async () => {
    const el = parentRef.current
    if (!node || loadingMore || items.length === 0) return
    setLoadingMore(true)
    const beforeTop = el?.scrollTop ?? 0
    try {
      const page = await svc.MessagesBefore(connId, node.id, items[0].seq, PAGE_SIZE)
      const got = page.items ?? []
      if (got.length === 0) {
        setNoMore(true)
        return
      }
      prepended.current += got.length
      loadedMore.current += got.length
      setItems((old) => got.concat(old))
      if (!desc && el) {
        const added = got.length
        window.requestAnimationFrame(() => {
          el.scrollTop = beforeTop + added * ROW
        })
      }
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
    prevCount.current = 0
    setDropped(0)
    setPaused(false)
    setFilter('')
    setUnseen(0)
    setLoadingMore(false)
    setNoMore(false)
    lastSeq.current = 0
    stick.current = true
    setAtEdge(true)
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
          if (!stick.current) setUnseen((n) => n + got.length)
          setItems((old) => {
            const all = old.concat(got)
            // 用户点“加载更早”翻出来的那一段不动（loadedMore）：上限 100 只管自动追进来的部分，
            // 所以总共最多留 100 + 翻出来的条数。否则正在往上翻的时候新消息一到，刚翻出来的旧消息就被挤出列表
            const cap = MAX_ITEMS + loadedMore.current
            if (all.length <= cap) return all
            const cut = all.length - cap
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
    const added = items.length - prevCount.current - prepended.current
    prepended.current = 0
    prevCount.current = items.length
    if (el && desc && !stick.current && added > 0) el.scrollTop += added * ROW
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [items.length, shown.length])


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
  const canMore = !!node && items.length > 0 && !noMore && olderLeft > 0

  /** 翻页条：放在滚动区内部更早的那一头（倒序在下、正序在上），跟着内容滚，
   *  不会和浮动的“N 条新消息”叠在一起。没有更早的了写一句说明，让人知道不是没画。 */
  const moreBar = (
    <div className="msg-more msg-more-in">
      {canMore ? (
        <button type="button" className="btn" disabled={loadingMore} onClick={() => void loadOlder()}>
          <Icon name={desc ? 'arrowUp' : 'arrowDown'} size={13} />
          {loadingMore ? '加载中…' : `加载更早的消息（约还有 ${fmtNum(olderLeft)} 条）`}
        </button>
      ) : (
        node && <span className="muted small">已经是这个主题最早的消息了</span>
      )}
    </div>
  )

  return (
    <div className={'msg-panel' + (canMore ? ' has-more' : '')}>
      <div className="msg-tools" ref={toolsRef}>
        {/* 第一行：主题和复制 → 方向、显示方式 → 暂停、清空 → 条数、速率、收起，放不下时自动折行 */}
        <span className="panel-title msg-title" title={node ? `${node.full}\n本级 ${fmtNum(node.own)} 条，含下级 ${fmtNum(node.total)} 条` : undefined}>
          {node ? <TopicPath topic={node.full} className="ellipsis" /> : <span className="muted">未选择主题</span>}
        </span>
        {node && <CopyButton text={node.full} />}
        {/* 方向和同类工具一样可以筛：全部、只看收到的、只看本机发出去的。收起来做成下拉，工具栏能省出地方 */}
        <Select className="input input-sm msg-dir" align="right" title="显示哪些消息：全部、只显示收到的、只显示本机发出的" value={dir} onChange={(v) => setDir(v as Direction)}>
          <option value="all">全部</option>
          <option value="in">收到</option>
          <option value="out">发出</option>
        </Select>
        {/* 顺序、字段、内容、字号、内容行数，都放在这一个弹出面板里，改了就记下来。
            字段就是“显示哪些”的开关，和以前的“主题”“消息间隔”两个开关是一回事（那是它们的旧写法，已经并进来了） */}
        <Popover
          inset
          icon="eye"
          title="显示方式：顺序、字段、内容、字号、内容行数"
          active={!desc || !showContent || msgLines !== 2 || hidden.length > 0 || fieldMode !== 'off'}
          width={300}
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
          <ContentFields mode={pickModeTyped} pick={pickList} previews={fieldPreviews} onChange={(mode, list) => void saveSettings({ msgPickMode: mode, msgPick: list })} />
        </Popover>
        {/* 操作和状态并成一组：暂停、清空在前，条数、速率、收起在后。够宽时整组靠右、和前面的东西同一行；
            折行时这一组摊开（见样式表里 .msg-tools.is-join），过滤框插在两半中间 */}
        <span className="msg-tools-tail">
          <span className="msg-tools-act">
            <IconButton icon={paused ? 'play' : 'pause'} active={paused} title={paused ? '继续接收新消息' : '暂停刷新，方便往上翻看'} onClick={() => setPaused((p) => !p)} />
            <IconButton icon="broom" title="清空这个主题的消息" disabled={!node || node.total === 0} onClick={onClear} />
          </span>
          <span className="msg-tools-gap" />
          <span className="msg-tools-stat">
            <span className="msg-count" title={dropped > 0 ? `为了保证流畅，列表只保留最近的 ${fmtNum(MAX_ITEMS)} 条，较早的 ${fmtNum(dropped)} 条没有列出来` : undefined}>
              {q || dir !== 'all' ? `${fmtNum(shown.length)} / ${fmtNum(items.length)}` : fmtNum(items.length)}
            </span>
            {rates && node && node.rate >= 0.5 && <span className="rate">{fmtRate(node.rate)}</span>}
            {/* 收起放最右，抽屉宽度紧了也贴着边 */}
            <IconButton icon="close" title="收起消息抽屉" onClick={onClose} />
          </span>
        </span>
        {/* 第二行：关键字查询输入框。够宽时自己占满一整行，宽度跟着面板走；第一行折行时它并到第二行的中间 */}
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

      <div
        className="msg-body"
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
        {/* 正序时更早的在最上面：翻页条放进滚动区的开头，跟着内容滚 */}
        {!desc && moreBar}
        {!node && <div className="empty small">先在主题树里点一个主题，这里会显示它的消息。</div>}
        {node && shown.length === 0 && <div className="empty small">{items.length === 0 ? '这个主题还没有消息' : '没有符合过滤条件的消息'}</div>}
        <div style={{ height: virtualizer.getTotalSize(), position: 'relative' }}>
          {virtualItems.map((row) => {
            const m = shown[row.index]
            // 完整内容里命中时用桌面端给的那一段，命中处才看得见；否则显示缩略内容
            const body = showContent ? (allContent ? filterPreview(fullTexts.get(m.seq) ?? m.preview ?? '(空)') : fieldHits.get(m.seq) || snippet(filterPreview(m.preview || '(空)'))) : ''
            // 主题这一格：和选中的主题比一比。一样（选的是末级主题）只写最后一段；
            // 不一样（选的是父主题）把公共的前缀折成 ~/，只写多出来的那一段，例如选中 thing/product、消息
            // thing/product/1581/osd 时写 ~/1581/osd
            const topicText = topicDiffText(m.topic, node?.full ?? '')
            // 主题那格显不显示：“显示的字段”里取消了主题就不标（标题里仍有完整主题）。不显示内容时一定要标，不然一行只剩时间
            const needTopic = !showContent || !noTopic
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
                  {!noTags && m.qos > 0 && <span className="tag">q{m.qos}</span>}
                  {!noTags && m.retain && <span className="tag tag-retain">R</span>}
                  {!noTags && m.out && <span className="tag tag-out">发出</span>}
                  <span className="spacer" />
                  {/* 和同一个主题上一条消息之间隔了多久，写在时间前面的括号里（见 gapText）。这个主题的第一条消息没有上一条，
                      不写；显不显示看设置里的“消息间隔”开关，或者在“显示方式”里把“间隔”这一字段藏掉 */}
                  {showGap && gaps.has(m.seq) && (
                    <span className="msg-gap" title="和同一个主题上一条消息之间隔了多久">
                      (-{gapText(gaps.get(m.seq)!)})
                    </span>
                  )}
                  {!noTime && (
                    <span className="msg-time" title={new Date(m.recvAt).toLocaleString()}>
                      {fmtClock(m.recvAt, true)}
                    </span>
                  )}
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
                {/* 第二块：内容，最多显示设置的行数（选“全部”时不限，按完整内容换行），后面跟着翻译；过滤时只显示命中处附近的一段。
                    内容字段按“显示方式”里的设置过滤（只显示选中的，或者去掉选中的）；翻译也是可以单独藏掉的字段 */}
                {showContent && (
                  <div className={'msg-main' + (allContent ? ' is-all' : '')} style={allContent ? undefined : { WebkitLineClamp: msgLines }}>
                    <span className="msg-text">
                      <HitText text={body} q={q} />
                    </span>
                    {!noTrans && m.trans && (
                      <span className="msg-trans" title={m.trans}>
                        <HitText text={m.trans} q={q} />
                      </span>
                    )}
                  </div>
                )}
              </div>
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

/** ContentFields 是“显示方式”里管内容字段的那个块：内容是 JSON 时，可以只显示选中的字段，或者把选中的去掉。
 *  字段从当前列表里的消息的预览自动收集（保留出现的先后），也允许手敲（回车加一个）。 */
function ContentFields({ mode, pick, previews, onChange }: { mode: 'off' | 'pick' | 'hide'; pick: readonly string[]; previews: string[]; onChange: (mode: 'off' | 'pick' | 'hide', list: string[]) => void }) {
  // 从预览里收集字段：最新的 200 条里出现过的路径，按出现的先后
  const known = useMemo(() => {
    const seen: string[] = []
    const has = new Set<string>()
    const add = (p: string) => {
      if (!has.has(p)) {
        has.add(p)
        seen.push(p)
      }
    }
    for (const raw of previews) {
      const t = raw.trim()
      if (t[0] !== '{') continue
      let root: unknown
      try {
        root = JSON.parse(t)
      } catch {
        continue
      }
      const walk = (v: unknown, prefix: string, depth: number) => {
        if (depth > 4) return
        if (v === null || typeof v !== 'object') return
        const isArray = Array.isArray(v)
        for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
          const path = isArray ? `${prefix}[]` : prefix === '' ? k : `${prefix}.${k}`
          add(path)
          walk(val, path, depth + 1)
        }
      }
      walk(root, '', 0)
      if (seen.length >= 120) break
    }
    return seen
  }, [previews])

  const [typing, setTyping] = useState('')
  const toggle = (path: string) => {
    const next = pick.includes(path) ? pick.filter((x) => x !== path) : [...pick, path]
    // 勾选、取消勾选都不改模式；模式只由上面那个下拉框决定。一个都没勾时不起过滤作用
    onChange(mode, next)
  }
  return (
    <div className="content-fields">
      <div className="settings-sub-title">内容里的字段</div>
      <div className="settings-row">
        <Select className="input input-sm" value={mode} onChange={(v) => onChange(v as 'off' | 'pick' | 'hide', [...pick])}>
          <option value="off">不过滤</option>
          <option value="pick">只显示选中的</option>
          <option value="hide">排除选中的</option>
        </Select>
        <span className="muted small nowrap">{mode === 'off' ? '内容是 JSON 时可以按字段筛' : pick.length > 0 ? `已选 ${pick.length} 个` : '在下面勾选字段'}</span>
        {pick.length > 0 && <IconButton icon="broom" title="清空选中的字段" onClick={() => onChange('off', [])} />}
      </div>
      {mode !== 'off' && (
        <>
          <div className="content-fields-list">
            {known.length === 0 && <div className="muted small">当前消息的内容不是 JSON，或者还没有消息。</div>}
            {known.map((p) => (
              <label key={p} className={'field-pick' + (pick.includes(p) ? ' is-on' : '')} title={p}>
                <input type="checkbox" checked={pick.includes(p)} onChange={() => toggle(p)} />
                <span className="mono ellipsis">{p}</span>
              </label>
            ))}
          </div>
          <input
            className="input input-sm content-fields-input"
            placeholder="字段路径，回车加上"
            value={typing}
            onChange={(e) => setTyping(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && typing.trim() !== '') {
                toggle(typing.trim())
                setTyping('')
              }
              if (e.key === 'Escape') setTyping('')
            }}
          />
        </>
      )}
    </div>
  )
}
