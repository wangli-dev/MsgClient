package ai

// Anthropic 的接口（POST /v1/messages，回答是一段 SSE）。带思考块的回答要把思考块原样带回去（上面有签名），
// 所以统一的消息里给每一块留了 Raw。

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
)

// AnthropicBackend 是一家 Anthropic 的接口（官方的，或者照这个协议做的兼容端点）。
type AnthropicBackend struct {
	Client  *http.Client
	BaseURL string // 空是官方的地址
	APIKey  string
	Headers []KV
	// Version 是 anthropic-version 请求头。官方的地址用新的版本号；自己填的兼容端点多半只认得一直有效的老版本号，
	// 所以默认是 2023-06-01，要换在供应商的请求头里写一份同名的盖掉
	Version string
}

// NewAnthropic 建一个 Anthropic 的接口。
func NewAnthropic(client *http.Client, base, key string, headers []KV) *AnthropicBackend {
	return &AnthropicBackend{Client: client, BaseURL: base, APIKey: key, Headers: headers, Version: "2023-06-01"}
}

func (b *AnthropicBackend) headers() []KV {
	hs := []KV{{Key: "anthropic-version", Value: b.Version}}
	if b.APIKey != "" {
		hs = append(hs, KV{Key: "x-api-key", Value: b.APIKey})
	}
	return append(hs, b.Headers...)
}

// anMsg 是接口里的一条消息：一段一段的内容块。
type anMsg struct {
	Role    string            `json:"role"`
	Content []json.RawMessage `json:"content"`
}

type anTool struct {
	Name        string `json:"name"`
	Description string `json:"description"`
	InputSchema any    `json:"input_schema"`
}

type anThinking struct {
	Type         string `json:"type"`
	BudgetTokens int    `json:"budget_tokens"`
}

type anReq struct {
	Model     string      `json:"model"`
	MaxTokens int         `json:"max_tokens"`
	System    string      `json:"system,omitempty"`
	Messages  []anMsg     `json:"messages"`
	Tools     []anTool    `json:"tools,omitempty"`
	Thinking  *anThinking `json:"thinking,omitempty"`
	Stream    bool        `json:"stream"`
}

// anBudget 把思考水平换成 Anthropic 的思考预算。none、default 或认不出来的不开思考。
func anBudget(effort string) int {
	switch effort {
	case "minimal":
		return 1024
	case "low":
		return 2048
	case "medium":
		return 4096
	case "high":
		return 8192
	case "xhigh":
		return 16384
	case "max":
		return 32768
	}
	return 0
}

// mustJSON 把一个值变成 JSON，变不出来时给 null（只会发生在参数本来就写错了的时候）。
func mustJSON(v any) json.RawMessage {
	data, err := json.Marshal(v)
	if err != nil {
		return json.RawMessage("null")
	}
	return data
}

// objOr 给出参数的 JSON：不是一段合法的 JSON 就给空对象。
func objOr(raw json.RawMessage) json.RawMessage {
	if len(raw) == 0 || !json.Valid(raw) {
		return json.RawMessage("{}")
	}
	return raw
}

// anMessages 把统一的对话换成接口的格式：相邻的两条同一个角色并成一条；每一条至少有一块内容；
// 第一条必须是用户的。思考块只带最近这一轮的（更早的接口不收）。
func anMessages(msgs []Msg) []anMsg {
	var out []anMsg
	push := func(role string, block json.RawMessage) {
		if n := len(out); n > 0 && out[n-1].Role == role {
			out[n-1].Content = append(out[n-1].Content, block)
			return
		}
		out = append(out, anMsg{Role: role, Content: []json.RawMessage{block}})
	}
	recent := recentFrom(msgs)
	for i, m := range msgs {
		role := "user"
		if m.Role == RoleAssistant {
			role = "assistant"
		}
		n := 0
		for _, b := range m.Blocks {
			var raw json.RawMessage
			switch b.Type {
			case Text:
				raw = mustJSON(map[string]any{"type": "text", "text": b.Text})
			case File:
				raw = mustJSON(map[string]any{"type": "text", "text": AttachFileText(b.Name, b.Text)})
			case Image:
				if b.Data != "" {
					raw = mustJSON(map[string]any{"type": "image", "source": map[string]any{"type": "base64", "media_type": b.Mime, "data": b.Data}})
				}
			case ToolUse:
				raw = mustJSON(map[string]any{"type": "tool_use", "id": b.ID, "name": b.Name, "input": objOr(b.Input)})
			case ToolResult:
				raw = mustJSON(map[string]any{"type": "tool_result", "tool_use_id": b.ID, "content": b.Text, "is_error": b.IsError})
			case Reasoning:
				if i >= recent && len(b.Raw) > 0 {
					raw = b.Raw
				}
			}
			if len(raw) > 0 {
				push(role, raw)
				n++
			}
		}
		if n == 0 {
			push(role, mustJSON(map[string]any{"type": "text", "text": "（空）"}))
		}
	}
	if len(out) > 0 && out[0].Role != "user" {
		blank := anMsg{Role: "user", Content: []json.RawMessage{mustJSON(map[string]any{"type": "text", "text": "（接着刚才的说）"})}}
		out = append([]anMsg{blank}, out...)
	}
	return out
}

// anEvent 是流里的一个事件。
type anEvent struct {
	Type         string          `json:"type"`
	Index        *int            `json:"index"`
	ContentBlock json.RawMessage `json:"content_block"`
	Delta        struct {
		Type      string `json:"type"`
		Text      string `json:"text"`
		Thinking  string `json:"thinking"`
		PartialJS string `json:"partial_json"`
		Signature string `json:"signature"`
		StopReas  string `json:"stop_reason"`
	} `json:"delta"`
	Message struct {
		Usage struct {
			Input int64 `json:"input_tokens"`
		} `json:"usage"`
	} `json:"message"`
	Usage struct {
		Input  int64 `json:"input_tokens"`
		Output int64 `json:"output_tokens"`
	} `json:"usage"`
	Error *struct {
		Type    string `json:"type"`
		Message string `json:"message"`
	} `json:"error"`
}

// anBlock 是收着的一块内容。
type anBlock struct {
	kind, id, name  string
	text, args, sig string
	raw             json.RawMessage
}

// Stream 见 Backend。事件按内容块的编号来：开始、几段增量、结束；用量和停止原因在消息一级的事件里。
func (b *AnthropicBackend) Stream(ctx context.Context, req Request, emit Emit) (Msg, Usage, error) {
	maxTok := req.MaxTok
	if maxTok <= 0 {
		maxTok = 8192
	}
	body := anReq{Model: req.Model, MaxTokens: maxTok, System: req.System, Messages: anMessages(req.Messages), Stream: true}
	for _, t := range req.Tools {
		body.Tools = append(body.Tools, anTool{Name: t.Name, Description: t.Description, InputSchema: schemaOf(t.InputSchema)})
	}
	// 思考水平换成 thinking 的预算：没设 max_tokens 时给回答留出同样的余量；设了就不超过它；开了思考就不发温度
	if budget := anBudget(req.Reasoning); budget > 0 {
		if req.MaxTok <= 0 {
			body.MaxTokens = budget + 8192
		} else if budget >= body.MaxTokens {
			budget = body.MaxTokens - 1
		}
		if budget >= 1024 {
			body.Thinking = &anThinking{Type: "enabled", BudgetTokens: budget}
		}
	}
	// 采样的参数和别的字段都放在最外面一层
	extra := map[string]any{}
	for k, v := range req.Extra {
		extra[k] = v
	}
	if req.Temp != nil && body.Thinking == nil {
		extra["temperature"] = *req.Temp
	}
	rc, err := postStream(ctx, b.Client, strings.TrimRight(b.BaseURL, "/")+"/v1/messages", b.headers(), merged(body, extra))
	if err != nil {
		return Msg{}, Usage{}, err
	}
	defer rc.Close()

	var (
		blocks []*anBlock
		out    Msg
		use    Usage
		stop   string
	)
	out.Role = RoleAssistant
	at := func(i int) *anBlock {
		for len(blocks) <= i {
			blocks = append(blocks, &anBlock{})
		}
		return blocks[i]
	}
	err = readSSE(rc, func(data []byte) error {
		var ev anEvent
		if json.Unmarshal(data, &ev) != nil {
			return nil
		}
		if ev.Error != nil && ev.Error.Message != "" {
			return errors.New(ev.Error.Message)
		}
		i := 0
		if ev.Index != nil {
			i = *ev.Index
		}
		switch ev.Type {
		case "message_start":
			use.In = ev.Message.Usage.Input
		case "content_block_start":
			bl := at(i)
			var head struct {
				Type string `json:"type"`
				ID   string `json:"id"`
				Name string `json:"name"`
			}
			_ = json.Unmarshal(ev.ContentBlock, &head)
			bl.kind, bl.id, bl.name = head.Type, head.ID, head.Name
			if head.Type == "redacted_thinking" {
				bl.raw = ev.ContentBlock
			}
		case "content_block_delta":
			bl := at(i)
			switch ev.Delta.Type {
			case "text_delta":
				bl.text += ev.Delta.Text
				emit(Text, ev.Delta.Text)
			case "thinking_delta":
				bl.text += ev.Delta.Thinking
				emit(Reasoning, ev.Delta.Thinking)
			case "input_json_delta":
				bl.args += ev.Delta.PartialJS
			case "signature_delta":
				bl.sig += ev.Delta.Signature
			}
		case "message_delta":
			use.Out = ev.Usage.Output
			stop = ev.Delta.StopReas
		}
		return nil
	})
	for _, bl := range blocks {
		switch bl.kind {
		case "text":
			out.Blocks = append(out.Blocks, Block{Type: Text, Text: bl.text})
		case "thinking":
			out.Blocks = append(out.Blocks, Block{Type: Reasoning, Text: bl.text,
				Raw: mustJSON(map[string]any{"type": "thinking", "thinking": bl.text, "signature": bl.sig})})
		case "redacted_thinking":
			out.Blocks = append(out.Blocks, Block{Type: Reasoning, Text: "（这一段思考被加密了，看不到）", Raw: bl.raw})
		case "tool_use":
			out.Blocks = append(out.Blocks, Block{Type: ToolUse, ID: bl.id, Name: bl.name, Input: objOr(json.RawMessage(bl.args))})
		}
	}
	switch stop {
	case "max_tokens":
		out.Stop = "length"
	case "refusal", "pause_turn":
		out.Stop = "refusal"
	default:
		out.Stop = "end"
	}
	if err == nil && len(out.Blocks) == 0 {
		err = errors.New("没有收到回答：服务器返回了空的流")
	}
	return out, use, err
}

// merged 把请求体和另外的字段并成一份 JSON：body 先变成一个对象，再把 extra 的每一项盖上去。
func merged(body any, extra map[string]any) json.RawMessage {
	raw := mustJSON(body)
	if len(extra) == 0 {
		return raw
	}
	m := map[string]json.RawMessage{}
	if json.Unmarshal(raw, &m) != nil {
		return raw
	}
	for k, v := range extra {
		m[k] = mustJSON(v)
	}
	return mustJSON(m)
}

// AnthropicModels 拉 Anthropic 接口的模型清单（GET /v1/models），顺带带回显示名。
func AnthropicModels(ctx context.Context, client *http.Client, base, key string, headers []KV) ([]string, map[string]ModelMeta, error) {
	var out struct {
		Data []struct {
			ID          string `json:"id"`
			DisplayName string `json:"display_name"`
		} `json:"data"`
	}
	hs := []KV{{Key: "anthropic-version", Value: "2023-06-01"}}
	if key != "" {
		hs = append(hs, KV{Key: "x-api-key", Value: key})
	}
	if err := getJSON(ctx, client, strings.TrimRight(base, "/")+"/v1/models?limit=1000", append(hs, headers...), &out); err != nil {
		return nil, nil, err
	}
	ids := make([]string, 0, len(out.Data))
	meta := make(map[string]ModelMeta)
	for _, m := range out.Data {
		if m.ID == "" {
			continue
		}
		ids = append(ids, m.ID)
		if m.DisplayName != "" && m.DisplayName != m.ID {
			meta[m.ID] = ModelMeta{Name: m.DisplayName}
		}
	}
	if len(meta) == 0 {
		meta = nil
	}
	return ids, meta, nil
}
