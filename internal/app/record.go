package app

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/wangli-dev/MsgClient/internal/core"
)

// RecordOptions 是开始一次录制的参数。
type RecordOptions struct {
	Topics []string `json:"topics"` // 只录制匹配这些主题过滤器的消息，为空表示整个连接。写法同 MQTT 的主题过滤器
	Format string   `json:"format"` // jsonl 或 txt，为空时用 jsonl
	Pretty bool     `json:"pretty"` // 文本格式里，内容是 JSON 的消息美化后再写
	Note   string   `json:"note"`   // 备注，例如想让 AI 重点分析什么，写在文件的开头和结尾
}

// RecordState 是一个连接的录制状态。没在录制时是上一次录制的结果，还没录过时各项都是零值。
type RecordState struct {
	On       bool     `json:"on"`       // 是不是正在录制
	Topics   []string `json:"topics"`   // 录制的主题范围，为空表示整个连接
	Format   string   `json:"format"`   // jsonl 或 txt
	Path     string   `json:"path"`     // 录制文件
	Messages uint64   `json:"messages"` // 录了多少条
	Bytes    int64    `json:"bytes"`    // 文件有多大，字节
	Dropped  uint64   `json:"dropped"`  // 磁盘写入跟不上、没录进去的条数
	Since    int64    `json:"since"`    // 开始时间，毫秒时间戳
	Until    int64    `json:"until"`    // 结束时间，毫秒时间戳；正在录制时为 0
	Err      string   `json:"err"`      // 录制中途停下的原因，正常结束时为空
}

// recordRun 是一个连接上的一次录制。录制结束后 rec 为空，只留着结果给界面看。
type recordRun struct {
	rec   *core.Recorder
	state RecordState
}

// StartRecord 开始录制一个连接收到的消息（以及本程序在这个连接上发出的消息），写进数据目录下 recordings 里的一个新文件。
// 这个连接上已经在录制的话，那一次先收尾。录制的范围可以是整个连接，也可以是几个主题过滤器。
func (a *App) StartRecord(id string, opt RecordOptions) (RecordState, error) {
	s, err := a.session(id)
	if err != nil {
		return RecordState{}, err
	}
	if opt.Format == "" {
		opt.Format = core.RecordJSONL
	}
	topics := recordTopics(opt.Topics)
	name := fileSafe(strings.TrimSpace(s.conn.Name))
	if name == "" {
		name = "record"
	}
	ext := "jsonl"
	if opt.Format == core.RecordText {
		ext = "txt"
	}
	path := filepath.Join(a.recordDir(), fmt.Sprintf("%s-%s.%s", name, time.Now().Format("20060102-150405"), ext))
	rec, err := core.StartRecorder(core.RecordConfig{
		Path: path, Format: opt.Format, Pretty: opt.Pretty, Match: recordMatcher(topics),
		Meta: core.RecordMeta{
			Connection: s.conn.Name, Protocol: protocolLabel(s.conn), Address: connAddress(s.conn),
			Topics: topics, StartedAt: time.Now().Format(time.RFC3339), Note: opt.Note,
		},
	})
	if err != nil {
		return RecordState{}, err
	}
	a.finishRecord(s)
	run := &recordRun{rec: rec, state: RecordState{
		On: true, Topics: topics, Format: opt.Format, Path: path, Since: time.Now().UnixMilli(),
	}}
	a.mu.Lock()
	a.records[id] = run
	a.mu.Unlock()
	s.pipe.SetRecorder(rec)
	scope := "整个连接"
	if len(topics) > 0 {
		scope = strings.Join(topics, "、")
	}
	s.log(LogRecord, LogOK, "开始录制 "+scope+"，文件："+path)
	return a.RecordState(id), nil
}

// StopRecord 停止录制并收尾：还没写完的消息写完，在文件结尾写上汇总。没有在录制时什么都不做。
func (a *App) StopRecord(id string) (RecordState, error) {
	s, err := a.session(id)
	if err != nil {
		return RecordState{}, err
	}
	state := a.finishRecord(s)
	if state.Path == "" {
		return a.RecordState(id), nil
	}
	return state, nil
}

// RecordState 返回一个连接的录制状态，正在录制时带最新的进度。
func (a *App) RecordState(id string) RecordState {
	a.mu.Lock()
	run := a.records[id]
	var state RecordState
	stalled := false
	if run != nil {
		state = run.state
		if run.rec != nil {
			t := run.rec.Totals()
			run.state.Messages, run.state.Bytes, run.state.Dropped = t.Messages, t.Bytes, t.Dropped
			state, stalled = run.state, t.Err != ""
		}
	}
	a.mu.Unlock()
	if !stalled {
		return state
	}
	// 录制器自己停下了（文件到了上限，或者写盘出错）：把尾巴收好，界面上就能看到停下的原因
	if s, err := a.session(id); err == nil {
		return a.finishRecord(s)
	}
	return state
}

// RecordFile 读回录制文件的内容，用来复制给 AI。maxBytes 是最多读多少字节，超过的部分不读，返回的第二个值说明有没有读全。
func (a *App) RecordFile(id string, maxBytes int) (string, bool, error) {
	a.mu.Lock()
	run := a.records[id]
	a.mu.Unlock()
	if run == nil || run.state.Path == "" {
		return "", false, errors.New("还没有录制文件")
	}
	if maxBytes <= 0 {
		maxBytes = 8 << 20
	}
	raw, err := os.ReadFile(run.state.Path)
	if err != nil {
		return "", false, fmt.Errorf("读取录制文件失败: %w", err)
	}
	full := len(raw) <= maxBytes
	if !full {
		raw = raw[:maxBytes]
	}
	return strings.ToValidUTF8(string(raw), "�"), full, nil
}

// DiscardRecord 删掉上一次的录制文件。正在录制时不能删。
func (a *App) DiscardRecord(id string) error {
	a.mu.Lock()
	run := a.records[id]
	if run == nil {
		a.mu.Unlock()
		return nil
	}
	if run.rec != nil {
		a.mu.Unlock()
		return errors.New("正在录制，先停止再删除")
	}
	delete(a.records, id)
	a.mu.Unlock()
	if err := os.Remove(run.state.Path); err != nil && !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("删除录制文件失败: %w", err)
	}
	return nil
}

// ShowRecordFolder 在系统的文件管理器里打开录制文件所在的文件夹。
func (a *App) ShowRecordFolder(id string) error {
	a.mu.Lock()
	run := a.records[id]
	a.mu.Unlock()
	if run == nil || run.state.Path == "" {
		return errors.New("还没有录制文件")
	}
	if a.host == nil {
		return nil
	}
	return a.host.ShowInFolder(filepath.Dir(run.state.Path))
}

// finishRecord 结束一个连接上正在进行的录制并收尾，返回它的结果。没有在录制时返回零值。
func (a *App) finishRecord(s *session) RecordState {
	a.mu.Lock()
	run := a.records[s.conn.ID]
	if run == nil || run.rec == nil {
		a.mu.Unlock()
		return RecordState{}
	}
	rec := run.rec
	run.rec = nil
	a.mu.Unlock()
	s.pipe.SetRecorder(nil)
	t, _ := rec.Close()
	a.mu.Lock()
	run.state.Messages, run.state.Bytes, run.state.Dropped, run.state.Err = t.Messages, t.Bytes, t.Dropped, t.Err
	run.state.On, run.state.Until = false, time.Now().UnixMilli()
	state := run.state
	a.mu.Unlock()
	text := fmt.Sprintf("录制结束，共 %d 条，%s，文件：%s", t.Messages, recordSize(t.Bytes), state.Path)
	if t.Err != "" {
		s.log(LogRecord, LogFault, text+"。中途停止："+t.Err)
	} else {
		s.log(LogRecord, LogInfo, text)
	}
	return state
}

// dropRecord 丢掉一个连接的录制：还在录的先停掉，录完的结果也从内存里去掉。文件留着，关页签不影响已经录好的文件。
func (a *App) dropRecord(id string) {
	if s, err := a.session(id); err == nil {
		a.finishRecord(s)
	}
	a.mu.Lock()
	delete(a.records, id)
	a.mu.Unlock()
}

// recordDir 返回录制文件存放的目录（数据目录下的 recordings 子目录），不存在时创建。
func (a *App) recordDir() string {
	_ = os.MkdirAll(a.dirs.Recordings, 0o755)
	return a.dirs.Recordings
}

// recordSize 把字节数写成带单位的简写，用在日志里。
func recordSize(n int64) string {
	switch {
	case n < 1024:
		return fmt.Sprintf("%d 字节", n)
	case n < 1024*1024:
		return fmt.Sprintf("%.1f KB", float64(n)/1024)
	default:
		return fmt.Sprintf("%.2f MB", float64(n)/1024/1024)
	}
}
