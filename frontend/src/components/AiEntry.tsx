// 顶栏右边的“AI 助手”按钮。面板本身（AiPanel.tsx）是打开时才加载的，这个按钮单独放一个文件：
// 它被 App 直接引用，放在面板那个文件里的话整块面板都会跟着启动时的那一份代码一起加载。
import { useStore } from '../store'
import { IconButton } from './ui'

/** AiEntry 是顶栏右边的“AI 助手”按钮：开着的时候高亮。 */
export function AiEntry() {
  const open = useStore((s) => s.aiOpen)
  const setAiOpen = useStore((s) => s.setAiOpen)
  return <IconButton icon="sparkles" title="AI 助手" active={open} data-ai-toggle onClick={() => setAiOpen(!open)} />
}
