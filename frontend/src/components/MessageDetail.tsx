// 消息详情：按格式化、文本、十六进制、Base64 几种方式查看一条消息的载荷，并可与上一条对比。
import { useEffect, useMemo, useState } from 'react'
import { b64ToBytes, bytesToB64, svc } from '../api'
import { decodeText, diffLines, fmtLatency, fmtTime, hexDump, prettyJson, tryJson, type DiffLine } from '../format'
import type { MessageInfo } from '../types'
import { Icon } from './Icon'
import { Button, IconButton, SegTabs } from './ui'

type View = 'pretty' | 'text' | 'hex' | 'b64' | 'diff'
type Encoding = 'utf-8' | 'gb18030'

interface Props {
  connId: string
  /** 选中的消息，为空时显示提示。 */
  info: MessageInfo | null
  /** 列表里排在它前面的那条消息的流水号，用来做对比，0 表示没有。 */
  prevSeq: number
  /** 用户要把这条消息的主题和内容填进发布表单。 */
  onReuse: (topic: string, text: string, format: string) => void
}

/** 取一条消息的原始字节。 */
async function loadBytes(connId: string, seq: number): Promise<Uint8Array> {
  if (!seq) return new Uint8Array(0)
  const d = await svc.MessagePayload(connId, seq)
  return b64ToBytes(d.payload ?? '')
}

/** MessageDetail 显示一条消息的详情。 */
export function MessageDetail({ connId, info, prevSeq, onReuse }: Props) {
  const [view, setView] = useState<View>('text')
  const [encoding, setEncoding] = useState<Encoding>('utf-8')
  const [bytes, setBytes] = useState<Uint8Array | null>(null)
  const [prevBytes, setPrevBytes] = useState<Uint8Array | null>(null)
  const [missing, setMissing] = useState(false)

  // 换了消息就重新取载荷
  useEffect(() => {
    let cancelled = false
    setMissing(false)
    setPrevBytes(null)
    if (!info) {
      setBytes(null)
      return
    }
    loadBytes(connId, info.seq)
      .then((b) => {
        if (!cancelled) setBytes(b)
      })
      .catch(() => {
        if (!cancelled) setMissing(true)
      })
    return () => {
      cancelled = true
    }
  }, [connId, info])

  // 对比视图才去取上一条
  useEffect(() => {
    if (view !== 'diff' || !info || !prevSeq) return
    let cancelled = false
    loadBytes(connId, prevSeq)
      .then((b) => {
        if (!cancelled) setPrevBytes(b)
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [connId, view, info, prevSeq])

  // 换了消息后按格式挑一个合适的视图
  useEffect(() => {
    if (!info) return
    setView(info.format === 'json' ? 'pretty' : info.format === 'binary' ? 'hex' : 'text')
  }, [info])

  const text = useMemo(() => (bytes ? decodeText(bytes, encoding) : ''), [bytes, encoding])
  const json = useMemo(() => tryJson(text), [text])
  const pretty = useMemo(() => prettyJson(text), [text])

  const diff: DiffLine[] = useMemo(() => {
    if (view !== 'diff' || !prevBytes || !bytes) return []
    const prevText = decodeText(prevBytes, encoding)
    return diffLines(prettyJson(prevText) ?? prevText, pretty ?? text)
  }, [view, prevBytes, bytes, encoding, text, pretty])

  if (!info || !bytes) {
    return <div className="detail-panel empty small">{missing ? '这条消息已经被淘汰出历史，取不到内容了。' : '点一条消息查看内容。'}</div>
  }

  return (
    <div className="detail-panel">
      <div className="panel-head">
        <span className="panel-title">详情</span>
        <span className="panel-meta">
          <span className="tag">{info.format}</span>
          <span className="tag">q{info.qos}</span>
          {info.retain && <span className="tag tag-retain">retain</span>}
          <span className="muted" title={new Date(info.recvAt).toLocaleString()}>
            {fmtTime(info.recvAt, true)} · {info.size} 字节
          </span>
          {info.latency >= 0 && <span className="tag tag-latency" title="从载荷里的发送时间到收到，经过的时间">延迟 {fmtLatency(info.latency)}</span>}
          {info.truncated && <span className="warn-text">载荷超过存储上限，只保留了前一段</span>}
        </span>
        <span className="spacer" />
        <select className="input input-sm" title="文本编码" value={encoding} onChange={(e) => setEncoding(e.target.value as Encoding)}>
          <option value="utf-8">UTF-8</option>
          <option value="gb18030">GB18030</option>
        </select>
      </div>
      <div className="detail-tabs">
        <SegTabs<View>
          value={view}
          onChange={setView}
          items={[
            { value: 'pretty', label: '格式化' },
            { value: 'text', label: '文本' },
            { value: 'hex', label: 'Hex' },
            { value: 'b64', label: 'Base64' },
            { value: 'diff', label: '对比', title: '和列表里的上一条消息对比' },
          ]}
        />
        <span className="spacer" />
        <Button icon="copy" title="复制主题" onClick={() => void svc.ClipboardSetText(info.topic)}>
          主题
        </Button>
        <Button icon="copy" title="复制内容" onClick={() => void svc.ClipboardSetText(text)}>
          内容
        </Button>
        <IconButton
          icon="send"
          title="用作发送内容：把这条消息的主题和内容填进下面的发布表单"
          onClick={() => onReuse(info.topic, text, info.format === 'json' ? 'json' : 'text')}
        />
      </div>
      <div className="detail-body mono">
        {view === 'pretty' && (json !== undefined ? <JsonTree value={json as JsonValue} path="$" depth={0} /> : <pre>{text || '(空)'}</pre>)}
        {view === 'text' && <pre>{text || '(空)'}</pre>}
        {view === 'hex' && <pre>{hexDump(bytes) || '(空)'}</pre>}
        {view === 'b64' && <pre className="wrap">{bytesToB64(bytes) || '(空)'}</pre>}
        {view === 'diff' &&
          (diff.length > 0 || bytes.length === 0 ? (
            <pre>
              {diff.map((l, i) => (
                <div key={i} className={`diff-line diff-${l.kind}`}>
                  {l.kind === 'add' ? '+ ' : l.kind === 'del' ? '- ' : '  '}
                  {l.text}
                </div>
              ))}
            </pre>
          ) : (
            <span className="muted">这是列表里的第一条，没有可以对比的消息。</span>
          ))}
      </div>
    </div>
  )
}

type JsonValue = null | boolean | number | string | JsonValue[] | { [k: string]: JsonValue }

/** 判断一个值是不是可以直接显示的基本值。 */
function isPrimitive(v: unknown): boolean {
  return v === null || typeof v !== 'object'
}

/** JsonTree 把解析后的 JSON 显示成可以折叠的树。path 是这一节的 JSON 路径，depth 是层级。 */
export function JsonTree({ value, path, depth }: { value: JsonValue; path: string; depth: number }) {
  const [open, setOpen] = useState(depth < 2)
  if (isPrimitive(value)) return <Primitive value={value} />
  const isArray = Array.isArray(value)
  const entries: [string, JsonValue][] = isArray ? (value as JsonValue[]).map((v, i) => [String(i), v]) : Object.entries(value as { [k: string]: JsonValue })
  if (entries.length === 0) return <span className="j-punct">{isArray ? '[]' : '{}'}</span>
  const childPath = (k: string) => (isArray ? `${path}[${k}]` : `${path}.${k}`)
  return (
    <div className="j-node">
      <div className="j-line j-fold" onClick={() => setOpen((o) => !o)}>
        <Icon name={open ? 'chevronDown' : 'chevronRight'} size={11} />
        <span className="j-summary">
          {isArray ? '[' : '{'}
          {open ? '' : ` ${entries.length} 项 ${isArray ? ']' : '}'}`}
        </span>
      </div>
      {open && (
        <>
          {entries.map(([k, v]) =>
            // 基本值一行显示；对象和数组另起一棵子树，键名单独占一行
            isPrimitive(v) ? (
              <div className="j-line j-child" key={k}>
                {!isArray && (
                  <>
                    <span className="j-key" title={childPath(k)} onClick={() => void svc.ClipboardSetText(childPath(k))}>
                      "{k}"
                    </span>
                    <span className="j-punct">: </span>
                  </>
                )}
                <Primitive value={v} />
              </div>
            ) : (
              <div className="j-child" key={k}>
                {!isArray && (
                  <div className="j-line">
                    <span className="j-key" title={childPath(k)} onClick={() => void svc.ClipboardSetText(childPath(k))}>
                      "{k}"
                    </span>
                    <span className="j-punct">: </span>
                  </div>
                )}
                <JsonTree value={v} path={childPath(k)} depth={depth + 1} />
              </div>
            ),
          )}
          <div className="j-line j-punct">{isArray ? ']' : '}'}</div>
        </>
      )}
    </div>
  )
}

/** Primitive 显示一个基本值。 */
function Primitive({ value }: { value: JsonValue }) {
  if (value === null) return <span className="j-null">null</span>
  if (typeof value === 'string') return <span className="j-string">"{value}"</span>
  if (typeof value === 'number') return <span className="j-number">{value}</span>
  return <span className="j-bool">{String(value)}</span>
}
