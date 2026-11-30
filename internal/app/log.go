package app

import (
	"bufio"
	"errors"
	"fmt"
	"os"
	"time"
)

// 一条日志记录的种类。界面按种类筛选。
const (
	LogConnect = "connect" // 连接、断开、重连
	LogSub     = "sub"     // 订阅、取消订阅
	LogPub     = "pub"     // 发布
	LogClient  = "client"  // 客户端信息：监听上下线事件、从管理接口取客户端
	LogRecord  = "record"  // 录制
	LogServer  = "server"  // 服务器：从 EMQX 的日志追踪读回来的一行
	LogTrace   = "trace"   // 服务器日志追踪本身的开始、停止、出错
	LogFilter  = "filter"  // 采集过滤、字段翻译规则
	LogError   = "error"   // 适配器报告的问题
)

// 一条日志记录的级别。
const (
	LogInfo  = "info"
	LogOK    = "ok"
	LogWarn  = "warn"
	LogFault = "error"
)

const (
	sessionLogMax   = 2000 // 一个会话在内存里最多留多少条操作日志，超出的从最早的丢起
	serverLogMax    = 5000 // 从服务器读回来的日志另外存一份，最多留这么多行
	serverLogFooter = "（下面是从服务器读回来的日志，最上面的是最早的）"
)

// errNoLogs 表示这个连接还没有日志，没什么可保存的。
var errNoLogs = errors.New("还没有日志")

// LogEntry 是一个连接的日志里的一条记录：这个程序在这条连接上做了什么、服务器那边发生了什么。
// 每条打开的连接各有一份，断开不清空，关掉页签才释放。
type LogEntry struct {
	Seq   int64  `json:"seq"`             // 流水号，越新越大，界面用它增量拉取
	At    int64  `json:"at"`              // 时间，毫秒时间戳
	Kind  string `json:"kind"`            // 种类，见上面的一组常量
	Level string `json:"level"`           // 级别：info、ok、warn、error
	Text  string `json:"text"`            // 内容
	Topic string `json:"topic,omitempty"` // 和哪个主题有关，只有订阅、发布的记录才有
}

// LogPage 是一批日志记录，以及这个会话目前一共留着的条数。
type LogPage struct {
	Items []LogEntry `json:"items"`
	Total int        `json:"total"`
}

// log 往这个会话的日志里记一条。各个协程都会调用，所以自己加锁。
func (s *session) log(kind, level, text string) {
	s.logTopic(kind, level, "", text)
}

// logTopic 记一条和某个主题有关的日志，topic 为空时和 log 一样。记完发一个事件，界面上的日志页据此马上来取。
func (s *session) logTopic(kind, level, topic, text string) {
	s.logMu.Lock()
	s.logSeq++
	entry := LogEntry{Seq: s.logSeq, At: time.Now().UnixMilli(), Kind: kind, Level: level, Text: text, Topic: topic}
	s.logs = append(s.logs, entry)
	if len(s.logs) > sessionLogMax {
		// 整个换到新的切片上，老的让垃圾回收收走，不让底层数组一直占着地方
		s.logs = append([]LogEntry(nil), s.logs[len(s.logs)-sessionLogMax:]...)
	}
	s.logMu.Unlock()
	s.app.emit("session:log", s.conn.ID)
}

// logAll 一次记一批从服务器读回来的日志。服务器日志来得密，一次几百行是常事，所以不发事件，界面按固定的间隔来取。
func (s *session) logAll(entries []LogEntry) {
	s.logMu.Lock()
	for i := range entries {
		s.logSeq++
		entries[i].Seq = s.logSeq
	}
	s.server = append(s.server, entries...)
	if len(s.server) > serverLogMax {
		s.server = append([]LogEntry(nil), s.server[len(s.server)-serverLogMax:]...)
	}
	s.logMu.Unlock()
}

// SessionLogs 返回一个连接的日志里流水号大于 after 的记录，从旧到新，最多 limit 条；limit 不大于 0 时按 500 算。
// 操作日志和服务器日志各存一份，这里按流水号合在一起。一次返回不完时，调用方用最后一条的流水号接着拉取。
func (a *App) SessionLogs(id string, after int64, limit int) (LogPage, error) {
	s, err := a.session(id)
	if err != nil {
		return LogPage{}, err
	}
	if limit <= 0 || limit > sessionLogMax {
		limit = 500
	}
	s.logMu.Lock()
	defer s.logMu.Unlock()
	page := LogPage{Items: []LogEntry{}, Total: len(s.logs) + len(s.server)}
	// 两份都是按流水号排好的，各用一个游标从头取，每次取流水号小的那个
	i, j := 0, 0
	for i < len(s.logs) && s.logs[i].Seq <= after {
		i++
	}
	for j < len(s.server) && s.server[j].Seq <= after {
		j++
	}
	for len(page.Items) < limit && (i < len(s.logs) || j < len(s.server)) {
		takeOwn := j >= len(s.server) || (i < len(s.logs) && s.logs[i].Seq < s.server[j].Seq)
		if takeOwn {
			page.Items = append(page.Items, s.logs[i])
			i++
		} else {
			page.Items = append(page.Items, s.server[j])
			j++
		}
	}
	return page, nil
}

// ClearLogs 清空一个连接的日志。正在进行的日志追踪不受影响，之后读到的内容接着记。
func (a *App) ClearLogs(id string) error {
	s, err := a.session(id)
	if err != nil {
		return err
	}
	s.logMu.Lock()
	s.logs, s.server = nil, nil
	s.logMu.Unlock()
	return nil
}

// SaveLogs 把一个连接的日志存成文本文件，一行一条，可以直接发给别人排查问题。用户取消保存时返回空串。
func (a *App) SaveLogs(id string) (string, error) {
	s, err := a.session(id)
	if err != nil {
		return "", err
	}
	s.logMu.Lock()
	logs, server := append([]LogEntry(nil), s.logs...), append([]LogEntry(nil), s.server...)
	s.logMu.Unlock()
	if len(logs) == 0 && len(server) == 0 {
		return "", errNoLogs
	}
	path, err := a.host.SaveDialog("保存日志", "msgclient-log-"+time.Now().Format("20060102-150405")+".txt", "*.txt")
	if err != nil || path == "" {
		return "", err
	}
	f, err := os.Create(path)
	if err != nil {
		return "", fmt.Errorf("创建日志文件失败: %w", err)
	}
	defer f.Close()
	w := bufio.NewWriter(f)
	fmt.Fprintf(w, "—— %s 的日志，导出于 %s ——\n", s.conn.Name, time.Now().Format(time.RFC3339))
	for _, e := range logs {
		writeLogLine(w, e)
	}
	if len(server) > 0 {
		fmt.Fprintf(w, "\n%s\n", serverLogFooter)
		for _, e := range server {
			writeLogLine(w, e)
		}
	}
	if err := w.Flush(); err != nil {
		return "", fmt.Errorf("写入日志文件失败: %w", err)
	}
	return path, nil
}

// writeLogLine 把一条记录写成一行：时间、级别、种类、内容。
func writeLogLine(w *bufio.Writer, e LogEntry) {
	fmt.Fprintf(w, "[%s] %-5s %-7s %s\n", time.UnixMilli(e.At).Format("2006-01-02 15:04:05.000"), e.Level, e.Kind, e.Text)
}
