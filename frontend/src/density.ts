// 布局密度：界面代码里跟行高有关的几个数，和 styles.css 里 data-density 的两组变量一一对应，改一处要同时改另一处。

/** 现在是不是紧凑布局。设置里的 density 是 compact 时为真，其它情况（没填、cozy）都是宽松。 */
export function isCompact(density: string | undefined): boolean {
  return density === 'compact'
}

/** 界面正文的基准字号。设置里的“界面字号”就是围绕它缩放的，行高也按它算。 */
export const UI_BASE_FONT = 14

/** 界面字号的缩放比：13～20 磅围绕基准 14 磅缩放，和 store.ts 里写到根元素上的 --font-scale 是同一个算法。 */
export function uiFontScale(size: number | undefined): number {
  const s = !size || size < 13 || size > 20 ? UI_BASE_FONT : size
  return Math.round((s / UI_BASE_FONT) * 100) / 100
}

/** 主题树里一行多高。列表是按位置摆的，要在画出来之前就知道每行的高度（样式表里 .tree-line 的高度再加一行之间的 2 像素）。
 *  one 是只有主题名的一行，two 是下面还带着名下最新一条消息的行，head 是“收藏的主题”那个分组标题。
 *  行高和样式表里的 --tree-row / .tree-sub 一样跟着全局字号缩放，字调大时行不会被挤在一起。 */
export function treeRowHeights(density: string | undefined, fontScale = 1): { one: number; two: number; head: number } {
  const k = isCompact(density) ? { one: 21, two: 36, head: 20 } : { one: 26, two: 43, head: 26 }
  return { one: k.one * fontScale, two: k.two * fontScale, head: k.head * fontScale }
}

/** 消息列表一行的几个尺寸。虚拟列表要在一行画出来之前就知道它多高，估的必须和画出来的一样：
 *  原先头部按“字号 + 12”估、行距取整，实际是行盒的默认高度（21）和 20.3 像素，估 74、实际 69.6，
 *  每来一条新消息都是先按估的摆、量完再摆一次。现在样式表里对应的属性都读这同一组数
 *  （MessageList 把它们设成 .msg-panel 上的 CSS 变量），2026-12-14。 */

/** 一行上下各留的空白。和 styles.css 里 data-density 的 --msg-pad-y 一一对应，改一处要同时改另一处。 */
export function msgPadY(density: string | undefined): number {
  return isCompact(density) ? 1 : 2
}

/** 第一行（主题、时间）的高度：1.5 倍字号，是原来行盒的默认高度。 */
export function msgHeadHeight(scale: number): number {
  return Math.round(UI_BASE_FONT * scale * 1.5)
}

/** 内容一行的行高：宽松 1.45 倍、紧凑 1.35 倍字号（原来样式表里 --msg-lh 的倍数）。 */
export function msgBodyLineHeight(scale: number, density: string | undefined): number {
  return Math.round(UI_BASE_FONT * scale * (isCompact(density) ? 1.35 : 1.45))
}

/** 第一行和内容块之间的间距。 */
export const MSG_MAIN_GAP = 2
/** 内容块自己的上下内边距。 */
export const MSG_MAIN_PAD_Y = 1
/** 行底部比顶部多留的空白：内容块原来离行底只有 1 像素，看着像贴在下一条的底色上（2026-12-14 用户截图）。
 *  估行高和样式表（--msg-row-pb）都用它。 */
export const MSG_ROW_PAD_BOTTOM = 4
