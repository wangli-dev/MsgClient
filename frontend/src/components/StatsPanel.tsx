// 统计抽屉：图表在上面，字段清单在下面，同一页不用切换。勾上哪个字段就自动统计，数值字段直接画进图表。
// 先从最近的一些消息里列出字段（这一步很轻），勾选之后才去解析最多几千条消息。点字段名可以展开它的明细。
import { Fragment, useEffect, useMemo, useRef, useState } from 'react'
import { chartTheme, fmtValue, MAX_CHART_SERIES, withAlpha, type ChartSeries, type ChartTheme } from '../chart'
import { errMsg, svc } from '../api'
import { fmtNum, fmtTime } from '../format'
import { useStore } from '../store'
import { type FieldInfo, type FieldPoint, type FieldStat, type NodeInfo, type TopicStats } from '../types'
import { Icon } from './Icon'
import { TrendChart } from './TrendChart'
import { Button, IconButton, SegTabs } from './ui'

interface Props {
  connId: string
  /** 选中的主题，为空时显示提示。 */
  node: NodeInfo | null
  /** 用户在消息详情里点了“统计这个字段”时要统计的字段路径。每次换一个新值都会触发一次统计。 */
  want: { path: string; nonce: number } | null
}

/** 一次最多统计多少条消息的几个档位。写成文本是为了用在分段按钮上。 */
const RANGES = ['500', '2000', '5000'] as const
type Range = (typeof RANGES)[number]

/** 字段清单里的一组：路径最上面一段相同的字段放在一起，可以整组勾选。 */
interface Group {
  name: string
  fields: FieldInfo[]
}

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

/** StatsPanel 统计一个主题（含它的下级）的历史消息里，用户选中的 JSON 字段。 */
export function StatsPanel({ connId, node, want }: Props) {
  const theme = useStore((s) => s.theme)
  const toast = useStore((s) => s.toast)
  const markStats = useStore((s) => s.markStats)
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
  const shownFields = useMemo(() => all.filter((f) => q === '' || f.path.toLowerCase().includes(q)), [all, q])
  // 字段按最上面的一段分组
  const groups = useMemo<Group[]>(() => {
    const out: Group[] = []
    const index = new Map<string, Group>()
    for (const f of shownFields) {
      const name = f.path === '$' || f.path.startsWith('[]') ? '$' : f.path.split('.')[0]
      let g = index.get(name)
      if (!g) {
        g = { name, fields: [] }
        index.set(name, g)
        out.push(g)
      }
      g.fields.push(f)
    }
    return out
  }, [shownFields])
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
  const toggleOne = (path: string) => setMany([path], !pickedSet.has(path))
  const toggleDetail = (path: string) => setDetail((d) => (d === path ? '' : path))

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
    if (f) return <FieldRow field={f} parsed={stats?.parsed ?? 0} slot={series[f.path]} colors={colors} onChart={() => toggleChart(f.path)} />
    const info = all.find((x) => x.path === path)
    if (!info) return null
    return <div className="muted small stat-detail-empty">勾选之后才会统计它在所选条数里的情况。最近的消息里它出现了 {fmtNum(info.count)} 次，最新一次的值：{info.sample || '(空)'}。</div>
  }

  return (
    <div className="stats-panel" ref={panelRef}>
      <div className="stats-bar">
        <span className="muted small nowrap">最近</span>
        <SegTabs<Range> value={range} onChange={setRange} items={RANGES.map((r) => ({ value: r, label: `${fmtNum(Number(r))} 条` }))} />
        <span className="muted small">消息</span>
        {stats && stats.messages > 0 && (
          <span className="panel-meta muted ellipsis" title={stats.messages >= stats.limit ? '历史消息太多时只统计最新的一部分' : undefined}>
            最近 {fmtNum(stats.messages)} 条 · {fmtTime(stats.from)} – {fmtTime(stats.to)}
          </span>
        )}
        <span className="spacer" />
        {loading && <span className="muted small nowrap">统计中…</span>}
        {lines.length > 0 && (
          <IconButton icon="chart" active={!chartOn} title={chartOn ? '收起图表，把高度让给字段清单' : '显示图表'} onClick={() => setChartOn((o) => !o)} />
        )}
        {picked.length > 0 && <IconButton icon="refresh" title="用现在的历史消息重新统计一次（不用之前算过的结果）" disabled={loading} onClick={() => void start(undefined, undefined, true)} />}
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
            <span className="spacer" />
            <div className="inline-filter">
              <Icon name="search" size={13} />
              <input className="input" placeholder="过滤字段…" value={query} onChange={(e) => setQuery(e.target.value)} />
            </div>
            <IconButton icon="refresh" title="用现在的消息重新列一遍字段" disabled={loadingSchema} onClick={() => void loadSchema()} />
          </div>
          <div className="stats-body stats-grid">
            {note && <div className="empty small span-all">{note}</div>}
            {!note && schema !== null && shownFields.length === 0 && <div className="empty small span-all">{all.length === 0 ? '最近的消息里没有可以统计的字段。' : '没有匹配的字段'}</div>}
            {!note &&
              // 只有一个字的组不单独占一行标题，直接和别的字段排在一起；多个字段的组才有组名，能整组勾选
              groups.map((g, gi) => {
                // strip 为 true 时组头已经写着父级名字，子字段只显示组名后面的部分（缩进已经表达了层级）
                const cell = (f: FieldInfo, strip: boolean) => {
                  const rest = strip && f.path !== g.name && f.path.startsWith(g.name + '.') ? f.path.slice(g.name.length + 1) : f.path
                  // 层级：组名之外每多一段加 12 像素（BatteryInfo.alarmInfo1 是 0，deep.level1.mid 是 1）
                  const depth = Math.max(0, f.path.split('.').length - (strip ? 2 : 1))
                  return (
                    <label
                      key={f.path}
                      className={'stat-cell' + (pickedSet.has(f.path) ? ' is-on' : '')}
                      style={depth > 0 ? { paddingLeft: `${8 + depth * 12}px` } : undefined}
                      title={`${f.path}\n最近的消息里出现 ${f.count} 次，最新一次的值：${f.sample || '(空)'}\n点字段名看明细`}
                    >
                      <input type="checkbox" checked={pickedSet.has(f.path)} onChange={() => toggleOne(f.path)} />
                      <span
                        className="stat-path mono"
                        onClick={(e) => {
                          // 在标签里点文字本来会勾选复选框，这里改成展开明细
                          e.preventDefault()
                          toggleDetail(f.path)
                        }}
                      >
                        {rest}
                      </span>
                      <span className="stat-types">
                        {(f.types ?? []).map((t) => (
                          <span key={t} className={'tag' + (t === 'number' ? ' tag-num' : '')} title={t}>
                            {t === 'number' ? 'N' : t === 'string' ? 'S' : t === 'bool' ? 'B' : t === 'object' ? 'O' : t === 'null' ? '∅' : t[0].toUpperCase()}
                          </span>
                        ))}
                      </span>
                    </label>
                  )
                }
                const det = detail !== '' && g.fields.some((f) => f.path === detail) && <div className="stat-detail span-all">{detailOf(detail)}</div>
                if (g.fields.length === 1)
                  return (
                    <Fragment key={g.name}>
                      {cell(g.fields[0], false)}
                      {det}
                    </Fragment>
                  )
                const paths = g.fields.map((f) => f.path)
                const n = paths.filter((p) => pickedSet.has(p)).length
                return (
                  <div key={g.name} className={'stat-group span-all' + (gi % 2 === 1 ? ' is-alt' : '')}>
                    <label className="stat-group-head" title={g.name === '$' ? '载荷本身就是一个值，不是对象' : g.name}>
                      <input type="checkbox" checked={n === paths.length} ref={(el) => el && (el.indeterminate = n > 0 && n < paths.length)} onChange={(e) => setMany(paths, e.target.checked)} />
                      <span className="ellipsis">{g.name === '$' ? '(载荷本身)' : g.name}</span>
                      <span className="muted small">{g.fields.length} 项</span>
                    </label>
                    <div className="stat-group-fields">{g.fields.map((f) => cell(f, true))}</div>
                    {det}
                  </div>
                )
              })}
            {overflow && <div className="muted small stats-overflow span-all">字段太多，只列出了其中一部分。可以用上面的框过滤，或者换一个更具体的主题。</div>}
          </div>
        </>
      )}

      {!nodeId && <div className="empty small">在主题树里选一个主题，就可以统计它的消息。</div>}
    </div>
  )
}

interface RowProps {
  field: FieldStat
  parsed: number
  /** 画在图表里时是它占的颜色槽位。 */
  slot: number | undefined
  colors: ChartTheme
  onChart: () => void
}

/** FieldRow 是一个字段的明细：路径、类型、出现次数和变化次数；数值字段列出当前值和范围并带一条趋势线，其他字段列出现最多的几个取值。
 * 数值字段还有一个按钮，把它画到图表里或者从图表里去掉。 */
function FieldRow({ field, parsed, slot, colors, onChart }: RowProps) {
  const numeric = field.isNum && (field.points?.length ?? 0) > 0
  const inChart = slot !== undefined
  const pct = parsed > 0 ? Math.round((field.count / parsed) * 100) : 0
  const lineColor = inChart ? colors.series[slot] : colors.axis

  return (
    <div className={'stat-row' + (numeric ? ' is-numeric' : '') + (inChart ? ' is-picked' : '')} title={field.path}>
      <div className="stat-line">
        {numeric && <i className="stat-key" style={{ background: lineColor }} />}
        <span className="stat-path mono ellipsis" title={field.path}>
          {field.path}
        </span>
        <span className="stat-types">
          {(field.types ?? []).map((t) => (
            <span key={t} className={'tag' + (t === 'number' ? ' tag-num' : '')} title={t}>
              {t === 'number' ? 'N' : t === 'string' ? 'S' : t === 'bool' ? 'B' : t === 'object' ? 'O' : t === 'null' ? '∅' : t[0].toUpperCase()}
            </span>
          ))}
        </span>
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
          <Num label="最小" value={field.min} />
          <Num label="最大" value={field.max} />
          <Num label="平均" value={field.avg} />
          <span className="spacer" />
          <Sparkline points={field.points ?? []} color={lineColor} surface={colors.surface} />
        </div>
      ) : (
        <Values field={field} colors={colors} />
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

/** Values 列出一个非数字字段出现最多的几个取值，按次数从多到少。横条统一用第一种分类色，长短表示占比。 */
function Values({ field, colors }: { field: FieldStat; colors: ChartTheme }) {
  const values = field.values ?? []
  const total = values.reduce((sum, v) => sum + v.count, 0)
  const widest = values.reduce((w, v) => Math.max(w, v.value.length), 0)
  return (
    <div className="stat-values">
      {values.map((v) => (
        <div key={v.value} className="stat-value">
          <span className="stat-val-name mono ellipsis" style={widest <= 18 ? { width: `${Math.max(widest, 2)}ch` } : undefined} title={v.value}>
            {v.value === '' ? '(空)' : v.value}
          </span>
          <i className="stat-bar" style={{ background: withAlpha(colors.series[0], 0.18) }}>
            <i style={{ width: `${total > 0 ? (v.count / total) * 100 : 0}%`, background: colors.series[0] }} />
          </i>
          <span className="stat-val-count muted">{fmtNum(v.count)} 次</span>
        </div>
      ))}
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
