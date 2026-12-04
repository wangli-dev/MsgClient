// cli.go 把 record 子命令交给命令行录制包处理。
package main

import (
	"os"
	"path/filepath"

	"github.com/wangli-dev/MsgClient/internal/cli"
)

// runRecordCLI 处理 record 子命令，返回进程退出码。数据目录和图形界面共用。
func runRecordCLI(args []string) int {
	dataDir, err := os.UserConfigDir()
	if err != nil {
		return 1
	}
	dir := filepath.Join(dataDir, "MsgClient"+e2eSuffix())
	return cli.Run(args, dir)
}
