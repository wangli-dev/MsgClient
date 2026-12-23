package app

// 对话上下文相关的两件事：把较早的对话压缩成摘要（手动 /compact、上下文超窗时自动），
// 以及第一轮回答以后用模型给对话起一个短标题。

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/wangli-dev/MsgClient/internal/ai"
)

// aiGuessContextWindow 按模型名粗估上下文窗口（词元），和界面的推断口径一致；不知道时是 0。
func aiGuessContextWindow(model string) int {
	m := strings.ToLower(strings.TrimSpace(model))
	switch {
	case m == "":
		return 0
	case strings.Contains(m, "gemini"):
		return 1000000
	case strings.Contains(m, "gpt-4.1"), strings.Contains(m, "gpt-5"), strings.Contains(m, "gpt-6"):
		return 400000
	case strings.Contains(m, "claude"):
		return 200000
	case strings.Contains(m, "gpt-4o"), strings.Contains(m, "deepseek"), strings.Contains(m, "qwen"),
		strings.Contains(m, "kimi"), strings.Contains(m, "moonshot"), strings.Contains(m, "glm"),
		strings.Contains(m, "doubao"), strings.Contains(m, "mimo"):
		return 128000
	}
	return 0
}

// aiEstimateTextTokens 粗估一段文字要用多少词元：汉字按一字一个，其余按四个字符一个。
func aiEstimateTextTokens(s string) int {
	if s == "" {
		return 0
	}
	cjk, other := 0, 0
	for _, r := range s {
		if r >= 0x2E80 {
			cjk++
		} else {
			other++
		}
	}
	return cjk + (other+3)/4
}

// aiEstimateTokens 粗估一段对话（引擎形式）的词元数。
func aiEstimateTokens(msgs []ai.Msg) int {
	n := 0
	for _, m := range msgs {
		n += aiEstimateTextTokens(m.Plain())
		for _, b := range m.Blocks {
			if len(b.Input) > 0 {
				n += aiEstimateTextTokens(string(b.Input))
			}
		}
	}
	return n
}

// aiMsgHasText 说一条用户消息里有没有真正的文字（不是只有工具结果）。
func aiMsgHasText(m ai.Msg) bool {
	if m.Role != ai.RoleUser {
		return false
	}
	for _, b := range m.Blocks {
		if b.Type == ai.Text || b.Type == ai.File {
			return true
		}
	}
	return false
}

// conversationText 把一段对话压成给摘要用的文字，每条最多 1200 字。
func conversationText(msgs []ai.Msg, limit int) string {
	var b strings.Builder
	for _, m := range msgs {
		who := "助手"
		if m.Role == ai.RoleUser {
			who = "用户"
		}
		text := strings.TrimSpace(m.Plain())
		if text == "" {
			continue
		}
		line := who + "：" + ai.Clip(text, 1200)
		if b.Len()+len(line) > limit {
			break
		}
		b.WriteString(line)
		b.WriteByte('\n')
	}
	return strings.TrimSpace(b.String())
}

// localSummary 在没有可用的模型时用截断拼出来的摘要。
func localSummary(msgs []ai.Msg) string {
	var b strings.Builder
	for _, m := range msgs {
		who := "助手"
		if m.Role == ai.RoleUser {
			who = "用户"
		}
		text := strings.Join(strings.Fields(strings.TrimSpace(m.Plain())), " ")
		if text == "" {
			continue
		}
		if len(text) > 240 {
			text = text[:240] + "…"
		}
		line := who + "：" + text + "\n"
		if b.Len()+len(line) > 6000 {
			break
		}
		b.WriteString(line)
	}
	return strings.TrimSpace(b.String())
}

// summarizeChat 用 App 的钥匙串取密钥，让一家供应商的模型把一段对话压成要点摘要。
func (a *App) summarizeChat(ctx context.Context, p AIProvider, model, transcript string) (string, error) {
	if p.ID == "" || strings.TrimSpace(model) == "" || strings.TrimSpace(transcript) == "" {
		return "", errors.New("没有可以用来压缩的模型")
	}
	client := newProviderHTTPClient(p.SkipTLSVerify)
	key, headers := a.store.aiKey(p.ID), aiKV(p.Headers)
	backend := aiProviderBackend(p, client, key, headers)
	eng := &ai.Engine{
		Backend: backend, Model: strings.TrimSpace(model), MaxTok: 1024,
		System: "你是对话摘要助手。把用户给的较早的对话压缩成简洁的中文要点摘要，" +
			"保留用户的目标、已经确认的事实、改动过的连接和主题、还没做完的事；不要编造，不要输出多余说明。",
	}
	out, _, err := eng.Run(ctx, []ai.Msg{ai.TextMsg(ai.RoleUser,
		"请把下面这段较早的对话压缩成要点摘要（不超过 600 字）：\n\n"+transcript)})
	if err != nil {
		return "", err
	}
	for i := len(out) - 1; i >= 0; i-- {
		if out[i].Role == ai.RoleAssistant {
			if s := strings.TrimSpace(out[i].Plain()); s != "" {
				return ai.Clip(s, 4000), nil
			}
		}
	}
	return "", errors.New("模型没有给出摘要")
}

// summaryProviderFor 给一段对话挑一个能用来压缩/起标题的供应商模型：
// 先用指定的，其次当前对话用的（如果是供应商），再其次标题模型、默认模型。
// @param chatModel 当前对话的模型取值
// @param want 偏好的模型取值（空时按顺序找）
// @return 找到的供应商和具体模型名；找不到时 p.ID 是空
func (a *App) summaryProviderFor(chatModel, want string) (AIProvider, string) {
	h := a.ai
	h.mu.Lock()
	providers := append([]AIProvider(nil), h.cfg.Providers...)
	s := h.cfg.Settings
	h.mu.Unlock()
	find := func(pick aiModelPick) (AIProvider, string, bool) {
		if pick.Kind != "provider" {
			return AIProvider{}, "", false
		}
		for _, p := range providers {
			if p.ID == pick.ID {
				m := pick.Model
				if m == "" {
					m = strings.TrimSpace(p.Model)
				}
				if m != "" {
					return p, m, true
				}
			}
		}
		return AIProvider{}, "", false
	}
	for _, v := range []string{want, chatModel, s.TitleModel, aiDefaultModelFor(s, s.Model)} {
		if v == "" {
			continue
		}
		if p, m, ok := find(aiParseModel(v)); ok {
			return p, m
		}
	}
	for _, p := range providers {
		if m := strings.TrimSpace(p.Model); m != "" {
			return p, m
		}
	}
	return AIProvider{}, ""
}

// compactChat 把较早的对话压成摘要：保留最近两轮用户提问及之后的全部消息，之前的换成 Summary。
// @param c 对话
// @param providerID 指定用来压缩的供应商编号（空时自动挑）
// @param model 指定模型名（空时用供应商默认）
// @param auto 是不是自动触发的（自动时不因为“太短”报错）
// @return 一句说明（压缩前后的估算词元数）；对话太短或者没压成时返回错误
func (a *App) compactChat(c *aiChat, providerID, model string, auto bool) (string, error) {
	c.mu.Lock()
	msgs := append([]ai.Msg(nil), c.Msgs...)
	c.mu.Unlock()
	var users []int
	for i, m := range msgs {
		if aiMsgHasText(m) {
			users = append(users, i)
		}
	}
	if len(users) == 0 {
		if auto {
			return "", nil
		}
		return "", errors.New("对话还很短，还不用压缩")
	}
	// 保留最后两次用户提问（含）之后的消息，前面的压成摘要；只有两次提问时压掉第一次，留着当前这次
	cutoff := 0
	if len(users) >= 3 {
		cutoff = users[len(users)-2]
	} else if len(users) == 2 {
		cutoff = users[0]
		if cutoff == 0 && users[1] > 0 {
			cutoff = users[1]
		}
	}
	if cutoff <= 0 {
		if auto {
			return "", nil
		}
		return "", errors.New("对话还很短，还不用压缩")
	}
	before := aiEstimateTokens(msgs)
	headText := conversationText(msgs[:cutoff], 30000)
	var p AIProvider
	var modelName string
	if providerID != "" {
		h := a.ai
		h.mu.Lock()
		for _, x := range h.cfg.Providers {
			if x.ID == providerID {
				p = x
			}
		}
		h.mu.Unlock()
		modelName = strings.TrimSpace(model)
		if modelName == "" {
			modelName = strings.TrimSpace(p.Model)
		}
		if p.ID == "" {
			modelName = ""
		}
	} else {
		p, modelName = a.summaryProviderFor(c.Model, "")
	}
	summary := ""
	if p.ID != "" && modelName != "" {
		// 脱敏开着时，摘要请求里也不带原始敏感串；摘要本身还原以后再存（发给模型时还会再替换）
		red := a.ai.chatRedactor(c, a.ai.setting())
		if red != nil {
			headText = red.redact(headText)
		}
		ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
		if got, err := a.summarizeChat(ctx, p, modelName, headText); err == nil && got != "" {
			if red != nil {
				got = red.restore(got)
			}
			summary = got
		}
		cancel()
	}
	if summary == "" {
		summary = localSummary(msgs[:cutoff])
	}
	if summary == "" {
		return "", errors.New("没有内容可以压缩")
	}
	c.mu.Lock()
	c.Summary, c.SummaryUpto = summary, cutoff
	// 本地 agent 的会话接不上压缩后的上下文：下一轮带着摘要和最近的消息重新开始
	c.Resume = ""
	c.mu.Unlock()
	a.ai.persist(c)
	after := aiEstimateTextTokens(summary) + aiEstimateTokens(msgs[cutoff:])
	return fmt.Sprintf("约 %d → %d 个词元，保留了最近 %d 条消息", before, after, len(msgs)-cutoff), nil
}

// AICompact 手动把一段对话较早的上下文压缩成摘要（/compact 或输入区点压缩）。
// @param chatID 对话编号
// @return 一句说明
func (a *App) AICompact(chatID string) (string, error) {
	c, err := a.ai.chat(chatID)
	if err != nil {
		return "", err
	}
	c.mu.Lock()
	busy := c.busy
	c.mu.Unlock()
	if busy {
		return "", errors.New("它还在回答：等它说完，或者先按停止再压缩")
	}
	said, err := a.compactChat(c, "", "", false)
	if err != nil {
		return "", err
	}
	a.aiEmit(chatID, AIEvent{Kind: aiEvNotice, Text: "上下文已经压缩：" + said})
	return said, nil
}

// aiCleanTitle 把模型给出的标题整理成一行短标题。
func aiCleanTitle(s string) string {
	line, _, _ := strings.Cut(strings.TrimSpace(s), "\n")
	line = strings.TrimSpace(line)
	line = strings.Trim(line, `"'“”‘’#*- `)
	line = strings.Join(strings.Fields(line), " ")
	if line == "" {
		return ""
	}
	r := []rune(line)
	if len(r) > 24 {
		r = append(r[:24], '…')
	}
	return string(r)
}

// aiAutoTitle 给一段对话自动起一个短标题（只在标题还是最初那句自动截出来的、且没有起过时）。
func (a *App) aiAutoTitle(c *aiChat) {
	h := a.ai
	s := h.setting()
	if !s.autoTitleOn() {
		return
	}
	c.mu.Lock()
	msgs := append([]ai.Msg(nil), c.Msgs...)
	curTitle, model := c.Title, c.Model
	c.mu.Unlock()
	// 找第一句用户文字；标题还是它截出来的说明用户没改过、之前也没起过标题
	var firstUser, lastAnswer string
	for _, m := range msgs {
		if firstUser == "" && m.Role == ai.RoleUser && m.Plain() != "" {
			firstUser = m.Plain()
		}
		if m.Role == ai.RoleAssistant && m.Plain() != "" {
			lastAnswer = m.Plain()
		}
	}
	if firstUser == "" || lastAnswer == "" {
		return
	}
	autoTitle := aiTitle(firstUser)
	if curTitle != autoTitle && curTitle != "" {
		return
	}
	p, modelName := a.summaryProviderFor(model, s.TitleModel)
	if p.ID == "" || modelName == "" {
		return
	}
	transcript := "用户：" + ai.Clip(firstUser, 1500) + "\n助手：" + ai.Clip(lastAnswer, 1500)
	red := h.chatRedactor(c, s)
	if red != nil {
		transcript = red.redact(transcript)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 25*time.Second)
	defer cancel()
	client := newProviderHTTPClient(p.SkipTLSVerify)
	key, headers := a.store.aiKey(p.ID), aiKV(p.Headers)
	eng := &ai.Engine{
		Backend: aiProviderBackend(p, client, key, headers), Model: modelName, MaxTok: 128,
		System: "你是给对话起标题的助手。根据用户和助手的一段对话，只输出一个简短的中文标题（不超过 18 个字），" +
			"不要引号、句号、编号或解释。",
	}
	out, _, err := eng.Run(ctx, []ai.Msg{ai.TextMsg(ai.RoleUser, transcript)})
	if err != nil {
		return
	}
	title := ""
	for i := len(out) - 1; i >= 0; i-- {
		if out[i].Role == ai.RoleAssistant {
			if t := aiCleanTitle(out[i].Plain()); t != "" {
				title = t
				break
			}
		}
	}
	if title == "" || utf8.RuneCountInString(title) == 0 {
		return
	}
	if red != nil {
		title = aiCleanTitle(red.restore(title))
		if title == "" {
			return
		}
	}
	c.mu.Lock()
	changed := c.Title != title && (c.Title == curTitle)
	if changed {
		c.Title = title
	}
	c.mu.Unlock()
	if changed {
		h.persist(c)
		a.aiEmit(c.ID, AIEvent{Kind: aiEvTitle, Text: title})
	}
}
