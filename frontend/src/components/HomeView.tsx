// 没有打开连接的页面（一个页签都没有，或者当前是新建的空白页签）：中间是空提示。
// 连接列表收进了页签栏的弹出面板（点顶栏的“连接”），这里不再放它。
import { Icon } from './Icon'
import { useStore } from '../store'
import { newConnection } from '../types'
import { loadRailOrder } from '../rail'

/** HomeView 是没有连接时显示的主界面。 */
export function HomeView() {
  const setEditing = useStore((s) => s.setEditing)
  const order = loadRailOrder()
  const orderOf = (key: string) => order.indexOf(key) * 10
  return (
    <div className="session">
      {/* 图标栏照常摆出来，只有新建连接的加号能用；其余的等打开了连接再亮起来 */}
      <nav className="rail">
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
          <div className="main-col">
            <div className="main-card home-card">
              <Icon name="link" size={30} />
              <div className="home-title">双击左上角连接列表里的连接，打开会话</div>
              <div className="muted small">列表收起时点顶栏的“连接”再打开；新建、分组、导入导出都在那个面板里。</div>
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}
