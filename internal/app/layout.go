package app

import (
	"errors"
	"strings"
)

// errBadLatencyField 表示延迟字段的路径里有不允许的字符。
var errBadLatencyField = errors.New("延迟字段只能由字母、数字和 . _ - [ ] 组成，例如 data.timestamp")

// SaveLayout 记住界面上各个部分的大小和位置，下次打开时恢复。界面在它们变化之后调用，不需要很及时。
func (a *App) SaveLayout(l Layout) error {
	st := a.store.Settings()
	st.Layout = l
	return a.store.SaveSettings(st)
}

// WindowLayout 返回上次记住的窗口和各个面板的大小。为零值的项由使用方补默认值。
func (a *App) WindowLayout() Layout {
	return a.store.Settings().Layout
}

// ConnectionPassword 返回一个连接保存的密码，没有保存过时返回空串。
// 编辑窗口用它把密码填出来，让用户能看到自己保存的是什么。
func (a *App) ConnectionPassword(id string) string {
	return a.store.Password(id)
}

// ListGroups 返回自定义分组的名字，按创建的先后。
func (a *App) ListGroups() []string {
	return a.store.Groups()
}

// CreateGroup 新建一个自定义分组。
func (a *App) CreateGroup(name string) error {
	name = strings.TrimSpace(name)
	if name == "" {
		return errors.New("请填写分组名称")
	}
	return a.store.CreateGroup(name)
}

// RenameGroup 给一个自定义分组改名，属于它的连接跟着改。
func (a *App) RenameGroup(old, name string) error {
	name = strings.TrimSpace(name)
	if name == "" {
		return errors.New("请填写分组名称")
	}
	return a.store.RenameGroup(old, name)
}

// DeleteGroup 删除一个自定义分组，里面的连接变成未分组。
func (a *App) DeleteGroup(name string) error {
	return a.store.DeleteGroup(name)
}

// SetConnectionGroup 把一个连接放进某个自定义分组，name 为空表示移出分组。
func (a *App) SetConnectionGroup(id, name string) error {
	return a.store.SetGroup(id, name)
}

// ReorderConnections 按给定的编号顺序重新排列连接列表，用来让用户手动排序。
// ids 里没有的连接按原来的相对顺序排在后面。
func (a *App) ReorderConnections(ids []string) error {
	return a.store.Reorder(ids)
}
