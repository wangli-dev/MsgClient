// 窗口是不是最大化着。右上角三个窗口按钮的图标、以及“最大化时边缘不能拖”都从这里取。
import { useEffect, useRef, useState } from 'react'
import { System, Window } from '@wailsio/runtime'
import { onEvent } from './api'

/** 运行库里的“窗口边缘可以拖”标志（drag.js）：它决定鼠标挨着窗口边缘时换不换成缩放的光标、按下时算不算开始拖边。
 *  桌面框架自己就是通过它通知界面的（Go 侧执行 window._wails.setResizable(...)），这里照着用。
 *  运行库以后改了写法、没有这个函数时什么都不做，光标另有样式表兜底（data-maximised）。 */
function setEdgeResizable(value: boolean): void {
  const host = window as unknown as { _wails?: { setResizable?: (v: boolean) => void } }
  host._wails?.setResizable?.(value)
}

/** useMaximised：窗口是不是最大化着。打开时问一次，之后跟着窗口事件走。
 *  “从最大化还原”有两条来路，都要认：点窗口按钮走桌面框架的接口，发 WindowUnMaximise；拖着顶栏往下拉、Win+方向键、
 *  点任务栏是系统直接还原的，只发 WindowRestore（拖动改窗口大小的过程中也一直发它，所以只在手上记着“最大化”、
 *  又收到 WindowRestore 时才再问一次）。只认前者的话，这样还原以后按钮上还画着“向下还原”。 */
export function useMaximised(): boolean {
  const [maximised, setMaximised] = useState(false)
  const current = useRef(false)
  current.current = maximised
  useEffect(() => {
    void Window.IsMaximised().then(setMaximised)
    const offs = [
      onEvent('common:WindowMaximise', () => setMaximised(true)),
      onEvent('common:WindowUnMaximise', () => setMaximised(false)),
      onEvent('common:WindowRestore', () => {
        if (current.current) void Window.IsMaximised().then(setMaximised)
      }),
    ]
    return () => offs.forEach((off) => off())
  }, [])
  useEffect(() => {
    // 根元素上记一笔：样式表据此把鼠标固定成箭头（兜底，见 styles.css）
    document.documentElement.toggleAttribute('data-maximised', maximised)
    // 最大化时四条边都拉不动（系统这时不处理拖边），把运行库的拖边标志关掉：鼠标在边缘不换成缩放箭头，
    // 按下也不算开始拖边（2026-12-15 用户：最大化后底边那条线还支持拖拽，但实际不能拖）
    if (System.IsWindows()) setEdgeResizable(!maximised)
  }, [maximised])
  return maximised
}