// 统计面板：把选中主题的历史消息按 JSON 字段展开，列出每个字段的出现次数、类型、数值范围和随时间的变化。
// 统计要解析几千条消息、很占处理器，所以不自动进行：用户点了“开始统计”才算一次。
import { useEffect, useState } from 'react'
import { errMsg, svc } from '../api'
import { chartTheme, fmtValue, MAX_CHART_SERIES, withAlpha, type ChartSeries, type ChartTheme } from '../chart'
import { fmtNum, fmtTime } from '../format'
import { useStore } from '../store'
import type { FieldPoint, FieldStat, NodeInfo, TopicStats } from '../types'
import { Icon } from './Icon'
import { TrendChart } from './TrendChart'
import { Button, IconButton } from './ui'

interface Props {
  connId: string
  /** 选中的主题，为空时显示提示。 */
  node: NodeInfo | null
}

/** StatsPanel 统计一个主题（含它的下级）的历史消息。 */
export function StatsPanel({ connId, node }: Props) {
  const theme = useStore((s) => s.theme)
  const toast = useStore((s) => s.toast)
  const [stats, setStats] = useState<TopicStats | null>(null)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  const [query, setQuery] = useState('')
  // 用户点了几次“开始统计”。0 表示还没开始，这时不去动历史消息
  const [run, setRun] = useState(0)
  // 选进图表的字段：字段路径到它占用的颜色槽位。槽位分配之后不变，去掉一个字段不会让别的字段换颜色。
  const [picked, setPicked] = useState<Record<string, number>>({})
  // 用户在当前主题上改过选择之后，不再自动替他选字段
  const [touched, setTouched] = useState(false)
  // 图表显示与否。收起图表可以把高度让给下面的字段列表
  const [chartOn, setChartOn] = useState(true)

  const nodeId = node?.id ?? 0

  // 换了主题就停下，清掉上一个主题的结果，等用户再点“开始统计”
  useEffect(() => {
    setStats(null)
    setError('')
    setQuery('')
    setPicked({})
    setTouched(false)
    setRun(0)
  }, [connId, nodeId])

  // 每点一次“开始统计”算一次，算完就停，不在后台反复刷新
  useEffect(() => {
    if (!nodeId || run === 0) return
    let cancelled = false
    setLoading(true)
    svc.TopicStats(connId, nodeId)
      .then((st) => {
        if (cancelled) return
        setStats(st)
        setError('')
      })
      .catch((e) => {
        if (!cancelled) setError(errMsg(e))
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [connId, nodeId, run])

  const fields = (stats?.fields ?? []) as FieldStat[]
  // 统计结果里已经没有的字段，从图表里去掉
  const chosen = Object.entries(picked).filter(([path]) => fields.some((f) => f.path === path))

  // 刚统计完时，默认把出现最多的数值字段画出来
  useEffect(() => {
    if (touched || chosen.length > 0) return
    const first = fields.find((f) => f.isNum && (f.points?.length ?? 0) > 0)
    if (first) setPicked({ [first.path]: 0 })
  }, [stats, touched])

  const colors = chartTheme(theme)
  const series: ChartSeries[] = chosen
    .sort((a, b) => a[1] - b[1])
    .map(([path, slot]) => ({ label: path, slot, points: (fields.find((f) => f.path === path)?.points ?? []) as FieldPoint[] }))

  /** 把一个数值字段加进图表，或者从图表里去掉。 */
  const toggle = (path: string) => {
    setTouched(true)
    if (picked[path] !== undefined) {
      setPicked((old) => {
        const next = { ...old }
        delete next[path]
        return next
      })
      return
    }
    if (chosen.length >= MAX_CHART_SERIES) {
      toast(`图表里最多同时画 ${MAX_CHART_SERIES} 条线，先去掉一条再添加`, 'error')
      return
    }
    // 用空着的最小槽位，已经在图表里的字段保持原来的颜色
    const used = new Set(Object.values(picked))
    let slot = 0
    while (used.has(slot)) slot++
    setPicked((old) => ({ ...old, [path]: slot }))
  }

  const q = query.trim().toLowerCase()
  const shown = q === '' ? fields : fields.filter((f) => f.path.toLowerCase().includes(q))
  const numericCount = fields.filter((f) => f.isNum && (f.points?.length ?? 0) > 0).length

  // 字段按最上面一段分组。字段是按路径排好序的，同一段的字段挨在一起
  const groups: { name: string; fields: FieldStat[] }[] = []
  for (const f of shown) {
    const dot = f.path.indexOf('.')
    const name = f.path === '$' ? '$' : dot < 0 ? f.path : f.path.slice(0, dot)
    const last = groups[groups.length - 1]
    if (last && last.name === name) last.fields.push(f)
    else groups.push({ name, fields: [f] })
  }

  // 每个字段自成一组的（内容只有一层字段时不分组），画组名只是占地方
  const grouped = groups.length > 1 && (groups.some((g) => g.fields.length > 1) || shown.some((f) => f.path.includes('.')))

  const start = () => setRun((r) => r + 1)

  // 还没开始时显示一张说明卡片；开始之后才显示统计结果
  if (!nodeId || run === 0) {
    return (
      <div className="stats-panel">
        <div className="panel-head">
          <span className="panel-title">{node ? '统计' : '统计历史消息'}</span>
        </div>
        <div className="stats-start">
          <Icon name="chart" size={30} />
          <div className="stats-start-text">
            <div className="stats-start-title">{node ? `统计“${node.name || node.full}”的历史消息` : '统计一个主题的历史消息'}</div>
            <div className="muted small">
              {node
                ? node.children > 0
                  ? '连同它所有下级的消息一起，按 JSON 字段列出出现次数、类型、数值范围和随时间的变化。'
                  : '按 JSON 字段列出出现次数、类型、数值范围和随时间的变化。'
                : '在左边的主题树里选一个主题，就可以统计它的消息。'}
            </div>
            <div className="muted small">统计要解析最多 5,000 条消息，会占用一些处理器，所以等你点了才开始，不会在后台一直算。</div>
          </div>
          <Button kind="primary" icon="play" disabled={!node} onClick={start}>
            开始统计
          </Button>
        </div>
      </div>
    )
  }

  let note = ''
  if (loading && !stats) note = '正在统计…'
  else if (error) note = `统计失败：${error}`
  else if (stats && stats.messages === 0) note = '这个主题还没有消息。'
  else if (stats && stats.parsed === 0) note = '这些消息的内容都不是 JSON，没有可以统计的字段。'
  else if (stats && fields.length === 0) note = '这些消息是空的 JSON，没有可以统计的字段。'

  return (
    <div className="stats-panel">
      <div className="panel-head">
        <span className={`panel-title mono ellipsis${node ? '' : ' muted'}`}>{node ? node.full : '统计'}</span>
        {stats && stats.messages > 0 && (
          <span className="panel-meta muted" title={stats.messages >= stats.limit ? '历史消息太多时只统计最新的一部分' : undefined}>
            最近 {fmtNum(stats.messages)} 条 · {fmtTime(stats.from)} – {fmtTime(stats.to)}
          </span>
        )}
        <span className="spacer" />
        <IconButton icon="refresh" title="用现在的历史消息重新统计一次" disabled={loading} onClick={start} />
        {series.length > 0 && numericCount > 0 && (
          <IconButton
            icon="chart"
            active={!chartOn}
            title={chartOn ? '收起图表，把高度让给字段列表' : '显示图表'}
            onClick={() => setChartOn((o) => !o)}
          />
        )}
      </div>

      {note ? (
        <div className="empty small">{note}</div>
      ) : (
        <>
          {series.length > 0 && chartOn ? (
            <div className="stats-chart">
              <TrendChart series={series} theme={theme} />
            </div>
          ) : (
            series.length === 0 && numericCount > 0 && (
              <div className="stats-hint small muted">点一个数值字段，把它画成随时间变化的折线；最多同时画 {MAX_CHART_SERIES} 条。</div>
            )
          )}

          <div className="stats-toolbar">
            <span
              className="muted small"
              title={
                (stats && stats.failed > 0 ? `另有 ${fmtNum(stats.failed)} 条消息不是 JSON，没有参与统计。` : '') +
                (stats?.overflow ? '字段太多，只统计了其中一部分。' : '')
              }
            >
              {fmtNum(fields.length)} 个字段
              {stats && stats.failed > 0 ? ` · ${fmtNum(stats.failed)} 条不是 JSON` : ''}
              {stats?.overflow ? ' · 只统计了一部分' : ''}
            </span>
            <span className="spacer" />
            <div className="inline-filter">
              <Icon name="search" size={13} />
              <input className="input" placeholder="过滤字段…" value={query} onChange={(e) => setQuery(e.target.value)} />
            </div>
          </div>

          <div className="stats-body">
            {shown.length === 0 && <div className="empty small">没有匹配的字段</div>}
            {grouped ? (
              // 一组一种底色交替着来，组名单独占一行，字段名只写组里后面那一段并加粗，看长列表时不容易串行
              groups.map((g, gi) => (
                <div key={g.name} className={'stat-group' + (gi % 2 === 1 ? ' is-alt' : '')}>
                  <div className="stat-group-head" title={g.name === '$' ? '载荷本身就是一个值，不是对象' : g.name}>
                    {g.name === '$' ? '(载荷本身)' : g.name}
                    <span className="muted small">{g.fields.length} 项</span>
                  </div>
                  {g.fields.map((f) => (
                    <FieldRow key={f.path} field={f} group={g.name} parsed={stats?.parsed ?? 0} slot={picked[f.path]} colors={colors} onToggle={toggle} />
                  ))}
                </div>
              ))
            ) : (
              // 不分组时用斑马纹隔行
              shown.map((f, i) => <FieldRow key={f.path} field={f} group="" odd={i % 2 === 1} parsed={stats?.parsed ?? 0} slot={picked[f.path]} colors={colors} onToggle={toggle} />)
            )}
          </div>
        </>
      )}
    </div>
  )
}

interface RowProps {
  field: FieldStat
  /** 这个字段所在的组，也就是路径最上面的一段。没有分组时是空串。 */
  group: string
  /** 不分组时是不是偶数行，用来画斑马纹。 */
  odd?: boolean
  /** 能解析成 JSON 的消息数，用来算出现率。 */
  parsed: number
  /** 在图表里占用的颜色槽位，不在图表里时为空。 */
  slot: number | undefined
  colors: ChartTheme
  onToggle: (path: string) => void
}

/** 把字段路径拆成“前面的部分”和“最后一段”。前面的部分淡一些，最后一段加粗，一眼能看出这一行是哪个字段。 */
function splitPath(path: string, group: string): [string, string] {
  const rest = group !== '' && path.startsWith(group + '.') ? path.slice(group.length + 1) : path
  const dot = rest.lastIndexOf('.')
  return dot < 0 ? ['', rest] : [rest.slice(0, dot + 1), rest.slice(dot + 1)]
}

/** FieldRow 是一个字段的统计：路径、类型、出现次数；数值字段列出当前值和范围并带一条趋势线，其他字段列出现最多的几个取值。 */
function FieldRow({ field, group, odd = false, parsed, slot, colors, onToggle }: RowProps) {
  const numeric = field.isNum && (field.points?.length ?? 0) > 0
  const inChart = slot !== undefined
  const pct = parsed > 0 ? Math.round((field.count / parsed) * 100) : 0
  const lineColor = inChart ? colors.series[slot] : colors.axis
  const [rest, leaf] = splitPath(field.path, group)

  return (
    <div
      className={'stat-row' + (odd ? ' is-odd' : '') + (numeric ? ' is-numeric' : '') + (inChart ? ' is-picked' : '')}
      onClick={numeric ? () => onToggle(field.path) : undefined}
      title={numeric ? (inChart ? '点击从图表里去掉' : '点击画到图表里') : field.path}
    >
      <div className="stat-line">
        {numeric && <i className="stat-key" style={{ background: lineColor }} />}
        <span className="stat-path mono ellipsis" title={field.path}>
          {rest && <span className="stat-path-rest">{rest}</span>}
          <b>{leaf}</b>
        </span>
        <span className="stat-types">
          {(field.types ?? []).map((t) => (
            <span key={t} className="tag">
              {t}
            </span>
          ))}
        </span>
        <span className="spacer" />
        <span className="stat-count muted">
          {fmtNum(field.count)} 次
          {pct < 100 ? ` · ${pct}%` : ''}
        </span>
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
