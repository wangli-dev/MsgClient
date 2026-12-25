// AI 助手“用哪个模型”的取值：供应商的具体模型、供应商默认模型、本地 agent 和它的模型；
// 以及模型的能力推断（思考档位、视觉、上下文窗口）、常用的模型偏好（固定/最近）和上下文词元估算。
// 供应商模型写成 provider:<供应商编号>:<encodeURIComponent(模型名)>，本地 agent 写成 agent:<编号>[:<encodeURIComponent(模型名)>]；
// 旧配置里的 provider:<编号>、agent:<编号> 用供应商或本地 agent 自己的默认模型。

import type { AIAgent, AIConfig, AIProvider, AIMessage, AIModelMeta } from './types'

export interface ModelChoice {
  kind: string
  id: string
  model: string
}

/** parseModelChoice 把保存的模型取值拆开。 */
export function parseModelChoice(value: string): ModelChoice {
  const s = (value || '').trim()
  const i = s.indexOf(':')
  if (i < 0) return { kind: '', id: '', model: '' }
  const kind = s.slice(0, i)
  const rest = s.slice(i + 1)
  if (kind === 'provider') {
    const j = rest.indexOf(':')
    if (j < 0) return { kind, id: rest, model: '' }
    const id = rest.slice(0, j)
    const raw = rest.slice(j + 1)
    if (!raw) return { kind, id, model: '' }
    let model = raw
    try {
      model = decodeURIComponent(raw)
    } catch {
      // 编码写坏了就照原样用
    }
    return { kind, id, model: model.trim() }
  }
  if (kind === 'agent') {
    const j = rest.indexOf(':')
    if (j < 0) return { kind, id: rest, model: '' }
    const id = rest.slice(0, j)
    const raw = rest.slice(j + 1)
    if (!raw) return { kind, id, model: '' }
    let model = raw
    try {
      model = decodeURIComponent(raw)
    } catch {
      // 编码写坏了就照原样用
    }
    return { kind, id, model: model.trim() }
  }
  return { kind: '', id: '', model: '' }
}

/** providerModelValue 给出选某个供应商模型时保存的值。 */
export function providerModelValue(id: string, model?: string | null): string {
  const m = (model || '').trim()
  return m ? `provider:${id}:${encodeURIComponent(m)}` : `provider:${id}`
}

/** providerModelList 给出一个供应商可选的模型：默认模型排最前，后面是拉回来的清单，去重。 */
export function providerModelList(p: AIProvider): string[] {
  const out: string[] = []
  const add = (m?: string | null) => {
    const s = (m || '').trim()
    if (s && !out.includes(s)) out.push(s)
  }
  add(p.model)
  for (const m of p.models ?? []) add(m)
  return out
}

/** agentModelValue 给出选本地 agent 的某个模型时保存的值；模型留空就用 agent 设置里的默认模型。 */
export function agentModelValue(id: string, model?: string | null): string {
  const m = (model || '').trim()
  return m ? `agent:${id}:${encodeURIComponent(m)}` : `agent:${id}`
}

/** AgentModelPreset 是本地 agent 自带的常用模型项：name 和 desc 给人看，levels/defaultLevel 是思考档位。 */
export interface AgentModelPreset {
  id: string
  name: string
  desc?: string
  levels?: string[]
  defaultLevel?: string
}

/** AGENT_MODEL_PRESETS 是各本地 agent 的内置常用模型，照 Netcatty 1.1.83 的模型清单精简。 */
export const AGENT_MODEL_PRESETS: Record<string, AgentModelPreset[]> = {
  claude: [
    { id: 'sonnet', name: 'Sonnet', desc: '日常任务（CLI 别名，跟随当前 Sonnet）', levels: ['low', 'medium', 'high', 'xhigh', 'max'], defaultLevel: 'medium' },
    { id: 'opus', name: 'Opus', desc: '旗舰（CLI 别名，跟随当前 Opus）', levels: ['low', 'medium', 'high', 'xhigh', 'max'], defaultLevel: 'medium' },
    { id: 'haiku', name: 'Haiku', desc: '最快（CLI 别名，跟随当前 Haiku）', levels: ['low', 'medium', 'high', 'xhigh', 'max'], defaultLevel: 'low' },
    { id: 'fable', name: 'Fable', desc: '最新 Fable（CLI 别名）', levels: ['low', 'medium', 'high', 'xhigh', 'max'] },
    { id: 'claude-opus-5-5', name: 'Opus 5.5', desc: '旗舰', levels: ['low', 'medium', 'high', 'xhigh', 'max'], defaultLevel: 'medium' },
    { id: 'claude-sonnet-5-5', name: 'Sonnet 5.5', desc: '日常任务', levels: ['low', 'medium', 'high', 'xhigh', 'max'], defaultLevel: 'medium' },
    { id: 'claude-haiku-5-5', name: 'Haiku 5.5', desc: '最快', levels: ['low', 'medium', 'high', 'xhigh', 'max'], defaultLevel: 'low' },
    { id: 'claude-fable-5-1', name: 'Fable 5.1', desc: '最新 Fable', levels: ['low', 'medium', 'high', 'xhigh', 'max'] },
  ],
  codex: [
    { id: 'gpt-5.6-sol', name: 'GPT-5.6 Sol', desc: '最新', levels: ['minimal', 'low', 'medium', 'high', 'xhigh'], defaultLevel: 'low' },
    { id: 'gpt-5.6-terra', name: 'GPT-5.6 Terra', desc: '均衡', levels: ['minimal', 'low', 'medium', 'high', 'xhigh'], defaultLevel: 'medium' },
    { id: 'gpt-5.6-luna', name: 'GPT-5.6 Luna', desc: '快速', levels: ['minimal', 'low', 'medium', 'high', 'xhigh'], defaultLevel: 'medium' },
    { id: 'gpt-5.5', name: 'GPT-5.5', levels: ['minimal', 'low', 'medium', 'high', 'xhigh'], defaultLevel: 'medium' },
    { id: 'gpt-5.4', name: 'GPT-5.4', levels: ['minimal', 'low', 'medium', 'high', 'xhigh'], defaultLevel: 'medium' },
    { id: 'gpt-5.4-mini', name: 'GPT-5.4 Mini', desc: '小而快', levels: ['minimal', 'low', 'medium', 'high', 'xhigh'], defaultLevel: 'medium' },
    { id: 'gpt-5.2', name: 'GPT-5.2', levels: ['minimal', 'low', 'medium', 'high', 'xhigh'], defaultLevel: 'medium' },
  ],
  gemini: [
    { id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro', desc: '推理与日常任务' },
    { id: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash', desc: '快速' },
    { id: 'gemini-3-pro', name: 'Gemini 3 Pro', desc: '新一代 Pro' },
    { id: 'gemini-3-flash', name: 'Gemini 3 Flash', desc: '新一代快速' },
  ],
}

/** agentModelPreset 查一个本地 agent 模型的内置说明（没有就是 undefined）。 */
export function agentModelPreset(kind: string, model: string): AgentModelPreset | undefined {
  const id = (model || '').trim()
  if (!id) return undefined
  return (AGENT_MODEL_PRESETS[kind] ?? []).find((p) => p.id === id)
}

/** agentModelList 给出一个本地 agent 可以快速选的模型：设置里的默认模型、常用模型清单，
 *  再加上该类型的内置常用模型（Claude 含 sonnet/opus/haiku/fable 四个别名）；别的模型名靠菜单底部手填。 */
export function agentModelList(a: AIAgent): string[] {
  const out: string[] = []
  const add = (m?: string | null) => {
    const s = (m || '').trim()
    if (s && !out.includes(s)) out.push(s)
  }
  add(a.model)
  for (const m of a.models ?? []) add(m)
  for (const p of AGENT_MODEL_PRESETS[a.kind] ?? []) add(p.id)
  return out
}

/** modelLabel 给出一个模型在界面上的名字：供应商“名字 · 模型”，本地 agent 带“本地”和固定模型。 */
export function modelLabel(cfg: AIConfig | null, value: string): string {
  if (!value) return '默认'
  const pick = parseModelChoice(value)
  if (pick.kind === 'provider') {
    const p = cfg?.providers?.find((x) => x.id === pick.id)
    if (!p) return '（供应商已经删了）'
    const m = pick.model || (p.model || '').trim()
    return p.name + (m ? ' · ' + m : '')
  }
  if (pick.kind === 'agent') {
    const a = cfg?.agents?.find((x) => x.id === pick.id)
    if (!a) return '（本地 agent 已经删了）'
    const m = pick.model || (a.model || '').trim()
    return a.name + '（本地）' + (m ? ' · ' + m : '')
  }
  return value
}

/** modelNameOf 给出这个模型选项背后的模型名（给思考水平、视觉、上下文推断用）。 */
export function modelNameOf(cfg: AIConfig | null, value: string): string {
  const pick = parseModelChoice(value)
  if (pick.kind === 'provider') {
    const p = cfg?.providers?.find((x) => x.id === pick.id)
    return pick.model || (p?.model || '').trim()
  }
  if (pick.kind === 'agent') {
    const a = cfg?.agents?.find((x) => x.id === pick.id)
    return (pick.model || a?.model || '').trim()
  }
  return ''
}

/** claudeVersion 从 Claude 模型名里认出版本：既认 claude-3-7-sonnet 这种数字在前的，也认 claude-sonnet-4-5 这种 family 在前的。 */
function claudeVersion(base: string): { family: string; major: number; minor: number } | null {
  if (!base.startsWith('claude-')) return null
  const fam = base.match(/^claude-(opus|sonnet|haiku|fable|mythos)(?:-preview)?(?:[-.](\d+)(?:[-.](\d+))?)?/)
  if (fam) {
    return { family: fam[1], major: fam[2] ? Number(fam[2]) : 5, minor: fam[3] ? Number(fam[3]) : 0 }
  }
  const v = base.match(/^claude-(\d+)(?:[-.](\d+))?/)
  if (v) return { family: 'claude', major: Number(v[1]), minor: v[2] ? Number(v[2]) : 0 }
  return null
}

/** 思考水平的中文名。 */
export const REASONING_LABELS: Record<string, string> = {
  default: '默认',
  none: '关闭',
  minimal: '极简',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '极高',
  max: '最大',
}

/** reasoningLevels 按模型名推断它支持哪些思考水平（参考 Netcatty 的模型族规则）：
 *  Claude 新旧两种命名、GPT-5 系、o 系、DeepSeek、Gemini 2.5/3+、GLM、grok-4、gpt-oss、qwq/qvq；
 *  认不出来就是没有档位可调。 */
export function reasoningLevels(rawName: string): string[] {
  const raw = (rawName || '').toLowerCase()
  const base = (raw.split('/').pop() || '').trim()
  if (!base) return []
  if (/(?:-non-reasoning|-no-think|-nothinking)\b/.test(raw)) return []
  const claude = claudeVersion(base)
  if (claude) {
    if (claude.major > 5 || claude.major === 5 || claude.major === 4 || (claude.major === 3 && claude.minor >= 7)) {
      return ['none', 'low', 'medium', 'high', 'xhigh', 'max']
    }
    return []
  }
  if (/(?:^|[-_/])o[1-9](?:-mini|-preview)?(?:$|[-_/])/.test(base)) return ['low', 'medium', 'high']
  if (/^gpt-5/.test(base)) {
    if (/^gpt-5(?:\.\d+)?-chat/.test(base)) return []
    const ver = base.match(/^gpt-5(?:\.(\d+))?/)
    const minor = ver?.[1] ? Number(ver[1]) : 0
    if (/^gpt-5(?:\.\d+)?-codex-max/.test(base) || minor >= 5) return ['none', 'low', 'medium', 'high', 'xhigh']
    if (minor >= 1) return ['none', 'low', 'medium', 'high']
    return ['minimal', 'low', 'medium', 'high']
  }
  if (/^(?:gpt-oss|grok-4)(?:$|[-_/])/.test(base)) return ['low', 'medium', 'high']
  if (/^gpt-6(?:\.|$)/.test(base)) return ['none', 'low', 'medium', 'high', 'xhigh']
  if (/^(?:deepseek-(?:r\d+|reasoner)|deepseek-(?:v[4-9]|flash))/.test(base)) return ['none', 'default', 'high']
  const glm = base.match(/^glm-(\d+)(?:\.(\d+))?/)
  if (glm) {
    const major = Number(glm[1])
    const minor = Number(glm[2] || 0)
    if (major > 5 || (major === 5 && minor >= 3)) return ['low', 'high', 'max']
    if (major === 5 && minor === 2) return ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
    return []
  }
  if (/^gemini-(?:[3-9]|\d{2,})/.test(base)) return ['none', 'minimal', 'low', 'medium', 'high']
  if (/^gemini-(?:2\.5|2\.0-flash-thinking|2\.0.*thinking)/.test(base)) return ['low', 'medium', 'high']
  if (/^(?:qwq|qvq)\b/.test(base)) return ['none', 'default', 'high']
  if (/\b(?:reasoning|reasoner|thinking|thought|cot)\b|-(?:thinking|think)$/.test(base)) return ['none', 'low', 'medium', 'high']
  return []
}

/** levelsForModel 给出一个模型（供应商的具体模型或本地 agent）可选的思考水平：
 *  供应商按模型名推断；本地 agent 先用内置模型预设的档位，没写就按 Claude/Codex 的默认档位。 */
export function levelsForModel(cfg: AIConfig | null, value: string): string[] {
  const pick = parseModelChoice(value)
  if (pick.kind === 'provider') return reasoningLevels(modelNameOf(cfg, value))
  if (pick.kind === 'agent') {
    const a = cfg?.agents?.find((x) => x.id === pick.id)
    if (!a) return []
    const preset = agentModelPreset(a.kind, pick.model || a.model || '')
    if (preset?.levels?.length) return preset.levels
    if (a.kind === 'claude') return ['low', 'medium', 'high', 'xhigh', 'max']
    if (a.kind === 'codex') return ['minimal', 'low', 'medium', 'high', 'xhigh']
  }
  return []
}

/** nameVisionKind 按模型名判断视觉能力：yes（确定支持）、no（确定不支持）、unknown（认不出来）。 */
function nameVisionKind(name: string): 'yes' | 'no' | 'unknown' {
  const n = (name || '').toLowerCase()
  if (!n) return 'unknown'
  if (/(?:embed|rerank|whisper|tts|moderation|^text-|deepseek|moonshot|kimi|chatglm|^glm(?!.*v)|^qwen(?!.*vl)|qwq|qvq|code-)/.test(n)) return 'no'
  if (/(?:claude|gpt-4o|gpt-4\.1|gpt-4-turbo|gpt-5|gpt-6|^o[134]\b|gemini|vision|omni|multimodal|[\W_]vl\b|glm-4v|glm-4\.5v|qwen.*vl)/.test(n)) return 'yes'
  return 'unknown'
}

/** providerModelMeta 取供应商模型目录里记录的元数据（上下文窗口、是否支持图片、显示名）；没有就是 undefined。 */
export function providerModelMeta(cfg: AIConfig | null, providerId: string, model: string): AIModelMeta | undefined {
  const m = (model || '').trim()
  if (!m) return undefined
  const p = cfg?.providers?.find((x) => x.id === providerId)
  return p?.modelMeta?.[m]
}

/** modelSupportsVision 说当前选的模型支不支持发图片：确定不支持才返回 false（认不出来不误报）。
 *  目录里标了支持图片就当支持；本地 agent：Claude/Gemini/自定义按支持，Codex 看模型名。 */
export function modelSupportsVision(cfg: AIConfig | null, value: string): boolean {
  const pick = parseModelChoice(value)
  if (pick.kind === 'agent') {
    const a = cfg?.agents?.find((x) => x.id === pick.id)
    if (!a) return true
    if (a.kind === 'claude' || a.kind === 'gemini' || a.kind === 'custom') return true
    return nameVisionKind(modelNameOf(cfg, value)) !== 'no'
  }
  if (pick.kind === 'provider') {
    if (pick.model && providerModelMeta(cfg, pick.id, pick.model)?.vision) return true
    return nameVisionKind(modelNameOf(cfg, value)) !== 'no'
  }
  return true
}

/** modelVisionBadge 说在模型菜单里要不要给这个模型标“支持图片输入”：只给认得出支持的标。 */
export function modelVisionBadge(cfg: AIConfig | null, value: string): boolean {
  const pick = parseModelChoice(value)
  if (pick.kind === 'agent') {
    const a = cfg?.agents?.find((x) => x.id === pick.id)
    if (!a) return false
    if (a.kind === 'claude' || a.kind === 'gemini') return true
    if (a.kind === 'custom') return false
    return nameVisionKind(modelNameOf(cfg, value)) === 'yes'
  }
  if (pick.kind === 'provider') {
    if (pick.model && providerModelMeta(cfg, pick.id, pick.model)?.vision) return true
    return nameVisionKind(modelNameOf(cfg, value)) === 'yes'
  }
  return false
}

/** contextWindowOf 给出上下文窗口（词元）：供应商手动设的优先，其次模型目录里的值，再按模型名推断；不知道时是 0。 */
export function contextWindowOf(cfg: AIConfig | null, value: string): number {
  const pick = parseModelChoice(value)
  if (pick.kind === 'provider') {
    const p = cfg?.providers?.find((x) => x.id === pick.id)
    if (p?.contextWindow && p.contextWindow > 0) return p.contextWindow
    const meta = pick.model ? p?.modelMeta?.[pick.model] : undefined
    if (meta?.contextWindow && meta.contextWindow > 0) return meta.contextWindow
  }
  const n = modelNameOf(cfg, value).toLowerCase()
  if (!n) return 0
  if (pick.kind === 'agent') {
    const a = cfg?.agents?.find((x) => x.id === pick.id)
    if (a?.kind === 'gemini') return 1000000
    if (a?.kind === 'claude' || a?.kind === 'codex') return 200000
    return 0
  }
  if (n.includes('gemini')) return 1000000
  if (/gpt-4\.1|gpt-5|gpt-6/.test(n)) return 400000
  if (/claude/.test(n)) return 200000
  if (/gpt-4o|^o[134]\b|deepseek|qwen|kimi|moonshot|glm|doubao|mimo/.test(n)) return 128000
  return 0
}

/** estimateTextTokens 粗估一段文字的词元数：汉字按一字一个，其余按四个字符一个。 */
export function estimateTextTokens(s: string): number {
  if (!s) return 0
  let cjk = 0
  let other = 0
  for (const ch of s) {
    if (ch.codePointAt(0)! >= 0x2e80) cjk++
    else other++
  }
  return cjk + Math.ceil(other / 4)
}

/** estimateMessagesTokens 粗估一段对话的词元数（文字、思考、工具参数和结果都算上）。 */
export function estimateMessagesTokens(msgs: readonly (AIMessage | undefined)[]): number {
  let n = 0
  for (const m of msgs) {
    if (!m) continue
    for (const b of m.blocks ?? []) {
      n += estimateTextTokens((b.text ?? '') + (b.args ?? '') + (b.result ?? ''))
    }
  }
  return n
}

/** 固定的模型和最近用过的模型（都存在本机的 localStorage 里，值就是保存时的模型取值）。 */
export interface AiModelPrefs {
  pinned: string[]
  recent: string[]
}

const PREFS_KEY = 'msgclient.aiModelPrefs'
/** 最多固定几个、最近几个。 */
export const PINNED_MAX = 8
export const RECENT_MAX = 6

/** loadModelPrefs 读出本机记住的固定/最近模型。 */
export function loadModelPrefs(): AiModelPrefs {
  try {
    const raw = JSON.parse(localStorage.getItem(PREFS_KEY) || '{}')
    const clean = (v: unknown, max: number): string[] => {
      if (!Array.isArray(v)) return []
      const out: string[] = []
      for (const x of v) {
        if (typeof x === 'string' && x.trim() && !out.includes(x) && out.length < max) out.push(x)
      }
      return out
    }
    return { pinned: clean(raw.pinned, PINNED_MAX), recent: clean(raw.recent, RECENT_MAX) }
  } catch {
    return { pinned: [], recent: [] }
  }
}

/** saveModelPrefs 把偏好记进本机。 */
export function saveModelPrefs(p: AiModelPrefs): void {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify(p))
  } catch {
    // 记不下就算了，这一次照常生效
  }
}

/** withRecent 把刚选的模型放到最近列表最前面（最多 RECENT_MAX 个）。 */
export function withRecent(p: AiModelPrefs, value: string): AiModelPrefs {
  const recent = [value, ...p.recent.filter((x) => x !== value)].slice(0, RECENT_MAX)
  return { ...p, recent }
}

/** withPinned 切换一个模型固定/取消固定（超过 PINNED_MAX 时不再加新的）。 */
export function withPinned(p: AiModelPrefs, value: string): AiModelPrefs {
  if (p.pinned.includes(value)) return { ...p, pinned: p.pinned.filter((x) => x !== value) }
  if (p.pinned.length >= PINNED_MAX) return p
  return { ...p, pinned: [...p.pinned, value] }
}

/** providerPresets 是设置页“用预设添加”里列出的常用供应商：只填类型、地址和名字，模型清单还是向接口拉。 */
export interface ProviderPreset {
  name: string
  kind: string
  baseUrl: string
  hint?: string
}

export const PROVIDER_PRESETS: ProviderPreset[] = [
  { name: 'OpenAI', kind: 'openai', baseUrl: 'https://api.openai.com/v1' },
  { name: 'Anthropic', kind: 'anthropic', baseUrl: 'https://api.anthropic.com' },
  { name: 'Google Gemini', kind: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com' },
  { name: 'DeepSeek', kind: 'openai', baseUrl: 'https://api.deepseek.com' },
  { name: '通义千问', kind: 'openai', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1' },
  { name: 'Kimi（Moonshot）', kind: 'openai', baseUrl: 'https://api.moonshot.cn/v1' },
  { name: '智谱 GLM', kind: 'openai', baseUrl: 'https://open.bigmodel.cn/api/paas/v4' },
  { name: '豆包（火山方舟）', kind: 'openai', baseUrl: 'https://ark.cn-beijing.volces.com/api/v3' },
  { name: 'OpenRouter', kind: 'openai', baseUrl: 'https://openrouter.ai/api/v1' },
  { name: '硅基流动', kind: 'openai', baseUrl: 'https://api.siliconflow.cn/v1' },
  { name: 'Ollama（本机）', kind: 'openai', baseUrl: 'http://localhost:11434/v1', hint: '本机不用填密钥' },
]