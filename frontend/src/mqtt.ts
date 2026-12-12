// MQTT 主题过滤器的匹配：+ 匹配一级，# 匹配剩下的所有级（这里要求 # 在末尾；桌面端对写在中间的 # 也放行，
// 那种写法本身不合法，界面上按标准的来）。
// 界面上按主题记的设置（内容字段过滤）用它来认“这条规则管不管当前主题”。

/** pattern 是否匹配 topic。空 pattern 匹配所有主题。 */
export function topicMatch(pattern: string, topic: string): boolean {
  if (pattern === '') return true
  if (pattern === topic) return true
  const p = pattern.split('/')
  const t = topic.split('/')
  for (let i = 0; i < p.length; i++) {
    if (p[i] === '#') return i === p.length - 1
    if (i >= t.length) return false
    if (p[i] !== '+' && p[i] !== t[i]) return false
  }
  return p.length === t.length
}

/** 规则有多具体：字面段越多越具体，带 # 的比不带的具体度低。用来在几条都匹配时挑最贴的那条。 */
export function topicSpecificity(pattern: string): number {
  if (pattern === '') return 0
  const segs = pattern.split('/')
  let literal = 0
  for (const s of segs) if (s !== '+' && s !== '#') literal++
  return literal * 100 + (segs[segs.length - 1] === '#' ? 0 : 10) + segs.length
}
