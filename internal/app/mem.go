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
		// 堆涨到在用的 1.6 倍就收（默认是 2 倍）。消息工具每秒的分配量不大，多收几次的开销可以忽略
		debug.SetGCPercent(60)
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
	}
}
