package app

import (
	"strings"

	"github.com/wangli-dev/MsgClient/internal/core"
)

// BranchLevel 是“全部展开”一次取回来的一层：某个节点和它的直接子节点。
type BranchLevel struct {
	Parent   uint64          `json:"parent"`
	Children []core.NodeInfo `json:"children"`
}

// MessageDigest 说明一条消息相对同主题上一条消息变了什么，消息列表用它代替内容的前半段。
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

// SetTreeStats 打开或关闭这个连接各主题的频率和数量统计，并且记为以后新打开的连接的默认值。
func (a *App) SetTreeStats(id string, on bool) error {
	s, err := a.session(id)
	if err != nil {
		return err
	}
	s.pipe.SetStats(on)
	// 刚切换过统计开关，界面上正在显示的节点要整体刷新一遍：把它们记下的修订号作废，下一次轮询就会全部报上去
	s.mu.Lock()
	for id, w := range s.watched {
		w.mod = ^uint32(0)
		s.watched[id] = w
	}
	s.mu.Unlock()
	st := a.store.Settings()
	if st.TreeStats != on {
		st.TreeStats = on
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
// 所以只有列表里看得见的那几行有开销。已经被淘汰出历史的消息不会出现在结果里。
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
