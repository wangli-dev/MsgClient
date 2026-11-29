package core

import (
	"encoding/json"
	"reflect"
	"sort"
	"strconv"
	"unicode/utf8"
)

const (
	// StatMaxMessages 是一次字段统计最多处理多少条消息，不够时取最新的。
	StatMaxMessages = 5000
	// SchemaSampleMessages 是列字段清单时最多看多少条消息。字段清单只是让用户勾选用，看最近的一小段就够。
	SchemaSampleMessages = 300
	statMaxFields        = 500 // 字段清单最多列多少个字段，超出的部分不列
	statMaxDistinct      = 200 // 一个字段的取值超过这么多种，就不再统计分布
	statMaxValues        = 8   // 每个字段最多返回几个高频取值
	statValueRunes       = 64  // 一个取值最多保留多少个字符
)

// FieldPoint 是图表上的一个点。
type FieldPoint struct {
	At    int64   `json:"at"`    // 消息到达时间，毫秒时间戳
	Value float64 `json:"value"` // 这条消息里该字段的数值
}

// ValueCount 是一种取值和它出现的次数。
type ValueCount struct {
	Value string `json:"value"`
	Count int64  `json:"count"`
}

// FieldStat 是一个 JSON 字段的统计结果。
type FieldStat struct {
	Path    string       `json:"path"`    // 字段路径：嵌套用点连接，数组元素记作 []，载荷本身就是基本值时记作 $
	Count   int64        `json:"count"`   // 出现次数，数组按元素的个数算
	Types   []string     `json:"types"`   // 出现过的类型：boolean、null、number、string
	Nulls   int64        `json:"nulls"`   // 值为 null 的次数
	Changes int64        `json:"changes"` // 相对上一条消息，值变了的次数
	IsNum   bool         `json:"isNum"`   // 是否出现过数字
	Min     *float64     `json:"min"`     // 以下四项只在出现过数字时有值
	Max     *float64     `json:"max"`
	Avg     *float64     `json:"avg"`
	Last    *float64     `json:"last"`    // 最新一条的数值
	Points  []FieldPoint `json:"points"`  // 数值的时间序列，从旧到新；消息很多时较早的部分会被抽稀
	Values  []ValueCount `json:"values"`  // 非数字取值的分布，按次数从多到少
	TooMany bool         `json:"tooMany"` // 取值种类过多，没有统计分布
}

// TopicStats 是一批消息里指定字段的统计。
type TopicStats struct {
	Messages int64       `json:"messages"` // 参与统计的消息数
	Limit    int         `json:"limit"`    // 一次最多统计多少条
	Parsed   int64       `json:"parsed"`   // 其中能解析成 JSON 的条数
	Failed   int64       `json:"failed"`   // 内容不是 JSON 的条数
	From     int64       `json:"from"`     // 最早一条的到达时间，毫秒时间戳；没有消息时为 0
	To       int64       `json:"to"`       // 最晚一条的到达时间
	Fields   []FieldStat `json:"fields"`   // 只含用户选中的字段，按选中的顺序排列；这些消息里没出现的字段也列出来
}

// FieldInfo 是字段清单里的一项，也就是最近的一些消息里出现过的一个基本值字段。
type FieldInfo struct {
	Path   string   `json:"path"`   // 字段路径，和统计结果里的路径是同一种写法
	Types  []string `json:"types"`  // 出现过的类型
	Count  int64    `json:"count"`  // 在取样的消息里出现的次数
	Sample string   `json:"sample"` // 最新一次的取值，太长的截断
}

// fieldTrie 是选中的字段路径拼成的查找树，统计时只沿着它往下走，没选中的分支看都不看。
// 数组的元素统一挂在键名 "[]" 下面。
type fieldTrie struct {
	kids map[string]*fieldTrie
	leaf bool // 走到这里正好是一个选中的字段
}

// buildTrie 把一组字段路径拼成查找树。
func buildTrie(paths []string) *fieldTrie {
	root := &fieldTrie{}
	for _, p := range paths {
		n := root
		for _, seg := range splitPath(p) {
			if n.kids == nil {
				n.kids = make(map[string]*fieldTrie)
			}
			if n.kids[seg] == nil {
				n.kids[seg] = &fieldTrie{}
			}
			n = n.kids[seg]
		}
		n.leaf = true
	}
	return root
}

// splitPath 把字段路径拆成一级一级的键名，数组的元素记作 []。
// 键名本身带点的时候拆不准，这种键很少见；界面显示分组时也只按第一个点切，影响仅限于显示。
func splitPath(path string) []string {
	var out []string
	start := 0
	for i := 0; i < len(path); {
		switch {
		case path[i] == '.':
			if i > start {
				out = append(out, path[start:i])
			}
			i++
			start = i
		case path[i] == '[' && i+1 < len(path) && path[i+1] == ']':
			if i > start {
				out = append(out, path[start:i])
			}
			out = append(out, "[]")
			i += 2
			start = i
		default:
			i++
		}
	}
	if start < len(path) {
		out = append(out, path[start:])
	}
	return out
}

// Analyze 统计一批消息里选中的 JSON 字段。msgs 按到达时间从旧到新，fields 是要统计的字段路径，
// 一个都没选时只返回消息条数。maxPoints 是每个数值字段最多保留的图表点数。
// 数组里的元素合并到同一个字段上，路径里带 []；同一个字段里数字和非数字混着出现时分别统计。
// 每个字段另外记下变化次数：和上一条出现过的值比，不一样就记一次。
func Analyze(msgs []*Stored, fields []string, maxPoints int) TopicStats {
	if maxPoints <= 0 {
		maxPoints = 300
	}
	if len(msgs) > StatMaxMessages {
		msgs = msgs[len(msgs)-StatMaxMessages:]
	}
	st := TopicStats{Limit: StatMaxMessages, Fields: []FieldStat{}}
	if len(msgs) == 0 {
		return st
	}
	root := buildTrie(fields)
	aggs := make(map[string]*fieldAgg, len(fields))
	// 上一条出现过的各个字段的值，用来判断这一条有没有变
	last := make(map[string]any, len(fields))
	// 这一条消息里各个字段的值，数组把各个元素收在一起
	cur := make(map[string]any, len(fields))
	for _, m := range msgs {
		at := m.RecvAt.UnixMilli()
		if st.From == 0 {
			st.From = at
		}
		st.To = at
		var doc any
		if err := json.Unmarshal(m.Payload, &doc); err != nil {
			st.Failed++
			continue
		}
		st.Parsed++
		clear(cur)
		pick(doc, "$", root, at, maxPoints, aggs, cur)
		for path, v := range cur {
			if prev, ok := last[path]; ok && !reflect.DeepEqual(v, prev) {
				aggs[path].changes++
			}
			last[path] = v
		}
	}
	st.Messages = int64(len(msgs))
	// 选中的字段在这些消息里一次都没出现过时也列出来，让用户知道是没选对，而不是漏统计了
	for _, path := range fields {
		a := aggs[path]
		if a == nil {
			a = &fieldAgg{types: map[string]bool{}}
		}
		fs := a.result()
		fs.Path = path
		st.Fields = append(st.Fields, fs)
	}
	return st
}

// pick 沿着查找树在一个 JSON 值里找出选中的字段。path 是当前这一层的路径，node 是查找树上对应的节点，
// cur 收集这条消息里各个字段的值。
func pick(v any, path string, node *fieldTrie, at int64, maxPoints int, aggs map[string]*fieldAgg, cur map[string]any) {
	switch x := v.(type) {
	case map[string]any:
		// 只看选中的键，没选中的键不去碰
		for key, next := range node.kids {
			if child, ok := x[key]; ok {
				pick(child, joinPath(path, key), next, at, maxPoints, aggs, cur)
			}
		}
	case []any:
		if next := node.kids["[]"]; next != nil {
			for _, child := range x {
				pick(child, path+"[]", next, at, maxPoints, aggs, cur)
			}
		}
	default:
		if !node.leaf {
			return
		}
		a := aggOf(aggs, path)
		if a == nil {
			return
		}
		a.add(v, at, maxPoints)
		if old, ok := cur[path]; ok {
			cur[path] = append(old.([]any), v)
		} else {
			cur[path] = []any{v}
		}
	}
}

// Schema 从最近的一些消息里列出出现过的字段，供用户勾选要统计哪些。msgs 按到达时间从旧到新，
// 最多看 SchemaSampleMessages 条。空对象和空数组里没有可以统计的值，不列。
// 第二个返回值表示字段太多、没有列全。
func Schema(msgs []*Stored) ([]FieldInfo, bool) {
	if len(msgs) > SchemaSampleMessages {
		msgs = msgs[len(msgs)-SchemaSampleMessages:]
	}
	aggs := make(map[string]*fieldAgg)
	overflow := false
	for _, m := range msgs {
		var doc any
		if err := json.Unmarshal(m.Payload, &doc); err != nil {
			continue
		}
		scanFields(doc, "$", aggs, &overflow)
	}
	out := make([]FieldInfo, 0, len(aggs))
	for path, a := range aggs {
		out = append(out, FieldInfo{Path: path, Types: sortedTypes(a.types), Count: a.count, Sample: a.sample})
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Path < out[j].Path })
	return out, overflow
}

// scanFields 递归地记下一个 JSON 值里出现过的每个基本值字段。path 是它所在的路径。
func scanFields(v any, path string, aggs map[string]*fieldAgg, overflow *bool) {
	switch x := v.(type) {
	case map[string]any:
		for k, child := range x {
			scanFields(child, joinPath(path, k), aggs, overflow)
		}
	case []any:
		for _, child := range x {
			scanFields(child, path+"[]", aggs, overflow)
		}
	default:
		a := aggOf(aggs, path)
		if a == nil {
			*overflow = true
			return
		}
		a.count++
		a.types[typeName(v)] = true
		a.sample = brief(v)
	}
}

// typeName 返回一个基本值在统计里的叫法。
func typeName(v any) string {
	switch v.(type) {
	case nil:
		return "null"
	case float64:
		return "number"
	case bool:
		return "boolean"
	}
	return "string"
}

// joinPath 把一段键名接到路径后面。根路径是 $。
func joinPath(path, key string) string {
	if path == "$" {
		return key
	}
	return path + "." + key
}

// aggOf 取出一个字段的累加器，没有就新建。字段已经太多时返回 nil，调用方把这个字段跳过。
func aggOf(aggs map[string]*fieldAgg, path string) *fieldAgg {
	a := aggs[path]
	if a == nil {
		if len(aggs) >= statMaxFields {
			return nil
		}
		a = &fieldAgg{types: map[string]bool{}}
		aggs[path] = a
	}
	return a
}

// fieldAgg 是统计或列字段时一个字段的累加器。
type fieldAgg struct {
	count   int64
	nulls   int64
	types   map[string]bool
	nums    int64
	min     float64
	max     float64
	sum     float64
	last    float64
	points  []FieldPoint
	values  map[string]int64
	tooMany bool
	changes int64
	sample  string
}

// add 把一个基本值计入这个字段。at 是到达时间，maxPoints 是时间序列的点数上限。
func (a *fieldAgg) add(v any, at int64, maxPoints int) {
	a.count++
	switch x := v.(type) {
	case nil:
		a.types["null"] = true
		a.nulls++
	case float64:
		a.types["number"] = true
		a.nums++
		if a.nums == 1 || x < a.min {
			a.min = x
		}
		if a.nums == 1 || x > a.max {
			a.max = x
		}
		a.sum += x
		a.last = x
		a.points = append(a.points, FieldPoint{At: at, Value: x})
		if len(a.points) > maxPoints {
			// 点太多了就隔一个留一个：越早的数据越稀，最新的数据保持原样
			keep := a.points[:0]
			for i := 0; i < len(a.points); i += 2 {
				keep = append(keep, a.points[i])
			}
			a.points = keep
		}
	case bool:
		a.types["boolean"] = true
		a.countValue(strconv.FormatBool(x))
	case string:
		a.types["string"] = true
		a.countValue(x)
	}
}

// countValue 记一次非数字取值。
func (a *fieldAgg) countValue(s string) {
	if a.tooMany {
		return
	}
	if utf8.RuneCountInString(s) > statValueRunes {
		s = string([]rune(s)[:statValueRunes]) + "…"
	}
	if a.values == nil {
		a.values = make(map[string]int64)
	}
	a.values[s]++
	if len(a.values) > statMaxDistinct {
		a.tooMany, a.values = true, nil
	}
}

// result 把累加器整理成发给界面的结果，调用方再填上路径。
func (a *fieldAgg) result() FieldStat {
	fs := FieldStat{
		Count: a.count, Nulls: a.nulls, Types: sortedTypes(a.types), Changes: a.changes,
		Points: a.points, TooMany: a.tooMany,
	}
	if fs.Points == nil {
		fs.Points = []FieldPoint{}
	}
	if fs.Types == nil {
		fs.Types = []string{}
	}
	if a.nums > 0 {
		min, max, avg, last := a.min, a.max, a.sum/float64(a.nums), a.last
		fs.IsNum, fs.Min, fs.Max, fs.Avg, fs.Last = true, &min, &max, &avg, &last
	}
	if len(a.values) > 0 {
		vs := make([]ValueCount, 0, len(a.values))
		for k, n := range a.values {
			vs = append(vs, ValueCount{Value: k, Count: n})
		}
		sort.Slice(vs, func(i, j int) bool {
			if vs[i].Count != vs[j].Count {
				return vs[i].Count > vs[j].Count
			}
			return vs[i].Value < vs[j].Value
		})
		if len(vs) > statMaxValues {
			vs = vs[:statMaxValues]
		}
		fs.Values = vs
	}
	return fs
}

// sortedTypes 把出现过的类型按字母顺序列出来。
func sortedTypes(m map[string]bool) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}
