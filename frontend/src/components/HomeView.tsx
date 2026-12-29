// 没有打开连接的页面（一个页签都没有，或者当前是新建的空白页签）：连接列表固定摆在页面中间，
// 新建、分组、导入导出、双击打开、右键菜单、拖动排序都在里面，不用再点顶栏的“连接”把它叫出来。
import { ConnectionList } from './ConnectionList'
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
          <span className="rail-label">新建</span>
        </button>
        {[
          ['tree', '主题', 'tree'],
          ['messages', '消息', 'messages'],
        ].map(([icon, label, key]) => (
          <button key={icon} type="button" className="rail-btn" title={label} style={{ order: orderOf(key) }} disabled>
            <Icon name={icon} size={20} />
            <span className="rail-label">{label}</span>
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
            <span className="rail-label">{label}</span>
          </button>
        ))}
        <i className="rail-sep" />
        <button type="button" className="rail-btn" title="发布" style={{ order: orderOf('publish') }} disabled>
          <Icon name="send" size={20} />
          <span className="rail-label">发布</span>
        </button>
      </nav>
      <div className="workspace">
        {/* 连接列表固定摆在这里。双击一条连接打开它的会话；首页上不需要顶栏那个弹出面板 */}
        <div className="home-page">
          <div className="home-card">
            <ConnectionList />
          </div>
        </div>
      </div>
    </div>
  )
}
