package core

import (
	"encoding/json"
	"strconv"
	"strings"
	"time"
)

// timeLayouts 是载荷里的发送时间可能用的几种文本格式。
var timeLayouts = []string{time.RFC3339Nano, time.RFC3339, "2006-01-02 15:04:05.999", "2006-01-02 15:04:05", "2006/01/02 15:04:05"}

// LatencyMillis 按字段路径从 JSON 载荷里取出发送时间，返回它到 recvAt 经过了多少毫秒。
// 算不出来时返回 -1。消息协议本身不带发送时间，所以延迟只能靠载荷里的时间字段来算。
// field 是用点号连接的路径，例如 data.timestamp；路径上遇到数组时取第一个元素。
// 发送时间是数字时按大小判断单位：不小于 10^12 当作毫秒，不小于 10^8 当作秒；是文本时先当数字，再按日期时间解析。
func LatencyMillis(payload []byte, field string, recvAt time.Time) int64 {
	sent, ok := sendTime(payload, field)
	if !ok {
		return -1
	}
	return recvAt.Sub(sent).Milliseconds()
}

// sendTime 取出发送时间。
func sendTime(payload []byte, field string) (time.Time, bool) {
	var root any
	if err := json.Unmarshal(payload, &root); err != nil {
		return time.Time{}, false
	}
	cur := root
	for _, seg := range strings.Split(field, ".") {
		switch v := cur.(type) {
		case map[string]any:
			cur = v[seg]
		case []any:
			if len(v) == 0 {
				return time.Time{}, false
			}
			if m, ok := v[0].(map[string]any); ok {
				cur = m[seg]
			} else {
				cur = nil
			}
		default:
			return time.Time{}, false
		}
	}
	switch v := cur.(type) {
	case float64:
		return numberTime(v)
	case string:
		if n, err := strconv.ParseFloat(strings.TrimSpace(v), 64); err == nil {
			return numberTime(n)
		}
		for _, layout := range timeLayouts {
			if t, err := time.ParseInLocation(layout, strings.TrimSpace(v), time.Local); err == nil {
				return t, true
			}
		}
	}
	return time.Time{}, false
}

// numberTime 把一个时间戳换成时间。换不出来时返回 false。
func numberTime(v float64) (time.Time, bool) {
	switch {
	case v >= 1e12:
		return time.UnixMilli(int64(v)), true
	case v >= 1e8:
		sec := int64(v)
		return time.Unix(sec, int64((v-float64(sec))*1e9)), true
	}
	return time.Time{}, false
}
