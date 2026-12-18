//go:build windows

package app

// 后台时把界面（WebView2）各进程的工作集清掉，把物理内存还给系统。
//
// 为什么需要：界面进程的内存是跟着它干的活涨的（每秒几次取数、重排文字，都要等内核回收）。
// 节拍停到 paused 之后界面不再干活、不再产生新的垃圾，但已经占着的物理页还在——
// 那些页在后台没人看，留着只是白占内存。EmptyWorkingSet 把它们换出到页面文件，
// 任务管理器里的“内存”立刻掉下来；回到前台一访问，缺的页自己读回来（实测恢复 21 毫秒，
// DOM 内容都在、查询 1～6 毫秒），用户感觉不到。
//
// 2026-12-15 实测（隐藏桌面、20 条/秒）：暂停后清一次，界面各进程合计 99MB → 2MB，
// 之后一分钟只回到 14MB 就稳住；同一时刻发布 100 条，桌面端 received 正好 +100、queueDrop 0、panics 0。
// 这比“后台重载界面”更彻底（重载要重新建页面、几十秒才稳下来），也不丢现场。
//
// 效率模式（SetProcessInformation + PROCESS_POWER_THROTTLING）也要更高的权限，跨进程设不上（Access denied），
// 所以只做 EmptyWorkingSet；界面不干活这件事已经由 UiCadence 管住了。

import (
	"os"
	"strings"
	"syscall"
	"unsafe"
)

var (
	modKernel32Trim      = syscall.NewLazyDLL("kernel32.dll")
	procCreateToolhelp32 = modKernel32Trim.NewProc("CreateToolhelp32Snapshot")
	procProcess32First   = modKernel32Trim.NewProc("Process32FirstW")
	procProcess32Next    = modKernel32Trim.NewProc("Process32NextW")
	modPsapi             = syscall.NewLazyDLL("psapi.dll")
	procEmptyWorkingSet  = modPsapi.NewProc("EmptyWorkingSet")
	procOpenProcessTrim  = modKernel32Trim.NewProc("OpenProcess")
	procCloseHandleTrim  = modKernel32Trim.NewProc("CloseHandle")
)

const (
	trimProcessQueryLimitedInformation = 0x1000
	trimProcessSetQuota                = 0x0100
)

// webviewPIDs 返回本进程名下所有 msedgewebview2.exe 的进程号（浏览器主进程和它的渲染、显卡、工具子进程）。
func webviewPIDs() []uint32 {
	snap, _, _ := procCreateToolhelp32.Call(th32csSnapProcess, 0)
	if snap == uintptr(syscall.InvalidHandle) {
		return nil
	}
	defer syscall.CloseHandle(syscall.Handle(snap))
	kids := make(map[uint32][]uint32)
	names := make(map[uint32]string)
	var e processEntry
	e.Size = processEntrySize
	r, _, _ := procProcess32First.Call(snap, uintptr(unsafe.Pointer(&e)))
	for r != 0 {
		names[e.ProcessID] = strings.ToLower(syscall.UTF16ToString(e.ExeFile[:]))
		kids[e.ParentProcessID] = append(kids[e.ParentProcessID], e.ProcessID)
		r, _, _ = procProcess32Next.Call(snap, uintptr(unsafe.Pointer(&e)))
	}
	self := uint32(os.Getpid())
	queue := []uint32{self}
	seen := map[uint32]bool{self: true}
	var out []uint32
	for len(queue) > 0 {
		id := queue[0]
		queue = queue[1:]
		for _, k := range kids[id] {
			if seen[k] {
				continue
			}
			seen[k] = true
			queue = append(queue, k)
			if names[k] == "msedgewebview2.exe" {
				out = append(out, k)
			}
		}
	}
	return out
}

// trimUiWorkingSet 把界面各进程的工作集清空，把物理内存还给系统。量没量成、清没清成都不报错：
// 这是一个尽力而为的优化，失败时界面照常（下次节拍变了还会再试）。
func trimUiWorkingSet() {
	for _, pid := range webviewPIDs() {
		h, _, _ := procOpenProcessTrim.Call(trimProcessSetQuota|trimProcessQueryLimitedInformation, 0, uintptr(pid))
		if h == 0 {
			continue
		}
		procEmptyWorkingSet.Call(h)
		procCloseHandleTrim.Call(h)
	}
}
