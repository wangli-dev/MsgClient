import { Fragment, useEffect, useRef, useState, type ReactNode } from 'react'
import { svc, errMsg } from '../api'
import type { AIAgent, AIAgentInfo, AIConfig, AIFound, AIMCPSetup, AIMcpServer, AIProvider, AIQuickMessage, AISettings as AiSettingsData, AISkill, KVPair } from '../types'
import { useStore } from '../store'
import { REASONING_LABELS, agentModelList, agentModelPreset, agentModelValue, modelLabel, parseModelChoice, providerModelList, providerModelValue, PROVIDER_PRESETS } from '../aiModel'
import { Alert, Button, CopyButton, FormRow, FormSection, KvEditor, SegTabs, Select, Switch, askConfirm } from './ui'

/** 供应商的类型在界面上的名字 */
const KIND_LABEL: Record<string, string> = { openai: 'OpenAI 兼容', anthropic: 'Anthropic', gemini: 'Google Gemini' }
/** 没填接口地址时各自的默认地址，输入框里当占位 */
const BASE_HINT: Record<string, string> = {
  openai: 'https://api.openai.com/v1',
  anthropic: 'https://api.anthropic.com',
  gemini: 'https://generativelanguage.googleapis.com',
}
/** 本地 agent 的类型在界面上的名字 */
const AGENT_LABEL: Record<string, string> = { claude: 'Claude Code', codex: 'Codex', gemini: 'Gemini CLI', custom: '自定义命令' }
/** MODEL_SHOW 是模型清单一次画多少条：好几百个模型全画出来太费，其余的靠过滤框缩小。 */
const MODEL_SHOW = 200

/** 设置页的页签：每组设置占一页，默认停在“模型供应商”（最先要做的事）。 */
type AiTab = 'providers' | 'agents' | 'general' | 'mcp' | 'server'
const AI_TABS: { value: AiTab; label: string }[] = [
  { value: 'providers', label: '模型供应商' },
  { value: 'agents', label: '本地 agent' },
  { value: 'general', label: '通用' },
  { value: 'mcp', label: 'MCP 服务' },
  { value: 'server', label: '工具服务' },
]

/** linesToArr 把多行文字拆成清单：一行一个，空行和两头的空白不要。 */
function linesToArr(text: string): string[] {
  return text
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean)
}

/** arrToLines 是 linesToArr 的反面：清单放回多行文字的输入框。 */
function arrToLines(arr: string[] | null | undefined): string {
  return (arr ?? []).join('\n')
}

/** kvOf 取出填了名字或值的请求头：编辑器里留着没填的空行不存。 */
function kvOf(list: KVPair[] | null | undefined): KVPair[] {
  return (list ?? [])
    .filter((x) => x.key || x.value)
    .map((x) => ({ key: x.key, value: x.value }))
}

interface PickItem {
  id: string
  label: string
}

/** Picker 是“从清单里选一个来编辑”的那一行：下拉选，右边是添加和删除。 */
function Picker({ items, value, onChange, addLabel, onAdd, onDelete }: {
  items: PickItem[]
  value: string
  onChange: (id: string) => void
  addLabel: string
  onAdd: () => void
  onDelete?: () => void
}) {
  const real = value !== '' && items.some((x) => x.id === value)
  return (
    <div className="ai-set-row">
      <div className="ai-set-pick">
        <Select value={value} onChange={onChange} disabled={!items.length}>
          {items.length === 0 && <option value="">还没有添加</option>}
          {items.map((x) => (
            <option key={x.id} value={x.id}>
              {x.label}
            </option>
          ))}
        </Select>
      </div>
      <Button icon="plus" onClick={onAdd}>
        {addLabel}
      </Button>
      {real && onDelete && (
        <Button icon="trash" onClick={onDelete}>
          删除
        </Button>
      )}
    </div>
  )
}

/** SaveRow 是表单最下面的一行：保存和别的操作，出错时把原因写在下面。 */
function SaveRow({ note, children }: { note: string; children: ReactNode }) {
  return (
    <div className="ai-set-row ai-set-foot">
      {children}
      {note ? (
        <Alert kind="error">
          <span className="ai-set-break">{note}</span>
        </Alert>
      ) : null}
    </div>
  )
}

/** GeneralSection 是通用设置：新对话默认用哪个 agent/模型、自动标题、快捷消息、用户 Skills、隐私脱敏。 */
function GeneralSection({ cfg, onSaved }: { cfg: AIConfig; onSaved: () => void }) {
  const toast = useStore((s) => s.toast)
  const [d, setD] = useState<AiSettingsData>(() => ({ ...cfg.settings, quickMessages: cfg.settings.quickMessages ?? [], redactPatterns: cfg.settings.redactPatterns ?? [] }))
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState('')
  const [customModel, setCustomModel] = useState('')
  const [customTitle, setCustomTitle] = useState('')
  const [skills, setSkills] = useState<AISkill[]>([])
  const [skillNote, setSkillNote] = useState('')
  useEffect(() => {
    svc.AISkills().then(
      (list) => setSkills(list ?? []),
      () => setSkills([]),
    )
  }, [])
  const reloadSkills = async () => {
    setSkillNote('')
    try {
      setSkills((await svc.AISkillsReload()) ?? [])
      setSkillNote('已经重新加载')
    } catch (e) {
      setSkillNote(errMsg(e))
    }
  }
  // 默认模型拆成“默认 Agent/供应商”和“这个下面的具体模型”两栏，底层还是保存成一个 model 取值
  const pick = parseModelChoice(d.model)
  const mode = pick.kind === 'agent' ? 'agent:' + pick.id : pick.kind === 'provider' ? 'provider:' + pick.id : ''
  const curProvider = pick.kind === 'provider' ? (cfg.providers ?? []).find((p) => p.id === pick.id) : undefined
  const curAgent = pick.kind === 'agent' ? (cfg.agents ?? []).find((a) => a.id === pick.id) : undefined
  const modes: { value: string; label: string }[] = [
    { value: '', label: '还没选' },
    ...(cfg.providers ?? []).map((p) => ({ value: 'provider:' + p.id, label: '模型供应商：' + p.name })),
    ...(cfg.agents ?? [])
      .filter((a) => !a.disabled)
      .map((a) => ({ value: 'agent:' + a.id, label: '本地 Agent：' + a.name })),
    ...(curAgent?.disabled ? [{ value: 'agent:' + curAgent.id, label: '本地 Agent：' + curAgent.name + '（已停用）' }] : []),
  ]
  const setMode = (m: string) => {
    if (m.startsWith('provider:')) {
      const p = (cfg.providers ?? []).find((x) => x.id === m.slice(9))
      if (p) setD((x) => ({ ...x, model: 'provider:' + p.id }))
      return
    }
    if (m.startsWith('agent:')) {
      const a = (cfg.agents ?? []).find((x) => x.id === m.slice(6))
      if (a) setD((x) => ({ ...x, model: agentModelValue(a.id, x.agentModels?.[a.id] ?? '') }))
      return
    }
    setD((x) => ({ ...x, model: '' }))
  }
  const modelChoices: { value: string; label: string }[] = curProvider
    ? [
        ...(curProvider.model ? [{ value: '', label: `供应商默认（${curProvider.model}）` }] : [{ value: '', label: '供应商默认（还没选模型）' }]),
        ...providerModelList(curProvider)
          .filter((m) => m !== curProvider.model)
          .map((m) => ({ value: m, label: m })),
      ]
    : curAgent
      ? [
          { value: '', label: curAgent.model ? `agent 设置里的模型（${curAgent.model}）` : 'agent 自己的默认模型' },
          ...agentModelList(curAgent)
            .filter((m) => m !== curAgent.model)
            .map((m) => {
              const preset = agentModelPreset(curAgent.kind, m)
              return { value: m, label: preset?.name && preset.name !== m ? `${preset.name}（${m}）` : m }
            }),
        ]
      : []
  const curModelName = pick.model || ''
  const chooseModel = (m: string) => {
    if (curProvider) setD((x) => ({ ...x, model: providerModelValue(curProvider.id, m) }))
    else if (curAgent) setD((x) => ({ ...x, model: agentModelValue(curAgent.id, m) }))
  }
  // 标题模型只接受供应商模型（后端压缩/起标题不会调本地 Agent）：拆成供应商 + 模型两栏，和 Netcatty 一致
  const titlePick = parseModelChoice(d.titleModel ?? '')
  const titleProviderId = titlePick.kind === 'provider' ? titlePick.id : ''
  const titleProvider = (cfg.providers ?? []).find((p) => p.id === titleProviderId)
  const titleModelName = titlePick.kind === 'provider' ? titlePick.model : ''
  const titleChoices = titleProvider ? providerModelList(titleProvider) : []
  const setTitleProvider = (id: string) => setD((x) => ({ ...x, titleModel: id ? 'provider:' + id : '' }))
  const setTitleModel = (m: string) => {
    if (!titleProvider) return
    setD((x) => ({ ...x, titleModel: providerModelValue(titleProvider.id, m) }))
  }
  // Select 直接读 <option> 孩子（不认 Fragment），选项用平铺数组给，否则会把整组选项当成一个
  const titleModelOptions = titleProvider
    ? [
        <option key="deflt" value="">
          {titleProvider.model ? `供应商默认（${titleProvider.model}）` : '供应商默认（还没选模型）'}
        </option>,
        ...titleChoices
          .filter((m) => m !== titleProvider.model)
          .map((m) => (
            <option key={m} value={m}>
              {m}
            </option>
          )),
        ...(titleModelName && !titleChoices.includes(titleModelName)
          ? [
              <option key="cur" value={titleModelName}>
                {titleModelName}
              </option>,
            ]
          : []),
      ]
    : [
        <option key="none" value="">
          {titleModelName ? '先选上面的供应商' : '供应商默认'}
        </option>,
      ]
  const qms = d.quickMessages ?? []
  const setQm = (i: number, k: keyof AIQuickMessage, v: string) =>
    setD((x) => {
      const list = (x.quickMessages ?? []).slice()
      list[i] = { ...list[i], [k]: v }
      return { ...x, quickMessages: list }
    })
  const save = async () => {
    setBusy(true)
    setNote('')
    try {
      // 本地 agent 的默认模型写进设置时，同时更新“按 agent 记住的模型”：选了 agent 自己的默认就清掉记住的
      const agentModels = { ...(cfg.settings.agentModels ?? {}) }
      if (curAgent) {
        if (curModelName) agentModels[curAgent.id] = curModelName
        else delete agentModels[curAgent.id]
      }
      // 只交这一页管的字段：别的页签保存过的、聊天里按 agent 记住的模型都跟着最新的配置走
      const payload: AiSettingsData = {
        ...cfg.settings,
        model: d.model,
        system: d.system,
        titleModel: titlePick.kind === 'provider' ? (d.titleModel ?? '') : '',
        autoTitleOff: !!d.autoTitleOff,
        quickMessages: qms.map((q) => ({ ...q, slug: q.slug.trim().toLowerCase(), name: q.name.trim(), desc: (q.desc ?? '').trim() })),
        redact: !!d.redact,
        redactPrivateIps: !!d.redactPrivateIps,
        redactPatterns: (d.redactPatterns ?? []).map((s) => s.trim()).filter(Boolean),
        agentModels: Object.keys(agentModels).length ? agentModels : undefined,
        agentReasoning: cfg.settings.agentReasoning,
      }
      await svc.AISettingsSave(payload)
      toast('通用设置已经保存')
      onSaved()
    } catch (e) {
      setNote(errMsg(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <>
      <SaveRow note={note}>
        <Button kind="primary" disabled={busy} onClick={() => void save()}>
          保存
        </Button>
      </SaveRow>
      <FormSection title="默认模型" note="新对话默认用哪个 Agent 或模型。对话窗口输入框下面也能直接换模型，那里换的只是那一段对话，这里换的是以后每一段新的对话。">
        <FormRow label="默认 Agent" hint="新对话用模型供应商（直接调接口），还是用某个装在本机的 Agent。">
          <Select value={mode} filter onChange={setMode}>
            {modes.map((m) => (
              <option key={m.value} value={m.value}>
                {m.label}
              </option>
            ))}
          </Select>
        </FormRow>
        <FormRow label="默认模型" hint="上面选的供应商/Agent 下面用哪个模型。下拉里没有的模型名可以手填；本地 Agent 的常用模型可在“本地 agent”页里加。">
          <div className="ai-set-row ai-model-row">
            <Select value={curModelName} disabled={!curProvider && !curAgent} filter onChange={chooseModel}>
              {!curProvider && !curAgent ? <option value="">先选上面的 Agent</option> : null}
              {modelChoices.map((m) => (
                <option key={m.value} value={m.value}>
                  {m.label}
                </option>
              ))}
              {curProvider && curModelName && !modelChoices.some((m) => m.value === curModelName) ? <option value={curModelName}>{curModelName}</option> : null}
              {curAgent && curModelName && !modelChoices.some((m) => m.value === curModelName) ? <option value={curModelName}>{curModelName}</option> : null}
            </Select>
            {curProvider || curAgent ? (
              <>
                <input
                  className="input ai-model-custom"
                  value={customModel}
                  placeholder="或手填模型名"
                  spellCheck={false}
                  onChange={(e) => setCustomModel(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.nativeEvent.isComposing && customModel.trim()) {
                      e.preventDefault()
                      chooseModel(customModel.trim())
                      setCustomModel('')
                    }
                  }}
                />
                <Button
                  disabled={!customModel.trim()}
                  onClick={() => {
                    chooseModel(customModel.trim())
                    setCustomModel('')
                  }}
                >
                  使用
                </Button>
              </>
            ) : null}
          </div>
        </FormRow>
      </FormSection>
      <FormSection title="对话与标题" note="接在 MsgClient 自己的说明后面、每次对话都会带上的额外要求，以及第一轮回答后的会话标题。">
        <FormRow label="另外的要求" hint="让它怎么回答、用哪种语言、重点看什么。">
          <textarea
            className="textarea"
            rows={4}
            value={d.system}
            placeholder="例如：回答尽量短；消息里有不正常的字段时列出主题和原值。"
            onChange={(e) => setD((x) => ({ ...x, system: e.target.value }))}
          />
        </FormRow>
        <FormRow label="会话标题" hint="第一轮正常答完后用供应商模型起一个短标题；你改过的标题不会被替换。本地 Agent 不能用来起标题。">
          <div className="ai-privacy-box">
            <Switch
              checked={!(d.autoTitleOff ?? false)}
              onChange={(on) => setD((x) => ({ ...x, autoTitleOff: !on }))}
              label="自动生成会话标题"
              hint="没有配置可用的供应商模型时自动跳过，仍用第一句话当标题。"
            />
            <div className="ai-set-row ai-model-row">
              <Select value={titleProviderId} filter onChange={setTitleProvider}>
                <option value="">用当前对话的模型</option>
                {(cfg.providers ?? []).map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
                {titleProviderId && !titleProvider ? <option value={titleProviderId}>（供应商已经删了）</option> : null}
              </Select>
              <Select value={titleModelName} disabled={!titleProvider} filter onChange={setTitleModel}>
                {titleModelOptions}
              </Select>
              {titleProvider ? (
                <>
                  <input
                    className="input ai-model-custom"
                    value={customTitle}
                    placeholder="或手填模型名"
                    spellCheck={false}
                    onChange={(e) => setCustomTitle(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && !e.nativeEvent.isComposing && customTitle.trim()) {
                        e.preventDefault()
                        setTitleModel(customTitle.trim())
                        setCustomTitle('')
                      }
                    }}
                  />
                  <Button
                    disabled={!customTitle.trim()}
                    onClick={() => {
                      setTitleModel(customTitle.trim())
                      setCustomTitle('')
                    }}
                  >
                    使用
                  </Button>
                </>
              ) : null}
            </div>
            {d.titleModel && titlePick.kind !== 'provider' ? <span className="muted small">原来选的「{modelLabel(cfg, d.titleModel)}」不能用来起标题，保存后改为跟当前对话的模型。</span> : null}
          </div>
        </FormRow>
      </FormSection>
      <FormSection title="快捷消息" note="输入 / 命令 就出现在输入框的快捷菜单里，选中后把内容填进输入框；也可以直接打 /compact 压缩上下文。">
        <FormRow label="快捷消息">
          <div className="ai-qm-list">
            {qms.map((q, i) => (
              <div className="ai-qm-row" key={q.id || i}>
                <div className="ai-set-row">
                  <input
                    className="input ai-qm-slug mono"
                    value={q.slug}
                    placeholder="命令，如 disk-check"
                    spellCheck={false}
                    onChange={(e) => setQm(i, 'slug', e.target.value)}
                  />
                  <input className="input grow" value={q.name} placeholder="名称" onChange={(e) => setQm(i, 'name', e.target.value)} />
                  <Button
                    icon="trash"
                    title="删除这条快捷消息"
                    onClick={() => setD((x) => ({ ...x, quickMessages: (x.quickMessages ?? []).filter((_, j) => j !== i) }))}
                  >
                    删除
                  </Button>
                </div>
                <input className="input" value={q.desc ?? ''} placeholder="说明（可选）" onChange={(e) => setQm(i, 'desc', e.target.value)} />
                <textarea className="textarea" rows={2} value={q.content} placeholder="选择后要填进输入框的完整内容" onChange={(e) => setQm(i, 'content', e.target.value)} />
              </div>
            ))}
            <Button icon="plus" onClick={() => setD((x) => ({ ...x, quickMessages: [...(x.quickMessages ?? []), { id: '', slug: '', name: '', desc: '', content: '' }] }))}>
              添加快捷消息
            </Button>
          </div>
        </FormRow>
      </FormSection>
      <FormSection title="用户 Skills" note="数据目录 ai-skills 下每个子目录放一个 SKILL.md（开头可用 --- 写 name 和 description）。对话里只带一份轻量索引，写到 /技能名 时才展开正文。">
        <FormRow label="用户 Skills">
          <div className="ai-set-row">
            <Button icon="folder" onClick={() => void svc.AISkillsOpen().catch((e) => setSkillNote(errMsg(e)))}>
              打开 Skills 文件夹
            </Button>
            <Button icon="refresh" onClick={() => void reloadSkills()}>
              重新加载
            </Button>
            <span className="muted small ai-set-break">
              已加载 {skills.length} 个{skills.length > 0 ? '：' + skills.slice(0, 8).map((s) => '/' + s.slug).join('、') + (skills.length > 8 ? '…' : '') : ''}
              {skillNote ? '（' + skillNote + '）' : ''}
            </span>
          </div>
        </FormRow>
      </FormSection>
      <FormSection title="隐私脱敏" note="打开后，发给模型的文字里已知的密钥格式、私钥和自定义正则会换成 [MSG_n] 占位符，模型调用工具前再换回原文；只覆盖 MsgClient 自己交给模型的内容，第三方 Agent 自己读的文件不在范围内。">
        <FormRow label="AI 隐私">
          <div className="ai-privacy-box">
            <Switch checked={!!d.redact} onChange={(on) => setD((x) => ({ ...x, redact: on }))} label="启用文本脱敏" />
            {d.redact ? (
              <>
                <Switch
                  checked={!!d.redactPrivateIps}
                  onChange={(on) => setD((x) => ({ ...x, redactPrivateIps: on }))}
                  label="隐藏私有 IP 地址"
                  hint="10/8、172.16/12、192.168/16、127/8 和本机 IPv6 地址。"
                />
                <textarea
                  className="textarea mono"
                  rows={3}
                  value={(d.redactPatterns ?? []).join('\n')}
                  placeholder="自定义正则，一行一个（例如 [A-Z]{2}\d{6}）"
                  spellCheck={false}
                  onChange={(e) => setD((x) => ({ ...x, redactPatterns: e.target.value.split('\n') }))}
                />
              </>
            ) : null}
          </div>
        </FormRow>
      </FormSection>
    </>
  )
}

/** ModelList 是拉回来的模型清单：跟着输入框打的关键字缩小（几个词用空格隔开，要都能对上），点一行就用它。
 *  清单几百上千条时不画全部，只画前 MODEL_SHOW 条，剩下的提示用关键字缩小。 */
function ModelList({ models, value, onPick }: { models: string[]; value: string; onPick: (m: string) => void }) {
  const [q, setQ] = useState('')
  const words = q.trim().toLowerCase().split(/\s+/).filter(Boolean)
  const shown = words.length
    ? models.filter((m) => {
        const l = m.toLowerCase()
        return words.every((w) => l.includes(w))
      })
    : models
  // 已经选着的那个排在最前面，清单前 200 条里没有它时也看得到“当前”
  const rows = (value && shown.includes(value) ? [value, ...shown.filter((m) => m !== value)] : shown).slice(0, MODEL_SHOW)
  // 模型名里第一个 / 前面的那一段当分组：同一个分组只在头一条前面写一次小标题
  let group = ''
  return (
    <div className="ai-models">
      <div className="ai-models-head">
        <span className="muted small">
          清单 {models.length} 个{words.length ? `，对得上 ${shown.length} 个` : ''}
        </span>
        <input
          className="input ai-models-filter"
          value={q}
          placeholder="输入关键字缩小范围，例如 deepseek"
          spellCheck={false}
          onChange={(e) => setQ(e.target.value)}
        />
      </div>
      <div className="ai-models-list" role="listbox" aria-label="模型清单">
        {rows.map((m) => {
          const i = m.indexOf('/')
          const g = i > 0 ? m.slice(0, i) : ''
          const head = g !== '' && g !== group
          if (head) group = g
          return (
            <Fragment key={m}>
              {head ? <div className="ai-models-group">{g}</div> : null}
              <button
                type="button"
                role="option"
                aria-selected={m === value}
                className={'ai-model' + (m === value ? ' is-on' : '')}
                title={m}
                onClick={() => onPick(m)}
              >
                <span className="ai-model-name mono">{m}</span>
                {m === value ? <span className="ai-model-cur">当前</span> : null}
              </button>
            </Fragment>
          )
        })}
        {shown.length === 0 ? <div className="muted small ai-models-more">没有对得上「{q.trim()}」的模型。</div> : null}
      </div>
      {shown.length > MODEL_SHOW ? (
        <div className="muted small ai-models-more">还有 {shown.length - MODEL_SHOW} 个没有列出来，在上面的框里输入关键字缩小范围。</div>
      ) : null}
    </div>
  )
}

/** ProviderForm 是一个供应商的表单。apiKey 和 clearKey 只在保存那一刻用，见 AIProviderSave。 */
function ProviderForm({ p, onSaved, onNote }: { p: AIProvider; onSaved: (id: string) => void; onNote: (msg: string) => void }) {
  const toast = useStore((s) => s.toast)
  const [d, setD] = useState<AIProvider>({
    ...p,
    headers: p.headers ?? [],
    models: p.models ?? [],
    openaiApi: p.openaiApi ?? '',
    skipTlsVerify: !!p.skipTlsVerify,
    contextWindow: p.contextWindow ?? 0,
    reasoning: p.reasoning ?? '',
  })
  const [key, setKey] = useState('')
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState('')
  const [result, setResult] = useState('')
  // 更多参数（请求字段、词元上限、温度）收起来：已经填过的默认展开
  const [more, setMore] = useState(() => !!(p.extra || p.maxTokens > 0 || p.temperature !== null))
  useEffect(() => {
    // 新加的那一份一存盘表单就重建了，拉清单的那一段接不上新的那一份：清单和元数据跟着外面重新读回来的配置走
    if (p.models?.length) setD((y) => ({ ...y, models: p.models ?? [], modelMeta: p.modelMeta }))
  }, [p.models, p.modelMeta])
  const set = <K extends keyof AIProvider>(k: K, v: AIProvider[K]) => setD((x) => ({ ...x, [k]: v }))
  const payload = (x: AIProvider): AIProvider => ({
    ...x,
    headers: kvOf(x.headers),
    models: x.models?.length ? x.models : [],
    maxTokens: Number(x.maxTokens) || 0,
    temperature: x.temperature === null ? null : Number(x.temperature),
    openaiApi: (x.openaiApi ?? '').trim(),
    skipTlsVerify: !!x.skipTlsVerify,
    contextWindow: Number(x.contextWindow) || 0,
    reasoning: (x.reasoning ?? '').trim(),
  })
  /** persist 把手上这一份写盘。回这个供应商的编号和失败原因（成功时原因是空串）。 */
  const persist = async (x: AIProvider, apiKey: string, clearKey: boolean): Promise<{ id: string; bad: string }> => {
    setBusy(true)
    setNote('')
    try {
      const id = await svc.AIProviderSave(payload(x), apiKey, clearKey)
      setKey('')
      const moved = !!x.id && (x.kind !== p.kind || x.baseUrl.trim() !== p.baseUrl.trim())
      setD((y) => ({ ...y, id, hasApiKey: clearKey ? false : y.hasApiKey || apiKey !== '', ...(moved ? { models: [], modelMeta: undefined } : {}) }))
      onSaved(id)
      return { id, bad: '' }
    } catch (e) {
      return { id: '', bad: errMsg(e) }
    } finally {
      setBusy(false)
    }
  }
  const save = async (x: AIProvider = d) => {
    const r = await persist(x, key, false)
    if (!r.bad) toast(`供应商「${x.name}」已经保存`)
    setNote(r.bad)
  }
  /** pick 从拉到的清单里选一个模型，选了就保存。 */
  const pick = (model: string) => {
    const next = { ...d, model }
    setD(next)
    void save(next)
  }
  /** fetchModels 先存盘再向供应商要模型清单（用的是存下来的密钥），清单跟着这个供应商保存。
   *  新加的那一份一存盘表单就重建了（换了个键）：结果不能写回这一行，交给外面。 */
  const fetchModels = async () => {
    setResult('')
    onNote('')
    const fresh = d.id === ''
    const r = await persist(d, key, false)
    if (r.bad) return setNote(r.bad)
    setBusy(true)
    try {
      const list = await svc.AIModels(r.id)
      // 清单记到手上这一份里：模型框旁边“从拉到的清单里选”的下拉看的是它
      setD((y) => ({ ...y, models: list ?? [] }))
      const said = `拿到 ${list?.length ?? 0} 个模型`
      onSaved(r.id)
      if (fresh) toast(said)
      else setResult(said)
    } catch (e) {
      if (fresh) onNote(errMsg(e))
      else setNote(errMsg(e))
    } finally {
      setBusy(false)
    }
  }
  /** test 先存盘再连一次：拉模型清单，选了模型的还会真问一句。新加的那一份同上。 */
  const test = async () => {
    setResult('')
    onNote('')
    const fresh = d.id === ''
    const r = await persist(d, key, false)
    if (r.bad) return setNote(r.bad)
    setBusy(true)
    try {
      const said = await svc.AITestProvider(r.id)
      if (fresh) toast(said)
      else setResult(said)
    } catch (e) {
      if (fresh) onNote(errMsg(e))
      else setNote(errMsg(e))
    } finally {
      setBusy(false)
    }
  }
  const clearKey = async () => {
    const r = await persist(d, '', true)
    if (!r.bad) toast('密钥已经清除')
    setNote(r.bad)
  }
  return (
    <>
      <SaveRow note={note}>
        <Button kind="primary" disabled={busy} onClick={() => void save()}>
          保存
        </Button>
        <Button disabled={busy} onClick={() => void test()}>
          测试连接
        </Button>
        {result ? <span className="muted small ai-set-break">{result}</span> : null}
      </SaveRow>
      <FormRow label="名称">
        <input className="input grow" value={d.name} placeholder="例如 公司网关" onChange={(e) => set('name', e.target.value)} />
      </FormRow>
      <FormRow label="类型">
        <Select value={d.kind} onChange={(v) => set('kind', v)}>
          {Object.keys(KIND_LABEL).map((k) => (
            <option key={k} value={k}>
              {KIND_LABEL[k]}
            </option>
          ))}
        </Select>
      </FormRow>
      {d.kind === 'openai' ? (
        <FormRow label="接口格式" hint="OpenAI 兼容里用 Chat Completions 还是 Responses；大多数中转站用 Chat Completions，有的网关在 Responses 上缓存命中更高。">
          <Select value={d.openaiApi || 'chat'} onChange={(v) => set('openaiApi', v === 'chat' ? '' : v)}>
            <option value="chat">Chat Completions</option>
            <option value="responses">Responses（/responses）</option>
          </Select>
        </FormRow>
      ) : null}
      <FormRow label="接口地址" hint="留空用默认地址。OpenAI 兼容的地址一般以 /v1 结尾。">
        <input
          className="input grow mono"
          value={d.baseUrl}
          placeholder={BASE_HINT[d.kind] ?? BASE_HINT.openai}
          spellCheck={false}
          onChange={(e) => set('baseUrl', e.target.value)}
        />
      </FormRow>
      <FormRow label="API 密钥" hint={d.hasApiKey ? '已经存过一份。密钥存在系统钥匙串里，不写进配置文件；这里留空就不改它。' : '还没有填。密钥存在系统钥匙串里，不写进配置文件。'}>
        <div className="ai-set-row">
          <input
            type="password"
            className="input grow"
            autoComplete="off"
            spellCheck={false}
            value={key}
            placeholder={d.hasApiKey ? '不填就不改' : '粘贴密钥'}
            onChange={(e) => setKey(e.target.value)}
          />
          {d.hasApiKey ? (
            <Button disabled={busy} onClick={() => void clearKey()}>
              清除密钥
            </Button>
          ) : null}
        </div>
      </FormRow>
      <FormRow label="请求头" hint="随每个请求一起发出去，例如网关要求的识别头。值里可以写 ${'{环境变量名}'}，发请求时换成环境变量的值。">
        <div className="ai-set-kv">
          <KvEditor value={d.headers ?? []} onChange={(v) => set('headers', v)} />
        </div>
      </FormRow>
      <FormRow label="模型" hint={d.models?.length ? '点下面清单里的一行就用它；也可以在上面手填别的名字。' : '要和供应商清单里的名字一模一样。拉不到清单就手填。'}>
        <div className="ai-set-row">
          <input className="input grow" value={d.model} placeholder="填供应商清单里的名字" spellCheck={false} onChange={(e) => set('model', e.target.value)} />
          <Button disabled={busy} onClick={() => void fetchModels()}>
            拉取模型清单
          </Button>
        </div>
        {d.models?.length ? <ModelList models={d.models} value={d.model} onPick={pick} /> : null}
      </FormRow>
      <FormRow label="上下文窗口" hint="单位是词元。0 表示按模型名推断；填了以后对话里会显示上下文占用，用到八成时自动压缩较早的对话。">
        <input
          type="number"
          className="input input-num"
          min={0}
          step={1024}
          value={d.contextWindow ?? 0}
          onChange={(e) => set('contextWindow', Number(e.target.value) || 0)}
        />
      </FormRow>
      <FormRow label="默认思考水平" hint="对话里没有另选思考水平时用这一档；对话里的“思考”胶囊可以单独覆盖。">
        <Select value={d.reasoning || ''} onChange={(v) => set('reasoning', v)}>
          <option value="">不指定（用模型默认）</option>
          {['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].map((v) => (
            <option key={v} value={v}>
              {REASONING_LABELS[v] ?? v}
            </option>
          ))}
        </Select>
      </FormRow>
      <FormRow label="TLS 证书">
        <Switch checked={!!d.skipTlsVerify} onChange={(on) => set('skipTlsVerify', on)} label="跳过 TLS 证书验证" hint="自签名 HTTPS 网关用；开了以后不校验证书，有不安全的风险。" />
      </FormRow>
      <FormRow label="更多参数" hint="一般不用动。网关有额外要求、要限制回答长度或调温度时才展开。">
        <Button disabled={busy} onClick={() => setMore((v) => !v)}>
          {more ? '收起' : '展开'}
        </Button>
      </FormRow>
      {more ? (
        <>
          <FormRow label="另外的请求字段" hint="原样并进每次请求的最外层，要写成一个 JSON 对象，例如网关自己要求的参数。留空就不加。">
            <textarea className="textarea mono" rows={3} value={d.extra} placeholder="{}" spellCheck={false} onChange={(e) => set('extra', e.target.value)} />
          </FormRow>
          <FormRow label="最大输出词元" hint="一次回答最多生成多少词元，0 用供应商的默认值。">
            <input type="number" className="input input-num" min={0} step={256} value={d.maxTokens} onChange={(e) => set('maxTokens', Number(e.target.value) || 0)} />
          </FormRow>
          <FormRow label="温度" hint="0 到 2，留空用供应商的默认值。">
            <input
              type="number"
              className="input input-num"
              min={0}
              max={2}
              step={0.1}
              value={d.temperature ?? ''}
              onChange={(e) => set('temperature', e.target.value === '' ? null : Number(e.target.value))}
            />
          </FormRow>
        </>
      ) : null}
    </>
  )
}

/** FoundRow 是本机已有的一处接口（环境变量或 Claude Code 的设置里找到的）：名称可以改，点“添加”就添成供应商。
 *  已经添过的显示“已添加”和那个供应商的名字，点“查看”跳到它。 */
function FoundRow({ f, provider, busy, onAdopt, onView }: {
  f: AIFound
  provider: AIProvider | null
  busy: boolean
  onAdopt: (name: string) => void
  onView: () => void
}) {
  const [name, setName] = useState(f.name)
  return (
    <div className="ai-set-row ai-found-row" data-found-kind={f.kind} data-found-provider={f.providerId || ''}>
      <span className="ai-found-kind">{KIND_LABEL[f.kind] ?? f.kind}</span>
      {f.providerId ? (
        <>
          <b className="ai-found-name-show">{provider?.name ?? f.name}</b>
          <span className="ai-found-path mono" title={f.baseUrl}>
            {f.baseUrl}
          </span>
          <span className="muted small ai-found-note">已添加</span>
          <Button onClick={onView}>查看</Button>
        </>
      ) : (
        <>
          <input
            className="input ai-found-name"
            value={name}
            placeholder={f.name}
            aria-label="供应商名称"
            title="供应商名称，可以改"
            onChange={(e) => setName(e.target.value)}
          />
          <span className="ai-found-path mono" title={`${f.baseUrl}（在${f.source}里找到的）`}>
            {f.baseUrl}
          </span>
          <span className="muted small ai-found-note" title={f.source}>
            {f.hasKey ? '带密钥' : '没有密钥'}
            {f.model ? ` · 默认模型 ${f.model}` : ''}
          </span>
          <Button disabled={busy} onClick={() => onAdopt(name.trim())}>
            添加
          </Button>
        </>
      )}
    </div>
  )
}

/** ProvidersSection 是模型供应商的清单和正在编辑的那一个。本机已经配好的接口放在最上面，一键添成供应商。 */
function ProvidersSection({ cfg, found, onSaved }: { cfg: AIConfig; found: AIFound[]; onSaved: () => void }) {
  const toast = useStore((s) => s.toast)
  const [note, setNote] = useState('')
  const [busyAdopt, setBusyAdopt] = useState('')
  const providers = cfg.providers ?? []
  const [sel, setSel] = useState(providers[0]?.id ?? '')
  const [fresh, setFresh] = useState<AIProvider | null>(null)
  /** adopt 把找到的一处接口添成供应商：后端直接把密钥放进钥匙串、拉模型清单、选默认模型，这里只把结果说出来。 */
  const adopt = async (f: AIFound, name: string) => {
    setBusyAdopt(f.kind + '|' + f.baseUrl)
    setNote('')
    try {
      const r = await svc.AIProviderAdopt({ ...f, name })
      setFresh(null)
      setSel(r.provider.id)
      onSaved()
      const n = r.provider.models?.length ?? 0
      if (r.note) toast(`添上了「${r.provider.name}」，但${r.note}`, 'error')
      else if (r.provider.model) toast(`添上了「${r.provider.name}」，选了模型 ${r.provider.model}`)
      else if (n > 0) toast(`添上了「${r.provider.name}」，拿到 ${n} 个模型，在下面的清单里点一个`)
      else toast(`添上了「${r.provider.name}」`)
    } catch (e) {
      setNote(errMsg(e))
    } finally {
      setBusyAdopt('')
    }
  }
  const cur = fresh ?? providers.find((p) => p.id === sel) ?? providers[0] ?? null
  const items: PickItem[] = providers.map((p) => ({ id: p.id, label: p.name + ' · ' + (KIND_LABEL[p.kind] ?? p.kind) }))
  if (fresh) items.unshift({ id: '', label: '（新的，还没保存）' })
  const add = () =>
    setFresh({ id: '', name: '', kind: 'openai', baseUrl: '', headers: [], hasApiKey: false, model: '', models: [], maxTokens: 0, temperature: null, extra: '', openaiApi: '', skipTlsVerify: false, contextWindow: 0, reasoning: '' })
  /** addPreset 按常用预设建一份新的供应商表单：填好名字、类型和接口地址，密钥和模型还是自己来。 */
  const addPreset = (name: string) => {
    const pr = PROVIDER_PRESETS.find((x) => x.name === name)
    if (!pr) return
    setNote('')
    setFresh({
      id: '',
      name: pr.name,
      kind: pr.kind,
      baseUrl: pr.baseUrl,
      headers: [],
      hasApiKey: false,
      model: '',
      models: [],
      maxTokens: 0,
      temperature: null,
      extra: '',
      openaiApi: '',
      skipTlsVerify: false,
      contextWindow: 0,
      reasoning: '',
    })
  }
  const remove = async () => {
    if (!cur) return
    if (!(await askConfirm({ title: '删除供应商', body: `「${cur.name}」和它的密钥一起删掉，删了就找不回来。`, ok: '删除', danger: true }))) return
    try {
      await svc.AIProviderDelete(cur.id)
      toast(`供应商「${cur.name}」已经删除`)
      onSaved()
    } catch (e) {
      setNote(errMsg(e))
    }
  }
  return (
    <>
      <FormSection title="添加供应商" note="直接调模型接口的供应商，OpenAI 兼容的网关也算。密钥存在系统钥匙串里；本地或自建网关不填密钥也能用。">
        {found.length > 0 ? (
          <div className="ai-found">
            <div className="ai-found-title">本机已有的接口</div>
            <div className="muted small ai-found-note">
              从程序的环境变量和 Claude Code 的设置里找到的。点“添加”就添成供应商：密钥直接放进系统钥匙串（不经过界面），顺手拉一次模型清单，按那边设的默认选好模型。
            </div>
            {found.map((f) => (
              <FoundRow
                key={f.kind + '|' + f.baseUrl}
                f={f}
                provider={providers.find((x) => x.id === f.providerId) ?? null}
                busy={busyAdopt !== ''}
                onAdopt={(name) => void adopt(f, name)}
                onView={() => {
                  setNote('')
                  setFresh(null)
                  setSel(f.providerId ?? '')
                }}
              />
            ))}
          </div>
        ) : null}
        <FormRow label="常用预设" hint="点一个常见供应商，自动填好名称、类型和接口地址；密钥和模型清单照着下面的表单填。">
          <div className="ai-preset-grid">
            {PROVIDER_PRESETS.map((pr) => (
              <button
                key={pr.name}
                type="button"
                className="ai-preset-btn"
                title={pr.baseUrl + (pr.hint ? ' · ' + pr.hint : '')}
                onClick={() => addPreset(pr.name)}
              >
                <span className="ai-preset-name">{pr.name}</span>
              </button>
            ))}
          </div>
        </FormRow>
        <Picker
          items={items}
          value={cur?.id ?? ''}
          onChange={(id) => {
            setNote('')
            setFresh(null)
            setSel(id)
          }}
          addLabel="添加供应商"
          onAdd={add}
          onDelete={cur && !fresh ? () => void remove() : undefined}
        />
        {note ? <Alert kind="error">{note}</Alert> : null}
      </FormSection>
      {cur ? (
        <FormSection title="供应商设置" note="接口格式、模型清单、上下文窗口和思考水平都只对这个供应商生效。">
          <ProviderForm
            key={cur.id || 'new'}
            p={cur}
            onNote={setNote}
            onSaved={(id) => {
              setFresh(null)
              setSel(id)
              onSaved()
            }}
          />
        </FormSection>
      ) : (
        <FormSection title="供应商设置" note="还没有供应商：从上面选一个常见预设，或者点“添加供应商”自己填。">
          <span className="muted small">添加以后在这里填密钥、拉取模型清单、选默认模型。</span>
        </FormSection>
      )}
    </>
  )
}

/** AgentForm 是一个本地 agent 的表单。 */
function AgentForm({ a, onSaved }: { a: AIAgent; onSaved: (id: string) => void }) {
  const toast = useStore((s) => s.toast)
  const [d, setD] = useState<AIAgent>({ ...a, env: a.env ?? [], models: a.models ?? [], disabled: !!a.disabled })
  const [args, setArgs] = useState(arrToLines(a.args))
  const [env, setEnv] = useState(arrToLines(a.env))
  const [models, setModels] = useState(arrToLines(a.models))
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState('')
  const [checking, setChecking] = useState(false)
  const [checked, setChecked] = useState<AIAgentInfo | null>(null)
  const set = <K extends keyof AIAgent>(k: K, v: AIAgent[K]) => setD((x) => ({ ...x, [k]: v }))
  /** changeKind 换 Agent 类型：程序名还是旧的默认值（空、claude、codex、gemini）时跟着换成新类型，
   *  不然会把旧程序拿去跑新类型的参数（例如 Claude 程序配 Codex 的 -m/exec）。 */
  const changeKind = (v: string) => {
    setChecked(null)
    setD((x) => {
      const p = (x.program || '').trim()
      let program = x.program
      if (v === 'custom') {
        if (p === '' || p === x.kind) program = ''
      } else if (p === '' || p === 'claude' || p === 'codex' || p === 'gemini') {
        program = v
      }
      return { ...x, kind: v, program }
    })
  }
  const save = async () => {
    setBusy(true)
    setNote('')
    try {
      const id = await svc.AIAgentSave({ ...d, args: linesToArr(args), env: linesToArr(env), models: linesToArr(models) })
      toast(`本地 agent「${d.name || AGENT_LABEL[d.kind]}」已经保存`)
      onSaved(id)
    } catch (e) {
      setNote(errMsg(e))
    } finally {
      setBusy(false)
    }
  }
  /** test 检查当前这份设置（不保存）：程序在不在、版本、路径。 */
  const check = async () => {
    setChecking(true)
    setNote('')
    try {
      setChecked(await svc.AIAgentCheck({ ...d, args: linesToArr(args), env: linesToArr(env), models: linesToArr(models) }))
    } catch (e) {
      setNote(errMsg(e))
    } finally {
      setChecking(false)
    }
  }
  const configHint =
    d.kind === 'claude'
      ? '设置 CLAUDE_CONFIG_DIR：指向你 Claude 的配置目录（里面有 settings.json、凭据或本地接口配置）。'
      : d.kind === 'codex'
        ? '设置 CODEX_HOME：指向你 Codex 的配置目录（里面有 auth.json 或本地接口配置）。'
        : d.kind === 'gemini'
          ? 'Gemini CLI 目前没有公认的配置目录环境变量，留空用默认；要改可以写在上面的环境变量里。'
          : '自定义命令不用这一项，直接写在上面的环境变量里。'
  return (
    <>
      <SaveRow note={note}>
        <Button kind="primary" disabled={busy} onClick={() => void save()}>
          保存
        </Button>
        <Button icon="search" disabled={busy || checking} onClick={() => void check()}>
          {checking ? '正在检测…' : '检测这个 Agent'}
        </Button>
        {checked ? (
          <span className="muted small ai-set-break">
            {checked.found
              ? `已找到${checked.version ? ' ' + checked.version : ''}${checked.path ? '（' + checked.path + '）' : ''}`
              : '没找到这个程序：检查程序路径或安装位置'}
          </span>
        ) : null}
      </SaveRow>
      <FormRow label="名称">
        <input className="input grow" value={d.name} placeholder={AGENT_LABEL[d.kind]} onChange={(e) => set('name', e.target.value)} />
      </FormRow>
      <FormRow label="类型">
        <Select value={d.kind} onChange={changeKind}>
          {Object.keys(AGENT_LABEL).map((k) => (
            <option key={k} value={k}>
              {AGENT_LABEL[k]}
            </option>
          ))}
        </Select>
      </FormRow>
      <FormRow label="状态">
        <Switch
          checked={!d.disabled}
          onChange={(on) => set('disabled', !on)}
          label="启用这个 Agent"
          hint="停用后不出现在输入框的模型菜单里；已有对话选到它会提示到设置里启用。"
        />
      </FormRow>
      <FormRow label="程序" hint={d.kind === 'custom' ? '要运行的命令。写在参数的第一行也行。' : '不填就按类型去找（claude、codex、gemini）；装在别的位置时写完整路径。'}>
        <input className="input grow mono" value={d.program} spellCheck={false} onChange={(e) => set('program', e.target.value)} />
      </FormRow>
      <FormRow label="参数" hint="一行一个，按顺序接在命令后面。">
        <textarea className="textarea mono" rows={3} value={args} spellCheck={false} onChange={(e) => setArgs(e.target.value)} />
      </FormRow>
      <FormRow label="模型" hint="留空用这个 agent 自己的默认模型；对话窗口输入框下面也能给这一段对话另选模型。">
        <input className="input grow" value={d.model} spellCheck={false} onChange={(e) => set('model', e.target.value)} />
      </FormRow>
      <FormRow label="常用模型" hint="一行一个（例如 sonnet、opus 或完整模型名）。对话窗口的模型菜单里会列出来；Claude/Codex/Gemini 另外自带常用的内置模型清单，也可以手填。">
        <textarea className="textarea mono" rows={3} value={models} spellCheck={false} onChange={(e) => setModels(e.target.value)} />
      </FormRow>
      <FormRow label="配置目录" hint={configHint}>
        <input
          className="input grow mono"
          value={d.configDir ?? ''}
          disabled={d.kind === 'custom'}
          spellCheck={false}
          placeholder={d.kind === 'claude' ? '~/.claude' : d.kind === 'codex' ? '~/.codex' : ''}
          onChange={(e) => set('configDir', e.target.value)}
        />
      </FormRow>
      <FormRow label="环境变量" hint="一行一个 KEY=VALUE，传给这个 agent 的子进程（例如代理、API 地址）。明文存在 config/ai.json 里。">
        <textarea className="textarea mono" rows={3} value={env} spellCheck={false} onChange={(e) => setEnv(e.target.value)} />
      </FormRow>
      {d.kind === 'codex' ? (
        <FormRow label="沙箱" hint="这是 Codex 自己跑命令、改文件的权限。通过 MsgClient 的工具改连接和发消息不需要放开沙箱，仍按对话的批准范围确认。">
          <Select value={d.sandbox || 'read-only'} onChange={(v) => set('sandbox', v)}>
            <option value="read-only">只读：不能改文件</option>
            <option value="workspace-write">工作目录里可以写</option>
            <option value="danger-full-access">不限制</option>
          </Select>
        </FormRow>
      ) : null}
    </>
  )
}

/** AgentsSection 是本地 agent 的清单、正在编辑的那一个，和“本机装了哪些”。 */
function AgentsSection({ cfg, onSaved }: { cfg: AIConfig; onSaved: () => void }) {
  const [note, setNote] = useState('')
  const agents = cfg.agents ?? []
  const [sel, setSel] = useState(agents[0]?.id ?? '')
  const [fresh, setFresh] = useState<AIAgent | null>(null)
  const [found, setFound] = useState<AIAgentInfo[] | null>(null)
  const [busy, setBusy] = useState(false)
  const cur = fresh ?? agents.find((x) => x.id === sel) ?? agents[0] ?? null
  const items: PickItem[] = agents.map((x) => ({ id: x.id, label: x.name + ' · ' + (AGENT_LABEL[x.kind] ?? x.kind) + (x.disabled ? '（已停用）' : '') }))
  if (fresh) items.unshift({ id: '', label: '（新的，还没保存）' })
  const add = () => setFresh({ id: '', name: '', kind: 'claude', program: '', args: [], model: '', models: [], env: [], configDir: '', strict: false, sandbox: '', disabled: false })
  /** detect 让本机装着的几个 agent 各报一次版本，不调模型。 */
  const detect = async () => {
    setBusy(true)
    setNote('')
    try {
      setFound(await svc.AIAgentsDetect())
    } catch (e) {
      setNote(errMsg(e))
    } finally {
      setBusy(false)
    }
  }
  // 打开“本地 agent”页就先扫一次本机，省得每次还要点按钮
  useEffect(() => {
    void detect()
  }, [])
  /** addFound 把检测到的一个直接添成一条（程序不填：按类型去找）。 */
  const addFound = async (kind: string) => {
    setBusy(true)
    setNote('')
    try {
      await svc.AIAgentSave({ id: '', name: AGENT_LABEL[kind], kind, program: '', args: [], model: '', models: [], env: [], configDir: '', strict: false, sandbox: '', disabled: false })
      onSaved()
    } catch (e) {
      setNote(errMsg(e))
    } finally {
      setBusy(false)
    }
  }
  const remove = async () => {
    if (!cur) return
    if (!(await askConfirm({ title: '删除本地 agent', body: `「${cur.name}」的这份设置删掉。`, ok: '删除', danger: true }))) return
    try {
      await svc.AIAgentDelete(cur.id)
      onSaved()
    } catch (e) {
      setNote(errMsg(e))
    }
  }
  return (
    <>
      <FormSection title="本地 Agent" note="让装在本机的命令行 agent 来回答。Claude Code 自带的读写文件、跑命令工具会关掉，只通过 MsgClient 的 MCP 工具看连接和消息；Codex 默认用只读沙箱。改动连接、订阅、发消息都按对话的批准范围逐条确认，模型用它自己的配置（也可以填固定模型），本地配置直接可用。">
        <Picker
          items={items}
          value={cur?.id ?? ''}
          onChange={(id) => {
            setFresh(null)
            setSel(id)
          }}
          addLabel="添加 agent"
          onAdd={add}
          onDelete={cur && !fresh ? () => void remove() : undefined}
        />
        {cur ? (
          <AgentForm
            key={cur.id || 'new'}
            a={cur}
            onSaved={(id) => {
              setFresh(null)
              setSel(id)
              onSaved()
            }}
          />
        ) : (
          <span className="muted small">还没有添加本地 agent：点上面的“添加 agent”，或者先在下面检测本机装了哪些。</span>
        )}
      </FormSection>
      <FormSection title="本机检测" note="只检查程序在不在和版本；用本地配置、环境变量或配置目录配好就能直接用。">
        <div className="ai-set-row">
          <Button icon="search" disabled={busy} onClick={() => void detect()}>
            {busy ? '正在检测…' : '检测本机装了哪些'}
          </Button>
          {note ? <Alert kind="error">{note}</Alert> : null}
        </div>
        {found ? (
          <div className="ai-set-found">
            {found.map((x) => (
              <span
                key={x.kind}
                className="ai-set-found-item"
                data-agent={x.kind}
                data-found={x.found ? 'yes' : 'no'}
                title={x.found ? `程序：${x.path || '（按名称在 PATH 里找）'}` : ''}
              >
                <span>{AGENT_LABEL[x.kind] ?? x.kind}</span>
                <span className="muted">
                  {x.found ? '已安装' + (x.version ? ' ' + x.version : '') : '没找到'}
                </span>
                {x.found && !agents.some((a) => a.kind === x.kind) ? (
                  <Button disabled={busy} onClick={() => void addFound(x.kind)}>
                    添加
                  </Button>
                ) : null}
              </span>
            ))}
          </div>
        ) : null}
      </FormSection>
    </>
  )
}

/** McpForm 是一个外部 MCP 服务（工具的来源）的表单。 */
function McpForm({ s, onSaved, onNote }: { s: AIMcpServer; onSaved: (id: string) => void; onNote: (msg: string) => void }) {
  const toast = useStore((s2) => s2.toast)
  const [d, setD] = useState<AIMcpServer>({ ...s, args: s.args ?? [], env: s.env ?? [], headers: s.headers ?? [] })
  const [args, setArgs] = useState(arrToLines(s.args))
  const [env, setEnv] = useState(arrToLines(s.env))
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState('')
  const [result, setResult] = useState('')
  const set = <K extends keyof AIMcpServer>(k: K, v: AIMcpServer[K]) => setD((x) => ({ ...x, [k]: v }))
  const payload = (): AIMcpServer => ({ ...d, args: linesToArr(args), env: linesToArr(env), headers: kvOf(d.headers) })
  const save = async (): Promise<string> => {
    setBusy(true)
    setNote('')
    try {
      const id = await svc.AIMcpSave(payload())
      toast(`MCP 服务「${d.name}」已经保存`)
      onSaved(id)
      return id
    } catch (e) {
      setNote(errMsg(e))
      return ''
    } finally {
      setBusy(false)
    }
  }
  /** test 先存盘再连一次，把它给出的工具列出来。新加的那一份一存盘表单就重建了（换了个键）：
   *  结果不能写回这一行，交给外面。 */
  const test = async () => {
    setResult('')
    onNote('')
    const fresh = d.id === ''
    const id = await save()
    if (!id) return
    setBusy(true)
    try {
      const tools = await svc.AIMcpTest(id)
      const said = tools?.length ? `连上了，有 ${tools.length} 个工具：` + tools.join('、') : '连上了，它没有给出工具'
      if (fresh) toast(said)
      else setResult(said)
    } catch (e) {
      if (fresh) onNote(errMsg(e))
      else setNote(errMsg(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <>
      <SaveRow note={note}>
        <Button kind="primary" disabled={busy} onClick={() => void save()}>
          保存
        </Button>
        <Button disabled={busy} onClick={() => void test()}>
          测试连接
        </Button>
        {result ? <span className="muted small ai-set-break">{result}</span> : null}
      </SaveRow>
      <FormRow label="名称">
        <input className="input grow" value={d.name} placeholder="留空就用地址或命令" onChange={(e) => set('name', e.target.value)} />
      </FormRow>
      <FormRow label="地址" hint="MCP 的 Streamable HTTP 或 SSE 地址，http:// 或 https:// 开头。走网络的服务填这里。">
        <input className="input grow mono" value={d.url} placeholder="https://…/mcp" spellCheck={false} onChange={(e) => set('url', e.target.value)} />
      </FormRow>
      <FormRow label="或命令" hint="在本机启动的服务：要运行的程序。和地址二选一。">
        <input className="input grow mono" value={d.command} placeholder="npx、uvx 或程序的全路径" spellCheck={false} onChange={(e) => set('command', e.target.value)} />
      </FormRow>
      <FormRow label="参数" hint="一行一个，按顺序接在命令后面。">
        <textarea className="textarea mono" rows={3} value={args} spellCheck={false} onChange={(e) => setArgs(e.target.value)} />
      </FormRow>
      <FormRow label="环境变量" hint="一行一个，写成 KEY=VALUE。值里可以写 ${'{环境变量名}'}。原样存进配置文件 ai.json，不加密。">
        <textarea className="textarea mono" rows={3} value={env} spellCheck={false} onChange={(e) => setEnv(e.target.value)} />
      </FormRow>
      <FormRow label="请求头" hint="地址那一路用的请求头，例如 Authorization。">
        <div className="ai-set-kv">
          <KvEditor value={d.headers ?? []} onChange={(v) => set('headers', v)} />
        </div>
      </FormRow>
      <Switch checked={d.disabled} onChange={(on) => set('disabled', on)} label="停用这个服务" hint="停用的不连接，它的工具也不给模型。" />
    </>
  )
}

/** McpSection 是外部 MCP 服务的清单和正在编辑的那一个。 */
function McpSection({ cfg, onSaved }: { cfg: AIConfig; onSaved: () => void }) {
  const toast = useStore((s) => s.toast)
  const [note, setNote] = useState('')
  const servers = cfg.mcp ?? []
  const [sel, setSel] = useState(servers[0]?.id ?? '')
  const [fresh, setFresh] = useState<AIMcpServer | null>(null)
  const cur = fresh ?? servers.find((x) => x.id === sel) ?? servers[0] ?? null
  const items: PickItem[] = servers.map((x) => ({ id: x.id, label: x.name + (x.disabled ? '（停用）' : '') }))
  if (fresh) items.unshift({ id: '', label: '（新的，还没保存）' })
  const add = () => setFresh({ id: '', name: '', url: '', command: '', args: [], env: [], headers: [], disabled: false })
  const remove = async () => {
    if (!cur) return
    if (!(await askConfirm({ title: '删除 MCP 服务', body: `「${cur.name}」删掉，它给出的工具不再给模型。`, ok: '删除', danger: true }))) return
    try {
      await svc.AIMcpDelete(cur.id)
      toast(`MCP 服务「${cur.name}」已经删除`)
      onSaved()
    } catch (e) {
      setNote(errMsg(e))
    }
  }
  return (
    <FormSection title="外部 MCP 服务" note="给模型添工具：接上别的 MCP 服务，它给出的工具在对话里可以直接用。没有标成只读的工具，模型要用时先问你。">
      <Picker
        items={items}
        value={cur?.id ?? ''}
        onChange={(id) => {
          setFresh(null)
          setSel(id)
        }}
        addLabel="添加服务"
        onAdd={add}
        onDelete={cur && !fresh ? () => void remove() : undefined}
      />
      {note ? <Alert kind="error">{note}</Alert> : null}
      {cur ? (
        <McpForm
          key={cur.id || 'new'}
          s={cur}
          onNote={setNote}
          onSaved={(id) => {
            setFresh(null)
            setSel(id)
            onSaved()
          }}
        />
      ) : null}
    </FormSection>
  )
}

/** ServerSection 是反过来的那一路：把这里的工具开成 MCP 服务，让别的程序（本地 agent、别的 AI 工具）来用。 */
function ServerSection({ cfg, setup, onSaved }: { cfg: AIConfig; setup: AIMCPSetup | null; onSaved: () => void }) {
  const toast = useStore((s) => s.toast)
  const [d, setD] = useState<AiSettingsData>({ ...cfg.settings })
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState('')
  const [said, setSaid] = useState('')
  const save = async () => {
    setBusy(true)
    setNote('')
    setSaid('')
    try {
      // 只交这一页管的字段：通用页保存过的（默认模型、另外的要求）跟着最新的配置走
      await svc.AISettingsSave({ ...cfg.settings, mcpServer: d.mcpServer, mcpAccess: d.mcpAccess })
      toast('工具服务的设置已经保存')
      onSaved()
    } catch (e) {
      setNote(errMsg(e))
    } finally {
      setBusy(false)
    }
  }
  /** register 用那个 agent 自己的 mcp add 把这里登记进去，改的是它自己的配置文件，先问一句。 */
  const register = async (target: string) => {
    const name = AGENT_LABEL[target] ?? target
    if (!(await askConfirm({ title: `登记到 ${name}`, body: `用 ${name} 自己的 mcp add 把 MsgClient 登记成一个名叫 msgclient 的 MCP 服务。改的是 ${name} 自己的配置文件。`, ok: '登记' }))) return
    setBusy(true)
    setNote('')
    setSaid('')
    try {
      setSaid((await svc.AIRegisterMCP(target)).trim())
    } catch (e) {
      setNote(errMsg(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <FormSection title="工具服务" note="反过来的一路：在本机开一个 MCP 服务，别的 AI 工具接上以后能看这里的连接、主题和消息。只听本机，凭令牌访问。">
      <SaveRow note={note}>
        <Button kind="primary" disabled={busy} onClick={() => void save()}>
          保存
        </Button>
      </SaveRow>
      <Switch
        checked={d.mcpServer}
        onChange={(on) => setD((x) => ({ ...x, mcpServer: on }))}
        label="开成本机的 MCP 服务"
        hint="开着时一直占一个本机端口。AI 助手用本地 agent 时会临时借用它，不开也能用。"
      />
      {d.mcpServer ? (
        <FormRow label="权限" hint="别的程序连工具服务时的权限：只读时写操作会被拒绝，读写时能发布、订阅、打开连接。AI 助手里的本地 agent 用写操作时按对话的批准范围确认，不受这里限制。">
          <Select value={d.mcpAccess || 'read'} onChange={(v) => setD((x) => ({ ...x, mcpAccess: v }))}>
            <option value="read">只读：能看连接、主题和消息</option>
            <option value="write">读写：还能发布、订阅、打开连接</option>
          </Select>
        </FormRow>
      ) : null}
      {setup?.enabled ? (
        <>
          <FormRow label="地址" hint="按 MCP 的 Streamable HTTP 接这个地址，请求头带 Authorization: Bearer 令牌。">
            <div className="ai-set-row">
              <input className="input grow mono" readOnly value={setup.url} />
              <CopyButton text={setup.url} title="复制地址" />
            </div>
          </FormRow>
          <FormRow label="访问令牌">
            <div className="ai-set-row">
              <input className="input grow mono" readOnly value={setup.token} />
              <CopyButton text={setup.token} title="复制令牌" />
            </div>
          </FormRow>
          <FormRow label="配置片段" hint="不联网的接法：让它直接运行本程序，把这一段放进它的 MCP 配置里。">
            <pre className="ai-set-json mono">{setup.json}</pre>
            <CopyButton text={setup.json} title="复制配置" />
          </FormRow>
          <FormRow label="登记到">
            <Button disabled={busy} onClick={() => void register('claude')}>
              Claude Code
            </Button>
            <Button disabled={busy} onClick={() => void register('codex')}>
              Codex
            </Button>
          </FormRow>
          {said ? <pre className="ai-set-said mono">{said}</pre> : null}
        </>
      ) : null}
    </FormSection>
  )
}

/** AiSettingsPage 是设置窗口里的“AI 助手”页：分成几个页签（模型供应商、本地 agent、通用、MCP 服务、工具服务），
 *  每页各自点“保存”就写盘。各页一直挂着、不看的藏起来，切走再切回来草稿还在。 */
export function AiSettingsPage() {
  const bump = useStore((s) => s.bumpAiConfig)
  const [cfg, setCfg] = useState<AIConfig | null>(null)
  const [setup, setSetup] = useState<AIMCPSetup | null>(null)
  const [found, setFound] = useState<AIFound[]>([])
  const [err, setErr] = useState('')
  const [tab, setTab] = useState<AiTab>('providers')
  const rootRef = useRef<HTMLDivElement>(null)
  const reload = () => {
    svc.AIConfigGet().then(
      (c) => {
        setCfg(c)
        bump()
      },
      (e) => setErr(errMsg(e)),
    )
    svc.AIMCPSetup().then(setSetup, () => {})
    // 本机已有的接口（环境变量、Claude Code 的设置）：配置变了（添了供应商）再找一遍，好把“已添加”标上
    svc.AIDiscover().then(
      (list) => setFound(list ?? []),
      () => setFound([]),
    )
  }
  useEffect(() => {
    reload()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  /** onTab 换页签，并把这个弹框的滚动滚回顶上（不接着看上一个页签滚到一半的地方）。 */
  const onTab = (v: AiTab) => {
    setTab(v)
    rootRef.current?.closest('.side-content')?.scrollTo({ top: 0 })
  }
  return (
    <div className="settings-page ai-settings" ref={rootRef}>
      <div className="settings-intro">
        模型供应商和本地 Agent 是两条路：前者直接调模型接口（本地或自建网关可以不填密钥），后者运行装在本机的命令行。配置都保存在本机，本地接口和本地配置直接可用；对话窗口右上角输入框下面也能随时换模型。
      </div>
      <div className="ai-tabs">
        <SegTabs<AiTab> items={AI_TABS} value={tab} onChange={onTab} />
      </div>
      {err ? <Alert kind="error">{err}</Alert> : null}
      {cfg?.problem ? <Alert>{cfg.problem}</Alert> : null}
      {cfg ? (
        <div className="ai-pages">
          <div className="ai-page" data-ai-page="providers" hidden={tab !== 'providers'}>
            <ProvidersSection cfg={cfg} found={found} onSaved={reload} />
          </div>
          <div className="ai-page" data-ai-page="agents" hidden={tab !== 'agents'}>
            <AgentsSection cfg={cfg} onSaved={reload} />
          </div>
          <div className="ai-page" data-ai-page="general" hidden={tab !== 'general'}>
            <GeneralSection cfg={cfg} onSaved={reload} />
          </div>
          <div className="ai-page" data-ai-page="mcp" hidden={tab !== 'mcp'}>
            <McpSection cfg={cfg} onSaved={reload} />
          </div>
          <div className="ai-page" data-ai-page="server" hidden={tab !== 'server'}>
            <ServerSection cfg={cfg} setup={setup} onSaved={reload} />
          </div>
        </div>
      ) : null}
    </div>
  )
}
