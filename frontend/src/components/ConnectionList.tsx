// 连接列表：启动后首先看到的页面，开了页签之后是会话页面最左边的一个抽屉。双击打开连接，拖动排序，其余操作都在右键菜单里；
// 可以按类型分组，也可以自己建分组。鼠标停在一个连接上会浮出它的详情。
import { useEffect, useMemo, useRef, useState } from 'react'
import { errMsg, svc } from '../api'
import { fmtDateTime } from '../format'
import { useStore } from '../store'
import { addressOf, addressText, aliyunClientId, aliyunUser, groupOf, newConnection, specTextOf, type ConfigImportResult, type Connection, typeOf } from '../types'
import { ImportDialog, type ImportSource } from './ImportDialog'
import { Icon } from './Icon'
import { askConfirm, Button, ConnectionIcon, ContextMenu, HoverCard, IconButton, Menu, StateBadge, useHoverAnchor, type MenuItem } from './ui'

/** 连接列表的分组方式：不分组、按连接类型自动分组、用户自己的分组。 */
type Grouping = 'none' | 'type' | 'custom'

/** 自定义分组里，没有分组的连接所在的那一组。 */
const UNGROUPED = '未分组'

/** 列表里的一行：要么是一个分组的标题，要么是一个连接。 */
type Row =
  | { kind: 'group'; name: string; count: number }
  | { kind: 'conn'; conn: Connection; odd: boolean; group: string }

interface ListProps {
  /** 从列表里打开了一条连接之后调用。 */
  onOpened?: () => void
  /** 开始打开一条连接之前调用。弹出面板用它先把自己收起来，免得会话页面和连接列表同时渲染。 */
  onBeforeOpen?: () => void
}

/** ConnectionList 显示全部连接。 */
export function ConnectionList({ onOpened, onBeforeOpen }: ListProps) {
  const connections = useStore((s) => s.connections)
  const testing = useStore((s) => s.testing)
  const tabs = useStore((s) => s.tabs)
  const sessionStates = useStore((s) => s.sessionStates)
  const grouping = (useStore((s) => s.settings?.connGrouping) || 'none') as Grouping
  const openTab = useStore((s) => s.openTab)
  const closeTab = useStore((s) => s.closeTab)
  const refresh = useStore((s) => s.refreshConnections)
  const setEditing = useStore((s) => s.setEditing)
  const toast = useStore((s) => s.toast)
  const bumpAiConfig = useStore((s) => s.bumpAiConfig)
  const toggleTest = useStore((s) => s.toggleTest)
  const reorderConnections = useStore((s) => s.reorderConnections)
  const [selected, setSelected] = useState<string | null>(null)
  const [importSource, setImportSource] = useState<ImportSource | null>(null)
  const [query, setQuery] = useState('')
  const [menu, setMenu] = useState<{ x: number; y: number; conn?: Connection; group?: string } | null>(null)
  const [groups, setGroups] = useState<string[]>([])
  const [closedGroups, setClosedGroups] = useState<Record<string, boolean>>({})
  const [creating, setCreating] = useState(false)
  const [newName, setNewName] = useState('')
  const [renaming, setRenaming] = useState<string | null>(null)
  // 正在拖动的连接，以及它此刻拖到了哪个目标上。目标是连接编号，或者“g:分组名”表示一个分组的标题
  const [drag, setDrag] = useState<string | null>(null)
  const [over, setOver] = useState<string | null>(null)
  const newNameRef = useRef<HTMLInputElement>(null)
  // 连接列表的滚动容器：刚保存的新连接要滚到看得见的位置
  const listRef = useRef<HTMLDivElement>(null)

  const run = async (fn: () => Promise<unknown>) => {
    try {
      await fn()
    } catch (e) {
      toast(errMsg(e), 'error')
    }
  }

  const loadGroups = async () => {
    try {
      setGroups((await svc.ListGroups()) ?? [])
    } catch (e) {
      toast(errMsg(e), 'error')
    }
  }

  useEffect(() => {
    void loadGroups()
  }, [])

  useEffect(() => {
    if (creating) newNameRef.current?.focus()
  }, [creating])

  const q = query.trim().toLowerCase()

  const rows = useMemo<Row[]>(() => {
    const shown = q === '' ? connections : connections.filter((c) => `${c.name} ${addressText(c)} ${typeOf(c)}`.toLowerCase().includes(q))
    if (grouping === 'none') return shown.map((conn, i) => ({ kind: 'conn', conn, odd: i % 2 === 1, group: '' }))
    // 同一个分组里成员的先后沿用连接列表的顺序
    const names: string[] = []
    const members = new Map<string, Connection[]>()
    if (grouping === 'type') {
      for (const c of shown) {
        // 分组标题只写协议，不带版本；版本照旧显示在连接的标签上
        const name = groupOf(c)
        if (!members.has(name)) {
          members.set(name, [])
          names.push(name)
        }
        members.get(name)!.push(c)
      }
    } else {
      // 自定义分组按创建的先后排列，空着的也列出来；没有分组的放在最后
      for (const name of groups) {
        members.set(name, shown.filter((c) => c.group === name))
        names.push(name)
      }
      const rest = shown.filter((c) => !c.group || !groups.includes(c.group))
      if (rest.length > 0) {
        members.set(UNGROUPED, rest)
        names.push(UNGROUPED)
      }
    }
    const out: Row[] = []
    let n = 0
    for (const name of names) {
      out.push({ kind: 'group', name, count: members.get(name)?.length ?? 0 })
      // 收起的分组只留标题
      if (closedGroups[name]) continue
      for (const conn of members.get(name) ?? []) out.push({ kind: 'conn', conn, odd: n++ % 2 === 1, group: name })
    }
    return out
  }, [connections, grouping, groups, q, closedGroups])

  // 刚保存的新连接（2026-12-16 用户：保存的连接在连接列表找不到）：选中它并滚到看得见的位置。
  // 按自定义分组时，没有分组的新连接排在最末尾的“未分组”里，列表一长就落在屏幕外面，看着像没存上
  const revealConn = useStore((s) => s.revealConn)
  useEffect(() => {
    if (!revealConn) return
    setSelected(revealConn.id)
    // 等这一行画出来再滚；列表的滚动容器是 .conn-list
    const t = window.setTimeout(() => {
      const list = listRef.current
      const row = list?.querySelector<HTMLElement>('[data-conn-id="' + revealConn.id.replace(/"/g, '') + '"]')
      row?.scrollIntoView({ block: 'nearest' })
    }, 50)
    return () => window.clearTimeout(t)
  }, [revealConn])

  const setGrouping = async (mode: Grouping) => {
    const st = useStore.getState().settings
    if (!st || st.connGrouping === mode) return
    const next = { ...st, connGrouping: mode }
    useStore.setState({ settings: next })
    try {
      await svc.SaveSettings(next)
    } catch (e) {
      toast(`保存设置失败：${errMsg(e)}`, 'error')
    }
  }

  const setGroupOf = async (id: string, name: string) => {
    await run(async () => {
      await svc.SetConnectionGroup(id, name)
      await refresh()
    })
  }

  /** 新建一个分组，名字取自输入框。 */
  const createGroup = async () => {
    const name = newName.trim()
    if (name === '') return
    await run(async () => {
      await svc.CreateGroup(name)
      setCreating(false)
      setNewName('')
      await loadGroups()
    })
  }

  /** 给一个分组改名。old 是现在的名字，next 是新名字。 */
  const renameGroup = async (old: string, next: string) => {
    setRenaming(null)
    const name = next.trim()
    if (name === '' || name === old) return
    await run(async () => {
      await svc.RenameGroup(old, name)
      await Promise.all([loadGroups(), refresh()])
    })
  }

  const deleteGroup = async (name: string) => {
    const ok = await askConfirm({ title: '删除分组', body: `删除分组“${name}”？分组里的连接会变成未分组，连接本身不受影响。`, ok: '删除', danger: true })
    if (!ok) return
    await run(async () => {
      await svc.DeleteGroup(name)
      await Promise.all([loadGroups(), refresh()])
    })
  }

  /** 把一个连接拖到某个位置。target 是目标连接的编号（放在它的位置上），或者“g:分组名”（放到那个分组的末尾）。 */
  const drop = async (id: string, target: string) => {
    const order = connections.map((c) => c.id)
    const from = order.indexOf(id)
    if (from < 0) return
    order.splice(from, 1)
    let index = -1
    if (target.startsWith('g:')) {
      const name = target.slice(2)
      const mates = connections.filter((c) => c.id !== id && (grouping === 'custom' ? c.group === name : groupOf(c) === name))
      const last = mates[mates.length - 1]
      index = last ? order.indexOf(last.id) + 1 : order.length
    } else {
      index = order.indexOf(target)
    }
    if (index < 0) return
    order.splice(index, 0, id)
    await reorderConnections(order)
    // 自定义分组里，把连接拖到某个分组的成员或标题上，就是把它挪进这个分组
    if (grouping === 'custom') {
      const name = target.startsWith('g:') ? target.slice(2) : (connections.find((c) => c.id === target)?.group ?? '')
      const want = name === UNGROUPED ? '' : name
      if ((connections.find((c) => c.id === id)?.group ?? '') !== want) await setGroupOf(id, want)
    }
  }

  /** 把一个连接往上或往下挪一位。step 是 -1 或 1。 */
  const moveBy = async (id: string, step: number) => {
    const order = connections.map((c) => c.id)
    const i = order.indexOf(id)
    const j = i + step
    if (i < 0 || j < 0 || j >= order.length) return
    ;[order[i], order[j]] = [order[j], order[i]]
    await reorderConnections(order)
  }

  const doDelete = async (c: Connection) => {
    const ok = await askConfirm({
      title: '删除连接',
      body: (
        <>
          确定删除连接“{c.name}”吗？它保存的密码和发送历史也会一起删除，删掉之后收不回来。
        </>
      ),
      ok: '删除',
      danger: true,
    })
    if (!ok) return
    const id = c.id
    void run(async () => {
      await svc.DeleteConnection(id)
      if (tabs.includes(id)) await closeTab(id)
      setSelected(null)
      await refresh()
    })
  }

  /** 复制连接配置到剪贴板。带密码时先确认，因为剪贴板里会有明文密码。 */
  const doCopy = async (c: Connection, withPasswords: boolean) => {
    if (withPasswords && !(await askConfirm({ title: '复制带密码的配置', body: '剪贴板里会有明文密码，用完之后记得复制点别的内容把它冲掉。', ok: '复制' }))) return
    void run(async () => {
      const n = await svc.CopyConnections([c.id], withPasswords)
      toast(`已复制 ${n} 个连接的链接、账号${withPasswords ? '、密码' : ''}和订阅，可以用“导入 → 从剪贴板导入”粘贴到别处`)
    })
  }

  /** 导入完成后刷新列表并提示。got 是导入带回来的东西，from 说明来自哪里。文件里带着 AI 助手的配置时它也导进来了：
   *  开着的 AI 助手面板要重新取配置（默认模型、模型的清单）。 */
  const importDone = async (got: ConfigImportResult | null, from: string) => {
    await refresh()
    const n = got?.connections?.length ?? 0
    const ai = [got?.providers ? `${got.providers} 个供应商` : '', got?.agents ? `${got.agents} 个本地 agent` : '', got?.mcp ? `${got.mcp} 个外部 MCP 服务` : ''].filter(Boolean)
    if (ai.length > 0) bumpAiConfig()
    if (n > 0 || ai.length > 0) toast(`已${from}导入 ${[n > 0 ? `${n} 个连接` : '', ai.length > 0 ? `AI 助手的配置（${ai.join('、')}）` : ''].filter(Boolean).join('和')}`)
  }

  /** 打开一条连接，打开之后告诉外面一声。 */
  /** 打开一条连接。onBeforeOpen 在开始打开之前就调用（弹出面板用它先把自己收起来，
   *  免得会话页面和连接列表同时渲染）；onOpened 在打开完成之后调用。 */
  const openConn = async (id: string) => {
    onBeforeOpen?.()
    await openTab(id)
    onOpened?.()
  }

  /** 把全部连接导出成一个文件。withPasswords 为 true 时带上密码；withAI 为 true 时连 AI 助手的配置一起
   *  （供应商的密钥跟着 withPasswords）。 */
  const exportAll = async (withPasswords: boolean, withAI = false) => {
    const n = await svc.ExportConnections([], withPasswords, withAI)
    if (n > 0 || withAI) toast(`已导出 ${[n > 0 ? `${n} 个连接` : '', withAI ? 'AI 助手的配置' : ''].filter(Boolean).join('和')}${withPasswords ? '（含密码和密钥）' : ''}`)
  }

  /** 一条连接在右键菜单里的操作。 */
  const connMenu = (c: Connection): MenuItem[] => {
    const index = connections.findIndex((x) => x.id === c.id)
    const running = !!testing[c.id]
    const items: MenuItem[] = [
      { label: '打开', icon: 'open', onClick: () => void openConn(c.id) },
      { label: '编辑…', icon: 'edit', title: '可以查看和修改保存的密码', onClick: () => setEditing(structuredClone(c)) },
      {
        label: '创建副本',
        icon: 'copy',
        title: '复制出一个一样的新连接，保存的密码也会复制',
        onClick: () => void run(async () => { await svc.DuplicateConnection(c.id); await refresh() }),
      },
      { label: '复制配置（含密码）', icon: 'copy', onClick: () => doCopy(c, true) },
      { label: '复制配置（不含密码）', icon: 'copy', onClick: () => doCopy(c, false) },
      { label: running ? '取消测试' : '测试连接', icon: running ? 'stop' : 'bolt', onClick: () => void toggleTest(c.id) },
      { label: '上移', icon: 'arrowUp', disabled: index <= 0, onClick: () => void moveBy(c.id, -1) },
      { label: '下移', icon: 'arrowDown', disabled: index < 0 || index >= connections.length - 1, onClick: () => void moveBy(c.id, 1) },
    ]
    if (groups.length > 0) {
      items.push({ separator: true }, { header: true, label: '移到分组' })
      for (const g of groups) items.push({ label: g, checked: c.group === g, onClick: () => void setGroupOf(c.id, g) })
      items.push({ label: '移出分组', disabled: !c.group, onClick: () => void setGroupOf(c.id, '') })
    }
    items.push({ separator: true }, { label: '删除…', icon: 'trash', danger: true, onClick: () => doDelete(c) })
    return items
  }

  const groupMenu = (name: string): MenuItem[] => [
    { label: '重命名分组…', icon: 'edit', onClick: () => setRenaming(name) },
    { label: '删除分组', icon: 'trash', danger: true, onClick: () => void deleteGroup(name) },
  ]

  const clearDrag = () => {
    setDrag(null)
    setOver(null)
  }

  return (
    <div className="conn-page">
      <div className="conn-toolbar">
        <Button kind="primary" icon="plus" onClick={() => setEditing(newConnection())}>
          新建连接
        </Button>
        <span className="spacer" />
        <Menu icon="folder" title="分组方式" label={grouping === 'type' ? '按类型' : grouping === 'custom' ? '自定义分组' : undefined}>
          <button type="button" onClick={() => void setGrouping('none')}>
            不分组
          </button>
          <button type="button" onClick={() => void setGrouping('type')}>
            按类型分组
          </button>
          <button type="button" onClick={() => void setGrouping('custom')}>
            自定义分组
          </button>
          <div className="menu-sep" />
          <button
            type="button"
            onClick={() => {
              // 分组是给自定义分组用的，新建时顺便切过去，新分组马上就能看到
              if (grouping !== 'custom') void setGrouping('custom')
              setCreating(true)
              setNewName('')
            }}
          >
            新建分组…
          </button>
        </Menu>
        <Menu icon="import" title="导入配置">
          <button type="button" onClick={() => void run(async () => await importDone(await svc.ImportConnections(), '从文件'))}>
            从导出的文件导入
          </button>
          <button type="button" onClick={() => void run(async () => await importDone(await svc.ImportFromClipboard(), '从剪贴板'))}>
            从剪贴板导入
          </button>
          <button type="button" onClick={() => setImportSource('mqttx')}>
            从本机的 MQTTX 导入…
          </button>
          <button type="button" onClick={() => setImportSource('explorer')}>
            从本机的 MQTT Explorer 导入…
          </button>
        </Menu>
        <Menu icon="download" title="导出配置">
          <button type="button" onClick={() => void run(() => exportAll(false))}>
            导出全部连接（不含密码）
          </button>
          <button
            type="button"
            onClick={() => {
              void askConfirm({ title: '导出带密码的配置', body: '导出的文件里会有明文密码，请妥善保管。', ok: '导出' }).then((ok) => {
                if (ok) void run(() => exportAll(true))
              })
            }}
          >
            导出全部连接（含密码）
          </button>
          <div className="menu-sep" />
          {/* AI 助手的配置是全局的（供应商、本地 agent、外部 MCP 服务），不只属于哪一条连接，所以只有“全部”这一种导法 */}
          <button type="button" onClick={() => void run(() => exportAll(false, true))}>
            导出连接和 AI 助手的配置（不含密码和密钥）
          </button>
          <button
            type="button"
            onClick={() => {
              void askConfirm({ title: '导出带密码和密钥的配置', body: '导出的文件里会有明文的密码和 AI 供应商的密钥，请妥善保管。', ok: '导出' }).then((ok) => {
                if (ok) void run(() => exportAll(true, true))
              })
            }}
          >
            导出连接和 AI 助手的配置（含密码和密钥）
          </button>
        </Menu>
      </div>

      <div className="conn-search">
        <Icon name="search" size={14} />
        <input className="input" placeholder="筛选连接…" value={query} onChange={(e) => setQuery(e.target.value)} />
        {query && <IconButton icon="close" title="清除" onClick={() => setQuery('')} />}
      </div>

      <div className="conn-list" ref={listRef}>
        {connections.length === 0 && (
          <div className="empty">还没有连接。点“新建连接”添加一个连接（MQTT、Kafka、Redis、串口、Modbus 等），或者从 MQTTX、MQTT Explorer 导入。</div>
        )}
        {creating && (
          <div className="group-edit">
            <Icon name="folder" size={14} />
            <input
              ref={newNameRef}
              className="input"
              placeholder="新分组的名称，回车确定"
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void createGroup()
                if (e.key === 'Escape') setCreating(false)
              }}
            />
            <IconButton icon="close" title="取消" onClick={() => setCreating(false)} />
          </div>
        )}
        {rows.map((row) =>
          row.kind === 'group' ? (
            <div
              key={'g:' + row.name}
              className={'group-head' + (over === 'g:' + row.name ? ' is-drop' : '')}
              onClick={(e) => {
                // 正在改名时点的是输入框，不要折叠
                if ((e.target as HTMLElement).tagName === 'INPUT') return
                setClosedGroups((c) => ({ ...c, [row.name]: !c[row.name] }))
              }}
              onContextMenu={(e) => {
                e.preventDefault()
                if (grouping === 'custom' && row.name !== UNGROUPED) setMenu({ x: e.clientX, y: e.clientY, group: row.name })
              }}
              onDragOver={(e) => {
                if (drag) {
                  e.preventDefault()
                  e.dataTransfer.dropEffect = 'move'
                  setOver((cur) => (cur === 'g:' + row.name ? cur : 'g:' + row.name))
                }
              }}
              onDragLeave={(e) => {
                // 在这一行里面的子元素之间移动也会触发离开，只有真的离开这一行才算
                if (!e.currentTarget.contains(e.relatedTarget as Node)) setOver((cur) => (cur === 'g:' + row.name ? null : cur))
              }}
              onDrop={(e) => {
                e.preventDefault()
                if (drag) void drop(drag, 'g:' + row.name)
                clearDrag()
              }}
            >
              <Icon name={closedGroups[row.name] ? 'chevronRight' : 'chevronDown'} size={13} />
              <Icon name="folder" size={14} />
              {renaming === row.name ? (
                <GroupNameInput name={row.name} onDone={(next) => void renameGroup(row.name, next)} onCancel={() => setRenaming(null)} />
              ) : (
                <span className="group-name ellipsis">{row.name}</span>
              )}
              <span className="muted small">{row.count}</span>
            </div>
          ) : (
            <ConnItem
              key={row.conn.id}
              conn={row.conn}
              group={row.group}
              odd={row.odd}
              selected={selected === row.conn.id}
              opened={tabs.includes(row.conn.id)}
              state={sessionStates[row.conn.id]?.state}
              error={sessionStates[row.conn.id]?.error}
              testing={!!testing[row.conn.id]}
              dragging={drag === row.conn.id}
              over={over === row.conn.id}
              sortable={q === ''}
              onSelect={() => setSelected(row.conn.id)}
              onOpen={() => void openConn(row.conn.id)}
              onMenu={(x, y) => setMenu({ x, y, conn: row.conn })}
              onDragStart={() => setDrag(row.conn.id)}
              onDragOverItem={() => setOver((cur) => (cur === row.conn.id ? cur : row.conn.id))}
              onDragLeaveItem={() => setOver((cur) => (cur === row.conn.id ? null : cur))}
              onClearDrag={clearDrag}
              onDrop={(id) => void drop(id, row.conn.id)}
            />
          ),
        )}
      </div>
      <div className="conn-foot muted">双击打开，拖动排序，右键更多操作</div>

      {menu && (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          items={menu.conn ? connMenu(menu.conn) : menu.group ? groupMenu(menu.group) : []}
          onClose={() => setMenu(null)}
        />
      )}
      {importSource && <ImportDialog source={importSource} onClose={() => setImportSource(null)} />}
    </div>
  )
}

interface ConnItemProps {
  conn: Connection
  /** 所在的分组；不分组时是空串。 */
  group: string
  odd: boolean
  selected: boolean
  opened: boolean
  state?: string
  error?: string
  testing: boolean
  dragging: boolean
  over: boolean
  /** 现在能不能拖动排序。筛选着的时候拖动会打乱看不见的连接，所以不让拖。 */
  sortable: boolean
  onSelect: () => void
  onOpen: () => void
  onMenu: (x: number, y: number) => void
  onDragStart: () => void
  /** 另一个连接正拖过这一行。 */
  onDragOverItem: () => void
  /** 另一个连接离开了这一行。 */
  onDragLeaveItem: () => void
  onClearDrag: () => void
  /** 把另一个连接拖到了这一行上。id 是那个连接的编号。 */
  onDrop: (id: string) => void
}

/** ConnItem 是连接列表里的一行。 */
function ConnItem({
  conn: c,
  group,
  odd,
  selected,
  opened,
  state,
  error,
  testing,
  dragging,
  over,
  sortable,
  onSelect,
  onOpen,
  onMenu,
  onDragStart,
  onDragOverItem,
  onDragLeaveItem,
  onClearDrag,
  onDrop,
}: ConnItemProps) {
  const t = c.lastTest
  const hover = useHoverAnchor(120)
  return (
    <>
    <div
      data-conn-id={c.id}
      className={'conn-item' + (odd ? ' is-odd' : '') + (selected ? ' is-selected' : '') + (opened ? ' is-open' : '') + (dragging ? ' is-dragging' : '') + (over ? ' is-drop' : '')}
      draggable={sortable}
      {...hover.bind}
      onClick={onSelect}
      onDoubleClick={onOpen}
      onContextMenu={(e) => {
        e.preventDefault()
        // 右键菜单出来之前先把悬浮的详情卡片收起，免得两张叠在一起
        hover.close()
        onSelect()
        onMenu(e.clientX, e.clientY)
      }}
      onDragStart={(e) => {
        e.dataTransfer.effectAllowed = 'move'
        e.dataTransfer.setData('text/plain', c.id)
        onDragStart()
      }}
      onDragEnd={onClearDrag}
      onDragOver={(e) => {
        // 拖动过程中这个事件每几毫秒就来一次，所以不直接改状态，交给上一级去重
        if (!dragging) {
          e.preventDefault()
          e.dataTransfer.dropEffect = 'move'
          onDragOverItem()
        }
      }}
      onDragLeave={(e) => {
        // 在这一行里面的子元素之间移动也会触发离开，只有真的离开这一行才算
        if (!e.currentTarget.contains(e.relatedTarget as Node)) onDragLeaveItem()
      }}
      onDrop={(e) => {
        e.preventDefault()
        const id = e.dataTransfer.getData('text/plain')
        if (id && id !== c.id) onDrop(id)
        onClearDrag()
      }}
    >
      <ConnectionIcon icon={c.icon} color={c.color} size={16} />
      <span className="conn-name ellipsis">{c.name}</span>
      <span className="conn-addr ellipsis">
        {typeOf(c)} · {addressText(c)}
      </span>
      <span className="conn-side">
        {state ? (
          <StateBadge state={state} error={error} />
        ) : testing ? (
          <span className="muted">测试中…</span>
        ) : t ? (
          // 没测试过的连接什么都不标，免得每一行都是“未测试”
          <span className={'test-mark ' + (t.ok ? 'ok' : 'bad')}>{t.ok ? '测试通过' : '测试失败'}</span>
        ) : null}
      </span>
    </div>
    <HoverCard anchor={hover.anchor} placement="right" onClose={hover.close} onKeep={hover.keep} width={380}>
      <ConnHoverCard conn={c} group={group && group !== UNGROUPED ? group : ''} state={state} error={error} testing={testing} />
    </HoverCard>
    </>
  )
}

interface HoverProps {
  conn: Connection
  /** 所在的分组；没有分组时是空串。 */
  group?: string
  state?: string
  error?: string
  testing?: boolean
}

/** ConnHoverCard 是鼠标停在一个连接上时浮出的详情：地址、账号、订阅、上次测试的结果，这些不用打开编辑窗口就能看到。 */
export function ConnHoverCard({ conn: c, group = '', state, error, testing }: HoverProps) {
  const specs = useStore((s) => s.specList)
  const subs = c.subscriptions ?? []
  const pins = c.pins ?? []
  const t = c.lastTest
  // 客户端标识和用户名：MQTT 是连接里填的，阿里云是按签名规则算出来的（见 types 的 aliyunClientId / aliyunUser）；别的协议不显示这两行
  const clientId = c.protocol === 'aliyun' ? aliyunClientId(c) : c.protocol === 'mqtt' ? c.mqtt.clientId : ''
  const username = c.protocol === 'aliyun' ? aliyunUser(c) : c.protocol === 'mqtt' ? c.mqtt.username : ''
  const row = (k: string, v: React.ReactNode, cls = '') => (
    <>
      <span className="kv-k">{k}</span>
      <span className={'kv-v ' + cls}>{v}</span>
    </>
  )
  return (
    <div className="conn-hover">
      <div className="hover-card-head">
        <span className="conn-hover-name ellipsis">
          <ConnectionIcon icon={c.icon} color={c.color} size={15} />
          {c.name}
        </span>
        <span className="tag">{typeOf(c)}</span>
      </div>
      <div className="kv-grid">
        {row('地址', <span className="mono selectable">{addressOf(c)}</span>)}
        {/* 阿里云的连接一样有这两项：客户端标识是 Group ID@@@设备 ID，用户名是按签名规则算出来的
            （原来只认 mqtt，阿里云的连接上这两行不显示，2026-12-17 用户：状态展示不全） */}
        {clientId && row('客户端标识', <span className="mono">{clientId}</span>)}
        {username && row('用户名', username)}
        {row('状态', state ? <StateBadge state={state} error={error} /> : testing ? '测试中…' : '未连接')}
        {t &&
          row('上次测试', (
            <span className={t.ok ? 'ok-text' : 'err-text'} title={t.message}>
              {t.ok ? '通过' : '失败'}：{t.message}（{fmtDateTime(t.at)}，{t.millis} 毫秒）
            </span>
          ))}
        {group && row('分组', group)}
        {row('翻译规范', <span className="ellipsis">{specTextOf(c, specs)}</span>)}
        {pins.length > 0 && row('收藏的主题', `${pins.length} 个`)}
        {row(
          '订阅',
          subs.length === 0 ? (
            <span className="muted">没有</span>
          ) : (
            <span className="sub-chips">
              {subs.slice(0, 6).map((s) => (
                <span key={s.filter} className="sub-chip mono static">
                  {s.filter}
                  {s.qos > 0 && <span className="muted"> q{s.qos}</span>}
                </span>
              ))}
              {subs.length > 6 && <span className="muted">还有 {subs.length - 6} 条</span>}
            </span>
          ),
        )}
      </div>
      <div className="muted small conn-hover-foot">双击打开，右键更多操作</div>
    </div>
  )
}

/** GroupNameInput 是分组标题上的改名输入框。回车提交，Esc 取消；提交过一次之后失焦不再重复提交。 */
function GroupNameInput({ name, onDone, onCancel }: { name: string; onDone: (next: string) => void; onCancel: () => void }) {
  const ref = useRef<HTMLInputElement>(null)
  const finished = useRef(false)
  return (
    <input
      ref={ref}
      className="input input-sm"
      autoFocus
      defaultValue={name}
      onFocus={(e) => e.currentTarget.select()}
      onClick={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        if (e.key === 'Enter' && !finished.current) {
          finished.current = true
          onDone(e.currentTarget.value)
        }
        if (e.key === 'Escape') {
          finished.current = true
          onCancel()
        }
      }}
      onBlur={() => {
        if (!finished.current) {
          finished.current = true
          onDone(ref.current?.value ?? '')
        }
      }}
    />
  )
}
