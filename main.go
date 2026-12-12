// Command MsgClient 是以 MQTT 为核心的开源多协议桌面消息客户端。
package main

import (
	"embed"
	"log"
	"os"
	"path/filepath"
	"runtime"
	"runtime/debug"
	"time"

	"github.com/wailsapp/wails/v3/pkg/application"
	"github.com/wailsapp/wails/v3/pkg/events"

	"github.com/wangli-dev/MsgClient/internal/app"
)

//go:embed all:frontend/dist
var assets embed.FS

// host 用桌面框架实现应用层需要的桌面能力。应用层本身不依赖桌面框架。
type host struct {
	app *application.App
}

// Emit 向界面发一个事件。
func (h *host) Emit(name string, data any) {
	h.app.Event.Emit(name, data)
}

// SaveDialog 弹出保存文件对话框，用户取消时返回空串。pattern 是文件类型过滤，例如 *.json。
func (h *host) SaveDialog(title, filename, pattern string) (string, error) {
	path, err := h.app.Dialog.SaveFileWithOptions(&application.SaveFileDialogOptions{
		Title: title, Filename: filename, CanCreateDirectories: true,
		Filters: []application.FileFilter{{DisplayName: fileTypeName(pattern), Pattern: pattern}},
	}).PromptForSingleSelection()
	if dialogCancelled(err) {
		return "", nil
	}
	return path, err
}

// fileTypeName 给文件类型过滤起一个显示名，显示在保存对话框的文件类型下拉框里。
func fileTypeName(pattern string) string {
	switch pattern {
	case "*.json":
		return "JSON 文件"
	case "*.jsonl":
		return "JSON Lines 文件（每行一条记录）"
	case "*.csv":
		return "CSV 文件（可用 Excel 打开）"
	case "*.txt":
		return "文本文件"
	}
	return "所有文件"
}

// OpenDialog 弹出打开文件对话框，可以多选。用户取消时返回空。
func (h *host) OpenDialog(title string) ([]string, error) {
	paths, err := h.app.Dialog.OpenFileWithOptions(&application.OpenFileDialogOptions{
		Title: title, CanChooseFiles: true,
		Filters: []application.FileFilter{{DisplayName: "JSON 文件", Pattern: "*.json"}},
	}).PromptForMultipleSelection()
	if dialogCancelled(err) {
		return nil, nil
	}
	return paths, err
}

// dialogCancelled 判断文件对话框返回的错误是不是“用户取消了”。
// 取消是正常操作，不该当成错误报给界面。桌面框架把这个错误定义在它的内部包里，这里引用不到，只能按它的文字来认。
func dialogCancelled(err error) bool {
	return err != nil && err.Error() == "cancelled by user"
}

// ClipboardSetText 把文字放进剪贴板。
func (h *host) ClipboardSetText(text string) {
	h.app.Clipboard.SetText(text)
}

// ClipboardText 取出剪贴板里的文字。
func (h *host) ClipboardText() (string, bool) {
	return h.app.Clipboard.Text()
}

// ShowInFolder 在系统的文件管理器里打开 path 所在的文件夹。path 是一个文件时，Windows 和 macOS 上会顺手选中它。
func (h *host) ShowInFolder(path string) error {
	return reveal(path)
}

// main 是程序入口：命令行 record 子命令走命令行录制模式，其余情况开图形界面。
// memoryArgs 给内置浏览器的 V8 堆设上限。界面每收一条消息都要解析、重画，分配量大；
// V8 默认按分配量一路扩堆、不主动缩（2026-12-12 实测：两分钟 committed 从 21MB 涨到 60MB，活对象只有 10MB 左右），
// 开着收消息跑几个小时界面进程能涨到几百 MB。设 128MB 上限让它及时做整堆回收：
// 活对象加各级缓存远小于这个数，留了足够余量；代价是整堆回收更勤一点，实测 CPU 增加可忽略。
func memoryArgs() []string {
	// expose-gc 让界面能主动整堆回收：V8 两次整堆回收之间不主动缩堆，收消息跑久了内存一路涨；
	// 界面里跑的都是自己的代码，消息只是数据不是脚本，暴露 gc 没有安全面问题。store.ts 里每分钟收一次。
	return []string{"--js-flags=--max-old-space-size=128 --expose-gc"}
}

func main() {
	if len(os.Args) > 1 && os.Args[1] == "record" {
		os.Exit(runRecordCLI(os.Args[2:]))
	}
	// 数据文件放在哪里：默认在程序旁边的 data 目录里，分 config、recordings、logs、cache 几个子目录；
	// 程序装在只读的位置时退回到系统给每个用户准备的目录。见 internal/app/datadir.go
	exe, _ := os.Executable()
	dirs, err := app.ResolveDataDirs(exe, e2eSuffix())
	if err != nil {
		log.Fatal("找不到存放数据的目录: ", err)
	}
	_ = os.MkdirAll(dirs.Logs, 0o755)
	openCrashLog(dirs.Logs)
	h := &host{}
	svc, err := app.New(h, dirs)
	if err != nil {
		exitFatal(dirs.Logs, "初始化失败", err)
	}

	wapp := application.New(application.Options{
		Name:        "MsgClient",
		Description: "以 MQTT 为核心的开源多协议桌面消息客户端",
		Services:    []application.Service{application.NewService(svc)},
		Assets: application.AssetOptions{
			Handler: application.AssetFileServerFS(assets),
		},
		// 同一时间只运行一个实例，再点一次图标不会开出第二个窗口
		SingleInstance: &application.SingleInstanceOptions{UniqueID: "io.github.wangli-dev.msgclient" + e2eSuffix()},
		Mac: application.MacOptions{
			ApplicationShouldTerminateAfterLastWindowClosed: true,
		},
		Windows: application.WindowsOptions{
			AdditionalBrowserArgs: append(memoryArgs(), devtoolsArgs()...),
			// 界面的缓存跟着数据目录走，不另外在 %APPDATA% 下留一个文件夹；为空时用桌面框架默认的位置
			WebviewUserDataPath: dirs.Cache,
		},
		// 说明：界面进程（WebView2）空闲时就占约 200MB 私有内存，是内存的大头。
		// 试过给它加关闭后台联网、组件更新、翻译等的启动参数，多次实测没有可重复的改善，所以不加。
		// 但 V8 堆要设上限：不设的话它按分配量一路扩、不主动缩（实测两分钟从 21MB 涨到 60MB，活对象只有 10MB），
		// 开着收消息跑几个小时界面进程能涨到几百 MB。见 memoryArgs()。
	})
	h.app = wapp // 桌面应用创建好了，把引用交给桌面能力的实现

	// 主窗口等桌面框架启动之后再建。摆窗口位置要先知道有哪些屏幕，而桌面框架到启动时才去数屏幕，
	// 在那之前取到的屏幕列表是空的。启动事件发出来的时候屏幕列表已经有了，这时建窗口、摆位置都还赶在第一帧画出来之前。
	wapp.Event.OnApplicationEvent(events.Common.ApplicationStarted, func(*application.ApplicationEvent) {
		openMainWindow(wapp, svc.WindowLayout())
	})

	wapp.OnShutdown(svc.Shutdown)
	if err := wapp.Run(); err != nil {
		exitFatal(dirs.Logs, "运行失败", err)
	}
}

// openMainWindow 按上次记住的布局 lay 建主窗口。
func openMainWindow(wapp *application.App, lay app.Layout) {
	window := application.WebviewWindowOptions{
		Title:            "MsgClient",
		Width:            1280,
		Height:           800,
		MinWidth:         960,
		MinHeight:        600,
		URL:              "/",
		BackgroundColour: application.NewRGB(24, 24, 27),
		// Windows 和 Linux 上不显示系统标题栏，顶栏兼作标题栏：拖动顶栏移动窗口，右上角的窗口按钮由界面自己画。
		// macOS 沿用下面的红黄绿按钮加透明标题栏，窗口按钮用系统自带的。
		Frameless: runtime.GOOS != "darwin",
		Mac: application.MacWindow{
			InvisibleTitleBarHeight: 50,
			Backdrop:                application.MacBackdropTranslucent,
			TitleBar:                application.MacTitleBarHiddenInset,
		},
	}
	// 恢复上次关闭时的窗口大小和位置
	placeWindow(&window, lay, wapp.Screen.GetAll())
	// 带调试端口的验证版可以指定窗口位置，自动化验证时把窗口放到屏幕外；正式版这里是零值
	e2e := e2eWindowOptions()
	// 上次是最大化着关的：不让桌面框架在创建时就最大化。它创建时的顺序是“先最大化、再摆位置”，摆位置这一步
	// 会把已经最大化的窗口挪走（挪回记下的普通位置，最大化的窗口就跑到了那个小窗口的位置上）。
	// 所以先隐藏着按普通窗口建好，建完立刻再最大化并显示，赶在第一帧之前，看不到中间的样子。
	// 验证实例的窗口在屏幕外，最大不了，按普通窗口开。
	window.Hidden = lay.Maximized && (e2e.X == 0 && e2e.Y == 0)
	if e2e.X != 0 || e2e.Y != 0 {
		window.X, window.Y = e2e.X, e2e.Y
		window.InitialPosition = application.WindowXY
	}
	win := wapp.Window.NewWithOptions(window)
	if window.Hidden {
		// 先最大化再显示：反过来的话窗口会以普通大小先画出来一下
		win.Maximise()
		win.Show()
	}
}

// placeWindow 按上次记住的布局设置窗口的大小和位置。大小不到最小尺寸，或者记下的位置已经不在任何一块屏幕上
// （比如上次用着的显示器拔掉了），这一项就用默认值，免得窗口开在了屏幕外面找不到。
// 上次是最大化着关的，并且记着当时窗口的中心在哪儿时，窗口要开在那个点所在的那块屏幕上，最大化之后还原时也落在那块屏幕上。
// screens 是当前的屏幕，没有取到时不检查位置。
func placeWindow(window *application.WebviewWindowOptions, lay app.Layout, screens []*application.Screen) {
	if lay.WindowW >= window.MinWidth && lay.WindowH >= window.MinHeight {
		window.Width, window.Height = lay.WindowW, lay.WindowH
	}
	recorded := lay.WindowX != 0 || lay.WindowY != 0
	valid := recorded && onScreen(lay.WindowX, lay.WindowY, screens)
	var target *application.Screen
	if lay.Maximized {
		target = screenAt(lay.MaxCenterX, lay.MaxCenterY, screens)
	}
	switch {
	case valid && (target == nil || screenAt(lay.WindowX, lay.WindowY, screens) == target):
		// 记下的位置就在要开的那块屏幕上（没记过最大化在哪块屏幕时，哪块都行）：照它开
		window.X, window.Y = lay.WindowX, lay.WindowY
		window.InitialPosition = application.WindowXY
	case target != nil:
		// 上次是最大化着关的，可是记下的位置不在这块屏幕上，或者从来没记过普通窗口的位置：开在这块屏幕的工作区正中间
		work := target.WorkArea
		window.X = work.X + max(0, (work.Width-window.Width)/2)
		window.Y = work.Y + max(0, (work.Height-window.Height)/2)
		window.InitialPosition = application.WindowXY
	case valid:
		window.X, window.Y = lay.WindowX, lay.WindowY
		// 不写这一项时桌面框架一律把窗口放到屏幕正中间，上面设的位置不起作用
		window.InitialPosition = application.WindowXY
	}
	// 其余情况（没记过位置，或者记下的位置已经不在任何一块屏幕上）什么都不设：桌面框架把窗口放到屏幕正中间
}

// screenAt 返回包含 (x, y) 这个点的那块屏幕，哪块都不包含时返回空。
func screenAt(x, y int, screens []*application.Screen) *application.Screen {
	for _, s := range screens {
		if s != nil && x >= s.X && y >= s.Y && x < s.X+s.Size.Width && y < s.Y+s.Size.Height {
			return s
		}
	}
	return nil
}

// onScreen 判断窗口的左上角放在 (x, y) 时是不是落在某一块屏幕里面，并且离屏幕的右边和下边还留得出标题栏那么大的一块，
// 拖得动窗口。最小化时 Windows 报的窗口位置是 (-32000, -32000)，也靠这一步挡掉。
func onScreen(x, y int, screens []*application.Screen) bool {
	if x <= -30000 || y <= -30000 {
		return false
	}
	if len(screens) == 0 {
		return true
	}
	for _, s := range screens {
		if s != nil && x >= s.X && y >= s.Y && x+200 <= s.X+s.Size.Width && y+100 <= s.Y+s.Size.Height {
			return true
		}
	}
	return false
}

// openCrashLog 让程序崩溃时把现场写进数据目录的 crash.log。
// 正式版是图形界面程序，没有控制台，崩溃时窗口直接消失，留一份记录才查得到原因。
func openCrashLog(dir string) {
	f := openLog(dir, "crash.log")
	if f == nil {
		return
	}
	_ = debug.SetCrashOutput(f, debug.CrashOptions{})
}

// exitFatal 记录启动或退出阶段的致命错误并退出，原因同 openCrashLog：没有控制台可以打印。
func exitFatal(dir, msg string, err error) {
	if f := openLog(dir, "error.log"); f != nil {
		_, _ = f.WriteString(time.Now().Format("2006-01-02 15:04:05 ") + msg + ": " + err.Error() + "\n")
		_ = f.Close()
	}
	log.Fatal(msg, ": ", err) // 从终端启动时还能在终端里看到
}

// logMaxBytes 是一个记录文件最多留多大。超过了就改名留一份旧的（文件名后面加 .1），再从空文件开始，免得一直追加下去越长越大。
const logMaxBytes = 2 << 20

// openLog 在数据目录里打开或新建一个追加写的记录文件，打不开时返回 nil。文件已经很大时先轮换一次。
func openLog(dir, name string) *os.File {
	_ = os.MkdirAll(dir, 0o755)
	path := filepath.Join(dir, name)
	if info, err := os.Stat(path); err == nil && info.Size() > logMaxBytes {
		_ = os.Remove(path + ".1")
		if err := os.Rename(path, path+".1"); err != nil {
			// 改不了名（例如文件被占着）就把这一份清空，总比让它无限长下去好
			_ = os.Truncate(path, 0)
		}
	}
	f, err := os.OpenFile(path, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		return nil
	}
	return f
}
