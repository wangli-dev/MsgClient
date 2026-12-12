// 历史保存到本地：把收到的消息追加写进数据目录 history 文件夹下的一个文件，
// 重新打开这条连接时读回来（接在内存历史后面继续用），除非用户清掉。
// 开关是连接配置里的“历史保存到本地”（KeepHistory），按连接存；没存过按关着算（2026-12-11 用户：本地保存默认关闭）。
package app

import (
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"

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

// attachHistory 打开这条连接的本地历史：开关开着时读回旧消息、装进内存、开始把新消息写进文件。
// 返回本次装回的消息条数。开关关着时不动文件（已存的消息保留在盘上，等下次开着再加载）。
func (a *App) attachHistory(s *session, c Connection) (int, error) {
	if !keepHistory(&c) {
		return 0, nil
	}
	path := a.historyPath(c.ID)
	msgs, bad, err := core.LoadFile(path)
	if err != nil {
		return 0, err
	}
	loaded := 0
	if len(msgs) > 0 {
		// 先按流水号从旧到新排一遍再装，装入的顺序才有意义（文件本身按到达先后追加，一般已经有序）
		sort.Slice(msgs, func(i, j int) bool { return msgs[i].Seq < msgs[j].Seq })
		s.pipe.Write(func(t *core.Tree, st *core.Store) {
			for i := range msgs {
				m := &msgs[i]
				// 流水号重新分配：文件里记的是上一次会话的编号，要接着现在内存里的往下编
				m.Seq = st.NextSeq()
				// 缩略内容现算：内存里不再每条存一份
				pv := core.Preview(m.Payload)
				leaf := t.Add(m.Topic, m.Retain, m.Size, pv, m.Trans, m.RecvAt, m.Seq)
				st.Add(&core.Envelope{
					Addr: m.Topic, Key: m.Key, Payload: m.Payload, Trans: m.Trans,
					QoS: m.QoS, Retain: m.Retain, Binary: m.Binary, Out: m.Out, RecvAt: m.RecvAt,
				}, leaf, m.Seq, m.Format)
			}
		})
		loaded = len(msgs)
	}
	// 打开存盘：从现在起新收到的消息写进文件。文件大小沿用这条连接的历史存储上限（默认 64 MB），到了只留最新的一半
	storeCfg := c.Store
	storeCfg.Normalize()
	h, err := core.OpenHistoryStore(path, storeCfg.MaxBytes)
	if err != nil {
		// 存盘开不起来不算连接失败：内存历史照常，把原因报出来
		return loaded, err
	}
	h.Start()
	s.pipe.SetHistory(h)
	s.mu.Lock()
	s.historyFile = h
	s.mu.Unlock()
	if bad > 0 {
		s.log(LogConnect, LogWarn, fmt.Sprintf("本地历史文件里有 %d 行读不出来（多半是程序上次意外退出写坏的），跳过了", bad))
	}
	return loaded, nil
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
// 开着→关着：立即停止存盘（文件保留）；关着→开着：连接打开着时立刻把文件里已有的消息装回内存并开始存盘。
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
		_, err := a.attachHistory(s, conn)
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
			if _, err := a.attachHistory(s, c); err != nil {
				s.log(LogConnect, LogWarn, "重新开始本地历史存盘失败："+err.Error())
			}
		}
	}
	if len(failed) > 0 {
		return total, fmt.Errorf("%d 条连接的历史文件清不掉：%s", len(failed), strings.Join(failed, "、"))
	}
	return total, nil
}

// removeHistoryFile 删除一条连接的历史文件（删连接时用）。
func (a *App) removeHistoryFile(id string) {
	core.DeleteFile(a.historyPath(id))
}
