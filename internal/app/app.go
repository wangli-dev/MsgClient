package app

import (
	"context"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"math"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode/utf8"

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

// errNoConnection 表示找不到指定编号的连接。
var errNoConnection = errors.New("连接不存在")

const (
	defaultPage   = 500                // 消息列表一次最多返回的条数
	testTotalWait = 20 * time.Second   // 连接列表上一条测试的总时限
	statPoints    = 300                // 字段统计里每个数值字段最多保留的图表点数
	unlimited     = int(^uint(0) >> 1) // 表示不限制数量
)

// MessageInfo 是发给界面的消息摘要，不含载荷内容。
type MessageInfo struct {
	Seq       uint64 `json:"seq"`             // 流水号，界面用它增量拉取
	Topic     string `json:"topic"`           // 完整主题
	RecvAt    int64  `json:"recvAt"`          // 到达时间，毫秒时间戳
	QoS       byte   `json:"qos"`             // 服务质量等级
	Retain    bool   `json:"retain"`          // 是否为保留消息
	Binary    bool   `json:"binary"`          // 发送方是否声明为二进制
	Size      int    `json:"size"`            // 载荷的原始字节数
	Truncated bool   `json:"truncated"`       // 载荷是否因超过上限被截断
	Out       bool   `json:"out"`             // 是不是本程序发出去的消息
	Key       string `json:"key,omitempty"`   // 消息的键，协议有这个概念时才有（Kafka）
	Format    string `json:"format"`          // 粗略判断的格式：json、xml、text、binary
	Preview   string `json:"preview"`         // 缩略内容
	Trans     string `json:"trans,omitempty"` // 按翻译规则得出的文字，例如“设备状态: 运行”；没有时没有这一项
}

// MessagePage 是一批消息，以及其中最后一条的流水号。
type MessagePage struct {
	Items   []MessageInfo `json:"items"`
	LastSeq uint64        `json:"lastSeq"` // 本批最后一条的流水号，没有消息时等于请求时的 afterSeq
}

// MessageDetail 是一条消息的摘要加完整载荷。
type MessageDetail struct {
	Info    MessageInfo `json:"info"`
	Payload []byte      `json:"payload"` // 载荷的原始字节，超过存储上限时只有前一段
}

// TreeSummary 是主题树的规模。
type TreeSummary struct {
	Leaves uint32 `json:"leaves"` // 有消息的末级主题数
	Total  uint64 `json:"total"`  // 收到的消息总数
}

// SessionStats 是一个会话的运行数据，界面用它显示速率、丢弃和存储占用。
type SessionStats struct {
	Info          SessionInfo        `json:"info"`
	Pipe          core.PipelineStats `json:"pipe"`
	Store         core.StoreStats    `json:"store"`
	Leaves        uint32             `json:"leaves"`
	Total         uint64             `json:"total"`
	FilterProblem string             `json:"filterProblem"` // 采集过滤里写错的项，没有时为空
	TreeRates     bool               `json:"treeRates"`     // 各主题的频率统计是否开着
	ClosedPending bool               `json:"closedPending"` // 日志里还有这次会话开始以前的消息没装回主题树（“加载关闭前消息”用）
}

// TestEvent 是连接列表上一条测试结束的事件。
type TestEvent struct {
	ConnID string              `json:"connId"`
	Report adapter.ProbeReport `json:"report"`
}

// App 是绑定给界面的服务，界面的所有操作都经过这里的导出方法。
type App struct {
	host    Host
	store   *Store
	history *History
	// 数据文件放的几个目录：配置、录制、日志各自在哪
	dirs DataDirs

	mu       sync.Mutex
	sessions map[string]*session           // 已打开的会话，按连接编号
	opening  map[string]bool               // 正在建立连接的，避免同一条连接重复打开
	testing  map[string]context.CancelFunc // 正在进行的连接列表测试，按连接编号
	records  map[string]*recordRun         // 各个连接的录制，正在进行的和上一次的结果，按连接编号

	// 翻译规范库（见 spec.go）。规范从数据目录的 specs 下读，读过一次缓存在这里，改动过就作废重读
	specMu     sync.Mutex
	specCache  []specFile
	specBroken []string // 读不出来的规范文件和原因，只用在界面上提示
	specOK     bool     // 缓存是不是有效的

	memStop    chan struct{} // 内存看护的停止信号（见 mem.go）
	memOnce    sync.Once
	uiBackdrop atomic.Bool // 界面现在不在前台（slow / paused）：内存看护每次顺手把它的工作集也清掉
	logClean   atomic.Bool // 正在后台按大小/天数清日志，免得滚动/保存设置时同时跑好几份

	upd *updater // 新版本的检查、下载和安装（见 update.go）

	ai *aiHub // AI 助手的配置、对话和工具服务（见 ai.go）
}

// New 创建应用层。host 提供桌面能力，dirs 是数据文件放的几个目录（见 datadir.go）。
func New(host Host, dirs DataDirs) (*App, error) {
	store, err := OpenStore(dirs.Config)
	if err != nil {
		return nil, err
	}
	history, err := OpenHistory(dirs.Config)
	if err != nil {
		return nil, err
	}
	if err := os.MkdirAll(dirs.Recordings, 0o755); err != nil {
		return nil, fmt.Errorf("创建录制目录失败: %w", err)
	}
	a := &App{
		host: host, store: store, history: history, dirs: dirs,
		sessions: make(map[string]*session), opening: make(map[string]bool), testing: make(map[string]context.CancelFunc),
		records: make(map[string]*recordRun),
		memStop: make(chan struct{}),
		ai:      newAIHub(dirs.Config),
	}
	a.ai.owner = a
	// 内存的回收门槛和空闲时的归还（见 mem.go）
	initMemoryPolicy()
	go a.watchMemory(a.memStop)
	// 旧版本 logs/conn-<编号> 的日志目录搬到按连接名称命名的目录下，再按保留天数清掉过期的旧日志文件
	a.migrateLogDirs()
	a.cleanOldLogs()
	if _, headless := host.(HeadlessHost); !headless {
		// 新版本的定时检查（见 update.go）。命令行的录制进程没有界面，不查
		a.initUpdates()
		// 设置里开着 AI 助手的工具服务的，启动以后就开起来
		go a.ai.startServer()
	}
	// 旧版本里跟着连接保存的字段翻译规则收进规范库。收不动的（文件写不进去）不算启动失败：
	// 规则还留在连接里，下次启动再收；这条连接打开时至少还有字段取值的翻译
	_ = a.absorbLegacyRules()
	return a, nil
}

// emit 向界面发事件。
func (a *App) emit(name string, data any) {
	if a.host != nil {
		a.host.Emit(name, data)
	}
}

// ---------- 连接配置 ----------

// ListConnections 返回全部保存的连接。
func (a *App) ListConnections() []Connection {
	return a.store.List()
}

// SaveConnection 新增或修改一个连接。password 不为空时存进系统钥匙串，为空时保持原来的密码不变。
func (a *App) SaveConnection(conn Connection, password string) error {
	conn.ID = strings.TrimSpace(conn.ID)
	if conn.ID == "" {
		conn.ID = newID(6)
	}
	// 名称留空也能保存：按协议给一个默认名称（2026-12-16 用户：没填名称不让保存，下次还得填一遍）
	conn.Name = strings.TrimSpace(conn.Name)
	if conn.Protocol == "" {
		conn.Protocol = ProtocolMQTT
	}
	if conn.Name == "" {
		conn.Name = defaultName(conn.Protocol)
	}
	switch conn.Protocol {
	case ProtocolMQTT, ProtocolAliyun:
		if _, _, err := mqtt.ParseBroker(conn.MQTT.Broker); err != nil {
			return err
		}
		if conn.Protocol == ProtocolAliyun {
			a := conn.MQTT.Aliyun
			if a == nil || a.AccessKey == "" || a.InstanceID == "" {
				return fmt.Errorf("阿里云 MQTT 要填 AccessKey ID 和实例 ID")
			}
		}
	case ProtocolWS:
		if _, _, err := ws.ParseURL(conn.WS.URL); err != nil {
			return err
		}
	case ProtocolKafka:
		if _, err := kafka.ParseBrokers(conn.Kafka.Brokers); err != nil {
			return err
		}
	default:
		// Redis、RabbitMQ、RocketMQ、串口、Modbus 的参数检查放在 protocols.go 里
		if err := checkProtocol(conn); err != nil {
			return err
		}
	}
	// 采集过滤里的正则和条件表达式在保存时就检查，写错了不让保存，免得连上之后才发现这一项没有生效
	if problem := conn.Filter.Compile().Problem(); problem != "" {
		return errors.New(problem)
	}
	if password != "" {
		if err := a.store.SetPassword(conn.ID, password); err != nil {
			return err
		}
	}
	// 管理接口的设置只由 SetBrokerAPI 改，连接的编辑窗口里没有这一项。界面发来的连接里没有它时（例如编辑窗口是在填管理接口之前
	// 打开的），保留已经保存的那份，不然保存一次连接就把管理接口的账号弄丢了
	if conn.MQTT.API == nil {
		if old, ok := a.store.Get(conn.ID); ok {
			conn.MQTT.API = old.MQTT.API
		}
	}
	// 额外请求头里的 Sec-WebSocket-Protocol 挪进子协议，握手专用的其他头去掉，存下来的就是整理好的
	tidyConn(&conn)
	// 翻译规范只认规范库里有的编号。字段翻译规则已经不跟着连接保存（都收进规范库了，见 absorbLegacyRules），
	// 界面发回来的连接里就算还带着旧规则也不存
	// 上次测试的结果属于服务端，以已有的为准；新连接没有这一项（下面还要再看一次连接用哪几份规范有没有变）
	conn.LastTest = nil
	var old Connection
	hadOld := false
	if old, hadOld = a.store.Get(conn.ID); hadOld {
		conn.LastTest = old.LastTest
	}
	conn.Specs = a.tidySpecs(conn.Specs)
	conn.Mappings = nil
	if err := a.store.Put(conn); err != nil {
		return err
	}
	// 日志目录按连接编号固定（conn-<编号>），改名不用搬目录；目录里的 connection-name.txt 跟着改成新名字
	if hadOld && old.Name != conn.Name {
		a.noteLogDirName(conn.ID, conn.Name)
	}
	// 改了这条连接用哪几份规范：它正开着的话马上按新的规范重新翻译，历史里的消息也补上
	if hadOld && !sameSpecs(old.Specs, conn.Specs) {
		a.applySpecs(conn.ID)
	}
	return nil
}

// sameSpecs 判断两条连接选的规范是不是一样的（不看先后）。
func sameSpecs(a, b []string) bool {
	if len(a) != len(b) {
		return false
	}
	set := make(map[string]int, len(a))
	for _, s := range a {
		set[s]++
	}
	for _, s := range b {
		if set[s] == 0 {
			return false
		}
		set[s]--
	}
	return true
}

// ClearPassword 删除一个连接保存的密码。
func (a *App) ClearPassword(id string) error {
	if err := a.store.SetPassword(id, ""); err != nil {
		return err
	}
	conn, _ := a.store.Get(id)
	conn.HasPassword = false
	return a.store.Put(conn)
}

// DeleteConnection 删除一个连接，连同它保存的密码和发送历史；连接是打开着的就先断开。
func (a *App) DeleteConnection(id string) error {
	a.mu.Lock()
	s := a.sessions[id]
	delete(a.sessions, id)
	a.mu.Unlock()
	if s != nil {
		s.close()
	}
	a.dropRecord(id)
	a.removeHistoryFile(id)
	_ = os.RemoveAll(a.connLogDir(id))
	// 翻译规范是全局的，不跟着连接走，删连接不动规范库
	if err := a.store.Remove(id); err != nil {
		return err
	}
	a.history.Clear(id)
	// 内容字段的过滤规则是全局的，不跟着连接走，删连接不动它们
	go trimMemory()
	return nil
}

// DuplicateConnection 复制一个连接，返回带着新编号的副本。保存过的密码也会被复制。
func (a *App) DuplicateConnection(id string) (Connection, error) {
	src, ok := a.store.Get(id)
	if !ok {
		return Connection{}, fmt.Errorf("连接不存在")
	}
	src.ID = newID(6)
	src.Name += " 副本"
	src.LastTest = nil
	if pw := a.store.Password(id); pw != "" {
		if err := a.store.SetPassword(src.ID, pw); err != nil {
			return Connection{}, err
		}
	}
	// 管理接口的密码也在钥匙串里，跟着一起复制
	if secret := a.store.APISecret(id); secret != "" {
		if err := a.store.SetAPISecret(src.ID, secret); err != nil {
			return Connection{}, err
		}
	}
	err := a.store.Put(src)
	return src, err
}

// ---------- 连接测试 ----------

// KafkaTopics 取 Broker 上全部的主题，给界面挑选要消费的主题用。conn 里只要 Kafka 那部分的参数填好，密码是这次要用的。
// 只读：不加入任何消费组。
func (a *App) KafkaTopics(conn Connection, password string) ([]KafkaTopic, error) {
	got, err := kafka.Metadata(context.Background(), kafkaConfig(conn, password))
	if err != nil {
		return nil, err
	}
	out := make([]KafkaTopic, len(got))
	for i, t := range got {
		out[i] = KafkaTopic{Name: t.Name, Partitions: t.Partitions}
	}
	return out, nil
}

// TestConnection 用界面上还没保存的参数做一次只读的连接测试，返回每一步的结果。
// conn 是连接参数，password 是这次测试要用的密码。
func (a *App) TestConnection(conn Connection, password string) adapter.ProbeReport {
	return probeConnection(context.Background(), conn, password)
}

// ToggleTestConnection 在连接列表上测试一个已保存的连接。同一条连接正在测试时再调用一次是取消。
// 开始和结束分别通过 connection:teststart 和 connection:test 事件告诉界面。
func (a *App) ToggleTestConnection(id string) error {
	a.mu.Lock()
	if cancel, running := a.testing[id]; running {
		delete(a.testing, id)
		a.mu.Unlock()
		cancel()
		return nil
	}
	ctx, cancel, begun := a.beginTestLocked(id)
	a.mu.Unlock()
	if !begun {
		return nil
	}
	a.emit("connection:teststart", id)
	conn, found := a.store.Get(id)
	if !found {
		a.dropTest(id)
		cancel()
		return errNoConnection
	}
	go a.runTest(id, ctx, conn, a.store.Password(id))
	return nil
}

// beginTestLocked 为一条连接登记一次进行中的测试，返回它的上下文和取消函数。这条连接已经在测试时返回 false。
// 调用方要已经加锁，并且在解锁之后发出 connection:teststart 事件。
func (a *App) beginTestLocked(id string) (context.Context, context.CancelFunc, bool) {
	if _, running := a.testing[id]; running {
		return nil, nil, false
	}
	ctx, cancel := context.WithCancel(context.Background())
	a.testing[id] = cancel
	return ctx, cancel, true
}

// dropTest 撤掉一次测试的登记。
func (a *App) dropTest(id string) {
	a.mu.Lock()
	delete(a.testing, id)
	a.mu.Unlock()
}

// runTest 在后台测完一条连接：登记结果并发出 connection:test 事件。
func (a *App) runTest(id string, ctx context.Context, conn Connection, password string) {
	ctx, done := context.WithTimeout(ctx, testTotalWait)
	defer done()
	rep := probeConnection(ctx, conn, password)
	// 到了总时限不算取消：那种情况沿用探测自己给出的超时原因
	cancelled := ctx.Err() != nil && !errors.Is(context.Cause(ctx), context.DeadlineExceeded)
	a.dropTest(id)
	if cancelled {
		rep.OK = false
		rep.Message = "测试已取消"
	} else if fresh, ok := a.store.Get(id); ok {
		// 写结果前重新取一遍：测试期间用户可能改过这个连接，不能用测试前的旧参数把它覆盖回去
		fresh.LastTest = &TestRecord{OK: rep.OK, Message: rep.Message, At: time.Now().UnixMilli(), Millis: rep.Millis}
		_ = a.store.Put(fresh)
	}
	a.emit("connection:test", TestEvent{ConnID: id, Report: rep})
}

// probeConnection 按协议做一次连接测试。
func probeConnection(ctx context.Context, c Connection, password string) adapter.ProbeReport {
	switch c.Protocol {
	case ProtocolWS:
		wsHeaders, wsSubs := splitWSExtraHeaders(c.WS.Headers, c.WS.Subprotocols)
		return ws.Probe(ctx, ws.Config{URL: c.WS.URL, Headers: wsHeaders, Subprotocols: wsSubs, TLS: c.WS.TLS})
	case ProtocolKafka:
		return kafka.Probe(ctx, kafkaConfig(c, password))
	case ProtocolRedis:
		cfg, err := redisConfig(c, password)
		if err != nil {
			return adapter.ProbeReport{OK: false, Message: err.Error()}
		}
		return redis.Probe(ctx, cfg)
	case ProtocolRabbitMQ:
		cfg, err := rabbitConfig(c, password)
		if err != nil {
			return adapter.ProbeReport{OK: false, Message: err.Error()}
		}
		return rabbitmq.Probe(ctx, cfg)
	case ProtocolRocketMQ:
		return rocketmq.Probe(ctx, rocketConfig(c, password))
	case ProtocolSerial:
		return serial.Probe(ctx, serialConfig(c))
	case ProtocolModbus:
		// 界面上还没保存的参数也要先核对数值的范围，超了会在换算时被悄悄截掉，测的就是另一个从站了
		if err := checkModbusValues(c); err != nil {
			return adapter.ProbeReport{OK: false, Message: err.Error()}
		}
		return modbus.Probe(ctx, modbusConfig(c))
	}
	cfg, err := mqttConfig(c, password)
	if err != nil {
		return adapter.ProbeReport{OK: false, Message: err.Error()}
	}
	// 连接里填了订阅就顺手确认一遍：握手成功不代表订得上，权限不够的过滤器要在这里才暴露
	for _, sub := range c.Subscriptions {
		if f := strings.TrimSpace(sub.Filter); f != "" {
			cfg.Subs = append(cfg.Subs, mqtt.SubProbe{Filter: f, QoS: sub.QoS})
		}
	}
	rep := mqtt.Probe(ctx, cfg)
	// 阿里云连不上时分两种情况把该查的项写出来（2026-12-16 用户：阿里云连不上）。
	// 握手就被拒：“未授权连接”“用户名或密码错误”通常不是密码抄错了，而是 Group ID 没在实例下建、实例 ID 和接入点
	// 不是同一个实例、或者这组 AccessKey 没有实例的权限。握手通过、订阅被拒：签名和连接都没问题，是服务器没给这个
	// 主题的订阅权限（实测原因码 135）
	if c.Protocol == ProtocolAliyun && !rep.OK {
		msg := rep.Message
		switch {
		case strings.Contains(msg, "握手失败") && (strings.Contains(msg, "未授权") || strings.Contains(msg, "用户名或密码")):
			rep.Message += "。请依次检查：① Group ID 已在阿里云控制台这个实例下创建；② 实例 ID 和接入点属于同一个实例；③ 这组 AccessKey 有这个实例的权限（RAM 子账号要先授权）"
		case strings.Contains(msg, "订阅") && strings.Contains(msg, "未授权"):
			rep.Message += "。连接和签名已经通过，是服务器没有给这个主题的订阅权限：请确认这组 AccessKey 对这个 Group ID 有订阅权限（RAM 子账号要先授权）；实例如果用的是「一机一密」或「自定义鉴权」，要换成对应的设备密钥"
		}
	}
	return rep
}

// ---------- 设置 ----------

// GetSettings 返回全局设置。
func (a *App) GetSettings() Settings {
	return a.store.Settings()
}

// SaveSettings 保存全局设置。
func (a *App) SaveSettings(st Settings) error {
	if err := a.store.SaveSettings(st); err != nil {
		return err
	}
	// “实时动态展示”的开关可能变了：打开着的连接里，各主题的频率统计跟着开或者关
	a.applyLive()
	// 日志保留天数可能改小了：把超期的旧日志文件清掉
	a.cleanOldLogs()
	return nil
}

// applyLive 让各主题的频率统计跟着“频率”那项自己的设置走：关着时后台不再每秒算。
// 频率默认关，要看再打开（2026-12-13 用户：原来的“实时动态展示”总开关作用不大，去掉了，频率独立控制）。
func (a *App) applyLive() {
	want := a.store.Settings().TreeRates
	a.mu.Lock()
	all := make([]*session, 0, len(a.sessions))
	for _, s := range a.sessions {
		all = append(all, s)
	}
	a.mu.Unlock()
	for _, s := range all {
		if s.pipe.RatesOn() != want {
			s.pipe.SetRates(want)
			s.unvalidate()
		}
	}
}

// ClipboardSetText 把文字放进剪贴板。
func (a *App) ClipboardSetText(text string) {
	if a.host != nil {
		a.host.ClipboardSetText(text)
	}
}

// ---------- 会话 ----------

// Connect 打开一个连接。连接已经打开时只返回它的当前状态；被用户断开过时就地重新连接，主题树和历史消息都保留。
func (a *App) Connect(id string) (SessionInfo, error) {
	a.mu.Lock()
	if s := a.sessions[id]; s != nil {
		a.mu.Unlock()
		if !s.closed() {
			return s.info(), nil
		}
		if err := a.redial(id, s); err != nil {
			return SessionInfo{}, err
		}
		return s.info(), nil
	}
	if a.opening[id] {
		a.mu.Unlock()
		return SessionInfo{ConnID: id, State: StateConnecting}, nil
	}
	a.opening[id] = true
	a.mu.Unlock()
	defer func() {
		a.mu.Lock()
		delete(a.opening, id)
		a.mu.Unlock()
	}()
	conn, ok := a.store.Get(id)
	if !ok {
		return SessionInfo{}, fmt.Errorf("连接不存在")
	}
	s, err := a.newSession(conn, a.store.Password(id))
	if err != nil {
		return SessionInfo{}, fmt.Errorf("连接失败: %w", err)
	}
	a.mu.Lock()
	a.sessions[id] = s
	a.mu.Unlock()
	return s.info(), nil
}

// Disconnect 断开一个连接。主题树和历史消息保留，关掉页签时才释放。
func (a *App) Disconnect(id string) error {
	a.mu.Lock()
	s := a.sessions[id]
	a.mu.Unlock()
	if s == nil {
		return fmt.Errorf("这个连接没有打开")
	}
	s.close()
	return nil
}

// ReleaseSession 断开连接并释放它的全部数据，对应界面上关掉页签。
func (a *App) ReleaseSession(id string) {
	a.mu.Lock()
	s := a.sessions[id]
	delete(a.sessions, id)
	a.mu.Unlock()
	if s != nil {
		s.close()
	}
	a.dropRecord(id)
	// 这条连接的主题树和历史都放掉了，之后往往就没有新的分配来触发回收，主动把内存还给系统
	go trimMemory()
}

// SessionState 返回一个会话的当前状态；没打开时返回已断开。
func (a *App) SessionState(id string) SessionInfo {
	a.mu.Lock()
	s := a.sessions[id]
	a.mu.Unlock()
	if s == nil {
		return SessionInfo{ConnID: id, State: StateDisconnected}
	}
	return s.info()
}

// Shutdown 关闭全部会话，程序退出前调用。
func (a *App) Shutdown() {
	a.mu.Lock()
	all := make([]*session, 0, len(a.sessions))
	for id, s := range a.sessions {
		all = append(all, s)
		delete(a.sessions, id)
	}
	for id, cancel := range a.testing {
		cancel()
		delete(a.testing, id)
	}
	a.mu.Unlock()
	for _, s := range all {
		s.close()
	}
	a.ai.shutdown()
	a.stopDownload()
	a.memOnce.Do(func() { close(a.memStop) })
}

// session 取一个打开着的会话。
func (a *App) session(id string) (*session, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	s := a.sessions[id]
	if s == nil {
		return nil, fmt.Errorf("这个连接没有打开")
	}
	return s, nil
}

// Subscribe 订阅一个过滤器，并把它记进这个连接的订阅列表，下次连接时自动恢复。
func (a *App) Subscribe(id, filter string, qos byte) error {
	filter = strings.TrimSpace(filter)
	if filter == "" {
		return fmt.Errorf("主题过滤器不能为空")
	}
	s, err := a.session(id)
	if err != nil {
		return err
	}
	conn, _ := a.store.Get(id)
	found := false
	for i := range conn.Subscriptions {
		if conn.Subscriptions[i].Filter == filter {
			conn.Subscriptions[i].QoS = qos
			found = true
		}
	}
	if !found {
		conn.Subscriptions = append(conn.Subscriptions, Subscription{Filter: filter, QoS: qos})
	}
	if err := a.store.Put(conn); err != nil {
		return err
	}
	sess, ok := s.get()
	if !ok {
		return fmt.Errorf("连接还没有建立")
	}
	if isMQTT(s.conn.Protocol) {
		// MQTT 只发真正需要的订阅：新加的这个要是已经被别的订阅覆盖，就不再重复发（见 subs.go）
		changes, failed, err := s.syncSubs(sess, conn.Subscriptions, s.listeningClientEvents())
		s.logSubChanges(changes)
		for _, f := range failed {
			s.logTopic(LogSub, LogFault, f.Filter, "订阅失败："+f.Err.Error())
		}
		// 服务器拒了刚加的这条订阅：把它从保存的列表里撤掉，免得留一条永远订不上的订阅，
		// 在列表里删不掉、每次重连还反复报错。失败的是别的订阅（例如以前存下来的）就不动列表
		removed := false
		for _, f := range failed {
			if f.Filter == filter && !found {
				kept := make([]Subscription, 0, len(conn.Subscriptions))
				for _, sub := range conn.Subscriptions {
					if sub.Filter != filter {
						kept = append(kept, sub)
					}
				}
				conn.Subscriptions = kept
				_ = a.store.Put(conn)
				removed = true
			}
		}
		if removed {
			// 撤掉之后再同步一次：状态说明按现在真正还剩的失败重写，刚被拒的那条不再留在报错里
			// （2026-12-11 用户：处理后希望报错信息能清空）
			_, failed2, _ := s.syncSubs(sess, conn.Subscriptions, s.listeningClientEvents())
			s.applySubFailures(failed2)
		} else {
			s.applySubFailures(failed)
		}
		return err
	}
	if err := sess.Subscribe(filter, qos); err != nil {
		s.logTopic(LogSub, LogFault, filter, "订阅失败："+err.Error())
		return err
	}
	s.logTopic(LogSub, LogOK, filter, fmt.Sprintf("订阅成功，服务质量 %d", qos))
	return nil
}

// Unsubscribe 取消一个过滤器，并从订阅列表里去掉。
func (a *App) Unsubscribe(id, filter string) error {
	s, err := a.session(id)
	if err != nil {
		return err
	}
	conn, _ := a.store.Get(id)
	// 另建一个切片，不要在取出来的副本上原地过滤，那会改到存储里切片的底层数组
	kept := make([]Subscription, 0, len(conn.Subscriptions))
	for _, sub := range conn.Subscriptions {
		if sub.Filter != filter {
			kept = append(kept, sub)
		}
	}
	conn.Subscriptions = kept
	if err := a.store.Put(conn); err != nil {
		return err
	}
	sess, ok := s.get()
	if !ok {
		// 没连着的时候也算退订成功：保存的列表已经去掉它了，下次连上自然不会再订。
		// 以前这里报错，界面上看着像“删不掉”。
		return nil
	}
	if isMQTT(s.conn.Protocol) {
		// MQTT 退掉一个订阅之后，原来被它覆盖着的订阅要补上（见 subs.go）
		wasSent := s.subWasSent(filter)
		changes, failed, _ := s.syncSubs(sess, conn.Subscriptions, s.listeningClientEvents())
		s.logSubChanges(changes)
		// 别的订阅订不上（例如以前存下来的一条被 Broker 拒了）不该让这次退订失败：
		// 保存的列表里这条已经去掉了，界面要能把它删掉（2026-12-11 用户：订阅报错后删除不掉）。
		// 状态说明按现在还剩哪些失败重写，删掉的那条不再留在上面
		s.applySubFailures(failed)
		for _, f := range failed {
			if f.Filter == filter {
				s.logTopic(LogSub, LogFault, filter, "取消订阅失败："+f.Err.Error())
				return f.Err
			}
			s.logTopic(LogSub, LogFault, f.Filter, "同步订阅失败："+f.Err.Error())
		}
		if !wasSent {
			s.logTopic(LogSub, LogInfo, filter, "已取消订阅（它原来被别的订阅覆盖着，没有单独订阅过）")
		}
		return nil
	}
	if err := sess.Unsubscribe(filter); err != nil {
		s.logTopic(LogSub, LogFault, filter, "取消订阅失败："+err.Error())
		return err
	}
	s.logTopic(LogSub, LogInfo, filter, "已取消订阅")
	return nil
}

// Publish 发出一条消息，并把这次发送记进历史。发送失败不返回错误，而是记在结果的 error 字段里。
// 通用 WebSocket 没有主题，req.Topic 可以是空的。
func (a *App) Publish(id string, req PublishRequest) (PublishRecord, error) {
	req.Topic = strings.TrimSpace(req.Topic)
	if req.Encoding == "" {
		req.Encoding = "utf8"
	}
	payload, err := decodePayload(req.Payload, req.Encoding)
	if err != nil {
		return PublishRecord{}, err
	}
	s, err := a.session(id)
	if err != nil {
		return PublishRecord{}, err
	}
	if req.Topic == "" && (s.conn.Protocol == ProtocolWS || s.conn.Protocol == ProtocolSerial) {
		// 只有通用 WebSocket 和串口没有主题：Kafka 发往一个主题，别的协议发往一个主题过滤器
	} else if req.Topic == "" {
		return PublishRecord{}, fmt.Errorf("主题不能为空")
	}
	sess, ok := s.get()
	if !ok {
		return PublishRecord{}, fmt.Errorf("连接还没有建立")
	}
	start := time.Now()
	pubErr := sess.Publish(adapter.Outgoing{
		Addr: req.Topic, Key: req.Key, Payload: payload, QoS: req.QoS, Retain: req.Retain, Binary: req.Binary,
	})
	rec := PublishRecord{
		ConnID: id, Time: start.UnixMilli(),
		Topic: req.Topic, Payload: req.Payload, Encoding: req.Encoding, Format: req.Format,
		QoS: req.QoS, Retain: req.Retain, Binary: req.Binary, Key: req.Key,
		Millis: time.Since(start).Milliseconds(),
	}
	if pubErr != nil {
		rec.Error = pubErr.Error()
	} else if s.conn.Protocol == ProtocolKafka {
		// Kafka 的适配器自己会把发出去的这条交上来：只有它知道这条消息落在了哪个分区
	} else {
		// 发出去的这条也放进主题树和历史，方向记成发出：发完马上能在主题下面看到它，消息列表里也能只看发出去的。
		// 订阅刚好覆盖了这个主题时，Broker 还会把这条消息送回来一次，那一次是收到的。
		// 录制开着的话，管道处理到它时会交给录制器，不用在这里另外交一次。
		out := &core.Envelope{Addr: req.Topic, Payload: payload, QoS: req.QoS, Binary: req.Binary, Out: true, RecvAt: start}
		if s.conn.Protocol == ProtocolWS {
			// 通用 WebSocket 没有主题，也收不到自己发出去的帧，发出去的内容统一记在 out 下面，方便对照
			out.Addr = ws.Outbound
		} else if s.conn.Protocol == ProtocolSerial {
			// 串口收到什么由对端决定，主题栏里写了什么都照样原样写出去；发出去的内容统一记在 tx 下面，和收到的 rx 对照
			out.Addr = serial.Outbound
		}
		// 保留标志不带上去：往一个主题发空的保留消息是为了清除保留，树上不该因此把它标成保留消息
		s.pipe.Push(out)
	}
	rec = a.history.Add(rec)
	if rec.Error != "" {
		s.logTopic(LogPub, LogFault, rec.Topic, "发布失败："+rec.Error)
	} else {
		s.logTopic(LogPub, LogOK, rec.Topic, fmt.Sprintf("发布成功，%d 字节，用时 %d 毫秒", len(payload), rec.Millis))
	}
	return rec, nil
}

// decodePayload 按界面指定的编码把文本还原成字节。
func decodePayload(text, encoding string) ([]byte, error) {
	switch encoding {
	case "", "utf8":
		return []byte(text), nil
	case "base64":
		b, err := base64.StdEncoding.DecodeString(strings.TrimSpace(text))
		if err != nil {
			return nil, fmt.Errorf("内容不是合法的 Base64: %v", err)
		}
		return b, nil
	case "hex":
		b, err := hex.DecodeString(strings.TrimSpace(text))
		if err != nil {
			return nil, fmt.Errorf("内容不是合法的十六进制: %v", err)
		}
		return b, nil
	}
	return nil, fmt.Errorf("未知的编码 %q", encoding)
}

// SetFilter 更新一个连接的采集过滤条件，立即生效。
func (a *App) SetFilter(id string, f core.CaptureFilter) error {
	s, err := a.session(id)
	if err != nil {
		return err
	}
	conn, _ := a.store.Get(id)
	conn.Filter = f
	if err := a.store.Put(conn); err != nil {
		return err
	}
	s.pipe.SetFilter(&f)
	if problem := s.pipe.FilterProblem(); problem != "" {
		return fmt.Errorf("%s，这一项没有生效，其余条件已经生效", problem)
	}
	return nil
}

// ClearEvent 是“这个连接的消息被清空了”的事件：界面上的消息列表、详情都跟着重来一遍，
// 不然它们手里还留着已经被清掉的消息。
type ClearEvent struct {
	ConnID string `json:"connId"` // 连接编号
	Node   uint64 `json:"node"`   // 被清空的节点，0 表示整条连接
}

// ClearMessages 清空一个连接的主题树和收到的历史消息，发送历史不受影响。
// 旧版本留下的本地历史文件也一起清掉（现在持久化只走按天日志，和日志一样由清理弹框里的“这条连接的日志”清）。
func (a *App) ClearMessages(id string) error {
	s, err := a.session(id)
	if err != nil {
		return err
	}
	s.pipe.Write(func(t *core.Tree, st *core.Store) {
		st.Clear()
		t.Reset()
	})
	// 旧版本残留的本地历史文件顺手清掉
	a.detachHistory(s)
	if err := core.ClearFile(a.historyPath(id)); err != nil {
		s.log(LogConnect, LogWarn, "清空旧版本本地历史文件失败："+err.Error())
	}
	a.emit("session:clear", ClearEvent{ConnID: id, Node: 0})
	// 树整个换掉了，原来盯着的那批节点编号都不作数了；关闭前的日志还可以再装一次
	s.mu.Lock()
	s.watched = make(map[uint64]watchInfo)
	s.closedLoaded = false
	s.mu.Unlock()
	// 清空是排队执行的，等那一步做完再把腾出来的内存还给系统
	trimAfter(600 * time.Millisecond)
	return nil
}

// ---------- 主题树 ----------

// TreeSummary 返回主题树的规模。
func (a *App) TreeSummary(id string) (TreeSummary, error) {
	s, err := a.session(id)
	if err != nil {
		return TreeSummary{}, err
	}
	var out TreeSummary
	s.pipe.Read(func(t *core.Tree, _ *core.Store) {
		out.Leaves, out.Total = t.Leaves(), t.Root().Total
	})
	return out, nil
}

// TreeChildren 返回一个节点的直接子节点，并把它们登记为“正在显示”，之后由 TreeUpdates 提供刷新。
// parent 是节点编号，根节点是 0。
func (a *App) TreeChildren(id string, parent uint64) ([]core.NodeInfo, error) {
	s, err := a.session(id)
	if err != nil {
		return nil, err
	}
	hideSys := a.store.Settings().HideSysTopics && parent == 0
	var out, watched []core.NodeInfo
	s.pipe.Read(func(t *core.Tree, _ *core.Store) {
		for _, n := range t.Children(parent) {
			if hideSys && strings.HasPrefix(n.Name, "$") {
				continue
			}
			out = append(out, n)
		}
		// 父节点自己也要盯着：之后它下面新冒出子节点，是靠它摘要里的子节点数变化来发现的
		if n := t.Node(parent); n != nil {
			watched = append(watched, t.Info(n))
		}
	})
	s.watch(append(watched, out...))
	return out, nil
}

// TreeUpdates 返回正在显示的节点里自上次以来有变化的那些。
func (a *App) TreeUpdates(id string) ([]core.NodeInfo, error) {
	s, err := a.session(id)
	if err != nil {
		return nil, err
	}
	return s.updated(), nil
}

// TreeUnwatch 告诉服务端一批节点不再显示，之后不为它们准备刷新数据。
func (a *App) TreeUnwatch(id string, ids []uint64) {
	if s, err := a.session(id); err == nil {
		s.unwatch(ids)
	}
}

// TreeUnwatchAll 告诉服务端界面上不再显示任何节点（主题抽屉关掉了），不用再记着它们等刷新。
func (a *App) TreeUnwatchAll(id string) {
	if s, err := a.session(id); err == nil {
		s.unwatchAll()
	}
}

// TreeSearch 在整棵树里按关键字查找主题，不区分英文字母大小写。limit 是返回上限。
func (a *App) TreeSearch(id string, query string, limit int) ([]core.NodeInfo, error) {
	s, err := a.session(id)
	if err != nil {
		return nil, err
	}
	if limit <= 0 {
		limit = 500
	}
	hideSys := a.store.Settings().HideSysTopics
	var out []core.NodeInfo
	s.pipe.Read(func(t *core.Tree, _ *core.Store) {
		for _, n := range t.Search(query, limit*2) {
			if hideSys && strings.HasPrefix(n.Full, "$") {
				continue
			}
			out = append(out, n)
			if len(out) >= limit {
				break
			}
		}
	})
	return out, nil
}

// TreeFlat 返回整棵树里收到过消息的主题，按完整地址排序，最多 limit 个。界面上平铺列表视图用。
func (a *App) TreeFlat(id string, limit int) ([]core.NodeInfo, error) {
	s, err := a.session(id)
	if err != nil {
		return nil, err
	}
	if limit <= 0 {
		limit = 3000
	}
	hideSys := a.store.Settings().HideSysTopics
	// 界面在平铺视图下定时来取，取一次要把整棵树走一遍再排序。树从上次取过之后没有变（这期间没收到消息）
	// 就直接给上一次的结果：闲着的时候不白算
	rev := uint64(0)
	s.pipe.Read(func(t *core.Tree, _ *core.Store) { rev = t.Rev() })
	s.mu.Lock()
	cached, hit := s.flatList, s.flatOK && s.flatLimit == limit && s.flatHide == hideSys && s.flatRev == rev
	s.mu.Unlock()
	if hit {
		return cached, nil
	}
	var out []core.NodeInfo
	s.pipe.Read(func(t *core.Tree, _ *core.Store) {
		rev = t.Rev()
		for _, n := range t.Flat(limit * 2) {
			if hideSys && strings.HasPrefix(n.Full, "$") {
				continue
			}
			out = append(out, n)
			if len(out) >= limit {
				break
			}
		}
	})
	s.mu.Lock()
	if rev >= s.flatRev {
		s.flatOK, s.flatRev, s.flatLimit, s.flatHide, s.flatList = true, rev, limit, hideSys, out
	}
	s.mu.Unlock()
	return out, nil
}

// ---------- 消息 ----------

// toInfo 把存储里的一条消息整理成发给界面的摘要。
func toInfo(m *core.Stored) MessageInfo {
	return MessageInfo{
		Seq: m.Seq, Topic: m.Topic, RecvAt: m.RecvAt.UnixMilli(), QoS: m.QoS, Retain: m.Retain,
		Binary: m.Binary, Size: m.Size, Truncated: m.Truncated, Out: m.Out, Key: m.Key, Format: m.Format,
		// 缩略内容不再每条存一份（和载荷重复、是占堆的大头），取列表时按页现算
		Preview: core.Preview(m.Payload), Trans: m.Trans,
	}
}

func toInfos(list []*core.Stored) []MessageInfo {
	out := make([]MessageInfo, len(list))
	for i, m := range list {
		out[i] = toInfo(m)
	}
	return out
}

// ListMessages 返回一个节点名下（含它所有下级）最近的最多 limit 条历史，按时间从旧到新。node 是节点编号。
// 选中的是父主题时，它下面各个子主题的消息会合在一起。
func (a *App) ListMessages(id string, node uint64, limit int) ([]MessageInfo, error) {
	s, err := a.session(id)
	if err != nil {
		return nil, err
	}
	if limit <= 0 || limit > defaultPage {
		limit = defaultPage
	}
	var full string
	var list []*core.Stored
	s.pipe.Read(func(t *core.Tree, st *core.Store) {
		if n := t.Node(node); n != nil {
			full = n.Full
		}
		list = st.Newest(t.LeafIDs(node), limit)
	})
	out := toInfos(list)
	// 内存里的历史不够一页时，再往更早的方向从日志文件里接着读（2026-12-28 用户：历史消息可以从日志里拿）
	if len(out) < limit {
		cutoff := int64(math.MaxInt64)
		if len(list) > 0 {
			cutoff = list[0].RecvAt.UnixNano()
		}
		hits := s.readLogHitsOlder(full, cutoff, limit-len(out))
		if len(hits) > 0 {
			out = append(s.logHitsInfos(hits), out...)
		}
	}
	return out, nil
}

// MessageMatch 是一条消息在内容里命中过滤关键字的结果。Snippet 是命中处附近的一段文字，界面上直接显示它。
type MessageMatch struct {
	Seq     uint64 `json:"seq"`
	Snippet string `json:"snippet"`
}

// MatchMessages 在指定的消息里按内容查找关键字，返回命中的消息和命中处附近的一段内容。
// 消息列表的过滤只看缩略内容（最多 240 个字符），后面的字段会漏掉；这里按完整载荷找。
// seqs 是界面上正在显示的消息；query 不区分英文字母大小写。二进制消息不参与。
func (a *App) MatchMessages(id string, seqs []uint64, query string) ([]MessageMatch, error) {
	s, err := a.session(id)
	if err != nil {
		return nil, err
	}
	query = strings.TrimSpace(query)
	if query == "" || len(seqs) == 0 {
		return []MessageMatch{}, nil
	}
	// 最多找两千条：界面传的是从新到旧，截也要截旧的那头，不能把最新的丢掉
	if len(seqs) > 2000 {
		seqs = seqs[:2000]
	}
	lower := strings.ToLower(query)
	ascii := isASCII(query)
	// 锁里只取引用，转字符串和匹配在锁外做：几千条大载荷拿着读锁转字符串会挡住接收
	refs := make(map[uint64]*core.Stored, len(seqs))
	s.pipe.Read(func(_ *core.Tree, st *core.Store) {
		for _, seq := range seqs {
			if m := st.Get(seq); m != nil {
				refs[seq] = m
			}
		}
	})
	var missing []uint64
	for _, seq := range seqs {
		if refs[seq] == nil {
			missing = append(missing, seq)
		}
	}
	logs := s.loadLogPayloads(missing)
	out := make([]MessageMatch, 0)
	for _, seq := range seqs {
		var payload []byte
		var binary bool
		if m := refs[seq]; m != nil {
			payload, binary = m.Payload, core.IsBinary(m.Payload)
		} else if d, ok := logs[seq]; ok {
			payload, binary = d.payload, d.binary || core.IsBinary(d.payload)
		} else {
			continue
		}
		if binary {
			continue
		}
		snippet, ok := matchSnippet(string(payload), query, lower, ascii)
		if ok {
			out = append(out, MessageMatch{Seq: seq, Snippet: snippet})
		}
	}
	return out, nil
}

// isASCII 判断字符串是不是全由 ASCII 字符组成。全是 ASCII 时可以做不区分大小写的匹配，别的文字按原样匹配。
func isASCII(s string) bool {
	for i := 0; i < len(s); i++ {
		if s[i] >= utf8.RuneSelf {
			return false
		}
	}
	return true
}

// matchSnippet 在一段文字里找关键字，返回命中处前后的一小段。lower 是 query 的小写，ascii 表示 query 是否全 ASCII。
func matchSnippet(text, query, lower string, ascii bool) (string, bool) {
	at := -1
	if ascii {
		at = strings.Index(strings.ToLower(text), lower)
	} else {
		at = strings.Index(text, query)
	}
	if at < 0 {
		return "", false
	}
	// 命中处前面只留一小段：消息列表一行能显示的字符不多（尤其行数设成 1 时），留 80 个字符会把命中的词挤出第一行，
	// 看着像没命中一样（2026-12-30 用户：搜索结果展示的不对）。
	const before, after = 16, 160
	start, end := at-before, at+len(query)+after
	if start < 0 {
		start = 0
	}
	if end > len(text) {
		end = len(text)
	}
	// 按字节切可能会切在汉字中间，往前、往后挪到完整的字符边界
	for start > 0 && !utf8.RuneStart(text[start]) {
		start--
	}
	for end < len(text) && !utf8.RuneStart(text[end]) {
		end++
	}
	snippet := strings.NewReplacer("\n", " ", "\r", " ", "\t", " ").Replace(text[start:end])
	if start > 0 {
		snippet = "…" + snippet
	}
	if end < len(text) {
		snippet += "…"
	}
	return snippet, true
}

// MessageTexts 一次取回一批消息的内容文字（载荷按原样转成字符串），用来在界面上按字段筛内容：
// 消息列表里带的缩略内容只有前 240 个字符，长一点的内容就解析不出字段。一批一次取，比一条一条取省事。
// max 是每条最多取多少字节，不填按 256KB；超过的消息这一项给空串。
func (a *App) MessageTexts(id string, seqs []uint64, max int) ([]string, error) {
	s, err := a.session(id)
	if err != nil {
		return nil, err
	}
	if max <= 0 {
		max = 256 << 10
	}
	if max > 4<<20 {
		max = 4 << 20
	}
	// 锁里只取引用，拷贝到锁外面做：一批几十条、每条可能几百 KB，拿着读锁拷贝会挡住接收
	refs := make([]*core.Stored, len(seqs))
	s.pipe.Read(func(_ *core.Tree, st *core.Store) {
		for i, seq := range seqs {
			refs[i] = st.Get(seq)
		}
	})
	out := make([]string, len(seqs))
	var missing []uint64
	for i, st := range refs {
		if st != nil {
			if len(st.Payload) <= max {
				out[i] = string(st.Payload)
			}
		} else if seqs[i] != 0 {
			missing = append(missing, seqs[i])
		}
	}
	if len(missing) > 0 {
		logs := s.loadLogPayloads(missing)
		for i, seq := range seqs {
			if refs[i] != nil {
				continue
			}
			if d, ok := logs[seq]; ok && len(d.payload) <= max {
				out[i] = string(d.payload)
			}
		}
	}
	return out, nil
}

// MessagesAfter 返回一个主题里流水号大于 afterSeq 的消息，按时间从旧到新，最多一批。
// 返回值里的 lastSeq 供下次接着拉取。node 是末级节点的编号。
func (a *App) MessagesAfter(id string, node uint64, afterSeq uint64, limit int) (MessagePage, error) {
	s, err := a.session(id)
	if err != nil {
		return MessagePage{}, err
	}
	if limit <= 0 || limit > defaultPage {
		limit = defaultPage
	}
	page := MessagePage{LastSeq: afterSeq, Items: []MessageInfo{}}
	s.pipe.Read(func(t *core.Tree, st *core.Store) {
		// 界面每隔刷新间隔就来问一次“有没有新消息”，绝大多数时候没有。先看这个主题名下最新一条的流水号，
		// 没有超过上次拉到的就到此为止：不用把下级的主题都走一遍、再到每个主题的历史里去找
		if t.LastSeqUnder(node) <= afterSeq {
			return
		}
		list := st.AfterMany(t.LeafIDs(node), afterSeq, limit)
		page.Items = toInfos(list)
		if len(list) > 0 {
			page.LastSeq = list[len(list)-1].Seq
		}
	})
	return page, nil
}

// MessagesBefore 返回一个主题里流水号小于 beforeSeq 的消息（往更早的方向翻页），按时间从旧到新，最多一批。
// 返回值里的 lastSeq 是本批最早一条的流水号，供下次接着往前翻；没有更早的消息时等于请求时的 beforeSeq。
// node 是节点编号，选中的是父主题时它下面各个子主题的消息合在一起。
func (a *App) MessagesBefore(id string, node uint64, beforeSeq uint64, limit int) (MessagePage, error) {
	s, err := a.session(id)
	if err != nil {
		return MessagePage{}, err
	}
	if limit <= 0 || limit > defaultPage {
		limit = defaultPage
	}
	page := MessagePage{LastSeq: beforeSeq, Items: []MessageInfo{}}
	var full string
	var list []*core.Stored
	var cutoffNano int64
	var cutoffKnown bool
	var beforeTimeNano int64
	s.pipe.Read(func(t *core.Tree, st *core.Store) {
		if n := t.Node(node); n != nil {
			full = n.Full
		}
		list = st.BeforeMany(t.LeafIDs(node), beforeSeq, limit)
		if len(list) > 0 {
			cutoffNano = list[0].RecvAt.UnixNano()
			cutoffKnown = true
		}
		if m := st.Get(beforeSeq); m != nil {
			beforeTimeNano = m.RecvAt.UnixNano()
		}
	})
	out := toInfos(list)
	if len(out) < limit {
		if !cutoffKnown {
			if beforeSeq > 0 && s.seqBase > 0 && beforeSeq < s.seqBase {
				// 按时间合成的流水号：毫秒 ×1000 + 微秒，还原出它对应的时刻
				cutoffNano = int64(beforeSeq/1000)*int64(time.Millisecond) + int64(beforeSeq%1000)*int64(time.Microsecond)
				cutoffKnown = true
			} else if beforeTimeNano > 0 {
				cutoffNano, cutoffKnown = beforeTimeNano, true
			} else if beforeSeq > 0 {
				if h, _, ok := s.findLogHeadBySeq(beforeSeq, false); ok {
					cutoffNano, cutoffKnown = h.recvNano(), true
				}
			}
		}
		if cutoffKnown {
			hits := s.readLogHitsOlder(full, cutoffNano, limit-len(out))
			if len(hits) > 0 {
				out = append(s.logHitsInfos(hits), out...)
			}
		}
	}
	page.Items = out
	if len(out) > 0 {
		page.LastSeq = out[0].Seq
	}
	return page, nil
}

// MessagePayload 取一条消息的完整载荷。消息已经被淘汰时返回错误。
func (a *App) MessagePayload(id string, seq uint64) (MessageDetail, error) {
	s, err := a.session(id)
	if err != nil {
		return MessageDetail{}, err
	}
	var out MessageDetail
	found := false
	s.pipe.Read(func(_ *core.Tree, st *core.Store) {
		if m := st.Get(seq); m != nil {
			out, found = MessageDetail{Info: toInfo(m), Payload: m.Payload}, true
		}
	})
	if !found {
		// 内存里没有了就翻日志文件（2026-12-28 用户：历史消息可以从日志里拿）
		if h, payload, ok := s.findLogHeadBySeq(seq, true); ok {
			hit := logMsgHit{head: h, seq: seq}
			info := s.logHitInfo(hit)
			if info.Size == 0 && len(payload) > 0 {
				info.Size = len(payload)
			}
			out, found = MessageDetail{Info: info, Payload: payload}, true
		}
	}
	if !found {
		return MessageDetail{}, fmt.Errorf("这条消息已经被淘汰出历史")
	}
	return out, nil
}

// RecentMessages 返回“最近消息”列表里最新的最多 limit 条，按时间从旧到新。
func (a *App) RecentMessages(id string, limit int) ([]MessageInfo, error) {
	s, err := a.session(id)
	if err != nil {
		return nil, err
	}
	if limit <= 0 || limit > defaultPage {
		limit = defaultPage
	}
	var out []MessageInfo
	s.pipe.Read(func(_ *core.Tree, st *core.Store) { out = toInfos(st.Recent(limit)) })
	return out, nil
}

// SessionStats 返回一个会话的运行数据。
func (a *App) SessionStats(id string) (SessionStats, error) {
	s, err := a.session(id)
	if err != nil {
		return SessionStats{}, err
	}
	out := SessionStats{Info: s.info(), Pipe: s.pipe.Stats(), FilterProblem: s.pipe.FilterProblem(), TreeRates: s.pipe.RatesOn()}
	s.pipe.Read(func(t *core.Tree, st *core.Store) {
		out.Store = st.Stats()
		out.Leaves, out.Total = t.Leaves(), t.Root().Total
	})
	out.ClosedPending = s.closedPending()
	return out, nil
}

// ---------- 发送历史 ----------

// ListHistory 返回一个连接最近的 limit 条发送记录，最新的在前。limit 不大于 0 表示全部。
func (a *App) ListHistory(id string, limit int) []PublishRecord {
	return a.history.List(id, limit)
}

// HistoryCount 返回一个连接存着多少条发送记录（清理弹框里显示数量用）。
func (a *App) HistoryCount(id string) int {
	return a.history.Count(id)
}

// ToggleHistoryStar 切换一条发送记录的收藏状态，收藏的记录不会被淘汰，可以当作模板反复使用。
func (a *App) ToggleHistoryStar(id string, seq int64) (PublishRecord, error) {
	rec, ok := a.history.ToggleStar(id, seq)
	if !ok {
		return PublishRecord{}, fmt.Errorf("这条记录不存在")
	}
	return rec, nil
}

// DeleteHistoryItem 删除一条发送记录。
func (a *App) DeleteHistoryItem(id string, seq int64) {
	a.history.Delete(id, seq)
}

// ClearHistoryItems 清空一个连接的发送历史。
func (a *App) ClearHistoryItems(id string) {
	a.history.Clear(id)
}
