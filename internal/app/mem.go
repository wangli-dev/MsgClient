// 内存的占用：Go 的垃圾回收只负责把不再用的对象收掉，收出来的内存不一定马上还给操作系统，
// 而且默认要等堆涨到“在用的两倍”才收一次（GOGC=100）。桌面工具长时间开着，用户看的是任务管理器里的数字，
// 所以这里做三件事：把回收的门槛调低一点；用户明确释放了一大块数据之后主动收一次并还给系统；
// 一阵大量消息过去、程序闲下来之后再把高峰时扩出来的堆还回去。
package app

import (
	"os"
	"runtime"
	"runtime/debug"
	"sync"
	"time"
)

// 空闲时“已经空出来、但还没还给操作系统”的堆超过这个数就收一次。
const memIdleTrim = 64 << 20

// 看护的间隔，以及判定“闲下来了”的分配量：这段时间里新分配不到这个数就算闲。
const (
	memWatchEvery = 30 * time.Second
	memQuietAlloc = 8 << 20
)

var trimMu sync.Mutex

// initMemoryPolicy 调低垃圾回收的门槛。用户自己设了 GOGC 或 GOMEMLIMIT 的按用户的来，不覆盖。
//
// 不设固定的 GOMEMLIMIT：存储的预算是按连接算的（每条连接最多多少条、多少字节），
// 连接开得多时在用的堆本来就可能很大，写死一个上限会让回收一直追着上限跑、白烧 CPU。
func initMemoryPolicy() {
	if os.Getenv("GOGC") == "" && os.Getenv("GOMEMLIMIT") == "" {
		// 堆涨到在用的 1.3 倍就收（默认是 2 倍，原来设的是 1.6 倍）。历史装满时在用的堆有四十多MB
		// （1500 个主题的连接：32MB 载荷预算加每条消息的结构），余量每少一成就省四五MB——2026-12-14 实测
		// 同样的负载 Go 进程从 75MB 降到 64MB，而那个负载下四十多秒才多一次回收，处理器上看不出差别。
		debug.SetGCPercent(30)
	}
}

// trimMemory 收一次并把空出来的内存还给操作系统。同一时刻只跑一个，重复调用直接跳过。
// 调用方放在 goroutine 里调：堆大的时候这一步要几百毫秒，别挡住界面的操作。
func trimMemory() {
	if !trimMu.TryLock() {
		return
	}
	defer trimMu.Unlock()
	debug.FreeOSMemory()
}

// trimAfter 等一小会儿再收。清空消息是排队到流水线里执行的，等那一步做完再收才收得到。
func trimAfter(d time.Duration) {
	go func() {
		time.Sleep(d)
		trimMemory()
	}()
}

// watchMemory 每半分钟看一眼堆：空出来还没还的超过 64MB、而且这半分钟几乎没在分配，就还一次。
// 典型场景是刚经历过一阵大量的消息（高峰时堆扩得很大），之后消息少了下来——
// 没有新的分配就不会触发回收，不主动还的话任务管理器里的占用一直停在最高点（2026-12-11 实测：清空、关页签后都不回落）。
func (a *App) watchMemory(stop <-chan struct{}) {
	t := time.NewTicker(memWatchEvery)
	defer t.Stop()
	var prevAlloc uint64
	for {
		select {
		case <-stop:
			return
		case <-t.C:
		}
		var ms runtime.MemStats
		runtime.ReadMemStats(&ms)
		alloc := ms.TotalAlloc - prevAlloc
		prevAlloc = ms.TotalAlloc
		if ms.HeapIdle-ms.HeapReleased > memIdleTrim && alloc < memQuietAlloc {
			trimMemory()
		}
		// 界面各进程的内存另有一道兜底，每半分钟量一次（见 checkUiMemory）
		a.checkUiMemory()
		// 界面在后台（窗口不在前台、最小化）：半分钟把它的工作集再还给系统一次，
		// 后台虽然不渲染了，后台定时取数和系统留下的页还是会慢慢回到内存里（2026-12-29 持续优化内存）
		if a.uiBackdrop.Load() {
			trimUiWorkingSet()
		}
	}
}

// memLimitDefault 是界面内存的默认上限（MB）：WebView2 各进程（浏览器主进程、渲染、显卡、工具）的专用工作集之和。
// 刚启动时开着硬件加速大约 200MB、关着大约 150MB；有流量时渲染进程里浏览器内核那一半每分钟还在涨 1.5～2.6MB，
// V8 的参数管不到它、也没定位到分配点（设计文档 50.4）。所以超过上限时把界面重载一次，把它清回启动时的样子。
const memLimitDefault = 350

// memLimitBytes 返回界面内存的上限（字节），0 表示不自动重载。
func (a *App) memLimitBytes() uint64 {
	mb := memLimitDefault
	if st := a.store.Settings(); st.MemLimit != nil {
		mb = *st.MemLimit
	}
	if mb <= 0 {
		return 0
	}
	return uint64(mb) << 20
}

// UiMemoryMB 返回界面各进程（WebView2）现在一共占用的专用工作集，单位 MB，给状态栏显示。
// 第二个值表示量没量成（不是用 WebView2 跑的、界面还没起来）。
func (a *App) UiMemoryMB() (float64, bool) {
	b, ok := webviewPrivateBytes()
	return float64(b) / float64(1<<20), ok
}

// SetUiCadence 界面报告它现在的刷新节拍（active / slow / paused，见 store.ts 的 UiCadence）。
// 不在前台时（slow、paused）界面已经不干活、不再产生新的垃圾，这里顺手把它各进程的工作集清掉，
// 把物理内存还给系统——后台没人看着，那些页留着只是白占；回到前台一访问，缺的页自己读回来（见 uimem_trim_windows.go）。
// 界面每次节拍变化都会调一次（切窗口、最小化、回来），重复的清空没有副作用。
func (a *App) SetUiCadence(cadence string) {
	a.uiBackdrop.Store(cadence != "active")
	if cadence == "active" {
		return
	}
	// 放到 goroutine 里：跨进程清工作集要几十毫秒，别挡住界面这一次调用
	go trimUiWorkingSet()
}

// TrimUiMemory 立刻把界面各进程的工作集清空一次，给状态栏的“释放内存”按钮用。
// 用户点它时页面还在前台，清完会马上被访问读回来一部分，但仍能把攒着的垃圾页换出去。
func (a *App) TrimUiMemory() {
	go trimUiWorkingSet()
}

// checkUiMemory 量一次界面各进程的内存，超过上限就通知界面（事件 ui:memlimit，带着现在用了多少字节）。
// 界面上还要看用户是不是有一阵没操作了才会真的重载——正在用的时候重载会打断人；
// 那边没重载的话这里每半分钟再提醒一次，等用户闲下来。量不成（界面还没起来）时什么都不做。
func (a *App) checkUiMemory() {
	limit := a.memLimitBytes()
	if limit == 0 {
		return
	}
	used, ok := webviewPrivateBytes()
	if !ok || used <= limit {
		return
	}
	a.emit("ui:memlimit", used)
}
