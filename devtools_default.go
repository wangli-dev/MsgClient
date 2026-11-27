//go:build !devtools

package main

import "github.com/wailsapp/wails/v3/pkg/application"

// devtoolsArgs 返回给内置浏览器的附加启动参数。正式构建不带 devtools 标签，不开放界面调试端口。
func devtoolsArgs() []string {
	return nil
}

// e2eSuffix 返回自动化验证专用实例的后缀。正式构建没有验证专用实例，返回空串。
func e2eSuffix() string {
	return ""
}

// e2eWindowOptions 返回自动化验证专用实例的窗口位置。正式构建返回零值，窗口按默认位置打开。
func e2eWindowOptions() application.WebviewWindowOptions {
	return application.WebviewWindowOptions{}
}
