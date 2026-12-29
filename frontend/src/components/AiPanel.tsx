// AI 助手（2026-12-20 用户：右上角工具栏加一个 AI 助手，支持用户添加自定义供应商、加载本地 agent、支持 MCP）。
// 顶栏的按钮（AiEntry.tsx）开关一块贴着右边浮出来的面板，首页和会话页上都能用；用户问的时候正看着的连接和主题
// 跟着问题一起交给桌面端（工具里的“这条连接”“这个主题”指的就是它）。设置在设置窗口的“AI 助手”一页（AiSettings.tsx）。
// 这个文件是打开面板时才加载的，顶栏的按钮不要放回来。
//
// 回答是桌面端在后台出的，用 ai:event 事件一件一件报过来（见 internal/app/ai_chat.go）：面板关了回答也在继续，
// 所以事件收在模块一级、记在 lives 里（第一次打开面板时接上，之后一直收着），面板只是订阅它。往外流的文字按 40 毫秒合一次批再重画；
// 每次只换动过的那一条消息和那一块（别处的对象不重新生成），列表里别的消息不会跟着重画。
import { memo, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ClipboardEvent, type DragEvent, type KeyboardEvent, type MouseEvent as ReactMouseEvent } from 'react'
import { errMsg, onEvent, svc } from '../api'
import { fmtAgo, fmtDateTime, fmtNum } from '../format'
import { UI_SLOW_MS, useStore } from '../store'
import {
  REASONING_LABELS,
  agentModelList,
  agentModelPreset,
  agentModelValue,
  contextWindowOf,
  estimateMessagesTokens,
  estimateTextTokens,
  levelsForModel,
  loadModelPrefs,
  modelLabel,
  modelSupportsVision,
  modelVisionBadge,
  parseModelChoice,
  providerModelList,
  providerModelValue,
  saveModelPrefs,
  withPinned,
  withRecent,
  type AiModelPrefs,
} from '../aiModel'
import type { AIAgentInfo, AIAttach, AIBlock, AIChatSummary, AIConfig, AIEvent, AIMessage, AIProvider, AISkill } from '../types'
import { AiMarkdown } from './AiMarkdown'
import { Icon } from './Icon'
import { Button, IconButton, useDismiss } from './ui'

/** 一件等用户点同意的事：编号、要做什么、对应的是哪条消息里的哪张工具卡。 */
interface AiApproval {
  id: string
  text: string
  msg: number
  index: number
}

/** 一段对话在界面上的现状。消息的序号和桌面端事件里的 msg 是同一个（对话里看得见的那几条，从 0 数）。 */
interface AiLive {
  /** 界面看的那一份；没取过是 null。回答在后台出、面板没开着的时候这里可能是有空洞的数组（只有流出来的那几条）。 */
  msgs: AIMessage[] | null
  busy: boolean
  model: string
  /** 这一轮结束过几次（只增不减）：变了就要重新取一遍全貌。 */
  done: number
  problem: string
  stopped: boolean
  notes: string[]
  approvals: AiApproval[]
  in: number
  out: number
  /** 思考水平（空是默认）和自动批准的范围（low/medium/high） */
  reasoning: string
  scope: string
  /** 这段对话压缩过上下文 */
  compacted: boolean
}

/** PENDING 是还没建对话时占位用的编号：事件里不会有它。 */
const PENDING = 'pending'
/** 流出来的内容合批的间隔（毫秒）。 */
const FLUSH_MS = 40
/** 离底部多近以内算“停在底部”，这时新内容来了跟着往下走。 */
const STICK_PX = 72

// 内存里的对话缓存：只在 AI 面板开着时留着，而且只留现在看着的那一段（外加还没落盘的空白会话）。
// 面板关了、或者切到别的对话时就把旧的放掉：回答在桌面端照常进行，重新打开或切回来时再从桌面端取全貌
// （和消息列表、详情不后台留着数据的做法一致，避免开过很多对话以后界面内存只涨不降）。
const lives = new Map<string, AiLive>()
const listeners = new Set<() => void>()
const loaded = new Set<string>()
/** 正在取全貌的那几段对话：同一个号只取一次，后到的旧结果不会再来改一遍现状。 */
const loading = new Map<string, Promise<void>>()
const seenDone = new Map<string, number>()
/** 面板开着没有、现在看着哪一段对话：事件只写进当前这段对话的现状；面板关着/看着别的对话时只记待审批的小卡片。 */
let panelOpen = false
let activeChat = ''
/** 面板开着期间每关一次加一：关之前发出去的请求回来时发现已经换了一轮就不写缓存，免得关掉以后又被填上。 */
let panelGen = 0
/** 节拍暂停（窗口隐藏/后台停了）期间跳过的事件：回到前台要重新取一次全貌。 */
let eventsSkipped = false
/** 等用户点同意的卡片（很小）：面板关着或者看着别的对话时也记着，重新打开时还能看到。 */
const pendingApprovals = new Map<string, AiApproval[]>()
let version = 0
let flushTimer = 0
let chatList: AIChatSummary[] = []
let config: AIConfig | null = null
/** 各个本地 agent 的检测结果（按 agent 编号）：程序在不在、版本和路径。 */
let agentStatus: Record<string, AIAgentInfo> = {}
/** 数据目录 ai-skills 下的用户技能清单。 */
let skillsList: AISkill[] = []
/** 本机检测到、但配置里还没添加的本地 agent 类型。 */
let detectedAgents: AIAgentInfo[] = []
const AGENT_KIND_LABEL: Record<string, string> = { claude: 'Claude Code', codex: 'Codex', gemini: 'Gemini CLI' }
/** 面板现在看着的那段对话记在这里：面板关了再开、页面重载（重载界面、内存超限）以后还是它。 */
const CHAT_KEY = 'msgclient.aiChat'
let current = localStorage.getItem(CHAT_KEY) || ''
/** 输入框里打到一半的话：面板关了再开还在。 */
let draftText = ''

const ensure = (id: string): AiLive => {
  let l = lives.get(id)
  if (!l) {
    l = { msgs: null, busy: false, model: '', done: 0, problem: '', stopped: false, notes: [], approvals: [], in: 0, out: 0, reasoning: '', scope: 'low', compacted: false }
    lives.set(id, l)
  }
  return l
}

/** changed 说现状变了：合一批再通知订阅的。面板没开着、或者节拍暂停时不起定时器、不重画。 */
const changed = () => {
  version++
  if (!panelOpen || listeners.size === 0) return
  const cadence = useStore.getState().uiCadence
  if (cadence === 'paused') return
  if (flushTimer) return
  flushTimer = window.setTimeout(() => {
    flushTimer = 0
    for (const f of listeners) f()
  }, cadence === 'active' ? FLUSH_MS : UI_SLOW_MS)
}

/** clearAiCaches 面板关掉时把内存里的缓存全放掉（待审批的卡片、当前对话编号和草稿留着）。 */
function clearAiCaches() {
  if (flushTimer) {
    window.clearTimeout(flushTimer)
    flushTimer = 0
  }
  lives.clear()
  loaded.clear()
  loading.clear()
  seenDone.clear()
  chatList = []
  config = null
  agentStatus = {}
  skillsList = []
  detectedAgents = []
  agentStatusAt = 0
  agentStatusBusy = false
  agentScanAt = 0
  agentScanBusy = false
  eventsSkipped = false
}

/** setApprovals 记下一段对话待用户点同意的卡片（面板关着/看着别的对话时也要能重新看到）。 */
function setPendingApproval(chat: string, a: AiApproval) {
  const cur = pendingApprovals.get(chat) ?? []
  pendingApprovals.set(chat, [...cur.filter((x) => x.id !== a.id), a])
}

/** dropPendingApproval 去掉一段对话里已经处理完的待审批卡片。 */
function dropPendingApproval(chat: string, id: string) {
  const cur = pendingApprovals.get(chat)
  if (!cur) return
  const next = cur.filter((x) => x.id !== id)
  if (next.length > 0) pendingApprovals.set(chat, next)
  else pendingApprovals.delete(chat)
}

const subscribe = (fn: () => void) => {
  listeners.add(fn)
  return () => {
    listeners.delete(fn)
  }
}

const getVersion = () => version

/** useAiLive 订阅一段对话的现状：合批以后有变化就重画。 */
function useAiLive(id: string): AiLive {
  useSyncExternalStore(subscribe, getVersion, getVersion)
  return ensure(id)
}

/** apply 处理桌面端报来的一件事，记进那段对话的现状里。只换动过的那一块和那一条消息。
 *  面板没开着、或者事件不是现在看着的那段对话时，不往内存里攒消息（重新打开/切回来时取全貌）；
 *  只有等用户点同意的卡片很小，始终记着。节拍暂停时也不处理，回到前台再重取。 */
function apply(ev: AIEvent) {
  if (!ev.chat) return
  // 事件里没带的序号按 0 算（只有用到序号的那几种才带着）
  const at = ev.msg ?? 0
  const ix = ev.index ?? 0
  if (ev.kind === 'approval') {
    setPendingApproval(ev.chat, { id: ev.approval ?? '', text: ev.text ?? '', msg: at, index: ix })
  } else if (ev.kind === 'approval_end') {
    dropPendingApproval(ev.chat, ev.approval ?? '')
  }
  if (panelOpen && (ev.kind === 'title' || ev.kind === 'done') && ev.chat !== activeChat) void loadChats()
  if (!panelOpen || ev.chat !== activeChat) return
  if (useStore.getState().uiCadence === 'paused') {
    if (ev.kind !== 'approval' && ev.kind !== 'approval_end') eventsSkipped = true
    return
  }
  const st = ensure(ev.chat)
  const msg = () => (st.msgs ? st.msgs[at] : undefined)
  const put = (m: AIMessage) => {
    ;(st.msgs ??= [])[at] = m
  }
  switch (ev.kind) {
    case 'start':
      put({ role: 'assistant', blocks: [], stop: '' })
      st.busy = true
      break
    case 'text':
    case 'reasoning': {
      const m = msg()
      if (!m || ix < 0) break
      const blocks = m.blocks ?? []
      const cur = blocks[ix]
      const next = blocks.slice()
      next[ix] = cur && cur.type === ev.kind ? { ...cur, text: cur.text + (ev.text ?? '') } : { ...emptyBlock(ev.kind), text: ev.text ?? '' }
      put({ ...m, blocks: next })
      break
    }
    case 'sync':
      if (ev.message) put(ev.message)
      break
    case 'tool':
    case 'tool_end': {
      const m = msg()
      if (!m || !ev.block) break
      const blocks = m.blocks ?? []
      let at2 = ix >= 0 && blocks[ix] ? ix : -1
      // 序号对不上（中间隔了还没到的块）就按编号找，再找不到接在最后
      if (at2 < 0 && ev.block.id) at2 = blocks.findIndex((b) => !!b.id && b.id === ev.block!.id)
      if (at2 < 0) at2 = blocks.length
      const next = blocks.slice()
      next[at2] = ev.block
      put({ ...m, blocks: next })
      break
    }
    case 'approval':
      st.approvals = pendingApprovals.get(ev.chat) ?? []
      break
    case 'approval_end':
      st.approvals = st.approvals.filter((a) => a.id !== ev.approval)
      break
    case 'notice':
      st.notes = [...st.notes, ev.text ?? ''].slice(-20)
      break
    case 'usage':
      st.in = ev.in ?? 0
      st.out = ev.out ?? 0
      break
    case 'done':
      st.busy = false
      st.done++
      st.problem = ev.text ?? ''
      st.stopped = !!ev.stopped
      break
    case 'title':
      // 会话标题由 AI 起好了：刷新一遍对话清单（上面已经按“面板开着”调过一次）
      break
  }
  changed()
}

let bound = false
/** bind 把桌面端的事件接到 apply 上：整个程序只接一次（回答在后台出，面板关着的时候也要收）。 */
const bind = () => {
  if (bound) return
  bound = true
  onEvent<AIEvent>('ai:event', apply)
}

/** load 取一段对话的全貌。replace 为真时以取回来的为准（一轮结束以后用它盖掉流出来的那一截），
 *  只留下比它还靠后的（取的过程中又开始了一轮）；不然界面手上有的那几条留着。 */
function load(id: string, replace: boolean): Promise<void> {
  if (replace) return fetchChat(id, true)
  let running = loading.get(id)
  if (!running) {
    running = fetchChat(id, false)
    const p = running
    running.finally(() => {
      if (loading.get(id) === p) loading.delete(id)
    })
    loading.set(id, running)
  }
  return running
}

async function fetchChat(id: string, replace: boolean): Promise<void> {
  const gen = panelGen
  const st = ensure(id)
  const seen = st.done
  const got = await svc.AIChatGet(id)
  // 取的过程中面板关掉了（或者关了又重开）：旧结果不写进已经清掉的缓存
  if (gen !== panelGen || !panelOpen) return
  const msgs = (got.msgs ?? []).slice()
  st.msgs?.forEach((m, i) => {
    if (m && (!replace || i >= msgs.length)) msgs[i] = m
  })
  st.msgs = msgs
  st.model = got.model
  st.reasoning = got.reasoning || ''
  st.scope = got.autoScope || 'low'
  st.compacted = !!got.compacted
  st.approvals = (pendingApprovals.get(id) ?? []).slice()
  // 取的这一路上这一轮已经结束了：以“结束了”为准
  // 取的这一路上这一段开始了新一轮（用户紧接着又问了一句）：忙着不忙着以界面手上的为准，取回来的“不忙”不把它清掉
  st.busy = st.busy || (!!got.busy && st.done === seen)
  loaded.add(id)
  changed()
}

const loadChats = () => {
  const gen = panelGen
  return svc
    .AIChats()
    .then((list) => {
      if (gen !== panelGen || !panelOpen) return
      chatList = list ?? []
      changed()
    })
    .catch(() => undefined)
}

/** 上一次检查已配置 Agent 状态的时间和是否正在检查：要跑 --version，一分钟内不重复起进程。 */
let agentStatusAt = 0
let agentStatusBusy = false
/** checkAgentStatus 检查配置里的每个本地 agent（程序在不在、版本和路径），结果记到 agentStatus。
 *  force 为假时一分钟内只查一次；换设置或手动重新扫描时传 true。 */
const checkAgentStatus = (cfg: AIConfig, force = false) => {
  const list = cfg.agents ?? []
  if (list.length === 0) {
    agentStatus = {}
    agentStatusAt = Date.now()
    changed()
    return
  }
  if (agentStatusBusy) return
  const now = Date.now()
  if (!force && now - agentStatusAt < 60_000) return
  const gen = panelGen
  agentStatusBusy = true
  agentStatusAt = now
  void Promise.all(
    list.map((a) =>
      svc
        .AIAgentCheck(a)
        .then((info) => [a.id, info] as const)
        .catch(() => null),
    ),
  )
    .then((rows) => {
      if (gen !== panelGen || !panelOpen) return
      const next: Record<string, AIAgentInfo> = {}
      for (const row of rows) if (row) next[row[0]] = row[1]
      agentStatus = next
    })
    .catch(() => {
      if (gen === panelGen) agentStatusAt = 0
    })
    .finally(() => {
      if (gen !== panelGen) return
      agentStatusBusy = false
      changed()
    })
}

/** 上一次扫描本机 Agent 的时间（毫秒）和是否正在扫描：扫描要跑几次 --version，菜单打开时一分钟内不重复跑。 */
let agentScanAt = 0
let agentScanBusy = false
/** scanDetectedAgents 扫描本机装了哪些还没添加的 Agent；force 为假时一分钟内只扫一次。 */
const scanDetectedAgents = (cfg: AIConfig, force = false) => {
  if (agentScanBusy) return
  const now = Date.now()
  if (!force && now - agentScanAt < 60_000) return
  const gen = panelGen
  agentScanBusy = true
  agentScanAt = now
  changed()
  void svc
    .AIAgentsDetect()
    .then((list) => {
      if (gen !== panelGen || !panelOpen) return
      const configured = new Set((cfg.agents ?? []).map((a) => a.kind))
      detectedAgents = (list ?? []).filter((x) => x.found && !configured.has(x.kind))
    })
    .catch(() => {
      if (gen === panelGen) agentScanAt = 0
    })
    .finally(() => {
      if (gen !== panelGen) return
      agentScanBusy = false
      changed()
    })
}

/** loadConfig 取配置；checkAgents 为真时顺便检查本地 agent 的状态和用户技能清单。 */
const loadConfig = (checkAgents = false) => {
  const gen = panelGen
  return svc
    .AIConfigGet()
    .then((cfg) => {
      if (gen !== panelGen || !panelOpen) return
      config = cfg
      changed()
      if (checkAgents) {
        checkAgentStatus(cfg, true)
        void svc
          .AISkills()
          .then((list) => {
            if (gen !== panelGen || !panelOpen) return
            skillsList = list ?? []
            changed()
          })
          .catch(() => undefined)
        scanDetectedAgents(cfg, true)
      }
    })
    .catch(() => undefined)
}

/** emptyBlock 是一块空白的消息块（字段都带着，和桌面端的一致）。 */
function emptyBlock(type: string): AIBlock {
  return { type, text: '', id: '', name: '', args: '', result: '', isError: false, mime: '', data: '' }
}

/** 自动批准的范围（照着 Motty 的三档）：不超过它的操作自动执行，其余仍问用户。 */
const SCOPE_OPTIONS = [
  { value: 'low', label: '低风险', desc: '只读检查自动执行，改动类操作先确认。' },
  { value: 'medium', label: '中风险', desc: '只读检查和打开连接、加订阅自动执行；发消息仍先确认。' },
  { value: 'high', label: '高风险', desc: '打开连接、订阅和发消息都自动执行，不再逐条确认。' },
]
const scopeName = (v: string) => SCOPE_OPTIONS.find((o) => o.value === v)?.label ?? '低风险'

/** 一条消息最多带几个附件，以及文本、图片单个文件的大小上限（和 Motty 一样）。 */
const AI_ATTACH_MAX = 6
const AI_TEXT_MAX = 4 * 1024 * 1024
const AI_IMAGE_MAX = 3.5 * 1024 * 1024
/** 模型目录多久算过期：进入供应商清单时过期或从没拉过才自动拉一次（24 小时），不每次开菜单都发请求。 */
const AI_MODEL_TTL = 24 * 60 * 60 * 1000
/** 粘贴进来的文字超过这么多字就当成一个文本附件，不塞进输入框。 */
const AI_PASTE_TEXT_MIN = 2000

/** 能发给模型看的图片类型。 */
const IMAGE_MIME: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
}

/** imageMimeOf 说一个文件是不是能发的图片，是的话给出它的 MIME。 */
function imageMimeOf(f: File): string {
  const t = (f.type || '').toLowerCase()
  if (Object.values(IMAGE_MIME).includes(t)) return t
  const ext = (f.name.split('.').pop() || '').toLowerCase()
  return IMAGE_MIME[ext] || ''
}

/** 一个还在输入框里、没发出去的附件。图片另存一份 preview（data URL）用来画缩略图。 */
interface AiAttachItem {
  id: string
  name: string
  size: number
  kind: 'text' | 'image'
  mime?: string
  text?: string
  data?: string
  preview?: string
  lines?: number
}
let attachSeq = 0
const bytesText = (n: number) => (n >= 1024 * 1024 ? (n / 1024 / 1024).toFixed(1) + ' MB' : n >= 1024 ? Math.round(n / 1024) + ' KB' : n + ' B')

/** readDataUrl 把一个图片文件读成 data URL。 */
function readDataUrl(f: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader()
    r.onload = () => resolve(String(r.result || ''))
    r.onerror = () => reject(r.error || new Error('读取失败'))
    r.readAsDataURL(f)
  })
}

/** firstLine 取第一行，长了加省略号：工具卡上的一句摘要。 */
function firstLine(text: string | undefined, max: number): string {
  const line = (text ?? '').split('\n')[0].trim()
  return line.length > max ? line.slice(0, max) + '…' : line
}

/** ReasonBlock 是一段思考：正在往外流的时候展开着，流完自己收起来（点一下可以再看）。 */
const ReasonBlock = memo(function ReasonBlock({ text, live }: { text: string; live: boolean }) {
  const [toggled, setToggled] = useState<boolean | null>(null)
  const open = toggled ?? live
  return (
    <div className={'ai-reason' + (open ? ' is-open' : '')}>
      <button type="button" className="ai-reason-head" onClick={() => setToggled(!open)}>
        <Icon name={open ? 'fold' : 'unfold'} size={13} />
        {live ? '思考中…' : '思考过程'}
      </button>
      {open && <div className="ai-reason-body">{text}</div>}
    </div>
  )
})

/** ToolCard 是一张工具卡：用了什么工具、带的是什么参数、结果是什么。live 是它还在跑；ask 是它正等用户点同意。 */
const ToolCard = memo(function ToolCard({ block, live, ask }: { block: AIBlock; live: boolean; ask: boolean }) {
  const [open, setOpen] = useState(false)
  const has = block.result !== undefined
  const failed = !!block.isError
  return (
    <div className={'ai-tool' + (failed ? ' is-error' : '') + (ask ? ' is-ask' : '')} data-tool={block.id || block.name}>
      <button type="button" className="ai-tool-head" onClick={() => setOpen((o) => !o)} title={block.args}>
        <Icon name={live ? 'timer' : failed ? 'warn' : 'check'} size={13} />
        <span className="ai-tool-name">{block.name}</span>
        <span className="ai-tool-brief">{firstLine(block.args, 90)}</span>
        <span className="ai-tool-state">{ask ? '等你同意' : live ? '运行中' : failed ? '失败' : has ? '完成' : ''}</span>
      </button>
      {open && (
        <div className="ai-tool-body">
          {block.args && <pre className="ai-tool-args">{block.args}</pre>}
          {has && <pre className={'ai-tool-result' + (failed ? ' is-error' : '')}>{block.result.length > 6000 ? block.result.slice(0, 6000) + '\n…' : block.result}</pre>}
        </div>
      )}
    </div>
  )
})

/** Message 是对话里的一条：用户的那一句（靠右的一块），或者一条回答（文字、思考、工具卡）。live 是它是最后一条并且还在出；
 *  askKey 是这条里等着点同意的工具卡的序号（逗号隔开）。 */
const Message = memo(function Message({ msg, live, askKey }: { msg: AIMessage; live: boolean; askKey: string }) {
  if (msg.role === 'user') {
    const parts = msg.blocks ?? []
    return (
      <div className="ai-msg is-user" data-role="user">
        <div className="ai-bubble">
          {parts.map((b, i) => {
            if (b.type === 'image') {
              return <img key={i} className="ai-bubble-img" src={`data:${b.mime || 'image/png'};base64,${b.data ?? ''}`} alt={b.name || '图片'} title={b.name} />
            }
            if (b.type === 'file') {
              return (
                <span key={i} className="ai-file-chip" title={b.name}>
                  <Icon name="file" size={12} />
                  <span className="ai-file-name">{b.name}</span>
                </span>
              )
            }
            if (b.type === 'text') return <div key={i} className="ai-bubble-text">{b.text}</div>
            return null
          })}
        </div>
      </div>
    )
  }
  const blocks = msg.blocks ?? []
  const ask = askKey ? askKey.split(',').map(Number) : []
  return (
    <div className="ai-msg is-ai" data-role="assistant">
      {blocks.length === 0 && live && <div className="ai-wait">正在想…</div>}
      {blocks.map((b, i) => {
        const last = live && i === blocks.length - 1
        switch (b.type) {
          case 'reasoning':
            return <ReasonBlock key={i} text={b.text ?? ''} live={last} />
          case 'tool':
            return <ToolCard key={i} block={b} live={last && b.result === undefined} ask={ask.includes(i)} />
          default:
            return (
              <div key={i} className={'ai-text' + (last ? ' is-live' : '')}>
                <AiMarkdown text={b.text ?? ''} />
              </div>
            )
        }
      })}
      {msg.stop === 'length' && <div className="ai-note">回答到了长度的上限，后面被截掉了：让它“接着说”可以要后面的部分。</div>}
      {msg.stop === 'refusal' && <div className="ai-note">模型没有回答这一句。</div>}
    </div>
  )
})

interface HistoryProps {
  current: string
  onPick: (id: string) => void
  onDelete: (id: string) => void
  onNew: () => void
}

/** History 是面板上的“历史对话”：点开是清单，最近用过的在前面。 */
function History({ current, onPick, onDelete, onNew }: HistoryProps) {
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  useDismiss(ref, open, () => setOpen(false))
  const now = Date.now()
  return (
    <div className="anchor pop-right" ref={ref}>
      <IconButton icon="history" title="历史对话" data-pop-toggle onClick={() => setOpen((o) => !o)} />
      {open && (
        <div className="popover ai-history" data-pop="ai-history">
          <div className="ai-hist-head">
            <span className="ai-hist-head-title">
              <Icon name="history" size={13} />
              历史对话
            </span>
            <Button
              icon="plus"
              onClick={() => {
                setOpen(false)
                onNew()
              }}
            >
              新建会话
            </Button>
          </div>
          {chatList.length === 0 && <div className="muted small ai-hist-empty">还没有聊过</div>}
          {chatList.map((c) => (
            <div
              key={c.id}
              className={'ai-hist-row' + (c.id === current ? ' is-active' : '')}
              data-chat-row={c.id}
              onClick={() => {
                onPick(c.id)
                setOpen(false)
              }}
            >
              <div className="ai-hist-main">
                <span className="ai-hist-title">{c.title || '新对话'}</span>
                <span className="muted small">
                  {fmtAgo(c.at, now)} · {c.count} 条 · {modelLabel(config, c.model)}
                </span>
              </div>
              <IconButton
                icon="trash"
                title="删除这段对话"
                onClick={(e) => {
                  e.stopPropagation()
                  onDelete(c.id)
                }}
              />
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

/** ChipOption 是输入框下面那排胶囊菜单里的一项；sub 是下一级清单（供应商进去列它的所有模型）。
 *  heading 是一项分组标题（不可选）；onPin/pinned 用于固定模型；subRefresh/subNote 是二级清单顶部刷新和说明；
 *  onSubOpen 是进入二级时调用（供应商进去时自动拉模型清单）。 */
interface ChipOption {
  value: string
  label: string
  desc?: string
  count?: number
  sub?: ChipOption[]
  /** 下一级清单最下面那个手填框（供应商/本地 agent 可以填任意模型名）。 */
  custom?: { placeholder: string; onPick: (v: string) => void }
  heading?: boolean
  vision?: boolean
  pinned?: boolean
  onPin?: () => void
  subRefresh?: () => void
  subBusy?: boolean
  subNote?: string
  onSubOpen?: () => void
}

/** CHIP_SHOW_MAX 是菜单一次画多少项：供应商的模型清单可能有几百个，其余的靠筛选框缩小。 */
const CHIP_SHOW_MAX = 200

/** ComposerChip 是消息输入框下面的胶囊按钮（模型、思考水平、批准范围）：点开是往上弹的菜单，
 *  带 sub 的项点进去是下一级清单，顶上能按关键字筛选。 */
function ComposerChip({
  icon,
  label,
  title,
  value,
  options,
  warn,
  right,
  footer,
  disabled,
  onPick,
  onOpen,
  openSignal,
}: {
  icon: string
  label: string
  title: string
  value: string
  options: ChipOption[]
  warn?: boolean
  right?: boolean
  disabled?: boolean
  footer?: { label: string; onClick: () => void; extra?: { title: string; onClick: () => void; busy?: boolean } }
  onPick: (v: string) => void
  onOpen?: () => void
  openSignal?: number
}) {
  const [open, setOpen] = useState(false)
  const [subValue, setSubValue] = useState('')
  // 二级清单每次都从最新的 options 里找，刷新模型清单以后列表和状态跟着更新
  const sub = subValue ? (options.find((o) => o.value === subValue && o.sub) ?? null) : null
  const [query, setQuery] = useState('')
  const [customText, setCustomText] = useState('')
  const ref = useRef<HTMLDivElement>(null)
  useDismiss(ref, open, () => setOpen(false))
  const seenSignal = useRef(openSignal ?? 0)
  /** parentFor 找包含这个取值的二级菜单（当前供应商/Agent），方便打开时直接进到那一层。 */
  const parentFor = (v: string): ChipOption | undefined => options.find((o) => !!o.sub && (o.value === v || o.sub.some((x) => x.value === v)))
  // 外面要求打开菜单（例如“换模型”按钮）：直接进当前供应商/Agent 的二级清单
  useEffect(() => {
    const n = openSignal ?? 0
    if (n > 0 && n !== seenSignal.current) {
      seenSignal.current = n
      if (disabled) return
      const parent = parentFor(value)
      setSubValue(parent?.value ?? '')
      setQuery('')
      setOpen(true)
      parent?.onSubOpen?.()
    }
  }, [openSignal])
  // 收起或者换了一级：清掉筛选词和手填框；收起时也回到第一级
  useEffect(() => {
    setQuery('')
    setCustomText('')
    if (!open) setSubValue('')
  }, [open, subValue])
  const list = sub ? sub.sub ?? [] : options
  const custom = sub?.custom
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
  // 搜索时只留能对上的可选模型，分组标题不参与；没输入时原样显示（含标题）
  const selectable = list.filter((o) => !o.heading)
  const matched = words.length
    ? selectable.filter((o) => words.every((w) => (o.label + ' ' + (o.desc ?? '')).toLowerCase().includes(w)))
    : list
  const shown = matched.slice(0, CHIP_SHOW_MAX)
  const showSearch = !!sub || selectable.length > 6
  const isOn = (o: ChipOption, top: boolean) => !o.heading && (o.value === value || (top && (o.sub?.some((x) => x.value === value) ?? false)))
  const closeAll = () => {
    setOpen(false)
    setSubValue('')
  }
  const enterSub = (o: ChipOption) => {
    setQuery('')
    setSubValue(o.value)
    o.onSubOpen?.()
  }
  const toggle = () => {
    if (disabled) return
    setQuery('')
    const next = !open
    // 没有固定的/最近的模型时，打开就直接进当前供应商/Agent 的二级，换模型少点一次；
    // 有固定/最近时停在顶层，方便一键点它们
    const hasQuick = options.some((o) => o.heading && (o.label === '固定的模型' || o.label === '最近使用'))
    const parent = next && !hasQuick ? parentFor(value) : undefined
    setSubValue(parent?.value ?? '')
    if (next) {
      onOpen?.()
      parent?.onSubOpen?.()
    }
    setOpen(next)
  }
  /** pickQuery 处理搜索框回车：先找同名项，再在当前二级里用手填模型名（和 Netcatty 的选择器一致）。 */
  const pickQuery = () => {
    const q = query.trim()
    if (!q) return
    const low = q.toLowerCase()
    const exact = selectable.find((o) => o.label.toLowerCase() === low || o.value.toLowerCase() === low)
    if (exact) {
      if (exact.sub) {
        enterSub(exact)
        return
      }
      closeAll()
      onPick(exact.value)
      return
    }
    if (sub?.custom) {
      closeAll()
      sub.custom.onPick(q)
      return
    }
    const first = shown.find((o) => !o.heading)
    if (first && !first.sub) {
      closeAll()
      onPick(first.value)
    }
  }
  const qText = query.trim()
  const customRow = !!sub?.custom && !!qText && !selectable.some((o) => o.label.toLowerCase() === qText.toLowerCase())
  return (
    <div className={'ai-chip-wrap' + (right ? ' is-right' : '')} ref={ref}>
      <button type="button" className={'ai-chip' + (open ? ' is-open' : '') + (warn ? ' is-warn' : '')} title={title} disabled={disabled} onClick={toggle}>
        <Icon name={icon} size={13} />
        <span className="ai-chip-label">{label}</span>
        <Icon name="chevronDown" size={12} />
      </button>
      {open && (
        <div className="ai-chip-menu" role="menu">
          {sub && (
            <div className="ai-chip-menu-head">
              <button type="button" className="ai-chip-back" title="返回上一级" onClick={() => setSubValue('')}>
                <Icon name="arrowLeft" size={13} />
              </button>
              <span className="ai-chip-menu-title" title={sub.label}>
                {sub.label}
              </span>
              {sub.subRefresh && (
                <button type="button" className="ai-chip-refresh" title="刷新模型清单" disabled={sub.subBusy} onClick={sub.subRefresh}>
                  <Icon name="refresh" size={13} />
                </button>
              )}
              <span className="ai-chip-menu-count">{selectable.length}</span>
            </div>
          )}
          {showSearch && (
            <label className="ai-chip-search">
              <Icon name="search" size={12} />
              <input
                autoFocus={!!sub}
                value={query}
                placeholder={sub ? `筛选 ${selectable.length} 个模型…（回车用输入的名字）` : '筛选…'}
                spellCheck={false}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                    e.preventDefault()
                    pickQuery()
                  }
                }}
              />
              {query && (
                <button type="button" className="ai-chip-search-x" title="清空" onClick={() => setQuery('')}>
                  <Icon name="close" size={11} />
                </button>
              )}
            </label>
          )}
          {sub?.subNote && <div className="ai-chip-note muted small">{sub.subNote}</div>}
          <div className="ai-chip-list">
            {customRow && sub?.custom && (
              <button
                type="button"
                className="ai-chip-item ai-chip-use-custom"
                title={`不在清单里，按自定义模型名使用：${qText}`}
                onClick={() => {
                  const v = qText
                  setCustomText('')
                  closeAll()
                  sub.custom?.onPick(v)
                }}
              >
                <span className="ai-chip-check">
                  <Icon name="plus" size={12} />
                </span>
                <span className="ai-chip-item-main">
                  <span className="ai-chip-item-label">使用「{qText}」</span>
                  <span className="ai-chip-item-desc">不在清单里，按自定义模型名使用</span>
                </span>
              </button>
            )}
            {shown.filter((o) => !o.heading).length === 0 && !customRow && (
              <div className="ai-chip-empty muted small">
                {selectable.length === 0 ? (sub ? '还没有模型清单：点右上角刷新，或者在下面手填模型名' : '没有可选项') : '没有匹配的模型'}
              </div>
            )}
            {shown.map((o, i) => {
              if (o.heading) {
                return (
                  <div key={'h-' + o.label + '-' + i} className="ai-chip-heading">
                    {o.label}
                  </div>
                )
              }
              const on = isOn(o, !sub)
              return (
                // 固定/最近里的默认取值（provider:<编号>、agent:<编号>）和顶层供应商/Agent 行取值相同，
                // key 再加一层级和序号，避免同级 key 撞车后切二级时留下上一级的行
                <div key={(sub ? 's' : 't') + i + ':' + o.value} className={'ai-chip-row' + (on ? ' is-on' : '')}>
                  <button
                    type="button"
                    className={'ai-chip-item' + (on ? ' is-on' : '')}
                    title={o.desc}
                    onClick={() => {
                      if (o.sub) {
                        enterSub(o)
                        return
                      }
                      closeAll()
                      onPick(o.value)
                    }}
                  >
                    <span className="ai-chip-check">{on && <Icon name="check" size={13} />}</span>
                    <span className="ai-chip-item-main">
                      <span className="ai-chip-item-label">{o.label}</span>
                      {o.desc && <span className="ai-chip-item-desc">{o.desc}</span>}
                    </span>
                    {o.vision && (
                      <span className="ai-chip-vision" title="支持图片输入">
                        <Icon name="image" size={11} />
                      </span>
                    )}
                    {o.sub ? (
                      <span className="ai-chip-more">
                        {typeof o.count === 'number' && o.count > 0 && <span className="ai-chip-count">{o.count}</span>}
                        <Icon name="chevronRight" size={12} />
                      </span>
                    ) : null}
                  </button>
                  {o.onPin && (
                    <button
                      type="button"
                      className={'ai-chip-pin' + (o.pinned ? ' is-on' : '')}
                      title={o.pinned ? '取消固定' : '固定这个模型'}
                      onClick={(e) => {
                        e.stopPropagation()
                        o.onPin?.()
                      }}
                    >
                      <Icon name="star" size={12} />
                    </button>
                  )}
                </div>
              )
            })}
            {matched.length > shown.length && <div className="ai-chip-empty muted small">还有 {matched.length - shown.length} 个，输入关键字缩小范围</div>}
          </div>
          {custom && (
            <div className="ai-chip-custom">
              <input
                className="ai-chip-custom-input"
                value={customText}
                placeholder={custom.placeholder}
                spellCheck={false}
                onChange={(e) => setCustomText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                    e.preventDefault()
                    const v = customText.trim()
                    if (!v) return
                    setCustomText('')
                    closeAll()
                    custom.onPick(v)
                  }
                }}
              />
              <button
                type="button"
                className="ai-chip-custom-go"
                disabled={!customText.trim()}
                onClick={() => {
                  const v = customText.trim()
                  if (!v) return
                  setCustomText('')
                  closeAll()
                  custom.onPick(v)
                }}
              >
                使用
              </button>
            </div>
          )}
          {footer && (
            <div className="ai-chip-foot-row">
              <button
                type="button"
                className="ai-chip-manage"
                onClick={() => {
                  closeAll()
                  footer.onClick()
                }}
              >
                <Icon name="gear" size={13} />
                {footer.label}
              </button>
              {footer.extra && (
                <button
                  type="button"
                  className="ai-chip-foot-extra"
                  title={footer.extra.busy ? '正在扫描本机 Agent…' : footer.extra.title}
                  disabled={footer.extra.busy}
                  onClick={footer.extra.onClick}
                >
                  <Icon name="refresh" size={13} />
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  )
}

/** fmtTokens 把词元数写成短的：1200 → 1.2k。 */
function fmtTokens(n: number): string {
  if (n >= 1000000) return (n / 1000000).toFixed(1) + 'M'
  if (n >= 1000) return (n / 1000).toFixed(1) + 'k'
  return String(n)
}

/** ContextMeter 是输入区里的上下文占用：知道窗口大小时画一个小圆环（50% 黄、80% 红），
 *  不知道时只写估算的词元数；点一下把较早的对话压缩成摘要。 */
const ContextMeter = memo(function ContextMeter({
  used,
  contextWindow,
  busy,
  onCompact,
}: {
  used: number
  contextWindow: number
  busy: boolean
  onCompact: () => void
}) {
  if (used <= 0) return null
  const pct = contextWindow > 0 ? Math.min(100, Math.max(0, (used / contextWindow) * 100)) : 0
  const tone = pct >= 80 ? ' is-high' : pct >= 50 ? ' is-mid' : ''
  const label = contextWindow > 0 ? `${fmtTokens(used)} / ${fmtTokens(contextWindow)}` : `约 ${fmtTokens(used)}`
  const title =
    (contextWindow > 0 ? `上下文使用量：${fmtNum(used)} / ${fmtNum(contextWindow)} 个词元（约 ${pct.toFixed(0)}%）` : `上下文约 ${fmtNum(used)} 个词元`) +
    '。点击把较早的对话压缩成摘要'
  return (
    <button type="button" className={'ai-ctx' + tone} title={title} disabled={busy} onClick={onCompact}>
      {contextWindow > 0 ? (
        <svg className="ai-ctx-ring" width="16" height="16" viewBox="0 0 28 28" aria-hidden="true">
          <circle cx="14" cy="14" r="10" fill="none" stroke="currentColor" strokeOpacity="0.18" strokeWidth="4" />
          <circle
            cx="14"
            cy="14"
            r="10"
            fill="none"
            stroke="currentColor"
            strokeWidth="4"
            strokeLinecap="round"
            strokeDasharray={`${(2 * Math.PI * 10).toFixed(2)}`}
            strokeDashoffset={`${(2 * Math.PI * 10 * (1 - pct / 100)).toFixed(2)}`}
            transform="rotate(-90 14 14)"
          />
        </svg>
      ) : (
        <Icon name="layers" size={12} />
      )}
      <span>{label}</span>
    </button>
  )
})

/** AI_W_KEY 是 AI 面板的宽度记在本机的键；AI_W_MIN 是最窄能拖到多少。 */
const AI_W_KEY = 'msgclient.aiPanelW'
const AI_W_MIN = 320
/** aiWMax 是 AI 面板最宽能拖到多少：左边给主区域留 280 像素（面板右边还有 6 像素的缝）。 */
const aiWMax = () => Math.max(AI_W_MIN, window.innerWidth - 286)

/** loadAiWidth 读记下来的面板宽度，没记过（或者记的不是数）就给 null，用默认的 480。 */
function loadAiWidth(): number | null {
  try {
    const n = Number(localStorage.getItem(AI_W_KEY))
    return Number.isFinite(n) && n > 0 ? n : null
  } catch {
    return null
  }
}

/** AiPanel 是 AI 助手的面板：上面选模型和历史对话，中间是对话，下面是输入框。 */
export function AiPanel() {
  const setAiOpen = useStore((s) => s.setAiOpen)
  const openAiSettings = useStore((s) => s.openAiSettings)
  const stamp = useStore((s) => s.aiConfigStamp)
  const connections = useStore((s) => s.connections)
  const activeTab = useStore((s) => s.activeTab)
  const cadence = useStore((s) => s.uiCadence)
  const toast = useStore((s) => s.toast)
  const [chatId, setChatId] = useState(current)
  const live = useAiLive(chatId || PENDING)
  const [draft, setDraft] = useState(draftText)
  const [attach, setAttach] = useState<AiAttachItem[]>([])
  const attachRef = useRef<AiAttachItem[]>([])
  const [attachNote, setAttachNote] = useState('')
  const [dragOver, setDragOver] = useState(false)
  const fileRef = useRef<HTMLInputElement>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const panelRef = useRef<HTMLElement>(null)
  const stick = useRef(true)
  // 固定/最近用过的模型（本机记着）
  const [prefs, setPrefs] = useState<AiModelPrefs>(() => loadModelPrefs())
  // 正在拉模型清单的供应商（按供应商编号）、拉清单报的错（按供应商编号）
  const [modelBusy, setModelBusy] = useState<Record<string, boolean>>({})
  const modelFetching = useRef<Record<string, boolean>>({})
  const [modelErr, setModelErr] = useState<Record<string, string>>({})
  // 外面点“换模型”时加一，模型胶囊收到就打开菜单
  const [openModelSignal, setOpenModelSignal] = useState(0)
  const [compacting, setCompacting] = useState(false)
  const [slashDismissed, setSlashDismissed] = useState(false)
  // 面板的宽度（2026-12-21 用户：ai 联调宽度要可调整）：拖左缘改，记在本机；没拖过跟着默认的 480
  const [aiW, setAiW] = useState<number | null>(() => loadAiWidth())
  useLayoutEffect(() => {
    const root = document.documentElement
    if (aiW) root.style.setProperty('--ai-w-set', `${aiW}px`)
    else root.style.removeProperty('--ai-w-set')
  }, [aiW])
  /** onResize 按住面板左缘往左拖变宽、往右拖变窄。途中直接改根上的宽度变量，松手才记进本机（免得整块跟着重画）。 */
  const onResize = (e: ReactMouseEvent<HTMLElement>) => {
    const panel = panelRef.current
    if (!panel) return
    e.preventDefault()
    const startX = e.clientX
    const startW = panel.getBoundingClientRect().width
    const root = document.documentElement
    let w = startW
    document.body.dataset.splitting = '1'
    const move = (ev: MouseEvent) => {
      w = Math.round(Math.min(aiWMax(), Math.max(AI_W_MIN, startW + (startX - ev.clientX))))
      root.style.setProperty('--ai-w-set', `${w}px`)
    }
    const up = () => {
      document.removeEventListener('mousemove', move)
      document.removeEventListener('mouseup', up)
      delete document.body.dataset.splitting
      setAiW(w)
      try {
        localStorage.setItem(AI_W_KEY, String(w))
      } catch {
        // 记不下就算了，这一次拖动照常生效
      }
    }
    document.addEventListener('mousemove', move)
    document.addEventListener('mouseup', up)
  }
  /** resetW 双击左缘的把手：宽度回到默认的 480，记下的也清掉。 */
  const resetW = () => {
    try {
      localStorage.removeItem(AI_W_KEY)
    } catch {
      // 记不下就算了
    }
    setAiW(null)
  }
  // 用户问的时候正看着的连接和主题：新建的空白页签里没有连接
  const connId = activeTab && !activeTab.startsWith('new:') ? activeTab : ''
  const conn = connections.find((c) => c.id === connId)
  const topic = useStore((s) => (connId ? (s.resumeTopic[connId] ?? '') : ''))

  /** resetComposer 清掉输入框里的草稿和附件，并把输入框缩回一行、放回焦点。 */
  const resetComposer = () => {
    draftText = ''
    setDraft('')
    attachRef.current = []
    setAttach([])
    setAttachNote('')
    stick.current = true
    const el = inputRef.current
    if (el) {
      el.style.height = 'auto'
      el.focus()
    }
  }

  /** show 让面板看着一段对话，并记下来（面板关了再开、页面重载以后还是它）。换对话时清掉上一段的草稿和附件，
   *  并把上一段对话在内存里的消息放掉（回答在桌面端照常继续，切回来再取全貌）。 */
  const show = (id: string) => {
    const prev = chatId || PENDING
    current = id
    if (id) localStorage.setItem(CHAT_KEY, id)
    else localStorage.removeItem(CHAT_KEY)
    if (prev !== id && prev !== '') {
      lives.delete(prev)
      loaded.delete(prev)
      seenDone.delete(prev)
    }
    activeChat = id || PENDING
    resetComposer()
    setChatId(id)
  }

  /** newChat 新建一段空白会话。当前本来就是没说过话的空白会话时直接清空输入区，
   *  不再另建一段；范围、思考恢复到默认。正在回答的旧会话留在后台继续。 */
  const newChat = () => {
    const cur = chatId && loaded.has(chatId) ? lives.get(chatId) : undefined
    const used = !!cur?.busy || (cur?.msgs ?? []).some((m) => !!m && (m.role === 'user' || (m.blocks ?? []).length > 0))
    if (chatId && loaded.has(chatId) && !used) {
      resetComposer()
      const st = ensure(chatId)
      if (st.scope && st.scope !== 'low') {
        st.scope = 'low'
        changed()
        void svc.AISetAutoScope(chatId, 'low').catch(() => undefined)
      }
      const p = parseModelChoice(st.model || config?.settings.model || '')
      const wantReason = p.kind === 'agent' ? (config?.settings.agentReasoning?.[p.id] ?? '') : ''
      if (st.reasoning !== wantReason) {
        st.reasoning = wantReason
        changed()
        void svc.AISetReasoning(chatId, wantReason).catch(() => undefined)
      }
      if (scrollRef.current) scrollRef.current.scrollTop = 0
      return
    }
    resetComposer()
    svc
      .AIChatNew()
      .then((s) => show(s.id))
      .catch((e) => toast(errMsg(e), 'error'))
  }

  // 第一次打开：还没有对话就建一段空的（说过话以前不落盘）；面板关掉时把内存里的对话缓存放掉
  useEffect(() => {
    panelGen++
    const gen = panelGen
    panelOpen = true
    activeChat = chatId || PENDING
    eventsSkipped = false
    if (!current) void newChat()
    bind()
    return () => {
      if (panelGen !== gen) return
      panelGen++
      panelOpen = false
      activeChat = ''
      clearAiCaches()
      // 桌面端也把不用的 AI 工具（外部 MCP 的连接和工具清单、技能缓存、读进内存的对话）放掉：
      // 用的概率小，不常驻内存；下次打开或提问时再重新连上、从文件读回
      void svc.AIRelease().catch(() => undefined)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // 节拍暂停时跳过的流式事件：回到前台（active）重新取当前对话的全貌和对话清单，再通知界面重画
  useEffect(() => {
    if (cadence !== 'active' || !panelOpen) return
    if (eventsSkipped) {
      eventsSkipped = false
      if (chatId) void load(chatId, true).catch(() => undefined)
      void loadChats()
    }
    changed()
  }, [cadence, chatId])

  // 配置和清单：打开的时候取一次，设置存过了再取（顺便检查本地 agent 状态和用户技能）
  useEffect(() => {
    void loadConfig(true)
    void loadChats()
  }, [stamp])

  // 换了一段对话：取它的全貌（界面手上有的几条留着）。它已经不在了（记着的这一段被清掉）就换一段新的
  useEffect(() => {
    if (!chatId) return
    load(chatId, false).catch(() => {
      if (current === chatId) {
        show('')
        void newChat()
      }
    })
  }, [chatId])

  // 这一轮结束了：用桌面端存下来的全貌盖掉流出来的那一截，清单里的标题、条数也要更新
  const done = live.done
  useEffect(() => {
    if (!chatId || done <= (seenDone.get(chatId) ?? 0)) return
    seenDone.set(chatId, done)
    void load(chatId, true).catch(() => undefined)
    void loadChats()
  }, [chatId, done])

  const msgs = live.msgs ?? []
  // 有空洞的数组：最后一条是最后一个有内容的
  let lastIdx = -1
  for (let i = 0; i < msgs.length; i++) if (msgs[i]) lastIdx = i

  // 停在底部的时候新内容来了跟着往下走
  useLayoutEffect(() => {
    const el = scrollRef.current
    if (el && stick.current) el.scrollTop = el.scrollHeight
  })

  // 有事等用户点同意：一定让人看见
  const approvals = live.approvals
  useEffect(() => {
    if (approvals.length > 0 && scrollRef.current) scrollRef.current.scrollTop = scrollRef.current.scrollHeight
  }, [approvals.length])

  const onScroll = () => {
    const el = scrollRef.current
    if (el) stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < STICK_PX
  }

  /** 拉一次某个供应商的模型清单：存进配置以后重新读配置，二级清单跟着更新。同一家正在拉时不重复发。 */
  const refreshModels = async (p: AIProvider) => {
    if (modelFetching.current[p.id]) return
    modelFetching.current[p.id] = true
    setModelBusy((m) => ({ ...m, [p.id]: true }))
    setModelErr((m) => ({ ...m, [p.id]: '' }))
    try {
      await svc.AIModels(p.id)
      await loadConfig(false)
    } catch (e) {
      setModelErr((m) => ({ ...m, [p.id]: errMsg(e) }))
    } finally {
      delete modelFetching.current[p.id]
      setModelBusy((m) => {
        const next = { ...m }
        delete next[p.id]
        return next
      })
    }
  }
  /** maybeFetchModels 在进入供应商模型清单时按上次成功时间决定要不要自动拉一次：
   *  从没拉过（modelsAt 为 0）或者已经过期才拉，平时直接用手上的清单，不额外发请求。 */
  const maybeFetchModels = (p: AIProvider) => {
    if (modelFetching.current[p.id]) return
    if ((p.modelsAt ?? 0) > 0 && Date.now() - (p.modelsAt ?? 0) < AI_MODEL_TTL) return
    void refreshModels(p)
  }
  /** rescanAgents 手动重新扫描本机装了哪些还没添加的 Agent（设置页也会自动扫一次）。 */
  const rescanAgents = () => {
    if (!config) return
    checkAgentStatus(config, true)
    scanDetectedAgents(config, true)
  }
  /** addDetectedAgent 把本机检测到、还没添加的 agent 一键添成一条（程序按类型去找），添完直接选中它。 */
  const addDetectedAgent = async (kind: string) => {
    const name = AGENT_KIND_LABEL[kind] ?? kind
    try {
      const id = await svc.AIAgentSave({ id: '', name, kind, program: '', args: [], model: '', models: [], env: [], configDir: '', strict: false, sandbox: '', disabled: false })
      toast(`已经添加本地 agent「${name}」`)
      await loadConfig(true)
      if (id) await pickModel(agentModelValue(id, ''))
    } catch (e) {
      toast(errMsg(e), 'error')
    }
  }
  /** 固定/取消固定一个模型。 */
  const togglePin = (v: string) => {
    setPrefs((prev) => {
      const next = withPinned(prev, v)
      saveModelPrefs(next)
      return next
    })
  }
  const model = live.model || config?.settings.model || ''
  const currentPick = parseModelChoice(model)
  /** 这个保存值还找不找得到（供应商或 agent 没删）。 */
  const valueExists = (v: string): boolean => {
    const pick = parseModelChoice(v)
    if (pick.kind === 'provider') return (config?.providers ?? []).some((p) => p.id === pick.id)
    if (pick.kind === 'agent') return (config?.agents ?? []).some((a) => a.id === pick.id)
    return false
  }
  /** 固定的/最近用过的模型做成一个可选条目（带着固定的星标）。 */
  const prefOption = (v: string, desc: string): ChipOption => ({
    value: v,
    label: modelLabel(config, v),
    desc,
    vision: modelVisionBadge(config, v),
    pinned: prefs.pinned.includes(v),
    onPin: () => togglePin(v),
  })
  const pinnedVals = prefs.pinned.filter((v) => valueExists(v))
  const recentVals = prefs.recent.filter((v) => valueExists(v) && !pinnedVals.includes(v))
  const top: ChipOption[] = []
  if (pinnedVals.length > 0) {
    top.push({ value: '', label: '固定的模型', heading: true })
    for (const v of pinnedVals) top.push(prefOption(v, '固定的模型'))
  }
  if (recentVals.length > 0) {
    top.push({ value: '', label: '最近使用', heading: true })
    for (const v of recentVals) top.push(prefOption(v, '最近使用'))
  }
  if ((config?.providers ?? []).length > 0) top.push({ value: '', label: '模型供应商', heading: true })
  for (const p of config?.providers ?? []) {
    const models = providerModelList(p)
    const currentHere = currentPick.kind === 'provider' && currentPick.id === p.id
    const currentModel = currentHere ? currentPick.model || (p.model || '').trim() : ''
    const showModels = currentHere && currentModel && !models.includes(currentModel) ? [currentModel, ...models] : models
    const sub: ChipOption[] = []
    // “供应商默认”单独一行：保存值是 provider:<编号>，和具体模型 provider:<编号>:<模型> 区分开，
    // 这样当前用的是供应商默认模型时二级里也有勾选（之前没有匹配的项）
    if (p.model) {
      const dv = 'provider:' + p.id
      const dm = p.modelMeta?.[p.model]
      sub.push({
        value: dv,
        label: `供应商默认（${dm?.name && dm.name !== p.model ? dm.name : p.model}）`,
        desc: '用供应商设置里的默认模型',
        vision: modelVisionBadge(config, dv),
        pinned: prefs.pinned.includes(dv),
        onPin: () => togglePin(dv),
      })
    }
    for (const m of showModels) {
      const v = providerModelValue(p.id, m)
      const meta = p.modelMeta?.[m]
      const label = meta?.name && meta.name !== m ? meta.name : m
      const bits: string[] = []
      if (label !== m) bits.push(m)
      if (m === p.model) bits.push('供应商设置里的默认模型')
      if (meta?.contextWindow) bits.push(`上下文 ${fmtTokens(meta.contextWindow)}`)
      sub.push({
        value: v,
        label,
        desc: bits.length ? bits.join(' · ') : undefined,
        vision: modelVisionBadge(config, v),
        pinned: prefs.pinned.includes(v),
        onPin: () => togglePin(v),
      })
    }
    const busy = !!modelBusy[p.id]
    const err = modelErr[p.id]
    const note = busy
      ? '正在拉取模型清单…'
      : err
        ? models.length > 0
          ? `清单共 ${models.length} 个（刷新失败：${err}）`
          : err
        : models.length > 0
          ? `清单共 ${models.length} 个${p.modelsAt ? ' · 上次成功 ' + fmtDateTime(p.modelsAt) : ''}`
          : '还没有模型清单，打开时会自动拉取，也可以点右上角刷新或下面手填'
    const curName = currentModel ? (p.modelMeta?.[currentModel]?.name || currentModel) : ''
    top.push({
      value: 'provider:' + p.id,
      label: p.name,
      desc: currentHere ? `当前：${curName || '未选具体模型'}` : models.length === 0 ? '还没有模型清单' : undefined,
      count: models.length,
      sub,
      custom: {
        placeholder: '手填模型名，回车使用…',
        onPick: (m: string) => void pickModel(providerModelValue(p.id, m)),
      },
      subRefresh: () => void refreshModels(p),
      subBusy: busy,
      subNote: note,
      onSubOpen: () => maybeFetchModels(p),
    })
  }
  const enabledAgents = (config?.agents ?? []).filter((a) => !a.disabled)
  if (enabledAgents.length > 0) top.push({ value: '', label: '本地 Agent', heading: true })
  for (const a of enabledAgents) {
    const currentHere = currentPick.kind === 'agent' && currentPick.id === a.id
    const baseLabel = a.name + '（本地）'
    const hint =
      a.kind === 'claude'
        ? '自带工具已关闭，只通过 MsgClient 的工具查连接和消息'
        : a.kind === 'codex'
          ? '默认只读沙箱，只通过 MsgClient 的工具改现场'
          : a.kind === 'custom'
            ? '自定义命令（不在面板里换模型）'
            : undefined
    if (a.kind === 'custom') {
      const v = 'agent:' + a.id
      const st = agentStatus[a.id]
      top.push({
        value: v,
        label: baseLabel + (a.model ? ' · ' + a.model : ''),
        desc: currentHere ? `当前：${currentPick.model || '默认'}` : st && !st.found ? '没找到程序，到设置里检查路径' : hint,
        vision: modelVisionBadge(config, v),
        pinned: prefs.pinned.includes(v),
        onPin: () => togglePin(v),
      })
      continue
    }
    const models = agentModelList(a)
    const remembered = (config?.settings.agentModels?.[a.id] ?? '').trim()
    const currentModel = currentHere ? currentPick.model || remembered || (a.model || '').trim() : ''
    const curPreset = agentModelPreset(a.kind, currentModel)
    const sub: ChipOption[] = [
      {
        value: agentModelValue(a.id),
        label: '默认模型',
        desc: a.model ? `用 agent 设置里的模型：${a.model}` : '用 agent 自己的默认模型',
      },
    ]
    if (remembered && remembered !== a.model && !models.includes(remembered)) {
      const v = agentModelValue(a.id, remembered)
      sub.push({
        value: v,
        label: remembered,
        desc: '上次用的模型',
        vision: modelVisionBadge(config, v),
        pinned: prefs.pinned.includes(v),
        onPin: () => togglePin(v),
      })
    }
    for (const m of models) {
      const v = agentModelValue(a.id, m)
      const preset = agentModelPreset(a.kind, m)
      const label = preset?.name ?? m
      const bits: string[] = []
      if (label !== m) bits.push(m)
      if (m === a.model) bits.push('agent 设置里的默认模型')
      if (preset?.desc) bits.push(preset.desc)
      if (preset?.defaultLevel) bits.push(`建议思考：${REASONING_LABELS[preset.defaultLevel] ?? preset.defaultLevel}`)
      sub.push({
        value: v,
        label,
        desc: bits.length ? bits.join(' · ') : undefined,
        vision: modelVisionBadge(config, v),
        pinned: prefs.pinned.includes(v),
        onPin: () => togglePin(v),
      })
    }
    const st = agentStatus[a.id]
    const note = !st
      ? undefined
      : !st.found
        ? '没找到程序，到设置里检查路径'
        : st.version
          ? `已找到 ${st.version}`
          : undefined
    const curLabel = curPreset?.name ?? currentModel
    top.push({
      value: 'agent:' + a.id,
      label: baseLabel,
      desc: currentHere ? `当前：${curLabel || '默认模型'}` : st && !st.found ? '没找到程序，到设置里检查路径' : hint,
      count: sub.length,
      sub,
      custom: {
        placeholder: '手填模型名，回车使用…',
        onPick: (m: string) => void pickModel(agentModelValue(a.id, m)),
      },
      subNote: note,
    })
  }
  if (detectedAgents.length > 0) {
    top.push({ value: '', label: '本机检测到但还没添加', heading: true })
    for (const x of detectedAgents) {
      const name = AGENT_KIND_LABEL[x.kind] ?? x.kind
      top.push({
        value: 'detect:' + x.kind,
        label: '添加 ' + name,
        desc: `已安装${x.version ? ' ' + x.version : ''}`,
      })
    }
  }
  const options = top
  // 思考水平按模型或本地 agent 支持的档位列；批准范围对所有模型都生效（本地 agent 的写操作同样先确认）
  const levels = levelsForModel(config, model)
  const providerDefaultReasoning = currentPick.kind === 'provider' ? (config?.providers?.find((p) => p.id === currentPick.id)?.reasoning ?? '') : ''
  const curAgent = currentPick.kind === 'agent' ? config?.agents?.find((a) => a.id === currentPick.id) : undefined
  const curPreset = curAgent ? agentModelPreset(curAgent.kind, currentPick.model || curAgent.model || '') : undefined
  const reasonDefaultHint = providerDefaultReasoning && levels.includes(providerDefaultReasoning)
    ? `（供应商默认：${REASONING_LABELS[providerDefaultReasoning] ?? providerDefaultReasoning}）`
    : curPreset?.defaultLevel && levels.includes(curPreset.defaultLevel)
      ? `（建议：${REASONING_LABELS[curPreset.defaultLevel] ?? curPreset.defaultLevel}）`
      : ''
  const reasonOpts: ChipOption[] =
    levels.length > 0
      ? [
          {
            value: 'default',
            label: '默认',
            desc: '不指定，用模型自己的设定' + reasonDefaultHint,
          },
          ...levels
            .filter((v) => v !== 'default')
            .map((v) => ({ value: v, label: REASONING_LABELS[v] ?? v })),
        ]
      : []
  const curReason = levels.length > 0 ? (live.reasoning && levels.includes(live.reasoning) ? live.reasoning : 'default') : ''
  const scope = live.scope || 'low'

  // 当前选的本地 agent：停用了或者程序没找到都提醒（没检测结果时不乱报）；本地配置不要求登录，不提示登录状态
  const selectedAgent = curAgent
  const selectedStatus = selectedAgent ? agentStatus[selectedAgent.id] : undefined
  const agentWarn = !selectedAgent
    ? ''
    : selectedAgent.disabled
      ? `本地 agent「${selectedAgent.name}」已经停用：到 AI 设置里启用，或者换一个模型`
      : selectedStatus && !selectedStatus.found
        ? `没找到 ${selectedAgent.name} 的程序：到 AI 设置里检查程序路径`
        : ''
  // 带了图片、当前模型却不像支持图片输入的：提醒可以换模型
  const hasImage = attach.some((a) => a.kind === 'image')
  const visionWarn = hasImage && !!model && !modelSupportsVision(config, model)

  // 上下文占用估算：已有消息 + 正在打的字 + 附件里的文本
  const attachTextTokens = attach.reduce((n, a) => n + (a.kind === 'text' ? estimateTextTokens(a.text ?? '') : 0), 0)
  const usedTokens = estimateMessagesTokens(msgs) + estimateTextTokens(draft) + attachTextTokens
  const ctxWindow = contextWindowOf(config, model)

  /** compact 把较早的对话压缩成摘要（/compact 或点上下文占用）。 */
  const compact = async () => {
    if (!chatId || live.busy || compacting) return
    setCompacting(true)
    try {
      await svc.AICompact(chatId)
      await load(chatId, true)
    } catch (e) {
      toast(errMsg(e), 'error')
    } finally {
      setCompacting(false)
    }
  }

  const putAttach = (next: AiAttachItem[]) => {
    attachRef.current = next
    setAttach(next)
  }
  const removeAttach = (id: string) => {
    putAttach(attachRef.current.filter((a) => a.id !== id))
    setAttachNote('')
  }

  /** addFiles 把选中的、拖进来的或者粘贴的文件读进来：图片读成 base64，文本文件读成文字；不认识的、太大的报一句。 */
  const addFiles = async (files: File[]) => {
    const list = Array.from(files)
    if (list.length === 0) return
    let cur = attachRef.current.slice()
    let note = ''
    for (const f of list) {
      if (cur.length >= AI_ATTACH_MAX) {
        note = `一条消息最多添加 ${AI_ATTACH_MAX} 个文件。`
        break
      }
      if (cur.some((a) => a.name === f.name)) continue
      const mime = imageMimeOf(f)
      if (mime) {
        if (f.size > AI_IMAGE_MAX) {
          note = `图片「${f.name}」太大（${bytesText(f.size)}）：最多 3.5 MB。`
          continue
        }
        try {
          const dataUrl = await readDataUrl(f)
          const comma = dataUrl.indexOf(',')
          const data = comma >= 0 ? dataUrl.slice(comma + 1) : ''
          if (!data) {
            note = `图片「${f.name}」读不出来。`
            continue
          }
          cur = [...cur, { id: 'a' + ++attachSeq, name: f.name || '图片', size: f.size, kind: 'image', mime, data, preview: `data:${mime};base64,${data}` }]
          putAttach(cur)
        } catch {
          note = `图片「${f.name}」读不出来。`
        }
        continue
      }
      if (f.size > AI_TEXT_MAX) {
        note = `文件「${f.name}」太大（${bytesText(f.size)}）：文本文件最多 4 MB。`
        continue
      }
      try {
        const text = await f.text()
        if (text.includes('\u0000') || text.includes('\uFFFD')) {
          note = `「${f.name}」不是文本文件，也不是 PNG、JPEG、GIF、WebP、BMP 图片。`
          continue
        }
        cur = [...cur, { id: 'a' + ++attachSeq, name: f.name || '文件', size: f.size, kind: 'text', text, lines: text === '' ? 0 : text.split('\n').length, preview: '' }]
        putAttach(cur)
      } catch {
        note = `文件「${f.name}」读不出来。`
      }
    }
    setAttachNote(note)
  }

  /** addPastedText 把粘贴进来的长文字当成一个文本附件。 */
  const addPastedText = (text: string) => {
    const cur = attachRef.current.slice()
    if (cur.length >= AI_ATTACH_MAX) {
      setAttachNote(`一条消息最多添加 ${AI_ATTACH_MAX} 个文件。`)
      return
    }
    let name = '粘贴的文本.txt'
    for (let n = 2; cur.some((a) => a.name === name); n++) name = `粘贴的文本 ${n}.txt`
    putAttach([...cur, { id: 'a' + ++attachSeq, name, size: text.length, kind: 'text', text, lines: text.split('\n').length, preview: '' }])
    setAttachNote('')
  }

  const onPaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const files = Array.from(e.clipboardData.files ?? [])
    const imgs = files.filter((f) => imageMimeOf(f))
    if (imgs.length > 0) {
      e.preventDefault()
      // 剪贴板里的截图常常没有名字（或者就叫 image.png）：起一个“粘贴的图片”，重名不重复加
      void addFiles(
        imgs.map((f, i) => {
          const mime = imageMimeOf(f) || 'image/png'
          const ext = mime.split('/')[1] === 'jpeg' ? 'jpg' : mime.split('/')[1]
          const name = !f.name || /^image\.\w+$/i.test(f.name) ? `粘贴的图片${imgs.length > 1 ? '-' + (i + 1) : ''}.${ext}` : f.name
          return new File([f], name, { type: mime })
        }),
      )
      return
    }
    const txt = e.clipboardData.getData('text/plain')
    if (txt.length >= AI_PASTE_TEXT_MIN) {
      e.preventDefault()
      addPastedText(txt)
    }
  }

  const onDragOver = (e: DragEvent<HTMLElement>) => {
    if (!Array.from(e.dataTransfer.types).includes('Files')) return
    e.preventDefault()
    e.dataTransfer.dropEffect = 'copy'
    if (!dragOver) setDragOver(true)
  }
  const onDragLeave = (e: DragEvent<HTMLElement>) => {
    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragOver(false)
  }
  const onDrop = (e: DragEvent<HTMLElement>) => {
    if (!e.dataTransfer.files || e.dataTransfer.files.length === 0) return
    e.preventDefault()
    setDragOver(false)
    void addFiles(Array.from(e.dataTransfer.files))
  }

  const pickModel = async (v: string) => {
    const st = ensure(chatId || PENDING)
    const prevPick = parseModelChoice(st.model || model)
    const nextPick = parseModelChoice(v)
    st.model = v
    // 记住最近用过的模型（默认模型也记）；固定的由星标按钮管
    if (nextPick.kind && nextPick.id) {
      setPrefs((prev) => {
        const next = withRecent(prev, v)
        saveModelPrefs(next)
        return next
      })
    }
    // 换了 agent（或者从供应商换到 agent）：思考水平跟这个 agent 上次记住的走；
    // 没记住（或者当前档位新模型不支持）时用内置模型预设的建议档位（和 Netcatty 一致）
    let wantReason = st.reasoning
    if (nextPick.kind === 'agent' && (prevPick.kind !== 'agent' || prevPick.id !== nextPick.id)) {
      wantReason = config?.settings.agentReasoning?.[nextPick.id] ?? ''
    }
    const nextAgent = nextPick.kind === 'agent' ? config?.agents?.find((a) => a.id === nextPick.id) : undefined
    const nextPreset = nextAgent && nextPick.model ? agentModelPreset(nextAgent.kind, nextPick.model) : undefined
    const nextLevels = levelsForModel(config, v)
    if (wantReason && !nextLevels.includes(wantReason)) wantReason = ''
    if (!wantReason && nextPreset?.defaultLevel && nextLevels.includes(nextPreset.defaultLevel)) wantReason = nextPreset.defaultLevel
    let reasonChanged = false
    if (st.reasoning !== wantReason) {
      st.reasoning = wantReason
      reasonChanged = true
      if (config && nextPick.kind === 'agent') {
        const ar = { ...(config.settings.agentReasoning ?? {}) }
        if (wantReason) ar[nextPick.id] = wantReason
        else delete ar[nextPick.id]
        config = { ...config, settings: { ...config.settings, agentReasoning: ar } }
      }
    }
    changed()
    try {
      // 面板里换模型只改这一段对话（或者空白会话的待发选择），不改设置里的默认模型
      if (chatId) {
        // 先设模型再设思考水平：AISetReasoning 会按会话当前模型记到 agentReasoning 上，顺序反了记不到
        await svc.AISetModel(chatId, v, false)
        if (reasonChanged) await svc.AISetReasoning(chatId, wantReason)
      } else if (nextPick.kind === 'agent') {
        await svc.AIRememberAgent(nextPick.id, nextPick.model, st.reasoning)
      }
      // 本地记住“这个 agent 上次用的模型”（不改进设置里的默认模型）
      if (config && nextPick.kind === 'agent') {
        const am = { ...(config.settings.agentModels ?? {}) }
        if (nextPick.model) am[nextPick.id] = nextPick.model
        else delete am[nextPick.id]
        config = { ...config, settings: { ...config.settings, agentModels: am } }
        changed()
      }
    } catch (e) {
      toast(errMsg(e), 'error')
    }
  }

  const pickReasoning = async (v: string) => {
    const st = ensure(chatId || PENDING)
    st.reasoning = v === 'default' ? '' : v
    changed()
    try {
      if (chatId) await svc.AISetReasoning(chatId, st.reasoning)
      else if (currentPick.kind === 'agent') {
        // 空白会话还没落盘：把思考水平和这个 agent 记住的模型一起存进设置
        await svc.AIRememberAgent(currentPick.id, config?.settings.agentModels?.[currentPick.id] ?? '', st.reasoning)
      }
      if (config && currentPick.kind === 'agent') {
        const ar = { ...(config.settings.agentReasoning ?? {}) }
        if (st.reasoning) ar[currentPick.id] = st.reasoning
        else delete ar[currentPick.id]
        config = { ...config, settings: { ...config.settings, agentReasoning: ar } }
        changed()
      }
    } catch (e) {
      toast(errMsg(e), 'error')
    }
  }

  const pickScope = async (v: string) => {
    const st = ensure(chatId || PENDING)
    st.scope = v
    changed()
    try {
      if (chatId) await svc.AISetAutoScope(chatId, v)
    } catch (e) {
      toast(errMsg(e), 'error')
    }
  }

  const send = async (forced?: string) => {
    const text = (forced ?? draft).trim()
    const items = forced === undefined ? attachRef.current.slice() : []
    // /compact：不发给模型，直接把较早的上下文压成摘要
    if (forced === undefined && text === '/compact' && items.length === 0) {
      setDraft('')
      draftText = ''
      setSlashDismissed(true)
      putAttach([])
      setAttachNote('')
      void compact()
      inputRef.current?.focus()
      return
    }
    if ((!text && items.length === 0) || live.busy) return
    if (forced === undefined) {
      setDraft('')
      draftText = ''
      setSlashDismissed(false)
      putAttach([])
      setAttachNote('')
    }
    let id = chatId
    try {
      if (!id) {
        // 空白占位里的选择跟着新对话带过去（不改设置里的默认模型）
        const pend = lives.get(PENDING)
        const s = await svc.AIChatNew()
        id = s.id
        if (pend?.model) await svc.AISetModel(id, pend.model, false)
        if (pend?.reasoning) await svc.AISetReasoning(id, pend.reasoning)
        if (pend?.scope && pend.scope !== 'low') await svc.AISetAutoScope(id, pend.scope)
        lives.delete(PENDING)
        show(s.id)
      }
      if (!loaded.has(id)) await load(id, false)
      const st = ensure(id)
      const list = (st.msgs ??= [])
      const at = list.length
      const blocks: AIBlock[] = []
      if (text) blocks.push({ ...emptyBlock('text'), text })
      for (const a of items) {
        if (a.kind === 'image') blocks.push({ ...emptyBlock('image'), name: a.name, mime: a.mime || 'image/png', data: a.data ?? '' })
        else blocks.push({ ...emptyBlock('file'), name: a.name })
      }
      list[at] = { role: 'user', blocks, stop: '' }
      st.busy = true
      st.problem = ''
      st.stopped = false
      changed()
      stick.current = true
      const payload: AIAttach[] = items.map((a) => ({ name: a.name, kind: a.kind, mime: a.mime ?? '', text: a.text ?? '', data: a.data ?? '' }))
      try {
        await svc.AISend(id, text, connId, topic, payload)
      } catch (e) {
        // 没问出去：把刚才放进去的那一句拿回来
        if (list[at]?.role === 'user') list.splice(at, 1)
        throw e
      }
      void loadChats()
    } catch (e) {
      ensure(id || PENDING).busy = false
      changed()
      if (forced === undefined) {
        setDraft(text)
        draftText = text
        putAttach(items)
      }
      toast(errMsg(e), 'error')
    }
    inputRef.current?.focus()
  }

  const pickChat = (id: string) => {
    if (id === current) {
      stick.current = true
      if (scrollRef.current) scrollRef.current.scrollTop = scrollRef.current.scrollHeight
      return
    }
    show(id)
  }

  const deleteChat = async (id: string) => {
    try {
      await svc.AIChatDelete(id)
    } catch (e) {
      toast(errMsg(e), 'error')
      return
    }
    lives.delete(id)
    loaded.delete(id)
    seenDone.delete(id)
    pendingApprovals.delete(id)
    if (id === current) {
      show('')
      void newChat()
    }
    void loadChats()
  }

  // 输入框里打 /：列出快捷消息、用户技能，以及系统命令 /compact
  interface SlashItem {
    key: string
    label: string
    desc: string
    run: () => void
  }
  const slashOpen = draft.startsWith('/') && !draft.includes('\n') && !draft.includes(' ') && !slashDismissed
  const slashQuery = slashOpen ? draft.slice(1).toLowerCase() : ''
  const slashItems: SlashItem[] = []
  if (slashOpen) {
    const setDraftBoth = (text: string) => {
      setDraft(text)
      draftText = text
      setSlashDismissed(true)
      const el = inputRef.current
      if (el) {
        el.style.height = 'auto'
        el.style.height = Math.min(el.scrollHeight, 160) + 'px'
        el.focus()
      }
    }
    for (const q of config?.settings.quickMessages ?? []) {
      if (slashQuery && !q.slug.includes(slashQuery) && !q.name.toLowerCase().includes(slashQuery)) continue
      slashItems.push({ key: 'qm-' + q.id, label: '/' + q.slug + ' · ' + q.name, desc: q.desc || '快捷消息', run: () => setDraftBoth(q.content) })
    }
    for (const sk of skillsList) {
      if (slashQuery && !sk.slug.toLowerCase().includes(slashQuery) && !sk.name.toLowerCase().includes(slashQuery)) continue
      slashItems.push({ key: 'sk-' + sk.slug, label: '/' + sk.slug + ' · ' + sk.name, desc: sk.desc || '用户技能', run: () => setDraftBoth('/' + sk.slug + ' ') })
    }
    if ('compact'.startsWith(slashQuery)) {
      slashItems.push({
        key: 'compact',
        label: '/compact',
        desc: '把较早的对话压缩成摘要（不丢界面上的消息）',
        run: () => {
          setDraft('')
          draftText = ''
          setSlashDismissed(true)
          void compact()
        },
      })
    }
  }

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (slashOpen && slashItems.length > 0 && slashQuery !== '' && !e.nativeEvent.isComposing) {
      if ((e.key === 'Enter' || e.key === 'Tab') && !e.shiftKey) {
        e.preventDefault()
        slashItems[0].run()
        return
      }
      if (e.key === 'Escape') {
        e.preventDefault()
        setSlashDismissed(true)
        return
      }
    }
    if (slashOpen && e.key === 'Escape' && !e.nativeEvent.isComposing) {
      e.preventDefault()
      setSlashDismissed(true)
      return
    }
    // 只打了一个 / 就按回车：先收起菜单，别把 "/" 发给模型，也别误触第一项
    if (slashOpen && slashQuery === '' && e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && slashItems.length > 0) {
      e.preventDefault()
      setSlashDismissed(true)
      return
    }
    // 回车发出去，Shift+回车换行；输入法正在选字的时候回车不算
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault()
      void send()
    }
  }

  const askKey = (i: number) =>
    live.approvals
      .filter((a) => a.msg === i)
      .map((a) => a.index)
      .join(',')

  const empty = lastIdx < 0
  const hasModel = (config?.providers?.length ?? 0) + (config?.agents?.length ?? 0) > 0
  return (
    <aside className="ai-panel" data-chat={chatId} ref={panelRef} onDragOver={onDragOver} onDragLeave={onDragLeave} onDrop={onDrop}>
      <i className="ai-resize" title="拖动调整 AI 面板的宽度；双击恢复默认" onMouseDown={onResize} onDoubleClick={resetW} />
      {dragOver && (
        <div className="ai-drop">
          <Icon name="paperclip" size={22} />
          <span>松开即添加到消息</span>
        </div>
      )}
      <div className="ai-head">
        <div className="ai-head-group">
          <span className="ai-title">
            <Icon name="sparkles" size={15} />
            AI 助手
          </span>
        </div>
        <div className="ai-head-group ai-head-actions">
          <button type="button" className="ai-new-btn" title="新建一段空白会话" onClick={newChat}>
            <Icon name="plus" size={14} />
            <span>新建会话</span>
          </button>
          <History current={chatId} onPick={pickChat} onDelete={(id) => void deleteChat(id)} onNew={newChat} />
          <IconButton icon="gear" title="AI 助手的设置：供应商、本地 agent、MCP" onClick={openAiSettings} />
          <span className="ai-head-sep" aria-hidden="true" />
          <IconButton icon="close" title="收起" className="is-close" onClick={() => setAiOpen(false)} />
        </div>
      </div>
      <div className={'ai-context' + (conn ? ' is-live' : '')} title={conn ? `${conn.name}  ${topic}` : ''}>
        <Icon name="eye" size={13} />
        {conn ? (
          <span className="ai-context-main">
            <span className="ai-context-label">看着</span>
            <b>{conn.name}</b>
            {topic && <span className="ai-context-topic">{topic}</span>}
          </span>
        ) : (
          <span className="ai-context-main muted">没有打开的连接：要问哪条连接，在话里说出它的名字</span>
        )}
      </div>
      <div className="ai-scroll" ref={scrollRef} onScroll={onScroll}>
        {empty && (
          <div className="ai-empty">
            <div className="ai-empty-icon">
              <Icon name="sparkles" size={24} />
            </div>
            {hasModel ? (
              <>
                <div className="ai-empty-title">有什么可以帮你？</div>
                <div className="ai-empty-sub">问一句连接上的消息，或者让它查主题、查翻译规范。</div>
                <div className="ai-tips">
                  <div className="ai-tips-title">试试这样问</div>
                  <button type="button" className="ai-tip" onClick={() => void send('现在有哪些连接？各自是什么状态？')}>
                    <span>现在有哪些连接？各自是什么状态？</span>
                    <Icon name="chevronRight" size={13} />
                  </button>
                  {conn && (
                    <>
                      <button type="button" className="ai-tip" onClick={() => void send(`列出「${conn.name}」上收到的主题，哪些最活跃？`)}>
                        <span>列出这条连接上最活跃的主题</span>
                        <Icon name="chevronRight" size={13} />
                      </button>
                      <button type="button" className="ai-tip" onClick={() => void send(`挑「${conn.name}」最近的一条消息，按翻译规范讲讲它的含义`)}>
                        <span>最近的一条消息是什么意思？</span>
                        <Icon name="chevronRight" size={13} />
                      </button>
                    </>
                  )}
                </div>
              </>
            ) : (
              <>
                <div className="ai-empty-title">还没有可用的模型</div>
                <div className="ai-empty-sub">先添加一个供应商，或者装好的本地 agent。</div>
                <Button kind="primary" icon="plus" onClick={openAiSettings}>
                  去添加
                </Button>
              </>
            )}
          </div>
        )}
        {/* 一句没出就失败的那条回答不留空白：没有内容的回答只在它还在出的时候画（“正在想…”） */}
        {msgs.map((m, i) => (m && (m.role === 'user' || (m.blocks ?? []).length > 0 || (live.busy && i === lastIdx)) ? <Message key={i} msg={m} live={live.busy && i === lastIdx} askKey={askKey(i)} /> : null))}
        {live.busy && msgs[lastIdx]?.role === 'user' && <div className="ai-msg is-ai"><div className="ai-wait">正在想…</div></div>}
        {live.notes.length > 0 && (
          <div className="ai-notes">
            {live.notes.map((n, i) => (
              <div key={i} className="ai-note">
                {n}
              </div>
            ))}
            <button type="button" className="ai-note-clear" onClick={() => void (ensure(chatId || PENDING).notes = [], changed())}>
              知道了
            </button>
          </div>
        )}
        {approvals.map((a) => (
          <div className="ai-approval" key={a.id} data-approval={a.id}>
            <Icon name="warn" size={16} />
            <div className="ai-approval-body">
              <div className="ai-approval-title">它要动你的连接，同意吗？</div>
              <div className="ai-approval-text">{a.text}</div>
            </div>
            <ApprovalButtons id={a.id} />
          </div>
        ))}
      </div>
      <div className="ai-foot">
        {live.problem && <div className="ai-problem">{live.problem}</div>}
        {live.stopped && <div className="ai-stopped">已经停下，出来的部分留着。</div>}
        {config?.problem && <div className="ai-problem">{config.problem}</div>}
        {agentWarn && (
          <div className="ai-agent-warn" role="status">
            <Icon name="warn" size={13} />
            <span>{agentWarn}</span>
            <button type="button" onClick={openAiSettings}>
              去设置
            </button>
          </div>
        )}
        {visionWarn && (
          <div className="ai-vision-warn" role="status">
            <Icon name="warn" size={13} />
            <span>当前模型可能不支持图片输入，换一个支持视觉的模型更稳。</span>
            <button type="button" onClick={() => setOpenModelSignal((n) => n + 1)}>
              换模型
            </button>
          </div>
        )}
        {attach.length > 0 && (
          <div className="ai-attach-row">
            {attach.map((a) => (
              <span key={a.id} className="ai-attach-chip" title={a.kind === 'image' ? a.name : `${a.name}（${a.lines ?? 0} 行，${bytesText(a.size)}）`}>
                {a.kind === 'image' && a.preview ? <img className="ai-attach-img" src={a.preview} alt={a.name} /> : <Icon name="file" size={12} />}
                <span className="ai-attach-name">{a.name}</span>
                <button type="button" className="ai-attach-x" title="移除" onClick={() => removeAttach(a.id)}>
                  <Icon name="close" size={11} />
                </button>
              </span>
            ))}
          </div>
        )}
        {attachNote && <div className="ai-problem ai-attach-note">{attachNote}</div>}
        <div className="ai-composer-box">
          {slashOpen && slashItems.length > 0 && (
            <div className="ai-slash" role="listbox" aria-label="快捷命令">
              {slashItems.slice(0, 12).map((it, i) => (
                <button
                  key={it.key}
                  type="button"
                  role="option"
                  aria-selected={i === 0}
                  className={'ai-slash-item' + (i === 0 ? ' is-on' : '')}
                  onMouseDown={(e) => {
                    e.preventDefault()
                    it.run()
                  }}
                >
                  <span className="ai-slash-label">{it.label}</span>
                  <span className="ai-slash-desc">{it.desc}</span>
                </button>
              ))}
            </div>
          )}
          <textarea
            ref={inputRef}
            className="input ai-input"
            rows={1}
            placeholder="发消息…（回车发送，Shift+回车换行；/ 看快捷命令）"
            value={draft}
            onChange={(e) => {
              if (e.target.value !== draft) setSlashDismissed(false)
              setDraft(e.target.value)
              draftText = e.target.value
              e.target.style.height = 'auto'
              e.target.style.height = Math.min(e.target.scrollHeight, 160) + 'px'
            }}
            onKeyDown={onKeyDown}
            onPaste={onPaste}
          />
          <div className="ai-composer-row">
            <div className="ai-chips">
              <ComposerChip
                icon="sparkles"
                label={model ? modelLabel(config, model) : '选模型'}
                title="这段对话用哪个模型（每个模型都可以在这里直接换）"
                value={model}
                options={options}
                disabled={live.busy}
                footer={{
                  label: '管理模型和供应商…',
                  onClick: openAiSettings,
                  extra: { title: '重新扫描本机 Agent（看看新装的）', busy: agentScanBusy, onClick: rescanAgents },
                }}
                onOpen={() => {
                  if (!config) return
                  checkAgentStatus(config)
                  scanDetectedAgents(config)
                  if (currentPick.kind === 'provider') {
                    const p = config.providers?.find((x) => x.id === currentPick.id)
                    if (p) maybeFetchModels(p)
                  }
                }}
                openSignal={openModelSignal}
                onPick={(v) => {
                  if (v.startsWith('detect:')) void addDetectedAgent(v.slice(7))
                  else void pickModel(v)
                }}
              />
              <ContextMeter used={usedTokens} contextWindow={ctxWindow} busy={live.busy || compacting} onCompact={() => void compact()} />
              {reasonOpts.length > 0 && (
                <ComposerChip
                  icon="sliders"
                  label={`思考：${REASONING_LABELS[curReason] ?? curReason}`}
                  title="思考水平：调节模型的思考深度与推理预算"
                  value={curReason}
                  options={reasonOpts}
                  disabled={live.busy}
                  onPick={(v) => void pickReasoning(v)}
                />
              )}
              <ComposerChip
                icon="shield"
                label={scopeName(scope)}
                title="批准范围：哪些改动类操作可以自动执行，不用逐条问你（本地 agent 和供应商模型都适用）"
                value={scope}
                options={SCOPE_OPTIONS}
                warn={scope === 'high'}
                disabled={live.busy}
                right
                onPick={(v) => void pickScope(v)}
              />
            </div>
            <div className="ai-composer-actions">
              <IconButton icon="paperclip" title="添加文件或图片（文本文件最多 4 MB，图片最多 3.5 MB，一条消息最多 6 个）" onClick={() => fileRef.current?.click()} />
              {live.busy ? (
                <Button icon="stop" onClick={() => void svc.AIStop(chatId).catch(() => undefined)}>
                  停止
                </Button>
              ) : (
                <Button kind="primary" icon="send" disabled={!draft.trim() && attach.length === 0} onClick={() => void send()}>
                  发送
                </Button>
              )}
            </div>
          </div>
        </div>
        <input
          ref={fileRef}
          type="file"
          multiple
          hidden
          onChange={(e) => {
            const files = Array.from(e.target.files ?? [])
            e.target.value = ''
            void addFiles(files)
          }}
        />
        {(live.in || live.out) ? <div className="ai-meta"><span>上一轮 {fmtNum(live.in)} / {fmtNum(live.out)} 个词元{live.compacted ? ' · 上下文已压缩' : ''}</span></div> : null}
      </div>
    </aside>
  )
}

/** ApprovalButtons 是审批卡片上的“同意 / 拒绝”。点过以后等桌面端把卡片收走，这会儿不能再点。 */
function ApprovalButtons({ id }: { id: string }) {
  const [sent, setSent] = useState(false)
  const answer = (allow: boolean) => {
    setSent(true)
    svc.AIApproval(id, allow).catch(() => {
      setSent(false)
      useStore.getState().toast('没有送到：再点一次', 'error')
    })
  }
  return (
    <div className="ai-approval-btns">
      <Button kind="primary" disabled={sent} onClick={() => answer(true)}>
        同意
      </Button>
      <Button disabled={sent} onClick={() => answer(false)}>
        拒绝
      </Button>
    </div>
  )
}
