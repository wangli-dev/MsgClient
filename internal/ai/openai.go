package ai

// OpenAI 兼容的接口（POST /chat/completions，回答是一段 SSE）。OpenAI、DeepSeek、通义千问、智谱 GLM、Kimi、Ollama、
// LM Studio 用的都是这一套。各家有小差别的地方这里都认：思考内容有的叫 reasoning_content、有的叫 reasoning，
// 文字有的给一个字串、有的给几段。

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"sort"
	"strings"
)

// OpenAIBackend 是一家 OpenAI 兼容的接口。
type OpenAIBackend struct {
	Client  *http.Client
	BaseURL string // 写到 /v1 为止，空是 OpenAI 官方的地址
	APIKey  string
	Headers []KV // 另外要带的请求头，排在默认的后面（同名时盖掉默认的）
}

// NewOpenAI 建一个 OpenAI 兼容的接口。base 空时用官方地址。
func NewOpenAI(client *http.Client, base, key string, headers []KV) *OpenAIBackend {
	return &OpenAIBackend{Client: client, BaseURL: base, APIKey: key, Headers: headers}
}

// endpoint 拼出接口的地址。
func (b *OpenAIBackend) endpoint(path string) string {
	return strings.TrimRight(b.BaseURL, "/") + path
}

// headers 是默认的请求头（密钥）加上用户另外写的。
func (b *OpenAIBackend) headers() []KV {
	var hs []KV
	if b.APIKey != "" {
		hs = append(hs, KV{Key: "Authorization", Value: "Bearer " + b.APIKey})
	}
	return append(hs, b.Headers...)
}

// oaMsg 是接口里的一条消息：system、user、assistant，或者装着一条工具结果的 tool。
type oaMsg struct {
	Role       string   `json:"role"`
	Content    any      `json:"content"`
	ToolCalls  []oaCall `json:"tool_calls,omitempty"`
	ToolCallID string   `json:"tool_call_id,omitempty"`
	// 推理模型带的思考内容：这一轮里带工具调用的那几条要原样带回去（DeepSeek 的要求），更早的不带
	Reasoning string `json:"reasoning_content,omitempty"`
}

type oaCall struct {
	ID       string `json:"id"`
	Type     string `json:"type"`
	Function oaFn   `json:"function"`
}

type oaFn struct {
	Name      string `json:"name"`
	Arguments string `json:"arguments"`
}

// oaMessages 把统一的对话换成接口的格式。system 是系统提示。
func oaMessages(msgs []Msg, system string) []oaMsg {
	out := make([]oaMsg, 0, len(msgs)+1)
	if system != "" {
		out = append(out, oaMsg{Role: "system", Content: system})
	}
	recent := recentFrom(msgs)
	for i, m := range msgs {
		if m.Role == RoleAssistant {
			var om oaMsg
			om.Role = "assistant"
			text, think := "", ""
			for _, b := range m.Blocks {
				switch b.Type {
				case Text:
					text += b.Text
				case Reasoning:
					think += b.Text
				case ToolUse:
					args := string(b.Input)
					if !json.Valid(b.Input) {
						args = "{}"
					}
					om.ToolCalls = append(om.ToolCalls, oaCall{ID: b.ID, Type: "function", Function: oaFn{Name: b.Name, Arguments: args}})
				}
			}
			if text != "" {
				om.Content = text
			} else if len(om.ToolCalls) == 0 {
				// 没有文字也没有工具调用（例如只有一段思考）：接口不收空的消息
				continue
			}
			if i >= recent {
				om.Reasoning = think
			}
			out = append(out, om)
			continue
		}
		// 用户这边：每个工具结果是一条 tool 消息；文字合成一条 user 消息跟在后面（一条都没有时也要给一条，不能是空的）
		for _, b := range m.Blocks {
			if b.Type == ToolResult {
				out = append(out, oaMsg{Role: "tool", Content: b.Text, ToolCallID: b.ID})
			}
		}
		// 带图片时用分段内容（文字 + image_url），没有图片时仍发一个字符串，兼容只认字符串的接口
		text, results, images := textOf(m), hasResult(m), imageParts(m)
		if text != "" || len(images) > 0 || !results {
			if len(images) == 0 {
				out = append(out, oaMsg{Role: "user", Content: text})
			} else {
				parts := make([]map[string]any, 0, len(images)+1)
				if text != "" {
					parts = append(parts, map[string]any{"type": "text", "text": text})
				}
				parts = append(parts, images...)
				out = append(out, oaMsg{Role: "user", Content: parts})
			}
		}
	}
	return out
}

// recentFrom 给出“最近这一轮”从哪一条开始：最后一个只带了文字的用户消息的下一条。只有这一轮里的思考内容才带回去。
func recentFrom(msgs []Msg) int {
	at := 0
	for i, m := range msgs {
		if m.Role == RoleUser && textOf(m) != "" {
			at = i + 1
		}
	}
	return at
}

// textOf 拼出一条消息里的文字块和文本附件（工具的结果不算）。
func textOf(m Msg) string {
	var sb strings.Builder
	for _, b := range m.Blocks {
		switch b.Type {
		case Text:
			sb.WriteString(b.Text)
		case File:
			sb.WriteString(AttachFileText(b.Name, b.Text))
		}
	}
	return sb.String()
}

// imageParts 把一条消息里的图片附件换成 OpenAI 的 image_url 分段。
func imageParts(m Msg) []map[string]any {
	var parts []map[string]any
	for _, b := range m.Blocks {
		if b.Type == Image && b.Data != "" {
			parts = append(parts, map[string]any{
				"type":      "image_url",
				"image_url": map[string]any{"url": "data:" + b.Mime + ";base64," + b.Data},
			})
		}
	}
	return parts
}

// hasResult 说一条消息里有没有工具的结果。
func hasResult(m Msg) bool {
	for _, b := range m.Blocks {
		if b.Type == ToolResult {
			return true
		}
	}
	return false
}

// schemaOf 把工具参数的 Schema 整理成最外面是 object 的样子；没有或者认不出来时给一个空对象。
func schemaOf(raw json.RawMessage) any {
	m := map[string]any{}
	if len(raw) > 0 {
		_ = json.Unmarshal(raw, &m)
	}
	if _, ok := m["type"]; !ok {
		m["type"] = "object"
	}
	return m
}

// oaChunk 是流里的一个数据块。
type oaChunk struct {
	Choices []struct {
		Delta struct {
			Content    json.RawMessage `json:"content"`
			Reasoning  string          `json:"reasoning_content"`
			Reasoning2 string          `json:"reasoning"`
			ToolCalls  []struct {
				Index    *int   `json:"index"`
				ID       string `json:"id"`
				Function struct {
					Name      string `json:"name"`
					Arguments string `json:"arguments"`
				} `json:"function"`
			} `json:"tool_calls"`
		} `json:"delta"`
		FinishReason string `json:"finish_reason"`
	} `json:"choices"`
	Usage *struct {
		Prompt     int64 `json:"prompt_tokens"`
		Completion int64 `json:"completion_tokens"`
	} `json:"usage"`
	Error *struct {
		Message string `json:"message"`
	} `json:"error"`
}

// contentText 取出 content 字段的文字：是一个字串就用它，是几段就把文字接起来。
func contentText(raw json.RawMessage) string {
	if len(raw) == 0 || bytes.Equal(raw, []byte("null")) {
		return ""
	}
	var s string
	if json.Unmarshal(raw, &s) == nil {
		return s
	}
	var parts []struct {
		Text string `json:"text"`
	}
	if json.Unmarshal(raw, &parts) == nil {
		var sb strings.Builder
		for _, p := range parts {
			sb.WriteString(p.Text)
		}
		return sb.String()
	}
	return ""
}

// errDone 说流读到了结尾的记号。
var errDone = errors.New("流结束了")

// Stream 见 Backend。接口把工具调用拆成几段发过来（按 index 归拢），名字和参数都可能是拆开的。
func (b *OpenAIBackend) Stream(ctx context.Context, req Request, emit Emit) (Msg, Usage, error) {
	body := map[string]any{
		"model":          req.Model,
		"messages":       oaMessages(req.Messages, req.System),
		"stream":         true,
		"stream_options": map[string]bool{"include_usage": true},
	}
	if len(req.Tools) > 0 {
		tools := make([]map[string]any, 0, len(req.Tools))
		for _, t := range req.Tools {
			tools = append(tools, map[string]any{
				"type":     "function",
				"function": map[string]any{"name": t.Name, "description": t.Description, "parameters": schemaOf(t.InputSchema)},
			})
		}
		body["tools"] = tools
	}
	if req.MaxTok > 0 {
		body["max_tokens"] = req.MaxTok
	}
	if req.Temp != nil {
		body["temperature"] = *req.Temp
	}
	if r := strings.TrimSpace(req.Reasoning); r != "" && r != "default" {
		body["reasoning_effort"] = r
	}
	for k, v := range req.Extra {
		body[k] = v
	}
	rc, err := postStream(ctx, b.Client, b.endpoint("/chat/completions"), b.headers(), body)
	if err != nil {
		return Msg{}, Usage{}, err
	}
	defer rc.Close()

	var (
		out    Msg
		use    Usage
		calls  = map[int]*oaCall{}
		text   string
		think  string
		finish string
	)
	out.Role = RoleAssistant
	err = readSSE(rc, func(data []byte) error {
		if bytes.Equal(bytes.TrimSpace(data), []byte("[DONE]")) {
			return errDone
		}
		var ch oaChunk
		if json.Unmarshal(data, &ch) != nil {
			return nil // 看不懂的一行跳过
		}
		if ch.Error != nil && ch.Error.Message != "" {
			return errors.New(ch.Error.Message)
		}
		if ch.Usage != nil {
			use.In, use.Out = ch.Usage.Prompt, ch.Usage.Completion
		}
		for _, c := range ch.Choices {
			if r := c.Delta.Reasoning + c.Delta.Reasoning2; r != "" {
				think += r
				emit(Reasoning, r)
			}
			if t := contentText(c.Delta.Content); t != "" {
				text += t
				emit(Text, t)
			}
			for _, tc := range c.Delta.ToolCalls {
				i := 0
				if tc.Index != nil {
					i = *tc.Index
				}
				c := calls[i]
				if c == nil {
					c = &oaCall{Type: "function"}
					calls[i] = c
				}
				if tc.ID != "" {
					c.ID = tc.ID
				}
				c.Function.Name += tc.Function.Name
				c.Function.Arguments += tc.Function.Arguments
			}
			if c.FinishReason != "" {
				finish = c.FinishReason
			}
		}
		return nil
	})
	if errors.Is(err, errDone) {
		err = nil
	}
	if think != "" {
		out.Blocks = append(out.Blocks, Block{Type: Reasoning, Text: think})
	}
	if text != "" {
		out.Blocks = append(out.Blocks, Block{Type: Text, Text: text})
	}
	order := make([]int, 0, len(calls))
	for i := range calls {
		order = append(order, i)
	}
	sort.Ints(order)
	for n, i := range order {
		c := calls[i]
		id := c.ID
		if id == "" {
			id = fmt.Sprintf("call_%d", n)
		}
		out.Blocks = append(out.Blocks, Block{Type: ToolUse, ID: id, Name: c.Function.Name, Input: json.RawMessage(c.Function.Arguments)})
	}
	switch finish {
	case "length":
		out.Stop = "length"
	case "content_filter":
		out.Stop = "refusal"
	default:
		out.Stop = "end"
	}
	if err == nil && len(out.Blocks) == 0 {
		err = errors.New("没有收到回答：服务器返回了空的流")
	}
	return out, use, err
}

// OpenAIModels 拉 OpenAI 兼容接口的模型清单（GET /models）。
// OpenAIModels 拉 OpenAI 兼容接口的模型清单（GET /models），顺带认一下各家返回里的上下文窗口、显示名和图片支持。
func OpenAIModels(ctx context.Context, client *http.Client, base, key string, headers []KV) ([]string, map[string]ModelMeta, error) {
	var out struct {
		Data []struct {
			ID               string `json:"id"`
			Name             string `json:"name"`
			ContextLength    int    `json:"context_length"`
			ContextWindow    int    `json:"context_window"`
			MaxContextLength int    `json:"max_context_length"`
			TopProvider      struct {
				ContextLength int `json:"context_length"`
			} `json:"top_provider"`
			Architecture struct {
				InputModalities []string `json:"input_modalities"`
			} `json:"architecture"`
			Modality string `json:"modality"`
		} `json:"data"`
	}
	hs := headers
	if key != "" {
		hs = append([]KV{{Key: "Authorization", Value: "Bearer " + key}}, hs...)
	}
	if err := getJSON(ctx, client, strings.TrimRight(base, "/")+"/models", hs, &out); err != nil {
		return nil, nil, err
	}
	ids := make([]string, 0, len(out.Data))
	meta := make(map[string]ModelMeta)
	for _, m := range out.Data {
		if m.ID == "" {
			continue
		}
		ids = append(ids, m.ID)
		var mm ModelMeta
		for _, n := range []int{m.ContextLength, m.ContextWindow, m.MaxContextLength, m.TopProvider.ContextLength} {
			if n > mm.ContextWindow {
				mm.ContextWindow = n
			}
		}
		if m.Name != "" && m.Name != m.ID {
			mm.Name = m.Name
		}
		for _, s := range m.Architecture.InputModalities {
			if strings.EqualFold(strings.TrimSpace(s), "image") {
				mm.Vision = true
			}
		}
		if strings.Contains(strings.ToLower(m.Modality), "image") {
			mm.Vision = true
		}
		if mm != (ModelMeta{}) {
			meta[m.ID] = mm
		}
	}
	if len(meta) == 0 {
		meta = nil
	}
	return ids, meta, nil
}
