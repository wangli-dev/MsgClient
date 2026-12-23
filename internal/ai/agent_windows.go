//go:build windows

package ai

// Windows 上启动本地 agent 的两个麻烦：npm 装的命令行多半是 .cmd 垫片；带中文、空格的路径很多。
// 垫片不能直接交给系统去跑——路径里有空格就起不来（实测），要交由 cmd.exe 转一手；而 Go 给 cmd.exe 的参数
// 加引号的写法 cmd.exe 不认，所以程序和每一个参数都放在环境变量里，命令行上只留变量的名字。

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"unsafe"

	"golang.org/x/sys/windows"
)

// resolve 找到要运行的程序，并报告它是不是批处理（.cmd、.bat）。
func resolve(bin string) (string, bool, error) {
	path, err := exec.LookPath(bin)
	if err != nil {
		return "", false, fmt.Errorf("找不到 %s：它装好了吗？", bin)
	}
	ext := strings.ToLower(filepath.Ext(path))
	return path, ext == ".cmd" || ext == ".bat", nil
}

// newCmd 建一个跟着 ctx 一起结束的命令，回过来看住它进程树的句柄（启动以后要调它的 attach）。
// 结束的办法交给进程树：运行库默认只结束直接启动的那一个，垫片的 cmd.exe 退出了，它带起来的 node 还在跑。
func newCmd(ctx context.Context, name string, args ...string) (*exec.Cmd, *ProcTree) {
	t := &ProcTree{}
	cmd := exec.CommandContext(ctx, name, args...)
	// 界面程序没有自己的控制台：不指定 CREATE_NO_WINDOW 时系统会为每条命令另开一个控制台窗口
	// （Windows 11 默认终端还会弹 Windows Terminal，检测版本时报 0x800700e8）。agent 和工具服务都只走管道，不要窗口。
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true, CreationFlags: windows.CREATE_NO_WINDOW}
	cmd.Cancel = t.cancel
	return cmd, t
}

// ProcTree 看住一条已经启动的命令和它带起来的进程（垫片的 cmd.exe、node、模型的命令行本体都在里面），
// 关一次整棵树一起结束。命令的上下文结束时由它来结束命令（见 newCmd），用完以后也要关一次。
type ProcTree struct {
	mu   sync.Mutex
	cmd  *exec.Cmd
	job  windows.Handle // 装着这棵树的作业：句柄一关，里面的进程全部结束
	dead bool
}

// cancel 是上下文结束时运行库调的：整棵树一起结束。
func (t *ProcTree) cancel() error {
	t.Close()
	return nil
}

// Attach 在命令启动以后调：把它装进作业。装不进去（个别环境不让套着作业）就退一步按进程树结束。
func (t *ProcTree) Attach(cmd *exec.Cmd) {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.cmd = cmd
	if cmd.Process != nil {
		if job, err := newKillJob(); err == nil {
			if !assignJob(job, cmd.Process) {
				_ = windows.CloseHandle(job)
			} else {
				t.job = job
			}
		}
	}
	if t.dead {
		// 还没装进去就已经要结束了（上下文在启动的同一刻用完）：现在补上
		t.killLocked()
	}
}

// Close 结束这棵树里的全部进程，关几次都一样。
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
	if t.job != 0 {
		// 作业设的是“句柄一关就结束”：根进程已经退出了，它带起来还没走的进程也管用
		_ = windows.CloseHandle(t.job)
		t.job = 0
		return
	}
	// 没有作业可用：按进程树结束，根进程还在时才管用
	if t.cmd == nil || t.cmd.Process == nil {
		return
	}
	root := os.Getenv("SystemRoot")
	if root == "" {
		root = `C:\Windows`
	}
	_ = exec.Command(filepath.Join(root, "System32", "taskkill.exe"), "/T", "/F", "/PID", strconv.Itoa(t.cmd.Process.Pid)).Run()
}

// assignJob 把一个进程装进作业。
func assignJob(job windows.Handle, p *os.Process) bool {
	ok := false
	_ = p.WithHandle(func(h uintptr) { ok = windows.AssignProcessToJobObject(job, windows.Handle(h)) == nil })
	return ok
}

// newKillJob 建一个空的作业，句柄关掉时里面的进程跟着结束。
func newKillJob() (windows.Handle, error) {
	job, err := windows.CreateJobObject(nil, nil)
	if err != nil {
		return 0, err
	}
	info := windows.JOBOBJECT_EXTENDED_LIMIT_INFORMATION{
		BasicLimitInformation: windows.JOBOBJECT_BASIC_LIMIT_INFORMATION{
			LimitFlags: windows.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
		},
	}
	if _, err := windows.SetInformationJobObject(job, windows.JobObjectExtendedLimitInformation,
		uintptr(unsafe.Pointer(&info)), uint32(unsafe.Sizeof(info))); err != nil {
		_ = windows.CloseHandle(job)
		return 0, err
	}
	return job, nil
}

// start 把程序和参数变成真正要启动的命令。不是批处理就原样给。
func start(path string, argv []string) (string, []string, []string) {
	ext := strings.ToLower(filepath.Ext(path))
	if ext != ".cmd" && ext != ".bat" {
		return path, argv, nil
	}
	shell := os.Getenv("ComSpec")
	if shell == "" {
		shell = "cmd.exe"
	}
	args := []string{"/d", "/s", "/q", "/c", "%MSGCLIENT_AI_CMD%"}
	env := []string{"MSGCLIENT_AI_CMD=" + cmdQuote(path)}
	for i, a := range argv {
		name := fmt.Sprintf("MSGCLIENT_AI_ARG%d", i)
		args = append(args, "%"+name+"%")
		env = append(env, name+"="+cmdQuote(a))
	}
	return shell, args, env
}

// cmdQuote 把一个值写成放进命令行也不走样的形式：只有字母、数字和几个符号时原样给，别的一律包进引号
// （引号按 Windows 命令行的规矩写成 \"）。实测空格、&、()、%、^、!、中文、制表符都能原样送到程序。
func cmdQuote(s string) string {
	if plainArg(s) {
		return s
	}
	var b strings.Builder
	b.WriteByte('"')
	slashes := 0
	for i := 0; i < len(s); i++ {
		switch s[i] {
		case '\\':
			slashes++
			b.WriteByte('\\')
		case '"':
			for ; slashes > 0; slashes-- {
				b.WriteByte('\\')
			}
			b.WriteString(`\"`)
		case '^':
			// cmd.exe 展开变量时会吃掉一个脱字符
			b.WriteString("^^")
			slashes = 0
		default:
			slashes = 0
			b.WriteByte(s[i])
		}
	}
	if slashes > 0 {
		b.WriteString(strings.Repeat("\\", slashes))
	}
	b.WriteByte('"')
	return b.String()
}

func plainArg(s string) bool {
	if s == "" {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' {
			continue
		}
		switch c {
		case '-', '_', '.', '/', ':', '@', '+', '=', ',', '[', ']', '{', '}', '~':
			continue
		}
		return false
	}
	return true
}
