// 关闭前的消息：程序重新打开、恢复连接页签以后，内存里的主题树和历史都是空的（日志文件还在盘上）。
// 用户按“加载关闭前消息”时，把本次会话开始以前的日志消息（元数据进主题树，载荷同时装进内存历史）装回来：
// 主题树里能看到关闭前的主题和计数，点开主题就能在消息列表、详情、统计里看这些消息。
// 只装最近的一批（见 closedLoadLimit），更早的消息仍然可以按主题在消息列表里用“加载更多”从日志接着往前翻。
package app

import (
	"time"

	"github.com/wangli-dev/MsgClient/internal/core"
)

// ClosedLoadResult 是“加载关闭前消息”的结果，发给界面提示用。
type ClosedLoadResult struct {
	Loaded  int  `json:"loaded"`  // 这次装回来的消息条数
	Topics  int  `json:"topics"`  // 涉及的主题数
	Already bool `json:"already"` // 这次会话已经装过了，或者正在装
}

// closedPending 判断日志里是不是还有这次会话开始以前的消息可以装回来。不读文件内容，只看有没有比这次会话开始更早的
// 日志文件、或者当天的文件在会话开始前就有内容。已经装过（或者正在装）时为假；清空日志以后也为假。
func (s *session) closedPending() bool {
	s.mu.Lock()
	loaded, loading := s.closedLoaded, s.closedLoading
	s.mu.Unlock()
	if loaded || loading {
		return false
	}
	s.logMu.Lock()
	day, size := s.logBaseDay, s.logBaseSize
	s.logMu.Unlock()
	if day == "" {
		return false
	}
	for _, f := range listLogFiles(s.app.connLogDir(s.conn.ID)) {
		if f.dayKey < day {
			return true
		}
		if f.dayKey == day && size > 0 {
			return true
		}
	}
	return false
}

// closedLoadLimit 一次最多装回多少条关闭前的消息。载荷要一起读出来放进内存历史，太多会占内存、卡界面；
// 更早的仍留在日志里，消息列表翻到早于这一批时会自动接着从日志读。
const closedLoadLimit = 2000

// LoadClosedMessages 把本次会话开始以前的日志消息装回主题树和内存历史，返回装回的条数和主题数。
// 同一个会话只装一次；清空消息或清空日志后可以再装（会重新按日志里的内容来）。
func (a *App) LoadClosedMessages(id string) (ClosedLoadResult, error) {
	s, err := a.session(id)
	if err != nil {
		return ClosedLoadResult{}, err
	}
	s.mu.Lock()
	if s.closedLoaded || s.closedLoading {
		s.mu.Unlock()
		return ClosedLoadResult{Already: true}, nil
	}
	s.closedLoading = true
	s.mu.Unlock()
	defer func() {
		s.mu.Lock()
		s.closedLoading = false
		s.mu.Unlock()
	}()

	// 本次会话开始以前的日志：本次会话的消息按到达时间都晚于 msgStart；以前的（含旧版本没写流水号的）按到达时间合成更小的流水号
	cutoff := s.msgStart.UnixNano()
	hits := s.readLogHitsOlder("", cutoff, closedLoadLimit)
	if len(hits) == 0 {
		return ClosedLoadResult{}, nil
	}
	// 同一流水号只装一次（日志滚动时理论上不会重复记同一条，这里防一手）
	seen := make(map[uint64]bool, len(hits))
	uniq := hits[:0]
	seqs := make([]uint64, 0, len(hits))
	for _, h := range hits {
		if h.seq == 0 || seen[h.seq] {
			continue
		}
		seen[h.seq] = true
		uniq = append(uniq, h)
		seqs = append(seqs, h.seq)
	}
	hits = uniq
	if len(hits) == 0 {
		return ClosedLoadResult{}, nil
	}
	payloads := s.loadLogPayloads(seqs)
	tr := core.CompileMappings(a.connRulesFor(&s.conn))

	type item struct {
		head    logHead
		seq     uint64
		payload []byte
		hasBody bool
		binary  bool
		format  string
		preview string
		trans   string
		at      time.Time
	}
	items := make([]item, 0, len(hits))
	topics := make(map[string]bool)
	for _, h := range hits {
		hd := h.head
		pd, ok := payloads[h.seq]
		it := item{head: hd, seq: h.seq, hasBody: ok}
		if ok {
			it.payload = pd.payload
			it.binary = pd.binary || hd.Binary || hd.Format == "binary"
		} else {
			it.binary = hd.Binary || hd.Format == "binary"
		}
		it.format = hd.Format
		if it.format == "" {
			if it.binary {
				it.format = "binary"
			} else {
				it.format = "text"
			}
		}
		if ok {
			it.preview = core.Preview(it.payload)
			if !tr.Empty() {
				it.trans = tr.Translate(hd.Topic, it.payload)
			}
		} else {
			it.preview = hd.Text
			it.trans = hd.Trans
		}
		if hd.Nano > 0 {
			it.at = time.Unix(0, hd.Nano)
		} else if hd.At > 0 {
			it.at = time.UnixMilli(hd.At)
		}
		items = append(items, it)
		topics[hd.Topic] = true
	}

	var loaded int
	s.pipe.Write(func(t *core.Tree, st *core.Store) {
		leaves := make([]*core.Node, len(items))
		// 主题树按时间从旧到新过一遍：计数累加，名下最新一条只在新的时候才更新
		for i := range items {
			it := &items[i]
			size := it.head.Size
			if size == 0 && it.hasBody {
				size = len(it.payload)
			}
			leaves[i] = t.AddHistory(it.head.Topic, it.head.Retain, size, it.preview, it.trans, it.at, it.seq)
		}
		// 内存历史从新到旧插到最旧一头：名额不够时留下离现在最近的那一批，也不会挤掉本次会话刚收到的消息
		for i := len(items) - 1; i >= 0; i-- {
			it := &items[i]
			if !it.hasBody {
				continue
			}
			env := &core.Envelope{
				Addr: it.head.Topic, Key: it.head.Key, Payload: it.payload, Trans: it.trans,
				QoS: it.head.QoS, Retain: it.head.Retain, Binary: it.binary, Out: it.head.Dir == "out",
				RecvAt: it.at,
			}
			if st.PrependHistory(env, leaves[i], it.seq, it.format) {
				loaded++
			}
		}
	})
	s.mu.Lock()
	s.closedLoaded = true
	s.mu.Unlock()
	// 原来盯着的一批节点要让界面重新取一遍（新建的节点数靠根节点的子节点数变化被发现）
	s.unvalidate()
	return ClosedLoadResult{Loaded: loaded, Topics: len(topics)}, nil
}
