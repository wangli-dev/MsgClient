// 发布面板：填写主题和内容发出去，并带一份可以复用的发送历史。
import { useEffect, useRef, useState } from 'react'
import { errMsg, hexToBytes, svc } from '../api'
import { fmtDateTime, fmtTime, prettyJson, tryJson } from '../format'
import { useStore } from '../store'
import type { PublishRecord } from '../types'
import { Button, IconButton } from './ui'

type Mode = 'text' | 'json' | 'hex'

interface Props {
  /** 连接编号。 */
  connId: string
  /** mqtt 或 ws。 */
  protocol: string
  /** 主题树里选中或指定的主题，变化时自动填进主题栏。 */
  topicHint: string | null
  /** 用户从消息详情里点了“用作发送内容”。seq 每次加一，同样的内容也可以再次触发。 */
  reuse: { seq: number; topic: string; text?: string; format?: string } | null
  /** 为 true 时只留标题栏，表单收起来，把高度让给上面的统计。 */
  collapsed?: boolean
  /** 用户点了标题栏上的箭头，要展开或收起表单。 */
  onToggle?: () => void
  /** 用户打开或关上了发送历史。打开时占地方，外面可以趁机把表单调高一些。 */
  onHistoryToggle?: (open: boolean) => void
}

/** PublishPanel 是页面右下角的发布表单，可以收起。 */
export function PublishPanel({ connId, protocol, topicHint, reuse, collapsed = false, onToggle, onHistoryToggle }: Props) {
  const [topic, setTopic] = useState('')
  const [payload, setPayload] = useState('')
  const [mode, setMode] = useState<Mode>('json')
  const [qos, setQos] = useState(0)
  const [retain, setRetain] = useState(false)
  const [binary, setBinary] = useState(false)
  const [sending, setSending] = useState(false)
  const [history, setHistory] = useState<PublishRecord[]>([])
  const [historyOpen, setHistoryOpen] = useState(false)
  const [starredOnly, setStarredOnly] = useState(false)
  // 用户自己改过主题之后就不再跟着主题树自动填
  const topicEdited = useRef(false)
  const lastReuse = useRef(0)
  const toast = useStore((s) => s.toast)

  const loadHistory = async () => {
    try {
      const list = await svc.ListHistory(connId, 300)
      setHistory(list ?? [])
    } catch {
      // 连接关闭后取不到历史，保持原样
    }
  }

  useEffect(() => {
    void loadHistory()
  }, [connId])

  useEffect(() => {
    if (topicHint !== null && !topicEdited.current) setTopic(topicHint)
  }, [topicHint])

  useEffect(() => {
    if (!reuse || reuse.seq === lastReuse.current) return
    lastReuse.current = reuse.seq
    topicEdited.current = true
    setTopic(reuse.topic)
    // 只在明确带了内容时才替换发送内容
    if (reuse.text !== undefined) setPayload(reuse.text)
    if (reuse.format === 'json') setMode('json')
  }, [reuse])

  const send = async () => {
    if (topic.trim() === '') return
    if (mode === 'json' && tryJson(payload) === undefined && !window.confirm('内容不是合法的 JSON，仍然发送吗？')) return
    setSending(true)
    try {
      const rec = await svc.Publish(connId, {
        topic: topic.trim(),
        payload,
        encoding: mode === 'hex' ? 'hex' : 'utf8',
        format: mode,
        qos,
        retain,
        binary,
      })
      if (rec.error) toast(`发送失败：${rec.error}`, 'error')
      await loadHistory()
    } catch (e) {
      toast(`发送失败：${errMsg(e)}`, 'error')
    } finally {
      setSending(false)
    }
  }

  /** 从历史里取出一条记录填进表单。 */
  const fill = (rec: PublishRecord) => {
    topicEdited.current = true
    setTopic(rec.topic)
    setPayload(rec.payload)
    setMode(rec.format === 'hex' ? 'hex' : rec.format === 'json' ? 'json' : 'text')
    setQos(rec.qos)
    setRetain(rec.retain)
    setBinary(rec.binary)
  }

  /** 原样重发一条历史记录。 */
  const resend = async (rec: PublishRecord) => {
    try {
      const out = await svc.Publish(connId, {
        topic: rec.topic, payload: rec.payload, encoding: rec.encoding, format: rec.format,
        qos: rec.qos, retain: rec.retain, binary: rec.binary,
      })
      if (out.error) toast(`发送失败：${out.error}`, 'error')
      await loadHistory()
    } catch (e) {
      toast(`发送失败：${errMsg(e)}`, 'error')
    }
  }

  const shown = starredOnly ? history.filter((r) => r.starred) : history

  /** 把发送内容整理一下：JSON 美化缩进，十六进制整理成两个字一组。内容不合法时提示，不动原内容。 */
  const formatPayload = () => {
    if (mode === 'json') {
      const pretty = prettyJson(payload)
      if (pretty === null) toast('内容不是合法的 JSON，没法格式化', 'error')
      else setPayload(pretty)
    } else if (mode === 'hex') {
      const bytes = hexToBytes(payload)
      if (!bytes) toast('内容不是合法的十六进制，没法格式化', 'error')
      else setPayload(Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join(' '))
    }
  }

  return (
    <div className={'publish-panel' + (collapsed ? ' is-collapsed' : '')}>
      <div className="panel-head">
        {onToggle && (
          <IconButton icon={collapsed ? 'chevronRight' : 'chevronDown'} title={collapsed ? '展开发布表单' : '收起发布表单'} onClick={onToggle} />
        )}
        <span className="panel-title">发布</span>
        <span className="spacer" />
        {!collapsed && (
          <>
            {(mode === 'json' || mode === 'hex') && (
              <IconButton
                icon="format"
                title={mode === 'json' ? '格式化：美化 JSON 的缩进（Alt+Shift+F）' : '格式化：把十六进制整理成两个字一组（Alt+Shift+F）'}
                disabled={payload.trim() === ''}
                onClick={formatPayload}
              />
            )}
            <IconButton
              icon="history"
              active={historyOpen}
              title={history.length > 0 ? `发送历史，共 ${history.length} 条` : '发送历史'}
              onClick={() => {
                const next = !historyOpen
                setHistoryOpen(next)
                onHistoryToggle?.(next)
              }}
            />
          </>
        )}
        <Button icon="send" kind="primary" disabled={collapsed || sending || topic.trim() === ''} title="发送（Ctrl+Enter）" onClick={() => void send()}>
          发送
        </Button>
      </div>
      {!collapsed && (
        <div className="publish-body">
          <div className="publish-form">
            <input className="input mono" placeholder="主题" value={topic} onChange={(e) => { topicEdited.current = true; setTopic(e.target.value) }} />
            <div className="publish-options">
              <Seg mode={mode} onChange={setMode} />
              {protocol === 'mqtt' ? (
                <select className="input input-sm" title="服务质量：0 至多一次，1 至少一次，2 恰好一次" value={qos} onChange={(e) => setQos(Number(e.target.value))}>
                  <option value={0}>QoS 0</option>
                  <option value={1}>QoS 1</option>
                  <option value={2}>QoS 2</option>
                </select>
              ) : (
                <select
                  className="input input-sm"
                  title="帧类型。通用 WebSocket 不支持服务质量和保留标志"
                  value={binary ? '1' : '0'} onChange={(e) => setBinary(e.target.value === '1')}>
                  <option value="0">文本帧</option>
                  <option value="1">二进制帧</option>
                </select>
              )}
              {protocol === 'mqtt' && (
                <label className="check">
                  <input type="checkbox" checked={retain} onChange={(e) => setRetain(e.target.checked)} />
                  retain
                </label>
              )}
            </div>
            <textarea
              className="input textarea mono publish-payload"
              spellCheck={false}
              placeholder={mode === 'hex' ? '十六进制内容，例如 01 02 ff' : mode === 'json' ? '{"key": "value"}' : '消息内容'}
              title="Ctrl+Enter 发送；JSON 和十六进制内容可以按 Alt+Shift+F 格式化"
              value={payload}
              onChange={(e) => setPayload(e.target.value)}
              onKeyDown={(e) => {
                if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') void send()
                // 和常见的编辑器一样，Alt+Shift+F 格式化
                if (e.altKey && e.shiftKey && e.key.toLowerCase() === 'f') {
                  e.preventDefault()
                  formatPayload()
                }
              }}
            />
          </div>

          {historyOpen && (
            <div className="history">
              <div className="history-bar">
                <Button icon="star" active={starredOnly} onClick={() => setStarredOnly((s) => !s)}>
                  只看收藏
                </Button>
                <Button
                  icon="trash"
                  onClick={() => {
                    if (window.confirm('清空这个连接的发送历史？收藏的也会一起删除。')) {
                      svc.ClearHistoryItems(connId)
                        .then(() => loadHistory())
                        .catch(() => undefined)
                    }
                  }}
                >
                  清空
                </Button>
              </div>
              {shown.length === 0 && <div className="empty small">{starredOnly ? '还没有收藏的模板' : '还没有发送记录'}</div>}
              {shown.map((rec) => (
                <div key={rec.seq} className={'history-item' + (rec.error ? ' has-error' : '')}>
                  <IconButton
                    icon="star"
                    title={rec.starred ? '取消收藏' : '收藏为模板，收藏的记录不会被淘汰'}
                    active={rec.starred}
                    onClick={() => void svc.ToggleHistoryStar(connId, rec.seq).then(loadHistory)}
                  />
                  <span className="history-time">{fmtTime(rec.time)}</span>
                  <span className="history-topic mono ellipsis" title={rec.topic}>
                    {rec.topic}
                  </span>
                  <span className={'history-preview mono ellipsis' + (rec.error ? ' err-text' : '')} title={rec.error || rec.payload}>
                    {rec.error || rec.payload}
                  </span>
                  <span className="muted small">{fmtDateTime(rec.time)}</span>
                  <Button onClick={() => fill(rec)}>载入</Button>
                  <Button icon="send" title="原样重发" onClick={() => void resend(rec)} />
                  <IconButton icon="trash" title="删除这条记录" onClick={() => void svc.DeleteHistoryItem(connId, rec.seq).then(loadHistory)} />
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  )
}

function Seg({ mode, onChange }: { mode: Mode; onChange: (m: Mode) => void }) {
  return (
    <div className="seg">
      {(['text', 'json', 'hex'] as Mode[]).map((m) => (
        <button key={m} type="button" className={'seg-item' + (mode === m ? ' is-active' : '')} onClick={() => onChange(m)}>
          {m === 'text' ? '文本' : m === 'json' ? 'JSON' : 'HEX'}
        </button>
      ))}
    </div>
  )
}
