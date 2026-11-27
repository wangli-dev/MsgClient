package app

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"sync"

	"github.com/wangli-dev/MsgClient/internal/adapter"
	"github.com/wangli-dev/MsgClient/internal/adapter/mqtt"
	"github.com/wangli-dev/MsgClient/internal/adapter/ws"
	"github.com/wangli-dev/MsgClient/internal/core"
)

// 会话状态。
const (
	StateConnecting   = "connecting"   // 正在建立连接
	StateConnected    = "connected"    // 已连接
	StateReconnecting = "reconnecting" // 断线后正在自动重连
	StateDisconnected = "disconnected" // 已断开
)

// SessionInfo 是会话的当前状态，发给界面。
type SessionInfo struct {
	ConnID string `json:"connId"`
	State  string `json:"state"`
	Error  string `json:"error"` // 最近一次错误的原因，没有则为空
}

// watchInfo 是一个正在被界面显示的节点上次取走的修订号和子节点数。
type watchInfo struct {
	mod  uint32
	kids int
}

// session 是一个已打开的连接，对应界面上的一页：适配器会话加接入管道。
type session struct {
	app    *App
	conn   Connection
	pipe   *core.Pipeline
	cancel context.CancelFunc

	sess    adapter.Session
	mu      sync.Mutex
	closing bool // 用户断开了，适配器会话已经关闭
	dialing bool // 正在重新建立连接
	state   string
	errMsg  string
	watched map[uint64]watchInfo // 正在被界面显示的节点
}

// newSession 建立连接并启动接入管道。失败时不留下任何后台协程。
func (a *App) newSession(c Connection, password string) (*session, error) {
	storeCfg := c.Store
	storeCfg.Normalize()
	s := &session{app: a, conn: c, watched: make(map[uint64]watchInfo), state: StateConnecting}
	s.pipe = core.NewPipeline(storeCfg)
	s.pipe.SetFilter(&c.Filter)
	s.pipe.SetLatencyField(c.LatencyField)
	// 各主题的频率和数量统计默认是关的：它每秒要把所有活跃的节点过一遍，消息密、主题多时开销不小
	s.pipe.SetStats(a.store.Settings().TreeStats)
	s.pipe.Start()
	a.emit("session:state", s.info())
	if err := a.dial(s, c, password); err != nil {
		s.pipe.Stop()
		return nil, err
	}
	return s, nil
}

// dial 按连接的参数建立连接，成功后把适配器会话交给 session，并恢复保存的订阅。
// session 之前如果有过一次连接，那一次的会被替换掉。
func (a *App) dial(s *session, c Connection, password string) error {
	ctx, cancel := context.WithCancel(context.Background())
	ev := adapter.Events{
		OnMessage: func(env *core.Envelope) { s.pipe.Push(env) },
		OnUp:      s.onUp,
		OnDown:    s.onDown,
	}
	var sess adapter.Session
	var err error
	if c.Protocol == ProtocolWS {
		sess, err = ws.Dial(ctx, ws.Config{
			URL: c.WS.URL, Headers: kvMap(c.WS.Headers), Subprotocols: c.WS.Subprotocols, TLS: c.WS.TLS,
		}, ev)
	} else {
		var cfg mqtt.Config
		if cfg, err = mqttConfig(c, password); err == nil {
			sess, err = mqtt.Dial(ctx, cfg, ev)
		}
	}
	if err != nil {
		cancel()
		return err
	}
	s.mu.Lock()
	// 拨号期间用户可能已经点了断开，那这次连接就不要了
	if s.closing {
		s.mu.Unlock()
		_ = sess.Close()
		cancel()
		return errors.New("连接已取消")
	}
	old := s.cancel
	s.sess, s.cancel = sess, cancel
	s.mu.Unlock()
	if old != nil {
		old()
	}
	// 连接后自动恢复保存的订阅，单条失败不影响其他订阅
	for _, sub := range c.Subscriptions {
		if err := sess.Subscribe(sub.Filter, sub.QoS); err != nil {
			s.setError(err.Error())
		}
	}
	return nil
}

// redial 在一个被用户断开的会话上重新建立连接。主题树和历史消息都保留，订阅按现在保存的列表恢复。
// 已经在连接或者已经连上时什么都不做。
func (a *App) redial(id string, s *session) error {
	conn, ok := a.store.Get(id)
	if !ok {
		return errNoConnection
	}
	s.mu.Lock()
	if !s.closing || s.dialing {
		s.mu.Unlock()
		return nil
	}
	s.dialing, s.closing = true, false
	s.state, s.errMsg = StateConnecting, ""
	s.mu.Unlock()
	a.emit("session:state", s.info())

	s.pipe.Start()
	err := a.dial(s, conn, a.store.Password(id))
	s.mu.Lock()
	s.dialing = false
	if err != nil {
		s.closing = true
		s.state = StateDisconnected
		s.errMsg = err.Error()
	}
	s.mu.Unlock()
	if err != nil {
		s.pipe.Stop()
	}
	a.emit("session:state", s.info())
	return err
}

// closed 判断这个会话是不是被用户断开了。
func (s *session) closed() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.closing
}

// onUp 是适配器报告连接建立（含重连成功）时的回调。
func (s *session) onUp() {
	s.mu.Lock()
	s.state, s.errMsg = StateConnected, ""
	s.mu.Unlock()
	s.app.emit("session:state", s.info())
}

// onDown 是适配器报告连接断开时的回调。两个 MQTT 库都会自动重连，所以这里只更新状态。
// reason 是断开原因，可能为空。
func (s *session) onDown(reason error) {
	s.mu.Lock()
	if s.closing {
		s.mu.Unlock()
		return
	}
	msg := ""
	if reason != nil {
		msg = reason.Error()
	}
	s.state = StateReconnecting
	s.errMsg = msg
	s.mu.Unlock()
	s.app.emit("session:state", s.info())
}

// setError 记录一条不影响连接状态的信息。
func (s *session) setError(msg string) {
	s.mu.Lock()
	s.errMsg = msg
	s.mu.Unlock()
	s.app.emit("session:state", s.info())
}

// info 返回会话的当前状态。
func (s *session) info() SessionInfo {
	s.mu.Lock()
	defer s.mu.Unlock()
	return SessionInfo{ConnID: s.conn.ID, State: s.state, Error: s.errMsg}
}

// close 断开连接并停止接入管道。主题树和历史消息保留，页签关掉时才释放；之后可以就地重新连接。
func (s *session) close() {
	s.mu.Lock()
	if s.closing {
		s.mu.Unlock()
		return
	}
	s.closing = true
	s.state, s.errMsg = StateDisconnected, ""
	sess := s.sess
	s.mu.Unlock()
	if sess != nil {
		_ = sess.Close()
	}
	s.mu.Lock()
	cancel := s.cancel
	s.mu.Unlock()
	if cancel != nil {
		cancel()
	}
	s.pipe.Stop()
	s.app.emit("session:state", s.info())
}

// get 调出会话里的适配器，没连上时返回 false。
func (s *session) get() (adapter.Session, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.sess, s.sess != nil && !s.closing
}

// watch 记录一批节点正在被界面显示，并记下它们此刻的修订号和子节点数。
func (s *session) watch(infos []core.NodeInfo) {
	s.mu.Lock()
	for _, n := range infos {
		s.watched[n.ID] = watchInfo{mod: n.Mod, kids: n.Children}
	}
	s.mu.Unlock()
}

// updated 返回被显示的节点里自上次以来需要刷新的那些。
//
// 各主题的频率和数量统计开着时，节点有任何变化都要刷新。关着时数字不显示，只有子节点数变了才需要刷新：
// 界面靠它发现一个节点下面新冒出来的下级。消息密、主题多的时候，这一项决定了界面每秒要重画多少行。
func (s *session) updated() []core.NodeInfo {
	var out []core.NodeInfo
	statsOn := s.pipe.StatsOn()
	s.pipe.Read(func(t *core.Tree, _ *core.Store) {
		s.mu.Lock()
		defer s.mu.Unlock()
		for id, w := range s.watched {
			n := t.Node(id)
			if n == nil {
				delete(s.watched, id)
				continue
			}
			kids := n.Kids()
			if (statsOn && n.Mod != w.mod) || kids != w.kids {
				out = append(out, t.Info(n))
			}
			s.watched[id] = watchInfo{mod: n.Mod, kids: kids}
		}
	})
	return out
}

// unwatch 把一批节点从显示集合里去掉，之后不再为它们准备刷新数据。
func (s *session) unwatch(ids []uint64) {
	s.mu.Lock()
	for _, id := range ids {
		delete(s.watched, id)
	}
	s.mu.Unlock()
}

// mqttConfig 把界面上填的 MQTT 参数整理成适配器的配置。
// password 是从钥匙串取出的密码。
func mqttConfig(c Connection, password string) (mqtt.Config, error) {
	m := c.MQTT
	url, _, err := mqtt.ParseBroker(m.Broker)
	if err != nil {
		return mqtt.Config{}, err
	}
	version := mqtt.Version311
	if m.Version == "5" {
		version = mqtt.Version5
	}
	clientID := m.ClientID
	if clientID == "" {
		clientID = "msgclient-" + newID(6)
	}
	return mqtt.Config{
		URL: url, Version: version, ClientID: clientID,
		Username: m.Username, Password: []byte(password),
		KeepAlive: m.KeepAlive, CleanSession: m.CleanSession,
		TLS: m.TLS, Headers: kvMap(m.Headers),
	}, nil
}

// kvMap 把键值列表转成映射。
func kvMap(kvs []KV) map[string]string {
	if len(kvs) == 0 {
		return nil
	}
	m := make(map[string]string, len(kvs))
	for _, kv := range kvs {
		if kv.Key != "" {
			m[kv.Key] = kv.Value
		}
	}
	return m
}

// newID 生成一个 n 字节的随机十六进制串，用作连接或客户端的编号。
func newID(n int) string {
	b := make([]byte, n)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}
