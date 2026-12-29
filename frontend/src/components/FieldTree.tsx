// 字段树：把一批字段路径拼成一棵树、按展开状态摊成一行一行、画出来。统计面板和“内容里的字段”的选择弹框共用这一棵
// （2026-12-14 用户：选择字段重新弹框，复用统计逐行里的面板）。逐行样式照详情“格式化”视图的样子（"键": 值、括号开合、
// 每行多一个勾选框），同行样式把一个对象下的叶子字段排成横排；都能按字段名排序（不排序 / A→Z / Z→A）。
// 同级的勾选框必须在同一条竖线上：字段块的 padding-left 等于“一层缩进 + 箭头和间距”（样式表 .ftree 上的变量管）。
import { Fragment, useMemo, useState, type CSSProperties } from 'react'
import { splitFieldPath } from './fieldPaths'
import { LEVEL_COLORS, levelVar } from '../palette'
import { type FieldInfo } from '../types'
import { fmtNum } from '../format'
import { Icon } from './Icon'
import { JsonValue, TypeTags } from './fieldTreeBits'

/** FieldNode 是字段树上的一个节点：JSON 里的一层（或者清单里的一个字段）。 */
export interface FieldNode {
  /** 到这一级为止的路径（不含数组的记号），顶层是空串。只在树里认祖先和后代用。 */
  path: string
  /** 这一级的键名。 */
  name: string
  /** 这一级是数组。 */
  array: boolean
  /** 清单里就是这个字段的那一项：这一级自己是基本值（或者是基本值组成的数组）。 */
  leaf: FieldInfo | null
  kids: FieldNode[]
  /** 连它自己带所有下级，一共几个可以统计的字段。 */
  total: number
}

/** 新建一个节点。 */
function fieldNode(path: string, name: string): FieldNode {
  return { path, name, array: false, leaf: null, kids: [], total: 0 }
}

/** buildFieldTree 把平铺的字段清单拼成一棵树：按路径一级一级挂下去，`键名[]` 并进那个键名（标成数组）。
 *  清单是按路径排好序的，所以兄弟的先后就是字母顺序。 */
export function buildFieldTree(list: FieldInfo[]): FieldNode {
  const root = fieldNode('', '')
  for (const f of list) {
    if (f.path === '$') {
      root.leaf = f
      continue
    }
    const segs = splitFieldPath(f.path)
    let node = root
    let i = 0
    // 载荷本身是数组时，所有的字段都在最外面一层 [] 底下：记在根上
    if (segs[0] === '$') {
      root.array = true
      i = 2
    }
    for (; i < segs.length; i++) {
      const seg = segs[i]
      if (seg === '[]') {
        node.array = true
        continue
      }
      let kid = node.kids.find((k) => k.name === seg)
      if (!kid) {
        kid = fieldNode(node.path === '' ? seg : node.path + '.' + seg, seg)
        node.kids.push(kid)
      }
      node = kid
    }
    node.leaf = f
  }
  // 每个节点名下有几个字段：从下往上数
  const count = (n: FieldNode): number => {
    n.total = (n.leaf ? 1 : 0) + n.kids.reduce((sum, k) => sum + count(k), 0)
    return n.total
  }
  count(root)
  return root
}

/** 字段名的排序（2026-12-11 用户：统计支持按字段名称排序）：default 是清单本来的顺序（按路径），az、za 是按名称升序、降序。 */
export type FieldSort = 'default' | 'az' | 'za'

/** 比较两个字段名：不分大小写，数字按数值比（item2 排在 item10 前面）；读起来一样时按原文字节序，保证结果稳定。 */
function compareNames(a: string, b: string): number {
  const c = a.localeCompare(b, 'en', { numeric: true, sensitivity: 'base' })
  return c !== 0 ? c : a < b ? -1 : a > b ? 1 : 0
}

/** sortTree 把每一层里的字段按名称排好：只换同一层里的先后，层级不变。 */
export function sortTree(root: FieldNode, sort: FieldSort): FieldNode {
  if (sort === 'default') return root
  const walk = (n: FieldNode): FieldNode => ({ ...n, kids: n.kids.map(walk).sort((a, b) => (sort === 'za' ? -compareNames(a.name, b.name) : compareNames(a.name, b.name))) })
  return walk(root)
}

/** VRow 是画出来的一行：树上的哪个节点、在第几层、属于第几个顶层分组。
 *  chips 是同行展示时排在这一行里的叶子字段（这个节点的子字段里没有下级的那些）；bare 为真时这一行只有横排、不写名字（根那一行）。 */
interface VRow {
  node: FieldNode
  depth: number
  top: number
  chips?: FieldNode[]
  bare?: boolean
  /** 逐行模式里对象/数组的收尾那一行（照格式化视图的样子） */
  close?: boolean
  /** 这一行的括号用第几种层级色：同一层的兄弟容器按先后轮换（2026-12-12 用户：同等级的括号也用不同颜色） */
  tone?: number
  /** 从外到内每条缩进线的颜色序号 */
  tones?: number[]
}

/** flattenTree 按展开的状态把树摊成一行一行。open 为真时不管收没收起全部列出来（过滤字段的时候用）。
 *  flat 为真时同行展示：一个节点的叶子字段排在它自己那一行的横排里（见 VRow.chips），只有还带下级的子节点各自成行。
 *  flat 为假时逐行展示，照详情“格式化”视图的样子：最外面一层也画出来（{ 或 [ 开头、} 或 ] 收尾），
 *  每一级每个字段各占一行——叶子字段也要有自己的行，不然第二级展不开（2026-12-11 用户）。 */
function flattenTree(root: FieldNode, closed: Set<string>, open: boolean, flat: boolean): VRow[] {
  const out: VRow[] = []
  // 一个节点名下的叶子字段。收起了的节点连横排一起收；只有叶子字段的节点没有可点的箭头，横排就一直留着
  const chipsOf = (n: FieldNode): FieldNode[] => {
    if (!flat) return []
    const hasBranch = n.kids.some((k) => k.kids.length > 0)
    if (hasBranch && !open && closed.has(n.path)) return []
    return n.kids.filter((k) => k.kids.length === 0)
  }
  // 颜色按“层 + 同一层里兄弟容器的序号”轮换：同级的容器颜色各不相同，缩进线跟着它上面的容器走
  if (flat) {
    const base = root.leaf || root.array ? 1 : 0
    if (root.leaf || root.array) out.push({ node: root, depth: 0, top: 0, chips: chipsOf(root), tone: 0, tones: [] })
    else if (chipsOf(root).length > 0) out.push({ node: root, depth: 0, top: 0, chips: chipsOf(root), bare: true, tone: 0, tones: [] })
    const walk = (n: FieldNode, depth: number, top: number, guideTones: number[], sib: number) => {
      const tone = (depth + sib) % LEVEL_COLORS
      out.push({ node: n, depth, top, chips: chipsOf(n), tone, tones: guideTones })
      if (!(open || !closed.has(n.path))) return
      const childTones = [...guideTones, tone]
      let cs = 0
      for (const k of n.kids) if (k.kids.length > 0) walk(k, depth + 1, top, childTones, cs++)
    }
    let sib = 0
    root.kids.forEach((k, i) => {
      if (k.kids.length === 0) return
      walk(k, base, base + i, base >= 1 ? [0] : [], sib++)
    })
    return out
  }
  // 逐行：最外面一层一行，子字段各一行，收尾一行
  out.push({ node: root, depth: 0, top: 0, tone: 0, tones: [] })
  const walk = (n: FieldNode, depth: number, top: number, guideTones: number[], sib: number) => {
    const tone = (depth + sib) % LEVEL_COLORS
    out.push({ node: n, depth, top, tone, tones: guideTones })
    if (!(open || !closed.has(n.path))) return
    const childTones = [...guideTones, tone]
    let cs = 0
    n.kids.forEach((k) => walk(k, depth + 1, top, childTones, k.kids.length > 0 ? cs++ : cs))
    if (n.kids.length > 0) out.push({ node: n, depth, top, close: true, tone, tones: guideTones })
  }
  let sib = 0
  root.kids.forEach((k, i) => walk(k, 1, 1 + i, [0], k.kids.length > 0 ? sib++ : sib))
  if (root.kids.length > 0) out.push({ node: root, depth: 0, top: 0, close: true, tone: 0, tones: [] })
  return out
}

/** 一个节点名下所有的字段路径（它自己是基本值时也算一个）。 */
export function leafPaths(n: FieldNode, out: string[] = []): string[] {
  if (n.leaf) out.push(n.leaf.path)
  for (const k of n.kids) leafPaths(k, out)
  return out
}

/** 某个字段的所有上级在树里的路径（不含数组的记号）。展开它所在的位置时用。 */
export function ancestorsOf(path: string): string[] {
  const out: string[] = []
  let cur = ''
  for (const seg of splitFieldPath(path)) {
    if (seg === '$') continue
    if (seg === '[]') continue
    cur = cur === '' ? seg : cur + '.' + seg
    out.push(cur)
  }
  out.pop()
  return out
}

/** FieldTree 的入参。picked、onPick 管勾选；showValue 画每个字段的最新值（统计里用），弹框里不画。
 *  overflow 提醒字段太多只列出了一部分。 */
export interface FieldTreeProps {
  fields: FieldInfo[]
  picked: Set<string>
  onPick: (paths: string[], on: boolean) => void
  /** 每个字段的中文名（来自翻译规范），没有时不显示。 */
  names: Record<string, { name?: string; desc?: string }> | null
  /** 中文翻译显不显示。 */
  showTrans: boolean
  /** 逐行（false，照格式化视图）还是同行（true，叶子排横排）。 */
  flat: boolean
  /** 排序：清单本来的顺序、按名称升序、降序。 */
  sort: FieldSort
  /** 这个字段的明细画在这里（点字段名展开），不给就点了没反应。 */
  detailOf?: (path: string) => React.ReactNode
  /** 字段太多只列出了一部分时给一句提醒。 */
  overflow?: boolean
  /** 字段清单为空时显示的话。 */
  emptyText?: string
  /** 正在按关键字过滤（清单已经是筛过的）：不管收没收起全部列出来，命中的字段一眼都能看到。 */
  filtering?: boolean
  /** 收起了哪些节点（按路径记）。收起状态放在外面管：统计面板上的“全部展开 / 只留最上面一层”也要改它。 */
  closed: Set<string>
  onClosedChange: (next: Set<string>) => void
}

/** FieldTree 画一棵字段树：勾选、展开收起、逐行/同行两种样式、缩进线和按层级配色的括号。 */
export function FieldTree({ fields, picked, onPick, names, showTrans, flat, sort, detailOf, overflow, emptyText, filtering = false, closed, onClosedChange }: FieldTreeProps) {
  // 展开着明细的那个字段，空串表示都收着
  const [detail, setDetail] = useState('')
  // 鼠标正停在哪个分组上（它的路径）：名下的字段整组高亮
  const [hover, setHover] = useState('')

  const tree = useMemo(() => sortTree(buildFieldTree(fields), sort), [fields, sort])
  const rows = useMemo(() => flattenTree(tree, closed, filtering, flat), [tree, closed, flat, filtering])
  const pickedSet = picked

  const toggleNode = (n: FieldNode, on: boolean) => onPick(leafPaths(n), on)
  const toggleDetail = (path: string) => setDetail((d) => (d === path ? '' : path))
  const toggleOpen = (path: string) => {
    const next = new Set(closed)
    if (!next.delete(path)) next.add(path)
    onClosedChange(next)
  }
  /** 鼠标离开一行：不再高亮分组。 */
  const leaveHover = () => setHover('')
  /** 一个节点是不是正停在的那个分组的成员（或者就是它自己）。 */
  const inHover = (path: string) => hover !== '' && (path === hover || path.startsWith(hover + '.'))

  return (
    <div className="ftree" onMouseLeave={leaveHover}>
      {rows.map(({ node: n, depth, top, chips = [], bare, close, tone = 0, tones = [] }, i) => {
        // 同行展示：这个节点的叶子字段排在它这一行的横排里（chips）；bare 的那一行只有横排（根名下的顶层字段）
        const flatHere = chips.length > 0
        const branches = flat ? n.kids.filter((k) => k.kids.length > 0) : n.kids
        const kin = inHover(n.path)
        const kinHead = kin && n.path === hover
        const mine = n.leaf ? pickedSet.has(n.leaf.path) : false
        const mineCount = leafPaths(n).filter((p) => pickedSet.has(p)).length
        const on = mineCount > 0
        const tname = n.leaf ? names?.[n.leaf.path]?.name : names?.[n.path + (n.array ? '[]' : '')]?.name
        const closedHere = branches.length > 0 && closed.has(n.path)
        const branchTotal = branches.reduce((sum, k) => sum + k.total, 0)
        const isRoot = n.path === ''
        const topDepth = flat ? (tree.leaf || tree.array ? 1 : 0) : 1
        return (
          <Fragment key={(close ? 'c:' : '') + (n.path || '$')}>
            <div
              className={
                'frow' +
                (i % 2 === 1 && !flatHere ? ' is-odd' : '') +
                (on ? ' is-on' : '') +
                (kin ? ' is-kin' : '') +
                (kinHead ? ' is-kin-head' : '') +
                (top > 0 && depth === topDepth ? ' is-top' : '') +
                (n.leaf && detail === n.leaf.path ? ' is-detail' : '') +
                (flatHere ? ' is-flat' : '') +
                (!flat ? ' is-json' : '') +
                (close ? ' is-brace' : '')
              }
              style={{ '--depth': depth } as CSSProperties}
              data-path={n.leaf ? n.leaf.path : n.path}
              title={close || bare ? undefined : n.leaf ? `${n.leaf.path}\n最近的消息里出现 ${fmtNum(n.leaf.count)} 次，最新一次的值：${n.leaf.sample || '(空)'}\n${detailOf ? '点字段名看明细' : '点字段名勾选'}` : n.path}
              onMouseEnter={() => {
                if (bare || close) return
                if (n.kids.length > 0) setHover(n.path)
                else if (!inHover(n.path)) setHover('')
              }}
            >
              {!bare && (
                <>
                  {/* 缩进线：每深一层一条，竖着贯穿这一行，上下行连起来。正停在的分组那一条用强调色。
                      同行模式再多画一条“自己这一层”的线：它和字段块左边那条线、子对象行里代表本层的线是同一条竖线 */}
                  <span className="frow-guides" aria-hidden="true">
                    {Array.from({ length: flat ? depth + 1 : depth }, (_, d) => (
                      <i key={d} className={kin && d + 1 === hover.split('.').length ? 'is-group' : ''} style={{ left: 16 + d * 24, background: kin && d + 1 === hover.split('.').length ? undefined : levelVar(d < tones.length ? tones[d] : tone) }} />
                    ))}
                  </span>
                  {!close ? (
                    <>
                      <button
                        type="button"
                        className={'frow-twisty' + (branches.length === 0 ? ' is-empty' : '')}
                        title={branches.length === 0 ? undefined : closedHere ? '展开' : '收起'}
                        tabIndex={-1}
                        onClick={(e) => {
                          e.stopPropagation()
                          if (branches.length > 0) toggleOpen(n.path)
                        }}
                      >
                        {branches.length > 0 && <Icon name={closedHere ? 'chevronRight' : 'chevronDown'} size={12} />}
                      </button>
                      <input
                        type="checkbox"
                        checked={n.leaf ? mine : mineCount === n.total && mineCount > 0}
                        ref={(el) => {
                          if (el) el.indeterminate = mineCount > 0 && mineCount < n.total
                        }}
                        onClick={(e) => e.stopPropagation()}
                        onChange={(e) => toggleNode(n, e.target.checked)}
                      />
                    </>
                  ) : !flat ? (
                    /* 收尾括号那一行没有箭头和勾选框，但补上同样宽的两格占位，
                       括号和同级键名的左沿对齐（2026-12-28 用户：统计页面的字段缩进优化） */
                    <>
                      <span className="frow-twisty is-empty" aria-hidden="true" />
                      <span className="frow-check-lead" aria-hidden="true" />
                    </>
                  ) : null}
                  {close || !flat ? (
                    /* 逐行模式（以及收尾括号）：内容和中文名、类型都在一段行内文字里，长了自动换行；
                       同行模式只有对象标题（名字、中文名、数组、项数）走下面这一条 */
                    <span className="frow-line-body">
                      {close ? (
                        <span className="j-punct frow-json-brace" style={{ color: levelVar(tone) }}>{n.array ? ']' : '}'}</span>
                      ) : (
                        /* 逐行：照格式化视图的样子写 "键": 值，只是前面多一个勾选框（2026-12-11 用户） */
                        <span className="frow-json">
                          {isRoot ? (
                            tree.leaf ? <span className="j-punct">$: </span> : <span className="j-punct frow-json-brace" style={{ color: levelVar(0) }}>{tree.array ? '[' : '{'}</span>
                          ) : (
                            <>
                              <span
                                className="j-key frow-json-key"
                                title={n.leaf ? n.leaf.path : n.path}
                                onClick={(e) => {
                                  e.preventDefault()
                                  if (detailOf && n.leaf) toggleDetail(n.leaf.path)
                                  if (branches.length > 0) toggleOpen(n.path)
                                }}
                              >
                                "{n.name}"
                              </span>
                              <span className="j-punct">: </span>
                              {n.leaf ? <JsonValue info={n.leaf} /> : <span className="j-punct frow-json-brace" style={{ color: levelVar(tone) }}>{n.array ? '[' : '{'}</span>}
                            </>
                          )}
                          {isRoot && tree.leaf && <JsonValue info={tree.leaf} />}
                        </span>
                      )}
                      {!close && showTrans && tname && <span className="frow-tname">{tname}</span>}
                      {!close && !flat && n.leaf && <TypeTags types={n.leaf.types} />}
                      {/* 名下有多少个字段：做成一个淡底小徽标（原来前面带个 { 的括号字符，和键名、开括号黏在一起很乱，2026-12-15 用户） */}
                      {!close && branches.length > 0 && <span className="muted small frow-count">{flat ? branchTotal : n.total} 项</span>}
                    </span>
                  ) : (
                    <span className="frow-head">
                      <span
                        className={'frow-name' + (n.kids.length === 0 ? ' mono' : '') + (tname ? ' has-name' : '')}
                        title={n.leaf ? n.leaf.path : n.path}
                        onClick={(e) => {
                          e.preventDefault()
                          if (detailOf && n.leaf) toggleDetail(n.leaf.path)
                          if (branches.length > 0) toggleOpen(n.path)
                        }}
                      >
                        {isRoot ? (tree.array ? '(数组元素)' : '(载荷本身)') : n.name}
                      </span>
                      {showTrans && tname && <span className="frow-tname">{tname}</span>}
                      {n.array && <span className="frow-array" title="数组：每个元素里都有下面的字段，统计时所有元素合在一起">数组</span>}
                      {branches.length > 0 && <span className="muted small frow-count">{flat ? branchTotal : n.total} 项</span>}
                    </span>
                  )}
                </>
              )}
              {/* 同行展示：这个对象的字段块在下面，缩进一层、带自己的缩进线 */}
              {flatHere && (
                <span className={'frow-flat' + (bare ? ' is-root' : '')} style={{ '--lv': levelVar(tone) } as CSSProperties}>
                  {chips.map((k) => {
                    const kt = k.leaf ? names?.[k.leaf.path]?.name : undefined
                    const kOn = pickedSet.has(k.leaf?.path ?? '')
                    const kDetail = !!k.leaf && detail === k.leaf.path
                    return (
                      <label key={k.name} className={'frow-flat-item' + (kOn ? ' is-on' : '') + (kDetail ? ' is-detail' : '')} title={`${k.leaf?.path ?? k.name}\n最近的消息里出现 ${fmtNum(k.leaf?.count ?? 0)} 次，最新一次的值：${k.leaf?.sample || '(空)'}`}>
                        <input type="checkbox" checked={kOn} onChange={(e) => toggleNode(k, e.target.checked)} />
                        <span className="mono frow-flat-name" onClick={() => k.leaf && detailOf && toggleDetail(k.leaf.path)}>
                          {k.name}
                        </span>
                        {showTrans && kt && <span className="frow-tname">{kt}</span>}
                        {k.array && <span className="frow-array">数组</span>}
                        <TypeTags types={k.leaf?.types} />
                      </label>
                    )
                  })}
                </span>
              )}
            </div>
            {detailOf && n.leaf && !bare && !close && detail === n.leaf.path && <div className="stat-detail" style={{ '--depth': depth } as CSSProperties}>{detailOf(n.leaf.path)}</div>}
            {detailOf && flatHere && chips.map((k) => (k.leaf && detail === k.leaf.path ? <div key={k.leaf.path} className="stat-detail" style={{ '--depth': depth } as CSSProperties}>{detailOf(k.leaf.path)}</div> : null))}
          </Fragment>
        )
      })}
      {overflow && <div className="muted small stats-overflow">字段太多，只列出了其中一部分。可以用上面的框过滤，或者换一个更具体的主题。</div>}
      {rows.length === 0 && emptyText && <div className="muted small stats-pad">{emptyText}</div>}
    </div>
  )
}
