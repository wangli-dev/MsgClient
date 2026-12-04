// 左侧图标栏的顺序：用户可以拖动排序，记在本机。
export const RAIL_KEYS = ['conn', 'tree', 'messages', 'main', 'publish', 'clients', 'record', 'log'] as const

const KEY = 'msgclient.railOrder'

/** 读出记住的顺序，缺的补到后面。 */
export function loadRailOrder(): string[] {
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) ?? '[]') as string[]
    const order = saved.filter((k) => (RAIL_KEYS as readonly string[]).includes(k))
    for (const k of RAIL_KEYS) if (!order.includes(k)) order.push(k)
    return order
  } catch {
    return [...RAIL_KEYS]
  }
}

/** 把一个图标拖到另一个图标上：after 为假时放在它前面，为真时放在它后面。 */
export function moveRailKey(order: string[], from: string, to: string, after = false): string[] {
  if (from === to) return order
  const next = order.filter((k) => k !== from)
  let at = next.indexOf(to)
  if (at < 0) return order
  if (after) at += 1
  next.splice(at, 0, from)
  return next
}

/** 记下顺序。 */
export function saveRailOrder(order: string[]): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(order))
  } catch {
    // 存不下就算了，下次打开回到默认顺序
  }
}
