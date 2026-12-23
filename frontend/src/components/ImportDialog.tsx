// 从别的 MQTT 工具导入连接的窗口。现在支持两种来源：MQTTX（它的数据库）和 MQTT Explorer（它的 settings.json）。
// 列出那边保存的连接，勾选后导入；已经导入过的可以再选一次，把订阅列表同步成那边的。
import { useEffect, useState } from 'react'
import { errMsg, svc } from '../api'
import { useStore } from '../store'
import { Button, Modal } from './ui'

/** 导入的来源。 */
export type ImportSource = 'mqttx' | 'explorer'

interface Props {
  source: ImportSource
  onClose: () => void
}

/** 窗口里列出来的一行，两种来源整理成同一种样子。 */
interface Item {
  id: string
  name: string
  broker: string
  username: string
  hasPassword: boolean
  subs: string[]
  notes: string[]
  exists: boolean
}

const TEXT = {
  mqttx: {
    title: '从 MQTTX 导入',
    intro: '读取本机 MQTTX 保存的连接和启用着的订阅，不会改动它的数据。客户端标识不照搬，避免两个程序同时连接时互相踢下线；遗嘱和 MQTT 5 的其它属性带不过来。',
    file: 'MQTTX.db',
    pick: '选择 MQTTX 的数据库文件',
    where: '默认在 %APPDATA%\\MQTTX 目录下',
  },
  explorer: {
    title: '从 MQTT Explorer 导入',
    intro: '读取本机 MQTT Explorer 保存的连接和订阅列表，不会改动它的配置。客户端标识不照搬，避免两个程序同时连接时互相踢下线。',
    file: 'settings.json',
    pick: '选择 MQTT Explorer 的 settings.json',
    where: '默认在 %APPDATA%\\mqtt-explorer 目录下',
  },
} as const

/** ImportDialog 列出另一个工具里保存的连接，让用户勾选后导入或者同步订阅。 */
export function ImportDialog({ source, onClose }: Props) {
  const refresh = useStore((s) => s.refreshConnections)
  const toast = useStore((s) => s.toast)
  const [items, setItems] = useState<Item[] | null>(null)
  const [path, setPath] = useState('')
  const [checked, setChecked] = useState<Record<string, boolean>>({})
  const [withPasswords, setWithPasswords] = useState(true)
  // 已导入过的连接要不要同步订阅：用那边的订阅列表替换它原来的，其余设置不动
  const [syncSubs, setSyncSubs] = useState(true)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const t = TEXT[source]

  // load 读取那边的配置，p 为空表示默认位置
  const load = async (p: string) => {
    setBusy(true)
    setError('')
    try {
      let list: Item[]
      let used: string
      if (source === 'mqttx') {
        const [got, at] = await svc.ReadMQTTXConnections(p)
        used = at
        list = (got ?? []).map((c) => ({
          id: c.sourceId,
          name: c.name,
          broker: c.broker,
          username: c.username,
          hasPassword: !!c.hasPassword,
          subs: (c.subscriptions ?? []).map((s) => s.filter),
          notes: c.notes ?? [],
          exists: !!c.exists,
        }))
      } else {
        const [got, at] = await svc.ReadExplorerConnections(p)
        used = at
        list = (got ?? []).map((c) => ({
          id: c.sourceId,
          name: c.name,
          broker: c.broker,
          username: c.username,
          hasPassword: !!c.hasPassword,
          subs: (c.subscriptions ?? []).map((s) => s.filter),
          notes: [],
          exists: !!c.exists,
        }))
      }
      setItems(list)
      setPath(used)
      // 没导入过的默认勾上；导入过的要不要勾，看是否同步订阅
      const next: Record<string, boolean> = {}
      for (const it of list) next[it.id] = !it.exists || syncSubs
      setChecked(next)
    } catch (e) {
      setItems(null)
      setError(`${errMsg(e)}。${t.file}${t.where}。`)
    } finally {
      setBusy(false)
    }
  }

  // 打开窗口时先去默认位置找
  useEffect(() => {
    void load('')
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [source])

  const chosen = (items ?? []).filter((it) => checked[it.id] && (!it.exists || syncSubs))
  const fresh = chosen.filter((it) => !it.exists).length
  const existing = chosen.length - fresh

  /** 切换“同步订阅”时，已导入的连接跟着一起勾上或取消。 */
  const toggleSyncSubs = (on: boolean) => {
    setSyncSubs(on)
    setChecked((old) => {
      const next = { ...old }
      for (const it of items ?? []) if (it.exists) next[it.id] = on
      return next
    })
  }

  const doImport = async () => {
    setBusy(true)
    try {
      const ids = chosen.map((it) => it.id)
      const r = source === 'mqttx'
        ? await svc.ImportMQTTXConnections(path, ids, withPasswords)
        : await svc.ImportExplorerConnections(path, ids, withPasswords)
      await refresh()
      const parts: string[] = []
      if ((r.added ?? 0) > 0) parts.push(`导入了 ${r.added} 个连接`)
      if ((r.updated ?? 0) > 0) parts.push(`同步了 ${r.updated} 个连接的订阅`)
      toast(parts.length > 0 ? `已${parts.join('，')}` : '没有需要导入或同步的连接')
      onClose()
    } catch (e) {
      setError(errMsg(e))
    } finally {
      setBusy(false)
    }
  }

  const pick = async () => {
    try {
      const files = await svc.ChooseFile(t.pick)
      if (files && files.length > 0) await load(files[0])
    } catch (e) {
      setError(errMsg(e))
    }
  }

  const action = existing > 0 ? `导入 ${fresh} 个，同步 ${existing} 个的订阅` : `导入选中的 ${chosen.length} 个`

  return (
    <Modal title={t.title} onClose={onClose} width={800} sizeKey="import">
      <div className="dialog-page">
      <div className="muted small">{t.intro}</div>
      {error && <div className="err-text">{error}</div>}
      {items && items.length > 0 && (
        <table className="import-table">
          <thead>
            <tr>
              <th />
              <th>名称</th>
              <th>地址</th>
              <th>账号</th>
              <th>订阅</th>
              <th>状态</th>
            </tr>
          </thead>
          <tbody>
            {items.map((it) => {
              // 已导入的连接只在同步订阅时可以选
              const locked = it.exists && !syncSubs
              return (
                <tr key={it.id} className={it.exists ? 'is-done' : ''}>
                  <td>
                    <input type="checkbox" checked={!!checked[it.id] && !locked} disabled={locked} onChange={(e) => setChecked((c) => ({ ...c, [it.id]: e.target.checked }))} />
                  </td>
                  <td>{it.name}</td>
                  <td className="mono">{it.broker}</td>
                  <td>{it.username ? (it.hasPassword ? '账号和密码' : '仅账号') : it.hasPassword ? '仅密码' : '无'}</td>
                  <td className="mono import-subs" title={it.subs.join(', ')}>
                    {it.subs.join(', ')}
                  </td>
                  <td title={it.notes.join('；')}>{(it.exists ? [syncSubs ? '同步订阅' : '已导入'] : []).concat(it.notes).join('；')}</td>
                </tr>
              )
            })}
          </tbody>
        </table>
      )}
      <div className="muted small import-path ellipsis" title={path}>
        读取的文件：{path || '-'}
      </div>
      </div>
      <div className="dialog-foot import-foot">
        <Button onClick={() => void pick()} disabled={busy}>
          选择文件
        </Button>
        <label className="check">
          <input type="checkbox" checked={withPasswords} onChange={(e) => setWithPasswords(e.target.checked)} />
          同时导入密码
        </label>
        <label className="check" title="已导入过的连接：用那边的订阅列表替换它现在的订阅，其余设置不变">
          <input type="checkbox" checked={syncSubs} onChange={(e) => toggleSyncSubs(e.target.checked)} />
          已导入的同步订阅
        </label>
        <Button onClick={onClose}>取消</Button>
        <Button kind="primary" disabled={busy || chosen.length === 0} onClick={() => void doImport()}>
          {action}
        </Button>
      </div>
    </Modal>
  )
}
