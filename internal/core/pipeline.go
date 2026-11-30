package core

import (
	"context"
	"math"
	"sync"
	"sync/atomic"
	"time"
)

const (
	defaultQueueSize = 16384 // 接收队列的容量，满了就丢弃并计数，绝不阻塞网络协程
	maxBatch         = 4096  // 一次最多连续处理多少条消息后释放锁
)

// PipelineStats 是接入管道的运行数据，发给界面显示。
type PipelineStats struct {
	Received  uint64  `json:"received"`  // 进入管道的消息数
	Filtered  uint64  `json:"filtered"`  // 被采集过滤丢弃的消息数
	QueueDrop uint64  `json:"queueDrop"` // 队列已满而丢弃的消息数
	Rate      float64 `json:"rate"`      // 最近一秒的接收速率，条/秒
}

// Pipeline 是一条连接的接入管道：适配器把消息塞进队列，一个后台协程批量取出，
// 依次做采集过滤、主题树计数和公平存储，录制开着的话再写进录制文件。
type Pipeline struct {
	queue        chan *Envelope
	tree         *Tree
	store        *Store
	filter       atomic.Pointer[compiledFilter]
	ratesOn      atomic.Bool                // 是否计算各主题的频率；关着时每秒不去扫活跃的节点
	latencyField atomic.Pointer[string]     // 从载荷的哪个字段取发送时间来算延迟；没有设置时不算
	trans        atomic.Pointer[Translator] // 字段翻译规则；没有规则时不算，不解析载荷
	recorder     atomic.Pointer[Recorder]   // 消息录制器，没在录制时为空

	mu        sync.RWMutex
	received  atomic.Uint64
	filtered  atomic.Uint64
	queueDrop atomic.Uint64
	rate      atomic.Uint64 // float64 的位表示，避免读取时撕裂数据
	batch     atomic.Uint64 // 批次号，每处理完一批加一

	cancel context.CancelFunc
	wg     sync.WaitGroup
}

// NewPipeline 按存储设置创建接入管道。
func NewPipeline(cfg StoreConfig) *Pipeline {
	return &Pipeline{
		queue: make(chan *Envelope, defaultQueueSize),
		tree:  NewTree(),
		store: NewStore(cfg),
	}
}

// Push 把一条消息放进队列，在适配器的网络协程里调用，不会阻塞。
// 队列已满时丢弃并计数，返回 false；这时接收速率已经超出处理能力，宁可丢也不能拖住网络协程。
// 本程序自己发出去的消息（env.Out）也走这里进主题树和历史，但不算进接收速率和收到的总数。
func (p *Pipeline) Push(env *Envelope) bool {
	if !env.Out {
		p.received.Add(1)
	}
	select {
	case p.queue <- env:
		return true
	default:
		p.queueDrop.Add(1)
		return false
	}
}

// Start 启动后台协程，开始处理队列里的消息。
func (p *Pipeline) Start() {
	ctx, cancel := context.WithCancel(context.Background())
	p.cancel = cancel
	p.wg.Add(2)
	go p.run(ctx)
	go p.ticker(ctx)
}

// Stop 停止后台协程并等待它们退出。
func (p *Pipeline) Stop() {
	if p.cancel != nil {
		p.cancel()
	}
	p.wg.Wait()
}

func (p *Pipeline) run(ctx context.Context) {
	defer p.wg.Done()
	for {
		select {
		case env := <-p.queue:
			p.mu.Lock()
			p.process(env)
			n := 1
		drain:
			for n < maxBatch {
				select {
				case e := <-p.queue:
					p.process(e)
					n++
				default:
					break drain
				}
			}
			p.mu.Unlock()
			p.batch.Add(1)
		case <-ctx.Done():
			return
		}
	}
}

// process 处理一条消息。调用方已经持有写锁。
func (p *Pipeline) process(env *Envelope) {
	if p.filter.Load().Drop(env) {
		p.filtered.Add(1)
		return
	}
	preview, format := summarize(env.Payload)
	if env.Binary {
		format = "binary"
	}
	// 配了翻译规则才解析载荷。翻译出来的文字跟着消息进历史，之后显示、录制、导出都直接用，不用再算一遍
	if tr := p.trans.Load(); tr != nil {
		env.Trans = tr.Translate(env.Addr, env.Payload)
	}
	// 流水号要先于主题树分配：树上的节点要记下名下最新一条消息的流水号，界面用它取内容和变化摘要
	seq := p.store.NextSeq()
	leaf := p.tree.Add(env.Addr, env.Retain, len(env.Payload), preview, env.Trans, env.RecvAt, seq)
	// 没有配置发送时间的字段就不解析载荷，延迟这项不花任何代价
	latency := int64(-1)
	if field := p.latencyField.Load(); field != nil {
		latency = LatencyMillis(env.Payload, *field, env.RecvAt)
	}
	p.store.Add(env, leaf, seq, preview, format, latency)
	// 录制开着才把消息交给录制器。录制器有自己的协程和队列，这里只是把消息放进队列，不等写盘
	if rec := p.recorder.Load(); rec != nil {
		dir := RecordIn
		if env.Out {
			dir = RecordOut
		}
		rec.Offer(&RecordItem{Env: env, Seq: seq, Latency: latency, Dir: dir})
	}
}

// ticker 每秒结束一个统计周期，更新各节点的速率和整条连接的接收速率。
func (p *Pipeline) ticker(ctx context.Context) {
	defer p.wg.Done()
	t := time.NewTicker(time.Second)
	defer t.Stop()
	var base uint64
	for {
		select {
		case <-t.C:
			p.mu.Lock()
			// 频率统计关着时不算：这一步每秒要过一遍所有活跃的节点，主题多、消息密时是笔不小的开销
			if p.ratesOn.Load() {
				p.tree.Tick(1)
			}
			p.mu.Unlock()
			cur := p.received.Load()
			p.rate.Store(math.Float64bits(float64(cur - base)))
			base = cur
		case <-ctx.Done():
			return
		}
	}
}

// Read 在只读锁的保护下访问主题树和存储，供界面查询。
func (p *Pipeline) Read(fn func(tree *Tree, store *Store)) {
	p.mu.RLock()
	defer p.mu.RUnlock()
	fn(p.tree, p.store)
}

// Write 在写锁的保护下修改主题树和存储，供界面执行清空这类操作。
func (p *Pipeline) Write(fn func(tree *Tree, store *Store)) {
	p.mu.Lock()
	defer p.mu.Unlock()
	fn(p.tree, p.store)
}

// SetRates 打开或关闭各主题的频率统计。打开时先把速率基准对齐到当前，
// 这样第一个统计周期算出来的速率不会把关着期间的消息都算进去。
func (p *Pipeline) SetRates(on bool) {
	p.ratesOn.Store(on)
	if on {
		p.mu.Lock()
		p.tree.SyncRates()
		p.mu.Unlock()
	}
}

// RatesOn 返回各主题的频率统计是否开着。
func (p *Pipeline) RatesOn() bool {
	return p.ratesOn.Load()
}

// SetLatencyField 设置从载荷的哪个字段取发送时间来算延迟，为空表示不算。
func (p *Pipeline) SetLatencyField(field string) {
	if field == "" {
		p.latencyField.Store(nil)
		return
	}
	p.latencyField.Store(&field)
}

// SetMappings 换上或撤掉字段翻译规则，立即生效，并且把已经在历史里的消息按新规则重新翻译一遍：
// 改完规则，列表里原来的消息马上就带着翻译，不用等新消息进来。
// 翻译要逐条解析载荷，是整个操作里最慢的部分，所以先在只读锁下面把消息收集起来、到锁外面去算，最后只在写锁下面写回结果，
// 不耽误后台往主题树和历史里写新消息。
func (p *Pipeline) SetMappings(rules []FieldMapping) {
	tr := CompileMappings(rules)
	type item struct {
		st    *Stored
		trans string
	}
	var items []item
	var seen uint64 // 收集时最大的流水号
	p.mu.RLock()
	for _, st := range p.store.bySeq {
		items = append(items, item{st: st})
		if st.Seq > seen {
			seen = st.Seq
		}
	}
	p.mu.RUnlock()
	if !tr.Empty() {
		for i := range items {
			items[i].trans = tr.Translate(items[i].st.Topic, items[i].st.Payload)
		}
	}
	p.mu.Lock()
	if tr.Empty() {
		p.trans.Store(nil)
	} else {
		p.trans.Store(tr)
	}
	for _, it := range items {
		it.st.Trans = it.trans
	}
	// 收集完到现在之间新进来的消息是按旧规则（或者没规则）翻译的，补上
	for seq, st := range p.store.bySeq {
		if seq > seen {
			st.Trans = tr.Translate(st.Topic, st.Payload)
		}
	}
	// 主题树上各个节点名下最新一条消息的翻译跟着换。父节点是通过指针指到那条消息所在的末级节点的，不用单独改
	for _, r := range p.store.topics {
		if r.count > 0 {
			r.node.Trans = r.at(r.count - 1).Trans
		}
	}
	p.mu.Unlock()
}

// SetRecorder 换上或撤掉消息录制器，rec 为空表示停止往录制器里送消息。
// 旧录制器的收尾由调用方负责，这里只换指针。
func (p *Pipeline) SetRecorder(rec *Recorder) {
	p.recorder.Store(rec)
}

// SetFilter 更新采集过滤条件，立即生效。
func (p *Pipeline) SetFilter(f *CaptureFilter) {
	p.filter.Store(f.Compile())
}

// FilterProblem 返回当前采集过滤里写错的项，没有问题时返回空串。
func (p *Pipeline) FilterProblem() string {
	return p.filter.Load().Problem()
}

// Stats 返回接入管道的运行数据。
func (p *Pipeline) Stats() PipelineStats {
	return PipelineStats{
		Received:  p.received.Load(),
		Filtered:  p.filtered.Load(),
		QueueDrop: p.queueDrop.Load(),
		Rate:      math.Float64frombits(p.rate.Load()),
	}
}

// Batch 返回批次号，界面用它判断有没有新消息需要拉取。
func (p *Pipeline) Batch() uint64 {
	return p.batch.Load()
}
