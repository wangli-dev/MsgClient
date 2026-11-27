package core

import (
	"bytes"
	"encoding/json"
	"math"
	"sort"
	"strconv"
	"strings"
	"unicode/utf8"
)

const (
	digestMaxFields  = 3  // 一条变化摘要里最多列出几个变化了的字段
	digestValueRunes = 28 // 摘要里一个值最多保留多少个字符
)

// Digest 说明一条消息相对同主题上一条消息的变化，消息列表用它代替“内容的前半段”。
type Digest struct {
	Same  bool   `json:"same"`  // 和上一条的内容完全一样
	First bool   `json:"first"` // 这个主题最早的一条消息，没有可比的
	Text  string `json:"text"`  // 变化了的字段和它现在的值；内容不是 JSON 时是这条消息开头的摘要
}

// DiffDigest 比较一条消息和它前面那条，得出变化摘要。prev 为空表示没有前一条。
// 摘要只在消息被显示出来时才计算，接收消息时不花任何代价。
func DiffDigest(cur, prev *Stored) Digest {
	if prev == nil {
		text := cur.Preview
		if text == "" {
			text = "(空)"
		}
		return Digest{First: true, Text: text}
	}
	if bytes.Equal(cur.Payload, prev.Payload) {
		return Digest{Same: true}
	}
	var a, b any
	if json.Unmarshal(cur.Payload, &a) != nil || json.Unmarshal(prev.Payload, &b) != nil {
		return Digest{Text: cur.Preview}
	}
	var parts []string
	changedFields(a, b, "$", &parts)
	if len(parts) == 0 {
		// 解析出来完全一样，只是空白或者键的顺序不同
		return Digest{Text: "只是格式不同"}
	}
	return Digest{Text: strings.Join(parts, "  ")}
}

// changedFields 找出 cur 相对 prev 变化了的叶子字段，把“路径=现在的值”追加到 out，最多追加 digestMaxFields 条。
// path 是当前这一层的路径，根是空串。路径前面带加号表示上一条里没有这个字段，带减号表示这一条里没有了。
func changedFields(cur, prev any, path string, out *[]string) {
	if len(*out) >= digestMaxFields {
		return
	}
	switch c := cur.(type) {
	case map[string]any:
		p, _ := prev.(map[string]any)
		for _, k := range sortedKeys(c) {
			if len(*out) >= digestMaxFields {
				return
			}
			at := joinPath(path, k)
			cv, inCur := c[k]
			pv, inPrev := p[k]
			switch {
			case !inPrev:
				*out = append(*out, "+"+at+"="+brief(cv))
			case !inCur:
				*out = append(*out, "-"+at)
			default:
				compareValues(cv, pv, at, out)
			}
		}
	case []any:
		p, _ := prev.([]any)
		for i := 0; i < len(c) && len(*out) < digestMaxFields; i++ {
			at := path + "[" + strconv.Itoa(i) + "]"
			if i >= len(p) {
				*out = append(*out, "+"+at+"="+brief(c[i]))
				continue
			}
			compareValues(c[i], p[i], at, out)
		}
	}
}

// compareValues 比较同一个位置上的两个值：都是容器就继续往下找，否则不一样就记一条。
func compareValues(cur, prev any, path string, out *[]string) {
	switch c := cur.(type) {
	case map[string]any:
		if p, ok := prev.(map[string]any); ok {
			changedFields(c, p, path, out)
			return
		}
	case []any:
		if p, ok := prev.([]any); ok {
			changedFields(c, p, path, out)
			return
		}
	}
	if len(*out) >= digestMaxFields {
		return
	}
	if !equalValue(cur, prev) {
		*out = append(*out, path+"="+brief(cur))
	}
}

// equalValue 判断两个解析出来的 JSON 值是不是一样。
func equalValue(a, b any) bool {
	switch x := a.(type) {
	case nil:
		return b == nil
	case bool:
		y, ok := b.(bool)
		return ok && x == y
	case float64:
		y, ok := b.(float64)
		return ok && x == y
	case string:
		y, ok := b.(string)
		return ok && x == y
	case map[string]any:
		y, ok := b.(map[string]any)
		return ok && len(x) == len(y) && sameContainer(x, y)
	case []any:
		y, ok := b.([]any)
		return ok && len(x) == len(y) && sameContainer(x, y)
	}
	return false
}

// sameContainer 判断两个同样大小的容器里有没有不一样的地方。调用方要先确认两个值是同一种容器。
func sameContainer(a, b any) bool {
	var probe []string
	changedFields(a, b, "", &probe)
	return len(probe) == 0
}

// brief 把一个值写成摘要里显示的简短形式，太长的截断。
func brief(v any) string {
	var s string
	switch x := v.(type) {
	case nil:
		s = "null"
	case bool:
		s = strconv.FormatBool(x)
	case float64:
		s = briefNumber(x)
	case string:
		s = x
	default:
		raw, err := json.Marshal(v)
		if err != nil {
			s = "…"
		} else {
			s = string(raw)
		}
	}
	if utf8.RuneCountInString(s) > digestValueRunes {
		s = string([]rune(s)[:digestValueRunes]) + "…"
	}
	return s
}

// briefNumber 把数字写成摘要里显示的简短形式：整数照写，小数最多留四位，再小的数用三位有效数字。
// 传感器数据的小数位往往很长，全写出来在列表里既看不清也放不下。
func briefNumber(x float64) string {
	if x == math.Trunc(x) && math.Abs(x) < 1e15 {
		return strconv.FormatInt(int64(x), 10)
	}
	s := strings.TrimRight(strings.TrimRight(strconv.FormatFloat(x, 'f', 4, 64), "0"), ".")
	if s == "" || s == "-" {
		s = strconv.FormatFloat(x, 'g', 3, 64)
	}
	return s
}

// sortedKeys 按字母顺序列出一个 JSON 对象的键，让摘要的字段顺序稳定。
func sortedKeys(m map[string]any) []string {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return keys
}
