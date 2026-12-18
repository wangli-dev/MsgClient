//go:build !windows

package main

import "github.com/wailsapp/wails/v3/pkg/application"

// hookWindowFrame 在 Windows 以外的平台上什么都不做：只有 Windows 上的无边框窗口靠桌面框架延伸系统边框
// （见 frame_windows.go）。
func hookWindowFrame(*application.WebviewWindow) {}
