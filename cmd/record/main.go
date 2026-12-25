// Command record 是命令行录制模式的独立入口：不开图形界面，连上 MQTT 持续把消息写进文件。
// 它不依赖桌面框架，可以交叉编译到没有桌面环境的服务器上长期录制：
//
//	CGO_ENABLED=0 GOOS=linux go build -o msgclient-record ./cmd/record
//
// 数据目录和图形界面共用一套规则（见 internal/app/datadir.go）：默认在用户根目录下的 MsgClient，可以用环境变量 MSGCLIENT_DATA 指定。
package main

import (
	"os"

	"github.com/wangli-dev/MsgClient/internal/app"
	"github.com/wangli-dev/MsgClient/internal/cli"
)

func main() {
	// 数据目录和图形界面是同一套规则：环境变量 MSGCLIENT_DATA，其次用户根目录下的 MsgClient（旧位置的数据会自动搬过来）
	exe, _ := os.Executable()
	dirs, err := app.ResolveDataDirs(exe, "")
	if err != nil {
		os.Exit(1)
	}
	os.Exit(cli.Run(os.Args[1:], dirs))
}
