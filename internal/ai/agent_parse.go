package ai

// 三种本地 agent 各自的事件格式，归成统一的几种。

import (
	"encoding/json"
	"errors"
	"strings"
)

// claude 是 `claude -p --output-format stream-json --verbose` 的每一行。
func (p *agentParser) claude(l *agentLine, emit func(AgentEvent), res *AgentResult) error {
	switch l.Type {
	case "system":
		if l.Subtype == "init" {
			p.session(l.Session, emit, res)
		}
	case "assistant":
		var msg struct {
			ID      string `json:"id"`
			Content []struct {
				Type     string          `json:"type"`
				Text     string          `json:"text"`
				Thinking string          `json:"thinking"`
				ID       string          `json:"id"`
				Name     string          `json:"name"`
				Input    json.RawMessage `json:"input"`
			} `json:"content"`
		}
		if json.Unmarshal(l.Message, &msg) != nil {
			return nil
		}
		for _, c := range msg.Content {
			// 同一条消息每出一块发一行，编号相同；按内容认，出过的不再报
			raw, _ := json.Marshal(c)
			key := msg.ID + ":" + string(raw)
			if p.seen[key] {
				continue
			}
			p.seen[key] = true
			switch c.Type {
			case "text":
				if c.Text != "" {
					p.text = true
					emit(AgentEvent{Type: EvText, Text: c.Text})
				}
			case "thinking":
				if c.Thinking != "" {
					emit(AgentEvent{Type: EvReason, Text: c.Thinking})
				}
			case "tool_use":
				emit(AgentEvent{Type: EvTool, Name: c.Name, Args: string(c.Input), ID: c.ID})
			}
		}
	case "user":
		var msg struct {
			Content []struct {
				Type      string          `json:"type"`
				ToolUseID string          `json:"tool_use_id"`
				Content   json.RawMessage `json:"content"`
				IsError   bool            `json:"is_error"`
			} `json:"content"`
		}
		if json.Unmarshal(l.Message, &msg) != nil {
			return nil
		}
		for _, c := range msg.Content {
			if c.Type == "tool_result" {
				emit(AgentEvent{Type: EvToolEnd, ID: c.ToolUseID, Text: resultText(c.Content, 200), IsError: c.IsError})
			}
		}
	case "result":
		p.session(l.Session, emit, res)
		takeUsage(l.Usage, emit, res)
		if l.IsError || (l.Subtype != "" && l.Subtype != "success") {
			msg := l.Result
			if len(l.Errors) > 0 {
				msg = resultText(l.Errors, 300)
			}
			if msg == "" {
				msg = l.Subtype
			}
			return errors.New("claude 没有完成：" + msg)
		}
		// 老版本只给最后的结果，中途不出字
		if !p.text && l.Result != "" {
			emit(AgentEvent{Type: EvText, Text: l.Result})
		}
	}
	return nil
}

// codex 是 `codex exec --json` 的每一行：新版按事情（thread.started、item.completed…）报，
// 老版本每一行是 msg 里的一条，两种都认。
func (p *agentParser) codex(l *agentLine, emit func(AgentEvent), res *AgentResult) error {
	switch l.Type {
	case "thread.started", "session_configured":
		p.session(l.Thread, emit, res)
		p.session(l.Session, emit, res)
	case "item.started", "item.completed":
		var it struct {
			ID               string          `json:"id"`
			Type             string          `json:"type"`
			Text             string          `json:"text"`
			Message          string          `json:"message"`
			Command          string          `json:"command"`
			AggregatedOutput string          `json:"aggregated_output"`
			Server           string          `json:"server"`
			Tool             string          `json:"tool"`
			Arguments        json.RawMessage `json:"arguments"`
			Result           json.RawMessage `json:"result"`
			Changes          []struct {
				Path string `json:"path"`
			} `json:"changes"`
			ExitCode *int `json:"exit_code"`
		}
		if json.Unmarshal(l.Item, &it) != nil {
			return nil
		}
		if l.Type == "item.started" {
			if it.Type == "error" {
				return errors.New("codex 没有完成：" + oneLine(it.Text+it.Message, 300))
			}
			return nil
		}
		switch it.Type {
		case "agent_message":
			if it.Text != "" {
				p.text = true
				emit(AgentEvent{Type: EvText, Text: it.Text})
			}
		case "reasoning":
			if it.Text != "" {
				emit(AgentEvent{Type: EvReason, Text: it.Text})
			}
		case "command_execution":
			emit(AgentEvent{Type: EvTool, Name: "shell", Args: it.Command, ID: it.ID})
			emit(AgentEvent{Type: EvToolEnd, ID: it.ID, Text: oneLine(it.AggregatedOutput, 200), IsError: it.ExitCode != nil && *it.ExitCode != 0})
		case "mcp_tool_call":
			emit(AgentEvent{Type: EvTool, Name: it.Server + "/" + it.Tool, Args: string(it.Arguments), ID: it.ID})
			emit(AgentEvent{Type: EvToolEnd, ID: it.ID, Text: resultText(it.Result, 200)})
		case "file_change":
			paths := make([]string, 0, len(it.Changes))
			for _, c := range it.Changes {
				paths = append(paths, c.Path)
			}
			emit(AgentEvent{Type: EvTool, Name: "file_change", Args: strings.Join(paths, ", "), ID: it.ID})
			emit(AgentEvent{Type: EvToolEnd, ID: it.ID})
		case "web_search":
			emit(AgentEvent{Type: EvTool, Name: "web_search", ID: it.ID})
			emit(AgentEvent{Type: EvToolEnd, ID: it.ID})
		case "error":
			return errors.New("codex 没有完成：" + oneLine(it.Text+it.Message, 300))
		}
	case "turn.completed":
		takeUsage(l.Usage, emit, res)
	case "error", "turn.failed", "turn.error":
		return errors.New("codex 没有完成：" + errorText(l.Error, oneLine(l.Text, 300)))
	}
	if len(l.Msg) == 0 {
		return nil
	}
	var m struct {
		Type      string          `json:"type"`
		Message   string          `json:"message"`
		Text      string          `json:"text"`
		CallID    string          `json:"call_id"`
		Server    string          `json:"server"`
		Tool      string          `json:"tool"`
		Command   []string        `json:"command"`
		Arguments json.RawMessage `json:"arguments"`
		Result    json.RawMessage `json:"result"`
		ExitCode  *int            `json:"exit_code"`
		SessionID string          `json:"session_id"`
	}
	if json.Unmarshal(l.Msg, &m) != nil {
		return nil
	}
	switch m.Type {
	case "session_configured":
		p.session(m.SessionID, emit, res)
	case "agent_message":
		if m.Message != "" {
			p.text = true
			emit(AgentEvent{Type: EvText, Text: m.Message})
		}
	case "agent_reasoning":
		if m.Text != "" {
			emit(AgentEvent{Type: EvReason, Text: m.Text})
		}
	case "exec_command_begin":
		emit(AgentEvent{Type: EvTool, Name: "shell", Args: strings.Join(m.Command, " "), ID: m.CallID})
	case "exec_command_end":
		emit(AgentEvent{Type: EvToolEnd, ID: m.CallID, IsError: m.ExitCode != nil && *m.ExitCode != 0})
	case "mcp_tool_call_begin":
		emit(AgentEvent{Type: EvTool, Name: m.Server + "/" + m.Tool, Args: string(m.Arguments), ID: m.CallID})
	case "mcp_tool_call_end":
		emit(AgentEvent{Type: EvToolEnd, ID: m.CallID, Text: resultText(m.Result, 200)})
	case "error":
		return errors.New("codex 没有完成：" + oneLine(m.Message+m.Text, 300))
	}
	return nil
}

// gemini 是 `gemini --output-format stream-json` 的每一行。
func (p *agentParser) gemini(l *agentLine, emit func(AgentEvent), res *AgentResult) error {
	switch l.Type {
	case "system":
		if l.Subtype == "init" {
			p.session(l.Session, emit, res)
		}
	case "text", "message":
		if l.Text != "" {
			p.text = true
			emit(AgentEvent{Type: EvText, Text: l.Text})
		}
	case "thinking", "thought":
		if l.Text != "" {
			emit(AgentEvent{Type: EvReason, Text: l.Text})
		}
	case "tool_use":
		emit(AgentEvent{Type: EvTool, Name: l.Name, Args: string(l.Args), ID: l.Name})
	case "tool_result":
		emit(AgentEvent{Type: EvToolEnd, ID: l.Name, Name: l.Name, Text: resultText(l.Output, 200)})
	case "error":
		return errors.New("gemini 没有完成：" + errorText(l.Error, oneLine(l.Text, 300)))
	}
	return nil
}
