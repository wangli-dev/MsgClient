// 导出消息的对话框：选范围、格式和载荷的写法，然后由桌面端写出文件。
import { useState } from 'react'
import { errMsg, svc } from '../api'
import { useStore } from '../store'
import type { ExportRequest, NodeInfo } from '../types'
import { Button, Field, Modal, SegTabs } from './ui'

type Scope = ExportRequest['scope']
type Format = ExportRequest['format']
type Payload = ExportRequest['payload']

interface Props {
  connId: string
  /** 预选的范围：topic 是选中的节点及其下级，recent 是最近消息列表。 */
  scope: Scope
  /** 主题树里选中的节点，决定“当前主题”导出的到底是哪一段。 */
  node: NodeInfo | null
  onClose: () => void
}

const FORMAT_NOTES: Record<Format, string> = {
  jsonl: '每行一条 JSON 记录，适合用脚本处理。载荷本身是 JSON 时原样嵌入，否则作为字符串。',
  csv: '表格形式，可以用 Excel 直接打开。',
  txt: '一条消息写成一段，方便直接阅读。',
}

const PAYLOAD_NOTES: Record<Payload, string> = {
  text: '按文本写出。不是合法 UTF-8 的内容自动改用 Base64，编码一栏会注明。',
  base64: '一律写成 Base64，适合二进制内容。',
}

/** ExportDialog 导出一个范围里的历史消息。 */
export function ExportDialog({ connId, scope, node, onClose }: Props) {
  const toast = useStore((s) => s.toast)
  const canTopic = !!node
  const [which, setWhich] = useState<Scope>(canTopic ? scope : 'recent')
  const [format, setFormat] = useState<Format>('jsonl')
  const [payload, setPayload] = useState<Payload>('text')
  const [busy, setBusy] = useState(false)

  const doExport = async () => {
    setBusy(true)
    try {
      const n = await svc.ExportMessages(connId, { scope: which, node: which === 'topic' ? (node?.id ?? 0) : 0, format, payload })
      if (n > 0) toast(`已导出 ${n} 条消息`)
      onClose()
    } catch (e) {
      toast(errMsg(e), 'error')
    } finally {
      setBusy(false)
    }
  }

  const scopeNote =
    which === 'topic' && node
      ? `导出“${node.full}”${node.children > 0 ? '及其所有下级' : ''}收到的全部历史消息。`
      : '导出“最近消息”里的消息，所有主题混在一起，按到达先后排列。'

  return (
    <Modal title="导出消息" onClose={onClose} width={520} sizeKey="export">
      <div className="dialog-page export-page">
      <Field label="范围">
        <SegTabs<Scope>
          value={which}
          onChange={setWhich}
          items={[{ value: 'topic', label: node && node.children > 0 ? '当前分支' : '当前主题', disabled: !canTopic }, { value: 'recent', label: '最近消息' }]}
        />
      </Field>
      <div className="muted small export-note">{scopeNote}</div>

      <Field label="文件格式">
        <SegTabs<Format>
          value={format}
          onChange={setFormat}
          items={[{ value: 'jsonl', label: 'JSON Lines' }, { value: 'csv', label: 'CSV' }, { value: 'txt', label: '文本' }]}
        />
      </Field>
      <div className="muted small export-note">{FORMAT_NOTES[format]}</div>

      <Field label="消息内容">
        <SegTabs<Payload>
          value={payload}
          onChange={setPayload}
          items={[{ value: 'text', label: '文本' }, { value: 'base64', label: 'Base64' }]}
        />
      </Field>
      <div className="muted small export-note">{PAYLOAD_NOTES[payload]}</div>
      </div>

      <div className="dialog-foot">
        <Button onClick={onClose}>取消</Button>
        <Button kind="primary" icon="download" disabled={busy || (which === 'topic' && !canTopic)} onClick={() => void doExport()}>
          选择位置并导出
        </Button>
      </div>
    </Modal>
  )
}
