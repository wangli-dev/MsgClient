package ai

// Gemini 的接口（POST /v1beta/models/<模型>:streamGenerateContent?alt=sse，回答是一段 SSE）。
// 模型给出的函数调用（以及文字）上可能带着 thoughtSignature，下一轮要原样带回去，所以这两块留着 Raw。

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strings"
)

// GeminiBackend 是一家 Gemini 的接口（官方的，或者照这个协议做的兼容端点）。
type GeminiBackend struct {
	Client  *http.Client
	BaseURL string // 空是官方的地址
	APIKey  string
	Headers []KV
}

// NewGemini 建一个 Gemini 的接口。
func NewGemini(client *http.Client, base, key string, headers []KV) *GeminiBackend {
	return &GeminiBackend{Client: client, BaseURL: base, APIKey: key, Headers: headers}
}

func (b *GeminiBackend) headers() []KV {
	hs := []KV{}
	if b.APIKey != "" {
		hs = append(hs, KV{Key: "x-goog-api-key", Value: b.APIKey})
	}
	return append(hs, b.Headers...)
}

// gmContent 是接口里的一条消息：一段一段的 part。
type gmContent struct {
	Role  string            `json:"role,omitempty"`
	Parts []json.RawMessage `json:"parts"`
}

type gmReq struct {
	SystemInstruction *gmContent       `json:"systemInstruction,omitempty"`
	Contents          []gmContent      `json:"contents"`
	Tools             []map[string]any `json:"tools,omitempty"`
	GenerationConfig  map[string]any   `json:"generationConfig,omitempty"`
}

// hasSig 报告一段 part 里有没有思考签名。
func hasSig(part json.RawMessage) bool {
	var p struct {
		Sig string `json:"thoughtSignature"`
	}
	return len(part) > 0 && json.Unmarshal(part, &p) == nil && p.Sig != ""
}

// gmContents 把统一的对话换成接口的格式：相邻的两条同一个角色并成一条。模型给过的函数调用和带签名的文字
// 按原样带回去（签名在下一轮要用）。思考的内容不带回去；整条消息里只有它带着签名的时候，签名挂在一句
// 占位的话上。
func gmContents(msgs []Msg) []gmContent {
	var out []gmContent
	push := func(role string, part json.RawMessage) {
		if n := len(out); n > 0 && out[n-1].Role == role {
			out[n-1].Parts = append(out[n-1].Parts, part)
			return
		}
		out = append(out, gmContent{Role: role, Parts: []json.RawMessage{part}})
	}
	for _, m := range msgs {
		if m.Role == RoleAssistant {
			var (
				parts   []json.RawMessage
				text    strings.Builder
				sigOnly json.RawMessage
			)
			flush := func() {
				if text.Len() > 0 {
					parts = append(parts, mustJSON(map[string]any{"text": text.String()}))
					text.Reset()
				}
			}
			for _, b := range m.Blocks {
				switch b.Type {
				case ToolUse:
					flush()
					parts = append(parts, gmCallPart(b))
				case Text:
					if hasSig(b.Raw) && json.Valid(b.Raw) {
						flush()
						parts = append(parts, b.Raw)
					} else {
						text.WriteString(b.Text)
					}
				case Reasoning:
					if hasSig(b.Raw) {
						sigOnly = b.Raw
					}
				}
			}
			flush()
			if len(parts) == 0 && sigOnly != nil {
				parts = append(parts, withSig(mustJSON(map[string]any{"text": "（思考过程不带回来）"}), sigOnly))
			}
			for _, p := range parts {
				push("model", p)
			}
			continue
		}
		for _, b := range m.Blocks {
			if b.Type != ToolResult {
				continue
			}
			var resp any
			if json.Unmarshal([]byte(b.Text), &resp) != nil || resp == nil {
				resp = map[string]string{"result": b.Text}
			}
			push("user", mustJSON(map[string]any{"functionResponse": map[string]any{"name": b.Name, "response": resp}}))
		}
		if text := textOf(m); text != "" {
			push("user", mustJSON(map[string]any{"text": text}))
		}
		for _, b := range m.Blocks {
			if b.Type == Image && b.Data != "" {
				push("user", mustJSON(map[string]any{"inline_data": map[string]any{"mime_type": b.Mime, "data": b.Data}}))
			}
		}
	}
	return out
}

// gmCallPart 给出一次工具调用的 part：模型当初给的原样（去掉思考的记号），没有原样的时候现拼一份。
func gmCallPart(b Block) json.RawMessage {
	if len(b.Raw) > 0 && json.Valid(b.Raw) {
		var part map[string]json.RawMessage
		if json.Unmarshal(b.Raw, &part) == nil {
			if _, ok := part["functionCall"]; ok {
				delete(part, "thought")
				return mustJSON(part)
			}
		}
	}
	return mustJSON(map[string]any{"functionCall": map[string]any{"name": b.Name, "args": objOr(b.Input)}})
}

// withSig 把另一段 part 里的思考签名挪到这一段上。
func withSig(part, from json.RawMessage) json.RawMessage {
	var p, f map[string]json.RawMessage
	if json.Unmarshal(part, &p) != nil || json.Unmarshal(from, &f) != nil {
		return part
	}
	p["thoughtSignature"] = f["thoughtSignature"]
	return mustJSON(p)
}

// gmChunk 是流里的一个事件。
type gmChunk struct {
	Candidates []struct {
		Content struct {
			Parts []json.RawMessage `json:"parts"`
		} `json:"content"`
		FinishReason string `json:"finishReason"`
	} `json:"candidates"`
	Usage struct {
		Prompt    int64 `json:"promptTokenCount"`
		Candidate int64 `json:"candidatesTokenCount"`
		Thought   int64 `json:"thoughtsTokenCount"`
	} `json:"usageMetadata"`
	Error *struct {
		Message string `json:"message"`
	} `json:"error"`
}

// Stream 见 Backend。文字和思考各是一段一段来的，函数调用一次给全。签名常在第一个事件里单独给一段
// （只有签名、没有内容），要挂到紧跟着的那一段上。
func (b *GeminiBackend) Stream(ctx context.Context, req Request, emit Emit) (Msg, Usage, error) {
	body := gmReq{Contents: gmContents(req.Messages)}
	if req.System != "" {
		body.SystemInstruction = &gmContent{Parts: []json.RawMessage{mustJSON(map[string]any{"text": req.System})}}
	}
	if len(req.Tools) > 0 {
		fns := make([]map[string]any, 0, len(req.Tools))
		for _, t := range req.Tools {
			fns = append(fns, map[string]any{"name": t.Name, "description": t.Description, "parameters": schemaOf(t.InputSchema)})
		}
		body.Tools = []map[string]any{{"functionDeclarations": fns}}
	}
	// 采样的参数都在 generationConfig 里，别的字段放在最外面一层
	cfg := map[string]any{}
	if req.Temp != nil {
		cfg["temperature"] = *req.Temp
	}
	if req.MaxTok > 0 {
		cfg["maxOutputTokens"] = req.MaxTok
	}
	// 思考水平换成 thinkingConfig：两家新模型认 thinkingLevel，2.5 认 thinkingBudget（字节数越大想得越久）
	if r := strings.TrimSpace(req.Reasoning); r != "" && r != "default" {
		tc := map[string]any{"includeThoughts": true}
		if strings.Contains(req.Model, "gemini-3") || strings.Contains(req.Model, "gemini-4") {
			switch r {
			case "none":
				tc["thinkingBudget"] = 0
			case "minimal", "low":
				tc["thinkingLevel"] = "low"
			default:
				tc["thinkingLevel"] = "high"
			}
		} else {
			switch r {
			case "none":
				tc["thinkingBudget"] = 0
			case "minimal":
				tc["thinkingBudget"] = 1024
			case "low":
				tc["thinkingBudget"] = 2048
			case "medium":
				tc["thinkingBudget"] = 4096
			case "high":
				tc["thinkingBudget"] = 8192
			case "xhigh":
				tc["thinkingBudget"] = 16384
			case "max":
				tc["thinkingBudget"] = 32768
			}
		}
		cfg["thinkingConfig"] = tc
	}
	extra := map[string]any{}
	for k, v := range req.Extra {
		if k == "generationConfig" {
			if m, ok := v.(map[string]any); ok {
				for kk, vv := range m {
					cfg[kk] = vv
				}
				continue
			}
		}
		extra[k] = v
	}
	if len(cfg) > 0 {
		body.GenerationConfig = cfg
	}
	endpoint := strings.TrimRight(b.BaseURL, "/") + "/v1beta/models/" + url.PathEscape(req.Model) + ":streamGenerateContent?alt=sse"
	rc, err := postStream(ctx, b.Client, endpoint, b.headers(), merged(body, extra))
	if err != nil {
		return Msg{}, Usage{}, err
	}
	defer rc.Close()

	var (
		out        Msg
		use        Usage
		stop       string
		pendingSig json.RawMessage
		thoughtRaw json.RawMessage
		thought    strings.Builder
	)
	out.Role = RoleAssistant
	takeSig := func(part json.RawMessage) json.RawMessage {
		if len(pendingSig) == 0 {
			return part
		}
		part = withSig(part, pendingSig)
		pendingSig = nil
		return part
	}
	err = readSSE(rc, func(data []byte) error {
		var ev gmChunk
		if json.Unmarshal(data, &ev) != nil {
			return nil
		}
		if ev.Error != nil && ev.Error.Message != "" {
			return errors.New(ev.Error.Message)
		}
		if ev.Usage.Prompt > 0 {
			use.In = ev.Usage.Prompt
		}
		if ev.Usage.Candidate+ev.Usage.Thought > 0 {
			use.Out = ev.Usage.Candidate + ev.Usage.Thought
		}
		for _, c := range ev.Candidates {
			if c.FinishReason != "" {
				stop = c.FinishReason
			}
			for _, raw := range c.Content.Parts {
				var p struct {
					Text    string          `json:"text"`
					Thought bool            `json:"thought"`
					Call    json.RawMessage `json:"functionCall"`
				}
				if json.Unmarshal(raw, &p) != nil {
					continue
				}
				switch {
				case len(p.Call) > 0 && string(p.Call) != "null":
					part := takeSig(raw)
					var call struct {
						Name string          `json:"name"`
						ID   string          `json:"id"`
						Args json.RawMessage `json:"args"`
					}
					_ = json.Unmarshal(p.Call, &call)
					// Gemini 的并行工具调用常不带编号，带了也可能重号：补一个，重号的另给一个（结果和工具卡靠编号各自对上）
					for _, b := range out.Blocks {
						if b.ID == call.ID {
							call.ID = ""
							break
						}
					}
					if call.ID == "" {
						call.ID = fmt.Sprintf("call_%d", len(out.Blocks))
					}
					out.Blocks = append(out.Blocks, Block{Type: ToolUse, ID: call.ID, Name: call.Name, Input: objOr(call.Args), Raw: part})
				case p.Thought:
					if p.Text != "" {
						thought.WriteString(p.Text)
						emit(Reasoning, p.Text)
					}
					if len(thoughtRaw) == 0 && hasSig(raw) {
						thoughtRaw = raw
					}
				case p.Text != "":
					blk := Block{Type: Text, Text: p.Text}
					if part := takeSig(raw); hasSig(part) {
						blk.Raw = part
					}
					out.Blocks = append(out.Blocks, blk)
					emit(Text, p.Text)
				case hasSig(raw):
					pendingSig = raw
				}
			}
		}
		return nil
	})
	if thought.Len() > 0 || len(thoughtRaw) > 0 {
		out.Blocks = append([]Block{{Type: Reasoning, Text: thought.String(), Raw: thoughtRaw}}, out.Blocks...)
	}
	switch stop {
	case "MAX_TOKENS":
		out.Stop = "length"
	case "SAFETY", "RECITATION", "BLOCKLIST", "PROHIBITED_CONTENT", "SPII":
		out.Stop = "refusal"
	default:
		out.Stop = "end"
	}
	if err == nil && len(out.Blocks) == 0 {
		err = errors.New("没有收到回答：服务器返回了空的流")
	}
	return out, use, err
}

// GeminiModels 拉 Gemini 接口的模型清单（GET /v1beta/models），顺带带回上下文窗口和显示名。
func GeminiModels(ctx context.Context, client *http.Client, base, key string, headers []KV) ([]string, map[string]ModelMeta, error) {
	var out struct {
		Model []struct {
			Name            string `json:"name"`
			DisplayName     string `json:"displayName"`
			InputTokenLimit int    `json:"inputTokenLimit"`
		} `json:"models"`
	}
	hs := []KV{}
	if key != "" {
		hs = append(hs, KV{Key: "x-goog-api-key", Value: key})
	}
	if err := getJSON(ctx, client, strings.TrimRight(base, "/")+"/v1beta/models?pageSize=1000", append(hs, headers...), &out); err != nil {
		return nil, nil, err
	}
	ids := make([]string, 0, len(out.Model))
	meta := make(map[string]ModelMeta)
	for _, m := range out.Model {
		if m.Name == "" {
			continue
		}
		id := strings.TrimPrefix(m.Name, "models/")
		ids = append(ids, id)
		var mm ModelMeta
		if m.InputTokenLimit > 0 {
			mm.ContextWindow = m.InputTokenLimit
		}
		if m.DisplayName != "" && m.DisplayName != id {
			mm.Name = m.DisplayName
		}
		if mm != (ModelMeta{}) {
			meta[id] = mm
		}
	}
	if len(meta) == 0 {
		meta = nil
	}
	return ids, meta, nil
}
