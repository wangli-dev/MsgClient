// 订阅栏：放在页签下面那一行工具栏里（不在主题树面板内）。“已订阅 N”点开列出每个订阅（点一个只在树上显示它范围里的主题，
// 小叉退订）；右边是常驻的快速订阅输入框（回车订阅，输入框清空并保持焦点，可以连续输入）和“服务器主题”按钮。
// 订阅数据从 store 里这条连接的配置读，订阅/退订走外面传进来的回调；筛树通过 onScope 回调交给主题树去做。
import { useRef, useState } from 'react'
import { useStore } from '../store'
import { subPlaceholder } from '../types'
import { Icon } from './Icon'

/** 一个订阅过滤器里写死的那一段开头：`farm/#` 是 `farm/`，`sensors` 是 `sensors`。拿它当过滤关键字，筛出来的就是这个订阅范围里的主题。
 *  第一段里就有通配符的（`#`、`+/x`）管着整棵树，返回空串。 */
function subScope(filter: string): string {
  const i = filter.search(/[+#*]/)
  return i < 0 ? filter : filter.slice(0, i)
}

/** 每个连接的订阅列表是展开还是收着，默认收着。 */
const subsOpenByConn = new Map<string, boolean>()

interface Props {
  connId: string
  /** 这个协议能不能订阅（串口、Kafka 这类不能）。 */
  canSub: boolean
  /** 能不能列出服务器上的主题。 */
  canList: boolean
  /** 连接是不是连着的。没连着时不能订阅。 */
  live: boolean
  /** 现在主题树正按哪个订阅的范围筛着（空串表示没筛）。 */
  activeScope: string
  /** 用户要求订阅某个过滤器。 */
  onSubscribe: (filter: string) => void
  /** 用户要求退订某个过滤器。 */
  onUnsubscribe: (filter: string) => void
  /** 用户点了一个订阅，要只在树上显示它范围里的主题；再点一次取消（scope 传空串）。 */
  onScope: (scope: string) => void
  /** 用户要看服务器上的全部主题。 */
  onOpenTopics: () => void
}

/** SubsBar 是工具栏里的订阅区。 */
export function SubsBar({ connId, canSub, canList, live, activeScope, onSubscribe, onUnsubscribe, onScope, onOpenTopics }: Props) {
  const protocol = useStore((s) => s.connections.find((c) => c.id === connId)?.protocol ?? 'mqtt')
  const subs = useStore((s) => s.connections.find((c) => c.id === connId)?.subscriptions ?? [])
  const [subsOpen, setSubsOpen] = useState(() => subsOpenByConn.get(connId) ?? false)
  const [newSub, setNewSub] = useState('')
  const subInputRef = useRef<HTMLInputElement>(null)

  const toggleSubs = () => {
    const next = !subsOpen
    subsOpenByConn.set(connId, next)
    setSubsOpen(next)
  }

  const addSubscription = () => {
    const f = newSub.trim()
    if (f === '') return
    setNewSub('')
    onSubscribe(f)
    // 清空之后焦点留在输入框里，可以接着输入下一条
    window.setTimeout(() => subInputRef.current?.focus(), 0)
  }

  if (!canSub && !canList) return null

  return (
    // 焦点离开订阅区（点到别处、Tab 走开）就把展开的订阅列表收起来，免得它一直浮在内容上面
    <div
      className="subs-bar"
      onBlur={(e) => {
        if (subsOpen && !e.currentTarget.contains(e.relatedTarget as Node | null)) {
          subsOpenByConn.set(connId, false)
          setSubsOpen(false)
        }
      }}
    >
      {canSub && (
        <button type="button" className={'sub-toggle' + (subsOpen ? ' is-open' : '')} title={subsOpen ? '收起订阅列表' : '展开订阅列表'} onClick={toggleSubs}>
          <Icon name={subsOpen ? 'chevronDown' : 'chevronRight'} size={12} />
          已订阅 {subs.length}
        </button>
      )}
      {canSub && (
        <input
          ref={subInputRef}
          className="input input-sm mono sub-quick"
          placeholder={subPlaceholder(protocol)}
          spellCheck={false}
          title="快速订阅：输入主题过滤器，回车订阅。输入框会清空并保持焦点，可以连续输入"
          value={newSub}
          disabled={!live}
          onChange={(e) => setNewSub(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && newSub.trim() !== '') addSubscription()
            if (e.key === 'Escape') setNewSub('')
          }}
        />
      )}
      {canList && (
        <button type="button" className="sub-chip sub-chip-add" title="列出服务器上的全部主题，挑着订阅" onClick={onOpenTopics}>
          <Icon name="list" size={12} />
          服务器主题
        </button>
      )}
      {canSub && subsOpen && (
        <div className="subs-pop">
          <div className="muted small">点一个订阅，只在主题树里显示它范围里的主题；右边的小叉退订。</div>
          {subs.length === 0 && <div className="muted small">还没有订阅。</div>}
          {subs.map((s) => {
            const scope = subScope(s.filter)
            const on = scope !== '' && activeScope === scope
            return (
              <span key={s.filter} className={'sub-chip sub-chip-sub' + (on ? ' is-on' : '')}>
                <button
                  type="button"
                  className="sub-chip-main mono"
                  disabled={scope === ''}
                  title={
                    (s.qos > 0 ? `服务质量 ${s.qos}\n` : '') +
                    (scope === '' ? `${s.filter}\n这个订阅管着全部主题，不用再筛` : `${s.filter}\n点一下只在树上显示这个订阅范围里的主题${on ? '，再点一下取消' : ''}`)
                  }
                  onClick={() => onScope(on ? '' : scope)}
                >
                  {s.filter}
                  {s.qos > 0 && <span className="sub-chip-q">q{s.qos}</span>}
                </button>
                <button type="button" className="sub-chip-x" title={`取消订阅 ${s.filter}`} onClick={() => onUnsubscribe(s.filter)}>
                  <Icon name="close" size={11} />
                </button>
              </span>
            )
          })}
        </div>
      )}
    </div>
  )
}
