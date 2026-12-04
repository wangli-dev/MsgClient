// Command record 是命令行录制模式的独立入口：不开图形界面，连上 MQTT 持续把消息写进文件。
// 它不依赖桌面框架，可以交叉编译到没有桌面环境的服务器上长期录制：
//
//	CGO_ENABLED=0 GOOS=linux go build -o msgclient-record ./cmd/record
//
// 数据目录用环境变量 MSGCLIENT_DATA 指定，默认 ./msgclient-data。
package main

import (
	"os"
	"path/filepath"

	"github.com/wangli-dev/MsgClient/internal/cli"
)

func main() {
	dir := os.Getenv("MSGCLIENT_DATA")
	if dir == "" {
		dir = "./msgclient-data"
	}
	if err := os.MkdirAll(dir, 0o755); err != nil {
		os.Exit(1)
	}
	os.Exit(cli.Run(os.Args[1:], filepath.Clean(dir)))
}
