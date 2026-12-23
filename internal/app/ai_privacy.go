package app

// AI 隐私脱敏：设置里的“启用文本脱敏”打开以后，发给模型的文字里已知的敏感串会换成 [MSG_n] 占位符，
// 同一个对话里同一段原文始终是同一个占位符；模型要用工具、参数里带着占位符时，执行前再换回原文；
// 工具的结果交回模型前同样先替换。占位符只在这个对话里有效，不写入对话文件。

import (
	"encoding/json"
	"fmt"
	"regexp"
	"strings"
	"sync"

	"github.com/wangli-dev/MsgClient/internal/ai"
)

// 内置的敏感串规则：常见平台的密钥格式、私钥块和常见的 key=value 写法。
var aiBuiltinRedactPatterns = []*regexp.Regexp{
	regexp.MustCompile(`sk-(?:ant-)?[A-Za-z0-9_-]{16,}`),
	regexp.MustCompile(`AKIA[0-9A-Z]{16}`),
	regexp.MustCompile(`gh[pousr]_[A-Za-z0-9]{20,}`),
	regexp.MustCompile(`xox[abprs]-[A-Za-z0-9-]{10,}`),
	regexp.MustCompile(`(?i)Bearer\s+[A-Za-z0-9._~+/-]{16,}=*`),
	regexp.MustCompile(`(?s)-----BEGIN [A-Z ]*PRIVATE KEY-----.*?-----END [A-Z ]*PRIVATE KEY-----`),
	regexp.MustCompile(`(?i)(?:password|passwd|pwd|secret|token|api[_-]?key)\s*[:=]\s*["']?[^\s"',;]{6,}`),
}

// 私有 IP 的规则（只在“隐藏私有 IP”打开时加）。
var aiPrivateIPPatterns = []*regexp.Regexp{
	regexp.MustCompile(`\b(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|127\.\d{1,3}\.\d{1,3}\.\d{1,3})\b`),
	regexp.MustCompile(`(?i)\b(?:f[cd][0-9a-f]{2}:[0-9a-f:]+|fe80:[0-9a-f:]+)\b`),
}

// 占位符本身的样子，还原的时候用它找。
var aiRedactTokenRe = regexp.MustCompile(`\[MSG_\d+\]`)

// aiRedactor 是一次对话里的脱敏器：规则表和原文 ↔ 占位符的双向映射。
type aiRedactor struct {
	re   []*regexp.Regexp
	mu   sync.Mutex
	toTk map[string]string
	toOr map[string]string
	seq  int
}

// newRedactor 按设置建一个脱敏器；没开或者没有规则时返回 nil。
func newRedactor(s AISettings) *aiRedactor {
	if !s.Redact {
		return nil
	}
	r := &aiRedactor{toTk: map[string]string{}, toOr: map[string]string{}}
	r.re = append(r.re, aiBuiltinRedactPatterns...)
	if s.RedactPrivateIPs {
		r.re = append(r.re, aiPrivateIPPatterns...)
	}
	for _, pat := range s.RedactPatterns {
		if re, err := regexp.Compile(pat); err == nil {
			r.re = append(r.re, re)
		}
	}
	return r
}

// tokenFor 给出原文对应的占位符；已经有的就复用，保证同一段原文在这个对话里始终是同一个。
// 调用方要已经加锁。
func (r *aiRedactor) tokenFor(orig string) string {
	if tk, ok := r.toTk[orig]; ok {
		return tk
	}
	r.seq++
	tk := fmt.Sprintf("[MSG_%d]", r.seq)
	r.toTk[orig], r.toOr[tk] = tk, orig
	return tk
}

// redact 把一段文字里的敏感串换成占位符。
// @param s 要发给模型的文字
// @return 替换过的文字
func (r *aiRedactor) redact(s string) string {
	if r == nil || s == "" {
		return s
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	for _, re := range r.re {
		s = re.ReplaceAllStringFunc(s, r.tokenFor)
	}
	return s
}

// restore 把文字里的占位符换回原文（不是这个对话里的占位符原样留着）。
// @param s 模型给出或工具结果里的文字
// @return 还原后的文字
func (r *aiRedactor) restore(s string) string {
	if r == nil || s == "" {
		return s
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	return aiRedactTokenRe.ReplaceAllStringFunc(s, func(tk string) string {
		if orig, ok := r.toOr[tk]; ok {
			return orig
		}
		return tk
	})
}

// redactAny 把 JSON 值里的字符串都过一遍脱敏。
func (r *aiRedactor) redactAny(v any) any {
	switch x := v.(type) {
	case string:
		return r.redact(x)
	case []any:
		for i := range x {
			x[i] = r.redactAny(x[i])
		}
		return x
	case map[string]any:
		for k, v := range x {
			x[k] = r.redactAny(v)
		}
		return x
	}
	return v
}

// restoreAny 把 JSON 值里的字符串都还原一遍。
func (r *aiRedactor) restoreAny(v any) any {
	switch x := v.(type) {
	case string:
		return r.restore(x)
	case []any:
		for i := range x {
			x[i] = r.restoreAny(x[i])
		}
		return x
	case map[string]any:
		for k, v := range x {
			x[k] = r.restoreAny(v)
		}
		return x
	}
	return v
}

// redactJSON 脱敏一段 JSON（工具参数）；不是合法 JSON 就原样给。
func (r *aiRedactor) redactJSON(raw json.RawMessage) json.RawMessage {
	if r == nil || len(raw) == 0 {
		return raw
	}
	var v any
	if json.Unmarshal(raw, &v) != nil {
		return raw
	}
	out, err := json.Marshal(r.redactAny(v))
	if err != nil {
		return raw
	}
	return out
}

// restoreJSON 还原一段 JSON 里的占位符。
func (r *aiRedactor) restoreJSON(raw json.RawMessage) json.RawMessage {
	if r == nil || len(raw) == 0 {
		return raw
	}
	var v any
	if json.Unmarshal(raw, &v) != nil {
		// 不是 JSON 时把整段当文字还原（参数写坏了的情况）
		s := r.restore(string(raw))
		if json.Valid([]byte(s)) {
			return json.RawMessage(s)
		}
		return raw
	}
	out, err := json.Marshal(r.restoreAny(v))
	if err != nil {
		return raw
	}
	return out
}

// redactMsg 脱敏一条消息里会发给模型的文字；带签名的思考块签名就不留了，免得原文从 Raw 里漏出去。
func (r *aiRedactor) redactMsg(m ai.Msg) ai.Msg {
	if r == nil {
		return m
	}
	out := m
	out.Blocks = make([]ai.Block, len(m.Blocks))
	for i, b := range m.Blocks {
		nb := b
		switch b.Type {
		case ai.Text, ai.ToolResult, ai.Reasoning, ai.File:
			nb.Text = r.redact(b.Text)
			if b.Type == ai.Reasoning {
				nb.Raw = nil
			}
		case ai.ToolUse:
			nb.Input = r.redactJSON(b.Input)
			if len(b.Raw) > 0 {
				nb.Raw = r.redactJSON(b.Raw)
			}
		}
		out.Blocks[i] = nb
	}
	return out
}

// restoreMsg 把一条消息里的占位符换回原文。
func (r *aiRedactor) restoreMsg(m ai.Msg) ai.Msg {
	if r == nil {
		return m
	}
	out := m
	out.Blocks = make([]ai.Block, len(m.Blocks))
	for i, b := range m.Blocks {
		nb := b
		switch b.Type {
		case ai.Text, ai.ToolResult, ai.Reasoning, ai.File:
			nb.Text = r.restore(b.Text)
		case ai.ToolUse:
			nb.Input = r.restoreJSON(b.Input)
		}
		if len(b.Raw) > 0 && b.Type != ai.Reasoning {
			nb.Raw = r.restoreJSON(b.Raw)
		}
		out.Blocks[i] = nb
	}
	return out
}

// redactMsgs 复制一份消息再把每一条脱敏（不改原来的）。
func (r *aiRedactor) redactMsgs(msgs []ai.Msg) []ai.Msg {
	if r == nil {
		return msgs
	}
	out := make([]ai.Msg, len(msgs))
	for i, m := range msgs {
		out[i] = r.redactMsg(m)
	}
	return out
}

// chatRedactor 取这一段对话用的脱敏器：没开设置时返回 nil；设置里的规则变了就换一个新的（占位符映射重新开始）。
// @param c 对话
// @param s 当前的 AI 通用设置
// @return 脱敏器；没开时是 nil
func (h *aiHub) chatRedactor(c *aiChat, s AISettings) *aiRedactor {
	if c == nil {
		return nil
	}
	if !s.Redact {
		c.mu.Lock()
		c.redact, c.redactKey = nil, ""
		c.mu.Unlock()
		return nil
	}
	key := strings.Join(s.RedactPatterns, "\x00")
	if s.RedactPrivateIPs {
		key = "ip|" + key
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.redact != nil && c.redactKey == key {
		return c.redact
	}
	c.redact, c.redactKey = newRedactor(s), key
	return c.redact
}
