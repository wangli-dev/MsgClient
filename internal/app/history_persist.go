// 历史保存到本地：把收到的消息追加写进数据目录 history 文件夹下的一个文件，
// 重新打开这条连接时读回来（接在内存历史后面继续用），除非用户清掉。
// 打开开关的时候，内存里已经收到的消息也补写进去（2026-12-15 用户：本地保存要能保存已接收的历史消息）。
// 开关是连接配置里的“历史保存到本地”（KeepHistory），按连接存；没存过按关着算（2026-12-11 用户：本地保存默认关闭）。
package app

import (
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"github.com/wangli-dev/MsgClient/internal/core"
)

// historyDir 返回历史文件的目录（数据目录下的 history 文件夹）。
func (a *App) historyDir() string {
	return filepath.Join(a.dirs.Root, "history")
}

// historyPath 返回一条连接的历史文件路径。
func (a *App) historyPath(id string) string {
	// 连接编号是随机十六进制串，可以放心当文件名用
	return filepath.Join(a.historyDir(), id+".log")
}

// keepHistory 判断一条连接的“历史保存到本地”开关。没存过这一项（旧配置，或者从没切换过）按关着算。
func keepHistory(c *Connection) bool {
	return c.KeepHistory != nil && *c.KeepHistory
}

// attachHistory 打开这条连接的本地历史：开关开着时把文件里的消息装进内存、把内存里已经收到的补写进文件，
// 之后新收到的消息接着写。返回本次从文件装回内存的条数。开关关着时不动文件（已存的消息保留在盘上，等下次开着再加载）。
func (a *App) attachHistory(s *session, c Connection) (int, error) {
	return a.attachHistoryFill(s, c, true)
}

// attachHistoryFill 和 attachHistory 一样，fill 为假时不把内存里已有的消息补写进文件（清空历史文件之后用：
// 用户要清的是磁盘上的那一份，补写会把刚清掉的消息又写回去）。
func (a *App) attachHistoryFill(s *session, c Connection, fill bool) (int, error) {
	if !keepHistory(&c) {
		return 0, nil
	}
	path := a.historyPath(c.ID)
	msgs, bad, err := core.LoadFile(path)
	if err != nil {
		return 0, err
	}
	// 按到达时间从旧到新排一遍再装，装入的顺序才有意义（文件本身按到达先后追加，一般已经有序）
	sort.Slice(msgs, func(i, j int) bool { return msgs[i].RecvAt.Before(msgs[j].RecvAt) })
	// 打开存盘：从现在起新收到的消息写进文件。文件大小沿用这条连接的历史存储上限（默认 64 MB），到了只留最新的一半。
	// 先开起来，装旧消息、补写这段时间里进来的消息不会漏掉（它们排在队列后面，写进文件时接在旧消息后面）
	storeCfg := c.Store
	storeCfg.Normalize()
	h, err := core.OpenHistoryStore(path, storeCfg.MaxBytes)
	if err != nil {
		// 存盘开不起来不算连接失败：内存历史照常，把原因报出来
		return 0, err
	}
	h.Start()
	// 文件里最后一条的到达时间：补写只补它之后的
	var fileLatest time.Time
	for i := range msgs {
		if msgs[i].RecvAt.After(fileLatest) {
			fileLatest = msgs[i].RecvAt
		}
	}
	// 装回、补写、开始存盘三件事在同一把写锁里做完：这中间没有消息会被处理，补写的快照和之后进来的消息
	// 正好接上——快照里的不会再被写一遍，快照之后进来的也不会漏。SetHistory 只换一个指针，不碰存储，在锁里调没问题
	var loaded, filled int
	s.pipe.Write(func(t *core.Tree, st *core.Store) {
		loaded = importHistory(t, st, msgs)
		// 已经收到的消息补写进文件：开着本地保存之前收到的那些原来只在内存里，关掉程序就没了
		// （2026-12-15 用户：本地保存要能保存已接收的历史消息）
		if fill {
			filled = fillHistory(h, st.Snapshot(), fileLatest)
		}
		s.pipe.SetHistory(h)
	})
	s.mu.Lock()
	s.historyFile = h
	s.mu.Unlock()
	if bad > 0 {
		s.log(LogConnect, LogWarn, fmt.Sprintf("本地历史文件里有 %d 行读不出来（多半是程序上次意外退出写坏的），跳过了", bad))
	}
	if filled > 0 {
		s.log(LogConnect, LogInfo, fmt.Sprintf("已把收到的 %d 条消息补写进本地历史", filled))
	}
	return loaded, nil
}

// importHistory 把本地历史文件里的消息装回内存，返回装进去的条数。调用方已经持有管道的写锁。
//
// 只装内存里还没有的那一段（按到达时间）。开着本地保存的连接再连一次（断了重连、关掉页签再打开、切到别的页签
// 再回来）时，文件里前面的那一大段就是现在内存里已经有的，整份再装一遍会在列表里出现两份同样的消息、
// 内存也白占一倍。文件里比内存里最新一条还新的（上次退出前写进去、这次还没收到的）才装进来。
//
// 装进来的消息用文件里的流水号（上一次会话的编号），不重新编号：文件里前面的那些和本次会话已经收到的是同一段数，
// 编号落进同一段的空档里，列表按流水号排出来的先后和实际到达的先后一致；重新编号会让这些旧消息排到新消息后面。
// 只有文件里的编号不大于现在分配的进度（前面被裁掉过一段）时才往上挪，保证不会和已有的撞号。
func importHistory(t *core.Tree, st *core.Store, msgs []core.Stored) int {
	// 内存里最新一条的到达时间：文件里不比它新的都是已经有的（或者比手上这批还旧的）
	var cutoff time.Time
	if last := st.LatestOf(); last != nil {
		cutoff = last.RecvAt
	}
	n := 0
	for i := range msgs {
		m := &msgs[i]
		if !cutoff.IsZero() && !m.RecvAt.After(cutoff) {
			continue
		}
		if st.Get(m.Seq) != nil {
			// 这个编号内存里已经占着（另一条消息）：往上找最近的空号
			for st.Get(m.Seq) != nil {
				m.Seq++
			}
		}
		if m.Seq <= st.Seq() {
			// 编号比分配到的进度还小（文件前面被裁掉过一段）：接着往下编
			m.Seq = st.NextSeq()
		} else {
			// 进度要跟着抬到这个编号之后，之后新收到的消息不会和它撞号
			st.SkipTo(m.Seq)
		}
		// 缩略内容现算：内存里不再每条存一份
		pv := core.Preview(m.Payload)
		leaf := t.Add(m.Topic, m.Retain, m.Size, pv, m.Trans, m.RecvAt, m.Seq)
		st.Add(&core.Envelope{
			Addr: m.Topic, Key: m.Key, Payload: m.Payload, Trans: m.Trans,
			QoS: m.QoS, Retain: m.Retain, Binary: m.Binary, Out: m.Out, RecvAt: m.RecvAt,
		}, leaf, m.Seq, m.Format)
		n++
	}
	return n
}

// fillHistory 把内存里已经收到的消息补写进本地历史文件，返回写进去的条数。
// 只补文件里还没有的那一段（按到达时间比文件里最后一条新的），已经在文件里的不再写一遍：
// 开着本地保存的连接重新连接、重新打开页签时，内存里前面那一大段就是文件里已经有的。
func fillHistory(h *core.HistoryStore, all []*core.Stored, fileLatest time.Time) int {
	n := 0
	for _, st := range all {
		if !fileLatest.IsZero() && !st.RecvAt.After(fileLatest) {
			continue
		}
		if !h.Offer(st) {
			break
		}
		n++
	}
	return n
}

// detachHistory 停止一条连接的本地历史存盘：排空队列、落盘、关文件。
func (a *App) detachHistory(s *session) {
	s.mu.Lock()
	h := s.historyFile
	s.historyFile = nil
	s.mu.Unlock()
	if h != nil {
		s.pipe.SetHistory(nil)
		h.Stop()
	}
}

// HistoryInfo 是一条连接的本地历史占用情况，发给界面。
type HistoryInfo struct {
	Kept     bool   `json:"kept"`     // “保存到本地”开关现在的状态
	Messages int    `json:"messages"` // 文件里存着的消息条数
	Bytes    int64  `json:"bytes"`    // 文件大小
	Path     string `json:"path"`     // 文件路径
}

// SessionHistory 返回一条连接的本地历史占用情况。连接没打开时也能看。
func (a *App) SessionHistory(id string) (HistoryInfo, error) {
	conn, ok := a.store.Get(id)
	if !ok {
		return HistoryInfo{}, fmt.Errorf("连接不存在")
	}
	info := HistoryInfo{Kept: keepHistory(&conn)}
	path := a.historyPath(id)
	// 存盘开着时读存盘器记着的数（不读文件）；没开着时读文件
	a.mu.Lock()
	s := a.sessions[id]
	a.mu.Unlock()
	if s != nil {
		s.mu.Lock()
		h := s.historyFile
		s.mu.Unlock()
		if h != nil {
			info.Path = path
			info.Messages, info.Bytes = h.Stats()
			return info, nil
		}
	}
	st := core.FileStats(path)
	info.Messages, info.Bytes, info.Path = st.Messages, st.Bytes, st.Path
	return info, nil
}

// SetKeepHistory 切换一条连接的“历史保存到本地”开关并保存配置。返回切换后的状态。
// 开着→关着：立即停止存盘（文件保留）；关着→开着：连接打开着时立刻把文件里已有的消息装回内存、
// 把内存里已经收到的消息补写进文件，然后开始存盘。
func (a *App) SetKeepHistory(id string, on bool) (bool, error) {
	conn, ok := a.store.Get(id)
	if !ok {
		return false, fmt.Errorf("连接不存在")
	}
	conn.KeepHistory = &on
	if err := a.store.Put(conn); err != nil {
		return on, err
	}
	a.mu.Lock()
	s := a.sessions[id]
	a.mu.Unlock()
	if s == nil {
		return on, nil
	}
	if !on {
		a.detachHistory(s)
		return on, nil
	}
	if _, err := a.attachHistory(s, conn); err != nil {
		return on, err
	}
	return on, nil
}

// ClearSessionHistory 清空一条连接的本地历史文件。存盘开着时先停存盘、清完再重新开始，
// 免得队列里剩下的旧消息又被写回去。
func (a *App) ClearSessionHistory(id string) error {
	conn, ok := a.store.Get(id)
	if !ok {
		return fmt.Errorf("连接不存在")
	}
	a.mu.Lock()
	s := a.sessions[id]
	a.mu.Unlock()
	if s != nil {
		a.detachHistory(s)
	}
	if err := core.ClearFile(a.historyPath(id)); err != nil {
		return err
	}
	if s != nil && keepHistory(&conn) {
		_, err := a.attachHistoryFill(s, conn, false)
		return err
	}
	return nil
}

// HistoryTotals 是全部连接的本地历史加起来有多少，给“清理所有连接”的确认框看。
type HistoryTotals struct {
	Connections int   `json:"connections"` // 有历史文件的连接数
	Messages    int   `json:"messages"`    // 一共存着多少条
	Bytes       int64 `json:"bytes"`       // 一共占多少字节
}

// AllSessionHistory 汇总所有连接的本地历史占用。只算有文件的连接，没存过的连接不算在里面。
func (a *App) AllSessionHistory() HistoryTotals {
	var total HistoryTotals
	for _, c := range a.store.List() {
		info, err := a.SessionHistory(c.ID)
		if err != nil {
			continue
		}
		if info.Bytes == 0 && info.Messages == 0 {
			continue
		}
		total.Connections++
		total.Messages += info.Messages
		total.Bytes += info.Bytes
	}
	return total
}

// ClearAllSessionHistory 清空所有连接的本地历史文件，返回清理前的汇总。
// 和清一条连接一样：存盘开着时先停、清完再开，免得队列里的旧消息又写回去。某个文件清不掉不中断，最后一起报出来。
func (a *App) ClearAllSessionHistory() (HistoryTotals, error) {
	total := a.AllSessionHistory()
	var failed []string
	for _, c := range a.store.List() {
		a.mu.Lock()
		s := a.sessions[c.ID]
		a.mu.Unlock()
		path := a.historyPath(c.ID)
		// 没存过历史、也没开着的连接不碰：省得给每条连接都造一个空文件出来
		if _, err := os.Stat(path); err != nil && s == nil {
			continue
		}
		if s != nil {
			a.detachHistory(s)
		}
		if err := core.ClearFile(path); err != nil {
			failed = append(failed, c.Name)
			continue
		}
		if s != nil && keepHistory(&c) {
			if _, err := a.attachHistoryFill(s, c, false); err != nil {
				s.log(LogConnect, LogWarn, "重新开始本地历史存盘失败："+err.Error())
			}
		}
	}
	if len(failed) > 0 {
		return total, fmt.Errorf("%d 条连接的历史文件清不掉：%s", len(failed), strings.Join(failed, "、"))
	}
	return total, nil
}

// ShowHistoryFolder 在系统的文件管理器里打开一条连接的本地历史文件所在的文件夹（文件存在时顺手选中它）。
func (a *App) ShowHistoryFolder(id string) error {
	if _, ok := a.store.Get(id); !ok {
		return fmt.Errorf("连接不存在")
	}
	if a.host == nil {
		return nil
	}
	path := a.historyPath(id)
	if _, err := os.Stat(path); err == nil {
		return a.host.ShowInFolder(path)
	}
	if err := os.MkdirAll(a.historyDir(), 0o755); err != nil {
		return fmt.Errorf("创建历史保存目录失败: %w", err)
	}
	return a.host.ShowInFolder(a.historyDir())
}

// removeHistoryFile 删除一条连接的历史文件（删连接时用）。
func (a *App) removeHistoryFile(id string) {
	core.DeleteFile(a.historyPath(id))
}
