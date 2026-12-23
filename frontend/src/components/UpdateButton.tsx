// 新版本的提示（2026-12-20 用户：自动检测是否有新版本，并在右上角工具栏提示下载更新按钮）。
// 状态在状态仓库的 update 里，由桌面端 internal/app/update.go 给：启动过一会儿查一次、之后每隔几小时再查，
// 有新版本时顶栏右边出现一个强调色的按钮（不加动画，性能优先），点开是版本、更新说明和几个操作。
// 设置窗口的“关于与更新”一页用的是同一组操作（UpdateActions）。更新相关的设置只由界面写：自动检查开关和“忽略此版本”。
import { useEffect, useRef, useState } from 'react'
import { errMsg, onEvent, svc } from '../api'
import { fmtBytes } from '../format'
import { useStore } from '../store'
import type { UpdateInfo } from '../types'
import { Icon } from './Icon'
import { askConfirm, Button, useDismiss } from './ui'

/** 已经提示过的更新结果：桌面端把它一直留在状态里，这里只提示一次。 */
let noticed = ''

/** takeUpdate 收下桌面端给的更新状态。 */
const takeUpdate = (info: UpdateInfo) => {
  useStore.setState({ update: info })
  if (info.notice && info.notice !== noticed) {
    noticed = info.notice
    useStore.getState().toast(info.notice)
  }
}

/** updateWanted 说这个版本要不要提示：用户点过“忽略此版本”的不提示，出了更新的版本会重新提示。 */
export const updateWanted = (info: UpdateInfo | null, skip: string | null | undefined) => !!info?.hasUpdate && !!info.latest && info.latest !== skip

/** UpdateActions 是新版本的几个操作：下载、安装并重启、打开发布页面、忽略此版本。
 * compact 为真时按钮在窄面板里挨着排、折行（顶栏的那个小面板）。skipped 为真时不给“忽略此版本”
 * （设置窗口里的设置是一份草稿，点“保存”时整份写回，会把别处刚记下的版本号冲掉）。 */
export function UpdateActions({ info, compact = false, skipped = false }: { info: UpdateInfo; compact?: boolean; skipped?: boolean }) {
  const toast = useStore((s) => s.toast)
  const saveSettings = useStore((s) => s.saveSettings)
  const [busy, setBusy] = useState(false)
  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true)
    try {
      await fn()
    } catch (e) {
      toast(errMsg(e), 'error')
    } finally {
      setBusy(false)
    }
  }
  const install = () =>
    run(async () => {
      const ok = await askConfirm({ title: '安装并重启', body: `会关闭这个窗口，换成新版本 ${info.latest} 以后重新打开。`, ok: '安装并重启' })
      if (ok) await svc.UpdateInstall()
    })
  const canFetch = info.canInstall && !!info.asset?.url
  return (
    <div className={'update-actions' + (compact ? ' is-compact' : '')}>
      {info.ready ? (
        <Button kind="primary" icon="refresh" disabled={busy || info.busy} onClick={() => void install()}>
          安装并重启
        </Button>
      ) : canFetch ? (
        <Button kind="primary" icon="download" disabled={busy || info.downloading || info.busy} onClick={() => void run(() => svc.UpdateDownload())}>
          {info.error?.startsWith('下载失败') ? '重新下载' : '下载更新'}
        </Button>
      ) : null}
      {info.pageUrl && (
        <Button icon="link" onClick={() => void run(() => svc.UpdateOpenPage())}>
          打开发布页面
        </Button>
      )}
      {!skipped && (
        <Button disabled={busy} onClick={() => void saveSettings({ updateSkip: info.latest })}>
          忽略此版本
        </Button>
      )}
      {(canFetch || info.ready) && !info.asset?.sha256 && <div className="update-note">发布页没有给校验值，下载后只核对文件大小。</div>}
    </div>
  )
}

/** UpdateButton 是顶栏右边的“新版本”提示，有新版本时才出现。点开的面板里看得到下载进度和失败的原因。 */
export function UpdateButton() {
  const info = useStore((s) => s.update)
  const skip = useStore((s) => s.settings?.updateSkip)
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  useDismiss(ref, open, () => setOpen(false))

  // 先取一次状态，之后跟着桌面端的事件变
  useEffect(() => {
    const off = onEvent<UpdateInfo>('update:state', takeUpdate)
    svc.UpdateState()
      .then((st) => st && takeUpdate(st))
      .catch(() => undefined)
    return off
  }, [])

  if (!info || !updateWanted(info, skip)) return null
  const pct = info.total > 0 ? Math.min(100, Math.round((info.received / info.total) * 100)) : 0
  return (
    <div className="anchor pop-right" ref={ref}>
      <button type="button" data-pop-toggle className="update-btn" title={`有新版本 ${info.latest}（现在是 ${info.current}）`} onClick={() => setOpen((o) => !o)}>
        <Icon name="download" size={14} />
        新版本 {info.latest}
      </button>
      {open && (
        <div className="popover update-pop">
          <div className="update-head">
            <span className="update-title">新版本 {info.latest}</span>
            <span className="muted small">当前 {info.current}</span>
          </div>
          {info.notes && <div className="update-notes">{info.notes}</div>}
          {info.downloading && (
            <div className="update-progress">
              <div className="update-bar">
                <span style={{ width: `${pct}%` }} />
              </div>
              <span className="muted small">
                {fmtBytes(info.received)}
                {info.total > 0 ? ` / ${fmtBytes(info.total)}` : ''}
              </span>
            </div>
          )}
          {info.error && <div className="update-error">{info.error}</div>}
          <UpdateActions info={info} compact />
        </div>
      )}
    </div>
  )
}
