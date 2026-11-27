// 图表用到的配色和数据整理。
import type { FieldPoint } from './types'

/** 图表里最多同时画几条线。分类色只有这几个槽位，再多靠颜色就分不开了。 */
export const MAX_CHART_SERIES = 5

/**
 * 分类色板，深浅主题各一组，按固定顺序取用，不循环。
 * 取自一套经过色觉障碍模拟校验的参考色板，并用同一套校验脚本在本程序的底色上核对过：
 * 深色底全部通过；浅色底上后四个颜色和底色的对比度不到 3:1，所以图例和下方的字段表始终带文字说明。
 */
const SERIES_DARK = ['#338ced', '#e76624', '#00a888', '#d28e05', '#e24d8b']
const SERIES_LIGHT = ['#257de0', '#f47230', '#00b894', '#f2a600', '#ee7fac']

/** 图表在一套主题下的各种颜色。 */
export interface ChartTheme {
  /** 分类色，按槽位排列。 */
  series: string[]
  /** 网格线，比底色深或浅一档。 */
  grid: string
  /** 坐标轴和刻度文字。 */
  axis: string
  /** 图表所在的底色。 */
  surface: string
}

/** 取一套主题的图表配色。theme 是界面实际使用的主题。 */
export function chartTheme(theme: 'dark' | 'light'): ChartTheme {
  return theme === 'dark'
    ? { series: SERIES_DARK, grid: '#303036', axis: '#71717a', surface: '#18181b' }
    : { series: SERIES_LIGHT, grid: '#e4e4e7', axis: '#a1a1aa', surface: '#f4f4f5' }
}

/** 一个图表系列：名称、数据点和它占用的颜色槽位。槽位固定下来之后，增减别的系列不会让它换颜色。 */
export interface ChartSeries {
  label: string
  points: FieldPoint[]
  /** 颜色槽位，从 0 开始。 */
  slot: number
}

/** 把十六进制颜色变成带透明度的颜色，alpha 在 0 到 1 之间。 */
export function withAlpha(hex: string, alpha: number): string {
  const n = parseInt(hex.slice(1), 16)
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${alpha})`
}

/** 把多条系列对齐到同一组横坐标上，返回图表库要的 [横坐标, 系列 1 的值, 系列 2 的值, …]。
 * 某条系列在某个时刻没有数据时留空，图上会断开。 */
export function alignSeries(series: ChartSeries[]): [number[], ...(number | undefined)[][]] {
  const times = new Set<number>()
  for (const s of series) {
    for (const p of s.points) times.add(p.at)
  }
  const x = [...times].sort((a, b) => a - b)
  return [
    x,
    ...series.map((s) => {
      const byTime = new Map(s.points.map((p) => [p.at, p.value]))
      return x.map((t) => byTime.get(t))
    }),
  ]
}

/** 数值的显示形式：最多保留 6 位有效数字，带千分位；很大或很小的用科学计数。没有值时显示短横。 */
export function fmtValue(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '-'
  if (v !== 0 && (Math.abs(v) < 1e-4 || Math.abs(v) >= 1e15)) return v.toExponential(2)
  return v.toLocaleString('en-US', { maximumSignificantDigits: 6 })
}

/** 坐标轴刻度上的数值：比 fmtValue 更短，一万以上用 k、百万以上用 M。 */
export function fmtTick(v: number): string {
  const a = Math.abs(v)
  if (a >= 1e6) return `${trimZero(v / 1e6)}M`
  if (a >= 1e4) return `${trimZero(v / 1e3)}k`
  return trimZero(Number(v.toPrecision(3)))
}

/** 去掉小数末尾多余的 0。 */
function trimZero(v: number): string {
  return String(Number(v.toFixed(3)))
}
