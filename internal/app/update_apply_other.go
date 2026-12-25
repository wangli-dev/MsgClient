//go:build !windows

package app

import (
	"errors"
	"os"
	"syscall"
	"time"
)

// applyUpdate 在其它系统上不替换：那边的安装包是整个程序目录，不是一个程序文件（界面上只让打开发布页面）。
func applyUpdate(exe, target string, pid int) error {
	return errors.New("这个系统上不支持自动替换程序文件")
}

// waitProcess 等编号是 pid 的进程退出，最多等 timeout；它已经不在了也算等到（改数据目录后重新打开程序要用）。
func waitProcess(pid int, timeout time.Duration) error {
	deadline := time.Now().Add(timeout)
	for {
		p, err := os.FindProcess(pid)
		if err != nil {
			return nil
		}
		if err := p.Signal(syscall.Signal(0)); err != nil {
			return nil
		}
		if time.Now().After(deadline) {
			return errors.New("等得太久")
		}
		time.Sleep(150 * time.Millisecond)
	}
}
