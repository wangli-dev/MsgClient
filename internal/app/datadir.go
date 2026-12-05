package app

import (
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
)

// DataDirs 是程序放数据文件的几个目录。“设置 → 数据目录”会把它们显示给用户。
type DataDirs struct {
	Root       string `json:"root"`       // 根目录
	Config     string `json:"config"`     // 连接、设置、发送历史
	Recordings string `json:"recordings"` // 录制下来的文件
	Logs       string `json:"logs"`       // 出错和崩溃时的记录
	Cache      string `json:"cache"`      // 界面（内置浏览器）的缓存。为空表示用桌面框架默认的位置
	// Portable 为真表示数据放在程序旁边的 data 目录里，没放在系统给每个用户准备的目录里：
	// 整个文件夹拷到别处、或者换个系统用户打开，连接、历史、录制都跟着走
	Portable bool `json:"portable"`
	// Migrated 为真表示这一次启动把旧位置里的数据搬了过来
	Migrated bool `json:"migrated"`
}

// ResolveDataDirs 决定数据文件放在哪里，按这个顺序：
//  1. 环境变量 MSGCLIENT_DATA 指定的目录；
//  2. 程序旁边的 data 目录（exe 在哪个文件夹，数据就在那个文件夹的 data 里，分成 config、recordings、logs、cache 几个子目录），
//     条件是那里写得进去，并且程序不是从 macOS 的应用包里运行的；
//  3. 都不行（程序装在只读的位置，例如 Program Files）时，用系统给每个用户准备的目录：Windows 的 %APPDATA%\MsgClient，
//     macOS、Linux 下按系统惯例。
//
// exePath 是程序自己的路径，取不到时给空串；suffix 是自动化验证专用实例的后缀，加在目录名后面，平时是空串。
// 旧版本把配置直接放在第 3 条说的那个目录下。改用 data 目录时，如果那边还没有配置、旧位置里有，就把旧数据搬过来。
func ResolveDataDirs(exePath, suffix string) (DataDirs, error) {
	legacy, legacyErr := legacyRoot(suffix)
	if d := strings.TrimSpace(os.Getenv("MSGCLIENT_DATA")); d != "" {
		return locate(filepath.Clean(d), true), nil
	}
	if exePath != "" && !inAppBundle(exePath) {
		cand := filepath.Join(filepath.Dir(exePath), "data"+suffix)
		if writable(cand) {
			dirs := locate(cand, true)
			if legacyErr == nil && !exists(filepath.Join(dirs.Config, configFile)) && exists(filepath.Join(legacy, configFile)) {
				// 配置搬不过去就还用旧位置，不能让用户打开以后发现连接都没了
				if err := migrateLegacy(legacy, dirs); err != nil {
					return locate(legacy, false), nil
				}
				dirs.Migrated = true
			}
			return dirs, nil
		}
	}
	if legacyErr != nil {
		return DataDirs{}, legacyErr
	}
	return locate(legacy, false), nil
}

// legacyRoot 返回旧版本用的数据目录：系统给每个用户准备的目录下的 MsgClient。
func legacyRoot(suffix string) (string, error) {
	base, err := os.UserConfigDir()
	if err != nil {
		return "", errors.New("找不到系统给程序放配置的目录")
	}
	return filepath.Join(base, "MsgClient"+suffix), nil
}

// locate 按一个根目录算出各个子目录。portable 为假（还在用旧目录）时不接管界面缓存。
func locate(root string, portable bool) DataDirs {
	d := DataDirs{Root: root, Recordings: filepath.Join(root, "recordings"), Logs: filepath.Join(root, "logs"), Portable: portable}
	// 旧版本把配置直接放在根目录下。那里已经有配置文件、还没有 config 子目录时，继续放在根目录，不然旧数据找不着
	if !isDir(filepath.Join(root, "config")) && exists(filepath.Join(root, configFile)) {
		d.Config = root
	} else {
		d.Config = filepath.Join(root, "config")
	}
	if portable {
		d.Cache = filepath.Join(root, "cache")
	}
	return d
}

// migrateLegacy 把旧位置（目录下直接放着配置文件）里的东西搬进新的目录结构。
// 配置文件必须搬成功，别的东西搬不动不算失败。目标已经有了的不覆盖。
func migrateLegacy(legacy string, dirs DataDirs) error {
	if err := moveTo(filepath.Join(legacy, configFile), filepath.Join(dirs.Config, configFile)); err != nil {
		return err
	}
	for _, name := range []string{historyFile, passwordFile, configFile + ".broken"} {
		_ = moveTo(filepath.Join(legacy, name), filepath.Join(dirs.Config, name))
	}
	_ = moveDir(filepath.Join(legacy, "recordings"), dirs.Recordings)
	for _, name := range []string{"error.log", "crash.log"} {
		_ = moveTo(filepath.Join(legacy, name), filepath.Join(dirs.Logs, name))
	}
	// 旧位置里留一个说明：数据搬到哪儿去了，剩下的东西能不能删。写不出来不算失败
	_ = os.WriteFile(filepath.Join(legacy, "MOVED.txt"), []byte("MsgClient 的数据已经搬走了。\r\n\r\n从 0.4.0 起，数据放在程序旁边的 data 目录里，现在在：\r\n\r\n"+dirs.Root+"\r\n\r\n这个文件夹里剩下的东西（例如 config.json.bak）是以前的旧备份，没有程序再用它们，可以删掉。\r\n"), 0o644)
	return nil
}

// moveTo 把一个文件挪到新位置。来源不存在、或者目标已经有了时什么都不做。跨磁盘时先复制再删，复制不完整就留着来源。
func moveTo(src, dst string) error {
	if !fileExists(src) || exists(dst) {
		return nil
	}
	if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
		return err
	}
	if err := os.Rename(src, dst); err == nil {
		return nil
	}
	// 跨磁盘时改名会失败，改成先复制、再删来源
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	tmp := dst + ".tmp"
	out, err := os.OpenFile(tmp, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o600)
	if err != nil {
		_ = in.Close()
		return err
	}
	_, err = io.Copy(out, in)
	// 来源必须先关掉再删：Windows 上文件还开着的时候删不掉
	if cerr := in.Close(); err == nil {
		err = cerr
	}
	if cerr := out.Close(); err == nil {
		err = cerr
	}
	if err != nil {
		_ = os.Remove(tmp)
		return err
	}
	// 删来源之前先核对一下：复制过去的必须和原来一样大，不然留着来源、当作没搬成
	if srcInfo, err1 := os.Stat(src); err1 != nil {
		_ = os.Remove(tmp)
		return err1
	} else if tmpInfo, err2 := os.Stat(tmp); err2 != nil || tmpInfo.Size() != srcInfo.Size() {
		_ = os.Remove(tmp)
		if err2 != nil {
			return err2
		}
		return errors.New("复制过去的文件和原来的不一样大，旧文件留着没删")
	}
	if err := os.Rename(tmp, dst); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return os.Remove(src)
}

// moveDir 把一个目录挪到新位置：目标还不存在就整个改名，已经有了就把里面的东西一个一个挪过去。
func moveDir(src, dst string) error {
	if !isDir(src) {
		return nil
	}
	if !exists(dst) {
		if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
			return err
		}
		if err := os.Rename(src, dst); err == nil {
			return nil
		}
	}
	if err := os.MkdirAll(dst, 0o755); err != nil {
		return err
	}
	entries, err := os.ReadDir(src)
	if err != nil {
		return err
	}
	for _, e := range entries {
		from, to := filepath.Join(src, e.Name()), filepath.Join(dst, e.Name())
		if e.IsDir() {
			_ = moveDir(from, to)
		} else {
			_ = moveTo(from, to)
		}
	}
	// 里面的东西都搬走了，来源空了就把它拿掉，旧位置里不留一个空壳
	if left, err := os.ReadDir(src); err == nil && len(left) == 0 {
		_ = os.Remove(src)
	}
	return nil
}

// writable 看一个目录能不能写：建得出来，并且能在里面建一个文件。
func writable(dir string) bool {
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return false
	}
	f, err := os.CreateTemp(dir, ".write-test-*")
	if err != nil {
		return false
	}
	name := f.Name()
	_ = f.Close()
	_ = os.Remove(name)
	return true
}

// inAppBundle 看程序是不是从 macOS 的应用包里运行的。应用包里的东西不该放数据：升级时整个包会被换掉。
func inAppBundle(exePath string) bool {
	return strings.Contains(filepath.ToSlash(exePath), ".app/Contents/")
}

func exists(path string) bool {
	_, err := os.Stat(path)
	return err == nil
}

func fileExists(path string) bool {
	info, err := os.Stat(path)
	return err == nil && !info.IsDir()
}

func isDir(path string) bool {
	info, err := os.Stat(path)
	return err == nil && info.IsDir()
}

// DataDirs 返回数据文件放在哪几个目录。
func (a *App) DataDirs() DataDirs {
	return a.dirs
}

// OpenDataDir 在系统的文件管理器里打开一个数据目录。which 是 root、config、recordings、logs 之一。
func (a *App) OpenDataDir(which string) error {
	var path string
	switch which {
	case "root":
		path = a.dirs.Root
	case "config":
		path = a.dirs.Config
	case "recordings":
		path = a.dirs.Recordings
	case "logs":
		path = a.dirs.Logs
	default:
		return fmt.Errorf("不认识的目录：%s", which)
	}
	if err := os.MkdirAll(path, 0o755); err != nil {
		return err
	}
	return a.host.ShowInFolder(path)
}
