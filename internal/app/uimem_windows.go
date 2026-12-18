//go:build windows

package app

// 量界面（WebView2）各进程一共占了多少内存，给“界面内存超限时自动重载”用（mem.go 的 checkUiMemory）。
// 口径是专用工作集（PrivateWorkingSetSize），和任务管理器“内存”一列一致。
// 有流量时界面进程（渲染进程里浏览器内核那一半）会随时间慢慢涨，V8 的参数管不到它，没定位到分配点（设计文档 50.4），
// 所以加一道兜底：涨过上限、而且用户有一阵没操作时，把界面重载一次（打开的页签和选中的主题会恢复）。

import (
	"os"
	"strings"
	"syscall"
	"unsafe"
)

var (
	modKernel32         = syscall.NewLazyDLL("kernel32.dll")
	procCreateToolhelp  = modKernel32.NewProc("CreateToolhelp32Snapshot")
	procProcess32FirstW = modKernel32.NewProc("Process32FirstW")
	procProcess32NextW  = modKernel32.NewProc("Process32NextW")
	procK32GetMemInfo   = modKernel32.NewProc("K32GetProcessMemoryInfo")
)

const (
	th32csSnapProcess  = 0x2
	processEntrySize   = uint32(unsafe.Sizeof(processEntry{}))
	memCountersEx2Size = uint32(unsafe.Sizeof(memCounters{}))
)

// processEntry 是 PROCESSENTRY32W。
type processEntry struct {
	Size            uint32
	Usage           uint32
	ProcessID       uint32
	DefaultHeapID   uintptr
	ModuleID        uint32
	Threads         uint32
	ParentProcessID uint32
	PriClassBase    int32
	Flags           uint32
	ExeFile         [260]uint16
}

// memCounters 是 PROCESS_MEMORY_COUNTERS_EX2：最后三项是专用提交（PrivateUsage）、专用工作集、共享提交。
type memCounters struct {
	Size                    uint32
	PageFaultCount          uint32
	PeakWorkingSetSize      uintptr
	WorkingSetSize          uintptr
	QuotaPeakPagedPoolUsage uintptr
	QuotaPagedPoolUsage     uintptr
	QuotaPeakNonPagedPool   uintptr
	QuotaNonPagedPool       uintptr
	PagefileUsage           uintptr
	PeakPagefileUsage       uintptr
	PrivateUsage            uintptr
	PrivateWorkingSetSize   uintptr
	SharedCommitUsage       uintptr
}

// webviewPrivateBytes 返回本进程名下所有 msedgewebview2.exe（浏览器主进程和它的渲染、显卡、工具子进程）的专用工作集之和，单位字节。
// 第二个值表示量没量成：拿不到进程列表、或者一个 WebView2 进程都没找到（界面还没起来、或者不是用 WebView2 跑的）时为 false。
func webviewPrivateBytes() (uint64, bool) {
	snap, _, err := procCreateToolhelp.Call(th32csSnapProcess, 0)
	if snap == uintptr(syscall.InvalidHandle) {
		return 0, false
	}
	defer syscall.CloseHandle(syscall.Handle(snap))
	_ = err
	// 父进程编号 → 子进程编号
	kids := make(map[uint32][]uint32)
	names := make(map[uint32]string)
	var e processEntry
	e.Size = processEntrySize
	r, _, _ := procProcess32FirstW.Call(snap, uintptr(unsafe.Pointer(&e)))
	for r != 0 {
		names[e.ProcessID] = strings.ToLower(syscall.UTF16ToString(e.ExeFile[:]))
		kids[e.ParentProcessID] = append(kids[e.ParentProcessID], e.ProcessID)
		r, _, _ = procProcess32NextW.Call(snap, uintptr(unsafe.Pointer(&e)))
	}
	// 从自己往下找：WebView2 的浏览器主进程是本进程直接启动的，其余都是它的下级
	self := uint32(os.Getpid())
	queue := []uint32{self}
	seen := map[uint32]bool{self: true}
	var total uint64
	found := false
	for len(queue) > 0 {
		id := queue[0]
		queue = queue[1:]
		for _, k := range kids[id] {
			if seen[k] {
				continue
			}
			seen[k] = true
			queue = append(queue, k)
			if names[k] != "msedgewebview2.exe" {
				continue
			}
			if b, ok := privateWorkingSet(k); ok {
				total += b
				found = true
			}
		}
	}
	return total, found
}

// privateWorkingSet 返回一个进程的专用工作集，单位字节。进程已经退出、或者不让读时为 false。
func privateWorkingSet(pid uint32) (uint64, bool) {
	const processQueryLimitedInformation = 0x1000
	h, err := syscall.OpenProcess(processQueryLimitedInformation, false, pid)
	if err != nil {
		return 0, false
	}
	defer syscall.CloseHandle(h)
	var m memCounters
	m.Size = memCountersEx2Size
	ok, _, _ := procK32GetMemInfo.Call(uintptr(h), uintptr(unsafe.Pointer(&m)), uintptr(m.Size))
	if ok == 0 || m.PrivateWorkingSetSize == 0 {
		return 0, false
	}
	return uint64(m.PrivateWorkingSetSize), true
}
