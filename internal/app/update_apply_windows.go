//go:build windows

package app

import (
	"errors"
	"io/fs"
	"os"
	"syscall"
	"time"
)

const (
	updateWaitQuit = 2 * time.Minute        // 等旧版本退出最多等这么久
	updateFileGap  = 800 * time.Millisecond // 旧版本退出以后再等一会儿，等系统放开程序文件

	updateSyncAccess  = 0x00100000 // SYNCHRONIZE：只是为了等进程退出
	updateWaitTimeout = 0x00000102 // WAIT_TIMEOUT
	updateWaitDone    = 0          // WAIT_OBJECT_0
	updateErrBadPID   = 87         // ERROR_INVALID_PARAMETER：进程已经不在了
)

var (
	modKernel32Upd     = syscall.NewLazyDLL("kernel32.dll")
	procOpenProcessUpd = modKernel32Upd.NewProc("OpenProcess")
	procWaitUpd        = modKernel32Upd.NewProc("WaitForSingleObject")
	procCloseHandleUpd = modKernel32Upd.NewProc("CloseHandle")
)

// applyUpdate 等旧版本（编号是 pid）退出，把它改名成 .old，把自己（exe，以 .new 结尾）改名成 target。
// 调用方再去启动 target。
func applyUpdate(exe, target string, pid int) error {
	if err := waitProcess(pid, updateWaitQuit); err != nil {
		return errors.New("旧版本一直没有退出")
	}
	time.Sleep(updateFileGap)
	_ = os.Remove(target + updateOldExt)
	if err := os.Rename(target, target+updateOldExt); err != nil && !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	if err := os.Rename(exe, target); err != nil {
		// 没换成就把旧版本挪回去
		_ = os.Rename(target+updateOldExt, target)
		return err
	}
	return nil
}

// waitProcess 等编号是 pid 的进程退出，最多等 timeout；它已经不在了也算等到。
func waitProcess(pid int, timeout time.Duration) error {
	h, _, err := procOpenProcessUpd.Call(uintptr(updateSyncAccess), 0, uintptr(pid))
	if h == 0 {
		if err == syscall.Errno(updateErrBadPID) {
			return nil
		}
		return err
	}
	defer procCloseHandleUpd.Call(h)
	r, _, _ := procWaitUpd.Call(h, uintptr(timeout.Milliseconds()))
	if r == updateWaitTimeout {
		return errors.New("等得太久")
	}
	if r != updateWaitDone {
		// 等待自己出了错不能当成“旧版本已经退出”：它还占着文件，接着换只会换坏
		return errors.New("系统没有给出等待结果")
	}
	return nil
}
