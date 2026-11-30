// Package redis 用自己实现的最小 RESP 客户端接入 Redis，不依赖第三方的 Redis 库。
//
// 两种模式。pubsub 模式（默认）用 PSUBSCRIBE 订阅频道，收到的每条消息是一条记录；
// stream 模式给每条数据流单独开一条连接阻塞读取（XREAD），一条记录是一条消息，键是记录 ID，内容是字段和值组成的 JSON 对象。
//
// 地址：频道名、数据流名里的层级分隔符（默认 :）换成 / 就是主题树里的地址，例如频道 chat:room1 的地址是 chat/room1。
// 订阅时写的过滤器也是这种地址写法，发命令前换回原生写法；通配符（* ? [ ]）按 Redis 的规则原样交给服务器。
package redis

import (
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"net"
	"net/url"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/wangli-dev/MsgClient/internal/adapter"
	"github.com/wangli-dev/MsgClient/internal/core"
)

const (
	// 操作的等待上限：建连、发送都是这个时限，超时按失败处理。
	opTimeout = 10 * time.Second
	// 断线后重连的间隔：从 minBackoff 开始每次翻倍，到 maxBackoff 为止。
	minBackoff = time.Second
	maxBackoff = 10 * time.Second
	// Close 等后台协程退出的上限。
	closeWait = 2 * time.Second
	// TCP 保活的探测间隔。阻塞读取的连接上没有别的往来，靠它发现对方已经不在了。
	keepAlive = 30 * time.Second
	// 连接建立时用 CLIENT SETNAME 给自己起的名字，服务器的 CLIENT LIST 里能看到。
	clientName = "MsgClient"
	// ListTopics 在 stream 模式下最多扫多少个键。
	scanLimit = 2000

	defaultPort = "6379" // 地址里没写端口时用的
	defaultSep  = ":"    // 没设层级分隔符时用的
)

// Config.Mode 的取值。
const (
	ModePubsub = "pubsub" // 订阅频道（发布订阅）
	ModeStream = "stream" // 读取数据流
)

// Config.Start 的取值，只在 stream 模式下有意义。
const (
	StartEnd   = "end"   // 只读订阅之后新写入的记录
	StartStart = "start" // 从头读已有的记录
)

// ListTopics 给出的目标种类（adapter.TopicInfo.Kind）。
const (
	KindChannel      = "channel"      // 频道，PUBSUB CHANNELS 列出来的
	KindShardChannel = "shardchannel" // 分片频道，PUBSUB SHARDCHANNELS 列出来的；这个适配器用 PSUBSCRIBE 订不到它
	KindStream       = "stream"       // 数据流
)

// Config 是一条 Redis 连接的参数。
type Config struct {
	Addr     string             // 地址：host:port，只写主机名时端口按 6379；也可以写 redis://host:port/库编号，这时库编号以地址为准
	Username string             // 用户名，可为空：为空时只发密码
	Password []byte             // 密码，为空时不认证
	DB       int                // 库编号，地址里没写库编号时才用它
	Mode     string             // pubsub（默认，空也算它）或者 stream
	Start    string             // stream 模式从哪里开始读：end（默认）或者 start
	Sep      string             // 频道名、数据流名里的层级分隔符，默认 :
	TLS      *adapter.TLSConfig // TLS 设置，为空表示不加密；不为空但全是默认值时按系统默认设置加密
}

// ParseAddr 整理用户填的地址，返回 host:port 形式的地址和库编号。
// 可以这样写：host、host:port、redis://host:port/库编号（redis:// 换成 rediss:// 也一样）；
// 只写主机名时端口按 6379，没写库编号时是 0。地址里的用户名和密码忽略，认证请用 Config 的字段。
func ParseAddr(raw string) (addr string, db int, err error) {
	addr, db, _, err = parseAddr(raw)
	return
}

// parseAddr 是 ParseAddr 的完整版：hasDB 说明地址里写没写库编号。
func parseAddr(raw string) (addr string, db int, hasDB bool, err error) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return "", 0, false, errors.New("地址不能为空，请填写 Redis 的地址，例如 127.0.0.1:6379")
	}
	var host, port, path string
	if i := strings.Index(raw, "://"); i >= 0 {
		if scheme := strings.ToLower(raw[:i]); scheme != "redis" && scheme != "rediss" {
			return "", 0, false, fmt.Errorf("不支持的协议头 %q，Redis 地址请用 redis:// 开头，或者只写 主机:端口", raw[:i])
		}
		u, err := url.Parse(raw)
		if err != nil {
			return "", 0, false, fmt.Errorf("地址格式不对：%v（可以写成 redis://主机:端口/库编号）", err)
		}
		if u.Hostname() == "" {
			return "", 0, false, errors.New("地址里缺少主机名，例如 redis://127.0.0.1:6379")
		}
		if u.RawQuery != "" || u.Fragment != "" {
			return "", 0, false, errors.New("地址里不能带 ? 后面的查询参数或者 # 锚点，只能带 /库编号")
		}
		host, port, path = u.Hostname(), u.Port(), u.Path
	} else {
		// 没有协议头时 url.Parse 会把“主机:端口”当成协议名，所以自己拆
		hp, rest, _ := strings.Cut(raw, "/")
		if strings.ContainsAny(rest, "?#") {
			return "", 0, false, errors.New("地址里不能带 ? 后面的查询参数或者 # 锚点，只能带 /库编号")
		}
		if host, port, err = splitHostPort(hp); err != nil {
			return "", 0, false, err
		}
		if raw != hp {
			path = "/" + rest
		}
	}
	if port != "" {
		if err = checkPort(port); err != nil {
			return "", 0, false, err
		}
	} else {
		port = defaultPort
	}
	switch path {
	case "", "/":
	default:
		n, err := strconv.Atoi(path[1:])
		if err != nil || n < 0 {
			return "", 0, false, fmt.Errorf("地址里的 %q 应该是库编号，例如 redis://主机:6379/2", path)
		}
		db, hasDB = n, true
	}
	return net.JoinHostPort(host, port), db, hasDB, nil
}

// splitHostPort 拆开没写协议头的地址里的主机和端口，只写了主机时端口为空。IPv6 地址要写成 [地址]:端口。
func splitHostPort(hp string) (host, port string, err error) {
	host, port, err = net.SplitHostPort(hp)
	if err == nil {
		return host, port, nil
	}
	if addrErr, ok := err.(*net.AddrError); ok && addrErr.Err == "missing port in address" {
		// 没写端口：可能是 host，也可能是 [::1]
		return strings.Trim(hp, "[]"), "", nil
	}
	return "", "", fmt.Errorf("地址格式不对：IPv6 地址要写成 [地址]:端口，例如 [::1]:6379")
}

// checkPort 检查端口是不是 1 到 65535 的整数。
func checkPort(port string) error {
	n, err := strconv.Atoi(port)
	if err != nil || n < 1 || n > 65535 {
		return fmt.Errorf("端口 %q 不对，应该是 1 到 65535 的整数", port)
	}
	return nil
}

// TopicAddr 把频道名或者数据流名写成主题树里的地址：sep 换成 /，sep 为空时按默认的 : 算。
func TopicAddr(name, sep string) string {
	return adapter.ToAddr(name, sepOf(sep))
}

// TopicName 是 TopicAddr 的反操作：把地址换回频道名或者数据流名。
func TopicName(addr, sep string) string {
	return adapter.FromAddr(addr, sepOf(sep))
}

// modeOf 整理模式，空按 pubsub。
func modeOf(mode string) (string, error) {
	switch strings.ToLower(strings.TrimSpace(mode)) {
	case "", ModePubsub:
		return ModePubsub, nil
	case ModeStream:
		return ModeStream, nil
	}
	return "", fmt.Errorf("不认识的模式 %q，只有 pubsub（订阅频道）和 stream（读数据流）两种", mode)
}

// startOf 整理 stream 模式的读取起点，空按 end。
func startOf(start string) (string, error) {
	switch strings.ToLower(strings.TrimSpace(start)) {
	case "", StartEnd:
		return StartEnd, nil
	case StartStart:
		return StartStart, nil
	}
	return "", fmt.Errorf("不认识的读取起点 %q，只有 end（只读新写入的）和 start（从头读）两种", start)
}

// sepOf 整理层级分隔符，空按 :。
func sepOf(sep string) string {
	if sep == "" {
		return defaultSep
	}
	return sep
}

// connInfo 是解析好的连接参数，建一条连接要用的都在这里。
type connInfo struct {
	addr     string      // host:port
	host     string      // 主机名，TLS 握手时校验证书用
	db       int         // 库编号
	username string      // 用户名，可为空
	password []byte      // 密码，可为空
	tlsCfg   *tls.Config // TLS 设置，不加密时为空
	mode     string      // 模式，ModePubsub 或 ModeStream
	start    string      // 读取起点，StartEnd 或 StartStart
}

// newConnInfo 按配置解析出连接参数：地址、库编号、模式、起点和 TLS，写错的在这里报出来。
func newConnInfo(cfg Config) (*connInfo, error) {
	addr, db, hasDB, err := parseAddr(cfg.Addr)
	if err != nil {
		return nil, err
	}
	if !hasDB {
		db = cfg.DB
	}
	if db < 0 {
		return nil, errors.New("库编号不能是负数，请填 0 或者更大的整数")
	}
	mode, err := modeOf(cfg.Mode)
	if err != nil {
		return nil, err
	}
	start, err := startOf(cfg.Start)
	if err != nil {
		return nil, err
	}
	host, _, _ := net.SplitHostPort(addr)
	tlsCfg, err := cfg.TLS.Build(host)
	if err != nil {
		return nil, err
	}
	if cfg.TLS != nil && tlsCfg == nil {
		// 打开了加密但没有改任何设置：用系统默认的根证书，证书上的主机名按地址里的核对
		tlsCfg = &tls.Config{ServerName: host, MinVersion: tls.VersionTLS12}
	}
	return &connInfo{
		addr: addr, host: host, db: db, username: strings.TrimSpace(cfg.Username), password: cfg.Password,
		tlsCfg: tlsCfg, mode: mode, start: start,
	}, nil
}

// dialConn 只建立网络连接（TCP，或者 TLS），不认证。push 是订阅模式下推送消息的回调，不订阅的连接传空。
func (in *connInfo) dialConn(ctx context.Context, push func(*resp)) (*respConn, error) {
	ctx, cancel := context.WithTimeout(ctx, opTimeout)
	defer cancel()
	d := net.Dialer{KeepAlive: keepAlive}
	raw, err := d.DialContext(ctx, "tcp", in.addr)
	if err == nil && in.tlsCfg != nil {
		tc := tls.Client(raw, in.tlsCfg)
		err = tc.HandshakeContext(ctx)
		raw = tc
	}
	if err != nil {
		if raw != nil {
			_ = raw.Close()
		}
		return nil, fmt.Errorf("连接 %s 失败：%s（%v）", in.addr, dialReason(err), err)
	}
	return newRespConn(raw, push), nil
}

// open 建一条新连接：网络连接 → 认证 → 选库 → 起名字。
// push 是订阅模式下服务器推来消息时的回调，不订阅的连接传空。失败时连接已经关掉。
// 整个过程最多用 opTimeout：只连得上却不回应的服务器到时间就按超时算，调用方的 ctx 有更早的截止时间则以它为准。
func (in *connInfo) open(ctx context.Context, push func(*resp)) (*respConn, error) {
	ctx, cancel := context.WithTimeout(ctx, opTimeout)
	defer cancel()
	c, err := in.dialConn(ctx, push)
	if err != nil {
		return nil, err
	}
	if c.named, err = c.handshake(ctx, in); err != nil {
		_ = c.Close()
		<-c.done
		return nil, err
	}
	return c, nil
}

// handshake 在刚建立的连接上认证、选库、给自己起名字，返回名字有没有设置成功。
// 服务器拒绝（密码不对、库不存在、没权限）时错误带 errRejected，和连接断了、超时区分开。
func (c *respConn) handshake(ctx context.Context, in *connInfo) (bool, error) {
	if len(in.password) > 0 {
		args := []string{"AUTH", string(in.password)}
		if in.username != "" {
			args = []string{"AUTH", in.username, string(in.password)}
		}
		if _, err := c.Do(ctx, args...); err != nil {
			return false, rejected("认证没通过", err)
		}
	}
	if in.db > 0 {
		if _, err := c.Do(ctx, "SELECT", strconv.Itoa(in.db)); err != nil {
			return false, rejected(fmt.Sprintf("选择 %d 号库没通过", in.db), err)
		}
	}
	// 没设密码、库又是 0 的时候，这条命令是服务器的第一次应答：服务器要求认证、密码不对都会在这里露出来
	_, err := c.Do(ctx, "CLIENT", "SETNAME", clientName)
	if err != nil {
		if isAuthErr(err) {
			return false, rejected("认证没通过", err)
		}
		var re *redisError
		if !errors.As(err, &re) {
			// 连接断了、超时，或者连接一建立就被服务器拒绝了（见 serverReject）
			return false, err
		}
		// 起不了名字不算连不上（有的账号没有 CLIENT 权限），只是界面上不显示名字。
		// 但服务器也可能是回一个错误就把连接断开（例如连接数已满），再探一下，确认连接真的还能用
		if _, perr := c.Do(ctx, "PING"); perr != nil {
			var perrRedis *redisError
			if !errors.As(perr, &perrRedis) {
				return false, rejected("连接没被接受", err)
			}
		}
		return false, nil
	}
	return true, nil
}

// rejected 整理握手时出的错：是服务器拒绝的带上 errRejected 和中文说明；连接断了、超时这类不是服务器拒绝，原样返回。
// what 说明是哪一步没通过。
func rejected(what string, err error) error {
	var re *redisError
	if !errors.As(err, &re) {
		return err
	}
	return fmt.Errorf("%w：%s，%s", errRejected, what, describeErr(err))
}

// session 是一条打开着的 Redis 连接。
type session struct {
	info *connInfo
	ev   adapter.Events
	sep  string // 层级分隔符，已经补上默认值

	ctx     context.Context
	cancel  context.CancelFunc
	once    sync.Once      // Close 只生效一次
	stopped chan struct{}  // 所有后台协程都退出后关闭
	wg      sync.WaitGroup // 会话自己的后台协程：看护主连接的、读数据流的
	closing atomic.Bool    // 正在关闭：之后不再建新连接

	subMu    sync.Mutex
	main     *respConn             // 主连接，断开重连期间为空；pubsub 模式下它就是订阅连接
	upCh     chan struct{}         // 主连接恢复时关闭并换一个新的，等它重连的人盯着它
	patterns map[string]struct{}   // pubsub：已经订阅的模式，原生写法
	streams  map[string]*streamSub // stream：已经订阅的数据流，键是数据流名，原生写法

	cmdMu sync.Mutex
	cmd   *respConn // pubsub 模式发布专用的命令连接，第一次发布时才建

	statusMu sync.Mutex
	status   adapter.Status
}

var (
	_ adapter.Session  = (*session)(nil)
	_ adapter.Reporter = (*session)(nil)
	_ adapter.Seeder   = (*session)(nil)
)

// Dial 建立连接：先确认连得上、认证和选库都通过，再在后台看住这条连接，断了自动重连。
// ctx 控制整条连接的寿命，取消它会关掉连接；ev 是事件回调。第一次连不上、被拒绝时直接返回错误。
func Dial(ctx context.Context, cfg Config, ev adapter.Events) (adapter.Session, error) {
	info, err := newConnInfo(cfg)
	if err != nil {
		return nil, err
	}
	s := &session{
		info: info, ev: ev, sep: sepOf(cfg.Sep),
		stopped: make(chan struct{}), upCh: make(chan struct{}),
		patterns: make(map[string]struct{}), streams: make(map[string]*streamSub),
	}
	c, err := s.openMain(ctx)
	if err != nil {
		return nil, err
	}
	s.ctx, s.cancel = context.WithCancel(ctx)
	if err = s.installMain(c); err != nil {
		_ = c.Close()
		s.cancel()
		return nil, err
	}
	go s.watch()
	s.wg.Add(1)
	go s.supervise(s.ctx)
	ev.OnUp()
	return s, nil
}

// watch 等连接关闭：ctx 取消以后关掉所有到服务器的连接，等后台协程都退出了再关闭 stopped。
func (s *session) watch() {
	<-s.ctx.Done()
	conns := s.shutdown()
	s.wg.Wait()
	// 会话的协程都退了，连接的读协程随后就退，等它们都退干净
	for _, c := range conns {
		<-c.done
	}
	close(s.stopped)
}

// supervise 看着主连接：断了就报告、按退避重连并恢复订阅，直到连接关闭。
func (s *session) supervise(ctx context.Context) {
	defer s.wg.Done()
	backoff := minBackoff
	for {
		c, _ := s.mainConn()
		if c == nil {
			return
		}
		<-c.done
		if ctx.Err() != nil {
			return
		}
		s.setMain(nil)
		s.ev.OnDown(c.err)
		for {
			if !sleepCtx(ctx, backoff) {
				return
			}
			nc, err := s.openMain(ctx)
			if err == nil {
				err = s.installMain(nc)
			}
			if err == nil {
				s.ev.OnUp()
				backoff = minBackoff
				break
			}
			if ctx.Err() != nil {
				return
			}
			if errors.Is(err, errRejected) {
				// 连是连上了，是服务器不让用：用户得知道，光看“断开”猜不出来
				s.reportError(fmt.Errorf("重新连接失败：%w", err))
			}
			backoff = min(backoff*2, maxBackoff)
		}
	}
}

// openMain 建一条新的主连接。pubsub 模式下它是订阅连接，服务器推来的消息交给 onPush。
func (s *session) openMain(ctx context.Context) (*respConn, error) {
	var push func(*resp)
	if s.info.mode == ModePubsub {
		push = s.onPush
	}
	return s.info.open(ctx, push)
}

// installMain 换上新建好的主连接：pubsub 模式先把已有的订阅都恢复上去，再记下两端地址。
// 失败时新连接已经关掉。
func (s *session) installMain(c *respConn) error {
	s.subMu.Lock()
	defer s.subMu.Unlock()
	if s.closing.Load() {
		_ = c.Close()
		return fmt.Errorf("%w：连接正在关闭", errClosed)
	}
	if s.info.mode == ModePubsub && len(s.patterns) > 0 {
		cmds := make([][]string, 0, len(s.patterns))
		for p := range s.patterns {
			cmds = append(cmds, []string{"PSUBSCRIBE", p})
		}
		ctx, cancel := context.WithTimeout(s.ctx, opTimeout)
		defer cancel()
		for _, r := range c.DoBatch(ctx, cmds) {
			if r.err != nil {
				_ = c.Close()
				return fmt.Errorf("%w：恢复订阅失败，%s", errClosed, describeErr(r.err))
			}
		}
	}
	s.main = c
	close(s.upCh)
	s.upCh = make(chan struct{})
	s.statusMu.Lock()
	s.status.LocalAddr, s.status.RemoteAddr = c.localAddr, c.remoteAddr
	s.status.ClientID = ""
	if c.named {
		s.status.ClientID = clientName
	}
	s.statusMu.Unlock()
	return nil
}

// mainConn 返回当前的主连接，以及它恢复时要关闭的通道；连接正断着时返回 nil。
func (s *session) mainConn() (*respConn, <-chan struct{}) {
	s.subMu.Lock()
	defer s.subMu.Unlock()
	return s.main, s.upCh
}

// setMain 换掉当前的主连接，重连开始时用 nil。
func (s *session) setMain(c *respConn) {
	s.subMu.Lock()
	s.main = c
	s.subMu.Unlock()
}

// mainDo 在主连接上执行一条命令。主连接正断着时等它重连，最多等到 ctx 结束；
// 命令还没发出去连接就断了的话，重连后重发一次（发没发出去不确定的情况不重发，免得重复写入）。
func (s *session) mainDo(ctx context.Context, args ...string) (*resp, error) {
	for try := 0; ; try++ {
		c, ch := s.mainConn()
		if c == nil {
			select {
			case <-ch:
				continue
			case <-ctx.Done():
				return nil, fmt.Errorf("%w：正在自动重连，请连上以后再试", errClosed)
			}
		}
		v, err := c.Do(ctx, args...)
		if err == nil {
			return v, nil
		}
		var ns *notSent
		if try > 0 || !errors.As(err, &ns) {
			return nil, err
		}
	}
}

// Subscribe 按过滤器订阅。filter 是地址写法（用 / 分级），发命令前换回原生写法。
// pubsub 模式订阅的是频道模式，通配符 * ? [ ] 按 Redis 的规则原样交给服务器，等服务器确认了才返回；
// stream 模式订阅的是一条数据流，不能带通配符，等读取连接把 XREAD 发出去才返回（见 subscribeStream）。
// 返回 nil 之后断线重连时会自动恢复这个订阅。qos 没有用处，Redis 不分服务质量等级。
func (s *session) Subscribe(filter string, qos byte) error {
	if s.info.mode == ModeStream {
		return s.subscribeStream(filter)
	}
	filter = strings.TrimSpace(filter)
	if filter == "" {
		return errors.New("订阅的频道模式不能为空，例如 chat:*")
	}
	pattern := adapter.FromAddr(filter, s.sep)
	s.subMu.Lock()
	defer s.subMu.Unlock()
	c := s.main
	if c == nil {
		if s.closing.Load() {
			return fmt.Errorf("%w：连接已经关闭", errClosed)
		}
		return fmt.Errorf("%w：正在自动重连，连上以后再订阅", errClosed)
	}
	ctx, cancel := context.WithTimeout(context.Background(), opTimeout)
	defer cancel()
	if _, err := c.Do(ctx, "PSUBSCRIBE", pattern); err != nil {
		return fmt.Errorf("订阅失败：%s", describeErr(err))
	}
	// 服务器确认了才记下来，之后重连时照着它恢复
	s.patterns[pattern] = struct{}{}
	return nil
}

// Unsubscribe 取消一个过滤器，写法要和订阅时一样。连接正断着时也算成功：重连后不会再订阅它。
// stream 模式下会等读取协程退出才返回，之后不会再有这条数据流的消息交上来。
func (s *session) Unsubscribe(filter string) error {
	if s.info.mode == ModeStream {
		return s.unsubscribeStream(filter)
	}
	pattern := adapter.FromAddr(strings.TrimSpace(filter), s.sep)
	s.subMu.Lock()
	defer s.subMu.Unlock()
	// 先从记录里去掉：之后断线重连不会再把它订阅回来
	delete(s.patterns, pattern)
	c := s.main
	if c == nil {
		return nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), opTimeout)
	defer cancel()
	_, err := c.Do(ctx, "PUNSUBSCRIBE", pattern)
	if err != nil && !errors.Is(err, errClosed) && !errors.Is(err, errTimeout) {
		// 连接断了或者等应答超时时连接已经关掉，重连后这个模式不会再订阅，退订的目的已经达到
		return fmt.Errorf("退订失败：%s", describeErr(err))
	}
	return nil
}

// Publish 往一个频道发一条消息，等到服务器应答才返回。msg.Addr 是频道的地址写法，msg.Payload 是内容；
// 收到这条消息的订阅者个数记在 Status 里。QoS、Retain、Key、Binary 都用不上。
// 发出去的这条不交给 OnMessage，由上层放进主题树和历史。
func (s *session) publishPubsub(msg adapter.Outgoing) error {
	channel := adapter.FromAddr(strings.TrimSpace(msg.Addr), s.sep)
	if channel == "" {
		return errors.New("频道不能为空，请填写要发布到的频道")
	}
	ctx, cancel := context.WithTimeout(context.Background(), opTimeout)
	defer cancel()
	v, err := s.cmdDo(ctx, "PUBLISH", channel, string(msg.Payload))
	if err != nil {
		return fmt.Errorf("发布失败：%s", describeErr(err))
	}
	s.statusMu.Lock()
	s.status.ServerRef = fmt.Sprintf("上次发布：%d 个订阅者收到", v.num)
	s.statusMu.Unlock()
	return nil
}

// cmdDo 在命令连接上执行一条命令。连接按需建立；命令还没发出去连接就断了的话，重建后再试一次。
func (s *session) cmdDo(ctx context.Context, args ...string) (*resp, error) {
	for try := 0; ; try++ {
		c, err := s.cmdConn(ctx)
		if err != nil {
			return nil, err
		}
		v, err := c.Do(ctx, args...)
		if err == nil {
			return v, nil
		}
		var ns *notSent
		if try > 0 || !errors.As(err, &ns) {
			return nil, err
		}
	}
}

// cmdConn 取发布用的命令连接，还没有或者已经断了就建一条新的。
// 建连接期间会话被关闭的话，正在建的连接跟着中断，建好的也立刻关掉，不会漏下来。
func (s *session) cmdConn(ctx context.Context) (*respConn, error) {
	s.cmdMu.Lock()
	defer s.cmdMu.Unlock()
	if s.closing.Load() {
		return nil, fmt.Errorf("%w：连接已经关闭", errClosed)
	}
	if c := s.cmd; c != nil && !c.isClosed() {
		return c, nil
	}
	ctx, undo := context.WithCancel(ctx)
	stop := context.AfterFunc(s.ctx, undo)
	c, err := s.info.open(ctx, nil)
	stop()
	undo()
	if err != nil {
		return nil, err
	}
	if s.closing.Load() {
		_ = c.Close()
		return nil, fmt.Errorf("%w：连接已经关闭", errClosed)
	}
	s.cmd = c
	return c, nil
}

// onPush 处理订阅连接上服务器推来的消息：pmessage 是按模式订阅收到的（模式、频道、内容），
// message 是按频道订阅收到的（频道、内容）。地址是频道的地址写法，内容原样作为载荷。
func (s *session) onPush(v *resp) {
	var channel string
	var payload []byte
	switch {
	case len(v.arr) == 4 && v.arr[0].Text() == "pmessage":
		channel, payload = v.arr[2].Text(), v.arr[3].str
	case len(v.arr) == 3 && v.arr[0].Text() == "message":
		channel, payload = v.arr[1].Text(), v.arr[2].str
	default:
		s.reportError(fmt.Errorf("服务器推来了不认识的消息：%s", v.arr[0].Text()))
		return
	}
	s.ev.OnMessage(&core.Envelope{Addr: adapter.ToAddr(channel, s.sep), Payload: payload, RecvAt: time.Now()})
}

// Publish 发出一条消息，等到服务器应答才返回。pubsub 模式是 PUBLISH，stream 模式是 XADD，见各自的方法。
// 发出去的这条不交给 OnMessage，由上层放进主题树和历史（方向是“发出”）。
func (s *session) Publish(msg adapter.Outgoing) error {
	if s.info.mode == ModeStream {
		return s.publishStream(msg)
	}
	return s.publishPubsub(msg)
}

// Close 关闭连接：断开所有到服务器的连接，停掉后台协程。可以重复调用。
// 不要在适配器的回调（OnMessage、OnDown、OnUp）里调用：回调返回之前后台协程退不干净，Close 会等不到而报超时。
func (s *session) Close() error {
	s.once.Do(s.cancel)
	select {
	case <-s.stopped:
		return nil
	case <-time.After(closeWait):
		return errors.New("关闭超时：还有后台任务没有退出")
	}
}

// shutdown 关掉所有到服务器的连接，返回关掉的那些。之后各条后台协程会因为命令失败或者 ctx 取消而退出，不会再建新连接。
func (s *session) shutdown() []*respConn {
	s.closing.Store(true)
	var conns []*respConn
	s.subMu.Lock()
	if s.main != nil {
		conns = append(conns, s.main)
	}
	s.main = nil
	var subs []*streamSub
	for _, sub := range s.streams {
		subs = append(subs, sub)
	}
	s.subMu.Unlock()
	s.cmdMu.Lock()
	if s.cmd != nil {
		conns = append(conns, s.cmd)
	}
	s.cmd = nil
	s.cmdMu.Unlock()
	for _, sub := range subs {
		if c := sub.takeConn(); c != nil {
			conns = append(conns, c)
		}
	}
	for _, c := range conns {
		_ = c.Close()
	}
	return conns
}

// Status 返回这条连接当前的信息：客户端名字（CLIENT SETNAME 设的）、主连接两端的地址、上次发布的结果。其余项为空。
func (s *session) Status() adapter.Status {
	s.statusMu.Lock()
	defer s.statusMu.Unlock()
	return s.status
}

// Seeds 返回已经订阅的、可以直接放在主题树上的地址。
// stream 模式是每条数据流的地址；pubsub 模式是不带通配符的那些订阅，带通配符的模式不知道会收到哪些频道，不在这里。
func (s *session) Seeds() []string {
	s.subMu.Lock()
	defer s.subMu.Unlock()
	out := make([]string, 0, len(s.streams)+len(s.patterns))
	for name := range s.streams {
		out = append(out, adapter.ToAddr(name, s.sep))
	}
	for p := range s.patterns {
		if !strings.ContainsAny(p, "*?[") {
			out = append(out, adapter.ToAddr(p, s.sep))
		}
	}
	sort.Strings(out)
	return out
}

// sleepCtx 等 d 这么久，ctx 先结束了就提前返回 false。
func sleepCtx(ctx context.Context, d time.Duration) bool {
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-t.C:
		return true
	case <-ctx.Done():
		return false
	}
}

// reportError 把连接还保持时出的问题交给上层显示。
func (s *session) reportError(err error) {
	if s.ev.OnError != nil {
		s.ev.OnError(err)
	}
}
