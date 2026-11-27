// 从 MQTT Explorer 导入连接的窗口。已经导入过的连接可以再选一次，把它的订阅列表同步成 MQTT Explorer 里的。
import { useEffect, useState } from 'react'
import { errMsg, svc } from '../api'
import { useStore } from '../store'
import type { ExplorerConnection } from '../types'
import { Button, Modal } from './ui'

/** ExplorerImportDialog 列出 MQTT Explorer 里保存的连接，让用户勾选后导入或同步订阅。 */
export function ExplorerImportDialog({ onClose }: { onClose: () => void }) {
  const refresh = useStore((s) => s.refreshConnections)
  const toast = useStore((s) => s.toast)
  const [items, setItems] = useState<ExplorerConnection[] | null>(null)
  const [path, setPath] = useState('')
  const [checked, setChecked] = useState<Record<string, boolean>>({})
  const [withPasswords, setWithPasswords] = useState(true)
  // 已导入过的连接要不要同步订阅：用 MQTT Explorer 里的订阅列表替换它原来的，其余设置不动
  const [syncSubs, setSyncSubs] = useState(true)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  // load 读取一个 MQTT Explorer 配置文件，p 为空表示默认位置
  const load = async (p: string) => {
    setBusy(true)
    setError('')
    try {
      const [list, used] = await svc.ReadExplorerConnections(p)
      setItems(list ?? [])
      setPath(used)
      // 没导入过的默认勾上；导入过的要不要勾，看是否同步订阅
      const next: Record<string, boolean> = {}
      for (const it of list ?? []) next[it.sourceId] = !it.exists || syncSubs
      setChecked(next)
    } catch (e) {
      setItems(null)
      setError(errMsg(e))
    } finally {
      setBusy(false)
    }
  }

  // 打开窗口时先去默认位置找 MQTT Explorer 的配置
  useEffect(() => {
    void load('')
  }, [])

  const chosen = (items ?? []).filter((it) => checked[it.sourceId] && (!it.exists || syncSubs))
  const fresh = chosen.filter((it) => !it.exists).length
  const existing = chosen.length - fresh

  /** 切换“同步订阅”时，已导入的连接跟着一起勾上或取消。 */
  const toggleSyncSubs = (on: boolean) => {
    setSyncSubs(on)
    setChecked((old) => {
      const next = { ...old }
      for (const it of items ?? []) if (it.exists) next[it.sourceId] = on
      return next
    })
  }

  const doImport = async () => {
    setBusy(true)
    try {
      const r = await svc.ImportExplorerConnections(path, chosen.map((it) => it.sourceId), withPasswords)
      await refresh()
      const parts: string[] = []
      if ((r?.added ?? 0) > 0) parts.push(`导入了 ${r.added} 个连接`)
      if ((r?.updated ?? 0) > 0) parts.push(`同步了 ${r.updated} 个连接的订阅`)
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
      const files = await svc.ChooseFile('选择 MQTT Explorer 的 settings.json')
      if (files && files.length > 0) await load(files[0])
    } catch (e) {
      setError(errMsg(e))
    }
  }

  const action = existing > 0 ? `导入 ${fresh} 个，同步 ${existing} 个的订阅` : `导入选中的 ${chosen.length} 个`

  return (
    <Modal title="从 MQTT Explorer 导入" onClose={onClose} width={760}>
      <div className="muted small">
        读取本机 MQTT Explorer 保存的连接和订阅列表，不会改动它的配置。客户端标识不照搬，避免两个程序同时连接时互相踢下线。
      </div>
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
                <tr key={it.sourceId} className={it.exists ? 'is-done' : ''}>
                  <td>
                    <input
                      type="checkbox"
                      checked={!!checked[it.sourceId] && !locked}
                      disabled={locked}
                      onChange={(e) => setChecked((c) => ({ ...c, [it.sourceId]: e.target.checked }))}
                    />
                  </td>
                  <td>{it.name}</td>
                  <td className="mono">{it.broker}</td>
                  <td>{it.username ? (it.hasPassword ? '账号和密码' : '仅账号') : it.hasPassword ? '仅密码' : '无'}</td>
                  <td className="mono import-subs" title={(it.subscriptions ?? []).map((s) => s.filter).join(', ')}>
                    {(it.subscriptions ?? []).map((s) => s.filter).join(', ')}
                  </td>
                  <td>{it.exists ? (syncSubs ? '同步订阅' : '已导入') : ''}</td>
                </tr>
              )
            })}
          </tbody>
        </table>
      )}
      <div className="muted small import-path ellipsis" title={path}>
        配置文件：{path || '-'}
      </div>
      <div className="dialog-foot import-foot">
        <Button onClick={() => void pick()} disabled={busy}>
          选择文件
        </Button>
        <label className="check">
          <input type="checkbox" checked={withPasswords} onChange={(e) => setWithPasswords(e.target.checked)} />
          同时导入密码
        </label>
        <label className="check" title="已导入过的连接：用 MQTT Explorer 里的订阅列表替换它现在的订阅，其余设置不变">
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
