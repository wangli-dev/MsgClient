package app

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sync"
)

const (
	historyFile    = "history.json" // 发送历史的保存位置
	historyPerConn = 1000           // 每个连接最多保留的发送记录
)

// PublishRequest 是界面发来的一次发送请求。
type PublishRequest struct {
	Topic    string `json:"topic"`         // 目标主题
	Payload  string `json:"payload"`       // 文本内容，或按 encoding 编码后的内容
	Encoding string `json:"encoding"`      // utf8（默认）、base64、hex
	Format   string `json:"format"`        // 界面使用的内容类型：json、text、hex
	QoS      byte   `json:"qos"`           // 服务质量等级
	Retain   bool   `json:"retain"`        // 是否作为保留消息发送
	Binary   bool   `json:"binary"`        // 通用 WebSocket：按二进制帧发送
	Key      string `json:"key,omitempty"` // 消息的键，协议有这个概念时才有（Kafka）
}

// PublishRecord 是一条发送历史。
type PublishRecord struct {
	Seq      int64  `json:"seq"`    // 历史内的流水号，越新越大
	ConnID   string `json:"connId"` // 所属连接
	Time     int64  `json:"time"`   // 发送时间，毫秒时间戳
	Topic    string `json:"topic"`
	Payload  string `json:"payload"`
	Encoding string `json:"encoding"`
	Format   string `json:"format"`
	QoS      byte   `json:"qos"`
	Retain   bool   `json:"retain"`
	Binary   bool   `json:"binary"`
	Key      string `json:"key,omitempty"` // 消息的键，协议有这个概念时才有（Kafka）
	Millis   int64  `json:"millis"`        // 从发出到收到确认的耗时，毫秒
	Error    string `json:"error"`         // 失败原因，成功时为空
	Starred  bool   `json:"starred"`       // 是否收藏为模板
}

// History 保存每个连接的发送历史：内存里按连接分开，每次变化都写回文件。
// 所有方法可以并发调用。
type History struct {
	mu    sync.Mutex
	path  string
	seq   int64
	items map[string][]PublishRecord // 每个连接的记录，从旧到新
}

type historyData struct {
	Seq   int64                      `json:"seq"`
	Items map[string][]PublishRecord `json:"items"`
}

// OpenHistory 打开发送历史文件，不存在时创建。
// dir 是数据目录。
func OpenHistory(dir string) (*History, error) {
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return nil, fmt.Errorf("创建数据目录失败: %w", err)
	}
	h := &History{path: filepath.Join(dir, historyFile), items: make(map[string][]PublishRecord)}
	raw, err := os.ReadFile(h.path)
	if err != nil {
		return h, nil // 文件不存在或读不了都从空历史开始
	}
	var f historyData
	if err := json.Unmarshal(raw, &f); err == nil && f.Items != nil {
		h.items, h.seq = f.Items, f.Seq
	}
	return h, nil
}

// Add 记录一次发送，返回带流水号的记录。
func (h *History) Add(rec PublishRecord) PublishRecord {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.seq++
	rec.Seq = h.seq
	list := append(h.items[rec.ConnID], rec)
	if len(list) > historyPerConn {
		// 超出上限时淘汰最旧的没收藏的记录，收藏的模板一直留着
		excess := 0
		for _, r := range list {
			if !r.Starred {
				excess++
			}
		}
		if excess -= historyPerConn; excess > 0 {
			kept := make([]PublishRecord, 0, len(list))
			for _, r := range list {
				if excess > 0 && !r.Starred {
					excess--
					continue
				}
				kept = append(kept, r)
			}
			list = kept
		}
	}
	h.items[rec.ConnID] = list
	h.saveLocked()
	return rec
}

// List 返回一个连接最近的 limit 条记录，最新的在前。limit 不大于 0 表示全部。
func (h *History) List(connID string, limit int) []PublishRecord {
	h.mu.Lock()
	defer h.mu.Unlock()
	list := h.items[connID]
	if limit <= 0 || limit > len(list) {
		limit = len(list)
	}
	out := make([]PublishRecord, limit)
	for i := 0; i < limit; i++ {
		out[i] = list[len(list)-1-i]
	}
	return out
}

// Count 返回一个连接存着多少条发送记录。清理弹框只要数量，不必把记录都搬一遍。
func (h *History) Count(connID string) int {
	h.mu.Lock()
	defer h.mu.Unlock()
	return len(h.items[connID])
}

// ToggleStar 切换一条记录的收藏状态，返回更新后的记录。
func (h *History) ToggleStar(connID string, seq int64) (PublishRecord, bool) {
	h.mu.Lock()
	defer h.mu.Unlock()
	for i, r := range h.items[connID] {
		if r.Seq == seq {
			r.Starred = !r.Starred
			h.items[connID][i] = r
			h.saveLocked()
			return r, true
		}
	}
	return PublishRecord{}, false
}

// Delete 删除一条记录。
func (h *History) Delete(connID string, seq int64) {
	h.mu.Lock()
	defer h.mu.Unlock()
	list := h.items[connID]
	for i, r := range list {
		if r.Seq == seq {
			h.items[connID] = append(list[:i:i], list[i+1:]...)
			h.saveLocked()
			return
		}
	}
}

// Clear 清空一个连接的发送历史。
func (h *History) Clear(connID string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if _, ok := h.items[connID]; ok {
		delete(h.items, connID)
		h.saveLocked()
	}
}

// saveLocked 把历史写回文件。调用方要已经加锁。
func (h *History) saveLocked() {
	raw, err := json.Marshal(historyData{Seq: h.seq, Items: h.items})
	if err != nil {
		return
	}
	tmp := h.path + ".tmp"
	if err := os.WriteFile(tmp, raw, 0o600); err != nil {
		return
	}
	_ = os.Rename(tmp, h.path)
}
