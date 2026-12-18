//go:build !windows

package app

// 非 Windows 平台先不量界面进程的内存（各平台的网页视图进程结构不一样），界面内存超限自动重载在这上面不起作用。
func webviewPrivateBytes() (uint64, bool) {
	return 0, false
}
