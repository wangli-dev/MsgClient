package core

import (
	"encoding/json"
	"sort"
	"strconv"
	"strings"
	"unicode/utf8"
)

const (
	transMaxValues   = 200  // 列一个字段的取值时最多列多少种，超出的部分不列
	transValueRunes  = 64   // 一个取值最多保留多少个字符
	transTextPayload = 96   // 载荷不是 JSON 时，整个载荷的翻译最多看开头多少个字符
	transItemGap     = "  " // 翻译出来的各项之间空两格，和变化摘要一样
	transValueGap    = "、"  // 同一个字段在数组里有多个取值时，用顿号连起来
)

// FieldMapping 是一条字段翻译规则：在某个主题范围内，把一个字段的取值换成用户给的文字。
// 很多设备用数字表示状态（1 是运行、2 是停机……），消息里只看得到数字，不好记；翻译之后消息旁边多出一项人看得懂的说明。
// 规则随连接保存，由 CompileMappings 编译后交给接入管道，每条消息进来时翻译一次，翻译结果跟着消息进历史、录制文件和导出文件。
type FieldMapping struct {
	Topic  string            `json:"topic"`  // 主题过滤器，写法同 MQTT 的主题过滤器（+、#），为空表示整条连接
	Field  string            `json:"field"`  // 字段路径，例如 data.state，数组元素记作 []；$ 表示整个载荷
	Name   string            `json:"name"`   // 这个字段给人看的名字，例如“设备状态”；为空时用字段路径的最后一段
	Values map[string]string `json:"values"` // 原值到翻译的对应
}

// Translator 是编译好的一组翻译规则。没有规则时 Translate 不花任何代价。
type Translator struct {
	rules []compiledMapping
}

// compiledMapping 是编译好的一条规则。
type compiledMapping struct {
	topic  string            // 整理后的主题过滤器，为空表示整条连接
	segs   []string          // 字段路径拆开的各级；whole 为真时没有这一项
	whole  bool              // $：整个载荷
	name   string            // 显示用的名字
	values map[string]string // 整理过的原值到翻译的对应
}

// CompileMappings 把一组翻译规则编译成查得快的形式。rules 为空或者没有一条可用时，返回的翻译器什么都不做。
func CompileMappings(rules []FieldMapping) *Translator {
	t := &Translator{}
	for _, r := range rules {
		field := strings.TrimSpace(r.Field)
		if field == "" || len(r.Values) == 0 {
			continue
		}
		c := compiledMapping{topic: strings.TrimSpace(r.Topic), name: strings.TrimSpace(r.Name)}
		if field == "$" {
			c.whole = true
		} else {
			c.segs = splitPath(strings.TrimPrefix(field, "$."))
			if len(c.segs) == 0 {
				continue
			}
			// 没起名字就用路径的最后一段：数组元素的下标记号不算
			for i := len(c.segs) - 1; i >= 0 && c.name == ""; i-- {
				if s := c.segs[i]; s != "[]" {
					c.name = s
				}
			}
		}
		c.values = make(map[string]string, len(r.Values))
		for k, v := range r.Values {
			// 原值和翻译都去掉首尾空白。原值另外登记一份数字的写法：用户填 01、1.0，消息里的数字是 1，也能对上；
			// 填的原文照样留着，消息里是文本 "01" 时不至于被当成数字 1
			k = strings.TrimSpace(k)
			if k != "" {
				c.values[k] = strings.TrimSpace(v)
				if n := numberForm(k); n != "" {
					c.values[n] = strings.TrimSpace(v)
				}
			}
		}
		if len(c.values) > 0 {
			t.rules = append(t.rules, c)
		}
	}
	return t
}

// Empty 判断有没有生效的规则。
func (t *Translator) Empty() bool {
	return t == nil || len(t.rules) == 0
}

// Translate 按规则把一条消息里的字段值换成文字。addr 是消息的地址，用来和规则的主题过滤器比对；payload 是原始载荷。
// 内容不是 JSON 时只有 $ 规则起作用（取整个载荷的文字）。没有规则命中时返回空串。
// 命中的每条规则出一项，写成“名字: 翻译”；取值不在对照表里时写成“名字: ?原值”，提醒用户还有取值没翻译。各项之间空两格。
func (t *Translator) Translate(addr string, payload []byte) string {
	if t.Empty() {
		return ""
	}
	var items []string
	var root any
	parsed := false
	for i := range t.rules {
		c := &t.rules[i]
		if c.topic != "" && !TopicMatch(c.topic, addr) {
			continue
		}
		if c.whole {
			text, num, ok := wholeText(payload)
			if ok {
				items = append(items, c.item(text, num))
			}
			continue
		}
		if !parsed {
			if json.Unmarshal(payload, &root) != nil {
				// 载荷不是 JSON，按字段路径写的规则都对不上
				break
			}
			parsed = true
		}
		if texts := fieldTexts(root, c.segs); len(texts) > 0 {
			items = append(items, c.item(strings.Join(texts, transValueGap), ""))
		}
	}
	return strings.Join(items, transItemGap)
}

// item 写出一项翻译。text 是这个字段在这条消息里的取值（数组时是各个元素的取值，用顿号连起来）；
// num 是同一个取值的数字写法，只在 text 是文本时另外给出，用来和对照表里数字写法的原值比对。
// 对照表里翻译留空的，按没翻译处理：收集取值的时候会把见过的值都列出来，没填的那条提醒用户去补。
func (c *compiledMapping) item(text, num string) string {
	name := c.name
	if name == "" {
		name = "值"
	}
	if s, ok := c.values[text]; ok && s != "" {
		return name + ": " + s
	}
	if num != "" {
		if s, ok := c.values[num]; ok && s != "" {
			return name + ": " + s
		}
	}
	return name + ": ?" + text
}

// wholeText 取出整个载荷的文字：是 JSON 时按基本值的写法取（字符串取内容，数字、布尔值照写），
// 不是 JSON 时直接用开头的文字。num 是它作为数字时的写法，不是数字时为空。空载荷对不上任何规则。
func wholeText(payload []byte) (text, num string, ok bool) {
	if len(payload) == 0 {
		return "", "", false
	}
	var v any
	if json.Unmarshal(payload, &v) == nil {
		switch x := v.(type) {
		case string:
			return strings.TrimSpace(x), numberForm(strings.TrimSpace(x)), true
		case float64, bool, nil:
			return valueText(v), valueText(v), true
		}
		return "", "", false
	}
	if !utf8.Valid(payload) || IsBinary(payload) {
		return "", "", false
	}
	s := strings.TrimSpace(string(payload))
	if r := []rune(s); len(r) > transTextPayload {
		s = string(r[:transTextPayload])
	}
	return s, numberForm(s), true
}

// fieldTexts 沿着字段路径在一个 JSON 值里找出各个基本值的写法，按出现的先后排列。
// 路径上遇到数组时取它的全部元素：写成 []、写下标、或者直接写下一级的键名，都按这个来
// （同一个字段在每条消息里的元素个数不一定，翻译要对每一个都生效）。
func fieldTexts(v any, segs []string) []string {
	var out []string
	walkField(v, segs, func(leaf any) { out = append(out, valueText(leaf)) })
	return out
}

// walkField 沿着字段路径走到基本值，每找到一个就调用 fn。路径走到底还是对象或数组时，也按 JSON 的写法交给调用方。
func walkField(v any, segs []string, fn func(any)) {
	if len(segs) == 0 {
		fn(v)
		return
	}
	seg := segs[0]
	switch x := v.(type) {
	case map[string]any:
		if child, ok := x[seg]; ok {
			walkField(child, segs[1:], fn)
		}
	case []any:
		for _, child := range x {
			walkField(child, segs, fn)
		}
	}
}

// FieldValue 是一个字段的一种取值，以及它在取样的消息里出现的次数。
type FieldValue struct {
	Value string `json:"value"` // 取值，写法和翻译规则里的原值一致
	Count int64  `json:"count"` // 出现次数
}

// CountField 统计一批消息里某个字段的取值分布，给用户填写翻译对照表时参考：最近的消息里这个字段出现过哪些值、各出现过多少次。
// path 的写法同 FieldMapping.Field。msgs 按时间从旧到新；maxValues 不大于 0 时按 200 算。
// 结果按次数从多到少排列，次数相同的新的排在前面。第二个返回值表示取值多得数不过来，没有列全。
func CountField(msgs []*Stored, path string, maxValues int) ([]FieldValue, bool) {
	if maxValues <= 0 {
		maxValues = transMaxValues
	}
	field := strings.TrimSpace(path)
	whole := field == "$"
	var segs []string
	if !whole {
		if segs = splitPath(strings.TrimPrefix(field, "$.")); len(segs) == 0 {
			return nil, false
		}
	}
	counts := make(map[string]int64)
	last := make(map[string]int64) // 每种取值最近一次出现时的序号，次数相同的按它排出先后
	overflow := false
	var seq int64
	for _, m := range msgs {
		seq++
		add := func(text string) {
			if utf8.RuneCountInString(text) > transValueRunes {
				text = string([]rune(text)[:transValueRunes]) + "…"
			}
			if _, seen := counts[text]; !seen && len(counts) >= maxValues {
				overflow = true
				return
			}
			counts[text]++
			last[text] = seq
		}
		if whole {
			if text, _, ok := wholeText(m.Payload); ok {
				add(text)
			}
			continue
		}
		var root any
		if json.Unmarshal(m.Payload, &root) != nil {
			continue
		}
		walkField(root, segs, func(leaf any) { add(valueText(leaf)) })
	}
	out := make([]FieldValue, 0, len(counts))
	for v, n := range counts {
		out = append(out, FieldValue{Value: v, Count: n})
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Count != out[j].Count {
			return out[i].Count > out[j].Count
		}
		return last[out[i].Value] > last[out[j].Value]
	})
	return out, overflow
}

// valueText 把一个 JSON 基本值写成翻译里比对用的文字：数字按最简的写法（1 不写成 1.0），字符串去掉首尾空白，
// 对象和数组写成一行 JSON。
func valueText(v any) string {
	switch x := v.(type) {
	case nil:
		return "null"
	case bool:
		return strconv.FormatBool(x)
	case float64:
		return briefNumber(x)
	case string:
		return strings.TrimSpace(x)
	default:
		raw, err := json.Marshal(v)
		if err != nil {
			return "…"
		}
		return string(raw)
	}
}

// numberForm 把一段文字当成数字写出它的最简写法，不是数字时返回空串。
func numberForm(s string) string {
	if s == "" || strings.ContainsAny(s, "eE") {
		return ""
	}
	if f, err := strconv.ParseFloat(s, 64); err == nil {
		return briefNumber(f)
	}
	return ""
}
