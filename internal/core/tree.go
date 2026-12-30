package core

import (
	"sort"
	"strings"
	"time"
)

// smallCut 是子节点从线性数组切换到哈希表的阈值。绝大多数节点的子节点很少，线性查找更快也更省内存。
const smallCut = 8

// Node 是主题树上的一个节点，对应地址中的一级。
type Node struct {
	ID     uint64 // 节点编号，创建后不变，界面用它引用节点
	Name   string // 本级名称
	Full   string // 从根到本节点的完整地址
	Parent *Node  // 上级节点，根节点为空

	Own    uint64 // 恰好发到本节点地址的消息数
	Total  uint64 // 本节点及所有下级的消息数
	Leaves uint32 // 本节点及下级中有消息的末级主题数

	Preview  string    // 发到本节点地址的最新一条消息的缩略内容
	Trans    string    // 这条消息按翻译规则得出的文字，没有时为空
	LastAt   time.Time // 发到本节点地址的最新一条消息的到达时间
	LastSize int       // 这条消息的字节数
	Retain   bool      // 这条消息是否为保留消息

	// last 是这个节点名下（含所有下级）最新一条消息所在的末级节点，自己就是末级时指向自己；没有消息时为空。
	// 只存一个指针而不把缩略内容复制到沿途每个节点上：接收路径上每条消息只多存一次指针，不增加内存分配。
	last    *Node
	lastSeq uint64 // 名下最新一条消息在历史里的流水号，没有消息时为 0
	ownSeq  uint64 // 发到本节点地址的最新一条消息的流水号，没有时为 0。清空一个分支后，上级要靠它重新找出名下最新的那条

	children childSet

	rate     float64 // 最近一个统计周期内的消息速率，条/秒
	rateBase uint64  // 上个统计周期结束时的累计数
	tickMark uint32  // 最近一次计数变化所处的统计周期编号
	Mod      uint32  // 修订号，每次变化加一，界面用它判断节点是否需要刷新
}

// NodeInfo 是发给界面的节点摘要，不包含子节点和上级引用。
type NodeInfo struct {
	ID       uint64  `json:"id"`
	Name     string  `json:"name"`
	Full     string  `json:"full"`
	Own      uint64  `json:"own"`
	Total    uint64  `json:"total"`
	Leaves   uint32  `json:"leaves"`
	Rate     float64 `json:"rate"`
	Preview  string  `json:"preview"` // 名下最新一条消息的缩略内容，含所有下级
	Trans    string  `json:"trans"`   // 这条消息按翻译规则得出的文字，没有时为空
	LastAt   int64   `json:"lastAt"`  // 最新一条消息的到达时间，毫秒时间戳，0 表示还没有消息
	LastSize int     `json:"lastSize"`
	Retain   bool    `json:"retain"`
	LastFull string  `json:"lastFull"` // 最新一条消息的完整主题；就是本节点自己的消息时为空串
	LastSeq  uint64  `json:"lastSeq"`  // 最新一条消息的流水号，没有消息时为 0；界面用它取内容
	Children int     `json:"children"` // 直接子节点数
	Mod      uint32  `json:"mod"`      // 修订号，每次变化加一，界面用它判断节点是否需要刷新
}

// childSet 保存一个节点的直接子节点。少于 smallCut 个时用数组，之后换成哈希表。
type childSet struct {
	small []*Node
	m     map[string]*Node
}

// find 查找名称为 s[a:b] 的子节点，找不到返回 nil。用下标比较，不产生内存分配。
func (c *childSet) find(s string, a, b int) *Node {
	if c.m != nil {
		return c.m[s[a:b]]
	}
	for _, n := range c.small {
		if len(n.Name) == b-a && s[a:b] == n.Name {
			return n
		}
	}
	return nil
}

// add 加入一个子节点。
func (c *childSet) add(n *Node) {
	if c.m != nil {
		c.m[n.Name] = n
		return
	}
	if len(c.small) < smallCut {
		c.small = append(c.small, n)
		return
	}
	c.m = make(map[string]*Node, smallCut*2)
	for _, x := range c.small {
		c.m[x.Name] = x
	}
	c.small = nil
	c.m[n.Name] = n
}

// count 返回子节点个数。
func (c *childSet) count() int {
	if c.m != nil {
		return len(c.m)
	}
	return len(c.small)
}

// each 依次访问每个子节点，顺序不保证。
func (c *childSet) each(fn func(*Node)) {
	if c.m != nil {
		for _, n := range c.m {
			fn(n)
		}
		return
	}
	for _, n := range c.small {
		fn(n)
	}
}

// sorted 返回按名称排序的子节点副本。
func (c *childSet) sorted() []*Node {
	out := make([]*Node, 0, c.count())
	if c.m != nil {
		for _, n := range c.m {
			out = append(out, n)
		}
	} else {
		out = append(out, c.small...)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return out
}

// Tree 是一棵主题树。每条连接一棵，由接入管道的协程写入，界面通过只读锁访问。
type Tree struct {
	root   *Node
	byID   map[uint64]*Node
	nextID uint64
	active []*Node // 当前统计周期内计数变化过的节点，用来计算速率
	rates  bool    // 各主题的频率统计开着。关着时不往 active 里记（见 touch）
	tick   uint32
	leaves uint32
	// 整棵树的修订号：每收一条消息加一。只依赖“树变没变”的查询（例如平铺列表）用它判断能不能用上次的结果
	rev uint64
}

// NewTree 创建一棵只有根节点的主题树。
func NewTree() *Tree {
	root := &Node{}
	// 根节点的编号是 0，也要登记进编号表，界面用 0 来取根节点的子节点
	return &Tree{root: root, byID: map[uint64]*Node{root.ID: root}}
}

func (t *Tree) newNode(name, full string, parent *Node) *Node {
	t.nextID++
	n := &Node{ID: t.nextID, Name: name, Full: full, Parent: parent}
	t.byID[n.ID] = n
	return n
}

// Add 把一条消息计入主题树：路径上每个节点的总数加一，末级节点另外记下自己的数量。
// 地址用 / 分级。返回末级节点。
// addr 是消息地址，retain 是保留标志，size 是消息字节数，preview 是缩略内容，trans 是它按翻译规则得出的文字（没有时为空），
// at 是到达时间，seq 是这条消息在历史里的流水号，沿途的节点都记下它，界面据此显示“主题下的最新消息”。
func (t *Tree) Add(addr string, retain bool, size int, preview, trans string, at time.Time, seq uint64) *Node {
	// 根节点不代表任何一级，但它的总数记整棵树收到的消息数。
	// 修订号也要加一：界面盯着根节点，靠它的子节点数变化来发现新冒出来的顶层主题。
	t.root.Total++
	t.root.Mod++
	t.rev++
	n := t.root
	a := 0
	for {
		b := strings.IndexByte(addr[a:], '/')
		if b < 0 {
			b = len(addr)
		} else {
			b += a
		}
		c := n.children.find(addr, a, b)
		if c == nil {
			c = t.newNode(addr[a:b], addr[:b], n)
			n.children.add(c)
		}
		c.Total++
		t.touch(c)
		n = c
		if b == len(addr) {
			break
		}
		a = b + 1
	}
	n.Own++
	if n.Own == 1 {
		// 第一次收到这个主题的消息：沿途的末级主题数各加一
		for p := n; p != nil; p = p.Parent {
			p.Leaves++
		}
		t.leaves++
	}
	n.Preview = preview
	n.Trans = trans
	n.LastAt = at
	n.LastSize = size
	n.Retain = retain
	n.ownSeq = seq
	// 消息是按到达的先后处理的，这一条就是它沿途每个节点名下最新的一条。
	// 父节点也跟着记，这样主题树里没有自己消息的父节点下面同样能显示最新一条消息。
	for p := n; p != nil; p = p.Parent {
		p.last, p.lastSeq = n, seq
	}
	return n
}

// AddHistory 把一条以前会话（从日志里读回来）的消息计入主题树：计数和普通消息一样，
// 但名下最新消息只在它的流水号比已有的新时才更新——装回来的旧消息不能把当前会话刚收到的新消息盖掉。
// 不计入活跃列表，免得频率统计把一次补历史当成突发流量。返回末级节点。调用方要已经持有写锁。
func (t *Tree) AddHistory(addr string, retain bool, size int, preview, trans string, at time.Time, seq uint64) *Node {
	if addr == "" {
		return nil
	}
	t.root.Total++
	t.root.Mod++
	t.rev++
	n := t.root
	a := 0
	for {
		b := strings.IndexByte(addr[a:], '/')
		if b < 0 {
			b = len(addr)
		} else {
			b += a
		}
		c := n.children.find(addr, a, b)
		if c == nil {
			c = t.newNode(addr[a:b], addr[:b], n)
			n.children.add(c)
		}
		c.Total++
		c.Mod++
		n = c
		if b == len(addr) {
			break
		}
		a = b + 1
	}
	n.Own++
	if n.Own == 1 {
		for p := n; p != nil; p = p.Parent {
			p.Leaves++
		}
		t.leaves++
	}
	if seq > n.ownSeq {
		n.Preview = preview
		n.Trans = trans
		n.LastAt = at
		n.LastSize = size
		n.Retain = retain
		n.ownSeq = seq
	}
	for p := n; p != nil; p = p.Parent {
		if p.last == nil || seq > p.lastSeq {
			p.last, p.lastSeq = n, seq
		}
	}
	return n
}

// Touch 让一个地址出现在树上，但不记任何消息：它的计数是 0，也没有最新消息。
// 用在结构和消息分开来的协议上，例如 Kafka 的主题和分区在建连时就都知道了，不用等到第一条消息才冒出来。
// 返回末级的节点，地址为空时返回 nil。调用方要已经持有写锁。
func (t *Tree) Touch(addr string) *Node {
	if addr == "" {
		return nil
	}
	// 根节点的修订号加一，界面盯着它来发现新冒出来的顶层主题
	t.root.Mod++
	n := t.root
	a := 0
	for {
		b := strings.IndexByte(addr[a:], '/')
		if b < 0 {
			b = len(addr)
		} else {
			b += a
		}
		c := n.children.find(addr, a, b)
		if c == nil {
			c = t.newNode(addr[a:b], addr[:b], n)
			n.children.add(c)
			t.touch(c)
			// 新节点也算树变了：平铺列表的缓存按修订号认，不加的话建连时摸出来的主题进不了平铺视图
			t.rev++
		}
		n = c
		if b == len(addr) {
			break
		}
		a = b + 1
	}
	return n
}

// ClearBranch 清掉一个节点及其所有下级的消息数据：各级的计数归零、最新消息清空，上级的总数相应减去。
// 节点的编号和位置都不变。id 是节点编号。
func (t *Tree) ClearBranch(id uint64) {
	start := t.byID[id]
	if start == nil {
		return
	}
	branchTotal, branchLeaves := start.Total, start.Leaves
	t.rev++
	var nodes []*Node
	var walk func(n *Node)
	walk = func(n *Node) {
		nodes = append(nodes, n)
		n.children.each(walk)
	}
	walk(start)
	inBranch := make(map[*Node]bool, len(nodes))
	for _, n := range nodes {
		inBranch[n] = true
		n.Total, n.Own, n.Leaves = 0, 0, 0
		n.Preview, n.Trans, n.LastAt, n.LastSize, n.Retain = "", "", time.Time{}, 0, false
		n.last, n.lastSeq, n.ownSeq = nil, 0, 0
		n.rate, n.rateBase = 0, 0
		n.Mod++
	}
	// 这些节点本统计周期内变化过，还留在活跃列表里；去掉它们，免得下个周期按清零后的数算出负的速率
	keep := t.active[:0]
	for _, n := range t.active {
		if !inBranch[n] {
			keep = append(keep, n)
		}
	}
	clear(t.active[len(keep):])
	t.active = keep
	t.leaves -= branchLeaves
	for p := start.Parent; p != nil; p = p.Parent {
		p.Total -= branchTotal
		p.Leaves -= branchLeaves
		if p.last != nil && inBranch[p.last] {
			// 上级名下最新的那条正好在被清的范围里：换成它名下剩下的最新一条，不要直接变成“没有消息”
			p.last = latestOutside(p, inBranch)
			if p.last != nil {
				p.lastSeq = p.last.ownSeq
			} else {
				p.lastSeq = 0
			}
		}
		p.Mod++
	}
}

// EvictTopic 历史存储淘汰了一个主题环之后同步树：这个叶子的计数和最新一条清掉（历史已不在内存），
// 上级里指着它的“最新一条”重指到别的还活着的末级，修订号加一让界面刷新。调用方要已经持有写锁。
func (t *Tree) EvictTopic(id uint64) {
	n := t.byID[id]
	if n == nil {
		return
	}
	t.rev++
	skip := map[*Node]bool{n: true}
	// 叶子数和总数要跟着减（照 ClearBranch）：不然淘汰后再收到消息会重复加一，主题数越跑越多
	leaves, total := n.Leaves, n.Total
	t.leaves -= leaves
	n.Total, n.Own, n.Leaves = 0, 0, 0
	n.Preview, n.Trans, n.LastAt, n.LastSize, n.Retain = "", "", time.Time{}, 0, false
	n.last, n.lastSeq, n.ownSeq = nil, 0, 0
	// 速率基准清掉、从活跃列表里摘掉：不然下个周期按清零后的总数算出负速率（照 ClearBranch）
	n.rate, n.rateBase = 0, 0
	keep := t.active[:0]
	for _, a := range t.active {
		if a != n {
			keep = append(keep, a)
		}
	}
	clear(t.active[len(keep):])
	t.active = keep
	n.Mod++
	for p := n.Parent; p != nil; p = p.Parent {
		p.Leaves -= leaves
		p.Total -= total
		if p.last != nil && skip[p.last] {
			p.last = latestOutside(p, skip)
			if p.last != nil {
				p.lastSeq = p.last.ownSeq
			} else {
				p.lastSeq = 0
			}
			p.Preview, p.Trans = "", ""
			if p.last != nil {
				p.Preview, p.Trans = p.last.Preview, p.last.Trans
				p.LastAt, p.LastSize, p.Retain = p.last.LastAt, p.last.LastSize, p.last.Retain
			} else {
				p.LastAt, p.LastSize, p.Retain = time.Time{}, 0, false
			}
		}
		p.Mod++
	}
}

// latestOutside 找出 n 名下（含自己、不含 skip 里的节点）最新的那条消息所在的末级节点，没有时返回空。
// 比的是各节点自己那条消息的流水号，所以不受“下级被清空”影响。调用方要已经持有写锁。
func latestOutside(n *Node, skip map[*Node]bool) *Node {
	var best *Node
	// 选出来的节点自己那条一定是它名下最新的，不然名下更新的那个会被先选上
	var consider func(c *Node)
	consider = func(c *Node) {
		if c.Own > 0 && (best == nil || c.ownSeq > best.ownSeq) {
			best = c
		}
	}
	consider(n)
	var walk func(c *Node)
	walk = func(c *Node) {
		if skip[c] {
			return
		}
		consider(c)
		c.children.each(walk)
	}
	n.children.each(walk)
	return best
}

// touch 记录节点在本统计周期内变化过。
func (t *Tree) touch(n *Node) {
	// 频率统计关着时不往 active 里记：记了也没有人算，主题多的时候白占内存（每个节点一个指针，还要跟着扩容）。
	// 修订号照常加：界面靠它发现这个节点变了
	if t.rates && n.tickMark != t.tick {
		n.tickMark = t.tick
		t.active = append(t.active, n)
	}
	n.Mod++
}

// SetRates 打开或者关掉各主题的频率统计在树这一侧的记账。关着时 touch 不再记活跃节点。
// 调用方要已经持有写锁；打开时另外调一次 SyncRates 对齐基准。
func (t *Tree) SetRates(on bool) {
	t.rates = on
	if !on {
		clear(t.active)
		t.active = nil
	}
}

// Rev 返回整棵树的修订号，每收一条消息加一。两次读到的数一样，说明这中间树没有变。
func (t *Tree) Rev() uint64 {
	return t.rev
}

// LastSeqUnder 返回一个节点及其所有下级里最新一条消息的流水号，没有消息时为 0。
// id 是节点编号，0 表示整棵树。用它可以在拉增量之前先判断“有没有新消息”，不用把下级的主题都走一遍。
// 调用方要已经持有读锁。
func (t *Tree) LastSeqUnder(id uint64) uint64 {
	n := t.byID[id]
	if n == nil {
		return 0
	}
	return n.lastSeq
}

// Tick 结束一个统计周期并计算速率，需要每个周期调用一次，例如每秒一次。
// 参数 interval 是周期的秒数。
func (t *Tree) Tick(interval float64) {
	t.tick++
	changed := false
	keep := t.active[:0]
	for _, n := range t.active {
		rate := float64(n.Total-n.rateBase) / interval
		n.rateBase = n.Total
		// 速率没变（这个周期和上个周期都是 0）就不动修订号：界面不用为它重取、重画
		if rate == n.rate && rate == 0 {
			continue
		}
		n.rate = rate
		n.Mod++
		changed = true
		if n.tickMark == t.tick {
			keep = append(keep, n)
		}
	}
	t.active = keep
	// 真有节点的速率变了才加修订号：不然开着频率统计时平铺列表的缓存每秒都失效，闲着也重建排序
	if changed {
		t.rev++
	}
}

// SyncRates 把所有节点的速率基准更新到当前的累计数。重新打开频率统计前调用一次，
// 否则第一个统计周期算出来的速率会把关掉统计期间的消息都算进去。调用方要已经持有写锁。
func (t *Tree) SyncRates() {
	for _, n := range t.byID {
		n.rateBase = n.Total
		n.rate = 0
	}
}

// Kids 返回直接子节点的个数。
func (n *Node) Kids() int {
	return n.children.count()
}

// Node 按编号取节点，找不到返回 nil。
func (t *Tree) Node(id uint64) *Node {
	return t.byID[id]
}

// Root 返回根节点。
func (t *Tree) Root() *Node {
	return t.root
}

// Leaves 返回整棵树里有消息的末级主题数。
func (t *Tree) Leaves() uint32 {
	return t.leaves
}

// Find 按完整地址查找节点，找不到返回 nil。
func (t *Tree) Find(addr string) *Node {
	n := t.root
	a := 0
	for {
		b := strings.IndexByte(addr[a:], '/')
		if b < 0 {
			b = len(addr)
		} else {
			b += a
		}
		n = n.children.find(addr, a, b)
		if n == nil {
			return nil
		}
		if b == len(addr) {
			return n
		}
		a = b + 1
	}
}

// LeafIDs 列出一个节点及其所有下级里收到过消息的节点的编号，历史消息就存在这些节点名下。
// id 是节点编号，0 表示整棵树。调用方要已经持有读锁。
func (t *Tree) LeafIDs(id uint64) []uint64 {
	start := t.byID[id]
	if start == nil {
		return nil
	}
	var out []uint64
	var walk func(n *Node)
	walk = func(n *Node) {
		if n.Own > 0 {
			out = append(out, n.ID)
		}
		n.children.each(walk)
	}
	walk(start)
	return out
}

// Seen 列出整棵树里收到过消息的主题的完整地址，按地址排序，最多 limit 个。第二个返回值表示主题太多、没有列全。
// 用来在没有别的办法时告诉界面这条连接见到过哪些主题。调用方要已经持有读锁。
func (t *Tree) Seen(limit int) ([]string, bool) {
	out := make([]string, 0, 256)
	truncated := false
	for _, n := range t.byID {
		if n.ID == 0 || n.Own == 0 {
			continue
		}
		if len(out) >= limit {
			truncated = true
			break
		}
		out = append(out, n.Full)
	}
	sort.Strings(out)
	return out, truncated
}

// Flat 返回整棵树里收到过消息的主题（末级节点）的摘要，按完整地址排序，最多 limit 个。
// 用来在界面上以平铺列表（而不是层级树）显示主题。调用方要已经持有读锁。
func (t *Tree) Flat(limit int) []NodeInfo {
	out := make([]NodeInfo, 0, 256)
	for _, n := range t.byID {
		if n.ID == 0 || n.Own == 0 {
			continue
		}
		out = append(out, t.Info(n))
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Full < out[j].Full })
	if limit > 0 && len(out) > limit {
		out = out[:limit]
	}
	return out
}

// Info 把节点整理成发给界面的摘要。最新一条消息指的是它名下（含所有下级）最新的那条：
// 父节点自己没有消息时，显示的是它下级里最新的那条。
func (t *Tree) Info(n *Node) NodeInfo {
	out := NodeInfo{
		ID: n.ID, Name: n.Name, Full: n.Full, Own: n.Own, Total: n.Total, Leaves: n.Leaves,
		Rate: n.rate, Children: n.children.count(), Mod: n.Mod,
	}
	if m := n.last; m != nil {
		if !m.LastAt.IsZero() {
			out.LastAt = m.LastAt.UnixMilli()
		}
		out.Preview, out.Trans, out.LastSize, out.Retain, out.LastSeq = m.Preview, m.Trans, m.LastSize, m.Retain, m.lastSeq
		if m != n {
			out.LastFull = m.Full
		}
	}
	return out
}

// Children 返回某个节点的直接子节点，按名称排序。根节点的编号是 0。
func (t *Tree) Children(id uint64) []NodeInfo {
	n := t.byID[id]
	if n == nil {
		return nil
	}
	kids := n.children.sorted()
	out := make([]NodeInfo, len(kids))
	for i, c := range kids {
		out[i] = t.Info(c)
	}
	return out
}

// Search 在整棵树里查找完整地址包含关键字的节点，最多返回 limit 个，优先返回层级浅的。
// 关键字为空时返回 nil。比较时不区分英文字母大小写。
func (t *Tree) Search(query string, limit int) []NodeInfo {
	query = strings.TrimSpace(query)
	if query == "" || limit <= 0 {
		return nil
	}
	out := make([]NodeInfo, 0, 64)
	queue := make([]*Node, 0, 256)
	queue = append(queue, t.root.children.sorted()...)
	for len(queue) > 0 && len(out) < limit {
		// 从头部取出，保证层级浅的先被处理
		n := queue[0]
		queue = queue[1:]
		if containsFold(n.Full, query) {
			out = append(out, t.Info(n))
		}
		queue = append(queue, n.children.sorted()...)
	}
	return out
}

// containsFold 判断 s 是否包含 q，比较时忽略 ASCII 字母的大小写，不产生内存分配。
func containsFold(s, q string) bool {
	if len(q) == 0 || len(q) > len(s) {
		return false
	}
	fold := func(c byte) byte {
		if c >= 'A' && c <= 'Z' {
			return c + ('a' - 'A')
		}
		return c
	}
	for i := 0; i+len(q) <= len(s); i++ {
		k := 0
		for k < len(q) && fold(s[i+k]) == fold(q[k]) {
			k++
		}
		if k == len(q) {
			return true
		}
	}
	return false
}

// Reset 清空整棵树的消息数据。节点编号继续往后编，界面手里旧的编号不会指向新的节点。
func (t *Tree) Reset() {
	t.root = &Node{}
	t.byID = map[uint64]*Node{t.root.ID: t.root}
	clear(t.active)
	t.active = nil
	t.leaves = 0
	t.rev++
}
