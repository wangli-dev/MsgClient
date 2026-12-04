// 数值字段随时间变化的折线图，基于 uPlot。鼠标移上去有竖向十字线，上方的读数栏显示那一刻的时间和各条的值。
import { useEffect, useMemo, useRef, useState } from 'react'
import uPlot from 'uplot'
import 'uplot/dist/uPlot.min.css'
import { alignSeries, chartTheme, fmtTick, fmtValue, type ChartSeries, type ChartTheme } from '../chart'
import { fmtTime } from '../format'

interface Props {
  /** 要画的系列，一条系列一条线。只有一条时上方的读数栏就是图表的标题。 */
  series: ChartSeries[]
  /** 界面实际使用的主题，决定网格、坐标轴和线的颜色。 */
  theme: 'dark' | 'light'
  /** 画图区域的高度，不含横轴那一栏。右栏比较矮时由外面给一个小一点的值，给下面的字段清单多留几行 */
  plotHeight?: number
}

/** 画图区域的高度，不含横轴那一栏。右栏的高度有限，图表矮一些才能多露出几行字段。 */
const PLOT_HEIGHT = 120
/** 横轴那一栏的高度：刻度文字加留白。 */
const AXIS_BAND = 22

/** 鼠标指到的那一刻：时间和各条线在那时的值。 */
interface Readout {
  at: number
  values: (number | undefined)[]
}

/** TrendChart 画一条或多条随时间变化的线。多条线时读数栏兼作图例：点一项可以隐藏或显示对应的线。 */
export function TrendChart({ series, theme, plotHeight }: Props) {
  const box = useRef<HTMLDivElement>(null)
  const plot = useRef<uPlot | null>(null)
  const [width, setWidth] = useState(0)
  const [readout, setReadout] = useState<Readout | null>(null)
  const [hidden, setHidden] = useState<boolean[]>(() => series.map(() => false))
  const plotH = plotHeight ?? PLOT_HEIGHT
  const data = useMemo(() => alignSeries(series), [series])
  // 系列的名称变了才需要重建图表，只是数值变了就原地更新
  const labels = series.map((s) => s.label).join('\n')
  const colors = chartTheme(theme)

  // 跟随容器的宽度
  useEffect(() => {
    const el = box.current
    if (!el) return
    const observer = new ResizeObserver((entries) => {
      const w = Math.floor(entries[0].contentRect.width)
      setWidth((old) => (old === w ? old : w))
    })
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  // 换了一组系列：隐藏状态和读数从头开始
  useEffect(() => {
    setHidden(series.map(() => false))
    setReadout(null)
  }, [labels])

  // 容器宽度量出来之后再建图表
  const ready = width > 0
  useEffect(() => {
    const el = box.current
    if (!el || !ready || series.length === 0) return
    const created = new uPlot(chartOptions(series, colors, width, plotH, setReadout), data, el)
    plot.current = created
    return () => {
      created.destroy()
      plot.current = null
    }
  }, [ready, labels, theme, plotH])

  // 宽度或高度变了就改图表的尺寸，不用重建
  useEffect(() => {
    if (plot.current && width > 0) plot.current.setSize({ width, height: plotH + AXIS_BAND })
  }, [width, plotH])

  // 数据变了就原地替换
  useEffect(() => {
    plot.current?.setData(data)
  }, [data])

  if (series.length === 0) return null

  /** 隐藏或重新显示一条线。 */
  const toggle = (i: number) => {
    if (series.length === 1) return
    setHidden((old) => old.map((h, j) => (j === i ? !h : h)))
    plot.current?.setSeries(i + 1, { show: hidden[i] })
  }

  return (
    <div className="trend">
      <div className="trend-readout">
        {readout && <span className="trend-time mono">{fmtTime(readout.at, true)}</span>}
        {series.map((s, i) => (
          <button
            key={s.label}
            type="button"
            className={'trend-item' + (hidden[i] ? ' is-off' : '')}
            disabled={series.length === 1}
            title={hidden[i] ? `显示 ${s.label}` : series.length > 1 ? `隐藏 ${s.label}` : s.label}
            onClick={() => toggle(i)}
          >
            <i className="trend-key" style={{ background: colors.series[s.slot] }} />
            <b className="mono">{fmtValue(readout ? readout.values[i] : s.points[s.points.length - 1]?.value)}</b>
            <span className="ellipsis">{s.label}</span>
          </button>
        ))}
      </div>
      <div ref={box} className="trend-chart" />
    </div>
  )
}

/** 生成图表的配置。鼠标移动时把那一刻的值交给 onReadout。 */
function chartOptions(series: ChartSeries[], colors: ChartTheme, width: number, plotH: number, onReadout: (r: Readout | null) => void): uPlot.Options {
  return {
    width,
    height: plotH + AXIS_BAND,
    padding: [8, 10, 0, 0],
    // 图例自己画在图表上方，库自带的不用
    legend: { show: false },
    scales: { x: { time: true } },
    // 十字线只保留竖线，拖动不缩放，避免误操作
    cursor: { y: false, drag: { x: false, y: false }, points: { show: false } },
    axes: [
      { stroke: colors.axis, grid: { show: false }, ticks: { show: false }, size: AXIS_BAND, values: timeLabels },
      { stroke: colors.axis, grid: { stroke: colors.grid, width: 1 }, size: 48, values: valueLabels },
    ],
    series: [{}, ...series.map((s) => ({ label: s.label, stroke: colors.series[s.slot], width: 2 }))],
    hooks: {
      setCursor: [
        (u) => {
          const idx = u.cursor.idx
          if (idx == null) {
            onReadout(null)
            return
          }
          onReadout({ at: u.data[0][idx] as number, values: series.map((_, i) => u.data[i + 1][idx] ?? undefined) })
        },
      ],
      // 鼠标指到哪一刻，就在各条线的对应位置画一个带底色描边的圆点
      draw: [
        (u) => {
          const idx = u.cursor.idx
          if (idx == null) return
          const { ctx } = u
          for (let si = 1; si < u.series.length; si++) {
            if (!u.series[si].show) continue
            const value = u.data[si][idx]
            if (value == null) continue
            const cx = Math.round(u.valToPos(u.data[0][idx] as number, 'x', true))
            const cy = Math.round(u.valToPos(value, 'y', true))
            // 圆点直径 8 像素，外面一圈 2 像素底色的描边，压在线上也看得清
            ctx.beginPath()
            ctx.arc(cx, cy, 4, 0, Math.PI * 2)
            ctx.fillStyle = colors.series[series[si - 1].slot]
            ctx.fill()
            ctx.lineWidth = 2
            ctx.strokeStyle = colors.surface
            ctx.stroke()
          }
        },
      ],
    },
  }
}

/** 横轴的刻度文字：时刻。 */
function timeLabels(_u: uPlot, splits: number[]): string[] {
  return splits.map((ms) => fmtTime(ms))
}

/** 纵轴的刻度文字：简短的数值。 */
function valueLabels(_u: uPlot, splits: number[]): string[] {
  return splits.map(fmtTick)
}
