//go:build windows

package main

import (
	"fmt"
	"os/exec"
	"syscall"
)

// reveal 在资源管理器里打开 path 所在的文件夹，并选中它。path 是文件夹时就打开这个文件夹本身。
func reveal(path string) error {
	cmd := exec.Command("explorer.exe")
	// explorer 的 /select 参数要求路径用引号包着，交给系统去拼命令行会漏掉引号，所以这里自己拼。
	// explorer 打开窗口之后返回的状态码是 1，不能拿它判断成败，所以只用 Start，不看它的退出状态。
	cmd.SysProcAttr = &syscall.SysProcAttr{CmdLine: `explorer.exe /select,"` + path + `"`}
	if err := cmd.Start(); err != nil {
		return fmt.Errorf("打开文件夹失败: %w", err)
	}
	go func() { _ = cmd.Wait() }()
	return nil
}
