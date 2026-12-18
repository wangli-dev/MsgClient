package mqtt

import (
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"sync"
	"time"

	pahov3 "github.com/eclipse/paho.mqtt.golang"

	"github.com/wangli-dev/MsgClient/internal/adapter"
	"github.com/wangli-dev/MsgClient/internal/core"
)

const (
	connectTimeout = 10 * time.Second // 建立连接的等待上限
	opTimeout      = 10 * time.Second // 订阅、发送等单个操作的等待上限
)

// quietLogger 是交给经典库的记录器。
// 这个库默认的记录器是“调试级别全开、输出丢弃”：每条消息的调试日志都会被完整格式化一遍再丢掉，
// 实测白白消耗约三成的 CPU，所以必须显式换掉。它还会在正常断开时打错误日志，所以这里输出也丢弃。
var quietLogger = slog.New(slog.NewTextHandler(io.Discard, &slog.HandlerOptions{Level: slog.LevelWarn}))

// v3Session 是 MQTT 3.1.1 的会话，基于 Eclipse Paho 的经典库。
type v3Session struct {
	c        pahov3.Client
	cfg      Config
	ev       adapter.Events
	mu       sync.Mutex
	subs     map[string]byte // 当前生效的订阅，重连后按它恢复
	statusMu sync.Mutex
	status   adapter.Status // 建连时记下的两端地址
}

// dialV3 建立一条 MQTT 3.1.1 连接。
func dialV3(ctx context.Context, cfg Config, ev adapter.Events) (adapter.Session, error) {
	u, err := url.Parse(cfg.URL)
	if err != nil {
		return nil, fmt.Errorf("地址格式不对: %v", err)
	}
	tlsCfg, err := cfg.TLS.Build(u.Hostname())
	if err != nil {
		return nil, err
	}
	s := &v3Session{cfg: cfg, ev: ev, subs: make(map[string]byte)}
	opts := pahov3.NewClientOptions().
		AddBroker(cfg.URL).
		SetClientID(cfg.ClientID).
		SetKeepAlive(time.Duration(keepAlive(cfg.KeepAlive)) * time.Second).
		SetCleanSession(cfg.CleanSession).
		SetAutoReconnect(true).
		// 不开 ConnectRetry：实测它与阿里云云消息队列 MQTT 不兼容，收到 CONNACK 后 token 也不完成，
		// 建连一直超时（2026-12-04 录制阿里云时发现）。断线重连由上面的 AutoReconnect 负责。
		SetMaxReconnectInterval(30 * time.Second).
		SetConnectTimeout(connectTimeout).
		SetOrderMatters(true).
		SetLogger(quietLogger).
		// 建连函数写成闭包，为的是把两端的地址记到这个会话上，客户端信息里要显示
		SetCustomOpenConnectionFn(func(uri *url.URL, o pahov3.ClientOptions) (net.Conn, error) {
			conn, err := openBuffered(uri, o)
			if err == nil {
				s.noteAddrs(conn)
			}
			return conn, err
		}).
		SetDefaultPublishHandler(func(_ pahov3.Client, m pahov3.Message) {
			ev.OnMessage(&core.Envelope{
				Addr: m.Topic(), Payload: m.Payload(), QoS: m.Qos(), Retain: m.Retained(), RecvAt: time.Now(),
			})
		}).
		SetOnConnectHandler(func(pahov3.Client) {
			s.resubscribe()
			ev.OnUp()
		}).
		SetConnectionLostHandler(func(_ pahov3.Client, err error) { ev.OnDown(err) })
	// 用户名和密码按实际使用的客户端标识现算（阿里云签名鉴权的密码和客户端标识绑定，见 auth）
	authUser, authPass := auth(cfg, cfg.ClientID)
	if authUser != "" || len(authPass) > 0 {
		opts = opts.SetUsername(authUser).SetPassword(string(authPass))
	}
	if isTLS(cfg.URL) && tlsCfg != nil {
		opts = opts.SetTLSConfig(tlsCfg)
	}
	if isWebSocket(cfg.URL) && len(cfg.Headers) > 0 {
		opts = opts.SetHTTPHeaders(toHeader(cfg.Headers))
	}
	s.c = pahov3.NewClient(opts)
	tok := s.c.Connect()
	if !tok.WaitTimeout(connectTimeout) {
		s.c.Disconnect(0)
		return nil, errors.New("连接超时")
	}
	if err := tok.Error(); err != nil {
		return nil, fmt.Errorf("连接失败: %w", err)
	}
	go func() {
		<-ctx.Done()
		s.c.Disconnect(0)
	}()
	return s, nil
}

// resubscribe 在连接建立或重连后恢复全部订阅。
func (s *v3Session) resubscribe() {
	s.mu.Lock()
	subs := make(map[string]byte, len(s.subs))
	for f, q := range s.subs {
		subs[f] = q
	}
	s.mu.Unlock()
	if len(subs) == 0 {
		return
	}
	tok := s.c.SubscribeMultiple(subs, nil)
	tok.WaitTimeout(opTimeout)
	if err := tok.Error(); err != nil {
		s.ev.OnDown(fmt.Errorf("恢复订阅失败: %w", err))
	}
}

// Subscribe 按过滤器订阅。先登记再发送，这样连接中断时发出的订阅也会在重连后补上。
func (s *v3Session) Subscribe(filter string, qos byte) error {
	s.mu.Lock()
	s.subs[filter] = qos
	s.mu.Unlock()
	tok := s.c.Subscribe(filter, qos, nil)
	if !tok.WaitTimeout(opTimeout) {
		return errors.New("订阅超时，连接恢复后会自动重试")
	}
	if err := tok.Error(); err != nil {
		return err
	}
	// MQTT 3.1.1 的订阅失败是放在 SUBACK 的应答码里（0x80），令牌本身不报错，要自己看。
	// 不看的话 Broker 拒绝了 # 也以为订上了，后面就不会退回到它覆盖着的窄订阅，消息一条都收不到
	if st, ok := tok.(*pahov3.SubscribeToken); ok {
		if code, granted := st.Result()[filter]; granted && code >= 0x80 {
			// 0x80 是协议里定的“失败”；有的 Broker（例如 mochi）在 3.1.1 的应答里也发 0x87 这类 5.0 的码，
			// 凡是 0x80 以上都算没订上（2026-12-11：原来只认 0x80，别的失败码被当成订上了，界面上看不到报错）
			if code == 0x80 {
				return errors.New("服务器拒绝了订阅：权限不够，或者不允许这个主题过滤器")
			}
			return fmt.Errorf("服务器拒绝了订阅：权限不够，或者不允许这个主题过滤器（应答码 0x%02X）", code)
		}
	}
	return nil
}

// Unsubscribe 取消一个过滤器。
func (s *v3Session) Unsubscribe(filter string) error {
	s.mu.Lock()
	delete(s.subs, filter)
	s.mu.Unlock()
	tok := s.c.Unsubscribe(filter)
	if !tok.WaitTimeout(opTimeout) {
		return errors.New("取消订阅超时")
	}
	return tok.Error()
}

// Publish 发出一条消息。
func (s *v3Session) Publish(msg adapter.Outgoing) error {
	tok := s.c.Publish(msg.Addr, msg.QoS, msg.Retain, msg.Payload)
	if !tok.WaitTimeout(opTimeout) {
		return errors.New("发送超时")
	}
	return tok.Error()
}

// Close 关闭连接。
func (s *v3Session) Close() error {
	s.c.Disconnect(250)
	return nil
}

// noteAddrs 记下这条连接两端的地址。
func (s *v3Session) noteAddrs(conn net.Conn) {
	s.statusMu.Lock()
	defer s.statusMu.Unlock()
	if a := conn.LocalAddr(); a != nil {
		s.status.LocalAddr = a.String()
	}
	if a := conn.RemoteAddr(); a != nil {
		s.status.RemoteAddr = a.String()
	}
}

// Status 返回这条连接当前的信息。经典库不暴露连接应答的内容，所以这里只有客户端标识和两端的地址。
func (s *v3Session) Status() adapter.Status {
	s.statusMu.Lock()
	defer s.statusMu.Unlock()
	st := s.status
	st.ClientID = s.cfg.ClientID
	return st
}

// keepAlive 把 0 修正为默认的 30 秒，有些 Broker 会拒绝心跳为 0 的连接。
func keepAlive(v uint16) uint16 {
	if v == 0 {
		return 30
	}
	return v
}

// toHeader 把配置里的请求头转成 HTTP 请求头，键名按规范写成首字母大写的形式。
func toHeader(headers map[string]string) http.Header {
	h := make(http.Header, len(headers))
	for k, v := range headers {
		h.Set(k, v)
	}
	return h
}

// headerFn 把配置里的请求头转成 Paho 回调需要的形式，每次连接时返回同一份内容。
func headerFn(headers map[string]string) func(*url.URL, *tls.Config) http.Header {
	h := toHeader(headers)
	return func(*url.URL, *tls.Config) http.Header { return h }
}

var (
	_ adapter.Session  = (*v3Session)(nil)
	_ adapter.Reporter = (*v3Session)(nil)
)
