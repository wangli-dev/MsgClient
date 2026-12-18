package app

import (
	"errors"
	"runtime"
	"strings"
)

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

// HardwareAccel 返回内置浏览器要不要用显卡画界面。设置里写过就按写的；没写过时按平台取默认：
// Windows 上关着——画面由处理器画，启动少占三十多 MB、不占显卡，实测刷新和滚动的帧节奏不变，
// 只有正在滚动的那几秒处理器多用一些（2026-12-14 用户：启动就占 200MB）；其它平台保持开着，没有在那上面实测过。
// 主程序在创建窗口之前调用：浏览器的启动参数只在创建时给一次，改了设置要重新打开程序才生效。
func (a *App) HardwareAccel() bool {
	if on := a.store.Settings().HwAccel; on != nil {
		return *on
	}
	return runtime.GOOS != "windows"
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
