//go:build devtools

package main

import (
	"os"

	"github.com/wailsapp/wails/v3/pkg/application"
)

// devtoolsArgs 返回给内置浏览器的附加启动参数。
// 只有带 devtools 标签的构建才有这个文件：设置了环境变量 MSGCLIENT_DEVTOOLS_PORT 时，
// 给内置浏览器开一个本机调试端口，供自动化验证去操作界面。端口只监听本机回环地址。
func devtoolsArgs() []string {
	var args []string
	if port := os.Getenv("MSGCLIENT_DEVTOOLS_PORT"); port != "" {
		args = append(args, "--remote-debugging-port="+port, "--remote-allow-origins=*")
	}
	if e2eSuffix() != "" {
		// 窗口在屏幕外会被浏览器当成被遮挡而降低刷新频率，自动化验证需要它照常运行
		args = append(args, "--disable-backgrounding-occluded-windows", "--disable-renderer-backgrounding", "--disable-features=CalculateNativeWinOcclusion")
	}
	return args
}

// e2eSuffix 返回自动化验证专用实例的后缀：环境变量 MSGCLIENT_DEVTOOLS_INSTANCE 的值，没有设置时为空串。
// 后缀同时加在单实例标识和数据目录名上，所以验证用的实例和平时用的实例互不相干：
// 各开各的窗口，各读各的连接配置，自动化脚本碰不到真实环境里的连接。
func e2eSuffix() string {
	return os.Getenv("MSGCLIENT_DEVTOOLS_INSTANCE")
}

// e2eWindowOptions 返回自动化验证专用实例的窗口位置：放到屏幕外，验证时不会在用户的桌面上弹出窗口挡事。
// 屏幕外的窗口照常渲染，自动化脚本仍然可以操作和截图。不是验证专用实例时返回零值。
func e2eWindowOptions() application.WebviewWindowOptions {
	// 屏幕外的窗口验不了最大化、启动位置这些（最大化的窗口不可能在屏幕外）。改用别的隔离办法时，
	// 设置环境变量 MSGCLIENT_DEVTOOLS_REALWINDOW，窗口就按正式版的方式摆放
	if e2eSuffix() == "" || os.Getenv("MSGCLIENT_DEVTOOLS_REALWINDOW") != "" {
		return application.WebviewWindowOptions{}
	}
	return application.WebviewWindowOptions{X: -32000, Y: -32000}
}
