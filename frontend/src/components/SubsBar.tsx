// 订阅栏：放在页签下面那一行工具栏里（不在主题树面板内）。“订阅管理 N”点开列出每个订阅（点一个只在树上显示它范围里的主题，
// 小叉退订），下面还列出被排除的主题（来自采集过滤的丢弃主题，小叉取消排除，2026-12-29 用户：排除的主题也要能在订阅管理里管）；
// 浮层里两段都带快速输入框：输入主题过滤器回车（或点“添加”）就能加订阅、加排除，不用再去别处找入口。
// 右边是“服务器主题”按钮（列出服务器上的全部主题，挑着订阅）。
// 订阅数据从 store 里这条连接的配置读，订阅/退订走外面传进来的回调；筛树通过 onScope 回调交给主题树去做。
import { useRef, useState } from 'react'
import { errMsg, svc } from '../api'
import { useStore } from '../store'
import { subPlaceholder, type CaptureFilter } from '../types'
import { Icon } from './Icon'
import { useDismiss } from './ui'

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
  const connFilter = useStore((s) => s.connections.find((c) => c.id === connId)?.filter)
  const refreshConnections = useStore((s) => s.refreshConnections)
  const toast = useStore((s) => s.toast)
  const exclude = connFilter?.exclude ?? []
  const [subsOpen, setSubsOpen] = useState(() => subsOpenByConn.get(connId) ?? false)
  const [newSub, setNewSub] = useState('')
  const [newExclude, setNewExclude] = useState('')
  const subInputRef = useRef<HTMLInputElement>(null)
  const excludeInputRef = useRef<HTMLInputElement>(null)
  const barRef = useRef<HTMLDivElement>(null)

  /** 收起订阅管理浮层。点浮层里面（文字、滚动条、空隙）都不收，只有点外面或按 Esc 才收；
   *  原来用 onBlur 判断，点到浮层里不能聚焦的地方焦点掉到 body 上，浮层就跟着关了（2026-12-29 用户）。 */
  const closeSubs = () => {
    subsOpenByConn.set(connId, false)
    setSubsOpen(false)
  }
  useDismiss(barRef, subsOpen, closeSubs)

  /** 改这条连接的排除列表（采集过滤的“丢弃这些主题”），保存后立刻生效。 */
  const saveExclude = async (nextExclude: string[], okMsg: string) => {
    const cur: CaptureFilter = connFilter ?? { include: [], exclude: [], containsAny: [], regex: '', minSize: 0, maxSize: 0, expr: '' }
    try {
      await svc.SetFilter(connId, { ...cur, exclude: nextExclude, include: cur.include ?? [], containsAny: cur.containsAny ?? [] })
      await refreshConnections()
      toast(okMsg)
    } catch (e) {
      await refreshConnections().catch(() => undefined)
      toast(`操作失败：${errMsg(e)}`, 'error')
    }
  }

  /** 取消排除一个主题范围：之后匹配的消息重新接收。 */
  const removeExclude = (pattern: string) => {
    void saveExclude(exclude.filter((p) => p !== pattern), `已取消排除 ${pattern}`)
  }

  /** 添加一个排除的主题范围：之后匹配的消息不再计数和存储。 */
  const addExclude = () => {
    const p = newExclude.trim()
    if (p === '') return
    setNewExclude('')
    window.setTimeout(() => excludeInputRef.current?.focus(), 0)
    if (exclude.includes(p)) {
      toast(`已在排除列表里：${p}`)
      return
    }
    void saveExclude([...exclude, p], `已排除 ${p}：之后收到的消息不再计数和存储`)
  }

  const toggleSubs = () => {
    const next = !subsOpen
    subsOpenByConn.set(connId, next)
    setSubsOpen(next)
  }

  const addSubscription = () => {
    if (!live) return
    const f = newSub.trim()
    if (f === '') return
    setNewSub('')
    onSubscribe(f)
    // 清空之后焦点留在输入框里，可以接着输入下一条
    window.setTimeout(() => subInputRef.current?.focus(), 0)
  }

  if (!canSub && !canList) return null

  return (
    // 点订阅区外面或者按 Esc 才收起浮层，点浮层里面不移焦点也不会关（useDismiss）
    <div className="subs-bar" ref={barRef}>
      {canSub && (
        <button type="button" className={'sub-toggle' + (subsOpen ? ' is-open' : '')} data-pop-toggle title={subsOpen ? '收起订阅管理' : '展开订阅管理：订阅和排除的主题都在里面'} onClick={toggleSubs}>
          <Icon name={subsOpen ? 'chevronDown' : 'chevronRight'} size={12} />
          订阅管理 {subs.length}
        </button>
      )}
      {canList && (
        <button type="button" className="sub-chip sub-chip-add" title="列出服务器上的全部主题，挑着订阅" onClick={onOpenTopics}>
          <Icon name="list" size={12} />
          服务器主题
        </button>
      )}
      {canSub && subsOpen && (
        <div className="subs-pop">
          <div className="subs-sec">
            <div className="subs-sec-head">
              <span className="subs-sec-title">订阅</span>
              <span className="subs-sec-count">{subs.length}</span>
              <span className="subs-sec-hint">点一个只在主题树里看它的范围，小叉退订</span>
            </div>
            <div className="subs-sec-list">
              {subs.length === 0 && <span className="muted small">还没有订阅。</span>}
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
            <div className="subs-add-row">
              <input
                ref={subInputRef}
                className="input input-sm mono"
                placeholder={subPlaceholder(protocol)}
                spellCheck={false}
                title={live ? '快速订阅：输入主题过滤器，回车订阅；输入框会清空并保持焦点，可以连续输入' : '连接后才能添加订阅'}
                value={newSub}
                disabled={!live}
                onChange={(e) => setNewSub(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && newSub.trim() !== '') addSubscription()
                  if (e.key === 'Escape') {
                    e.stopPropagation()
                    setNewSub('')
                  }
                }}
              />
              <button type="button" className="subs-add-btn" disabled={!live || newSub.trim() === ''} title={live ? '添加订阅' : '连接后才能添加订阅'} onClick={addSubscription}>
                添加
              </button>
            </div>
          </div>
          <div className="subs-sec">
            <div className="subs-sec-head">
              <span className="subs-sec-title is-reject">
                <Icon name="ban" size={11} />
                排除
              </span>
              <span className="subs-sec-count">{exclude.length}</span>
              <span className="subs-sec-hint" title="排除的主题放在采集过滤的丢弃主题里，匹配的消息在计数和存储之前丢掉，已有消息不动">
                之后收到的消息不再计数和存储
              </span>
            </div>
            <div className="subs-reject-list">
              {exclude.length === 0 && <span className="muted small">没有排除的主题。</span>}
              {exclude.map((p) => (
                <div key={p} className="subs-reject-row">
                  <span className="subs-reject-pattern mono" title={p}>
                    {p}
                  </span>
                  <button type="button" className="subs-reject-x" title={`取消排除 ${p}`} aria-label={`取消排除 ${p}`} onClick={() => removeExclude(p)}>
                    <Icon name="close" size={11} />
                  </button>
                </div>
              ))}
            </div>
            <div className="subs-add-row">
              <input
                ref={excludeInputRef}
                className="input input-sm mono"
                placeholder="输入要排除的主题过滤器，回车添加"
                spellCheck={false}
                title="把主题范围加进排除列表：之后匹配的消息在计数和存储之前丢掉（已有消息不动）；支持 + 和 # 通配符"
                value={newExclude}
                onChange={(e) => setNewExclude(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && newExclude.trim() !== '') addExclude()
                  if (e.key === 'Escape') {
                    e.stopPropagation()
                    setNewExclude('')
                  }
                }}
              />
              <button type="button" className="subs-add-btn" disabled={newExclude.trim() === ''} title="添加到排除列表" onClick={addExclude}>
                添加
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
