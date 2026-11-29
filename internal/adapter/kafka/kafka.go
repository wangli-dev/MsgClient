// Package kafka 用 franz-go 接入 Kafka：按消费组消费选定的几个主题，也能往一个主题里发消息。
// Kafka 的主题不会因为订阅而“长出来”，要先选；每个主题在主题树里再按分区分一层，地址写成“主题/p分区号”。
package kafka

import (
	"context"
	"crypto/rand"
	"crypto/tls"
	"encoding/hex"
	"errors"
	"fmt"
	"net"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/twmb/franz-go/pkg/kgo"
	"github.com/twmb/franz-go/pkg/kmsg"
	"github.com/twmb/franz-go/pkg/sasl/plain"
	"github.com/twmb/franz-go/pkg/sasl/scram"

	"github.com/wangli-dev/MsgClient/internal/adapter"
	"github.com/wangli-dev/MsgClient/internal/core"
)

// 操作的等待上限：建连、发送都是这个时限，超时按失败处理。
const opTimeout = 10 * time.Second

// Config 是一条 Kafka 连接的参数。
type Config struct {
	Brokers   []string // 种子地址，host:port
	Topics    []string // 要消费的主题
	Group     string   // 消费组，为空时自动生成一个新的
	Start     string   // 这个消费组还没有已提交的位点时从哪里开始：start 是最早，其余按最新
	Username  string   // SASL 的账号，为空表示不认证
	Password  []byte   // SASL 的密码
	Mechanism string   // SASL 的方式：PLAIN、SCRAM-SHA-256、SCRAM-SHA-512
	Secure    bool     // 是不是加密连接
	TLS       *adapter.TLSConfig
}

// TopicInfo 是元数据里的一个主题。
type TopicInfo struct {
	Name       string // 主题名
	Partitions int32  // 分区数
}

// ParseBrokers 整理种子地址：去掉空白和空行，只写了主机名的补上默认端口 9092，重复的只留一个。
func ParseBrokers(raw []string) ([]string, error) {
	seen := make(map[string]bool, len(raw))
	out := make([]string, 0, len(raw))
	for _, b := range raw {
		b = strings.TrimSpace(b)
		if b == "" {
			continue
		}
		b = strings.TrimPrefix(strings.TrimPrefix(b, "kafka://"), "tcp://")
		if _, _, err := net.SplitHostPort(b); err != nil {
			b = net.JoinHostPort(b, "9092")
		}
		if !seen[b] {
			seen[b] = true
			out = append(out, b)
		}
	}
	if len(out) == 0 {
		return nil, errors.New("请至少填写一个 Broker 地址")
	}
	return out, nil
}

// TopicAddr 是一个分区在主题树里的地址。
func TopicAddr(topic string, partition int32) string {
	return topic + "/p" + strconv.Itoa(int(partition))
}

// tlsConfig 生成加密连接用的设置。host 是握手时校验证书用的主机名。
func tlsConfig(cfg Config, host string) (*tls.Config, error) {
	built, err := cfg.TLS.Build(host)
	if err != nil {
		return nil, err
	}
	if built == nil {
		built = &tls.Config{ServerName: host, MinVersion: tls.VersionTLS12}
	}
	return built, nil
}

// clientOptions 是建客户端时共用的选项：地址、超时、加密和认证。group 是消费组，为空表示只用来取元数据。
func clientOptions(cfg Config, brokers []string, group string) ([]kgo.Opt, error) {
	host, _, _ := net.SplitHostPort(brokers[0])
	opts := []kgo.Opt{
		kgo.SeedBrokers(brokers...),
		kgo.ClientID("MsgClient"),
		kgo.RequestTimeoutOverhead(opTimeout),
	}
	if cfg.Secure {
		tlsCfg, err := tlsConfig(cfg, host)
		if err != nil {
			return nil, err
		}
		opts = append(opts, kgo.DialTLSConfig(tlsCfg))
	}
	if cfg.Username != "" {
		switch m := strings.ToUpper(strings.ReplaceAll(cfg.Mechanism, "-", "")); m {
		case "", "PLAIN":
			opts = append(opts, kgo.SASL(plain.Auth{User: cfg.Username, Pass: string(cfg.Password)}.AsMechanism()))
		case "SCRAMSHA256":
			opts = append(opts, kgo.SASL(scram.Auth{User: cfg.Username, Pass: string(cfg.Password)}.AsSha256Mechanism()))
		case "SCRAMSHA512":
			opts = append(opts, kgo.SASL(scram.Auth{User: cfg.Username, Pass: string(cfg.Password)}.AsSha512Mechanism()))
		default:
			return nil, fmt.Errorf("不认识的认证方式 %q", cfg.Mechanism)
		}
	}
	if group != "" {
		opts = append(opts, kgo.ConsumerGroup(group))
	}
	return opts, nil
}

// Metadata 取回 Broker 上全部的主题和每个主题的分区数，按主题名排序。只读，不加入任何消费组。
func Metadata(parent context.Context, cfg Config) ([]TopicInfo, error) {
	brokers, err := ParseBrokers(cfg.Brokers)
	if err != nil {
		return nil, err
	}
	opts, err := clientOptions(cfg, brokers, "")
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(parent, opTimeout)
	defer cancel()
	cl, err := kgo.NewClient(opts...)
	if err != nil {
		return nil, fmt.Errorf("连接失败: %w", err)
	}
	defer cl.Close()
	if err := cl.Ping(ctx); err != nil {
		return nil, fmt.Errorf("连接失败: %w", err)
	}
	return metadataOf(ctx, cl)
}

// metadataOf 向已经连上的客户端问一次元数据。调用方要已经 Ping 过，至少连上一个 Broker。
func metadataOf(ctx context.Context, cl *kgo.Client) ([]TopicInfo, error) {
	seeds := cl.SeedBrokers()
	if len(seeds) == 0 {
		return nil, errors.New("没有可用的 Broker 连接")
	}
	req := kmsg.NewMetadataRequest()
	resp, err := seeds[0].Request(ctx, &req)
	if err != nil {
		return nil, fmt.Errorf("取元数据失败: %w", err)
	}
	md, ok := resp.(*kmsg.MetadataResponse)
	if !ok {
		return nil, errors.New("Broker 的应答不是元数据")
	}
	out := make([]TopicInfo, 0, len(md.Topics))
	for _, t := range md.Topics {
		if t.Topic == nil || t.IsInternal || t.ErrorCode != 0 {
			continue
		}
		out = append(out, TopicInfo{Name: *t.Topic, Partitions: int32(len(t.Partitions))})
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return out, nil
}

// Probe 做一次只读的连接测试：连接 Broker → 取元数据 → 核对要消费的主题，逐步计时。
// 不加入消费组、不发布，不会在 Broker 上留下消费组，也不占住别人的位点。
func Probe(parent context.Context, cfg Config) adapter.ProbeReport {
	ctx, cancel := context.WithTimeout(parent, opTimeout)
	defer cancel()
	start := time.Now()
	rep := adapter.ProbeReport{OK: true}
	// done 执行一步并记录结果，返回是否成功
	done := func(name string, fn func() (string, error)) bool {
		t := time.Now()
		detail, err := fn()
		st := adapter.ProbeStep{Name: name, Millis: time.Since(t).Milliseconds(), Detail: detail}
		if err != nil {
			st.Err = err.Error()
			rep.OK = false
			rep.Message = fmt.Sprintf("%s失败：%v", name, err)
		} else {
			st.OK = true
		}
		rep.Steps = append(rep.Steps, st)
		return err == nil
	}
	finish := func() adapter.ProbeReport {
		rep.Millis = time.Since(start).Milliseconds()
		return rep
	}

	brokers, err := ParseBrokers(cfg.Brokers)
	if err != nil {
		rep.OK = false
		rep.Message = err.Error()
		return finish()
	}
	opts, err := clientOptions(cfg, brokers, "")
	if err != nil {
		rep.OK = false
		rep.Message = err.Error()
		return finish()
	}
	cl, err := kgo.NewClient(opts...)
	if err != nil {
		rep.OK = false
		rep.Message = fmt.Sprintf("连接失败：%v", err)
		return finish()
	}
	defer cl.Close()
	if !done("连接 Broker", func() (string, error) {
		if err := cl.Ping(ctx); err != nil {
			return "", err
		}
		return fmt.Sprintf("连上了 %s", strings.Join(brokers, "、")), nil
	}) {
		return finish()
	}
	var topics []TopicInfo
	if !done("取元数据", func() (string, error) {
		got, err := metadataOf(ctx, cl)
		if err != nil {
			return "", err
		}
		topics = got
		return fmt.Sprintf("Broker 上有 %d 个主题", len(got)), nil
	}) {
		return finish()
	}
	have := make(map[string]bool, len(topics))
	for _, t := range topics {
		have[t.Name] = true
	}
	var missing []string
	for _, t := range cfg.Topics {
		if !have[t] {
			missing = append(missing, t)
		}
	}
	done("核对要消费的主题", func() (string, error) {
		if len(cfg.Topics) == 0 {
			return "还没有选主题", nil
		}
		if len(missing) > 0 {
			return "", fmt.Errorf("Broker 上没有这些主题：%s", strings.Join(missing, "、"))
		}
		return fmt.Sprintf("%d 个主题都在", len(cfg.Topics)), nil
	})
	return finish()
}

// session 是一条打开着的 Kafka 连接。
type session struct {
	cl    *kgo.Client
	group string
	ev    adapter.Events
	// 建连时取到的分区情况：主题到分区数
	parts map[string]int32

	mu     sync.Mutex
	status adapter.Status
}

var _ adapter.Session = (*session)(nil)
var _ adapter.Reporter = (*session)(nil)

// Layouter 由知道自己有哪些主题和分区的会话实现，上层据此在主题树上先把位置占好。
type Layouter interface {
	// Partitions 返回每个主题的分区数。
	Partitions() map[string]int32
}

var _ Layouter = (*session)(nil)

// Dial 建立连接：先确认连得上、选的主题都在，再在后台加入消费组开始消费。
// ctx 控制整条连接的寿命，取消它会关掉连接；ev 是事件回调。
func Dial(ctx context.Context, cfg Config, ev adapter.Events) (adapter.Session, error) {
	brokers, err := ParseBrokers(cfg.Brokers)
	if err != nil {
		return nil, err
	}
	if len(cfg.Topics) == 0 {
		return nil, errors.New("请先选好要消费的主题")
	}
	group := strings.TrimSpace(cfg.Group)
	if group == "" {
		// 每次打开都用自己的消费组：不跟线上的程序抢消息，位点也互不影响
		buf := make([]byte, 3)
		_, _ = rand.Read(buf)
		group = "MsgClient-" + hex.EncodeToString(buf)
	}
	reset := kgo.NewOffset().AtEnd()
	if cfg.Start == "start" {
		reset = kgo.NewOffset().AtStart()
	}
	s := &session{group: group, ev: ev, parts: make(map[string]int32)}
	opts, err := clientOptions(cfg, brokers, group)
	if err != nil {
		return nil, err
	}
	opts = append(opts,
		// 把本机这一端的地址记下来，客户端信息里要显示
		kgo.Dialer(func(ctx context.Context, network, host string) (net.Conn, error) {
			conn, err := new(net.Dialer).DialContext(ctx, network, host)
			if err == nil {
				s.noteAddrs(conn)
			}
			return conn, err
		}),
		kgo.ConsumeTopics(cfg.Topics...),
		kgo.ConsumeResetOffset(reset),
		kgo.Balancers(kgo.CooperativeStickyBalancer()),
	)
	cl, err := kgo.NewClient(opts...)
	if err != nil {
		return nil, fmt.Errorf("连接失败: %w", err)
	}
	pingCtx, cancel := context.WithTimeout(ctx, opTimeout)
	err = cl.Ping(pingCtx)
	if err == nil {
		var topics []TopicInfo
		if topics, err = metadataOf(pingCtx, cl); err == nil {
			have := make(map[string]bool, len(topics))
			for _, t := range topics {
				have[t.Name] = true
				s.parts[t.Name] = t.Partitions
			}
			var missing []string
			for _, t := range cfg.Topics {
				if !have[t] {
					missing = append(missing, t)
				}
			}
			if len(missing) > 0 {
				err = fmt.Errorf("Broker 上没有这些主题：%s", strings.Join(missing, "、"))
			}
		}
	}
	cancel()
	if err != nil {
		cl.Close()
		return nil, fmt.Errorf("连接失败: %w", err)
	}
	s.cl = cl
	go s.consume(ctx)
	ev.OnUp()
	return s, nil
}

// consume 在后台一条一条取出消费到的消息交给上层，直到连接关闭。
func (s *session) consume(ctx context.Context) {
	for {
		fetches := s.cl.PollRecords(ctx, 500)
		if ctx.Err() != nil || fetches.IsClientClosed() {
			return
		}
		for _, fe := range fetches.Errors() {
			// 没有位点可提交、分区正在重新分配这类情况客户端自己会接着处理，只有真正取不到的才报告
			if fe.Err != nil && !errors.Is(fe.Err, context.Canceled) {
				s.reportError(fe.Err)
			}
		}
		fetches.EachPartition(func(p kgo.FetchTopicPartition) {
			for _, r := range p.Records {
				s.ev.OnMessage(&core.Envelope{
					Addr: TopicAddr(p.Topic, p.Partition), Key: string(r.Key), Payload: r.Value, RecvAt: time.Now(),
				})
			}
		})
	}
}

// noteAddrs 记下连接两端的地址。
func (s *session) noteAddrs(conn net.Conn) {
	if conn == nil || conn.RemoteAddr() == nil {
		return
	}
	s.mu.Lock()
	s.status.RemoteAddr, s.status.LocalAddr = conn.RemoteAddr().String(), ""
	if conn.LocalAddr() != nil {
		s.status.LocalAddr = conn.LocalAddr().String()
	}
	s.mu.Unlock()
}

// reportError 把消费过程中出的问题交给上层显示。
func (s *session) reportError(err error) {
	if s.ev.OnError != nil {
		s.ev.OnError(err)
	}
}

// Subscribe Kafka 不能在连上之后加主题：要消费的主题在连接的设置里选，改了重新连接。
func (s *session) Subscribe(string, byte) error {
	return errors.New("Kafka 要消费的主题在连接的设置里选，改了之后重新连接")
}

// Unsubscribe Kafka 不能在连上之后去掉主题，见 Subscribe。
func (s *session) Unsubscribe(string) error {
	return errors.New("Kafka 要消费的主题在连接的设置里选，改了之后重新连接")
}

// Publish 往一个主题发一条消息，等到 Broker 确认写入才返回。msg.Key 是消息的键，可以为空。
// 发出去的这条也交给上层放进历史，记在它实际写入的那个分区下面。
func (s *session) Publish(msg adapter.Outgoing) error {
	if strings.TrimSpace(msg.Addr) == "" {
		return errors.New("主题不能为空")
	}
	rec := &kgo.Record{Topic: msg.Addr, Value: msg.Payload}
	if msg.Key != "" {
		rec.Key = []byte(msg.Key)
	}
	ctx, cancel := context.WithTimeout(context.Background(), opTimeout)
	defer cancel()
	got, err := s.cl.ProduceSync(ctx, rec).First()
	if err != nil {
		return err
	}
	s.ev.OnMessage(&core.Envelope{
		Addr: TopicAddr(got.Topic, got.Partition), Key: msg.Key, Payload: msg.Payload, Out: true, RecvAt: time.Now(),
	})
	return nil
}

// Close 关闭连接：离开消费组，把没完成的请求都结束掉。
func (s *session) Close() error {
	s.cl.Close()
	return nil
}

// Status 返回这条连接的信息。Kafka 的消费组就是这里显示的“客户端标识”。
func (s *session) Status() adapter.Status {
	s.mu.Lock()
	defer s.mu.Unlock()
	st := s.status
	st.ClientID = s.group
	return st
}

// Partitions 返回建连时每个主题的分区数。
func (s *session) Partitions() map[string]int32 {
	out := make(map[string]int32, len(s.parts))
	for k, v := range s.parts {
		out[k] = v
	}
	return out
}
