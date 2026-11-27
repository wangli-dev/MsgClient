// 采集过滤的编辑窗口：匹配的消息在计数和存储之前就被丢弃。
import { useState } from 'react'
import { errMsg, svc } from '../api'
import { useStore } from '../store'
import { linesToText, textToLines, type CaptureFilter } from '../types'
import { Alert, Button, FormRow, FormSection, Modal } from './ui'

interface Props {
  connId: string
  /** 当前生效的过滤条件。 */
  filter: CaptureFilter
  /** 当前过滤条件的问题说明：有写错的项，或者条件表达式在一些消息上算不出来。没有问题时为空。 */
  problem: string
  onClose: () => void
}

/** 条件表达式的几个例子，点一下填进输入框。 */
const EXPR_EXAMPLES = [
  { label: '容量低于 20', code: 'JSON.battery.capacity_percent < 20' },
  { label: '温度高于 30', code: 'JSON.temperature > 30' },
  { label: '只留某个前缀', code: 'Topic startsWith "farm/"' },
  { label: '内容包含关键字', code: 'Payload contains "error"' },
]

/** FilterDialog 编辑一个连接的采集过滤条件，保存后立即生效。 */
export function FilterDialog({ connId, filter, problem, onClose }: Props) {
  const toast = useStore((s) => s.toast)
  const refresh = useStore((s) => s.refreshConnections)
  const [draft, setDraft] = useState<CaptureFilter>({ ...filter, include: [...(filter.include ?? [])], exclude: [...(filter.exclude ?? [])], containsAny: [...(filter.containsAny ?? [])] })
  const [includeText, setIncludeText] = useState(linesToText(filter.include))
  const [excludeText, setExcludeText] = useState(linesToText(filter.exclude))
  const [containsText, setContainsText] = useState(linesToText(filter.containsAny))
  const [busy, setBusy] = useState(false)

  const build = (): CaptureFilter => ({ ...draft, include: textToLines(includeText), exclude: textToLines(excludeText), containsAny: textToLines(containsText) })

  const doSave = async () => {
    setBusy(true)
    try {
      await svc.SetFilter(connId, build())
      await refresh()
      onClose()
    } catch (e) {
      // 条件已经保存并生效，只是其中一项写错了：提示用户改正，窗口留着不关
      toast(errMsg(e), 'error')
      await refresh()
    } finally {
      setBusy(false)
    }
  }

  const clearAll = () => {
    setDraft({ ...draft, regex: '', minSize: 0, maxSize: 0, expr: '' })
    setIncludeText('')
    setExcludeText('')
    setContainsText('')
  }

  const size = (v: number) => (v > 0 ? String(v) : '')
  const setSize = (key: 'minSize' | 'maxSize', s: string) => setDraft((d) => ({ ...d, [key]: Math.max(0, Math.floor(Number(s) || 0)) }))

  return (
    <Modal title="采集过滤" onClose={onClose} width={680}>
      <div className="muted small dialog-intro">
        匹配的消息在计数和存储之前就被丢弃，用来压掉噪声。各项之间是与的关系。只想在列表里少显示一些、但保留统计的话，请用主题树和消息列表上的过滤框。
      </div>

      {problem && (
        <Alert kind="warn">
          <b>当前的过滤条件有问题：</b>
          {problem}
        </Alert>
      )}

      <FormSection title="主题">
        <FormRow label="只保留这些主题">
          <textarea className="input textarea mono" rows={2} value={includeText} placeholder="thing/#" onChange={(e) => setIncludeText(e.target.value)} />
        </FormRow>
        <FormRow label="丢弃这些主题">
          <textarea className="input textarea mono" rows={2} value={excludeText} placeholder={'$SYS/#'} onChange={(e) => setExcludeText(e.target.value)} />
        </FormRow>
        <div className="muted small form-note">一行一个，支持 + 和 #。两项都不填表示不限主题。</div>
      </FormSection>

      <FormSection title="内容">
        <FormRow label="包含任一关键字">
          <textarea className="input textarea mono" rows={2} value={containsText} onChange={(e) => setContainsText(e.target.value)} />
        </FormRow>
        <FormRow label="匹配正则">
          <input className="input mono grow" value={draft.regex ?? ''} placeholder="只检查内容的前 4096 字节" onChange={(e) => setDraft((d) => ({ ...d, regex: e.target.value }))} />
        </FormRow>
        <FormRow label="字节数">
          <span className="form-between">不小于</span>
          <input className="input input-num" type="number" min={0} value={size(draft.minSize)} onChange={(e) => setSize('minSize', e.target.value)} />
          <span className="form-between">且不大于</span>
          <input className="input input-num" type="number" min={0} value={size(draft.maxSize)} onChange={(e) => setSize('maxSize', e.target.value)} />
          <span className="form-unit">留空表示不限</span>
        </FormRow>
      </FormSection>

      <FormSection title="条件表达式">
        <FormRow label="表达式">
          <input
            className="input mono grow"
            value={draft.expr ?? ''}
            placeholder="JSON.battery.capacity_percent < 20"
            onChange={(e) => setDraft((d) => ({ ...d, expr: e.target.value }))}
          />
        </FormRow>
        <div className="muted small form-note">
          结果为真才保留。可以用 <code>Topic</code>、<code>Payload</code>（内容文本）、<code>Size</code>（字节数）、<code>QoS</code>、<code>Retain</code>，
          内容是 JSON 时还可以用 <code>JSON</code>。没有这个字段、内容不是 JSON 或者结果不为真的消息都会被丢弃。
        </div>
        <div className="examples">
          例子：
          {EXPR_EXAMPLES.map((ex) => (
            <button
              key={ex.code}
              type="button"
              className="example mono"
              title={`填入：${ex.code}`}
              onClick={() => {
                setDraft((d) => ({ ...d, expr: ex.code }))
                toast('已填入，可以修改后再保存')
              }}
            >
              {ex.label}
            </button>
          ))}
        </div>
      </FormSection>

      <div className="dialog-foot">
        <Button onClick={clearAll}>全部清空</Button>
        <span className="spacer" />
        <Button onClick={onClose}>取消</Button>
        <Button kind="primary" disabled={busy} onClick={() => void doSave()}>
          保存并生效
        </Button>
      </div>
    </Modal>
  )
}
