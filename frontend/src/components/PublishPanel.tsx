// 发布抽屉：填写主题和内容发出去，带一份可以复用的发送历史。
// 从上到下是标题栏、主题和参数、内容编辑框，最下面才是“历史”和“发送”：挨着编辑框，写完就能发；历史在更下面，展开时往下长。
// 支持变量替换（时间戳、自增数、随机数）和定时发送。
import { Suspense, lazy, type MouseEvent as ReactMouseEvent, useEffect, useMemo, useRef, useState } from 'react'
import { draftOf, errMsg, hexToBytes, setDraft, svc } from '../api'
import { fmtBytes, fmtDateTime, fmtTime, tryJson } from '../format'
import { useStore } from '../store'
import { treeOf } from '../tree'
import { LAYOUT_DEFAULTS, isMqttProtocol, type PublishRecord, type PublishRequest } from '../types'
import { Icon } from './Icon'
const CodeEditor = lazy(() => import('./CodeEditor').then((m) => ({ default: m.CodeEditor })))
import { Select, askConfirm, Button, CopyButton, IconButton, useDismiss } from './ui'

type Mode = 'text' | 'json' | 'hex'

interface Props {
  /** 连接编号。 */
  connId: string
  /** 协议：mqtt、ws、kafka 等。 */
  protocol: string
  /** 连接是不是连着。没连着时不能发送，定时发送也会停下。 */
  live: boolean
  /** 主题树里选中的主题，变化时自动填进主题栏。 */
  topicHint: string | null
  /** 用户从别处点了“用作发送内容”。seq 每次加一，同样的内容也可以再次触发。 */
  reuse: { seq: number; topic: string; text?: string; format?: string } | null
  /** 收起这个抽屉。 */
  onClose: () => void
  /** 用户打开或关上了发送历史。 */
  onHistoryToggle: (open: boolean) => void
  /** 发布抽屉现在的高度。内容框上面那条横杠拖动时要拿它当起点。 */
  height: number
  /** 用户拖动内容框上面那条横杠，参数是要把抽屉调成的高度。 */
  onResize: (height: number) => void
}

/** 草稿存在 api.ts 里（关页签时一起清掉），这里只取用。 */

/** 打开着发送历史时，历史至少留这么高，再往下拖内容框就是抽屉跟着长高 */
const HISTORY_MIN = 72

/** 变量替换的规则。只在打开了“变量”时才替换，免得内容里本来就有的花括号被改掉。 */
const VARS: { name: string; title: string; make: (counter: number) => string }[] = [
  { name: 'timestamp', title: '毫秒时间戳，例如 1795845334878', make: () => String(Date.now()) },
  { name: 'datetime', title: '日期时间，例如 2026-11-28 10:20:30', make: () => fmtDateTime(Date.now()) },
  { name: 'counter', title: '每次发送加一，从 1 开始', make: (n) => String(n) },
  { name: 'uuid', title: '随机的一个 UUID', make: () => uuid() },
  { name: 'rand', title: '0 到 1 之间的随机小数', make: () => Math.random().toFixed(6) },
]

/** 生成一个 UUID。 */
function uuid(): string {
  return '10000000-1000-4000-8000-100000000000'.replace(/[018]/g, (c) => (Number(c) ^ (crypto.getRandomValues(new Uint8Array(1))[0] & (15 >> (Number(c) / 4)))).toString(16))
}

/** 把内容里的 {{变量名}} 换成当时的值。 */
function expandVars(text: string, counter: number): string {
  return text.replace(/\{\{\s*(\w+)\s*\}\}/g, (whole, name: string) => {
    const v = VARS.find((x) => x.name === name)
    return v ? v.make(counter) : whole
  })
}

/** PublishPanel 是底部的发布抽屉。 */
export function PublishPanel({ connId, protocol, live, topicHint, reuse, onClose, onHistoryToggle, height, onResize }: Props) {
  const saved = draftOf(connId)
  const [topic, setTopic] = useState(saved?.topic ?? '')
  const [payload, setPayload] = useState(saved?.payload ?? '')
  // 串口发出去的多半是文本或者十六进制的指令，默认用文本；别的协议默认 JSON
  const [mode, setMode] = useState<Mode>(saved?.mode ?? (protocol === 'serial' ? 'text' : 'json'))
  const [qos, setQos] = useState(saved?.qos ?? 0)
  const [retain, setRetain] = useState(saved?.retain ?? false)
  const [binary, setBinary] = useState(saved?.binary ?? false)
  // 消息的键，Kafka 用它决定消息落到哪个分区；别的协议没有这个概念
  const [key, setKey] = useState(saved?.key ?? '')
  const [sending, setSending] = useState(false)
  const [history, setHistory] = useState<PublishRecord[]>([])
  const [historyOpen, setHistoryOpen] = useState(false)
  const [starredOnly, setStarredOnly] = useState(false)
  const [varsOn, setVarsOn] = useState(false)
  const [timerOn, setTimerOn] = useState(false)
  const [interval, setIntervalSec] = useState(1)
  const [topicOptions, setTopicOptions] = useState<string[]>([])
  // 主题的候选列表：自绘的下拉（原来是系统的 datalist，颜色和界面不搭，2026-12-12 用户）
  const [suggestOpen, setSuggestOpen] = useState(false)
  const [sugIdx, setSugIdx] = useState(-1)
  const topicWrapRef = useRef<HTMLSpanElement>(null)
  useDismiss(topicWrapRef, suggestOpen, () => setSuggestOpen(false))
  // 用户自己改过主题之后就不再跟着主题树自动填
  const topicEdited = useRef(false)
  const lastReuse = useRef(0)
  // 自增变量用到几了
  const counter = useRef(0)
  // 内容框和发送历史：拖内容框上面的横杠时要量它们现在多高
  const editorRef = useRef<HTMLDivElement>(null)
  const historyRef = useRef<HTMLDivElement>(null)
  // 拖过横杠之后内容框的高度。没拖过时不设，内容框按默认的高度来
  const [editorH, setEditorH] = useState<number | undefined>(saved?.editorH)
  const toast = useStore((s) => s.toast)

  // 编辑框里的内容记一份，抽屉收起来再打开还在
  useEffect(() => {
    setDraft(connId, { topic, payload, mode, qos, retain, binary, key, editorH })
  }, [connId, topic, payload, mode, qos, retain, binary, key, editorH])

  const loadHistory = async () => {
    try {
      const list = await svc.ListHistory(connId, 300)
      setHistory(list ?? [])
    } catch {
      // 连接关闭后取不到历史，保持原样
    }
  }

  // 打开时取一次；“清理”弹框清掉发送历史之后（cleaned 变了）再取一次
  const cleaned = useStore((s) => s.cleaned[connId] ?? 0)
  useEffect(() => {
    void loadHistory()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connId, cleaned])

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

  // 通用 WebSocket 和串口没有主题，内容原样发出去；其余的协议必须有
  const noTopic = protocol === 'ws' || protocol === 'serial'

  /** 发送一次。quiet 为 true 是定时发送来的：内容不是合法的 JSON 时不弹确认框，直接按原样发。 */
  const send = async (quiet = false): Promise<boolean> => {
    if (!noTopic && topic.trim() === '') return false
    const body = varsOn ? expandVars(payload, ++counter.current) : payload
    if (mode === 'json' && tryJson(body) === undefined && !quiet) {
      const ok = await askConfirm({ title: '内容不是合法的 JSON', body: '仍然按现在这样发送吗？想先改好就点取消。', ok: '仍然发送' })
      if (!ok) return false
    }
    setSending(true)
    try {
      const rec = await svc.Publish(connId, {
        topic: topic.trim(),
        payload: body,
        encoding: mode === 'hex' ? 'hex' : 'utf8',
        format: mode,
        qos,
        retain,
        binary,
        key,
      } as PublishRequest)
      if (rec.error) {
        toast(`发送失败：${rec.error}`, 'error')
        return false
      }
      await loadHistory()
      return true
    } catch (e) {
      toast(`发送失败：${errMsg(e)}`, 'error')
      return false
    } finally {
      setSending(false)
    }
  }

  // 定时发送：每隔几秒发一次。发失败了、连接断了或者关掉抽屉里的开关，就停下
  useEffect(() => {
    if (!timerOn) return
    if (!live) {
      setTimerOn(false)
      return
    }
    const seconds = Math.max(0.2, interval || 1)
    let stopped = false
    const timer = window.setInterval(() => {
      if (stopped) return
      void send(true).then((ok) => {
        if (!ok && !stopped) {
          setTimerOn(false)
          stopped = true
          toast('定时发送已经停下', 'error')
        }
      })
    }, seconds * 1000)
    return () => {
      stopped = true
      window.clearInterval(timer)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [timerOn, interval, live, connId, topic, payload, mode, qos, retain, binary, varsOn, key])

  /** 从历史里取出一条记录填进表单。 */
  const fill = (rec: PublishRecord) => {
    topicEdited.current = true
    setTopic(rec.topic)
    setPayload(rec.payload)
    setMode(rec.format === 'hex' ? 'hex' : rec.format === 'json' ? 'json' : 'text')
    setQos(rec.qos)
    setRetain(rec.retain)
    setBinary(rec.binary)
    setKey(rec.key ?? '')
  }

  /** 原样重发一条历史记录。 */
  const resend = async (rec: PublishRecord) => {
    try {
      const out = await svc.Publish(connId, {
        topic: rec.topic, payload: rec.payload, encoding: rec.encoding, format: rec.format,
        qos: rec.qos, retain: rec.retain, binary: rec.binary, key: rec.key ?? '',
      } as PublishRequest)
      if (out.error) toast(`发送失败：${out.error}`, 'error')
      await loadHistory()
    } catch (e) {
      toast(`发送失败：${errMsg(e)}`, 'error')
    }
  }

  const shown = starredOnly ? history.filter((r) => r.starred) : history

  /** 把发送内容整理一下：JSON 美化缩进或者压成一行，十六进制整理成两个字一组。内容不合法时提示，不动原内容。 */
  const formatPayload = (how: 'pretty' | 'minify' = 'pretty') => {
    if (mode === 'hex') {
      const bytes = hexToBytes(payload)
      if (!bytes) toast('内容不是合法的十六进制，没法格式化', 'error')
      else setPayload(Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join(' '))
      return
    }
    const value = tryJson(payload)
    if (value === undefined) {
      toast('内容不是合法的 JSON，没法格式化', 'error')
      return
    }
    setPayload(how === 'minify' ? JSON.stringify(value) : JSON.stringify(value, null, 2))
  }

  // 内容看着像 JSON（JSON 模式，或者文本模式里以 { 或者 [ 开头）时才给出格式化的按钮
  const jsonLike = mode === 'json' || (mode === 'text' && /^\s*[\[{]/.test(payload))

  // 发送内容的大小：按真正发出去的字节算
  const byteSize = useMemo(() => new TextEncoder().encode(mode === 'hex' ? (hexToBytes(payload) ? payload : '') : varsOn ? expandVars(payload, counter.current) : payload).length, [payload, mode, varsOn, counter])
  const lineCount = payload === '' ? 0 : payload.split('\n').length

  // JSON 模式下顺手校验一下内容，不用等到发送时才发现写错了
  const jsonState = useMemo(() => {
    if (mode !== 'json' || payload.trim() === '') return ''
    if (varsOn && /\{\{\s*\w+\s*\}\}/.test(payload)) return '' // 带变量的内容替换之前没法判断
    return tryJson(payload) === undefined ? 'bad' : 'ok'
  }, [mode, payload, varsOn])

  const toggleHistory = (open: boolean) => {
    setHistoryOpen(open)
    onHistoryToggle(open)
  }

  /** 主题输入框得到焦点时，把树上和发送历史里出现过的主题列出来供选择。 */
  const listTopics = () => {
    const set = new Set<string>()
    for (const n of treeOf(connId).nodes.values()) if (n.own > 0) set.add(n.full)
    for (const r of history) set.add(r.topic)
    setTopicOptions([...set].sort())
  }

  // 候选的主题：按输入的内容筛（不分大小写），最多列 40 个
  const suggestList = useMemo(() => {
    const q = topic.trim().toLowerCase()
    return topicOptions.filter((t) => q === '' || t.toLowerCase().includes(q)).slice(0, 40)
  }, [topicOptions, topic])

  const pickSuggest = (t: string) => {
    topicEdited.current = true
    setTopic(t)
    setSuggestOpen(false)
    setSugIdx(-1)
  }

  /** 在内容框上面那条横杠上按下并拖动，调整内容框的高度：往上拖变高，往下拖变矮，松手时停。
   *  没打开发送历史时内容框占满抽屉，改的是抽屉的高度；打开历史后两者分抽屉的高度，
   *  先只改内容框的，历史让出地方，历史只剩一小条时再往上拖，抽屉跟着长高，内容框还是跟着鼠标变高。 */
  const dragGrip = (e: ReactMouseEvent) => {
    e.preventDefault()
    const startY = e.clientY
    const startH = editorRef.current?.clientHeight ?? 0
    const base = height
    // 抽屉里除内容框和历史之外的部分（标题栏、主题那一行、操作栏）加起来多高
    const rest = historyRef.current ? base - startH - historyRef.current.clientHeight : 0
    const move = (ev: MouseEvent) => {
      const want = Math.max(44, startH + (startY - ev.clientY))
      // 历史还开着、内容框长到这个高度时历史正好剩一小条：再往上就要抽屉跟着长
      const maxH = base - rest - HISTORY_MIN
      if (historyRef.current && want <= maxH) {
        setEditorH(want)
        return
      }
      onResize(base + (want - (historyRef.current ? maxH : startH)))
      if (historyRef.current) setEditorH(want)
    }
    const up = () => {
      window.removeEventListener('mousemove', move)
      window.removeEventListener('mouseup', up)
      document.body.classList.remove('is-resizing', 'is-resizing-y')
    }
    document.body.classList.add('is-resizing', 'is-resizing-y')
    window.addEventListener('mousemove', move)
    window.addEventListener('mouseup', up)
  }

  /** 双击横杠：内容框回到默认的高度。 */
  const resetGrip = () => {
    setEditorH(undefined)
    if (!historyRef.current) onResize(LAYOUT_DEFAULTS.publish)
  }

  return (
    <div className="publish-panel">
      {/* 最上面一行（2026-12-11 用户：发送界面也优化下）：标题、主题、格式和服务质量、变量、定时发送、收起都在这一行。
          原来标题一行、设置一行，抽屉矮的时候内容框没剩多少。放不下时按组折行 */}
      <div className="drawer-head publish-head">
        <span className="panel-title">发布</span>
        {!noTopic && (
          <>
            <span className="topic-wrap" ref={topicWrapRef}>
              <input
                className="input mono publish-topic"
                role="combobox"
                aria-expanded={suggestOpen && suggestList.length > 0}
                aria-controls={'pub-suggest-' + connId}
                aria-activedescendant={sugIdx >= 0 ? `pub-suggest-${connId}-${sugIdx}` : undefined}
                placeholder={protocol === 'modbus' ? '写入哪里，例如 modbus/1/holding/100' : '主题'}
                spellCheck={false}
                value={topic}
                onFocus={() => {
                  listTopics()
                  setSuggestOpen(true)
                  setSugIdx(-1)
                }}
                onChange={(e) => {
                  topicEdited.current = true
                  setTopic(e.target.value)
                  setSugIdx(-1)
                }}
                onKeyDown={(e) => {
                  if (!suggestOpen) return
                  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                    e.preventDefault()
                    if (suggestList.length === 0) return
                    const step = e.key === 'ArrowDown' ? 1 : -1
                    setSugIdx((i) => (i + step + suggestList.length + 2) % (suggestList.length + 1) - 1)
                  } else if (e.key === 'Enter' && sugIdx >= 0 && sugIdx < suggestList.length) {
                    e.preventDefault()
                    pickSuggest(suggestList[sugIdx])
                  } else if (e.key === 'Escape') {
                    setSuggestOpen(false)
                  }
                }}
              />
              {/* 候选的主题：树上出现过的、发送历史里发过的。颜色跟着界面走（2026-12-12 用户：系统的下拉框和主题颜色不匹配） */}
              {suggestOpen && suggestList.length > 0 && (
                <div className="topic-suggest" id={'pub-suggest-' + connId} role="listbox">
                  {suggestList.map((t, i) => (
                    <button
                      key={t}
                      type="button"
                      role="option"
                      aria-selected={i === sugIdx}
                      id={`pub-suggest-${connId}-${i}`}
                      className={'topic-suggest-item mono' + (i === sugIdx ? ' is-on' : '')}
                      title={t}
                      // 不让按下时先把输入框的焦点抢走
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => pickSuggest(t)}
                    >
                      {t}
                    </button>
                  ))}
                </div>
              )}
            </span>
            {/* 主题后面跟一个复制的小图标，填了主题才出来 */}
            <CopyButton text={topic.trim()} />
            {/* 消息的键只有 Kafka 有这个概念：同一个键的消息落进同一个分区，保证顺序 */}
            {(protocol === 'kafka' || protocol === 'rocketmq') && (
              <input
                className="input mono input-key"
                placeholder="键（可空）"
                spellCheck={false}
                value={key}
                title="消息的键：同一个键的消息落进同一个分区，保证顺序；留空由 Broker 轮流分配"
                onChange={(e) => setKey(e.target.value)}
              />
            )}
          </>
        )}
        <span className="publish-opts">
          <div className="seg">
            {(['text', 'json', 'hex'] as Mode[]).map((m) => (
              <button key={m} type="button" className={'seg-item' + (mode === m ? ' is-active' : '')} onClick={() => setMode(m)}>
                {m === 'text' ? '文本' : m === 'json' ? 'JSON' : 'HEX'}
              </button>
            ))}
          </div>
          {/* 服务质量和保留标志：走 MQTT 的协议都有，阿里云 MQTT 也算（2026-12-17 用户：aliyun mqtt 的状态展示不全） */}
          {isMqttProtocol(protocol) && (
            <>
              <Select className="input" title="服务质量：0 至多一次，1 至少一次，2 恰好一次" value={qos} onChange={(v) => setQos(Number(v))}>
                <option value={0}>QoS 0</option>
                <option value={1}>QoS 1</option>
                <option value={2}>QoS 2</option>
              </Select>
              <label className="check">
                <input type="checkbox" checked={retain} onChange={(e) => setRetain(e.target.checked)} />
                retain
              </label>
            </>
          )}
          {protocol === 'ws' && (
            <Select className="input" title="帧类型。通用 WebSocket 不支持服务质量和保留标志" value={binary ? '1' : '0'} onChange={(v) => setBinary(v === '1')}>
              <option value="0">文本帧</option>
              <option value="1">二进制帧</option>
            </Select>
          )}
        </span>
        {/* 右边的一组靠右；中间不再放占位（2026-12-11 用户：主题宽度不够）：剩下的宽度全给主题框 */}
        <span className="publish-actions">
          <button
            type="button"
            className={'chip-btn' + (varsOn ? ' is-on' : '')}
            title={'变量替换：把内容里的 ' + VARS.map((v) => `{{${v.name}}}`).join('、') + ' 换成当时的值（' + VARS.map((v) => v.title).join('；') + '）'}
            onClick={() => setVarsOn((v) => !v)}
          >
            <Icon name="format" size={13} />
            变量
          </button>
          {/* 定时发送和它的间隔是一组（2026-12-12 用户：点了定时发送之后发送面板要优化）：
              开着时“每 N 秒”紧贴在开关后面，一眼看得出这两个是一回事 */}
          <span className="timer-group">
            <button
              type="button"
              className={'chip-btn' + (timerOn ? ' is-on' : '')}
              title="定时发送：按设定的间隔反复发送，发失败了或者连接断了就停"
              disabled={!live}
              onClick={() => setTimerOn((v) => !v)}
            >
              <Icon name="timer" size={13} />
              定时发送
            </button>
            {timerOn && (
              <span className="timer-setup" title="每隔多少秒发一次">
                每
                <input
                  className="input input-sm input-num"
                  type="number"
                  min={0.2}
                  step={0.2}
                  value={interval}
                  onChange={(e) => setIntervalSec(Number(e.target.value) || 1)}
                />
                秒
              </span>
            )}
          </span>
        </span>
        {/* 收起：固定在标题行的右上角，不占排版的位（和消息面板一样，2026-12-12 用户） */}
        <IconButton className="is-close pub-close" icon="close" title="收起发布抽屉" onClick={onClose} />
      </div>
      <div className="publish-form">
        <div className="publish-editor" ref={editorRef} style={historyOpen && editorH !== undefined ? { height: editorH } : undefined}>
          {/* 上沿正中的横杠：拖它调整内容框的高度，双击回到默认高度 */}
          <div className="publish-grip" title="拖动调整内容框的高度；双击恢复默认" onMouseDown={dragGrip} onDoubleClick={resetGrip} />
          {/* 内容框：左边一行号，内容是 JSON 时按键、值、数字、括号着色 */}
          <Suspense fallback={null}><CodeEditor
            className="publish-payload"
            json={jsonLike}
            placeholder={
              mode === 'hex'
                ? '十六进制内容，例如 01 02 ff'
                : protocol === 'modbus'
                  ? '{"value": 1234} 写一个，或者 {"values": [1, 2, 3]} 写多个'
                  : mode === 'json'
                    ? '{"key": "value"}'
                    : '消息内容'
            }
            title="Ctrl+Enter 发送；Alt+Shift+F 格式化"
            value={payload}
            onChange={setPayload}
            onKeyDown={(e) => {
              if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') void send()
              // 和常见的编辑器一样，Alt+Shift+F 格式化
              if (e.altKey && e.shiftKey && e.key.toLowerCase() === 'f') {
                e.preventDefault()
                formatPayload()
              }
            }}
          /></Suspense>
        </div>
        {/* 操作都在编辑框的正下方：历史和格式化在左，发送在右 */}
        <div className="publish-foot">
          <button type="button" className={'chip-btn' + (historyOpen ? ' is-on' : '')} title={history.length > 0 ? `发送历史，共 ${history.length} 条` : '发送历史'} onClick={() => toggleHistory(!historyOpen)}>
            <Icon name="history" size={13} />
            历史{history.length > 0 ? ` ${history.length}` : ''}
            <Icon name={historyOpen ? 'chevronUp' : 'chevronDown'} size={12} />
          </button>
          {mode === 'hex' ? (
            <button type="button" className="chip-btn" disabled={payload.trim() === ''} title="把十六进制整理成两个字一组（Alt+Shift+F）" onClick={() => formatPayload()}>
              <Icon name="hash" size={13} />
              整理
            </button>
          ) : jsonLike ? (
            <>
              <button type="button" className="chip-btn" disabled={payload.trim() === ''} title="格式化：美化 JSON 的缩进，一层一层排清楚（Alt+Shift+F）" onClick={() => formatPayload('pretty')}>
                <Icon name="format" size={13} />
                格式化
              </button>
              <button type="button" className="chip-btn" disabled={payload.trim() === ''} title="压缩：去掉 JSON 里所有的换行和空格，压成一行" onClick={() => formatPayload('minify')}>
                <Icon name="compress" size={13} />
                压缩
              </button>
            </>
          ) : null}
          {jsonState !== '' && (
            <span className={'json-state ' + jsonState} title={jsonState === 'ok' ? '内容是合法的 JSON' : '内容不是合法的 JSON，发送前会再确认一次'}>
              {jsonState === 'ok' ? 'JSON 合法' : '不是合法的 JSON'}
            </span>
          )}
          <span className="spacer" />
            <span className="muted small publish-size nowrap" title={mode === 'hex' ? '按十六进制还原之后的字节数' : '发出去的字节数'}>
              {lineCount > 0 && `${lineCount} 行 · `}
              {fmtBytes(byteSize)}
            </span>
          <Button kind="primary" icon="send" disabled={sending || (!noTopic && topic.trim() === '') || !live} title="发送（Ctrl+Enter）" onClick={() => void send()}>
            发送
          </Button>
        </div>
      </div>

      {historyOpen && (
        <div className="history" ref={historyRef}>
          <div className="history-bar">
            <button type="button" className={'chip-btn' + (starredOnly ? ' is-on' : '')} title="只看收藏的模板" onClick={() => setStarredOnly((s) => !s)}>
              <Icon name="star" size={13} />
              只看收藏
            </button>
            {/* 发送历史自己的清空按钮保留（2026-12-13 用户：发送历史支持清空按钮）；会话工具栏的“清理”里也有同一项 */}
            <button
              type="button"
              className="chip-btn"
              disabled={history.length === 0}
              title="清空这个连接的发送历史，收藏的模板也一起删"
              onClick={() => {
                void askConfirm({ title: '清空发送历史', body: '清空这个连接的发送历史？收藏的模板也会一起删掉，删掉之后收不回来。', ok: '清空', danger: true }).then((ok) => {
                  if (!ok) return
                  svc.ClearHistoryItems(connId)
                    .then(() => loadHistory())
                    .catch(() => undefined)
                })
              }}
            >
              <Icon name="broom" size={13} />
              清空
            </button>
            <span className="muted small">点“载入”把一条记录填回上面；收藏的记录不会被淘汰，可以当模板用</span>
          </div>
          <div className="history-list">
            {shown.length === 0 && <div className="empty small">{starredOnly ? '还没有收藏的模板' : '还没有发送记录'}</div>}
            {shown.map((rec) => (
              <div key={rec.seq} className={'history-item' + (rec.error ? ' has-error' : '')}>
                <IconButton icon="star" title={rec.starred ? '取消收藏' : '收藏为模板，收藏的记录不会被淘汰'} active={rec.starred} onClick={() => void svc.ToggleHistoryStar(connId, rec.seq).then(loadHistory)} />
                <span className="history-time">{fmtTime(rec.time)}</span>
                <span className="history-topic mono ellipsis" title={rec.topic}>
                  {rec.topic}
                </span>
                <CopyButton text={rec.topic} />
                <span className={'history-preview mono ellipsis' + (rec.error ? ' err-text' : '')} title={rec.error || rec.payload}>
                  {rec.error || rec.payload}
                </span>
                <span className="muted small nowrap">{fmtDateTime(rec.time)}</span>
                <button type="button" className="chip-btn" title="把这条记录填回上面的表单" onClick={() => fill(rec)}>
                  载入
                </button>
                <button type="button" className="chip-btn" title="原样重发" disabled={!live} onClick={() => void resend(rec)}>
                  <Icon name="send" size={13} />
                  重发
                </button>
                <IconButton icon="trash" title="删除这条记录" onClick={() => void svc.DeleteHistoryItem(connId, rec.seq).then(loadHistory)} />
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  )
}
