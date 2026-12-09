// 详情：显示一个主题名下最新的一条消息，来了新的就跟着换；用户在消息列表里点了某一条时，就停在那一道上。没有选中主题时这里不放消息。
// 内容可以按格式化、文本、十六进制、Base64 查看，也能和同主题的上一条对比。
// 格式化视图是一棵可以折起来的内容树：默认展开前几层，能全部展开、全部收起，也能单独折起某一个键；可以显示行号、隔行铺底色，
// 可以查找（上一个、下一个），还能按自己配的规则把某些文字着色高亮。翻译出来的说明（例如“设备状态: 运行”）显示在内容上面。
import { createContext, useContext, useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent, type ReactNode } from 'react'
import { b64ToBytes, bytesToB64, svc } from '../api'
import { decodeText, diffLines, fmtDateTime, fmtTimestampValue, hexDump, prettyJson, tryJson, type DiffLine } from '../format'
import { useStore } from '../store'
import { useTree } from '../tree'
import type { Highlight, MessageDetail, MessageInfo, NodeInfo } from '../types'
import { TopicPath } from './bits'
import { Icon } from './Icon'
import { HighlightRules } from './HighlightRules'
import { ContextMenu, CopyButton, IconButton, Popover, SegTabs, Switch, useDismiss, type MenuItem } from './ui'

type View = 'pretty' | 'text' | 'hex' | 'b64' | 'diff'
type Encoding = 'utf-8' | 'gb18030'

/** 默认展开的层数能调的范围。 */
const DEPTH_MIN = 0
const DEPTH_MAX = 12
/** 一个对象或数组超过这么多项时先收成一行，点一下才全部列出，免得一个几千项的数组把界面拖住。 */
const MAX_ITEMS = 300
/** 格式化视图里一次最多画这么多行。再多的内容只列出前面这些，把展开层数调小一点就都列出来了。 */
const MAX_ROWS = 20000

interface Props {
  connId: string
  /** 跟着的主题，为空表示没有选。 */
  node: NodeInfo | null
  /** 这个主题名下最新的一条，由外面定时取回来；名下还没有消息时为空。 */
  latest: MessageDetail | null
  /** 用户在消息列表里点了某一条时是它的流水号，详情停在那一道上；0 表示跟着最新的走。 */
  pinnedSeq: number
  /** 是不是暂停了刷新：暂停时来了新消息也不换。 */
  paused: boolean
  /** 用户点了“跟随最新 / 已暂停”。 */
  onTogglePause: () => void
  onUnpin: () => void
  /** 用户在详情里自己选了要显示哪个主题，full 是完整的主题。 */
  onPickTopic: (full: string) => void
  /** 用户要把这条消息的主题和内容填进发布抽屉。 */
  onReuse: (topic: string, text: string, format: string) => void
  /** 用户要统计某个字段，path 是字段在载荷里的路径。 */
  onStatField: (path: string) => void
  /** 用户要给某个字段配翻译，path 是字段在载荷里的路径。 */
  onMapping: (topic: string, field?: string) => void
  /** 切到上一条或下一条消息；dir 为 -1 是上一条，1 是下一条。 */
  onPickSeq: (seq: number) => void
}

/** MessageDetail 显示一条消息的详情。 */
export function MessageDetail({ connId, node, latest, pinnedSeq, paused, onTogglePause, onUnpin, onPickTopic, onReuse, onStatField, onMapping, onPickSeq }: Props) {
  const [view, setView] = useState<View>('text')
  const [encoding, setEncoding] = useState<Encoding>('utf-8')
  const [pinned, setPinned] = useState<{ info: MessageInfo; bytes: Uint8Array } | null>(null)
  const [pinnedMissing, setPinnedMissing] = useState(false)
  const [prevBytes, setPrevBytes] = useState<Uint8Array | null>(null)
  const [menu, setMenu] = useState<{ x: number; y: number; path: string; value: string } | null>(null)
  // 内容树的展开状态：auto 按层数设置来，all 全部展开，none 全部收起；force 是用户单独折起或者展开过的键
  const [mode, setMode] = useState<'auto' | 'all' | 'none'>('auto')
  const [force, setForce] = useState<Map<string, boolean>>(() => new Map())
  const [showAll, setShowAll] = useState<Set<string>>(() => new Set())
  const [find, setFind] = useState('')
  const [findIdx, setFindIdx] = useState(0)
  // 查找框是不是展开着。平时只留一个放大镜，点了才铺开来，工具栏才挤得进一行
  const [finding, setFinding] = useState(false)
  const [hlOn, setHlOn] = useState(true)
  const depth = useStore((s) => s.settings?.detailDepth ?? 3)
  // 行号默认是显示的，设置里记的是“不显示”
  const hideLines = useStore((s) => s.settings?.detailLinesOff ?? false)
  const lineNo = !hideLines
  const zebra = useStore((s) => s.settings?.detailZebra ?? false)
  // 内容里的时间戳要不要换成年月日时分秒（开关在工具栏上，随设置保存）。只在格式化视图里生效
  const tsOn = useStore((s) => s.settings?.detailTs ?? false)
  const fmtTs = tsOn && view === 'pretty'
  // 选择器里不写 `?? []`（空时每次返回新数组，组件会不停重渲染），用同一个固定的空数组
  const highlights = useStore((s) => s.settings?.highlights ?? NO_HIGHLIGHTS)
  const saveSettings = useStore((s) => s.saveSettings)
  const findRef = useRef<HTMLInputElement>(null)
  const bodyRef = useRef<HTMLDivElement>(null)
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
  // 停在某条上就显示它，否则跟着最新的走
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
    // 换了一条消息，上一个内容树上折起过的地方不再作数
    setForce(new Map())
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

  /** 现在生效的高亮规则。总开关关着，或者一条都没配时是空的。 */
  const rules: Highlight[] = hlOn ? highlights : []

  // 内容树的各行：每一行的文字、在哪里着色、有没有查找到的地方
  const model = useMemo(() => {
    if (view === 'pretty' && json !== undefined) return buildTree(json as JsonValue, { mode, force, openDepth: depth, showAll }, find, rules, fmtTs)
    if (view === 'text') return buildPlain(text, find, rules)
    return { rows: [], matches: [], truncated: false }
  }, [view, json, text, mode, force, depth, showAll, find, rules, fmtTs])

  // 查找的文字变了，回到第一处；匹配的处数变了（例如来了新消息），把当前位置限制在范围内
  useEffect(() => {
    setFindIdx((i) => (model.matches.length === 0 ? 0 : Math.min(i, model.matches.length - 1)))
  }, [model.matches.length, find])

  // 当前这一处滚动到看得见的地方。用户自己滚动去看别处之后就不再跟着拽回来，换到下一处时再跟
  const cur = model.matches[Math.min(findIdx, model.matches.length - 1)]
  const followFind = useRef(true)
  useEffect(() => {
    if (!find || !cur || !followFind.current) return
    followFind.current = false
    bodyRef.current?.querySelector(`[data-line="${model.rows[cur.row]?.n}"]`)?.scrollIntoView({ block: 'nearest' })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cur?.row, view])

  // Ctrl+Shift+F 把焦点送到这里的查找框上（Ctrl+F 是主题树的过滤框）
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || !e.shiftKey || e.key.toLowerCase() !== 'f') return
      const tag = ((e.target as HTMLElement).tagName ?? '').toLowerCase()
      if (tag === 'textarea') return
      e.preventDefault()
      useStore.getState().setUi(connId, { main: true, pane: 'detail' })
      // 查找框平时收着，先展开，等它画出来再把焦点放进去
      setFinding(true)
      window.setTimeout(() => findRef.current?.focus(), 60)
    }
    document.addEventListener('keydown', key)
    return () => document.removeEventListener('keydown', key)
  }, [connId])

  /** 在当前主题的消息里往前或往后走一条。 */
  const stepMessage = async (dir: number) => {
    if (!node || !info) return
    try {
      const list = await svc.ListMessages(connId, node.id, 500)
      const seqs = (list ?? []).map((m) => m.seq)
      const i = seqs.indexOf(info.seq)
      const next = i >= 0 ? seqs[i + dir] : undefined
      if (next !== undefined) onPickSeq(next)
    } catch {
      // 消息已经被淘汰时不用提示
    }
  }

  /** 改默认展开的层数，立刻生效并且记下来。delta 是加几层。 */
  const changeDepth = async (delta: number) => {
    setForce(new Map())
    setMode('auto')
    await saveSettings({ detailDepth: Math.min(DEPTH_MAX, Math.max(DEPTH_MIN, depth + delta)) })
  }

  /** 折起或者展开一个键下面的内容。path 是这个键的路径。 */
  const toggleKey = (path: string, open: boolean) => {
    setForce((old) => {
      const next = new Map(old)
      next.set(path, !open)
      return next
    })
  }

  /** 把收成一行的内容展开一层。项数太多的先全部列出来。 */
  const expandInline = (r: DetailRow) => {
    if (r.big) {
      setShowAll((old) => new Set(old).add(r.path))
    }
    setForce((old) => new Map(old).set(r.path, true))
  }

  const keyMenu = (path: string, value: string): MenuItem[] => [
    { label: '复制路径', icon: 'copy', onClick: () => void svc.ClipboardSetText(path) },
    { label: '复制值', icon: 'copy', onClick: () => void svc.ClipboardSetText(value) },
    {
      label: '统计这个字段',
      icon: 'chart',
      title: '到统计抽屉里看这个字段的出现次数、取值和变化',
      onClick: () => onStatField(statPath(path)),
    },
    {
      label: '翻译这个字段…',
      icon: 'translate',
      title: '把这个字段的取值换成人看得懂的说明，例如 1 → 运行',
      onClick: () => onMapping(topic, statPath(path)),
    },
  ]

  // 格式化视图里的各个值右键时，把菜单交给这里来弹
  const openMenu = (e: ReactMouseEvent, path: string, value: JsonValue) => {
    e.preventDefault()
    e.stopPropagation()
    setMenu({ x: e.clientX, y: e.clientY, path, value: JSON.stringify(value) })
  }

  const searchable = view === 'pretty' || view === 'text'
  const canSearch = searchable && !!info && (view === 'text' || json !== undefined)

  /** 查找框里按回车找下一处，Shift+回车找上一处。换了位置就把它滚到看得见的地方。 */
  const stepFind = (delta: number) => {
    const n = model.matches.length
    if (n === 0) return
    followFind.current = true
    setFindIdx((i) => (i + delta + n) % n)
  }

  let body: ReactNode
  if (!info || !bytes) {
    body = (
      <div className="empty detail-empty">
        {pinnedSeq && pinnedMissing ? (
          '这条消息已经被淘汰出历史，取不到内容了。'
        ) : node ? (
          '这个主题名下还没有消息。'
        ) : (
          <>
            <Icon name="panelRight" size={28} />
            <div>还没有选中主题</div>
            <div className="small">在左边的主题抽屉里点一个主题，这里显示它最新的一条消息；也可以点上面的按钮挑一个。</div>
          </>
        )}
      </div>
    )
  } else if (view === 'pretty' && json === undefined) {
    body = <pre>{text || '(空)'}</pre>
  } else if (view === 'pretty' || view === 'text') {
    body = <TreeRows model={model} view={view} lineNo={lineNo} zebra={zebra} cur={canSearch ? cur : undefined} onToggle={toggleKey} onExpand={expandInline} onMenu={openMenu} onStat={(path) => onStatField(statPath(path))} />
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
      {/* 第一行：显示的是哪个主题、跟不跟着最新走、这条消息的几项数据 */}
      <div className="detail-topic">
        <TopicPicker connId={connId} current={topic} onPick={onPickTopic} />
        <CopyButton text={topic} />
        {pinnedSeq ? (
          <button type="button" className="follow-pill is-pinned" title="现在停在点中的这一条上。点一下回到跟着最新消息走" onClick={onUnpin}>
            <Icon name="bookmark" size={12} />
            停在这一条
            <span className="follow-back">回到最新</span>
          </button>
        ) : node ? (
          <button
            type="button"
            className={'follow-pill is-pause' + (paused ? ' is-paused' : '')}
            title={
              paused
                ? '刷新已经暂停：来了新消息也不换。点一下继续跟着最新的走'
                : '来了新消息就换成最新的那一条。点一下暂停刷新；在消息列表里点一条，可以停在它上面'
            }
            onClick={onTogglePause}
          >
            {paused ? <Icon name="play" size={11} /> : <i className="follow-dot" />}
            {paused ? '已暂停' : '跟随最新'}
          </button>
        ) : null}
        {/* 主题够短就整条写出来，剩下的地方空着；只有放不下时才截短主题 */}
        <span className="spacer" />
        {info && (
          <span className="detail-meta">
            {info.out && <span className="tag tag-out">发出</span>}
            {info.retain && <span className="tag tag-retain">retain</span>}
            <span className="tag">QoS {info.qos}</span>
            <span className="muted nowrap ellipsis" title={new Date(info.recvAt).toLocaleString()}>
              {fmtDateTime(info.recvAt)} · {info.size} 字节
            </span>
            {info.truncated && <span className="warn-text">载荷超过存储上限，只保留了前一段</span>}
          </span>
        )}
      </div>
      {/* 翻译出来的说明：这条消息里的数字取值按规则换成了文字 */}
      {info && info.trans && (
        <div className="detail-trans">
          <span className="detail-trans-label">
            <Icon name="translate" size={13} />
            翻译
          </span>
          {info.trans.split('  ').map((item, i) => {
            const c = item.indexOf(': ')
            const name = c > 0 ? item.slice(0, c) : ''
            const val = c > 0 ? item.slice(c + 2) : item
            return (
              <span key={i} className={'trans-item' + (val.startsWith('?') ? ' is-unmapped' : '')} title={val.startsWith('?') ? '这个取值还没有翻译。在格式化视图里右键这个字段，选“翻译这个字段”可以补上' : undefined}>
                {name && <span className="trans-name">{name}</span>}
                {val}
              </span>
            )
          })}
        </div>
      )}
      {info && (
        // 东西都排在一行里：查找框打开时铺满这一行，其余的控件先让开。is-pretty 表示带着展开层数那一组控件
        <div className={'detail-tools' + (finding && canSearch ? ' is-finding' : '') + (view === 'pretty' && json !== undefined ? ' is-pretty' : '')}>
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
          {/* 展开的层数、全部展开和收起，挨着它管的内容树 */}
          {view === 'pretty' && json !== undefined && (
            <>
              <span className="depth-step" title="展开的层数：前几层按层展开、格式化，更深的层收成一行能换行的文字">
                <IconButton icon="minus" title="少展开一层" disabled={depth <= DEPTH_MIN} onClick={() => void changeDepth(-1)} />
                {/* 面板够宽时写出这是干什么的，窄了只留减号、层数和加号 */}
                <span className="depth-label">展开</span>
                <span className="depth-num">{depth} 层</span>
                <IconButton icon="plus" title="多展开一层" disabled={depth >= DEPTH_MAX} onClick={() => void changeDepth(1)} />
              </span>
              {/* 朝下的箭头是展开，朝上的是收起 */}
              <IconButton icon="unfold" active={mode === 'all'} title="全部展开：每一层都展开" onClick={() => (setForce(new Map()), setMode('all'))} />
              <IconButton
                icon="fold"
                active={mode === 'none'}
                title="全部收起：只留最上面一层，下面都收成一行"
                onClick={() => {
                  setForce(new Map())
                  setMode('none')
                }}
              />
              {/* 时间戳格式化和展开那一组挨着：都是管格式化视图里的内容怎么显示的 */}
              <IconButton
                className="tool-strong"
                icon="timer"
                active={tsOn}
                title="时间戳格式化：把内容里的时间戳换成年月日时分秒。秒、毫秒、微秒、纳秒的数字，常见写法的时间字符串都认；鼠标停上去能看到原值"
                onClick={() => void saveSettings({ detailTs: !tsOn })}
              />
            </>
          )}
          {/* 详情不够宽、一行放不下时从这里分成两行：上面是视图和展开，下面是查找到发送。够宽时它不占地方 */}
          <span className="tools-break" />
          {canSearch && !finding && (
            // 查找框收着的样子：还在查找中（有关键字）时亮着
            <IconButton className="tool-strong" icon="search" active={find !== ''} title="查找（Ctrl+Shift+F）" onClick={() => setFinding(true)} />
          )}
          {/* 字段翻译的规则放在这里：给这个主题（分支）的消息配一张“取值 → 含义”的对照表。这条消息带着翻译出来的说明时亮着 */}
          <IconButton
            className="tool-strong"
            icon="translate"
            active={!!info.trans}
            title="字段翻译：给这个主题的消息配一张“取值 → 含义”的对照表，内容里的数字就带着说明显示"
            disabled={!node}
            onClick={() => node && onMapping(node.children > 0 ? node.full + '/#' : node.full)}
          />
          {/* 着色高亮挨着查找和翻译：三个都是看内容时常用的，按钮一直带着底色。规则放在它的弹出面板里，随设置保存 */}
          {searchable && (
            <Popover
              strong
              icon="highlighter"
              active={hlOn && highlights.length > 0}
              title="着色高亮：把指定的文字换成别的颜色，方便在一大段内容里一眼找到"
              width={360}
            >
              <Switch checked={hlOn} onChange={setHlOn} label="着色高亮" hint="只改文字的颜色，不铺底色。规则在下面，随设置保存" />
              {hlOn && <HighlightRules value={highlights} onChange={(next) => void saveSettings({ highlights: next })} />}
            </Popover>
          )}
          {canSearch && finding && (
            <div className="j-find">
              <Icon name="search" size={13} />
              <input
                ref={findRef}
                autoFocus
                className="input"
                placeholder="查找…（回车下一处，Shift+回车上一处，Esc 关闭）"
                spellCheck={false}
                value={find}
                onChange={(e) => {
                  setFind(e.target.value)
                  setFindIdx(0)
                  followFind.current = true
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') stepFind(e.shiftKey ? -1 : 1)
                  if (e.key === 'Escape') {
                    setFind('')
                    setFinding(false)
                  }
                }}
              />
              {find && (
                <>
                  <IconButton icon="arrowLeftSm" title="上一处（Shift+回车）" disabled={model.matches.length === 0} onClick={() => stepFind(-1)} />
                  <span className="j-find-count" title={model.matches.length === 0 ? '没有找到' : '第几处 / 一共几处'}>
                    {model.matches.length === 0 ? '0' : `${Math.min(findIdx, model.matches.length - 1) + 1}/${model.matches.length}`}
                  </span>
                  <IconButton icon="arrowRightSm" title="下一处（回车）" disabled={model.matches.length === 0} onClick={() => stepFind(1)} />
                </>
              )}
              <IconButton icon="close" title="关闭查找" onClick={() => (setFind(''), setFinding(false))} />
            </div>
          )}
          {/* 行号、斑马纹和“时间戳格式化”的开关在这一个弹出面板里，改了就记下来。行号默认是显示的，关掉了才算改过 */}
          {searchable && (
            <Popover icon="eye" active={!lineNo || zebra || tsOn} title="显示方式：行号、斑马纹、时间戳格式化" width={300}>
              <Switch checked={lineNo} onChange={(on) => void saveSettings({ detailLinesOff: !on })} label="行号" />
              <Switch checked={zebra} onChange={(on) => void saveSettings({ detailZebra: on })} label="斑马纹" hint="隔一行铺一层淡底色，看长内容时不容易串行" />
              <Switch checked={tsOn} onChange={(on) => void saveSettings({ detailTs: on })} label="时间戳格式化" hint="把内容里的时间戳换成年月日时分秒。秒、毫秒、微秒、纳秒的数字，常见写法的时间字符串都认；鼠标停上去能看到原值" />
            </Popover>
          )}
          <span className="spacer" />
          <IconButton icon="arrowLeftSm" title="上一条消息" onClick={() => void stepMessage(-1)} />
          <IconButton icon="arrowRightSm" title="下一条消息" onClick={() => void stepMessage(1)} />
          <select className="input input-sm" title="文本编码" value={encoding} onChange={(e) => setEncoding(e.target.value as Encoding)}>
            <option value="utf-8">UTF-8</option>
            <option value="gb18030">GB18030</option>
          </select>
          {/* 复制内容：直接放剪贴板 */}
          <IconButton icon="copy" title="复制这条消息的内容" onClick={() => void svc.ClipboardSetText(text)} />
          <IconButton icon="send" title="用作发送内容：把这条消息的主题和内容填进发布抽屉" onClick={() => onReuse(info.topic, text, info.format === 'json' ? 'json' : 'text')} />
        </div>
      )}
      <div className="detail-body" ref={bodyRef}>
        {info && model.truncated && <div className="j-note">内容太大，只列出了前 {MAX_ROWS} 行。把“展开”的层数调小一点，或者全部收起后再单独展开要看的部分。</div>}
        <MenuCtx.Provider value={openMenu}>{body}</MenuCtx.Provider>
      </div>

      {menu && <ContextMenu x={menu.x} y={menu.y} items={keyMenu(menu.path, menu.value)} onClose={() => setMenu(null)} />}
    </div>
  )
}

/** 把格式化视图里的路径换成字段统计和翻译用的写法：去掉开头的 $.，数组下标写成 []。 */
function statPath(jsonPath: string): string {
  if (jsonPath === '$') return '$'
  return jsonPath.replace(/^\$\.?/, '').replace(/\[\d+\]/g, '[]')
}

/** 没有高亮规则时用的空列表。固定一个引用，见下面的 highlights。 */
const NO_HIGHLIGHTS: Highlight[] = []

type JsonValue = null | boolean | number | string | JsonValue[] | { [k: string]: JsonValue }

/** 判断一个值是不是可以直接显示的基本值。 */
function isPrimitive(v: unknown): v is null | boolean | number | string {
  return v === null || typeof v !== 'object'
}

/** 一个值显示用的文字：字符串带引号写成一行，数字和布尔值照写，空值是 null。 */
function valueText(v: JsonValue): string {
  if (v === null) return 'null'
  if (typeof v === 'string') return JSON.stringify(v)
  return String(v)
}

/** 收成一行的对象、数组写成一行 JSON。fmtTs 开着时里面的时间戳也换成 年-月-日 时:分:秒，都写成带引号的（和字符串一样），
 *  这样一行里看得出哪些是换过来的；右键复制值、拿去统计用的仍然是原值。 */
function inlineText(v: JsonValue, fmtTs: boolean): string {
  if (!fmtTs) return JSON.stringify(v)
  const one = (x: JsonValue): string => {
    if (x !== null && typeof x === 'object') return inlineText(x, true)
    const ts = fmtTimestampValue(x)
    return ts === null ? valueText(x) : JSON.stringify(ts)
  }
  if (v === null || typeof v !== 'object') return one(v)
  if (Array.isArray(v)) return '[' + v.map(one).join(',') + ']'
  return '{' + Object.keys(v).map((k) => JSON.stringify(k) + ':' + one((v as { [k: string]: JsonValue })[k])).join(',') + '}'
}

/** Mark 是文字里要着色的一段：find 是查找到的，其余是高亮规则配的。 */
interface Mark {
  start: number
  end: number
  cls: string
  find: boolean
}

/** DetailRow 是内容里的一行（格式化视图的、文本视图的都算）。 */
interface DetailRow {
  /** 行号，从 1 起，也是这一行的标识。 */
  n: number
  path: string
  /** 缩进几层：最外面一层键是 1，整个内容自己的括号是 0。 */
  depth: number
  /** 键名的文字（已经带引号）；数组的元素、收尾的括号和文本视图的行没有。 */
  label: string
  /** head 是展开着的容器那一行（键名加开括号），close 是它收尾的括号那一行。 */
  kind: 'leaf' | 'inline' | 'empty' | 'head' | 'close' | 'plain'
  /** 值的文字：基本值、收成一行的内容、空的容器、收尾的括号、文本视图里的一行。 */
  text: string
  /** 这一行是一个被换成了 年-月-日 时:分:秒 的时间戳（“时间戳格式化”开着时才有）。 */
  time?: boolean
  /** 收成一行的内容和展开着的容器有几项。 */
  count?: number
  /** 项数太多先不列出的那种。 */
  big?: boolean
  /** 这个键下面的容器此刻是不是展开着（只对 head 行有意义）。 */
  open?: boolean
  value?: JsonValue
  labelMarks: Mark[]
  textMarks: Mark[]
}

interface RowModel {
  rows: DetailRow[]
  /** 查找到的每一处：在第几行、是哪个标记。 */
  matches: { row: number; mark: Mark }[]
  truncated: boolean
}

/** collectMarks 找出一段文字里要着色的所有地方：查找的文字，和高亮规则里的文字。互相压着的只留优先级高的（查找优先，其次是排在前面的规则）。 */
function collectMarks(text: string, find: string, rules: Highlight[]): Mark[] {
  const marks: Mark[] = []
  const add = (needle: string, cls: string, ignoreCase: boolean, isFind: boolean) => {
    if (!needle) return
    const hay = ignoreCase ? text.toLowerCase() : text
    const n = ignoreCase ? needle.toLowerCase() : needle
    if (n.length > hay.length) return
    for (let i = hay.indexOf(n); i >= 0; i = hay.indexOf(n, i + n.length)) marks.push({ start: i, end: i + n.length, cls, find: isFind })
  }
  add(find, 'is-find', true, true)
  for (const r of rules) add(r.text, 'hl-' + r.color, r.ignoreCase, false)
  if (marks.length < 2) return marks
  marks.sort((a, b) => a.start - b.start || b.end - a.end || Number(b.find) - Number(a.find))
  const out: Mark[] = []
  let last = -1
  for (const m of marks) {
    if (m.start >= last) {
      out.push(m)
      last = m.end
    }
  }
  return out
}

/** 内容树的展开状态。 */
interface TreeState {
  mode: 'auto' | 'all' | 'none'
  force: Map<string, boolean>
  openDepth: number
  showAll: Set<string>
}

/** buildTree 按展开状态把一个 JSON 值摊平成一行一行，顺便找出每行里要着色的地方。排出来就是一段格式化过的 JSON：
 * 展开着的容器占一行（键名加开括号），它里面的内容缩进一层排在下面，最后单独一行是收尾的括号；整个内容自己的括号也这样。
 * 默认展开不到设置里的层数就收成一行；全部展开、全部收起是整体覆盖；用户单独折起或者展开过的键，以用户的为准。
 * fmtTs 开着时，值里的时间戳换成 年-月-日 时:分:秒。 */
function buildTree(root: JsonValue, st: TreeState, find: string, rules: Highlight[], fmtTs = false): RowModel {
  const rows: DetailRow[] = []
  const matches: { row: number; mark: Mark }[] = []
  let truncated = false
  // level 是嵌套的第几层（最上面一层键是 0），只用来看展开到第几层；depth 是画出来的缩进，比 level 多一层，
  // 因为整个内容自己的括号也占缩进。“展开 N 层”指的是前 N 层键按层展开：所以整个内容和它下面第 N 层键的容器都展开，
  // 再深一层的收起来
  const isOpen = (path: string, level: number) => {
    const f = st.force.get(path)
    if (f !== undefined) return f
    if (st.mode === 'all') return true
    if (st.mode === 'none') return path === '$'
    return (path === '$' ? 0 : level + 1) < st.openDepth
  }
  const push = (r: Omit<DetailRow, 'n' | 'labelMarks' | 'textMarks'>) => {
    if (rows.length >= MAX_ROWS) {
      truncated = true
      return
    }
    const row: DetailRow = { ...r, n: rows.length + 1, labelMarks: collectMarks(r.label, find, rules), textMarks: collectMarks(r.text, find, rules) }
    rows.push(row)
    for (const m of row.textMarks) if (m.find) matches.push({ row: rows.length - 1, mark: m })
    for (const m of row.labelMarks) if (m.find) matches.push({ row: rows.length - 1, mark: m })
  }
  const walk = (v: JsonValue, path: string, level: number, key: string | null, depth: number) => {
    if (truncated) return
    const label = key === null ? '' : JSON.stringify(key)
    if (isPrimitive(v)) {
      // 时间戳换成 年-月-日 时:分:秒：数字的不带引号、字符串的带引号，看得出原来是哪一种
      const ts = fmtTs ? fmtTimestampValue(v) : null
      push({ path, depth, label, kind: 'leaf', text: ts === null ? valueText(v) : typeof v === 'string' ? JSON.stringify(ts) : ts, value: v, time: ts !== null })
      return
    }
    const isArray = Array.isArray(v)
    const count = isArray ? v.length : Object.keys(v).length
    if (count === 0) {
      push({ path, depth, label, kind: 'empty', text: isArray ? '[]' : '{}', value: v })
      return
    }
    // 项数太多的先收成一行：一个几千项的数组展开会把界面拖住。点一下才全部列出
    const big = count > MAX_ITEMS && !st.showAll.has(path)
    const open = isOpen(path, level) && !big
    if (!open) {
      push({ path, depth, label, kind: 'inline', text: inlineText(v, fmtTs), count, big, value: v })
      return
    }
    // 开括号跟着键名在同一行，项数写在括号后面当提示
    push({ path, depth, label, kind: 'head', text: '', count, open: true, value: v })
    const childLevel = key !== null ? level + 1 : level
    if (isArray) {
      for (let i = 0; i < v.length && !truncated; i++) walk(v[i], `${path}[${i}]`, childLevel, null, depth + 1)
    } else {
      for (const k of Object.keys(v)) {
        if (truncated) break
        walk((v as { [k: string]: JsonValue })[k], path === '$' ? k : `${path}.${k}`, childLevel, k, depth + 1)
      }
    }
    if (!truncated) push({ path, depth, label: '', kind: 'close', text: isArray ? ']' : '}', value: v })
  }
  walk(root, '$', 0, null, 0)
  return { rows, matches, truncated }
}

/** buildPlain 把文本视图的内容按行拆开，同样找出要着色的地方。 */
function buildPlain(text: string, find: string, rules: Highlight[]): RowModel {
  const lines = text === '' ? [''] : text.split('\n')
  const truncated = lines.length > MAX_ROWS
  const rows: DetailRow[] = lines.slice(0, MAX_ROWS).map((line, i) => ({
    n: i + 1, path: '', depth: 0, label: '', kind: 'plain' as const, text: line,
    labelMarks: [], textMarks: collectMarks(line, find, rules),
  }))
  const matches: { row: number; mark: Mark }[] = []
  rows.forEach((r, i) => r.textMarks.forEach((m) => m.find && matches.push({ row: i, mark: m })))
  return { rows, matches, truncated }
}

/** Marked 把一段文字按着色标记切成几截，要着色的地方包成 <mark>。 */
function Marked({ text, marks, current }: { text: string; marks: Mark[]; current?: Mark }) {
  if (marks.length === 0) return <>{text}</>
  const out: ReactNode[] = []
  let pos = 0
  marks.forEach((m, i) => {
    if (m.start > pos) out.push(text.slice(pos, m.start))
    out.push(
      <mark key={i} className={'mk ' + m.cls + (m === current ? ' is-current' : '')}>
        {text.slice(m.start, m.end)}
      </mark>,
    )
    pos = m.end
  })
  if (pos < text.length) out.push(text.slice(pos))
  return <>{out}</>
}

interface RowsProps {
  model: RowModel
  view: View
  lineNo: boolean
  zebra: boolean
  /** 当前查找到的那一处，没有时为空。 */
  cur?: { row: number; mark: Mark }
  onToggle: (path: string, open: boolean) => void
  onExpand: (r: DetailRow) => void
  onMenu: (e: ReactMouseEvent, path: string, value: JsonValue) => void
  onStat: (path: string) => void
}

/** TreeRows 画出内容树的各行（文本视图的各行也走这里）。隔行铺底色；最左边一栏是加入统计、行号和展开的箭头，
 * 后面每一层一条竖向的层级线，再后面才是内容，排出来像编辑器里格式化过的 JSON。 */
function TreeRows({ model, view, lineNo, zebra, cur, onToggle, onExpand, onMenu, onStat }: RowsProps) {
  const plain = view === 'text'
  // 左边那一栏的宽度：加入统计、展开的箭头，显示行号时再多一栏行号。和样式表里 .j-line 的 padding-left 是同一个数
  const pad = lineNo ? 60 : 35
  return (
    <div className={'j-tree' + (lineNo ? ' has-line-no' : '')}>
      {model.rows.map((r, i) => {
        const isCur = !!cur && cur.row === i
        // 文本视图里保留系统自己的右键菜单，选中的文字可以直接复制
        const ctx = (e: ReactMouseEvent) => {
          if (!plain) onMenu(e, r.path, r.value as JsonValue)
        }
        // 值和容器能拿去统计；收尾的括号、文本视图的行不行
        const canStat = r.path !== '' && r.kind !== 'plain' && r.kind !== 'close'
        // 键名后面的那一段：值、开括号和项数、收成一行的内容
        const valuePart = (
          <>
            {r.kind === 'leaf' && <Primitive value={r.value as JsonValue} text={r.text} time={!!r.time} path={r.path} marks={r.textMarks} current={isCur ? cur?.mark : undefined} />}
            {r.kind === 'empty' && <span className="j-punct">{r.text}</span>}
            {r.kind === 'head' && (
              <>
                <span className="j-brace">{Array.isArray(r.value) ? '[' : '{'}</span>
                <span className="j-count">{fmtCount(r.count ?? 0)}</span>
              </>
            )}
            {/* 收成一行的对象、数组。前面没有键名的（数组里的一项）是一整块：最多占到这一行的末尾、给前面的缩进留出地方。
                不留的话内容一长它就放不进第一行，整个掉到下一行顶格显示，行号那一行成了空的，看起来就是收起以后缩进不管用。
                前面有键名的是行内文字（is-flow），跟着键名往后排、到了行尾自然换行 */}
            {r.kind === 'inline' && (
              <span
                className={'j-inline' + (r.big ? ' is-big' : '') + (r.label !== '' ? ' is-flow' : '')}
                style={r.label === '' ? { maxWidth: `calc(100% - ${r.depth * 14 + 1}px)` } : undefined}
                title={r.big ? `${r.count} 项。点一下全部列出` : `${r.count} 项。点一下展开`}
                onClick={() => onExpand(r)}
              >
                <Marked text={r.text} marks={r.textMarks} current={isCur ? cur?.mark : undefined} />
              </span>
            )}
          </>
        )
        // 悬挂缩进有多少个字符宽：有键名的行按键名加冒号算，没有键名的行是 0
        const hang = r.label !== '' && r.kind !== 'plain' ? labelCh(r.label) : 0
        return (
          <div
            key={r.n}
            data-line={r.n}
            data-depth={r.depth}
            className={'j-line' + (zebra && i % 2 === 1 ? ' is-odd' : '') + (r.kind === 'inline' ? ' is-inline' : '') + (r.kind === 'close' ? ' is-close' : '') + (isCur ? ' is-cur' : '')}
            // 缩进和悬挂缩进都做在这一行的内边距和 text-indent 上：左内边距 = 左栏 + 这一层的缩进 + 键名的宽度，第一行再往回缩一个键名的宽度。
            // 这样第一行从这一层的位置开始，放不下时换行，换行以后的文字对齐到值的开头（和编辑器里的悬挂缩进一样），
            // 长字符串、收起来的长内容都不会折回到最左边；文字始终是普通的行内排版，全选复制出来一行就是一行。
            // text-indent 会被行里别的块级元素继承，左栏（.j-gix）和括号、项数那两小块里都把它设回 0 了（见样式表）
            style={{ paddingLeft: `calc(${pad + r.depth * 14}px + ${hang}ch)`, textIndent: `-${hang}ch` }}
            onContextMenu={ctx}
          >
            {/* 最左边一栏：行号前面一个加入统计的快捷按钮（一直显示着）、行号、展开的箭头。整栏脱离文档流，不参与选中复制 */}
            <span className="j-gix">
              <span className="j-stat">
                {canStat && (
                  <button type="button" className="j-stat-btn" title="把这一行加入统计" onClick={(e) => { e.stopPropagation(); onStat(r.path) }}>
                    <Icon name="chart" size={11} />
                  </button>
                )}
              </span>
              {lineNo && <span className="j-ln">{r.n}</span>}
              {/* 展开的箭头紧跟在行号后面；收尾的括号那一行空出同样的位置，括号才和上面的键名对齐 */}
              <span className="j-gutter">
                {r.kind === 'head' && (
                  <button
                    type="button"
                    className="j-twisty"
                    title={r.open ? '折起这个键下面的内容' : '展开这个键下面的内容'}
                    onClick={() => onToggle(r.path, !!r.open)}
                  >
                    <Icon name={r.open ? 'chevronDown' : 'chevronRight'} size={12} />
                  </button>
                )}
                {/* 被收成一行的对象、数组：也给一个展开按钮，点了才列出全部 */}
                {r.kind === 'inline' && (
                  <button type="button" className="j-twisty" title={r.big ? `${r.count} 项，点一下全部列出` : `${r.count} 项，点一下展开`} onClick={() => onExpand(r)}>
                    <Icon name="chevronRight" size={12} />
                  </button>
                )}
              </span>
            </span>
            {/* 层级线：这一行上面每两层之间一条，画在上一层内容和这一层内容的正中间，上下行连起来，看得出哪几行是同一个键下面的。
                深度是 d 的行画 d-1 条（第二层 1 条、第三层 2 条）。宽度按 (d-2)×14+1 给：再宽 1 像素，渐变就会多画一条，正好压在这一行自己文字的第一个字符上。
                它是这一行的直接子元素、上下撑满，行高有一点出入（21 或 22 像素）时线也不会断开；画在文字的下面，折行以后的文字压过它 */}
            {r.depth > 1 && <i className="j-guides" style={{ left: pad + 21, width: (r.depth - 2) * 14 + 1 }} />}
            {/* 收尾的括号自己占一行，和开括号缩进相同 */}
            {r.kind === 'close' && <span className="j-brace">{r.text}</span>}
            {r.kind !== 'close' && r.kind !== 'plain' && r.label === '' && valuePart}
            {/* 有键名的行：键名、冒号、后面的内容，都是行内元素。换行以后的文字靠这一行的左内边距对齐到值的开头 */}
            {r.kind !== 'close' && r.kind !== 'plain' && r.label !== '' && (
              <>
                <Key path={r.path} label={r.label} value={r.value as JsonValue} marks={r.labelMarks} current={isCur ? cur?.mark : undefined} />
                <span className="j-punct">: </span>
                {valuePart}
              </>
            )}
            {r.kind === 'plain' && <Marked text={r.text} marks={r.textMarks} current={isCur ? cur?.mark : undefined} />}
          </div>
        )
      })}
    </div>
  )
}

/** fmtCount 把项数写成简短的文字。 */
function fmtCount(n: number): string {
  return n >= 10000 ? `${(n / 10000).toFixed(1)} 万项` : `${n} 项`
}

/** labelCh 算一个键名连同它后面的冒号、空格在等宽字体下占多少个字符宽（键名是带引号的）。
 *  用来给收起来的内容定悬挂缩进：换行以后的文字对齐到内容的开头。汉字这类全角字符在一个等宽字符格里放不下，按 1.67 个算 */
function labelCh(label: string): number {
  let n = 2
  for (const ch of label) n += ch.codePointAt(0)! > 0x2e7f ? 1.67 : 1
  return n
}

/** Key 是一个键名。点一下复制它的路径，右键有复制值、统计这个字段、翻译这个字段。value 是这个键下面的值。 */
function Key({ path, label, value, marks, current }: { path: string; label: string; value: JsonValue; marks: Mark[]; current?: Mark }) {
  const openMenu = useContext(MenuCtx)
  return (
    <span className="j-key" title={`${path}\n点击复制路径`} onClick={() => void svc.ClipboardSetText(path)} onContextMenu={(e) => openMenu(e, path, value)}>
      <Marked text={label} marks={marks} current={current} />
    </span>
  )
}

/** Primitive 显示一个基本值。右键可以复制路径、复制值，或者拿它去做统计、翻译。
 *  text 是这一行显示用的文字，time 为 true 表示它是换过来的时间戳：用时间的颜色，鼠标停上去能看到原值。右键菜单里用的始终是原值。 */
function Primitive({ value, text, time, path, marks, current }: { value: JsonValue; text: string; time: boolean; path: string; marks: Mark[]; current?: Mark }) {
  const openMenu = useContext(MenuCtx)
  let cls = 'j-bool'
  if (time) cls = 'j-time'
  else if (value === null) cls = 'j-null'
  else if (typeof value === 'string') cls = 'j-string'
  else if (typeof value === 'number') cls = 'j-number'
  return (
    <span className={'j-val ' + cls} title={time ? `时间戳，原值 ${valueText(value)}` : undefined} onContextMenu={(e) => openMenu(e, path, value)}>
      <Marked text={text} marks={marks} current={current} />
    </span>
  )
}

/** 格式化视图里右键一个值时的回调：参数是鼠标事件、这个值的路径和值本身。 */
type MenuFn = (e: ReactMouseEvent, path: string, value: JsonValue) => void

/** MenuCtx 把右键菜单从树的深处交给最外面一层去弹，免得一层层往下传回调。 */
const MenuCtx = createContext<MenuFn>(() => undefined)

/** TopicPicker 是详情上选主题的按钮和弹出层：在这里选了哪个主题，详情就显示它的最新消息，主题树里也跟着选中。 */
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
    <div className={'anchor topic-picker' + (current ? '' : ' is-empty')} ref={ref}>
      <button
        type="button"
        data-pop-toggle
        className="topic-picker-btn mono"
        title={current ? `显示的是这个主题名下最新的消息：\n${current}\n点击换一个主题` : '点这里选一个主题，显示它名下最新的消息'}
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
                <span className="muted small nowrap">{ago(n.lastAt)}</span>
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  )
}

/** 最近一条消息离现在多久，写成简短的说法。 */
function ago(ms: number): string {
  if (!ms) return '还没有消息'
  const diff = Math.max(0, Date.now() - ms)
  if (diff < 5000) return '刚刚'
  if (diff < 60000) return `${Math.floor(diff / 1000)} 秒前`
  if (diff < 3600000) return `${Math.floor(diff / 60000)} 分钟前`
  if (diff < 86400000) return `${Math.floor(diff / 3600000)} 小时前`
  return new Date(ms).toLocaleString()
}
