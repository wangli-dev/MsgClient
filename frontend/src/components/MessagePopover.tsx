// 消息的悬浮卡片：鼠标停在主题树或者消息列表的一行上，浮出这条消息格式化后的内容。
import { useEffect, useState } from 'react'
import { loadPayload } from '../api'
import { decodeText, fmtBytes, fmtTime, hexDump, prettyJson } from '../format'
import { HoverCard, CopyButton } from './ui'

/** 悬浮卡片里最多显示多少个字符。 */
const PREVIEW_CHARS = 40000

/** 把载荷整理成悬浮卡片里显示的文本：JSON 就美化，二进制给十六进制，其余原样。太长的只给开头一段。 */
export function previewText(bytes: Uint8Array, size: number): string {
  if (bytes.length === 0) return '(空)'
  const text = decodeText(bytes, 'utf-8')
  // 开头有 NUL 的按二进制对待
  if (text.includes('\u0000')) return hexDump(bytes, 4096)
  const body = prettyJson(text) ?? text
  const head = body.length > PREVIEW_CHARS ? `${body.slice(0, PREVIEW_CHARS)}\n… 共 ${body.length.toLocaleString('en-US')} 个字符，只显示前面一段` : body
  // 载荷超过存储上限，历史里只留了前一段
  return bytes.length < size ? `${head}\n\n… 载荷超过存储上限，只保留了前一段` : head
}

/** 要在悬浮卡片里显示的一条消息。 */
export interface HoverMsg {
  seq: number
  topic: string
  recvAt: number
  size: number
}

interface Props {
  connId: string
  msg: HoverMsg
  /** 触发卡片的元素。 */
  anchor: HTMLElement | null
  onClose: () => void
  /** 鼠标移进卡片时调用，卡片就不会收起。 */
  onKeep: () => void
  /** 卡片放在元素的哪一边。 */
  placement?: 'right' | 'bottom'
  /** 卡片的最大宽度，默认 520。 */
  width?: number
}

/** MessagePopover 是一条消息的悬浮卡片：顶上一行是完整主题、时间和大小，下面是格式化后的内容。 */
export function MessagePopover({ connId, msg, anchor, onClose, onKeep, placement = 'right', width = 520 }: Props) {
  const [text, setText] = useState('')
  const [error, setError] = useState('')

  useEffect(() => {
    let cancelled = false
    setText('')
    setError('')
    loadPayload(connId, msg.seq)
      .then((bytes) => {
        if (!cancelled) setText(previewText(bytes, msg.size))
      })
      .catch(() => {
        if (!cancelled) setError('这条消息已经被淘汰出历史，取不到内容了。')
      })
    return () => {
      cancelled = true
    }
  }, [connId, msg.seq, msg.size])

  return (
    <HoverCard anchor={anchor} onClose={onClose} onKeep={onKeep} placement={placement} width={width} className="msg-popover">
      <div className="hover-card-head">
        <span className="mono ellipsis topic-full" title={msg.topic}>
          {msg.topic}
        </span>
        <CopyButton text={msg.topic} />
        <span className="muted nowrap">
          {fmtTime(msg.recvAt, true)} · {fmtBytes(msg.size)}
        </span>
      </div>
      <pre className="mono hover-card-body">{error || text || '正在读取…'}</pre>
    </HoverCard>
  )
}
