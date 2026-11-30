package core

import (
	"bufio"
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode/utf8"
)

// 录制的方向，写进记录里让看文件的人分得清是收到的还是本程序发出的。
const (
	RecordIn  = "in"  // 收到的消息
	RecordOut = "out" // 本程序发出的消息
)

// 录制文件的格式。
const (
	RecordJSONL = "jsonl" // 每行一条 JSON 记录
	RecordText  = "txt"   // 一条消息写成一段，给人看
)

const (
	recordQueue         = 16384       // 录制队列的容量，满了就丢弃并计数，不拖住接收
	recordFlushEvery    = time.Second // 隔多久把缓冲里的内容落一次盘，程序意外退出时最多丢这么多
	recordMaxPayload    = 1 << 20     // 单条载荷最多写进文件的字节数
	recordDefaultMaxLen = 512 << 20   // 文件大小的默认上限
)

// recordHelp 是写在 JSON Lines 文件开头、说明这种文件怎么读的一段话，交给 AI 分析时它靠这段话理解文件。
const recordHelp = "MsgClient 录制的消息。每行一条 JSON 记录：type 为 meta 的是这份说明，msg 的是一条消息" +
	"（dir 为 in 是这个客户端收到的，out 是它发出的），summary 的是结尾的汇总。payload 是消息内容，encoding 为 base64 时内容是 Base64。" +
	"trans 是用户给数字取值配的翻译（格式“字段名: 含义”），分析时优先用它理解 payload 里的状态码。"

// RecordItem 是交给录制器的一条消息。
type RecordItem struct {
	Env     *Envelope // 消息本身
	Seq     uint64    // 在历史里的流水号，本程序发出的消息没有流水号时为 0
	Latency int64     // 从发送到到达经过的毫秒数，算不出来时为 -1
	Dir     string    // 方向，RecordIn 或 RecordOut
}

// RecordMeta 是写在录制文件开头的说明，看文件的人（或者 AI）靠它知道这批消息从哪来、录了什么。
type RecordMeta struct {
	Connection string   `json:"connection"` // 连接的名称
	Protocol   string   `json:"protocol"`   // 协议，例如 MQTT 5.0
	Address    string   `json:"address"`    // 连接的地址
	Topics     []string `json:"topics"`     // 录制的主题范围，为空表示整个连接
	StartedAt  string   `json:"startedAt"`  // 开始时间
	Note       string   `json:"note"`       // 用户写的备注，例如想让 AI 重点分析什么
}

// RecordConfig 是开始一次录制的参数。
type RecordConfig struct {
	Path     string            // 输出文件，所在目录会自动创建，同名文件会被覆盖
	Format   string            // jsonl 或 txt
	Pretty   bool              // 文本格式里，内容是 JSON 的消息是否美化后再写
	MaxBytes int64             // 文件大小上限，到了就自动停止；不大于 0 时用默认值
	Match    func(string) bool // 只录制主题匹配的消息；为空表示不限
	Meta     RecordMeta        // 写在文件开头的说明
}

// RecordTotals 是录制的进度和结果。
type RecordTotals struct {
	Messages uint64 `json:"messages"` // 写进文件的消息数
	Bytes    int64  `json:"bytes"`    // 写进文件的字节数
	Dropped  uint64 `json:"dropped"`  // 磁盘写入跟不上、没有录进去的消息数
	Since    int64  `json:"since"`    // 开始时间，毫秒时间戳
	Err      string `json:"err"`      // 录制中途停下的原因，正常结束时为空
}

// Recorder 把消息写进一个文件。它有自己的协程和队列：接收路径上只把消息放进队列，
// 格式化和写盘都在录制协程里做，磁盘慢的时候接收不受影响，队列满了就丢弃并计数。
// 零值不可用，用 StartRecorder 创建。
type Recorder struct {
	cfg       RecordConfig
	queue     chan *RecordItem
	stop      chan struct{}
	done      chan struct{}
	stopOnce  sync.Once
	closed    atomic.Bool // 收到停止请求或出错停下之后为真，之后送来的消息一律不收
	messages  atomic.Uint64
	bytes     atomic.Int64
	dropped   atomic.Uint64
	since     int64
	errMsg    atomic.Pointer[string] // 中途停下的原因
	finishErr error                  // 收尾时写文件的错误，录制协程退出前赋值
}

// StartRecorder 按参数创建录制文件并开始录制。写不了文件时返回错误，不留下半个文件。
func StartRecorder(cfg RecordConfig) (*Recorder, error) {
	if cfg.Format != RecordJSONL && cfg.Format != RecordText {
		return nil, fmt.Errorf("不支持的录制格式 %q", cfg.Format)
	}
	if cfg.Path == "" {
		return nil, errors.New("没有指定录制文件")
	}
	if cfg.MaxBytes <= 0 {
		cfg.MaxBytes = recordDefaultMaxLen
	}
	if err := os.MkdirAll(filepath.Dir(cfg.Path), 0o755); err != nil {
		return nil, fmt.Errorf("创建录制文件的目录失败: %w", err)
	}
	f, err := os.Create(cfg.Path)
	if err != nil {
		return nil, fmt.Errorf("创建录制文件失败: %w", err)
	}
	w := bufio.NewWriterSize(f, 64<<10)
	r := &Recorder{
		cfg: cfg, queue: make(chan *RecordItem, recordQueue),
		stop: make(chan struct{}), done: make(chan struct{}), since: time.Now().UnixMilli(),
	}
	if err := writeHead(w, cfg); err != nil {
		_ = f.Close()
		_ = os.Remove(cfg.Path)
		return nil, fmt.Errorf("写入录制文件失败: %w", err)
	}
	go r.run(w, f)
	return r, nil
}

// Offer 把一条消息交给录制器，不等写盘。消息不在录制范围内，或者录制已经停下时返回 false。
func (r *Recorder) Offer(item *RecordItem) bool {
	if r.closed.Load() {
		return false
	}
	if r.cfg.Match != nil && !r.cfg.Match(item.Env.Addr) {
		return false
	}
	select {
	case r.queue <- item:
		return true
	default:
		r.dropped.Add(1)
		return false
	}
}

// Totals 返回到目前为止的进度和结果，可以随时调用。
func (r *Recorder) Totals() RecordTotals {
	t := RecordTotals{
		Messages: r.messages.Load(), Bytes: r.bytes.Load(), Dropped: r.dropped.Load(), Since: r.since,
	}
	if msg := r.errMsg.Load(); msg != nil {
		t.Err = *msg
	}
	return t
}

// Path 返回录制文件的路径。
func (r *Recorder) Path() string {
	return r.cfg.Path
}

// Close 停止录制：把队列里还没写的消息写完，在文件结尾写上汇总，关闭文件。
// 录制器自己已经停下时（写盘出错，或者文件到了上限）只返回结果。可以重复调用。
func (r *Recorder) Close() (RecordTotals, error) {
	r.stopOnce.Do(func() { close(r.stop) })
	<-r.done
	return r.Totals(), r.finishErr
}

// run 是录制协程：不停地把队列里的消息写进文件，收到停止请求后把剩下的写完再收尾。
// 写盘出错或者文件到了上限时立刻收尾，之后送来的消息不再处理。
func (r *Recorder) run(w *bufio.Writer, f *os.File) {
	defer close(r.done)
	ticker := time.NewTicker(recordFlushEvery)
	defer ticker.Stop()
	draining := false
	for {
		var item *RecordItem
		if draining {
			select {
			case item = <-r.queue:
			default:
				r.finish(w, f)
				return
			}
		} else {
			select {
			case item = <-r.queue:
			case <-ticker.C:
				if err := w.Flush(); err != nil {
					r.fail(fmt.Errorf("写入录制文件失败: %w", err))
					r.finish(w, f)
					return
				}
				continue
			case <-r.stop:
				r.closed.Store(true)
				draining = true
				continue
			}
		}
		n, err := r.writeOne(w, item)
		if err != nil {
			// 写不进去多半是磁盘满了或者文件被占着，继续试也没有意义：记下原因就停
			r.fail(fmt.Errorf("写入录制文件失败: %w", err))
			r.finish(w, f)
			return
		}
		r.messages.Add(1)
		if r.bytes.Add(int64(n)) >= r.cfg.MaxBytes {
			r.fail(errors.New("文件到了大小上限"))
			r.finish(w, f)
			return
		}
	}
}

// fail 记下中途停下的原因，并告诉接收路径不要再往这里送消息了。
func (r *Recorder) fail(err error) {
	msg := err.Error()
	r.errMsg.Store(&msg)
	r.closed.Store(true)
}

// finish 把缓冲落盘、在结尾写上汇总，然后关闭文件。只由录制协程调用一次。
func (r *Recorder) finish(w *bufio.Writer, f *os.File) {
	err := writeTail(w, r.cfg, r.Totals())
	if err == nil {
		err = w.Flush()
	}
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	if err != nil {
		if r.errMsg.Load() == nil {
			msg := fmt.Sprintf("收尾时写入录制文件失败: %v", err)
			r.errMsg.Store(&msg)
		}
		r.finishErr = err
	}
}

// recordMsgLine 是 JSON Lines 格式里的一条消息。
type recordMsgLine struct {
	Type      string          `json:"type"` // 固定是 msg
	Dir       string          `json:"dir"`  // in：收到的；out：本程序发出的
	Time      string          `json:"time"` // 到达或发出的时间，带时区
	Topic     string          `json:"topic"`
	Seq       uint64          `json:"seq,omitempty"` // 在这个连接的历史里的流水号
	QoS       byte            `json:"qos"`
	Retain    bool            `json:"retain"`
	Size      int             `json:"size"`                // 载荷的原始字节数
	Truncated bool            `json:"truncated,omitempty"` // 载荷太长，只写了前一段
	Encoding  string          `json:"encoding"`            // utf8 或 base64
	Latency   *int64          `json:"latency,omitempty"`   // 从发送到到达经过的毫秒数
	Trans     string          `json:"trans,omitempty"`     // 按翻译规则得出的文字，例如“设备状态: 运行”；没有翻译规则时不出现
	Payload   json.RawMessage `json:"payload"`             // 载荷是合法 JSON 时原样嵌入，否则是一个字符串
}

// writeJSONLine 把一条记录写成一行 JSON。<、>、& 原样写出，载荷里的这些字符不会被转义。
func writeJSONLine(w *bufio.Writer, v any) (int, error) {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(v); err != nil {
		return 0, err
	}
	return w.Write(buf.Bytes())
}

// jsonString 把一段文字编码成 JSON 的字符串字面量，<、>、& 原样保留。
func jsonString(s string) json.RawMessage {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	_ = enc.Encode(s)
	return json.RawMessage(strings.TrimRight(buf.String(), "\n"))
}

// writeHead 在文件开头写上说明：连接、协议、地址、录制的主题范围、开始时间和用户的备注。
func writeHead(w *bufio.Writer, cfg RecordConfig) error {
	m := cfg.Meta
	if m.Topics == nil {
		m.Topics = []string{}
	}
	if cfg.Format == RecordJSONL {
		_, err := writeJSONLine(w, struct {
			Type string `json:"type"`
			RecordMeta
			Help string `json:"help"`
		}{Type: "meta", RecordMeta: m, Help: recordHelp})
		return err
	}
	var b strings.Builder
	b.WriteString("—— MsgClient 消息录制 ——\n")
	fmt.Fprintf(&b, "连接：%s\n协议：%s\n地址：%s\n", m.Connection, m.Protocol, m.Address)
	if len(m.Topics) == 0 {
		b.WriteString("主题：全部（这个连接收到的消息）\n")
	} else {
		fmt.Fprintf(&b, "主题：%s\n", strings.Join(m.Topics, "、"))
	}
	fmt.Fprintf(&b, "开始：%s\n", m.StartedAt)
	if m.Note != "" {
		fmt.Fprintf(&b, "备注：%s\n", m.Note)
	}
	b.WriteString("\n")
	_, err := w.WriteString(b.String())
	return err
}

// writeTail 在文件结尾写上汇总：结束时间、条数、字节数、持续的时间，中途停下的原因。
func writeTail(w *bufio.Writer, cfg RecordConfig, t RecordTotals) error {
	stoppedAt := time.Now()
	if cfg.Format == RecordJSONL {
		_, err := writeJSONLine(w, struct {
			Type      string `json:"type"`
			Messages  uint64 `json:"messages"`
			Bytes     int64  `json:"bytes"`
			Dropped   uint64 `json:"dropped"`
			Seconds   int64  `json:"seconds"`
			StoppedAt string `json:"stoppedAt"`
			Err       string `json:"err,omitempty"`
		}{
			Type: "summary", Messages: t.Messages, Bytes: t.Bytes, Dropped: t.Dropped,
			Seconds: (stoppedAt.UnixMilli() - t.Since) / 1000, StoppedAt: stoppedAt.Format(time.RFC3339), Err: t.Err,
		})
		return err
	}
	var b strings.Builder
	fmt.Fprintf(&b, "\n—— 结束：%s，共 %d 条，%s", stoppedAt.Format(time.RFC3339), t.Messages, recordSizeText(t.Bytes))
	if t.Dropped > 0 {
		fmt.Fprintf(&b, "，另有 %d 条因为磁盘写入跟不上没有录进去", t.Dropped)
	}
	if t.Err != "" {
		fmt.Fprintf(&b, "\n—— 录制中途停止：%s", t.Err)
	}
	b.WriteString("\n")
	_, err := w.WriteString(b.String())
	return err
}

// writeOne 写出一条消息，返回写进文件的字节数。
func (r *Recorder) writeOne(w *bufio.Writer, it *RecordItem) (int, error) {
	payload := it.Env.Payload
	size := len(payload)
	// 太长的载荷只写前一段，免得一条大消息把文件撑满
	truncated := size > recordMaxPayload
	if truncated {
		payload = payload[:recordMaxPayload]
	}
	// 二进制内容，或者带着 NUL 这类控制字符的内容，一律写成 Base64：直接写进去，看文件的人没法读
	binary := !utf8.Valid(payload) || IsBinary(payload)
	at := it.Env.RecvAt
	if r.cfg.Format == RecordJSONL {
		l := recordMsgLine{
			Type: "msg", Dir: it.Dir, Time: at.Format(time.RFC3339Nano), Topic: it.Env.Addr, Seq: it.Seq,
			QoS: it.Env.QoS, Retain: it.Env.Retain, Size: size, Truncated: truncated,
		}
		if it.Latency >= 0 {
			lat := it.Latency
			l.Latency = &lat
		}
		l.Trans = it.Env.Trans
		switch {
		case binary:
			l.Encoding, l.Payload = "base64", jsonString(base64.StdEncoding.EncodeToString(payload))
		case json.Valid(payload):
			l.Encoding, l.Payload = "utf8", json.RawMessage(payload)
		default:
			l.Encoding, l.Payload = "utf8", jsonString(string(payload))
		}
		return writeJSONLine(w, l)
	}
	dir := "收到"
	if it.Dir == RecordOut {
		dir = "发出"
	}
	var b strings.Builder
	note := ""
	if truncated {
		note = "，内容太长只录了前一段"
	}
	fmt.Fprintf(&b, "[%s] %s %s  %s%s\n", at.Format("2006-01-02 15:04:05.000"), dir, it.Env.Addr, recordSizeText(int64(size)), note)
	// 翻译出来的说明写在内容前面：看文件的人（或者 AI）先知道“设备状态: 运行”，再去读里面的数字
	if it.Env.Trans != "" {
		fmt.Fprintf(&b, "翻译：%s\n", it.Env.Trans)
	}
	switch {
	case size == 0:
		b.WriteString("(空)\n\n")
	case binary:
		fmt.Fprintf(&b, "(二进制内容，Base64) %s\n\n", base64.StdEncoding.EncodeToString(payload))
	case r.cfg.Pretty && json.Valid(payload):
		var pretty bytes.Buffer
		if err := json.Indent(&pretty, payload, "", "  "); err != nil {
			b.Write(payload)
		} else {
			b.Write(pretty.Bytes())
		}
		b.WriteString("\n\n")
	default:
		b.Write(payload)
		b.WriteString("\n\n")
	}
	return w.WriteString(b.String())
}

// recordSizeText 把字节数写成带单位的简写。
func recordSizeText(n int64) string {
	switch {
	case n < 1024:
		return fmt.Sprintf("%d 字节", n)
	case n < 1024*1024:
		return fmt.Sprintf("%.1f KB", float64(n)/1024)
	case n < 1024*1024*1024:
		return fmt.Sprintf("%.2f MB", float64(n)/1024/1024)
	default:
		return fmt.Sprintf("%.2f GB", float64(n)/1024/1024/1024)
	}
}
