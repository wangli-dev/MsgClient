// 从日志文件里读历史消息：内存里的历史被淘汰了、或者程序重新打开以后，消息列表继续往更早的方向翻时接着读日志。
// 本次会话的消息沿用原来的流水号（都在 seqBase 之后）；以前会话的消息按到达时间合成一个更小的流水号
// （毫秒 ×1000 + 微秒），都比本次会话的小，列表按流水号排出来的先后就是实际到达的先后。
package app

import (
	"bytes"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// logMsgHit 是从日志里读到的一条消息（只带元数据，载荷按需再读）。
type logMsgHit struct {
	head logHead
	seq  uint64
}

// logPayloadData 是从日志里读回来的一条消息载荷。
type logPayloadData struct {
	payload []byte
	binary  bool
}

// logSeqFor 给日志里的一条消息定流水号：本次会话的用写入时记下的流水号，以前会话的按到达时间合成。
func (s *session) logSeqFor(h *logHead) uint64 {
	if h.Seq > 0 && s.seqBase > 0 && h.Seq >= s.seqBase {
		return h.Seq
	}
	return h.synthSeq()
}

// topicUnder 判断主题是否属于选中的节点（节点完整地址为空表示根节点，下面所有主题都算）。
func topicUnder(topic, full string) bool {
	if full == "" {
		return true
	}
	return topic == full || strings.HasPrefix(topic, full+"/")
}

// logFiles 列出连接日志目录里的日志文件（含压缩分片和旧版文件），按时间从新到旧。
func (a *App) logFiles(id string) []string {
	files := listLogFiles(a.connLogDir(id))
	out := make([]string, len(files))
	for i, f := range files {
		out[i] = f.path
	}
	return out
}

// logHitInfo 把日志里的消息元数据整理成发给界面的摘要。
func (s *session) logHitInfo(h logMsgHit) MessageInfo {
	hd := h.head
	binary := hd.Binary || hd.Format == "binary"
	format := hd.Format
	if format == "" {
		if binary {
			format = "binary"
		} else {
			format = "text"
		}
	}
	at := hd.At
	if at == 0 && hd.Nano > 0 {
		at = hd.Nano / int64(time.Millisecond)
	}
	seq := h.seq
	if seq == 0 {
		seq = s.logSeqFor(&hd)
	}
	return MessageInfo{
		Seq: seq, Topic: hd.Topic, RecvAt: at, QoS: hd.QoS, Retain: hd.Retain,
		Binary: binary, Size: hd.Size, Truncated: hd.Truncated, Out: hd.Dir == "out",
		Key: hd.Key, Format: format, Preview: hd.Text, Trans: hd.Trans,
	}
}

// readLogHitsOlder 从日志里读出属于 full 这个主题范围、到达时间早于 cutoffNano（纳秒）的最新 limit 条消息，
// 按到达时间从旧到新返回。limit 条收满了就停，不把更早的扫一遍。压缩分片一边解压一边读，只用一个小环留最新的几条。
func (s *session) readLogHitsOlder(full string, cutoffNano int64, limit int) []logMsgHit {
	if limit <= 0 {
		return nil
	}
	cutDay := time.Unix(0, cutoffNano).Format(logDayLayout)
	var newestFirst []logMsgHit
	pick := func(line []byte) (logMsgHit, bool) {
		h, _, ok := parseLogLine(line)
		if !ok || h.Kind != LogMsg {
			return logMsgHit{}, false
		}
		if h.recvNano() >= cutoffNano {
			return logMsgHit{}, false
		}
		if !topicUnder(h.Topic, full) {
			return logMsgHit{}, false
		}
		return logMsgHit{head: h, seq: s.logSeqFor(&h)}, true
	}
	for _, f := range listLogFiles(s.app.connLogDir(s.conn.ID)) {
		if len(newestFirst) >= limit {
			break
		}
		// 整份文件都在 cutoff 之后（日期更晚，或者第一行的到达时间就已经不早于 cutoff）：不用解压它
		if f.dayKey > cutDay {
			continue
		}
		if first, ok := logFileFirstHead(f.path); ok && first.recvNano() >= cutoffNano {
			continue
		}
		if !f.compressed {
			_ = readLinesReverse(f.path, -1, func(line []byte) bool {
				if len(newestFirst) >= limit {
					return false
				}
				line = bytes.TrimRight(line, "\r\n")
				if len(line) == 0 {
					return true
				}
				if m, ok := pick(line); ok {
					newestFirst = append(newestFirst, m)
				}
				return true
			})
			continue
		}
		remaining := limit - len(newestFirst)
		ring := make([]logMsgHit, remaining)
		count := 0
		_ = scanLogFile(f.path, -1, func(raw []byte) bool {
			line := bytes.TrimRight(raw, "\r\n")
			if len(line) == 0 {
				return true
			}
			if m, ok := pick(line); ok {
				ring[count%remaining] = m
				count++
			}
			return true
		})
		take := count
		if take > remaining {
			take = remaining
		}
		for k := 1; k <= take; k++ {
			newestFirst = append(newestFirst, ring[(count-k)%remaining])
		}
	}
	out := make([]logMsgHit, len(newestFirst))
	for i := range newestFirst {
		out[len(newestFirst)-1-i] = newestFirst[i]
	}
	return out
}

// logHitsInfos 把日志消息元数据批量转成摘要。
func (s *session) logHitsInfos(hits []logMsgHit) []MessageInfo {
	if len(hits) == 0 {
		return nil
	}
	out := make([]MessageInfo, len(hits))
	for i := range hits {
		out[i] = s.logHitInfo(hits[i])
	}
	return out
}

// findLogHeadBySeq 在日志里按流水号找一条消息的元数据；withPayload 为真时同时把载荷读出来。
func (s *session) findLogHeadBySeq(seq uint64, withPayload bool) (logHead, []byte, bool) {
	files := s.app.logFiles(s.conn.ID)
	// 按时间合成的流水号能直接算出是哪一天，只读那一天的日志文件（含压缩分片）
	if s.seqBase > 0 && seq < s.seqBase {
		dayKey := time.UnixMilli(int64(seq / 1000)).Format(logDayLayout)
		var dayFiles []string
		for _, path := range files {
			if f, ok := parseLogFileName(filepath.Base(path)); ok && f.dayKey == dayKey {
				dayFiles = append(dayFiles, path)
			}
		}
		files = dayFiles
	}
	for _, path := range files {
		var found logHead
		var payload []byte
		ok := false
		check := func(line []byte) bool {
			line = bytes.TrimRight(line, "\r\n")
			if len(line) == 0 {
				return true
			}
			h, p, parsed := parseLogLine(line)
			if !parsed || h.Kind != LogMsg {
				return true
			}
			if s.logSeqFor(&h) != seq {
				return true
			}
			found, ok = h, true
			if withPayload {
				payload = p
			}
			return false
		}
		if strings.HasSuffix(path, ".gz") {
			_ = scanLogFile(path, -1, check)
		} else {
			_ = readLinesReverse(path, -1, check)
		}
		if ok {
			return found, payload, true
		}
	}
	return logHead{}, nil, false
}

// loadLogPayloads 一次从日志里取回一批消息的载荷（按流水号索引），用来做完整内容查找和字段筛选。
func (s *session) loadLogPayloads(seqs []uint64) map[uint64]logPayloadData {
	out := make(map[uint64]logPayloadData)
	if len(seqs) == 0 {
		return out
	}
	want := make(map[uint64]bool, len(seqs))
	minDay, maxDay := "", ""
	allSynthetic := s.seqBase > 0
	for _, seq := range seqs {
		want[seq] = true
		if seq >= s.seqBase {
			allSynthetic = false
		}
		d := time.UnixMilli(int64(seq / 1000)).Format(logDayLayout)
		if minDay == "" || d < minDay {
			minDay = d
		}
		if d > maxDay {
			maxDay = d
		}
	}
	check := func(line []byte) bool {
		if len(out) >= len(want) {
			return false
		}
		line = bytes.TrimRight(line, "\r\n")
		if len(line) == 0 {
			return true
		}
		h, payload, parsed := parseLogLine(line)
		if !parsed || h.Kind != LogMsg {
			return true
		}
		seq := s.logSeqFor(&h)
		if !want[seq] {
			return true
		}
		if _, done := out[seq]; done {
			return true
		}
		out[seq] = logPayloadData{payload: payload, binary: h.Binary || h.Format == "binary"}
		return true
	}
	for _, f := range listLogFiles(s.app.connLogDir(s.conn.ID)) {
		if len(out) >= len(want) {
			break
		}
		// 要找的都是按时间合成的流水号时，日期不在范围内的文件不用打开
		if allSynthetic && (f.dayKey < minDay || f.dayKey > maxDay) {
			continue
		}
		path := f.path
		if strings.HasSuffix(path, ".gz") {
			_ = scanLogFile(path, -1, check)
		} else {
			_ = readLinesReverse(path, -1, check)
		}
	}
	return out
}

// ShowLogFile 在系统的文件管理器里打开一条连接最近的日志文件（文件存在时顺手选中它）；还没有日志文件时打开日志目录。
func (a *App) ShowLogFile(id string) error {
	if _, ok := a.store.Get(id); !ok {
		return fmt.Errorf("连接不存在")
	}
	if a.host == nil {
		return nil
	}
	dir := a.connLogDir(id)
	if files := listLogFiles(dir); len(files) > 0 {
		return a.host.ShowInFolder(files[0].path)
	}
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return fmt.Errorf("创建日志目录失败: %w", err)
	}
	return a.host.ShowInFolder(dir)
}
