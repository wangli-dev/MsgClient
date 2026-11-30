// Package core 提供与具体协议无关的核心能力：统一消息模型、主题树、公平存储、过滤和接入管道。
package core

import "time"

// Envelope 是各协议收到的消息统一后的样子。消息从适配器进入接入管道后，后面所有环节只认这个结构。
type Envelope struct {
	Addr    string    // 地址，用 / 分级，例如 thing/product/1581F8HGX259W00A0XRW/osd
	Key     string    // 消息的键，协议有这个概念时才有，例如 Kafka；其余为空
	Payload []byte    // 载荷的原始字节
	Trans   string    // 按翻译规则得出的文字，例如“设备状态: 运行”；没有规则或没有命中时为空。由接入管道填写
	QoS     byte      // 服务质量等级，协议不支持时为 0
	Retain  bool      // 是否为保留消息
	Binary  bool      // 发送方是否声明为二进制数据，例如 WebSocket 的二进制帧
	Out     bool      // 是不是本程序发出去的消息。目前只有通用 WebSocket 的发送内容会放进管道
	RecvAt  time.Time // 到达本机的本地时间
}
