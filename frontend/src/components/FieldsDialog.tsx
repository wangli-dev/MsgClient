// “内容里的字段”的规则库弹框（2026-12-14 用户：内容里的字段做成一处添加全局使用，规则按主题匹配，只匹配当前主题的规则，
// 选择字段重新弹框，字段太多这里展示不方便，可以复用统计逐行里的面板，适用范围可以仿照翻译规范）。
// 规则是全局的：一条规则 = 主题范围（+/# 通配符，留空是所有主题）+ 可选的协议 + 过滤方式（只显示选中的 / 排除选中的）
// + 一组字段路径。一个主题匹配上几条时用最具体的那条（ruleForTopic）；没有规则管着的主题用 设置 → 消息列表 里的默认值。
// 弹框左边是规则清单，右边是选中规则的范围、方式和字段树（和统计共用 FieldTree），字段从当前主题最近的消息里认出来。
import { useEffect, useMemo, useState } from 'react'
import { createPortal } from 'react-dom'
import { svc } from '../api'
import { useStore } from '../store'
import { useTree } from '../tree'
import { type FieldInfo, type MsgFieldRule, type TransField } from '../types'
import { topicMatch, topicSpecificity } from '../mqtt'
import { buildFieldTree, FieldTree, type FieldSort } from './FieldTree'
import { Icon } from './Icon'
import { Button, IconButton, Modal, SegTabs, Select, SplitHandle, useSplit } from './ui'

/** 一条规则在清单里的键：主题范围 + 协议（后端按这两个去重）。 */
function ruleKey(r: MsgFieldRule): string {
  return `${r.protocol ?? ''}|${r.topic ?? ''}`
}

/** 管一个主题的规则：几条都匹配时挑最具体的，一样具体时后记的为准。
 *  一个字段都没选的规则不起作用（规则库里刚新建的），匹配时跳过，让范围更宽的规则接着管这个主题。 */
export function ruleForTopic(rules: readonly MsgFieldRule[], protocol: string, topic: string): MsgFieldRule | null {
  let best: MsgFieldRule | null = null
  let bestScore = -1
  for (const r of rules) {
    if (!ruleActive(r)) continue
    if (r.protocol && r.protocol !== protocol) continue
    if (!topicMatch(r.topic ?? '', topic)) continue
    const score = r.topic === topic ? 100000 : topicSpecificity(r.topic ?? '')
    if (score >= bestScore) {
      best = r
      bestScore = score
    }
  }
  return best
}

/** 一条规则的两个字段清单：只显示（include）和排除（exclude）。
 *  旧配置的 hide 规则（Paths 里是排除字段）也按排除清单读，界面上编辑时会自动迁成新的 pick + Exclude 写法。 */
export function ruleLists(r: MsgFieldRule): { include: string[]; exclude: string[] } {
  if (r.mode === 'off') return { include: [], exclude: [] }
  if (r.mode === 'hide') return { include: [], exclude: r.paths ?? [] }
  return { include: r.paths ?? [], exclude: r.exclude ?? [] }
}

/** 规则有没有在过滤：off 是明确不过滤（也要保留，用来盖住范围更宽的规则），pick 要至少有一个字段。 */
export function ruleActive(r: MsgFieldRule): boolean {
  if (r.mode === 'off') return true
  const l = ruleLists(r)
  return l.include.length > 0 || l.exclude.length > 0
}

/** 规则清单里的一句话说明。 */
function ruleSummary(r: MsgFieldRule): string {
  if (r.mode === 'off') return '不过滤'
  const { include, exclude } = ruleLists(r)
  if (include.length > 0 && exclude.length > 0) return `显示 ${include.length} · 排除 ${exclude.length}`
  if (include.length > 0) return `只显示 ${include.length}`
  if (exclude.length > 0) return `排除 ${exclude.length}`
  return '未选字段'
}

/** 规则可以针对的协议，和翻译规范那一份一致。 */
const PROTOCOLS = [
  { id: 'mqtt', label: 'MQTT' },
  { id: 'ws', label: 'WebSocket' },
  { id: 'kafka', label: 'Kafka' },
  { id: 'redis', label: 'Redis' },
  { id: 'rocketmq', label: 'RocketMQ' },
  { id: 'serial', label: '串口' },
  { id: 'modbus', label: 'Modbus' },
]

/** 读一个记在本机的开关。 */
function pref(key: string, fallback: string): string {
  try {
    return localStorage.getItem(key) ?? fallback
  } catch {
    return fallback
  }
}

/** 记一个开关在本机。存不下就算了。 */
function savePref(key: string, value: string) {
  try {
    localStorage.setItem(key, value)
  } catch {
    // 存不下就算了
  }
}

/** FieldsDialog 是“内容里的字段”的规则库。connId、topic 是打开它的那条连接和主题：新建规则时默认的范围是当前主题，
 *  字段清单也从这条连接最近的消息里认。 */
export function FieldsDialog({ connId, topic, onClose }: { connId: string; topic: string; onClose: () => void }) {
  const saveSettings = useStore((s) => s.saveSettings)
  const settings = useStore((s) => s.settings)
  const specStamp = useStore((s) => s.specStamp)
  const connProtocol = useStore((s) => s.connections.find((c) => c.id === connId)?.protocol) ?? ''
  const rules: readonly MsgFieldRule[] = settings?.msgRules ?? []
  // 左右分栏的边界能拖，左栏宽度记在本机
  const pane = useSplit('fieldsLib', 280, 200, 520, 320)
  const applied = useMemo(() => ruleForTopic(rules, connProtocol, topic), [rules, connProtocol, topic])

  // 选中的规则：打开时先选管着当前主题的那条，没有就选最后记的一条，再没有就不选
  const [sel, setSel] = useState(() => {
    if (applied) return ruleKey(applied)
    return rules.length > 0 ? ruleKey(rules[rules.length - 1]) : ''
  })
  const cur = useMemo(() => rules.find((r) => ruleKey(r) === sel) ?? null, [rules, sel])
  // 字段清单编辑哪一份：只显示（include）还是排除（exclude）
  const [kind, setKind] = useState<'include' | 'exclude'>('include')
  // 选中的那条被删掉了（或者被后端归一化并掉了）：换成清单里的最后一条
  useEffect(() => {
    if (cur) return
    setSel(rules.length > 0 ? ruleKey(rules[rules.length - 1]) : '')
  }, [cur, rules])

  /** 改选中规则里的某几项，立刻存盘。主题范围、协议都相同的多条后端只留最后一条。 */
  const patch = (p: Partial<MsgFieldRule>) => {
    if (!cur) return
    void saveSettings({ msgRules: [...rules.filter((r) => r !== cur), { ...cur, ...p }] })
  }
  const addRule = () => {
    const r: MsgFieldRule = { topic, protocol: '', mode: 'pick', paths: [], exclude: [] }
    void saveSettings({ msgRules: [...rules, r] })
    setSel(ruleKey(r))
  }
  const removeRule = () => {
    if (!cur) return
    void saveSettings({ msgRules: rules.filter((r) => r !== cur) })
  }

  // —— 字段：从这条连接、这个主题最近的消息里认出来（和统计同一条接口）。路径去掉开头的 $.，和过滤时用的写法一致 ——
  const model = useTree(connId)
  const nodeId = model.selected ?? 0
  const [schema, setSchema] = useState<FieldInfo[] | null>(null)
  const [overflow, setOverflow] = useState(false)
  const [loadingSchema, setLoadingSchema] = useState(false)
  const loadSchema = async () => {
    setLoadingSchema(true)
    try {
      const [list, tooMany] = await svc.FieldSchema(connId, nodeId)
      setSchema(list ?? [])
      setOverflow(!!tooMany)
    } catch {
      // 连接关了的时候会走到这里，页签随即被收起
    } finally {
      setLoadingSchema(false)
    }
  }
  useEffect(() => {
    setSchema(null)
    if (!nodeId) return
    let cancelled = false
    void svc
      .FieldSchema(connId, nodeId)
      .then(([list, tooMany]) => {
        if (cancelled) return
        setSchema(list ?? [])
        setOverflow(!!tooMany)
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [connId, nodeId])

  // 字段的中文名（来自翻译规范），给树标名字；规范变了重取
  const [names, setNames] = useState<Record<string, TransField> | null>(null)
  useEffect(() => {
    let cancelled = false
    setNames(null)
    if (!nodeId) return
    void svc
      .NodeSpec(connId, nodeId)
      .then((got) => {
        if (!cancelled) setNames((got?.fields ?? null) as Record<string, TransField> | null)
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [connId, nodeId, specStamp])

  const fields = useMemo(() => (schema ?? []).map((f) => (f.path.startsWith('$.') ? { ...f, path: f.path.slice(2) } : f)), [schema])

  // 树的显示方式：逐行 / 同行、排序，和统计面板各记各的
  const [flat, setFlat] = useState(() => pref('msgclient.fieldsFlat', '0') === '1')
  const [sort, setSort] = useState<FieldSort>(() => {
    const v = pref('msgclient.fieldsSort', '')
    return v === 'az' || v === 'za' ? v : 'default'
  })
  const [closed, setClosed] = useState<Set<string>>(() => new Set())
  const [query, setQuery] = useState('')
  const q = query.trim().toLowerCase()
  const shown = useMemo(
    () => fields.filter((f) => q === '' || f.path.toLowerCase().includes(q) || (names?.[f.path]?.name ?? '').toLowerCase().includes(q)),
    [fields, q, names],
  )
  const allOpen = (open: boolean) => setClosed(open ? new Set() : new Set(buildFieldTree(fields).kids.map((k) => k.path).filter((p) => p !== '')))

  const lists = useMemo(() => (cur ? ruleLists(cur) : { include: [], exclude: [] }), [cur])
  const picked = useMemo(() => new Set(kind === 'include' ? lists.include : lists.exclude), [lists, kind])
  /** 把两个清单一起写回：当前编辑的是旧 hide 规则时顺手迁成新的 pick 写法。 */
  const patchLists = (include: string[], exclude: string[]) => {
    if (!cur) return
    patch({ mode: cur.mode === 'off' ? 'off' : 'pick', paths: include, exclude })
  }
  /** 勾选框：一组路径一起勾上或者去掉（加到当前正在编辑的那一份清单里）。 */
  const pickPaths = (paths: string[], on: boolean) => {
    if (!cur) return
    const set = new Set(kind === 'include' ? lists.include : lists.exclude)
    for (const p of paths) {
      if (on) set.add(p)
      else set.delete(p)
    }
    const next = [...set]
    if (kind === 'include') patchLists(next, lists.exclude)
    else patchLists(lists.include, next)
  }
  const clearPicked = () => {
    if (!cur) return
    if (kind === 'include') patchLists([], lists.exclude)
    else patchLists(lists.include, [])
  }
  // 手动加上的字段（最近的消息里没见过、按路径写进来的）
  const curList = kind === 'include' ? lists.include : lists.exclude
  const manual = curList.filter((p) => !fields.some((f) => f.path === p))
  const [typing, setTyping] = useState('')
  const addManual = () => {
    const p = typing.trim()
    if (p !== '' && !curList.includes(p)) {
      if (kind === 'include') patchLists([...lists.include, p], lists.exclude)
      else patchLists(lists.include, [...lists.exclude, p])
    }
    setTyping('')
  }
  // 换了规则先回到“只显示”那一栏
  useEffect(() => {
    setKind('include')
  }, [sel])
  // 新建了一条空规则：字段树先全部展开，直接勾
  useEffect(() => {
    if (cur && (cur.paths ?? []).length === 0 && fields.length > 0) setClosed(new Set())
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cur?.topic, fields.length > 0])

  return createPortal(
    <Modal title="内容里的字段" onClose={onClose} width={900} height={640} sizeKey="fields">
      <div className="fields-page">
        <div className="muted small fields-intro">
          规则按主题匹配，是全局的：一处添加，所有连接都能用（也可以只给某种协议）。消息列表里一个主题只用管着它的那条规则，几条都匹配时用最具体的；
          没有规则管着的主题按 设置 → 消息列表 里的默认值。每条规则可以同时设置“只显示的字段”和“排除的字段”：排除会从只显示的结果里再去掉。
        </div>
        <div className="fields-lib">
          <div className="fields-rules" style={pane.style}>
            <div className="mapping-list-head">
              <span>规则</span>
              <span className="muted small">{rules.length === 0 ? '还没有' : `${rules.length} 条`}</span>
              <span className="spacer" />
              <IconButton icon="plus" title={`新建一条规则，管“${topic || '所有主题'}”`} onClick={addRule} />
            </div>
            <div className="mapping-items">
              {rules.length === 0 && <div className="muted small mapping-empty">还没有规则。点右上角的加号新建一条，管住当前主题的内容显示。</div>}
              {rules.map((r) => (
                <button key={ruleKey(r)} type="button" className={'mapping-item is-topic' + (ruleKey(r) === sel ? ' is-active' : '')} title={r.topic || '（所有主题）'} onClick={() => setSel(ruleKey(r))}>
                  <span className="mono ellipsis">{r.topic || '（所有主题）'}</span>
                  <span className="muted small nowrap">
                    {r.protocol ? `${r.protocol} · ` : ''}
                    {ruleSummary(r)}
                  </span>
                  {/* 这个主题正被这条规则管着：标出来 */}
                  {applied && ruleKey(applied) === ruleKey(r) && <span className="tag fields-applied">管着当前主题</span>}
                </button>
              ))}
            </div>
          </div>
          {/* 左右分栏的分隔条：紧跟在左栏后面（useSplit 靠“前一个元素”找左栏） */}
          <SplitHandle onStart={pane.start} onReset={pane.reset} />
          <div className="fields-edit">
            {!cur ? (
              <div className="muted small mapping-empty">
                <Icon name="filter" size={26} />
                <div>左边选一条规则，右边改它管哪些主题、怎么过滤、选哪些字段。</div>
                <div>内容是 JSON 时可以只显示选中的字段、排除选中的字段，或者两者同时用。</div>
              </div>
            ) : (
              <>
                <div className="fields-rule-head">
                  {/* 三个字段排成一行，标签短、说明做成悬浮提示（2026-12-15 用户：这一页样式要优化——
                      原来三条说明都跟在标签后面，标题栏被撑成五六行，和逐条编辑那一页的样子也不一致）。
                      外面用 div 不用 label：label 会把点击转发给里面第一个可标注控件（自绘下拉的按钮），
                      一次点击触发两遍，列表刚展开就被收起 */}
                  <div className="fields-pick-field" title="写法同订阅的过滤器：+ 匹配一级，# 在末尾匹配剩下的所有级；留空表示所有主题">
                    <span className="fields-pick-label">主题范围</span>
                    <input className="input input-sm mono" spellCheck={false} value={cur.topic ?? ''} placeholder={topic || '例如 thing/product/+/osd'} onChange={(e) => patch({ topic: e.target.value })} />
                  </div>
                  <div className="fields-pick-field is-narrow" title="只给这个协议的连接用；不限协议时所有连接都按主题匹配">
                    <span className="fields-pick-label">协议</span>
                    <Select className="input input-sm fields-proto" value={cur.protocol ?? ''} onChange={(v) => patch({ protocol: v })}>
                      <option value="">不限协议</option>
                      {PROTOCOLS.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.label}
                        </option>
                      ))}
                    </Select>
                  </div>
                  <div className="fields-pick-field is-narrow" title="过滤字段时按右边两个清单（只显示 / 排除）过滤；选“不过滤”用来盖住范围更宽的规则">
                    <span className="fields-pick-label">方式</span>
                    <Select className="input input-sm" value={cur.mode === 'off' ? 'off' : 'pick'} onChange={(v) => patch({ mode: v })}>
                      <option value="pick">过滤字段</option>
                      <option value="off">不过滤（盖住范围更宽的规则）</option>
                    </Select>
                  </div>
                  {/* 删除在右边：用 margin-left:auto 的分组，标题栏折行时它也靠右，不会孤零零落在左边（2026-12-15 用户）。
                      图标按钮不带文字，三个字段才排得下同一行 */}
                  <span className="fields-rule-actions">
                    <IconButton icon="trash" title="删除这条规则" onClick={removeRule} />
                  </span>
                </div>
                {cur.mode !== 'off' && (
                  <>
                    <div className="fields-kind-row">
                      <SegTabs<'include' | 'exclude'>
                        value={kind}
                        onChange={setKind}
                        items={[
                          { value: 'include', label: `只显示 ${lists.include.length}`, title: '只保留勾选的字段（以及它们的下级）；一个都不勾表示不限制显示哪些字段' },
                          { value: 'exclude', label: `排除 ${lists.exclude.length}`, title: '从结果里去掉勾选的字段（以及它们的下级）；可以和只显示同时用' },
                        ]}
                      />
                      <span className="stats-pick-count">
                        {kind === 'include' ? (
                          <>
                            已选 <b>{lists.include.length}</b> 个显示字段
                          </>
                        ) : (
                          <>
                            已排除 <b>{lists.exclude.length}</b> 个字段
                          </>
                        )}
                      </span>
                      <span className="muted small fields-kind-hint">
                        {kind === 'include'
                          ? `只显示勾选的字段（勾父字段会连下级一起保留）；不勾就是显示全部字段${lists.exclude.length > 0 ? `，另外排除 ${lists.exclude.length} 个字段` : '，也可以在“排除”里再去掉一些字段'}。`
                          : `勾选的字段会从内容里去掉${lists.include.length > 0 ? `（在“只显示 ${lists.include.length} 个”的结果里再去掉）` : '，其余字段都保留'}。`}
                      </span>
                    </div>
                    <div className="stats-pick fields-pick">
                      <Button disabled={fields.length === 0} title="把当前清单的所有字段都勾上" onClick={() => pickPaths(fields.map((f) => f.path), true)}>
                        全选
                      </Button>
                      <IconButton
                        icon="broom"
                        title={kind === 'include' ? '清空显示字段（清空后不限制显示哪些字段）' : '清空排除字段'}
                        disabled={picked.size === 0}
                        onClick={clearPicked}
                      />
                      <i className="pick-sep" />
                      <SegTabs<'row' | 'flat'>
                        value={flat ? 'flat' : 'row'}
                        onChange={(v) => {
                          setFlat(v === 'flat')
                          savePref('msgclient.fieldsFlat', v === 'flat' ? '1' : '0')
                        }}
                        items={[
                          { value: 'row', label: '逐行', title: '一个字段一行，按层级缩进（照格式化视图的样子）' },
                          { value: 'flat', label: '同行', title: '同一个对象下的字段一行排多个，放不下折行' },
                        ]}
                      />
                      <Select
                        className="input input-sm stats-sort"
                        title="字段名排序：按清单本来的顺序，或者按名称升序、降序。只换同一层里字段的先后"
                        value={sort}
                        onChange={(v) => {
                          setSort(v === 'az' || v === 'za' ? v : 'default')
                          savePref('msgclient.fieldsSort', v)
                        }}
                      >
                        <option value="default">不排序</option>
                        <option value="az">A→Z</option>
                        <option value="za">Z→A</option>
                      </Select>
                      {q === '' && (
                        <>
                          <IconButton icon="unfold" title="全部展开" onClick={() => allOpen(true)} />
                          <IconButton icon="fold" title="只留最上面一层" onClick={() => allOpen(false)} />
                        </>
                      )}
                      <IconButton icon="refresh" title="用现在的消息重新列一遍字段" disabled={loadingSchema} onClick={() => void loadSchema()} />
                      <div className="inline-filter">
                        <Icon name="search" size={13} />
                        <input className="input" placeholder="过滤字段或中文名…" value={query} onChange={(e) => setQuery(e.target.value)} />
                        {query && <IconButton icon="close" title="清除" onClick={() => setQuery('')} />}
                      </div>
                    </div>
                    <div className="stats-body">
                    <FieldTree
                      fields={q === '' ? fields : shown}
                      picked={picked}
                      onPick={pickPaths}
                      names={names}
                      showTrans
                      flat={flat}
                      sort={sort}
                      filtering={q !== ''}
                      closed={closed}
                      onClosedChange={setClosed}
                      overflow={overflow}
                      emptyText={schema === null ? (nodeId ? '正在从最近的消息里认字段…' : '先在主题树里选一个主题，这里列出它最近的消息里出现过的字段。') : '最近的消息里没有认出 JSON 字段。可以按路径手动加上'}
                    />
                    </div>
                    {/* 手动加字段：最近的消息里还没出现过的字段，按路径写进来（例如偶尔才上报的字段） */}
                    <div className="fields-manual">
                      <Icon name="plus" size={13} />
                      <input
                        className="input input-sm mono"
                        spellCheck={false}
                        placeholder={`手动加一个${kind === 'include' ? '显示' : '排除'}字段路径，回车添加，例如 data.state、items[].id`}
                        value={typing}
                        onChange={(e) => setTyping(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') addManual()
                          if (e.key === 'Escape') {
                            e.stopPropagation()
                            setTyping('')
                          }
                        }}
                      />
                      {manual.map((p) => (
                        <button key={p} type="button" className="field-chip" title={`${p}（手动添加的${kind === 'include' ? '显示' : '排除'}字段，最近的消息里还没见到；点一下去掉）`} onClick={() => pickPaths([p], false)}>
                          <span className="mono ellipsis">{p}</span>
                          <Icon name="close" size={11} />
                        </button>
                      ))}
                    </div>
                  </>
                )}
              </>
            )}
          </div>
        </div>
      </div>
    </Modal>,
    document.body,
  )
}
