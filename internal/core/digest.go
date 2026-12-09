package core

import (
	"encoding/json"
	"math"
	"sort"
	"strconv"
	"strings"
	"unicode/utf8"
)

// briefValueRunes 是一个值的简写最多保留多少个字符。
const briefValueRunes = 28

// 这几个函数把 JSON 里的一个值写成简短的形式：统计的字段清单用它写“最新一次的取值”，翻译用它写取值的说明。
// （这个文件原来还有一条消息相对上一条的变化摘要，2026-12-08 按用户的要求整个去掉了，只留下这几个还有人在用的。）

// brief 把一个值写成简短的形式，太长的截断。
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
	if utf8.RuneCountInString(s) > briefValueRunes {
		s = string([]rune(s)[:briefValueRunes]) + "…"
	}
	return s
}

// briefNumber 把数字写成简短的形式：整数照写，小数最多留四位，再小的数用三位有效数字。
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

// sortedKeys 按字母顺序列出一个 JSON 对象的键。
func sortedKeys(m map[string]any) []string {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return keys
}
