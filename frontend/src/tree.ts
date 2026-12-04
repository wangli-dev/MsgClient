// 主题树在界面上的数据模型。一个连接一棵树。
// 树只保存界面已经展开过的那部分节点，所以几十万个主题也只占很少的内存；
// 数据放在普通的映射里按需修改，组件通过版本号订阅变化。
import { useSyncExternalStore } from 'react'
import type { BranchLevel, NodeInfo } from './types'

/** 树上的一行：节点和它所在的层级，根的直接子节点层级是 0。 */
export interface TreeRow {
  node: NodeInfo
  depth: number
}

/** TreeModel 是一棵已经取到界面上的主题树。 */
export class TreeModel {
  /** 节点编号到节点摘要。 */
  readonly nodes = new Map<number, NodeInfo>()
  /** 完整主题到节点编号。收藏的主题是按主题去找节点的，要有这个索引。 */
  private idByFull = new Map<string, number>()
  /** 节点编号到它直接子节点的编号，按名称排序。 */
  readonly childIds = new Map<number, number[]>()
  /** 展开的节点，根节点的编号是 0。 */
  readonly expanded = new Set<number>([0])
  /** 已经取回过子节点的节点。 */
  readonly loaded = new Set<number>()
  /** 节点编号到上次取回它子节点时的子节点数。 */
  readonly childCount = new Map<number, number>()
  /** 当前选中的节点，0 表示没有选中。 */
  selected = 0

  private version = 0
  /** 连续写入多项时先暂停通知，写完由 commit 一次性通知，界面只重画一次。 */
  private held = false
  private listeners = new Set<() => void>()
  private rows: TreeRow[] = []
  private rowsVersion = -1
  private depthOf = new Map<number, number>()
  /** 节点编号到它上级的编号，最上面一层的上级是根节点 0。 */
  private parentOf = new Map<number, number>()

  /** 订阅变化，返回取消订阅的函数。给 React 的 useSyncExternalStore 用。 */
  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn)
    return () => {
      this.listeners.delete(fn)
    }
  }

  /** 当前的版本号。 */
  snapshot = (): number => this.version

  private touch(): void {
    this.version++
    if (this.held) return
    for (const fn of this.listeners) fn()
  }

  /** 连续写入多项之前调用：期间不通知界面。写完必须调 commit。 */
  beginBatch(): void {
    this.held = true
  }

  /** 结束一批写入，把这一批的变化一次性通知界面。 */
  commit(): void {
    this.held = false
    this.touch()
  }

  /** 写入一个节点的直接子节点。parent 是节点编号，infos 是桌面端返回的子节点摘要。 */
  setChildren(parent: number, infos: NodeInfo[]): void {
    for (const n of infos) {
      this.nodes.set(n.id, n)
      this.parentOf.set(n.id, parent)
      this.idByFull.set(n.full, n.id)
    }
    this.childIds.set(parent, infos.map((n) => n.id))
    this.childCount.set(parent, infos.length)
    this.loaded.add(parent)
    this.touch()
  }

  /** 写入一批有变化的节点。已展开的节点下面新冒出了子节点时，下次轮询会重新取它的子节点。 */
  applyUpdates(infos: NodeInfo[]): void {
    let changed = false
    for (const n of infos) {
      const known = this.childCount.get(n.id)
      // 这个节点下面比上次取的时候多了子节点：做个标记，等下次轮询重新取
      if (known !== undefined && n.children > known && this.expanded.has(n.id)) this.loaded.delete(n.id)
      if (this.nodes.has(n.id)) this.nodes.set(n.id, n)
      changed = true
    }
    if (changed) this.touch()
  }

  /** 写入一次“全部展开”取回来的几层数据，并把经过的节点都标成展开的。levels 从上到下排列。 */
  applyBranch(levels: BranchLevel[]): void {
    for (const level of levels) {
      for (const n of level.children ?? []) {
        this.nodes.set(n.id, n)
        this.parentOf.set(n.id, level.parent)
        this.idByFull.set(n.full, n.id)
      }
      this.childIds.set(level.parent, (level.children ?? []).map((n) => n.id))
      this.childCount.set(level.parent, level.children?.length ?? 0)
      this.loaded.add(level.parent)
      this.expanded.add(level.parent)
    }
    this.touch()
  }

  /** 按完整主题取节点编号，树上还没有这个主题时返回 0。 */
  idOf(full: string): number {
    return this.idByFull.get(full) ?? 0
  }

  /** 记下一个不在当前展开范围内的节点，例如收藏的主题。info 是它的摘要。 */
  putNode(info: NodeInfo): void {
    if (!this.nodes.has(info.id)) this.parentOf.set(info.id, 0)
    this.nodes.set(info.id, info)
    this.idByFull.set(info.full, info.id)
  }

  /** 一个节点的完整主题，取不到时返回空串。 */
  fullOf(id: number): string {
    return this.nodes.get(id)?.full ?? ''
  }

  /** forget 从界面上抹掉一个节点。 */
  private forget(id: number): void {
    const full = this.nodes.get(id)?.full
    if (full !== undefined && this.idByFull.get(full) === id) this.idByFull.delete(full)
    this.nodes.delete(id)
    this.childIds.delete(id)
    this.loaded.delete(id)
    this.expanded.delete(id)
    this.childCount.delete(id)
    this.parentOf.delete(id)
  }

  /** 需要重新取子节点的节点：正展开着，但子节点还没取回或者已经变多。 */
  nodesToLoad(): number[] {
    const out: number[] = []
    for (const id of this.expanded) {
      if (!this.loaded.has(id)) out.push(id)
    }
    return out
  }

  /** 让根节点的子节点在下一轮轮询里重新取一遍。换了显示系统主题之类的设置之后用。 */
  reloadRoot(): void {
    this.loaded.delete(0)
  }

  /** 把一个节点的各级上级都标成展开的，选中的主题被收在中间哪一层时把它露出来。id 是节点编号。 */
  reveal(id: number): void {
    let changed = false
    for (let cur = this.parentOf.get(id) ?? 0; cur !== 0; cur = this.parentOf.get(cur) ?? 0) {
      if (!this.expanded.has(cur)) {
        this.expanded.add(cur)
        changed = true
      }
    }
    if (changed) this.touch()
  }

  /** 把一棵子树里的全部节点编号列出来，取消watch 时用。 */
  descendants(id: number): number[] {
    const out: number[] = []
    const walk = (cur: number) => {
      for (const cid of this.childIds.get(cur) ?? []) {
        out.push(cid)
        walk(cid)
      }
    }
    walk(id)
    return out
  }

  /** 展开一个节点。 */
  expand(id: number): void {
    if (this.expanded.has(id)) return
    this.expanded.add(id)
    this.touch()
  }

  /** 收起一个节点，并丢掉它子树的数据，下次展开时重新取。 */
  collapse(id: number): void {
    this.expanded.delete(id)
    const gone = this.descendants(id)
    for (const gid of gone) this.forget(gid)
    this.loaded.delete(id)
    this.childCount.delete(id)
    this.childIds.set(id, [])
    this.touch()
  }

  /** 收起所有节点，只留最上面一层。返回不再显示的节点编号，调用方据此告诉桌面端不用再为它们准备数据。 */
  collapseAll(): number[] {
    const gone: number[] = []
    const top = this.childIds.get(0) ?? []
    for (const cid of top) {
      for (const gid of this.descendants(cid)) gone.push(gid)
      this.expanded.delete(cid)
      this.loaded.delete(cid)
      this.childCount.delete(cid)
      this.childIds.set(cid, [])
    }
    // 选中的节点被收起来了，选中就落在它最上面一级的祖先上
    if (this.selected !== 0 && !top.includes(this.selected) && this.nodes.has(this.selected)) {
      let cur = this.nodes.get(this.selected)
      while (cur && !top.includes(cur.id)) cur = this.nodes.get(this.parentOf.get(cur.id) ?? 0)
      this.selected = cur?.id ?? 0
    }
    for (const gid of gone) this.forget(gid)
    this.touch()
    return gone
  }

  /** 选中一个节点，0 表示取消选中。 */
  select(id: number): void {
    if (this.selected === id) return
    this.selected = id
    this.touch()
  }

  /** 清空整棵树，回到只有根节点的状态。 */
  reset(): void {
    this.nodes.clear()
    this.childIds.clear()
    this.childCount.clear()
    this.loaded.clear()
    this.expanded.clear()
    this.parentOf.clear()
    this.idByFull.clear()
    this.expanded.add(0)
    this.selected = 0
    this.touch()
  }

  /** 当前可见的全部行，也就是展开着的节点。结果按版本缓存。 */
  visibleRows(): TreeRow[] {
    if (this.rowsVersion === this.version) return this.rows
    const out: TreeRow[] = []
    this.depthOf.clear()
    const walk = (id: number, depth: number) => {
      for (const cid of this.childIds.get(id) ?? []) {
        const node = this.nodes.get(cid)
        if (!node) continue
        out.push({ node, depth })
        this.depthOf.set(cid, depth)
        if (this.expanded.has(cid)) walk(cid, depth + 1)
      }
    }
    walk(0, 0)
    this.rows = out
    this.rowsVersion = this.version
    return out
  }

  /** 一个节点的层级，不在可见行里返回 0。 */
  depth(id: number): number {
    this.visibleRows()
    return this.depthOf.get(id) ?? 0
  }
}

/** 每个打开的连接一棵树，按连接编号存放。 */
export const treeModels = new Map<string, TreeModel>()

/** 取一个连接的树，没有就新建。 */
export function treeOf(connId: string): TreeModel {
  let m = treeModels.get(connId)
  if (!m) {
    m = new TreeModel()
    treeModels.set(connId, m)
  }
  return m
}

/** 关闭页签时丢掉它的树。 */
export function dropTree(connId: string): void {
  treeModels.delete(connId)
}

/** 在组件里订阅一棵树的变化，树变了组件会重新渲染。 */
export function useTree(connId: string): TreeModel {
  const model = treeOf(connId)
  useSyncExternalStore(model.subscribe, model.snapshot)
  return model
}

/**
 * 主题层级用的配色，按层级轮流取。
 * 只用蓝、青、绿青、靛这一族冷色，相邻层级的色差不大：不用红、橙、黄这类刺眼的告警色，也不用绿色和强调色，
 * 免得和“已连接”的状态点、选中效果混淆。
 * 深浅两套都按文字对比度核对过：在主题树的面板底色、悬停行和选中行上都不低于 4.5:1。
 */
const LEVEL_COLORS_DARK = ['#93c5fd', '#2dd4bf', '#a5b4fc', '#22d3ee', '#7dd3fc']
const LEVEL_COLORS_LIGHT = ['#1d4ed8', '#115e59', '#4338ca', '#155e75', '#075985']

/** 按层级取颜色。theme 是界面实际使用的主题。 */
export function levelColor(depth: number, theme: 'dark' | 'light'): string {
  const palette = theme === 'dark' ? LEVEL_COLORS_DARK : LEVEL_COLORS_LIGHT
  return palette[depth % palette.length]
}
