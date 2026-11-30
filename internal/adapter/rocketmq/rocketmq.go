// Package rocketmq 用 Apache 官方的 Go 客户端接入 RocketMQ 4.x / 5.x 的原生协议：按消费组消费选定的主题，也能往一个主题里发消息。
//
// 地址写成“主题”或“主题/标签”。标签是消息自带的 TAGS 属性，在主题树里作为主题下面的一层；没有标签的消息直接挂在主题上。
// 订阅过滤器也是这个写法，标签部分原样交给服务器，可以写 a||b 表示几个标签里的任意一个。
// 主题要先在服务器上建好。库的推送消费者启动之后再往里加订阅，要等库定时的路由刷新和再平衡才生效（读源码看最长约 50 秒），
// 没有让它马上生效的办法，所以运行中改订阅是停掉消费者再按完整集合重建，位点跟着消费组走，重建前后接着消费。
// 消费组还没有位点时，默认只看建连之后到达的消息，见 Config.Start。
package rocketmq

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"net"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/apache/rocketmq-client-go/v2/consumer"
	"github.com/apache/rocketmq-client-go/v2/primitive"
	"github.com/apache/rocketmq-client-go/v2/producer"

	"github.com/wangli-dev/MsgClient/internal/adapter"
	"github.com/wangli-dev/MsgClient/internal/core"
)

// 操作时限、巡检节奏和名字前缀都集中在这里。
const (
	opTimeout = 10 * time.Second // 操作的等待上限：建连、发送、取主题列表都是这个时限

	defaultPort   = "9876"               // NameServer 的默认端口
	groupPrefix   = "MsgClient-"         // 自动生成的消费组、客户端实例名的前缀
	producerGroup = "MsgClient-Producer" // 发消息用的生产者组，固定值
	topicMaxLen   = 127                  // 主题名的长度上限，和服务器的要求一致

	consumeBatch = 32              // 一次拉回来的消息作为一批交给回调，和库默认的拉取批大小一致
	startupGrace = 5 * time.Second // “从最新开始”时，消费者启动后这么久之内到的第一批消息才算建连前就有的积压

	checkInterval = 5 * time.Second        // 巡检 NameServer 的间隔
	checkFailures = 2                      // 连续几次巡检失败才算断开，容忍一次偶发的抖动
	shutdownWait  = 3 * time.Second        // 等消费者停下来的上限
	stopSettle    = 200 * time.Millisecond // 暂停消费者之后、停掉之前等一会儿，让正在跑的那次再平衡做完
	commitGrace   = 500 * time.Millisecond // 消费者停下之后、关连接之前等 Broker 读走位点提交的时间
)

// namePattern 是主题名、消费组名允许的字符，和库检查消费组用的规则一致。
var namePattern = regexp.MustCompile(`^[%|a-zA-Z0-9_-]+$`)

// errClosed 表示在这条连接上做操作时连接已经关掉了。
var errClosed = errors.New("连接已经关闭")

// Config 是一条 RocketMQ 连接的参数。
type Config struct {
	Namesrv   []string // NameServer 地址，host:9876，只写主机名时默认 9876
	Topics    []string // 要消费的主题，每一项是“主题”或“主题/标签”
	Group     string   // 消费组，为空时自动生成一个新的
	Start     string   // 消费组还没有已提交的位点时从哪里开始：start 是从最早的消息读起，其余（默认）只看建连之后到达的
	AccessKey string   // ACL 的 AccessKey，为空表示不认证
	SecretKey []byte   // ACL 的 SecretKey
}

// pushConsumer 是库的推送消费者里适配器用得到的部分。接口写在本地，签名和库保持一致，库改了接口时编译就会报出来。
type pushConsumer interface {
	Start() error
	Shutdown() error
	// Suspend 暂停消费。库在收到 Broker 的“消费组变了”通知和定时的再平衡之前都会看这个暂停标记，暂停了就不再做。
	Suspend()
	Subscribe(topic string, selector consumer.MessageSelector,
		f func(context.Context, ...*primitive.MessageExt) (consumer.ConsumeResult, error)) error
}

// messageProducer 是库的生产者里适配器用得到的部分，同上。
type messageProducer interface {
	Start() error
	Shutdown() error
	SendSync(ctx context.Context, msgs ...*primitive.Message) (*primitive.SendResult, error)
}

// subscription 是一条订阅：一个主题加上它的标签表达式。
type subscription struct {
	topic string // 主题
	expr  string // 标签表达式，原样交给服务器；为空表示不过滤
}

// settings 是整理好的连接参数。
type settings struct {
	addrs   []string                // ParseNamesrv 整理后的地址，主机名没换
	namesrv []string                // 同上，主机名已经换成 IP
	creds   primitive.Credentials   // 认证信息，没有配置时是零值
	group   string                  // 消费组，自动生成的也在里面
	start   bool                    // 消费组还没有位点时是不是从最早开始
	subs    map[string]subscription // 要消费的订阅，键是地址
}

// session 是一条打开着的 RocketMQ 连接：一个推送消费者、一个生产者，两者共用库内部的一个底层客户端。
type session struct {
	st     settings
	ev     adapter.Events
	ctx    context.Context
	cancel context.CancelFunc
	wg     sync.WaitGroup // 巡检协程
	inst   string         // 库内部客户端的实例名，决定它在服务器那边登记的客户端编号
	since  time.Time      // 连接建立的时间，“从最新开始”时存得比它早的消息算积压

	restartMu sync.Mutex // 重启消费者、关闭连接这几件事一次只做一件；st.namesrv、inst 也归它管
	mu        sync.Mutex // 保护下面几项
	consumer  pushConsumer
	producer  messageProducer
	subs      map[string]subscription // 当前订阅，键是地址
	closed    bool
	status    adapter.Status
	up        bool   // 巡检认定的连接状态：NameServer 通着就是 true
	fails     int    // 连续巡检失败的次数，只有巡检协程用
	lastError string // 上一次报告给上层的原因，没变就不重复报
	missing   string // 上一次报告的“不在服务器上的主题”，没变就不重复报
}

var (
	_ adapter.Session  = (*session)(nil)
	_ adapter.Reporter = (*session)(nil)
	_ adapter.Seeder   = (*session)(nil)
)

// ParseNamesrv 整理 NameServer 地址：去掉空白和空行，只写了主机名的补上默认端口 9876，重复的只留一个。
// 可以带 rocketmq:// 前缀，别的协议头这个库不支持，会报错。主机名原样保留，连接时再解析成 IP。
func ParseNamesrv(raw []string) ([]string, error) {
	seen := make(map[string]bool, len(raw))
	out := make([]string, 0, len(raw))
	for _, a := range raw {
		a = strings.Trim(strings.TrimSpace(a), "/")
		if a == "" {
			continue
		}
		if scheme, rest, ok := strings.Cut(a, "://"); ok {
			if !strings.EqualFold(scheme, "rocketmq") {
				return nil, fmt.Errorf("NameServer 地址 %s 带的协议头不支持，请写成 主机:9876；这个库不支持 https 的加密连接", a)
			}
			a = strings.Trim(rest, "/")
		}
		var host, port string
		if net.ParseIP(a) != nil {
			// 只有 IP、没写端口
			host = a
		} else if h, p, err := net.SplitHostPort(a); err == nil {
			host, port = h, p
		} else {
			// 只有主机名；带方括号但没写端口的 IPv6 也算这一类
			host = strings.Trim(a, "[]")
		}
		if port == "" {
			port = defaultPort
		}
		n, err := strconv.Atoi(port)
		if host == "" || err != nil || n < 1 || n > 65535 {
			return nil, fmt.Errorf("NameServer 地址 %s 的写法不对，请写成 主机:端口，例如 127.0.0.1:9876", a)
		}
		b := net.JoinHostPort(host, port)
		if !seen[b] {
			seen[b] = true
			out = append(out, b)
		}
	}
	if len(out) == 0 {
		return nil, errors.New("请至少填写一个 NameServer 地址")
	}
	return out, nil
}

// ParseTopic 拆开“主题”或“主题/标签”的写法，返回主题、标签表达式和这个写法对应的地址。
// 标签部分原样保留，只做两处规整：a || b 写成 a||b；*、+、# 这种“全部”的写法当成没有标签，这时地址只有主题。
func ParseTopic(raw string) (topic, expr, addr string, err error) {
	topic, rawExpr, err := splitTopic(raw)
	if err != nil {
		return "", "", "", err
	}
	expr = normalizeExpr(rawExpr)
	return topic, expr, topicAddr(topic, expr), nil
}

// splitTopic 按第一个斜杠把地址拆成主题和标签两部分，并检查主题名的写法。
// 主题名里不能有斜杠，所以第一个斜杠后面整段都是标签。
func splitTopic(raw string) (topic, rawExpr string, err error) {
	topic, rawExpr, _ = strings.Cut(strings.TrimSpace(raw), "/")
	topic, rawExpr = strings.TrimSpace(topic), strings.TrimSpace(rawExpr)
	switch {
	case topic == "":
		return "", "", errors.New("主题不能为空")
	case len(topic) > topicMaxLen || !namePattern.MatchString(topic):
		return "", "", fmt.Errorf("主题名 %s 不符合 RocketMQ 的要求：只能由字母、数字、下划线、中划线、%% 和 | 组成，最长 %d 个字符；不支持 +、# 这类通配符", topic, topicMaxLen)
	}
	return topic, rawExpr, nil
}

// normalizeExpr 规整标签表达式：按 || 拆开，去掉首尾空白和空项，再拼回去。表示“全部”的写法返回空串。
func normalizeExpr(raw string) string {
	switch raw {
	case "", "*", "+", "#":
		return ""
	}
	parts := strings.Split(raw, "||")
	out := make([]string, 0, len(parts))
	for _, p := range parts {
		if p = strings.TrimSpace(p); p != "" {
			out = append(out, p)
		}
	}
	return strings.Join(out, "||")
}

// topicAddr 是一条消息或者一条订阅在主题树里的地址：主题/标签，没有标签时就只有主题。
func topicAddr(topic, tag string) string {
	if tag == "" {
		return topic
	}
	return topic + "/" + tag
}

// checkGroup 检查消费组名的写法。库启动消费者时也会查，那里查出来的是英文说明，这里提前拦住。
func checkGroup(group string) error {
	switch {
	case len(group) > 255:
		return fmt.Errorf("消费组 %s 太长，最多 255 个字符", group)
	case group == "DEFAULT" || group == "DEFAULT_CONSUMER":
		return fmt.Errorf("消费组 %s 是保留名字，请换一个", group)
	case !namePattern.MatchString(group):
		return fmt.Errorf("消费组 %s 只能由字母、数字、下划线、中划线、%% 和 | 组成", group)
	}
	return nil
}

// randomSuffix 返回 n 个字节的随机十六进制串，用来给自动生成的名字收尾。
func randomSuffix(n int) string {
	buf := make([]byte, n)
	_, _ = rand.Read(buf)
	return hex.EncodeToString(buf)
}

// newInstance 生成一个新的客户端实例名。库用它区分进程里的底层客户端，服务器也用它登记客户端编号。
func newInstance() string {
	return groupPrefix + randomSuffix(4)
}

// resolveNamesrv 把 NameServer 地址里的主机名换成 IP。库里要求 NameServer 地址必须是 IP，直接给主机名会被它拒绝。
// 一个主机名解析到多个地址时取第一个 IPv4 地址，没有 IPv4 才用第一个地址。
func resolveNamesrv(ctx context.Context, addrs []string) ([]string, error) {
	out := make([]string, 0, len(addrs))
	seen := make(map[string]bool, len(addrs))
	for _, a := range addrs {
		host, port, err := net.SplitHostPort(a)
		if err != nil {
			return nil, fmt.Errorf("NameServer 地址 %s 的写法不对", a)
		}
		if net.ParseIP(host) == nil {
			ips, err := net.DefaultResolver.LookupIP(ctx, "ip", host)
			if err != nil || len(ips) == 0 {
				return nil, fmt.Errorf("解析不了 NameServer 的主机名 %s，请检查地址和域名解析", host)
			}
			host = pickIP(ips)
		}
		b := net.JoinHostPort(host, port)
		if !seen[b] {
			seen[b] = true
			out = append(out, b)
		}
	}
	return out, nil
}

// pickIP 从解析结果里挑一个：优先 IPv4，没有就取第一个。
func pickIP(ips []net.IP) string {
	for _, ip := range ips {
		if ip.To4() != nil {
			return ip.String()
		}
	}
	return ips[0].String()
}

// prepare 整理连接参数：地址、认证信息、消费组和要消费的主题。useGroup、useSubs 为 false 时跳过对应那一项，
// 列主题和连接测试用不着消费组。
func prepare(ctx context.Context, cfg Config, useGroup, useSubs bool) (settings, error) {
	var st settings
	var err error
	if (cfg.AccessKey == "") != (len(cfg.SecretKey) == 0) {
		return st, errors.New("AccessKey 和 SecretKey 要么都填，要么都不填")
	}
	if st.addrs, err = ParseNamesrv(cfg.Namesrv); err != nil {
		return st, err
	}
	if st.namesrv, err = resolveNamesrv(ctx, st.addrs); err != nil {
		return st, err
	}
	st.creds = primitive.Credentials{AccessKey: cfg.AccessKey, SecretKey: string(cfg.SecretKey)}
	st.start = strings.EqualFold(strings.TrimSpace(cfg.Start), "start")
	st.subs = make(map[string]subscription)
	if useSubs {
		for _, raw := range cfg.Topics {
			if strings.TrimSpace(raw) == "" {
				continue
			}
			topic, expr, addr, err := ParseTopic(raw)
			if err != nil {
				return st, err
			}
			st.subs[addr] = subscription{topic: topic, expr: expr}
		}
	}
	if useGroup {
		st.group = strings.TrimSpace(cfg.Group)
		if st.group == "" {
			// 每次打开都用自己的消费组：不跟线上的程序抢消息，位点也互不影响
			st.group = groupPrefix + randomSuffix(3)
		} else if err := checkGroup(st.group); err != nil {
			return st, err
		}
	}
	return st, nil
}

// cloneSubs 复制一份订阅集合，改的时候不影响原来那份。调用方要拿着 session.mu。
func cloneSubs(subs map[string]subscription) map[string]subscription {
	out := make(map[string]subscription, len(subs))
	for k, v := range subs {
		out[k] = v
	}
	return out
}

// mergeSubs 把订阅按主题归并，得到交给库的订阅：同一个主题的多条订阅合成一个标签表达式，
// 其中有一条不带标签（全部要）时就是全部。按主题名排序，重建时顺序稳定。
func mergeSubs(subs map[string]subscription) []subscription {
	exprs := make(map[string][]string) // 主题 → 标签表达式，保持出现顺序
	all := make(map[string]bool)       // 不带标签的主题
	for _, sub := range subs {
		if sub.expr == "" {
			all[sub.topic] = true
			continue
		}
		list := exprs[sub.topic]
		if !all[sub.topic] && !containsString(list, sub.expr) {
			exprs[sub.topic] = append(list, sub.expr)
		}
	}
	topics := make([]string, 0, len(subs))
	for topic := range all {
		topics = append(topics, topic)
	}
	for topic := range exprs {
		if !all[topic] {
			topics = append(topics, topic)
		}
	}
	sort.Strings(topics)
	out := make([]subscription, 0, len(topics))
	for _, topic := range topics {
		expr := ""
		if !all[topic] {
			expr = strings.Join(exprs[topic], "||")
		}
		out = append(out, subscription{topic: topic, expr: expr})
	}
	return out
}

// containsString 判断 list 里有没有 s。
func containsString(list []string, s string) bool {
	for _, v := range list {
		if v == s {
			return true
		}
	}
	return false
}

// missingTopics 从 topics 里挑出 NameServer 的主题列表里没有的，按名字排序。
func missingTopics(topics, have []string) []string {
	set := make(map[string]bool, len(have))
	for _, t := range have {
		set[t] = true
	}
	var missing []string
	seen := make(map[string]bool, len(topics))
	for _, t := range topics {
		if !set[t] && !seen[t] {
			seen[t] = true
			missing = append(missing, t)
		}
	}
	sort.Strings(missing)
	return missing
}

// subTopics 取订阅集合里的主题名，不重复。
func subTopics(subs map[string]subscription) []string {
	topics := make([]string, 0, len(subs))
	for _, sub := range subs {
		if !containsString(topics, sub.topic) {
			topics = append(topics, sub.topic)
		}
	}
	return topics
}

// Dial 建立连接：先确认 NameServer 连得上、要消费的主题都在，再建消费者和生产者开始消费。
// ctx 控制整条连接的寿命，取消它会关掉连接；ev 是事件回调。
func Dial(ctx context.Context, cfg Config, ev adapter.Events) (adapter.Session, error) {
	st, err := prepare(ctx, cfg, true, true)
	if err != nil {
		return nil, err
	}
	if len(st.subs) == 0 {
		return nil, errors.New("请先选好要消费的主题")
	}
	// 连不上 NameServer 要在这一次调用里就报出来。发一条只读请求（取主题列表）确认连通，顺便核对主题都在。
	// 配了 ACL 时这条请求会被服务器拒绝（见 fetchTopics），查不了就跳过，由消费者启动时的路由检查兜底。
	checkCtx, cancel := context.WithTimeout(ctx, opTimeout)
	topics, _, err := fetchTopics(checkCtx, st.namesrv, st.creds)
	cancel()
	if err != nil {
		if st.creds.IsEmpty() {
			return nil, fmt.Errorf("连接失败：连不上 NameServer %s。请检查地址和端口，确认 NameServer 已经启动", err)
		}
	} else if missing := missingTopics(subTopics(st.subs), topics); len(missing) > 0 {
		return nil, fmt.Errorf("服务器上没有这些主题：%s。请先在服务器上建好主题，或者把它们从连接里去掉", strings.Join(missing, "、"))
	}

	ctx, cancel = context.WithCancel(ctx)
	s := &session{
		st: st, ev: ev, ctx: ctx, cancel: cancel, inst: newInstance(), since: time.Now(),
		subs: cloneSubs(st.subs), up: true,
	}
	// 库不暴露底层连接两端的地址：远端填 NameServer 的地址，本机地址让系统选一下到 NameServer 的路由得到
	s.status = adapter.Status{
		ClientID: st.group, RemoteAddr: strings.Join(st.namesrv, "、"), LocalAddr: localAddr(st.namesrv[0]),
	}
	if err := s.startAll(); err != nil {
		s.close()
		return nil, err
	}
	s.wg.Add(1)
	go s.watch()
	s.fireUp()
	return s, nil
}

// startAll 按当前订阅建好消费者和生产者并启动。失败时已经启动的那一个在这里就停掉，不留东西。
func (s *session) startAll() error {
	c, err := s.newConsumer()
	if err != nil {
		return err
	}
	p, err := s.newProducer()
	if err != nil {
		stopConsumer(c)
		return err
	}
	s.mu.Lock()
	s.consumer, s.producer = c, p
	s.mu.Unlock()
	return nil
}

// consumerOptions 是建消费者用的选项。
func (s *session) consumerOptions() []consumer.Option {
	from := consumer.ConsumeFromLastOffset
	if s.st.start {
		from = consumer.ConsumeFromFirstOffset
	}
	return []consumer.Option{
		consumer.WithGroupName(s.st.group),
		consumer.WithInstance(s.inst),
		// 库默认的地址解析器会去访问阿里的一个固定网址，必须明确换成手填的地址
		consumer.WithNameServer(s.st.namesrv),
		consumer.WithCredentials(s.st.creds),
		// 这一项只在消费组还没有位点时起作用，有位点就从位点接着读。
		// 选“最新”时库本来会去问队列的最大位点，但 5.x 的 Broker 对还没有位点的消费组直接回 0（队列里最早的消息没过期时），
		// 库拿到 0 就从头读，所以“只看建连之后的”要靠 skipBacklog 收到之后再丢
		consumer.WithConsumeFromWhere(from),
		// 库默认一批一条，同一个队列里前后两条消息各在一个协程里上交，会抢顺序；一次拉回来的作为一批，回调里按顺序逐条上交
		consumer.WithConsumeMessageBatchMaxSize(consumeBatch),
		// 这个时长只用来判断一条消息是不是消费了太久还没结果（这里的回调都是立即返回的），库还会先睡这么久才开始循环、
		// 之后每隔这么久清一次超时的消息。默认 15 分钟，消费者停掉之后那个协程要睡满才退，调短一点
		consumer.WithConsumeTimeout(time.Minute),
	}
}

// newConsumer 按当前订阅建一个启动好的推送消费者。失败时不留下任何东西。
func (s *session) newConsumer() (pushConsumer, error) {
	c, err := consumer.NewPushConsumer(s.consumerOptions()...)
	if err != nil {
		return nil, fmt.Errorf("创建消费者失败：%s", describe(err))
	}
	consume := consumeFunc(s.consume)
	if !s.st.start {
		consume = s.skipBacklog(newBacklog(s.since))
	}
	for _, sub := range s.topicSelectors() {
		if err := c.Subscribe(sub.topic, consumer.MessageSelector{Expression: sub.expr}, consume); err != nil {
			return nil, fmt.Errorf("订阅主题 %s 失败：%s", sub.topic, describe(err))
		}
	}
	if err := c.Start(); err != nil {
		// Start 失败时库要么已经自己收尾（查不到路由），要么还没有启动到底（参数不对）。
		// 后一种情况下再调 Shutdown 会让库空指针崩溃，所以这里不能再碰它。
		return nil, consumerStartError(err, s.topicSelectors())
	}
	return c, nil
}

// topicSelectors 返回交给库的订阅，见 mergeSubs。
func (s *session) topicSelectors() []subscription {
	s.mu.Lock()
	defer s.mu.Unlock()
	return mergeSubs(s.subs)
}

// consumeFunc 是库收到一批消息时调的回调函数的类型。
type consumeFunc func(context.Context, ...*primitive.MessageExt) (consumer.ConsumeResult, error)

// consume 是库收到一批消息时调的回调。逐条交给上层，一律回成功：这是工具自己的消费组，位点由它自己提交。
func (s *session) consume(_ context.Context, msgs ...*primitive.MessageExt) (consumer.ConsumeResult, error) {
	if s.ctx.Err() != nil || s.ev.OnMessage == nil {
		// 连接正在关，上层已经不收了
		return consumer.ConsumeSuccess, nil
	}
	for _, m := range msgs {
		if m == nil {
			continue
		}
		key := m.GetKeys()
		if key == "" {
			key = m.MsgId
		}
		s.ev.OnMessage(&core.Envelope{
			Addr: topicAddr(m.Topic, m.GetTags()), Key: key,
			// 库里每条消息的消息体都指向整批拉取结果的缓冲区，复制一份再交上去，免得历史里一条小消息占住整批的内存
			Payload: append([]byte(nil), m.Body...), RecvAt: time.Now(),
		})
	}
	return consumer.ConsumeSuccess, nil
}

// newProducer 建一个启动好的生产者。失败时不留下任何东西。
func (s *session) newProducer() (messageProducer, error) {
	p, err := producer.NewDefaultProducer(
		producer.WithGroupName(producerGroup),
		producer.WithInstanceName(s.inst),
		producer.WithNameServer(s.st.namesrv),
		producer.WithCredentials(s.st.creds),
		// 这个版本的库在同步发送里没有用这个超时（每次尝试写死 3 秒）。照设是为了库以后改了也对，发送的总时限另外由上下文兜住。
		producer.WithSendMsgTimeout(opTimeout),
	)
	if err != nil {
		return nil, fmt.Errorf("创建生产者失败：%s", describe(err))
	}
	// Start 失败只有一种情况：同一个底层客户端上已经登记了这个生产者组。这时库还没有启动客户端，
	// 再调 Shutdown 会把共用的底层客户端的计数减掉，正在跑的消费者跟着遭殃，所以不调。
	if err := p.Start(); err != nil {
		return nil, fmt.Errorf("启动生产者失败：%s", describe(err))
	}
	return p, nil
}

// stopConsumer 停掉消费者，最多等 shutdownWait。库停下来之前要把位点补交给 Broker，Broker 不通时这一步会拖得很长，
// 超过时限就不等了：库会在后台自己收尾退出，不留东西。
func stopConsumer(c pushConsumer) {
	if c == nil {
		return
	}
	// 先暂停、等一小会儿，再停。再平衡会把新队列的拉取请求往库内部一个容量为 4 的通道里塞，消费者停掉之后就没有人再从里面取，
	// 塞不进去的那个协程会永远卡住。停的那一刻恰好赶上一次再平衡（Broker 通知消费组变了，或者 20 秒一次的定时）就会这样：
	// 暂停之后库不再发起新的再平衡，已经在跑的那一次等它跑完。
	c.Suspend()
	time.Sleep(stopSettle)
	done := make(chan struct{})
	go func() {
		defer close(done)
		_ = c.Shutdown()
	}()
	select {
	case <-done:
	case <-time.After(shutdownWait):
	}
}

// stopBoth 先停消费者、再停生产者。消费者停下时把位点单向写给 Broker，写完紧接着就关连接的话 Broker 可能来不及读：
// 关闭时接收缓冲里还有没读的数据，系统发的是 RST，会把对端还没读走的数据冲掉，下次建连就重收那几个队列的最后几条。
// 底层连接是跟着生产者关的，所以在中间停一小会儿，给 Broker 留出读走的时间。
func stopBoth(c pushConsumer, p messageProducer) {
	stopConsumer(c)
	if p == nil {
		return
	}
	if c != nil {
		time.Sleep(commitGrace)
	}
	_ = p.Shutdown()
}

// restart 按当前订阅集合重建消费者，位点跟着消费组接着走。
// fresh 为 true 时连生产者和库内部的底层客户端一起换掉，用在断线恢复之后：把可能已经坏掉的连接全部丢掉重来，
// 顺带把 NameServer 的主机名重新解析一遍。换新的实例名是为了不等旧的底层客户端慢慢收尾，新的起不来也不会和它互相干扰。
// 调用方要拿着 restartMu。新消费者起不来时当前就没有消费者在跑，由调用方负责退回原来的订阅集合或者报告断开。
func (s *session) restart(fresh bool) error {
	s.mu.Lock()
	oldConsumer, oldProducer := s.consumer, s.producer
	s.consumer = nil
	if fresh {
		s.producer = nil
		s.inst = newInstance()
	}
	s.mu.Unlock()

	if fresh {
		// 连生产者一起停，底层连接随之关掉，见 stopBoth
		stopBoth(oldConsumer, oldProducer)
		ctx, cancel := context.WithTimeout(s.ctx, opTimeout)
		addrs, err := resolveNamesrv(ctx, s.st.addrs)
		cancel()
		if err == nil {
			s.st.namesrv = addrs
		}
	} else {
		// 生产者不停，底层连接还在，位点提交不会被关连接打断
		stopConsumer(oldConsumer)
	}

	c, err := s.newConsumer()
	if err != nil {
		return err
	}
	p := oldProducer
	if fresh {
		if p, err = s.newProducer(); err != nil {
			stopConsumer(c)
			return err
		}
	}
	s.mu.Lock()
	s.consumer, s.producer = c, p
	s.mu.Unlock()
	return nil
}

// apply 改订阅集合：按 change 算出新的集合并重建消费者；新集合起不来就退回原来的集合再建一次。
// 调用方要拿着 restartMu，并且已经确认过没有关闭。
func (s *session) apply(change func(subs map[string]subscription)) error {
	s.mu.Lock()
	before := s.subs
	after := cloneSubs(before)
	change(after)
	s.subs = after
	s.mu.Unlock()

	err := s.restart(false)
	if err == nil {
		return nil
	}
	// 新集合起不来，退回原来的集合：原来在收的消息不能因此断掉
	s.mu.Lock()
	s.subs = before
	s.mu.Unlock()
	if rbErr := s.restart(false); rbErr != nil {
		// 原来的集合也起不来了，多半是服务器这会儿出了问题：报告断开，巡检到服务器恢复后会把整套重建起来
		s.mu.Lock()
		s.up = false
		s.mu.Unlock()
		s.fireDown(fmt.Errorf("改订阅之后消费者起不来：%v", rbErr))
	}
	return err
}

// requireTopics 用一条只读请求确认这些主题在 NameServer 上都登记了。NameServer 不通或者主题不在都返回中文说明，
// 现有的消费者不动。配了 ACL 时管理接口的请求会被服务器拒绝，查不了，这时不检查，交给消费者启动时的路由检查。
func (s *session) requireTopics(topics []string) error {
	if !s.st.creds.IsEmpty() {
		return nil
	}
	ctx, cancel := context.WithTimeout(s.ctx, opTimeout)
	defer cancel()
	have, _, err := fetchTopics(ctx, s.st.namesrv, s.st.creds)
	if err != nil {
		return fmt.Errorf("连不上 NameServer（%s），订阅改不了。请检查地址和端口，稍后再试", err)
	}
	if missing := missingTopics(topics, have); len(missing) > 0 {
		return fmt.Errorf("服务器上没有主题 %s。请先在服务器上建好主题，或者检查主题名的写法", strings.Join(missing, "、"))
	}
	return nil
}

// Subscribe 增加一个订阅。filter 写“主题”或“主题/标签”；服务质量等级在 RocketMQ 里没有用处，忽略。
// 重复订阅同一个地址不报错，也不重启消费者。库没有让新订阅马上生效的办法（见包注释），所以是把订阅集合改掉之后把消费者
// 整个重建，位点跟着消费组接着走。
func (s *session) Subscribe(filter string, _ byte) error {
	topic, expr, addr, err := ParseTopic(filter)
	if err != nil {
		return err
	}
	s.restartMu.Lock()
	defer s.restartMu.Unlock()
	s.mu.Lock()
	closed, exists := s.closed, false
	if !closed {
		_, exists = s.subs[addr]
	}
	s.mu.Unlock()
	if closed {
		return errClosed
	}
	if exists {
		return nil
	}
	// 主题得先在服务器上存在，否则重建出来的消费者一启动就失败。先查一下，免得白把正在收消息的消费者停掉。
	if err := s.requireTopics([]string{topic}); err != nil {
		return err
	}
	if err := s.apply(func(subs map[string]subscription) {
		subs[addr] = subscription{topic: topic, expr: expr}
	}); err != nil {
		return fmt.Errorf("订阅失败：%w", err)
	}
	return nil
}

// Unsubscribe 取消一个订阅。没有订阅过这个地址时什么都不做，照样返回成功。
func (s *session) Unsubscribe(filter string) error {
	_, _, addr, err := ParseTopic(filter)
	if err != nil {
		return err
	}
	s.restartMu.Lock()
	defer s.restartMu.Unlock()
	s.mu.Lock()
	closed, exists := s.closed, false
	if !closed {
		_, exists = s.subs[addr]
	}
	s.mu.Unlock()
	if closed {
		return errClosed
	}
	if !exists {
		return nil
	}
	if err := s.apply(func(subs map[string]subscription) { delete(subs, addr) }); err != nil {
		return fmt.Errorf("取消订阅失败：%w", err)
	}
	return nil
}

// Seeds 返回要预先放在主题树上的地址：不带标签的订阅给主题本身，带标签的订阅给它的每一个标签。
func (s *session) Seeds() []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	set := make(map[string]bool)
	for _, sub := range s.subs {
		if sub.expr == "" {
			set[sub.topic] = true
			continue
		}
		for _, tag := range strings.Split(sub.expr, "||") {
			set[topicAddr(sub.topic, tag)] = true
		}
	}
	out := make([]string, 0, len(set))
	for addr := range set {
		out = append(out, addr)
	}
	sort.Strings(out)
	return out
}

// currentProducer 返回现在能用的生产者。正在重建、连接正在关闭时返回 false。
func (s *session) currentProducer() (messageProducer, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed || s.producer == nil {
		return nil, false
	}
	return s.producer, true
}

// Publish 往一个主题发一条消息，等到 Broker 确认收到才返回。
// msg.Addr 写“主题”或“主题/标签”，标签只能写一个；msg.Key 是消息的 keys，多个用空格分开；
// 服务质量、保留、二进制标志在 RocketMQ 里没有用处，忽略。发出去的这条不交给上层，上层自己把它放进历史。
// 消息内容不能为空：协议里长度为 0 的消息体到了 Broker 就是 null，Broker 5.x 处理它时会空指针异常。
func (s *session) Publish(msg adapter.Outgoing) error {
	topic, tag, err := splitTopic(msg.Addr)
	if err != nil {
		return err
	}
	switch tag {
	case "*", "+", "#":
		// 写了“全部”就当不带标签
		tag = ""
	case "":
	default:
		if strings.Contains(tag, "||") {
			return errors.New("发送时标签只能写一个，不能写 a||b；要发给两个标签就发两条")
		}
	}
	if len(msg.Payload) == 0 {
		return errors.New("消息内容不能为空：RocketMQ 的消息必须有内容，空的发不出去")
	}
	p, ok := s.currentProducer()
	if !ok {
		return errors.New("连接正在重新建立或者已经关闭，这条消息没有发出")
	}
	m := primitive.NewMessage(topic, msg.Payload)
	if tag != "" {
		m.WithTag(tag)
	}
	if keys := strings.Fields(msg.Key); len(keys) > 0 {
		m.WithKeys(keys)
	}
	ctx, cancel := context.WithTimeout(s.ctx, opTimeout)
	defer cancel()
	if _, err := p.SendSync(ctx, m); err != nil {
		return sendError(topic, err)
	}
	return nil
}

// Close 关闭连接：停掉消费者（它会把位点交给 Broker）和生产者，并等巡检协程退出。可以重复调用。
func (s *session) Close() error {
	s.close()
	s.wg.Wait()
	return nil
}

// close 是 Close 的实现，幂等：先拦住新的操作，再停消费者、生产者。巡检协程在 ctx 结束时也走这里，所以它自己不等 wg。
func (s *session) close() {
	// 等正在进行的重建做完，免得关掉之后又冒出一个新的消费者
	s.restartMu.Lock()
	defer s.restartMu.Unlock()
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return
	}
	s.closed = true
	c, p := s.consumer, s.producer
	s.consumer, s.producer = nil, nil
	s.mu.Unlock()
	s.cancel()
	stopBoth(c, p)
}

// Status 返回这条连接的信息。RocketMQ 没有客户端标识，这里填的是消费组名；
// 远端地址是 NameServer 的地址（Broker 的地址库不暴露），本机地址是到 NameServer 的路由上本机这一端的地址。
func (s *session) Status() adapter.Status {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.status
}

// watch 定时用一条只读请求看 NameServer 还在不在：连续失败就报告断开，恢复之后把整套重建一遍再报告连上。
// ctx 结束时顺手把连接收尾，这样上层只取消 ctx、不调 Close 也不会留下东西。
func (s *session) watch() {
	defer s.wg.Done()
	defer s.close()
	ticker := time.NewTicker(checkInterval)
	defer ticker.Stop()
	for {
		select {
		case <-s.ctx.Done():
			return
		case <-ticker.C:
			s.check()
		}
	}
}

// check 巡检一次。库没有断线的回调，只能自己问 NameServer；库自己会不停重试，这里只负责把状态报给上层、
// 在恢复后换掉可能已经坏掉的连接。
func (s *session) check() {
	var (
		topics []string
		err    error
	)
	ctx, cancel := context.WithTimeout(s.ctx, opTimeout)
	if s.st.creds.IsEmpty() {
		// 这条请求还顺带给出主题列表，用来发现订阅的主题是不是没了
		topics, _, err = fetchTopics(ctx, s.namesrv(), s.st.creds)
	} else {
		// 配了 ACL 时库的管理接口不带签名，会被 NameServer 拒绝，只能退一步只做 TCP 连接
		err = pingNameServer(ctx, s.namesrv())
	}
	cancel()
	if s.ctx.Err() != nil {
		return
	}
	s.mu.Lock()
	up := s.up
	s.mu.Unlock()

	if err != nil {
		s.fails++
		if up && s.fails >= checkFailures {
			s.mu.Lock()
			s.up = false
			s.mu.Unlock()
			s.fireDown(fmt.Errorf("连不上 NameServer（%s），正在自动重连", err))
		}
		return
	}
	s.fails = 0
	if !up {
		s.restartMu.Lock()
		err := s.restart(true)
		s.restartMu.Unlock()
		if err != nil {
			s.report(fmt.Errorf("NameServer 恢复了，但重新连接失败：%w", err))
			return
		}
		s.mu.Lock()
		s.up = true
		s.mu.Unlock()
		s.lastError = ""
		s.fireUp()
	}
	s.noteMissing(topics)
}

// fireUp 报告连接建立或重连成功。这些回调有的在适配器自己的协程里调用，漏设时空指针会让整个进程退出，所以都判一下空。
func (s *session) fireUp() {
	if s.ev.OnUp != nil {
		s.ev.OnUp()
	}
}

// fireDown 报告连接断开，reason 说明原因。
func (s *session) fireDown(reason error) {
	if s.ev.OnDown != nil {
		s.ev.OnDown(reason)
	}
}

// namesrv 返回当前解析出来的 NameServer 地址。读它和改它（restart 里重新解析）都在 restartMu 里做，这里也一样。
func (s *session) namesrv() []string {
	s.restartMu.Lock()
	defer s.restartMu.Unlock()
	return s.st.namesrv
}

// noteMissing 看订阅的主题还在不在 NameServer 的主题列表里，不在的告诉上层：连接不断，只是收不到它们的消息了。
// 情况没变就不重复报；主题回来时补一条空消息，让上层把之前那条提示清掉。topics 为空表示这次巡检没取主题列表。
func (s *session) noteMissing(topics []string) {
	if topics == nil {
		return
	}
	s.mu.Lock()
	missing := missingTopics(subTopics(s.subs), topics)
	s.mu.Unlock()
	cur := strings.Join(missing, "、")
	if cur == s.missing {
		return
	}
	was := s.missing
	s.missing = cur
	switch {
	case cur != "":
		s.report(fmt.Errorf("服务器上没有主题 %s 了，收不到它们的消息。Broker 离线时会这样，恢复后这条提示自动清除；主题真被删了就重建它，或者取消订阅", cur))
	case was != "":
		// 主题又回来了。上层显示的是错误里的文字，发一条空消息让它把之前那条提示清掉
		s.report(errors.New(""))
	}
}

// report 把一个不影响连接状态的问题告诉上层，原因和上一次相同就不重复报。只有巡检协程用。
func (s *session) report(err error) {
	msg := err.Error()
	if msg == s.lastError {
		return
	}
	s.lastError = msg
	if s.ev.OnError != nil {
		s.ev.OnError(err)
	}
}
