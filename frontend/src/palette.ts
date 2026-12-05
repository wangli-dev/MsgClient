// 配色主题：每一套是一个强调色，加上主题树里各个层级用的颜色。深浅两套底色上各有一组。
// 强调色本身写在 styles.css 的 data-palette 那几段里（淡底色、选中色从它算出来），这里的 accent 只用来在设置的色卡上画出来。

export type Palette = 'blue' | 'teal' | 'violet' | 'green'

export interface PaletteDef {
  id: Palette
  name: string
  /** 深色底、浅色底上的强调色 */
  accent: { dark: string; light: string }
  /** 主题树里按层级轮流的颜色 */
  levels: { dark: string[]; light: string[] }
}

/**
 * 几套配色主题。都是蓝、青、绿、紫这一族的冷色，深浅两套都按文字对比度核对过：
 * 浅色底上的几个不低于 4.5:1，深色底上都是够亮的浅色；相邻层级的色差不大，不用红、橙、黄这类告警色，也不用和“已连接”一样的纯绿。
 */
export const PALETTES: PaletteDef[] = [
  {
    id: 'blue',
    name: '靛蓝',
    accent: { dark: '#4c8dff', light: '#2f6fed' },
    levels: {
      dark: ['#93c5fd', '#2dd4bf', '#a5b4fc', '#22d3ee', '#7dd3fc'],
      light: ['#1d4ed8', '#115e59', '#4338ca', '#155e75', '#075985'],
    },
  },
  {
    id: 'teal',
    name: '青碧',
    accent: { dark: '#2dd4bf', light: '#0f766e' },
    levels: {
      dark: ['#5eead4', '#7dd3fc', '#93c5fd', '#a5f3fc', '#6ee7b7'],
      light: ['#0f766e', '#0369a1', '#1d4ed8', '#0e7490', '#047857'],
    },
  },
  {
    id: 'violet',
    name: '紫罗兰',
    accent: { dark: '#a78bfa', light: '#6d28d9' },
    levels: {
      dark: ['#c4b5fd', '#a5b4fc', '#f0abfc', '#93c5fd', '#e879f9'],
      light: ['#6d28d9', '#4338ca', '#a21caf', '#1d4ed8', '#7e22ce'],
    },
  },
  {
    id: 'green',
    name: '松绿',
    accent: { dark: '#34d399', light: '#047857' },
    levels: {
      dark: ['#6ee7b7', '#5eead4', '#86efac', '#7dd3fc', '#a7f3d0'],
      light: ['#047857', '#0f766e', '#15803d', '#0369a1', '#1d4ed8'],
    },
  },
]

function paletteOf(id: string | undefined): PaletteDef {
  return PALETTES.find((p) => p.id === id) ?? PALETTES[0]
}

/** 按层级取主题名的颜色。theme 是界面实际使用的深浅，palette 是设置里的配色主题。 */
export function levelColor(depth: number, theme: 'dark' | 'light', palette: string | undefined): string {
  const colors = theme === 'dark' ? paletteOf(palette).levels.dark : paletteOf(palette).levels.light
  return colors[Math.abs(depth) % colors.length]
}
