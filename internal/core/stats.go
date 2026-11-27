package core

import (
	"encoding/json"
	"sort"
	"strconv"
	"unicode/utf8"
)

const (
	// StatMaxMessages 是一次字段统计最多处理多少条消息，不够时取最新的。
	StatMaxMessages = 5000
	statMaxFields   = 400 // 最多统计多少个字段，超出的部分不再统计
	statMaxDistinct = 200 // 一个字段的取值超过这么多种，就不再统计分布
	statMaxValues   = 8   // 每个字段最多返回几个高频取值
	statValueRunes  = 64  // 一个取值最多保留多少个字符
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
	Path    string       `json:"path"`  // 字段路径：嵌套用点连接，数组元素记作 []，载荷本身就是基本值时记作 $
	Count   int64        `json:"count"` // 出现次数
	Types   []string     `json:"types"` // 出现过的类型：boolean、null、number、string
	Nulls   int64        `json:"nulls"` // 值为 null 的次数
	IsNum   bool         `json:"isNum"` // 是否出现过数字
	Min     *float64     `json:"min"`   // 以下四项只在出现过数字时有值
	Max     *float64     `json:"max"`
	Avg     *float64     `json:"avg"`
	Last    *float64     `json:"last"`    // 最新一条的数值
	Points  []FieldPoint `json:"points"`  // 数值的时间序列，从旧到新；消息很多时较早的部分会被抽稀
	Values  []ValueCount `json:"values"`  // 非数字取值的分布，按次数从多到少
	TooMany bool         `json:"tooMany"` // 取值种类过多，没有统计分布
}

// TopicStats 是一批消息的字段统计。
type TopicStats struct {
	Messages int64       `json:"messages"` // 参与统计的消息数
	Limit    int         `json:"limit"`    // 一次最多统计多少条
	Parsed   int64       `json:"parsed"`   // 其中能解析成 JSON 的条数
	Failed   int64       `json:"failed"`   // 内容不是 JSON 的条数
	From     int64       `json:"from"`     // 最早一条的到达时间，毫秒时间戳；没有消息时为 0
	To       int64       `json:"to"`       // 最晚一条的到达时间
	Fields   []FieldStat `json:"fields"`   // 按出现次数从多到少
	Overflow bool        `json:"overflow"` // 字段太多，超出的字段没有统计
}

// fieldAgg 是统计过程中一个字段的累加器。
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
}

// Analyze 统计一批消息里的 JSON 字段。msgs 按到达时间从旧到新，maxPoints 是每个数值字段最多保留的图表点数。
// 数组里的元素合并到同一个字段上，路径里带 []；同一个字段里数字和非数字混着出现时分别统计。
func Analyze(msgs []*Stored, maxPoints int) TopicStats {
	if maxPoints <= 0 {
		maxPoints = 300
	}
	st := TopicStats{Limit: StatMaxMessages, Fields: []FieldStat{}}
	if len(msgs) > StatMaxMessages {
		msgs = msgs[len(msgs)-StatMaxMessages:]
	}
	if len(msgs) == 0 {
		return st
	}
	aggs := make(map[string]*fieldAgg)
	for _, m := range msgs {
		at := m.RecvAt.UnixMilli()
		if st.From == 0 {
			st.From = at
		}
		st.To = at
		var root any
		if err := json.Unmarshal(m.Payload, &root); err != nil {
			st.Failed++
			continue
		}
		st.Parsed++
		walkFields(root, "$", at, aggs, maxPoints, &st.Overflow)
	}
	st.Messages = int64(len(msgs))
	st.Fields = make([]FieldStat, 0, len(aggs))
	for path, a := range aggs {
		fs := FieldStat{
			Path: path, Count: a.count, Nulls: a.nulls, Types: sortedTypes(a.types),
			Points: a.points, TooMany: a.tooMany,
		}
		if fs.Points == nil {
			fs.Points = []FieldPoint{}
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
		st.Fields = append(st.Fields, fs)
	}
	sort.Slice(st.Fields, func(i, j int) bool {
		if st.Fields[i].Count != st.Fields[j].Count {
			return st.Fields[i].Count > st.Fields[j].Count
		}
		return st.Fields[i].Path < st.Fields[j].Path
	})
	return st
}

// walkFields 递归地把一个 JSON 值按路径拆成字段。path 是它所在的路径，at 是这条消息的到达时间。
func walkFields(v any, path string, at int64, aggs map[string]*fieldAgg, maxPoints int, overflow *bool) {
	switch x := v.(type) {
	case map[string]any:
		if len(x) == 0 {
			markType(aggs, path, "object", overflow)
			return
		}
		for k, child := range x {
			walkFields(child, joinPath(path, k), at, aggs, maxPoints, overflow)
		}
	case []any:
		if len(x) == 0 {
			markType(aggs, path, "array", overflow)
			return
		}
		for _, child := range x {
			walkFields(child, path+"[]", at, aggs, maxPoints, overflow)
		}
	default:
		a := aggOf(aggs, path)
		if a == nil {
			*overflow = true
			return
		}
		a.add(v, at, maxPoints)
	}
}

// markType 记下某个路径上出现过空对象或空数组（kind 是 object 或 array），不记出现次数。
func markType(aggs map[string]*fieldAgg, path, kind string, overflow *bool) {
	if a := aggOf(aggs, path); a != nil {
		a.types[kind] = true
	} else {
		*overflow = true
	}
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
	if i := utf8.RuneCountInString(s); i > statValueRunes {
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

// sortedTypes 把出现过的类型按字母顺序列出来。
func sortedTypes(m map[string]bool) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}
