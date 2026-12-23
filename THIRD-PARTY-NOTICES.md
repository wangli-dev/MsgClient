# 第三方软件声明

MsgClient 自身以 [Apache License 2.0](LICENSE) 发布。下面列出它直接依赖的主要第三方软件及其许可证。
许可证信息取自各软件包内附的许可证文件，核实日期为 2026-11-27，2026-11-29 补登 Kafka 相关依赖，2026-11-30 补登 RabbitMQ、RocketMQ 相关依赖和串口、Modbus 相关依赖。

## 桌面端（Go）

| 软件 | 版本 | 许可证 |
| --- | --- | --- |
| Wails v3 | v3.1.0 | MIT |
| Eclipse Paho MQTT Go 客户端（经典版） | v1.5.2 | EPL-2.0 或 EDL-1.0 双协议 |
| Eclipse Paho MQTT Go 客户端（新版，仅 5.0） | v0.24.0 | EPL-2.0 或 EDL-1.0 双协议 |
| gorilla/websocket | v1.5.3 | BSD-2-Clause |
| coder/websocket | v1.8.15 | ISC |
| expr-lang/expr | v1.18.1 | MIT |
| zalando/go-keyring | v0.2.8 | MIT |
| golang.org/x/net | v0.63.0 | BSD-3-Clause |
| go-ole/go-ole | v1.3.0 | MIT |
| twmb/franz-go（Kafka 客户端） | v1.22.4 | BSD-3-Clause |
| twmb/franz-go/pkg/kmsg（Kafka 协议消息） | v1.15.3 | BSD-3-Clause |
| klauspost/compress（franz-go 的传递依赖） | v1.20.5 | BSD-3-Clause |
| pierrec/lz4/v4（franz-go 的传递依赖） | v4.1.34 | BSD-3-Clause |
| golang.org/x/crypto（SCRAM 认证） | v0.59.0 | BSD-3-Clause |
| rabbitmq/amqp091-go（RabbitMQ 客户端） | v1.17.0 | BSD-2-Clause |
| apache/rocketmq-client-go（RocketMQ 客户端） | v2.1.2 | Apache-2.0 |
| rocketmq-client-go 带进的间接依赖：BurntSushi/toml、emirpasic/gods、json-iterator/go、modern-go/concurrent、modern-go/reflect2、patrickmn/go-cache、pkg/errors、sirupsen/logrus、tidwall/gjson、tidwall/match、tidwall/pretty、google/uuid、go.uber.org/atomic、stathat.com/c/consistent、gopkg.in/natefinch/lumberjack.v2、golang/mock 等 | 各自的版本 | MIT、BSD-2-Clause、BSD-3-Clause、Apache-2.0 |
| go.bug.st/serial（串口） | v1.8.0 | BSD-3-Clause |
| goburrow/modbus（Modbus 客户端） | v0.1.0 | BSD-3-Clause |
| goburrow/serial（goburrow/modbus 的串口依赖，间接依赖） | v0.1.0 | MIT |
| modelcontextprotocol/go-sdk（MCP 客户端和服务端，AI 助手用） | v1.9.1 | Apache-2.0 与 MIT 混合：新代码和已同意再许可的贡献是 Apache-2.0，其余贡献仍是 MIT |
| golang.org/x/sys（AI 助手启动本地 agent 时用作业对象管住进程树） | v0.50.0 | BSD-3-Clause |
| go-sdk 带进的间接依赖：github.com/google/jsonschema-go、github.com/segmentio/asm、github.com/segmentio/encoding、github.com/yosida95/uritemplate/v3、golang.org/x/oauth2、golang.org/x/sync、golang.org/x/time | v0.4.3、v1.1.3、v0.5.4、v3.0.2、v0.35.0、v0.23.0、v0.15.0 | MIT、MIT、MIT、BSD-3-Clause、BSD-3-Clause、BSD-3-Clause、BSD-3-Clause |

Paho 的两个库是双协议，本项目按 EDL-1.0（BSD 类）的条款使用。Redis 的 RESP 客户端和读 MQTTX 数据库用的 SQLite 读取器都是本项目自己写的，没有引入第三方库。

## 界面（npm）

| 软件 | 版本 | 许可证 |
| --- | --- | --- |
| React、React DOM | 18.3.1 | MIT |
| @wailsio/runtime | 3.1.0 | MIT |
| @tanstack/react-virtual | 3.14.32 | MIT |
| zustand | 5.1.0 | MIT |
| uPlot | 1.6.32 | MIT |

以上软件各自的传递依赖沿用它们自己的许可证。

## 仅作参照、未使用其代码的项目

| 项目 | 许可证 | 说明 |
| --- | --- | --- |
| ptma/mqtt-insight | Apache-2.0 | 参照功能设计，Java 代码未使用 |
| kenshin579/mqtt-insight | MIT | 参照了缩略内容的处理思路，代码自行实现 |
| emqx/MQTTX | Apache-2.0 | 参照功能与交互，代码未使用 |
| thomasnordquist/MQTT-Explorer | CC BY-ND 4.0（正文） | 只参照功能和交互；未复制代码、图标或素材 |
