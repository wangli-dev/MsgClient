// Package rabbitmq 用 amqp091-go 接入 RabbitMQ（AMQP 0-9-1）：订阅交换机上的路由键，或者直接消费一个已有的队列，也能往交换机发消息。
//
// 主题树里的地址用 / 分级，路由键里的层级分隔符（默认是 .）换成 /：amq.topic 交换机上路由键为 order.created 的消息
// 记在 amq/topic/order/created 下面，直接消费队列 orders 时记在 orders 下面。
//
// 订阅过滤器有两种写法，都会原样出现在订阅列表里：
//
//   - “交换机/路由键”，例如 amq.topic/order.#：建一条服务器随机起名的独占临时队列，绑定到这个交换机，路由键可以用
//     RabbitMQ 自己的通配符 * 和 #。交换机必须是服务器上已有的，本程序不会替用户创建。
//   - “@队列名”，例如 @orders：直接消费一个已有的队列，和线上的其他消费者分摊消息。
//
// 两种订阅都是自动确认的：消息一交给本程序就从队列里取走了，本程序处理不了或者断线，消息都不会再送回来。
//
// 发消息时地址写成“交换机/路由键”：第一个 / 前面是交换机，后面是路由键；交换机为空（写成 /队列名）走默认交换机，
// 直接投进同名队列。
package rabbitmq

import (
	"context"
	"crypto/rand"
	"crypto/tls"
	"encoding/hex"
	"errors"
	"fmt"
	"net"
	"net/url"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	amqp "github.com/rabbitmq/amqp091-go"

	"github.com/wangli-dev/MsgClient/internal/adapter"
	"github.com/wangli-dev/MsgClient/internal/core"
)

const (
	opTimeout = 10 * time.Second // 建连、订阅、发送这些操作的等待上限

	// 自动重连的退避：从 minBackoff 起，每失败一次翻一倍，到 maxBackoff 封顶；
	// 连接保持了 stableFor 以上再断才算新的故障，退避回到起点
	minBackoff = time.Second
	maxBackoff = 10 * time.Second
	stableFor  = 30 * time.Second

	heartbeat = 10 * time.Second // 和 RabbitMQ 协商的心跳间隔，服务器要求的更短就用服务器的
	frameSize = 128 * 1024       // 单个帧的上限，和库的默认值（也是 RabbitMQ 自己的默认值）一致
	locale    = "en_US"          // 握手时用的语言，库里只认这一个
	// 操作到了 opTimeout 以后，再给库这么长时间收拾残局（卡住的调用报错返回），到点就不等了
	cleanupWait = time.Second

	defaultVhost = "/"               // 没写虚拟主机时用 RabbitMQ 的默认虚拟主机
	defaultSep   = "."               // 路由键里默认的层级分隔符
	namePrefix   = "MsgClient-"      // 连接名的前缀，显示在服务器的连接列表里
	tagPrefix    = "ctag-msgclient-" // 消费者标签的前缀，显示在服务器的消费者列表里
)

// errClosed 表示会话已经关闭。
var errClosed = errors.New("连接已经关闭")

// errOpTimeout 表示一次操作等到了上限，连接已经被掐断、准备重连；调用方据此把它和服务器拒绝区分开。
var errOpTimeout = fmt.Errorf("等了 %d 秒服务器也没有应答", int(opTimeout/time.Second))

// opError 是带中文说明的操作错误，同时保留底层错误，调用方仍然可以用 errors.Is 判断原因。
type opError struct {
	msg string // 给用户看的中文说明
	err error  // 底层的错误
}

// Error 返回给用户看的中文说明。
func (e *opError) Error() string { return e.msg }

// Unwrap 交出底层的错误，errors.Is / errors.As 能一路查到原因。
func (e *opError) Unwrap() error { return e.err }

// Config 是一条 RabbitMQ 连接的参数。
type Config struct {
	URL       string             // 地址：amqp://host:5672、amqps://host:5671，也可以只写 host:5672（按 amqp 处理）。填用户输入或者 ParseURL 的结果都可以
	Vhost     string             // 虚拟主机；为空时用地址路径里的，路径也没有就是默认的 /
	Username  string             // 账号；为空时用地址里带的账号密码，地址里也没写就是 RabbitMQ 的默认账号 guest
	Password  []byte             // 密码
	TLS       *adapter.TLSConfig // TLS 设置，地址是 amqps:// 时生效
	ManageURL string             // 管理插件的地址，列队列和交换机时用；为空时按主机和 15672 端口推算（主连接加密时用 https）
	Sep       string             // 路由键里的层级分隔符，主题树里换成 /；为空时是 .
}

// ParseURL 检查并规范化 RabbitMQ 地址：补上协议头（没写按 amqp 处理）和端口（amqp 是 5672，amqps 是 5671），
// 把虚拟主机写进地址的路径。vhost 非空时就用它；为空时沿用地址路径里的虚拟主机，路径也没有就是默认的 /。
// 地址里带的账号密码原样保留，查询串和片段丢掉。返回规范化后的地址；写错了返回中文说明。
func ParseURL(raw, vhost string) (string, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return "", errors.New("地址不能为空")
	}
	if !strings.Contains(raw, "://") {
		raw = "amqp://" + raw
	}
	u, err := url.Parse(raw)
	if err != nil {
		return "", fmt.Errorf("地址格式不对: %v", err)
	}
	scheme := strings.ToLower(u.Scheme)
	var port string
	switch scheme {
	case "amqp":
		port = "5672"
	case "amqps":
		port = "5671"
	default:
		return "", fmt.Errorf("不支持的协议头 %q，RabbitMQ 地址要以 amqp://（明文）或者 amqps://（加密）开头，也可以只写 host:port", u.Scheme)
	}
	host := u.Hostname()
	if host == "" {
		return "", errors.New("地址里缺少主机名")
	}
	if p := u.Port(); p != "" {
		if n, err := strconv.Atoi(p); err != nil || n < 1 || n > 65535 {
			return "", fmt.Errorf("端口 %q 不是有效的端口号", p)
		}
		port = p
	}
	if vhost == "" {
		vhost = vhostOfPath(u.Path)
	}
	u.Scheme, u.Host = scheme, net.JoinHostPort(host, port)
	u.RawQuery, u.Fragment = "", ""
	// 默认虚拟主机不用写进路径；别的虚拟主机里的 / 要转义，不然会被当成路径的分隔符
	u.Path, u.RawPath = "", ""
	if vhost != defaultVhost {
		u.Path, u.RawPath = "/"+vhost, "/"+url.PathEscape(vhost)
	}
	return u.String(), nil
}

// vhostOfPath 从地址的路径里取虚拟主机：没有路径或者只有一个 / 就是默认的 /，否则是去掉开头的 / 之后的全部。
func vhostOfPath(path string) string {
	if path == "" || path == "/" {
		return defaultVhost
	}
	return strings.TrimPrefix(path, "/")
}

// target 是一条连接要连到哪里：从规范化后的地址里拆出来的各部分。
type target struct {
	url    string // 规范化后的地址
	secure bool   // 是不是加密连接（amqps）
	addr   string // host:port
	host   string // 主机名：校验证书、推算管理地址都用它
	vhost  string // 虚拟主机
	user   string // 地址里带的账号；地址里没写时是库的默认值 guest
	pass   string // 地址里带的密码
}

// auth 返回连接用的账号密码：配置里填了账号就以配置为准，没填用地址里的（地址里也没写就是 guest）。
func (t target) auth(cfg Config) (string, string) {
	if cfg.Username != "" {
		return cfg.Username, string(cfg.Password)
	}
	return t.user, t.pass
}

// parseTarget 解析配置里的地址和虚拟主机。让库自己再解析一遍规范化后的地址：实际建连用的就是它解析出来的结果。
func parseTarget(cfg Config) (target, error) {
	norm, err := ParseURL(cfg.URL, cfg.Vhost)
	if err != nil {
		return target{}, err
	}
	uri, err := amqp.ParseURI(norm)
	if err != nil {
		return target{}, fmt.Errorf("地址格式不对: %v", err)
	}
	return target{
		url: norm, secure: uri.Scheme == "amqps",
		addr:  net.JoinHostPort(uri.Host, strconv.Itoa(uri.Port)),
		host:  uri.Host,
		vhost: uri.Vhost,
		user:  uri.Username,
		pass:  uri.Password,
	}, nil
}

// sepOf 返回路由键的层级分隔符，没写时是 .。
func sepOf(sep string) string {
	if sep == "" {
		return defaultSep
	}
	return sep
}

// tlsConfig 生成加密连接用的设置，明文连接用不上，返回空。全部是默认值时也返回空，交给库用系统默认设置。
// host 是握手时校验证书用的主机名。
func tlsConfig(cfg Config, t target) (*tls.Config, error) {
	if !t.secure {
		return nil, nil
	}
	return cfg.TLS.Build(t.host)
}

// amqpConfig 生成握手时交给库的设置。cfg 是连接参数，t 是解析好的地址，name 是连接名（服务器的连接列表里显示），
// tlsCfg 是加密连接的设置（可以为空），dial 是库建 TCP 连接时用的函数（为空时用库自己的拨号器）。
func amqpConfig(cfg Config, t target, name string, tlsCfg *tls.Config, dial func(network, addr string) (net.Conn, error)) amqp.Config {
	user, pass := t.auth(cfg)
	props := amqp.NewConnectionProperties()
	props.SetClientConnectionName(name)
	return amqp.Config{
		Vhost:           t.vhost,
		Locale:          locale,
		Heartbeat:       heartbeat,
		FrameSize:       frameSize,
		Properties:      props,
		TLSClientConfig: tlsCfg,
		Dial:            dial,
		SASL:            []amqp.Authentication{&amqp.PlainAuth{Username: user, Password: pass}},
	}
}

// await 在后台执行库的一个同步调用，最多等到 ctx 结束。库的调用自己没有超时，卡住时是在等网络的读写，
// 所以 ctx 先结束就调用 abort（比如关掉连接）让它报错返回，再等它返回，不留协程。
// 返回的 error 是调用自己的错误；ctx 先结束时是 ctx 的错误。
func await(ctx context.Context, fn func() error, abort func()) error {
	done := make(chan error, 1)
	go func() { done <- fn() }()
	select {
	case err := <-done:
		return err
	case <-ctx.Done():
	}
	abort()
	select {
	case <-done:
	case <-time.After(opTimeout):
	}
	return ctx.Err()
}

// randHex 返回 n 个字节的随机数，写成十六进制串。
func randHex(n int) string {
	b := make([]byte, n)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

// ---------- 会话 ----------

// session 是一条打开着的 RabbitMQ 连接：断线后自己重连，订阅和发布都记在这里。
type session struct {
	cfg    Config
	target target
	sep    string // 路由键的层级分隔符
	name   string // 连接名，客户端信息里显示
	ev     adapter.Events

	ctx    context.Context // 取消它就是关闭这条连接
	cancel context.CancelFunc
	once   sync.Once      // 关闭只做一次
	wg     sync.WaitGroup // 后台协程：重连和各个订阅的投递
	opMu   sync.Mutex     // 订阅的新增、取消和重连后的重建串行执行

	mu     sync.Mutex          // 保护下面几项
	lk     *link               // 当前的连接；断线期间为空
	subs   map[string]*subSpec // 订阅，按过滤器
	status adapter.Status      // 建连时记下的两端地址
	closed bool
}

var (
	_ adapter.Session  = (*session)(nil)
	_ adapter.Reporter = (*session)(nil)
	_ adapter.Seeder   = (*session)(nil)
)

// Dial 建立连接并开始工作，成功后返回的会话同时能报告连接状态（adapter.Reporter）和初始地址（adapter.Seeder）。
// ctx 控制整条连接的寿命，取消它会关掉连接；ev 是事件回调。第一次连不上直接返回中文说明；
// 之后断线由会话自己退避重连，重连成功后回调 OnUp。
func Dial(ctx context.Context, cfg Config, ev adapter.Events) (adapter.Session, error) {
	t, err := parseTarget(cfg)
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithCancel(ctx)
	s := &session{
		cfg: cfg, target: t, sep: sepOf(cfg.Sep), ev: ev,
		ctx: ctx, cancel: cancel, name: namePrefix + randHex(3),
		subs: make(map[string]*subSpec),
	}
	lk, err := s.connect()
	if err != nil {
		cancel()
		return nil, fmt.Errorf("连接 %s 失败：%s", t.addr, handshakeReason(err, t.vhost))
	}
	// 先告诉上层连上了，再开始盯着断线：反过来的话，连接刚好断掉时 OnDown 会排在 OnUp 前面
	ev.OnUp()
	s.wg.Add(1)
	go s.run(lk)
	return s, nil
}

// run 在后台盯着这条连接：断了就退避重连，把订阅重建到新连接上，再通知上层。ctx 取消时退出；lk 是刚建好的那条连接。
func (s *session) run(lk *link) {
	defer s.wg.Done()
	defer s.stop()
	delay := minBackoff
	for {
		if lk == nil {
			// 每次重连前都先等一会儿：断了立刻重试的话，服务器反复掉线时会连得太密
			if !s.sleep(delay) {
				return
			}
			next, err := s.connect()
			if s.ctx.Err() != nil {
				if next != nil {
					next.close()
				}
				return
			}
			if err != nil {
				// 把最近一次重连失败的原因告诉上层，界面上显示的还是“正在重连”
				s.ev.OnDown(fmt.Errorf("自动重连失败：%s", handshakeReason(err, s.target.vhost)))
				delay = min(delay*2, maxBackoff)
				continue
			}
			s.ev.OnUp()
			lk = next
			continue
		}
		upAt := time.Now()
		why := lk.wait(s.ctx)
		if s.ctx.Err() != nil {
			// 这条连接还挂在会话上，由 defer 的 stop 负责关掉
			return
		}
		s.drop(lk)
		if time.Since(upAt) >= stableFor {
			delay = minBackoff
		}
		s.ev.OnDown(why)
		lk = nil
	}
}

// connect 连一次服务器：拨号、握手，再把现在的订阅全部重建到新连接上，成功后把它设为会话的当前连接。
// 失败时返回库或网络层的原始错误，由调用方翻译。
func (s *session) connect() (*link, error) {
	lk, err := s.dial()
	if err != nil {
		return nil, err
	}
	ok := false
	// 没能成为当前连接的，连同它上面的通道一起关掉，不在服务器上留东西
	defer func() {
		if !ok {
			lk.close()
		}
	}()
	// 订阅的新增、取消和这里的重建都在 opMu 里做，互不穿插：重建途中加的订阅等重建完再建，不会漏也不会多
	s.opMu.Lock()
	defer s.opMu.Unlock()
	s.mu.Lock()
	closed, subs := s.closed, s.snapshot()
	s.mu.Unlock()
	if closed {
		return nil, errClosed
	}
	for _, spec := range subs {
		if err := lk.subscribe(spec); err != nil {
			if lk.dead() || errors.Is(err, errOpTimeout) {
				// 连接在重建途中又断了（或者操作超时把它掐断了）：这次建连作废，关掉重来
				return nil, fmt.Errorf("重建订阅时连接又断了：%s", reason(err))
			}
			// 服务器拒绝了这个订阅（例如交换机被删了）：只影响它自己，告诉用户，下次重连再试
			s.reportError(err)
		}
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return nil, errClosed
	}
	s.lk = lk
	ok = true
	return lk, nil
}

// snapshot 返回当前全部订阅。调用方要已经持有 s.mu。
func (s *session) snapshot() []*subSpec {
	subs := make([]*subSpec, 0, len(s.subs))
	for _, spec := range s.subs {
		subs = append(subs, spec)
	}
	return subs
}

// dial 连一次服务器：TCP、TLS、AMQP 握手都由库完成，整次最多等 opTimeout；ctx 先结束或者超时就关掉套接字，让握手报错返回。
func (s *session) dial() (*link, error) {
	lk := &link{s: s, subs: make(map[string]*consumer)}
	// 套接字上的期限：TCP、TLS、AMQP 握手加起来 opTimeout。外层多等 cleanupWait，
	// 让库先报出“读超时”（带底层的读写错误），错误说明比外层的“等太久了”更准确
	deadline := time.Now().Add(opTimeout)
	ctx, cancel := context.WithTimeout(s.ctx, opTimeout+cleanupWait)
	defer cancel()
	// 建连函数自己写，为的是把两端的地址记下来（客户端信息里要显示）、给握手设一个期限、留下套接字好强制断开。
	// 库的默认拨号器会给握手设 30 秒的期限，换成自己的以后这一步要自己做；握手完成后库会把它清掉。
	dial := func(network, addr string) (net.Conn, error) {
		d := net.Dialer{Timeout: opTimeout}
		conn, err := d.DialContext(ctx, network, addr)
		if err != nil {
			return nil, err
		}
		if err := conn.SetDeadline(deadline); err != nil {
			conn.Close()
			return nil, err
		}
		lk.hold(conn)
		return conn, nil
	}
	tlsCfg, err := tlsConfig(s.cfg, s.target)
	if err != nil {
		// TLS 设置本身的问题（例如 CA 文件读不到），不是握手失败，原样带出去
		return nil, &opError{msg: "TLS 设置有误：" + err.Error(), err: err}
	}
	cfg := amqpConfig(s.cfg, s.target, s.name, tlsCfg, dial)
	err = await(ctx, func() error {
		conn, err := amqp.DialConfig(s.target.url, cfg)
		if err == nil {
			lk.attach(conn)
		}
		return err
	}, lk.teardown)
	if err != nil {
		lk.close()
		return nil, err
	}
	return lk, nil
}

// drop 把一条已经断掉的连接从会话里摘掉。
func (s *session) drop(lk *link) {
	s.mu.Lock()
	if s.lk == lk {
		s.lk = nil
	}
	s.mu.Unlock()
}

// sleep 等待退避的时间；ctx 先结束就提前返回 false。
func (s *session) sleep(d time.Duration) bool {
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-t.C:
		return true
	case <-s.ctx.Done():
		return false
	}
}

// reportError 把不影响连接状态的问题告诉上层；上层没有设这个回调就什么都不做。
func (s *session) reportError(err error) {
	if s.ev.OnError != nil {
		s.ev.OnError(err)
	}
}

// Subscribe 增加一个订阅，写法见包说明；已经订过的过滤器什么都不做。qos 用不上：订阅一律自动确认。
// 连着的时候马上建好；建不起来（例如交换机不存在）返回中文错误，这个订阅也不记下。
// 断线期间只记下，重连成功后自动建好，那时建不起来再通过 OnError 告诉上层。
// 建的过程中赶上连接断开，或者服务器 10 秒不应答（连接会被掐断重连），同样只记下、重连以后重建。filter 是订阅过滤器。
func (s *session) Subscribe(filter string, _ byte) error {
	spec, err := parseFilter(filter, s.sep)
	if err != nil {
		return err
	}
	s.opMu.Lock()
	defer s.opMu.Unlock()
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return errors.New("连接已经关闭，订阅请重新连接之后再添加")
	}
	if _, dup := s.subs[spec.filter]; dup {
		s.mu.Unlock()
		return nil
	}
	s.subs[spec.filter] = spec
	lk := s.lk
	s.mu.Unlock()
	if lk == nil {
		return nil
	}
	if err := lk.subscribe(spec); err != nil {
		if lk.dead() || errors.Is(err, errOpTimeout) {
			// 正好赶上连接断开，或者这一步等超时把连接掐断了：不是订阅本身的问题，
			// 订阅留着，重连以后重建；真有问题那时再通过 OnError 告诉上层
			return nil
		}
		s.mu.Lock()
		delete(s.subs, spec.filter)
		s.mu.Unlock()
		return err
	}
	return nil
}

// Unsubscribe 取消一个订阅并把它从订阅列表里去掉；没有这个订阅时什么都不做。
// 连着的时候先取消消费者再关掉通道，临时队列随之在服务器上删除。filter 是订阅过滤器。
func (s *session) Unsubscribe(filter string) error {
	filter = strings.TrimSpace(filter)
	s.opMu.Lock()
	defer s.opMu.Unlock()
	s.mu.Lock()
	delete(s.subs, filter)
	lk := s.lk
	s.mu.Unlock()
	if lk != nil {
		lk.unsubscribe(filter)
	}
	return nil
}

// Seeds 返回要预先放在主题树上的地址：“交换机/路由键”订阅给出 交换机/过滤器里的路由键（原样，带通配符），
// “@队列名”订阅给出队列名。按字典序排好。
func (s *session) Seeds() []string {
	s.mu.Lock()
	out := make([]string, 0, len(s.subs))
	for _, spec := range s.subs {
		out = append(out, spec.seed())
	}
	s.mu.Unlock()
	sort.Strings(out)
	return out
}

// Publish 往“交换机/路由键”发一条消息，等到服务器确认收到才返回 nil，失败返回中文说明。
// msg.Addr 第一个 / 前面是交换机，后面是路由键（里面的 / 换回层级分隔符）；交换机为空（写成 /队列名）走默认交换机，
// 直接投进同名队列。msg.Key 写进消息的 messageId，收到的消息也拿它当键。msg.QoS 不为 0 时消息持久化；Retain 用不上，忽略。
// 发出去的这条不交给 OnMessage，由上层自己记进主题树和历史。
func (s *session) Publish(msg adapter.Outgoing) error {
	exchange, key, err := splitAddr(msg.Addr, s.sep)
	if err != nil {
		return err
	}
	s.mu.Lock()
	lk, closed := s.lk, s.closed
	s.mu.Unlock()
	if closed {
		return errors.New("连接已经关闭，发送请重新连接之后再试")
	}
	if lk == nil {
		return errors.New("连接已断开，正在自动重连，连上之后再发送")
	}
	// 库的通道不是并发安全的：发布通道同一时间只给一次发布用
	lk.pubMu.Lock()
	defer lk.pubMu.Unlock()
	return lk.publish(exchange, key, msg)
}

// Close 关闭连接：先向服务器告辞再断开，独占的临时队列随之在服务器上删除，后台协程全部退出。可以重复调用。
func (s *session) Close() error {
	s.stop()
	s.wg.Wait()
	return nil
}

// stop 标记会话已关闭、取消 ctx 并关掉当前的连接。只做一次；Close 和 ctx 被取消两条路都走这里。
func (s *session) stop() {
	s.once.Do(func() {
		s.mu.Lock()
		s.closed = true
		lk := s.lk
		s.lk = nil
		s.mu.Unlock()
		s.cancel()
		if lk != nil {
			lk.close()
		}
	})
}

// Status 返回这条连接的信息：客户端标识是连接名，另外有建连时两端的地址。
func (s *session) Status() adapter.Status {
	s.mu.Lock()
	defer s.mu.Unlock()
	st := s.status
	st.ClientID = s.name
	return st
}

// ---------- 订阅 ----------

// subSpec 是解析好的一个订阅。两种写法见包说明。
type subSpec struct {
	filter   string // 用户写的过滤器（去掉首尾空白），订阅列表里显示的就是它
	exchange string // 交换机名；“@队列名”写法时为空
	key      string // 绑定用的路由键，可以带通配符；“@队列名”写法时为空
	queue    string // “@队列名”里的队列名；另一种写法时为空
	sep      string // 路由键的层级分隔符
}

// parseFilter 解析订阅过滤器；写错了返回中文错误，说明该怎么写。sep 是路由键的层级分隔符。
func parseFilter(filter, sep string) (*subSpec, error) {
	filter = strings.TrimSpace(filter)
	if filter == "" {
		return nil, errors.New("订阅过滤器不能为空")
	}
	if strings.HasPrefix(filter, "@") {
		queue := strings.TrimSpace(strings.TrimPrefix(filter, "@"))
		if queue == "" {
			return nil, errors.New("订阅过滤器里 @ 后面要写队列名，例如 @orders")
		}
		return &subSpec{filter: filter, queue: queue, sep: sep}, nil
	}
	exchange, key, found := strings.Cut(filter, "/")
	if !found {
		return nil, fmt.Errorf("订阅过滤器 %q 不认识：要写成“交换机/路由键”（例如 amq.topic/order.#）或者“@队列名”（例如 @orders）", filter)
	}
	exchange = strings.TrimSpace(exchange)
	if exchange == "" {
		return nil, errors.New("订阅过滤器里的交换机名不能为空：默认交换机不能直接订阅，要收某个队列的消息请写成“@队列名”")
	}
	return &subSpec{filter: filter, exchange: exchange, key: strings.TrimSpace(key), sep: sep}, nil
}

// addr 是这个订阅收到的消息在主题树里的地址，routingKey 是消息实际的路由键。
func (spec *subSpec) addr(routingKey string) string {
	if spec.queue != "" {
		if routingKey == "" {
			return spec.queue
		}
		return spec.queue + "/" + adapter.ToAddr(routingKey, spec.sep)
	}
	prefix := adapter.ToAddr(spec.exchange, spec.sep)
	if routingKey == "" {
		return prefix
	}
	return prefix + "/" + adapter.ToAddr(routingKey, spec.sep)
}

// seed 是这个订阅在主题树里的种子地址：队列订阅是队列名，交换机订阅是 交换机/过滤器里写的路由键——
// 路由键原样放着，通配符不转换，所以它只是个占位，和消息实际落的位置（按真实路由键分级）不一定重合。
func (spec *subSpec) seed() string {
	if spec.queue != "" {
		return spec.queue
	}
	prefix := adapter.ToAddr(spec.exchange, spec.sep)
	if spec.key == "" {
		return prefix
	}
	return prefix + "/" + spec.key
}

// splitAddr 把发布地址拆成交换机和路由键：第一个 / 前面是交换机，后面是路由键（里面的 / 换回层级分隔符 sep）。
// 交换机为空表示走默认交换机，这时路由键就是队列名，不能为空。
func splitAddr(addr, sep string) (exchange, key string, err error) {
	ex, key, found := strings.Cut(strings.TrimSpace(addr), "/")
	if !found {
		return "", "", errors.New("发布地址要写成“交换机/路由键”，例如 amq.topic/order.created；直接发到某个队列写成 /队列名")
	}
	exchange = strings.TrimSpace(ex)
	key = adapter.FromAddr(strings.TrimSpace(key), sep)
	if exchange == "" && key == "" {
		return "", "", errors.New("发到默认交换机时 / 后面要写队列名，例如 /orders")
	}
	return exchange, key, nil
}

// consumer 是建在某条连接上的一个订阅：它独占一个通道，服务器按 tag 往这里投递。
type consumer struct {
	ch  *amqp.Channel
	tag string
}

// consume 在后台把服务器投递的消息交给上层，直到投递通道关闭（连接断开、取消订阅或者服务器关掉了通道）。
// 取消订阅之后已经在路上的消息还会送完：它们是自动确认的，丢了就没了。
func (lk *link) consume(spec *subSpec, deliveries <-chan amqp.Delivery) {
	defer lk.s.wg.Done()
	for d := range deliveries {
		lk.s.ev.OnMessage(&core.Envelope{
			Addr: spec.addr(d.RoutingKey), Key: d.MessageId, Payload: d.Body, RecvAt: time.Now(),
		})
	}
}

// ---------- 连接 ----------

// link 是一条建好的连接连同它上面的东西：发布通道和各个订阅各自的通道。连接一断整个作废。
type link struct {
	s *session

	mu        sync.Mutex           // 保护下面六项
	conn      *amqp.Connection     // 库里的连接，握手完成后才有
	closed    chan *amqp.Error     // 连接的关闭通知：有值是异常关闭的原因，没值是正常关闭
	raw       net.Conn             // 这条连接的套接字，强制断开时用
	local     string               // 本机这一端的地址
	remote    string               // 服务器那一端的地址
	why       string               // 被本程序主动掐断的原因，非空说明是操作超时
	subs      map[string]*consumer // 这条连接上已经建好的订阅，按过滤器
	closeOnce sync.Once

	pubMu     sync.Mutex       // 发布通道同一时间只给一次发布用：库的通道不是并发安全的
	pub       *amqp.Channel    // 发布通道，确认模式；还没开的时候为空
	pubClosed chan *amqp.Error // 发布通道的关闭通知
}

// amqp 返回这条连接上的库连接；握手还没完成时为空。
func (lk *link) amqp() *amqp.Connection {
	lk.mu.Lock()
	defer lk.mu.Unlock()
	return lk.conn
}

// dead 判断这条连接在库里是不是已经断了。
func (lk *link) dead() bool {
	return lk.amqp().IsClosed()
}

// hold 记下建好的套接字和它两端的地址。
func (lk *link) hold(c net.Conn) {
	lk.mu.Lock()
	defer lk.mu.Unlock()
	lk.raw = c
	lk.local, lk.remote = "", ""
	if a := c.LocalAddr(); a != nil {
		lk.local = a.String()
	}
	if a := c.RemoteAddr(); a != nil {
		lk.remote = a.String()
	}
}

// attach 认下握手完成的连接：登记关闭通知，把两端地址记到会话上。
func (lk *link) attach(conn *amqp.Connection) {
	lk.mu.Lock()
	lk.conn = conn
	lk.closed = conn.NotifyClose(make(chan *amqp.Error, 1))
	local, remote := lk.local, lk.remote
	lk.mu.Unlock()
	s := lk.s
	s.mu.Lock()
	s.status.LocalAddr, s.status.RemoteAddr = local, remote
	s.mu.Unlock()
}

// wait 等这条连接断开，返回中文说明的断开原因；ctx 先结束返回空。库只通知一次然后关掉通知通道。
func (lk *link) wait(ctx context.Context) error {
	lk.mu.Lock()
	closed := lk.closed
	lk.mu.Unlock()
	select {
	case e, ok := <-closed:
		lk.mu.Lock()
		why := lk.why
		lk.mu.Unlock()
		switch {
		case why != "":
			return errors.New(why + "，连接已断开")
		case ok && e != nil:
			return errors.New("连接已断开：" + amqpReason(e))
		default:
			return errors.New("服务器关闭了连接")
		}
	case <-ctx.Done():
		return nil
	}
}

// teardown 不经服务器同意，直接关掉套接字。库会把它当成连接故障：通知关闭，卡在读写上的调用报错返回。
// 可以重复调用。
func (lk *link) teardown() {
	lk.mu.Lock()
	raw := lk.raw
	lk.mu.Unlock()
	if raw != nil {
		_ = raw.Close()
	}
}

// close 关掉这条连接：先发 connection.close 等服务器应答（最多 opTimeout），不管结果如何最后都关掉套接字。可以重复调用。
func (lk *link) close() {
	lk.closeOnce.Do(func() {
		if conn := lk.amqp(); conn != nil {
			_ = conn.CloseDeadline(time.Now().Add(opTimeout))
		}
		lk.teardown()
	})
}

// call 执行库的一个同步调用（打开通道、声明、绑定、消费、关闭这些），最多等 opTimeout，见 await。
// 超时就掐断这条连接并返回中文说明，后台的重连会接手。fn 是要执行的调用。
func (lk *link) call(fn func() error) error {
	ctx, cancel := context.WithTimeout(lk.s.ctx, opTimeout)
	defer cancel()
	err := await(ctx, fn, func() {
		if errors.Is(ctx.Err(), context.DeadlineExceeded) {
			lk.mu.Lock()
			lk.why = fmt.Sprintf("等了 %d 秒服务器也没有应答", int(opTimeout/time.Second))
			lk.mu.Unlock()
		}
		lk.teardown()
	})
	if errors.Is(err, context.DeadlineExceeded) {
		return fmt.Errorf("%w，连接已断开并自动重连", errOpTimeout)
	}
	return err
}

// subscribe 在这条连接上建好一个订阅，写法见包说明。每个订阅独占一个通道：服务器因为某个订阅拒绝而关掉通道时，
// 别的订阅不受影响。建到一半失败就把刚开的通道关掉，不在服务器上留东西；失败返回中文说明。
func (lk *link) subscribe(spec *subSpec) error {
	s, conn, vhost := lk.s, lk.amqp(), lk.s.target.vhost
	var ch *amqp.Channel
	err := lk.call(func() (err error) {
		ch, err = conn.Channel()
		return err
	})
	if err != nil {
		return subReason(spec.filter, vhost, err, "打开通道")
	}
	ok := false
	defer func() {
		if !ok {
			_ = lk.call(ch.Close)
		}
	}()
	queue := spec.queue
	if spec.queue == "" {
		// 只被动声明确认交换机在，不创建：订阅不该在服务器上留下交换机
		err = lk.call(func() error {
			return ch.ExchangeDeclarePassive(spec.exchange, amqp.ExchangeDirect, false, false, false, false, nil)
		})
		if err != nil {
			return subReason(spec.filter, vhost, err, "交换机 %q", spec.exchange)
		}
		// 服务器起名、独占、自动删除、不持久：只给这一个订阅用，连接一断就没了
		var q amqp.Queue
		err = lk.call(func() (err error) {
			q, err = ch.QueueDeclare("", false, true, true, false, nil)
			return err
		})
		if err != nil {
			return subReason(spec.filter, vhost, err, "临时队列")
		}
		err = lk.call(func() error { return ch.QueueBind(q.Name, spec.key, spec.exchange, false, nil) })
		if err != nil {
			return subReason(spec.filter, vhost, err, "绑定路由键 %q", spec.key)
		}
		queue = q.Name
	} else {
		// 只确认队列在，不创建
		err = lk.call(func() error {
			_, err := ch.QueueDeclarePassive(spec.queue, false, false, false, false, nil)
			return err
		})
		if err != nil {
			return subReason(spec.filter, vhost, err, "队列 %q", spec.queue)
		}
	}
	tag := tagPrefix + randHex(4)
	var deliveries <-chan amqp.Delivery
	err = lk.call(func() (err error) {
		// 自动确认：消息一交给本程序就从队列里取走
		deliveries, err = ch.Consume(queue, tag, true, false, false, false, nil)
		return err
	})
	if err != nil {
		return subReason(spec.filter, vhost, err, "开始消费队列 %q", queue)
	}
	lk.mu.Lock()
	lk.subs[spec.filter] = &consumer{ch: ch, tag: tag}
	lk.mu.Unlock()
	// 登记投递协程要和“关闭”互斥：Close 等 wg 的时候不能再冒出新的协程
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return errClosed
	}
	s.wg.Add(1)
	s.mu.Unlock()
	go lk.consume(spec, deliveries)
	ok = true
	return nil
}

// unsubscribe 在这条连接上取消一个订阅：先取消消费者（已经在路上的消息会送完），再关掉通道。没有这个订阅时什么都不做。
// filter 是订阅过滤器。
func (lk *link) unsubscribe(filter string) {
	lk.mu.Lock()
	c := lk.subs[filter]
	delete(lk.subs, filter)
	lk.mu.Unlock()
	if c == nil {
		return
	}
	_ = lk.call(func() error { return c.ch.Cancel(c.tag, false) })
	_ = lk.call(c.ch.Close)
}

// pubChannel 返回发布用的通道和它的关闭通知。第一次发布时打开并进入确认模式；
// 被服务器关掉（例如发到了不存在的交换机）之后，下一次发布重新开一个。
func (lk *link) pubChannel() (*amqp.Channel, <-chan *amqp.Error, error) {
	if lk.pub != nil && !lk.pub.IsClosed() {
		return lk.pub, lk.pubClosed, nil
	}
	conn := lk.amqp()
	var ch *amqp.Channel
	err := lk.call(func() (err error) {
		ch, err = conn.Channel()
		return err
	})
	if err != nil {
		return nil, nil, err
	}
	closed := ch.NotifyClose(make(chan *amqp.Error, 1))
	err = lk.call(func() error { return ch.Confirm(false) })
	if err != nil {
		_ = lk.call(ch.Close)
		return nil, nil, err
	}
	lk.pub, lk.pubClosed = ch, closed
	return ch, closed, nil
}

// publish 在确认模式下发一条消息，等到服务器确认才返回 nil，失败返回中文说明。
// exchange 是交换机（空串是默认交换机），key 是路由键，msg 是要发的消息。调用方要已经拿到 pubMu。
func (lk *link) publish(exchange, key string, msg adapter.Outgoing) error {
	ch, closed, err := lk.pubChannel()
	if err != nil {
		return fmt.Errorf("发送失败：%s", reason(err))
	}
	pub := amqp.Publishing{Body: msg.Payload, MessageId: msg.Key}
	if msg.QoS > 0 {
		pub.DeliveryMode = amqp.Persistent
	}
	ctx, cancel := context.WithTimeout(lk.s.ctx, opTimeout)
	defer cancel()
	var dc *amqp.DeferredConfirmation
	err = await(ctx, func() (err error) {
		dc, err = ch.PublishWithDeferredConfirm(exchange, key, false, false, pub)
		return err
	}, func() {
		if errors.Is(ctx.Err(), context.DeadlineExceeded) {
			lk.mu.Lock()
			lk.why = fmt.Sprintf("消息发出去 %d 秒服务器都没有收下去", int(opTimeout/time.Second))
			lk.mu.Unlock()
		}
		lk.teardown()
	})
	if errors.Is(err, context.DeadlineExceeded) {
		return fmt.Errorf("发送失败：等了 %d 秒服务器都没有把消息收下去，连接已断开并自动重连", int(opTimeout/time.Second))
	}
	if err != nil {
		return fmt.Errorf("发送失败：%s", reason(err))
	}
	if dc == nil {
		return errors.New("发送失败：发布通道没有进入确认模式")
	}
	acked, err := dc.WaitContext(ctx)
	switch {
	case errors.Is(err, context.DeadlineExceeded):
		return fmt.Errorf("发送失败：等了 %d 秒服务器也没有确认，这条消息可能没有发出去", int(opTimeout/time.Second))
	case err != nil:
		return fmt.Errorf("发送失败：%s", reason(err))
	case acked:
		return nil
	}
	// 没确认：先看是不是连接断了（这时通道的关闭通知里装的也是连接的错误），再看是不是服务器关掉了发布通道，
	// 都不是就是服务器 nack 了
	if lk.dead() {
		return errors.New("发送失败：连接已经断开，服务器没有确认这条消息")
	}
	select {
	case e, ok := <-closed:
		if ok && e != nil {
			return fmt.Errorf("发送失败：服务器关闭了发布通道——%s", amqpReason(e))
		}
	default:
	}
	return errors.New("发送失败：服务器没有接收这条消息（basic.nack），常见原因是队列已满并且设置了拒绝发布")
}
