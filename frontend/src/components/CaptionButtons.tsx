// 窗口右上角的最小化、最大化、关闭按钮。
// 窗口没有系统标题栏，这三个按钮由界面自己画；拖动顶栏就能移动窗口。
import { Window } from '@wailsio/runtime'
import { useMaximised } from '../useMaximised'
import { Icon } from './Icon'

/** CaptionButtons 是窗口右上角的三个窗口按钮。 */
export function CaptionButtons() {
  // 最大化着没有（按钮画成“向下还原”）；什么时候从哪里跟着变，见 useMaximised
  const maximised = useMaximised()

  return (
    <div className="caption">
      <button type="button" className="caption-btn" title="最小化" onClick={() => void Window.Minimise()}>
        <Icon name="minimise" size={16} />
      </button>
      <button type="button" className="caption-btn" title={maximised ? '向下还原' : '最大化'} onClick={() => void Window.ToggleMaximise()}>
        <Icon name={maximised ? 'restore' : 'maximise'} size={16} />
      </button>
      <button type="button" className="caption-btn is-close" title="关闭" onClick={() => void Window.Close()}>
        <Icon name="close" size={16} />
      </button>
    </div>
  )
}