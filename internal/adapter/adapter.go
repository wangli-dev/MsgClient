// Package adapter 定义各协议适配器要实现的接口，以及适配器与上层之间传递的数据。
package adapter

import (
	"crypto/tls"
	"crypto/x509"
	"fmt"
	"os"

	"github.com/wangli-dev/MsgClient/internal/core"
)

// Outgoing 是要发出去的一条消息。
type Outgoing struct {
	Addr    string // 目标地址
	Key     string // 消息的键，协议有这个概念时才有，例如 Kafka；其余为空
	Payload []byte // 载荷的原始字节
	QoS     byte   // 服务质量等级，协议不支持时忽略
	Retain  bool   // 是否作为保留消息发送
	Binary  bool   // 通用 WebSocket 用：是否按二进制帧发送
}

// Events 是适配器向上报告事件的回调集合。
// 回调都在适配器自己的网络协程里调用，不能长时间阻塞。
type Events struct {
	OnMessage func(env *core.Envelope) // 收到一条消息
	OnUp      func()                   // 连接建立或重连成功
	OnDown    func(reason error)       // 连接断开，reason 可能为空
	// 连接还保持着，但出了要让用户知道的问题，例如要消费的主题在 Broker 上没有了。可以不设
	OnError func(err error)
}

// Session 是一条已经建立的连接。
type Session interface {
	// Subscribe 按过滤器订阅，qos 是期望的服务质量等级。
	Subscribe(filter string, qos byte) error
	// Unsubscribe 取消一个过滤器。
	Unsubscribe(filter string) error
	// Publish 发出一条消息。
	Publish(msg Outgoing) error
	// Close 关闭连接。
	Close() error
}

// Status 是一条连接建立之后，从服务器或者底层连接那里得到的信息。
// 能取到多少因协议而异，取不到的项是零值。
type Status struct {
	ClientID       string // 实际在用的客户端标识
	AssignedID     bool   // 客户端标识是服务器分配的，不是配置里填的那个
	SessionPresent bool   // 服务器上留着这个客户端之前的会话
	ServerRef      string // 服务器在应答里附带的参考信息
	LocalAddr      string // 本机这一端的地址
	RemoteAddr     string // 服务器那一端的地址
}

// Reporter 由能报告连接状态的会话实现。上层先判断会话是不是 Reporter，不是就按什么都不知道处理。
type Reporter interface {
	// Status 返回这条连接当前的信息。
	Status() Status
}

// TLSConfig 是 TLS 相关的设置。
type TLSConfig struct {
	Insecure bool   `json:"insecure"` // 跳过证书校验，自签证书时使用
	CAFile   string `json:"caFile"`   // 自定义 CA 证书文件，PEM 格式
	CertFile string `json:"certFile"` // 客户端证书文件，PEM 格式，可空
	KeyFile  string `json:"keyFile"`  // 客户端私钥文件，PEM 格式，可空
}

// IsZero 判断是否全部为默认值。
func (t *TLSConfig) IsZero() bool {
	return t == nil || (!t.Insecure && t.CAFile == "" && t.CertFile == "" && t.KeyFile == "")
}

// Build 生成 tls.Config。全部为默认值时返回 nil，交给协议库使用系统默认设置。
// serverName 是握手时校验证书用的主机名。
func (t *TLSConfig) Build(serverName string) (*tls.Config, error) {
	if t.IsZero() {
		return nil, nil
	}
	cfg := &tls.Config{
		InsecureSkipVerify: t.Insecure, //nolint:gosec // 由用户明确选择跳过证书校验
		ServerName:         serverName,
		MinVersion:         tls.VersionTLS12,
	}
	if t.CAFile != "" {
		pem, err := os.ReadFile(t.CAFile)
		if err != nil {
			return nil, fmt.Errorf("读取 CA 证书失败: %w", err)
		}
		pool := x509.NewCertPool()
		if !pool.AppendCertsFromPEM(pem) {
			return nil, fmt.Errorf("CA 证书 %s 里没有可用的证书", t.CAFile)
		}
		cfg.RootCAs = pool
	}
	if t.CertFile != "" && t.KeyFile != "" {
		cert, err := tls.LoadX509KeyPair(t.CertFile, t.KeyFile)
		if err != nil {
			return nil, fmt.Errorf("加载客户端证书失败: %w", err)
		}
		cfg.Certificates = []tls.Certificate{cert}
	}
	return cfg, nil
}

// ProbeStep 是连接测试中的一步。
type ProbeStep struct {
	Name   string `json:"name"`          // 步骤名称
	Millis int64  `json:"millis"`        // 耗时，毫秒
	OK     bool   `json:"ok"`            // 是否成功
	Detail string `json:"detail"`        // 补充说明，例如证书信息、应答码
	Err    string `json:"err,omitempty"` // 失败原因
}

// ProbeReport 是一次连接测试的结果。
type ProbeReport struct {
	OK      bool        `json:"ok"`      // 是否连通
	Message string      `json:"message"` // 一句话结论
	Steps   []ProbeStep `json:"steps"`   // 每一步的情况
	Millis  int64       `json:"millis"`  // 总耗时，毫秒
}
