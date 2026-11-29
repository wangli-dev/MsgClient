// 消息延迟的设置：一个秒表按钮加一个弹出层。放在消息抽屉和详情抽屉的标题栏上，挨着显示延迟的地方。
//
// 消息延迟指的是一条消息从发送方发出来，到这个客户端收到它，中间经过的时间。
// 消息协议本身不带发送时间，所以只能从载荷里的某个字段取发送时间：这里填的就是那个字段。
import { useRef, useState } from 'react'
import { errMsg, svc } from '../api'
import { useStore } from '../store'
import { Button, IconButton, useDismiss } from './ui'

/** LatencyControl 是设置“按载荷里的哪个字段算消息延迟”的按钮和弹出层。 */
export function LatencyControl({ connId }: { connId: string }) {
  const field = useStore((s) => s.connections.find((c) => c.id === connId)?.latencyField ?? '')
  const refresh = useStore((s) => s.refreshConnections)
  const toast = useStore((s) => s.toast)
  const [open, setOpen] = useState(false)
  const [draft, setDraft] = useState('')
  const boxRef = useRef<HTMLDivElement>(null)
  useDismiss(boxRef, open, () => setOpen(false))

  const save = async () => {
    const next = draft.trim()
    try {
      await svc.SetLatencyField(connId, next)
      await refresh()
      setOpen(false)
      toast(next ? `按载荷里的 ${next} 计算消息延迟` : '已停止计算消息延迟')
    } catch (e) {
      toast(errMsg(e), 'error')
    }
  }

  return (
    <div className="anchor" ref={boxRef}>
      <IconButton
        icon="timer"
        active={field !== ''}
        data-pop-toggle
        title={field ? `按载荷里的 ${field} 计算消息延迟，点击修改` : '设置按载荷里的哪个字段计算消息延迟'}
        onClick={() => {
          setDraft(field)
          setOpen((o) => !o)
        }}
      />
      {open && (
        <div className="popover align-right latency-pop">
          <div className="popover-head">
            消息延迟<span className="muted small">从发送方发出，到这个客户端收到，经过的时间</span>
          </div>
          <div className="row">
            <input
              className="input mono grow"
              autoFocus
              placeholder="放发送时间的字段，例如 timestamp 或 data.ts"
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void save()
              }}
            />
            <Button kind="primary" disabled={draft.trim() === field} onClick={() => void save()}>
              保存
            </Button>
          </div>
          <div className="muted small">
            协议本身不带发送时间，延迟只能靠载荷里的时间字段算。填消息内容（JSON）里放发送时间的字段，用点号表示层级；
            数字按时间戳算，秒和毫秒都认，也可以是日期文字。填了之后每条消息上都会显示延迟，不填就不去解析载荷。
          </div>
        </div>
      )}
    </div>
  )
}
