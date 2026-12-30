// 翻译规范的窗口。规范是全局的（规范库里一个文件一份，按主题匹配），所以窗口也只有一个：
// 从顶栏的“翻译规范”按钮、详情里的齿轮、连接编辑窗口里打开，不挂在某一条连接上。
// 三个页签：“规范库”管整份规范（导入、导出、停用、改名、删除），“逐条编辑”是一条一条地配规则（主题范围、字段、每个取值翻成什么），
// “规范说明”是写给 AI 的说明——把它和协议文档一起交给 AI，让它生成规范，再粘贴或选文件导入。
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { errMsg, svc } from '../api'
import { topicMatch, topicSpecificity } from '../mqtt'
import { useStore, type SpecDialogState } from '../store'
import { type FieldMapping, type SpecGuideParts, type SpecMeta, type SpecResult } from '../types'
import { Icon } from './Icon'
import { Alert, askConfirm, Button, ContextMenu, IconButton, Modal, SegTabs, Select, SplitHandle, useSplit } from './ui'

type Tab = SpecDialogState['tab']

/** 规范可以针对的协议（2026-12-13 用户：规范是针对协议的，例如 mqtt、ws）。 */
const SPEC_PROTOCOLS = [
  { id: 'mqtt', label: 'MQTT' },
  { id: 'ws', label: 'WebSocket' },
  { id: 'kafka', label: 'Kafka' },
  { id: 'redis', label: 'Redis' },
  { id: 'rabbitmq', label: 'RabbitMQ' },
  { id: 'rocketmq', label: 'RocketMQ' },
  { id: 'serial', label: '串口' },
  { id: 'modbus', label: 'Modbus' },
]

/** 对照表里的一行：原值和它的翻译。count 是最近的消息里它出现过多少次（没收集过时为空）。 */
interface ValueRow {
  raw: string
  text: string
  count?: number
}

/** 把规则里的对照表拆成一行一行。 */
function toRows(values: Record<string, string | undefined> | null | undefined): ValueRow[] {
  return Object.entries(values ?? {}).map(([raw, text]) => ({ raw, text: text ?? '' }))
}

/** 把一行一行的对照表合回取值表。原值去掉首尾空白，空的不算。 */
function toValues(rows: ValueRow[]): Record<string, string> {
  const out: Record<string, string> = {}
  for (const r of rows) {
    const raw = r.raw.trim()
    if (raw !== '') out[raw] = r.text.trim()
  }
  return out
}

/** 规则的名字：起了名字用名字，没起就用字段路径的最后一段。 */
function nameOf(r: FieldMapping): string {
  return r.name || r.field.replace(/^\$\.?/, '').split('.').filter((s) => s !== '[]').pop() || r.field
}

/** 长主题、长字段路径折行：在每个分隔符后面插一个可断点（<wbr>），放不下时从分隔符处换行，
 *  不会把一个词硬切成两半（BatteryInfor.chargeDisch / argeFlag 那样）。复制出来没有多出来的字符，
 *  <wbr> 不占宽度、不参与选中。 */
function breakable(text: string, sep: string): ReactNode {
  if (!text.includes(sep)) return text
  const parts = text.split(sep)
  const out: ReactNode[] = []
  parts.forEach((p, i) => {
    out.push(p)
    if (i < parts.length - 1) {
      out.push(sep)
      out.push(<wbr key={i} />)
    }
  })
  return out
}

/** SpecDialog 是全局的翻译规范窗口。initial 是打开时的参数（停在哪个页签、预先选中的规范和字段）。 */
/** 说明文字里反引号包起来的例子排成代码小片，其余照原样。 */
function renderGuideText(text: string) {
  const out: ReactNode[] = []
  const parts = text.split('`')
  for (let i = 0; i < parts.length; i++) {
    if (i % 2 === 1) out.push(<code key={i} className="mono spec-guide-code">{parts[i]}</code>)
    else if (parts[i]) out.push(<span key={i}>{parts[i]}</span>)
  }
  return out
}

/** 规范里的清单（主题范围、字段）按名字排序的方式：不排序照规范里的先后，az / za 按字母排。
 *  AI 生成的规范常常把同一种消息写成好几条、先后也乱，找起来得一个个看（2026-12-15 用户：主题和字段要能排序和过滤）。 */
type SortOrder = 'default' | 'az' | 'za'

/** 按 sort 给一份清单排序。key 取用来比的那段文字（主题范围、字段路径），不排序时原样返回。 */
function sortItems<T>(items: T[], sort: SortOrder, key: (t: T) => string): T[] {
  if (sort === 'default') return items
  const out = [...items]
  out.sort((a, b) => {
    const c = key(a).localeCompare(key(b), 'zh-Hans-CN', { numeric: true, sensitivity: 'base' })
    return sort === 'az' ? c : -c
  })
  return out
}

/** 清单顶上的过滤框：按关键字筛（主题范围、字段路径、中文名都能命中），清空就显示全部。 */
function ListFilter({ value, onChange, placeholder }: { value: string; onChange: (v: string) => void; placeholder: string }) {
  return (
    <div className="list-filter">
      <Icon name="search" size={13} />
      <input
        className="input input-sm"
        placeholder={placeholder}
        value={value}
        spellCheck={false}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Escape') onChange('')
        }}
      />
      {value !== '' && <IconButton icon="close" title="清除过滤" onClick={() => onChange('')} />}
    </div>
  )
}

/** 清单顶上的排序按钮：一个图标循环切换（不排序 → A→Z → Z→A → 不排序），
 *  图标上带当前的顺序（A↓ / Z↑ / 变淡表示不排序）。
 *  2026-12-16 用户：排序使用一个图标就行了，还搞个下拉，没意义。 */
function ListSort({ value, onChange }: { value: SortOrder; onChange: (v: SortOrder) => void }) {
  const next = value === 'default' ? 'az' : value === 'az' ? 'za' : 'default'
  const title = value === 'default' ? '当前按规范里的先后排，点一下换成 A→Z' : value === 'az' ? '当前 A→Z，点一下换成 Z→A' : '当前 Z→A，点一下恢复规范里的先后'
  return (
    <IconButton icon={value === 'za' ? 'sortZa' : 'sortAz'} className={'list-sort' + (value === 'default' ? ' is-idle' : '')} title={title} onClick={() => onChange(next)} />
  )
}

export function SpecDialog({ initial, onClose }: { initial: SpecDialogState; onClose: () => void }) {
  const toast = useStore((s) => s.toast)
  const list = useStore((s) => s.specList)
  const problem = useStore((s) => s.specProblem)
  const bumpSpec = useStore((s) => s.bumpSpec)
  const refreshConnections = useStore((s) => s.refreshConnections)

  const [tab, setTab] = useState<Tab>(initial.tab)
  const [busy, setBusy] = useState(false)
  // 规范库页签的左右分栏边界能拖（2026-12-11 用户）：左列宽度记在本机
  const lib = useSplit('specLib', 320, 200, 640, 320, 'msgclient.specLibW')

  // —— 规范库 ——
  const [sel, setSel] = useState(initial.specId ?? '')
  // 规范库左侧的规范清单也能过滤（规范多了找起来快），排序按名字
  const [libFilter, setLibFilter] = useState('')
  const [libSort, setLibSort] = useState<SortOrder>('az')
  const [name, setName] = useState('')
  const [creating, setCreating] = useState(false)
  const [newName, setNewName] = useState('')
  const [pasteOpen, setPasteOpen] = useState(false)
  const [paste, setPaste] = useState('')
  // 上一次导入时桌面端处理过的问题（没写版本号、空字段路径这类），列出来让用户看一眼
  const [problems, setProblems] = useState('')

  const cur = list.find((s) => s.id === sel) ?? null
  // 选中的规范被删掉了（或者在别的途径里没了）：换成列表里的第一份
  useEffect(() => {
    if (list.length === 0) {
      if (sel !== '') setSel('')
      return
    }
    if (!list.some((s) => s.id === sel)) setSel(list[0].id)
  }, [list, sel])
  useEffect(() => {
    setName(cur?.name ?? '')
  }, [cur?.id, cur?.name])

  const totalRules = list.reduce((n, s) => n + s.rules, 0)
  // 规范清单：先按关键字筛（名字、协议），再按名字排序
  const shownSpecs = useMemo(() => {
    const q = libFilter.trim().toLowerCase()
    const hit: SpecMeta[] = q === '' ? list : list.filter((s) => s.name.toLowerCase().includes(q) || (s.protocol ?? '').toLowerCase().includes(q))
    return sortItems(hit, libSort, (s) => s.name)
  }, [list, libFilter, libSort])

  /** 导入之后：把发现的问题列出来，选中刚导入的那一份，通知详情重新取翻译。 */
  const afterImport = (results: SpecResult[]) => {
    const notes = results.flatMap((r) => (r.problems ?? []).map((p) => `${r.info.name}：${p.where}：${p.text}`))
    setProblems(notes.join('\n'))
    const last = results[results.length - 1]
    if (last) setSel(last.info.id)
  }

  const importFiles = async () => {
    setBusy(true)
    try {
      const batch = await svc.ImportSpecFiles()
      const results = batch?.results ?? []
      const failed = batch?.failed ?? []
      if (results.length > 0) afterImport(results)
      if (results.length > 0) {
        await bumpSpec()
        const replaced = results.filter((r) => r.replaced).length
        toast(`已导入 ${results.length} 份翻译规范${replaced > 0 ? `（其中 ${replaced} 份替换了同名的旧规范）` : ''}，所有连接立即生效`)
      }
      if (failed.length > 0) toast(failed.join('；'), 'error')
    } catch (e) {
      toast(errMsg(e), 'error')
    } finally {
      setBusy(false)
    }
  }

  const importPaste = async () => {
    setBusy(true)
    try {
      const res = await svc.ImportSpec(paste, '')
      afterImport([res])
      setPasteOpen(false)
      setPaste('')
      await bumpSpec()
      toast(res.replaced ? `已更新“${res.info.name}”（替换了同名的旧规范）` : `已导入“${res.info.name}”，所有连接立即生效`)
    } catch (e) {
      setProblems('')
      toast(errMsg(e), 'error')
    } finally {
      setBusy(false)
    }
  }

  const createSpec = async () => {
    if (newName.trim() === '') return
    setBusy(true)
    try {
      const got = await svc.CreateSpec(newName)
      setCreating(false)
      setNewName('')
      await bumpSpec()
      setSel(got.id)
      toast(`已新建“${got.name}”。到“逐条编辑”里一条一条加规则`)
    } catch (e) {
      toast(errMsg(e), 'error')
    } finally {
      setBusy(false)
    }
  }

  const toggleOn = async (s: { id: string; on: boolean }, on: boolean) => {
    try {
      await svc.SetSpecOn(s.id, on)
      await bumpSpec()
    } catch (e) {
      toast(errMsg(e), 'error')
    }
  }

  const rename = async () => {
    if (!cur) return
    setBusy(true)
    try {
      await svc.RenameSpec(cur.id, name)
      await bumpSpec()
      toast('已改名')
    } catch (e) {
      toast(errMsg(e), 'error')
    } finally {
      setBusy(false)
    }
  }

  const exportOne = async () => {
    if (!cur) return
    try {
      const path = await svc.ExportSpecFile(cur.id)
      if (path) toast(`已导出到 ${path}`)
    } catch (e) {
      toast(errMsg(e), 'error')
    }
  }

  const remove = async () => {
    if (!cur) return
    const ok = await askConfirm({
      title: '删除翻译规范',
      body: (
        <>
          从规范库里删除“{cur.name}”？所有连接都不再用它，消息里按它翻译出来的说明也就没有了。删掉之后收不回来，需要的话先导出留一份。
        </>
      ),
      ok: '删除',
      danger: true,
    })
    if (!ok) return
    setBusy(true)
    try {
      await svc.DeleteSpec(cur.id)
      await bumpSpec()
      await refreshConnections()
      toast(`已删除“${cur.name}”。挑过它的连接不再用它`)
    } catch (e) {
      toast(errMsg(e), 'error')
    } finally {
      setBusy(false)
    }
  }

  // 主题清单上的右键菜单：那一行的主题范围（同一个范围在文件里写了几条时清单上并成一行，按范围删一次删干净）
  const [ruleMenu, setRuleMenu] = useState<{ x: number; y: number; topic: string } | null>(null)

  /** 删除一个主题范围（清单右键或者行尾的删除按钮）。其余规则的先后保持不变。 */
  const removeTopic = async (topic: string) => {
    if (!cur) return
    const ok = await askConfirm({
      title: '删除主题范围',
      body: (
        <>
          从“{cur.name}”里删除主题范围“{topic || '（所有主题）'}”和它名下的字段？用了它的消息不会再按它翻译。
        </>
      ),
      ok: '删除',
      danger: true,
    })
    if (!ok) return
    setBusy(true)
    try {
      await svc.DeleteSpecTopic(cur.id, topic)
      await bumpSpec()
      toast('已删除这个主题范围，所有用这份规范的连接立即生效')
    } catch (e) {
      toast(errMsg(e), 'error')
    } finally {
      setBusy(false)
    }
  }

  /** 给一个主题范围起中文名（topic 翻译）、写说明；改完通知主题树重新取名字。 */
  const saveTopicInfo = async (specId: string, topic: string, name: string, desc: string) => {
    setBusy(true)
    try {
      await svc.SetSpecTopicInfo(specId, topic, name, desc)
      await bumpSpec()
    } catch (e) {
      toast(errMsg(e), 'error')
    } finally {
      setBusy(false)
    }
  }

  // —— 逐条编辑 ——
  const [editId, setEditId] = useState('')
  const [rules, setRules] = useState<FieldMapping[]>([])
  // 选中的是第几条规则；刚新建的那条直接选中
  const [curRule, setCurRule] = useState(-1)
  // 逐条编辑的三列（2026-12-13 用户）：第一列主题范围，第二列这个主题下的字段，第三列改翻译信息。
  // 前两列的宽度都能拖，各记在本机
  const edit = useSplit('specEdit', 210, 150, 520, 380)
  const fieldsPane = useSplit('specFields', 210, 140, 520, 380)
  const rule = curRule >= 0 ? (rules[curRule] ?? null) : null
  // 逐条编辑这一份规范（下面算主题范围的中文名要用）
  const editing = list.find((s) => s.id === editId) ?? null
  // 选中的主题范围：第一列点选（所有主题范围是规则里出现过的，不再有“全部”这一项）
  const [ruleTopic, setRuleTopic] = useState('')
  // 从详情右键“翻译这个字段…”进来时，选中的主题和字段可能不在当前滚动位置：记一下，渲染完滚到看得见的地方
  const [locateTarget, setLocateTarget] = useState<{ topic: string; field: string; tick: number } | null>(null)
  // 右边正在编辑的字段的对照表：一行一个“原值 → 含义”
  const [rows, setRows] = useState<ValueRow[]>([])
  // 对照表里“原值”这一列的宽度：能拖，记在本机（2026-12-15 用户：原值和翻译希望宽度可调整）。
  // 默认从 200 收到 140（2026-12-16 用户：原值列太宽了、翻译列有点窄）：原值大多是 0、1、true 这类短值，
  // 翻译才是中文长句；上限也收到 300，别让原值把翻译挤没
  const COL_DEFAULT = 140
  const [colW, setColW] = useState(() => {
    try {
      const v = Number(localStorage.getItem('msgclient.specColW2'))
      return v >= 70 && v <= 300 ? v : COL_DEFAULT
    } catch {
      return COL_DEFAULT
    }
  })
  // 正在拖原值列的宽度：把手高亮用
  const [colDragging, setColDragging] = useState(false)
  useEffect(() => {
    try {
      localStorage.setItem('msgclient.specColW2', String(colW))
    } catch {
      // 存不下就算了
    }
  }, [colW])

  /** 读出一份规范的规则，带着要预先选上的字段（从详情里右键一个值进来时有）。 */
  const loadRules = async (id: string, want?: { topic: string; field: string }) => {
    try {
      const got = (await svc.SpecRules(id)) ?? []
      const saved = got.map((r) => ({ ...r }))
      let pick = saved.length > 0 ? 0 : -1
      if (want && want.field !== '') {
        // 主题范围是通配符（Status/Plane/+），详情里传来的主题是完整的（Status/Plane/2001）：按 MQTT 规则匹配，
        // 已经有规则管着这个主题和字段时直接选中它，不另起一条重复的；几条都匹配时挑最具体的那条（同具体度取靠后的）
        const withField = saved
          .map((r, i) => ({ r, i }))
          .filter(({ r }) => r.field === want.field && topicMatch(r.topic ?? '', want.topic))
          .sort((a, b) => topicSpecificity(b.r.topic ?? '') - topicSpecificity(a.r.topic ?? '') || b.i - a.i)
        if (withField.length > 0) {
          pick = withField[0].i
        } else {
          // 这个主题已经有范围匹配的规则、只是还没配这个字段：加到最具体的那个主题范围下面，不新起一个带完整主题名的范围
          const sameTopic = saved
            .map((r, i) => ({ r, i }))
            .filter(({ r }) => topicMatch(r.topic ?? '', want.topic))
            .sort((a, b) => topicSpecificity(b.r.topic ?? '') - topicSpecificity(a.r.topic ?? '') || b.i - a.i)
          const host = sameTopic[0]?.r
          saved.push({ topic: host ? (host.topic ?? '') : want.topic, topicName: host?.topicName ?? '', field: want.field, name: '', values: {} })
          pick = saved.length - 1
        }
        // 过滤词可能把目标挡住：清掉，再在渲染完以后滚到选中的主题和字段
        setTopicFilter('')
        setFieldFilter('')
        setLocateTarget({ topic: saved[pick]?.topic ?? '', field: want.field, tick: Date.now() })
      }
      setTopicEditing(null)
      setRules(saved)
      setCurRule(pick)
      // 选中的主题范围跟着第一条规则走（换了一份规范时）
      setRuleTopic(saved[pick]?.topic ?? '')
    } catch (e) {
      toast(errMsg(e), 'error')
      setRules([])
      setCurRule(-1)
      setRuleTopic('')
    }
  }

  // 进到“逐条编辑”页签时读规则。要编辑哪一份：规范库里点“逐条编辑”的那份；打开窗口时指定的那份；
  // 从详情里带着字段进来的，由桌面端按主题挑一份合适的；都没有就是规范库里的第一份
  const want = useRef<{ topic: string; field: string } | null>(initial.topic !== undefined || initial.field !== undefined ? { topic: initial.topic ?? '', field: initial.field ?? '' } : null)
  // 在规范库里点了“逐条编辑”时记下是哪一份，进到页签时读它
  const wantSpec = useRef('')
  // 规范库右键“编辑这条规则”记下的要求：哪一份规范、哪个主题范围。进到逐条编辑页时用
  const wantEdit = useRef<{ specId: string; topic: string } | null>(null)
  useEffect(() => {
    if (tab !== 'rules') return
    let cancelled = false
    void (async () => {
      let id = wantEdit.current?.specId || wantSpec.current || initial.specId || ''
      const pickTopic = wantEdit.current?.topic
      wantSpec.current = ''
      wantEdit.current = null
      if (!id && want.current && initial.connId) {
        try {
          id = await svc.SpecTarget(initial.connId, want.current.topic, want.current.field)
        } catch {
          id = ''
        }
      }
      if (!id) id = list.find((s) => s.on)?.id ?? list[0]?.id ?? ''
      if (cancelled) return
      setEditId(id)
      if (id) {
        await loadRules(id, want.current ?? undefined)
        want.current = null
        // 右键“编辑这条规则”进来的：选中那个主题范围下的第一条规则
        if (pickTopic !== undefined) {
          setRules((old) => {
            const at = old.findIndex((r) => (r.topic ?? '') === pickTopic)
            if (at >= 0) setCurRule(at)
            return old
          })
        }
      }
    })()
    return () => {
      cancelled = true
    }
    // 只在进到这个页签时读一次；换了规范由 pickSpec 去
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab])

  const pickSpec = (id: string) => {
    setEditId(id)
    void loadRules(id)
  }

  /** 改规范针对的协议（2026-12-13 用户）：改完桌面端会按协议重新挑规范，打开着的连接马上换规则。 */
  const changeProtocol = async (protocol: string) => {
    if (!editId) return
    setBusy(true)
    try {
      await svc.SetSpecProtocol(editId, protocol)
      await bumpSpec()
    } catch (e) {
      toast(errMsg(e), 'error')
    } finally {
      setBusy(false)
    }
  }

  // 换了一条规则，对照表跟着换成它的
  useEffect(() => {
    setRows(toRows(rule?.values))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [curRule])

  /** 改当前这条规则的某几项。 */
  const patch = (p: Partial<FieldMapping>) => setRules((old) => old.map((r, i) => (i === curRule ? { ...r, ...p } : r)))

  // 三列的派生数据：主题范围清单（保持规范里的先后，不重排）、选中主题范围下的规则（第二列）
  // 两列都能按关键字过滤、按名字排序（2026-12-15 用户：主题和字段要能排序和过滤）
  const [topicFilter, setTopicFilter] = useState('')
  const [topicSort, setTopicSort] = useState<SortOrder>('az')
  const [fieldFilter, setFieldFilter] = useState('')
  const [fieldSort, setFieldSort] = useState<SortOrder>('az')
  const ruleTopics = useMemo(() => {
    const seen = new Set<string>()
    const out: { value: string; label: string }[] = []
    for (const r of rules) {
      const t = r.topic ?? ''
      if (seen.has(t)) continue
      seen.add(t)
      out.push({ value: t, label: t === '' ? '（所有主题）' : t })
    }
    return out
  }, [rules])
  // 每个主题范围的中文名（第一列过滤时也要能按中文名找）
  const topicNameOf = useMemo(() => {
    const m = new Map<string, string>()
    for (const r of rules) {
      const t = r.topic ?? ''
      const n = (r.topicName ?? '') || editing?.rulesList?.find((x) => x.topic === t)?.name || ''
      if (n !== '' && !m.has(t)) m.set(t, n)
    }
    return m
  }, [rules, editing])
  const shownTopics = useMemo(() => {
    const q = topicFilter.trim().toLowerCase()
    const hit = q === '' ? ruleTopics : ruleTopics.filter((t) => t.label.toLowerCase().includes(q) || (topicNameOf.get(t.value) ?? '').toLowerCase().includes(q))
    return sortItems(hit, topicSort, (t) => t.value)
  }, [ruleTopics, topicFilter, topicSort, topicNameOf])
  const topicRules = useMemo(() => rules.map((r, i) => ({ r, i })).filter(({ r }) => (r.topic ?? '') === ruleTopic), [rules, ruleTopic])
  const shownTopicRules = useMemo(() => {
    const q = fieldFilter.trim().toLowerCase()
    const hit = q === '' ? topicRules : topicRules.filter(({ r }) => (r.field ?? '').toLowerCase().includes(q) || (r.name ?? '').toLowerCase().includes(q))
    return sortItems(hit, fieldSort, ({ r }) => r.field ?? '')
  }, [topicRules, fieldFilter, fieldSort])

  // 选中了一条规则（点清单、右键编辑进来的）：第一列的选中状态跟着它
  useEffect(() => {
    if (curRule < 0) return
    const r = rules[curRule]
    if (!r) return
    setRuleTopic(r.topic ?? '')
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [curRule])

  // 从详情右键“翻译这个字段…”进来：等前两列画好，把选中的主题和字段滚到看得见的地方（两列各自有滚动条）
  useEffect(() => {
    if (!locateTarget) return
    let raf1 = 0
    let raf2 = 0
    raf1 = requestAnimationFrame(() => {
      raf2 = requestAnimationFrame(() => {
        const page = document.querySelector('.spec-edit-page')
        if (!page) return
        page.querySelector('.mapping-item.is-field.is-active')?.scrollIntoView({ block: 'nearest' })
        page.querySelector('.mapping-item.is-topic.is-active')?.scrollIntoView({ block: 'nearest' })
      })
    })
    return () => {
      cancelAnimationFrame(raf1)
      cancelAnimationFrame(raf2)
    }
  }, [locateTarget])

  /** 加一条规则：先选了主题范围就在它下面加字段，没选就起一个新的主题范围。 */
  const addRule = () => {
    const topic = ruleTopic !== '' ? ruleTopic : (initial.topic ?? '')
    const topicName = rules.find((r) => (r.topic ?? '') === topic)?.topicName ?? ''
    setRules((old) => [...old, { topic, topicName, field: '', name: '', values: {} }])
    setRows([])
    setCurRule(rules.length)
  }

  /** 在当前选中的主题范围下加一个字段。没选主题范围时先提示。 */
  const addField = () => {
    if (ruleTopic === '' && ruleTopics.length > 0) {
      toast('先在第一列选一个主题范围，再往它下面加字段', 'error')
      return
    }
    addRule()
  }

  const removeRule = () => {
    setRules((old) => old.filter((_, i) => i !== curRule))
    setCurRule(-1)
  }

  /** 删掉第 i 条规则（字段清单行尾的叉，2026-12-16 用户：有添加也要有删除）。
   *  删的是正在编辑的那条时清掉右边的编辑区和对照表。 */
  const removeRuleAt = (i: number) => {
    setRules((old) => old.filter((_, j) => j !== i))
    if (curRule === i) {
      setCurRule(-1)
      setRows([])
    } else if (curRule > i) {
      setCurRule(curRule - 1)
    }
  }

  /** 对照表里改了一行：把表写回当前这条规则。fn 把旧的行换成新的。 */
  const editRows = (fn: (old: ValueRow[]) => ValueRow[]) => {
    const next = fn(rows)
    setRows(next)
    patch({ values: toValues(next) })
  }

  const saveRules = async () => {
    setBusy(true)
    try {
      const got = await svc.SaveSpecRules(editId, rules)
      await bumpSpec()
      toast(`已保存“${got.name}”的 ${rules.length} 条规则，所有用它的连接立即生效，历史里的消息也补上了翻译`)
      onClose()
    } catch (e) {
      toast(errMsg(e), 'error')
    } finally {
      setBusy(false)
    }
  }

  // 还有多少个取值没填翻译
  const blank = rows.filter((r) => r.raw.trim() !== '' && r.text.trim() === '').length
  // 第一列里给选中的主题范围起中文名（topic 翻译，2026-12-14 用户）。名字立刻写进规范，
  // 同时写进手上的 rules（每条同主题的规则都带着 topicName）：不然点“保存并生效”时
  // MergeMappings 拿不到名字，刚起的名字会被冲掉（2026-12-15 用户：主题翻译还是没有）
  const topicInfo = editing?.rulesList?.find((r) => r.topic === ruleTopic)
  const [topicName, setTopicName] = useState('')
  useEffect(() => {
    // 手上的 rules 里有名字就以它为准（刚改过还没保存的也能显示）
    const inRules = rules.find((r) => (r.topic ?? '') === ruleTopic)?.topicName || ''
    setTopicName(inRules || topicInfo?.name || '')
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ruleTopic, editId, topicInfo?.name])
  /** 正在第一列的那一行里改主题范围和中文名（2026-12-29 用户：上面单独的两行输入框和选中的那一行重复了，
   *  列表也让出地方；改成双击行或点行尾的铅笔，直接在这一行里改）。null 表示没有在改。 */
  const [topicEditing, setTopicEditing] = useState<string | null>(null)
  const startEditTopic = (topic: string) => {
    const inRules = rules.find((r) => (r.topic ?? '') === topic)?.topicName || ''
    const meta = editing?.rulesList?.find((r) => r.topic === topic)?.name || ''
    setRuleTopic(topic)
    setTopicPath(topic)
    setTopicName(inRules || meta)
    setTopicEditing(topic)
  }
  const cancelEditTopic = () => {
    setTopicEditing(null)
    setTopicPath(ruleTopic)
  }
  /** 确定改这一行：主题范围（改了就把这个范围下的规则都搬过去）和中文名一起写进手上的规则，
   *  中文名照旧立刻写进规范；“保存并生效”时一起把规则落盘。 */
  const commitTopicEdit = () => {
    if (topicEditing === null) return
    const oldTopic = topicEditing
    const nextTopic = topicPath.trim()
    const nextName = topicName.trim()
    if (nextTopic.includes('*') || nextTopic.includes('?')) {
      toast('主题范围里有 * 或 ?。按 MQTT 的写法：+ 匹配一级，# 在末尾匹配剩下的所有级', 'error')
      return
    }
    const moved = rules.filter((r) => (r.topic ?? '') === oldTopic)
    const oldName = moved.find((r) => (r.topicName ?? '') !== '')?.topicName ?? editing?.rulesList?.find((r) => r.topic === oldTopic)?.name ?? ''
    if (moved.length > 0) {
      setRules((old) => old.map((r) => ((r.topic ?? '') === oldTopic ? { ...r, topic: nextTopic, topicName: nextName } : r)))
    } else if (nextName !== '') {
      // 手上这份 rules 里没有这个主题范围的规则时补一条只有名字的（保存时后端会留着它）
      setRules((old) => [...old, { topic: nextTopic, topicName: nextName, field: '', name: '', values: {} }])
    }
    setRuleTopic(nextTopic)
    setTopicPath(nextTopic)
    setTopicName(nextName)
    setTopicEditing(null)
    if (editId && nextTopic !== '' && (nextTopic !== oldTopic || nextName !== oldName)) {
      const desc = editing?.rulesList?.find((r) => r.topic === nextTopic)?.desc ?? editing?.rulesList?.find((r) => r.topic === oldTopic)?.desc ?? topicInfo?.desc ?? ''
      void saveTopicInfo(editId, nextTopic, nextName, desc)
    }
  }

  /** 改选中的主题范围本身（2026-12-16 用户：翻译中的主题也要能修改）。
   *  只改手上的 rules，点“保存并生效”时一起写进规范：改了范围之后，这个范围下的字段都跟着过去；
   *  改成空串就是“所有主题”。和已有的另一个范围撞了时并进去（同名范围在规范里本来就是一条）。 */
  const [topicPath, setTopicPath] = useState('')
  useEffect(() => {
    setTopicPath(ruleTopic)
  }, [ruleTopic])

  // —— 规范说明 ——
  const [guide, setGuide] = useState('')
  // 分开排的几块：开头、JSON 模板、逐条写法要求（2026-12-13 用户：规范说明页面优化）
  const [parts, setParts] = useState<SpecGuideParts | null>(null)
  useEffect(() => {
    svc.SpecGuideText()
      .then((g) => setGuide(g ?? ''))
      .catch(() => undefined)
    svc.SpecGuideParts()
      .then((p) => setParts(p ?? null))
      .catch(() => undefined)
  }, [])

  const copyTemplate = async () => {
    try {
      await svc.ClipboardSetText(parts?.template ?? '')
      toast('JSON 模板已复制')
    } catch (e) {
      toast(errMsg(e), 'error')
    }
  }

  const copyGuide = async () => {
    try {
      await svc.ClipboardSetText(guide)
      toast('规范说明已复制到剪贴板。把它和协议文档一起交给 AI，让它生成翻译规范')
    } catch (e) {
      toast(errMsg(e), 'error')
    }
  }

  return (
    <Modal title="翻译规范" onClose={onClose} width={1080} height={760} sizeKey="specs">
      <div className="dialog-tabs spec-tabs">
        <SegTabs<Tab>
          value={tab}
          onChange={setTab}
          items={[
            { value: 'library', label: '规范库', title: '全部翻译规范：导入、导出、停用、改名、删除' },
            { value: 'rules', label: '逐条编辑', title: '一条一条地配规则：主题范围、字段、每个取值翻成什么' },
            { value: 'guide', label: '规范说明', title: '写给 AI 的说明：把它和协议文档一起交给 AI，让它生成翻译规范' },
          ]}
        />
        <span className="muted small spec-tabs-note">
          规范是全局的，按主题匹配 · {list.length === 0 ? '规范库是空的' : `${list.length} 份规范，共 ${totalRules} 条规则`}
        </span>
      </div>

      {tab === 'library' && (
        <div className="dialog-page spec-lib-page is-fill">
          <div className="muted small spec-lib-intro">
            把协议文档交给 AI，让它按“规范说明”生成规范文件，在这里导入。导入一次所有连接都生效；要让某条连接只用其中几份，到“编辑连接”的“翻译规范”里挑。
          </div>
          {problem && <Alert kind="warn">{problem}</Alert>}
          <div className="spec-row">
            <Button icon="folderOpen" disabled={busy} onClick={() => void importFiles()}>
              从文件导入…
            </Button>
            <Button icon="import" onClick={() => setPasteOpen((o) => !o)}>
              粘贴导入
            </Button>
            <Button icon="plus" onClick={() => setCreating((o) => !o)}>
              新建空白规范
            </Button>
          </div>
          {creating && (
            <div className="spec-inline-form">
              <input
                className="input"
                autoFocus
                placeholder="规范的名称，例如 路桥机库软件通信协议"
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void createSpec()
                  if (e.key === 'Escape') setCreating(false)
                }}
              />
              <Button kind="primary" disabled={busy || newName.trim() === ''} onClick={() => void createSpec()}>
                创建
              </Button>
              <IconButton icon="close" title="取消" onClick={() => setCreating(false)} />
            </div>
          )}
          {pasteOpen && (
            <div className="spec-paste">
              <textarea className="input mono" spellCheck={false} rows={8} placeholder="把 AI 生成的翻译规范 JSON 粘贴到这里…" value={paste} onChange={(e) => setPaste(e.target.value)} />
              <div className="spec-paste-foot">
                <span className="muted small">已经有同名的规范时会更新那一份，不另存。</span>
                <span className="spacer" />
                <Button disabled={busy || paste.trim() === ''} kind="primary" onClick={() => void importPaste()}>
                  导入并生效
                </Button>
              </div>
            </div>
          )}
          {problems && (
            <div className="spec-problems">
              <div className="spec-problems-title">
                <Icon name="warn" size={13} />
                导入时处理了这几处：
              </div>
              <pre className="mono small">{problems}</pre>
            </div>
          )}
          <div className="spec-lib">
            <div className="spec-lib-list" style={lib.style}>
              {/* 规范清单的过滤和排序：规范多了（或者名字长得很像）能按名字筛、按名字排 */}
              {list.length > 1 && (
                <div className="spec-lib-tools">
                  <ListFilter value={libFilter} onChange={setLibFilter} placeholder="过滤规范…" />
                  <ListSort value={libSort} onChange={setLibSort} />
                </div>
              )}
              {list.length === 0 && <div className="empty small">规范库是空的。把协议文档和“规范说明”一起交给 AI，让它生成规范，再从这里导入。</div>}
              {list.length > 0 && shownSpecs.length === 0 && <div className="empty small">没有匹配的规范。</div>}
              {shownSpecs.map((s) => (
                <div
                  key={s.id}
                  className={'spec-lib-item' + (s.id === sel ? ' is-active' : '') + (s.on ? '' : ' is-off')}
                  onClick={() => setSel(s.id)}
                  title={s.name}
                >
                  <input
                    type="checkbox"
                    checked={s.on}
                    title={s.on ? '正在使用。取消勾选就停用：留在库里，但哪条连接都不再用它' : '已停用。勾上重新启用'}
                    onClick={(e) => e.stopPropagation()}
                    onChange={(e) => void toggleOn(s, e.target.checked)}
                  />
                  <Icon name="translate" size={14} />
                  <span className="spec-lib-name ellipsis">{s.name}</span>
                  <span className="muted small nowrap">
                    {s.rules} 条 · {s.fields} 字段
                  </span>
                </div>
              ))}
            </div>
            {/* 左右分栏的分隔条：紧跟在左栏后面（useSplit 靠“前一个元素”找左栏）。按住往左右拖改左栏宽度，记在本机；双击回到默认 */}
            <SplitHandle onStart={lib.start} onReset={lib.reset} />
            <div className="spec-lib-detail">
              {cur ? (
                <>
                  <div className="spec-lib-name-row">
                    <input className="input" value={name} placeholder="规范的名称" onChange={(e) => setName(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && void rename()} />
                    <Button icon="edit" disabled={busy || name.trim() === '' || name.trim() === cur.name} onClick={() => void rename()}>
                      改名
                    </Button>
                  </div>
                  <div className="muted small spec-lib-meta">
                    {cur.rules} 条规则（主题范围），共 {cur.fields} 个字段
                    {cur.imported && ` · ${cur.imported} ${cur.source || '导入'}`}
                    {!cur.imported && cur.source && ` · ${cur.source}`}
                    {!cur.on && ' · 已停用，哪条连接都不用它'}
                    {cur.on && (cur.usedBy > 0 ? ` · ${cur.usedBy} 条连接明确挑了它，其余连接默认用全部` : ' · 没有连接另外挑过，所有连接都生效')}
                  </div>
                  {/* 和别的规范撞了的地方（2026-12-15 用户：其他 mqtt 翻译协议的相关问题）。
                      同一个主题范围、同一个原值，两份规范翻成不一样的中文时，后进库的那份悄悄赢——
                      这里列出来，用户自己决定改译文、给规范限定协议，还是在连接里只挑一份 */}
                  {(cur.conflicts ?? []).length > 0 && (
                    <details className="spec-conflicts">
                      <summary>
                        <Icon name="warn" size={13} />
                        有 {cur.conflicts!.length} 处和别的规范撞了，同一处译文不一样
                      </summary>
                      <div className="muted small spec-conflicts-note">
                        同一个主题范围、同一个原值，两份规范都翻过、而且翻得不一样。两份都开着、又都没限定协议时，
                        连接会同时用上它们，后导入的那份说了算（下面标“它生效”的就是）。要改就在“逐条编辑”里改这边的译文，
                        或者给规范限定协议、在连接的“翻译规范”里只挑一份。
                      </div>
                      <div className="spec-conflicts-head muted small">
                        <span>主题范围</span>
                        <span>字段</span>
                        <span>原值</span>
                        <span>这份的译文</span>
                        <span>撞的那份</span>
                      </div>
                      <div className="spec-conflicts-list">
                        {cur.conflicts!.slice(0, 200).map((c, i) => (
                          <div key={i} className="spec-conflict">
                            <span className="mono spec-conflict-topic" title={c.topic}>{c.topic}</span>
                            <span className="mono spec-conflict-field" title={c.field}>{c.field}</span>
                            <span className="mono spec-conflict-raw">{c.raw}</span>
                            <span className="spec-conflict-mine" title={`这份规范：${c.mine}`}>{c.mine}</span>
                            <span className="spec-conflict-theirs" title={`${c.spec}：${c.theirs}`}>
                              {c.theirs}
                              <span className="muted small"> · {c.spec}</span>
                              {c.wins && <span className="tag spec-conflict-win">它生效</span>}
                            </span>
                          </div>
                        ))}
                        {cur.conflicts!.length > 200 && <div className="muted small">还有 {cur.conflicts!.length - 200} 处没列出来。</div>}
                      </div>
                    </details>
                  )}
                  <div className="spec-row">
                    <Button icon="translate" onClick={() => ((wantSpec.current = cur.id), setTab('rules'))}>
                      逐条编辑
                    </Button>
                    <Button icon="export" onClick={() => void exportOne()}>
                      导出…
                    </Button>
                    <span className="spacer" />
                    <Button icon="trash" kind="danger" disabled={busy} onClick={() => void remove()}>
                      删除
                    </Button>
                  </div>
                  {/* 右侧是这份规范管的消息类型：一行一个主题范围（同一个范围在文件里写了几条时并成一行）。
                      每行前面是它的中文名（topic 翻译，主题树上就显示它），点一下可以改；2026-12-14 用户 */}
                  <TopicList
                    specId={cur.id}
                    topics={cur.rulesList ?? []}
                    busy={busy}
                    onRemove={(t) => void removeTopic(t)}
                    onSave={(t, name, desc) => void saveTopicInfo(cur.id, t, name, desc)}
                    onEdit={(t) => {
                      wantEdit.current = { specId: cur.id, topic: t }
                      setTab('rules')
                    }}
                    onMenu={(x, y, topic) => setRuleMenu({ x, y, topic })}
                    onOpenTopic={(t) => {
                      // 规范库和逐条编辑做成级联（2026-12-15 用户）：点一个主题就进逐条编辑，停在那份规范、那个主题上
                      wantEdit.current = { specId: cur.id, topic: t }
                      setTab('rules')
                    }}
                  />
                </>
              ) : (
                <div className="muted small">规范库是空的。</div>
              )}
            </div>
          </div>
        </div>
      )}

      {tab === 'rules' && (
        <div className="spec-edit-page">
          <div className="spec-edit-head">
            <span className="muted small nowrap">规范</span>
            {list.length > 0 ? (
              <Select className="input input-sm spec-edit-spec" value={editId} onChange={pickSpec} filter title="选一份规范；选项多时可以在列表顶上搜索">
                {list.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                    {s.on ? '' : '（已停用）'}
                  </option>
                ))}
              </Select>
            ) : (
              <span className="muted small">规范库是空的。先到“规范库”里导入一份，或者新建一份空白的。</span>
            )}
            {/* 协议（2026-12-13 用户）：规范是针对协议的，这里选它管哪种协议；没选表示所有协议都按主题匹配 */}
            {editing && (
              <>
                <span className="muted small nowrap">协议</span>
                <Select
                  className="input input-sm spec-edit-proto"
                  value={editing.protocol || ''}
                  title="这份规范针对的协议。选了协议，只有那个协议的连接按主题匹配它；不选表示所有协议都用"
                  onChange={(v) => void changeProtocol(v)}
                >
                  <option value="">不限协议</option>
                  {SPEC_PROTOCOLS.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.label}
                    </option>
                  ))}
                </Select>
              </>
            )}
          </div>
          {list.length > 0 && (
            <div className="mapping-body">
              {/* 三列（2026-12-13 用户）：第一列主题范围，第二列这个主题下的字段，第三列改字段的翻译信息。
                  前两列的宽度都能拖，宽度记在本机 */}
              <div className="mapping-list" style={edit.style}>
                <div className="mapping-list-head">
                  <span>主题范围</span>
                  <span className="muted small">{ruleTopics.length} 个</span>
                  <span className="spacer" />
                  <IconButton icon="plus" title="添加一条规则（填一个新主题范围，或者往当前主题下加字段）" disabled={!editId} onClick={addRule} />
                </div>
                {/* 第一列的过滤和排序（2026-12-15 用户）：主题范围多的时候按关键字找、按名字排 */}
                <div className="mapping-list-tools">
                  <ListFilter value={topicFilter} onChange={setTopicFilter} placeholder="过滤主题…" />
                  <ListSort value={topicSort} onChange={setTopicSort} />
                </div>

                <div className="mapping-items">
                  {rules.length === 0 && <div className="muted small mapping-empty">还没有规则。点右上角的加号添一条。</div>}
                  {rules.length > 0 && shownTopics.length === 0 && <div className="muted small mapping-empty">没有匹配的主题范围。</div>}
                  {shownTopics.map((t) =>
                    topicEditing === t.value ? (
                      <div key={t.value} className="mapping-item is-topic is-editing">
                        {/* 改主题范围（回车或者点勾确认，Esc 取消）：范围改了之后这个范围下的字段都跟着过去 */}
                        <input
                          className="input input-sm mono"
                          autoFocus
                          spellCheck={false}
                          placeholder={t.value === '' ? '（所有主题）' : '主题范围，例如 thing/product/+/osd'}
                          title="主题范围：写法同订阅的过滤器，支持 + 和 # 通配符；留空表示所有主题"
                          value={topicPath}
                          onChange={(e) => setTopicPath(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') commitTopicEdit()
                            if (e.key === 'Escape') {
                              e.stopPropagation()
                              cancelEditTopic()
                            }
                          }}
                        />
                        <div className="mapping-topic-edit-row">
                          <input
                            className="input input-sm"
                            spellCheck={false}
                            placeholder="中文名，例如 设备属性上报"
                            title="主题范围的中文名：配了之后主题树和详情里显示它"
                            value={topicName}
                            onChange={(e) => setTopicName(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') commitTopicEdit()
                              if (e.key === 'Escape') {
                                e.stopPropagation()
                                cancelEditTopic()
                              }
                            }}
                          />
                          <IconButton icon="check" title="保存主题范围和中文名" onClick={commitTopicEdit} />
                          <IconButton icon="close" title="不改了（Esc）" onClick={cancelEditTopic} />
                        </div>
                      </div>
                    ) : (
                      <div key={t.value} className={'mapping-item is-topic' + (ruleTopic === t.value ? ' is-active' : '')} title={(t.value || '所有主题') + '\n双击或者点行尾的铅笔改主题范围和中文名'}>
                        <button
                          type="button"
                          className="mapping-item-main"
                          onClick={() => {
                            if (topicEditing !== null) setTopicEditing(null)
                            setRuleTopic(t.value)
                          }}
                          onDoubleClick={() => startEditTopic(t.value)}
                        >
                          {/* 主题范围（整条写出来、放不下自动换行，2026-12-15 用户）和它的中文名 */}
                          <span className="mapping-topic-main">
                            {/* 在 / 后面留一个可断点，长主题从分隔符处折行，不会把一个词切成两半 */}
                            <span className="mono mapping-item-text">{breakable(t.label, '/')}</span>
                            {/* 这个主题范围的中文名（topic 翻译）：起了名字才写，次要色另起一行。
                                优先用手上 rules 里的（刚改过还没重取的马上就能看到），没有再读规范元数据（2026-12-15 用户：
                                改了名字左列不跟着变，要重开弹框才显示） */}
                            {(() => {
                              const n = rules.find((r) => (r.topic ?? '') === t.value)?.topicName || editing?.rulesList?.find((r) => r.topic === t.value)?.name || ''
                              return n !== '' ? <span className="mapping-item-name">{n}</span> : null
                            })()}
                          </span>
                        </button>
                        {/* 右边一栏是字段数：钉在第一行最右边，每行排成一条竖线（2026-12-16 用户：字段树右对齐） */}
                        <span className="muted small nowrap mapping-topic-count">{rules.filter((r) => (r.topic ?? '') === t.value).length} 字段</span>
                        {/* 行尾的铅笔：改这个主题范围和中文名（平时淡着，悬浮/选中才显出来；双击这一行也行） */}
                        <IconButton icon="edit" className="mapping-item-edit" title="改这个主题范围和中文名" onClick={() => startEditTopic(t.value)} />
                      </div>
                    ),
                  )}
                </div>
              </div>
              {/* 第一列和第二列的分隔条：紧跟左栏（useSplit 靠“前一个元素”找左栏） */}
              <SplitHandle onStart={edit.start} onReset={edit.reset} />
              <div className="mapping-fields" style={fieldsPane.style}>
                <div className="mapping-list-head">
                  <span>字段</span>
                  <span className="muted small">{topicRules.length} 个</span>
                  <span className="spacer" />
                  <IconButton icon="plus" title={`往“${ruleTopic === '' ? '（所有主题）' : ruleTopic}”下加一个字段`} disabled={!editId} onClick={addField} />
                </div>
                {/* 第二列的过滤和排序（2026-12-15 用户）：一个主题下几十个字段时按路径或中文名找 */}
                <div className="mapping-list-tools">
                  <ListFilter value={fieldFilter} onChange={setFieldFilter} placeholder="过滤字段…" />
                  <ListSort value={fieldSort} onChange={setFieldSort} />
                </div>
                <div className="mapping-items">
                  {topicRules.length === 0 && <div className="muted small mapping-empty">{ruleTopic === '' ? '左边选一个主题范围，或者直接加字段。' : '这个主题范围下还没有字段。点右上角的加号添一个。'}</div>}
                  {topicRules.length > 0 && shownTopicRules.length === 0 && <div className="muted small mapping-empty">没有匹配的字段。</div>}
                  {shownTopicRules.map(({ r, i }) => (
                    <div key={i} className={'mapping-item is-field' + (i === curRule ? ' is-active' : '')} title={r.field}>
                      <button type="button" className="mapping-item-main" onClick={() => setCurRule(i)}>
                        {/* 字段路径和中文名都整条写出来、自动换行（2026-12-15 用户：左面两列支持自动换行）。
                            在 . 后面留一个可断点，长路径从分隔符处折行，不会把一个词切成两半 */}
                        <span className="mono mapping-item-text">{breakable(r.field || '（整个载荷）', '.')}</span>
                        <span className="muted small mapping-item-sub">{r.name || nameOf(r)}</span>
                      </button>
                      {/* 行尾的删除（2026-12-16 用户：有添加也要有删除）：平时淡着，悬浮才显出来。删了在“保存并生效”时落进规范 */}
                      <IconButton icon="close" className="mapping-item-del" title={`删除字段 ${r.field || '（整个载荷）'}（保存后生效）`} onClick={() => removeRuleAt(i)} />
                    </div>
                  ))}
                </div>
              </div>
              <SplitHandle onStart={fieldsPane.start} onReset={fieldsPane.reset} />
              <div className="mapping-edit">
                {!rule ? (
                  <div className="muted small mapping-empty">
                    <Icon name="translate" size={26} />
                    <div>中间选一个字段，右边改它的翻译：显示名称、单位、备注和“原值 → 含义”的对照表。</div>
                    <div>很多设备用数字表示状态，例如 1 是运行、2 是停机，只看数字不好记。配好对照表之后每条消息旁边都会多出一项说明，例如“设备状态: 运行”。</div>
                    <div>这里的规则记在“{editing?.name ?? '这份规范'}”里，所有用它的连接都生效。</div>
                  </div>
                ) : (
                  <>
                    {/* 主题范围和字段路径就是左边两列选中的那两项，这里不再重复写一遍（2026-12-14 用户：最左边详细信息有的跟右侧重复）。
                        删除用字段清单行尾的叉，或者窗口底下的“删除这个字段” */}
                    {/* 字段路径能改（2026-12-16 用户：字段也没法修改啊）：直接在这里改路径。
                        改了之后这条规则就按新路径翻译；和同一主题下另一条撞了路径时提示一句 */}
                    <div className="mapping-edit-row">
                      <label className="mapping-edit-label" title="从消息内容（JSON）的顶层往下写，每一级用点连接；数组写成 []，例如 items[].id">字段路径</label>
                      <input
                        className="input mono mapping-edit-field"
                        spellCheck={false}
                        value={rule.field ?? ''}
                        placeholder="例如 data.state"
                        onChange={(e) => patch({ field: e.target.value })}
                        onBlur={() => {
                          // 去重：同一主题范围下不能有两条一样的路径（后面的会盖掉前面的）
                          const path = (rule.field ?? '').trim()
                          const dup = rules.some((r, j) => j !== curRule && (r.topic ?? '') === (rule.topic ?? '') && (r.field ?? '').trim() === path)
                          if (path !== '' && dup) toast('这个主题范围下已经有一条同路径的字段了，改一个别的路径', 'error')
                        }}
                      />
                    </div>
                    {/* 显示名称和单位放同一行（2026-12-15 用户）；说明文字做成鼠标悬浮提示，不占版面 */}
                    <div className="mapping-edit-row">
                      <label className="mapping-edit-label" title="可以不填，不填就用字段名">显示名称</label>
                      <input className="input mapping-edit-name" value={rule.name ?? ''} placeholder="例如 设备状态" onChange={(e) => patch({ name: e.target.value })} />
                      <label className="mapping-edit-label" title="数值的单位，例如 ℃、V、m/s。填了之后翻译里原值后面跟着单位；只填单位、不填对照表也算一条规则">单位</label>
                      <input className="input mapping-edit-unit" value={rule.unit ?? ''} placeholder="例如 ℃" onChange={(e) => patch({ unit: e.target.value })} />
                    </div>
                    {/* 取值对照表是这一栏的重点（2026-12-14 用户：枚举翻译值需要重点展示）：占满剩下的高度。
                        原值和翻译两列的宽度能拖（2026-12-15 用户），单元格里的文字放不下自动换行 */}
                    <div className="mapping-values is-emphasis">
                      <div className="mapping-values-head" style={{ gridTemplateColumns: `${colW}px 1fr 26px` }}>
                        <span
                          className={'mapping-col-resize' + (colDragging ? ' is-dragging' : '')}
                          title="按住左右拖，调整原值这一列的宽度；双击回到默认"
                        >
                          <span
                            onMouseDown={(e) => {
                              e.preventDefault()
                              const startX = e.clientX
                              const startW = colW
                              setColDragging(true)
                              const move = (ev: MouseEvent) => setColW(Math.min(300, Math.max(70, startW + ev.clientX - startX)))
                              const up = () => {
                                window.removeEventListener('mousemove', move)
                                window.removeEventListener('mouseup', up)
                                setColDragging(false)
                              }
                              window.addEventListener('mousemove', move)
                              window.addEventListener('mouseup', up)
                            }}
                            onDoubleClick={() => setColW(COL_DEFAULT)}
                          >
                            原值
                          </span>
                        </span>
                        <span className="mapping-values-head-text" title="原值 → 含义">翻译（原值 → 含义）</span>
                        <span />
                      </div>
                      <div className="mapping-values-list">
                        {rows.length === 0 && <div className="muted small mapping-empty">对照表还是空的。点下面“添加一行”自己填；数值型的字段只填上面的单位也可以。</div>}
                        {rows.map((r, i) => (
                          <div key={i} className="mapping-value-row" style={{ gridTemplateColumns: `${colW}px 1fr 26px` }}>
                            <textarea
                              className="input mono mapping-value-cell"
                              rows={1}
                              spellCheck={false}
                              value={r.raw}
                              onChange={(e) => editRows((old) => old.map((x, j) => (j === i ? { ...x, raw: e.target.value } : x)))}
                            />
                            <textarea
                              className="input mapping-value-cell"
                              rows={1}
                              value={r.text}
                              placeholder="它的含义"
                              onChange={(e) => editRows((old) => old.map((x, j) => (j === i ? { ...x, text: e.target.value } : x)))}
                            />
                            <IconButton icon="close" title="删除这一行" onClick={() => editRows((old) => old.filter((_, j) => j !== i))} />
                          </div>
                        ))}
                      </div>
                      <div className="mapping-values-foot">
                        <Button icon="plus" onClick={() => editRows((old) => [...old, { raw: '', text: '' }])}>
                          添加一行
                        </Button>
                        {blank > 0 && <span className="muted small">还有 {blank} 个取值没填翻译，消息里会显示成“{nameOf(rule)}: ?原值”。</span>}
                      </div>
                    </div>
                    {/* 备注放到最下面（2026-12-15 用户）：协议文档里的补充说明常常不止一句，多行写 */}
                    <div className="mapping-edit-row is-desc">
                      <label className="mapping-edit-label" title="协议文档里对这个字段的补充说明（取值范围、什么时候更新……），鼠标停在翻译上能看到">备注</label>
                      <textarea className="input mapping-edit-desc" rows={2} value={rule.desc ?? ''} placeholder="例如 取值 0～100，每秒更新" onChange={(e) => patch({ desc: e.target.value })} />
                    </div>
                  </>
                )}
              </div>
            </div>
          )}
        </div>
      )}

      {tab === 'guide' && (
        <div className="dialog-page spec-body">
          <div className="spec-row">
            <Button icon="copy" disabled={!guide} onClick={() => void copyGuide()}>
              复制规范说明给 AI
            </Button>
            <Button icon="import" onClick={() => setPasteOpen((o) => !o)}>
              粘贴规范内容导入
            </Button>
          </div>
          <div className="muted small">把这段说明和协议文档一起交给 AI（可以多份协议一起），让它照着生成翻译规范；生成后粘贴到上面导入，或者存成文件用“规范库”的“从文件导入”。</div>
          {pasteOpen && (
            <div className="spec-paste">
              <textarea className="input mono" spellCheck={false} rows={8} placeholder="把 AI 生成的翻译规范 JSON 粘贴到这里…" value={paste} onChange={(e) => setPaste(e.target.value)} />
              <div className="spec-paste-foot">
                <span className="muted small">已经有同名的规范时会更新那一份，不另存。</span>
                <span className="spacer" />
                <Button disabled={busy || paste.trim() === ''} kind="primary" onClick={() => void importPaste()}>
                  导入并生效
                </Button>
              </div>
            </div>
          )}
          {parts ? (
            <div className="spec-guide-page">
              <div className="muted small">{parts.head}</div>
              <div className="spec-guide-block">
                <div className="spec-guide-head">
                  <span className="spec-guide-title">JSON 模板</span>
                  <span className="spacer" />
                  <Button icon="copy" onClick={() => void copyTemplate()}>
                    复制模板
                  </Button>
                </div>
                <pre className="mono small spec-guide-json">{parts.template}</pre>
              </div>
              <div className="spec-guide-block">
                <div className="spec-guide-head">
                  <span className="spec-guide-title">怎么写</span>
                </div>
                <div className="spec-guide-rules">
                  {(parts.rules ?? []).map((r) => (
                    <div key={r.term} className="spec-guide-rule">
                      <span className="spec-guide-term mono">{r.term}</span>
                      <span className="spec-guide-text">{renderGuideText(r.text)}</span>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          ) : (
            <div className="spec-guide">
              <div className="spec-guide-title">规范说明（复制给 AI）</div>
              <pre className="mono small">{guide || '正在读取…'}</pre>
            </div>
          )}
        </div>
      )}

      {ruleMenu && cur && (
        <ContextMenu
          x={ruleMenu.x}
          y={ruleMenu.y}
          items={[
            {
              label: '编辑这个主题下的字段',
              icon: 'edit',
              title: '到“逐条编辑”里改这个主题范围下的字段和对照表',
              onClick: () => {
                // 先选中这一条对应的主题范围：逐条编辑页按它挑
                wantEdit.current = { specId: cur.id, topic: ruleMenu.topic }
                setTab('rules')
              },
            },
            { separator: true },
            { label: '删除这个主题范围', icon: 'trash', danger: true, onClick: () => void removeTopic(ruleMenu.topic) },
          ]}
          onClose={() => setRuleMenu(null)}
        />
      )}

      <div className="dialog-foot">
        <span className="muted small">{tab === 'rules' ? '保存后，之后进来的消息带着翻译，已经在历史里的消息也补上。' : '导入的规范立即生效：之后进来的消息按它翻译，历史里的消息也补上。'}</span>
        <span className="spacer" />
        {tab === 'rules' && rule && (
          <Button icon="trash" title="删掉正在编辑的这个字段（列表行尾的叉也是删它）" onClick={removeRule}>
            删除这个字段
          </Button>
        )}
        <Button onClick={onClose}>关闭</Button>
        {tab === 'rules' && (
          <Button kind="primary" disabled={busy || !editId} onClick={() => void saveRules()}>
            保存并生效
          </Button>
        )}
      </div>
    </Modal>
  )
}

/** TopicList 是规范库右侧的主题清单：一行一个主题范围，前面是它的中文名（topic 翻译，主题树上就显示这个）。
 *  点名字可以改（中文名和说明），后面跟字段数和删除。2026-12-14 用户：右侧应该是主题列表，中文名要能填。 */
function TopicList({
  specId,
  topics,
  busy,
  onRemove,
  onSave,
  onEdit,
  onMenu,
  onOpenTopic,
}: {
  specId: string
  topics: { topic: string; name: string; desc: string; fields: number }[]
  busy: boolean
  onRemove: (topic: string) => void
  onSave: (topic: string, name: string, desc: string) => void
  onEdit: (topic: string) => void
  /** 右键一行：弹出这个主题范围的菜单（编辑、删除）。 */
  onMenu: (x: number, y: number, topic: string) => void
  /** 点主题范围本身：进“逐条编辑”停在这个主题上（规范库和逐条编辑的级联） */
  onOpenTopic: (topic: string) => void
}) {
  // 正在改名字的那一行（按主题范围记），和它两个框的当前值
  const [editing, setEditing] = useState('')
  const [name, setName] = useState('')
  const [desc, setDesc] = useState('')
  // 这份规范的主题范围清单：能按关键字过滤（主题、中文名、说明都能命中）、按名字排序
  const [filter, setFilter] = useState('')
  const [sort, setSort] = useState<SortOrder>('az')
  const shown = useMemo(() => {
    const q = filter.trim().toLowerCase()
    const hit = q === '' ? topics : topics.filter((t) => t.topic.toLowerCase().includes(q) || (t.name ?? '').toLowerCase().includes(q) || (t.desc ?? '').toLowerCase().includes(q))
    return sortItems(hit, sort, (t) => t.topic)
  }, [topics, filter, sort])
  const start = (t: { topic: string; name: string; desc: string }) => {
    setEditing(t.topic)
    setName(t.name ?? '')
    setDesc(t.desc ?? '')
  }
  const commit = () => {
    if (editing !== '') onSave(editing, name, desc)
    setEditing('')
  }
  return (
    <div className="spec-topics">
      <div className="spec-topics-head">
        消息类型（主题范围）<span className="muted small"> · 中文名显示在主题树上，点一下可以改；写法同订阅的过滤器，留空表示所有主题</span>
      </div>
      {/* 主题范围多的时候按关键字找、按名字排（2026-12-15 用户） */}
      <div className="mapping-list-tools spec-topics-tools">
        <ListFilter value={filter} onChange={setFilter} placeholder="过滤主题范围…" />
        <ListSort value={sort} onChange={setSort} />
      </div>
      <div className="spec-topics-list">
        {topics.length === 0 && <div className="muted small">这份规范里还没有规则。点上面的“逐条编辑”一条一条加。</div>}
        {topics.length > 0 && shown.length === 0 && <div className="muted small">没有匹配的主题范围。</div>}
        {shown.map((r) =>
          editing === r.topic ? (
            <div key={r.topic} className="spec-topic is-editing">
              <span className="mono spec-topic-filter" title={r.topic || '（所有主题）'}>
                {r.topic || '（所有主题）'}
              </span>
              <input className="input input-sm spec-topic-name" autoFocus value={name} placeholder="中文名，例如 设备属性上报" onChange={(e) => setName(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && commit()} />
              <input className="input input-sm" value={desc} placeholder="说明（可省略）" onChange={(e) => setDesc(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && commit()} />
              <IconButton icon="check" title="保存名字和说明" disabled={busy} onClick={commit} />
              <IconButton icon="close" title="不改了" onClick={() => setEditing('')} />
            </div>
          ) : (
            <div
              key={r.topic}
              className="spec-topic"
              onContextMenu={(e) => {
                e.preventDefault()
                onMenu(e.clientX, e.clientY, r.topic)
              }}
            >
              <button type="button" className="mono spec-topic-filter spec-topic-open" title={`${r.topic || '（所有主题）'}\n点一下到“逐条编辑”改这个主题下的字段`} onClick={() => onOpenTopic(r.topic)}>
                {r.topic || '（所有主题）'}
              </button>
              <button
                type="button"
                className={'spec-topic-name' + (r.name ? '' : ' is-empty')}
                title={r.name ? [r.name, r.desc && r.desc.trim() !== r.name.trim() ? r.desc : '', '点一下改名字'].filter(Boolean).join('\n') : '还没有中文名，点一下写一个（写好之后主题树上显示它）'}
                onClick={() => start(r)}
              >
                {r.name || '起个名字…'}
              </button>
              {/* 说明另起一行；和中文名一模一样时不重复写（AI 生成的规范常把 name 抄进 desc，
                  界面上就成了同一句话连着出现两次，看着像重复，2026-12-15 用户） */}
              {r.desc && r.desc.trim() !== (r.name ?? '').trim() && (
                <span className="muted small ellipsis spec-topic-desc" title={r.desc}>
                  {r.desc}
                </span>
              )}
              <span className="muted small nowrap">{r.fields} 字段</span>
              <IconButton icon="edit" className="spec-topic-del" title="改这个主题下的字段（到逐条编辑）" onClick={() => onEdit(r.topic)} />
              <IconButton icon="trash" className="spec-topic-del" title="删除这个主题范围" onClick={() => onRemove(r.topic)} />
            </div>
          ),
        )}
      </div>
    </div>
  )
}
