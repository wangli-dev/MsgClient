// 配色主题：每一套是一个强调色，加上主题树里各个层级用的颜色。深浅两套底色上各有一组。
// 强调色本身写在 styles.css 的 data-palette 那几段里（淡底色、选中色从它算出来），这里的 accent 只用来在设置的色卡上画出来。

export type Palette = 'blue' | 'teal' | 'violet' | 'green' | 'idea' | 'vsc' | 'one' | 'github'

/** 一套语法色：详情和发送框里 JSON 的键、字符串、数字、布尔、空值、换算过来的时间戳。 */
export interface SyntaxColors {
  key: string
  str: string
  num: string
  bool: string
  null?: string
  time?: string
}

export interface PaletteDef {
  id: Palette
  name: string
  /** 深色底、浅色底上的强调色 */
  accent: { dark: string; light: string }
  /** 主题树里按层级轮流的颜色 */
  levels: { dark: string[]; light: string[] }
  /** 代码的语法色。换色系时界面和代码一起换；不写就用默认的那组 */
  syntax?: { dark: SyntaxColors; light: SyntaxColors }
}

/**
 * 几套配色主题。都是蓝、青、绿、紫这一族的冷色，不用红、橙、黄这类告警色，也不用和“已连接”一样的纯绿。
 * idea、vsc、one、github 四套照 JetBrains IDEA 新 UI、VS Code（Dark+）、One Dark、GitHub（Dark/Light）的配色习惯做的，
 * 语法色沿用各家编辑器的语言高亮习惯（键是蓝、字符串是绿、数字是橙黄），没有逐色复刻。
 *
 * 颜色都按 WCAG 的对比度和相对亮度核对过：
 * - 深色底（#1a1e25）：每个颜色的相对亮度都在 0.34 左右，对面板底的对比度约 6:1。
 *   照编辑器原样抄来的浅色在深色底上亮度到 0.6～0.8，看着刺眼，所以统一压暗了（用户 2026-12-08 要求“不要有太亮的颜色”）。
 * - 浅色底（#ffffff）：每个颜色的对比度都不低于 5:1。
 */
export const PALETTES: PaletteDef[] = [
  {
    id: 'blue',
    name: '靛蓝',
    accent: { dark: '#4c8dff', light: '#2358d9' },
    levels: {
      dark: ['#7da7d8', '#22a999', '#94a3e4', '#19abc0', '#62a8ca'],
      light: ['#1d4ed8', '#115e59', '#4338ca', '#155e75', '#075985'],
    },
  },
  {
    id: 'teal',
    name: '青碧',
    accent: { dark: '#24b09f', light: '#0f766e' },
    levels: {
      dark: ['#47b5a3', '#5d9fbf', '#7ea9da', '#6ea5aa', '#52b18b'],
      light: ['#0f766e', '#0369a1', '#1d4ed8', '#0e7490', '#047857'],
    },
  },
  {
    id: 'violet',
    name: '紫罗兰',
    accent: { dark: '#a78bfa', light: '#6d28d9' },
    levels: {
      dark: ['#a89cda', '#8794d0', '#cc91d6', '#769fcd', '#e175f1'],
      light: ['#6d28d9', '#4338ca', '#a21caf', '#1d4ed8', '#7e22ce'],
    },
  },
  {
    id: 'green',
    name: '松绿',
    accent: { dark: '#2ab281', light: '#065f46' },
    levels: {
      dark: ['#55b58f', '#41a797', '#68b685', '#60a4c5', '#71a9af'],
      light: ['#047857', '#0f766e', '#147d3b', '#0369a1', '#1d4ed8'],
    },
  },
  {
    id: 'idea',
    name: 'IDEA',
    accent: { dark: '#589df6', light: '#2f68d9' },
    levels: {
      dark: ['#7da3f4', '#3ca797', '#a89bf0', '#4ea8b5', '#75a4d2'],
      light: ['#2f68d9', '#0e726e', '#7d53ce', '#0b6e8d', '#2f5fa5'],
    },
    // IDEA 的语言高亮习惯：键是浅蓝、字符串是草绿、数字是琥珀
    syntax: {
      dark: { key: '#88a5e7', str: '#83a868', num: '#bc9e63', bool: '#ac8bd5', null: '#8894a6', time: '#51afbc' },
      light: { key: '#2f5fa5', str: '#1f7c4a', num: '#a2500e', bool: '#804fdc', null: '#656e80', time: '#0b7285' },
    },
  },
  {
    id: 'vsc',
    name: 'VS Code',
    accent: { dark: '#4ea3f4', light: '#005fb8' },
    levels: {
      dark: ['#72a8e4', '#40a892', '#bc96e4', '#59a1dd', '#75a6c1'],
      light: ['#005fb8', '#0f766e', '#af26c0', '#0451a5', '#0c7a7a'],
    },
    // Dark+ 的习惯：键浅蓝、字符串橙、数字浅绿
    syntax: {
      dark: { key: '#79adc8', str: '#cc9077', num: '#93a888', bool: '#589fda', null: '#8394af', time: '#45abe3' },
      light: { key: '#0451a5', str: '#a31515', num: '#087d52', bool: '#0000ff', null: '#656e80', time: '#0071bd' },
    },
  },
  {
    id: 'one',
    name: 'One Dark',
    accent: { dark: '#61afef', light: '#396eb6' },
    levels: {
      dark: ['#5eaae8', '#4da3ae', '#da85f3', '#82a667', '#ba9c62'],
      light: ['#396eb6', '#0d7985', '#9d3fa5', '#2c7a3f', '#91650a'],
    },
    // One Dark 的习惯：键紫红、字符串绿、数字橙
    syntax: {
      dark: { key: '#ff7d87', str: '#83a868', num: '#cd9764', bool: '#ca7ae1', null: '#8894a6', time: '#52afba' },
      light: { key: '#b5454e', str: '#2c7a3f', num: '#a2500e', bool: '#9d3fa5', null: '#656e80', time: '#0d7985' },
    },
  },
  {
    id: 'github',
    name: 'GitHub',
    accent: { dark: '#6e9ef1', light: '#0969da' },
    levels: {
      dark: ['#80a5e1', '#41a5ac', '#bc96e4', '#5dad64', '#dc8e4a'],
      light: ['#0969da', '#1a7d36', '#804fdc', '#953800', '#0550ae'],
    },
    // GitHub Dark/Light 的习惯：键灰蓝、字符串蓝、数字淡蓝
    syntax: {
      dark: { key: '#6babe4', str: '#7ca2c2', num: '#bd9f49', bool: '#f0736b', null: '#8b93a0', time: '#46b1b8' },
      light: { key: '#0550ae', str: '#0a3069', num: '#953800', bool: '#cf222e', null: '#676f79', time: '#1a7d36' },
    },
  },
]

function paletteOf(id: string | undefined): PaletteDef {
  return PALETTES.find((p) => p.id === id) ?? PALETTES[0]
}

/** 语法色在 palette.ts 里用的名字 → 样式表里的变量名。 */
const SYNTAX_VARS: Record<'key' | 'str' | 'num' | 'bool' | 'null' | 'time', string> = {
  key: '--j-key',
  str: '--j-string',
  num: '--j-number',
  bool: '--j-bool',
  null: '--j-null',
  time: '--j-time',
}

/** 把一套配色主题的语法色写到根元素上（详情和发送框里 JSON 的着色）。没有配 syntax 的套用默认的那组——
 *  styles.css 里 --j-* 变量就是默认值，这里只把换掉的覆盖上去。theme 是界面实际使用的深浅。 */
export function applySyntaxColors(palette: string | undefined, theme: 'dark' | 'light'): void {
  const root = document.documentElement
  applyLevelColors(palette, theme)
  const syntax = paletteOf(palette).syntax
  const names = Object.keys(SYNTAX_VARS) as (keyof typeof SYNTAX_VARS)[]
  if (!syntax) {
    for (const n of names) root.style.removeProperty(SYNTAX_VARS[n])
    return
  }
  const c = theme === 'dark' ? syntax.dark : syntax.light
  for (const n of names) {
    const v = c[n]
    if (v) root.style.setProperty(SYNTAX_VARS[n], v)
    else root.style.removeProperty(SYNTAX_VARS[n])
  }
}

/** 一套配色主题里层级色的个数（主题树按它循环）。 */
export const LEVEL_COLORS = PALETTES[0].levels.dark.length

/** 把一套配色主题的层级色写到根元素上（--lv-0、--lv-1……），给详情和统计里的缩进线、括号按层级着色用
 *  （2026-12-11 用户：色系参考主题树的色系）。样式表里有默认值，这里按现在的配色主题覆盖 */
export function applyLevelColors(palette: string | undefined, theme: 'dark' | 'light'): void {
  const root = document.documentElement
  const colors = theme === 'dark' ? paletteOf(palette).levels.dark : paletteOf(palette).levels.light
  for (let i = 0; i < LEVEL_COLORS; i++) root.style.setProperty(`--lv-${i}`, colors[i % colors.length])
}

/** 第 level 层的颜色（CSS 变量的写法），给内联样式用。 */
export function levelVar(level: number): string {
  return `var(--lv-${((level % LEVEL_COLORS) + LEVEL_COLORS) % LEVEL_COLORS})`
}

/** 按层级取主题名的颜色。theme 是界面实际使用的深浅，palette 是设置里的配色主题。 */
export function levelColor(depth: number, theme: 'dark' | 'light', palette: string | undefined): string {
  const colors = theme === 'dark' ? paletteOf(palette).levels.dark : paletteOf(palette).levels.light
  return colors[Math.abs(depth) % colors.length]
}
