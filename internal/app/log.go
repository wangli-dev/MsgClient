package app

import (
	"bufio"
	"errors"
	"fmt"
	"os"
	"sort"
	"time"

	"github.com/wangli-dev/MsgClient/internal/core"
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
	LogMsg     = "msg"     // 收发消息：收到的和本程序发出的各记一条，日志页里能看历史消息（2026-12-28 用户）
)

// 一条日志记录的级别。
const (
	LogInfo  = "info"
	LogOK    = "ok"
	LogWarn  = "warn"
	LogFault = "error"
)

const (
	sessionLogMax   = 600 // 一个会话在内存里最多留多少条操作日志，超出的从最早的丢起
	serverLogMax    = 800 // 从服务器读回来的日志另外存一份，最多留这么多行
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
	Topic string `json:"topic,omitempty"` // 和哪个主题有关，只有订阅、发布、消息的记录才有
	Dir   string `json:"dir,omitempty"`   // 消息的方向：in 是收到的，out 是本程序发出的；只有消息日志有
	Size  int    `json:"size,omitempty"`  // 消息内容的字节数；只有消息日志有
}

// LogPage 是一批日志记录，以及这个会话目前一共留着的条数。
type LogPage struct {
	Items []LogEntry `json:"items"`
	Total int        `json:"total"`
	More  bool       `json:"more,omitempty"` // 从盘上读历史日志时：还有更早的没有返回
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
	lg := s.msgLog
	s.logMu.Unlock()
	if lg != nil {
		lg.Offer(entry, nil)
	}
	s.app.emit("session:log", s.conn.ID)
}

// logMessage 是接入管道每处理完一条消息（通过采集过滤的）调的回调：在日志里记一条消息日志。
// 记进内存里的消息日志环（有上限），同时交给存盘协程写进按天的日志文件。
// 消息密时这里很频繁，只做内存追加和非阻塞入队，不发界面事件（日志页按自己的节拍来取）。
func (s *session) logMessage(env *core.Envelope, seq uint64, preview, format string) {
	if env == nil {
		return
	}
	// 有消息进来（不是本机发出去的）就记一下，半秒最多发一次事件给界面：连接页签上的小图标据此亮绿色
	if !env.Out {
		nowMs := time.Now().UnixMilli()
		if prev := s.trafficEmit.Load(); nowMs-prev >= 500 && s.trafficEmit.CompareAndSwap(prev, nowMs) {
			s.app.emit("session:traffic", s.conn.ID)
		}
	}
	at := env.RecvAt
	if at.IsZero() {
		at = time.Now()
	}
	dir := "in"
	if env.Out {
		dir = "out"
	}
	entry := LogEntry{
		At: at.UnixMilli(), Kind: LogMsg, Level: LogInfo, Topic: env.Addr,
		Text: preview, Dir: dir, Size: len(env.Payload),
	}
	// 盘上的消息日志带上完整载荷和元数据（不存翻译，2026-12-29 用户）：
	// 内存里的历史淘汰了、或者程序重新打开以后，消息列表能接着从日志里翻出更早的消息
	payload := env.Payload
	truncated := false
	if s.maxPayload > 0 && len(payload) > s.maxPayload {
		payload = append([]byte(nil), payload[:s.maxPayload]...)
		truncated = true
	}
	data := &msgLogData{
		Payload: payload, Seq: seq, Nano: at.UnixNano(), Key: env.Key, QoS: env.QoS, Retain: env.Retain,
		Binary: env.Binary, Out: env.Out, Truncated: truncated, Format: format,
	}
	s.logMu.Lock()
	s.logSeq++
	entry.Seq = s.logSeq
	s.msgs = append(s.msgs, entry)
	if len(s.msgs) > logMsgMax {
		s.msgs = append([]LogEntry(nil), s.msgs[len(s.msgs)-logMsgMax:]...)
	}
	lg := s.msgLog
	s.logMu.Unlock()
	if lg != nil {
		lg.Offer(entry, data)
	}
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
	page := LogPage{Items: []LogEntry{}, Total: len(s.logs) + len(s.msgs) + len(s.server)}
	// 三份（操作日志、消息日志、服务器日志）都是按流水号排好的，各用一个游标从头取，每次取流水号最小的那个
	streams := [][]LogEntry{s.logs, s.msgs, s.server}
	idx := make([]int, len(streams))
	for k, list := range streams {
		for idx[k] < len(list) && list[idx[k]].Seq <= after {
			idx[k]++
		}
	}
	for len(page.Items) < limit {
		best := -1
		for k, list := range streams {
			if idx[k] >= len(list) {
				continue
			}
			if best < 0 || list[idx[k]].Seq < streams[best][idx[best]].Seq {
				best = k
			}
		}
		if best < 0 {
			break
		}
		page.Items = append(page.Items, streams[best][idx[best]])
		idx[best]++
	}
	return page, nil
}

// ClearLogs 清空一个连接的日志（内存里的操作日志、消息日志、服务器日志，以及盘上这个连接存下来的日志文件）。
// 正在进行的日志追踪不受影响，之后读到的内容接着记。
func (a *App) ClearLogs(id string) error {
	s, err := a.session(id)
	if err != nil {
		return err
	}
	s.logMu.Lock()
	s.logs, s.msgs, s.server = nil, nil, nil
	lg := s.msgLog
	s.logMu.Unlock()
	if lg != nil {
		lg.Clear()
	} else {
		clearLogDir(a.connLogDir(id))
	}
	// 清空以后没有历史了：之后这次会话新写的日志不再从盘上当历史读出来
	s.logMu.Lock()
	s.logBaseDay, s.logBaseSize, s.logBaseSeq = time.Now().Format(logDayLayout), 0, 0
	s.logMu.Unlock()
	s.mu.Lock()
	s.closedLoaded = false
	s.mu.Unlock()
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
	logs = append(logs, s.msgs...)
	s.logMu.Unlock()
	sort.Slice(logs, func(i, j int) bool { return logs[i].Seq < logs[j].Seq })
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

// writeLogLine 把一条记录写成一行：时间、级别、种类、内容。消息日志带上方向和主题。
func writeLogLine(w *bufio.Writer, e LogEntry) {
	extra := ""
	if e.Kind == LogMsg {
		dir := "收到"
		if e.Dir == "out" {
			dir = "发出"
		}
		extra = fmt.Sprintf("%s %s：", dir, e.Topic)
	}
	fmt.Fprintf(w, "[%s] %-5s %-7s %s%s\n", time.UnixMilli(e.At).Format("2006-01-02 15:04:05.000"), e.Level, e.Kind, extra, e.Text)
}
