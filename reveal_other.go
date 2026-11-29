//go:build !windows

package main

import (
	"fmt"
	"os/exec"
	"path/filepath"
	"runtime"
)

// reveal 在系统的文件管理器里打开 path 所在的文件夹。macOS 上会顺手选中这个文件。
// 没有在 macOS 和 Linux 上实测过。
func reveal(path string) error {
	var cmd *exec.Cmd
	if runtime.GOOS == "darwin" {
		cmd = exec.Command("open", "-R", path)
	} else {
		cmd = exec.Command("xdg-open", filepath.Dir(path))
	}
	if err := cmd.Start(); err != nil {
		return fmt.Errorf("打开文件夹失败: %w", err)
	}
	go func() { _ = cmd.Wait() }()
	return nil
}
