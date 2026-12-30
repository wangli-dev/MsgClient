package core

import (
	"container/heap"
	"sort"
	"time"
)

// StoreConfig 是一条连接的历史消息存储设置。
type StoreConfig struct {
	MaxMsgs     int   `json:"maxMsgs"`     // 总预算（条），主题太多时可以自动上调到 HardMaxMsgs
	HardMaxMsgs int   `json:"hardMaxMsgs"` // 条数预算的硬上限
	MaxBytes    int64 `json:"maxBytes"`    // 总预算（字节），严格遵守
	Reserve     int   `json:"reserve"`     // 每个主题的保底条数
	PerTopicMax int   `json:"perTopicMax"` // 每个主题的上限条数
	MaxPayload  int   `json:"maxPayload"`  // 单条载荷保留的最大字节数，超出只留前一段
	RecentSize  int   `json:"recentSize"`  // “最近消息”全局列表的长度
	MaxTopics   int   `json:"maxTopics"`   // 保留历史的最大主题数；超了放掉最久没消息的那环（长连接内存不一直涨）
}

// DefaultStoreConfig 返回默认的存储设置。
// 2026-12-28 用户：每个主题的历史消息数量有点少，可以考虑缓存清理——每主题上限从 2000 提到 10000、
// 总预算从 10000 条提到 20000 条（字节预算仍 32MB 兜底，旧的仍由超预算淘汰和 MaxTopics 清理）。
func DefaultStoreConfig() StoreConfig {
	return StoreConfig{
		MaxMsgs:     20000,
		HardMaxMsgs: 60000,
		MaxBytes:    32 << 20,
		Reserve:     20,
		PerTopicMax: 10000,
		MaxPayload:  256 << 10,
		RecentSize:  2000,
		MaxTopics:   20000,
	}
}

// Normalize 把零值和不合法的取值修正为默认值，并保证各上限之间的大小关系。
func (c *StoreConfig) Normalize() {
	d := DefaultStoreConfig()
	if c.MaxMsgs <= 0 {
		c.MaxMsgs = d.MaxMsgs
	}
	// 硬上限没填时先补默认的硬上限；不能直接按 MaxMsgs*4 算，否则零值配置会得到 80000 而不是默认的 60000
	if c.HardMaxMsgs <= 0 {
		c.HardMaxMsgs = d.HardMaxMsgs
	}
	if c.HardMaxMsgs < c.MaxMsgs {
		c.HardMaxMsgs = c.MaxMsgs * 4
		if c.HardMaxMsgs < d.HardMaxMsgs {
			c.HardMaxMsgs = d.HardMaxMsgs
		}
	}
	if c.MaxBytes <= 0 {
		c.MaxBytes = d.MaxBytes
	}
	if c.Reserve <= 0 {
		c.Reserve = d.Reserve
	}
	if c.PerTopicMax <= 0 {
		c.PerTopicMax = d.PerTopicMax
	}
	// 每主题上限不能低于保底，否则保底的名额放不下；也不能高于条数预算的硬上限。
	// 补默认值要放在保底之后、这两条约束之前：否则 0 会被直接抬到保底数，上限就只剩保底那么大。
	if c.PerTopicMax < c.Reserve {
		c.PerTopicMax = c.Reserve
	}
	if c.PerTopicMax > c.HardMaxMsgs {
		c.PerTopicMax = c.HardMaxMsgs
	}
	if c.MaxPayload <= 0 {
		c.MaxPayload = d.MaxPayload
	}
	if c.MaxPayload > 1<<30 {
		c.MaxPayload = 1 << 30
	}
	if c.RecentSize <= 0 {
		c.RecentSize = d.RecentSize
	}
	if c.MaxTopics <= 0 {
		c.MaxTopics = d.MaxTopics
	}
}

// Stored 是存进历史的一条消息。
type Stored struct {
	Seq       uint64    // 存储内的流水号，单调递增，界面用它来增量拉取
	Topic     string    // 完整地址
	Key       string    // 消息的键，协议有这个概念时才有
	RecvAt    time.Time // 到达时间
	QoS       byte
	Retain    bool
	Size      int    // 载荷的原始字节数
	Payload   []byte // 实际保留的载荷，可能被截断
	Truncated bool   // 载荷是否被截断
	Binary    bool   // 发送方是否声明为二进制数据
	Out       bool   // 是不是本程序发出去的消息
	Format    string // 粗略判断的格式：json、xml、text、binary
	Trans     string // 按翻译规则得出的文字，例如“设备状态: 运行”；没有时为空

	refs int // 还被几个环形缓冲区引用，归零时从流水号索引里移除
}

// StoreStats 是存储的使用情况，发给界面显示。
type StoreStats struct {
	UsedMsgs    int64  `json:"usedMsgs"`
	UsedBytes   int64  `json:"usedBytes"`
	BudgetMsgs  int    `json:"budgetMsgs"`
	HardMaxMsgs int    `json:"hardMaxMsgs"`
	MaxBytes    int64  `json:"maxBytes"`
	Topics      int    `json:"topics"`
	Raised      bool   `json:"raised"`    // 条数预算是否已被自动上调
	ByteDrops   uint64 `json:"byteDrops"` // 因字节预算不足而没能进入历史的消息数
	RecentKept  int    `json:"recentKept"`
}

// Store 是一条连接的历史消息存储，按“保底 + 共享池”在各主题之间公平分配名额。
//
// 规则：
//   - 每个主题保底保留最近 Reserve 条，别的主题抢不走。
//   - 活跃主题可以从共享池继续扩容，最多到 PerTopicMax 条；共享池不够时从占得最多的主题那里收。
//   - 环形替换只在主题内部进行，高频主题只淘汰自己的旧消息。
//   - 条数预算是软的：主题多到保底放不下时自动上调，到 HardMaxMsgs 后新主题只保证保留最新一条。
//   - 字节预算是硬的：字节用尽时先从占字节最多的主题那里腾，腾不出来就只替换自己的旧消息或放弃入库。
type Store struct {
	// OnEvict 淘汰一个主题环后通知外面同步主题树（Pipeline 设置）。Store 自己不碰树。
	OnEvict func(*Node)

	cfg    StoreConfig
	budget int // 当前生效的条数预算

	usedMsgs  int64
	usedBytes int64
	seq       uint64
	byteDrops uint64
	raised    bool

	topics  map[uint64]*topicRing
	limits  limitHeap
	buckets map[int]map[*topicRing]struct{} // 按占用字节数的量级分组，找“占字节最多的主题”时用

	bySeq   map[uint64]*Stored
	recent  []*Stored
	recHead int
	recLen  int
}

// topicRing 是一个主题的环形缓冲区。
type topicRing struct {
	node    *Node
	base    int // 保底条数
	limit   int // 当前允许保留的上限
	buf     []*Stored
	head    int // 最旧一条的位置
	count   int
	bytes   int64
	bucket  int // 当前所在的字节量级分组
	heapIdx int // 在上限堆里的位置
}

// limitHeap 是按上限排列的大顶堆，用来找“占得最多的主题”。
type limitHeap struct {
	items []*topicRing
}

func (h *limitHeap) Len() int { return len(h.items) }
func (h *limitHeap) Less(i, j int) bool {
	return h.items[i].limit > h.items[j].limit
}
func (h *limitHeap) Swap(i, j int) {
	a, b := h.items[i], h.items[j]
	h.items[i], h.items[j] = b, a
	a.heapIdx, b.heapIdx = j, i
}
func (h *limitHeap) Push(x any) {
	r := x.(*topicRing)
	r.heapIdx = len(h.items)
	h.items = append(h.items, r)
}
func (h *limitHeap) Pop() any {
	n := len(h.items)
	r := h.items[n-1]
	h.items[n-1] = nil
	h.items = h.items[:n-1]
	return r
}

// NewStore 按给定的设置创建历史存储。
func NewStore(cfg StoreConfig) *Store {
	cfg.Normalize()
	s := &Store{
		cfg:     cfg,
		budget:  cfg.MaxMsgs,
		topics:  make(map[uint64]*topicRing),
		buckets: make(map[int]map[*topicRing]struct{}),
		bySeq:   make(map[uint64]*Stored),
	}
	heap.Init(&s.limits)
	if cfg.RecentSize > 0 {
		s.recent = make([]*Stored, cfg.RecentSize)
	}
	return s
}

// Config 返回生效的存储设置。
func (s *Store) Config() StoreConfig {
	return s.cfg
}

// bucketKey 把字节数映射到量级分组，同一组内的主题占用相差不到两倍。
func bucketKey(b int64) int {
	k := 0
	for b > 0 {
		b >>= 1
		k++
	}
	return k
}

// setBucket 把主题移到与它当前占用量对应的分组。
func (s *Store) setBucket(r *topicRing, k int) {
	if r.bucket == k {
		return
	}
	if old := s.buckets[r.bucket]; old != nil {
		delete(old, r)
	}
	r.bucket = k
	set := s.buckets[k]
	if set == nil {
		set = make(map[*topicRing]struct{})
		s.buckets[k] = set
	}
	set[r] = struct{}{}
}

// addBytes 记录一个主题增加的占用字节。
func (s *Store) addBytes(r *topicRing, n int64) {
	r.bytes += n
	s.usedBytes += n
	s.setBucket(r, bucketKey(r.bytes))
}

// release 把一条消息的引用数减一，没人引用时从流水号索引里移除。
func (s *Store) release(st *Stored) {
	st.refs--
	if st.refs <= 0 {
		delete(s.bySeq, st.Seq)
	}
}

// dropOldest 淘汰一个主题最旧的一条消息。
func (s *Store) dropOldest(r *topicRing) {
	st := r.buf[r.head]
	r.buf[r.head] = nil
	r.head = (r.head + 1) % len(r.buf)
	r.count--
	s.addBytes(r, -int64(len(st.Payload)))
	s.usedMsgs--
	s.release(st)
}

// append 往一个主题的环形缓冲区末尾放入一条消息，调用方要保证还有空位。
func (s *Store) append(r *topicRing, st *Stored) {
	if r.count == len(r.buf) {
		nb := make([]*Stored, r.limit)
		for i := 0; i < r.count; i++ {
			nb[i] = r.buf[(r.head+i)%len(r.buf)]
		}
		r.buf = nb
		r.head = 0
	}
	r.buf[(r.head+r.count)%len(r.buf)] = st
	r.count++
	s.addBytes(r, int64(len(st.Payload)))
	s.usedMsgs++
	st.refs++
}

// newRing 为第一次收到消息的主题建立环形缓冲区。
func (s *Store) newRing(leaf *Node) *topicRing {
	base := s.cfg.Reserve
	if s.usedMsgs >= int64(s.budget) {
		if s.budget < s.cfg.HardMaxMsgs {
			// 保底名额放不下了：先把预算往上调，不动已有主题的历史
			s.budget += s.cfg.Reserve
			if s.budget > s.cfg.HardMaxMsgs {
				s.budget = s.cfg.HardMaxMsgs
			}
			s.raised = true
		} else {
			// 预算已经到顶：新主题只保证保留最新一条
			base = 1
		}
	}
	r := &topicRing{node: leaf, base: base, limit: base}
	s.topics[leaf.ID] = r
	heap.Push(&s.limits, r)
	// 主题数有上限：长连接跑久了只增不减的主题环是内存一直涨的来源之一，超了放掉最冷的那环
	if len(s.topics) > s.cfg.MaxTopics {
		s.evictColdest(r)
	}
	return r
}

// evictColdest 把最久没收到消息的主题整环放掉：消息释放、名额和字节归还。
// 树节点留着（结构还在），下次再收到消息会重建环。exclude 是刚建的新环，不动它。
func (s *Store) evictColdest(exclude *topicRing) {
	// 先放空环（第一条被字节预算丢掉的环没有历史，放着只占地图和堆），再放最冷的有消息的环
	var victim *topicRing
	oldest := ^uint64(0)
	for _, r := range s.topics {
		if r == exclude {
			continue
		}
		if r.count == 0 {
			victim = r
			break
		}
		if seq := r.at(r.count - 1).Seq; seq < oldest {
			oldest = seq
			victim = r
		}
	}
	if victim == nil {
		return
	}
	// 树同步交给回调（Pipeline 拥有树和存储两边）：Store 不直接改树，免得和 tree.Add 的顺序打架
	if s.OnEvict != nil && victim.node != nil {
		s.OnEvict(victim.node)
	}
	for victim.count > 0 {
		s.dropOldest(victim)
	}
	heap.Remove(&s.limits, victim.heapIdx)
	delete(s.topics, victim.node.ID)
	if set := s.buckets[victim.bucket]; set != nil {
		delete(set, victim)
		if len(set) == 0 {
			delete(s.buckets, victim.bucket)
		}
	}
}

// richest 返回占得最多、且高于保底的主题。排除 exclude 自己；没有可让名额的主题时返回 nil。
func (s *Store) richest(exclude *topicRing) *topicRing {
	if s.limits.Len() == 0 {
		return nil
	}
	top := s.limits.items[0]
	if top == exclude || top.limit <= top.base {
		return nil
	}
	return top
}

// takeSlot 为一个已满的主题争取一个新名额：预算还有余量就直接用，否则从占得最多的主题那里收一个。
func (s *Store) takeSlot(r *topicRing) bool {
	if s.usedMsgs < int64(s.budget) {
		return true
	}
	v := s.richest(r)
	if v == nil {
		return false
	}
	v.limit--
	if v.count > v.limit {
		s.dropOldest(v)
	}
	heap.Fix(&s.limits, v.heapIdx)
	return true
}

// richestBytes 返回占字节最多、且高于保底的主题，排除 exclude 自己；找不到返回 nil。
func (s *Store) richestBytes(exclude *topicRing) *topicRing {
	best := -1
	for k := range s.buckets {
		if k > best {
			best = k
		}
	}
	for k := best; k > 0; k-- {
		set := s.buckets[k]
		if len(set) == 0 {
			continue
		}
		for r := range set {
			if r != exclude && r.count > r.base {
				return r
			}
		}
	}
	return nil
}

// freeBytes 从占字节最多的主题那里腾空间，直到空余字节不少于 need。need 不大于 0 时直接返回 true。
func (s *Store) freeBytes(exclude *topicRing, need int64) bool {
	for s.cfg.MaxBytes-s.usedBytes < need {
		v := s.richestBytes(exclude)
		if v == nil {
			return false
		}
		s.dropOldest(v)
	}
	return true
}

// overwriteOrSkip 在拿不到新名额时处理一条消息：主题里已有消息就替换自己最旧的一条，否则放弃入库。
// 返回消息是否进了历史。
func (s *Store) overwriteOrSkip(r *topicRing, st *Stored) bool {
	if r.count == 0 {
		s.byteDrops++
		return false
	}
	old := int64(len(r.buf[r.head].Payload))
	if !s.freeBytes(r, int64(len(st.Payload))-old) {
		s.byteDrops++
		return false
	}
	s.dropOldest(r)
	s.append(r, st)
	return true
}

// push 把一条消息放进某个主题的环形缓冲区，按保底和共享池的规则决定是扩容、替换还是放弃。
// 返回消息是否进了该主题的历史。
func (s *Store) push(r *topicRing, st *Stored) bool {
	want := int64(len(st.Payload))
	if s.usedBytes+want > s.cfg.MaxBytes && !s.freeBytes(r, want) {
		return s.overwriteOrSkip(r, st)
	}
	if r.count >= r.limit {
		if r.limit >= s.cfg.PerTopicMax || !s.takeSlot(r) {
			return s.overwriteOrSkip(r, st)
		}
		r.limit++
		heap.Fix(&s.limits, r.heapIdx)
	}
	s.append(r, st)
	return true
}

// pushRecent 把一条消息放进“最近消息”全局列表。
func (s *Store) pushRecent(st *Stored) {
	if len(s.recent) == 0 {
		return
	}
	if s.recLen == len(s.recent) {
		s.release(s.recent[s.recHead])
		s.recent[s.recHead] = nil
		s.recHead = (s.recHead + 1) % len(s.recent)
		s.recLen--
	}
	s.recent[(s.recHead+s.recLen)%len(s.recent)] = st
	s.recLen++
	st.refs++
}

// NextSeq 分配下一个流水号。接入管道先取流水号再更新主题树，这样树上的节点能记下最新一条消息的流水号。
func (s *Store) NextSeq() uint64 {
	s.seq++
	return s.seq
}

// SkipTo 把流水号的分配进度抬到 seq（之后的编号都大于它）。装入本地历史时用：
// 装进来的消息沿用文件里的编号，之后新收到的消息要从它后面接着编，不能和它们撞号。
func (s *Store) SkipTo(seq uint64) {
	if seq > s.seq {
		s.seq = seq
	}
}

// Seq 返回现在分配到的流水号。
func (s *Store) Seq() uint64 { return s.seq }

// Add 把一条消息写入历史。leaf 是它在主题树里的末级节点，seq 是事先用 NextSeq 取好的流水号，
// preview 和 format 是预先算好的缩略内容和格式。
// 因字节预算不足没能进入主题历史的消息，仍可能出现在“最近消息”列表里。
func (s *Store) Add(env *Envelope, leaf *Node, seq uint64, format string) {
	r := s.topics[leaf.ID]
	if r == nil {
		r = s.newRing(leaf)
	}
	payload := env.Payload
	truncated := false
	if len(payload) > s.cfg.MaxPayload {
		// 截断时拷贝前一段，避免为了保留几个字节而占住整个大载荷
		payload = append(make([]byte, 0, s.cfg.MaxPayload), payload[:s.cfg.MaxPayload]...)
		truncated = true
	}
	st := &Stored{
		Seq: seq, Topic: env.Addr, Key: env.Key, RecvAt: env.RecvAt, QoS: env.QoS, Retain: env.Retain,
		Size: len(env.Payload), Payload: payload, Truncated: truncated, Binary: env.Binary, Out: env.Out,
		Format: format, Trans: env.Trans,
	}
	s.push(r, st)
	s.pushRecent(st)
	if st.refs > 0 {
		s.bySeq[st.Seq] = st
	}
}

// prepend 把一条消息插到主题环形缓冲区的最前面（最旧的一头）。调用方已经确认还有名额和字节。
func (s *Store) prepend(r *topicRing, st *Stored) {
	if r.count == len(r.buf) {
		nb := make([]*Stored, r.limit)
		for i := 0; i < r.count; i++ {
			nb[i] = r.buf[(r.head+i)%len(r.buf)]
		}
		r.buf = nb
		r.head = 0
	}
	r.head = (r.head - 1 + len(r.buf)) % len(r.buf)
	r.buf[r.head] = st
	r.count++
	s.addBytes(r, int64(len(st.Payload)))
	s.usedMsgs++
	st.refs++
}

// prependRecent 把一条历史消息插到“最近消息”列表的最前面；列表已经满了就不放（保留的总是较新的那些）。
func (s *Store) prependRecent(st *Stored) {
	if len(s.recent) == 0 || s.recLen >= len(s.recent) {
		return
	}
	s.recHead = (s.recHead - 1 + len(s.recent)) % len(s.recent)
	s.recent[s.recHead] = st
	s.recLen++
	st.refs++
}

// PrependHistory 把一条以前会话的历史消息装进存储：它的流水号比当前会话的都小，插在主题缓冲的最旧一头。
// 它不挤占当前会话已经收到的消息：条数预算、每主题上限或字节预算不够时不收（返回 false），留给消息列表从日志里按需读。
// 调用方按从新到旧的顺序装，这样名额不够时留下的是离现在最近的那一批；调用方要已经持有写锁。
func (s *Store) PrependHistory(env *Envelope, leaf *Node, seq uint64, format string) bool {
	if leaf == nil || env == nil {
		return false
	}
	if s.usedMsgs >= int64(s.budget) || s.usedBytes >= s.cfg.MaxBytes {
		return false
	}
	r := s.topics[leaf.ID]
	if r == nil {
		r = s.newRing(leaf)
	}
	payload := env.Payload
	truncated := false
	if len(payload) > s.cfg.MaxPayload {
		payload = append(make([]byte, 0, s.cfg.MaxPayload), payload[:s.cfg.MaxPayload]...)
		truncated = true
	}
	if s.usedBytes+int64(len(payload)) > s.cfg.MaxBytes {
		return false
	}
	if r.count >= r.limit {
		if r.limit >= s.cfg.PerTopicMax || s.usedMsgs >= int64(s.budget) {
			return false
		}
		r.limit++
		heap.Fix(&s.limits, r.heapIdx)
	}
	st := &Stored{
		Seq: seq, Topic: env.Addr, Key: env.Key, RecvAt: env.RecvAt, QoS: env.QoS, Retain: env.Retain,
		Size: len(env.Payload), Payload: payload, Truncated: truncated, Binary: env.Binary, Out: env.Out,
		Format: format, Trans: env.Trans,
	}
	s.prepend(r, st)
	s.prependRecent(st)
	if st.refs > 0 {
		s.bySeq[st.Seq] = st
	}
	return true
}

// Latest 返回若干节点名下历史里最新的一条消息，没有消息时返回 nil。nodeIDs 是末级节点的编号。
// 只比较每个主题的最后一条，主题再多也很快。调用方要已经持有读锁。
func (s *Store) Latest(nodeIDs []uint64) *Stored {
	var best *Stored
	for _, id := range nodeIDs {
		if r := s.topics[id]; r != nil && r.count > 0 {
			if st := r.at(r.count - 1); best == nil || st.Seq > best.Seq {
				best = st
			}
		}
	}
	return best
}

// LatestOf 返回“最近消息”列表里最新的一条，也就是整条连接收到的最新消息；没有消息时返回 nil。
// 调用方要已经持有读锁。
func (s *Store) LatestOf() *Stored {
	if s.recLen == 0 {
		return nil
	}
	return s.recent[(s.recHead+s.recLen-1)%len(s.recent)]
}

// Discard 丢掉若干主题的全部历史，它们占的条数和字节数随之归还。nodeIDs 是末级节点的编号。
// 调用方要已经持有写锁。
func (s *Store) Discard(nodeIDs []uint64) {
	gone := make(map[*Stored]bool)
	rings := 0
	for _, id := range nodeIDs {
		r := s.topics[id]
		if r == nil {
			continue
		}
		delete(s.topics, id)
		rings++
		for i := 0; i < r.count; i++ {
			st := r.at(i)
			gone[st] = true
			s.addBytes(r, -int64(len(st.Payload)))
			s.release(st)
		}
		s.usedMsgs -= int64(r.count)
		if old := s.buckets[r.bucket]; old != nil {
			delete(old, r)
		}
		r.buf, r.count, r.head = nil, 0, 0
	}
	if rings == 0 {
		return
	}
	// 被丢掉的消息也不再出现在“最近消息”列表里。先挑到另一个切片里：
	// 环形缓冲区的读位置和写位置可能绕回开头，就地压缩会盖掉还没读到的消息
	kept := make([]*Stored, 0, s.recLen)
	for i := 0; i < s.recLen; i++ {
		st := s.recent[(s.recHead+i)%len(s.recent)]
		if gone[st] {
			s.release(st)
		} else {
			kept = append(kept, st)
		}
	}
	clear(s.recent)
	for i, st := range kept {
		s.recent[i] = st
	}
	s.recHead, s.recLen = 0, len(kept)
	// 上限堆里还有这些主题，整个重建一次
	s.limits.items = s.limits.items[:0]
	for _, r := range s.topics {
		r.heapIdx = len(s.limits.items)
		s.limits.items = append(s.limits.items, r)
	}
	heap.Init(&s.limits)
}

// ring 按末级节点编号取主题的环形缓冲区，没有返回 nil。
func (s *Store) ring(nodeID uint64) *topicRing {
	return s.topics[nodeID]
}

// seqHeap 是按流水号排列的小顶堆，堆顶是已经选中的消息里最旧的一条。
type seqHeap struct {
	items []*Stored
}

func (h *seqHeap) Len() int           { return len(h.items) }
func (h *seqHeap) Less(i, j int) bool { return h.items[i].Seq < h.items[j].Seq }
func (h *seqHeap) Swap(i, j int)      { h.items[i], h.items[j] = h.items[j], h.items[i] }
func (h *seqHeap) Push(x any)         { h.items = append(h.items, x.(*Stored)) }
func (h *seqHeap) Pop() any {
	n := len(h.items)
	x := h.items[n-1]
	h.items[n-1] = nil
	h.items = h.items[:n-1]
	return x
}

// at 返回环形缓冲区里第 i 条消息。i 从 0（最旧）数到 count-1（最新）。
func (r *topicRing) at(i int) *Stored {
	return r.buf[(r.head+i)%len(r.buf)]
}

// Newest 返回若干节点名下历史里最新的最多 limit 条，按流水号从旧到新。nodeIDs 是末级节点的编号。
// 主题多、历史长时代价也只和 limit 成正比：每个主题从最新往旧走，遇到已经排不进前 limit 名的就停。
// 调用方要已经持有读锁。
func (s *Store) Newest(nodeIDs []uint64, limit int) []*Stored {
	if limit <= 0 {
		return nil
	}
	h := &seqHeap{}
	for _, id := range nodeIDs {
		r := s.topics[id]
		if r == nil {
			continue
		}
		for i := r.count - 1; i >= 0; i-- {
			st := r.at(i)
			if h.Len() == limit && h.items[0].Seq >= st.Seq {
				break // 这个主题更早的消息都排不进来了
			}
			heap.Push(h, st)
			if h.Len() > limit {
				heap.Pop(h)
			}
		}
	}
	out := make([]*Stored, h.Len())
	for i := range out {
		out[i] = heap.Pop(h).(*Stored) // 小顶堆依次弹出最旧的，所以结果从旧到新
	}
	return out
}

// BeforeMany 返回若干节点名下历史里流水号小于 beforeSeq 的消息，按流水号从旧到新，最多 limit 条。
// 用来在消息列表里往更早的方向翻页：返回的是紧挨着 beforeSeq 的那一批（其中最新的 limit 条），
// 调用方接着用返回结果里第一条的流水号继续往前翻，不会漏掉中间的。调用方要已经持有读锁。
func (s *Store) BeforeMany(nodeIDs []uint64, beforeSeq uint64, limit int) []*Stored {
	if limit <= 0 || beforeSeq == 0 {
		return nil
	}
	h := &seqHeap{}
	for _, id := range nodeIDs {
		r := s.topics[id]
		if r == nil {
			continue
		}
		// 从新往旧扫，只收流水号小于 beforeSeq 的；堆里攒够 limit 条且堆顶都不比当前这条新时，更早的排不进来
		for i := r.count - 1; i >= 0; i-- {
			st := r.at(i)
			if st.Seq >= beforeSeq {
				continue
			}
			if h.Len() == limit && h.items[0].Seq >= st.Seq {
				break
			}
			heap.Push(h, st)
			if h.Len() > limit {
				heap.Pop(h)
			}
		}
	}
	out := make([]*Stored, h.Len())
	for i := range out {
		out[i] = heap.Pop(h).(*Stored) // 小顶堆依次弹出最旧的，所以结果从旧到新
	}
	return out
}

// All 返回若干节点名下全部历史合并后的结果，按流水号从旧到新。nodeIDs 是末级节点的编号。
// 调用方要已经持有读锁。
func (s *Store) All(nodeIDs []uint64) []*Stored {
	n := 0
	for _, id := range nodeIDs {
		if r := s.topics[id]; r != nil {
			n += r.count
		}
	}
	out := make([]*Stored, 0, n)
	for _, id := range nodeIDs {
		r := s.topics[id]
		if r == nil {
			continue
		}
		for i := 0; i < r.count; i++ {
			out = append(out, r.at(i))
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Seq < out[j].Seq })
	return out
}

// List 返回一个主题最近的最多 limit 条历史，按时间从旧到新。
func (s *Store) List(nodeID uint64, limit int) []*Stored {
	r := s.topics[nodeID]
	if r == nil || limit <= 0 {
		return nil
	}
	n := r.count
	if n > limit {
		n = limit
	}
	out := make([]*Stored, n)
	for i := 0; i < n; i++ {
		out[i] = r.buf[(r.head+r.count-n+i)%len(r.buf)]
	}
	return out
}

// After 返回一个主题里流水号大于 afterSeq 的消息，按时间从旧到新，最多 limit 条。
// 消息太多时返回其中最早的 limit 条，调用方接着用最后一条的流水号继续拉取，不会漏掉中间的。
func (s *Store) After(nodeID uint64, afterSeq uint64, limit int) []*Stored {
	r := s.topics[nodeID]
	if r == nil || limit <= 0 {
		return nil
	}
	// 环形缓冲区里的流水号单调递增，二分找出第一条大于 afterSeq 的消息
	lo, hi := 0, r.count
	for lo < hi {
		mid := int(uint(lo+hi) >> 1)
		if r.buf[(r.head+mid)%len(r.buf)].Seq > afterSeq {
			hi = mid
		} else {
			lo = mid + 1
		}
	}
	n := r.count - lo
	if n > limit {
		n = limit
	}
	out := make([]*Stored, n)
	for i := 0; i < n; i++ {
		out[i] = r.buf[(r.head+lo+i)%len(r.buf)]
	}
	return out
}

// Prev 返回一条消息在它自己主题里的前一条，也就是同一个环形缓冲区里排在它前面的消息。
// 这是该主题最早的一条，或者这条消息已经不在主题的历史里时返回 nil。调用方要已经持有读锁。
func (s *Store) Prev(nodeID, seq uint64) *Stored {
	r := s.topics[nodeID]
	if r == nil || r.count == 0 {
		return nil
	}
	// 环形缓冲区里的流水号单调递增，二分找出这条消息的位置
	lo, hi := 0, r.count
	for lo < hi {
		mid := int(uint(lo+hi) >> 1)
		if r.at(mid).Seq < seq {
			lo = mid + 1
		} else {
			hi = mid
		}
	}
	if lo >= r.count || r.at(lo).Seq != seq || lo == 0 {
		return nil
	}
	return r.at(lo - 1)
}

// AfterMany 返回若干节点名下历史里流水号大于 afterSeq 的消息，按流水号从旧到新，最多 limit 条。
// 用来在界面上显示一个父主题及其所有下级的消息。消息太多时和 After 一样返回其中最早的 limit 条，
// 调用方接着用最后一条的流水号拉取，不会漏掉中间的。调用方要已经持有读锁。
func (s *Store) AfterMany(nodeIDs []uint64, afterSeq uint64, limit int) []*Stored {
	if limit <= 0 {
		return nil
	}
	var out []*Stored
	for _, id := range nodeIDs {
		out = append(out, s.After(id, afterSeq, limit)...)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Seq < out[j].Seq })
	if len(out) > limit {
		out = out[:limit]
	}
	return out
}

// Get 按流水号取一条消息，找不到返回 nil。
func (s *Store) Get(seq uint64) *Stored {
	return s.bySeq[seq]
}

// Snapshot 返回内存里现在存着的全部消息，按流水号从旧到新。打开本地保存时用它把已经收到的消息补写进文件。
// 调用方要已经持有读锁（或者写锁）。
func (s *Store) Snapshot() []*Stored {
	out := make([]*Stored, 0, len(s.bySeq))
	for _, r := range s.topics {
		for i := 0; i < r.count; i++ {
			out = append(out, r.at(i))
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Seq < out[j].Seq })
	return out
}

// Recent 返回“最近消息”全局列表里最新的最多 limit 条，按时间从旧到新。
func (s *Store) Recent(limit int) []*Stored {
	if len(s.recent) == 0 || limit <= 0 {
		return nil
	}
	n := s.recLen
	if n > limit {
		n = limit
	}
	out := make([]*Stored, n)
	for i := 0; i < n; i++ {
		out[i] = s.recent[(s.recHead+s.recLen-n+i)%len(s.recent)]
	}
	return out
}

// Stats 返回存储的使用情况。
func (s *Store) Stats() StoreStats {
	return StoreStats{
		UsedMsgs: s.usedMsgs, UsedBytes: s.usedBytes, BudgetMsgs: s.budget, HardMaxMsgs: s.cfg.HardMaxMsgs,
		MaxBytes: s.cfg.MaxBytes, Topics: len(s.topics), Raised: s.raised, ByteDrops: s.byteDrops, RecentKept: s.recLen,
	}
}

// Clear 清空全部历史消息。
func (s *Store) Clear() {
	s.topics = make(map[uint64]*topicRing)
	s.limits.items = nil
	s.buckets = make(map[int]map[*topicRing]struct{})
	s.bySeq = make(map[uint64]*Stored)
	s.usedMsgs, s.usedBytes = 0, 0
	s.raised = false
	for i := range s.recent {
		s.recent[i] = nil
	}
	s.recHead, s.recLen = 0, 0
	s.budget = s.cfg.MaxMsgs
}
