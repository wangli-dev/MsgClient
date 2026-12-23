//go:build !windows

package app

// systemProxy 读系统设置里的代理服务器。macOS 和 Linux 上 Go 的网络库按环境变量取代理就够了，这里不另外读系统设置。
func systemProxy() (server, bypass string) {
	return "", ""
}
