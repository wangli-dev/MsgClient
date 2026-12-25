// Package ai 是 AI 助手的引擎（2026-12-20 用户：右上角工具栏加一个 AI 助手，支持自定义供应商、本地 agent 和 MCP）。
//
// 这里只管协议：把统一格式的对话发给一家供应商（OpenAI 兼容、Anthropic、Gemini），一段一段收回答；模型要用工具时
// 由调用方去执行、把结果交回来接着问。和 MsgClient 本身有关的东西（连接、消息、钥匙串、界面事件）不在这里，
// 在 internal/app 的 ai*.go 里。本地 agent（Claude Code、Codex 这些命令行工具）的运行在 agent.go。
package ai

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"strings"
	"sync"
	"time"
)

// 一条消息里块的几种类型，和两种角色。
const (
	Text       = "text"
	Reasoning  = "reasoning"
	ToolUse    = "tool_use"
	ToolResult = "tool_result"
	// Image 和 File 是用户带上的附件：图片发原图给模型看，文本文件拼在问题后面当资料。
	Image = "image"
	File  = "file"

	RoleUser      = "user"
	RoleAssistant = "assistant"
)

// MaxTurns 是一轮提问里模型最多连着用几轮工具，MaxChars 是带上的历史最多多少个字符，MaxResultChars 是一个工具的结果
// 最多交给模型多少个字符（再长的截掉）。
const (
	MaxTurns       = 24
	MaxChars       = 100000
	MaxResultChars = 20000
)

// 三家供应商的接口类型。
const (
	KindOpenAI    = "openai"
	KindAnthropic = "anthropic"
	KindGemini    = "gemini"
)

// Block 是消息里的一块内容：一段文字、一段思考、模型要用一个工具，或者一个工具的结果。
type Block struct {
	Type    string          `json:"type"`
	Text    string          `json:"text,omitempty"`
	ID      string          `json:"id,omitempty"`
	Name    string          `json:"name,omitempty"`
	Input   json.RawMessage `json:"input,omitempty"`
	IsError bool            `json:"isError,omitempty"`
	// 附件的图片类型和 base64 数据（Image），或文本文件的正文（File 用 Text，Name 是文件名）
	Mime string `json:"mime,omitempty"`
	Data string `json:"data,omitempty"`
	// Raw 是供应商自己那一块的原样（Anthropic 的思考块带着签名），原样带回给同一家供应商。
	// 对话存盘时也带着它：重新打开程序以后接着问，思考块才对得上
	Raw json.RawMessage `json:"raw,omitempty"`
}

// Msg 是一条消息：用户的或模型的。
type Msg struct {
	Role   string  `json:"role"`
	Blocks []Block `json:"blocks"`
	// Stop 是模型为什么停下来：end（说完了）、length（到了长度上限）、refusal（不肯回答），只有模型的这条消息上有
	Stop string `json:"stop,omitempty"`
}

// TextMsg 是一条只有文字的消息。
func TextMsg(role, text string) Msg {
	return Msg{Role: role, Blocks: []Block{{Type: Text, Text: text}}}
}

// Plain 拼出一条消息里的文字（工具的结果、文本附件也算，图片只留个名字）。
func (m Msg) Plain() string {
	var sb strings.Builder
	for _, b := range m.Blocks {
		switch b.Type {
		case Text, ToolResult:
			sb.WriteString(b.Text)
		case File:
			sb.WriteString(AttachFileText(b.Name, b.Text))
		case Image:
			sb.WriteString("\n[图片：" + b.Name + "]")
		}
	}
	return sb.String()
}

// AttachFileText 把一份文本附件排成交给模型的样子：带文件名和行数的标题，后面是正文。
func AttachFileText(name, text string) string {
	n := 0
	if text != "" {
		n = strings.Count(text, "\n") + 1
	}
	return fmt.Sprintf("\n\n[Attached file %s (%d lines):]\n%s", name, n, text)
}

// HasUse 说模型这条消息里有没有要用工具。
func (m Msg) HasUse() bool {
	for _, b := range m.Blocks {
		if b.Type == ToolUse {
			return true
		}
	}
	return false
}

// Tool 是模型可以调用的一个工具。InputSchema 是参数的 JSON Schema（最外面是 object）。
type Tool struct {
	Name        string          `json:"name"`
	Description string          `json:"description"`
	InputSchema json.RawMessage `json:"inputSchema"`
}

// KV 是一对名字和值（请求头、环境变量）。值里可以写 ${环境变量名}，发出去以前换掉。
type KV struct {
	Key   string `json:"key"`
	Value string `json:"value"`
}

// ModelMeta 是模型清单里顺带拿到的模型信息：上下文窗口、是否支持图片输入、显示名。拿不到的字段留空。
type ModelMeta struct {
	ContextWindow int
	Vision        bool
	Name          string
}

// Request 是发给供应商的一次请求：模型、到此刻为止的对话和可以用的工具。
// 采样的参数默认都不带（MaxTok 是 0、Temp 是 nil），由供应商用自己的默认值，用户明确设了才发。
type Request struct {
	Model    string
	System   string
	Messages []Msg
	Tools    []Tool
	MaxTok   int
	Temp     *float64
	// Reasoning 是思考水平（default/none/minimal/low/medium/high/xhigh/max），空和 default 都是不指定
	Reasoning string
	// Extra 是请求体里另外要带的字段，原样并到最外面一层（供应商自己的参数，例如思考的开关）
	Extra map[string]any
}

// Usage 是这一次用掉的词元数。
type Usage struct {
	In  int64 `json:"in"`
	Out int64 `json:"out"`
}

// Emit 收流式回答里的一小段：kind 是 Text 或者 Reasoning。
type Emit func(kind, delta string)

// Backend 是一家供应商的协议：把对话发过去，一段一段收回答，收完给出模型这一条消息。
// 出错时 msg 里可能有已经收到的部分，调用方照常留下它。
type Backend interface {
	Stream(ctx context.Context, req Request, emit Emit) (Msg, Usage, error)
}

// Caller 执行一个工具：args 是模型给的参数。返回的文字交给模型，err 不为空时按工具失败告诉模型。
// Caller 执行模型要用的一个工具：call 是模型这次要用的（带着它的编号、名字和参数）。
type Caller interface {
	Call(ctx context.Context, call Block) (string, error)
}

// CallerFunc 让一个函数当 Caller。
type CallerFunc func(ctx context.Context, call Block) (string, error)

// Call 执行工具。
func (f CallerFunc) Call(ctx context.Context, call Block) (string, error) {
	return f(ctx, call)
}

// Engine 带着一段对话去问模型；模型要用工具时就执行、把结果交回去接着问，直到模型给出最后的回答。
// Model 是这一家供应商里用哪个模型；MaxTok、Temp、Extra 的意思同 Request。
type Engine struct {
	Backend   Backend
	Model     string
	System    string
	Tools     []Tool
	Call      Caller
	MaxTok    int
	Temp      *float64
	Reasoning string
	Extra     map[string]any
	// 回答的过程从这里报出来，不关心的留空。OnText、OnThink 在收回答的那一个协程里按顺序调；
	// OnDone 在执行工具的协程里调，几个工具并着跑时可能同时来
	OnText  func(delta string)
	OnThink func(delta string)
	OnTool  func(call Block)
	OnDone  func(call Block, result string, err error, ms int64)
}

// Run 跑完一轮提问：msgs 是到此刻为止的对话（最后一条是用户刚问的），返回加上模型回答以后的整段对话。
// 出错或者被取消（ctx 结束了）时，已经收到的部分照常在对话里。
func (e *Engine) Run(ctx context.Context, msgs []Msg) ([]Msg, Usage, error) {
	var total Usage
	for turn := 0; turn < MaxTurns; turn++ {
		if err := ctx.Err(); err != nil {
			return msgs, total, err
		}
		out, use, err := e.Backend.Stream(ctx, Request{
			Model: e.Model, System: e.System, Messages: Trim(msgs, MaxChars), Tools: e.Tools,
			MaxTok: e.MaxTok, Temp: e.Temp, Reasoning: e.Reasoning, Extra: e.Extra,
		}, func(kind, delta string) {
			if kind == Reasoning && e.OnThink != nil {
				e.OnThink(delta)
			} else if kind == Text && e.OnText != nil {
				e.OnText(delta)
			}
		})
		total.In, total.Out = total.In+use.In, total.Out+use.Out
		if len(out.Blocks) > 0 {
			msgs = append(msgs, out)
		}
		if err != nil {
			return msgs, total, err
		}
		if !out.HasUse() {
			return msgs, total, nil
		}
		if len(e.Tools) == 0 {
			return msgs, total, errors.New("模型要用工具，可是没有可以用的工具")
		}
		msgs = append(msgs, Msg{Role: RoleUser, Blocks: e.runTools(ctx, out)})
	}
	return msgs, total, errors.New("模型连着用工具的轮数太多了，先停在这里")
}

// runTools 执行模型这一条消息里的全部工具，按模型写的先后给出结果。
func (e *Engine) runTools(ctx context.Context, out Msg) []Block {
	var calls []Block
	for _, b := range out.Blocks {
		if b.Type == ToolUse {
			calls = append(calls, b)
		}
	}
	results := make([]Block, len(calls))
	var wg sync.WaitGroup
	for i, call := range calls {
		wg.Add(1)
		go func(i int, call Block) {
			defer wg.Done()
			// 工具自己崩了只算这一条出错：引擎外面那个 recover 在别的协程里，管不到这里
			defer func() {
				if r := recover(); r != nil {
					results[i] = Block{Type: ToolResult, ID: call.ID, Name: call.Name, Text: "工具执行时崩了：" + oneLine(fmt.Sprint(r), 200), IsError: true}
					if e.OnDone != nil {
						e.OnDone(call, results[i].Text, fmt.Errorf("panic"), 0)
					}
				}
			}()
			if e.OnTool != nil {
				e.OnTool(call)
			}
			begin := time.Now()
			text, err := e.Call.Call(ctx, call)
			ms := time.Since(begin).Milliseconds()
			if err != nil {
				text = "工具执行出错：" + err.Error()
			}
			results[i] = Block{Type: ToolResult, ID: call.ID, Name: call.Name, Text: Clip(text, MaxResultChars), IsError: err != nil}
			if e.OnDone != nil {
				e.OnDone(call, results[i].Text, err, ms)
			}
		}(i, call)
	}
	wg.Wait()
	return results
}

// Trim 把对话裁到预算以内：最旧的先丢。丢完以后第一条不能只剩工具的结果——它跟着的那次工具调用已经丢了，
// 模型看到会对不上。
func Trim(msgs []Msg, maxChars int) []Msg {
	size := 0
	for _, m := range msgs {
		size += len(m.Plain())
		for _, b := range m.Blocks {
			size += len(b.Input)
		}
	}
	start := 0
	for start < len(msgs) && size > maxChars {
		size -= len(msgs[start].Plain())
		for _, b := range msgs[start].Blocks {
			size -= len(b.Input)
		}
		start++
	}
	for start < len(msgs) && msgs[start].Role == RoleUser && msgs[start].Plain() == "" && len(msgs[start].Blocks) > 0 {
		start++
	}
	return msgs[start:]
}

// DefaultBase 是各家接口的默认地址，供应商没填地址时用它。
func DefaultBase(kind string) string {
	switch kind {
	case KindAnthropic:
		return "https://api.anthropic.com"
	case KindGemini:
		return "https://generativelanguage.googleapis.com"
	}
	return "https://api.openai.com/v1"
}

// Expand 把 ${环境变量名} 换成环境变量的值，没设的换成空。只认带花括号的写法：请求头的值里常写着密钥，
// 密钥里出现单独的 $（后面跟着字母）不能被当成变量吃掉。
func Expand(s string) string {
	for {
		i := strings.Index(s, "${")
		if i < 0 {
			return s
		}
		j := strings.Index(s[i:], "}")
		if j < 0 {
			return s
		}
		s = s[:i] + os.Getenv(s[i+2:i+j]) + s[i+j+1:]
	}
}

// Clip 把一段文字截到最多 n 个字节，后面换上省略号和原来的长度；从字符的边上截，不把一个汉字切成两半。
func Clip(s string, n int) string {
	if len(s) <= n {
		return s
	}
	cut := n
	for cut > 0 && !utf8RuneStart(s[cut]) {
		cut--
	}
	return s[:cut] + fmt.Sprintf("…（共 %d 字节，已截断）", len(s))
}

// utf8RuneStart 说 b 是不是一个字符的第一个字节（后续的字节最高两位是 10）。
func utf8RuneStart(b byte) bool {
	return b&0xC0 != 0x80
}

// ShortErr 把错误写成一行短的话。网络错误外面包着一层带整段地址的类型，只留里面的原因。
func ShortErr(err error) string {
	if err == nil {
		return ""
	}
	var ue *url.Error
	if errors.As(err, &ue) && ue.Err != nil {
		return ue.Err.Error()
	}
	return err.Error()
}

// oneLine 把一段可能带换行的文字压成一行并截短，用在把响应体当错误原因的时候。
func oneLine(s string, n int) string {
	s = strings.Join(strings.Fields(s), " ")
	return Clip(s, n)
}

// apiErrText 从接口报错时回的那一小段里挑出原因：error 是一句话、error.message、message。
// 挑不出来（不是 JSON、是别的写法）就把原文压成一行给。
func apiErrText(body []byte) string {
	var m struct {
		Error   json.RawMessage `json:"error"`
		Message string          `json:"message"`
	}
	if json.Unmarshal(body, &m) == nil {
		var said string
		if json.Unmarshal(m.Error, &said) == nil && strings.TrimSpace(said) != "" {
			return oneLine(said, 300)
		}
		var e struct{ Message string }
		if json.Unmarshal(m.Error, &e) == nil && strings.TrimSpace(e.Message) != "" {
			return oneLine(e.Message, 300)
		}
		if strings.TrimSpace(m.Message) != "" {
			return oneLine(m.Message, 300)
		}
	}
	return oneLine(string(body), 300)
}

// postStream 发一个流式的 POST，把响应体交回去读。状态码不是 2xx 时把响应体（多半写着原因）整理成错误。
func postStream(ctx context.Context, client *http.Client, endpoint string, headers []KV, body any) (io.ReadCloser, error) {
	data, err := json.Marshal(body)
	if err != nil {
		return nil, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(data))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "text/event-stream")
	for _, h := range headers {
		if h.Key != "" {
			req.Header.Set(h.Key, Expand(h.Value))
		}
	}
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	if resp.StatusCode < 200 || resp.StatusCode > 299 {
		defer resp.Body.Close()
		msg, _ := io.ReadAll(io.LimitReader(resp.Body, 8192))
		return nil, fmt.Errorf("服务器返回 %d：%s", resp.StatusCode, apiErrText(msg))
	}
	return resp.Body, nil
}

// getJSON 取回一个小 JSON（拉模型的清单）。请求头里的 ${环境变量名} 换掉。
func getJSON(ctx context.Context, client *http.Client, endpoint string, headers []KV, out any) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return err
	}
	for _, h := range headers {
		if h.Key != "" {
			req.Header.Set(h.Key, Expand(h.Value))
		}
	}
	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode > 299 {
		msg, _ := io.ReadAll(io.LimitReader(resp.Body, 8192))
		return fmt.Errorf("服务器返回 %d：%s", resp.StatusCode, apiErrText(msg))
	}
	data, err := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if err != nil {
		return err
	}
	return json.Unmarshal(data, out)
}

// readSSE 读一段服务器推送的流：空行是一条消息的结尾，data: 后面是内容（可以分成几行）。每条消息调一次 fn，
// fn 返回错误就停下来并把它交给调用方。
func readSSE(r io.Reader, fn func(data []byte) error) error {
	br := bufio.NewReaderSize(r, 64<<10)
	var data []byte
	flush := func() error {
		if data == nil {
			return nil
		}
		e := fn(data)
		data = nil
		return e
	}
	for {
		line, err := br.ReadBytes('\n')
		s := strings.TrimRight(string(line), "\r\n")
		switch {
		case s == "":
			if e := flush(); e != nil {
				return e
			}
		case strings.HasPrefix(s, "data:"):
			if data != nil {
				data = append(data, '\n')
			}
			data = append(data, strings.TrimPrefix(s[5:], " ")...)
		}
		if err != nil {
			// 流在最后一条消息后面没有空行就结束了：这一条也要交出去
			if errors.Is(err, io.EOF) {
				return flush()
			}
			return err
		}
	}
}
