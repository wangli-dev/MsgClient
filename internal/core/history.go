// 历史保存：把一条连接收到的消息追加写进数据目录下的一个文件，程序重新打开这条连接时读回来。
// 文件是 JSON Lines：每行一条消息，行数就是条数，文件大小就是占用。
// 存盘有自己的协程和队列：接收路径上只把消息放进队列，写盘在后台做，不拖住接收。
package core

import (
	"bufio"
	"bytes"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"time"
	"unicode/utf8"
)

// historyLine 是历史文件里一条消息的 JSON 记录。载荷按明文存（encoding 为 json 时是原样的 JSON 值、为 utf8 时是文本），
// 二进制内容用 Base64 存（encoding 为 base64）；旧版本写的行没有 encoding，载荷一律是 Base64 字符串。
type historyLine struct {
	Seq       uint64          `json:"seq"`
	Topic     string          `json:"topic"`
	Key       string          `json:"key,omitempty"`
	RecvAt    time.Time       `json:"recvAt"`
	QoS       byte            `json:"qos,omitempty"`
	Retain    bool            `json:"retain,omitempty"`
	Size      int             `json:"size"` // 载荷的原始字节数（可能比 Payload 大：超长的载荷只保留前一段）
	Encoding  string          `json:"encoding,omitempty"`
	Payload   json.RawMessage `json:"payload"`
	Truncated bool            `json:"truncated,omitempty"`
	Binary    bool            `json:"binary,omitempty"`
	Out       bool            `json:"out,omitempty"`
	Format    string          `json:"format,omitempty"`
	Preview   string          `json:"preview,omitempty"`
	Trans     string          `json:"trans,omitempty"`
}

// HistoryStats 是一个历史文件的占用情况。
type HistoryStats struct {
	Messages int    `json:"messages"` // 文件里存着的消息条数
	Bytes    int64  `json:"bytes"`    // 文件大小
	Path     string `json:"path"`     // 文件路径
}

// HistoryStore 把一条连接收到的消息追加写进一个本地文件。
type HistoryStore struct {
	path   string
	max    int64 // 文件大小的上限，到了就只留最新的那一半
	mu     sync.Mutex
	f      *os.File
	w      *bufio.Writer
	closed bool
	size   int64 // 文件现在多大（已经落盘的加上缓冲里的）
	count  int   // 文件里存着的消息条数

	queue    chan *Stored
	done     chan struct{}
	stopOnce sync.Once
	failed   atomic.Int64 // 存盘失败的次数：写盘出错后停止存盘，内存里的历史照常
}

// 历史文件的大小上限默认值：连接没有设置存储上限时用它。
const historyDefaultMax = 64 << 20

// OpenHistoryStore 创建一个历史存储并存到给定的文件。目录不存在会创建；文件已有时新消息接着追加。
// maxBytes 是文件大小的上限，不大于 0 时用默认值；到了上限只留最新的那一半。
// 打不开文件时返回错误，此时不开始存盘（内存历史不受影响）。
func OpenHistoryStore(path string, maxBytes int64) (*HistoryStore, error) {
	if maxBytes <= 0 {
		maxBytes = historyDefaultMax
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return nil, fmt.Errorf("创建历史保存目录失败: %w", err)
	}
	f, err := os.OpenFile(path, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o644)
	if err != nil {
		return nil, fmt.Errorf("打开历史文件失败: %w", err)
	}
	info, err := f.Stat()
	if err != nil {
		_ = f.Close()
		return nil, fmt.Errorf("读取历史文件大小失败: %w", err)
	}
	h := &HistoryStore{
		path: path, f: f, max: maxBytes, size: info.Size(),
		w:     bufio.NewWriterSize(f, 64<<10),
		queue: make(chan *Stored, 8192), done: make(chan struct{}),
	}
	// 上次运行时文件已经超过上限（上限调小了）：先裁到最新的一半再接着写
	if h.size > h.max {
		if err := h.trim(); err != nil {
			_ = h.f.Close()
			return nil, err
		}
	} else if h.size > 0 {
		// 数一遍已有的条数。只在打开时读一次整个文件，不在接收路径上做
		if raw, err := os.ReadFile(path); err == nil {
			h.count = bytes.Count(raw, []byte{'\n'})
		}
	}
	return h, nil
}

// Stats 返回文件现在存着多少条、多大。存盘开着时直接用记着的数，不用读文件。
func (h *HistoryStore) Stats() (messages int, bytes int64) {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.count, h.size
}

// Failed 返回存盘失败的次数。大于 0 说明磁盘写入出过问题。
func (h *HistoryStore) Failed() int64 { return h.failed.Load() }

// Offer 把一条消息交给历史存储，不等写盘。存储已关闭、还没开始存盘时返回 false；队列满了丢弃。
// 丢的只是盘上的副本，内存历史不受影响。
func (h *HistoryStore) Offer(st *Stored) bool {
	if h == nil {
		return false
	}
	h.mu.Lock()
	ok := h.f != nil && !h.closed
	h.mu.Unlock()
	if !ok {
		return false
	}
	select {
	case h.queue <- st:
		return true
	default:
		return false
	}
}

// Start 启动存盘协程。
func (h *HistoryStore) Start() {
	go h.run()
}

// run 是存盘协程：有消息就批量写，没消息时每秒把缓冲落一次盘（程序意外退出最多丢这一秒）。
func (h *HistoryStore) run() {
	defer close(h.done)
	ticker := time.NewTicker(time.Second)
	defer ticker.Stop()
	for {
		select {
		case st, ok := <-h.queue:
			if !ok {
				return
			}
			h.writeOne(st)
			// 把队列里积压的一口气写完
		drain:
			for {
				select {
				case more, ok := <-h.queue:
					if !ok {
						return
					}
					h.writeOne(more)
				default:
					break drain
				}
			}
			h.flush()
		case <-ticker.C:
			h.flush()
		}
	}
}

// writeOne 把一条消息写成一行。文件关了（Stop 或写盘失败）就不再写。
func (h *HistoryStore) writeOne(st *Stored) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.f == nil || h.closed {
		return
	}
	line := historyLine{
		Seq: st.Seq, Topic: st.Topic, Key: st.Key, RecvAt: st.RecvAt,
		QoS: st.QoS, Retain: st.Retain, Size: st.Size,
		Truncated: st.Truncated, Binary: st.Binary, Out: st.Out,
		Format: st.Format, Preview: Preview(st.Payload), Trans: st.Trans,
	}
	line.Encoding, line.Payload = encodePayload(st.Payload)
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	// 不把 <、>、& 转成转义序列，历史文件里的内容保持原样可读
	enc.SetEscapeHTML(false)
	err := enc.Encode(line)
	buf2 := buf.Bytes()
	if err != nil {
		buf2 = nil
	} else {
		buf2 = bytes.TrimRight(buf2, "\n")
	}
	if err == nil {
		_, err = h.w.Write(buf2)
		if err == nil {
			err = h.w.WriteByte('\n')
		}
	}
	var bufLen int
	if buf2 != nil {
		bufLen = len(buf2) + 1
	}
	if err != nil {
		h.failLocked()
		return
	}
	h.size += int64(bufLen)
	h.count++
	// 到了上限：只留最新的一半，最旧的一半丢掉。消息量大的连接才轮转，一般的连接到不了上限
	if h.size >= h.max {
		if err := h.trim(); err != nil {
			h.failLocked()
		}
	}
}

// trim 把历史文件裁到最新的一半：先把缓冲落盘、关掉文件，读出全部内容，只留后半段的行，重写文件。
// 调用方要已经持有锁。裁剪期间文件是关着的，返回前重新打开。
func (h *HistoryStore) trim() error {
	if h.f == nil {
		return fmt.Errorf("历史文件没有打开")
	}
	if err := h.w.Flush(); err != nil {
		return err
	}
	name := h.f.Name()
	_ = h.f.Close()
	h.f, h.w = nil, nil
	raw, err := os.ReadFile(name)
	if err != nil {
		return fmt.Errorf("读取历史文件失败: %w", err)
	}
	// 按行切开，从中间一行开始留（丢掉开头不完整的那半行）
	keep := raw[len(raw)/2:]
	if i := bytes.IndexByte(keep, '\n'); i >= 0 {
		keep = keep[i+1:]
	}
	tmp := name + ".tmp"
	old := name + ".old"
	if err := os.WriteFile(tmp, keep, 0o644); err != nil {
		return fmt.Errorf("写历史文件失败: %w", err)
	}
	// 先把旧文件挪开，再把新文件改名到位，最后删掉旧文件。中间任何一步失败都把旧文件挪回去，不丢已有的历史
	_ = os.Remove(old)
	if err := os.Rename(name, old); err != nil {
		_ = os.Remove(tmp)
		return fmt.Errorf("替换历史文件失败: %w", err)
	}
	if err := os.Rename(tmp, name); err != nil {
		_ = os.Rename(old, name)
		_ = os.Remove(tmp)
		return fmt.Errorf("替换历史文件失败: %w", err)
	}
	_ = os.Remove(old)
	f, err := os.OpenFile(name, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o644)
	if err != nil {
		return fmt.Errorf("重新打开历史文件失败: %w", err)
	}
	h.f, h.w = f, bufio.NewWriterSize(f, 64<<10)
	h.size = int64(len(keep))
	h.count = bytes.Count(keep, []byte{'\n'})
	return nil
}

// failLocked 记一次存盘失败并关掉文件，之后的消息不再写（内存历史照常）。调用方要已经持有锁。
func (h *HistoryStore) failLocked() {
	h.failed.Add(1)
	if h.f != nil {
		_ = h.w.Flush()
		_ = h.f.Close()
		h.f, h.w = nil, nil
	}
}

// flush 把缓冲写进盘。
func (h *HistoryStore) flush() {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.f == nil || h.closed {
		return
	}
	if err := h.w.Flush(); err != nil {
		h.failLocked()
	}
}

// Stop 停止存盘：队列里剩下的写完、缓冲落盘、关掉文件。可以重复调用。
// 关掉队列后协程会把剩下的消息排空（关闭的通道要先收完剩下的才会返回 ok=false），不会丢消息。
func (h *HistoryStore) Stop() {
	if h == nil {
		return
	}
	h.stopOnce.Do(func() {
		// 先关掉“接收”再关队列：Offer 检查过 closed 就不会再往队列里发，往已关闭的通道发送会崩
		h.mu.Lock()
		h.closed = true
		h.mu.Unlock()
		close(h.queue)
	})
	<-h.done
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.f != nil {
		_ = h.w.Flush()
		_ = h.f.Close()
		h.f, h.w = nil, nil
	}
}

// LoadFile 读取一个历史文件里的全部消息，按流水号从旧到新。损坏的行跳过，返回跳过的行数。
func LoadFile(path string) ([]Stored, int, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, 0, nil
		}
		return nil, 0, fmt.Errorf("读取历史文件失败: %w", err)
	}
	var out []Stored
	bad := 0
	for _, ln := range bytes.Split(raw, []byte{'\n'}) {
		ln = bytes.TrimSpace(ln)
		if len(ln) == 0 {
			continue
		}
		var l historyLine
		if err := json.Unmarshal(ln, &l); err != nil {
			bad++
			continue
		}
		out = append(out, Stored{
			Seq: l.Seq, Topic: l.Topic, Key: l.Key, RecvAt: l.RecvAt,
			QoS: l.QoS, Retain: l.Retain, Size: l.Size,
			Payload:   decodePayload(l.Encoding, l.Payload),
			Truncated: l.Truncated, Binary: l.Binary, Out: l.Out,
			Format: l.Format, Trans: l.Trans,
		})
	}
	return out, bad, nil
}

// FileStats 返回一个历史文件的占用情况。文件不存在时 Messages 和 Bytes 是 0。
// 条数按行数算，要读整个文件。界面会定时来问占用，所以记着上次数过的结果：文件的大小和修改时间都没变就直接用，
// 不再读一遍（本地保存关着、文件留在磁盘上时，原来每两秒就把整个文件读一次）。
func FileStats(path string) HistoryStats {
	st := HistoryStats{Path: path}
	info, err := os.Stat(path)
	if err != nil {
		return st
	}
	st.Bytes = info.Size()
	mtime := info.ModTime().UnixNano()
	fileStatMu.Lock()
	c, ok := fileStatCache[path]
	fileStatMu.Unlock()
	if ok && c.size == info.Size() && c.mtime == mtime {
		st.Messages = c.lines
		return st
	}
	lines, ok := countLines(path)
	if !ok {
		// 读失败（文件正被删、占用）不缓存：不然会把 0 条对着当前的大小记下来，直到文件再变
		return st
	}
	st.Messages = lines
	fileStatMu.Lock()
	if len(fileStatCache) >= 64 {
		clear(fileStatCache)
	}
	fileStatCache[path] = fileStat{size: info.Size(), mtime: mtime, lines: st.Messages}
	fileStatMu.Unlock()
	return st
}

type fileStat struct {
	size  int64
	mtime int64
	lines int
}

var (
	fileStatMu    sync.Mutex
	fileStatCache = map[string]fileStat{}
)

var newline = []byte{'\n'}

// countLines 数一个文件里的换行符。一次读 64KB，不把整个文件读进内存。第二个返回值表示读成功了。
func countLines(path string) (int, bool) {
	f, err := os.Open(path)
	if err != nil {
		return 0, false
	}
	defer f.Close()
	buf := make([]byte, 64<<10)
	n := 0
	for {
		k, err := f.Read(buf)
		if k > 0 {
			n += bytes.Count(buf[:k], newline)
		}
		if err != nil {
			return n, err == io.EOF
		}
	}
}

// ClearFile 清空一个历史文件的内容，保留文件本身（之后的新消息接着写）。
func ClearFile(path string) error {
	if err := os.WriteFile(path, nil, 0o644); err != nil {
		return fmt.Errorf("清空历史文件失败: %w", err)
	}
	return nil
}

// DeleteFile 删除一个历史文件。文件不存在不算错误。
func DeleteFile(path string) {
	_ = os.Remove(path)
}

// encodePayload 把载荷写进历史文件的 payload 字段：合法 JSON 按原样的 JSON 值嵌入，其它文本按字符串存（都是明文），
// 二进制内容用 Base64 字符串。返回的 encoding 是 json、utf8 或 base64。
func encodePayload(b []byte) (encoding string, payload json.RawMessage) {
	if len(b) == 0 {
		return "utf8", jsonString("")
	}
	if utf8.Valid(b) && !IsBinary(b) {
		if json.Valid(b) {
			return "json", json.RawMessage(append([]byte(nil), b...))
		}
		return "utf8", jsonString(string(b))
	}
	return "base64", jsonString(base64.StdEncoding.EncodeToString(b))
}

// decodePayload 把文件里的载荷还原成字节。encoding 为 json 的原样取回；utf8 的是一个 JSON 字符串，取它的文字；
// base64 的以及旧版本没写 encoding 的行（当时一律 Base64 字符串）按 Base64 解码。编码坏了时尽力解码，解不出的部分丢弃。
func decodePayload(encoding string, raw json.RawMessage) []byte {
	if len(raw) == 0 {
		return nil
	}
	switch encoding {
	case "json":
		return append([]byte(nil), raw...)
	case "utf8":
		var s string
		if json.Unmarshal(raw, &s) != nil {
			return nil
		}
		return []byte(s)
	default:
		var s string
		if json.Unmarshal(raw, &s) != nil {
			return nil
		}
		if s == "" {
			return nil
		}
		out, err := base64.StdEncoding.DecodeString(s)
		if err != nil {
			return out
		}
		return out
	}
}
