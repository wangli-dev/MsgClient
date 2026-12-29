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

// SaveLastSession 记下当前打开的连接页签（和每个页签选中的主题），写进配置等下次启动时问要不要恢复。
// 只留还存在的连接和空白页签以外的页签；同一编号只留一条。前端在页签变化时调它（防抖），退出前也会再写一次。
func (a *App) SaveLastSession(state ResumeState) error {
	tabs := make([]ResumeTab, 0, len(state.Tabs))
	seen := make(map[string]bool, len(state.Tabs))
	for _, t := range state.Tabs {
		id, topic := strings.TrimSpace(t.ID), strings.TrimSpace(t.Topic)
		if id == "" || seen[id] {
			continue
		}
		if _, ok := a.store.Get(id); !ok {
			continue
		}
		seen[id] = true
		tabs = append(tabs, ResumeTab{ID: id, Topic: topic})
	}
	active := strings.TrimSpace(state.Active)
	if active != "" && !seen[active] {
		active = ""
	}
	if active == "" && len(tabs) > 0 {
		active = tabs[len(tabs)-1].ID
	}
	return a.store.SetLastSession(ResumeState{Tabs: tabs, Active: active, SavedAt: time.Now().UnixMilli()})
}

// GetLastSession 取出上次关闭时落盘的连接页签，给启动时的“是否恢复上次关闭时的连接”提示用。
// 已经被删掉的连接不返回；取过不清掉：用户选完后前端会把当前的页签（恢复后的或空的）重新写回来。
func (a *App) GetLastSession() ResumeState {
	st := a.store.LastSession()
	if len(st.Tabs) == 0 {
		return ResumeState{}
	}
	tabs := make([]ResumeTab, 0, len(st.Tabs))
	for _, t := range st.Tabs {
		if _, ok := a.store.Get(t.ID); !ok {
			continue
		}
		tabs = append(tabs, t)
	}
	if len(tabs) == 0 {
		return ResumeState{}
	}
	active := st.Active
	found := false
	for _, t := range tabs {
		if t.ID == active {
			found = true
			break
		}
	}
	if !found {
		active = ""
	}
	return ResumeState{Tabs: tabs, Active: active, SavedAt: st.SavedAt}
}
