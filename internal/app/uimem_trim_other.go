//go:build !windows

package app

// 非 Windows 平台没有 WebView2，也没有 EmptyWorkingSet 这一套，界面进程的内存交给系统自己管。
// 界面的刷新节拍（UiCadence）照样生效，只是不主动清工作集。

func trimUiWorkingSet() {}
