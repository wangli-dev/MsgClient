// 日志页：这条连接上发生的事，一行一条。一部分是这个程序自己在连接上做的操作（连接、断开、订阅、发布、录制、报错），
// 另一部分是从服务器读回来的（EMQX 的日志追踪）。能按类别筛、按文字筛，能存成文本文件发给别人排查。
// 页面顶上还有服务器的概况：有哪些节点、各自的状态和告警（要配了 EMQX 的管理接口）。
import { useEffect, useRef, useState } from 'react'
import { errMsg, onEvent, svc } from '../api'
import { fmtBytes, fmtElapsed, fmtNum, fmtTime } from '../format'
import { useStore, useUiInterval } from '../store'
import type { BrokerOverview, LogEntry, TraceState } from '../types'
import { Icon } from './Icon'
import { askConfirm, Button, IconButton, SegTabs } from './ui'

interface Props {
  connId: string
  /** 打开“客户端”页，管理接口的设置在那里。 */
  onOpenClients: () => void
}

/** 筛选的类别。error 是所有出了问题的记录，不分它是哪一类操作。msg 是收发消息的日志（历史消息）。 */
type Kind = 'all' | 'error' | 'connect' | 'sub' | 'pub' | 'msg' | 'server'

/** 列表里最多留多少条，超出的从最早的丢起（日志页只展示最新的，完整历史在日志文件里）。 */
const MAX_ENTRIES = 400
/** 一次最多画多少行。 */
const MAX_ROWS = 200
/** 追踪开始后这么久还一行都没读到，就提示可能的原因。 */
const TRACE_HINT_MS = 15000

const KIND_NAMES: Record<string, string> = {
  connect: '连接',
  sub: '订阅',
  pub: '发布',
  client: '客户端',
  record: '录制',
  server: '服务器',
  trace: '追踪',
  filter: '规则',
  error: '问题',
  msg: '消息',
}

/** LogPanel 显示一个连接的日志。 */
export function LogPanel({ connId, onOpenClients }: Props) {
  const protocol = useStore((s) => s.connections.find((c) => c.id === connId)?.protocol ?? 'mqtt')
  const api = useStore((s) => s.connections.find((c) => c.id === connId)?.mqtt?.brokerApi)
  const toast = useStore((s) => s.toast)
  const saveSettings = useStore((s) => s.saveSettings)
  const logDays = useStore((s) => s.settings?.logDays || 7)
  const [daysDraft, setDaysDraft] = useState(String(logDays))
  useEffect(() => setDaysDraft(String(logDays)), [logDays])
  const logMaxMB = useStore((s) => s.settings?.logMaxMB ?? 0)
  const [maxDraft, setMaxDraft] = useState(String(logMaxMB))
  useEffect(() => setMaxDraft(String(logMaxMB)), [logMaxMB])
  const [entries, setEntries] = useState<LogEntry[]>([])
  const [kind, setKind] = useState<Kind>('all')
  const [filter, setFilter] = useState('')
  const [follow, setFollow] = useState(true)
  const [trace, setTrace] = useState<TraceState | null>(null)
  const [overview, setOverview] = useState<BrokerOverview | null>(null)
  const [overviewErr, setOverviewErr] = useState('')
  // 服务器概况这一块是不是展开着
  const [serverOpen, setServerOpen] = useState(false)
  // 追踪的设置：对象、内容记法、多久到期
  const [traceKind, setTraceKind] = useState<'clientid' | 'topic' | 'ip'>('clientid')
  const [traceValue, setTraceValue] = useState('')
  const [encode, setEncode] = useState<'text' | 'hex' | 'hidden'>('text')
  const [minutes, setMinutes] = useState('60')
  const [busy, setBusy] = useState(false)
  const lastSeq = useRef(0)
  const stick = useRef(true)
  const bodyRef = useRef<HTMLDivElement>(null)

  const isMqtt = protocol === 'mqtt'
  const apiReady = !!api && api.key !== ''

  // “清理”弹框清掉日志之后（cleaned 变了）把手上的清掉、从头取（2026-12-12 用户：清理按钮合成一个）
  const cleaned = useStore((s) => s.cleaned[connId] ?? 0)
  useEffect(() => {
    setEntries([])
    lastSeq.current = 0
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connId, cleaned])

  /** 取新的日志。after 之后的那一截接在后面。消息多时一次没取完（一页 1000 条）就接着取，最多连着取几页。 */
  const poll = async () => {
    try {
      let after = lastSeq.current
      const merged: LogEntry[] = []
      for (let n = 0; n < 6; n++) {
        const page = await svc.SessionLogs(connId, after, 1000)
        const got = page?.items ?? []
        if (got.length === 0) break
        merged.push(...got)
        after = got[got.length - 1].seq
        if (got.length < 1000) break
      }
      if (merged.length > 0) {
        lastSeq.current = after
        setEntries((old) => {
          const all = old.concat(merged)
          return all.length > MAX_ENTRIES ? all.slice(all.length - MAX_ENTRIES) : all
        })
      }
      setTrace(await svc.TraceStateOf(connId))
    } catch {
      // 连接关闭后页签随即被收起
    }
  }

  // 界面刷新的节拍：窗口在后台时放慢，最小化或者离开久了就停（见 store 的 UiCadence）
  const logMs = useUiInterval(1000)

  // 每秒取一次；桌面端记下一条自己的操作日志时也会发事件，收到就马上取
  useEffect(() => {
    let running = false
    let again = false
    const tick = async () => {
      if (running) {
        again = true
        return
      }
      running = true
      try {
        await poll()
      } finally {
        running = false
        if (again) {
          again = false
          void tick()
        }
      }
    }
    void tick()
    if (logMs === 0) return
    const timer = window.setInterval(() => void tick(), logMs)
    let lastEvent = 0
    const off = onEvent<string>('session:log', (id) => {
      if (id !== connId) return
      // 一批操作挨着记下来时不用每条都取一次，半秒内只取一次
      const now = Date.now()
      if (now - lastEvent < 500) return
      lastEvent = now
      window.setTimeout(() => void tick(), 80)
    })
    return () => {
      window.clearInterval(timer)
      off()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connId, logMs])

  // 服务器概况：配了管理接口才去取
  const loadOverview = async () => {
    if (!isMqtt || !apiReady) return
    setOverviewErr('')
    try {
      setOverview(await svc.BrokerOverview(connId))
    } catch (e) {
      setOverviewErr(errMsg(e))
    }
  }
  useEffect(() => {
    void loadOverview()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connId, isMqtt, apiReady, api?.url, api?.key, api?.version])
  // 正在追踪的时候把服务器这一块展开，让人看得见它的状态
  useEffect(() => {
    if (trace?.on) setServerOpen(true)
  }, [trace?.on])

  const q = filter.trim().toLowerCase()
  // 日志页只看最新的：盘上按天存的完整日志用“打开日志文件”去看（2026-12-28 用户：不要展示所有日志）
  const allEntries = entries
  // 文字筛同时看内容和这件事跟哪个主题有关
  const matched = allEntries.filter((e) => (kind === 'all' || (kind === 'error' ? e.level === 'error' : e.kind === kind)) && (q === '' || e.text.toLowerCase().includes(q) || (e.topic ?? '').toLowerCase().includes(q)))
  const shown = matched.slice(-MAX_ROWS)

  // 开着自动滚动、又停在最下面的时候，来了新日志就跟着往下走
  useEffect(() => {
    const el = bodyRef.current
    if (el && stick.current) el.scrollTop = el.scrollHeight
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shown.length, kind, q, follow])

  const save = async () => {
    try {
      const path = await svc.SaveLogs(connId)
      if (path) toast(`日志已经存到 ${path}`)
    } catch (e) {
      toast(errMsg(e), 'error')
    }
  }

  const openLogFile = async () => {
    try {
      await svc.ShowLogFile(connId)
    } catch (e) {
      toast(errMsg(e), 'error')
    }
  }

  /** 日志保留天数就在日志页里改（2026-12-29 用户）：1～365 天，回车或离开输入框时保存，保存后桌面端立刻按新天数清旧文件。 */
  const commitDays = () => {
    let n = Math.round(Number(daysDraft))
    if (!Number.isFinite(n)) n = logDays
    n = Math.min(365, Math.max(1, n))
    setDaysDraft(String(n))
    if (n !== logDays) void saveSettings({ logDays: n })
  }

  /** 日志总大小上限（MB，0 不限）：和保留天数一样回车或离开输入框时保存，保存后桌面端立刻按上限清最旧的日志。 */
  const commitMax = () => {
    let n = Math.round(Number(maxDraft))
    if (!Number.isFinite(n) || n < 0) n = logMaxMB
    n = Math.min(102400, Math.max(0, n))
    setMaxDraft(String(n))
    if (n !== logMaxMB) void saveSettings({ logMaxMB: n })
  }

  const startTrace = async () => {
    const what = traceKind === 'clientid' ? (traceValue.trim() || '这条连接自己的客户端') : traceKind === 'topic' ? `主题 ${traceValue.trim()}` : `地址 ${traceValue.trim()}`
    const ok = await askConfirm({
      title: '在服务器上开始日志追踪',
      body: (
        <>
          服务器会把 {what} 收发的报文记进它上面的一个日志文件，这里实时读回来看。
          <br />
          停止追踪、断开连接或者退出程序的时候会把它删掉；{minutes === '480' ? '8 小时' : minutes === '30' ? '30 分钟' : '1 小时'}之后服务器也会自己停。
          {encode !== 'hidden' && ' 内容会原样记在服务器上，介意的话把“记录内容”选成“不记”。'}
        </>
      ),
      ok: '开始追踪',
    })
    if (!ok) return
    setBusy(true)
    try {
      setTrace(await svc.StartTrace(connId, traceKind, traceValue.trim(), encode, Number(minutes)))
      setServerOpen(true)
    } catch (e) {
      toast(errMsg(e), 'error')
    } finally {
      setBusy(false)
    }
  }

  const stopTrace = async () => {
    setBusy(true)
    try {
      setTrace(await svc.StopTrace(connId))
    } catch (e) {
      toast(errMsg(e), 'error')
    } finally {
      setBusy(false)
    }
  }

  // 服务器概况里的两个列表：没取到时按空的算
  const nodes = overview?.nodes ?? []
  const alarms = overview?.alarms ?? []
  const traceIdle = trace?.on && trace.lines === 0 && Date.now() - trace.since > TRACE_HINT_MS
  const counts = {
    error: allEntries.filter((e) => e.level === 'error').length,
    server: allEntries.filter((e) => e.kind === 'server').length,
    msg: allEntries.filter((e) => e.kind === 'msg').length,
  }

  return (
    <div className="log-panel">
      <div className="log-tools">
        <SegTabs<Kind>
          value={kind}
          onChange={setKind}
          items={[
            { value: 'all', label: '全部' },
            { value: 'error', label: counts.error > 0 ? `问题 ${counts.error}` : '问题', title: '所有出了问题的记录' },
            { value: 'connect', label: '连接' },
            { value: 'sub', label: '订阅' },
            { value: 'pub', label: '发布' },
            { value: 'msg', label: counts.msg > 0 ? `消息 ${fmtNum(counts.msg)}` : '消息', title: '最近收到的和发出去的消息（按天存在日志文件里，更早的用“打开日志文件”查看）' },
            { value: 'server', label: counts.server > 0 ? `服务器 ${fmtNum(counts.server)}` : '服务器', title: '从服务器的日志追踪读回来的' },
          ]}
        />
        <div className="inline-filter grow">
          <input className="input" placeholder="筛选日志…" value={filter} onChange={(e) => setFilter(e.target.value)} />
        </div>
        <label className="log-days" title="日志保留天数（1～365 天）。超过的按天日志文件会自动删掉；每条连接的日志按连接编号固定存在 logs 文件夹里，改名不影响日志位置">
          <span className="muted small">保留</span>
          <input
            className="input input-num"
            type="number"
            min={1}
            max={365}
            value={daysDraft}
            onChange={(e) => setDaysDraft(e.target.value)}
            onBlur={commitDays}
            onKeyDown={(e) => {
              if (e.key === 'Enter') e.currentTarget.blur()
              if (e.key === 'Escape') setDaysDraft(String(logDays))
            }}
          />
          <span className="muted small">天</span>
        </label>
        <label className="log-days log-max" title="日志总大小上限（MB，0 表示不限）。超过后从最旧的日志文件开始删，直到不超过上限；正在写的当天文件等滚出去以后再清">
          <span className="muted small">上限</span>
          <input
            className="input input-num"
            type="number"
            min={0}
            max={102400}
            value={maxDraft}
            onChange={(e) => setMaxDraft(e.target.value)}
            onBlur={commitMax}
            onKeyDown={(e) => {
              if (e.key === 'Enter') e.currentTarget.blur()
              if (e.key === 'Escape') setMaxDraft(String(logMaxMB))
            }}
          />
          <span className="muted small">MB</span>
        </label>
        <IconButton icon="folderOpen" title="打开日志文件（在文件夹里显示最近的日志文件）" onClick={() => void openLogFile()} />
        <IconButton icon="arrowDown" active={follow} title={follow ? '来了新日志自动滚到最下面，点一下不再自动滚' : '来了新日志不自动滚动，点一下改成自动滚到最下面'} onClick={() => setFollow((v) => !v)} />
        <IconButton icon="download" title="把日志存成文本文件" onClick={() => void save()} />
      </div>
      <div
        className="log-body"
        ref={bodyRef}
        onScroll={(e) => {
          const el = e.currentTarget
          stick.current = el.scrollTop + el.clientHeight >= el.scrollHeight - 24
        }}
      >
        {isMqtt && (
          <div className={'server-card' + (serverOpen ? ' is-open' : '')}>
            <button type="button" className="server-head" onClick={() => setServerOpen((o) => !o)} title={serverOpen ? '收起' : '展开'}>
              <Icon name="server" size={15} />
              <span className="server-title">
                服务器
                {nodes.length > 0 && (
                  <span className="muted small server-sum">
                    {nodes[0].version || 'EMQX'} · {nodes.length} 个节点
                    {nodes.length === 1 && nodes[0].connections > 0 ? ` · ${fmtNum(nodes[0].connections)} 个连接` : ''}
                    {alarms.some((a) => !a.deactivatedAt) ? ' · 有告警' : ''}
                  </span>
                )}
                {!apiReady && <span className="muted small server-sum">没有配置管理接口</span>}
              </span>
              {trace?.on && (
                <span className="server-live">
                  <i className="live-dot" />
                  追踪中 {fmtNum(trace.lines)} 行
                </span>
              )}
              <Icon name={serverOpen ? 'chevronUp' : 'chevronDown'} size={13} />
            </button>
            {serverOpen && (
              <div className="server-detail">
                {!apiReady ? (
                  <div className="muted small server-row">
                    配置 EMQX 的管理接口之后，这里能看到服务器各个节点的状态和告警，还能在服务器上追踪日志（把它记下的收发报文实时读回来看）。
                    <Button onClick={onOpenClients}>去配置</Button>
                  </div>
                ) : (
                  <>
                    <div className="server-row">
                      <span className="muted small">节点的状态和告警是从管理接口取的。</span>
                      <Button icon="refresh" onClick={() => void loadOverview()}>
                        刷新
                      </Button>
                    </div>
                    {overviewErr && <div className="err-text small">{overviewErr}</div>}
                    {nodes.length > 0 && (
                      <div className="server-nodes">
                        {nodes.map((n, i) => {
                          const memPct = n.memoryTotal > 0 ? Math.min(100, (n.memoryUsed / n.memoryTotal) * 100) : 0
                          return (
                            <div key={i} className="server-node">
                              <div className="server-node-head">
                                <span className="mono ellipsis" title={n.name}>
                                  {n.name || '节点'}
                                </span>
                                {n.version && <span className="tag">{n.version}</span>}
                              </div>
                              <div className="server-node-kv">
                                <span className="muted">连接</span>
                                <b>{fmtNum(n.connections)}</b>
                                <span className="muted">负载</span>
                                <b>{n.load || '–'}</b>
                                <span className="muted">已运行</span>
                                <b>{n.uptime > 0 ? fmtElapsed(n.uptime) : '–'}</b>
                              </div>
                              {n.memoryTotal > 0 && (
                                <div className="server-node-kv" title={`${fmtBytes(n.memoryUsed)} / ${fmtBytes(n.memoryTotal)}`}>
                                  <span className="muted">内存</span>
                                  <i className="storage-bar">
                                    <i style={{ width: `${memPct}%` }} />
                                  </i>
                                  <b>{Math.round(memPct)}%</b>
                                </div>
                              )}
                            </div>
                          )
                        })}
                      </div>
                    )}
                    {alarms.length > 0 && (
                      <div className="server-alarms">
                        {alarms.slice(0, 8).map((a, i) => (
                          <div key={i} className={'server-alarm' + (a.deactivatedAt ? '' : ' is-on')} title={a.message}>
                            <i />
                            <span className="ellipsis">{a.name || a.message}</span>
                            <span className="muted small nowrap">
                              {a.node}
                              {a.deactivatedAt ? ` · 已于 ${fmtTime(a.deactivatedAt)} 解除` : ` · ${fmtTime(a.activatedAt)} 起`}
                            </span>
                          </div>
                        ))}
                        {alarms.length > 8 && <div className="muted small">还有 {alarms.length - 8} 条告警没有列出来</div>}
                      </div>
                    )}
                    {!overviewErr && overview && alarms.length === 0 && <div className="ok-text small">没有告警。</div>}
                    {/* 日志追踪：让服务器把它记下的收发报文实时送过来 */}
                    <div className="trace-form">
                      <div className="trace-title">日志追踪</div>
                      {trace?.on ? (
                        <div className="trace-on">
                          <span className="small">
                            正在追踪{traceKindName(trace.type)} <b className="mono">{trace.value}</b>，已经读到 {fmtNum(trace.lines)} 行。
                          </span>
                          <span className="spacer" />
                          <Button kind="danger" disabled={busy} onClick={() => void stopTrace()}>
                            停止追踪
                          </Button>
                        </div>
                      ) : (
                        <>
                          <div className="trace-row">
                            <span className="muted">追踪</span>
                            <SegTabs<'clientid' | 'topic' | 'ip'>
                              value={traceKind}
                              onChange={setTraceKind}
                              items={[
                                { value: 'clientid', label: '本客户端' },
                                { value: 'topic', label: '主题' },
                                { value: 'ip', label: '地址' },
                              ]}
                            />
                            {traceKind !== 'clientid' && <input className="input mono grow" spellCheck={false} placeholder={traceKind === 'topic' ? '主题过滤器，例如 device/+/status' : '客户端的地址'} value={traceValue} onChange={(e) => setTraceValue(e.target.value)} />}
                          </div>
                          <div className="trace-row">
                            <span className="muted">记录内容</span>
                            <SegTabs<'text' | 'hex' | 'hidden'>
                              value={encode}
                              onChange={setEncode}
                              items={[
                                { value: 'text', label: '原样' },
                                { value: 'hex', label: '十六进制' },
                                { value: 'hidden', label: '不记', title: '只记报文的类型和主题，不记内容。服务器是生产环境、内容敏感时选这个' },
                              ]}
                            />
                            <span className="muted">多久到期</span>
                            <SegTabs
                              value={minutes}
                              onChange={setMinutes}
                              items={[
                                { value: '30', label: '30 分钟' },
                                { value: '60', label: '1 小时' },
                                { value: '480', label: '8 小时' },
                              ]}
                            />
                            <Button kind="primary" icon="log" disabled={busy || (traceKind !== 'clientid' && traceValue.trim() === '')} onClick={() => void startTrace()}>
                              开始追踪
                            </Button>
                          </div>
                          <div className="muted small">
                            需 EMQX 5.8 及以上。服务器只在它的全局日志级别不高于 debug 时才把收发的报文记进追踪；开始之后一直没有内容，多半是这个原因，
                            可以到它的控制台“管理 → 日志设置”里看一眼。
                          </div>
                        </>
                      )}
                      {trace?.on && traceIdle && <div className="warn-text small">已经开始了一会儿，还没有读到内容。见上面的说明，或者确认追踪的对象确实在收发。</div>}
                      {trace && !trace.on && trace.err && <div className="err-text small">上一次追踪：{trace.err}</div>}
                    </div>
                  </>
                )}
              </div>
            )}
          </div>
        )}

        {shown.length === 0 ? (
          <div className="empty small">{allEntries.length === 0 ? '还没有日志。连接、订阅、发布这些操作和收发的消息都会记在这里。' : '没有符合筛选条件的日志'}</div>
        ) : (
          <div className="log-list">
            {matched.length > MAX_ROWS && <div className="muted small log-more">只列出最新的 {MAX_ROWS} 条；更早的日志用上面的“打开日志文件”查看。</div>}
            {shown.map((e, i) =>
              e.kind === 'msg' ? (
                // 消息日志：主题在第一行，内容换到下一行单独占一行（2026-12-29 用户：主题后换行展示一行内容）
                <div key={`${e.seq}-${e.at}-${i}`} className={'log-row is-msg is-' + e.level + (e.dir === 'out' ? ' is-out' : '')}>
                  <span className="log-time">{fmtTime(e.at, true)}</span>
                  <span className="log-level" title={LEVEL_NAMES[e.level] ?? e.level} />
                  <span className="log-kind">{e.dir === 'out' ? '发出' : '收到'}</span>
                  <span className="log-topic">{e.topic}</span>
                  <span className="log-msg-text" title={e.text}>{e.text}</span>
                </div>
              ) : (
                <div key={`${e.seq}-${e.at}-${i}`} className={'log-row is-' + e.level}>
                  <span className="log-time">{fmtTime(e.at, true)}</span>
                  <span className="log-level" title={LEVEL_NAMES[e.level] ?? e.level} />
                  <span className="log-kind">{KIND_NAMES[e.kind] ?? e.kind}</span>
                  {/* 订阅、发布的记录写明是哪个主题 */}
                  {e.topic && <span className="log-topic">{e.topic}</span>}
                  <span className={'log-text' + (e.kind === 'server' ? ' is-server' : '')}>{e.text}</span>
                </div>
              )
            )}
          </div>
        )}
      </div>
    </div>
  )
}

const LEVEL_NAMES: Record<string, string> = { info: '信息', ok: '成功', warn: '警告', error: '错误' }

/** 追踪对象给人看的叫法。 */
function traceKindName(kind: string): string {
  if (kind === 'topic') return '主题'
  if (kind === 'ip') return '地址'
  return '客户端'
}
