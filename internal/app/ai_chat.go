package app

// AI 助手的对话：一段对话一个文件（数据目录 config/ai-chats/<编号>.json），回答的过程用 ai:event 事件报给界面。
// 两种回答方式：供应商（模型接口，工具由这里执行，见 ai_tools.go、ai_mcp.go）和本地 agent（命令行工具，工具由它自己执行）。

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/wangli-dev/MsgClient/internal/ai"
)

// AI 助手的事件（AIEvent.Kind）。
const (
	aiEvStart       = "start"     // 开始一条新的回答：msg 是它在对话里的序号
	aiEvText        = "text"      // 回答里新到的几个字
	aiEvReason      = "reasoning" // 思考里新到的几个字
	aiEvTool        = "tool"      // 开始用一个工具（block 是这张工具卡）
	aiEvToolEnd     = "tool_end"  // 这个工具用完了（block 里带着结果）
	aiEvSync        = "sync"      // 一条回答收完了：message 是它的全貌，界面拿它盖掉流出来的那一截
	aiEvUsage       = "usage"
	aiEvNotice      = "notice"       // 提醒：不影响回答的事（某个工具服务连不上）
	aiEvTitle       = "title"        // 会话标题由 AI 重新起好了（text 是新标题）
	aiEvDone        = "done"         // 这一轮结束了：text 是失败原因，空是正常；stopped 是用户按了停止
	aiEvApproval    = "approval"     // 有一件事等用户点同意：approval 是它的编号，text 是要做什么
	aiEvApprovalEnd = "approval_end" // 用户点了：ok 是同意了
)

const (
	aiApprovalWait = 5 * time.Minute // 等用户点同意最多等多久
	aiIdleChats    = 8               // 内存里最多留着几段没在回答的对话，别的用的时候再从文件里读
	aiWorkDir      = "ai-work"       // 本地 agent 的工作目录（数据目录下）：它要写文件就写在这里
)

// AIBlock 是回答里的一块：一段文字、一段思考，或者一张工具卡（模型要用一个工具和它的结果）。
// 字段都带着（空的也发）：界面按生成出来的类型读，缺了会是 undefined。
type AIBlock struct {
	Type    string `json:"type"` // text | reasoning | tool | file | image
	Text    string `json:"text"`
	ID      string `json:"id"`
	Name    string `json:"name"`
	Args    string `json:"args"`
	Result  string `json:"result"`
	IsError bool   `json:"isError"`
	// 图片附件（image）：类型和 base64 数据，界面拿它画缩略图
	Mime string `json:"mime"`
	Data string `json:"data"`
}

// AIAttach 是用户发消息时带上的一个附件：文本文件（kind=text）或者图片（kind=image）。
type AIAttach struct {
	Name string `json:"name"`
	Kind string `json:"kind"` // text | image
	Mime string `json:"mime,omitempty"`
	Text string `json:"text,omitempty"`
	Data string `json:"data,omitempty"`
}

// AIMessage 是对话里的一条：用户的或者回答的。
type AIMessage struct {
	Role   string    `json:"role"` // user | assistant
	Blocks []AIBlock `json:"blocks"`
	// Stop 是回答为什么停下来：length（到了长度上限）、refusal（不肯回答）；说完的是空串
	Stop string `json:"stop"`
}

// AIChatSummary 是对话清单里的一项。
type AIChatSummary struct {
	ID    string `json:"id"`
	Title string `json:"title"`
	Model string `json:"model"` // 这段对话用哪个：provider:<编号> 或 agent:<编号>，空是跟着设置里的默认
	At    int64  `json:"at"`    // 最后一条消息的时间，毫秒时间戳
	Count int    `json:"count"` // 有几条消息
}

// AIChat 是一段对话。
type AIChat struct {
	ID    string `json:"id"`
	Title string `json:"title"`
	Model string `json:"model"`
	At    int64  `json:"at"`
	Count int    `json:"count"`
	// ConnID、Topic 是用户问的时候正看着的连接和主题：工具里的“这条连接”“这个主题”指的就是它
	ConnID string      `json:"connId"`
	Topic  string      `json:"topic"`
	Msgs   []AIMessage `json:"msgs"`
	// In、Out 是上一轮用掉的词元数
	In   int64 `json:"in"`
	Out  int64 `json:"out"`
	Busy bool  `json:"busy"` // 现在正在回答
	// Reasoning 是思考水平（空是默认），AutoScope 是自动批准的范围：low、medium、high
	Reasoning string `json:"reasoning"`
	AutoScope string `json:"autoScope"`
	// Compacted 说这段对话以前压缩过上下文（界面可以据此提示）
	Compacted bool `json:"compacted,omitempty"`
}

// AIEvent 是 AI 助手往界面报的一件事（事件名 aiEventName）。
type AIEvent struct {
	Chat  string `json:"chat"`
	Kind  string `json:"kind"`
	Msg   int    `json:"msg,omitempty"`   // 对话里的第几条消息
	Index int    `json:"index,omitempty"` // 块在这条消息里的序号
	Text  string `json:"text,omitempty"`  // 新到的几个字，或者提醒、失败原因、要点同意的事
	// Block 是工具卡，Message 是 sync 里收完的那一条
	Block   *AIBlock   `json:"block,omitempty"`
	Message *AIMessage `json:"message,omitempty"`
	In      int64      `json:"in,omitempty"`
	Out     int64      `json:"out,omitempty"`
	// Approval 是等用户点同意的那件事的编号；OK 是 approval_end 里“同意了”；Stopped 是 done 里“用户按了停止”
	Approval string `json:"approval,omitempty"`
	OK       bool   `json:"ok,omitempty"`
	Stopped  bool   `json:"stopped,omitempty"`
}

// aiChat 是一段对话的记录。文件里存的是导出的那几项；Msgs 是引擎的形式（工具的结果单独成一条用户的
// 消息，界面上贴回工具卡），本地 agent 的也照这个样子记。
type aiChat struct {
	ID     string `json:"id"`
	Title  string `json:"title,omitempty"`
	ConnID string `json:"connId,omitempty"`
	Topic  string `json:"topic,omitempty"`
	Model  string `json:"model,omitempty"`
	Resume string `json:"resume,omitempty"` // 本地 agent 的会话编号：下一条接着它问
	// Reasoning 是思考水平，AutoScope 是自动批准的范围（low、medium、high，空按 low）
	Reasoning string   `json:"reasoning,omitempty"`
	AutoScope string   `json:"autoScope,omitempty"`
	At        int64    `json:"at"`
	In        int64    `json:"in,omitempty"`
	Out       int64    `json:"out,omitempty"`
	Msgs      []ai.Msg `json:"msgs"`
	// Summary、SummaryUpto 是压缩过的上下文：Msgs[:SummaryUpto] 换成一段摘要（只发给模型，界面上的消息不动）
	Summary     string `json:"summary,omitempty"`
	SummaryUpto int    `json:"summaryUpto,omitempty"`

	mu     sync.Mutex
	busy   bool
	cancel context.CancelFunc
	gone   bool // 已经删掉了：正在收尾的那一轮不再把它写回盘里、记回清单
	// 这次运行里的脱敏器（不落盘）：同一段对话里的占位符稳定，工具调用时才能还原
	redact    *aiRedactor
	redactKey string
}

// aiTurn 是一次工具调用时的现场：哪段对话、哪条连接，和问用户同不同意的地方。工具服务上跑的时候只有 app 和 ctx。
type aiTurn struct {
	app  *App
	chat *aiChat
	ctx  context.Context
	live *aiLive
}

// 工具操作的风险档次：和对话上选的自动批准范围（autoScope）比，不超过它的不问用户。
const (
	aiRiskLow    = "low"
	aiRiskMedium = "medium"
	aiRiskHigh   = "high"
)

// aiRiskRank 把风险档次或批准范围换成可以比大小的数；认不出来的按 low。
func aiRiskRank(r string) int {
	switch r {
	case aiRiskMedium:
		return 2
	case aiRiskHigh:
		return 3
	}
	return 1
}

// allowed 说这个风险档次在这次对话选的批准范围里能不能自动执行（没选过按 low）。
func (t *aiTurn) allowed(risk string) bool {
	scope := aiRiskLow
	if t.chat != nil {
		t.chat.mu.Lock()
		if t.chat.AutoScope != "" {
			scope = t.chat.AutoScope
		}
		t.chat.mu.Unlock()
	}
	return aiRiskRank(risk) <= aiRiskRank(scope)
}

// connID 是用户在这段对话里正看着的连接。
func (t *aiTurn) connID() string {
	if t.chat == nil {
		return ""
	}
	return t.chat.ConnID
}

// aiIndex 是对话清单（ai-chats/index.json）：列清单时不用把每段对话都读一遍。
type aiIndex struct {
	Chats []AIChatSummary `json:"chats"`
}

func (h *aiHub) chatDir() string { return filepath.Join(h.dir, aiChatDir) }

// aiValidID 说一个编号是不是对话的编号（12 位十六进制）：拿它拼文件名以前要看一眼。
func aiValidID(id string) bool {
	if len(id) != 12 {
		return false
	}
	for i := 0; i < len(id); i++ {
		if c := id[i]; c < '0' || c > '9' && c < 'a' || c > 'f' {
			return false
		}
	}
	return true
}

// chat 取一段对话：内存里有就用内存里的，没有从文件里读。
func (h *aiHub) chat(id string) (*aiChat, error) {
	if !aiValidID(id) {
		return nil, errors.New("这段对话的编号不对")
	}
	h.mu.Lock()
	if h.gone[id] {
		h.mu.Unlock()
		return nil, errors.New("找不到这段对话：它可能已经删了")
	}
	c := h.chats[id]
	h.mu.Unlock()
	if c != nil {
		return c, nil
	}
	data, err := os.ReadFile(filepath.Join(h.chatDir(), id+".json"))
	if err != nil {
		return nil, errors.New("找不到这段对话：它可能已经删了")
	}
	var loaded aiChat
	if json.Unmarshal(data, &loaded) != nil {
		return nil, errors.New("这段对话的记录读不出来：" + id + ".json")
	}
	h.mu.Lock()
	if h.gone[id] {
		// 读文件的那一会儿这段对话被删了：不把它放回去
		h.mu.Unlock()
		return nil, errors.New("找不到这段对话：它可能已经删了")
	}
	if c = h.chats[id]; c == nil {
		c = &loaded
		h.chats[id] = c
	}
	h.mu.Unlock()
	return c, nil
}

// setting 给出通用设置的一份拷贝。
func (h *aiHub) setting() AISettings {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.cfg.Settings
}

// model 给出新对话默认用哪个。
func (h *aiHub) model() string {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.cfg.Settings.Model
}

// loadIndex 读对话清单；清单文件没有了（或者读不出来）就扫一遍对话文件重建。
func (h *aiHub) loadIndex() {
	if data, err := os.ReadFile(filepath.Join(h.chatDir(), "index.json")); err == nil {
		var idx aiIndex
		if json.Unmarshal(data, &idx) == nil {
			h.index = idx.Chats
			return
		}
	}
	entries, err := os.ReadDir(h.chatDir())
	if err != nil {
		return
	}
	for _, e := range entries {
		id := strings.TrimSuffix(e.Name(), ".json")
		if e.IsDir() || !aiValidID(id) {
			continue
		}
		var c aiChat
		if data, err := os.ReadFile(filepath.Join(h.chatDir(), e.Name())); err == nil && json.Unmarshal(data, &c) == nil {
			h.index = append(h.index, AIChatSummary{ID: c.ID, Title: c.Title, Model: c.Model, At: c.At, Count: len(aiShown(c.Msgs))})
		}
	}
	h.sortIndex()
}

// sortIndex 按最近用过的排。调用方要已经加锁。
func (h *aiHub) sortIndex() {
	sort.Slice(h.index, func(i, j int) bool { return h.index[i].At > h.index[j].At })
}

// remember 把一段对话记进清单并写盘。还没说过话的不记。
func (h *aiHub) remember(c *aiChat) {
	c.mu.Lock()
	if len(c.Msgs) == 0 || c.gone {
		c.mu.Unlock()
		return
	}
	sum := AIChatSummary{ID: c.ID, Title: c.Title, Model: c.Model, At: c.At, Count: len(aiShown(c.Msgs))}
	c.mu.Unlock()
	h.idxMu.Lock()
	defer h.idxMu.Unlock()
	h.mu.Lock()
	if h.chats[c.ID] != c {
		// 放开对话的锁以后这段对话被删掉了：不记回清单
		h.mu.Unlock()
		return
	}
	found := false
	for i := range h.index {
		if h.index[i].ID == c.ID {
			h.index[i], found = sum, true
			break
		}
	}
	if !found {
		h.index = append(h.index, sum)
	}
	h.sortIndex()
	data, _ := json.Marshal(aiIndex{Chats: h.index})
	h.mu.Unlock()
	_ = aiWriteJSON(filepath.Join(h.chatDir(), "index.json"), json.RawMessage(data))
}

// persist 把一段对话写进文件、记进清单。还没说过话的不落盘。
func (h *aiHub) persist(c *aiChat) {
	c.mu.Lock()
	// 删除是在这把锁里打的标记：写的和删的不会交错，删掉的对话不会被收尾的这一轮写回盘里
	skip := len(c.Msgs) == 0 || c.gone
	var err error
	if !skip {
		err = aiWriteJSON(filepath.Join(h.chatDir(), c.ID+".json"), c)
	}
	c.mu.Unlock()
	if skip {
		return
	}
	h.remember(c)
	h.mu.Lock()
	if err != nil {
		h.problem = "这段对话没有存下来：" + ai.ShortErr(err)
	} else if strings.HasPrefix(h.problem, "这段对话没有存下来") {
		h.problem = ""
	}
	h.mu.Unlock()
}

// prune 把好久没用的、没在回答的对话从内存里放掉（文件里都有，要用再读）。keep 是刚用完的那一段，留着。
func (h *aiHub) prune(keep string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if len(h.chats) <= aiIdleChats {
		return
	}
	// 锁的顺序一直是先 aiHub 后对话：别处没有拿着对话的锁再来拿 aiHub 的
	type item struct {
		c  *aiChat
		at int64
		id string
	}
	var idle []item
	for id, c := range h.chats {
		if id == keep {
			continue
		}
		c.mu.Lock()
		if !c.busy {
			idle = append(idle, item{c: c, at: c.At, id: id})
		}
		c.mu.Unlock()
	}
	sort.Slice(idle, func(i, j int) bool { return idle[i].at < idle[j].at })
	for n := len(h.chats); n > aiIdleChats && len(idle) > 0; n-- {
		x := idle[0]
		idle = idle[1:]
		x.c.mu.Lock()
		if !x.c.busy {
			delete(h.chats, x.id)
		}
		x.c.mu.Unlock()
	}
}

// aiTitle 用第一句话当标题：第一行，最多 40 个字。
func aiTitle(text string) string {
	line, _, _ := strings.Cut(text, "\n")
	r := []rune(strings.TrimSpace(line))
	if len(r) > 40 {
		r = append(r[:40], '…')
	}
	return string(r)
}

// aiPrettyJSON 把参数排成看得过去的样子；不是 JSON 就原样给。
func aiPrettyJSON(raw json.RawMessage) string {
	s := strings.TrimSpace(string(raw))
	if s == "" || s == "null" || !json.Valid([]byte(s)) {
		return ai.Clip(s, 4000)
	}
	var b bytes.Buffer
	if json.Indent(&b, []byte(s), "", "  ") != nil {
		return ai.Clip(s, 4000)
	}
	return ai.Clip(b.String(), 4000)
}

// aiShown 把引擎形式的对话变成界面上看的：工具的结果（单独一条用户消息）贴回前面那张同编号的工具卡，
// 只剩工具结果的用户消息不显示。
func aiShown(msgs []ai.Msg) []AIMessage {
	out := []AIMessage{}
	for _, m := range msgs {
		shown := AIMessage{Role: m.Role, Stop: m.Stop}
		for _, b := range m.Blocks {
			switch b.Type {
			case ai.Text:
				shown.Blocks = append(shown.Blocks, AIBlock{Type: "text", Text: b.Text})
			case ai.Reasoning:
				shown.Blocks = append(shown.Blocks, AIBlock{Type: "reasoning", Text: b.Text})
			case ai.ToolUse:
				shown.Blocks = append(shown.Blocks, AIBlock{Type: "tool", ID: b.ID, Name: b.Name, Args: aiPrettyJSON(b.Input)})
			case ai.ToolResult:
				aiAttach(&out, b)
			case ai.File:
				shown.Blocks = append(shown.Blocks, AIBlock{Type: "file", Name: b.Name})
			case ai.Image:
				shown.Blocks = append(shown.Blocks, AIBlock{Type: "image", Name: b.Name, Mime: b.Mime, Data: b.Data})
			}
		}
		if len(shown.Blocks) > 0 {
			out = append(out, shown)
		}
	}
	return out
}

// aiAttach 把一个工具的结果贴到最近一条回答里同编号的工具卡上。
func aiAttach(out *[]AIMessage, r ai.Block) {
	for i := len(*out) - 1; i >= 0; i-- {
		if (*out)[i].Role != ai.RoleAssistant {
			continue
		}
		for j := range (*out)[i].Blocks {
			b := &(*out)[i].Blocks[j]
			if b.Type == "tool" && b.ID == r.ID {
				b.Result, b.IsError = r.Text, r.IsError
				break
			}
		}
		return
	}
}

// aiEmit 往界面报一件 AI 助手的事。
func (a *App) aiEmit(chat string, e AIEvent) {
	e.Chat = chat
	a.emit(aiEventName, e)
}

// ---------- 绑定给界面的 ----------

// OpenLink 用系统默认的浏览器打开回答里的一个链接。只认 http 和 https 的网址：回答是从模型来的，
// 别的协议（本地文件、自定义的协议一类的）不开。
// @param link 回答里的链接
func (a *App) OpenLink(link string) error {
	u, err := url.Parse(strings.TrimSpace(link))
	if err != nil || u.Scheme != "http" && u.Scheme != "https" || u.Host == "" {
		return errors.New("这个链接打不开：只支持 http 和 https 的网址")
	}
	if a.host == nil {
		return nil
	}
	return a.host.OpenURL(u.String())
}

// AIChats 列出对话清单，最近用过的在最上面。
func (a *App) AIChats() []AIChatSummary {
	h := a.ai
	h.wantRelease.Store(false)
	h.mu.Lock()
	defer h.mu.Unlock()
	return append([]AIChatSummary{}, h.index...)
}

// AIChatGet 取一段对话。
func (a *App) AIChatGet(id string) (AIChat, error) {
	a.ai.wantRelease.Store(false)
	c, err := a.ai.chat(id)
	if err != nil {
		return AIChat{}, err
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	out := AIChat{
		ID: c.ID, Title: c.Title, Model: c.Model, At: c.At,
		ConnID: c.ConnID, Topic: c.Topic, Msgs: aiShown(c.Msgs), In: c.In, Out: c.Out, Busy: c.busy,
		Reasoning: c.Reasoning, AutoScope: c.AutoScope, Compacted: c.SummaryUpto > 0 && c.Summary != "",
	}
	if out.AutoScope == "" {
		out.AutoScope = aiRiskLow
	}
	out.Count = len(out.Msgs)
	return out, nil
}

// AIChatNew 新开一段对话。没有说过话之前不落盘，也不进清单。
func (a *App) AIChatNew() AIChatSummary {
	h := a.ai
	h.mu.Lock()
	model, reasoning := aiNewChatDefaults(h.cfg.Settings)
	h.mu.Unlock()
	c := &aiChat{ID: aiID(), Model: model, Reasoning: reasoning, AutoScope: aiRiskLow, At: time.Now().UnixMilli()}
	h.mu.Lock()
	h.chats[c.ID] = c
	h.mu.Unlock()
	return AIChatSummary{ID: c.ID, Model: c.Model, At: c.At}
}

// AIChatDelete 删掉一段对话（正在回答的先停下来）。
func (a *App) AIChatDelete(id string) error {
	if !aiValidID(id) {
		return errors.New("这段对话的编号不对")
	}
	h := a.ai
	h.mu.Lock()
	if h.gone == nil {
		h.gone = map[string]bool{}
	}
	h.gone[id] = true
	c := h.chats[id]
	h.mu.Unlock()
	if c != nil {
		c.mu.Lock()
		c.gone = true
		c.mu.Unlock()
		c.stop()
	}
	h.idxMu.Lock()
	defer h.idxMu.Unlock()
	h.mu.Lock()
	delete(h.chats, id)
	for i, s := range h.index {
		if s.ID == id {
			h.index = append(h.index[:i], h.index[i+1:]...)
			break
		}
	}
	data, _ := json.Marshal(aiIndex{Chats: h.index})
	h.mu.Unlock()
	_ = os.Remove(filepath.Join(h.chatDir(), id+".json"))
	return aiWriteJSON(filepath.Join(h.chatDir(), "index.json"), json.RawMessage(data))
}

// AISetModel 给一段对话选用哪个模型（provider:<编号>[:<编码后的模型名>] 或 agent:<编号>[:<编码后的模型名>]），空是跟着设置里的默认。下一条起用它。
// asDefault 为真时也把它记成新对话的默认（在面板上选模型就是这样）。
func (a *App) AISetModel(chatID, model string, asDefault bool) error {
	h := a.ai
	c, err := h.chat(chatID)
	if err != nil {
		return err
	}
	model = strings.TrimSpace(model)
	next := aiParseModel(model)
	c.mu.Lock()
	prev := aiParseModel(c.Model)
	// 只有换了 agent（或者从 agent 换成供应商）才接不上原来的会话；同一个 agent 换个模型仍能接着问
	if prev.Kind == "agent" && (next.Kind != "agent" || next.ID != prev.ID) {
		c.Resume = ""
	}
	if next.Kind != "agent" && prev.Kind == "agent" {
		c.Resume = ""
	}
	c.Model = model
	c.mu.Unlock()
	// 按 agent 记住这次选的模型（选回“默认模型”时清掉）
	if next.Kind == "agent" {
		h.mu.Lock()
		if h.cfg.Settings.AgentModels == nil && next.Model != "" {
			h.cfg.Settings.AgentModels = map[string]string{}
		}
		if next.Model != "" {
			h.cfg.Settings.AgentModels[next.ID] = next.Model
		} else {
			delete(h.cfg.Settings.AgentModels, next.ID)
		}
		if err := h.saveLocked(); err != nil {
			h.mu.Unlock()
			return err
		}
		h.mu.Unlock()
	}
	h.remember(c)
	if !asDefault || model == "" {
		return nil
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.cfg.Settings.Model == model {
		return nil
	}
	h.cfg.Settings.Model = model
	return h.saveLocked()
}

// AISetReasoning 给一段对话设思考水平（default/none/minimal/low/medium/high/xhigh/max，空是默认）。下一条起用它。
func (a *App) AISetReasoning(chatID, effort string) error {
	h := a.ai
	c, err := h.chat(chatID)
	if err != nil {
		return err
	}
	effort = strings.ToLower(strings.TrimSpace(effort))
	switch effort {
	case "", "default", "none", "minimal", "low", "medium", "high", "xhigh", "max":
	default:
		return errors.New("没有这个思考水平：" + effort)
	}
	c.mu.Lock()
	c.Reasoning = effort
	model := c.Model
	c.mu.Unlock()
	// 按 agent 记住思考水平：之后选这个 agent 的新对话沿用它
	if pick := aiParseModel(model); pick.Kind == "agent" {
		h.mu.Lock()
		if h.cfg.Settings.AgentReasoning == nil && effort != "" {
			h.cfg.Settings.AgentReasoning = map[string]string{}
		}
		if effort != "" {
			h.cfg.Settings.AgentReasoning[pick.ID] = effort
		} else {
			delete(h.cfg.Settings.AgentReasoning, pick.ID)
		}
		_ = h.saveLocked()
		h.mu.Unlock()
	}
	h.persist(c)
	return nil
}

// AISetAutoScope 给一段对话设自动批准的范围：low（只读自动，改动先确认）、medium（小改动也自动）、high（大多自动）。
func (a *App) AISetAutoScope(chatID, scope string) error {
	h := a.ai
	c, err := h.chat(chatID)
	if err != nil {
		return err
	}
	scope = strings.ToLower(strings.TrimSpace(scope))
	if scope == "" {
		scope = aiRiskLow
	}
	if aiRiskRank(scope) == 0 || scope != aiRiskLow && scope != aiRiskMedium && scope != aiRiskHigh {
		return errors.New("没有这个批准范围：" + scope)
	}
	c.mu.Lock()
	c.AutoScope = scope
	c.mu.Unlock()
	h.persist(c)
	return nil
}

// AISend 在一段对话里问一句，回答在后台出，过程用 ai:event 事件报给界面。
// connID、topic 是用户问的时候正看着的连接和主题（首页上是空的），工具里的“这条连接”“这个主题”指的就是它。
// attach 是带上的附件：文本文件拼在问题后面当资料，图片作为原图发给模型。
func (a *App) AISend(chatID, text, connID, topic string, attach []AIAttach) error {
	a.ai.wantRelease.Store(false)
	text = strings.TrimSpace(text)
	if len(attach) > 8 {
		return errors.New("一条消息最多带 8 个附件")
	}
	var blocks []ai.Block
	if text != "" {
		blocks = append(blocks, ai.Block{Type: ai.Text, Text: text})
	}
	for _, at := range attach {
		at.Name = strings.TrimSpace(at.Name)
		if at.Name == "" {
			at.Name = "附件"
		}
		if at.Kind == "image" {
			if at.Data != "" {
				blocks = append(blocks, ai.Block{Type: ai.Image, Name: at.Name, Mime: at.Mime, Data: at.Data})
			}
			continue
		}
		blocks = append(blocks, ai.Block{Type: ai.File, Name: at.Name, Text: at.Text})
	}
	if len(blocks) == 0 {
		return errors.New("要说的话不能是空的")
	}
	c, err := a.ai.chat(chatID)
	if err != nil {
		return err
	}
	c.mu.Lock()
	if c.busy {
		c.mu.Unlock()
		return errors.New("它还在回答：等它说完，或者先按停止")
	}
	ctx, cancel := context.WithCancel(context.Background())
	c.busy, c.cancel = true, cancel
	c.ConnID, c.Topic = connID, topic
	base := len(aiShown(c.Msgs))
	c.Msgs = append(c.Msgs, ai.Msg{Role: ai.RoleUser, Blocks: blocks})
	if c.Title == "" {
		if text != "" {
			c.Title = aiTitle(text)
		} else {
			c.Title = ai.Clip(blocks[0].Name, 60)
		}
	}
	model := c.Model
	c.mu.Unlock()
	if model == "" {
		s := a.ai.setting()
		model = aiDefaultModelFor(s, strings.TrimSpace(s.Model))
	}
	// 一问出去就落盘、进清单：回答再长（或者停在等用户点同意）这段对话也能从“历史对话”里回到，程序关了也不丢
	a.ai.persist(c)
	go a.aiRound(c, ctx, base, model)
	return nil
}

// AIStop 停下一段对话正在给的回答：已经出来的部分留着。
func (a *App) AIStop(chatID string) {
	if c, err := a.ai.chat(chatID); err == nil {
		c.stop()
	}
}

// AIApproval 回答用户点没点同意（事件 approval 里的编号）。
func (a *App) AIApproval(id string, allow bool) {
	h := a.ai
	h.mu.Lock()
	ch := h.approvals[id]
	delete(h.approvals, id)
	h.mu.Unlock()
	if ch != nil {
		ch <- allow
	}
}

// stop 停下这段对话正在给的回答。
func (c *aiChat) stop() {
	c.mu.Lock()
	cancel := c.cancel
	c.mu.Unlock()
	if cancel != nil {
		cancel()
	}
}

// ---------- 一轮提问 ----------

// aiRound 跑完一轮提问（在它自己的协程里）：结束时把对话写盘、报 done。
// base 是用户这一句在对话里的序号，model 是 provider:<编号>[:<模型名>] 或 agent:<编号>。
func (a *App) aiRound(c *aiChat, ctx context.Context, base int, model string) {
	var text string
	stopped := false
	defer func() {
		if r := recover(); r != nil {
			text, stopped = fmt.Sprintf("回答的时候出错了：%v", r), false
		}
		c.mu.Lock()
		c.busy, c.cancel = false, nil
		c.At = time.Now().UnixMilli()
		c.mu.Unlock()
		a.ai.persist(c)
		a.ai.prune(c.ID)
		a.aiEmit(c.ID, AIEvent{Kind: aiEvDone, Text: text, Stopped: stopped})
		// 面板已经关了的话，这一轮收尾时把外部 MCP 的连接和缓存放掉
		a.ai.releaseIdle()
		// 第一轮正常答完以后，趁后台用模型起一个短标题（起过的、用户改过标题的会自动跳过）
		if text == "" && !stopped {
			go a.aiAutoTitle(c)
		}
	}()
	pick := aiParseModel(model)
	var err error
	switch pick.Kind {
	case "provider":
		err = a.aiRunProvider(c, ctx, pick.ID, pick.Model, base)
	case "agent":
		err = a.aiRunAgent(c, ctx, pick.ID, pick.Model, base)
	default:
		err = errors.New("还没有选模型：点上面的模型选一个；一个都没有的话，到 AI 助手的设置里添加供应商或者本地 agent")
	}
	stopped = errors.Is(err, context.Canceled)
	if err != nil && !stopped {
		text = ai.ShortErr(err)
	}
}

// AIRelease 界面关掉 AI 助手面板时调用：AI 工具用到的概率小，不用的时候不常驻内存。
// 把外部 MCP 服务的连接和工具、技能清单缓存、读进内存的对话都放掉；下次打开或提问时再从配置和文件里恢复、重新连。
// 有一轮还在回答（或者等着用户点同意）时先不硬放，等这一轮收尾再放（aiRound 的收尾里调 releaseIdle）。
func (a *App) AIRelease() {
	a.ai.wantRelease.Store(true)
	a.ai.releaseIdle()
}

// releaseIdle 放掉不用的 AI 工具和缓存：没有对话在回答时才放；界面还开着（又调了 AIChats/AIChatGet/AISend）就不放。
func (h *aiHub) releaseIdle() {
	if !h.wantRelease.Load() {
		return
	}
	// 锁的顺序一直是先 aiHub 后对话。有对话在忙：外部 MCP 的工具这一轮还要用，等收尾时再来放
	h.mu.Lock()
	var drop []string
	for id, c := range h.chats {
		c.mu.Lock()
		busy, empty := c.busy, len(c.Msgs) == 0
		c.mu.Unlock()
		if busy {
			h.mu.Unlock()
			return
		}
		// 说过的对话都写过盘了，读过的放掉（要用时 chat() 从文件里重新读）；空白会话还没落盘，留着
		if !empty {
			drop = append(drop, id)
		}
	}
	h.wantRelease.Store(false)
	for _, id := range drop {
		delete(h.chats, id)
	}
	h.mu.Unlock()
	// 技能清单下次用到时重新扫
	h.skillsMu.Lock()
	h.skills = nil
	h.skillsAt = time.Time{}
	h.skillsDirty = true
	h.skillsMu.Unlock()
	// 外部 MCP 服务的连接和工具：断开，下一轮提问时 mcpTools 会按当前配置重新连
	h.mcpMu.Lock()
	if !h.closed && h.mcp != nil {
		h.mcp.close()
		h.mcp = nil
	}
	h.mcpMu.Unlock()
}

// shutdown 收摊：停下正在给的回答、等用户点同意的、外部 MCP 服务的连接和工具服务。
func (h *aiHub) shutdown() {
	h.mu.Lock()
	chats := make([]*aiChat, 0, len(h.chats))
	for _, c := range h.chats {
		chats = append(chats, c)
	}
	for id, ch := range h.approvals {
		delete(h.approvals, id)
		ch <- false
	}
	h.mu.Unlock()
	for _, c := range chats {
		c.stop()
	}
	// 停下的那几轮要把已经出来的部分写完盘：等一小会儿，别让关程序的时候把说了一半的回答丢了
	for deadline := time.Now().Add(2 * time.Second); time.Now().Before(deadline); {
		busy := false
		for _, c := range chats {
			c.mu.Lock()
			busy = busy || c.busy
			c.mu.Unlock()
		}
		if !busy {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	// 先取消再拿锁：外部 MCP 的连接挂在这个 ctx 上，拿锁只是一瞬间的事（重连本身在后台协程里，不占锁）。
	// 程序要退出了：后台还在连的那一批连完也不留
	h.ctxCancel()
	h.mcpMu.Lock()
	h.closed = true
	if h.mcp != nil {
		h.mcp.close()
		h.mcp = nil
	}
	h.mcpMu.Unlock()
	h.releaseServer(true)
}

// aiSystem 给出问供应商时用的系统提示：内置的说明、用户现在看着哪条连接的哪个主题、用户另外写的要求。
func (a *App) aiSystem(c *aiChat) string {
	var b strings.Builder
	b.WriteString("你是 MsgClient 里的 AI 助手。MsgClient 是一个多协议的消息客户端（MQTT、Kafka、Redis 等），用户用它收发消息；" +
		"你帮他看懂收到的消息、查主题和翻译规范、分析问题，必要的时候发布消息或者调整订阅。\n")
	b.WriteString("规矩：\n" +
		"- 用户用什么语言问就用什么语言回答（平时是中文），直接给结论，不要啰嗦。\n" +
		"- 讲一条消息的含义以翻译规范为准（translate、spec_search）；规范里没有的字段，要说明是你的推测。\n" +
		"- 不编造没有看到的消息和字段：没看到就说没看到。\n" +
		"- 发消息、订阅、打开连接以前先说清楚要做什么；默认会先问用户同不同意（用户调高批准范围时可能自动执行），被拒绝了就不要再试。\n")
	fmt.Fprintf(&b, "现在的时间：%s。\n", time.Now().Format("2006-01-02 15:04:05"))
	if c.ConnID != "" {
		for _, x := range a.ListConnections() {
			if x.ID != c.ConnID {
				continue
			}
			fmt.Fprintf(&b, "用户现在正看着连接「%s」（%s，%s）", x.Name, x.Protocol, a.SessionState(x.ID).State)
			if c.Topic != "" {
				fmt.Fprintf(&b, "下的主题「%s」", c.Topic)
			}
			b.WriteString("。不另外说明时，“这条连接”“这个主题”指的就是它。\n")
		}
	}
	if extra := a.ai.setting().System; extra != "" {
		b.WriteString("\n用户另外的要求：\n" + extra + "\n")
	}
	b.WriteString(a.ai.skillsIndexText())
	c.mu.Lock()
	var lastText string
	if n := len(c.Msgs); n > 0 {
		lastText = c.Msgs[n-1].Plain()
	}
	c.mu.Unlock()
	b.WriteString(a.ai.skillsMatchedText(lastText))
	return b.String()
}

// approve 把一件要用户点同意的事报给界面，等他点（最多 aiApprovalWait）。id 是对应的工具卡的编号（可以是空的）。
// risk 是这件事的风险档次：在这次对话选的批准范围里就自动放行，不问用户。回来 true 是同意了。
func (t *aiTurn) approve(id, text, risk string) (bool, error) {
	if t.allowed(risk) {
		return true, nil
	}
	call := id
	if call == "" {
		call = aiID()
	}
	chatID := ""
	if t.chat != nil {
		chatID = t.chat.ID
	}
	// 报给界面的编号里带上对话：两个对话同时等用户点同意时，模型给的编号会撞（有的供应商不给编号，编出来都是 call_0），
	// 撞了的话点的同意会放到另一段对话上去。找工具卡还是用模型给的那个。
	id = chatID + "/" + call
	h := t.app.ai
	ch := make(chan bool, 1)
	h.mu.Lock()
	h.approvals[id] = ch
	h.mu.Unlock()
	msg, index := t.card(call)
	t.app.aiEmit(chatID, AIEvent{Kind: aiEvApproval, Approval: id, Msg: msg, Index: index, Text: text})
	var ok, timedOut bool
	timer := time.NewTimer(aiApprovalWait)
	defer timer.Stop()
	select {
	case ok = <-ch:
	case <-timer.C:
		timedOut = true
	case <-t.ctx.Done():
	}
	h.mu.Lock()
	delete(h.approvals, id)
	h.mu.Unlock()
	t.app.aiEmit(chatID, AIEvent{Kind: aiEvApprovalEnd, Approval: id, Msg: msg, Index: index, OK: ok})
	switch {
	case ok:
		return true, nil
	case t.ctx.Err() != nil:
		return false, t.ctx.Err()
	case timedOut:
		return false, errors.New("等了 5 分钟没有人点同意：这次操作没有做")
	}
	return false, errors.New("用户没有同意这次操作：不要再试，先问他想怎么做")
}

// card 给出一张工具卡在对话里的位置（哪条消息、第几块）；找不到是 -1。
func (t *aiTurn) card(id string) (msg, index int) {
	if t.live == nil {
		return -1, -1
	}
	t.live.mu.Lock()
	defer t.live.mu.Unlock()
	for i := range t.live.blocks {
		if t.live.blocks[i].Type == "tool" && t.live.blocks[i].ID == id {
			return t.live.base + 1 + t.live.turn, i
		}
	}
	return t.live.base + 1 + t.live.turn, -1
}

// aiLive 跟着供应商的回答走：现在是第几条消息、流出来的内容怎么编号，事件按它编址。
type aiLive struct {
	app    *App
	chat   string
	base   int       // 这一轮用户那句在对话里的序号
	turn   int       // 模型这是第几次回答（工具用完还要再问一次）；第一次以前是 -1
	kind   string    // 现在流出来的是文字还是思考
	index  int       // 现在流的是这一条里的第几块
	blocks []AIBlock // 这一条收完以后的样子：工具卡按它找序号
	mu     sync.Mutex
}

// emit 报一件事；msg 按现在的 turn 算。调用方要已经加锁。
func (l *aiLive) emit(kind string, index int, text string, block *AIBlock, message *AIMessage) {
	l.app.emit(aiEventName, AIEvent{
		Chat: l.chat, Kind: kind, Msg: l.base + 1 + l.turn, Index: index, Text: text, Block: block, Message: message,
	})
}

// begin 模型开始一条新的回答。
func (l *aiLive) begin() {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.turn++
	l.kind, l.index, l.blocks = "", 0, nil
	l.emit(aiEvStart, 0, "", nil, nil)
}

// delta 流出来几个字：文字和思考换了一种就换一块。
func (l *aiLive) delta(kind, text string) {
	if text == "" {
		return
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if kind != l.kind {
		l.kind, l.index = kind, l.index+1
	}
	l.emit(kind, l.index-1, text, nil, nil)
}

// finish 这一条收完了：给出它的全貌，界面拿它盖掉流出来的那一截。
func (l *aiLive) finish(out ai.Msg) {
	shown := aiShown([]ai.Msg{out})
	if len(shown) == 0 {
		return
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	l.blocks = shown[0].Blocks
	l.emit(aiEvSync, 0, "", nil, &shown[0])
}

// tool 一个工具开始用了，或者用完了（done：result 是结果）。
func (l *aiLive) tool(call ai.Block, done bool, result string, failed bool) {
	l.mu.Lock()
	defer l.mu.Unlock()
	i := -1
	for j := range l.blocks {
		if l.blocks[j].Type == "tool" && l.blocks[j].ID == call.ID {
			i = j
			break
		}
	}
	b := AIBlock{Type: "tool", ID: call.ID, Name: call.Name, Args: aiPrettyJSON(call.Input)}
	if i >= 0 {
		b = l.blocks[i]
	} else {
		i = len(l.blocks)
		l.blocks = append(l.blocks, b)
	}
	kind := aiEvTool
	if done {
		kind, b.Result, b.IsError = aiEvToolEnd, result, failed
	}
	l.emit(kind, i, "", &b, nil)
}

// aiTrace 包在供应商接口的外面：每一次请求算一条新的回答，开始、流出来的字和用量从这里报给界面。
type aiTrace struct {
	ai.Backend
	live *aiLive
}

func (b *aiTrace) Stream(ctx context.Context, req ai.Request, emit ai.Emit) (ai.Msg, ai.Usage, error) {
	live := b.live
	live.begin()
	// 流出来的字一边交给引擎拼它那一份，一边报给界面（不然界面要等这一条收完才看到）
	out, use, err := b.Backend.Stream(ctx, req, func(kind, text string) {
		live.delta(kind, text)
		emit(kind, text)
	})
	// 出错时已经收到的部分也留在 out 里：照常给界面一个全貌
	live.finish(out)
	live.mu.Lock()
	// 用量只报一次：先报一次 0 再报真的，界面上的用量会闪一下
	live.app.emit(aiEventName, AIEvent{Chat: live.chat, Kind: aiEvUsage, Msg: live.base + 1 + live.turn, In: use.In, Out: use.Out})
	live.mu.Unlock()
	return out, use, err
}

// aiRunProvider 用一个供应商的模型回答这一轮：工具（内置的、外部 MCP 服务的）由这里执行。
// model 是会话里选的具体模型，空的话用供应商自己配置的默认模型。
func (a *App) aiRunProvider(c *aiChat, ctx context.Context, id, model string, base int) error {
	h := a.ai
	h.mu.Lock()
	var p AIProvider
	for _, x := range h.cfg.Providers {
		if x.ID == id {
			p = x
		}
	}
	set := h.cfg.Settings
	h.mu.Unlock()
	if p.ID == "" {
		return errors.New("这个供应商已经删了：换一个模型，或者到 AI 助手的设置里重新添加")
	}
	modelName := strings.TrimSpace(model)
	if modelName == "" {
		modelName = strings.TrimSpace(p.Model)
	}
	if modelName == "" {
		return errors.New("供应商「" + p.Name + "」还没有选模型：到 AI 助手的设置里选一个")
	}
	extra := map[string]any{}
	if p.Extra != "" {
		_ = json.Unmarshal([]byte(p.Extra), &extra)
	}
	tools, ro, notes := h.mcpTools(ctx)
	for _, n := range notes {
		a.aiEmit(c.ID, AIEvent{Kind: aiEvNotice, Text: n})
	}
	tools = append(aiBuiltinTools(true), tools...)

	// 上下文窗口设了、而且这一轮已经用了八成以上：先把较早的对话压成摘要再发
	c.mu.Lock()
	msgs, summary, upto := c.Msgs, c.Summary, c.SummaryUpto
	c.mu.Unlock()
	win := p.ContextWindow
	if win <= 0 {
		win = aiGuessContextWindow(modelName)
	}
	if win > 0 && len(msgs) > 4 && aiEstimateTokens(msgs) > int(float64(win)*0.8) {
		if said, err := a.compactChat(c, p.ID, modelName, true); err == nil && said != "" {
			a.aiEmit(c.ID, AIEvent{Kind: aiEvNotice, Text: "上下文太长，已经自动压缩：" + said})
			c.mu.Lock()
			msgs, summary, upto = c.Msgs, c.Summary, c.SummaryUpto
			c.mu.Unlock()
		}
	}

	system := a.aiSystem(c)
	inputMsgs := msgs
	if summary != "" && upto > 0 && upto <= len(msgs) {
		system += "\n\n之前对话的摘要（较早的内容已经压缩成下面的要点，原文略去）：\n" + summary
		inputMsgs = append([]ai.Msg(nil), msgs[upto:]...)
	}
	client := newProviderHTTPClient(p.SkipTLSVerify)
	key, headers := a.store.aiKey(p.ID), aiKV(p.Headers)
	backend := aiProviderBackend(p, client, key, headers)
	live := &aiLive{app: a, chat: c.ID, base: base, turn: -1}
	t := &aiTurn{app: a, chat: c, ctx: ctx, live: live}

	// 隐私脱敏：发给模型的是替换过占位符的一份；工具调用前再还原、结果再替换
	red := h.chatRedactor(c, set)
	if red != nil {
		system = red.redact(system)
		inputMsgs = red.redactMsgs(inputMsgs)
	}
	reasoning := ""
	c.mu.Lock()
	reasoning = c.Reasoning
	c.mu.Unlock()
	if reasoning == "" {
		reasoning = p.Reasoning
	}
	reasoning = aiClampReasoning(modelName, reasoning)
	eng := &ai.Engine{
		Backend: &aiTrace{Backend: backend, live: live}, Model: modelName, System: system, Tools: tools,
		MaxTok: p.MaxTokens, Temp: p.Temperature, Reasoning: reasoning, Extra: extra,
		OnTool: func(call ai.Block) {
			if red != nil {
				call.Input = red.restoreJSON(call.Input)
			}
			live.tool(call, false, "", false)
		},
		OnDone: func(call ai.Block, result string, err error, _ int64) {
			if red != nil {
				call.Input = red.restoreJSON(call.Input)
				result = red.restore(result)
			}
			live.tool(call, true, result, err != nil)
		},
	}
	eng.Call = ai.CallerFunc(func(ctx context.Context, call ai.Block) (string, error) {
		if red != nil {
			call.Input = red.restoreJSON(call.Input)
		}
		var text string
		var err error
		if !strings.HasPrefix(call.Name, "mcp__") {
			text, err = a.aiCallBuiltin(t, call)
		} else {
			if !ro[call.Name] {
				// 外部服务没有标“只读”的工具：它会做什么这里不知道，先问用户
				ok, aerr := t.approve(call.ID, "运行外部工具 "+call.Name+"："+ai.Clip(aiPrettyJSON(call.Input), 300), aiRiskHigh)
				if aerr != nil {
					return "", aerr
				}
				if !ok {
					return "", errors.New("用户没有同意运行这个工具：不要再试，先问他想怎么做")
				}
			}
			text, err = h.callMcp(ctx, call.Name, call.Input)
		}
		if err != nil {
			return "", err
		}
		if red != nil {
			text = red.redact(text)
		}
		return text, nil
	})
	reqLen := len(inputMsgs)
	got, use, err := eng.Run(ctx, inputMsgs)
	newTail := []ai.Msg(nil)
	if len(got) > reqLen {
		newTail = got[reqLen:]
	}
	if red != nil {
		for i := range newTail {
			newTail[i] = red.restoreMsg(newTail[i])
		}
	}
	c.mu.Lock()
	c.Msgs = append(c.Msgs, newTail...)
	c.In, c.Out = use.In, use.Out
	c.mu.Unlock()
	return err
}

// aiProviderBackend 按供应商的类型和接口格式建一个协议后端。
// @param p 供应商配置（用它的类型、地址和接口格式）
// @param client 已经按是否跳过 TLS 设好的 HTTP 客户端
// @param key 系统钥匙串里的 API 密钥
// @param headers 另外要带的请求头
// @return 协议后端
func aiProviderBackend(p AIProvider, client *http.Client, key string, headers []ai.KV) ai.Backend {
	switch p.Kind {
	case ai.KindAnthropic:
		return ai.NewAnthropic(client, p.BaseURL, key, headers)
	case ai.KindGemini:
		return ai.NewGemini(client, p.BaseURL, key, headers)
	}
	if p.OpenAIAPI == "responses" {
		return ai.NewOpenAIResponses(client, p.BaseURL, key, headers)
	}
	return ai.NewOpenAI(client, p.BaseURL, key, headers)
}

// aiRunAgent 用一个本地 agent 回答这一轮。这里的工具（连接、主题、消息）通过 mcp-stdio 桥交给它用。
// model 是这段对话里另选的模型，空着就用 agent 设置里的默认模型。
func (a *App) aiRunAgent(c *aiChat, ctx context.Context, id, model string, base int) error {
	h := a.ai
	h.mu.Lock()
	var ag AIAgent
	for _, x := range h.cfg.Agents {
		if x.ID == id {
			ag = x
		}
	}
	extra := h.cfg.Settings.System
	set := h.cfg.Settings
	h.mu.Unlock()
	if ag.ID == "" {
		return errors.New("这个本地 agent 已经删了：换一个，或者到 AI 助手的设置里重新添加")
	}
	if ag.Disabled {
		return errors.New("这个本地 agent 已经停用：到 AI 助手的设置里启用，或者换一个模型")
	}
	// 本地 agent 用这里的消息靠的是工具服务：借一下（设置里没开着就临时起一个，用完就停）
	var mcp *ai.MCPEntry
	if _, err := h.ensureServer(false); err != nil {
		a.aiEmit(c.ID, AIEvent{Kind: aiEvNotice, Text: "这里的消息交给本地 agent 用不上（" + ai.ShortErr(err) + "），它只能凭自己的本事回答"})
	} else {
		defer h.releaseServer(false)
		if exe, err := os.Executable(); err == nil {
			// 工具服务里登记的内置工具都允许它用；写操作由工具服务按这段对话的批准范围确认
			names := make([]string, 0, len(aiTools))
			for _, t := range aiBuiltinTools(true) {
				names = append(names, t.Name)
			}
			// 带上对话编号：桥把它放进请求头，工具服务里改动现场的工具就按这段对话的批准范围确认
			mcp = &ai.MCPEntry{Command: exe, Args: []string{aiMCPCommand}, Tools: names, Env: []string{
				"MSGCLIENT_DATA=" + a.dirs.Root,
				aiChatEnv + "=" + c.ID,
			}}
		}
	}
	// 工作目录单独给一个：agent 要写文件就写在这里，不弄乱别的目录
	work := filepath.Join(a.dirs.Root, aiWorkDir)
	_ = os.MkdirAll(work, 0o755)
	c.mu.Lock()
	text, resume, chatModel, reasoning := c.Msgs[len(c.Msgs)-1].Plain(), c.Resume, c.Model, c.Reasoning
	c.mu.Unlock()
	useModel := ag.Model
	if model != "" {
		useModel = model
	}
	live := &aiAgentLive{app: a, chat: c.ID, msg: base + 1}
	red := h.chatRedactor(c, set)
	prompt := a.aiAgentPrompt(c, ag, text, resume, extra)
	if red != nil {
		prompt = red.redact(prompt)
	}
	res, err := ai.RunAgent(ctx, ai.Agent{
		Kind: ag.Kind, Model: useModel, Prompt: prompt, Resume: resume,
		Reasoning: reasoning, Dir: work, MCP: mcp, Strict: ag.Strict, Sandbox: ag.Sandbox,
		Command: aiAgentCommand(ag), Env: aiAgentEnv(ag),
	}, live.event)
	outMsgs := live.messages(err != nil)
	if red != nil {
		for i := range outMsgs {
			outMsgs[i] = red.restoreMsg(outMsgs[i])
		}
	}
	c.mu.Lock()
	// 这一轮跑着的时候用户换了模型，会话已经被清掉：旧 agent 的会话不写回来（下一个 agent 用不上，还可能串）
	if res.Session != "" && c.Model == chatModel && c.Resume == resume {
		c.Resume = res.Session
	}
	c.In, c.Out = res.Usage.In, res.Usage.Out
	c.Msgs = append(c.Msgs, outMsgs...)
	c.mu.Unlock()
	return err
}

// aiAgentCommand 给出启动一个本地 agent 的命令：自定义的是命令加参数，其余三种是程序（自己装的位置）加另外的参数。
func aiAgentCommand(ag AIAgent) []string {
	if ag.Kind == "custom" {
		return append([]string{ag.Program}, ag.Args...)
	}
	if ag.Program == "" || ag.Program == ag.Kind {
		if len(ag.Args) == 0 {
			return nil
		}
		return append([]string{ag.Kind}, ag.Args...)
	}
	return append([]string{ag.Program}, ag.Args...)
}

// aiAgentPrompt 给出这一轮交给本地 agent 的话。第一轮（或者接不上上一段的 gemini、或者刚换了 agent）在前面带上背景：
// 它运行在哪里、能看哪些消息、用户另外的要求、之前压缩过的摘要和最近几轮对话；其它 agent 接上自己的会话就不重复捎带。
func (a *App) aiAgentPrompt(c *aiChat, ag AIAgent, text, resume, extra string) string {
	if ag.Kind == "custom" {
		return text
	}
	c.mu.Lock()
	msgs := append([]ai.Msg(nil), c.Msgs...)
	summary, upto := c.Summary, c.SummaryUpto
	c.mu.Unlock()
	var b strings.Builder
	fresh := resume == "" || ag.Kind == "gemini"
	if fresh {
		b.WriteString("你现在运行在 MsgClient（一个多协议消息客户端）的 AI 助手里。这里的连接上收到的消息可以用 msgclient 的 MCP 工具看" +
			"（list_connections、list_topics、recent_messages、message_detail、translate、spec_search）；打开连接、订阅、发消息也能用" +
			"（open_connection、subscribe、publish_message），改动类操作会按批准范围请用户确认或自动执行，被拒绝了就不要再试。回答用中文，直接给结论。\n")
		if c.ConnID != "" {
			for _, x := range a.ListConnections() {
				if x.ID == c.ConnID {
					fmt.Fprintf(&b, "用户现在正看着连接「%s」", x.Name)
					if c.Topic != "" {
						fmt.Fprintf(&b, "下的主题「%s」", c.Topic)
					}
					b.WriteString("。\n")
				}
			}
		}
		if extra != "" {
			b.WriteString("用户另外的要求：\n" + extra + "\n")
		}
		if summary != "" {
			b.WriteString("\n之前对话的摘要（较早的内容已经压缩成要点）：\n" + summary + "\n")
		}
	}
	b.WriteString(a.ai.skillsIndexText())
	b.WriteString(a.ai.skillsMatchedText(text))
	if fresh && len(msgs) > 1 {
		// 只要最近的几轮：从后往前凑到 8000 字节；压缩过就从摘要之后的消息里取
		start := 0
		if upto > 0 && upto < len(msgs) {
			start = upto
		}
		var lines []string
		size := 0
		for i := len(msgs) - 2; i >= start && i >= len(msgs)-13 && size < 8000; i-- {
			who := "助手"
			if msgs[i].Role == ai.RoleUser {
				who = "用户"
			}
			line := who + "：" + ai.Clip(aiBlocksText(msgs[i]), 3000)
			size += len(line)
			lines = append([]string{line}, lines...)
		}
		if len(lines) > 0 {
			b.WriteString("\n前面已经聊过的（从旧到新）：\n" + strings.Join(lines, "\n") + "\n")
		}
	}
	if b.Len() > 0 {
		b.WriteString("\n用户这一句：\n")
	}
	b.WriteString(text)
	return b.String()
}

// aiBlocksText 拼出一条消息里的文字和思考以外的内容（工具的结果也算），给“前面聊过什么”用。
func aiBlocksText(m ai.Msg) string {
	var parts []string
	for _, b := range m.Blocks {
		if b.Type == ai.Text {
			parts = append(parts, b.Text)
		}
	}
	return strings.Join(parts, "\n")
}

// aiAgentLive 跟着本地 agent 的输出走：它报出来的事一件一件变成界面上的一条回答。
type aiAgentLive struct {
	app    *App
	chat   string
	msg    int // 这一条回答在对话里的序号
	mu     sync.Mutex
	kind   string    // 上一块是文字还是思考：同一种接着往下写
	blocks []AIBlock // 这一条回答里的块
	got    []bool    // 和 blocks 对齐：这张工具卡拿到结果了没有（结果本身可以是空的）
}

func (l *aiAgentLive) emit(kind string, index int, text string, block *AIBlock) {
	l.app.emit(aiEventName, AIEvent{Chat: l.chat, Kind: kind, Msg: l.msg, Index: index, Text: text, Block: block})
}

// event 处理本地 agent 报出来的一件事。
func (l *aiAgentLive) event(ev ai.AgentEvent) {
	l.mu.Lock()
	defer l.mu.Unlock()
	switch ev.Type {
	case ai.EvText, ai.EvReason:
		if ev.Text == "" {
			return
		}
		kind := aiEvText
		if ev.Type == ai.EvReason {
			kind = aiEvReason
		}
		if n := len(l.blocks); n > 0 && l.kind == kind {
			// 同一种内容接着写：上一段不是换行结尾的，中间空一行
			b := &l.blocks[n-1]
			sep := ""
			if b.Text != "" && !strings.HasSuffix(b.Text, "\n") && !strings.HasPrefix(ev.Text, "\n") {
				sep = "\n\n"
			}
			b.Text += sep + ev.Text
			l.emit(kind, n-1, sep+ev.Text, nil)
			return
		}
		// got 和 blocks 一条对一条：文字和思考的块也占一格（用不着，但序号要对得上）
		l.blocks = append(l.blocks, AIBlock{Type: kind, Text: ev.Text})
		l.got = append(l.got, false)
		l.kind = kind
		l.emit(kind, len(l.blocks)-1, ev.Text, nil)
	case ai.EvTool:
		b := AIBlock{Type: "tool", ID: ev.ID, Name: ev.Name, Args: ev.Args}
		l.blocks = append(l.blocks, b)
		l.got = append(l.got, false)
		l.kind = "tool"
		l.emit(aiEvTool, len(l.blocks)-1, "", &b)
	case ai.EvToolEnd:
		// 结果贴回那张卡：按编号找，没有编号的找最近一张同名、还没结果的
		for i := len(l.blocks) - 1; i >= 0; i-- {
			b := &l.blocks[i]
			if b.Type != "tool" || l.got[i] {
				continue
			}
			if ev.ID != "" && b.ID != ev.ID || ev.ID == "" && ev.Name != "" && b.Name != ev.Name {
				continue
			}
			b.Result, b.IsError = ev.Text, ev.IsError
			l.got[i] = true
			card := *b
			l.emit(aiEvToolEnd, i, "", &card)
			return
		}
	case ai.EvUsage:
		l.app.emit(aiEventName, AIEvent{Chat: l.chat, Kind: aiEvUsage, Msg: l.msg, In: ev.In, Out: ev.Out})
	}
}

// messages 把这一条回答变成引擎形式的消息（用完的卡的结果另成一条用户的），interrupted 为真是被停下了：
// 没拿到结果的工具卡记上一句。
func (l *aiAgentLive) messages(interrupted bool) []ai.Msg {
	l.mu.Lock()
	defer l.mu.Unlock()
	if len(l.blocks) == 0 {
		return nil
	}
	out := ai.Msg{Role: ai.RoleAssistant, Stop: "end"}
	var results []ai.Block
	for i := range l.blocks {
		b := &l.blocks[i]
		switch b.Type {
		case aiEvText:
			out.Blocks = append(out.Blocks, ai.Block{Type: ai.Text, Text: b.Text})
		case aiEvReason:
			out.Blocks = append(out.Blocks, ai.Block{Type: ai.Reasoning, Text: b.Text})
		default:
			in := json.RawMessage(b.Args)
			if s := strings.TrimSpace(b.Args); s == "" || !json.Valid([]byte(s)) {
				in, _ = json.Marshal(s)
			}
			out.Blocks = append(out.Blocks, ai.Block{Type: ai.ToolUse, ID: b.ID, Name: b.Name, Input: in})
			if !l.got[i] && b.Result == "" {
				// 没拿到结果的卡记上一句（被停下了，或者它自己结束时没给）
				b.Result = "（没有拿到结果）"
				if interrupted {
					b.Result = "（没有拿到结果：这一轮被停下了）"
				}
			}
			// 每张卡都配一条结果：界面靠它把结果贴回卡上，换成供应商接着聊时工具调用和结果也必须成对
			results = append(results, ai.Block{Type: ai.ToolResult, ID: b.ID, Name: b.Name, Text: b.Result, IsError: b.IsError})
		}
	}
	if len(results) == 0 {
		return []ai.Msg{out}
	}
	return []ai.Msg{out, {Role: ai.RoleUser, Blocks: results}}
}
