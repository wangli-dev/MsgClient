package app

// 换程序文件的助手。安装更新时主程序把新版本的程序取出来放在自己旁边（MsgClient.exe.new，见 update.go 的
// UpdateInstall），再带着 apply-update 参数启动它：它等主程序退出，把两个文件换一个名字，启动新版本。
// 这一段在主函数的最前面就处理完，不碰数据目录。

import (
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

// RunApplyUpdate 是 apply-update 子命令：args 里是旧进程的编号。返回值给 os.Exit 用。
func RunApplyUpdate(args []string) int {
	if len(args) != 1 {
		return 2
	}
	pid, err := strconv.Atoi(args[0])
	if err != nil || pid <= 0 {
		return 2
	}
	exe, err := os.Executable()
	if err != nil {
		return 1
	}
	target := strings.TrimSuffix(exe, updateNewExt)
	if target == exe {
		// 自己不是 .new，说明不是更新助手在跑
		return 2
	}
	msg := "已经更新到 " + Version
	if err := applyUpdate(exe, target, pid); err != nil {
		msg = "没有换成新版本：" + err.Error()
	}
	_ = os.WriteFile(target+updateResultExt, []byte(msg), 0o644)
	// 新版本接着这里的环境变量启动，数据目录的位置和旧版本一样
	cmd := exec.Command(target)
	cmd.Dir = filepath.Dir(target)
	if err := cmd.Start(); err != nil {
		_ = os.WriteFile(target+updateResultExt, []byte(msg+"；新版本没有启动起来，请手动打开（"+err.Error()+"）"), 0o644)
		return 1
	}
	_ = cmd.Process.Release()
	return 0
}

// CleanUpdateFiles 是正常启动时调的：读出更新助手留下的结果，清掉换下来的旧程序和上次没换完的新程序。
// 返回值是要给用户看的提示，没有就是空。
func CleanUpdateFiles(exe string) string {
	msg := ""
	if data, err := os.ReadFile(exe + updateResultExt); err == nil {
		msg = strings.TrimSpace(string(data))
	}
	_ = os.Remove(exe + updateResultExt)
	_ = os.Remove(exe + updateOldExt)
	// 刚放上去的 .new 可能是更新助手正在用的，只清放了一阵子的
	if st, err := os.Stat(exe + updateNewExt); err == nil && st.Mode().IsRegular() && time.Since(st.ModTime()) > time.Minute {
		_ = os.Remove(exe + updateNewExt)
	}
	return msg
}
