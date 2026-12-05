// 几个在多处复用的小块：变化摘要、带层级配色的完整主题。
import type { MessageDigest } from '../types'
import { levelColor } from '../tree'
import { useStore } from '../store'

/**
 * DigestText 把“相对上一条变没变”画成一个小胶囊，紧跟在消息后面。
 * 它和消息在同一条线上、是同一行的一部分，不另起一行：单独拆出来摆，看起来就像多了一条消息。
 * 只分“变”和“不变”两种，变了哪些字段不在这儿细说（鼠标停上去能看到）。
 * d.same 是“和上一条一样”；d.first 表示这个主题的第一条，没有可比的，什么都不显示。
 */
export function DigestText({ d }: { d: MessageDigest }) {
  if (d.first) return null
  if (d.same) return <span className="digest is-same">不变</span>
  return (
    <span className="digest" title={`相对上一条的变化：${d.text}`}>
      变
    </span>
  )
}

/** DigestLoading 是变化摘要还没取回来时放的占位：大小和“变”的胶囊差不多，免得新消息一到、变化那一截先空一下再出来。 */
export function DigestLoading() {
  return (
    <span className="digest is-loading" title="正在和上一条对比">
      …
    </span>
  )
}

/** TopicPath 把一个完整的主题按层级拆开显示，每一段用所在层级的颜色，中间的斜杠淡一些。 */
export function TopicPath({ topic, className = '' }: { topic: string; className?: string }) {
  const theme = useStore((s) => s.theme)
  const palette = useStore((s) => s.palette)
  const parts = topic.split('/')
  return (
    <span className={'topic-path ' + className}>
      {parts.map((part, i) => (
        <span key={i} className="topic-part">
          {i > 0 && <span className="topic-sep">/</span>}
          <span style={{ color: levelColor(i, theme, palette) }}>{part}</span>
        </span>
      ))}
    </span>
  )
}
