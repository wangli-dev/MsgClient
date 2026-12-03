// Ctrl+F 的处理：把焦点送到当前正在看的那个面板的搜索框上。
// 每个面板的搜索框写法不一样，这里按“弹窗 → 焦点所在的面板 → 右边当前这一页 → 消息、主题、连接”的顺序找一个看得见的。
import type { Settings } from './types'
import { LAYOUT_DEFAULTS, panelSize } from './types'

/** 元素在页面上看得见（没有 display:none、不在收起的面板里）。 */
function visible(el: HTMLElement | null): el is HTMLElement {
  if (!el) return false
  if (el.offsetParent === null && getComputedStyle(el).position !== 'fixed') return false
  return !el.closest('[aria-hidden="true"]')
}

/** 把焦点放到元素上，顺便选中原来的字，接着敲就是新关键字。 */
function focus(el: HTMLElement | null): boolean {
  if (!visible(el)) return false
  el.focus()
  if (el instanceof HTMLInputElement) el.select()
  return true
}

/** 把焦点送到当前面板的搜索框。没有可用的搜索框时返回 false。 */
export function focusSearch(): boolean {
  // 有弹窗时先找弹窗里的搜索框（服务器主题、设置一类）
  const modal = [...document.querySelectorAll<HTMLElement>('.modal, .side-modal')].find(visible)
  if (modal) {
    const input = [...modal.querySelectorAll<HTMLInputElement>('input.input, input[type="search"], input[type="text"]')].find(visible)
    if (focus(input ?? null)) return true
  }
  // 焦点在哪个面板里就用哪个面板的搜索框
  const current = document.activeElement as HTMLElement | null
  const panels: [string, string][] = [
    ['.msg-panel', '.msg-filter input'],
    ['.tree-panel', '.tree-filter input'],
    ['.stats-panel', '.inline-filter input'],
    ['.clients-panel', '.inline-filter input'],
    ['.log-panel', '.inline-filter input'],
    ['.conn-page', '.conn-search input'],
    ['.detail-panel', '.j-find input'],
  ]
  for (const [panel, input] of panels) {
    if (current?.closest(panel) && focus(document.querySelector<HTMLInputElement>(panel + ' ' + input))) return true
  }
  // 焦点不在面板里：看右边这一列现在开的是哪一页
  const pane = document.querySelector('.drawer-tabs .seg-item.is-active')?.textContent?.trim()
  if (pane === '统计' && focus(document.querySelector<HTMLInputElement>('.stats-panel .inline-filter input'))) return true
  if (pane === '客户端' && focus(document.querySelector<HTMLInputElement>('.clients-panel .inline-filter input'))) return true
  if (pane === '日志' && focus(document.querySelector<HTMLInputElement>('.log-panel .inline-filter input'))) return true
  if (pane === '详情') {
    if (focus(document.querySelector<HTMLInputElement>('.detail-panel .j-find input'))) return true
    // 查找框收着：点一下工具栏上的放大镜，打开之后再把焦点放进去
    const btn = [...document.querySelectorAll<HTMLButtonElement>('.detail-tools button')].find((b) => (b.title || '').startsWith('查找'))
    if (btn && visible(btn)) {
      btn.click()
      window.setTimeout(() => focus(document.querySelector<HTMLInputElement>('.detail-panel .j-find input')), 60)
      return true
    }
  }
  // 再按消息、主题、连接列表的顺序找
  for (const sel of ['.msg-panel .msg-filter input', '.tree-panel .tree-filter input', '.conn-search input']) {
    if (focus(document.querySelector<HTMLInputElement>(sel))) return true
  }
  // 主题抽屉收着的时候里面那个框看不见：让上层把这个事件交给“展开主题抽屉”的处理
  return false
}

/** 按记住的宽度取连接抽屉的宽度，和会话页面里用的默认值一致。 */
export function connectionDrawerWidth(layout: Settings['layout'] | undefined): number {
  return panelSize(layout?.sidebar, LAYOUT_DEFAULTS.sidebar, 200, 480)
}
