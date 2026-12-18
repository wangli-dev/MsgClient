// 字段树行里画值的两个小组件：最新值（照格式化视图的样子着色）和类型标签。从 StatsPanel 挪出来给 FieldTree 共用。
import { type FieldInfo } from '../types'

/** JsonValue 照格式化视图的样子写一个字段的最新值：字符串带引号、按类型着色，太长的截短（完整值在提示里）。 */
export function JsonValue({ info }: { info: FieldInfo }) {
  const t = (info.types ?? [])[0]
  const cls = t === 'number' ? 'j-number' : t === 'bool' ? 'j-bool' : t === 'null' ? 'j-null' : 'j-string'
  let text = info.sample ?? ''
  if (t === 'string') text = '"' + text + '"'
  if (text.length > 60) text = text.slice(0, 60) + '…'
  return (
    <span className={cls + ' frow-json-val'} title={info.sample || '(空)'}>
      {text === '' ? '(空)' : text}
    </span>
  )
}

/** TypeTags 把一个字段出现过的类型标出来（N 数字、S 字符串、B 布尔、O 对象）。 */
export function TypeTags({ types }: { types: string[] | null | undefined }) {
  return (
    <span className="stat-types">
      {(types ?? []).map((t) => (
        <span key={t} className={'tag' + (t === 'number' ? ' tag-num' : '')} title={t}>
          {t === 'number' ? 'N' : t === 'string' ? 'S' : t === 'bool' ? 'B' : t === 'object' ? 'O' : t === 'null' ? '∅' : t[0].toUpperCase()}
        </span>
      ))}
    </span>
  )
}
