// 带层级配色的完整主题（TopicPath），主题树、消息列表、概览和详情里都在用。
import { levelColor } from '../tree'
import { useStore } from '../store'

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
