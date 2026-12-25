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
	if h.app == nil {
		// 桌面应用还没建出来（启动最前面那一段），这时没有界面在听；硬发是空指针、程序起不来
		return
	}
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

// PickDirectory 弹出选择文件夹对话框，返回用户选的目录；用户取消时返回空串。
func (h *host) PickDirectory(title string) (string, error) {
	path, err := h.app.Dialog.OpenFileWithOptions(&application.OpenFileDialogOptions{
		Title: title, CanChooseDirectories: true, CanChooseFiles: false, CanCreateDirectories: true,
	}).PromptForSingleSelection()
	if dialogCancelled(err) {
		return "", nil
	}
	return path, err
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

// OpenURL 用系统默认的浏览器打开一个网址。
func (h *host) OpenURL(url string) error {
	return h.app.Browser.OpenURL(url)
}

// Quit 退出程序。更新功能装好新版本以后用它关掉自己，让新的进程接上。
func (h *host) Quit() {
	h.app.Quit()
}

// main 是程序入口：命令行 record 子命令走命令行录制模式，其余情况开图形界面。
// memoryArgs 给内置浏览器的启动参数。hwAccel 为假时不用显卡画界面。
//
// V8 的几个参数（2026-12-14 逐项实测，负载是消息列表每秒来两条、详情跟着最新走）：
//   - 上限 128MB 只在最重的时候兜底（“加载全部”一万条时活对象 17MB，加上页面里几处缓存最坏四十多MB），平时不起作用。
//   - 起步额度 16MB（initial-old-space-size）：只给上限时 V8 一开始就按上限的一半（64MB）放着，实测渲染进程 3 分钟从 56MB 一路涨到 113MB 不回落。
//   - 新生代 2MB（max-semi-space-size）：这是真正起作用的一项，回收之后已提交的堆能缩回十几MB。渲染进程稳定在 64～72MB。
//     几个参数必须写在同一对引号里：不写引号时浏览器在空格处断开，空格后面的成了另一个（无效的）启动参数
//     （第三十五轮的 --expose-gc 就是这样丢的，页面上“每分钟整堆回收”一直没跑）。
//     后来也实测过页面里调 gc()：只清垃圾，已提交的内存和进程占用都不降，所以那个定时器一并去掉了。
//
// 不用显卡画界面（--disable-gpu，2026-12-14 用户：启动就占 200MB）：启动内存的大头是浏览器的显卡进程
// （隐藏桌面实测 1920×1040 的窗口占 48～59MB，正常桌面上更多），关掉后降到 13MB，渲染进程只多 4MB，
// 全部进程加起来少 33～42MB。画面改由处理器画：实测实时刷新时处理器反而更省，只有正在滚动的那几秒多用约三成的一个核，
// 刷新和滚动的帧节奏、文字清晰度都没变。默认关着，设置 → 外观 → 硬件加速渲染 里可以打开。
func memoryArgs(hwAccel bool) []string {
	var args []string
	if !hwAccel {
		args = append(args, "--disable-gpu")
	}
	return append(args, `--js-flags="--max-old-space-size=128 --initial-old-space-size=16 --max-semi-space-size=2"`)
}

func main() {
	if len(os.Args) > 1 && os.Args[1] == "record" {
		os.Exit(runRecordCLI(os.Args[2:]))
	}
	// 换程序文件的更新助手（见 internal/app/update_apply.go）：在碰数据目录以前就处理完
	if len(os.Args) > 1 && os.Args[1] == "apply-update" {
		os.Exit(app.RunApplyUpdate(os.Args[2:]))
	}
	// 改数据目录以后重新打开程序的助手（见 internal/app/datadir.go）：等旧进程退出再启动，
	// 新进程启动时 ResolveDataDirs 会把旧目录的数据转移到新目录
	if len(os.Args) > 1 && os.Args[1] == "relaunch" {
		os.Exit(app.RunRelaunch(os.Args[2:]))
	}
	// AI 助手的工具服务桥（见 internal/app/ai_mcp.go）：本地 agent 用这个把这里的连接和消息交给它自己的模型用。
	// 只读地找配置目录，不碰数据目录的搬迁。
	if len(os.Args) > 1 && os.Args[1] == "mcp-stdio" {
		exe, _ := os.Executable()
		os.Exit(app.RunMCPStdio(exe, e2eSuffix()))
	}
	// 数据文件放在哪里：默认在用户根目录下的 MsgClient（分 config、recordings、logs、cache 几个子目录），
	// 旧版本放在程序旁边的 data 或系统目录里的数据会搬过来；也可以由环境变量 MSGCLIENT_DATA 指定，
	// 或者在“设置 → 数据目录”里改到别的目录。见 internal/app/datadir.go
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
			AdditionalBrowserArgs: append(memoryArgs(svc.HardwareAccel()), devtoolsArgs()...),
			// 界面的缓存跟着数据目录走，不另外在 %APPDATA% 下留一个文件夹；为空时用桌面框架默认的位置
			WebviewUserDataPath: dirs.Cache,
		},
		// 说明：启动内存的大头是内置浏览器（WebView2）自己的进程，不是这个程序（2026-12-14 逐进程量过，
		// 任务管理器口径、1920×1040 的窗口、停在首页）：浏览器主进程 54MB、显卡进程 48～59MB、渲染进程 18MB、
		// 网络和存储两个工具进程 8.5MB，Go 主进程只有 9MB、页面的 JS 堆只用 1.8MB。
		// 试过关闭后台联网、组件更新、翻译、把网络服务并入主进程、V8 省内存参数，实测都没有可重复的改善，所以不加。
		// 唯一有效的是不用显卡画界面（少 33～42MB），做成了设置，见 memoryArgs。
	})
	h.app = wapp // 桌面应用创建好了，把引用交给桌面能力的实现
	// 更新助手留下的结果要在这之后才交出去：交出去会向界面发事件，发事件靠的是 h.app，早一步就是空指针、程序起不来
	svc.SetUpdateNotice(app.CleanUpdateFiles(exe))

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
	// Windows 上最大化时把桌面框架延伸进客户区的那 1 像素系统边框收掉（见 frame_windows.go）
	hookWindowFrame(win)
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
