// 会话页面：一个打开的连接对应一页。上面一行工具栏，下面从左到右是主题树、消息列表、详情或统计加发布表单。
// 各块的宽度、高度都记在上次的布局里，拖中间的分隔条可以调。
import { useCallback, useEffect, useRef, useState, type CSSProperties } from 'react'
import { errMsg, svc } from '../api'
import { fmtBytes, fmtNum, fmtRate } from '../format'
import { useStore } from '../store'
import { useTree } from '../tree'
import { LAYOUT_DEFAULTS, panelSize, type MessageInfo, type NodeInfo, type SessionStats } from '../types'
import { ExportDialog } from './ExportDialog'
import { FilterDialog } from './FilterDialog'
import { Icon } from './Icon'
import { MessageDetail } from './MessageDetail'
import { MessageList } from './MessageList'
import { PublishPanel } from './PublishPanel'
import { StatsPanel } from './StatsPanel'
import { TopicTree } from './TopicTree'
import { Button, IconButton, Menu, SegTabs, StateBadge } from './ui'

/** 右栏上半部分显示的内容。 */
type Pane = 'detail' | 'stats'

/** SessionView 显示一个连接的主题树、消息和发布表单。 */
export function SessionView({ connId }: { connId: string }) {
  const conn = useStore((s) => s.connections.find((c) => c.id === connId))
  const pushedInfo = useStore((s) => s.sessionStates[connId])
  const refresh = useStore((s) => s.refreshConnections)
  const toast = useStore((s) => s.toast)
  const saveLayout = useStore((s) => s.saveLayout)
  const layout = useStore((s) => s.settings?.layout)
  const defaultStats = useStore((s) => s.settings?.treeStats ?? false)
  const model = useTree(connId)
  const [stats, setStats] = useState<SessionStats | null>(null)
  const [selectedSeq, setSelectedSeq] = useState(0)
  const [listItems, setListItems] = useState<MessageInfo[]>([])
  const [filterOpen, setFilterOpen] = useState(false)
  const [quickSub, setQuickSub] = useState('')
  // 订阅列表、延迟设置的弹出层是否打开
  const [subsOpen, setSubsOpen] = useState(false)
  const [latencyOpen, setLatencyOpen] = useState(false)
  const [latencyDraft, setLatencyDraft] = useState('')
  const barRef = useRef<HTMLDivElement>(null)
  const lowerRef = useRef<HTMLDivElement>(null)
  const [pane, setPane] = useState<Pane>('detail')
  // 发布表单是否展开。切到统计时先收起它，把高度让给统计；需要发消息时再展开
  const [publishOpen, setPublishOpen] = useState(true)
  // 要导出的范围；node 是主题树里选中的节点，决定“当前主题”导出哪一段
  const [exporting, setExporting] = useState<{ scope: 'topic' | 'recent'; node: NodeInfo | null } | null>(null)
  // 发给发布面板的指令：填主题，必要时连内容一起填。text 为空串表示只填主题、不动内容。
  const [reuse, setReuse] = useState<{ seq: number; topic: string; text?: string; format?: string } | null>(null)
  const reuseSeq = useRef(0)

  const treeW = panelSize(layout?.tree, LAYOUT_DEFAULTS.tree, 220, 640)
  const msgW = panelSize(layout?.messages, LAYOUT_DEFAULTS.messages, 280, 720)
  const publishH = panelSize(layout?.publish, LAYOUT_DEFAULTS.publish, 140, 1200)

  // 连接成功的事件和连接请求的返回值几乎同时到达，后到的返回值里可能还是“连接中”。
  // 每秒轮询到的状态总是最新的，所以有轮询结果时以它为准。
  const info = stats?.info ?? pushedInfo ?? { connId, state: 'connecting', error: '' }
  const state = info.state
  const live = state === 'connected' || state === 'reconnecting'
  // 各主题的频率统计是否开着。以桌面端报回来的为准，还没报回来时用设置里的默认值
  const statsOn = stats?.treeStats ?? defaultStats

  // 每秒取一次运行数据，显示速率和存储占用。
  // 断开、切换统计这类动作做完时会自己取一份最新的（见 refreshStats）；在那之前发出去的轮询结果已经过时，不能盖回去
  const epoch = useRef(0)
  useEffect(() => {
    let stopped = false
    const tick = async () => {
      const e = epoch.current
      try {
        const st = await svc.SessionStats(connId)
        if (!stopped && e === epoch.current) setStats(st)
      } catch {
        // 连接关闭后会话被释放，页签随即被收起
      }
    }
    void tick()
    const timer = window.setInterval(() => void tick(), 1000)
    return () => {
      stopped = true
      window.clearInterval(timer)
    }
  }, [connId])

  /** 做完一个会改变运行状态的动作，马上取一份最新的数据，并作废途中发出的轮询结果。 */
  const refreshStats = async () => {
    epoch.current += 1
    try {
      setStats(await svc.SessionStats(connId))
    } catch {
      // 会话已经关了，页签随即被收起
    }
  }

  // 点到弹出层外面就收起它。触发弹出层的按钮自己不算，否则点一下按钮会先关再开
  useEffect(() => {
    if (!subsOpen && !latencyOpen) return
    const close = (e: MouseEvent) => {
      const t = e.target as HTMLElement
      if (t.closest('[data-pop-toggle]')) return
      if (barRef.current && !barRef.current.querySelector('.popover')?.contains(t)) {
        setSubsOpen(false)
        setLatencyOpen(false)
      }
    }
    document.addEventListener('mousedown', close)
    return () => document.removeEventListener('mousedown', close)
  }, [subsOpen, latencyOpen])

  const subscribe = async (filter: string) => {
    const f = filter.trim()
    if (f === '') return
    try {
      await svc.Subscribe(connId, f, 0)
      await refresh()
      setQuickSub('')
    } catch (e) {
      toast(errMsg(e), 'error')
    }
  }

  const unsubscribe = async (filter: string) => {
    try {
      await svc.Unsubscribe(connId, filter)
      await refresh()
    } catch (e) {
      toast(errMsg(e), 'error')
    }
  }

  const clearMessages = async () => {
    if (!window.confirm('清空这个连接的主题树和收到的历史消息？')) return
    try {
      await svc.ClearMessages(connId)
      model.reset()
      setSelectedSeq(0)
    } catch (e) {
      toast(errMsg(e), 'error')
    }
  }

  const toggleConnect = async () => {
    try {
      if (live) await svc.Disconnect(connId)
      else await svc.Connect(connId)
      await refreshStats()
    } catch (e) {
      toast(errMsg(e), 'error')
    }
  }

  /** 打开或关闭各主题的频率和数量统计。关着的时候桌面端不为它们花力气。 */
  const toggleStats = async () => {
    const next = !statsOn
    try {
      await svc.SetTreeStats(connId, next)
      // 桌面端把它记成了以后新打开的连接的默认值，界面上的设置跟着改
      useStore.setState((s) => (s.settings ? { settings: { ...s.settings, treeStats: next } } : {}))
      await refreshStats()
    } catch (e) {
      toast(errMsg(e), 'error')
    }
  }

  const saveLatency = async () => {
    const field = latencyDraft.trim()
    try {
      await svc.SetLatencyField(connId, field)
      await refresh()
      setLatencyOpen(false)
      toast(field ? `按载荷里的 ${field} 计算延迟` : '已停止计算延迟')
    } catch (e) {
      toast(errMsg(e), 'error')
    }
  }

  // 主题树和消息列表只在各自的参数变了的时候才重画，工具栏上每秒刷新的数字不影响它们
  const onTreeSelect = useCallback(() => setSelectedSeq(0), [])
  const onPublishTopic = useCallback((topic: string) => {
    // 和“用作发送内容”走同一条通道，让发布面板把主题填上；不带内容，所以不会动已填好的发送内容
    reuseSeq.current += 1
    setReuse({ seq: reuseSeq.current, topic })
  }, [])
  const onExportNode = useCallback((node: NodeInfo) => setExporting({ scope: 'topic', node }), [])
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const onSubscribe = useCallback((filter: string) => void subscribe(filter), [connId])
  const onReuse = useCallback((topic: string, text: string, format: string) => {
    reuseSeq.current += 1
    setReuse({ seq: reuseSeq.current, topic, text, format })
  }, [])

  const selected = model.selected ? (model.nodes.get(model.selected) ?? null) : null
  // 详情面板对比时要找列表里排在前面的那条
  const idx = listItems.findIndex((m) => m.seq === selectedSeq)
  const prevSeq = idx > 0 ? listItems[idx - 1].seq : 0

  const filterActive =
    !!conn &&
    ((conn.filter.include?.length ?? 0) + (conn.filter.exclude?.length ?? 0) + (conn.filter.containsAny?.length ?? 0) > 0 ||
      conn.filter.regex !== '' ||
      conn.filter.expr !== '' ||
      conn.filter.minSize > 0 ||
      conn.filter.maxSize > 0)
  // 采集过滤里有写错的项，或者条件表达式在一些消息上算不出来时，桌面端会给出说明
  const filterProblem = stats?.filterProblem ?? ''

  const st = stats?.store
  const msgPct = st && st.budgetMsgs > 0 ? Math.min(100, (st.usedMsgs / st.budgetMsgs) * 100) : 0
  const bytePct = st && st.maxBytes > 0 ? Math.min(100, (st.usedBytes / st.maxBytes) * 100) : 0
  const pipe = stats?.pipe
  const subs = conn?.subscriptions ?? []
  const latencyField = conn?.latencyField ?? ''

  return (
    <div className="session">
      {/* 一行放下连接状态、订阅和常用操作。连接的名称和图标已经在页签上，这里不再重复 */}
      <div className="session-bar" ref={barRef}>
        <button
          type="button"
          className={'power-btn' + (live ? ' is-on' : '')}
          title={live ? '断开连接。收到的主题和历史消息会留着，再点一下可以在原页面接着连' : state === 'connecting' ? '正在连接…' : '连接'}
          disabled={state === 'connecting'}
          onClick={() => void toggleConnect()}
        >
          <Icon name="power" size={15} />
          <span>{live ? '断开' : '连接'}</span>
        </button>
        <StateBadge state={state} error={info?.error} />
        {info?.error && (
          <span className="session-error ellipsis" title={info.error}>
            {info.error}
          </span>
        )}
        <input
          className="input mono sub-input"
          placeholder="订阅主题过滤器，例如 thing/#"
          value={quickSub}
          disabled={!live}
          onChange={(e) => setQuickSub(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') void subscribe(quickSub)
          }}
        />
        <IconButton icon="plus" title="订阅上面填的主题过滤器" disabled={!live || quickSub.trim() === ''} onClick={() => void subscribe(quickSub)} />
        {/* 订阅列表平时收着，点开才显示，不占一行 */}
        <div className="anchor">
          <button
            type="button"
            data-pop-toggle
            className={'btn btn-normal' + (subsOpen ? ' is-active' : '') + (subs.length === 0 ? ' is-empty' : '')}
            title="查看和管理这个连接的订阅"
            onClick={() => {
              setLatencyOpen(false)
              setSubsOpen((o) => !o)
            }}
          >
            <Icon name="link" size={14} />
            <span className="btn-label">已订阅 {subs.length}</span>
            <Icon name={subsOpen ? 'chevronUp' : 'chevronDown'} size={12} />
          </button>
          {subsOpen && (
            <div className="popover">
              <div className="popover-head">
                已订阅的主题过滤器<span className="muted small">连接后自动恢复</span>
              </div>
              {subs.length === 0 && <div className="muted small sub-empty">还没有订阅，填上面的框回车，或者点下面的按钮。</div>}
              {subs.map((s) => (
                <div key={s.filter} className="sub-row">
                  <span
                    className="mono ellipsis"
                    title={s.qos > 0 ? `${s.filter}\n服务质量 ${s.qos}\n点击复制` : `${s.filter}\n点击复制`}
                    onClick={() => {
                      void svc.ClipboardSetText(s.filter)
                      toast('已复制')
                    }}
                  >
                    {s.filter}
                  </span>
                  {s.qos > 0 && <span className="tag">q{s.qos}</span>}
                  <IconButton icon="close" title={`取消订阅 ${s.filter}`} onClick={() => void unsubscribe(s.filter)} />
                </div>
              ))}
              <div className="sub-foot">
                <button type="button" className="btn btn-normal" disabled={!live} title="订阅所有主题。生产环境的 Broker 上不建议这样做。" onClick={() => void subscribe('#')}>
                  订阅全部主题 #
                </button>
              </div>
            </div>
          )}
        </div>
        <span className="spacer" />
        {pipe && (
          <span className="session-stats" title="最近一秒的接收速率 / 累计收到的消息">
            <span className="rate">{fmtRate(pipe.rate)}</span>
            <span className="muted">{fmtNum(stats?.total ?? 0)} 条</span>
          </span>
        )}
        {pipe && pipe.filtered > 0 && (
          <span className="muted session-indicator" title="被采集过滤丢掉的消息数，它们不计数、不存储">
            已过滤 {fmtNum(pipe.filtered)}
          </span>
        )}
        {pipe && pipe.queueDrop > 0 && (
          <span className="warn-text session-indicator" title="接收速率超过处理能力，队列满了之后丢弃的消息数">
            丢弃 {fmtNum(pipe.queueDrop)}
          </span>
        )}
        {st && (
          <span className="storage" title={`历史占用 ${fmtNum(st.usedMsgs)} / ${fmtNum(st.budgetMsgs)} 条，${fmtBytes(st.usedBytes)} / ${fmtBytes(st.maxBytes)}`}>
            <i className="storage-bar">
              <i style={{ width: `${msgPct}%` }} />
            </i>
            <i className="storage-bar">
              <i style={{ width: `${bytePct}%` }} />
            </i>
          </span>
        )}
        {/* 统计各主题的频率和数量很花力气，默认关着，要看的时候再打开 */}
        <IconButton
          icon="chart"
          active={statsOn}
          title={statsOn ? '关闭各主题的频率和数量统计' : '统计各主题的频率和数量。主题多、消息密的时候很占处理器，看完记得关'}
          onClick={() => void toggleStats()}
        />
        <div className="anchor">
          <IconButton
            icon="timer"
            active={latencyField !== ''}
            data-pop-toggle
            title={latencyField ? `按载荷里的 ${latencyField} 计算消息延迟，点击修改` : '设置按载荷里的哪个字段计算消息延迟'}
            onClick={() => {
              setSubsOpen(false)
              setLatencyDraft(latencyField)
              setLatencyOpen((o) => !o)
            }}
          />
          {latencyOpen && (
            <div className="popover align-right latency-pop">
              <div className="popover-head">
                消息延迟<span className="muted small">收到的时间减去载荷里的发送时间</span>
              </div>
              <div className="row">
                <input
                  className="input mono grow"
                  autoFocus
                  placeholder="时间字段，例如 timestamp 或 data.ts"
                  value={latencyDraft}
                  onChange={(e) => setLatencyDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') void saveLatency()
                  }}
                />
                <Button kind="primary" disabled={latencyDraft.trim() === latencyField} onClick={() => void saveLatency()}>
                  保存
                </Button>
              </div>
              <div className="muted small">
                填消息内容（JSON）里放发送时间的字段，用点号表示层级。数字按时间戳算，秒和毫秒都认；也可以是日期文字。算出来的延迟显示在中间的消息列表里。
              </div>
            </div>
          )}
        </div>
        <IconButton
          icon="filter"
          active={filterActive}
          className={filterProblem ? 'has-problem' : undefined}
          title={filterProblem || '采集过滤：匹配的消息在计数和存储之前就被丢弃'}
          onClick={() => setFilterOpen(true)}
        />
        <IconButton icon="broom" title="清空这个连接的主题树和收到的历史消息" onClick={() => void clearMessages()} />
      </div>

      <div className="session-body">
        <TopicTree
          connId={connId}
          width={treeW}
          statsOn={statsOn}
          onSelect={onTreeSelect}
          onPublishTopic={onPublishTopic}
          onSubscribe={onSubscribe}
          onExport={onExportNode}
        />
        <Splitter
          onDrag={(dx) => saveLayout({ tree: Math.min(640, Math.max(220, treeW + dx)) })}
        />
        <MessageList
          connId={connId}
          width={msgW}
          node={selected}
          selectedSeq={selectedSeq}
          statsOn={statsOn}
          latency={latencyField !== ''}
          onSelect={setSelectedSeq}
          onItemsChange={setListItems}
          onReuse={onReuse}
        />
        <Splitter
          onDrag={(dx) => saveLayout({ messages: Math.min(720, Math.max(280, msgW - dx)) })}
        />
        <div className="session-lower" ref={lowerRef} style={{ '--publish-h': `${publishH}px` } as CSSProperties}>
          <div className="side-tabs">
            <SegTabs<Pane>
              value={pane}
              onChange={(next) => {
                setPane(next)
                if (next === 'stats') setPublishOpen(false)
              }}
              items={[
                { value: 'detail', label: '详情' },
                { value: 'stats', label: '统计' },
              ]}
            />
            <span className="spacer" />
            <Menu icon="export" label="导出">
              {selected && (
                <button type="button" onClick={() => setExporting({ scope: 'topic', node: selected })}>
                  {selected.children > 0 ? '导出这个分支的消息…' : '导出这个主题的消息…'}
                </button>
              )}
              <button type="button" onClick={() => setExporting({ scope: 'recent', node: selected })}>
                导出最近消息…
              </button>
            </Menu>
          </div>
          <div className="session-upper">
            {pane === 'stats' ? (
              <StatsPanel connId={connId} node={selected} />
            ) : (
              <MessageDetail
                connId={connId}
                info={listItems.find((m) => m.seq === selectedSeq) ?? null}
                prevSeq={prevSeq}
                onReuse={onReuse}
              />
            )}
          </div>
          {publishOpen && (
            <div
              className="hsplitter"
              onMouseDown={(e) => {
                e.preventDefault()
                const startY = e.clientY
                const startH = publishH
                // 至少给上面的详情或统计留 150 像素
                const maxH = Math.max(140, (lowerRef.current?.clientHeight ?? 600) - 150)
                const move = (ev: MouseEvent) => saveLayout({ publish: Math.min(maxH, Math.max(140, startH + ev.clientY - startY)) })
                const up = () => {
                  window.removeEventListener('mousemove', move)
                  window.removeEventListener('mouseup', up)
                  document.body.classList.remove('is-resizing', 'is-resizing-y')
                }
                window.addEventListener('mousemove', move)
                window.addEventListener('mouseup', up)
                document.body.classList.add('is-resizing', 'is-resizing-y')
              }}
            />
          )}
          <PublishPanel
            connId={connId}
            protocol={conn?.protocol ?? 'mqtt'}
            topicHint={selected?.full ?? null}
            reuse={reuse}
            collapsed={!publishOpen}
            onToggle={() => setPublishOpen((o) => !o)}
            // 发送历史和表单上下分这块高度，表单太矮时历史只剩一条缝，打开历史时先把表单拉高
            onHistoryToggle={(open) => {
              if (open && publishH < 380) saveLayout({ publish: 380 })
            }}
          />
        </div>
      </div>

      {filterOpen && conn && <FilterDialog connId={connId} filter={conn.filter} problem={filterProblem} onClose={() => setFilterOpen(false)} />}
      {exporting && <ExportDialog connId={connId} scope={exporting.scope} node={exporting.node} onClose={() => setExporting(null)} />}
    </div>
  )
}

/** Splitter 是左右两块之间的分隔条。按住左右拖动时，onDrag 收到从按下那一刻算起的水平位移，
 * 调用方用“按下时的宽度 + 位移”算新宽度。不能按每次移动的增量累加：拖动过程中界面还没重画，累加会算错。 */
function Splitter({ onDrag }: { onDrag: (dx: number) => void }) {
  return (
    <div
      className="splitter"
      onMouseDown={(e) => {
        e.preventDefault()
        const startX = e.clientX
        const move = (ev: MouseEvent) => onDrag(ev.clientX - startX)
        const up = () => {
          window.removeEventListener('mousemove', move)
          window.removeEventListener('mouseup', up)
          document.body.classList.remove('is-resizing')
        }
        window.addEventListener('mousemove', move)
        window.addEventListener('mouseup', up)
        document.body.classList.add('is-resizing')
      }}
    />
  )
}
