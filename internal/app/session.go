package app

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/wangli-dev/MsgClient/internal/adapter"
	"github.com/wangli-dev/MsgClient/internal/adapter/kafka"
	"github.com/wangli-dev/MsgClient/internal/adapter/modbus"
	"github.com/wangli-dev/MsgClient/internal/adapter/mqtt"
	"github.com/wangli-dev/MsgClient/internal/adapter/rabbitmq"
	"github.com/wangli-dev/MsgClient/internal/adapter/redis"
	"github.com/wangli-dev/MsgClient/internal/adapter/rocketmq"
	"github.com/wangli-dev/MsgClient/internal/adapter/serial"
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

// clientEventFilters 是 Broker 报告客户端上下线事件的主题。EMQX 一类的 Broker 在客户端连上和断开时，
// 往这两个主题上发一条消息，内容里有客户端标识、用户名、地址等。
// 过滤器里的 + 只匹配一级，客户端标识里带斜杠的事件收不到；这类标识很少见，多数 Broker 也不允许。
var clientEventFilters = []string{
	"$SYS/brokers/+/clients/+/connected",
	"$SYS/brokers/+/clients/+/disconnected",
}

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
	subErr  bool                 // errMsg 是不是订阅失败记下的（订阅恢复正常后只清这一类，不动适配器报的错误）
	upAt    time.Time            // 最近一次连上的时间
	watched map[uint64]watchInfo // 正在被界面显示的节点

	// 平铺列表上一次的结果和当时树的修订号。界面定时来取，树没变就直接给上一次的（见 app.go 的 TreeFlat）。
	// 用 mu 保护
	flatOK    bool
	flatRev   uint64
	flatLimit int
	flatHide  bool
	flatList  []core.NodeInfo

	clientsMu    sync.Mutex
	clientEvents bool                   // 是不是在监听 Broker 的客户端上下线事件
	clients      map[string]*ClientInfo // 知道的其他客户端，按客户端标识；本程序自己不在里面

	subsMu sync.Mutex
	sent   map[string]byte // 现在挂在适配器会话上的订阅（只用于 MQTT），过滤器 → 服务质量。见 subs.go

	logMu  sync.Mutex
	logs   []LogEntry // 这个连接的操作日志，从旧到新
	msgs   []LogEntry // 这个连接的消息日志（收到的和发出的），环形、有上限，从旧到新
	server []LogEntry // 从服务器的日志追踪读回来的日志，从旧到新
	logSeq int64      // 日志的流水号，三份日志共用
	dialAt time.Time  // 最近一次开始建立连接的时间，连上之后用它在日志里写用时
	msgLog *msgLogger // 日志落盘器（按天的日志文件），关会话时停掉，重连时重新开
	// 这次会话开始前当天日志文件已有的日期和大小：读历史日志时只读这之前的（清空日志后改成今天、0）
	logBaseDay  string
	logBaseSize int64
	// 这次会话开始时当天已经滚动出来的最大分片序号：之后滚动出来的分片是这次会话写的，不再当历史读
	logBaseSeq int
	// 这次会话开始的时间和流水号起点（毫秒时间戳 ×1000）：日志里上一次会话的消息按时间合成更小的流水号，
	// 本次会话的流水号都在起点之后，两边排在一起不会乱序（2026-12-28 历史消息从日志里读）
	msgStart      time.Time
	seqBase       uint64
	maxPayload    int
	closedLoaded  bool // 已经按过“加载关闭前消息”（用 mu 保护）：同一会话只装一次
	closedLoading bool // 正在从日志里装关闭前的消息
	// 最近一次发给界面的“有消息进来”事件的时间（毫秒时间戳，0 还没有发过）：logMessage 每条消息都会走到，
	// 只有隔了半秒以上才发一次，给页签上的绿色小图标用（2026-12-30 用户）
	trafficEmit atomic.Int64

	traceMu sync.Mutex
	trace   *traceRun // 正在进行的服务器日志追踪，没有时为空

	historyFile *core.HistoryStore // 本地历史存盘器，“历史保存到本地”开着时才有，关会话时要停掉
}

// newSession 建立连接并启动接入管道。失败时不留下任何后台协程。
func (a *App) newSession(c Connection, password string) (*session, error) {
	storeCfg := c.Store
	storeCfg.Normalize()
	now := time.Now()
	s := &session{app: a, conn: c, watched: make(map[uint64]watchInfo), state: StateConnecting, clients: make(map[string]*ClientInfo), msgStart: now, seqBase: sessionSeqBase(now), maxPayload: storeCfg.MaxPayload}
	s.pipe = core.NewPipeline(storeCfg)
	// 流水号从时间起点开始分配：日志里上一次会话的消息合成的时间流水号都比它小，装回来的本地历史和新消息都在它之后
	s.pipe.Write(func(_ *core.Tree, st *core.Store) { st.SkipTo(s.seqBase) })
	s.pipe.SetFilter(&c.Filter)
	// 这条连接用得上的翻译规范拆成规则装进管道：配了规则才解析载荷；进来之前先把规则装好，第一条消息就能带上翻译
	s.pipe.SetMappings(a.connRulesFor(&c))
	// 各主题的频率统计默认是关的：它每秒要把所有活跃的节点过一遍，消息密、主题多时开销不小。
	// 由“频率”那项自己的开关控制，关着时后台不算（2026-12-12 用户：性能优先，关掉的功能不要后台处理）
	s.pipe.SetRates(a.store.Settings().TreeRates)
	// 日志落盘和消息日志的回调：接入管道每处理一条消息，在日志里记一条（同时按天写进日志文件）
	s.startLogStore()
	s.pipe.SetMsgLog(s.logMessage)
	s.pipe.Start()
	// 持久化只走按天日志（2026-12-29 用户：本地保存和日志重复，合并成日志）：
	// 重启或重连以后消息列表从 logs 里的日志文件往回翻，不再另外挂本地历史文件。
	s.log(LogConnect, LogInfo, "开始连接："+protocolLabel(c)+" "+connAddress(c))
	a.emit("session:state", s.info())
	if err := a.dial(s, c, password); err != nil {
		s.log(LogConnect, LogFault, "连接失败："+err.Error())
		s.pipe.Stop()
		s.stopLogStore()
		return nil, err
	}
	return s, nil
}

// kafkaConfig 把连接里的 Kafka 参数整理成适配器要的形式。password 是从钥匙串里取出来的密码。
func kafkaConfig(c Connection, password string) kafka.Config {
	k := c.Kafka
	return kafka.Config{
		Brokers: k.Brokers, Topics: k.Topics, Group: k.Group, Start: k.Start,
		Username: k.Username, Password: []byte(password), Mechanism: k.Mechanism, Secure: k.Secure, TLS: k.TLS,
	}
}

// dial 按连接的参数建立连接，成功后把适配器会话交给 session，并恢复保存的订阅。
// session 之前如果有过一次连接，那一次的会被替换掉。
func (a *App) dial(s *session, c Connection, password string) error {
	ctx, cancel := context.WithCancel(context.Background())
	ev := adapter.Events{
		OnMessage: func(env *core.Envelope) {
			// Broker 报告别的客户端连上或断开了：记到客户端列表里。这条消息本身照样进主题树，不藏起来
			s.onClientEvent(env)
			s.pipe.Push(env)
		},
		OnUp:   s.onUp,
		OnDown: s.onDown,
		// 适配器报告的是错误值，界面上的状态说明收的是文本。这类问题不常来，每条都记进日志
		OnError: func(err error) {
			s.setError(err.Error())
			s.log(LogError, LogFault, err.Error())
		},
	}
	s.mu.Lock()
	s.dialAt = time.Now()
	s.mu.Unlock()
	var sess adapter.Session
	var err error
	switch c.Protocol {
	case ProtocolWS:
		wsHeaders, wsSubs := splitWSExtraHeaders(c.WS.Headers, c.WS.Subprotocols)
		sess, err = ws.Dial(ctx, ws.Config{
			URL: c.WS.URL, Headers: wsHeaders, Subprotocols: wsSubs, TLS: c.WS.TLS,
		}, ev)
	case ProtocolKafka:
		sess, err = kafka.Dial(ctx, kafkaConfig(c, password), ev)
	case ProtocolRedis:
		var cfg redis.Config
		if cfg, err = redisConfig(c, password); err == nil {
			sess, err = redis.Dial(ctx, cfg, ev)
		}
	case ProtocolRabbitMQ:
		var cfg rabbitmq.Config
		if cfg, err = rabbitConfig(c, password); err == nil {
			sess, err = rabbitmq.Dial(ctx, cfg, ev)
		}
	case ProtocolRocketMQ:
		sess, err = rocketmq.Dial(ctx, rocketConfig(c, password), ev)
	case ProtocolSerial:
		sess, err = serial.Dial(ctx, serialConfig(c), ev)
	case ProtocolModbus:
		sess, err = modbus.Dial(ctx, modbusConfig(c), ev)
	default:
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
	// Kafka 的主题和分区在建连时就都知道了：先在主题树上把位置占好，还没有消息的主题也看得见。
	// 别的协议里知道自己有哪些地址的（Redis 的数据流、RabbitMQ 的订阅、RocketMQ 的主题）也照这个办
	if layout, ok := sess.(interface{ Partitions() map[string]int32 }); ok {
		s.pipe.Write(func(t *core.Tree, _ *core.Store) {
			for topic, n := range layout.Partitions() {
				for i := int32(0); i < n; i++ {
					t.Touch(kafka.TopicAddr(topic, i))
				}
			}
		})
	}
	// 连接后自动恢复保存的订阅，单条失败不影响其他订阅
	if isMQTT(c.Protocol) {
		// 换了一个新的适配器会话，它上面还没有任何订阅。MQTT 只发真正需要的订阅（被别的订阅覆盖的不再重复发，见 subs.go），
		// 之前开着客户端上下线事件的监听，那两个主题也一起恢复
		s.resetSubs()
		changes, failed, err := s.syncSubs(sess, c.Subscriptions, s.listeningClientEvents())
		s.applySubFailures(failed)
		for _, ch := range changes {
			switch {
			case isClientEventFilter(ch.Filter):
				s.logTopic(LogClient, LogInfo, ch.Filter, ch.describe())
			case ch.Action == "skipped":
				s.logTopic(LogSub, LogInfo, ch.Filter, ch.describe())
			default:
				s.logTopic(LogSub, LogInfo, ch.Filter, "恢复了保存的订阅")
			}
		}
		if err != nil {
			s.log(LogSub, LogFault, "恢复订阅失败："+err.Error())
		}
	} else {
		for _, sub := range c.Subscriptions {
			if err := sess.Subscribe(sub.Filter, sub.QoS); err != nil {
				s.setSubError(sub.Filter + "：" + err.Error())
				s.logTopic(LogSub, LogFault, sub.Filter, "恢复订阅失败："+err.Error())
			} else {
				s.logTopic(LogSub, LogInfo, sub.Filter, "恢复了保存的订阅")
			}
		}
	}
	// 有的协议是按订阅才知道有哪些地址的（Redis 的数据流、RabbitMQ 的交换机和队列、RocketMQ 的主题）：
	// 订阅恢复完了再在主题树上把位置占好，还没有消息的也看得见
	if seeder, ok := sess.(adapter.Seeder); ok {
		s.pipe.Write(func(t *core.Tree, _ *core.Store) {
			for _, addr := range seeder.Seeds() {
				t.Touch(addr)
			}
		})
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
	s.state, s.errMsg, s.subErr = StateConnecting, "", false
	s.mu.Unlock()
	s.startLogStore()
	s.log(LogConnect, LogInfo, "重新连接")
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
		s.log(LogConnect, LogFault, "重新连接失败："+err.Error())
	}
	if err != nil {
		s.pipe.Stop()
		s.stopLogStore()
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
	s.state, s.errMsg, s.subErr = StateConnected, "", false
	s.upAt = time.Now()
	took, since := time.Since(s.dialAt), !s.dialAt.IsZero()
	s.mu.Unlock()
	text := "已连接"
	if since {
		text += fmt.Sprintf("，用时 %s", took.Round(time.Millisecond))
	}
	if st := s.status(); st.RemoteAddr != "" {
		switch {
		case s.conn.Protocol == ProtocolSerial || (s.conn.Protocol == ProtocolModbus && isRTU(s.conn)):
			// 串口（含走串口的 Modbus RTU）没有本机和对端之分，只写串口参数
			text += "（" + st.RemoteAddr + "）"
		case st.LocalAddr != "":
			text += fmt.Sprintf("（本机 %s → 服务器 %s）", st.LocalAddr, st.RemoteAddr)
		default:
			// 适配器没有给出本机这一端的地址时不写“本机”，免得留一个空着的位置
			text += "（服务器 " + st.RemoteAddr + "）"
		}
	}
	s.log(LogConnect, LogOK, text)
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
	s.dialAt = time.Now()
	s.mu.Unlock()
	if msg == "" {
		msg = "原因不明"
	}
	s.log(LogConnect, LogWarn, "连接断开："+msg+"。正在自动重连")
	s.app.emit("session:state", s.info())
}

// setError 记下一条不影响连接状态的信息。
func (s *session) setError(msg string) {
	s.mu.Lock()
	s.errMsg = msg
	s.mu.Unlock()
	s.app.emit("session:state", s.info())
}

// setSubError 记下订阅失败的原因，并标明这条说明是订阅类的。
func (s *session) setSubError(msg string) {
	s.mu.Lock()
	s.errMsg, s.subErr = msg, true
	s.mu.Unlock()
	s.app.emit("session:state", s.info())
}

// clearSubError 清掉订阅类的说明。适配器报的错误不动。
func (s *session) clearSubError() {
	s.mu.Lock()
	if !s.subErr {
		s.mu.Unlock()
		return
	}
	s.errMsg, s.subErr = "", false
	s.mu.Unlock()
	s.app.emit("session:state", s.info())
}

// applySubFailures 把一次同步订阅的结果反映到状态说明上：还有失败的就按现在的失败重写（用户删掉那条被拒的订阅之后，
// 说明里就不该再留着它）；一条都不剩就把订阅类的说明清掉（2026-12-11 用户：处理后希望报错信息能清空）。
func (s *session) applySubFailures(failed []subFailure) {
	if len(failed) == 0 {
		s.clearSubError()
		return
	}
	parts := make([]string, 0, len(failed))
	for _, f := range failed {
		parts = append(parts, f.Filter+"："+f.Err.Error())
	}
	s.setSubError(strings.Join(parts, "；"))
}

// info 返回会话的当前状态。
func (s *session) info() SessionInfo {
	s.mu.Lock()
	defer s.mu.Unlock()
	return SessionInfo{ConnID: s.conn.ID, State: s.state, Error: s.errMsg}
}

// close 断开连接并停止接入管道。主题树和历史消息保留，页签关掉时才释放；之后可以就地重新连接。
// 录制开着的话先把它停掉，文件在该停的地方结尾。
func (s *session) close() {
	s.mu.Lock()
	if s.closing {
		s.mu.Unlock()
		return
	}
	s.closing = true
	s.state, s.errMsg, s.subErr = StateDisconnected, "", false
	sess := s.sess
	s.mu.Unlock()
	// 连接断了，服务器上的日志追踪没有继续读的了，先停掉它（会在服务器上把追踪删掉）
	s.app.stopTrace(s)
	s.app.finishRecord(s)
	// 本地历史存盘跟着停：队列里剩下的写完、落盘、关文件。文件本身保留，下次连接接着用
	s.app.detachHistory(s)
	s.log(LogConnect, LogInfo, "已断开")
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
	// 日志落盘跟着停：队列里剩下的写完、落盘、关文件。文件本身保留给下次打开时看历史日志
	s.stopLogStore()
	// 连接断了，之前记下的其他客户端就不作数了
	s.forgetClients()
	s.app.emit("session:state", s.info())
}

// get 调出会话里的适配器，没连上时返回 false。
func (s *session) get() (adapter.Session, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.sess, s.sess != nil && !s.closing
}

// status 返回适配器报告的连接信息。适配器不支持时返回零值。
func (s *session) status() adapter.Status {
	s.mu.Lock()
	sess := s.sess
	s.mu.Unlock()
	if r, ok := sess.(adapter.Reporter); ok {
		return r.Status()
	}
	return adapter.Status{}
}

// watch 记录一批节点正在被界面显示，并记下它们此刻的修订号和子节点数。
func (s *session) watch(infos []core.NodeInfo) {
	s.mu.Lock()
	for _, n := range infos {
		s.watched[n.ID] = watchInfo{mod: n.Mod, kids: n.Children}
	}
	s.mu.Unlock()
}

// updated 返回被显示的节点里自上次以来有变化的那些。
//
// 主题树上每个节点都显示名下最新的消息，所以节点只要变了就要刷新。被显示的节点只有屏幕上那几十个，
// 每一轮轮询把这一小撮节点过一遍，代价和消息量、主题总数都没关系。
func (s *session) updated() []core.NodeInfo {
	var out []core.NodeInfo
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
			if n.Mod != w.mod || kids != w.kids {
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

// unwatchAll 把显示集合清空：主题抽屉关掉之后界面不再来取刷新，这里也不用再记着它们。
func (s *session) unwatchAll() {
	s.mu.Lock()
	s.watched = make(map[uint64]watchInfo)
	s.mu.Unlock()
}

// unvalidate 把被显示的节点都标成“要刷新”，下一轮轮询会把它们整体报上去。切换了显示内容之后用，例如打开频率统计。
func (s *session) unvalidate() {
	s.mu.Lock()
	for id, w := range s.watched {
		w.mod = ^uint32(0)
		s.watched[id] = w
	}
	s.mu.Unlock()
}

// listeningClientEvents 返回这个会话是不是在监听 Broker 的客户端上下线事件。
func (s *session) listeningClientEvents() bool {
	s.clientsMu.Lock()
	defer s.clientsMu.Unlock()
	return s.clientEvents
}

// setClientEvents 打开或关闭对客户端上下线事件的监听。打开时先清掉之前记下的客户端，免得把上一回的旧状态当成现在的。
func (s *session) setClientEvents(on bool) {
	s.clientsMu.Lock()
	defer s.clientsMu.Unlock()
	s.clientEvents = on
	if on {
		s.clients = make(map[string]*ClientInfo)
	}
}

// onClientEvent 判断一条消息是不是 Broker 报告的客户端上下线事件，是的话记进客户端列表。
// 只要这条连接收到了这种消息就认，不管有没有点“监听上下线事件”：那个开关只管要不要替用户去订阅这两个 $SYS 主题。
// 消息本身照常进主题树。
func (s *session) onClientEvent(env *core.Envelope) {
	id, event, ok := parseClientEvent(env.Addr)
	if !ok {
		return
	}
	info := &ClientInfo{ID: id, Source: "event"}
	switch event {
	case "connected":
		info.State = "connected"
	case "disconnected":
		info.State = "disconnected"
	}
	// 不同 Broker 发出来的内容差别很大，能认出多少算多少，认不出的留空
	var p clientEventPayload
	if json.Unmarshal(env.Payload, &p) == nil && p.ClientID != "" {
		info.ID = p.ClientID
	}
	info.Username, info.IP, info.Node = p.Username, clientEventIP(p.IP), p.Node
	info.ProtoVer, info.KeepAlive = clientEventProto(p.ProtoVer), p.KeepAlive
	if at := clientEventTime(p.ConnectedAt); at > 0 {
		info.ConnectedAt = at
	} else if event == "connected" {
		info.ConnectedAt = env.RecvAt.UnixMilli()
	}
	// 来源只标成“事件”，不改掉已经从管理接口取到的那份更完整的信息
	s.clientsMu.Lock()
	if old := s.clients[info.ID]; old != nil {
		// 下线事件里没有地址、版本这些，沿用之前记下的；从管理接口拿到的订阅也只有那里有，一样留着
		info.Source = old.Source
		if info.Subs = old.Subs; info.IP == "" {
			info.IP = old.IP
		}
		if info.Username == "" {
			info.Username = old.Username
		}
		if info.ProtoVer == "" {
			info.ProtoVer = old.ProtoVer
		}
		if info.KeepAlive == 0 {
			info.KeepAlive = old.KeepAlive
		}
		if info.Node == "" {
			info.Node = old.Node
		}
		if info.ConnectedAt == 0 {
			info.ConnectedAt = old.ConnectedAt
		}
	}
	s.clients[info.ID] = info
	s.clientsMu.Unlock()
}

// clientEventPayload 是客户端上下线事件的内容。EMQX 发的是 JSON，字段名各版本略有出入，这里取交集。
// 数值型的字段有的版本发数字、有的发文本，所以先用原样的 JSON 接住再分别解析。
// 事件的内容不是 JSON 时各项都是零值，客户端标识就用主题里的那一段。
type clientEventPayload struct {
	ClientID    string          `json:"clientid"`
	Username    string          `json:"username"`
	IP          json.RawMessage `json:"ipaddress"`
	ProtoVer    json.RawMessage `json:"proto_ver"`
	KeepAlive   int             `json:"keepalive"`
	ConnectedAt json.RawMessage `json:"connected_at"`
	Node        string          `json:"node"`
}

// parseClientEvent 认出 Broker 的客户端上下线事件：$SYS/brokers/{节点}/clients/{客户端标识}/connected 或 disconnected。
// 客户端标识里可以有斜杠，所以不能直接按斜杠切开，按开头和结尾来认，中间整段都是客户端标识。
func parseClientEvent(topic string) (id, event string, ok bool) {
	const head = "$SYS/brokers/"
	if !strings.HasPrefix(topic, head) {
		return "", "", false
	}
	rest := topic[len(head):]
	slash := strings.IndexByte(rest, '/')
	if slash < 0 {
		return "", "", false
	}
	rest = rest[slash+1:]
	const kids = "clients/"
	if !strings.HasPrefix(rest, kids) {
		return "", "", false
	}
	rest = rest[len(kids):]
	for _, ev := range []string{"connected", "disconnected"} {
		if strings.HasSuffix(rest, "/"+ev) {
			return strings.TrimSuffix(rest, "/"+ev), ev, true
		}
	}
	return "", "", false
}

// clientEventIP 把事件里的 ipaddress 写成常见的点分形式。EMQX 把 IPv4 的四个字节拼成一个整数发出来，
// 有的版本直接发文本。认不出来时返回空串。
func clientEventIP(raw json.RawMessage) string {
	if len(raw) == 0 {
		return ""
	}
	var n float64
	if json.Unmarshal(raw, &n) == nil {
		if n < 0 || n >= 1<<32 {
			return ""
		}
		u := uint32(n)
		return fmt.Sprintf("%d.%d.%d.%d", u>>24, (u>>16)&255, (u>>8)&255, u&255)
	}
	var s string
	if json.Unmarshal(raw, &s) == nil {
		return s
	}
	return ""
}

// clientEventProto 把事件里的协议版本号写成用户熟悉的样子，认不出来时返回空串。
func clientEventProto(raw json.RawMessage) string {
	if len(raw) == 0 {
		return ""
	}
	var n float64
	if json.Unmarshal(raw, &n) != nil {
		var s string
		if json.Unmarshal(raw, &s) == nil {
			return s
		}
		return ""
	}
	switch int(n) {
	case 3:
		return "3.1"
	case 4:
		return "3.1.1"
	case 5:
		return "5.0"
	}
	return strconv.Itoa(int(n))
}

// clientEventTime 把事件里的 connected_at 换成毫秒时间戳。可能是秒或者毫秒的整数，也可能是文本。认不出来时返回 0。
func clientEventTime(raw json.RawMessage) int64 {
	if len(raw) == 0 {
		return 0
	}
	var n float64
	if json.Unmarshal(raw, &n) == nil {
		switch {
		case n >= 1e12:
			return int64(n)
		case n >= 1e8:
			return int64(n * 1000)
		}
		return 0
	}
	var s string
	if json.Unmarshal(raw, &s) == nil {
		for _, layout := range []string{"2006-01-02 15:04:05", time.RFC3339} {
			if t, err := time.ParseInLocation(layout, s, time.Local); err == nil {
				return t.UnixMilli()
			}
		}
	}
	return 0
}

// aliyunEndpointInstance 取出阿里云接入点里的实例 ID（接入点写成“实例ID.mqtt.aliyuncs.com”），
// 不是这个形式时返回空串。
func aliyunEndpointInstance(broker string) string {
	host := broker
	if i := strings.Index(host, "://"); i >= 0 {
		host = host[i+3:]
	}
	if i := strings.IndexAny(host, ":/"); i >= 0 {
		host = host[:i]
	}
	const suffix = ".mqtt.aliyuncs.com"
	if len(host) <= len(suffix) || !strings.EqualFold(host[len(host)-len(suffix):], suffix) {
		return ""
	}
	return host[:len(host)-len(suffix)]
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
	// 阿里云云消息队列 MQTT 的签名鉴权（2026-12-16 用户：阿里云连不上）：用户名和密码不在这里算，
	// 把 AccessKey ID、实例 ID 和 Secret（密码栏）交给适配器，由它按握手时实际使用的客户端标识现算
	// （见 adapter/mqtt 的 auth）。原来在这里算好了再传进去：连接测试会在客户端标识后面加随机后缀，
	// 算好的密码对应的是没加后缀的标识，服务器回“未授权连接”。客户端标识是 GroupID@@@设备ID
	var aliyunKey, aliyunInst string
	if a := m.Aliyun; a != nil {
		aliyunKey, aliyunInst = a.AccessKey, a.InstanceID
		// 阿里云的接入点就是“实例ID.mqtt.aliyuncs.com”：两处不一致时阿里云直接拒绝握手，只回“未授权连接”，
		// 看不出是哪一项填错了。在这里先核对，把两处的值都写出来（2026-12-16 用户把实例 ID 末尾抄成了 03，接入点里是 01）
		if a.InstanceID != "" && a.InstanceID != aliyunEndpointInstance(m.Broker) && aliyunEndpointInstance(m.Broker) != "" {
			return mqtt.Config{}, fmt.Errorf("阿里云 MQTT 的实例 ID（%s）和接入点里的实例（%s）不一致：请核对实例 ID，或者接入点填错了", a.InstanceID, aliyunEndpointInstance(m.Broker))
		}
		if a.GroupID != "" {
			dev := a.DeviceID
			if dev == "" {
				dev = "svr"
			}
			clientID = a.GroupID + "@@@" + dev
		}
		if a.AccessKey != "" && a.InstanceID != "" {
			// 阿里云的云消息队列 MQTT 只支持 5.0；用户选了 3.1.1 时也按 5 连
			version = mqtt.Version5
		}
	}
	return mqtt.Config{
		URL: url, Version: version, ClientID: clientID,
		Username: m.Username, Password: []byte(password), AliyunAccessKey: aliyunKey, AliyunInstanceID: aliyunInst,
		KeepAlive: m.KeepAlive, CleanSession: m.CleanSession,
		TLS: m.TLS, Headers: mqttHeaders(m.Headers),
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

// wsReservedHeaders 是 WebSocket 握手里由客户端库自己生成、管理的请求头。
// 用户在“额外请求头”里填了不会生效，反而给库生成的握手头添乱，组装时直接丢掉。
var wsReservedHeaders = map[string]bool{
	"connection":               true,
	"upgrade":                  true,
	"host":                     true,
	"sec-websocket-key":        true,
	"sec-websocket-version":    true,
	"sec-websocket-extensions": true,
	"sec-websocket-accept":     true,
}

// tidyWSHeaders 整理 WebSocket 的额外请求头，返回保留下来的请求头（顺序不变）和整理后的子协议。
// Sec-WebSocket-Protocol 是握手时协商子协议用的，不是普通请求头。很多人不知道有单独的“子协议”一栏，
// 把它填在了额外请求头里：客户端没有声明子协议，服务器回什么都会报协议违规。
// 这里把它的值按逗号拆开并进子协议（原有的在前、并进来的在后，重复的只留一个）；
// 握手专用的其他头由库生成，用户填了只会添乱，丢掉。连接、保存连接、编辑窗口都用它，三处规则一致。
func tidyWSHeaders(kvs []KV, subs []string) ([]KV, []string) {
	out := append([]string(nil), subs...)
	var kept []KV
	for _, kv := range kvs {
		key := strings.ToLower(strings.TrimSpace(kv.Key))
		if key == "" {
			continue
		}
		if key == "sec-websocket-protocol" {
			for _, part := range strings.Split(kv.Value, ",") {
				if part = strings.TrimSpace(part); part != "" && !slices.Contains(out, part) {
					out = append(out, part)
				}
			}
			continue
		}
		if wsReservedHeaders[key] {
			continue
		}
		kept = append(kept, kv)
	}
	return kept, out
}

// splitWSExtraHeaders 是 tidyWSHeaders 的结果里连接时要用的那两个参数：请求头的映射和整理后的子协议。
func splitWSExtraHeaders(kvs []KV, subs []string) (map[string]string, []string) {
	kept, out := tidyWSHeaders(kvs, subs)
	return kvMap(kept), out
}

// mqttHeaders 清理 MQTT-over-WebSocket 的额外请求头：握手专用的头由 paho 自己生成，
// 用户填了只会冲突（子协议固定是 mqtt），这里直接丢掉。
func mqttHeaders(kvs []KV) map[string]string {
	kept, _ := tidyWSHeaders(kvs, nil)
	return kvMap(kept)
}

// tidyConn 保存连接之前整理 WebSocket 的额外请求头（见 tidyWSHeaders）。
// 通用 WebSocket 的连接把并进来的子协议一起存下来；MQTT 的子协议固定是 mqtt，并进来的不存。
func tidyConn(c *Connection) {
	c.WS.Headers, c.WS.Subprotocols = tidyWSHeaders(c.WS.Headers, c.WS.Subprotocols)
	c.MQTT.Headers, _ = tidyWSHeaders(c.MQTT.Headers, nil)
}

// newID 生成一个 n 字节的随机十六进制串，用作连接或客户端的编号。
func newID(n int) string {
	b := make([]byte, n)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}
