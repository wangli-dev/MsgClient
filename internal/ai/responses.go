package ai

// OpenAI Responses 接口（POST /responses，回答是一段 SSE）。有些中转站和 Codex 系模型在
// Responses 上缓存命中更高；请求格式和 Chat Completions 不同（工具、工具结果、文字段落都是扁平的 item），
// 所以在供应商里单独做成一种接口，由设置里的“接口格式”选择。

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

// OpenAIResponses 是一个按 OpenAI Responses 格式说话的接口。
type OpenAIResponses struct {
	Client  *http.Client
	BaseURL string
	APIKey  string
	Headers []KV
}

// NewOpenAIResponses 建一个 Responses 接口。base 空时用 OpenAI 官方地址。
func NewOpenAIResponses(client *http.Client, base, key string, headers []KV) *OpenAIResponses {
	return &OpenAIResponses{Client: client, BaseURL: base, APIKey: key, Headers: headers}
}

func (b *OpenAIResponses) endpoint(path string) string {
	return strings.TrimRight(b.BaseURL, "/") + path
}

func (b *OpenAIResponses) headers() []KV {
	var hs []KV
	if b.APIKey != "" {
		hs = append(hs, KV{Key: "Authorization", Value: "Bearer " + b.APIKey})
	}
	return append(hs, b.Headers...)
}

// respInput 把统一的对话换成 Responses 的 input 数组。
// 一条回答里的文字、工具调用各是一个 item；用户这边的工具结果是 function_call_output，文字和图片是一条 user 消息。
func respInput(msgs []Msg) []any {
	out := make([]any, 0, len(msgs)+4)
	callSeq := 0
	for _, m := range msgs {
		if m.Role == RoleAssistant {
			for _, b := range m.Blocks {
				switch b.Type {
				case Text:
					if b.Text != "" {
						out = append(out, map[string]any{
							"type": "message", "role": "assistant",
							"content": []any{map[string]any{"type": "output_text", "text": b.Text}},
						})
					}
				case ToolUse:
					id := b.ID
					if id == "" {
						callSeq++
						id = fmt.Sprintf("call_%d", callSeq)
					}
					args := string(b.Input)
					if !json.Valid(b.Input) {
						args = "{}"
					}
					out = append(out, map[string]any{
						"type": "function_call", "call_id": id, "name": b.Name, "arguments": args,
					})
				}
			}
			continue
		}
		// 用户这边：工具结果各是一条 function_call_output，文字和图片合成一条 user 消息
		var parts []any
		for _, b := range m.Blocks {
			switch b.Type {
			case ToolResult:
				out = append(out, map[string]any{
					"type": "function_call_output", "call_id": b.ID, "output": b.Text,
				})
			case Text:
				if b.Text != "" {
					parts = append(parts, map[string]any{"type": "input_text", "text": b.Text})
				}
			case File:
				parts = append(parts, map[string]any{"type": "input_text", "text": AttachFileText(b.Name, b.Text)})
			case Image:
				if b.Data != "" {
					parts = append(parts, map[string]any{
						"type": "input_image", "image_url": "data:" + b.Mime + ";base64," + b.Data,
					})
				}
			}
		}
		if len(parts) > 0 {
			out = append(out, map[string]any{"role": "user", "content": parts})
		}
	}
	return out
}

// respItem 是 Responses 返回的 output 里的一项。
type respItem struct {
	Type      string          `json:"type"`
	ID        string          `json:"id"`
	CallID    string          `json:"call_id"`
	Name      string          `json:"name"`
	Arguments string          `json:"arguments"`
	Content   json.RawMessage `json:"content"`
}

// respEvent 是流里的一个事件。
type respEvent struct {
	Type        string          `json:"type"`
	Delta       string          `json:"delta"`
	ItemID      string          `json:"item_id"`
	OutputIndex *int            `json:"output_index"`
	Item        json.RawMessage `json:"item"`
	Response    *struct {
		Status string     `json:"status"`
		Output []respItem `json:"output"`
		Usage  *struct {
			Input  int64 `json:"input_tokens"`
			Output int64 `json:"output_tokens"`
		} `json:"usage"`
		IncompleteDetails *struct {
			Reason string `json:"reason"`
		} `json:"incomplete_details"`
		Error *struct {
			Message string `json:"message"`
		} `json:"error"`
	} `json:"response"`
	Error *struct {
		Message string `json:"message"`
	} `json:"error"`
	Message string `json:"message"`
}

// respCall 是流里正在拼的一个工具调用。
type respCall struct {
	index  int
	itemID string
	id     string
	name   string
	args   string
}

// respTextFromContent 从消息项的 content 里取出文字和拒答文字。
func respTextFromContent(raw json.RawMessage) (text, refusal string) {
	var parts []struct {
		Type    string `json:"type"`
		Text    string `json:"text"`
		Refusal string `json:"refusal"`
	}
	if len(raw) == 0 || json.Unmarshal(raw, &parts) != nil {
		return "", ""
	}
	var tb, rb strings.Builder
	for _, p := range parts {
		switch p.Type {
		case "output_text", "text":
			tb.WriteString(p.Text)
		case "refusal":
			rb.WriteString(p.Refusal)
		}
	}
	return tb.String(), rb.String()
}

// Stream 见 Backend。
func (b *OpenAIResponses) Stream(ctx context.Context, req Request, emit Emit) (Msg, Usage, error) {
	body := map[string]any{
		"model":  req.Model,
		"input":  respInput(req.Messages),
		"stream": true,
		"store":  false,
	}
	if req.System != "" {
		body["instructions"] = req.System
	}
	if len(req.Tools) > 0 {
		tools := make([]map[string]any, 0, len(req.Tools))
		for _, t := range req.Tools {
			tools = append(tools, map[string]any{
				"type": "function", "name": t.Name, "description": t.Description, "parameters": schemaOf(t.InputSchema),
			})
		}
		body["tools"] = tools
	}
	if req.MaxTok > 0 {
		body["max_output_tokens"] = req.MaxTok
	}
	if req.Temp != nil {
		body["temperature"] = *req.Temp
	}
	if r := strings.TrimSpace(req.Reasoning); r != "" && r != "default" {
		body["reasoning"] = map[string]any{"effort": r}
	}
	for k, v := range req.Extra {
		body[k] = v
	}
	rc, err := postStream(ctx, b.Client, b.endpoint("/responses"), b.headers(), body)
	if err != nil {
		return Msg{}, Usage{}, err
	}
	defer rc.Close()

	var (
		out     Msg
		use     Usage
		text    string
		think   string
		refused bool
		stop    string
		calls   = map[int]*respCall{}
		byItem  = map[string]int{}
	)
	out.Role = RoleAssistant
	sawDone := false
	// 事件里的 output_index 找不到时，按 item_id 找一个工具调用；新来的就占下一个序号
	ensureCall := func(ev respEvent) *respCall {
		if ev.OutputIndex != nil {
			if c := calls[*ev.OutputIndex]; c != nil {
				return c
			}
		}
		if ev.ItemID != "" {
			if idx, ok := byItem[ev.ItemID]; ok {
				return calls[idx]
			}
		}
		return nil
	}
	err = readSSE(rc, func(data []byte) error {
		if bytes.Equal(bytes.TrimSpace(data), []byte("[DONE]")) {
			return errDone
		}
		var ev respEvent
		if json.Unmarshal(data, &ev) != nil {
			return nil
		}
		switch ev.Type {
		case "response.output_text.delta":
			if ev.Delta != "" {
				text += ev.Delta
				emit(Text, ev.Delta)
			}
		case "response.refusal.delta":
			if ev.Delta != "" {
				refused = true
			}
		case "response.reasoning_summary_text.delta", "response.reasoning_text.delta", "response.reasoning.delta":
			if ev.Delta != "" {
				think += ev.Delta
				emit(Reasoning, ev.Delta)
			}
		case "response.output_item.added":
			var it respItem
			if json.Unmarshal(ev.Item, &it) == nil && it.Type == "function_call" {
				idx := len(calls)
				if ev.OutputIndex != nil {
					idx = *ev.OutputIndex
				}
				c := &respCall{index: idx, itemID: it.ID, id: it.CallID, name: it.Name, args: it.Arguments}
				calls[idx] = c
				if it.ID != "" {
					byItem[it.ID] = idx
				}
			}
		case "response.function_call_arguments.delta":
			if c := ensureCall(ev); c != nil {
				c.args += ev.Delta
			}
		case "response.function_call_arguments.done":
			if c := ensureCall(ev); c != nil && ev.Delta != "" {
				c.args = ev.Delta
			}
		case "response.output_item.done":
			var it respItem
			if json.Unmarshal(ev.Item, &it) == nil {
				if it.Type == "function_call" {
					c := ensureCall(ev)
					if c == nil {
						idx := len(calls)
						if ev.OutputIndex != nil {
							idx = *ev.OutputIndex
						}
						c = &respCall{index: idx}
						calls[idx] = c
					}
					if it.ID != "" {
						c.itemID = it.ID
						byItem[it.ID] = c.index
					}
					if it.CallID != "" {
						c.id = it.CallID
					}
					if it.Name != "" {
						c.name = it.Name
					}
					if it.Arguments != "" {
						c.args = it.Arguments
					}
				} else if it.Type == "message" && text == "" {
					if t, _ := respTextFromContent(it.Content); t != "" {
						text = t
					}
				}
			}
		case "response.completed", "response.done":
			sawDone = true
			if ev.Response != nil {
				if ev.Response.Usage != nil {
					use.In, use.Out = ev.Response.Usage.Input, ev.Response.Usage.Output
				}
				if ev.Response.IncompleteDetails != nil {
					stop = ev.Response.IncompleteDetails.Reason
				}
				// 以完结时的 output 为准补齐工具调用（万一前面的增量少了）
				for i, it := range ev.Response.Output {
					switch it.Type {
					case "function_call":
						c := calls[i]
						if c == nil {
							c = &respCall{index: i}
							calls[i] = c
						}
						if it.ID != "" {
							c.itemID = it.ID
						}
						if it.CallID != "" {
							c.id = it.CallID
						}
						if it.Name != "" {
							c.name = it.Name
						}
						if it.Arguments != "" {
							c.args = it.Arguments
						}
					case "message":
						if text == "" {
							if t, _ := respTextFromContent(it.Content); t != "" {
								text = t
							}
						}
					}
				}
				if ev.Response.Error != nil && ev.Response.Error.Message != "" {
					return errors.New(ev.Response.Error.Message)
				}
			}
		case "response.failed":
			if ev.Response != nil && ev.Response.Error != nil && ev.Response.Error.Message != "" {
				return errors.New(ev.Response.Error.Message)
			}
			if ev.Error != nil && ev.Error.Message != "" {
				return errors.New(ev.Error.Message)
			}
			return errors.New("Responses 接口返回失败")
		case "error":
			msg := ev.Message
			if ev.Error != nil && ev.Error.Message != "" {
				msg = ev.Error.Message
			}
			if msg == "" {
				msg = "Responses 接口报错"
			}
			return errors.New(msg)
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
	n := 0
	for _, i := range order {
		c := calls[i]
		if c.name == "" {
			continue
		}
		id := c.id
		if id == "" {
			id = fmt.Sprintf("call_%d", n)
		}
		args := c.args
		if args == "" {
			args = "{}"
		}
		out.Blocks = append(out.Blocks, Block{Type: ToolUse, ID: id, Name: c.name, Input: json.RawMessage(args)})
		n++
	}
	switch {
	case refused:
		out.Stop = "refusal"
	case strings.Contains(stop, "max_output_tokens"), stop == "length":
		out.Stop = "length"
	default:
		out.Stop = "end"
	}
	if err == nil && !sawDone && len(out.Blocks) == 0 {
		err = errors.New("没有收到回答：服务器返回了空的流")
	}
	if err == nil && len(out.Blocks) == 0 {
		err = errors.New("没有收到回答：服务器返回了空的流")
	}
	return out, use, err
}
