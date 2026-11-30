# MsgClient — Claude Code 入口

MsgClient 是以 MQTT 为核心的开源多协议桌面消息客户端，支持 Windows、macOS、Linux。技术栈是 Go、Wails v3、React 和 TypeScript，许可证是 Apache-2.0。

## 先读什么

- 设计、实测数据、踩过的坑和待办都在 `docs/总体设计-2026-11-27.md`。动手之前先读第 12 节（决定与待办）、第 13～16 节（第二到第五轮的改动：布局重做、Kafka 接入、字段翻译与日志、Redis/RabbitMQ/RocketMQ 接入）。
- 第三方依赖和许可证在 `THIRD-PARTY-NOTICES.md`。引入新的依赖之前先核对许可证，并补登到这个文件里。
- 接新协议：适配器放在 `internal/adapter/<协议>`，实现 `adapter.go` 里的 `Session`（能的话再实现 `Reporter`、`Seeder`），照着 `kafka` 写；应用层这一侧的参数换算、保存前的检查、连接测试、列服务器上的目标，都集中在 `internal/app/protocols.go`（Kafka 的在 `app.go`）。

## 工作约定

- 编译一律用 `wails3 task build`，不要直接 `go build`。直接编译出来的是调试版：Windows 上会带一个控制台窗口，任务栏显示的是系统默认图标。
- 应用层（`internal/app`）不依赖桌面框架，需要的桌面能力通过 `Host` 接口由 `main.go` 提供。
- 界面用到的数据类型来自生成的绑定代码（`frontend/bindings`）。Go 侧导出的类型或方法变了，要重新运行 `wails3 generate bindings`。
- 要自动化验证界面时，用带 `devtools` 标签的构建，并设置两个环境变量：`MSGCLIENT_DEVTOOLS_PORT` 指定本机调试端口；`MSGCLIENT_DEVTOOLS_INSTANCE` 指定一个隔离实例的后缀，它用独立的单实例标识和数据目录，窗口放到屏幕外。正式构建里没有这两样。
- 用户可能正开着正式版，它的文件是 `bin/MsgClient.exe`。验证版另起一个名字编译，不要覆盖它：`wails3 task windows:build APP_NAME=MsgClient-e2e EXTRA_TAGS=devtools`。除非是为了改名目录、改配置这类必须先关程序的事，不要去关用户正在用的窗口。
- 验证实例启动之后先确认窗口真的在屏幕外，再开始操作：用系统的接口读一次窗口位置。第三轮之前这一步没有生效，验证窗口在用户桌面上开了四十多分钟。
- 验证完要清理四样东西：`%APPDATA%\MsgClient-<后缀>`（数据目录）、`%APPDATA%\MsgClient-<后缀>.exe`（界面缓存）、钥匙串里测试连接的密码、`bin` 下的验证版程序。
- 验证发布功能时只用本地的临时 Broker，不要向真实环境发布消息。
