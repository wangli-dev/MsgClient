package app

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"time"
)

// dirChoiceFile 是记“用户把数据目录改到哪儿了”的小文件，放在默认目录（用户根目录下的 MsgClient）里。
// Root 为用户选定的数据目录；From 非空表示上一次启动后要把 From 里的数据转移到 Root，转移完就清掉。
// 放在默认目录里：数据搬走以后这个目录只剩它一个，下次启动能顺着它找到数据；环境变量 MSGCLIENT_DATA 优先，不看它。
const dirChoiceFile = "datadir.json"

// defaultDirName 是默认数据目录在用户根目录下的文件夹名。
const defaultDirName = "MsgClient"

// DataDirs 是程序放数据文件的几个目录。“设置 → 数据目录”会把它们显示给用户。
type DataDirs struct {
	Root       string `json:"root"`       // 根目录
	Config     string `json:"config"`     // 连接、设置、发送历史
	Recordings string `json:"recordings"` // 录制下来的文件
	Logs       string `json:"logs"`       // 出错和崩溃时的记录
	Cache      string `json:"cache"`      // 界面（内置浏览器）的缓存。为空表示用桌面框架默认的位置
	// Portable 为真表示数据放在完整布局的目录里（config、recordings、logs、cache 都在根目录下）：
	// 用户根目录下的默认目录、用户自己改的目录、环境变量指定的目录都是这样。
	Portable bool `json:"portable"`
	// Migrated 为真表示这一次启动把旧位置里的数据搬了过来
	Migrated bool `json:"migrated"`
	// MigratedFrom 是这一次启动搬过来的旧目录
	MigratedFrom string `json:"migratedFrom,omitempty"`
	// Default 是默认数据目录（用户根目录下的 MsgClient）；改目录时以它为基准记下选择
	Default string `json:"default"`
	// Custom 为真表示用户自己在设置里改过数据目录
	Custom bool `json:"custom"`
	// Env 为真表示数据目录由环境变量 MSGCLIENT_DATA 指定，界面上不能再改
	Env bool `json:"env"`
	// MoveError 是上次改目录时转移数据失败的原因，现在仍在使用原来的目录
	MoveError string `json:"moveError,omitempty"`
}

// dirChoice 是默认目录里 datadir.json 的内容。
type dirChoice struct {
	Root string `json:"root,omitempty"` // 选定的数据目录
	From string `json:"from,omitempty"` // 待转移：原来在用的目录，下次启动时把它的数据搬进 Root，搬完清掉
}

// ResolveDataDirs 决定数据文件放在哪里，按这个顺序：
//  1. 环境变量 MSGCLIENT_DATA 指定的目录（自动化验证、命令行录制用，也是用户自己指定的特定目录）；
//  2. 用户在设置里改过目录的，按默认目录里 datadir.json 记下的位置找；上次改的目录这次启动时先把旧数据转移过去；
//  3. 已经用过的特定目录（环境变量或 datadir.json 指定）继续沿用，不搬动；
//  4. 旧版本默认目录：默认目录（用户根目录下的 MsgClient）里已有配置就用它；否则程序旁边的 data 目录或
//     %APPDATA%\MsgClient 一类的旧系统目录里有配置，就搬到用户根目录下的 MsgClient 并留 MOVED.txt；
//  5. 新环境（哪里都还没有配置）：默认建在用户根目录下的 MsgClient（Windows 是 C:\Users\<用户名>\MsgClient），
//     分成 config、recordings、logs、cache 几个子目录；用户根目录写不进去时退回系统目录。
//
// exePath 是程序自己的路径，取不到时给空串；suffix 是自动化验证专用实例的后缀，加在目录名后面，平时是空串。
// 目录默认放用户根目录，不依赖程序所在的位置：程序放在只读的目录（Program Files）、U 盘或者新环境里都能用。
func ResolveDataDirs(exePath, suffix string) (DataDirs, error) {
	homeRoot, homeErr := defaultRoot(suffix)
	if d := strings.TrimSpace(os.Getenv("MSGCLIENT_DATA")); d != "" {
		dirs := locate(filepath.Clean(d), true)
		dirs.Env = true
		if homeErr == nil {
			dirs.Default = homeRoot
		}
		return dirs, nil
	}
	if homeErr != nil {
		// 找不到用户根目录（极少见）：退回系统给当前用户准备的配置目录，至少还能启动
		legacy, err := legacyRoot(suffix)
		if err != nil {
			return DataDirs{}, homeErr
		}
		return locate(legacy, false), nil
	}
	if ch, ok := readDirChoice(homeRoot); ok {
		if strings.TrimSpace(ch.From) != "" {
			return applyDirMove(homeRoot, ch), nil
		}
		if target := strings.TrimSpace(ch.Root); target != "" {
			target = filepath.Clean(target)
			if writable(target) {
				dirs := locate(target, true)
				dirs.Default = homeRoot
				dirs.Custom = !samePath(target, homeRoot)
				return dirs, nil
			}
			// 记下的目录写不进去了（盘拔了、权限变了）：退回默认目录，不报错
			if writable(homeRoot) {
				dirs := locate(homeRoot, true)
				dirs.Default = homeRoot
				dirs.MoveError = "上次选的数据目录写不进去：" + target + "；现在用的是默认目录"
				return dirs, nil
			}
		}
	}
	// 默认目录里已经有配置：一直在用用户根目录下的数据，继续用它
	if hasConfig(homeRoot) {
		if writable(homeRoot) {
			dirs := locate(homeRoot, true)
			dirs.Default = homeRoot
			return dirs, nil
		}
	}
	// 旧版本默认数据目录（程序旁边的 data 或系统旧目录）里已有配置：旧用户用的是默认目录，搬到用户根目录下的 MsgClient。
	// 自己指定过特定目录的（MSGCLIENT_DATA 或 datadir.json）在上面已经返回，不会走到这里。
	if old := oldExeDataRoot(exePath, suffix); old != "" && hasConfig(old) {
		if err := migrateRoot(old, homeRoot, "数据已经移到用户目录：\r\n\r\n"+homeRoot+"\r\n\r\n这个文件夹里剩下的东西是旧的，可以删掉。\r\n"); err == nil && hasConfig(homeRoot) {
			dirs := locate(homeRoot, true)
			dirs.Default = homeRoot
			dirs.Migrated = true
			dirs.MigratedFrom = old
			return dirs, nil
		} else if writable(old) {
			// 搬不过去就继续用旧位置，不能让用户打开以后发现连接都没了
			dirs := locate(old, true)
			dirs.Default = homeRoot
			dirs.MoveError = "把原来程序旁边的数据搬到用户目录失败：" + errText(err) + "；现在仍在使用原来的目录"
			return dirs, nil
		}
	}
	if legacy, err := legacyRoot(suffix); err == nil && !samePath(legacy, homeRoot) && hasConfig(legacy) {
		if err := migrateRoot(legacy, homeRoot, "数据已经移到用户目录：\r\n\r\n"+homeRoot+"\r\n\r\n这个文件夹里剩下的东西是旧的，可以删掉。\r\n"); err == nil && hasConfig(homeRoot) {
			dirs := locate(homeRoot, true)
			dirs.Default = homeRoot
			dirs.Migrated = true
			dirs.MigratedFrom = legacy
			return dirs, nil
		}
		dirs := locate(legacy, false)
		dirs.Default = homeRoot
		dirs.MoveError = "把旧位置的数据搬到用户目录失败；现在仍在使用原来的目录"
		return dirs, nil
	}
	// 新环境（哪里都还没有配置）：默认建在用户根目录下的 MsgClient
	if err := ensureWritable(homeRoot); err == nil {
		dirs := locate(homeRoot, true)
		dirs.Default = homeRoot
		return dirs, nil
	} else if legacy, lerr := legacyRoot(suffix); lerr == nil {
		// 用户根目录写不进去：退回系统给当前用户准备的目录，不报错
		dirs := locate(legacy, false)
		dirs.Default = homeRoot
		dirs.MoveError = "用户目录写不进去（" + errText(err) + "），已经改用系统目录"
		return dirs, nil
	}
	return DataDirs{}, errors.New("找不到可以存放数据的目录")
}

// defaultRoot 返回默认数据目录：用户根目录下的 MsgClient（验证实例加后缀）。
func defaultRoot(suffix string) (string, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return "", errors.New("找不到用户根目录")
	}
	home = strings.TrimSpace(home)
	if home == "" {
		return "", errors.New("找不到用户根目录")
	}
	return filepath.Join(home, defaultDirName+suffix), nil
}

// oldExeDataRoot 是旧版本放在程序旁边的 data 目录（验证实例带后缀）。从 macOS 应用包里运行时不算。
func oldExeDataRoot(exePath, suffix string) string {
	if exePath == "" || inAppBundle(exePath) {
		return ""
	}
	return filepath.Join(filepath.Dir(exePath), "data"+suffix)
}

// legacyRoot 返回更早的版本用的数据目录：系统给每个用户准备的目录下的 MsgClient。
func legacyRoot(suffix string) (string, error) {
	base, err := os.UserConfigDir()
	if err != nil {
		return "", errors.New("找不到系统给程序放配置的目录")
	}
	return filepath.Join(base, "MsgClient"+suffix), nil
}

// locate 按一个根目录算出各个子目录。portable 为假（还在用系统给的旧目录）时不接管界面缓存。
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

// hasConfig 看一个数据目录里有没有配置（新的 config/config.json 或旧版平铺的 config.json）。
func hasConfig(root string) bool {
	if root == "" {
		return false
	}
	return fileExists(filepath.Join(root, "config", configFile)) || fileExists(filepath.Join(root, configFile))
}

// choicePath 返回默认目录里记录数据目录选择的小文件的路径。
func choicePath(defaultRoot string) string {
	return filepath.Join(defaultRoot, dirChoiceFile)
}

// readDirChoice 读默认目录里记录的数据目录选择。没有或者读不出来时 ok 为假。
func readDirChoice(defaultRoot string) (dirChoice, bool) {
	raw, err := os.ReadFile(choicePath(defaultRoot))
	if err != nil {
		return dirChoice{}, false
	}
	var c dirChoice
	if json.Unmarshal(raw, &c) != nil {
		return dirChoice{}, false
	}
	return c, true
}

// writeDirChoice 把数据目录选择写进默认目录里的小文件（先写临时文件再换名字）。
func writeDirChoice(defaultRoot string, c dirChoice) error {
	if c.Root == "" && c.From == "" {
		_ = os.Remove(choicePath(defaultRoot))
		return nil
	}
	if err := os.MkdirAll(defaultRoot, 0o755); err != nil {
		return err
	}
	raw, err := json.MarshalIndent(c, "", "  ")
	if err != nil {
		return err
	}
	tmp := choicePath(defaultRoot) + ".tmp"
	if err := os.WriteFile(tmp, append(raw, '\n'), 0o644); err != nil {
		return err
	}
	return os.Rename(tmp, choicePath(defaultRoot))
}

// applyDirMove 处理上次改目录记下的“把 from 的数据转移进 target”。转移成功就记下新目录；失败就退回原来的目录并说明原因。
func applyDirMove(homeRoot string, ch dirChoice) DataDirs {
	from := filepath.Clean(ch.From)
	target := strings.TrimSpace(ch.Root)
	if target == "" {
		target = homeRoot
	} else {
		target = filepath.Clean(target)
	}
	fallback := func(msg string) DataDirs {
		// 还原选择：下次启动继续用原来的目录，不再反复尝试转移
		if from != "" && !samePath(from, homeRoot) && exists(from) {
			_ = writeDirChoice(homeRoot, dirChoice{Root: from})
		} else {
			_ = os.Remove(choicePath(homeRoot))
		}
		dirs := locate(from, true)
		if from == "" || !exists(from) {
			dirs = locate(homeRoot, true)
		}
		dirs.Default = homeRoot
		dirs.Custom = !samePath(dirs.Root, homeRoot)
		dirs.MoveError = msg
		return dirs
	}
	if samePath(from, target) {
		if samePath(target, homeRoot) {
			_ = os.Remove(choicePath(homeRoot))
		} else {
			_ = writeDirChoice(homeRoot, dirChoice{Root: target})
		}
		dirs := locate(target, true)
		dirs.Default = homeRoot
		dirs.Custom = !samePath(target, homeRoot)
		return dirs
	}
	if hasConfig(target) {
		return fallback("新的数据目录里已经有 MsgClient 的数据，没有转移；现在仍在使用原来的目录")
	}
	if err := ensureWritable(target); err != nil {
		return fallback("新的数据目录写不进去（" + errText(err) + "）；现在仍在使用原来的目录")
	}
	if hasConfig(from) {
		if err := migrateRoot(from, target, "数据已经移到新的位置：\r\n\r\n"+target+"\r\n\r\n这个文件夹里剩下的东西是旧的，可以删掉。\r\n"); err != nil {
			return fallback("把数据转移到新目录失败（" + errText(err) + "）；现在仍在使用原来的目录")
		}
		if !hasConfig(target) {
			return fallback("把数据转移到新目录失败；现在仍在使用原来的目录")
		}
	}
	if samePath(target, homeRoot) {
		_ = os.Remove(choicePath(homeRoot))
	} else {
		if err := writeDirChoice(homeRoot, dirChoice{Root: target}); err != nil {
			return fallback("数据已经转移，但记不下新的目录位置（" + errText(err) + "）；现在仍在使用原来的目录")
		}
	}
	dirs := locate(target, true)
	dirs.Default = homeRoot
	dirs.Migrated = true
	dirs.MigratedFrom = from
	dirs.Custom = !samePath(target, homeRoot)
	return dirs
}

// migrateRoot 把一个数据目录里的东西搬进另一个数据目录。配置文件是关键的：它搬不过去就返回错误，
// 调用方继续用原来的目录；别的东西搬不动不算失败（例如缓存可以重建）。目标已经有配置时不覆盖。
// notice 不为空时在旧目录留一份 MOVED.txt 说明数据搬到哪儿了。
func migrateRoot(from, to, notice string) error {
	if samePath(from, to) {
		return nil
	}
	if hasConfig(to) {
		return fmt.Errorf("目标目录里已经有 MsgClient 的数据了：%s", to)
	}
	if !hasConfig(from) {
		return nil
	}
	if err := ensureWritable(to); err != nil {
		return err
	}
	structured := fileExists(filepath.Join(from, "config", configFile))
	destCfg := filepath.Join(to, "config", configFile)
	if err := os.MkdirAll(filepath.Dir(destCfg), 0o755); err != nil {
		return err
	}
	if structured {
		if err := moveTo(filepath.Join(from, "config", configFile), destCfg); err != nil {
			return fmt.Errorf("搬配置文件失败：%w", err)
		}
	} else {
		// 更早的版本把配置直接放在根目录下：按新的目录结构归位
		if err := moveTo(filepath.Join(from, configFile), destCfg); err != nil {
			return fmt.Errorf("搬配置文件失败：%w", err)
		}
		for _, name := range []string{historyFile, passwordFile, configFile + ".broken"} {
			_ = moveTo(filepath.Join(from, name), filepath.Join(to, "config", name))
		}
		for _, name := range []string{"error.log", "crash.log"} {
			_ = moveTo(filepath.Join(from, name), filepath.Join(to, "logs", name))
		}
		_ = moveDir(filepath.Join(from, "recordings"), filepath.Join(to, "recordings"))
	}
	if !fileExists(destCfg) {
		return errors.New("搬配置文件失败")
	}
	entries, err := os.ReadDir(from)
	if err != nil {
		return nil
	}
	for _, e := range entries {
		name := e.Name()
		if name == dirChoiceFile || name == "MOVED.txt" {
			continue
		}
		if !structured {
			switch name {
			case configFile, historyFile, passwordFile, configFile + ".broken", "error.log", "crash.log", "recordings":
				continue
			}
		}
		src, dst := filepath.Join(from, name), filepath.Join(to, name)
		if e.IsDir() {
			_ = moveDir(src, dst)
		} else {
			_ = moveTo(src, dst)
		}
	}
	if notice != "" && !samePath(from, to) {
		_ = os.WriteFile(filepath.Join(from, "MOVED.txt"), []byte(notice), 0o644)
	}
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
	return ensureWritable(dir) == nil
}

// ensureWritable 建出目录并试写一个临时文件，写不进去时返回错误。
func ensureWritable(dir string) error {
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	f, err := os.CreateTemp(dir, ".write-test-*")
	if err != nil {
		return err
	}
	name := f.Name()
	_ = f.Close()
	_ = os.Remove(name)
	return nil
}

// samePath 判断两个路径是不是同一个（Windows 下不区分大小写）。
func samePath(a, b string) bool {
	aa, err1 := filepath.Abs(a)
	bb, err2 := filepath.Abs(b)
	if err1 == nil && err2 == nil {
		a, b = filepath.Clean(aa), filepath.Clean(bb)
	}
	if runtime.GOOS == "windows" {
		return strings.EqualFold(a, b)
	}
	return a == b
}

// insidePath 看 child 是不是 parent 下面的子目录（不包括 parent 自己）。
func insidePath(child, parent string) bool {
	rel, err := filepath.Rel(parent, child)
	if err != nil {
		return false
	}
	return rel != "." && rel != ".." && !strings.HasPrefix(rel, ".."+string(os.PathSeparator))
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

// DataUsageItem 是数据目录里一个顶层项目占的空间。
type DataUsageItem struct {
	Name  string `json:"name"`
	Path  string `json:"path"`
	Size  int64  `json:"size"`
	IsDir bool   `json:"isDir"`
}

// DataUsage 是数据目录占用的空间统计（设置 → 数据目录页显示，2026-12-29 用户：希望看到数据目录的占用大小）。
type DataUsage struct {
	Root  string          `json:"root"`
	Total int64           `json:"total"`
	Items []DataUsageItem `json:"items"`
	At    int64           `json:"at"` // 统计时刻（毫秒时间戳）
}

// dirDiskSize 统计一个文件或目录里全部普通文件的大小；读不了的跳过，符号链接不跟进去。
func dirDiskSize(path string) int64 {
	info, err := os.Lstat(path)
	if err != nil {
		return 0
	}
	if !info.IsDir() {
		if info.Mode().IsRegular() {
			return info.Size()
		}
		return 0
	}
	var total int64
	_ = filepath.WalkDir(path, func(_ string, d fs.DirEntry, err error) error {
		if err != nil {
			return nil
		}
		if d.IsDir() || d.Type()&os.ModeSymlink != 0 {
			return nil
		}
		if info, err := d.Info(); err == nil && info.Mode().IsRegular() {
			total += info.Size()
		}
		return nil
	})
	return total
}

// DataUsage 统计当前数据目录的总占用和各个顶层项目的占用（从大到小排）。
func (a *App) DataUsage() DataUsage {
	out := DataUsage{Root: a.dirs.Root, Items: []DataUsageItem{}, At: time.Now().UnixMilli()}
	entries, err := os.ReadDir(a.dirs.Root)
	if err != nil {
		return out
	}
	for _, e := range entries {
		path := filepath.Join(a.dirs.Root, e.Name())
		info, err := os.Lstat(path)
		if err != nil || (!info.IsDir() && !info.Mode().IsRegular()) {
			continue
		}
		size := dirDiskSize(path)
		out.Total += size
		out.Items = append(out.Items, DataUsageItem{Name: e.Name(), Path: path, Size: size, IsDir: info.IsDir()})
	}
	sort.SliceStable(out.Items, func(i, j int) bool {
		if out.Items[i].Size != out.Items[j].Size {
			return out.Items[i].Size > out.Items[j].Size
		}
		return out.Items[i].Name < out.Items[j].Name
	})
	return out
}

// PickDataDir 弹出选择文件夹的对话框，让用户选新的数据目录；取消时返回空串。
func (a *App) PickDataDir() (string, error) {
	if a.host == nil {
		return "", errors.New("没有界面，选不了文件夹")
	}
	return a.host.PickDirectory("选择 MsgClient 的数据目录")
}

// ChangeDataDir 把数据目录改到 target：先记下选择并启动一个重新打开程序的助手，等当前程序退出后，
// 新进程启动时会把旧目录里的全部数据转移到 target，再按新目录打开。密码在系统钥匙串里，不用搬。
// 环境变量 MSGCLIENT_DATA 指定了数据目录时不允许在界面里改（它优先于这里的选择）。
func (a *App) ChangeDataDir(target string) error {
	if strings.TrimSpace(os.Getenv("MSGCLIENT_DATA")) != "" {
		return errors.New("数据目录由环境变量 MSGCLIENT_DATA 指定，要在环境变量里改")
	}
	target = strings.TrimSpace(target)
	if target == "" {
		return errors.New("请选择新的数据目录")
	}
	abs, err := filepath.Abs(target)
	if err != nil {
		return fmt.Errorf("新的数据目录不对：%w", err)
	}
	target = filepath.Clean(abs)
	from := filepath.Clean(a.dirs.Root)
	if samePath(from, target) {
		return errors.New("这就是现在的数据目录，不用改")
	}
	if insidePath(target, from) || insidePath(from, target) {
		return errors.New("新的数据目录不能是现在目录的子目录或上级目录，请换一个文件夹")
	}
	if hasConfig(target) {
		return errors.New("这个文件夹里已经有 MsgClient 的数据了，请换一个空文件夹")
	}
	if err := ensureWritable(target); err != nil {
		return fmt.Errorf("这个目录写不进去：%w", err)
	}
	homeRoot := a.dirs.Default
	if homeRoot == "" {
		return errors.New("找不到默认数据目录，不能改目录")
	}
	if homeRoot == "" || samePath(homeRoot, target) && hasConfig(homeRoot) {
		return errors.New("这个文件夹里已经有 MsgClient 的数据了，请换一个空文件夹")
	}
	// 原来的选择留一份，启动助手失败时还原
	oldRaw, oldErr := os.ReadFile(choicePath(homeRoot))
	if err := writeDirChoice(homeRoot, dirChoice{Root: target, From: from}); err != nil {
		return fmt.Errorf("记不下新的数据目录：%w", err)
	}
	restore := func() {
		if oldErr == nil {
			_ = os.WriteFile(choicePath(homeRoot), oldRaw, 0o644)
		} else {
			_ = os.Remove(choicePath(homeRoot))
		}
	}
	exe, err := os.Executable()
	if err != nil {
		restore()
		return fmt.Errorf("找不到程序自己的位置：%w", err)
	}
	cmd := exec.Command(exe, "relaunch", strconv.Itoa(os.Getpid()))
	cmd.Dir = filepath.Dir(exe)
	if err := cmd.Start(); err != nil {
		restore()
		return fmt.Errorf("启动重新打开程序失败：%w", err)
	}
	_ = cmd.Process.Release()
	go func() {
		// 让重新打开的助手先起来，再退出；新进程启动时会把数据转移到新目录
		time.Sleep(600 * time.Millisecond)
		if a.host != nil {
			a.host.Quit()
		}
	}()
	return nil
}

// RunRelaunch 是 relaunch 子命令：等旧进程（args 里是它的编号）退出以后重新打开程序。
// 改数据目录时由 ChangeDataDir 启动它；这一段在 main 的最前面处理，不碰数据目录。
func RunRelaunch(args []string) int {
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
	if err := waitProcess(pid, 2*time.Minute); err != nil {
		return 1
	}
	// 单实例锁和程序文件都放开还要一点点时间
	time.Sleep(400 * time.Millisecond)
	cmd := exec.Command(exe)
	cmd.Dir = filepath.Dir(exe)
	if err := cmd.Start(); err != nil {
		return 1
	}
	_ = cmd.Process.Release()
	return 0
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
