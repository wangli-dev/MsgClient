// Package ws 实现通用 WebSocket 的适配器：连上一个 WebSocket 地址，收发的每一帧作为一条消息。
package ws

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"

	"github.com/wangli-dev/MsgClient/internal/adapter"
	"github.com/wangli-dev/MsgClient/internal/core"
)

const (
	dialTimeout = 10 * time.Second // 建立连接的等待上限
	writeWait   = 10 * time.Second // 发送一帧的等待上限
	maxFrame    = 16 << 20         // 单帧最多接收的字节数
	// Inbound 和 Outbound 是收到的帧与发出的帧在主题树里的地址。
	Inbound  = "in"
	Outbound = "out"
)

// Config 是一次 WebSocket 连接的参数。
type Config struct {
	URL          string            // 完整地址，ws:// 或 wss://
	Headers      map[string]string // 额外请求头
	Subprotocols []string          // 子协议
	TLS          adapter.TLSConfig // TLS 设置
}

// ParseURL 检查并规范化 WebSocket 地址，返回规范化后的地址和主机名。
func ParseURL(raw string) (string, string, error) {
	u, err := url.Parse(raw)
	if err != nil {
		return "", "", fmt.Errorf("地址格式不对: %v", err)
	}
	switch u.Scheme {
	case "ws", "wss":
	case "":
		return "", "", errors.New("地址需要以 ws:// 或 wss:// 开头")
	default:
		return "", "", fmt.Errorf("不支持的协议头 %q，WebSocket 地址需要以 ws:// 或 wss:// 开头", u.Scheme)
	}
	if u.Host == "" {
		return "", "", errors.New("地址里缺少主机名")
	}
	return u.String(), u.Hostname(), nil
}

// session 是一条已经建立的 WebSocket 连接。
type session struct {
	conn   *websocket.Conn
	cancel context.CancelFunc
	once   sync.Once

	statusMu sync.Mutex
	status   adapter.Status // 建连时记下的两端地址
}

// Dial 建立连接并开始接收，成功后返回会话。
// ctx 的生命周期就是会话的生命周期；ev 是事件回调。
func Dial(ctx context.Context, cfg Config, ev adapter.Events) (adapter.Session, error) {
	rawURL, host, err := ParseURL(cfg.URL)
	if err != nil {
		return nil, err
	}
	tlsCfg, err := cfg.TLS.Build(host)
	if err != nil {
		return nil, err
	}
	s := &session{}
	transport := &http.Transport{
		Proxy:           http.ProxyFromEnvironment,
		TLSClientConfig: tlsCfg,
		// 建连函数自己写，为的是把两端的地址记到会话上，客户端信息里要显示
		DialContext:    s.dial,
		DialTLSContext: s.dial,
	}
	defer transport.CloseIdleConnections()
	dialCtx, cancelDial := context.WithTimeout(ctx, dialTimeout)
	conn, _, err := websocket.Dial(dialCtx, rawURL, &websocket.DialOptions{
		HTTPClient:   &http.Client{Transport: transport},
		HTTPHeader:   toHeader(cfg.Headers),
		Subprotocols: cfg.Subprotocols,
	})
	cancelDial()
	if err != nil {
		return nil, fmt.Errorf("连接失败: %w", err)
	}
	s.conn = conn
	ctx, s.cancel = context.WithCancel(ctx)
	go func() {
		<-ctx.Done()
		s.close()
	}()
	go s.readLoop(ctx, ev)
	ev.OnUp()
	return s, nil
}

// readLoop 循环读取每一帧，交给接入管道；读不下去时报告连接断开。
func (s *session) readLoop(ctx context.Context, ev adapter.Events) {
	for {
		typ, r, err := s.conn.Reader(ctx)
		if err != nil {
			s.close()
			if ctx.Err() == nil {
				ev.OnDown(fmt.Errorf("连接已断开: %w", err))
			}
			return
		}
		data, err := io.ReadAll(io.LimitReader(r, maxFrame))
		if err != nil {
			s.close()
			if ctx.Err() == nil {
				ev.OnDown(fmt.Errorf("读取数据失败: %w", err))
			}
			return
		}
		ev.OnMessage(&core.Envelope{Addr: Inbound, Payload: data, RecvAt: time.Now(), Binary: typ == websocket.MessageBinary})
	}
}

// dial 建立一条 TCP 连接并记下它两端的地址。明文和加密两种都走这里，加密连接由传输层在它外面再套 TLS。
func (s *session) dial(ctx context.Context, network, addr string) (net.Conn, error) {
	var d net.Dialer
	c, err := d.DialContext(ctx, network, addr)
	if err != nil {
		return nil, err
	}
	s.statusMu.Lock()
	if a := c.LocalAddr(); a != nil {
		s.status.LocalAddr = a.String()
	}
	if a := c.RemoteAddr(); a != nil {
		s.status.RemoteAddr = a.String()
	}
	s.statusMu.Unlock()
	return c, nil
}

// Status 返回这条连接当前的信息。通用 WebSocket 没有客户端标识，这里只有两端的地址。
func (s *session) Status() adapter.Status {
	s.statusMu.Lock()
	defer s.statusMu.Unlock()
	return s.status
}

// Subscribe 在通用 WebSocket 里没有订阅的概念，保留接口以统一处理。
func (s *session) Subscribe(string, byte) error { return nil }

// Unsubscribe 在通用 WebSocket 里没有订阅的概念，保留接口以统一处理。
func (s *session) Unsubscribe(string) error { return nil }

// Publish 发出一帧，并发出的内容也作为一条消息交给接入管道，方便在树里对照查看。
// 通用 WebSocket 不支持服务质量和保留标志，这两个字段被忽略。
func (s *session) Publish(msg adapter.Outgoing) error {
	typ := websocket.MessageText
	if msg.Binary {
		typ = websocket.MessageBinary
	}
	ctx, cancel := context.WithTimeout(context.Background(), writeWait)
	defer cancel()
	if err := s.conn.Write(ctx, typ, msg.Payload); err != nil {
		return fmt.Errorf("发送失败: %w", err)
	}
	return nil
}

// Close 关闭连接。
func (s *session) Close() error {
	s.cancel()
	s.close()
	return nil
}

func (s *session) close() {
	s.once.Do(func() {
		_ = s.conn.Close(websocket.StatusNormalClosure, "")
	})
}

// toHeader 把配置里的请求头转成 HTTP 请求头。
func toHeader(headers map[string]string) http.Header {
	h := make(http.Header, len(headers))
	for k, v := range headers {
		h.Set(k, v)
	}
	return h
}

var (
	_ adapter.Session  = (*session)(nil)
	_ adapter.Reporter = (*session)(nil)
)

// Probe 做一次只读的连接测试：建立 WebSocket 连接后立即关闭，不做任何收发。
// parent 是调用方的上下文，cfg 是连接参数。
func Probe(parent context.Context, cfg Config) adapter.ProbeReport {
	start := time.Now()
	rep := adapter.ProbeReport{OK: true}
	rawURL, host, err := ParseURL(cfg.URL)
	if err != nil {
		rep.OK = false
		rep.Message = err.Error()
		return rep
	}
	tlsCfg, err := cfg.TLS.Build(host)
	if err != nil {
		rep.OK = false
		rep.Message = err.Error()
		return rep
	}
	ctx, cancel := context.WithTimeout(parent, dialTimeout)
	defer cancel()
	transport := &http.Transport{Proxy: http.ProxyFromEnvironment, TLSClientConfig: tlsCfg}
	defer transport.CloseIdleConnections()
	t := time.Now()
	conn, resp, err := websocket.Dial(ctx, rawURL, &websocket.DialOptions{
		HTTPClient:   &http.Client{Transport: transport},
		HTTPHeader:   toHeader(cfg.Headers),
		Subprotocols: cfg.Subprotocols,
	})
	st := adapter.ProbeStep{Name: "WebSocket 握手", Millis: time.Since(t).Milliseconds()}
	if err != nil {
		st.Err = err.Error()
		// 服务器回了客户端没声明的子协议：最常见的原因是把签名之类的内容塞进了
		// Sec-WebSocket-Protocol 请求头，而不是填在“子协议”一栏。这里给一句中文提示，省得对着英文排查
		if strings.Contains(st.Err, "unexpected Sec-WebSocket-Protocol") {
			st.Err += "\n服务器要求一个没有在请求里声明的子协议。如果它是 auth.xxx 这样的签名，请把它填在“子协议”一栏（多个用逗号分隔），不要放在额外请求头里。"
		}
		rep.OK = false
		rep.Message = fmt.Sprintf("WebSocket 握手失败：%v", err)
	} else {
		st.OK = true
		st.Detail = "握手成功"
		if resp != nil {
			st.Detail = fmt.Sprintf("握手成功，应答 %s", resp.Status)
		}
		_ = conn.Close(websocket.StatusNormalClosure, "")
		rep.Message = "连接正常"
	}
	rep.Steps = append(rep.Steps, st)
	rep.Millis = time.Since(start).Milliseconds()
	return rep
}
