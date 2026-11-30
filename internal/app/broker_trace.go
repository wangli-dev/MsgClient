package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

const (
	traceChunk      = 256 << 10 // 每次从服务器读多少字节的追踪日志
	tracePollEvery  = time.Second
	traceMinMinutes = 5       // 追踪最短多久到期
	traceMaxMinutes = 24 * 60 // 追踪最长多久到期
)

// TraceState 是一个连接上服务器日志追踪的状态。没有在追踪、也没有刚刚停下的追踪时各项都是零值。
type TraceState struct {
	On    bool   `json:"on"`    // 是不是正在追踪
	Name  string `json:"name"`  // 追踪在服务器上的名字
	Type  string `json:"type"`  // 追踪的对象：clientid、topic、ip
	Value string `json:"value"` // 追踪的对象，例如客户端标识、主题过滤器
	Since int64  `json:"since"` // 开始时间，毫秒时间戳
	Lines int64  `json:"lines"` // 到现在为止读到的行数
	Err   string `json:"err"`   // 中途停下的原因，正常停止时为空
}

// traceRun 是一次服务器日志追踪，正在进行的或者刚刚结束的。
type traceRun struct {
	st      TraceState
	api     *brokerAPI
	until   time.Time // 服务器上的追踪到这个时间自动到期
	reason  string    // 不是由用户停下的原因，例如服务器上的追踪不见了
	cancel  context.CancelFunc
	done    chan struct{}
	lines   atomic.Int64
	endOnce sync.Once
}

// StartTrace 在 EMQX 服务器上开一个日志追踪，把服务器记下来的这个客户端（或者某个主题）收发的报文实时读回来，放进这条连接的日志里。
// kind 是追踪的对象：clientid（value 为空时用这条连接自己的客户端标识）、topic（value 是主题过滤器）、ip（value 是客户端的地址）。
// encode 是服务器记录内容的方式：text 原样记、hex 记成十六进制、hidden 不记内容。minutes 是追踪在服务器上自动到期的时长，不大于 0 时按 60 分钟算。
//
// 这会在服务器上新建一条追踪、往服务器上写一个日志文件。停止追踪时（用户点停止、断开连接、关掉页签、退出程序）会把它删掉；
// 到了时长服务器自己也会停。只支持 EMQX 5.8 及以上的管理接口。
func (a *App) StartTrace(id, kind, value, encode string, minutes int) (TraceState, error) {
	s, err := a.session(id)
	if err != nil {
		return TraceState{}, err
	}
	conn, ok := a.store.Get(id)
	if !ok {
		conn = s.conn
	}
	if conn.Protocol != ProtocolMQTT {
		return TraceState{}, errors.New("只有 MQTT 的 Broker（EMQX）有日志追踪")
	}
	value = strings.TrimSpace(value)
	switch kind {
	case "clientid":
		// 追踪这条连接自己：客户端标识以适配器实际上用的为准，没连上时用配置里填的
		if value == "" {
			value = s.status().ClientID
		}
		if value == "" {
			value = conn.MQTT.ClientID
		}
		if value == "" {
			return TraceState{}, errors.New("不知道这条连接的客户端标识。连上之后再追踪，或者自己填一个")
		}
	case "topic":
		if value == "" {
			return TraceState{}, errors.New("请填写要追踪的主题过滤器")
		}
	case "ip":
		if value == "" {
			return TraceState{}, errors.New("请填写要追踪的客户端地址")
		}
	default:
		return TraceState{}, errors.New("追踪的对象只能是客户端、主题或者地址")
	}
	switch encode {
	case "", "text", "hex", "hidden":
	default:
		return TraceState{}, errors.New("记录内容的方式只能是原样、十六进制或者不记")
	}
	if encode == "" {
		encode = "text"
	}
	if minutes <= 0 {
		minutes = 60
	}
	minutes = min(max(minutes, traceMinMinutes), traceMaxMinutes)
	// 这条连接上已经有追踪在跑：先把它停掉、从服务器上删掉
	a.stopTrace(s)
	b, err := a.brokerAPIOf(conn)
	if err != nil {
		return TraceState{}, err
	}
	if b.ver != "5" {
		b.close()
		return TraceState{}, errors.New("EMQX 4 的管理接口不能在线读取日志追踪。请到它的控制台里用“日志追踪”，追踪结束后把文件下载下来看")
	}
	now := time.Now()
	ctx, cancel := context.WithCancel(context.Background())
	run := &traceRun{
		st:  TraceState{On: true, Name: "msgclient-" + conn.ID, Type: kind, Value: value, Since: now.UnixMilli()},
		api: b, until: now.Add(time.Duration(minutes) * time.Minute),
		cancel: cancel, done: make(chan struct{}),
	}
	if err := a.createTrace(b, run, encode); err != nil {
		cancel()
		b.close()
		return TraceState{}, err
	}
	s.traceMu.Lock()
	s.trace = run
	s.traceMu.Unlock()
	s.log(LogTrace, LogOK, fmt.Sprintf("开始在服务器上追踪%s %s（内容%s，%d 分钟后自动到期）",
		traceKindName(kind), value, traceEncodeName(encode), minutes))
	go a.traceLoop(ctx, s, run)
	return a.TraceStateOf(id), nil
}

// createTrace 在服务器上新建一条追踪。同名的那条还在时（多半是上一次程序意外退出留下的）先删掉再建。
func (a *App) createTrace(b *brokerAPI, run *traceRun, encode string) error {
	ctx, cancel := context.WithTimeout(context.Background(), brokerAPITimeout)
	defer cancel()
	body := map[string]any{
		"name": run.st.Name, "type": run.st.Type, run.st.Type: run.st.Value,
		"payload_encode": encode, "payload_limit": 1024, "formatter": "text",
		"start_at": time.Now().Format(time.RFC3339), "end_at": run.until.Format(time.RFC3339),
	}
	err := b.post(ctx, "/api/v5/trace", body, nil)
	if emqxStatus(err) == http.StatusConflict {
		// 409：要么同名的那条还在，要么服务器上已经有另一条追踪盯着同一个对象
		var e *emqxError
		if errors.As(err, &e) && strings.Contains(strings.ToLower(e.text), "already exists") {
			_ = b.del(ctx, "/api/v5/trace/"+url.PathEscape(run.st.Name))
			err = b.post(ctx, "/api/v5/trace", body, nil)
		} else {
			return errors.New("服务器上已经有另一条追踪盯着同一个对象（多半是上一次没有停掉的）。请到 EMQX 控制台的“诊断 → 日志追踪”里删掉它，或者直接看那一条")
		}
	}
	if err != nil {
		if emqxStatus(err) == http.StatusNotFound {
			return errors.New("这个 EMQX 的管理接口没有日志追踪，需要 5.8 及以上")
		}
		return fmt.Errorf("在服务器上新建追踪失败：%v", err)
	}
	return nil
}

// traceLoop 不停地从服务器读追踪日志的新内容，一行一行记进这条连接的日志，直到被停下或者追踪自己结束。
// 追踪自己结束时（到了时间、服务器上的追踪不见了、一直读不到），由这里收尾；被停下时由 stopTrace 收尾。
func (a *App) traceLoop(ctx context.Context, s *session, run *traceRun) {
	defer close(run.done)
	var partial []byte // 最后不满一行的部分，等下一次读回来凑齐
	pos := 0           // 已经读到文件的第几个字节
	var failSince time.Time
	var failText string
	stop := func(reason string) {
		run.reason = reason
		a.endTrace(s, run)
	}
	for {
		if ctx.Err() != nil {
			return
		}
		if time.Now().After(run.until) {
			stop("追踪到了设定的时长，服务器已经自动结束它")
			return
		}
		reqCtx, cancel := context.WithTimeout(ctx, brokerAPITimeout)
		raw, err := run.api.getText(reqCtx, fmt.Sprintf("/api/v5/trace/%s/log?bytes=%d&position=%d", url.PathEscape(run.st.Name), traceChunk, pos))
		cancel()
		if err != nil {
			if ctx.Err() != nil {
				return
			}
			switch emqxStatus(err) {
			case http.StatusNotFound:
				// 追踪在服务器上没有了：到了时间，或者被人在控制台里删了
				stop("追踪在服务器上已经不存在（到了时间自动结束了，或者被人在控制台里删掉了）")
				return
			case http.StatusBadRequest, http.StatusServiceUnavailable:
				stop(err.Error())
				return
			case http.StatusUnauthorized:
				stop("管理接口的账号或密码不对")
				return
			}
			// 网络抖动、服务器一时忙不过来：接着试。连续一分钟都读不到才算断
			if failSince.IsZero() {
				failSince, failText = time.Now(), err.Error()
			} else if time.Since(failSince) > time.Minute {
				stop("连续一分钟读不到服务器上的追踪日志：" + failText)
				return
			}
			if !sleep(ctx, tracePollEvery) {
				return
			}
			continue
		}
		failSince = time.Time{}
		var resp struct {
			Items string `json:"items"`
			Meta  struct {
				Position int `json:"position"`
			} `json:"meta"`
		}
		if json.Unmarshal(raw, &resp) != nil {
			stop("管理接口对读取追踪日志的应答认不出来，需要 EMQX 5.8 及以上")
			return
		}
		if resp.Meta.Position < pos {
			// 读到的位置比上一次还靠前：服务器上的文件换了新的，从头读
			pos, partial = 0, nil
		}
		if n := len(resp.Items); n > 0 {
			pos += n
			partial = append(partial, resp.Items...)
			// 按行切开，最后不满一行的留着
			if i := bytesLastNewline(partial); i >= 0 {
				a.logServerLines(s, run, string(partial[:i]))
				partial = append([]byte(nil), partial[i+1:]...)
			} else if len(partial) > 1<<20 {
				// 一行就超过 1MB，不像是正常的日志，丢掉重新对齐
				partial = nil
			}
		}
		if !sleep(ctx, tracePollEvery) {
			return
		}
	}
}

// bytesLastNewline 返回 b 里最后一个换行符的位置，没有时返回 -1。
func bytesLastNewline(b []byte) int {
	for i := len(b) - 1; i >= 0; i-- {
		if b[i] == '\n' {
			return i
		}
	}
	return -1
}

// logServerLines 把从服务器读回来的一段日志按行记进这条连接的日志。一次记一批，不逐行发事件。
func (a *App) logServerLines(s *session, run *traceRun, block string) {
	now := time.Now().UnixMilli()
	entries := make([]LogEntry, 0, 32)
	for _, line := range strings.Split(block, "\n") {
		line = strings.TrimRight(line, "\r")
		if strings.TrimSpace(line) == "" {
			continue
		}
		entries = append(entries, LogEntry{Kind: LogServer, Level: serverLogLevel(line), At: now, Text: line})
	}
	if len(entries) == 0 {
		return
	}
	s.logAll(entries)
	run.lines.Add(int64(len(entries)))
}

// serverLogLevel 按一行日志里的级别标记判断它的级别：[error] 是错误，[warning] 是警告，其余是普通信息。
func serverLogLevel(line string) string {
	lower := strings.ToLower(line)
	switch {
	case strings.Contains(lower, "[error]"), strings.Contains(lower, "[critical]"):
		return LogFault
	case strings.Contains(lower, "[warning]"):
		return LogWarn
	}
	return LogInfo
}

// sleep 等一会儿。等待期间 ctx 被取消时返回 false。
func sleep(ctx context.Context, d time.Duration) bool {
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
		return false
	case <-t.C:
		return true
	}
}

// StopTrace 停止一个连接上的日志追踪，并在服务器上把它删掉。没有在追踪时什么都不做，返回零值。
func (a *App) StopTrace(id string) (TraceState, error) {
	s, err := a.session(id)
	if err != nil {
		return TraceState{}, err
	}
	return a.stopTrace(s), nil
}

// stopTrace 结束一个会话上的日志追踪：停下读取，在服务器上把追踪删掉。没有在追踪时返回零值。
func (a *App) stopTrace(s *session) TraceState {
	s.traceMu.Lock()
	run := s.trace
	s.trace = nil
	s.traceMu.Unlock()
	if run == nil {
		return TraceState{}
	}
	run.cancel()
	<-run.done
	a.endTrace(s, run)
	return run.st
}

// endTrace 收尾一次追踪：在服务器上把它删掉，整理状态，写一条日志。无论追踪是怎么结束的都只收尾一次。
// 调用之前读取必须已经停下（run.done 已经关掉，或者就是读取协程自己在调用）。
func (a *App) endTrace(s *session, run *traceRun) {
	run.endOnce.Do(func() {
		delCtx, cancel := context.WithTimeout(context.Background(), brokerAPITimeout)
		delErr := run.api.del(delCtx, "/api/v5/trace/"+url.PathEscape(run.st.Name))
		cancel()
		run.api.close()
		run.cancel()
		run.st.On, run.st.Lines = false, run.lines.Load()
		level, text := LogInfo, fmt.Sprintf("已经停止追踪%s %s，并把它从服务器上删掉", traceKindName(run.st.Type), run.st.Value)
		if run.reason != "" {
			level, text = LogWarn, "服务器日志追踪已经停止："+run.reason
		}
		run.st.Err = run.reason
		if delErr != nil && emqxStatus(delErr) != http.StatusNotFound {
			// 服务器上留着一条追踪和一个还在长的日志文件，必须告诉用户
			run.st.Err = strings.TrimSpace(run.reason+" ") + "在服务器上删除追踪失败，请到 EMQX 控制台的“诊断 → 日志追踪”里手动删掉 " + run.st.Name + "。"
			level, text = LogFault, run.st.Err
		}
		s.log(LogTrace, level, text)
	})
}

// TraceStateOf 返回一个连接上日志追踪的状态，正在追踪时带着最新的行数。没有在追踪时返回零值。
func (a *App) TraceStateOf(id string) TraceState {
	s, err := a.session(id)
	if err != nil {
		return TraceState{}
	}
	s.traceMu.Lock()
	defer s.traceMu.Unlock()
	if s.trace == nil {
		return TraceState{}
	}
	st := s.trace.st
	st.Lines = s.trace.lines.Load()
	return st
}

// traceKindName 是追踪对象给人看的叫法。
func traceKindName(kind string) string {
	switch kind {
	case "topic":
		return "主题"
	case "ip":
		return "地址"
	}
	return "客户端"
}

// traceEncodeName 是记录内容的方式给人看的叫法。
func traceEncodeName(encode string) string {
	switch encode {
	case "hex":
		return "记成十六进制"
	case "hidden":
		return "不记"
	}
	return "原样记"
}
