package app

// AI 助手能交给模型的内置工具：看连接、主题、消息和翻译规范，以及会改动现场的打开连接、订阅、发消息。
// 会改动现场的工具运行之前要用户点同意（aiTurn.approve）。

import (
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/wangli-dev/MsgClient/internal/ai"
	"github.com/wangli-dev/MsgClient/internal/core"
)

// aiTool 是一个内置工具。
type aiTool struct {
	Name     string
	Desc     string
	Args     map[string]any
	Required []string
	// Writes 说它会不会改动现场（发消息、改订阅、打开连接）：这样的工具运行之前要用户点同意
	Writes bool
	// Risk 是风险档次（low/medium/high）：不超过对话上选的自动批准范围就不问用户
	Risk    string
	Summary func(t *aiTurn, in map[string]any) string
	Run     func(a *App, t *aiTurn, in map[string]any) (any, error)
}

// aiTools 是内置工具的清单，顺序就是交给模型的顺序。
var aiTools = []aiTool{
	{
		Name: "list_connections",
		Desc: "列出这个客户端里所有的连接：名字、编号、协议和现在的状态。看消息之前先用它知道有哪些连接。",
		Args: map[string]any{},
		Run:  toolListConnections,
	},
	{
		Name: "list_topics",
		Desc: "列出一条连接上收到过消息的主题，带条数和最近一条消息的时间；翻译规范里起过中文名的也带上。",
		Args: map[string]any{
			"conn":   aiArgSchema("string", "连接的名字或编号；不填就是用户现在正看着的那条"),
			"filter": aiArgSchema("string", "主题的过滤：可以写 MQTT 的通配符（+、#），没有通配符时按包含的文字找；不填是全部"),
			"limit":  aiArgSchema("integer", "最多返回几条，默认 100，最多 1000"),
		},
		Run: toolListTopics,
	},
	{
		Name: "recent_messages",
		Desc: "看一条连接上最近的几条消息（从新到旧），每条只带前面一段内容。看内容之前先 list_topics，把主题写准。",
		Args: map[string]any{
			"conn":  aiArgSchema("string", "连接的名字或编号；不填就是用户现在正看着的那条"),
			"topic": aiArgSchema("string", "主题，可以写通配符（+、#）；不填是用户正看着的主题，也没有就是全部"),
			"limit": aiArgSchema("integer", "最多返回几条，默认 20，最多 200"),
			"grep":  aiArgSchema("string", "只看内容里有这段文字的消息，不区分英文字母大小写"),
		},
		Run: toolRecentMessages,
	},
	{
		Name: "message_detail",
		Desc: "看一条消息的完整内容（recent_messages 里每条只带前面一段，要看全的用这个）。",
		Args: map[string]any{
			"conn": aiArgSchema("string", "连接的名字或编号；不填就是用户现在正看着的那条"),
			"seq":  aiArgSchema("integer", "消息的流水号"),
		},
		Required: []string{"seq"},
		Run:      toolMessageDetail,
	},
	{
		Name: "translate",
		Desc: "按翻译规范讲一条消息是什么意思：每个字段的路径、中文名、原值和翻译后的含义；规范里写了说明的字段也列出来。",
		Args: map[string]any{
			"conn":    aiArgSchema("string", "连接的名字或编号；不填就是用户现在正看着的那条"),
			"seq":     aiArgSchema("integer", "消息的流水号（讲历史里的某一条时用它）"),
			"topic":   aiArgSchema("string", "消息的主题（自己给内容时和 payload 一起写）"),
			"payload": aiArgSchema("string", "消息的内容（自己给内容时和 topic 一起写）"),
		},
		Run: toolTranslate,
	},
	{
		Name: "spec_search",
		Desc: "在翻译规范库里找东西：主题范围、字段名、字段的说明、取值和译文中含有这段文字的都找出来。",
		Args: map[string]any{
			"query": aiArgSchema("string", "要找的文字，几个词用空格隔开时都要含有"),
			"limit": aiArgSchema("integer", "最多返回几条，默认 40，最多 200"),
		},
		Required: []string{"query"},
		Run:      toolSpecSearch,
	},
	{
		Name:     "open_connection",
		Desc:     "打开一条连接（它现在是断开的）。要订阅主题、发消息之前先打开连接。",
		Writes:   true,
		Risk:     aiRiskMedium,
		Args:     map[string]any{"conn": aiArgSchema("string", "连接的名字或编号")},
		Required: []string{"conn"},
		Summary:  func(t *aiTurn, in map[string]any) string { return "打开连接 " + aiWhom(t, in) },
		Run:      toolOpenConnection,
	},
	{
		Name:   "subscribe",
		Desc:   "给一条连接加一个订阅（MQTT 的主题过滤器）。",
		Writes: true,
		Risk:   aiRiskMedium,
		Args: map[string]any{
			"conn":   aiArgSchema("string", "连接的名字或编号"),
			"filter": aiArgSchema("string", "主题过滤器，可以写通配符（+、#）"),
			"qos":    aiArgSchema("integer", "服务等级 0、1、2，默认 0"),
		},
		Required: []string{"conn", "filter"},
		Summary: func(t *aiTurn, in map[string]any) string {
			return "在 " + aiWhom(t, in) + " 上订阅 " + aiArgStr(in, "filter")
		},
		Run: toolSubscribe,
	},
	{
		Name:   "publish_message",
		Desc:   "发一条消息。会真的发到服务器上，用户会先看到要发的内容、由他决定同不同意。",
		Writes: true,
		Risk:   aiRiskHigh,
		Args: map[string]any{
			"conn":    aiArgSchema("string", "连接的名字或编号"),
			"topic":   aiArgSchema("string", "发到哪个主题"),
			"payload": aiArgSchema("string", "消息的内容，按文本发"),
			"qos":     aiArgSchema("integer", "服务等级 0、1、2，默认 0"),
			"retain":  aiArgSchema("boolean", "要不要留着（新的订阅者一连上就收到它），默认 false"),
		},
		Required: []string{"conn", "topic", "payload"},
		Summary: func(t *aiTurn, in map[string]any) string {
			return "往 " + aiWhom(t, in) + " 的 " + aiArgStr(in, "topic") + " 发消息：" + ai.Clip(aiArgStr(in, "payload"), 300)
		},
		Run: toolPublish,
	},
}

// aiWhom 是审批说明里写的连接：按模型给的名字或编号找出来的那一条（没给就是这段对话看着的那条），
// 找不到才照它写的原样给。
func aiWhom(t *aiTurn, in map[string]any) string {
	if c, err := t.conn(in); err == nil {
		return "「" + c.Name + "」"
	}
	return "「" + strings.TrimSpace(aiArgStr(in, "conn")) + "」"
}

// aiArgSchema 是一个参数的说明。
func aiArgSchema(kind, desc string) map[string]any {
	return map[string]any{"type": kind, "description": desc}
}

// aiArgStr 取文字参数，没有或是别的类型时是空串。
func aiArgStr(in map[string]any, key string) string {
	s, _ := in[key].(string)
	return s
}

// aiArgInt 取整数参数：没有、或者不是数字时用 def；给了就夹到 lo、hi 之间。要分得出“没给”的（比如 seq）把 def 和 lo 都写 0。
func aiArgInt(in map[string]any, key string, def, lo, hi int) int {
	var n int
	switch v := in[key].(type) {
	case float64:
		n = int(v)
	case string:
		var err error
		if n, err = strconv.Atoi(strings.TrimSpace(v)); err != nil {
			return def
		}
	default:
		return def
	}
	if n < lo {
		return lo
	}
	if n > hi {
		return hi
	}
	return n
}

// aiArgBool 取“是/否”参数。
func aiArgBool(in map[string]any, key string) bool {
	b, _ := in[key].(bool)
	return b
}

// aiBuiltinTools 给出内置工具交给模型的定义。write 为假时不给会改动现场的那几个。
func aiBuiltinTools(write bool) []ai.Tool {
	out := make([]ai.Tool, 0, len(aiTools))
	for i := range aiTools {
		x := &aiTools[i]
		if x.Writes && !write {
			continue
		}
		schema, _ := json.Marshal(map[string]any{"type": "object", "properties": x.Args, "required": x.Required})
		out = append(out, ai.Tool{Name: x.Name, Description: x.Desc, InputSchema: schema})
	}
	return out
}

// aiCallBuiltin 运行一个内置工具。会改动现场的先问用户，用户不点头就不运行。
func (a *App) aiCallBuiltin(t *aiTurn, call ai.Block) (string, error) {
	var red *aiRedactor
	if t.chat != nil {
		red = a.ai.chatRedactor(t.chat, a.ai.setting())
	}
	args := call.Input
	if red != nil {
		args = red.restoreJSON(args)
	}
	for i := range aiTools {
		x := &aiTools[i]
		if x.Name != call.Name {
			continue
		}
		in, err := aiToolArgs(args)
		if err != nil {
			return "", err
		}
		if x.Writes {
			// 找不到要动的连接就别问用户了：问了也运行不了
			if _, err := t.conn(in); err != nil {
				return "", err
			}
			ok, err := t.approve(call.ID, x.Summary(t, in), x.Risk)
			if err != nil {
				return "", err
			}
			if !ok {
				return "", errors.New("用户没有同意这次操作：不要再试，先问他想怎么做")
			}
		}
		out, err := aiToolJSON(x.Run(a, t, in))
		if err == nil && red != nil {
			out = red.redact(out)
		}
		return out, err
	}
	return "", fmt.Errorf("没有叫「%s」的工具", call.Name)
}

// runBuiltin 按名字运行一个内置工具，不问用户：给别的程序用的工具服务走这里，能用到哪一步由设置里的权限定。
func (a *App) runBuiltin(t *aiTurn, name string, args json.RawMessage) (string, error) {
	for i := range aiTools {
		if aiTools[i].Name == name {
			in, err := aiToolArgs(args)
			if err != nil {
				return "", err
			}
			return aiToolJSON(aiTools[i].Run(a, t, in))
		}
	}
	return "", fmt.Errorf("没有叫「%s」的工具", name)
}

// aiToolArgs 把工具的参数从 JSON 变成表。不是合法的 JSON 对象（模型把参数写坏了）就报错：不能当成“没带参数”去运行，
// 会改动现场的工具尤其不能。
func aiToolArgs(args json.RawMessage) (map[string]any, error) {
	in := map[string]any{}
	if len(args) > 0 {
		if err := json.Unmarshal(args, &in); err != nil {
			return nil, fmt.Errorf("参数不是合法的 JSON 对象（%s）：%w", ai.Clip(string(args), 200), err)
		}
	}
	return in, nil
}

// aiToolJSON 把工具的结果变成一段 JSON 文字。
func aiToolJSON(v any, err error) (string, error) {
	if err != nil {
		return "", err
	}
	data, err := json.Marshal(v)
	if err != nil {
		return "", err
	}
	return string(data), nil
}

// conn 认出这次要看哪条连接：参数里的名字或编号，没填就是用户在这段对话里正看着的那条。
func (t *aiTurn) conn(in map[string]any) (Connection, error) {
	want := strings.TrimSpace(aiArgStr(in, "conn"))
	if want == "" {
		want = t.connID()
	}
	if want == "" {
		return Connection{}, errors.New("没有说看哪条连接：conn 填连接的名字或编号，清单用 list_connections 看")
	}
	conns := t.app.ListConnections()
	for _, c := range conns {
		if c.ID == want || strings.EqualFold(c.Name, want) {
			return c, nil
		}
	}
	lower := strings.ToLower(want)
	for _, c := range conns {
		if strings.Contains(strings.ToLower(c.Name), lower) {
			return c, nil
		}
	}
	return Connection{}, fmt.Errorf("没有名字或编号是「%s」的连接，清单用 list_connections 看", want)
}

// toolListConnections 列出连接和状态。
func toolListConnections(a *App, t *aiTurn, _ map[string]any) (any, error) {
	rows := []map[string]any{}
	for _, c := range a.ListConnections() {
		st := a.SessionState(c.ID)
		row := map[string]any{"id": c.ID, "name": c.Name, "protocol": c.Protocol, "state": st.State}
		if st.Error != "" {
			row["error"] = st.Error
		}
		if c.ID == t.connID() {
			row["current"] = true
		}
		rows = append(rows, row)
	}
	return map[string]any{"count": len(rows), "connections": rows}, nil
}

// toolListTopics 列出主题。
func toolListTopics(a *App, t *aiTurn, in map[string]any) (any, error) {
	c, err := t.conn(in)
	if err != nil {
		return nil, err
	}
	nodes, err := a.TreeFlat(c.ID, 20000)
	if err != nil {
		return nil, err
	}
	filter := strings.TrimSpace(aiArgStr(in, "filter"))
	limit := aiArgInt(in, "limit", 100, 1, 1000)
	hit := make([]core.NodeInfo, 0, limit)
	for _, n := range nodes {
		if aiTopicHit(filter, n.Full) {
			hit = append(hit, n)
			if len(hit) >= limit {
				break
			}
		}
	}
	names := map[string]string{}
	if len(hit) > 0 {
		topics := make([]string, len(hit))
		for i, n := range hit {
			topics[i] = n.Full
		}
		names, _ = a.TopicNames(c.ID, topics)
	}
	rows := make([]map[string]any, 0, len(hit))
	for _, n := range hit {
		row := map[string]any{"topic": n.Full, "total": n.Total, "own": n.Own}
		if n.LastAt > 0 {
			row["last"] = time.UnixMilli(n.LastAt).Local().Format("2006-01-02 15:04:05")
		}
		if n.Preview != "" {
			row["preview"] = ai.Clip(n.Preview, 120)
		}
		if names[n.Full] != "" {
			row["name"] = names[n.Full]
		}
		rows = append(rows, row)
	}
	out := map[string]any{"conn": c.Name, "count": len(rows), "topics": rows}
	if len(rows) == 0 {
		out["note"] = "这条连接上还没有收到过消息：没有连上、没有订阅，或者过滤得太窄"
	} else if st := a.SessionState(c.ID); st.State != StateConnected {
		out["note"] = "这条连接现在没有连上（" + st.State + "），看到的是以前收到的"
	}
	return out, nil
}

// aiTopicHit 说一个主题合不合过滤：空的是全要；有通配符的按 MQTT 的规矩配；别的按包含的文字找。
func aiTopicHit(filter, topic string) bool {
	if filter == "" {
		return true
	}
	if strings.ContainsAny(filter, "+#") {
		return core.TopicMatch(filter, topic)
	}
	return strings.Contains(topic, filter)
}

// aiPayloadText 把一条消息的内容当成文字。
func aiPayloadText(m *core.Stored) string {
	if m.Binary {
		return fmt.Sprintf("[二进制内容，%d 字节]", m.Size)
	}
	return string(m.Payload)
}

// toolRecentMessages 看最近的消息。
func toolRecentMessages(a *App, t *aiTurn, in map[string]any) (any, error) {
	c, err := t.conn(in)
	if err != nil {
		return nil, err
	}
	topic := strings.TrimSpace(aiArgStr(in, "topic"))
	if topic == "" && t.chat != nil {
		topic = t.chat.Topic
	}
	if topic == "" {
		topic = "#"
	}
	grep := strings.ToLower(strings.TrimSpace(aiArgStr(in, "grep")))
	limit := aiArgInt(in, "limit", 20, 1, 200)
	s, err := a.session(c.ID)
	if err != nil {
		return nil, err
	}
	// 锁里只取引用，转文字在锁外做
	var list []*core.Stored
	s.pipe.Read(func(_ *core.Tree, st *core.Store) {
		if n := st.Recent(2000); n != nil {
			list = n
		}
	})
	if n := len(list); n > 1 && list[0].Seq > list[n-1].Seq {
		for i, j := 0, n-1; i < j; i, j = i+1, j-1 {
			list[i], list[j] = list[j], list[i]
		}
	}
	rows := []map[string]any{}
	scanned := 0
	for i := len(list) - 1; i >= 0 && len(rows) < limit; i-- {
		m := list[i]
		if !aiTopicHit(topic, m.Topic) {
			continue
		}
		scanned++
		text := aiPayloadText(m)
		if grep != "" && !strings.Contains(strings.ToLower(text), grep) {
			continue
		}
		row := map[string]any{"seq": m.Seq, "topic": m.Topic, "time": m.RecvAt.Local().Format("2006-01-02 15:04:05.000")}
		if m.Out {
			row["out"] = true
		}
		if text = ai.Clip(text, 2000); text != "" {
			row["payload"] = text
		}
		if m.Trans != "" {
			row["trans"] = m.Trans
		}
		rows = append(rows, row)
	}
	out := map[string]any{"conn": c.Name, "topic": topic, "count": len(rows), "messages": rows}
	if len(rows) == 0 {
		if scanned == 0 {
			out["note"] = "这个主题下没有消息（最多看了最近的 2000 条）；主题写准了没有，用 list_topics 核对"
		} else {
			out["note"] = "这个主题下最近的消息里没有含这段文字的"
		}
	}
	return out, nil
}

// toolMessageDetail 看一条消息的完整内容。
func toolMessageDetail(a *App, t *aiTurn, in map[string]any) (any, error) {
	c, err := t.conn(in)
	if err != nil {
		return nil, err
	}
	// 流水号要从 1 起：没给、不是数字、不是正数都算没给（不能夹成第 1 条，那是另一条消息）
	seq := aiArgInt(in, "seq", 0, 0, 1<<53)
	if seq == 0 {
		return nil, errors.New("要说看哪一条：seq 填消息的流水号")
	}
	d, err := a.MessagePayload(c.ID, uint64(seq))
	if err != nil {
		return nil, err
	}
	row := map[string]any{
		"seq": d.Info.Seq, "topic": d.Info.Topic, "time": time.UnixMilli(d.Info.RecvAt).Local().Format("2006-01-02 15:04:05.000"),
		"format": d.Info.Format, "size": d.Info.Size, "payload": ai.Clip(aiPayloadText(&core.Stored{Binary: d.Info.Binary, Size: d.Info.Size, Payload: d.Payload}), 60000),
	}
	if d.Info.Truncated {
		row["note"] = "这条消息太长，历史里只留了前面一段"
	}
	if d.Info.Trans != "" {
		row["trans"] = d.Info.Trans
	}
	return row, nil
}

// toolTranslate 按翻译规范讲一条消息。
func toolTranslate(a *App, t *aiTurn, in map[string]any) (any, error) {
	c, err := t.conn(in)
	if err != nil {
		return nil, err
	}
	topic, payload := strings.TrimSpace(aiArgStr(in, "topic")), aiArgStr(in, "payload")
	if seq := aiArgInt(in, "seq", 0, 0, 1<<53); seq > 0 {
		d, err := a.MessagePayload(c.ID, uint64(seq))
		if err != nil {
			return nil, err
		}
		topic, payload = d.Info.Topic, string(d.Payload)
	}
	if topic == "" || payload == "" {
		return nil, errors.New("要说讲哪一条：seq 填消息的流水号，或者 topic 和 payload 一起给")
	}
	spec, err := a.TopicSpec(c.ID, topic)
	if err != nil {
		return nil, err
	}
	out := map[string]any{"topic": topic}
	if spec.TopicName != "" {
		out["topicName"] = spec.TopicName
	}
	fields := spec.TranslatePayload([]byte(payload))
	rows := make([]map[string]any, 0, len(fields))
	for _, f := range fields {
		rows = append(rows, map[string]any{"path": f.Path, "name": f.Name, "raw": f.Raw, "text": f.Text})
	}
	out["fields"] = rows
	paths := make([]string, 0, len(spec.Fields))
	for p := range spec.Fields {
		paths = append(paths, p)
	}
	sort.Strings(paths)
	if len(paths) > 120 {
		paths = paths[:120]
	}
	info := make([]map[string]any, 0, len(paths))
	for _, p := range paths {
		f := spec.Fields[p]
		if f.Name == "" && f.Desc == "" && f.Unit == "" {
			continue
		}
		row := map[string]any{"path": p, "name": f.Name}
		if f.Unit != "" {
			row["unit"] = f.Unit
		}
		if f.Desc != "" {
			row["desc"] = f.Desc
		}
		info = append(info, row)
	}
	out["fieldInfo"] = info
	if len(rows) == 0 && len(info) == 0 {
		out["note"] = "翻译规范里没有管这个主题的字段：这条消息讲的是什么要你自己按内容判断"
	}
	return out, nil
}

// toolSpecSearch 在翻译规范库里找。
func toolSpecSearch(a *App, _ *aiTurn, in map[string]any) (any, error) {
	query := strings.TrimSpace(aiArgStr(in, "query"))
	if query == "" {
		return nil, errors.New("要找的文字不能是空的")
	}
	limit := aiArgInt(in, "limit", 40, 1, 200)
	words := strings.Fields(strings.ToLower(query))
	hit := func(parts ...string) bool {
		all := strings.ToLower(strings.Join(parts, " "))
		for _, w := range words {
			if !strings.Contains(all, w) {
				return false
			}
		}
		return true
	}
	_, _ = a.ListSpecs()
	a.specMu.Lock()
	files := append([]specFile(nil), a.specCache...)
	a.specMu.Unlock()
	rows := []map[string]any{}
add:
	for _, f := range files {
		if f.Off {
			continue
		}
		for _, r := range f.Spec.Rules {
			if hit(r.Topic, r.Name, r.Desc) {
				row := map[string]any{"spec": f.Spec.Name, "topic": r.Topic, "topicName": r.Name}
				if r.Desc != "" {
					row["desc"] = r.Desc
				}
				rows = append(rows, row)
				if len(rows) >= limit {
					break add
				}
			}
			paths := make([]string, 0, len(r.Fields))
			for p := range r.Fields {
				paths = append(paths, p)
			}
			sort.Strings(paths)
			for _, p := range paths {
				fld := r.Fields[p]
				if hit(p, fld.Name, fld.Desc) {
					row := map[string]any{"spec": f.Spec.Name, "topic": r.Topic, "field": p, "fieldName": fld.Name}
					if fld.Desc != "" {
						row["desc"] = fld.Desc
					}
					rows = append(rows, row)
					if len(rows) >= limit {
						break add
					}
				}
				raws := make([]string, 0, len(fld.Values))
				for raw := range fld.Values {
					raws = append(raws, raw)
				}
				sort.Strings(raws)
				for _, raw := range raws {
					if hit(raw, fld.Values[raw], p, fld.Name) {
						rows = append(rows, map[string]any{"spec": f.Spec.Name, "topic": r.Topic, "field": p, "fieldName": fld.Name, "raw": raw, "text": fld.Values[raw]})
						if len(rows) >= limit {
							break add
						}
					}
				}
			}
		}
	}
	return map[string]any{"query": query, "count": len(rows), "matches": rows}, nil
}

// toolOpenConnection 打开一条连接。
func toolOpenConnection(a *App, t *aiTurn, in map[string]any) (any, error) {
	c, err := t.conn(in)
	if err != nil {
		return nil, err
	}
	info, err := a.Connect(c.ID)
	if err != nil {
		return nil, fmt.Errorf("「%s」没有打开：%s", c.Name, ai.ShortErr(err))
	}
	out := map[string]any{"conn": c.Name, "state": info.State}
	if info.Error != "" {
		out["error"] = info.Error
	}
	return out, nil
}

// toolSubscribe 加一个订阅。
func toolSubscribe(a *App, t *aiTurn, in map[string]any) (any, error) {
	c, err := t.conn(in)
	if err != nil {
		return nil, err
	}
	filter := strings.TrimSpace(aiArgStr(in, "filter"))
	if filter == "" {
		return nil, errors.New("订阅的主题过滤器不能是空的")
	}
	if err := a.Subscribe(c.ID, filter, byte(aiArgInt(in, "qos", 0, 0, 2))); err != nil {
		return nil, fmt.Errorf("「%s」上没有订阅上：%s", c.Name, ai.ShortErr(err))
	}
	return map[string]any{"ok": true, "conn": c.Name, "filter": filter}, nil
}

// toolPublish 发一条消息。
func toolPublish(a *App, t *aiTurn, in map[string]any) (any, error) {
	c, err := t.conn(in)
	if err != nil {
		return nil, err
	}
	topic, payload := strings.TrimSpace(aiArgStr(in, "topic")), aiArgStr(in, "payload")
	if topic == "" || payload == "" {
		return nil, errors.New("发消息要写上主题和内容")
	}
	format := "text"
	if json.Valid([]byte(payload)) {
		format = "json"
	}
	rec, err := a.Publish(c.ID, PublishRequest{
		Topic: topic, Payload: payload, Encoding: "utf8", Format: format,
		QoS: byte(aiArgInt(in, "qos", 0, 0, 2)), Retain: aiArgBool(in, "retain"),
	})
	if err != nil {
		return nil, err
	}
	if rec.Error != "" {
		return nil, errors.New("没有发出去：" + rec.Error)
	}
	return map[string]any{"ok": true, "conn": c.Name, "topic": topic, "millis": rec.Millis}, nil
}
