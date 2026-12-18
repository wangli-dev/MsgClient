package mqtt

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/url"
	"sync"
	"time"

	"github.com/eclipse/paho.golang/autopaho"
	"github.com/eclipse/paho.golang/paho"

	"github.com/wangli-dev/MsgClient/internal/adapter"
	"github.com/wangli-dev/MsgClient/internal/core"
)

// v5Session 是 MQTT 5.0 的会话，基于 Eclipse Paho 的新库，它自带断线重连。
type v5Session struct {
	cm       *autopaho.ConnectionManager
	cfg      Config
	ev       adapter.Events
	cancel   context.CancelFunc
	mu       sync.Mutex
	subs     map[string]byte // 当前生效的订阅，重连后按它恢复
	statusMu sync.Mutex
	status   adapter.Status // 最近一次连接建立后得到的信息
	errMu    sync.Mutex
	connErr  error // 最近一次连接失败的原因
}

// dialV5 建立一条 MQTT 5.0 连接。
func dialV5(parent context.Context, cfg Config, ev adapter.Events) (adapter.Session, error) {
	// ctx 的生命周期就是会话的生命周期：建立失败时在下面各处 cancel，成功后由 Close 负责关闭
	ctx, cancel := context.WithCancel(parent)
	u, err := url.Parse(cfg.URL)
	if err != nil {
		cancel()
		return nil, fmt.Errorf("地址格式不对: %v", err)
	}
	tlsCfg, err := cfg.TLS.Build(u.Hostname())
	if err != nil {
		cancel()
		return nil, err
	}
	s := &v5Session{cfg: cfg, ev: ev, cancel: cancel, subs: make(map[string]byte)}
	ka := keepAlive(cfg.KeepAlive)
	cc := autopaho.ClientConfig{
		ServerUrls:                    []*url.URL{u},
		TlsCfg:                        tlsCfg,
		KeepAlive:                     ka,
		CleanStartOnInitialConnection: cfg.CleanSession,
		ConnectTimeout:                connectTimeout,
		ReconnectBackoff:              autopaho.DefaultExponentialBackoff(),
		OnConnectionUp: func(_ *autopaho.ConnectionManager, ack *paho.Connack) {
			s.noteConnack(ack)
			go s.resubscribe()
			ev.OnUp()
		},
		OnConnectionDown: func() bool {
			ev.OnDown(nil)
			return true
		},
		OnConnectError: func(err error) { s.setConnErr(err) },
	}
	// 这几个是嵌入的底层客户端配置里的字段，单独赋值
	cc.ClientID = cfg.ClientID
	// 阿里云签名鉴权的密码和客户端标识绑定：按实际使用的客户端标识现算（见 auth）
	cc.ConnectUsername, cc.ConnectPassword = auth(cfg, cfg.ClientID)
	cc.Router = paho.NewStandardRouter()
	// 收消息的回调必须写进连接配置里。这个版本的库在连接建立后再登记回调，
	// 登记早了会丢、重连后也不保证还在；写进配置则每次新建底层连接都会带上。
	cc.OnPublishReceived = []func(paho.PublishReceived) (bool, error){
		func(pr paho.PublishReceived) (bool, error) {
			ev.OnMessage(&core.Envelope{
				Addr: pr.Packet.Topic, Payload: pr.Packet.Payload, QoS: pr.Packet.QoS, Retain: pr.Packet.Retain, RecvAt: time.Now(),
			})
			return true, nil
		},
	}
	// 底层连接自己建，以便套上读缓冲；WebSocket 的自定义请求头也在这里带上
	wsHeaders := toHeader(cfg.Headers)
	cc.AttemptConnection = func(ctx context.Context, c autopaho.ClientConfig, u *url.URL) (net.Conn, error) {
		conn, err := openBufferedV5(ctx, u, c.TlsCfg, c.ConnectTimeout, wsHeaders)
		if err == nil {
			s.noteAddrs(conn)
		}
		return conn, err
	}
	cm, err := autopaho.NewConnection(ctx, cc)
	if err != nil {
		cancel()
		return nil, fmt.Errorf("创建连接失败: %w", err)
	}
	waitCtx, waitCancel := context.WithTimeout(ctx, connectTimeout)
	err = cm.AwaitConnection(waitCtx)
	waitCancel()
	if err != nil {
		cancel()
		if ce := s.takeConnErr(); ce != nil {
			return nil, fmt.Errorf("连接失败: %w", describeConnack(ce))
		}
		return nil, errors.New("连接超时")
	}
	s.cm = cm
	return s, nil
}

func (s *v5Session) setConnErr(err error) {
	s.errMu.Lock()
	s.connErr = err
	s.errMu.Unlock()
}

func (s *v5Session) takeConnErr() error {
	s.errMu.Lock()
	defer s.errMu.Unlock()
	return s.connErr
}

// noteConnack 记下服务器在连接应答里给的信息：是不是分配了客户端标识、有没有留着上次的会话。
// 会话状态是这一次连接的，每连一次重新记；两端的地址是建连时记下的，照着带过来。
func (s *v5Session) noteConnack(ack *paho.Connack) {
	if ack == nil {
		return
	}
	s.statusMu.Lock()
	defer s.statusMu.Unlock()
	st := adapter.Status{
		ClientID: s.cfg.ClientID, SessionPresent: ack.SessionPresent,
		LocalAddr: s.status.LocalAddr, RemoteAddr: s.status.RemoteAddr,
	}
	if p := ack.Properties; p != nil {
		st.ServerRef = p.ServerReference
		if p.AssignedClientID != "" {
			st.AssignedID, st.ClientID = true, p.AssignedClientID
		}
	}
	s.status = st
}

// noteAddrs 记下这条连接两端的地址。
func (s *v5Session) noteAddrs(conn net.Conn) {
	s.statusMu.Lock()
	defer s.statusMu.Unlock()
	if a := conn.LocalAddr(); a != nil {
		s.status.LocalAddr = a.String()
	}
	if a := conn.RemoteAddr(); a != nil {
		s.status.RemoteAddr = a.String()
	}
}

// Status 返回这条连接当前的信息。
func (s *v5Session) Status() adapter.Status {
	s.statusMu.Lock()
	defer s.statusMu.Unlock()
	return s.status
}

// describeConnack 把服务器拒绝连接的应答码翻译成中文说明。
func describeConnack(err error) error {
	var ce *autopaho.ConnackError
	if errors.As(err, &ce) && ce.ReasonCode != 0 {
		return fmt.Errorf("服务器拒绝连接：%s", connackText5(ce.ReasonCode))
	}
	return err
}

// resubscribe 在连接建立或重连后恢复全部订阅。
func (s *v5Session) resubscribe() {
	s.mu.Lock()
	subs := make([]paho.SubscribeOptions, 0, len(s.subs))
	for f, q := range s.subs {
		subs = append(subs, paho.SubscribeOptions{Topic: f, QoS: q})
	}
	s.mu.Unlock()
	if len(subs) == 0 {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), opTimeout)
	defer cancel()
	if _, err := s.cm.Subscribe(ctx, &paho.Subscribe{Subscriptions: subs}); err != nil {
		s.ev.OnDown(fmt.Errorf("恢复订阅失败: %w", err))
	}
}

// Subscribe 按过滤器订阅。先登记再发送，这样连接中断时发出的订阅也会在重连后补上。
func (s *v5Session) Subscribe(filter string, qos byte) error {
	s.mu.Lock()
	s.subs[filter] = qos
	s.mu.Unlock()
	ctx, cancel := context.WithTimeout(context.Background(), opTimeout)
	defer cancel()
	ack, err := s.cm.Subscribe(ctx, &paho.Subscribe{Subscriptions: []paho.SubscribeOptions{{Topic: filter, QoS: qos}}})
	if err != nil {
		return fmt.Errorf("订阅失败: %w", err)
	}
	if len(ack.Reasons) > 0 && ack.Reasons[0] > 127 {
		return fmt.Errorf("服务器拒绝了订阅，应答码 0x%02X", ack.Reasons[0])
	}
	return nil
}

// Unsubscribe 取消一个过滤器。
func (s *v5Session) Unsubscribe(filter string) error {
	s.mu.Lock()
	delete(s.subs, filter)
	s.mu.Unlock()
	ctx, cancel := context.WithTimeout(context.Background(), opTimeout)
	defer cancel()
	_, err := s.cm.Unsubscribe(ctx, &paho.Unsubscribe{Topics: []string{filter}})
	return err
}

// Publish 发出一条消息。
func (s *v5Session) Publish(msg adapter.Outgoing) error {
	ctx, cancel := context.WithTimeout(context.Background(), opTimeout)
	defer cancel()
	_, err := s.cm.Publish(ctx, &paho.Publish{Topic: msg.Addr, QoS: msg.QoS, Retain: msg.Retain, Payload: msg.Payload})
	if err != nil {
		return fmt.Errorf("发送失败: %w", err)
	}
	return nil
}

// Close 关闭连接。
func (s *v5Session) Close() error {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	err := s.cm.Disconnect(ctx)
	s.cancel()
	return err
}

var (
	_ adapter.Session  = (*v5Session)(nil)
	_ adapter.Reporter = (*v5Session)(nil)
)
