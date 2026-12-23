//go:build !windows

package app

import "errors"

// applyUpdate 在其它系统上不替换：那边的安装包是整个程序目录，不是一个程序文件（界面上只让打开发布页面）。
func applyUpdate(exe, target string, pid int) error {
	return errors.New("这个系统上不支持自动替换程序文件")
}
