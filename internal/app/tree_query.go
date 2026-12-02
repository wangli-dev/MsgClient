package app

import (
	"errors"
	"strings"

	"github.com/wangli-dev/MsgClient/internal/core"
)

// BranchLevel 是“全部展开”一次取回来的一层：某个节点和它的直接子节点。
type BranchLevel struct {
	Parent   uint64          `json:"parent"`
	Children []core.NodeInfo `json:"children"`
}

// MessageDigest 说明一条消息相对同主题上一条消息变了什么。
// 只在消息被显示出来时才计算，接收消息时不花代价。
type MessageDigest = core.Digest

// TreeBranch 按层取出一个节点名下的整棵子树，供界面一次展开。node 是节点编号，0 表示整棵树。
// 从上到下最多取 maxNodes 个节点，不超过 0 时按 3000 算。返回的第二个值表示节点太多、没有取完。
func (a *App) TreeBranch(id string, node uint64, maxNodes int) ([]BranchLevel, bool, error) {
	s, err := a.session(id)
	if err != nil {
		return nil, false, err
	}
	if maxNodes <= 0 {
		maxNodes = 3000
	}
	hideSys := a.store.Settings().HideSysTopics && node == 0
	var levels []BranchLevel
	full := false
	s.pipe.Read(func(t *core.Tree, _ *core.Store) {
		queue := []uint64{node}
		total := 0
		for len(queue) > 0 {
			parent := queue[0]
			queue = queue[1:]
			level := BranchLevel{Parent: parent}
			for _, n := range t.Children(parent) {
				if hideSys && strings.HasPrefix(n.Name, "$") {
					continue
				}
				level.Children = append(level.Children, n)
			}
			if len(level.Children) == 0 {
				continue
			}
			// 一层要么整个取回，要么就停在这里，不留下展开了一半的节点
			if total+len(level.Children) > maxNodes {
				full = true
				break
			}
			total += len(level.Children)
			levels = append(levels, level)
			for _, n := range level.Children {
				queue = append(queue, n.ID)
			}
		}
		// 取回来的节点都要盯着，之后有变化才能刷新
		var watched []core.NodeInfo
		if root := t.Node(node); root != nil {
			watched = append(watched, t.Info(root))
		}
		for _, level := range levels {
			watched = append(watched, level.Children...)
		}
		s.watch(watched)
	})
	return levels, full, nil
}

// TreeByTopics 按完整主题取一批节点的摘要，收藏的主题靠它显示在主题树的最上面。
// 主题在树上还没出现过时结果里没有它。这些节点也会登记为“正在显示”，之后由 TreeUpdates 提供刷新。
func (a *App) TreeByTopics(id string, topics []string) ([]core.NodeInfo, error) {
	s, err := a.session(id)
	if err != nil {
		return nil, err
	}
	var out []core.NodeInfo
	s.pipe.Read(func(t *core.Tree, _ *core.Store) {
		for _, topic := range topics {
			if n := t.Find(topic); n != nil {
				out = append(out, t.Info(n))
			}
		}
	})
	s.watch(out)
	return out, nil
}

// SetTreeRates 打开或关闭这个连接各主题的频率统计，并且记为以后新打开的连接的默认值。
// 统计各主题的频率要每秒把所有活跃的节点过一遍，关着的时候桌面端不算。
func (a *App) SetTreeRates(id string, on bool) error {
	s, err := a.session(id)
	if err != nil {
		return err
	}
	s.pipe.SetRates(on)
	// 刚切换过，界面上正在显示的节点要整体刷新一遍：把它们记下的修订号作废，下一次轮询就会全部报上去
	s.unvalidate()
	st := a.store.Settings()
	if st.TreeRates != on {
		st.TreeRates = on
		return a.store.SaveSettings(st)
	}
	return nil
}

// SetLatencyField 设置从载荷的哪个字段取发送时间来算延迟，为空表示不算。立即生效，并且随连接保存。
func (a *App) SetLatencyField(id, field string) error {
	field = strings.TrimSpace(field)
	for _, r := range field {
		if !(r == '.' || r == '_' || r == '-' || r == '[' || r == ']' || r >= '0' && r <= '9' || r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z') {
			return errBadLatencyField
		}
	}
	conn, ok := a.store.Get(id)
	if !ok {
		return errNoConnection
	}
	s, err := a.session(id)
	if err != nil {
		return err
	}
	conn.LatencyField = field
	if err := a.store.Put(conn); err != nil {
		return err
	}
	s.pipe.SetLatencyField(field)
	return nil
}

// MessageDigests 计算一批消息相对各自主题里上一条消息的变化。只对传进来的消息做解析，
// 所以只有显示出来的那几行有开销。已经被淘汰出历史的消息不会出现在结果里。
func (a *App) MessageDigests(id string, seqs []uint64) (map[uint64]MessageDigest, error) {
	s, err := a.session(id)
	if err != nil {
		return nil, err
	}
	out := make(map[uint64]MessageDigest, len(seqs))
	s.pipe.Read(func(t *core.Tree, st *core.Store) {
		for _, seq := range seqs {
			cur := st.Get(seq)
			if cur == nil {
				continue
			}
			var prev *core.Stored
			if leaf := t.Find(cur.Topic); leaf != nil {
				prev = st.Prev(leaf.ID, seq)
			}
			out[seq] = core.DiffDigest(cur, prev)
		}
	})
	return out, nil
}

// LatestMessage 返回一个节点名下（含它所有下级）最新的一条消息，详情面板跟着它刷新。
// node 是节点编号，0 表示整条连接。knownSeq 是界面手上那条的流水号：最新的一条还是它时，返回的内容里没有载荷、流水号是 0，
// 这样消息没到新的时轮询只传一个很小的应答。名下还没有消息时也是这样。
func (a *App) LatestMessage(id string, node uint64, knownSeq uint64) (MessageDetail, error) {
	s, err := a.session(id)
	if err != nil {
		return MessageDetail{}, err
	}
	var out MessageDetail
	s.pipe.Read(func(t *core.Tree, st *core.Store) {
		var m *core.Stored
		if node == 0 {
			m = st.LatestOf()
		} else {
			m = st.Latest(t.LeafIDs(node))
		}
		if m == nil || m.Seq == knownSeq {
			return
		}
		out = MessageDetail{Info: toInfo(m), Payload: m.Payload}
	})
	return out, nil
}

// PrevSeq 返回一条消息在它自己主题里的前一条的流水号，详情面板对比两条消息时用。
// 它是这个主题最早的一条，或者这条消息已经不在历史里时返回 0。
func (a *App) PrevSeq(id string, seq uint64) (uint64, error) {
	s, err := a.session(id)
	if err != nil {
		return 0, err
	}
	var prev uint64
	s.pipe.Read(func(t *core.Tree, st *core.Store) {
		cur := st.Get(seq)
		if cur == nil {
			return
		}
		if leaf := t.Find(cur.Topic); leaf != nil {
			if p := st.Prev(leaf.ID, seq); p != nil {
				prev = p.Seq
			}
		}
	})
	return prev, nil
}

// ClearBranch 清空一个节点及其所有下级的消息：计数归零，历史消息丢掉，主题本身还在树上。node 是节点编号。
// 发送历史和别的分支不受影响。
func (a *App) ClearBranch(id string, node uint64) error {
	s, err := a.session(id)
	if err != nil {
		return err
	}
	s.pipe.Write(func(t *core.Tree, st *core.Store) {
		// 先找出这个分支里存着消息的主题，清掉它们的历史；再清主题树上的计数
		st.Discard(t.LeafIDs(node))
		t.ClearBranch(node)
	})
	// 通知界面：消息列表和详情手里可能还留着这个范围里已经被清掉的消息
	a.emit("session:clear", ClearEvent{ConnID: id, Node: node})
	return nil
}

// FieldSchema 列出一个节点名下最近的一些消息里出现过的字段，供用户勾选要统计哪些。
// node 是节点编号，0 表示整个连接。第二个值表示字段太多、没有列全。
func (a *App) FieldSchema(id string, node uint64) ([]core.FieldInfo, bool, error) {
	s, err := a.session(id)
	if err != nil {
		return nil, false, err
	}
	var msgs []*core.Stored
	s.pipe.Read(func(t *core.Tree, st *core.Store) { msgs = st.Newest(t.LeafIDs(node), core.SchemaSampleMessages) })
	fields, overflow := core.Schema(msgs)
	return fields, overflow, nil
}

// TopicStats 统计一个节点名下（含所有下级）历史消息里指定的 JSON 字段。node 是节点编号，0 表示整个连接；
// fields 是要统计的字段路径，一个都没选时只统计消息条数；maxMessages 是最多统计最新的多少条，不超过 0 时按上限算。
func (a *App) TopicStats(id string, node uint64, fields []string, maxMessages int) (core.TopicStats, error) {
	s, err := a.session(id)
	if err != nil {
		return core.TopicStats{}, err
	}
	if maxMessages <= 0 || maxMessages > core.StatMaxMessages {
		maxMessages = core.StatMaxMessages
	}
	// 统计在只读锁外面做，不耽误后台往主题树和历史里写新消息。取到的是消息指针的新切片，
	// 消息内容在存储里不会被原地修改，淘汰只是撤掉引用。
	var msgs []*core.Stored
	s.pipe.Read(func(t *core.Tree, st *core.Store) { msgs = st.Newest(t.LeafIDs(node), maxMessages) })
	return core.Analyze(msgs, fields, statPoints), nil
}

// TogglePin 收藏或者取消收藏一个连接的一个主题。收藏的主题显示在主题树的最上面，随连接保存。topic 是完整的主题。
// 返回收藏之后的状态：true 表示已收藏。
func (a *App) TogglePin(id, topic string) (bool, error) {
	topic = strings.TrimSpace(topic)
	if topic == "" {
		return false, errors.New("主题不能为空")
	}
	return a.store.TogglePin(id, topic)
}
