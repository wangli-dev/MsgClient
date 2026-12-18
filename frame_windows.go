//go:build windows

package main

import (
	"sync/atomic"
	"syscall"
	"unsafe"

	"github.com/wailsapp/wails/v3/pkg/application"
)

// 窗口最大化时把四周的系统边框收掉。
//
// Windows 上的主窗口没有系统标题栏。桌面框架为了保住阴影、圆角和贴靠动画，会把系统边框往客户区里延伸一圈
// （DwmExtendFrameIntoClientArea，四条边各 1 像素；见 wails 的 webview_window_windows.go 里 extendFrameIntoClientArea）。
// 延伸出来的这一圈由系统画，盖在界面上面；窗口最大化以后它照样画着，屏幕四条边上就各留一条 1 像素的浅色线
// （2026-12-15 用户：最大化后底边有一条白线）。系统自己最大化的窗口是不带边框的。
//
// 桌面框架只在进出全屏时改这一圈，最大化、还原时不动，而且每次窗口被激活都会重新延伸一遍。所以在它的窗口过程
// 后面再挂一层（换掉窗口过程、处理完再转给原来的）：等它处理完按“现在是不是最大化”补一次——最大化就收掉，
// 从最大化还原就照它原来的样子（四条边各 1 像素）放回去。没收过就不动，免得动到桌面框架自己管的别的状态。

var (
	user32               = syscall.NewLazyDLL("user32.dll")
	dwmapi               = syscall.NewLazyDLL("dwmapi.dll")
	procIsZoomed         = user32.NewProc("IsZoomed")
	procSetWindowLongPtr = user32.NewProc("SetWindowLongPtrW")
	procCallWindowProc   = user32.NewProc("CallWindowProcW")
	procExtendFrame      = dwmapi.NewProc("DwmExtendFrameIntoClientArea")
)

// gwlpWndProc 是 SetWindowLongPtr 里换窗口过程的那个下标（-4）。
var gwlpWndProc = ^uintptr(3)

// framePrevProc 是桌面框架原来的窗口过程（换了以后调它来接着处理）。
var framePrevProc uintptr

const (
	wmSize       = 0x0005
	wmActivate   = 0x0006
	wmNcCalcSize = 0x0083
)

// dwmMargins 是 DwmExtendFrameIntoClientArea 的入参：四条边各往客户区里延伸多少像素。
type dwmMargins struct{ left, right, top, bottom int32 }

var (
	// 桌面框架延伸的样子（上下左右各 1 像素）和收掉的样子（全 0）
	frameShown  = dwmMargins{1, 1, 1, 1}
	frameHidden = dwmMargins{}
)

var (
	// 边框现在是不是收掉了（主窗口只有一个，整个进程就这一份状态）
	frameTrimmed atomic.Bool
	// 正在调系统函数，别被它顺带发来的消息绕回来
	frameBusy bool
)

// adjustFrame 按窗口现在是不是最大化调整边框。force 为真时不看记下的状态，因为桌面框架刚重新延伸过（激活、改大小）。
func adjustFrame(hwnd uintptr, force bool) {
	if frameBusy {
		return
	}
	zoomed, _, _ := procIsZoomed.Call(hwnd)
	if zoomed != 0 {
		if !force && frameTrimmed.Load() {
			return
		}
		frameBusy = true
		procExtendFrame.Call(hwnd, uintptr(unsafe.Pointer(&frameHidden)))
		frameBusy = false
		frameTrimmed.Store(true)
		return
	}
	if !frameTrimmed.Load() {
		return
	}
	frameBusy = true
	procExtendFrame.Call(hwnd, uintptr(unsafe.Pointer(&frameShown)))
	frameBusy = false
	frameTrimmed.Store(false)
}

// frameProc 挂在桌面框架的窗口过程后面：先让它处理，处理完按窗口状态补一次边框。
func frameProc(hwnd, msg, wparam, lparam, _, _ uintptr) uintptr {
	if msg == wmNcCalcSize {
		// 还原的那一步里，桌面框架会在 WM_NCCALCSIZE 里把客户区最下面一行让给边框：它算之前先把边框放回去
		adjustFrame(hwnd, false)
	}
	ret, _, _ := procCallWindowProc.Call(framePrevProc, hwnd, msg, wparam, lparam)
	switch msg {
	case wmSize:
		// 最大化了、从最大化还原了
		adjustFrame(hwnd, true)
	case wmActivate:
		// 框架每次激活窗口都会重新把边框延伸一遍（哪怕正最大化着）：跟着再收一次
		adjustFrame(hwnd, true)
	}
	return ret
}

// hookWindowFrame 给主窗口挂上边框调整（见文件头的说明）。
func hookWindowFrame(win *application.WebviewWindow) {
	hwnd := uintptr(win.NativeWindow())
	if hwnd == 0 {
		return
	}
	prev, _, _ := procSetWindowLongPtr.Call(hwnd, gwlpWndProc, syscall.NewCallback(frameProc))
	if prev == 0 {
		return
	}
	framePrevProc = prev
}
