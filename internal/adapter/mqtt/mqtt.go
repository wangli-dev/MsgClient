// Package mqtt 实现 MQTT 3.1.1 和 5.0 的适配器，以及只读的连接测试。
//
// 两个版本分别使用 Eclipse Paho 的两个库：经典库只支持 3.1.1，新库只支持 5.0。
// 对外统一成 Config、Dial 和 Probe 三个入口，上层不需要关心版本差异。
package mqtt

import (
	"context"
	"fmt"
	"net"
	"net/url"
	"regexp"
	"strconv"
	"strings"

	"github.com/wangli-dev/MsgClient/internal/adapter"
)

// 版本常量，对应 Config.Version。
const (
	Version311 = "3.1.1"
	Version5   = "5"
)

// Config 是一次 MQTT 连接的参数。
type Config struct {
	URL          string            // 规范化后的完整地址，例如 tcp://host:1883、ssl://host:8883、wss://host/mqtt
	Version      string            // "3.1.1" 或 "5"
	ClientID     string            // 客户端标识，为空时自动生成
	Username     string            // 用户名，可空
	Password     []byte            // 密码，可空
	KeepAlive    uint16            // 心跳间隔，秒
	CleanSession bool              // 是否使用干净会话
	TLS          adapter.TLSConfig // TLS 设置
	Headers      map[string]string // WebSocket 的额外请求头
	Subprotocols []string          // WebSocket 的子协议
	Subs         []SubProbe        // 连接测试时要在握手之后确认的订阅，正式连接用不到
}

// SubProbe 是连接测试要确认的一条订阅：过滤器和期望的服务质量等级。
type SubProbe struct {
	Filter string // 主题过滤器
	QoS    byte   // 期望的服务质量等级
}

var hostPortRe = regexp.MustCompile(`^([^:/?#]+):(\d+)$`)

// ParseBroker 解析用户输入的 Broker 地址，规范化为带协议头和端口的 URL。
// 支持的协议头：tcp、mqtt（明文）、ssl、tls、mqtts（加密）、ws、wss；没写协议头时按明文处理。
// 返回规范化后的地址，以及握手时要校验的主机名。
func ParseBroker(raw string) (string, string, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return "", "", fmt.Errorf("地址不能为空")
	}
	raw = strings.TrimSuffix(raw, "/")
	var u *url.URL
	if strings.Contains(raw, "://") {
		var err error
		u, err = url.Parse(raw)
		if err != nil {
			return "", "", fmt.Errorf("地址格式不对: %v", err)
		}
	} else {
		u = &url.URL{Scheme: "tcp", Host: raw}
	}
	scheme := strings.ToLower(u.Scheme)
	switch scheme {
	case "mqtt", "tcp":
		scheme = "tcp"
	case "ssl", "tls", "mqtts", "tcps":
		scheme = "ssl"
	case "ws", "wss":
	default:
		return "", "", fmt.Errorf("不支持的协议头 %q，可用 tcp、ssl、ws、wss", u.Scheme)
	}
	if u.Host == "" {
		return "", "", fmt.Errorf("地址里缺少主机名")
	}
	host := u.Hostname()
	if host == "" {
		return "", "", fmt.Errorf("地址里缺少主机名")
	}
	port := u.Port()
	if port == "" {
		switch scheme {
		case "tcp":
			port = "1883"
		case "ssl":
			port = "8883"
		case "ws":
			port = "80"
		default:
			port = "443"
		}
	} else if _, err := strconv.Atoi(port); err != nil {
		return "", "", fmt.Errorf("端口 %q 不是数字", port)
	}
	u.Scheme = scheme
	u.Host = net.JoinHostPort(host, port)
	u.RawQuery = ""
	u.Fragment = ""
	return u.String(), host, nil
}

// isWebSocket 判断规范化后的地址是否走 WebSocket。
func isWebSocket(rawURL string) bool {
	return strings.HasPrefix(rawURL, "ws://") || strings.HasPrefix(rawURL, "wss://")
}

// isTLS 判断规范化后的地址是否加密。
func isTLS(rawURL string) bool {
	return strings.HasPrefix(rawURL, "ssl://") || strings.HasPrefix(rawURL, "wss://")
}

// Dial 按配置建立连接，成功后返回会话。连接建立失败时返回带说明的错误。
// ctx 控制整个会话的生命周期，取消它会关闭连接；ev 是事件回调。
func Dial(ctx context.Context, cfg Config, ev adapter.Events) (adapter.Session, error) {
	if cfg.Version == Version5 {
		return dialV5(ctx, cfg, ev)
	}
	return dialV3(ctx, cfg, ev)
}
