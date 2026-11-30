package rocketmq

import (
	"context"
	"strconv"
	"sync"
	"time"

	"github.com/apache/rocketmq-client-go/v2/consumer"
	"github.com/apache/rocketmq-client-go/v2/primitive"
)

// skipBacklog 把 consume 包一层：先把建连之前就积压在服务器上的消息丢掉，剩下的再上交。丢掉的那部分照样回成功，位点跟着往前走。
func (s *session) skipBacklog(b *backlog) consumeFunc {
	return func(ctx context.Context, msgs ...*primitive.MessageExt) (consumer.ConsumeResult, error) {
		if i := b.first(msgs); i < len(msgs) {
			return s.consume(ctx, msgs[i:]...)
		}
		return consumer.ConsumeSuccess, nil
	}
}

// backlog 是“从最新开始”时用来认出积压的状态。
// 消费组还没有位点时，RocketMQ 5.x 的 Broker 直接让客户端从队列里最早的消息开始读（见 consumerOptions），
// 起点改不了，只能收到之后再丢：每个队列第一批消息到达时记下当时队列的最大位点，位点比它小、又存得比建连早的算积压。
// 积压还是会被库拉下来，只是不交给上层。
type backlog struct {
	since   time.Time // 连接建立的时间：存得比它早的才算积压
	started time.Time // 这一轮消费者启动的时间：隔了好一会儿才来的第一批不算积压
	mu      sync.Mutex
	queues  map[primitive.MessageQueue]*queueBacklog // 每个队列的判断结果
}

// queueBacklog 是一个队列上“哪些算积压”的判断结果。
type queueBacklog struct {
	head int64 // 第一批消息到达时队列的最大位点
	skip bool  // 要不要丢积压：消费组在这个队列上原本没有进度时才是
}

// newBacklog 建一份积压判断，since 是连接建立的时间。
func newBacklog(since time.Time) *backlog {
	return &backlog{since: since, started: time.Now(), queues: make(map[primitive.MessageQueue]*queueBacklog)}
}

// first 返回这一批里第一条该上交的下标，前面的都算积压。
// 一批消息都来自同一个队列，按位点排好了序。两个条件同时成立才算积压：
//   - 位点小于第一批到达时记下的最大位点。之后到的新消息位点不会比它小，所以不管本机和 Broker 的时钟差多少都不会误丢；
//   - 存入时间早于建连。队列原本是空的时候不会有第一批，等来了新消息才算，光靠位点分不出它和积压。
//
// 消息在队列里按存入顺序追加，存入时间随位点只增不减，所以找到第一条不算积压的之后，后面的都上交。
func (b *backlog) first(msgs []*primitive.MessageExt) int {
	if len(msgs) == 0 || msgs[0] == nil || msgs[0].Queue == nil {
		return 0
	}
	q := *msgs[0].Queue
	b.mu.Lock()
	st, ok := b.queues[q]
	if !ok {
		// 第一批的第一条就是队列里最早的消息，说明消费组在这个队列上原本没有进度、是从头读的。
		// 库里同一个队列前后两批各在一个协程里跑，这里默认先拉回来的那批先到；偶尔乱序时会把这一批判成“有进度”，
		// 结果只是多显示一段积压，不会少显示
		min, max := queueRange(msgs[0])
		st = &queueBacklog{head: max, skip: msgs[0].QueueOffset == min && time.Since(b.started) < startupGrace}
		b.queues[q] = st
	}
	b.mu.Unlock()
	if !st.skip {
		return 0
	}
	until := b.since.UnixMilli()
	for i, m := range msgs {
		if m == nil || m.QueueOffset >= st.head || m.StoreTimestamp >= until {
			return i
		}
	}
	return len(msgs)
}

// queueRange 从库附在消息上的属性里取出队列的最小、最大位点，取不出时两个都是 -1。
func queueRange(m *primitive.MessageExt) (min, max int64) {
	var err error
	if min, err = strconv.ParseInt(m.GetProperty(primitive.PropertyMinOffset), 10, 64); err != nil {
		return -1, -1
	}
	if max, err = strconv.ParseInt(m.GetProperty(primitive.PropertyMaxOffset), 10, 64); err != nil {
		return -1, -1
	}
	return min, max
}
