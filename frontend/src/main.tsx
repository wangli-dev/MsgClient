import React from 'react'
import ReactDOM from 'react-dom/client'
import App from './App'
import './styles.css'
import './session.css'

/** Guard 是界面的最后一道兜底：下面哪一块渲染时出了错，不至于整个窗口白掉，而是把原因显示出来，还能点一下重新加载。 */
class Guard extends React.Component<{ children: React.ReactNode }, { error: Error | null }> {
  state = { error: null as Error | null }

  static getDerivedStateFromError(error: Error) {
    return { error }
  }

  render() {
    if (!this.state.error) return this.props.children
    return (
      <div className="crash">
        <div className="crash-title">界面出了点问题</div>
        <pre className="crash-detail">{String(this.state.error.stack || this.state.error)}</pre>
        <div className="muted small">连接本身没有断。点下面的按钮重新加载界面，打开着的页签需要重新打开。</div>
        <button type="button" className="btn btn-primary crash-reload" onClick={() => window.location.reload()}>
          重新加载界面
        </button>
      </div>
    )
  }
}

ReactDOM.createRoot(document.getElementById('root') as HTMLElement).render(
  <React.StrictMode>
    <Guard>
      <App />
    </Guard>
  </React.StrictMode>,
)
