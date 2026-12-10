// 采集过滤的编辑窗口：匹配的消息在计数和存储之前就被丢弃，用来压掉噪声。
// 左边一列是几类条件（主题、内容、条件表达式），右边是选中的那一类，一屏只看一类，边距放宽。
import { useState } from 'react'
import { errMsg, svc } from '../api'
import { useStore } from '../store'
import { linesToText, textToLines, type CaptureFilter } from '../types'
import { Alert, Button, FormRow, SideModal } from './ui'

interface Props {
  connId: string
  /** 当前生效的过滤条件。 */
  filter: CaptureFilter
  /** 当前过滤条件的问题说明：有写错的项，或者条件表达式在一些消息上算不出来。没有问题时为空。 */
  problem: string
  onClose: () => void
}

type Page = 'topic' | 'content' | 'expr'

/** 条件表达式的几个例子，点一下填进输入框。 */
const EXPR_EXAMPLES = [
  { label: '电量低于 20', code: 'JSON.battery.capacity_percent < 20' },
  { label: '温度高于 30', code: 'JSON.temperature > 30' },
  { label: '只留某个前缀', code: 'Topic startsWith "farm/"' },
  { label: '内容包含关键字', code: 'Payload contains "error"' },
]

/** FilterDialog 编辑一个连接的采集过滤条件，保存后立即生效。 */
export function FilterDialog({ connId, filter, problem, onClose }: Props) {
  const toast = useStore((s) => s.toast)
  const refresh = useStore((s) => s.refreshConnections)
  const [page, setPage] = useState<Page>('topic')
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

  // 每一类里填了几项：显示在左边的分类后面，一眼看出条件设在哪一类里
  const count = {
    topic: textToLines(includeText).length + textToLines(excludeText).length,
    content: textToLines(containsText).length + (draft.regex ? 1 : 0) + (draft.minSize > 0 || draft.maxSize > 0 ? 1 : 0),
    expr: draft.expr ? 1 : 0,
  }
  const label = (p: Page, name: string) => (count[p] > 0 ? `${name} · ${count[p]}` : name)

  return (
    <SideModal<Page>
      title="采集过滤"
      nav={[
        { value: 'topic', label: label('topic', '主题'), icon: 'tree' },
        { value: 'content', label: label('content', '内容'), icon: 'messages' },
        { value: 'expr', label: label('expr', '条件表达式'), icon: 'format' },
      ]}
      value={page}
      onChange={setPage}
      onClose={onClose}
      width={820}
      sizeKey="filter"
      foot={
        <>
          <Button icon="broom" onClick={clearAll}>全部清空</Button>
          <span className="muted small">各类条件之间是与的关系：一条消息要同时满足才留下。</span>
          <span className="spacer" />
          <Button onClick={onClose}>取消</Button>
          <Button kind="primary" disabled={busy} onClick={() => void doSave()}>
            保存并生效
          </Button>
        </>
      }
    >
      {problem && (
        <Alert kind="warn">
          <b>当前的过滤条件有问题：</b>
          {problem}
        </Alert>
      )}
      <div className="settings-intro">
        匹配的消息在计数和存储之前就被丢弃，用来压掉噪声。
        {page === 'topic' && '只保留某些主题，或者丢掉某些主题。一行一个，支持 + 和 #。两项都不填表示不限主题。'}
        {page === 'content' && '按消息的内容来筛：包含哪些关键字、匹配什么正则、字节数在什么范围。'}
        {page === 'expr' && '写一条表达式，结果为真才保留。'}
        只想在列表里少显示一些、但保留统计的话，请用主题树和消息列表上的过滤框。
      </div>

      {page === 'topic' && (
        <div className="settings-page">
          <FormRow label="只保留这些主题">
            <textarea className="input textarea mono grow" rows={5} value={includeText} placeholder="thing/#" onChange={(e) => setIncludeText(e.target.value)} />
          </FormRow>
          <FormRow label="丢弃这些主题">
            <textarea className="input textarea mono grow" rows={5} value={excludeText} placeholder="$SYS/#" onChange={(e) => setExcludeText(e.target.value)} />
          </FormRow>
        </div>
      )}

      {page === 'content' && (
        <div className="settings-page">
          <FormRow label="包含任一关键字">
            <textarea className="input textarea mono grow" rows={4} value={containsText} placeholder="一行一个，内容里出现其中任何一个就留下" onChange={(e) => setContainsText(e.target.value)} />
          </FormRow>
          <FormRow label="匹配正则">
            <input className="input mono grow" value={draft.regex ?? ''} placeholder="只检查内容的前 4096 字节" spellCheck={false} onChange={(e) => setDraft((d) => ({ ...d, regex: e.target.value }))} />
          </FormRow>
          <FormRow label="字节数" hint="留空表示不限">
            <span className="form-between">不小于</span>
            <input className="input input-num" type="number" min={0} value={size(draft.minSize)} onChange={(e) => setSize('minSize', e.target.value)} />
            <span className="form-between">且不大于</span>
            <input className="input input-num" type="number" min={0} value={size(draft.maxSize)} onChange={(e) => setSize('maxSize', e.target.value)} />
          </FormRow>
        </div>
      )}

      {page === 'expr' && (
        <div className="settings-page">
          <FormRow label="表达式">
            <input
              className="input mono grow"
              value={draft.expr ?? ''}
              placeholder="JSON.battery.capacity_percent < 20"
              spellCheck={false}
              onChange={(e) => setDraft((d) => ({ ...d, expr: e.target.value }))}
            />
          </FormRow>
          <div className="muted small settings-intro">
            可以用 <code>Topic</code>、<code>Payload</code>（内容文本）、<code>Size</code>（字节数）、<code>QoS</code>、<code>Retain</code>，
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
        </div>
      )}
    </SideModal>
  )
}
