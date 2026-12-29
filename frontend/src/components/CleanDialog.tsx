import { useEffect, useState } from 'react'
import { svc } from '../api'
import { fmtBytes, fmtNum } from '../format'
import type { NodeInfo } from '../types'
import { Button, Modal } from './ui'

/** 能清理的几样东西。 */
export type CleanKind = 'messages' | 'branch' | 'localHistory' | 'allHistory' | 'sendHistory' | 'logs'

/** 每一项清理的结果：成功与否分开给，不靠猜提示文字里的字眼。 */
export interface CleanResult {
  text: string
  ok: boolean
}

interface Item {
  kind: CleanKind
  label: string
  detail: string
  /** 有多少可清理的；0 时这一项灰着、不能勾 */
  count: string
  amount: number
}

interface Props {
  connId: string
  /** 主题树里选中的主题。选中了、而且它名下有消息时，才能只清它的 */
  topic: NodeInfo | null
  /** 收到的消息一共多少条（运行数据里的总数） */
  received: number
  /** 这条连接本地保存的历史（条数、占用）。没取到时为空 */
  local: { messages: number; bytes: number } | null
  onClose: () => void
  /** 清理。勾中的各项依次执行，返回每项的结果说明 */
  onClean: (kinds: CleanKind[]) => Promise<CleanResult[]>
}

/** 清理：原来散在各处的“清空”“清理”按钮合成一个入口（2026-12-12 用户：清理按钮有点多）。
 *  弹框里列出这条连接能清理的几样，各带数量，勾哪项清哪项；什么都没勾时“清理”不可点。 */
export function CleanDialog({ connId, topic, received, local, onClose, onClean }: Props) {
  const [extra, setExtra] = useState<{ send: number; logs: number; allConn: number; allMsgs: number; allBytes: number } | null>(null)
  const [picked, setPicked] = useState<Set<CleanKind>>(() => new Set())
  const [busy, setBusy] = useState(false)

  // 发送历史的条数、日志的条数、所有连接的本地历史：打开时各问一次，只为了在每一项后面写出数量
  const loadExtra = async () => {
    const [send, logs, all] = await Promise.all([
      svc.HistoryCount(connId).catch(() => 0),
      svc.SessionLogs(connId, 0, 1).catch(() => null),
      svc.AllSessionHistory().catch(() => null),
    ])
    setExtra({ send: send ?? 0, logs: logs?.total ?? 0, allConn: all?.connections ?? 0, allMsgs: all?.messages ?? 0, allBytes: all?.bytes ?? 0 })
  }
  useEffect(() => {
    let stopped = false
    void (async () => {
      await loadExtra()
      if (stopped) setExtra(null)
    })()
    return () => {
      stopped = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connId])

  const branchable = !!topic && topic.total > 0
  const items: Item[] = [
    { kind: 'messages', label: '收到的消息和主题树', detail: '这条连接收到的全部消息、主题树里的计数。订阅和发送历史不受影响', count: `${fmtNum(received)} 条`, amount: received },
    { kind: 'branch', label: topic && topic.children > 0 ? '当前分支的消息' : '当前主题的消息', detail: topic ? `只清“${topic.full || '(根)'}”名下的消息，主题本身和订阅都留着` : '先在主题树里选中一个主题', count: branchable ? `${fmtNum(topic.total)} 条` : '没有选中', amount: branchable ? topic.total : 0 },
    { kind: 'sendHistory', label: '发送历史', detail: '这条连接发过的消息记录，收藏的也一起清掉', count: extra ? `${fmtNum(extra.send)} 条` : '…', amount: extra?.send ?? 0 },
    { kind: 'localHistory', label: '旧版本本地保存的历史（这条连接）', detail: '旧版本“本地保存”开关留下的历史文件；现在消息统一存在日志里，这一项只为清掉旧文件', count: local ? `${fmtNum(local.messages)} 条 · ${fmtBytes(local.bytes)}` : '…', amount: local?.messages ?? 0 },
    { kind: 'allHistory', label: '旧版本本地保存的历史（所有连接）', detail: '别处打开过的连接留下的旧版本历史文件也一起清掉', count: extra ? `${fmtNum(extra.allConn)} 条连接 · ${fmtNum(extra.allMsgs)} 条 · ${fmtBytes(extra.allBytes)}` : '…', amount: extra ? extra.allMsgs : 0 },
    { kind: 'logs', label: '这条连接的日志', detail: '连接、订阅、发布、录制这些操作记录和收发的消息日志（每条连接一个以连接名称命名的文件夹、按天存成文本文件）；盘上这个连接的日志文件也会一起清掉', count: extra ? `${fmtNum(extra.logs)} 条` : '…', amount: extra?.logs ?? 0 },
  ]

  const toggle = (kind: CleanKind) => {
    setPicked((old) => {
      const next = new Set(old)
      if (next.has(kind)) next.delete(kind)
      else next.add(kind)
      return next
    })
  }

  const run = async () => {
    if (picked.size === 0) return
    setBusy(true)
    try {
      await onClean([...picked])
      // 清完把勾选和数量刷新：不然留着旧勾选和旧数量，还能再点一次
      setPicked(new Set())
      setExtra(null)
      void loadExtra()
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal title="清理" onClose={onClose} width={620} sizeKey="clean">
      <div className="dialog-page">
      <div className="muted small clean-intro">勾选要清理的内容。清理之后收不回来。</div>
      <div className="clean-list">
        {items.map((it) => {
          const off = it.amount === 0
          return (
            // 数量为 0 的灰着、点不了：没有可清的东西
            <label key={it.kind} className={'clean-item' + (off ? ' is-off' : '') + (picked.has(it.kind) ? ' is-on' : '')}>
              <input type="checkbox" checked={picked.has(it.kind)} disabled={off} onChange={() => toggle(it.kind)} />
              <span className="clean-text">
                <span className="clean-title">{it.label}</span>
                <span className="muted small">{it.detail}</span>
              </span>
              <span className="clean-count">{it.count}</span>
            </label>
          )
        })}
      </div>
      </div>
      <div className="dialog-foot">
        <span className="muted small">{picked.size === 0 ? '还没有勾选' : `已勾 ${picked.size} 项`}</span>
        <Button onClick={onClose}>取消</Button>
        <Button kind="danger-solid" icon="trash" disabled={picked.size === 0 || busy} onClick={() => void run()}>
          {busy ? '清理中…' : '清理'}
        </Button>
      </div>
    </Modal>
  )
}
