// 翻译规范的窗口。规范是全局的（规范库里一个文件一份，按主题匹配），所以窗口也只有一个：
// 从顶栏的“翻译规范”按钮、详情里的齿轮、连接编辑窗口里打开，不挂在某一条连接上。
// 三个页签：“规范库”管整份规范（导入、导出、停用、改名、删除），“逐条编辑”是一条一条地配规则（主题范围、字段、每个取值翻成什么），
// “规范说明”是写给 AI 的说明——把它和协议文档一起交给 AI，让它生成规范，再粘贴或选文件导入。
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { errMsg, svc } from '../api'
import { useStore, type SpecDialogState } from '../store'
import { type FieldMapping, type FieldValue, type SpecGuideParts, type SpecResult } from '../types'
import { Icon } from './Icon'
import { Alert, askConfirm, Button, ContextMenu, Field, IconButton, Modal, SegTabs, Select, SplitHandle, useSplit } from './ui'

type Tab = SpecDialogState['tab']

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

export function SpecDialog({ initial, onClose }: { initial: SpecDialogState; onClose: () => void }) {
  const toast = useStore((s) => s.toast)
  const list = useStore((s) => s.specList)
  const problem = useStore((s) => s.specProblem)
  const bumpSpec = useStore((s) => s.bumpSpec)
  const refreshConnections = useStore((s) => s.refreshConnections)
  const connections = useStore((s) => s.connections)
  const tabs = useStore((s) => s.tabs)

  const [tab, setTab] = useState<Tab>(initial.tab)
  const [busy, setBusy] = useState(false)
  // 两个页签里左右分栏的边界都能拖（2026-12-11 用户）：规范库左列、逐条编辑的规则清单，宽度各记在本机
  const lib = useSplit('specLib', 320, 200, 640, 320, 'msgclient.specLibW')
  const edit = useSplit('specEdit', 210, 150, 520, 380)

  // —— 规范库 ——
  const [sel, setSel] = useState(initial.specId ?? '')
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

  // 主题范围清单上的右键菜单：第几条规则（rulesList 的下标）和它是什么
  const [ruleMenu, setRuleMenu] = useState<{ x: number; y: number; index: number } | null>(null)

  /** 删除一条主题范围（清单右键或者行尾的删除按钮）。其余规则的先后保持不变。 */
  const removeRuleAt = async (index: number) => {
    if (!cur) return
    const r = cur.rulesList?.[index]
    if (!r) return
    const ok = await askConfirm({
      title: '删除主题范围',
      body: (
        <>
          从“{cur.name}”里删除主题范围“{r.topic || '（所有主题）'}”和它名下的 {r.fields} 个字段？用了它的消息不会再按它翻译。
        </>
      ),
      ok: '删除',
      danger: true,
    })
    if (!ok) return
    setBusy(true)
    try {
      await svc.DeleteSpecRule(cur.id, index)
      await bumpSpec()
      toast('已删除这条主题范围，所有用这份规范的连接立即生效')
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
  const [fields, setFields] = useState<string[]>([])
  const [collecting, setCollecting] = useState(false)
  const [rows, setRows] = useState<ValueRow[]>([])
  // “从最近的消息里收集取值”“字段的候选”看的是哪条连接最近收到的消息。只能看打开着的连接
  const [refConn, setRefConn] = useState(initial.connId ?? tabs.find((t) => connections.some((c) => c.id === t)) ?? connections[0]?.id ?? '')
  const rule = curRule >= 0 ? (rules[curRule] ?? null) : null
  // 逐条编辑的两级查找（2026-12-11 用户：先找主题，再找字段）：第一步选主题范围，第二步在这个主题范围里选字段
  const [ruleTopic, setRuleTopic] = useState('')

  /** 读出一份规范的规则，带着要预先选上的字段（从详情里右键一个值进来时有）。 */
  const loadRules = async (id: string, want?: { topic: string; field: string }) => {
    try {
      const got = (await svc.SpecRules(id)) ?? []
      const saved = got.map((r) => ({ ...r }))
      let pick = saved.length > 0 ? 0 : -1
      if (want && want.field !== '') {
        // 已经有规则管着这个字段（主题范围也一样的最优先，其次随便哪一条同字段的）：直接选中它改，不另起一条重复的
        const same = saved.filter((r) => r.field === want.field)
        const found = same.findIndex((r) => (r.topic ?? '') === want.topic)
        if (found >= 0) pick = saved.indexOf(same[found])
        else if (same.length > 0) pick = saved.indexOf(same[0])
        else {
          saved.push({ topic: want.topic, field: want.field, name: '', values: {} })
          pick = saved.length - 1
        }
      }
      setRules(saved)
      setCurRule(pick)
    } catch (e) {
      toast(errMsg(e), 'error')
      setRules([])
      setCurRule(-1)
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

  // 字段的候选：列出参考的连接最近的消息里出现过的字段，填“字段”的时候可以直接选
  useEffect(() => {
    if (tab !== 'rules' || !refConn) return
    let cancelled = false
    svc.FieldSchema(refConn, 0)
      .then(([got]) => {
        if (!cancelled) setFields((got ?? []).map((f) => f.path))
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [tab, refConn])

  // 换了一条规则，对照表跟着换成它的
  useEffect(() => {
    setRows(toRows(rule?.values))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [curRule])

  /** 改当前这条规则的某几项。 */
  const patch = (p: Partial<FieldMapping>) => setRules((old) => old.map((r, i) => (i === curRule ? { ...r, ...p } : r)))

  // 两级查找的派生数据：主题范围清单（保持规范里的先后，不重排）、按主题过滤后的规则、这个主题范围下的字段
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
  const shownRules = useMemo(() => rules.map((r, i) => ({ r, i })).filter(({ r }) => ruleTopic === '' || (r.topic ?? '') === ruleTopic), [rules, ruleTopic])
  const fieldChoices = useMemo(() => (ruleTopic === '' ? [] : [...new Set(rules.filter((r) => (r.topic ?? '') === ruleTopic && r.field).map((r) => r.field))]), [rules, ruleTopic])

  // 选中了一条规则（点清单、右键编辑进来的）：主题和字段的查找框跟着它
  useEffect(() => {
    if (curRule < 0) return
    const r = rules[curRule]
    if (!r) return
    setRuleTopic(r.topic ?? '')
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [curRule])

  const addRule = () => {
    setRules((old) => [...old, { topic: ruleTopic !== '' ? ruleTopic : (initial.topic ?? ''), field: '', name: '', values: {} }])
    setRows([])
    setCurRule(rules.length)
  }

  const removeRule = () => {
    setRules((old) => old.filter((_, i) => i !== curRule))
    setCurRule(-1)
    setRuleTopic('')
  }

  /** 去参考的连接最近的消息里收集这个字段出现过的取值：已有的行带上出现次数，没见过的取值添在前面。 */
  const collect = async () => {
    if (!rule?.field) {
      toast('先填好字段，再收集它的取值', 'error')
      return
    }
    setCollecting(true)
    try {
      const [values, tooMany] = await svc.FieldValues(refConn, 0, rule.field)
      const got: FieldValue[] = values ?? []
      const count = new Map(got.map((v) => [v.value, v.count]))
      const have = new Set(rows.map((r) => r.raw.trim()))
      const fresh: ValueRow[] = got.filter((v) => !have.has(v.value)).map((v) => ({ raw: v.value, text: '', count: v.count }))
      setRows([...fresh, ...rows.map((r) => ({ ...r, count: count.get(r.raw.trim()) }))])
      if (got.length === 0) toast('最近的消息里没有找到这个字段。核对一下字段路径，例如 data.state；数组的元素写成 items[].state')
      else if (tooMany) toast('这个字段的取值太多了，只列出了最近常见的那些')
      else if (fresh.length === 0) toast('最近的消息里没有新的取值')
    } catch (e) {
      toast(errMsg(e), 'error')
    } finally {
      setCollecting(false)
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
  const sample = useMemo(() => {
    const filled = rows.filter((r) => r.raw.trim() !== '' && r.text.trim() !== '')
    if (!rule || filled.length === 0) return ''
    return `${nameOf(rule)}: ${filled[0].text}`
  }, [rows, rule])
  const refOpen = tabs.includes(refConn)
  const editing = list.find((s) => s.id === editId) ?? null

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
    <Modal title="翻译规范" onClose={onClose} width={960} height={720} sizeKey="specs">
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
              {list.length === 0 && <div className="empty small">规范库是空的。把协议文档和“规范说明”一起交给 AI，让它生成规范，再从这里导入。</div>}
              {list.map((s) => (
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
                  <div className="spec-topics">
                    <div className="spec-topics-head">
                      主题范围<span className="muted small"> · 每条规则管一类消息，写法同订阅的过滤器；留空表示所有主题</span>
                    </div>
                    <div className="spec-topics-list">
                      {(cur.rulesList ?? []).map((r, i) => (
                        <div
                          key={i}
                          className="spec-topic"
                          onContextMenu={(e) => {
                            e.preventDefault()
                            setRuleMenu({ x: e.clientX, y: e.clientY, index: i })
                          }}
                        >
                          {/* topic 完整展示：放不下时截短，鼠标悬浮看全量（2026-12-11 用户）；右键这条可以编辑或删除 */}
                          <span className="mono spec-topic-filter" title={r.topic || '（所有主题）'}>
                            {r.topic || '（所有主题）'}
                          </span>
                          {r.desc && (
                            <span className="muted small ellipsis spec-topic-desc" title={r.desc}>
                              {r.desc}
                            </span>
                          )}
                          <span className="muted small nowrap">{r.fields} 字段</span>
                          <IconButton icon="trash" className="spec-topic-del" title={`删除这条主题范围（右键还有“编辑”）`} onClick={() => void removeRuleAt(i)} />
                        </div>
                      ))}
                      {cur.rules === 0 && <div className="muted small">这份规范里还没有规则。点上面的“逐条编辑”一条一条加。</div>}
                    </div>
                  </div>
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
            <span className="spacer" />
            <span className="muted small nowrap" title="“从最近的消息里收集取值”和字段的候选，看的是这条连接最近收到的消息；只能看打开着的连接">
              参考的连接
            </span>
            <Select className="input input-sm spec-edit-conn" value={refConn} onChange={setRefConn} filter title="选一条连接；选项多时可以在列表顶上搜索">
              {connections.length === 0 && <option value="">（没有连接）</option>}
              {connections.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                  {tabs.includes(c.id) ? '' : '（没打开）'}
                </option>
              ))}
            </Select>
          </div>
          {list.length > 0 && (
            <div className="mapping-body">
              {/* 左栏的宽度能拖（右边紧跟一条 SplitHandle），记在本机（2026-12-11 用户）。
                  表头和“先找主题”的下拉固定在上面，只有下面的规则清单滚动：下拉的列表这才伸得出去，不被窄栏裁掉 */}
              <div className="mapping-list" style={edit.style}>
                <div className="mapping-list-head">
                  <span>规则</span>
                  <span className="muted small">{rules.length} 条</span>
                  <span className="spacer" />
                  <IconButton icon="plus" title="添加一条规则" disabled={!editId} onClick={addRule} />
                </div>
                {/* 先找主题（2026-12-11 用户）：列出这份规范里出现过的主题范围，选了以后清单里只剩这个主题范围的规则 */}
                <div className="mapping-topic">
                  <Select
                    className="input input-sm"
                    value={ruleTopic}
                    filter
                    title="先找主题：列出这份规范里出现过的主题范围，选了以后下面只列这个主题范围的规则；选“全部”列出所有"
                    onChange={(v) => {
                      setRuleTopic(v)
                      // 换了主题：字段清空、高亮跳到这个主题范围的第一条规则
                      const at = v === '' ? -1 : rules.findIndex((r) => (r.topic ?? '') === v)
                      setCurRule(at)
                    }}
                  >
                    <option value="">全部主题范围</option>
                    {ruleTopics.map((t) => (
                      <option key={t.value} value={t.value}>
                        {t.label}
                      </option>
                    ))}
                  </Select>
                </div>
                <div className="mapping-items">
                  {rules.length === 0 && <div className="muted small mapping-empty">还没有规则。点右上角的加号添一条。</div>}
                  {shownRules.map(({ r, i }) => (
                    <button key={i} type="button" className={'mapping-item' + (i === curRule ? ' is-active' : '')} title={`${r.topic || '所有主题'}　${r.field}`} onClick={() => setCurRule(i)}>
                      <span className="mapping-item-name ellipsis">{nameOf(r)}</span>
                      <span className="muted small ellipsis mapping-item-topic">{r.topic || '所有主题'}</span>
                    </button>
                  ))}
                </div>
              </div>
              {/* 左右分栏的分隔条：按住往左右拖，左栏跟着变宽变窄，拖过的宽度记在本机；双击回到默认 */}
              <SplitHandle onStart={edit.start} onReset={edit.reset} />
              <div className="mapping-edit">
                {!rule ? (
                  <div className="muted small mapping-empty">
                    <Icon name="translate" size={26} />
                    <div>很多设备用数字表示状态，例如 1 是运行、2 是停机，只看数字不好记。</div>
                    <div>给字段配一张“原值 → 含义”的对照表，之后每条消息旁边都会多出一项说明，例如“设备状态: 运行”。</div>
                    <div>这里的规则记在“{editing?.name ?? '这份规范'}”里，所有用它的连接都生效。</div>
                  </div>
                ) : (
                  <>
                    <Field label="主题范围" hint="写法同订阅的过滤器：+ 匹配一级，# 在末尾匹配剩下的所有级；留空表示所有主题">
                      <input className="input mono" spellCheck={false} value={rule.topic ?? ''} placeholder="例如 farm/+/status" onChange={(e) => patch({ topic: e.target.value })} />
                    </Field>
                    <Field label="字段" hint="消息内容里的路径。$ 表示整个载荷；数组的元素写成 items[].state。右边列出这个主题范围下已经配过的字段和参考连接里出现过的字段，选了就填进来">
                      <input className="input mono" spellCheck={false} value={rule.field} placeholder="例如 data.state" onChange={(e) => patch({ field: e.target.value })} />
                    </Field>
                    {/* 再找字段：这个主题范围下已经配过的字段 + 参考连接里出现过的字段，带搜索（2026-12-11 用户） */}
                    <div className="mapping-field-pick">
                      <Select
                        className="input input-sm"
                        value={fieldChoices.includes(rule.field) || fields.includes(rule.field) ? rule.field : ''}
                        filter
                        title="再找字段：上面是这份规范里这个主题范围已经配过的字段，下面是参考连接最近的消息里出现过的字段；列表顶上可以搜索"
                        onChange={(v) => patch({ field: v })}
                      >
                        {!fieldChoices.includes(rule.field) && !fields.includes(rule.field) && (
                          <option value="" disabled>
                            {rule.field === '' ? '选一个字段…' : `（当前：${rule.field}）`}
                          </option>
                        )}
                        {(fieldChoices.length > 0 ? [{ group: '这份规范里配过的', items: fieldChoices }, { group: '参考连接里出现过的', items: fields.filter((f) => !fieldChoices.includes(f)) }] : [{ group: '', items: fields }]).map(
                          (g) =>
                            g.items.map((f) => (
                              <option key={(g.group ? g.group + '\u0001' : '') + f} value={f}>
                                {g.group ? `【${g.group}】` : ''}
                                {f}
                              </option>
                            )),
                        )}
                      </Select>
                    </div>
                    <div className="grid-2">
                      <Field label="显示名称" hint="可以不填，不填就用字段名">
                        <input className="input" value={rule.name ?? ''} placeholder="例如 设备状态" onChange={(e) => patch({ name: e.target.value })} />
                      </Field>
                      <Field label="取值对照表" hint="左边是消息里原来的值，右边是它的含义">
                        <Button icon="search" disabled={collecting || !rule.field || !refOpen} title={refOpen ? undefined : '参考的连接没有打开，没有消息可看'} onClick={() => void collect()}>
                          {collecting ? '正在收集…' : '从最近的消息里收集取值'}
                        </Button>
                      </Field>
                    </div>
                    {/* 单位和备注（2026-12-12 用户：规范要能带备注、数值单位） */}
                    <div className="grid-2">
                      <Field label="单位" hint="数值的单位，例如 ℃、V、m/s。填了之后翻译里原值后面跟着单位；只填单位、不填对照表也算一条规则">
                        <input className="input" value={rule.unit ?? ''} placeholder="例如 ℃" onChange={(e) => patch({ unit: e.target.value })} />
                      </Field>
                      <Field label="备注" hint="协议文档里对这个字段的补充说明（取值范围、什么时候更新……），鼠标停在翻译上能看到">
                        <input className="input" value={rule.desc ?? ''} placeholder="例如 取值 0～100，每秒更新" onChange={(e) => patch({ desc: e.target.value })} />
                      </Field>
                    </div>
                    <div className="mapping-values">
                      <div className="mapping-values-head">
                        <span>原值</span>
                        <span>翻译</span>
                        <span />
                      </div>
                      {rows.length === 0 && <div className="muted small mapping-empty">对照表还是空的。点上面的按钮收集，或者点下面“添加一行”自己填；数值型的字段只填上面的单位也可以。</div>}
                      {rows.map((r, i) => (
                        <div key={i} className="mapping-value-row">
                          <input
                            className="input mono"
                            spellCheck={false}
                            value={r.raw}
                            title={r.count !== undefined ? `最近的消息里出现过 ${r.count} 次` : undefined}
                            onChange={(e) => editRows((old) => old.map((x, j) => (j === i ? { ...x, raw: e.target.value } : x)))}
                          />
                          <input className="input" value={r.text} placeholder="它的含义" onChange={(e) => editRows((old) => old.map((x, j) => (j === i ? { ...x, text: e.target.value } : x)))} />
                          <IconButton icon="close" title="删除这一行" onClick={() => editRows((old) => old.filter((_, j) => j !== i))} />
                        </div>
                      ))}
                      <Button icon="plus" onClick={() => editRows((old) => [...old, { raw: '', text: '' }])}>
                        添加一行
                      </Button>
                    </div>
                    {blank > 0 && <div className="muted small">还有 {blank} 个取值没填翻译。没填的取值在消息里显示成“{nameOf(rule)}: ?原值”。</div>}
                    {sample && (
                      <div className="mapping-sample">
                        显示效果：<span className="trans-item">{sample}</span>
                      </div>
                    )}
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
              label: '编辑这条规则',
              icon: 'edit',
              title: '到“逐条编辑”里改这个主题范围下的字段和对照表',
              onClick: () => {
                // 先选中这一条对应的规则：把主题范围和要预选的字段记下来，逐条编辑页按它挑
                wantEdit.current = { specId: cur.id, topic: cur.rulesList?.[ruleMenu.index]?.topic ?? '' }
                setTab('rules')
              },
            },
            { separator: true },
            { label: '删除这条主题范围', icon: 'trash', danger: true, onClick: () => void removeRuleAt(ruleMenu.index) },
          ]}
          onClose={() => setRuleMenu(null)}
        />
      )}

      <div className="dialog-foot">
        <span className="muted small">{tab === 'rules' ? '保存后，之后进来的消息带着翻译，已经在历史里的消息也补上。' : '导入的规范立即生效：之后进来的消息按它翻译，历史里的消息也补上。'}</span>
        <span className="spacer" />
        {tab === 'rules' && rule && (
          <Button icon="trash" onClick={removeRule}>
            删除这条规则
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
