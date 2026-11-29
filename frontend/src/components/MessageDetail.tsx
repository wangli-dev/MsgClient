// 详情抽屉：显示一个主题名下最新的一条消息，来了新的就跟着换；用户在消息列表里点了某一条时，就停在那一道上。
// 内容可以按格式化、文本、十六进制、Base64 查看，也能和同主题的上一条对比。格式化只展开前几层，更深的层收成一行。
import { createContext, useContext, useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent, type ReactNode } from 'react'
import { b64ToBytes, bytesToB64, svc } from '../api'
import { decodeText, diffLines, fmtAgo, fmtLatency, fmtTime, hexDump, prettyJson, tryJson, type DiffLine } from '../format'
import { useStore } from '../store'
import { useTree } from '../tree'
import type { MessageDetail, MessageInfo, NodeInfo } from '../types'
import { TopicPath } from './bits'
import { Icon } from './Icon'
import { LatencyControl } from './LatencyControl'
import { Button, ContextMenu, IconButton, SegTabs, useDismiss, type MenuItem } from './ui'

type View = 'pretty' | 'text' | 'hex' | 'b64' | 'diff'
type Encoding = 'utf-8' | 'gb18030'

/** 默认展开的层数能调的范围。 */
const DEPTH_MIN = 0
const DEPTH_MAX = 12
/** 一个对象或数组最多列出这么多项，再多的先收成一行，免得一个几千项的数组把界面拖住。 */
const MAX_ITEMS = 300

interface Props {
  connId: string
  /** 跟着的主题，为空表示没有选。 */
  node: NodeInfo | null
  /** 这个主题名下最新的一条，由外面定时取回来；名下还没有消息时为空。 */
  latest: MessageDetail | null
  /** 用户在消息列表里点了某一条时是它的流水号，详情停在那一道上；0 表示跟着最新的走。 */
  pinnedSeq: number
  onUnpin: () => void
  /** 用户在详情里自己选了要显示哪个主题，full 是完整的主题。 */
  onPickTopic: (full: string) => void
  /** 用户要把这条消息的主题和内容填进发布抽屉。 */
  onReuse: (topic: string, text: string, format: string) => void
  /** 用户要统计某个字段，path 是字段在载荷里的路径。 */
  onStatField: (path: string) => void
}

/** MessageDetail 显示一条消息的详情。 */
export function MessageDetail({ connId, node, latest, pinnedSeq, onUnpin, onPickTopic, onReuse, onStatField }: Props) {
  const [view, setView] = useState<View>('text')
  const [encoding, setEncoding] = useState<Encoding>('utf-8')
  const [pinned, setPinned] = useState<{ info: MessageInfo; bytes: Uint8Array } | null>(null)
  const [pinnedMissing, setPinnedMissing] = useState(false)
  const [prevBytes, setPrevBytes] = useState<Uint8Array | null>(null)
  const [menu, setMenu] = useState<{ x: number; y: number; path: string; value: string } | null>(null)
  const depth = useStore((s) => s.settings?.detailDepth ?? 3)
  const toast = useStore((s) => s.toast)
  // 上一次是按哪条消息挑的查看方式
  const lastPick = useRef('')

  // 点了某一条消息就取它的内容
  useEffect(() => {
    let cancelled = false
    setPinnedMissing(false)
    if (!pinnedSeq) {
      setPinned(null)
      return
    }
    svc.MessagePayload(connId, pinnedSeq)
      .then((d) => {
        if (!cancelled) setPinned({ info: d.info, bytes: b64ToBytes(d.payload ?? '') })
      })
      .catch(() => {
        if (!cancelled) setPinnedMissing(true)
      })
    return () => {
      cancelled = true
    }
  }, [connId, pinnedSeq])

  const latestBytes = useMemo(() => (latest ? b64ToBytes(latest.payload ?? '') : null), [latest])
  // 停在某一条上就显示它，否则跟着最新的走
  const info: MessageInfo | null = pinnedSeq ? (pinned?.info ?? null) : (latest?.info ?? null)
  const bytes = pinnedSeq ? (pinned?.bytes ?? null) : latestBytes
  const topic = info?.topic ?? ''

  // 换了主题，或者换了一条停在上面的消息，就按内容挑一个合适的查看方式。
  // 跟着最新走的时候来新消息不换，不然用户刚挑好的方式一下子就被改回去了。
  const pickKey = pinnedSeq ? `p:${pinnedSeq}` : `t:${topic}`
  useEffect(() => {
    if (!info || pickKey === lastPick.current) return
    lastPick.current = pickKey
    setView(info.format === 'json' ? 'pretty' : info.format === 'binary' ? 'hex' : 'text')
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pickKey, info])

  // 对比视图才去取同主题的上一条
  useEffect(() => {
    let cancelled = false
    setPrevBytes(null)
    if (view !== 'diff' || !info || pinnedSeq) return
    svc.PrevSeq(connId, info.seq)
      .then((seq) => (seq ? svc.MessagePayload(connId, seq) : null))
      .then((d) => {
        if (!cancelled && d) setPrevBytes(b64ToBytes(d.payload ?? ''))
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [connId, view, info, pinnedSeq])

  const text = useMemo(() => (bytes ? decodeText(bytes, encoding) : ''), [bytes, encoding])
  const json = useMemo(() => tryJson(text), [text])
  const pretty = useMemo(() => prettyJson(text), [text])

  const diff: DiffLine[] = useMemo(() => {
    if (view !== 'diff' || !prevBytes || !bytes) return []
    const prevText = decodeText(prevBytes, encoding)
    return diffLines(prettyJson(prevText) ?? prevText, pretty ?? text)
  }, [view, prevBytes, bytes, encoding, text, pretty])

  /** 改默认展开的层数，立刻生效并且记下来。delta 是加几层。 */
  const changeDepth = async (delta: number) => {
    const st = useStore.getState().settings
    if (!st) return
    const next = { ...st, detailDepth: Math.min(DEPTH_MAX, Math.max(DEPTH_MIN, st.detailDepth + delta)) }
    useStore.setState({ settings: next })
    try {
      await svc.SaveSettings(next)
    } catch (e) {
      toast(`保存设置失败：${e instanceof Error ? e.message : String(e)}`)
    }
  }

  const keyMenu = (path: string, value: string): MenuItem[] => [
    { label: '复制路径', icon: 'copy', onClick: () => void svc.ClipboardSetText(path) },
    { label: '复制值', icon: 'clipboard', onClick: () => void svc.ClipboardSetText(value) },
    {
      label: '统计这个字段',
      icon: 'chart',
      title: '到统计抽屉里看这个字段的出现次数、取值和变化',
      onClick: () => onStatField(statPath(path)),
    },
  ]

  // 格式化视图里的各个值右键时，把菜单交给这里来弹
  const openMenu = (e: ReactMouseEvent, path: string, value: JsonValue) => {
    e.preventDefault()
    e.stopPropagation()
    setMenu({ x: e.clientX, y: e.clientY, path, value: JSON.stringify(value) })
  }

  let body: ReactNode
  if (!info || !bytes) {
    body = (
      <div className="empty small">
        {pinnedSeq && pinnedMissing ? '这条消息已经被淘汰出历史，取不到内容了。' : node ? '这个主题名下还没有消息。' : '在主题树里选一个主题，这里显示它最新的消息。'}
      </div>
    )
  } else if (view === 'pretty') {
    body = json !== undefined ? <JsonTree value={json as JsonValue} path="$" depth={0} openDepth={depth} /> : <pre>{text || '(空)'}</pre>
  } else if (view === 'text') {
    body = <pre>{text || '(空)'}</pre>
  } else if (view === 'hex') {
    body = <pre>{hexDump(bytes) || '(空)'}</pre>
  } else if (view === 'b64') {
    body = <pre className="wrap">{bytesToB64(bytes) || '(空)'}</pre>
  } else if (diff.length > 0 || bytes.length === 0) {
    body = (
      <pre>
        {diff.map((l, i) => (
          <div key={i} className={`diff-line diff-${l.kind}`}>
            {l.kind === 'add' ? '+ ' : l.kind === 'del' ? '- ' : '  '}
            {l.text}
          </div>
        ))}
      </pre>
    )
  } else {
    body = <span className="muted">这是这个主题在历史里最早的一条，没有可以对比的消息。</span>
  }

  return (
    <div className="detail-panel">
      <div className="detail-topic">
        <TopicPicker connId={connId} current={topic} onPick={onPickTopic} />
        {pinnedSeq ? (
          <button type="button" className="follow-pill is-pinned" title="现在停在点中的这一条上。点一下回到跟着最新消息走" onClick={onUnpin}>
            <Icon name="bookmark" size={12} />
            停在这一条
            <span className="follow-back">回到最新</span>
          </button>
        ) : (
          <span className="follow-pill" title="来了新消息就换成最新的那一条。在消息列表里点一条，可以停在它上面">
            <i className="follow-dot" />
            跟随最新
          </span>
        )}
      </div>
      <div className="detail-tools">
        <SegTabs<View>
          value={view}
          onChange={setView}
          items={[
            { value: 'pretty', label: '格式化' },
            { value: 'text', label: '文本' },
            { value: 'hex', label: 'Hex' },
            { value: 'b64', label: 'Base64' },
            { value: 'diff', label: '对比', title: '和同主题的上一条消息对比' },
          ]}
        />
        {/* 展开几层的设置挨着它管的内容 */}
        {view === 'pretty' && json !== undefined && (
          <span className="depth-step" title="前几层按层展开、格式化，更深的层收成一行能换行的文字">
            <IconButton icon="close" title="少展开一层" disabled={depth <= DEPTH_MIN} onClick={() => void changeDepth(-1)} />
            <span className="depth-num">展开 {depth} 层</span>
            <IconButton icon="plus" title="多展开一层" disabled={depth >= DEPTH_MAX} onClick={() => void changeDepth(1)} />
          </span>
        )}
        <span className="spacer" />
        {info && (
          <span className="panel-meta">
            <span className="tag">{info.format}</span>
            {info.qos > 0 && <span className="tag">q{info.qos}</span>}
            {info.retain && <span className="tag tag-retain">retain</span>}
            {info.out && <span className="tag tag-out">发出</span>}
            <span className="muted nowrap" title={new Date(info.recvAt).toLocaleString()}>
              {fmtTime(info.recvAt, true)} · {info.size} 字节
            </span>
            {info.latency >= 0 && <span className="tag tag-latency" title="从发送方发出，到这个客户端收到，经过的时间">延迟 {fmtLatency(info.latency)}</span>}
            {info.truncated && <span className="warn-text">载荷超过存储上限，只保留了前一段</span>}
          </span>
        )}
        <select className="input input-sm" title="文本编码" value={encoding} onChange={(e) => setEncoding(e.target.value as Encoding)}>
          <option value="utf-8">UTF-8</option>
          <option value="gb18030">GB18030</option>
        </select>
        <LatencyControl connId={connId} />
        <Button icon="copy" title="复制完整主题" disabled={!info} onClick={() => info && void svc.ClipboardSetText(info.topic)}>
          主题
        </Button>
        <Button icon="copy" title="复制内容" disabled={!info} onClick={() => void svc.ClipboardSetText(text)}>
          内容
        </Button>
        <IconButton
          icon="send"
          title="用作发送内容：把这条消息的主题和内容填进发布抽屉"
          disabled={!info}
          onClick={() => info && onReuse(info.topic, text, info.format === 'json' ? 'json' : 'text')}
        />
      </div>
      <div className="detail-body">
        <MenuCtx.Provider value={openMenu}>{body}</MenuCtx.Provider>
      </div>

      {menu && <ContextMenu x={menu.x} y={menu.y} items={keyMenu(menu.path, menu.value)} onClose={() => setMenu(null)} />}
    </div>
  )
}

/** 把格式化视图里的路径换成字段统计用的写法：去掉开头的 $.，数组下标写成 []。 */
function statPath(jsonPath: string): string {
  if (jsonPath === '$') return '$'
  return jsonPath.replace(/^\$\.?/, '').replace(/\[\d+\]/g, '[]')
}

type JsonValue = null | boolean | number | string | JsonValue[] | { [k: string]: JsonValue }

/** 格式化视图里右键一个值时的回调：参数是鼠标事件、这个值的路径和值本身。 */
type MenuFn = (e: ReactMouseEvent, path: string, value: JsonValue) => void

/** MenuCtx 把右键菜单从树的深处交给最外面一层去弹，免得一层层往下传回调。 */
const MenuCtx = createContext<MenuFn>(() => undefined)

/** 判断一个值是不是可以直接显示的基本值。 */
function isPrimitive(v: unknown): boolean {
  return v === null || typeof v !== 'object'
}

interface TreeProps {
  value: JsonValue
  /** 这一节的 JSON 路径。 */
  path: string
  /** 离最上面一层的深度，最上面是 0。 */
  depth: number
  /** 展开到第几层：深度不到它的按层展开、格式化，到了的收成一行。 */
  openDepth: number
}

/**
 * JsonTree 把解析后的 JSON 显示成树。只有前 openDepth 层是展开的；更深的层不格式化，把整个值写成一行能换行的文字，
 * 点一下这一行才多展开一层。这样深层嵌套的大消息不会一上来就铺满整个面板。
 */
export function JsonTree({ value, path, depth, openDepth }: TreeProps) {
  const openMenu = useContext(MenuCtx)
  // 在这一节上点了几次“再展开一层”
  const [more, setMore] = useState(0)
  if (isPrimitive(value)) return <Primitive value={value} path={path} />
  const isArray = Array.isArray(value)
  const entries: [string, JsonValue][] = isArray ? (value as JsonValue[]).map((v, i) => [String(i), v] as [string, JsonValue]) : Object.entries(value as { [k: string]: JsonValue })
  if (entries.length === 0) return <span className="j-punct">{isArray ? '[]' : '{}'}</span>
  const ctx = (e: ReactMouseEvent) => openMenu(e, path, value)
  // 深度到了，或者项数太多：收成一行。点一下多展开一层
  if (depth >= openDepth + more || entries.length > MAX_ITEMS) {
    return (
      <span className={'j-inline' + (entries.length > MAX_ITEMS ? ' is-big' : '')} title={`${entries.length} 项。点一下多展开一层`} onClick={() => setMore((m) => m + 1)} onContextMenu={ctx}>
        {JSON.stringify(value)}
      </span>
    )
  }
  const childPath = (k: string) => (isArray ? `${path}[${k}]` : `${path}.${k}`)
  return (
    <div className="j-node">
      {entries.map(([k, v]) =>
        isPrimitive(v) ? (
          // 基本值一行显示
          <div className="j-line j-child" key={k}>
            {!isArray && (
              <>
                <Key path={childPath(k)} name={k} />
                <span className="j-punct">: </span>
              </>
            )}
            <Primitive value={v} path={childPath(k)} />
          </div>
        ) : (
          // 对象和数组另起一棵子树，键名单独占一行
          <div className="j-child" key={k}>
            {!isArray && (
              <div className="j-line">
                <Key path={childPath(k)} name={k} />
                <span className="j-punct">: </span>
              </div>
            )}
            <JsonTree value={v} path={childPath(k)} depth={depth + 1} openDepth={openDepth + more} />
          </div>
        ),
      )}
    </div>
  )
}

/** Key 是一个键名。点一下复制它的路径，右键有复制值、统计这个字段。 */
function Key({ path, name }: { path: string; name: string }) {
  const openMenu = useContext(MenuCtx)
  return (
    <span className="j-key" title={`${path}\n点击复制路径`} onClick={() => void svc.ClipboardSetText(path)} onContextMenu={(e) => openMenu(e, path, name)}>
      {JSON.stringify(name)}
    </span>
  )
}

/** Primitive 显示一个基本值。右键可以复制路径、复制值，或者拿它去做统计。 */
function Primitive({ value, path }: { value: JsonValue; path: string }) {
  const openMenu = useContext(MenuCtx)
  let node: React.ReactNode
  if (value === null) node = <span className="j-null">null</span>
  else if (typeof value === 'string') node = <span className="j-string">{JSON.stringify(value)}</span>
  else if (typeof value === 'number') node = <span className="j-number">{value}</span>
  else node = <span className="j-bool">{String(value)}</span>
  return (
    <span className="j-val" onContextMenu={(e) => openMenu(e, path, value)}>
      {node}
    </span>
  )
}

/** TopicPicker 是详情抽屉上选主题的按钮和弹出层：在这里选了哪个主题，详情就显示它的最新消息，主题树里也跟着选中。 */
function TopicPicker({ connId, current, onPick }: { connId: string; current: string; onPick: (full: string) => void }) {
  const model = useTree(connId)
  const [open, setOpen] = useState(false)
  const [q, setQ] = useState('')
  const [results, setResults] = useState<NodeInfo[]>([])
  const ref = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  useDismiss(ref, open, () => setOpen(false))

  // 打开时先列出树上最近有消息的主题；输入了关键字就到整棵树里找
  useEffect(() => {
    if (!open) return
    const query = q.trim()
    if (query === '') {
      setResults([...model.nodes.values()].filter((n) => n.own > 0).sort((a, b) => b.lastAt - a.lastAt).slice(0, 60))
      return
    }
    let cancelled = false
    const t = window.setTimeout(() => {
      svc.TreeSearch(connId, query, 100)
        .then((r) => {
          if (!cancelled) setResults(r ?? [])
        })
        .catch(() => undefined)
    }, 200)
    return () => {
      cancelled = true
      window.clearTimeout(t)
    }
    // 树的数据每次刷新都是新的，只跟着弹出层和关键字走
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, q, connId])

  return (
    <div className="anchor topic-picker" ref={ref}>
      <button
        type="button"
        data-pop-toggle
        className="topic-picker-btn mono"
        title={current ? `显示的是这个主题名下最新的消息：\n${current}\n点击换一个主题` : '选一个主题，显示它名下最新的消息'}
        onClick={() => {
          setQ('')
          setOpen((o) => !o)
          window.setTimeout(() => inputRef.current?.focus(), 30)
        }}
      >
        {current ? <TopicPath topic={current} className="ellipsis" /> : <span className="muted">选一个主题…</span>}
        <Icon name="chevronDown" size={13} />
      </button>
      {open && (
        <div className="popover topic-pop">
          <div className="tree-filter">
            <Icon name="search" size={14} />
            <input ref={inputRef} className="input" placeholder="搜主题的任意一段…" value={q} onChange={(e) => setQ(e.target.value)} />
            {q && <IconButton icon="close" title="清除" onClick={() => setQ('')} />}
          </div>
          <div className="topic-pop-list">
            {results.length === 0 && <div className="muted small topic-pop-item">{q ? '没有匹配的主题' : '还没有收到消息'}</div>}
            {results.map((n) => (
              <button
                key={n.id}
                type="button"
                className={'topic-pop-item' + (n.full === current ? ' is-active' : '')}
                title={n.full}
                onClick={() => {
                  setOpen(false)
                  onPick(n.full)
                }}
              >
                <TopicPath topic={n.full} className="ellipsis" />
                <span className="muted small nowrap">{fmtAgo(n.lastAt)}</span>
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  )
}
