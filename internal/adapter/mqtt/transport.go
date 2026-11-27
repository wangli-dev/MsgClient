package mqtt

import (
	"bufio"
	"context"
	"crypto/tls"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/eclipse/paho.golang/packets"
	pahov3 "github.com/eclipse/paho.mqtt.golang"
	"golang.org/x/net/proxy"
)

// readBufferSize 是底层连接的读缓冲大小。
const readBufferSize = 64 << 10

// bufferedConn 给一条连接加上读缓冲，写操作和超时设置原样交给底层连接。
// Paho 的两个库读报文时都是逐段小读取（报文头、长度、负载各读一次），每条消息要触发好几次系统调用；
// 套上读缓冲后小读取变成内存拷贝，实测 3.1.1 的接收吞吐能提高七成左右。
type bufferedConn struct {
	net.Conn
	r *bufio.Reader
}

// newBufferedConn 给一条连接套上读缓冲。
func newBufferedConn(c net.Conn) *bufferedConn {
	return &bufferedConn{Conn: c, r: bufio.NewReaderSize(c, readBufferSize)}
}

// Read 从读缓冲里取数据，缓冲空了才去读底层连接。
func (b *bufferedConn) Read(p []byte) (int, error) {
	return b.r.Read(p)
}

// dialTransport 按地址的协议头建立底层连接，不做 MQTT 握手。
// 支持 tcp（明文）、ssl（加密）、ws、wss；本机的代理环境变量照常生效。
// u 是规范化后的地址，tlsCfg 可以为空，timeout 是建连时限，headers 是 WebSocket 的额外请求头。
func dialTransport(u *url.URL, tlsCfg *tls.Config, timeout time.Duration, headers http.Header) (net.Conn, error) {
	if timeout <= 0 {
		timeout = connectTimeout
	}
	dialer := &net.Dialer{Timeout: timeout}
	switch strings.ToLower(u.Scheme) {
	case "ws", "wss":
		wsURL := *u
		wsURL.User = nil // WebSocket 拨号器不接受带用户名密码的地址
		return pahov3.NewWebsocket(wsURL.String(), tlsCfg, timeout, headers, nil)
	case "tcp", "mqtt":
		return proxy.FromEnvironmentUsing(dialer).Dial("tcp", u.Host)
	case "ssl", "tls", "mqtts", "mqtt+ssl", "tcps":
		c, err := proxy.FromEnvironmentUsing(dialer).Dial("tcp", u.Host)
		if err != nil {
			return nil, err
		}
		tc := tls.Client(c, tlsCfg)
		if err := tc.Handshake(); err != nil {
			_ = c.Close()
			return nil, err
		}
		return tc, nil
	}
	return nil, fmt.Errorf("不支持的协议头 %q", u.Scheme)
}

// openBuffered 建立底层连接并套上读缓冲，供经典库的自定义建连函数使用。
// uri 是库传来的服务器地址，o 是库当前的配置。
func openBuffered(uri *url.URL, o pahov3.ClientOptions) (net.Conn, error) {
	c, err := dialTransport(uri, o.TLSConfig, o.ConnectTimeout, o.HTTPHeaders)
	if err != nil {
		return nil, err
	}
	return newBufferedConn(c), nil
}

// openBufferedV5 建立底层连接并套上读缓冲，供新库的自定义建连函数使用。
// WebSocket 连接的写入需要加锁，这里用报文库自带的线程安全包装。
func openBufferedV5(ctx context.Context, u *url.URL, tlsCfg *tls.Config, timeout time.Duration, headers http.Header) (net.Conn, error) {
	c, err := dialTransport(u, tlsCfg, timeout, headers)
	if err != nil {
		return nil, err
	}
	if isWebSocket(u.String()) {
		return packets.NewThreadSafeConn(newBufferedConn(c)), nil
	}
	return newBufferedConn(c), nil
}
