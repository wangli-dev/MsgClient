# MsgClient — Claude Code 入口

MsgClient 是以 MQTT 为核心的开源多协议桌面消息客户端，支持 Windows、macOS、Linux。技术栈是 Go、Wails v3、React 和 TypeScript，许可证是 Apache-2.0。

## 先读什么

- 设计、实测数据、踩过的坑和待办都在 `docs/总体设计-2026-11-27.md`。动手之前先读第 12 节（决定与待办）、第 13～22 节（第二到第十一轮的改动：布局重做、Kafka 接入、字段翻译与日志、Redis/RabbitMQ/RocketMQ 接入、界面收紧与串口/Modbus 接入、主题复制图标与消息列表按长短分配宽度、导入连接的订阅回退、面板内查找与配色、命令行录制与阿里云 MQTT 接入要求等）。
- 第三方依赖和许可证在 `THIRD-PARTY-NOTICES.md`。引入新的依赖之前先核对许可证，并补登到这个文件里。
- 接新协议：适配器放在 `internal/adapter/<协议>`，实现 `adapter.go` 里的 `Session`（能的话再实现 `Reporter`、`Seeder`），照着 `kafka` 写；应用层这一侧的参数换算、保存前的检查、连接测试、列服务器上的目标，都集中在 `internal/app/protocols.go`（Kafka 的在 `app.go`）。不能订阅的协议（串口、Modbus、Kafka）照 `serial`、`modbus` 写：采集点或者分帧规则在连接的设置里定，编辑窗口的“订阅”页只写一句说明。
- 改 MQTT 订阅相关的逻辑，走 `internal/app/subs.go` 的 `syncSubs`，不要直接调适配器的 `Subscribe`：Broker 对每个匹配的订阅各投一份，那里只把真正需要的订阅发出去（见设计文档 17.11）。

## 工作约定

- 编译一律用 `wails3 task build`，不要直接 `go build`。直接编译出来的是调试版：Windows 上会带一个控制台窗口，任务栏显示的是系统默认图标。命令行录制（`record` 子命令、`cmd/record`）不依赖桌面框架，改这一部分用 `go build` 验证就行。
- 命令行录制的数据目录默认是当前目录下的 `msgclient-data`，用环境变量 `MSGCLIENT_DATA` 指定。验证时别用用户的正式数据目录，也别往用户的录制目录里写测试数据。
- 阿里云云消息队列 MQTT 的实例 ID 必须和接入点属于同一个实例，用错会回 `CONNACK 135`；插件包里的 `config.yaml` 只是模板默认值，平台下发的配置会覆盖它。这两条在第 22 节里有完整记录，改阿里云相关的代码之前先看。
- 应用层（`internal/app`）不依赖桌面框架，需要的桌面能力通过 `Host` 接口由 `main.go` 提供。
- 界面用到的数据类型来自生成的绑定代码（`frontend/bindings`）。Go 侧导出的类型或方法变了，要重新运行 `wails3 generate bindings`。
- 要自动化验证界面时，用带 `devtools` 标签的构建，并设置两个环境变量：`MSGCLIENT_DEVTOOLS_PORT` 指定本机调试端口；`MSGCLIENT_DEVTOOLS_INSTANCE` 指定一个隔离实例的后缀，它用独立的单实例标识和数据目录，窗口放到屏幕外。正式构建里没有这两样。
- 验证实例一律开在隐藏桌面上启动（上面两个环境变量照设，不设 `MSGCLIENT_DEVTOOLS_REALWINDOW`，窗口照样在屏幕外），不要直接在用户的桌面上启动：第七轮（2026-12-01）直接启动过一次，窗口以最大化的大小出现在用户的右屏上，原因没查清。隐藏桌面的做法见下面和设计文档 17.10。
- 用户可能正开着正式版，它的文件是 `bin/MsgClient.exe`。验证版另起一个名字编译，不要覆盖它：`wails3 task windows:build APP_NAME=MsgClient-e2e EXTRA_TAGS=devtools`。除非是为了改名目录、改配置这类必须先关程序的事，不要去关用户正在用的窗口。
- 验证实例启动之后先确认窗口真的在屏幕外，再开始操作：用系统的接口读一次窗口位置。第三轮之前这一步没有生效，验证窗口在用户桌面上开了四十多分钟。
- 验证窗口会被用户的桌面操作（显示桌面一类）最小化，之后渲染停了，取值和截图都会挂住。每一步之前先查一次，最小化了就用不抢焦点的方式放回屏幕外（第六轮的坑，见设计文档 17.7）。
- 最大化的窗口验不了屏幕外那一套（最大化的窗口不可能在屏幕外）。要验启动位置、最大化，就把验证实例开在一个独立的隐藏桌面上，并设置环境变量 `MSGCLIENT_DEVTOOLS_REALWINDOW`，窗口按正式版的方式摆放（做法和坑见设计文档 17.10）。
- 测“复制”一类的按钮会覆盖用户的剪贴板。要先在页面里把写剪贴板的调用拦下来再点：按请求体里的方法编号匹配（运行库传给 `fetch` 的是 `URL` 对象，按地址匹配拦不住），并且先拿一个不存在的方法编号试探，确认拦住了再点（设计文档 18.5）。
- 验证脚本（PowerShell）里只写英文：Windows PowerShell 5.1 读不带 BOM 的脚本时按 GBK 解码，汉字注释可能把后面的换行一起吃掉。
- 页面按用户屏幕的大小排版（`Emulation.setDeviceMetricsOverride`）只在一次调试连接期间有效，每次连接都要重设。
- 验证完要清理四样东西：`%APPDATA%\MsgClient-<后缀>`（数据目录）、`%APPDATA%\MsgClient-<后缀>.exe`（界面缓存）、钥匙串里测试连接的密码、`bin` 下的验证版程序。
- 验证发布功能时只用本地的临时 Broker，不要向真实环境发布消息。验证串口和 Modbus 时也一样：不打开本机真实存在的串口，不连 127.0.0.1 以外的 Modbus 从站。
- 改完不要自动提交。第六轮（2026-11-30）用户明确要求：这个项目的改动做完后留在工作区，提交和推送等用户发话。
- 发布走 GitHub Actions：推 `v*` 标签触发 `.github/workflows/release.yml`，三个平台各自编译并上传到 Release；也可以在 Actions 页面手动运行，只编译不发布。不要手工改发布产物；第一次推标签后要看 Actions 日志确认。
