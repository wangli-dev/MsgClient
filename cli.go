// cli.go 把 record 子命令交给命令行录制包处理。
package main

import (
	"os"

	"github.com/wangli-dev/MsgClient/internal/app"
	"github.com/wangli-dev/MsgClient/internal/cli"
)

// runRecordCLI 处理 record 子命令，返回进程退出码。数据目录和图形界面共用。
func runRecordCLI(args []string) int {
	exe, _ := os.Executable()
	dirs, err := app.ResolveDataDirs(exe, e2eSuffix())
	if err != nil {
		return 1
	}
	return cli.Run(args, dirs)
}
