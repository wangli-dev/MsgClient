// 统计面板：图表在上面，字段树在下面，同一页不用切换。勾上哪个字段就自动统计，数值字段直接画进图表。
// 先从最近的一些消息里列出字段（这一步很轻），勾选之后才去解析最多几千条消息。点字段名可以展开它的明细。
// 字段清单是一棵树（2026-12-10 用户）：公共的前缀只在上一级写一次，每一层有缩进线，数组标出来，隔行铺斑马纹，
// 顶层分组之间有分隔线，鼠标停在一个分组上整组高亮；配了翻译规范的字段后面跟着中文名。
import { Fragment, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { chartTheme, fmtValue, MAX_CHART_SERIES, withAlpha, type ChartSeries, type ChartTheme } from '../chart'
import { errMsg, svc } from '../api'
import { fmtNum, fmtTime } from '../format'
import { LEVEL_COLORS, levelVar } from '../palette'
import { useStore } from '../store'
import { type FieldInfo, type FieldPoint, type FieldStat, type NodeInfo, type TopicSpec, type TopicStats, type TransField } from '../types'
import { Icon } from './Icon'
import { TrendChart } from './TrendChart'
import { Button, IconButton, SegTabs, Select } from './ui'

interface Props {
  connId: string
  /** 选中的主题，为空时显示提示。 */
  node: NodeInfo | null
  /** 用户在消息详情里点了“统计这个字段”时要统计的字段路径。每次换一个新值都会触发一次统计。 */
  want: { path: string; nonce: number } | null
  /** 最上面一行左边的页签（详情、统计）和右边的操作（导出、收起这一列），由外面给，和“最近多少条”排在同一行。 */
  head?: ReactNode
  tail?: ReactNode
}

/** 一次最多统计多少条消息的几个档位。写成文本是为了用在分段按钮上。 */
const RANGES = ['500', '2000', '5000'] as const
type Range = (typeof RANGES)[number]

/** 一个主题上次选了哪些字段、看的是多少条、图表里画了哪些。存在本机，下次切回来还是原样。 */
interface StatsPref {
  picked: string[]
  range: Range
  /** 画在图表里的字段：字段路径到它占用的颜色槽位。 */
  series: Record<string, number>
  /** 用户从图表里去掉的数值字段，勾选之后不再自动画回去。 */
  off: string[]
}

/** 统计偏好的保存位置。按连接存，里面按主题编号分。 */
function prefsKey(connId: string): string {
  return `msgclient.stats.${connId}`
}

/** 取出一个主题上次的统计偏好，没有时返回空。 */
function readPref(connId: string, nodeId: number): StatsPref | null {
  try {
    const all = JSON.parse(localStorage.getItem(prefsKey(connId)) ?? '{}') as Record<string, StatsPref>
    const p = all[String(nodeId)]
    if (!p || !Array.isArray(p.picked) || !RANGES.includes(p.range)) return null
    return { picked: p.picked, range: p.range, series: p.series ?? {}, off: Array.isArray(p.off) ? p.off : [] }
  } catch {
    return null
  }
}

/** 记下一个主题的统计偏好。 */
function writePref(connId: string, nodeId: number, p: StatsPref): void {
  try {
    const key = prefsKey(connId)
    const all = JSON.parse(localStorage.getItem(key) ?? '{}') as Record<string, StatsPref>
    all[String(nodeId)] = p
    localStorage.setItem(key, JSON.stringify(all))
  } catch {
    // 本机存不下（隐私模式、空间满了）就算了，不影响统计本身
  }
}

/** 已经算过的结果，按连接、主题、条数和字段区分。切到别处再切回来时直接拿这份，不用重算。 */
const statsCache = new Map<string, TopicStats>()

/** 这份缓存最多留几份结果。一份结果里有几千个数据点，主题多、来回切的时候会越攒越多，超了就把最早算的那几份丢掉 */
const STATS_CACHE_MAX = 24

/** 缓存用的键：字段顺序不影响结果，排一下再拼。 */
function cacheKey(connId: string, nodeId: number, range: Range, fields: string[]): string {
  return `${connId}|${nodeId}|${range}|${[...fields].sort().join(',')}`
}

/** 找一个空着的颜色槽位。已经在图表里的字段保持原来的颜色。 */
function freeSlot(series: Record<string, number>): number {
  const used = new Set(Object.values(series))
  let slot = 0
  while (used.has(slot)) slot++
  return slot
}

/** 把字段路径拆成一级一级的键名，数组的元素单独记作 []。和桌面端 splitPath 是同一种拆法。
 *  键名本身带点的时候拆不准，这种键很少见，只影响显示。 */
function splitFieldPath(path: string): string[] {
  const out: string[] = []
  let start = 0
  for (let i = 0; i < path.length; ) {
    if (path[i] === '.') {
      if (i > start) out.push(path.slice(start, i))
      i++
      start = i
    } else if (path[i] === '[' && path[i + 1] === ']') {
      if (i > start) out.push(path.slice(start, i))
      out.push('[]')
      i += 2
      start = i
    } else {
      i++
    }
  }
  if (start < path.length) out.push(path.slice(start))
  return out
}

/** FieldNode 是字段树上的一个节点：JSON 里的一层（或者清单里的一个字段）。 */
interface FieldNode {
  /** 到这一级为止的路径（不含数组的记号），顶层是空串。只在树里认祖先和后代用。 */
  path: string
  /** 这一级的键名。 */
  name: string
  /** 这一级是数组。 */
  array: boolean
  /** 清单里就是这个字段的那一项：这一级自己是基本值（或者是基本值组成的数组）。 */
  leaf: FieldInfo | null
  kids: FieldNode[]
  /** 连它自己带所有下级，一共几个可以统计的字段。 */
  total: number
}

/** 新建一个节点。 */
function fieldNode(path: string, name: string): FieldNode {
  return { path, name, array: false, leaf: null, kids: [], total: 0 }
}

/** buildFieldTree 把平铺的字段清单拼成一棵树：按路径一级一级挂下去，`键名[]` 并进那个键名（标成数组）。
 *  清单是按路径排好序的，所以兄弟的先后就是字母顺序。 */
function buildFieldTree(list: FieldInfo[]): FieldNode {
  const root = fieldNode('', '')
  for (const f of list) {
    if (f.path === '$') {
      root.leaf = f
      continue
    }
    const segs = splitFieldPath(f.path)
    let node = root
    let i = 0
    // 载荷本身是数组时，所有的字段都在最外面一层 [] 底下：记在根上
    if (segs[0] === '$') {
      root.array = true
      i = 2
    }
    for (; i < segs.length; i++) {
      const seg = segs[i]
      if (seg === '[]') {
        node.array = true
        continue
      }
      let kid = node.kids.find((k) => k.name === seg)
      if (!kid) {
        kid = fieldNode(node.path === '' ? seg : node.path + '.' + seg, seg)
        node.kids.push(kid)
      }
      node = kid
    }
    node.leaf = f
  }
  // 每个节点名下有几个字段：从下往上数
  const count = (n: FieldNode): number => {
    n.total = (n.leaf ? 1 : 0) + n.kids.reduce((sum, k) => sum + count(k), 0)
    return n.total
  }
  count(root)
  return root
}

/** 字段名的排序（2026-12-11 用户：统计支持按字段名称排序）：default 是清单本来的顺序（按路径），az、za 是按名称升序、降序。 */
type FieldSort = 'default' | 'az' | 'za'

/** 比较两个字段名：不分大小写，数字按数值比（item2 排在 item10 前面）；读起来一样时按原文字节序，保证结果稳定。 */
function compareNames(a: string, b: string): number {
  const c = a.localeCompare(b, 'en', { numeric: true, sensitivity: 'base' })
  return c !== 0 ? c : a < b ? -1 : a > b ? 1 : 0
}

/** sortTree 把每一层里的字段按名称排好：只换同一层里的先后，层级不变。 */
function sortTree(root: FieldNode, sort: FieldSort): FieldNode {
  if (sort === 'default') return root
  const walk = (n: FieldNode): FieldNode => ({ ...n, kids: n.kids.map(walk).sort((a, b) => (sort === 'za' ? -compareNames(a.name, b.name) : compareNames(a.name, b.name))) })
  return walk(root)
}

/** VRow 是画出来的一行：树上的哪个节点、在第几层、属于第几个顶层分组。
 *  chips 是同行展示时排在这一行里的叶子字段（这个节点的子字段里没有下级的那些）；bare 为真时这一行只有横排、不写名字（根那一行）。 */
interface VRow {
  node: FieldNode
  depth: number
  top: number
  chips?: FieldNode[]
  bare?: boolean
  /** 逐行模式里对象/数组的收尾那一行（照格式化视图的样子） */
  close?: boolean
  /** 这一行的括号用第几种层级色：同一层的兄弟容器按先后轮换（2026-12-12 用户：同等级的括号也用不同颜色） */
  tone?: number
  /** 从外到内每条缩进线的颜色序号 */
  tones?: number[]
}

/** flattenTree 按展开的状态把树摊成一行一行。open 为真时不管收没收起全部列出来（过滤字段的时候用）。
 *  flat 为真时同行展示：一个节点的叶子字段排在它自己那一行的横排里（见 VRow.chips），只有还带下级的子节点各自成行。
 *  flat 为假时逐行展示，照详情“格式化”视图的样子：最外面一层也画出来（{ 或 [ 开头、} 或 ] 收尾），
 *  每一级每个字段各占一行——叶子字段也要有自己的行，不然第二级展不开（2026-12-11 用户）。 */
function flattenTree(root: FieldNode, closed: Set<string>, open: boolean, flat: boolean): VRow[] {
  const out: VRow[] = []
  // 一个节点名下的叶子字段。收起了的节点连横排一起收；只有叶子字段的节点没有可点的箭头，横排就一直留着
  const chipsOf = (n: FieldNode): FieldNode[] => {
    if (!flat) return []
    const hasBranch = n.kids.some((k) => k.kids.length > 0)
    if (hasBranch && !open && closed.has(n.path)) return []
    return n.kids.filter((k) => k.kids.length === 0)
  }
  // 颜色按“层 + 同一层里兄弟容器的序号”轮换：同级的容器颜色各不相同，缩进线跟着它上面的容器走
  if (flat) {
    const base = root.leaf || root.array ? 1 : 0
    if (root.leaf || root.array) out.push({ node: root, depth: 0, top: 0, chips: chipsOf(root), tone: 0, tones: [] })
    else if (chipsOf(root).length > 0) out.push({ node: root, depth: 0, top: 0, chips: chipsOf(root), bare: true, tone: 0, tones: [] })
    const walk = (n: FieldNode, depth: number, top: number, guideTones: number[], sib: number) => {
      const tone = (depth + sib) % LEVEL_COLORS
      out.push({ node: n, depth, top, chips: chipsOf(n), tone, tones: guideTones })
      if (!(open || !closed.has(n.path))) return
      const childTones = [...guideTones, tone]
      let cs = 0
      for (const k of n.kids) if (k.kids.length > 0) walk(k, depth + 1, top, childTones, cs++)
    }
    let sib = 0
    root.kids.forEach((k, i) => {
      if (k.kids.length === 0) return
      walk(k, base, base + i, base >= 1 ? [0] : [], sib++)
    })
    return out
  }
  // 逐行：最外面一层一行，子字段各一行，收尾一行
  out.push({ node: root, depth: 0, top: 0, tone: 0, tones: [] })
  const walk = (n: FieldNode, depth: number, top: number, guideTones: number[], sib: number) => {
    const tone = (depth + sib) % LEVEL_COLORS
    out.push({ node: n, depth, top, tone, tones: guideTones })
    if (!(open || !closed.has(n.path))) return
    const childTones = [...guideTones, tone]
    let cs = 0
    n.kids.forEach((k) => walk(k, depth + 1, top, childTones, k.kids.length > 0 ? cs++ : cs))
    if (n.kids.length > 0) out.push({ node: n, depth, top, close: true, tone, tones: guideTones })
  }
  let sib = 0
  root.kids.forEach((k, i) => walk(k, 1, 1 + i, [0], k.kids.length > 0 ? sib++ : sib))
  if (root.kids.length > 0) out.push({ node: root, depth: 0, top: 0, close: true, tone: 0, tones: [] })
  return out
}

/** 一个节点名下所有的字段路径（它自己是基本值时也算一个）。 */
function leafPaths(n: FieldNode, out: string[] = []): string[] {
  if (n.leaf) out.push(n.leaf.path)
  for (const k of n.kids) leafPaths(k, out)
  return out
}

/** 某个字段的所有上级在树里的路径（不含数组的记号）。展开它所在的位置时用。 */
function ancestorsOf(path: string): string[] {
  const out: string[] = []
  let cur = ''
  for (const seg of splitFieldPath(path)) {
    if (seg === '$') continue
    if (seg === '[]') continue
    cur = cur === '' ? seg : cur + '.' + seg
    out.push(cur)
  }
  out.pop()
  return out
}

/** JsonValue 照格式化视图的样子写一个字段的最新值：字符串带引号、按类型着色，太长的截短（完整值在提示里）。 */
function JsonValue({ info }: { info: FieldInfo }) {
  const t = (info.types ?? [])[0]
  const cls = t === 'number' ? 'j-number' : t === 'bool' ? 'j-bool' : t === 'null' ? 'j-null' : 'j-string'
  let text = info.sample ?? ''
  if (t === 'string') text = '"' + text + '"'
  if (text.length > 60) text = text.slice(0, 60) + '…'
  return (
    <span className={cls + ' frow-json-val'} title={info.sample || '(空)'}>
      {text === '' ? '(空)' : text}
    </span>
  )
}

/** 类型徽标：一个字母（number→N、string→S），title 里有全称。 */
function TypeTags({ types }: { types: string[] | null | undefined }) {
  return (
    <span className="stat-types">
      {(types ?? []).map((t) => (
        <span key={t} className={'tag' + (t === 'number' ? ' tag-num' : '')} title={t}>
          {t === 'number' ? 'N' : t === 'string' ? 'S' : t === 'bool' ? 'B' : t === 'object' ? 'O' : t === 'null' ? '∅' : t[0].toUpperCase()}
        </span>
      ))}
    </span>
  )
}

/** StatsPanel 统计一个主题（含它的下级）的历史消息里，用户选中的 JSON 字段。 */
export function StatsPanel({ connId, node, want, head, tail }: Props) {
  const theme = useStore((s) => s.theme)
  const toast = useStore((s) => s.toast)
  const markStats = useStore((s) => s.markStats)
  const specStamp = useStore((s) => s.specStamp)
  const [schema, setSchema] = useState<FieldInfo[] | null>(null)
  const [overflow, setOverflow] = useState(false)
  const [loadingSchema, setLoadingSchema] = useState(false)
  // 勾选的字段路径
  const [picked, setPicked] = useState<string[]>([])
  const [query, setQuery] = useState('')
  const [range, setRange] = useState<Range>('2000')
  const [stats, setStats] = useState<TopicStats | null>(null)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  // 画在图表里的字段：字段路径到它占用的颜色槽位。槽位分配之后不变，去掉一个字段不会让别的字段换颜色。
  const [series, setSeries] = useState<Record<string, number>>({})
  // 用户从图表里拿掉的数值字段：之后勾着它也不再自动画上去，除非用户再点“画到图表”
  const [offChart, setOffChart] = useState<string[]>([])
  // 展开着明细的那个字段，空串表示都收着
  const [detail, setDetail] = useState('')
  // 字段树里收起来的那些节点（按路径记）
  const [closed, setClosed] = useState<Set<string>>(() => new Set())
  // 鼠标正停在哪个分组上（它的路径）：名下的字段整组高亮
  const [hover, setHover] = useState('')
  // 同一个对象里的字段一行展示多个（2026-12-11 用户）：开着时树枝节点名下只有叶子字段的不再一层一个，
  // 叶子排成一横排、放不下折行。默认开着，不要的可以关
  const [flat, setFlat] = useState(() => localStorage.getItem('msgclient.statsFlat') !== '0')
  // 字段名的中文翻译显不显示（2026-12-11 用户）。默认显示
  const [showTrans, setShowTrans] = useState(() => localStorage.getItem('msgclient.statsTrans') !== '0')
  // 字段名怎么排（2026-12-11 用户）：清单本来的顺序、按名称升序、降序。记在本机
  const [sort, setSort] = useState<FieldSort>(() => {
    const v = localStorage.getItem('msgclient.statsSort')
    return v === 'az' || v === 'za' ? v : 'default'
  })
  const pickSort = (v: string) => {
    const next = v === 'az' || v === 'za' ? v : 'default'
    setSort(next)
    try {
      localStorage.setItem('msgclient.statsSort', next)
    } catch {
      // 存不下就算了
    }
  }
  // 这个主题名下的字段在翻译规范里的中文名和取值对照
  const [spec, setSpec] = useState<TopicSpec | null>(null)
  // 图表显示与否。收起图表可以把高度让给下面的字段清单
  const [chartOn, setChartOn] = useState(true)
  // 画图区域的高度。右栏比较矮时（窗口小、发布抽屉开着）把图表压矮，给下面的字段清单至少留出五行
  const panelRef = useRef<HTMLDivElement>(null)
  const [plotH, setPlotH] = useState(120)

  const nodeId = node?.id ?? 0

  useEffect(() => {
    const el = panelRef.current
    if (!el) return
    const fit = () => {
      // 上面两栏（条数、勾选）的实际高度，加上图表自己的读数栏、横轴和留白
      const bars = (el.querySelector('.stats-bar')?.clientHeight ?? 0) + (el.querySelector('.stats-pick')?.clientHeight ?? 0)
      const want = Math.round(el.clientHeight - bars - 55 - 130)
      setPlotH((old) => (old === want ? old : Math.min(120, Math.max(56, want))))
    }
    const ob = new ResizeObserver(fit)
    ob.observe(el)
    fit()
    return () => ob.disconnect()
  }, [])

  /** 读一遍最近的消息，列出里面有哪些字段。只看最近的三百条，很轻。 */
  const loadSchema = async () => {
    setLoadingSchema(true)
    try {
      const [list, tooMany] = await svc.FieldSchema(connId, nodeId)
      setSchema(list ?? [])
      setOverflow(!!tooMany)
    } catch (e) {
      // 连接关了的时候会走到这里，页签随即被收起
      if (useStore.getState().tabs.includes(connId)) toast(`读取字段失败：${errMsg(e)}`, 'error')
    } finally {
      setLoadingSchema(false)
    }
  }

  // 换了主题就换成那个主题上次的字段和结果，没有记录时从空白的字段清单开始
  useEffect(() => {
    setSchema(null)
    setStats(null)
    setError('')
    setQuery('')
    setDetail('')
    setOffChart([])
    setClosed(new Set())
    setHover('')
    if (!nodeId) {
      setPicked([])
      setSeries({})
      return
    }
    const saved = readPref(connId, nodeId)
    setPicked(saved?.picked ?? [])
    setRange(saved?.range ?? '2000')
    setSeries(saved?.series ?? {})
    setOffChart(saved?.off ?? [])
    // 之前算过同样的字段和条数：结果直接放回去，切回来不用重算
    if (saved && saved.picked.length > 0) {
      const hit = statsCache.get(cacheKey(connId, nodeId, saved.range, saved.picked))
      if (hit) setStats(hit)
    }
    let cancelled = false
    setLoadingSchema(true)
    svc.FieldSchema(connId, nodeId)
      .then(([list, tooMany]) => {
        if (cancelled) return
        setSchema(list ?? [])
        setOverflow(!!tooMany)
      })
      .catch(() => undefined)
      .finally(() => {
        if (!cancelled) setLoadingSchema(false)
      })
    return () => {
      cancelled = true
    }
  }, [connId, nodeId])

  // 这个主题名下用到的翻译（几类消息的字段合在一起），给字段树标中文名、给取值的分布标含义。规范库变了就重取
  useEffect(() => {
    let cancelled = false
    setSpec(null)
    if (!nodeId) return
    svc.NodeSpec(connId, nodeId)
      .then((got) => {
        if (!cancelled) setSpec(got ?? null)
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [connId, nodeId, specStamp])
  const names = spec?.fields ?? null

  /** 统计勾选的字段。which、rangeOverride 用于指定字段和条数（为空用现在勾选的）；fresh 为真时不用缓存，重新算一遍。
   * 之前算过一样的就不重算。 */
  const start = async (which?: string[], rangeOverride?: Range, fresh = false) => {
    const fields = which ?? picked
    if (!nodeId || fields.length === 0) return
    const useRange = rangeOverride ?? range
    const key = cacheKey(connId, nodeId, useRange, fields)
    const hit = fresh ? undefined : statsCache.get(key)
    if (hit) {
      setStats(hit)
      setError('')
      markStats(`${connId}:${nodeId}`, true)
      return
    }
    setLoading(true)
    try {
      const st = await svc.TopicStats(connId, nodeId, fields, Number(useRange))
      statsCache.set(key, st)
      for (const old of statsCache.keys()) {
        if (statsCache.size <= STATS_CACHE_MAX) break
        statsCache.delete(old)
      }
      setStats(st)
      setError('')
      markStats(`${connId}:${nodeId}`, true)
    } catch (e) {
      setError(errMsg(e))
      markStats(`${connId}:${nodeId}`, false)
    } finally {
      setLoading(false)
    }
  }

  // 勾选、条数变了就自动统计（停一下再算，连续勾好几个只算一次）
  useEffect(() => {
    if (!nodeId) return
    if (picked.length === 0) {
      setStats(null)
      markStats(`${connId}:${nodeId}`, false)
      return
    }
    const t = window.setTimeout(() => void start(), 300)
    return () => window.clearTimeout(t)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [picked, range, nodeId])

  // 统计结果出来之后，勾选的数值字段自动画进图表（最多 MAX_CHART_SERIES 条）；不再勾选的从图表里去掉
  useEffect(() => {
    if (!stats) return
    setSeries((old) => {
      const next: Record<string, number> = {}
      for (const [p, slot] of Object.entries(old)) if (picked.includes(p)) next[p] = slot
      for (const f of fields) {
        if (Object.keys(next).length >= MAX_CHART_SERIES) break
        if (!f.isNum || !(f.points?.length) || !picked.includes(f.path)) continue
        if (next[f.path] !== undefined || offChart.includes(f.path)) continue
        next[f.path] = freeSlot(next)
      }
      const same = Object.keys(next).length === Object.keys(old).length && Object.entries(next).every(([p, slot]) => old[p] === slot)
      return same ? old : next
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stats, picked, offChart])

  // 勾了什么、看多少条、图表里画哪些，都记在本机；切到别的主题再回来还是原样
  useEffect(() => {
    if (!nodeId) return
    writePref(connId, nodeId, { picked, range, series, off: offChart })
  }, [connId, nodeId, picked, range, series, offChart])

  // 用户在消息详情里点了“统计这个字段”。字段清单还没读回来时先等着，不然会把“清单还是空的”当成“没有这个字段”
  const wantPath = want?.path ?? ''
  const wantNonce = want?.nonce ?? 0
  // 已经处理过的要求：清单之后再刷新，不要重复处理
  const handled = useRef('')
  useEffect(() => {
    if (!want || !nodeId || schema === null) return
    const key = `${wantNonce}:${nodeId}`
    if (handled.current === key) return
    handled.current = key
    // 选的是一个还有下级的字段时，把它下面的字段都算上
    const exact = (schema ?? []).some((f) => f.path === want.path)
    const paths = exact ? [want.path] : (schema ?? []).map((f) => f.path).filter((p) => p.startsWith(want.path + '.') || p.startsWith(want.path + '[]'))
    if (paths.length === 0) {
      toast(`最近的消息里没有字段 ${want.path}`, 'error')
      return
    }
    setDetail(exact ? want.path : '')
    setPicked(paths)
    setStats(null)
    // 把它所在的位置在树里展开，不然勾上了也看不见它在哪
    setClosed((old) => {
      const next = new Set(old)
      for (const a of ancestorsOf(want.path)) next.delete(a)
      return next
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wantNonce, wantPath, nodeId, schema])

  const fields = (stats?.fields ?? []) as FieldStat[]
  // 统计结果里已经没有的字段，不在图表里
  const chosen = Object.entries(series).filter(([path]) => fields.some((f) => f.path === path))

  const colors = chartTheme(theme)
  const lines: ChartSeries[] = chosen
    .sort((a, b) => a[1] - b[1])
    .map(([path, slot]) => ({ label: path, slot, points: (fields.find((f) => f.path === path)?.points ?? []) as FieldPoint[] }))

  /** 把一个数值字段画到图表里，或者从图表里去掉。 */
  const toggleChart = (path: string) => {
    if (series[path] !== undefined) {
      setSeries((old) => {
        const next = { ...old }
        delete next[path]
        return next
      })
      setOffChart((old) => (old.includes(path) ? old : [...old, path]))
      return
    }
    if (Object.keys(series).length >= MAX_CHART_SERIES) {
      toast(`图表里最多同时画 ${MAX_CHART_SERIES} 条线，先去掉一条再添加`, 'error')
      return
    }
    setSeries((old) => ({ ...old, [path]: freeSlot(old) }))
    setOffChart((old) => old.filter((p) => p !== path))
  }

  const all = schema ?? []
  const q = query.trim().toLowerCase()
  // 过滤时只留路径或者中文名里带着关键字的字段；树按留下的字段重新拼，并且全部展开，命中的字段一眼都能看到
  const shownFields = useMemo(
    () => all.filter((f) => q === '' || f.path.toLowerCase().includes(q) || (names?.[f.path]?.name ?? '').toLowerCase().includes(q)),
    [all, q, names],
  )
  // 字段树
  const tree = useMemo(() => sortTree(buildFieldTree(q === '' ? all : shownFields), sort), [all, shownFields, q, sort])
  const rows = useMemo(() => flattenTree(tree, closed, q !== '', flat), [tree, closed, q, flat])
  const pickedSet = useMemo(() => new Set(picked), [picked])
  const numericCount = fields.filter((f) => f.isNum && (f.points?.length ?? 0)).length

  /** 勾选或者取消一组字段。on 为 true 是全部勾上。 */
  const setMany = (paths: string[], on: boolean) => {
    setPicked((old) => {
      const next = new Set(old)
      for (const p of paths) {
        if (on) next.add(p)
        else next.delete(p)
      }
      return [...next]
    })
  }
  const toggleNode = (n: FieldNode, on: boolean) => setMany(leafPaths(n), on)
  const toggleDetail = (path: string) => setDetail((d) => (d === path ? '' : path))
  const toggleOpen = (path: string) => setClosed((old) => {
    const next = new Set(old)
    if (!next.delete(path)) next.add(path)
    return next
  })
  const setAllOpen = (open: boolean) => setClosed(open ? new Set() : new Set(tree.kids.map((k) => k.path).filter((p) => p !== '')))
  /** 切“同行展示”“显示翻译”，选择记在本机。 */
  const setFlatPref = (on: boolean) => {
    setFlat(on)
    try {
      localStorage.setItem('msgclient.statsFlat', on ? '1' : '0')
    } catch {
      // 存不下就算了
    }
  }
  const setShowTransPref = (on: boolean) => {
    setShowTrans(on)
    try {
      localStorage.setItem('msgclient.statsTrans', on ? '1' : '0')
    } catch {
      // 存不下就算了
    }
  }

  const note = loadingSchema && schema === null ? '正在读取最近消息里的字段…' : error ? `统计失败：${error}` : null
  const resultNote =
    stats && stats.messages === 0
      ? '这个主题名下还没有消息。'
      : stats && stats.parsed === 0
        ? '这些消息的内容都不是 JSON，没有可以统计的字段。'
        : stats && fields.length > 0 && fields.every((f) => f.count === 0)
          ? '勾选的字段在这些消息里一次都没有出现。换一批字段试试。'
          : ''

  /** 一个字段的明细：统计结果里有就列次数、范围、取值分布，没有就只说最近的出现情况。 */
  const detailOf = (path: string) => {
    const f = fields.find((x) => x.path === path)
    const trans = names?.[path]
    if (f) return <FieldRow field={f} trans={trans} parsed={stats?.parsed ?? 0} slot={series[f.path]} colors={colors} onChart={() => toggleChart(f.path)} />
    const info = all.find((x) => x.path === path)
    if (!info) return null
    return <div className="muted small stat-detail-empty">勾选之后才会统计它在所选条数里的情况。最近的消息里它出现了 {fmtNum(info.count)} 次，最新一次的值：{info.sample || '(空)'}。</div>
  }

  /** 鼠标离开一行：不再高亮分组。 */
  const leaveHover = () => setHover('')
  /** 一个节点是不是正停在的那个分组的成员（或者就是它自己）。 */
  const inHover = (path: string) => hover !== '' && (path === hover || path.startsWith(hover + '.'))

  return (
    <div className="stats-panel" ref={panelRef}>
      <div className="stats-bar">
        {head}
        <span className="muted small nowrap">最近</span>
        <SegTabs<Range> value={range} onChange={setRange} items={RANGES.map((r) => ({ value: r, label: `${fmtNum(Number(r))} 条` }))} />
        <span className="muted small">消息</span>
        {stats && stats.messages > 0 && (
          <span className="panel-meta muted ellipsis" title={stats.messages >= stats.limit ? '历史消息太多时只统计最新的一部分' : undefined}>
            共 {fmtNum(stats.messages)} 条 · {fmtTime(stats.from)} – {fmtTime(stats.to)}
          </span>
        )}
        <span className="spacer" />
        {loading && <span className="muted small nowrap">统计中…</span>}
        {lines.length > 0 && (
          <IconButton icon="chart" active={!chartOn} title={chartOn ? '收起图表，把高度让给字段清单' : '显示图表'} onClick={() => setChartOn((o) => !o)} />
        )}
        {picked.length > 0 && <IconButton icon="refresh" title="用现在的历史消息重新统计一次（不用之前算过的结果）" disabled={loading} onClick={() => void start(undefined, undefined, true)} />}
        {tail}
      </div>

      {chartOn &&
        (lines.length > 0 ? (
          <div className="stats-chart">
            <TrendChart series={lines} theme={theme} plotHeight={plotH} />
          </div>
        ) : (
          numericCount > 0 && <div className="stats-hint small muted">勾选的数值字段会画成随时间变化的折线，最多同时画 {MAX_CHART_SERIES} 条；在字段的明细里可以换。</div>
        ))}
      {error && <div className="err-text small stats-note">统计失败：{error}</div>}
      {resultNote && <div className="empty small stats-note">{resultNote}</div>}

      {nodeId && (
        <>
          <div className="stats-pick">
            <span className="stats-pick-count">
              已选 <b>{picked.length}</b> 个字段
            </span>
            <Button onClick={() => setMany(all.filter((f) => (f.types ?? []).includes('number')).map((f) => f.path), true)}>数值字段</Button>
            <Button onClick={() => setMany(all.map((f) => f.path), true)}>全部字段</Button>
            <IconButton icon="broom" title="清空勾选" disabled={picked.length === 0} onClick={() => setPicked([])} />
            <i className="pick-sep" />
            {/* 显示方式的一组挨在一起（2026-12-11 用户：换行展示的按钮要在一起，不要两边对齐）：
                逐行/同行做成带字的切换，翻译也是带字的开关，后面跟着全部展开、收起、重新列 */}
            <SegTabs<'row' | 'flat'>
              value={flat ? 'flat' : 'row'}
              onChange={(v) => setFlatPref(v === 'flat')}
              items={[
                { value: 'row', label: '逐行', title: '一个字段一行，按层级缩进（上一版的样式）' },
                { value: 'flat', label: '同行', title: '同一个对象下的字段一行排多个，放不下折行' },
              ]}
            />
            <Button icon="translate" active={showTrans} title="显示字段名的中文翻译（来自翻译规范）" onClick={() => setShowTransPref(!showTrans)}>
              翻译
            </Button>
            <Select className="input input-sm stats-sort" title="字段名排序：按清单本来的顺序，或者按名称升序、降序。只换同一层里字段的先后" value={sort} onChange={pickSort}>
              <option value="default">不排序</option>
              <option value="az">A→Z</option>
              <option value="za">Z→A</option>
            </Select>
            {q === '' && (
              <>
                <IconButton icon="unfold" title="全部展开" onClick={() => setAllOpen(true)} />
                <IconButton icon="fold" title="只留最上面一层" onClick={() => setAllOpen(false)} />
              </>
            )}
            <IconButton icon="refresh" title="用现在的消息重新列一遍字段" disabled={loadingSchema} onClick={() => void loadSchema()} />
            <div className="inline-filter">
              <Icon name="search" size={13} />
              <input className="input" placeholder="过滤字段或中文名…" value={query} onChange={(e) => setQuery(e.target.value)} />
              {query && <IconButton icon="close" title="清除" onClick={() => setQuery('')} />}
            </div>
          </div>
          <div className="stats-body">
            {note && <div className="empty small stats-pad">{note}</div>}
            {!note && schema !== null && shownFields.length === 0 && <div className="empty small stats-pad">{all.length === 0 ? '最近的消息里没有可以统计的字段。' : '没有匹配的字段'}</div>}
            {!note && q === '' && all.length > 0 && (
              <div className="stats-legend muted small">
                <span>共 {all.length} 个字段</span>
                {names && Object.keys(names).length > 0 && <span>· 中文名来自翻译规范{spec?.specs?.length ? `（${spec.specs.join('、')}）` : ''}</span>}
                <span>· 点字段名看明细</span>
              </div>
            )}
            {!note && (
              <div className="ftree" onMouseLeave={leaveHover}>
                {rows.map(({ node: n, depth, top, chips = [], bare, close, tone = 0, tones = [] }, i) => {
                  // 同行展示：这个节点的叶子字段排在它这一行的横排里（chips）；bare 的那一行只有横排（根名下的顶层字段）
                  const flatHere = chips.length > 0
                  const branches = flat ? n.kids.filter((k) => k.kids.length > 0) : n.kids
                  const kin = inHover(n.path)
                  const kinHead = kin && n.path === hover
                  const mine = n.leaf ? pickedSet.has(n.leaf.path) : false
                  const mineCount = leafPaths(n).filter((p) => pickedSet.has(p)).length
                  const on = mineCount > 0
                  const tname = n.leaf ? names?.[n.leaf.path]?.name : names?.[n.path + (n.array ? '[]' : '')]?.name
                  const closedHere = branches.length > 0 && closed.has(n.path)
                  const branchTotal = branches.reduce((sum, k) => sum + k.total, 0)
                  const isRoot = n.path === ''
                  const topDepth = flat ? (tree.leaf || tree.array ? 1 : 0) : 1
                  return (
                    <Fragment key={(close ? 'c:' : '') + (n.path || '$')}>
                      <div
                        className={
                          'frow' +
                          (i % 2 === 1 && !flatHere ? ' is-odd' : '') +
                          (on ? ' is-on' : '') +
                          (kin ? ' is-kin' : '') +
                          (kinHead ? ' is-kin-head' : '') +
                          (top > 0 && depth === topDepth ? ' is-top' : '') +
                          (n.leaf && detail === n.leaf.path ? ' is-detail' : '') +
                          (flatHere ? ' is-flat' : '') +
                          (!flat ? ' is-json' : '') +
                          (close ? ' is-brace' : '')
                        }
                        style={{ '--depth': depth } as CSSProperties}
                        data-path={n.leaf ? n.leaf.path : n.path}
                        title={close || bare ? undefined : n.leaf ? `${n.leaf.path}\n最近的消息里出现 ${fmtNum(n.leaf.count)} 次，最新一次的值：${n.leaf.sample || '(空)'}\n点字段名看明细` : n.path}
                        onMouseEnter={() => {
                          if (bare || close) return
                          if (n.kids.length > 0) setHover(n.path)
                          else if (!inHover(n.path)) setHover('')
                        }}
                      >
                        {!bare && (
                          <>
                            {/* 缩进线：每深一层一条，竖着贯穿这一行，上下行连起来。正停在的分组那一条用强调色。
                                同行模式再多画一条“自己这一层”的线：它和字段块左边那条线、子对象行里代表本层的线是同一条竖线 */}
                            <span className="frow-guides" aria-hidden="true">
                              {Array.from({ length: flat ? depth + 1 : depth }, (_, d) => (
                                <i key={d} className={kin && d + 1 === hover.split('.').length ? 'is-group' : ''} style={{ left: 16 + d * 24, background: kin && d + 1 === hover.split('.').length ? undefined : levelVar(d < tones.length ? tones[d] : tone) }} />
                              ))}
                            </span>
                            {!close && (
                              <>
                                <button
                                  type="button"
                                  className={'frow-twisty' + (branches.length === 0 ? ' is-empty' : '')}
                                  title={branches.length === 0 ? undefined : closedHere ? '展开' : '收起'}
                                  tabIndex={-1}
                                  onClick={(e) => {
                                    e.stopPropagation()
                                    if (branches.length > 0) toggleOpen(n.path)
                                  }}
                                >
                                  {branches.length > 0 && <Icon name={closedHere ? 'chevronRight' : 'chevronDown'} size={12} />}
                                </button>
                                <input
                                  type="checkbox"
                                  checked={n.leaf ? mine : mineCount === n.total && mineCount > 0}
                                  ref={(el) => {
                                    if (el) el.indeterminate = mineCount > 0 && mineCount < n.total
                                  }}
                                  onClick={(e) => e.stopPropagation()}
                                  onChange={(e) => toggleNode(n, e.target.checked)}
                                />
                              </>
                            )}
                            {close ? (
                              <span className="j-punct frow-json-brace" style={{ color: levelVar(tone) }}>{n.array ? ']' : '}'}</span>
                            ) : !flat ? (
                              /* 逐行：照格式化视图的样子写 "键": 值，只是前面多一个勾选框（2026-12-11 用户） */
                              <span className="frow-json">
                                {isRoot ? (
                                  tree.leaf ? <span className="j-punct">$: </span> : <span className="j-punct frow-json-brace" style={{ color: levelVar(0) }}>{tree.array ? '[' : '{'}</span>
                                ) : (
                                  <>
                                    <span
                                      className="j-key frow-json-key"
                                      title={n.leaf ? n.leaf.path : n.path}
                                      onClick={(e) => {
                                        e.preventDefault()
                                        if (n.leaf) toggleDetail(n.leaf.path)
                                        if (branches.length > 0) toggleOpen(n.path)
                                      }}
                                    >
                                      "{n.name}"
                                    </span>
                                    <span className="j-punct">: </span>
                                    {n.leaf ? <JsonValue info={n.leaf} /> : <span className="j-punct frow-json-brace" style={{ color: levelVar(tone) }}>{n.array ? '[' : '{'}</span>}
                                  </>
                                )}
                                {isRoot && tree.leaf && <JsonValue info={tree.leaf} />}
                              </span>
                            ) : (
                              <span
                                className={'frow-name' + (n.kids.length === 0 ? ' mono' : '') + (tname ? ' has-name' : '')}
                                title={n.leaf ? n.leaf.path : n.path}
                                onClick={(e) => {
                                  e.preventDefault()
                                  if (n.leaf) toggleDetail(n.leaf.path)
                                  if (branches.length > 0) toggleOpen(n.path)
                                }}
                              >
                                {isRoot ? (tree.array ? '(数组元素)' : '(载荷本身)') : n.name}
                              </span>
                            )}
                            {!close && showTrans && tname && <span className="frow-tname">{tname}</span>}
                            {!close && flat && n.array && <span className="frow-array" title="数组：每个元素里都有下面的字段，统计时所有元素合在一起">数组</span>}
                            {!close && !flat && n.leaf && <TypeTags types={n.leaf.types} />}
                            {!close && branches.length > 0 && <span className="muted small frow-count">{flat ? branchTotal : n.total} 项</span>}
                          </>
                        )}
                        {/* 同行展示：这个对象的字段块在下面，缩进一层、带自己的缩进线 */}
                        {flatHere && (
                          <span className={'frow-flat' + (bare ? ' is-root' : '')} style={{ '--lv': levelVar(tone) } as CSSProperties}>
                            {chips.map((k) => {
                              const kt = k.leaf ? names?.[k.leaf.path]?.name : undefined
                              const kOn = pickedSet.has(k.leaf?.path ?? '')
                              const kDetail = !!k.leaf && detail === k.leaf.path
                              return (
                                <label key={k.name} className={'frow-flat-item' + (kOn ? ' is-on' : '') + (kDetail ? ' is-detail' : '')} title={`${k.leaf?.path ?? k.name}\n最近的消息里出现 ${fmtNum(k.leaf?.count ?? 0)} 次，最新一次的值：${k.leaf?.sample || '(空)'}\n点字段名看明细`}>
                                  <input type="checkbox" checked={kOn} onChange={(e) => toggleNode(k, e.target.checked)} />
                                  <span className="mono frow-flat-name" onClick={() => k.leaf && toggleDetail(k.leaf.path)}>
                                    {k.name}
                                  </span>
                                  {showTrans && kt && <span className="frow-tname">{kt}</span>}
                                  {k.array && <span className="frow-array">数组</span>}
                                  <TypeTags types={k.leaf?.types} />
                                </label>
                              )
                            })}
                          </span>
                        )}
                      </div>
                      {n.leaf && !bare && !close && detail === n.leaf.path && <div className="stat-detail" style={{ '--depth': depth } as CSSProperties}>{detailOf(n.leaf.path)}</div>}
                      {flatHere && chips.map((k) => (k.leaf && detail === k.leaf.path ? <div key={k.leaf.path} className="stat-detail" style={{ '--depth': depth } as CSSProperties}>{detailOf(k.leaf.path)}</div> : null))}
                    </Fragment>
                  )
                })}
                {overflow && <div className="muted small stats-overflow">字段太多，只列出了其中一部分。可以用上面的框过滤，或者换一个更具体的主题。</div>}
              </div>
            )}
          </div>
        </>
      )}

      {!nodeId && <div className="empty small">在主题树里选一个主题，就可以统计它的消息。</div>}
    </div>
  )
}

interface RowProps {
  field: FieldStat
  /** 这个字段在翻译规范里的中文名和取值对照，没有时为空。 */
  trans?: TransField
  parsed: number
  /** 画在图表里时是它占的颜色槽位。 */
  slot: number | undefined
  colors: ChartTheme
  onChart: () => void
}

/** FieldRow 是一个字段的明细：路径、类型、出现次数和变化次数；数值字段列出当前值和范围并带一条趋势线（当前值在翻译规范里有含义时跟在后面），
 * 其他字段列出现最多的几个取值（配了翻译规范的，取值后面跟着它的含义）。数值字段还有一个按钮，把它画到图表里或者从图表里去掉。 */
function FieldRow({ field, trans, parsed, slot, colors, onChart }: RowProps) {
  const numeric = field.isNum && (field.points?.length ?? 0) > 0
  const inChart = slot !== undefined
  const pct = parsed > 0 ? Math.round((field.count / parsed) * 100) : 0
  const lineColor = inChart ? colors.series[slot] : colors.axis
  // 数值字段没有取值分布那一块：把当前值在翻译规范里的含义跟在“当前”后面
  const curMeaning = numeric && field.last !== null ? meaningOf(trans?.values, String(field.last)) : ''

  return (
    <div className={'stat-row' + (numeric ? ' is-numeric' : '') + (inChart ? ' is-picked' : '')} title={field.path}>
      <div className="stat-line">
        {numeric && <i className="stat-key" style={{ background: lineColor }} />}
        <span className="stat-path mono ellipsis" title={field.path}>
          {field.path}
        </span>
        {trans?.name && <span className="frow-tname">{trans.name}</span>}
        {trans?.desc && <span className="muted small ellipsis stat-desc">{trans.desc}</span>}
        <TypeTags types={field.types} />
        <span className="spacer" />
        <span className="stat-count muted">
          {fmtNum(field.count)} 次
          {pct < 100 ? ` · ${pct}%` : ''}
          {field.changes > 0 && <span className="stat-changes" title="相对上一条出现过的值，变了的次数">· 变了 {fmtNum(field.changes)} 次</span>}
        </span>
        {numeric && (
          <Button active={inChart} onClick={onChart}>
            {inChart ? '图表里显示着' : '画到图表'}
          </Button>
        )}
      </div>

      {numeric ? (
        <div className="stat-line stat-nums">
          <Num label="当前" value={field.last} />
          {curMeaning && (
            <span className="stat-val-meaning" title={`翻译规范里“${field.last}”的含义`}>
              {curMeaning}
            </span>
          )}
          <Num label="最小" value={field.min} />
          <Num label="最大" value={field.max} />
          <Num label="平均" value={field.avg} />
          <span className="spacer" />
          <Sparkline points={field.points ?? []} color={lineColor} surface={colors.surface} />
        </div>
      ) : (
        <Values field={field} trans={trans} colors={colors} />
      )}
    </div>
  )
}

/** Num 是一项数值及其名称。 */
function Num({ label, value }: { label: string; value: number | null }) {
  return (
    <span className="stat-num">
      <span className="muted">{label}</span> {fmtValue(value)}
    </span>
  )
}

/** 一个取值按对照表翻出来的含义：先按原文找，再按数字的写法找（01、1.0 和 1 当成同一个值）。找不到时为空串。 */
function meaningOf(values: Record<string, string | undefined> | null | undefined, raw: string): string {
  if (!values) return ''
  const hit = values[raw]
  if (hit !== undefined) return hit
  if (!Number.isNaN(Number(raw)) && raw.trim() !== '') {
    const n = String(Number(raw))
    for (const k of Object.keys(values)) {
      if (k.trim() !== '' && !Number.isNaN(Number(k)) && String(Number(k)) === n && values[k]) return values[k]
    }
  }
  return ''
}

/** Values 列出一个非数字字段出现最多的几个取值，按次数从多到少。横条统一用第一种分类色，长短表示占比。
 *  配了翻译规范时，每个取值后面跟着它的含义；对照表里没有的标成琥珀色的“?没翻译”。 */
function Values({ field, trans, colors }: { field: FieldStat; trans?: TransField | undefined; colors: ChartTheme }) {
  const values = field.values ?? []
  const total = values.reduce((sum, v) => sum + v.count, 0)
  const widest = values.reduce((w, v) => Math.max(w, v.value.length), 0)
  return (
    <div className="stat-values">
      {values.map((v) => {
        const meaning = meaningOf(trans?.values, v.value)
        return (
          <div key={v.value} className="stat-value">
            <span className="stat-val-name mono ellipsis" style={widest <= 18 ? { width: `${Math.max(widest, 2)}ch` } : undefined} title={v.value}>
              {v.value === '' ? '(空)' : v.value}
            </span>
            <i className="stat-bar" style={{ background: withAlpha(colors.series[0], 0.18) }}>
              <i style={{ width: `${total > 0 ? (v.count / total) * 100 : 0}%`, background: colors.series[0] }} />
            </i>
            <span className="stat-val-count muted">{fmtNum(v.count)} 次</span>
            {trans?.values && <span className={'stat-val-meaning' + (meaning ? '' : ' is-unmapped')}>{meaning || '?没翻译'}</span>}
          </div>
        )
      })}
      {field.tooMany && <div className="muted small">取值种类太多，没有统计分布。</div>}
    </div>
  )
}

interface SparkProps {
  points: FieldPoint[]
  color: string
  /** 底色，用来给末尾的圆点描边。 */
  surface: string
}

const SPARK_W = 110
const SPARK_H = 22
const SPARK_PAD = 5

/** Sparkline 是一行大小的趋势线：一条细线，末尾一个圆点标出最新的值。横轴是时间。 */
function Sparkline({ points, color, surface }: SparkProps) {
  if (points.length === 0) return <svg className="spark" width={SPARK_W} height={SPARK_H} aria-hidden="true" />
  const last = points[points.length - 1]
  if (points.length === 1) {
    return (
      <svg className="spark" width={SPARK_W} height={SPARK_H} aria-hidden="true">
        <circle cx={SPARK_W - SPARK_PAD - 2} cy={SPARK_H / 2} r={4} fill={color} stroke={surface} strokeWidth={2} />
      </svg>
    )
  }
  const x0 = points[0].at
  const spanX = Math.max(last.at - x0, 1)
  let min = Infinity
  let max = -Infinity
  for (const p of points) {
    if (p.value < min) min = p.value
    if (p.value > max) max = p.value
  }
  const spanY = max - min
  const x = (at: number) => SPARK_PAD + ((at - x0) / spanX) * (SPARK_W - SPARK_PAD * 2)
  const y = (v: number) => (spanY === 0 ? SPARK_H / 2 : SPARK_PAD + (1 - (v - min) / spanY) * (SPARK_H - SPARK_PAD * 2))
  return (
    <svg className="spark" width={SPARK_W} height={SPARK_H} aria-hidden="true">
      <polyline
        points={points.map((p) => `${x(p.at).toFixed(1)},${y(p.value).toFixed(1)}`).join(' ')}
        fill="none"
        stroke={color}
        strokeWidth={1.5}
        strokeLinejoin="round"
        strokeLinecap="round"
      />
      <circle cx={x(last.at)} cy={y(last.value)} r={4} fill={color} stroke={surface} strokeWidth={2} />
    </svg>
  )
}
