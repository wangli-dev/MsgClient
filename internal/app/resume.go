package app

import (
	"strings"
	"sync"
	"time"
)

// ResumeTab 是界面重载前记下的一个页签：哪条连接、选中的是哪个主题。
type ResumeTab struct {
	ID    string `json:"id"`              // 连接编号
	Topic string `json:"topic,omitempty"` // 这个页签里选中的主题（完整地址），没选时为空
}

// ResumeState 是界面重载之前记下的现场：打开着哪些页签、当前停在哪个页签。
// 界面内存超限自动重载时用（mem.go 的 checkUiMemory）：桌面端的会话不随界面重载而断开，
// 界面重新起来之后按这份现场把页签重新打开、选中原来的主题。只放在内存里，不落盘。
type ResumeState struct {
	Tabs    []ResumeTab `json:"tabs"`
	Active  string      `json:"active"`  // 当前停在的页签（连接编号）
	SavedAt int64       `json:"savedAt"` // 记下的时刻（毫秒时间戳）
}

var (
	resumeMu    sync.Mutex
	resumeSaved ResumeState
)

// SaveResume 记下界面重载前的现场。连接已经不存在的页签不记。
func (a *App) SaveResume(state ResumeState) error {
	tabs := make([]ResumeTab, 0, len(state.Tabs))
	for _, t := range state.Tabs {
		t.ID, t.Topic = strings.TrimSpace(t.ID), strings.TrimSpace(t.Topic)
		if t.ID == "" {
			continue
		}
		if _, ok := a.store.Get(t.ID); !ok {
			continue
		}
		tabs = append(tabs, t)
	}
	if len(tabs) == 0 {
		state.Active = ""
	}
	resumeMu.Lock()
	resumeSaved = ResumeState{Tabs: tabs, Active: strings.TrimSpace(state.Active), SavedAt: time.Now().UnixMilli()}
	resumeMu.Unlock()
	return nil
}

// GetResume 取出界面重载前记下的现场，取过就清掉。只认三分钟之内记下的：更早的不恢复（记下之后界面没有重载、
// 或者中途出过别的事），免得哪次打开程序突然冒出一堆页签。
func (a *App) GetResume() ResumeState {
	resumeMu.Lock()
	defer resumeMu.Unlock()
	st := resumeSaved
	resumeSaved = ResumeState{}
	if st.SavedAt == 0 || time.Now().UnixMilli()-st.SavedAt > 3*60*1000 {
		return ResumeState{}
	}
	return st
}
