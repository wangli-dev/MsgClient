// 布局密度：界面代码里跟行高有关的几个数，和 styles.css 里 data-density 的两组变量一一对应，改一处要同时改另一处。

/** 现在是不是紧凑布局。设置里的 density 是 compact 时为真，其它情况（没填、cozy）都是宽松。 */
export function isCompact(density: string | undefined): boolean {
  return density === 'compact'
}

/** 主题树里一行多高。列表是按位置摆的，要在画出来之前就知道每行的高度（样式表里 .tree-line 的高度再加一行之间的 2 像素）。
 *  one 是只有主题名的一行，two 是下面还带着名下最新一条消息的行，head 是“收藏的主题”那个分组标题。 */
export function treeRowHeights(density: string | undefined): { one: number; two: number; head: number } {
  return isCompact(density) ? { one: 25, two: 42, head: 22 } : { one: 29, two: 46, head: 26 }
}

/** 界面正文的基准字号。设置里的“界面字号”就是围绕它缩放的，行高也按它算。 */
export const UI_BASE_FONT = 14

/** 消息列表第一行（主题、时间）的高度：字号加一点上下留白，紧凑时留白小一些。
 *  scale 是全局字号的缩放比（界面字号 / 基准字号）。 */
export function msgHeadHeight(scale: number, density: string | undefined): number {
  return Math.round(UI_BASE_FONT * scale) + (isCompact(density) ? 8 : 12)
}

/** 消息列表里内容一行的行高。和样式表里 .msg-main 的行距（--msg-lh）是同一个倍数。 */
export function msgBodyLineHeight(scale: number, density: string | undefined): number {
  return Math.round(UI_BASE_FONT * scale * (isCompact(density) ? 1.35 : 1.45))
}
