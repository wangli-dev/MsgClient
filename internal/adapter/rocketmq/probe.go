package rocketmq

import (
	"context"
	"errors"
	"fmt"
	"net"
	"sort"
	"strings"
	"time"

	"github.com/apache/rocketmq-client-go/v2/admin"
	"github.com/apache/rocketmq-client-go/v2/primitive"

	"github.com/wangli-dev/MsgClient/internal/adapter"
)

// systemTopicPrefixes 是系统主题的开头，都写成大写，和转成大写的主题名比较，这样不分大小写。
// 以集群名、Broker 名命名的系统主题认不出来：默认的 DefaultCluster 在这里，自定义的名字会留在列表里。
var systemTopicPrefixes = []string{
	"%RETRY%", "%DLQ%", "RMQ_SYS", "SCHEDULE_TOPIC", "TBW102", "DEFAULTCLUSTER", "BENCHMARKTEST", "SELF_TEST_",
	"OFFSET_MOVED_EVENT", "TRANS_CHECK_MAX_TIME_TOPIC", "__",
}

// isSystemTopic 判断是不是系统主题：重试、死信、定时、事务这些 RocketMQ 自己用的主题。
func isSystemTopic(name string) bool {
	upper := strings.ToUpper(name)
	for _, prefix := range systemTopicPrefixes {
		if strings.HasPrefix(upper, prefix) {
			return true
		}
	}
	return false
}

// fetchTopics 向 NameServer 取主题列表，含系统主题。依次试每个地址，用第一个应答的；每个地址建一个临时的管理客户端，用完就关。
// 只读，不在服务器上留下任何东西。from 是实际应答的地址；都不通时错误里逐个写明原因。
// 库的管理接口发这条请求时不带 ACL 签名，服务器开了 ACL 会被拒绝，消费者和生产者不受影响。
func fetchTopics(ctx context.Context, namesrv []string, creds primitive.Credentials) (topics []string, from string, err error) {
	reasons := make([]string, 0, len(namesrv))
	for _, addr := range namesrv {
		a, e := admin.NewAdmin(
			admin.WithResolver(primitive.NewPassthroughResolver([]string{addr})),
			admin.WithCredentials(creds),
		)
		if e != nil {
			return nil, "", fmt.Errorf("这个库不接受 NameServer 地址 %s（%s），请把地址写成 IP:端口", addr, describe(e))
		}
		list, e := a.FetchAllTopicList(ctx)
		_ = a.Close()
		if e == nil {
			return list.TopicList, addr, nil
		}
		reasons = append(reasons, addr+"（"+describe(e)+"）")
	}
	if !creds.IsEmpty() {
		reasons = append(reasons, "服务器开了 ACL 时，是这个库的管理接口不带签名被拒绝了")
	}
	return nil, "", errors.New(strings.Join(reasons, "；"))
}

// touch 和地址建一条 TCP 连接马上关掉，确认它在监听，返回连接两端的地址。
func touch(ctx context.Context, addr string) (local, remote string, err error) {
	var d net.Dialer
	conn, err := d.DialContext(ctx, "tcp", addr)
	if err != nil {
		return "", "", err
	}
	defer conn.Close()
	if a := conn.LocalAddr(); a != nil {
		local = a.String()
	}
	if a := conn.RemoteAddr(); a != nil {
		remote = a.String()
	}
	return local, remote, nil
}

// pingNameServer 依次试每个地址，任何一个连得上就算通；都不通时错误里逐个写明原因。
func pingNameServer(ctx context.Context, addrs []string) error {
	reasons := make([]string, 0, len(addrs))
	for _, addr := range addrs {
		_, _, err := touch(ctx, addr)
		if err == nil {
			return nil
		}
		reasons = append(reasons, addr+"（"+describe(err)+"）")
	}
	return errors.New(strings.Join(reasons, "；"))
}

// localAddr 返回本机连往 addr 时用的地址。只是让系统选一下路由和网卡，不会真的发出数据；选不出来返回空串。
func localAddr(addr string) string {
	conn, err := net.Dial("udp", addr)
	if err != nil {
		return ""
	}
	defer conn.Close()
	return conn.LocalAddr().String()
}

// ListTopics 列出 NameServer 上登记的主题，按名字排序，系统主题不在里面。只读，不在服务器上留下任何东西。
// ctx 是调用方的上下文，cfg 是连接参数，只用到地址和认证信息。
func ListTopics(ctx context.Context, cfg Config) ([]adapter.TopicInfo, error) {
	st, err := prepare(ctx, cfg, false, false)
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(ctx, opTimeout)
	defer cancel()
	topics, _, err := fetchTopics(ctx, st.namesrv, st.creds)
	if err != nil {
		return nil, fmt.Errorf("取主题列表失败：连不上 NameServer %s。请检查地址和端口，确认 NameServer 已经启动", err)
	}
	out := make([]adapter.TopicInfo, 0, len(topics))
	for _, t := range topics {
		if !isSystemTopic(t) {
			out = append(out, adapter.TopicInfo{Name: t})
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return out, nil
}

// Probe 做一次只读的连接测试：连接 NameServer → 取主题列表 → 核对要消费的主题，逐步计时。
// 只向 NameServer 发查询，不加入消费组、不发消息，不会在服务器上留下任何东西。
// parent 是调用方的上下文，cfg 是连接参数。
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

	st, err := prepare(ctx, cfg, false, false)
	if err != nil {
		rep.OK = false
		rep.Message = err.Error()
		return finish()
	}

	if !done("连接 NameServer", func() (string, error) {
		reasons := make([]string, 0, len(st.namesrv))
		for i, addr := range st.namesrv {
			_, remote, err := touch(ctx, addr)
			if err == nil {
				return "已连接 " + remote, nil
			}
			// 说明里写用户填的地址，而不是解析出来的 IP
			reasons = append(reasons, st.addrs[i]+"（"+describe(err)+"）")
		}
		return "", fmt.Errorf("连不上 NameServer %s。请检查地址和端口，确认 NameServer 已经启动", strings.Join(reasons, "；"))
	}) {
		return finish()
	}

	var topics []string
	if !done("取主题列表", func() (string, error) {
		got, _, err := fetchTopics(ctx, st.namesrv, st.creds)
		if err != nil {
			return "", fmt.Errorf("NameServer 没有给出主题列表 %s", err)
		}
		topics = got
		return fmt.Sprintf("NameServer 上登记了 %d 个主题", len(got)), nil
	}) {
		return finish()
	}

	done("核对要消费的主题", func() (string, error) {
		var want []string
		for _, raw := range cfg.Topics {
			if strings.TrimSpace(raw) == "" {
				continue
			}
			topic, _, _, err := ParseTopic(raw)
			if err != nil {
				return "", err
			}
			want = append(want, topic)
		}
		if len(want) == 0 {
			return "还没有选主题", nil
		}
		if missing := missingTopics(want, topics); len(missing) > 0 {
			return "", fmt.Errorf("服务器上没有这些主题：%s。请先在服务器上建好主题，或者把它们从连接里去掉", strings.Join(missing, "、"))
		}
		return fmt.Sprintf("%d 个主题都在", len(want)), nil
	})
	if rep.OK {
		rep.Message = "连接正常"
	}
	return finish()
}
