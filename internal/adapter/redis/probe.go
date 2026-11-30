package redis

import (
	"context"
	"errors"
	"fmt"
	"sort"
	"time"

	"github.com/wangli-dev/MsgClient/internal/adapter"
)

// Probe 做一次只读的连接测试：连接服务器 → 认证并选库 → 看一眼服务器上有什么（pubsub 模式看频道，stream 模式看数据流），逐步计时。
// 最后一步取不到不算连不上，只在说明里提一句。不订阅、不写入，连接关掉以后服务器上不留任何东西。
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

	info, err := newConnInfo(cfg)
	if err != nil {
		rep.OK = false
		rep.Message = err.Error()
		return finish()
	}
	var c *respConn
	if !done("连接服务器", func() (string, error) {
		var err error
		if c, err = info.dialConn(ctx, nil); err != nil {
			return "", err
		}
		return fmt.Sprintf("连上了 %s", info.addr), nil
	}) {
		return finish()
	}
	defer func() {
		_ = c.Close()
		<-c.done
	}()
	if !done("认证并选库", func() (string, error) {
		if _, err := c.handshake(ctx, info); err != nil {
			return "", err
		}
		how := "没有设置密码，不认证"
		if len(info.password) > 0 {
			how = "密码正确"
		}
		return fmt.Sprintf("%s，使用 %d 号库", how, info.db), nil
	}) {
		return finish()
	}

	// 最后一步只是看一眼：取不到不算连不上，只在说明里提一句；连接断了才算失败
	glance := func(name string, fn func() (string, error)) {
		t := time.Now()
		detail, err := fn()
		st := adapter.ProbeStep{Name: name, Millis: time.Since(t).Milliseconds(), Detail: detail}
		switch {
		case err == nil:
			st.OK = true
			rep.Message = "连接正常"
		case errors.Is(err, errClosed), errors.Is(err, errTimeout):
			st.Err = err.Error()
			rep.OK = false
			rep.Message = fmt.Sprintf("%s时连接断了：%v", name, err)
		default:
			st.Err, st.Detail = err.Error(), "取不到，不影响连接"
			rep.Message = fmt.Sprintf("连上了，但取不到：%v", err)
		}
		rep.Steps = append(rep.Steps, st)
	}
	if info.mode == ModeStream {
		glance("查看数据流", func() (string, error) {
			topics, err := listStreams(ctx, c)
			if err != nil {
				return "", err
			}
			return fmt.Sprintf("服务器上有 %d 条数据流", len(topics)), nil
		})
	} else {
		glance("查看频道", func() (string, error) {
			topics, err := listChannels(ctx, c)
			if err != nil {
				return "", err
			}
			n := 0
			for _, t := range topics {
				if t.Kind == KindChannel {
					n++
				}
			}
			return fmt.Sprintf("当前有 %d 个频道有订阅者", n), nil
		})
	}
	return finish()
}

// ListTopics 列出服务器上可以订阅的目标，只读，不在服务器上留下任何东西。
// pubsub 模式列出当前有订阅者的频道（Kind 是 channel），服务器支持分片频道（Redis 7 起）时也列上（Kind 是 shardchannel）；
// stream 模式列出数据流和各自的记录数（Kind 是 stream），最多扫 scanLimit 个键，需要 Redis 6 及以上。
// 其中某一项取不到（版本不支持、账号没权限）就跳过它，全部取不到才返回错误。
func ListTopics(parent context.Context, cfg Config) ([]adapter.TopicInfo, error) {
	info, err := newConnInfo(cfg)
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(parent, opTimeout)
	defer cancel()
	c, err := info.open(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer func() {
		_ = c.Close()
		<-c.done
	}()
	if info.mode == ModeStream {
		return listStreams(ctx, c)
	}
	return listChannels(ctx, c)
}

// listChannels 用 PUBSUB CHANNELS 列出当前有订阅者的频道；PUBSUB SHARDCHANNELS 可用时也列上。按名字排序。
func listChannels(ctx context.Context, c *respConn) ([]adapter.TopicInfo, error) {
	queries := []struct{ kind, sub string }{
		{KindChannel, "CHANNELS"},
		{KindShardChannel, "SHARDCHANNELS"},
	}
	out := make([]adapter.TopicInfo, 0)
	var failed []error
	for _, q := range queries {
		v, err := c.Do(ctx, "PUBSUB", q.sub)
		if err != nil {
			// 老版本不认识 SHARDCHANNELS、有的账号没权限：跳过这一项
			failed = append(failed, err)
			continue
		}
		if v.typ == '*' {
			for _, item := range v.arr {
				if item.typ == '$' && !item.nil {
					out = append(out, adapter.TopicInfo{Name: item.Text(), Kind: q.kind})
				}
			}
		}
	}
	if len(failed) == len(queries) {
		return nil, fmt.Errorf("取频道列表失败：%s", describeErr(failed[0]))
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return out, nil
}

// listStreams 用 SCAN 配合 TYPE stream 找出数据流（最多 scanLimit 个），再用 XLEN 取每条的记录数，取不到的留 0。按名字排序。
func listStreams(ctx context.Context, c *respConn) ([]adapter.TopicInfo, error) {
	var keys []string
	cursor := "0"
	for len(keys) < scanLimit {
		v, err := c.Do(ctx, "SCAN", cursor, "TYPE", "stream", "COUNT", "100")
		if err != nil {
			var re *redisError
			if errors.As(err, &re) {
				return nil, fmt.Errorf("取数据流列表失败：%s（SCAN 的 TYPE 选项需要 Redis 6 及以上）", describeErr(err))
			}
			return nil, fmt.Errorf("取数据流列表失败：%s", describeErr(err))
		}
		if v.typ != '*' || len(v.arr) != 2 || v.arr[1].typ != '*' {
			return nil, errors.New("取数据流列表失败：SCAN 的应答格式不对")
		}
		cursor = v.arr[0].Text()
		for _, k := range v.arr[1].arr {
			if k.typ == '$' && !k.nil {
				keys = append(keys, k.Text())
				if len(keys) == scanLimit {
					break
				}
			}
		}
		if cursor == "0" {
			break
		}
	}
	topics := make([]adapter.TopicInfo, len(keys))
	cmds := make([][]string, len(keys))
	for i, k := range keys {
		topics[i] = adapter.TopicInfo{Name: k, Kind: KindStream}
		cmds[i] = []string{"XLEN", k}
	}
	if len(cmds) > 0 {
		// 一口气发出去再收，省掉逐条往返；取不到长度的（刚被删了、账号没权限）留 0
		for i, r := range c.DoBatch(ctx, cmds) {
			if r.err == nil && r.v.typ == ':' {
				topics[i].Count = r.v.num
			}
		}
	}
	sort.Slice(topics, func(i, j int) bool { return topics[i].Name < topics[j].Name })
	return topics, nil
}
