// Package core 提供与具体协议无关的核心能力：统一消息模型、主题树、公平存储、过滤和接入管道。
package core

import "time"

// Envelope 是各协议收到的消息统一后的样子。消息从适配器进入接入管道后，后面所有环节只认这个结构。
type Envelope struct {
	Addr    string    // 地址，用 / 分级，例如 thing/product/1581F8HGX259W00A0XRW/osd
	Payload []byte    // 载荷的原始字节
	QoS     byte      // 服务质量等级，协议不支持时为 0
	Retain  bool      // 是否为保留消息
	Binary  bool      // 发送方是否声明为二进制数据，例如 WebSocket 的二进制帧
	RecvAt  time.Time // 到达本机的本地时间
}
