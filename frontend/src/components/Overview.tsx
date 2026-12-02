// 会话页面右边一列关着时显示的内容：这条连接的概览。
// 上面是几项运行数据（速率、消息、主题、历史占用），下面是当前选中的主题：完整的主题路径、它的数据和最新的一条消息。
import { useEffect, useState } from 'react'
import { svc } from '../api'
import { fmtAgo, fmtBytes, fmtNum, fmtRate, fmtTime } from '../format'
import { useStore } from '../store'
import { branchFilter, canSubscribe, type MessageDigest, type MessageDetail, type MessageInfo, type NodeInfo, type SessionStats } from '../types'
import { DigestText, TopicPath } from './bits'
import { Button, CopyButton } from './ui'

interface Props {
  connId: string
  /** 选中的主题，为空表示没有选。 */
  node: NodeInfo | null
  /** 每秒取一次的运行数据。 */
  stats: SessionStats | null
  /** 选中的主题名下最新的一条；没有选主题时为空（这时不放一条不知道属于谁的消息）。 */
  latest: MessageDetail | null
  /** 打开右边一列，看选中主题的详情。 */
  onOpenMain: () => void
  onOpenMessages: () => void
  /** 打开底下的发布面板。 */
  onOpenPublish: () => void
  onPublishTopic: (topic: string) => void
  onSubscribe: (filter: string) => void
  /** 打开录制抽屉，filter 是预先填好的录制范围；为空表示录整个连接。 */
  onRecord: (filter: string) => void
  onExport: () => void
  onOpenFilter: () => void
}

/** 速率曲线保留多少秒。 */
const RATE_SECONDS = 60

/** Overview 是一个会话的概览。 */
export function Overview({ connId, node, stats, latest, onOpenMain, onOpenMessages, onOpenPublish, onPublishTopic, onSubscribe, onRecord, onExport, onOpenFilter }: Props) {
  const protocol = useStore((s) => s.connections.find((c) => c.id === connId)?.protocol ?? 'mqtt')
  const theme = useStore((s) => s.theme)
  const [rates, setRates] = useState<number[]>([])
  const [digest, setDigest] = useState<MessageDigest | null>(null)
  const rate = stats?.pipe.rate ?? 0
  const latestSeq = latest?.info.seq ?? 0

  // 每秒记一个速率，留最近的一分钟
  useEffect(() => {
    setRates((old) => [...old.slice(-(RATE_SECONDS - 1)), rate])
  }, [rate])

  // 最新的一条变了就取一次它相对上一条的变化
  useEffect(() => {
    let cancelled = false
    setDigest(null)
    if (!latestSeq) return
    svc.MessageDigests(connId, [latestSeq])
      .then((got) => {
        if (!cancelled && got) setDigest((got[latestSeq] as MessageDigest | undefined) ?? null)
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [connId, latestSeq])

  const st = stats?.store
  const pipe = stats?.pipe
  const msgPct = st && st.budgetMsgs > 0 ? Math.min(100, (st.usedMsgs / st.budgetMsgs) * 100) : 0
  const bytePct = st && st.maxBytes > 0 ? Math.min(100, (st.usedBytes / st.maxBytes) * 100) : 0
  const info: MessageInfo | null = latest?.info ?? null
  const branch = !!node && node.children > 0

  return (
    <div className="canvas">
      <div className="tiles">
      <div className="tile tile-rate">
        <div className="tile-label">接收速率</div>
        <div className="tile-value rate">{fmtRate(rate)}</div>
        <div className="tile-sub muted">最近一分钟</div>
        <RateChart values={rates} theme={theme} />
      </div>
      <div className="tile">
        <div className="tile-label">收到的消息</div>
        <div className="tile-value">{fmtNum(stats?.total ?? 0)}</div>
        <div className="tile-sub muted">
          {pipe && pipe.filtered > 0 && (
            <button type="button" className="link" title="被采集过滤丢掉的消息数，它们不计数、不存储。点击修改过滤条件" onClick={onOpenFilter}>
              已过滤 {fmtNum(pipe.filtered)}
            </button>
          )}
          {pipe && pipe.queueDrop > 0 && (
            <span className="warn-text" title="接收速率超过处理能力，队列满了之后丢弃的消息数">
              丢弃 {fmtNum(pipe.queueDrop)}
            </span>
          )}
          {(!pipe || (pipe.filtered === 0 && pipe.queueDrop === 0)) && '没有丢弃'}
        </div>
      </div>
      <div className="tile">
        <div className="tile-label">主题</div>
        <div className="tile-value">{fmtNum(stats?.leaves ?? 0)}</div>
        <div className="tile-sub muted">{node ? (branch ? `选中的分支下有 ${fmtNum(node.leaves)} 个主题` : '选中的是一个末级主题') : '收到过消息的'}</div>
      </div>
      <div className="tile">
        <div className="tile-label">历史占用</div>
        <div className="tile-value small-num">
          {st ? fmtBytes(st.usedBytes) : '–'}
        </div>
        <div className="tile-sub" title={st ? `${fmtNum(st.usedMsgs)} / ${fmtNum(st.budgetMsgs)} 条，${fmtBytes(st.usedBytes)} / ${fmtBytes(st.maxBytes)}` : undefined}>
          {st && (
            <span className="storage">
              <i className="storage-bar">
                <i style={{ width: `${msgPct}%` }} />
              </i>
              <i className="storage-bar">
                <i style={{ width: `${bytePct}%` }} />
              </i>
              <span className="muted">
                {fmtNum(st.usedMsgs)} / {fmtNum(st.budgetMsgs)} 条
              </span>
            </span>
          )}
        </div>
      </div>
      </div>

      <div className="hero">
        <div className="hero-head">
          <span className="hero-label">{node ? '当前主题' : '还没有选中主题'}</span>
          {/* 完整的主题写在这上面，不只有最后一段；主题后面跟一个复制的小图标 */}
          {node && (
            <div className="hero-topic">
              <TopicPath topic={node.full} className="hero-path mono" />
              <CopyButton text={node.full} />
            </div>
          )}
          {node && (
            <div className="hero-chips">
              <span className="chip" title="恰好发到这个主题的">
                本级 {fmtNum(node.own)} 条
              </span>
              <span className="chip" title="连同它所有下级的">
                含下级 {fmtNum(node.total)} 条
              </span>
              {node.leaves > 1 && <span className="chip">{fmtNum(node.leaves)} 个主题</span>}
              <span className="chip" title={node.lastAt ? new Date(node.lastAt).toLocaleString() : undefined}>
                最近 {fmtAgo(node.lastAt)}
              </span>
              {node.retain && <span className="chip chip-retain">保留消息</span>}
            </div>
          )}
        </div>
        {info ? (
          <div className="hero-msg">
            <div className="hero-msg-head small">
              {/* 选的是父主题时写出这条消息属于哪个子主题，后面跟着复制的小图标 */}
              {info.topic !== node?.full && (
                <>
                  <span className="mono ellipsis hero-msg-topic">{info.topic}</span>
                  <CopyButton text={info.topic} />
                </>
              )}
              <span className="spacer" />
              <span className="muted nowrap">
                {fmtTime(info.recvAt, true)} · {fmtBytes(info.size)}
                {info.latency >= 0 && ` · 延迟 ${info.latency < 1000 ? `${info.latency} 毫秒` : `${(info.latency / 1000).toFixed(1)} 秒`}`}
              </span>
            </div>
            {/* 只显示开头的一段，完整的内容在详情抽屉里 */}
            <pre className="hero-preview mono">{info.preview || '(空)'}</pre>
            {info.trans && <div className="hero-trans">{info.trans}</div>}
            {digest && <DigestText d={digest} />}
          </div>
        ) : (
          <div className="muted small hero-empty">
            {node ? '这个主题名下还没有消息。' : '在左边的主题抽屉里点一个主题，这里会显示它的数据和最新的一条消息。'}
            {!node && (
              <div className="hero-links">
                <button type="button" className="link" onClick={onOpenMain}>
                  展开详情
                </button>
                <button type="button" className="link" onClick={onOpenPublish}>
                  打开发送面板
                </button>
              </div>
            )}
          </div>
        )}
        <div className="hero-actions">
          <Button icon="panelRight" onClick={onOpenMain} title={node ? '打开右边的一列，看这条消息的完整内容，格式化显示' : '打开右边的一列。在那里可以选一个主题，看它最新的消息'}>
            查看详情
          </Button>
          <Button icon="messages" disabled={!node} onClick={onOpenMessages} title={node ? '打开消息抽屉，看这个主题的全部历史消息' : '先选一个主题'}>
            查看消息
          </Button>
          <Button icon="send" disabled={!node} onClick={() => node && onPublishTopic(node.full)} title={node ? '把这个主题填进发布抽屉' : '先选一个主题'}>
            发布到这个主题
          </Button>
          {canSubscribe(protocol) && (
            <Button icon="link" disabled={!node} onClick={() => node && onSubscribe(branchFilter(protocol, node.full))} title={node ? `订阅${branch ? '这个分支' : '这个主题'}` : '先选一个主题'}>
              订阅{branch ? '这个分支' : '这个主题'}
            </Button>
          )}
          <Button icon="record" onClick={() => onRecord(node ? node.full + (branch ? '/#' : '') : '')} title="录制这个范围的消息，存成文件">
            录制{node ? (branch ? '这个分支' : '这个主题') : '整个连接'}
          </Button>
          <span className="spacer" />
          <Button icon="export" disabled={!node} onClick={onExport} title={node ? '把这个范围的历史消息导出成文件' : '先选一个主题'}>
            导出
          </Button>
        </div>
      </div>
    </div>
  )
}

interface RateProps {
  values: number[]
  theme: 'dark' | 'light'
}

const CHART_W = 300
const CHART_H = 44

/** RateChart 是接收速率的面积图：最近一分钟的速率随时间的变化。 */
function RateChart({ values, theme }: RateProps) {
  const accent = theme === 'dark' ? '#60a5fa' : '#2563eb'
  if (values.length < 2) return <svg className="rate-chart" viewBox={`0 0 ${CHART_W} ${CHART_H}`} preserveAspectRatio="none" aria-hidden="true" />
  const max = Math.max(1, ...values)
  const step = CHART_W / (RATE_SECONDS - 1)
  const x0 = CHART_W - step * (values.length - 1)
  const pts = values.map((v, i) => [x0 + i * step, CHART_H - 3 - (v / max) * (CHART_H - 8)] as const)
  const line = pts.map(([x, y], i) => `${i === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`).join(' ')
  const area = `${line} L${CHART_W},${CHART_H} L${x0.toFixed(1)},${CHART_H} Z`
  return (
    <svg className="rate-chart" viewBox={`0 0 ${CHART_W} ${CHART_H}`} preserveAspectRatio="none" aria-hidden="true">
      <path d={area} fill={accent} opacity={0.16} />
      <path d={line} fill="none" stroke={accent} strokeWidth={1.6} strokeLinejoin="round" vectorEffect="non-scaling-stroke" />
      <circle cx={pts[pts.length - 1][0]} cy={pts[pts.length - 1][1]} r={2.6} fill={accent} />
    </svg>
  )
}
