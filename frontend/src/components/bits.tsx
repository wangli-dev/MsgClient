// 几个在多处复用的小块：变化摘要、带层级配色的完整主题。
import type { MessageDigest } from '../types'
import { levelColor } from '../tree'
import { useStore } from '../store'

/**
 * DigestText 把“相对上一条变了什么”画成一小段，紧跟在消息后面。
 * 它和消息在同一条线上、是同一行的一部分，不另起一行：单独拆出来摆，看起来就像多了一条消息。
 * d.same 是“和上一条一样”时显示的文字；d.first 表示这个主题的第一条，没有可比的，什么都不显示。
 */
export function DigestText({ d, same = '同上一条' }: { d: MessageDigest; same?: string }) {
  if (d.first) return null
  if (d.same) return <span className="digest is-same">{same}</span>
  return (
    <span className="digest" title={`相对上一条的变化：${d.text}`}>
      <span className="digest-mark">变</span>
      <span className="digest-text">
        {d.text.split('  ').map((part, i) => {
          const eq = part.indexOf('=')
          // 去掉的字段没有等号，按减号开头认
          const kind = part.startsWith('+') ? ' is-add' : part.startsWith('-') ? ' is-del' : ''
          // 各项之间空两格。写成文字而不是用间距，这样整段太长时末尾才能显示省略号
          const gap = i > 0 ? '  ' : ''
          if (eq < 0)
            return (
              <span key={i} className={'digest-part' + kind}>
                {gap}
                {part}
              </span>
            )
          return (
            <span key={i} className={'digest-part' + kind}>
              {gap}
              <span className="digest-key">{part.slice(0, eq + 1)}</span>
              {part.slice(eq + 1)}
            </span>
          )
        })}
      </span>
    </span>
  )
}

/** DigestLoading 是变化摘要还没取回来时放的占位：大小和“变”字标记差不多，免得新消息一到、变化那一截先空一下再出来。 */
export function DigestLoading() {
  return (
    <span className="digest is-loading" title="正在和上一条对比">
      <span className="digest-mark">…</span>
    </span>
  )
}

/** TopicPath 把一个完整的主题按层级拆开显示，每一段用所在层级的颜色，中间的斜杠淡一些。 */
export function TopicPath({ topic, className = '' }: { topic: string; className?: string }) {
  const theme = useStore((s) => s.theme)
  const parts = topic.split('/')
  return (
    <span className={'topic-path ' + className}>
      {parts.map((part, i) => (
        <span key={i} className="topic-part">
          {i > 0 && <span className="topic-sep">/</span>}
          <span style={{ color: levelColor(i, theme) }}>{part}</span>
        </span>
      ))}
    </span>
  )
}
