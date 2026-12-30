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
 * 几套配色主题（2026-12-30 用户：颜色跟主题不搭、别太亮太刺眼，适合长期盯着看，还要和翻译注释分得开）：
 * 每套的强调色、主题树层级色和 JSON 语法色都按同一个色系配，不再是一套底色配固定的语法色。
 * 都是蓝、青、绿、紫这一族的冷色，不用红、橙、黄这类告警色；饱和度和亮度统一压低，深色底上不再用刺眼的亮蓝和荧光绿。
 * idea、vsc、one、github 四套照各家编辑器的语言高亮习惯（键/字符串/数字/布尔各一色），但色值统一做了哑光处理，没有逐色复刻。
 *
 * 颜色按 WCAG 的对比度和相对亮度核对过：
 * - 深色底（#14171c / 面板 #232932）：每个颜色的相对亮度约 0.29，对面板底的对比度约 4.7:1、对底色约 5.8:1，
 *   饱和度比原来低一档（原来 0.34 亮度、接近纯色的亮蓝亮紫看久了刺眼）。
 * - 浅色底（#ffffff / #f4f6fa）：每个颜色的相对亮度约 0.155，对白底约 5.1:1、对浅灰底约 4.6:1，颜色压深但收着饱和度。
 * 翻译注释的灰/琥珀色单独在 session.css 的 --trans / --trans-unmapped 里定，不用语法色，和内容分得开。
 */
export const PALETTES: PaletteDef[] = [
  {
    id: 'blue',
    name: '靛蓝',
    accent: { dark: '#7294c8', light: '#346dc2' },
    levels: {
      dark: ['#7295c3', '#4ba09a', '#938bc9', '#509db0', '#8191c6'],
      light: ['#396fb5', '#2b7974', '#6d5fc7', '#2e7789', '#4d68c4'],
    },
    syntax: {
      dark: { key: '#7095c5', str: '#50a183', num: '#b68b4c', bool: '#a685c3', null: '#8b93a0', time: '#4e9eae' },
      light: { key: '#396fb5', str: '#307b5f', num: '#8d672d', bool: '#8c54bc', null: '#5d6e8c', time: '#2f7785' },
    },
  },
  {
    id: 'teal',
    name: '青碧',
    accent: { dark: '#45a198', light: '#217a71' },
    levels: {
      dark: ['#48a198', '#6699ba', '#50a27e', '#8391c5', '#4e9eae'],
      light: ['#297a72', '#34739d', '#2e7b5a', '#5168c2', '#2d7786'],
    },
    syntax: {
      dark: { key: '#6399b9', str: '#50a279', num: '#b38c49', bool: '#a287c1', null: '#86959c', time: '#4a9fa5' },
      light: { key: '#357498', str: '#307b56', num: '#8b682c', bool: '#8657bb', null: '#557280', time: '#2c787e' },
    },
  },
  {
    id: 'violet',
    name: '紫罗兰',
    accent: { dark: '#9f87c9', light: '#8153d1' },
    levels: {
      dark: ['#9f88c7', '#7d92c4', '#b880b4', '#8d8dc9', '#b082bf'],
      light: ['#8058c4', '#456ac1', '#a848a1', '#6262c8', '#9e49b8'],
    },
    syntax: {
      dark: { key: '#7e92c8', str: '#53a184', num: '#b68b4c', bool: '#b281be', null: '#9590a1', time: '#519dad' },
      light: { key: '#4969c2', str: '#327a60', num: '#8d672d', bool: '#9f4ab4', null: '#736794', time: '#317785' },
    },
  },
  {
    id: 'green',
    name: '松绿',
    accent: { dark: '#49a284', light: '#217c5e' },
    levels: {
      dark: ['#4ca285', '#4ba098', '#51a45c', '#6699ba', '#50a374'],
      light: ['#2b7b60', '#2b7972', '#2e7d39', '#34739d', '#2e7c50'],
    },
    syntax: {
      dark: { key: '#6a97bf', str: '#50a36c', num: '#b68b4c', bool: '#a586c1', null: '#849792', time: '#4f9ea7' },
      light: { key: '#3772a5', str: '#307c49', num: '#8d672d', bool: '#8b55ba', null: '#51756c', time: '#2f7880' },
    },
  },
  {
    id: 'idea',
    name: 'IDEA',
    accent: { dark: '#6a96c8', light: '#316fb7' },
    levels: {
      dark: ['#7295c3', '#4ba098', '#a287c6', '#549cb2', '#8390c7'],
      light: ['#396fb5', '#2b7972', '#8555c3', '#2f768c', '#5067c5'],
    },
    syntax: {
      dark: { key: '#7095c5', str: '#54a36b', num: '#b38c49', bool: '#aa84c3', null: '#8d939e', time: '#519dad' },
      light: { key: '#396fb5', str: '#337c48', num: '#8b682c', bool: '#9151bb', null: '#606e8a', time: '#317785' },
    },
  },
  {
    id: 'vsc',
    name: 'VS Code',
    accent: { dark: '#6397c5', light: '#2e71ad' },
    levels: {
      dark: ['#6a97bf', '#4ca095', '#b581b8', '#5c9bb6', '#7f92c5'],
      light: ['#3572a7', '#2b7a6f', '#a449aa', '#317592', '#4969c2'],
    },
    syntax: {
      dark: { key: '#5c9ab9', str: '#bb876e', num: '#57a266', bool: '#a685c3', null: '#8c939d', time: '#4ba09a' },
      light: { key: '#327596', str: '#a05d3b', num: '#357c43', bool: '#8c54bc', null: '#5e6f87', time: '#2d7974' },
    },
  },
  {
    id: 'one',
    name: 'One Dark',
    accent: { dark: '#6298bf', light: '#2c73a5' },
    levels: {
      dark: ['#6798bb', '#4f9ea7', '#b581b8', '#51a45c', '#b68b54'],
      light: ['#35739f', '#2d7880', '#a449aa', '#2e7d39', '#90652d'],
    },
    syntax: {
      dark: { key: '#c38089', str: '#54a457', num: '#b8895a', bool: '#b281be', null: '#8e939d', time: '#4f9ea7' },
      light: { key: '#ba4655', str: '#337c35', num: '#956332', bool: '#9f4ab4', null: '#616e89', time: '#2f7880' },
    },
  },
  {
    id: 'github',
    name: 'GitHub',
    accent: { dark: '#7095c5', light: '#326ebc' },
    levels: {
      dark: ['#7495c0', '#4ba09a', '#a188c2', '#54a270', '#b88961'],
      light: ['#3b6fb2', '#2b7974', '#8457be', '#307c4c', '#976232'],
    },
    syntax: {
      dark: { key: '#6f96c1', str: '#639aaf', num: '#b48c50', bool: '#ac84c0', null: '#8c939d', time: '#4d9fa5' },
      light: { key: '#3a70ae', str: '#39758b', num: '#8c672f', bool: '#9550b7', null: '#5e6f87', time: '#2e787d' },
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
