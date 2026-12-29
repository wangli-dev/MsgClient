// 日志的落盘与历史读取：每条连接一个文件夹（数据目录 logs/<连接名称>/，重名时后面加编号），里面的操作日志和收发消息日志
// 按天存成纯文本 YYYY-MM-DD.log（制表符分列，不存翻译，2026-12-29 用户：不用 JSON 格式、按连接拆分）。
// 超过保留天数（设置里的 logDays，默认 7 天，日志页里也能改）的旧文件自动删掉。
// 写盘有自己的协程和队列：接收路径上只把日志放进队列，不拖住消息处理；队列满了只丢盘上的副本，内存里的日志照常。
// 旧版本写下的 YYYY-MM-DD.jsonl 仍按原来的 JSON 行读取，新日志不再写 JSON。
package app

import (
	"bufio"
	"bytes"
	"compress/gzip"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode/utf8"

	"github.com/wangli-dev/MsgClient/internal/core"
)

const (
	logDayLayout     = "2006-01-02"                    // 日志文件名里的日期
	logTimeLayout    = "2006-01-02 15:04:05.000"       // 操作日志的时间（写到毫秒）
	logMsgTimeLayout = "2006-01-02 15:04:05.000000000" // 消息日志的时间（写到纳秒：和内存里的到达时间对齐，翻历史按时间截止时不会把同一条再读一遍）
	logExt           = ".log"                          // 现在的日志文件后缀（纯文本）
	logGzExt         = ".log.gz"                       // 滚动压缩后的日志文件后缀（gzip）
	legacyLogExt     = ".jsonl"                        // 旧版本的日志文件后缀（JSON 行，仍能读）
	legacyGzExt      = ".jsonl.gz"                     // 旧版日志压缩后
	logMsgMax        = 200                             // 一条连接在内存里最多留多少条消息日志，超出的从最早的丢起（只够日志页看最新的）
	defaultLogDays   = 7                               // 日志默认保留最近多少天
	minLogDays       = 1
	maxLogDays       = 365
	maxLogMaxMB      = 102400 // 日志总大小上限最多设到 100GB
	logQueueSize     = 256    // 日志写盘队列的容量，满了就丢弃这条盘上的副本（队列里带着载荷，别攒太多）
)

// logHead 是日志里一条记录的元数据（不含完整载荷）。新文本日志从一行里读出来；
// 字段上的 json 标签只留给旧版 .jsonl 文件解码用。
type logHead struct {
	At        int64  `json:"at"`                  // 时间，毫秒时间戳
	Nano      int64  `json:"nano,omitempty"`      // 完整到达时间（纳秒），消息日志才有
	Kind      string `json:"kind"`                // 种类，见 log.go 的 LogXxx
	Level     string `json:"level,omitempty"`     // 级别：info、ok、warn、error
	Topic     string `json:"topic,omitempty"`     // 和哪个主题有关
	Text      string `json:"text"`                // 内容（消息日志是缩略内容）
	Dir       string `json:"dir,omitempty"`       // 消息日志的方向：in 或 out
	Size      int    `json:"size,omitempty"`      // 消息的原始字节数
	Seq       uint64 `json:"seq,omitempty"`       // 写入时的流水号：同一次会话里的消息可以原样认回去
	Key       string `json:"key,omitempty"`       // 消息的键（Kafka 等）
	QoS       byte   `json:"qos,omitempty"`       // 服务质量
	Retain    bool   `json:"retain,omitempty"`    // 保留消息
	Binary    bool   `json:"binary,omitempty"`    // 二进制消息
	Format    string `json:"format,omitempty"`    // 格式：json、xml、text、binary
	Trans     string `json:"trans,omitempty"`     // 翻译文字
	Truncated bool   `json:"truncated,omitempty"` // 载荷是否因超过上限被截断
	Encoding  string `json:"encoding,omitempty"`  // 载荷写法：json（原样）/ utf8 / base64
}

// logLine 是旧版 .jsonl 日志文件里的一行 JSON 记录，只为继续读旧文件保留。
type logLine struct {
	logHead
	Payload json.RawMessage `json:"payload,omitempty"` // 消息的完整载荷（按 encoding 解释）
}

// msgLogData 是消息日志落盘时额外带上的完整消息信息；普通日志为空。
// 不存翻译文字（2026-12-29 用户：日志不需要保存翻译）。
type msgLogData struct {
	Payload   []byte
	Seq       uint64
	Nano      int64
	Key       string
	QoS       byte
	Retain    bool
	Binary    bool
	Out       bool
	Truncated bool
	Format    string
}

// logFieldEscape 把制表符、换行和反斜杠转义进一格，保证一条日志严格占一行。
func logFieldEscape(s string) string {
	if !strings.ContainsAny(s, "\\\t\r\n") {
		return s
	}
	var b strings.Builder
	b.Grow(len(s) + 8)
	for i := 0; i < len(s); i++ {
		switch s[i] {
		case '\\':
			b.WriteString(`\\`)
		case '\t':
			b.WriteString(`\t`)
		case '\n':
			b.WriteString(`\n`)
		case '\r':
			b.WriteString(`\r`)
		default:
			b.WriteByte(s[i])
		}
	}
	return b.String()
}

// logFieldUnescape 还原 logFieldEscape 转义过的文字。
func logFieldUnescape(s string) string {
	if !strings.Contains(s, `\`) {
		return s
	}
	var b strings.Builder
	b.Grow(len(s))
	for i := 0; i < len(s); i++ {
		if s[i] != '\\' || i+1 >= len(s) {
			b.WriteByte(s[i])
			continue
		}
		i++
		switch s[i] {
		case '\\':
			b.WriteByte('\\')
		case 't':
			b.WriteByte('\t')
		case 'n':
			b.WriteByte('\n')
		case 'r':
			b.WriteByte('\r')
		default:
			b.WriteByte('\\')
			b.WriteByte(s[i])
		}
	}
	return b.String()
}

// encodeLogText 把消息载荷写成文本日志里的内容：能当文字看的原样写（转义换行和制表符），
// 二进制或者不是合法 UTF-8 的用 Base64 写并标 enc=b64。
func encodeLogText(p []byte) (enc, text string) {
	if len(p) == 0 {
		return "", ""
	}
	if utf8.Valid(p) && !core.IsBinary(p) {
		return "", logFieldEscape(string(p))
	}
	return "b64", base64.StdEncoding.EncodeToString(p)
}

// buildLogMeta 拼消息日志第 5 列（分号分隔的 k=v）：流水号、方向、QoS 这些界面要用的元数据。
func buildLogMeta(e *LogEntry, d *msgLogData, enc string) string {
	parts := make([]string, 0, 8)
	parts = append(parts, "seq="+strconv.FormatUint(d.Seq, 10))
	if d.QoS > 0 {
		parts = append(parts, "qos="+strconv.Itoa(int(d.QoS)))
	}
	if d.Retain {
		parts = append(parts, "retain=1")
	}
	if d.Out {
		parts = append(parts, "out=1")
	}
	if d.Binary {
		parts = append(parts, "binary=1")
	}
	if d.Truncated {
		parts = append(parts, "trunc=1")
	}
	if d.Format != "" {
		parts = append(parts, "fmt="+d.Format)
	}
	if e.Size > 0 {
		parts = append(parts, "size="+strconv.Itoa(e.Size))
	}
	if d.Key != "" {
		parts = append(parts, "key="+url.QueryEscape(d.Key))
	}
	if enc != "" {
		parts = append(parts, "enc="+enc)
	}
	return strings.Join(parts, ";")
}

// formatLogLine 把一条记录写成文本日志的一行（末尾带换行）。
// 列：时间、级别、种类、主题（没有写 -）、元数据（消息才有，没有写 -）、内容。
// 消息日志的时间写到微秒，载荷写在最后一列（制表符、换行都转义过）；其它日志内容就是说明文字。
func formatLogLine(e *LogEntry, d *msgLogData) string {
	topic := e.Topic
	if topic == "" {
		topic = "-"
	}
	topic = logFieldEscape(topic)
	if d != nil {
		at := time.UnixMilli(e.At)
		if d.Nano > 0 {
			at = time.Unix(0, d.Nano)
		}
		enc, text := encodeLogText(d.Payload)
		return at.Format(logMsgTimeLayout) + "\t" + LogInfo + "\t" + LogMsg + "\t" + topic + "\t" + buildLogMeta(e, d, enc) + "\t" + text + "\n"
	}
	level := e.Level
	if level == "" {
		level = LogInfo
	}
	return time.UnixMilli(e.At).Format(logTimeLayout) + "\t" + level + "\t" + e.Kind + "\t" + topic + "\t-\t" + logFieldEscape(e.Text) + "\n"
}

// parseLogLine 解析日志文件里的一行：新文本日志，或者旧版 .jsonl 的 JSON 行。
// 返回元数据和完整载荷（非消息日志没有载荷）。读不了的行返回 false，调用方跳过它。
func parseLogLine(line []byte) (logHead, []byte, bool) {
	// 只去掉行尾的换行符，不能 TrimSpace：最后一列可能是空载荷，行尾的制表符和空格要留着
	line = bytes.TrimRight(line, "\r\n")
	if len(line) == 0 {
		return logHead{}, nil, false
	}
	// 旧版 JSON 行：以 { 开头
	if line[0] == '{' {
		var full logLine
		if json.Unmarshal(line, &full) != nil {
			return logHead{}, nil, false
		}
		h := full.logHead
		payload := decodeLogPayload(full.Encoding, full.Payload)
		if len(payload) == 0 && full.Encoding == "" && h.Kind == LogMsg && h.Text != "" {
			payload = []byte(h.Text)
			if h.Size > len(payload) {
				h.Truncated = true
			}
		}
		return h, payload, true
	}
	cols := bytes.SplitN(line, []byte{'\t'}, 6)
	if len(cols) < 6 {
		return logHead{}, nil, false
	}
	var at time.Time
	var err error
	for _, layout := range []string{logMsgTimeLayout, logTimeLayout, "2006-01-02 15:04:05", time.RFC3339Nano} {
		if at, err = time.ParseInLocation(layout, string(cols[0]), time.Local); err == nil {
			break
		}
	}
	if err != nil {
		return logHead{}, nil, false
	}
	h := logHead{
		At:    at.UnixMilli(),
		Nano:  at.UnixNano(),
		Level: string(cols[1]),
		Kind:  string(cols[2]),
		Topic: string(cols[3]),
		Dir:   "in",
	}
	if h.Topic == "-" {
		h.Topic = ""
	}
	if meta := string(cols[4]); meta != "-" && meta != "" {
		for _, tok := range strings.Split(meta, ";") {
			k, v, ok := strings.Cut(tok, "=")
			if !ok {
				continue
			}
			switch k {
			case "seq":
				h.Seq, _ = strconv.ParseUint(v, 10, 64)
			case "qos":
				if n, e := strconv.Atoi(v); e == nil && n >= 0 && n <= 255 {
					h.QoS = byte(n)
				}
			case "retain":
				h.Retain = v == "1"
			case "out":
				if v == "1" {
					h.Dir = "out"
				}
			case "binary":
				h.Binary = v == "1"
			case "trunc":
				h.Truncated = v == "1"
			case "fmt":
				h.Format = v
			case "size":
				h.Size, _ = strconv.Atoi(v)
			case "key":
				if s, e := url.QueryUnescape(v); e == nil {
					h.Key = s
				}
			case "enc":
				h.Encoding = v
			}
		}
	}
	text := string(cols[5])
	if h.Kind == LogMsg {
		var payload []byte
		if h.Encoding == "b64" {
			payload, _ = base64.StdEncoding.DecodeString(text)
		} else {
			payload = []byte(logFieldUnescape(text))
		}
		if h.Size == 0 {
			h.Size = len(payload)
		}
		h.Text = core.Preview(payload)
		return h, payload, true
	}
	h.Text = logFieldUnescape(text)
	return h, nil, true
}

// encodeLogPayload 把载荷编码成可以写进 JSON 的形式：合法 JSON 原样嵌入，UTF-8 文本存成 JSON 字符串，
// 二进制存 Base64（和本地历史文件的写法一致）。
func encodeLogPayload(b []byte) (string, json.RawMessage) {
	if len(b) == 0 {
		return "", nil
	}
	if json.Valid(b) {
		return "json", json.RawMessage(append([]byte(nil), b...))
	}
	if utf8.Valid(b) {
		q, _ := json.Marshal(string(b))
		return "utf8", json.RawMessage(q)
	}
	q, _ := json.Marshal(base64.StdEncoding.EncodeToString(b))
	return "base64", json.RawMessage(q)
}

// decodeLogPayload 把日志行里的载荷还原成字节。没有 encoding 的旧行按 JSON/原样处理。
func decodeLogPayload(enc string, raw json.RawMessage) []byte {
	if len(raw) == 0 || string(raw) == "null" {
		return nil
	}
	switch enc {
	case "", "json":
		return append([]byte(nil), raw...)
	case "utf8":
		var s string
		if json.Unmarshal(raw, &s) == nil {
			return []byte(s)
		}
	case "base64":
		var s string
		if json.Unmarshal(raw, &s) == nil {
			if b, err := base64.StdEncoding.DecodeString(s); err == nil {
				return b
			}
		}
	}
	return nil
}

// recvNano 返回消息的完整到达时间（纳秒）；旧日志行没有 nano 时按毫秒时间戳算。
func (l *logHead) recvNano() int64 {
	if l.Nano > 0 {
		return l.Nano
	}
	return l.At * int64(time.Millisecond)
}

// synthSeq 按到达时间合成一个排在本次会话流水号之前的流水号：毫秒 ×1000 + 微秒（小于 2^53，界面能精确表示）。
func (l *logHead) synthSeq() uint64 {
	n := l.recvNano()
	return uint64(n/int64(time.Millisecond))*1000 + uint64((n/int64(time.Microsecond))%1000)
}

// sessionSeqBase 是本次会话流水号的起点：毫秒 ×1000 + 1000，比同一毫秒里按时间合成出来的最大流水号还大。
func sessionSeqBase(t time.Time) uint64 {
	return uint64(t.UnixMilli())*1000 + 1000
}

// msgLogItem 是写盘队列里的一项：普通日志，或者一次清空请求。
type msgLogItem struct {
	entry *LogEntry
	data  *msgLogData
	clear chan struct{} // 清空请求完成后关闭它，让调用方等到盘上的文件真的删掉了
}

// logRotateBytes 是单个日志文件写满多少字节就滚动：把当前文件改成带序号的文件并压缩成 .gz，再开一个新的继续写。
// 一天写满几百兆的大流量连接靠它把盘上的占用压下来（2026-12-29 用户：日志要有滚动压缩，太占磁盘）。测试里会改小。
var logRotateBytes int64 = 16 << 20

const logSeqWidth = 6 // 滚动出来的文件序号位数：固定宽度，按文件名排序就是按先后排

// logFile 是一个日志文件名字拆出来的信息。
type logFile struct {
	name       string
	path       string
	day        time.Time
	dayKey     string
	seq        int  // 滚动出来的序号（1 起）；正在写的当天文件、旧版 .jsonl 是 0
	sub        int  // 同一个序号拆大文件拆出来的子序号（1 起）；没被拆过是 0
	legacy     bool // 旧版 .jsonl 文件
	compressed bool // .gz 压缩文件
	active     bool // 正在追加写的 YYYY-MM-DD.log（不压缩）
}

// parseDigits 读一段全是数字的文字，返回数值和剩下的部分（不是数字时 ok=false）。
func parseDigits(s string) (int, string, bool) {
	i := 0
	for i < len(s) && s[i] >= '0' && s[i] <= '9' {
		i++
	}
	if i == 0 {
		return 0, s, false
	}
	n, err := strconv.Atoi(s[:i])
	if err != nil {
		return 0, s, false
	}
	return n, s[i:], true
}

// logChunkName 拼一个滚动分片的名字：没拆过的 YYYY-MM-DD.000001.log[.gz]；
// 拆大文件拆出来的带子序号 YYYY-MM-DD.000001.0001.log.gz，排在同一个 seq 的分片位置上，不打乱别的分片的时间先后。
func logChunkName(dayKey string, seq, sub int, ext string) string {
	if sub > 0 {
		return fmt.Sprintf("%s.%0*d.%04d%s", dayKey, logSeqWidth, seq, sub, ext)
	}
	return fmt.Sprintf("%s.%0*d%s", dayKey, logSeqWidth, seq, ext)
}

// parseLogFileName 认这些日志文件名：YYYY-MM-DD.log（正在写）、YYYY-MM-DD.000001[.0001].log[.gz]（滚动/拆出来的分片）、
// YYYY-MM-DD.jsonl[.gz]（旧版 JSON 行日志）。压缩时的临时文件（.tmp/.old/.part）不认。
func parseLogFileName(name string) (logFile, bool) {
	// 最短是 YYYY-MM-DD.log（日期 + "." + "log"）
	if len(name) < len(logDayLayout)+1+3 {
		return logFile{}, false
	}
	d, err := time.ParseInLocation(logDayLayout, name[:len(logDayLayout)], time.Local)
	if err != nil || name[len(logDayLayout)] != '.' {
		return logFile{}, false
	}
	f := logFile{name: name, day: d, dayKey: name[:len(logDayLayout)]}
	rest := name[len(logDayLayout)+1:]
	base, compressed := rest, false
	if strings.HasSuffix(base, ".gz") {
		base = strings.TrimSuffix(base, ".gz")
		compressed = true
	}
	switch base {
	case "log":
		f.active = !compressed
	case "jsonl":
		f.legacy = true
	default:
		// 滚动分片：序号[.子序号].log
		seq, left, ok := parseDigits(base)
		if !ok || seq <= 0 {
			return logFile{}, false
		}
		sub := 0
		if left != ".log" {
			if !strings.HasPrefix(left, ".") {
				return logFile{}, false
			}
			sub, left, ok = parseDigits(left[1:])
			if !ok || sub <= 0 || left != ".log" {
				return logFile{}, false
			}
		}
		f.seq, f.sub = seq, sub
	}
	f.compressed = compressed
	return f, true
}

// logOrderKey 是同一份日志文件排序用的序号（越大越新）：正在写的当天文件排最前，旧版 .jsonl 排在当天的分片后面；
// 拆出来的子分片跟原来的序号同一个档次，按子序号分先后。
func logOrderKey(f logFile) int64 {
	if f.legacy {
		return 0
	}
	if f.seq <= 0 {
		return 1 << 60
	}
	return int64(f.seq)<<20 | int64(f.sub)
}

// listLogFiles 列出一个连接日志目录里的日志文件，按时间从新到旧排（同一天：正在写的 > 序号大的分片 > 旧版 .jsonl）。
// 同一个分片同时有 .log 和 .log.gz（压缩刚完成、原文件还没来得及删的瞬间）时只算 .gz 那一份。
func listLogFiles(dir string) []logFile {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil
	}
	index := make(map[string]int)
	var out []logFile
	for _, e := range entries {
		if e.IsDir() {
			continue
		}
		f, ok := parseLogFileName(e.Name())
		if !ok {
			continue
		}
		f.path = filepath.Join(dir, f.name)
		key := f.dayKey + "|" + strconv.FormatBool(f.legacy) + "|" + strconv.Itoa(f.seq) + "|" + strconv.Itoa(f.sub)
		if at, dup := index[key]; dup {
			if f.compressed && !out[at].compressed {
				out[at] = f
			}
			continue
		}
		index[key] = len(out)
		out = append(out, f)
	}
	sort.SliceStable(out, func(i, j int) bool {
		if out[i].dayKey != out[j].dayKey {
			return out[i].dayKey > out[j].dayKey
		}
		if out[i].legacy != out[j].legacy {
			return !out[i].legacy
		}
		return logOrderKey(out[i]) > logOrderKey(out[j])
	})
	return out
}

// maxLogSeqForDay 返回某一天已经滚动出来的最大序号（没有是 0）。
func maxLogSeqForDay(dir, dayKey string) int {
	max := 0
	for _, f := range listLogFiles(dir) {
		if f.dayKey == dayKey && !f.legacy && f.seq > max {
			max = f.seq
		}
	}
	return max
}

// scanLogFile 从头到尾读一份日志文件的各行（明文或 .gz 都在这里解开），每行调用 fn（带行尾换行），fn 返回 false 就停。
// maxBytes 不小于 0 时只读开头这么多字节（按解压以后的明文算，用来读“这次会话开始前”的那一段）。
func scanLogFile(path string, maxBytes int64, fn func(line []byte) bool) error {
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()
	var r io.Reader = f
	var zr *gzip.Reader
	if strings.HasSuffix(path, ".gz") {
		zr, err = gzip.NewReader(f)
		if err != nil {
			return err
		}
		defer zr.Close()
		r = zr
	}
	if maxBytes >= 0 {
		r = io.LimitReader(r, maxBytes)
	}
	br := bufio.NewReaderSize(r, 64<<10)
	for {
		line, err := br.ReadBytes('\n')
		if len(line) > 0 {
			if !fn(line) {
				return nil
			}
		}
		if err != nil {
			if err == io.EOF {
				return nil
			}
			return err
		}
	}
}

// logFileFirstHead 只看一份日志文件的第一条记录（压缩文件也只解压开头一小段），用来按时间跳过整份都更新的文件。
func logFileFirstHead(path string) (logHead, bool) {
	f, err := os.Open(path)
	if err != nil {
		return logHead{}, false
	}
	defer f.Close()
	var r io.Reader = f
	if strings.HasSuffix(path, ".gz") {
		zr, err := gzip.NewReader(f)
		if err != nil {
			return logHead{}, false
		}
		defer zr.Close()
		r = zr
	}
	br := bufio.NewReaderSize(r, 8<<10)
	for tries := 0; tries < 8; tries++ {
		line, err := br.ReadBytes('\n')
		if len(line) > 0 {
			line = bytes.TrimRight(line, "\r\n")
			if len(line) > 0 {
				if h, _, ok := parseLogLine(line); ok {
					return h, true
				}
			}
		}
		if err != nil {
			return logHead{}, false
		}
	}
	return logHead{}, false
}

// gzipUncompressedSize 从 gzip 文件末尾的 4 字节 ISIZE 取出解压后的字节数（4GB 以内准确）。
func gzipUncompressedSize(path string) (int64, bool) {
	f, err := os.Open(path)
	if err != nil {
		return 0, false
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil || st.Size() < 18 {
		return 0, false
	}
	var tail [4]byte
	if _, err := f.ReadAt(tail[:], st.Size()-4); err != nil {
		return 0, false
	}
	return int64(uint32(tail[0]) | uint32(tail[1])<<8 | uint32(tail[2])<<16 | uint32(tail[3])<<24), true
}

// fileLogSize 返回一份日志文件解压后大概多大：明文看大小，压缩文件看 gzip 末尾记的 ISIZE。
func fileLogSize(f logFile) int64 {
	if f.compressed {
		if n, ok := gzipUncompressedSize(f.path); ok {
			return n
		}
		return 0
	}
	if st, err := os.Stat(f.path); err == nil {
		return st.Size()
	}
	return 0
}

// compressBufferToGz 把一段明文写成 gzip 文件（先写 .tmp 再改名）。
func compressBufferToGz(path string, data []byte) error {
	tmp := path + ".tmp"
	out, err := os.OpenFile(tmp, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o644)
	if err != nil {
		return err
	}
	zw, err := gzip.NewWriterLevel(out, gzip.BestSpeed)
	if err != nil {
		_ = out.Close()
		_ = os.Remove(tmp)
		return err
	}
	_, werr := zw.Write(data)
	cerr := zw.Close()
	if werr == nil {
		werr = cerr
	}
	if err := out.Close(); werr == nil {
		werr = err
	}
	if werr != nil {
		_ = os.Remove(tmp)
		return werr
	}
	if err := os.Rename(tmp, path); err != nil {
		_ = os.Remove(path)
		if err2 := os.Rename(tmp, path); err2 != nil {
			_ = os.Remove(tmp)
			return err2
		}
	}
	return nil
}

// compressLogFile 把一个滚动出来的明文日志压成同名的 .gz，压好以后删掉明文。
// 先写 .gz.tmp，再把 tmp 换成 .gz（这时明文和 .gz 同时在，列文件时只认 .gz 那一份，不会漏也不会重复），最后删掉明文；
// 中途退出留下的 .tmp、或者压好了还没删掉的明文，下次启动的清理会收拾掉，不丢日志。
func compressLogFile(path string) error {
	if _, err := os.Stat(path); err != nil {
		return nil
	}
	dst := path + ".gz"
	tmp := dst + ".tmp"
	in, err := os.Open(path)
	if err != nil {
		return err
	}
	out, err := os.OpenFile(tmp, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o644)
	if err != nil {
		_ = in.Close()
		return err
	}
	zw, err := gzip.NewWriterLevel(out, gzip.BestSpeed)
	if err != nil {
		_ = in.Close()
		_ = out.Close()
		_ = os.Remove(tmp)
		return err
	}
	_, copyErr := io.Copy(zw, in)
	closeErr := zw.Close()
	if copyErr == nil {
		copyErr = closeErr
	}
	if err := out.Close(); copyErr == nil {
		copyErr = err
	}
	_ = in.Close()
	if copyErr != nil {
		_ = os.Remove(tmp)
		return copyErr
	}
	if err := os.Rename(tmp, dst); err != nil {
		// 目标已经有了（上一次压好但没删干净原文件）：删掉再改名
		if os.Remove(dst) == nil {
			err = os.Rename(tmp, dst)
		}
		if err != nil {
			_ = os.Remove(tmp)
			return err
		}
	}
	_ = os.Remove(path)
	return nil
}

// msgLogger 把一条连接的日志追加写进按天分的文件；写满 logRotateBytes 或换天时把当前文件滚成带序号的分片，
// 交给压缩协程压成 .gz（不占着写盘协程）。
type msgLogger struct {
	dir  string
	days func() int // 取现在设置里的日志保留天数
	// onRotate 滚出新分片/拆完大文件后调一下：按总大小上限和天数清一遍别的日志（后台跑，不等它）
	onRotate func()

	queue        chan msgLogItem
	done         chan struct{}
	compressCh   chan string
	compressDone chan struct{}
	zmu          sync.Mutex // 清空目录和压缩文件不撞在一起
	seqMu        sync.Mutex
	seqNext      map[string]int // 各天下一份分片的序号（从这个目录里已有的最大序号起往后发，不重复）
	stopOnce     sync.Once
	stopMu       sync.RWMutex // 保护 queue 的关闭和发送不撞在一起
	closed       atomic.Bool
}

// allocSeq 给某一天发一个新的滚动分片序号。写盘协程滚文件和压缩协程拆大文件都可能要，用 seqMu 排一下。
func (l *msgLogger) allocSeq(dayKey string) int {
	l.seqMu.Lock()
	defer l.seqMu.Unlock()
	if l.seqNext == nil {
		l.seqNext = map[string]int{}
	}
	n, ok := l.seqNext[dayKey]
	if !ok {
		n = maxLogSeqForDay(l.dir, dayKey)
	}
	n++
	l.seqNext[dayKey] = n
	return n
}

// connLogDir 返回一条连接的日志文件目录：按连接编号固定叫 logs/conn-<编号>，连接改名不搬目录，
// 不会出现改名时日志还在写导致搬不动、之后找不到日志的情况（2026-12-29 用户：用连接名称当目录名改完名就找不到了）。
// 目录里另放一份 connection-name.txt 写着现在的中文名，方便直接在文件夹里认。
func (a *App) connLogDir(id string) string {
	return filepath.Join(a.dirs.Logs, "conn-"+id)
}

// legacyNameLogDir 是之前按连接名称命名的日志目录（logs/<连接名>，两条重名时后面带 -编号）。
// 只用来启动时把旧目录搬回 conn-<编号>。
func (a *App) legacyNameLogDir(c Connection) (string, string) {
	name := strings.Trim(strings.TrimSpace(fileSafe(c.Name)), ". ")
	if name == "" {
		return "", ""
	}
	plain := filepath.Join(a.dirs.Logs, name)
	dup := ""
	for _, other := range a.store.List() {
		if other.ID == c.ID {
			continue
		}
		on := strings.Trim(strings.TrimSpace(fileSafe(other.Name)), ". ")
		if on == "" {
			on = "未命名连接"
		}
		if on == name {
			dup = filepath.Join(a.dirs.Logs, name+"-"+c.ID)
			break
		}
	}
	return plain, dup
}

// noteLogDirName 在连接日志目录里写一份 connection-name.txt（目录存在时），方便看文件夹认出是哪条连接。
func (a *App) noteLogDirName(id, name string) {
	dir := a.connLogDir(id)
	if st, err := os.Stat(dir); err != nil || !st.IsDir() {
		return
	}
	path := filepath.Join(dir, "connection-name.txt")
	_ = os.WriteFile(path, []byte(name+"\n"), 0o644)
}

// moveLogDir 把旧日志目录搬到新位置（启动时迁移旧版本目录用）。
// 旧目录不存在、新目录已经有了、或者搬不动（文件被占着）时什么都不做，等下次启动再试。
func (a *App) moveLogDir(oldDir, newDir string) {
	if oldDir == "" || newDir == "" || oldDir == newDir {
		return
	}
	if _, err := os.Stat(oldDir); err != nil {
		return
	}
	if _, err := os.Stat(newDir); err == nil {
		return
	}
	if err := os.MkdirAll(filepath.Dir(newDir), 0o755); err != nil {
		return
	}
	_ = os.Rename(oldDir, newDir)
}

// migrateLogDirs 启动时把日志目录统一到 conn-<编号>：
// 旧版本按编号命名的目录本来就在那儿；前几版按连接名称命名的目录（logs/<连接名> 或重名带 -编号）搬回 conn-<编号>，
// 再在每个已有的目录里写上当前的连接名称。
func (a *App) migrateLogDirs() {
	if a.dirs.Logs == "" || a.store == nil {
		return
	}
	for _, c := range a.store.List() {
		dir := a.connLogDir(c.ID)
		if _, err := os.Stat(dir); err != nil {
			plain, dup := a.legacyNameLogDir(c)
			a.moveLogDir(plain, dir)
			if _, err := os.Stat(dir); err != nil {
				a.moveLogDir(dup, dir)
			}
		}
		a.noteLogDirName(c.ID, c.Name)
	}
}

// newMsgLogger 启动一条连接的日志存盘。
func newMsgLogger(dir string, days func() int, onRotate func()) (*msgLogger, error) {
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return nil, fmt.Errorf("创建日志目录失败: %w", err)
	}
	l := &msgLogger{dir: dir, days: days, onRotate: onRotate, queue: make(chan msgLogItem, logQueueSize),
		done: make(chan struct{}), compressCh: make(chan string, 32), compressDone: make(chan struct{})}
	go l.compressLoop()
	go l.run()
	return l, nil
}

// Offer 把一条日志交给存盘协程，不等写盘。存盘已经停了就返回 false；队列满了丢弃这条盘上的副本。
func (l *msgLogger) Offer(e LogEntry, d *msgLogData) bool {
	if l == nil {
		return false
	}
	l.stopMu.RLock()
	defer l.stopMu.RUnlock()
	if l.closed.Load() {
		return false
	}
	select {
	case l.queue <- msgLogItem{entry: &e, data: d}:
		return true
	default:
		return false
	}
}

// Clear 清空这条连接已经落盘的日志文件，等删完再返回（包括已经压好的 .gz 和正在压的）。
func (l *msgLogger) Clear() {
	if l == nil {
		return
	}
	done := make(chan struct{})
	l.stopMu.RLock()
	if l.closed.Load() {
		l.stopMu.RUnlock()
		return
	}
	l.queue <- msgLogItem{clear: done}
	l.stopMu.RUnlock()
	<-done
}

// Stop 停止存盘：队列里剩下的写完、缓冲落盘、把当天正在写的那份也滚出去压缩完再返回。可以重复调用。
func (l *msgLogger) Stop() {
	if l == nil {
		return
	}
	l.stopOnce.Do(func() {
		// 和 Offer 互斥：标已关闭和关队列之间不会再有发送进来（往已关闭的通道发送会崩）
		l.stopMu.Lock()
		l.closed.Store(true)
		close(l.queue)
		l.stopMu.Unlock()
	})
	<-l.done
	<-l.compressDone
}

// sweepOwnDir 处理这个连接日志目录里上次没压完、或者旧版本留下的文件（启动时做一次，不碰当天正在写的文件）：
// 把断在压缩半路的 .old/.tmp/.part 收拾干净，说明白的分片和旧版 .jsonl 压成 .gz；
// 一天里最新那份如果特别大（旧版本留下的几百 MB 明文，或者压成了一个大 .gz），拆成 16MB 左右的分片再压，
// 不然倒着读历史时每次都要把整份解开（2026-12-29 用户：加载更多半天不动）。
func (l *msgLogger) sweepOwnDir() {
	l.recoverCompressLeftovers()
	today := time.Now().Format(logDayLayout)
	files := listLogFiles(l.dir)
	for _, f := range files {
		if f.legacy {
			if !f.compressed {
				_ = compressLogFile(f.path)
			}
			continue
		}
		large := fileLogSize(f) > logRotateBytes
		if f.compressed {
			if large && f.sub == 0 {
				l.splitLogFile(f.path)
			}
			continue
		}
		if f.seq > 0 {
			if large && f.sub == 0 {
				l.splitLogFile(f.path)
			} else {
				_ = compressLogFile(f.path)
			}
			continue
		}
		// 正在写的当天文件：如果它不是今天的（上次运行留下的），大块先拆、不太大就滚成新分片再压掉，让今天从空文件开始写
		if f.dayKey < today && f.active {
			if large {
				l.splitLogFile(f.path)
				continue
			}
			seq := l.allocSeq(f.dayKey)
			rotated := filepath.Join(l.dir, fmt.Sprintf("%s.%0*d%s", f.dayKey, logSeqWidth, seq, logExt))
			if err := os.Rename(f.path, rotated); err == nil {
				_ = compressLogFile(rotated)
			}
		}
	}
}

// splitLogFile 把一份太大的明文或压缩日志按 logRotateBytes 拆成几个分片压好（保持行的完整）。
// 拆的是带序号的分片时，拆出来的子分片沿用原来的序号、带上子序号（同一天的排序仍落在原来那个位置上，
// 不会跑到后来新滚出来的分片前面）；拆的是没有序号的旧当天明文时照常发新序号。
// 拆的时候先写成 .part.<原文件名> 的临时压缩件，全部弄好再删原文件、改成正式名字；中途退出时原文件还在，恢复见 recoverCompressLeftovers。
func (l *msgLogger) splitLogFile(src string) {
	info, ok := parseLogFileName(filepath.Base(src))
	if !ok {
		return
	}
	dayKey := info.dayKey
	base := filepath.Base(src)
	type partFile struct{ tmp, dst string }
	var parts []partFile
	var buf []byte
	nextSub := 1
	flush := func() bool {
		if len(buf) == 0 {
			return true
		}
		seq, sub := 0, 0
		if info.seq > 0 {
			seq, sub = info.seq, nextSub
			nextSub++
		} else {
			seq = l.allocSeq(dayKey)
		}
		dst := filepath.Join(l.dir, logChunkName(dayKey, seq, sub, logGzExt))
		tmp := dst + ".part." + base
		if err := compressBufferToGz(tmp, buf); err != nil {
			return false
		}
		parts = append(parts, partFile{tmp: tmp, dst: dst})
		buf = buf[:0]
		return true
	}
	drop := func() {
		for _, p := range parts {
			_ = os.Remove(p.tmp)
		}
	}
	failed := false
	err := scanLogFile(src, -1, func(line []byte) bool {
		if len(buf) > 0 && int64(len(buf)+len(line)) > logRotateBytes {
			if !flush() {
				failed = true
				return false
			}
		}
		buf = append(buf, line...)
		return true
	})
	if err != nil || failed {
		drop()
		return
	}
	if len(buf) > 0 {
		if !flush() {
			drop()
			return
		}
	}
	if len(parts) == 0 {
		_ = os.Remove(src)
		return
	}
	if err := os.Remove(src); err != nil {
		drop()
		return
	}
	for _, p := range parts {
		if err := os.Rename(p.tmp, p.dst); err != nil {
			_ = os.Remove(p.dst)
			if os.Rename(p.tmp, p.dst) != nil {
				_ = os.Remove(p.tmp)
			}
		}
	}
}

// recoverCompressLeftovers 收拾压缩、拆大文件中途留下的临时文件：.tmp 删掉；.old 在 .gz 已经有了时删掉，
// .gz 还没有时改回原名（那一份日志不能丢）；.part.<原文件名> 在原文件还在时删掉（还没提交），
// 原文件已经没了就确认压缩完整后改成正式的 .gz。
func (l *msgLogger) recoverCompressLeftovers() {
	entries, err := os.ReadDir(l.dir)
	if err != nil {
		return
	}
	for _, e := range entries {
		if e.IsDir() {
			continue
		}
		name := e.Name()
		full := filepath.Join(l.dir, name)
		switch {
		case strings.HasSuffix(name, ".gz.tmp"), strings.HasSuffix(name, ".tmp"):
			_ = os.Remove(full)
		case strings.Contains(name, ".part."):
			at := strings.Index(name, ".part.")
			final, srcBase := name[:at], name[at+len(".part."):]
			if _, err := os.Stat(filepath.Join(l.dir, srcBase)); err == nil {
				_ = os.Remove(full)
				continue
			}
			if _, err := os.Stat(filepath.Join(l.dir, final)); err == nil {
				_ = os.Remove(full)
				continue
			}
			if gzipFileOK(full) {
				_ = os.Rename(full, filepath.Join(l.dir, final))
			} else {
				_ = os.Remove(full)
			}
		case strings.HasSuffix(name, ".old"):
			base := strings.TrimSuffix(name, ".old")
			dir := filepath.Join(l.dir, base)
			if _, err := os.Stat(dir + ".gz"); err == nil {
				_ = os.Remove(full)
			} else if _, err := os.Stat(dir); os.IsNotExist(err) {
				_ = os.Rename(full, dir)
			}
		default:
			// 压好了 .gz、原明文还没来得及删：删掉明文（列文件时只认 .gz，这不影响正在读的）。
			// 只处理滚动出来的分片和旧版 .jsonl，正在写的当天明文不动
			if f, ok := parseLogFileName(name); ok && (f.seq > 0 || f.legacy) {
				if _, err := os.Stat(full + ".gz"); err == nil {
					_ = os.Remove(full)
				}
			}
		}
	}
}

// gzipFileOK 确认一个 .gz 文件能完整解开（只给恢复临时件用）。
func gzipFileOK(path string) bool {
	f, err := os.Open(path)
	if err != nil {
		return false
	}
	defer f.Close()
	zr, err := gzip.NewReader(f)
	if err != nil {
		return false
	}
	defer zr.Close()
	_, err = io.Copy(io.Discard, zr)
	return err == nil
}

// compressLoop 是压缩协程：先把上次留下的收拾好，再把滚动出来的分片一个个压成 .gz；
// 特别大的（旧版本留下的几百 MB 文件）先拆成小分片再压。
func (l *msgLogger) compressLoop() {
	defer close(l.compressDone)
	l.zmu.Lock()
	l.sweepOwnDir()
	l.zmu.Unlock()
	if l.onRotate != nil {
		l.onRotate()
	}
	for path := range l.compressCh {
		l.zmu.Lock()
		info, ok := parseLogFileName(filepath.Base(path))
		if ok && !info.compressed && info.seq > 0 && info.sub == 0 && fileLogSize(logFile{path: path, compressed: false}) > logRotateBytes {
			l.splitLogFile(path)
		} else {
			_ = compressLogFile(path)
		}
		l.zmu.Unlock()
	}
}

// run 是存盘协程：有日志就写，没日志时每秒把缓冲落一次盘（程序意外退出最多丢这一秒）。
func (l *msgLogger) run() {
	defer close(l.done)
	var f *os.File
	var w *bufio.Writer
	var day string
	var size int64
	closeFile := func() {
		if f != nil {
			_ = w.Flush()
			_ = f.Close()
			f, w, day, size = nil, nil, "", 0
		}
	}
	defer closeFile()
	// rotateCurrent 把现在写的这一天的文件收尾：落盘、关文件、改名成带序号的分片，交给压缩协程。
	// 换天、写满 logRotateBytes、停止存盘时都走这里；当天的空文件不滚。
	rotateCurrent := func() {
		if f == nil {
			return
		}
		_ = w.Flush()
		_ = f.Close()
		curDay := day
		f, w, day, size = nil, nil, "", 0
		if curDay == "" {
			return
		}
		active := filepath.Join(l.dir, curDay+logExt)
		if st, err := os.Stat(active); err != nil || st.Size() == 0 {
			return
		}
		seq := l.allocSeq(curDay)
		dst := filepath.Join(l.dir, fmt.Sprintf("%s.%0*d%s", curDay, logSeqWidth, seq, logExt))
		if err := os.Rename(active, dst); err == nil {
			l.compressCh <- dst
			if l.onRotate != nil {
				l.onRotate()
			}
		}
	}
	openDay := func(want string) error {
		if f != nil && day == want {
			return nil
		}
		if f != nil {
			// 换了一天：前一天的那份收尾压缩
			rotateCurrent()
		}
		path := filepath.Join(l.dir, want+logExt)
		nf, err := os.OpenFile(path, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o644)
		if err != nil {
			return err
		}
		f, w, day = nf, bufio.NewWriterSize(nf, 32<<10), want
		size = 0
		if st, err := nf.Stat(); err == nil {
			size = st.Size()
		}
		// 换了一天（或者第一次打开）顺手把超期的旧文件清掉
		cleanOldLogDir(l.dir, l.days())
		return nil
	}
	writeEntry := func(e *LogEntry, d *msgLogData) {
		if e == nil {
			return
		}
		at := time.UnixMilli(e.At)
		if d != nil && d.Nano > 0 {
			at = time.Unix(0, d.Nano)
		}
		if err := openDay(at.Format(logDayLayout)); err != nil {
			return
		}
		line := formatLogLine(e, d)
		// 写满一个分片的量就滚出去压缩，再开一个新的当天文件接着写（当前这份空的就写这一行，不空滚）
		if size > 0 && size+int64(len(line)) > logRotateBytes {
			rotateCurrent()
			if err := openDay(at.Format(logDayLayout)); err != nil {
				return
			}
		}
		if _, err := w.WriteString(line); err != nil {
			// 写盘出错：关掉文件，下一条再试着重新打开
			closeFile()
			return
		}
		size += int64(len(line))
	}
	flush := func() {
		if f != nil {
			if err := w.Flush(); err != nil {
				closeFile()
			}
		}
	}
	ticker := time.NewTicker(time.Second)
	defer ticker.Stop()
	for {
		select {
		case it, ok := <-l.queue:
			if !ok {
				flush()
				rotateCurrent()
				close(l.compressCh)
				return
			}
			handle := func(it msgLogItem) {
				if it.clear != nil {
					flush()
					closeFile()
					// 和压缩协程互斥：正在压的先压完，再把整个目录清掉（已经排队的压缩任务之后找不到文件就不做了）
					l.zmu.Lock()
					clearLogDir(l.dir)
					l.zmu.Unlock()
					close(it.clear)
					return
				}
				writeEntry(it.entry, it.data)
			}
			handle(it)
			// 把队列里积压的一口气写完
		drain:
			for {
				select {
				case more, ok := <-l.queue:
					if !ok {
						flush()
						rotateCurrent()
						close(l.compressCh)
						return
					}
					if more.clear != nil {
						// 清空要等前面的日志都写完再删文件
						flush()
						closeFile()
						l.zmu.Lock()
						clearLogDir(l.dir)
						l.zmu.Unlock()
						close(more.clear)
						continue
					}
					writeEntry(more.entry, more.data)
				default:
					break drain
				}
			}
			flush()
		case <-ticker.C:
			flush()
		}
	}
}

// startLogStore 为这个会话启动日志落盘。打不开日志目录不算连接失败：日志照常记在内存里，只是不落盘。
func (s *session) startLogStore() {
	if s.app.dirs.Logs == "" {
		return
	}
	s.logMu.Lock()
	old := s.msgLog
	baseDay, baseSize, baseSeq := s.logBaseDay, s.logBaseSize, s.logBaseSeq
	s.logMu.Unlock()
	if old != nil {
		return
	}
	// 第一次打开这条会话时记下当天日志文件已有的大小、当天已经滚动出来的最大分片序号：那之前的算历史日志，
	// 之后写的、之后滚动出来的属于这次会话（断开重连时沿用这个基准，不把这次会话自己写过的日志当成历史再读一遍）
	if baseDay == "" {
		dir := s.app.connLogDir(s.conn.ID)
		baseDay = time.Now().Format(logDayLayout)
		if st, err := os.Stat(filepath.Join(dir, baseDay+logExt)); err == nil {
			baseSize = st.Size()
		}
		baseSeq = maxLogSeqForDay(dir, baseDay)
		s.logMu.Lock()
		s.logBaseDay, s.logBaseSize, s.logBaseSeq = baseDay, baseSize, baseSeq
		s.logMu.Unlock()
	}
	lg, err := newMsgLogger(s.app.connLogDir(s.conn.ID), func() int { return s.app.store.Settings().LogDays }, s.app.scheduleLogClean)
	if err != nil {
		return
	}
	s.app.noteLogDirName(s.conn.ID, s.conn.Name)
	s.logMu.Lock()
	s.msgLog = lg
	s.logMu.Unlock()
}

// stopLogStore 停止这个会话的日志落盘：把队列里剩下的写完、关文件。
func (s *session) stopLogStore() {
	s.logMu.Lock()
	lg := s.msgLog
	s.msgLog = nil
	s.logMu.Unlock()
	if lg != nil {
		lg.Stop()
	}
}

// clearLogDir 删掉一个连接日志目录里的全部日志文件（新的 .log / .log.gz、滚动分片和旧版的 .jsonl[.gz]），
// 压缩中途留下的 .tmp/.old 也一起清掉。
func clearLogDir(dir string) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return
	}
	for _, e := range entries {
		if e.IsDir() {
			continue
		}
		name := e.Name()
		if _, ok := parseLogFileName(name); ok || strings.Contains(name, ".part.") {
			_ = os.Remove(filepath.Join(dir, name))
			continue
		}
		for _, suf := range []string{".gz.tmp", ".tmp", ".old"} {
			if strings.HasSuffix(name, suf) {
				if _, ok := parseLogFileName(strings.TrimSuffix(name, suf)); ok {
					_ = os.Remove(filepath.Join(dir, name))
				}
				break
			}
		}
	}
}

// cleanOldLogDir 删掉一个连接日志目录里超过保留天数的旧日志文件（含压缩后的 .gz 和滚动分片）。
// 保留天数按自然日算：今天是 28 号、保留 7 天时留 22～28 号。
func cleanOldLogDir(dir string, days int) {
	if days < minLogDays {
		days = defaultLogDays
	}
	if days > maxLogDays {
		days = maxLogDays
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		return
	}
	now := time.Now()
	cut := time.Date(now.Year(), now.Month(), now.Day(), 0, 0, 0, 0, now.Location()).AddDate(0, 0, -(days - 1))
	for _, e := range entries {
		if e.IsDir() {
			continue
		}
		name := e.Name()
		f, ok := parseLogFileName(name)
		if !ok {
			// 拆大文件/压缩中途留下的临时件：按开头日期算过期就一起清掉
			if len(name) > len(logDayLayout) && (strings.Contains(name, ".part.") || strings.HasSuffix(name, ".gz.tmp") || strings.HasSuffix(name, ".old")) {
				if d, err := time.ParseInLocation(logDayLayout, name[:len(logDayLayout)], time.Local); err == nil && d.Before(cut) {
					_ = os.Remove(filepath.Join(dir, name))
				}
			}
			continue
		}
		if f.day.Before(cut) {
			_ = os.Remove(filepath.Join(dir, name))
		}
	}
}

// cleanOldLogs 按设置里的保留天数和总大小上限清理所有连接的日志（启动、保存设置和每次滚动日志时调用）。
func (a *App) cleanOldLogs() {
	if a.dirs.Logs == "" {
		return
	}
	st := a.store.Settings()
	days := st.LogDays
	entries, err := os.ReadDir(a.dirs.Logs)
	if err != nil {
		return
	}
	for _, e := range entries {
		if e.IsDir() {
			cleanOldLogDir(filepath.Join(a.dirs.Logs, e.Name()), days)
		}
	}
	if st.LogMaxMB > 0 {
		cleanLogsBySize(a.dirs.Logs, int64(st.LogMaxMB)<<20)
	}
}

// scheduleLogClean 在后台跑一次 cleanOldLogs（滚出新分片、拆完大文件后调）；已经有一份在跑就不排队。
func (a *App) scheduleLogClean() {
	if a.dirs.Logs == "" || a.store == nil {
		return
	}
	if !a.logClean.CompareAndSwap(false, true) {
		return
	}
	go func() {
		defer a.logClean.Store(false)
		a.cleanOldLogs()
	}()
}

// cleanLogsBySize 在日志目录的总大小超过 maxBytes 时，从最旧的日志文件开始删，直到不超过上限。
// 正在写的当天文件（.log，可能正被写盘协程开着）不删，等它滚出去以后下一轮再清；按大小上限和保留天数一起生效。
func cleanLogsBySize(logsDir string, maxBytes int64) {
	if maxBytes <= 0 {
		return
	}
	dirs, err := os.ReadDir(logsDir)
	if err != nil {
		return
	}
	type cand struct {
		f    logFile
		size int64
	}
	var cands []cand
	var total int64
	for _, d := range dirs {
		dir := filepath.Join(logsDir, d.Name())
		if !d.IsDir() {
			if info, err := d.Info(); err == nil {
				total += info.Size()
			}
			continue
		}
		entries, err := os.ReadDir(dir)
		if err != nil {
			continue
		}
		for _, e := range entries {
			if e.IsDir() {
				continue
			}
			if info, err := e.Info(); err == nil {
				total += info.Size()
			}
		}
		for _, f := range listLogFiles(dir) {
			if f.active {
				continue
			}
			size := int64(0)
			if info, err := os.Stat(f.path); err == nil {
				size = info.Size()
			}
			cands = append(cands, cand{f: f, size: size})
		}
	}
	if total <= maxBytes {
		return
	}
	// 最旧的先删：日期早的在前，同一天序号小/子序号小的在前（旧版 .jsonl 排最前）
	sort.SliceStable(cands, func(i, j int) bool {
		if cands[i].f.dayKey != cands[j].f.dayKey {
			return cands[i].f.dayKey < cands[j].f.dayKey
		}
		return logOrderKey(cands[i].f) < logOrderKey(cands[j].f)
	})
	for _, c := range cands {
		if total <= maxBytes {
			break
		}
		if err := os.Remove(c.f.path); err == nil {
			total -= c.size
		}
	}
}

// LogHistory 读取一条连接之前（这次会话以前）存下来的日志，从新到旧最多取 limit 条，按时间从旧到新返回。
// before 不为 0 时只取比这个时刻（毫秒时间戳）更早的，界面点“加载更早的日志”时用。
// more 表示还有更早的日志没有返回。
func (a *App) LogHistory(id string, before int64, limit int) (LogPage, error) {
	if _, ok := a.store.Get(id); !ok {
		return LogPage{}, fmt.Errorf("连接不存在")
	}
	if limit <= 0 || limit > 2000 {
		limit = 500
	}
	if before <= 0 {
		before = time.Now().UnixMilli() + 1
	}
	var baseDay string
	var baseSize int64
	var baseSeq int
	a.mu.Lock()
	s := a.sessions[id]
	a.mu.Unlock()
	if s != nil {
		s.logMu.Lock()
		baseDay, baseSize, baseSeq = s.logBaseDay, s.logBaseSize, s.logBaseSeq
		s.logMu.Unlock()
	}
	items, more := readLogHistory(a.connLogDir(id), before, limit, baseDay, baseSize, baseSeq)
	return LogPage{Items: items, Total: len(items), More: more}, nil
}

// logHistoryRange 决定一份日志文件对“这次会话之前的历史”读哪一段：
// ok=false 跳过这一份；maxBytes<0 读整份；maxBytes>=0 只读开头这么多字节（按解压后的明文算）。
// baseDay 是这次会话开始的那天，baseSize 是当天正在写的文件开始时已有的字节数，baseSeq 是当时已经有的最大分片序号，
// hasFirstRotated 表示当天是否已经有了序号 baseSeq+1 的分片（这次会话开始后滚出来的第一份，它开头那 baseSize 字节是会话前的）。
func logHistoryRange(f logFile, baseDay string, baseSize int64, baseSeq int, hasFirstRotated bool) (int64, bool) {
	if baseDay == "" {
		return -1, true
	}
	if f.dayKey > baseDay {
		return 0, false
	}
	if f.dayKey < baseDay {
		return -1, true
	}
	// 同一天的旧版 .jsonl 是升级以前留下的，整份算历史
	if f.legacy {
		return -1, true
	}
	if f.seq > 0 && f.seq <= baseSeq {
		return -1, true
	}
	if baseSize > 0 {
		if hasFirstRotated && f.seq == baseSeq+1 {
			return baseSize, true
		}
		if !hasFirstRotated && f.active {
			return baseSize, true
		}
	}
	return 0, false
}

// readLogHistory 在连接日志目录里按时间从新到旧读日志，从新往旧收集 limit+1 条满足条件的记录，再翻回从旧到新。
// 压缩过的分片（.gz）一边解压一边按顺序读，用一个小环只留最新的 limit+1 条，不把整份明文展开到内存里。
func readLogHistory(dir string, before int64, limit int, baseDay string, baseSize int64, baseSeq int) ([]LogEntry, bool) {
	files := listLogFiles(dir)
	hasFirstRotated := false
	if baseDay != "" {
		for _, f := range files {
			if f.dayKey == baseDay && !f.legacy && f.seq == baseSeq+1 {
				hasFirstRotated = true
				break
			}
		}
	}
	var newestFirst []LogEntry
	more := false
	toEntry := func(l *logHead) LogEntry {
		return LogEntry{At: l.At, Kind: l.Kind, Level: l.Level, Topic: l.Topic, Text: l.Text, Dir: l.Dir, Size: l.Size}
	}
	for _, f := range files {
		maxBytes, ok := logHistoryRange(f, baseDay, baseSize, baseSeq, hasFirstRotated)
		if !ok || maxBytes == 0 {
			continue
		}
		// 这次会话开始后的第一份分片如果后来被拆成了几个子分片，会话前的那 baseSize 字节按顺序分布在前面的几份里
		if baseDay != "" && baseSize > 0 && hasFirstRotated && f.dayKey == baseDay && !f.legacy && f.seq == baseSeq+1 && f.sub > 0 {
			var before int64
			for _, g := range files {
				if g.dayKey == baseDay && !g.legacy && g.seq == baseSeq+1 && g.sub < f.sub {
					before += fileLogSize(g)
				}
			}
			rem := baseSize - before
			if rem <= 0 {
				continue
			}
			if size := fileLogSize(f); size > 0 && rem > size {
				rem = size
			}
			maxBytes = rem
		}
		// 整份文件的第一条就已经不早于 before：这一份里没有更早的日志了，不用解压
		if first, ok := logFileFirstHead(f.path); ok && first.At >= before {
			continue
		}
		if !f.compressed {
			_ = readLinesReverse(f.path, maxBytes, func(line []byte) bool {
				line = bytes.TrimRight(line, "\r\n")
				if len(line) == 0 {
					return true
				}
				l, _, ok := parseLogLine(line)
				if !ok {
					return true
				}
				if l.At >= before {
					return true
				}
				if len(newestFirst) >= limit {
					more = true
					return false
				}
				newestFirst = append(newestFirst, toEntry(&l))
				return true
			})
		} else {
			remaining := limit - len(newestFirst)
			need := remaining + 1
			ring := make([]LogEntry, need)
			count := 0
			_ = scanLogFile(f.path, maxBytes, func(raw []byte) bool {
				line := bytes.TrimRight(raw, "\r\n")
				if len(line) == 0 {
					return true
				}
				l, _, ok := parseLogLine(line)
				if !ok {
					return true
				}
				if l.At >= before {
					return true
				}
				ring[count%need] = toEntry(&l)
				count++
				return true
			})
			if count > remaining {
				more = true
			}
			take := count
			if take > remaining {
				take = remaining
			}
			for k := 1; k <= take; k++ {
				newestFirst = append(newestFirst, ring[(count-k)%need])
			}
		}
		if more {
			break
		}
	}
	// 翻回从旧到新
	out := make([]LogEntry, len(newestFirst))
	for i := range newestFirst {
		out[len(newestFirst)-1-i] = newestFirst[i]
	}
	return out, more
}

// readLinesReverse 从文件末尾往前逐行读，每读一行调用 fn，fn 返回 false 就停止。
// maxBytes 不小于 0 时只读文件的前 maxBytes 个字节（用于只读某天文件里这次会话开始之前的那一段）。
func readLinesReverse(path string, maxBytes int64, fn func([]byte) bool) error {
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil {
		return err
	}
	size := st.Size()
	if maxBytes >= 0 && maxBytes < size {
		size = maxBytes
	}
	if size <= 0 {
		return nil
	}
	const chunk = 64 << 10
	buf := make([]byte, chunk)
	pos := size
	// rem 是上一块（更靠后）开头那半行：那一行还没读全，要和前面一块接起来
	var rem []byte
	for pos > 0 {
		n := int64(chunk)
		if n > pos {
			n = pos
		}
		pos -= n
		if _, err := f.ReadAt(buf[:n], pos); err != nil {
			return err
		}
		data := append(append([]byte(nil), buf[:n]...), rem...)
		if pos > 0 {
			idx := bytes.IndexByte(data, '\n')
			if idx < 0 {
				// 这一整块都还在同一行里，攒着和更前面的块接起来
				rem = data
				continue
			}
			rem = append([]byte(nil), data[:idx]...)
			data = data[idx+1:]
		} else {
			rem = nil
		}
		end := len(data)
		if end > 0 && data[end-1] == '\n' {
			end--
		}
		for end > 0 {
			idx := bytes.LastIndexByte(data[:end], '\n')
			line := data[idx+1 : end]
			if len(line) > 0 && !fn(line) {
				return nil
			}
			if idx < 0 {
				break
			}
			end = idx
		}
	}
	return nil
}
