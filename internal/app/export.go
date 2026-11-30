package app

import (
	"bufio"
	"encoding/base64"
	"encoding/csv"
	"encoding/json"
	"fmt"
	"os"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/wangli-dev/MsgClient/internal/core"
)

// ExportRequest 是一次消息导出的范围和格式。
type ExportRequest struct {
	Scope   string `json:"scope"`   // topic：选中的节点及其下级；recent：最近消息列表
	Node    uint64 `json:"node"`    // scope 为 topic 时的节点编号
	Format  string `json:"format"`  // jsonl、csv 或 txt
	Payload string `json:"payload"` // text：按文本写出，不是合法 UTF-8 的改用 Base64；base64：一律写出 Base64
}

// exportLine 是 JSON Lines 格式里的一条记录。
type exportLine struct {
	Time      string          `json:"time"` // 到达时间，带时区
	Topic     string          `json:"topic"`
	QoS       byte            `json:"qos"`
	Retain    bool            `json:"retain"`
	Size      int             `json:"size"`                // 载荷的原始字节数
	Truncated bool            `json:"truncated,omitempty"` // 载荷超过存储上限，只保留了一部分
	Encoding  string          `json:"encoding"`            // utf8 或 base64
	Trans     string          `json:"trans,omitempty"`     // 按翻译规则得出的文字，例如“设备状态: 运行”；没有翻译时不出现
	Payload   json.RawMessage `json:"payload"`             // 载荷是合法 JSON 时原样嵌入，否则是一个字符串
}

// ExportMessages 把一个范围里的历史消息导出成文件，返回写出的条数。用户取消保存时返回 0。
// jsonl 每行一条记录；csv 可以直接用 Excel 打开；txt 一条消息写成一段。
func (a *App) ExportMessages(id string, req ExportRequest) (int, error) {
	s, err := a.session(id)
	if err != nil {
		return 0, err
	}
	switch req.Format {
	case "jsonl", "csv", "txt":
	default:
		return 0, fmt.Errorf("不支持的导出格式 %q", req.Format)
	}
	if req.Payload != "text" && req.Payload != "base64" {
		return 0, fmt.Errorf("不支持的载荷写法 %q", req.Payload)
	}
	var msgs []*core.Stored
	name := "最近消息"
	switch req.Scope {
	case "topic":
		s.pipe.Read(func(t *core.Tree, st *core.Store) {
			msgs = st.All(t.LeafIDs(req.Node))
			if n := t.Node(req.Node); n != nil && n.Full != "" {
				name = n.Full
			}
		})
	case "recent":
		s.pipe.Read(func(_ *core.Tree, st *core.Store) { msgs = st.Recent(unlimited) })
	default:
		return 0, fmt.Errorf("不支持的导出范围 %q", req.Scope)
	}
	if len(msgs) == 0 {
		return 0, fmt.Errorf("没有可导出的消息")
	}
	path, err := a.host.SaveDialog("导出消息",
		fmt.Sprintf("msgclient-%s-%s.%s", fileSafe(name), time.Now().Format("20060102-150405"), req.Format), "*."+req.Format)
	if err != nil || path == "" {
		return 0, err
	}
	return writeExport(path, msgs, req.Format, req.Payload == "base64")
}

// fileSafe 把主题变成可以当文件名用的文本：路径分隔符和 Windows 不允许的字符换成下划线，最多保留 48 个字符。
func fileSafe(s string) string {
	s = strings.Map(func(r rune) rune {
		if r < 0x20 || strings.ContainsRune(`\/:*?"<>|`, r) {
			return '_'
		}
		return r
	}, s)
	if utf8.RuneCountInString(s) > 48 {
		s = string([]rune(s)[:48])
	}
	return s
}

// exportWriter 按一种格式把消息逐条写进一个文件。enc 和 csv 只有与格式对应的那个不为空。
type exportWriter struct {
	w      *bufio.Writer
	enc    *json.Encoder
	csv    *csv.Writer
	format string
	base64 bool // 载荷是否一律写成 Base64
}

// writeExport 把消息写进 path 指定的文件，返回写出的条数。base64 为 true 时载荷一律写成 Base64。
func writeExport(path string, msgs []*core.Stored, format string, base64 bool) (int, error) {
	f, err := os.Create(path)
	if err != nil {
		return 0, fmt.Errorf("创建导出文件失败: %w", err)
	}
	defer f.Close()
	e := &exportWriter{w: bufio.NewWriterSize(f, 64<<10), format: format, base64: base64}
	err = e.setup()
	n := 0
	for err == nil && n < len(msgs) {
		err = e.write(msgs[n])
		n++
	}
	if err == nil {
		err = e.flush()
	}
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	if err != nil {
		return 0, fmt.Errorf("写入导出文件失败: %w", err)
	}
	return n, nil
}

// setup 按格式准备好写入器，csv 先写出表头。
func (e *exportWriter) setup() error {
	switch e.format {
	case "jsonl":
		e.enc = json.NewEncoder(e.w)
		e.enc.SetEscapeHTML(false) // 载荷里的 <、>、& 原样写出
	case "csv":
		e.csv = csv.NewWriter(e.w)
		e.csv.UseCRLF = true
		// 开头写入 UTF-8 的字节顺序标记，有了它 Excel 才能直接认出中文
		_, err := e.w.WriteString("\xEF\xBB\xBF")
		if err != nil {
			return err
		}
		return e.csv.Write([]string{"time", "topic", "qos", "retain", "size", "encoding", "trans", "payload"})
	}
	return nil
}

// write 写出一条消息。
func (e *exportWriter) write(m *core.Stored) error {
	text, isText := string(m.Payload), utf8.Valid(m.Payload)
	payload, encoding := text, "utf8"
	if !isText || e.base64 {
		payload, encoding = base64.StdEncoding.EncodeToString(m.Payload), "base64"
	}
	switch e.format {
	case "jsonl":
		line := exportLine{
			Time: m.RecvAt.Format(time.RFC3339Nano), Topic: m.Topic, QoS: m.QoS, Retain: m.Retain,
			Size: m.Size, Truncated: m.Truncated, Encoding: encoding, Trans: m.Trans,
		}
		if encoding == "utf8" && json.Valid(m.Payload) {
			line.Payload = json.RawMessage(text)
		} else {
			line.Payload, _ = json.Marshal(payload)
		}
		return e.enc.Encode(line)
	case "csv":
		return e.csv.Write([]string{
			m.RecvAt.Format("2006-01-02 15:04:05.000"), m.Topic, strconv.Itoa(int(m.QoS)),
			strconv.FormatBool(m.Retain), strconv.Itoa(m.Size), encoding, m.Trans, payload,
		})
	default:
		note := ""
		if encoding == "base64" {
			note = "，内容是 Base64"
		}
		_, err := fmt.Fprintf(e.w, "[%s] %s  q%d  %d 字节%s\n%s\n\n",
			m.RecvAt.Format("2006-01-02 15:04:05.000"), m.Topic, m.QoS, m.Size, note, transLine(m)+payload)
		return err
	}
}

// transLine 把一条消息的翻译写成文本导出里的一行（带换行），没有翻译时是空串。
func transLine(m *core.Stored) string {
	if m.Trans == "" {
		return ""
	}
	return "翻译：" + m.Trans + "\n"
}

// flush 把缓冲里的内容写进文件。
func (e *exportWriter) flush() error {
	if e.csv != nil {
		e.csv.Flush()
		if err := e.csv.Error(); err != nil {
			return err
		}
	}
	return e.w.Flush()
}
