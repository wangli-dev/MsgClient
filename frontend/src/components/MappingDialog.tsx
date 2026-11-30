// 字段翻译的规则窗口：给这条连接的某些主题配规则，把消息里不好记的取值（多半是数字）换成人看得懂的说明。
// 左边是已有的规则，右边是选中那条的细则：管哪些主题、哪个字段、显示成什么名字、每个取值翻译成什么。
// 取值可以自己去最近的消息里收集：点一下，最近的消息里这个字段出现过的值按次数列出来，对着填就行。
import { useEffect, useMemo, useState } from 'react'
import { errMsg, svc } from '../api'
import { useStore } from '../store'
import { type FieldMapping, type FieldValue } from '../types'
import { Icon } from './Icon'
import { Button, Field, IconButton, Modal } from './ui'

interface Props {
  connId: string
  /** 打开时预先填上的主题范围，可以为空。 */
  topic: string
  /** 打开时预先选上的字段路径，可以为空。 */
  field: string
  onClose: () => void
}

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

/** MappingDialog 编辑一个连接的字段翻译规则。 */
export function MappingDialog({ connId, topic, field, onClose }: Props) {
  const conn = useStore((s) => s.connections.find((c) => c.id === connId))
  const refresh = useStore((s) => s.refreshConnections)
  const toast = useStore((s) => s.toast)
  // 打开时带着主题范围或者字段进来的（从主题树的右键菜单、详情里右键一个值），而且还没有对应的规则：直接新建一条填好的，省得用户再点加号
  const [init] = useState(() => {
    const saved = (conn?.mappings ?? []).map((r) => ({ ...r }) as FieldMapping)
    // 已经有规则管着这个字段（主题范围也一样的最优先，其次随便哪一条同字段的）：直接选中它改，不另起一条重复的
    const same = saved.filter((r) => r.field === field)
    const found = same.findIndex((r) => (r.topic ?? '') === topic)
    if (found >= 0) return { rules: saved, cur: saved.indexOf(same[found]) }
    if (same.length > 0) return { rules: saved, cur: saved.indexOf(same[0]) }
    if (topic === '' && field === '') return { rules: saved, cur: -1 }
    return { rules: [...saved, { topic, field, name: '', values: {} }], cur: saved.length }
  })
  const [rules, setRules] = useState<FieldMapping[]>(init.rules)
  // 选中的是第几条规则；刚新建的那条直接选中
  const [cur, setCur] = useState(init.cur)
  const [fields, setFields] = useState<string[]>([])
  const [collecting, setCollecting] = useState(false)
  const [busy, setBusy] = useState(false)
  const [rows, setRows] = useState<ValueRow[]>([])
  const rule = cur >= 0 ? (rules[cur] ?? null) : null

  // 打开时列出最近的消息里出现过的字段，填“字段”的时候可以直接选
  useEffect(() => {
    svc.FieldSchema(connId, 0)
      .then(([list]) => setFields((list ?? []).map((f) => f.path)))
      .catch(() => undefined)
  }, [connId])

  // 换了一条规则，对照表跟着换成它的
  useEffect(() => {
    setRows(toRows(rule?.values))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cur])

  /** 改当前这条规则的某几项。 */
  const patch = (p: Partial<FieldMapping>) => setRules((old) => old.map((r, i) => (i === cur ? { ...r, ...p } : r)))

  const addRule = () => {
    setRules((old) => [...old, { topic, field, name: '', values: {} }])
    setRows([])
    setCur(rules.length)
  }

  const removeRule = () => {
    setRules((old) => old.filter((_, i) => i !== cur))
    setCur(-1)
  }

  /** 去最近的消息里收集这个字段出现过的取值：已有的行带上出现次数，没见过的取值添在前面。 */
  const collect = async () => {
    if (!rule?.field) {
      toast('先填好字段，再收集它的取值', 'error')
      return
    }
    setCollecting(true)
    try {
      const [values, tooMany] = await svc.FieldValues(connId, 0, rule.field)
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

  const doSave = async () => {
    setBusy(true)
    try {
      await svc.SaveMappings(connId, rules)
      await refresh()
      toast(rules.length > 0 ? `已保存 ${rules.length} 条翻译规则，历史里的消息也补上了翻译` : '已保存，不再翻译')
      onClose()
    } catch (e) {
      toast(errMsg(e), 'error')
    } finally {
      setBusy(false)
    }
  }

  // 规则的名字：起了名字用名字，没起就用字段路径的最后一段
  const nameOf = (r: FieldMapping) => r.name || r.field.replace(/^\$\.?/, '').split('.').filter((s) => s !== '[]').pop() || r.field
  // 还有多少个取值没填翻译
  const blank = rows.filter((r) => r.raw.trim() !== '' && r.text.trim() === '').length
  const sample = useMemo(() => {
    const filled = rows.filter((r) => r.raw.trim() !== '' && r.text.trim() !== '')
    if (!rule || filled.length === 0) return ''
    return `${nameOf(rule)}: ${filled[0].text}`
  }, [rows, rule])

  return (
    <Modal title="字段翻译" onClose={onClose} width={840}>
      <div className="mapping-body">
        <div className="mapping-list">
          <div className="mapping-list-head">
            <span>规则</span>
            <span className="spacer" />
            <IconButton icon="plus" title="添加一条规则" onClick={addRule} />
          </div>
          {rules.length === 0 && <div className="muted small mapping-empty">还没有规则。点右上角的加号添一条。</div>}
          {rules.map((r, i) => (
            <button key={i} type="button" className={'mapping-item' + (i === cur ? ' is-active' : '')} title={`${r.topic || '整条连接'}　${r.field}`} onClick={() => setCur(i)}>
              <span className="mapping-item-name ellipsis">{nameOf(r)}</span>
              <span className="muted small ellipsis mapping-item-topic">{r.topic || '全部主题'}</span>
            </button>
          ))}
        </div>
        <div className="mapping-edit">
          {!rule ? (
            <div className="muted small mapping-empty">
              <Icon name="translate" size={26} />
              <div>很多设备用数字表示状态，例如 1 是运行、2 是停机，只看数字不好记。</div>
              <div>给字段配一张“原值 → 含义”的对照表，之后每条消息旁边都会多出一项说明，例如“设备状态: 运行”。规则随连接保存。</div>
            </div>
          ) : (
            <>
              <Field label="主题范围" hint="写法同订阅的过滤器：+ 匹配一级，# 在末尾匹配剩下的所有级；留空表示整条连接">
                <input className="input mono" spellCheck={false} value={rule.topic ?? ''} placeholder="例如 farm/+/status" onChange={(e) => patch({ topic: e.target.value })} />
              </Field>
              <Field label="字段" hint="消息内容里的路径。$ 表示整个载荷；数组的元素写成 items[].state">
                <input className="input mono" list={'mapping-fields-' + connId} spellCheck={false} value={rule.field} placeholder="例如 data.state" onChange={(e) => patch({ field: e.target.value })} />
                <datalist id={'mapping-fields-' + connId}>
                  {fields.map((f) => (
                    <option key={f} value={f} />
                  ))}
                </datalist>
              </Field>
              <div className="grid-2">
                <Field label="显示名称" hint="可以不填，不填就用字段名">
                  <input className="input" value={rule.name ?? ''} placeholder="例如 设备状态" onChange={(e) => patch({ name: e.target.value })} />
                </Field>
                <Field label="取值对照表" hint="左边是消息里原来的值，右边是它的含义">
                  <Button icon="search" disabled={collecting || !rule.field} onClick={() => void collect()}>
                    {collecting ? '正在收集…' : '从最近的消息里收集取值'}
                  </Button>
                </Field>
              </div>
              <div className="mapping-values">
                <div className="mapping-values-head">
                  <span>原值</span>
                  <span>翻译</span>
                  <span />
                </div>
                {rows.length === 0 && <div className="muted small mapping-empty">对照表还是空的。点上面的按钮收集，或者点下面“添加一行”自己填。</div>}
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
      <div className="dialog-foot">
        {rule && (
          <Button icon="trash" onClick={removeRule}>
            删除这条规则
          </Button>
        )}
        <span className="muted small">保存后，之后进来的消息带着翻译，已经在历史里的消息也补上。</span>
        <span className="spacer" />
        <Button onClick={onClose}>取消</Button>
        <Button kind="primary" disabled={busy} onClick={() => void doSave()}>
          保存并生效
        </Button>
      </div>
    </Modal>
  )
}
