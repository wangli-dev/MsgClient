// 没有打开连接的页面（一个页签都没有，或者当前是新建的空白页签）：左边照常是连接面板，右边是空的提示。
// 和会话页面用同一套外壳，不再单独做一个欢迎页。
import { ConnectionList } from './ConnectionList'
import { Icon } from './Icon'
import { Drawer } from './ui'
import { useStore } from '../store'
import { newConnection } from '../types'
import { connectionDrawerWidth } from '../search'
import { loadRailOrder } from '../rail'

/** HomeView 是没有连接时显示的主界面。 */
export function HomeView() {
  const layout = useStore((s) => s.settings?.layout)
  const saveLayout = useStore((s) => s.saveLayout)
  const setEditing = useStore((s) => s.setEditing)
  const width = connectionDrawerWidth(layout)
  const order = loadRailOrder()
  const orderOf = (key: string) => order.indexOf(key) * 10
  return (
    <div className="session">
      {/* 图标栏照常摆出来，只有连接是能用的；其余的等打开了连接再亮起来 */}
      <nav className="rail">
        <button type="button" className="rail-btn is-active" title="连接" style={{ order: orderOf('conn') }}>
          <Icon name="link" size={20} />
        </button>
        <button type="button" className="rail-add" title="新建连接" style={{ order: orderOf('conn') + 5 }} onClick={() => setEditing(newConnection('mqtt'))}>
          <Icon name="plus" size={15} />
        </button>
        {[
          ['tree', '主题', 'tree'],
          ['messages', '消息', 'messages'],
        ].map(([icon, label, key]) => (
          <button key={icon} type="button" className="rail-btn" title={label} style={{ order: orderOf(key) }} disabled>
            <Icon name={icon} size={20} />
          </button>
        ))}
        <i className="rail-sep" />
        {[
          ['panelRight', '详情', 'main'],
          ['users', '客户端', 'clients'],
          ['record', '录制', 'record'],
          ['log', '日志', 'log'],
        ].map(([icon, label, key]) => (
          <button key={icon} type="button" className="rail-btn" title={label} style={{ order: orderOf(key) }} disabled>
            <Icon name={icon} size={20} />
          </button>
        ))}
        <i className="rail-sep" />
        <button type="button" className="rail-btn" title="发布" style={{ order: orderOf('publish') }} disabled>
          <Icon name="send" size={20} />
        </button>
      </nav>
      <div className="workspace">
        <div className="session-body">
          <Drawer side="left" open size={width} min={200} max={480} onResize={(size) => saveLayout({ sidebar: Math.min(480, Math.max(200, size)) })}>
            <ConnectionList embedded />
          </Drawer>
          <div className="main-col">
            <div className="main-card home-card">
              <Icon name="link" size={30} />
              <div className="home-title">双击左边的连接打开会话</div>
              <div className="muted small">也可以点顶栏的加号新建一个页签，再挑连接。Ctrl+F 可以快速筛连接。</div>
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}
