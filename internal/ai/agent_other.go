//go:build !windows

package ai

import (
	"context"
	"fmt"
	"os/exec"
	"sync"
	"syscall"
)

// resolve 找到要运行的程序。
func resolve(bin string) (string, bool, error) {
	path, err := exec.LookPath(bin)
	if err != nil {
		return "", false, fmt.Errorf("找不到 %s：它装好了吗？", bin)
	}
	return path, false, nil
}

// newCmd 建一个跟着 ctx 一起结束的命令，放进它自己的进程组（结束时整组一起结束），回过来看住它的句柄
// （启动以后要调它的 Attach）。
func newCmd(ctx context.Context, name string, args ...string) (*exec.Cmd, *ProcTree) {
	t := &ProcTree{}
	cmd := exec.CommandContext(ctx, name, args...)
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	cmd.Cancel = t.cancel
	return cmd, t
}

// ProcTree 看住一条已经启动的命令和它带起来的进程（启动时都放进了同一个进程组），关一次整组一起结束。
// 命令的上下文结束时由它来结束命令（见 newCmd），用完以后也要关一次。
type ProcTree struct {
	mu   sync.Mutex
	pid  int
	dead bool
}

// cancel 是上下文结束时运行库调的：整组一起结束。
func (t *ProcTree) cancel() error {
	t.Close()
	return nil
}

// Attach 在命令启动以后调。
func (t *ProcTree) Attach(cmd *exec.Cmd) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if cmd.Process != nil {
		t.pid = cmd.Process.Pid
	}
	if t.dead {
		// 还没记下它就已经要结束了（上下文在启动的同一刻用完）：现在补上
		t.killLocked()
	}
}

// Close 结束这组进程，关几次都一样。
func (t *ProcTree) Close() {
	t.mu.Lock()
	defer t.mu.Unlock()
	if !t.dead {
		t.dead = true
		t.killLocked()
	}
}

// killLocked 真正去结束。调用方要已经加锁。
func (t *ProcTree) killLocked() {
	if t.pid > 0 {
		_ = syscall.Kill(-t.pid, syscall.SIGKILL)
	}
}

// start 把程序和参数变成真正要启动的命令：原样给。
func start(path string, argv []string) (string, []string, []string) {
	return path, argv, nil
}
