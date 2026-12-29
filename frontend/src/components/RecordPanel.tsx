// 录制页：把这个连接收到的消息（整个连接，或者指定的几个主题）录进一个文件，录好了可以直接交给 AI 分析。
// 文件开头有一段说明（哪个连接、录了哪些主题、什么时候开始的、你想让 AI 重点看什么），结尾有汇总，每条消息带主题、时间和方向。
// 它和详情、统计、客户端共用右边的一列，高度有限：表单在上面滚动，开始和停止固定在最下面一行，不用滚动就找得到。
import { useEffect, useRef, useState } from 'react'
import { errMsg, svc } from '../api'
import { fmtBytes, fmtElapsed, fmtNum } from '../format'
import { useStore, useUiInterval } from '../store'
import type { RecordState } from '../types'
import { Button, Field, IconButton, SegTabs } from './ui'

interface Props {
  connId: string
  /** 用户在别处点了“录制这个分支”时预先填好的范围，为空表示录整个连接。nonce 每次换一个新值。 */
  preset: { filter: string; nonce: number } | null
}

type Scope = 'all' | 'topics'
type Format = 'jsonl' | 'txt'

/** 复制内容时最多读多大的文件。太大了 AI 也读不完。 */
const COPY_LIMIT = 8 << 20

const FORMAT_NOTES: Record<Format, string> = {
  jsonl: '每行一条 JSON 记录，紧凑、不丢信息，适合交给 AI 做精确的分析。',
  txt: '一条消息写成一段，内容是 JSON 的可以美化，人也能直接读。',
}

/** RecordPanel 是录制页。 */
export function RecordPanel({ connId, preset }: Props) {
  const toast = useStore((s) => s.toast)
  const connName = useStore((s) => s.connections.find((c) => c.id === connId)?.name ?? '')
  const [state, setState] = useState<RecordState | null>(null)
  const markRecording = useStore((s) => s.markRecording)
  const [scope, setScope] = useState<Scope>('all')
  const [topics, setTopics] = useState('')
  const [format, setFormat] = useState<Format>('jsonl')
  const [pretty, setPretty] = useState(false)
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const [now, setNow] = useState(Date.now())
  // 界面刷新的节拍：窗口在后台时放慢，最小化或者离开久了就停（见 store 的 UiCadence）
  const pollMs = useUiInterval(state?.on ? 1000 : 2000)
  const clockMs = useUiInterval(1000)
  const lastPreset = useRef(0)
  /** 上一次看到的是不是在录制：用来发现“刚刚停下来”并提示文件路径。 */
  const wasOn = useRef(false)

  /** 收下桌面端报回来的录制状态，并让图标栏上的红点跟着变。
   *  从“正在录制”变成“没在录制”时（手动停止或者录制器自己停下），提示文件存在哪里并给一个打开文件夹的按钮。 */
  const apply = (st: RecordState | null) => {
    const prev = wasOn.current
    wasOn.current = !!st?.on
    setState(st)
    markRecording(connId, !!st?.on)
    if (prev && !st?.on && st?.path) {
      const text = `录制已结束：${fmtNum(st.messages)} 条，${fmtBytes(st.bytes)}${st.err ? `（${st.err}）` : ''}\n文件：${st.path}`
      toast(text, st.err ? 'error' : 'info', {
        label: '打开文件夹',
        run: () => void svc.ShowRecordFolder(connId).catch((e) => toast(errMsg(e), 'error')),
      })
    }
  }

  // 面板开着的时候每秒取一次进度；录制器自己停下来（文件到了上限、写盘出错）也是靠这一次发现的
  useEffect(() => {
    let stopped = false
    const tick = async () => {
      try {
        const st = await svc.RecordState(connId)
        if (!stopped) apply(st)
      } catch {
        // 连接关了
      }
    }
    void tick()
    if (pollMs === 0) return
    // 正在录制时每秒取一次进度；没在录制时两秒一次就够。面板开着时时间每秒重画（关了不跑定时器）。
    // 取进度和时钟同一个节拍时不另起定时器
    const timer = window.setInterval(() => {
      void tick()
      setNow(Date.now())
    }, pollMs)
    const clock = clockMs !== pollMs ? window.setInterval(() => setNow(Date.now()), clockMs) : 0
    return () => {
      stopped = true
      window.clearInterval(timer)
      window.clearInterval(clock)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connId, state?.on, pollMs, clockMs])

  // 从主题树的右键菜单带着范围过来：填进“指定的主题”
  const presetFilter = preset?.filter ?? ''
  const presetNonce = preset?.nonce ?? 0
  useEffect(() => {
    if (!preset || presetNonce === lastPreset.current) return
    lastPreset.current = presetNonce
    setScope('topics')
    setTopics((old) => (old.split('\n').includes(presetFilter) ? old : [presetFilter, ...old.split('\n').filter((l) => l.trim() !== '')].join('\n')))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [presetNonce, presetFilter])

  const start = async () => {
    setBusy(true)
    try {
      apply(
        await svc.StartRecord(connId, {
          topics: scope === 'topics' ? topics.split('\n').map((l) => l.trim()).filter((l) => l !== '') : [],
          format,
          pretty,
          note: note.trim(),
        }),
      )
      toast('开始录制')
    } catch (e) {
      toast(`开始录制失败：${errMsg(e)}`, 'error')
    } finally {
      setBusy(false)
    }
  }

  const stop = async () => {
    setBusy(true)
    try {
      // 停止后的提示（带文件路径和“打开文件夹”）在 apply 里统一弹
      apply(await svc.StopRecord(connId))
    } catch (e) {
      toast(errMsg(e), 'error')
    } finally {
      setBusy(false)
    }
  }

  /** 把文件内容放进剪贴板，直接粘给 AI。文件太大时只复制前面的一部分。 */
  const copyContent = async () => {
    try {
      const [text, full] = await svc.RecordFile(connId, COPY_LIMIT)
      await svc.ClipboardSetText(text)
      toast(full ? `已复制全部内容，${fmtNum(text.length)} 个字符` : `文件比较大，只复制了前面 ${fmtNum(text.length)} 个字符。要全部的话请直接把文件发给 AI`, full ? 'info' : 'error')
    } catch (e) {
      toast(errMsg(e), 'error')
    }
  }

  const copyPath = async () => {
    try {
      const st = await svc.RecordState(connId)
      await svc.ClipboardSetText(st.path)
      toast('已复制文件的路径')
    } catch (e) {
      toast(errMsg(e), 'error')
    }
  }

  const discard = async () => {
    try {
      await svc.DiscardRecord(connId)
      apply(await svc.RecordState(connId))
      toast('已经删除上一次的录制文件')
    } catch (e) {
      toast(errMsg(e), 'error')
    }
  }

  const recording = !!state?.on
  // 操作栏上的一句摘要：录的是哪个范围
  const scopeText = scope === 'topics' ? topics.split('\n').map((l) => l.trim()).filter((l) => l !== '').join('、') || '（还没填主题）' : '这个连接收到的全部消息'

  return (
    <div className="record-panel">
      <div className="record-body">
        {recording && state ? (
          <div className="card is-live">
            <div className="card-title">
              <i className="live-dot" />
              正在录制「{connName}」
            </div>
            <div className="record-nums">
              <span>
                <b className="mono">{fmtNum(state.messages)}</b> <span className="muted">条</span>
              </span>
              <span>
                <b className="mono">{fmtBytes(state.bytes)}</b>
              </span>
              {state.dropped > 0 && (
                <span className="warn-text" title="消息来得太快，磁盘写入跟不上，这些没有录进去">
                  丢了 {fmtNum(state.dropped)} 条
                </span>
              )}
            </div>
            <div className="muted small record-scope">{state.topics && state.topics.length > 0 ? `范围：${state.topics.join('、')}` : '范围：整个连接收到的消息'}</div>
            <div className="mono small muted ellipsis record-path" title={state.path}>
              {state.path}
            </div>
            <div className="muted small">关掉页签或者断开连接时，录制会自动停止，文件在该停的地方结尾。切到详情、统计或者别的页都不影响录制，图标栏上“录制”图标上的红点表示还在录。</div>
          </div>
        ) : (
          <div className="record-form">
            <div className="card">
              <Field label="录制范围">
                <SegTabs<Scope>
                  value={scope}
                  onChange={setScope}
                  items={[
                    { value: 'all', label: '整个连接', title: '这个连接收到的所有消息' },
                    { value: 'topics', label: '指定的主题', title: '只录匹配这几个主题过滤器的消息' },
                  ]}
                />
              </Field>
              {scope === 'topics' && (
                <Field label="主题过滤器" hint="一行一个，支持 + 和 #">
                  <textarea className="input textarea mono" rows={4} value={topics} placeholder={'thing/#\ndevice/+/status'} onChange={(e) => setTopics(e.target.value)} />
                </Field>
              )}
              <div className="muted small card-note">
                录的是这个连接收到的消息，以及你在发布抽屉里发出去的消息。被采集过滤丢掉的消息不会录。
                在主题树里右键一个主题或者分支，选“录制”，可以把范围直接带过来。
              </div>
            </div>
            <div className="card">
              <Field label="文件格式">
                <SegTabs<Format> value={format} onChange={setFormat} items={[{ value: 'jsonl', label: 'JSON Lines' }, { value: 'txt', label: '文本' }]} />
              </Field>
              <div className="muted small">{FORMAT_NOTES[format]}</div>
              {format === 'txt' && (
                <label className="check record-pretty">
                  <input type="checkbox" checked={pretty} onChange={(e) => setPretty(e.target.checked)} />
                  内容是 JSON 的消息美化后再写
                </label>
              )}
              <Field label="给 AI 的备注" hint="可空">
                <textarea className="input textarea" rows={3} value={note} placeholder="例如：重点看 battery 字段的变化，找出电压突然下降的时间点" onChange={(e) => setNote(e.target.value)} />
              </Field>
              <div className="muted small">备注会写在文件的开头和结尾，连同连接名称、录制的主题和时间范围一起，AI 不用再问这批消息是哪来的。</div>
            </div>
          </div>
        )}

        {!recording && state && state.path && (
          <div className="card">
            <div className="card-title">
              上一次的录制
              {state.err && <span className="err-text small">{state.err}</span>}
            </div>
            <div className="muted small">
              {fmtNum(state.messages)} 条 · {fmtBytes(state.bytes)}
              {state.dropped > 0 && ` · 丢了 ${fmtNum(state.dropped)} 条`}
              {state.until && state.since && ` · 录了 ${fmtElapsed(state.until - state.since)}`}
            </div>
            <div className="mono small muted ellipsis record-path" title={state.path}>
              {state.path}
            </div>
            <div className="record-actions">
              <Button kind="primary" icon="sparkles" onClick={() => void copyContent()} title="把文件内容放进剪贴板，直接粘给 AI。文件太大时只复制前面一部分">
                复制内容给 AI
              </Button>
              <Button icon="copy" onClick={() => void copyPath()}>
                复制路径
              </Button>
              <Button icon="folderOpen" onClick={() => void svc.ShowRecordFolder(connId).catch((e) => toast(errMsg(e), 'error'))}>
                打开文件夹
              </Button>
              <span className="spacer" />
              <IconButton icon="trash" title="删除这个录制文件" onClick={() => void discard()} />
            </div>
          </div>
        )}
      </div>

      {/* 操作栏固定在最下面：这一列不高的时候表单要滚动才看得全，开始和停止不能跟着滚走 */}
      <div className="record-bar">
        {recording && state ? (
          <>
            <i className="live-dot" />
            <span className="record-clock mono" title="已经录了多久">
              {fmtElapsed(now - state.since)}
            </span>
            <span className="record-nums">
              <span>
                <b className="mono">{fmtNum(state.messages)}</b> <span className="muted">条</span>
              </span>
              <span>
                <b className="mono">{fmtBytes(state.bytes)}</b>
              </span>
              {state.dropped > 0 && (
                <span className="warn-text" title="消息来得太快，磁盘写入跟不上，这些没有录进去">
                  丢了 {fmtNum(state.dropped)} 条
                </span>
              )}
            </span>
            {/* 停止紧跟在录了多少后面，和没录制时的“开始录制”在同一个位置（2026-12-28 用户：开始和停止别离太远） */}
            <Button kind="danger" icon="stop" disabled={busy} onClick={() => void stop()}>
              停止
            </Button>
          </>
        ) : (
          <>
            <Button kind="primary" icon="record" disabled={busy || (scope === 'topics' && topics.trim() === '')} onClick={() => void start()}>
              开始录制
            </Button>
            <span className="muted small ellipsis" title="录这个连接收到的消息，以及你在发布面板里发出去的消息。文件存在数据目录的 recordings 文件夹里，名字是连接名加开始时间">
              录 {scopeText}，存成 {format === 'jsonl' ? 'JSON Lines' : '文本'}文件
            </span>
          </>
        )}
      </div>
    </div>
  )
}
