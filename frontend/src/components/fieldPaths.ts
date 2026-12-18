// 字段路径的拆分：把 "a.b[].c" 这样的路径拆成一级一级的键名，数组的元素单独记作 []。
// 从 StatsPanel 挪出来给 FieldTree 共用（2026-12-14，选择字段的弹框也用这棵树）。

/** 把字段路径拆成一级一级的键名，数组的元素单独记作 []。和桌面端 splitPath 是同一种拆法。
 *  键名本身带点的时候拆不准，这种键很少见，只影响显示。 */
export function splitFieldPath(path: string): string[] {
  const out: string[] = []
  let start = 0
  for (let i = 0; i < path.length; ) {
    if (path[i] === '.') {
      if (i > start) out.push(path.slice(start, i))
      i++
      start = i
    } else if (path[i] === '[' && path[i + 1] === ']') {
      if (i > start) out.push(path.slice(start, i))
      out.push('[]')
      i += 2
      start = i
    } else {
      i++
    }
  }
  if (start < path.length) out.push(path.slice(start))
  return out
}
