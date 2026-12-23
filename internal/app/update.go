package app

// 新版本的检查、下载和安装（2026-12-20 用户：自动检测是否有新版本，并在右上角工具栏提示下载更新）。
//
// 发布在 GitHub 上：推 v* 标签触发 .github/workflows/release.yml，三个平台各自编译上传。Gitee 上只有源码和标签，
// 所以先问 GitHub 的最新发布，连不上再看 Gitee 的标签——那一边只知道有没有新版本，只能打开发布页面去下载。
//
// 流程：启动过一会儿查一次，之后每隔几小时再查；有新版本时右上角出现“新版本 X.Y.Z”按钮，点开可以下载。
// 安装包下到数据目录的 updates 下，核对过大小和校验值才算下好。安装（只在 Windows 上）：把压缩包里的程序取出来，
// 放在自己旁边（MsgClient.exe.new），带着 apply-update 参数启动它，然后退出；它等这里退出以后换文件名、启动新版本
// （见 update_apply.go）。
//
// 外网的访问走 newHTTPClient（认系统代理，见 netproxy.go）。带 devtools 标签的验证版可以用环境变量 MSGCLIENT_UPDATE_URL
// 把发布接口换成本地的假服务（见 devtools.go），正式版里没有这一段。

import (
	"archive/zip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	githubReleaseAPI = "https://api.github.com/repos/wangli-dev/MsgClient/releases/latest"
	giteeTagsAPI     = "https://gitee.com/api/v5/repos/AlroyCode/msgclient/tags?per_page=20"
	releasePage      = "https://github.com/wangli-dev/MsgClient/releases/latest"

	updateFirstCheck          = 15 * time.Second // 启动以后过多久查第一次，先把启动让给界面
	updateEvery               = 6 * time.Hour    // 之后每隔多久再查
	updateTimeout             = 20 * time.Second // 一次检查的总时限
	updateProgressEvery       = 300 * time.Millisecond
	updateQuitDelay           = 600 * time.Millisecond // 启动更新助手以后过多久退出
	updateStall               = 60 * time.Second       // 下载安装包时这么久没收到数据就断开
	updateStallCheck          = 5 * time.Second        // 多久看一次上面这一条
	updateDownloadMax         = 30 * time.Minute       // 一次下载的总时限
	updateMaxJSON             = 1 << 20                // 发布接口给的数据最多读这么多
	updateMaxExe        int64 = 512 << 20              // 安装包里的程序最大按这么大算

	updateUserAgent = "MsgClient-update-check" // 请求头里只写通用名字，不带用户的信息

	updateDir        = "updates"
	updatePartExt    = ".part"
	updateNewExt     = ".new"
	updateOldExt     = ".old"
	updateResultExt  = ".update-result"
	updateNotesRunes = 4000
)

// releaseAPI 是发布接口的地址，releaseFallback 是连不上它时退一步看的标签清单。
// 带验证标签的构建可以用环境变量换掉（见 devtools.go）。
var (
	releaseAPI      = githubReleaseAPI
	releaseFallback = giteeTagsAPI
)

// SetUpdateSource 换掉发布接口的地址；fallback 是空的就不再退一步去看标签清单。验证版的构建用它指向本地的假服务。
func SetUpdateSource(api, fallback string) {
	releaseAPI = api
	releaseFallback = fallback
}

// UpdateAsset 是发布里对应这台机器的安装包。
type UpdateAsset struct {
	Name   string `json:"name"`
	Size   int64  `json:"size"`
	URL    string `json:"url"`
	SHA256 string `json:"sha256"` // 发布页上给的校验值，没有就是空
}

// UpdateInfo 是更新功能此刻的状态，界面靠它画右上角的提示。
type UpdateInfo struct {
	Current     string       `json:"current"`
	Latest      string       `json:"latest"`
	HasUpdate   bool         `json:"hasUpdate"`
	Notes       string       `json:"notes"`
	PageURL     string       `json:"pageUrl"`
	Asset       *UpdateAsset `json:"asset"`
	CanInstall  bool         `json:"canInstall"`  // 这个系统能不能在这里直接装
	Ready       bool         `json:"ready"`       // 安装包已经下好
	Checking    bool         `json:"checking"`    // 正在检查
	Downloading bool         `json:"downloading"` // 正在下载
	Received    int64        `json:"received"`    // 已经下载的字节数
	Total       int64        `json:"total"`       // 安装包一共多少字节
	Busy        bool         `json:"busy"`        // 正在安装，马上要退出
	Error       string       `json:"error"`       // 最近一次检查或下载失败的原因
	Notice      string       `json:"notice"`      // 上一次自动更新的结果，界面提示一次
	CheckedAt   int64        `json:"checkedAt"`   // 最近一次检查的时间，毫秒
}

// updater 是更新功能的状态。info 在 mu 里面改，改完用事件 update:state 告诉界面。
type updater struct {
	mu     sync.Mutex
	client *http.Client
	check  sync.Mutex // 两次检查不并着跑
	info   UpdateInfo
	file   string             // 已经下好的安装包
	asset  *UpdateAsset       // 这个安装包是按哪一份发布信息下下来、核对过的
	last   time.Time          // 上一次报下载进度的时间
	recv   time.Time          // 下载时最近一次收到数据的时间
	cancel context.CancelFunc // 正在进行的下载的取消函数
}

// release 是一次发布：版本号、更新说明和各个平台的安装包。
type release struct {
	Tag    string
	Notes  string
	URL    string
	Assets []UpdateAsset
}

// ghRelease 是 GitHub 发布接口给的数据，只取用得上的几项。
type ghRelease struct {
	TagName    string `json:"tag_name"`
	Body       string `json:"body"`
	HTMLURL    string `json:"html_url"`
	Draft      bool   `json:"draft"`
	Prerelease bool   `json:"prerelease"`
	Assets     []struct {
		Name               string `json:"name"`
		Size               int64  `json:"size"`
		Digest             string `json:"digest"`
		BrowserDownloadURL string `json:"browser_download_url"`
	} `json:"assets"`
}

// newUpdater 建更新功能的状态。系统代理读一次就用这一份。
func newUpdater() *updater {
	return &updater{client: newHTTPClient()}
}

// snapshot 给出更新功能此刻的状态。
func (u *updater) snapshot() UpdateInfo {
	u.mu.Lock()
	defer u.mu.Unlock()
	return u.info
}

// path 给出已经下好的安装包，没有就是空。
func (u *updater) path() string {
	u.mu.Lock()
	defer u.mu.Unlock()
	return u.file
}

// setUpdate 在锁里改更新状态，改完发给界面。
func (a *App) setUpdate(f func(*UpdateInfo)) UpdateInfo {
	u := a.upd
	u.mu.Lock()
	f(&u.info)
	info := u.info
	u.mu.Unlock()
	a.emit("update:state", info)
	return info
}

// initUpdates 是启动时的准备：记下当前版本，清掉上次下载到一半的文件，开始定时检查。
func (a *App) initUpdates() {
	a.upd = newUpdater()
	a.upd.info = UpdateInfo{Current: Version, CanInstall: runtime.GOOS == "windows"}
	cleanUpdateDir(filepath.Join(a.dirs.Root, updateDir), func(name string) bool {
		return !strings.HasSuffix(name, updatePartExt)
	})
	go a.watchUpdates(a.memStop)
}

// watchUpdates 启动过一会儿查一次新版本，之后每隔几小时再查。自动检查失败不出声。
func (a *App) watchUpdates(stop <-chan struct{}) {
	t := time.NewTimer(updateFirstCheck)
	defer t.Stop()
	for {
		select {
		case <-stop:
			return
		case <-t.C:
		}
		if a.updateAuto() {
			_, _ = a.checkUpdate(context.Background(), false)
		}
		t.Reset(updateEvery)
	}
}

// updateAuto 读设置里的自动检查，没设置过算开。
func (a *App) updateAuto() bool {
	st := a.store.Settings()
	return st.AutoUpdate == nil || *st.AutoUpdate
}

// UpdateState 给出更新功能此刻的状态。界面一打开先取一次，之后靠事件 update:state 跟着变。
func (a *App) UpdateState() UpdateInfo {
	return a.upd.snapshot()
}

// CheckUpdate 现在就查一次新版本，界面上的手动检查走这里，失败时把原因带回。
func (a *App) CheckUpdate() (UpdateInfo, error) {
	return a.checkUpdate(context.Background(), true)
}

// checkUpdate 问发布接口。manual 是手动检查：失败的原因要给用户看；自动检查失败不出声。
func (a *App) checkUpdate(ctx context.Context, manual bool) (UpdateInfo, error) {
	u := a.upd
	u.check.Lock()
	defer u.check.Unlock()
	a.setUpdate(func(info *UpdateInfo) { info.Checking = true })
	ctx, cancel := context.WithTimeout(ctx, updateTimeout)
	defer cancel()
	rel, err := fetchRelease(ctx, u.client)
	if err != nil {
		info := a.setUpdate(func(info *UpdateInfo) {
			info.Checking = false
			info.CheckedAt = time.Now().UnixMilli()
			if manual {
				info.Error = "检查失败：" + errText(err)
			}
		})
		if manual {
			return info, errors.New(info.Error)
		}
		return info, nil
	}
	file := u.path()
	asset := pickAsset(rel.Assets)
	info := a.setUpdate(func(info *UpdateInfo) {
		if info.Latest != rel.Tag || !sameAsset(info.Asset, asset) {
			// 换了一个版本、或者安装包变了：上一个的下载结果和失败原因不再算数
			info.Ready, info.Error = false, ""
		}
		if strings.HasPrefix(info.Error, "检查失败：") {
			info.Error = ""
		}
		info.Checking = false
		info.CheckedAt = time.Now().UnixMilli()
		info.Latest = clipRunes(rel.Tag, 64)
		info.Notes = clipRunes(rel.Notes, updateNotesRunes)
		info.PageURL = rel.URL
		info.Asset = asset
		// 用户点过“忽略此版本”的版本由界面按设置里的 updateSkip 不显示（设置只由界面写）
		info.HasUpdate = versionNewer(rel.Tag, Version)
		info.Ready = asset != nil && sameAsset(u.asset, asset) && file == a.updateFile(rel.Tag, *asset) && fileExists(file)
	})
	return info, nil
}

// SetUpdateNotice 记下一条要告诉用户的更新结果（上一次自动更新成功或者没换成），界面提示一次。
func (a *App) SetUpdateNotice(msg string) {
	if msg != "" {
		a.setUpdate(func(info *UpdateInfo) { info.Notice = msg })
	}
}

// UpdateOpenPage 用系统默认的浏览器打开发布页面。
func (a *App) UpdateOpenPage() error {
	page := a.upd.snapshot().PageURL
	if page == "" {
		page = releasePage
	}
	if a.host == nil {
		return nil
	}
	return a.host.OpenURL(page)
}

// fetchRelease 先问 GitHub 的最新发布，失败再看 Gitee 的标签（只有版本号，没有安装包）。
func fetchRelease(ctx context.Context, client *http.Client) (release, error) {
	var gh ghRelease
	err := getJSON(ctx, client, releaseAPI, &gh)
	if err == nil && gh.TagName == "" {
		err = errors.New("发布信息里没有版本号")
	}
	if err == nil {
		if gh.Draft || gh.Prerelease {
			return release{Tag: Version, URL: gh.HTMLURL}, nil
		}
		rel := release{Tag: gh.TagName, Notes: gh.Body, URL: gh.HTMLURL}
		if rel.URL == "" {
			rel.URL = releasePage
		}
		for _, as := range gh.Assets {
			rel.Assets = append(rel.Assets, UpdateAsset{
				Name: as.Name, Size: as.Size, URL: as.BrowserDownloadURL,
				SHA256: strings.TrimPrefix(strings.ToLower(as.Digest), "sha256:"),
			})
		}
		return rel, nil
	}
	if releaseFallback == "" {
		return release{}, err
	}
	// 上一步可能把时间用完了，退一步的这一次单独给时间。
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), updateTimeout)
	defer cancel()
	var tags []struct {
		Name string `json:"name"`
	}
	if err2 := getJSON(ctx, client, releaseFallback, &tags); err2 != nil {
		return release{}, err
	}
	// 标签清单的先后没有保证，自己取最大的一个
	rel := release{URL: releasePage}
	for _, tag := range tags {
		if versionNewer(tag.Name, rel.Tag) {
			rel.Tag = tag.Name
		}
	}
	return rel, nil
}

// getJSON 取回一个小 JSON。
func getJSON(ctx context.Context, client *http.Client, url string, out any) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return err
	}
	req.Header.Set("User-Agent", updateUserAgent)
	req.Header.Set("Accept", "application/json")
	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("服务器返回 %d", resp.StatusCode)
	}
	data, err := io.ReadAll(io.LimitReader(resp.Body, updateMaxJSON))
	if err != nil {
		return err
	}
	return json.Unmarshal(data, out)
}

// errText 把网络错误写成一行短的话（url.Error 里带着整段地址，太长）。
func errText(err error) string {
	var ue *url.Error
	if errors.As(err, &ue) {
		return ue.Err.Error()
	}
	return err.Error()
}

// sameAsset 说两个安装包是不是同一个（都是空也算）。
func sameAsset(a, b *UpdateAsset) bool {
	if a == nil || b == nil {
		return a == b
	}
	return *a == *b
}

// pickAsset 按这台机器的系统型号挑安装包，名字是 MsgClient-<系统>-<架构>.zip 或者 .tar.gz。
func pickAsset(assets []UpdateAsset) *UpdateAsset {
	want := "msgclient-" + runtime.GOOS + "-" + runtime.GOARCH
	for i := range assets {
		name := strings.ToLower(assets[i].Name)
		name = strings.TrimSuffix(strings.TrimSuffix(name, ".zip"), ".tar.gz")
		if name == want {
			as := assets[i]
			return &as
		}
	}
	return nil
}

// versionNewer 说 a 是不是比 b 新。只比点号分开的数字，带 - 后缀的预发布版算更旧，认不出来的版本号不算新。
func versionNewer(a, b string) bool {
	an, ap, aok := versionParts(a)
	bn, bp, bok := versionParts(b)
	if !aok {
		return false
	}
	if !bok {
		return true
	}
	for i := 0; i < len(an) || i < len(bn); i++ {
		var x, y int
		if i < len(an) {
			x = an[i]
		}
		if i < len(bn) {
			y = bn[i]
		}
		if x != y {
			return x > y
		}
	}
	// 数字都一样时，正式版比预发布版新
	return ap == "" && bp != ""
}

// versionParts 把版本号拆成几段数字，顺带说出它是不是预发布版、认不认得出来。
func versionParts(v string) (nums []int, pre string, ok bool) {
	v = strings.TrimSpace(strings.TrimPrefix(strings.ToLower(v), "v"))
	if i := strings.IndexByte(v, '+'); i >= 0 {
		v = v[:i]
	}
	if i := strings.IndexByte(v, '-'); i >= 0 {
		pre, v = v[i+1:], v[:i]
	}
	if v == "" {
		return nil, "", false
	}
	for _, part := range strings.Split(v, ".") {
		n, err := strconv.Atoi(part)
		if err != nil {
			return nil, "", false
		}
		nums = append(nums, n)
	}
	return nums, pre, true
}

// clipRunes 把一段文字截到最多 n 个字符，后面的换成省略号。
func clipRunes(s string, n int) string {
	r := []rune(s)
	if len(r) <= n {
		return s
	}
	return string(r[:n]) + "…"
}

// UpdateDownload 下载新版本的安装包，进度用事件 update:state 报给界面。
func (a *App) UpdateDownload() error {
	st := a.upd.snapshot()
	if st.Asset == nil || st.Asset.URL == "" {
		return errors.New("发布页上没有这个系统的安装包，请打开发布页面下载")
	}
	version, asset := st.Latest, *st.Asset
	u := a.upd
	// 查状态和占位在同一次加锁里：连点两下也只下一次（两个下载会写同一个临时文件）
	started := false
	a.setUpdate(func(info *UpdateInfo) {
		if info.Downloading || info.Busy || info.Latest != version || info.Asset == nil || *info.Asset != asset {
			return
		}
		u.file, u.asset = "", nil
		info.Downloading = true
		info.Received, info.Total, info.Error = 0, asset.Size, ""
		started = true
	})
	if !started {
		if u.snapshot().Ready {
			return nil
		}
		return errors.New("更新正在进行中")
	}
	go a.downloadUpdate(version, asset)
	return nil
}

// downloadUpdate 把安装包下到数据目录的 updates 下，下完核对大小和校验值。
// 对端不出声（updateStall 里一个字节都没收到）或者拖过总时限就断开，不然会永远停在“正在下载”。
// 下载的路上发布接口报了更新的版本时，下完的这个包是旧版本的，不算数。
func (a *App) downloadUpdate(version string, asset UpdateAsset) {
	u := a.upd
	ctx, cancel := context.WithTimeout(context.Background(), updateDownloadMax)
	defer cancel()
	u.mu.Lock()
	u.recv, u.cancel = time.Now(), cancel
	u.mu.Unlock()
	watch := make(chan struct{})
	go func() {
		defer close(watch)
		t := time.NewTicker(updateStallCheck)
		defer t.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-t.C:
				u.mu.Lock()
				idle := time.Since(u.recv)
				u.mu.Unlock()
				if idle > updateStall {
					cancel()
					return
				}
			}
		}
	}()
	file, err := fetchUpdateFile(ctx, a.dirs.Root, version, &asset, u.client, a.reportProgress)
	cancel()
	<-watch
	switch {
	case errors.Is(err, context.Canceled):
		err = fmt.Errorf("%d 秒里没有收到数据，已经断开", int(updateStall/time.Second))
	case errors.Is(err, context.DeadlineExceeded):
		err = errors.New("拖过了总时限，已经停了")
	}
	a.setUpdate(func(info *UpdateInfo) {
		u.cancel = nil
		info.Downloading = false
		info.Received, info.Total = 0, 0
		if err != nil {
			info.Error = "下载失败：" + errText(err)
			return
		}
		if info.Latest != version || info.Asset == nil || *info.Asset != asset {
			// 下载的路上换了一个更新的版本：这个包不要了，界面上的按钮换回“下载更新”
			_ = os.Remove(file)
			info.Ready = false
			return
		}
		checked := asset
		u.file, u.asset = file, &checked
		info.Ready = true
	})
}

// stopDownload 退出以前断开还在进行的下载。
func (a *App) stopDownload() {
	u := a.upd
	if u == nil {
		return
	}
	u.mu.Lock()
	cancel := u.cancel
	u.mu.Unlock()
	if cancel != nil {
		cancel()
	}
}

// reportProgress 把下载进度记下来报给界面，最多每 updateProgressEvery 报一次。
func (a *App) reportProgress(n int64) {
	u := a.upd
	now := time.Now()
	u.mu.Lock()
	u.info.Received = n
	u.recv = now
	quiet := now.Sub(u.last) < updateProgressEvery
	if !quiet {
		u.last = now
	}
	info := u.info
	u.mu.Unlock()
	if !quiet {
		a.emit("update:state", info)
	}
}

// fetchUpdateFile 下载安装包：先写 .part，大小和校验值都对得上才改成正式的文件名。
// 以前下好的同一个包还留着就直接用。返回安装包的路径。
func fetchUpdateFile(ctx context.Context, root, version string, asset *UpdateAsset, client *http.Client, report func(n int64)) (string, error) {
	dir := filepath.Join(root, updateDir)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return "", err
	}
	final := filepath.Join(dir, updateFileName(version, asset.Name))
	if fileExists(final) && checkFile(final, asset) == nil {
		return final, nil
	}
	tmp := final + updatePartExt
	_ = os.Remove(tmp)
	f, err := os.Create(tmp)
	if err != nil {
		return "", err
	}
	name, err := saveUpdate(ctx, f, tmp, final, asset, client, report)
	if err != nil {
		_ = f.Close()
		_ = os.Remove(tmp)
		return "", err
	}
	// 下好了，目录里只留这一个包
	cleanUpdateDir(dir, func(name string) bool { return name == filepath.Base(final) })
	return name, nil
}

// saveUpdate 边下边算校验值，下完核对大小和校验值，对得上才把临时文件改成正式的文件名。
// f 是已经打开的临时文件，下完由这里关掉。
func saveUpdate(ctx context.Context, f *os.File, tmp, final string, asset *UpdateAsset, client *http.Client, report func(n int64)) (string, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, asset.URL, nil)
	if err != nil {
		return "", err
	}
	req.Header.Set("User-Agent", updateUserAgent)
	resp, err := client.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return "", fmt.Errorf("服务器返回 %d", resp.StatusCode)
	}
	var body io.Reader = io.LimitReader(resp.Body, updateMaxExe)
	if report != nil {
		body = &progressReader{r: body, report: report}
	}
	h := sha256.New()
	n, err := io.Copy(io.MultiWriter(f, h), body)
	cerr := f.Close()
	if err != nil {
		return "", err
	}
	if cerr != nil {
		return "", cerr
	}
	if asset.Size > 0 && n != asset.Size {
		return "", fmt.Errorf("大小不对（下到 %d 字节，发布页上是 %d）", n, asset.Size)
	}
	if asset.SHA256 != "" && hex.EncodeToString(h.Sum(nil)) != asset.SHA256 {
		return "", errors.New("校验值不对，文件不完整")
	}
	if err := os.Rename(tmp, final); err != nil {
		return "", err
	}
	return final, nil
}

// progressReader 边读边报进度。
type progressReader struct {
	r      io.Reader
	n      int64
	report func(n int64)
}

func (p *progressReader) Read(b []byte) (int, error) {
	n, err := p.r.Read(b)
	p.n += int64(n)
	p.report(p.n)
	return n, err
}

// cleanUpdateDir 清掉 updates 目录里 keep 说不要的文件，只动这一层里的普通文件。
func cleanUpdateDir(dir string, keep func(name string) bool) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return
	}
	for _, e := range entries {
		if !e.Type().IsRegular() || keep(e.Name()) {
			continue
		}
		_ = os.Remove(filepath.Join(dir, e.Name()))
	}
}

// updateFileName 给出安装包在 updates 目录里的文件名。版本号和文件名是发布接口给的字串，
// 拼进文件名以前只留安全的字符。
func updateFileName(version, name string) string {
	file := "MsgClient-" + safeName(version) + "-" + safeName(name)
	if strings.HasSuffix(file, "MsgClient--") {
		file += "update.zip"
	}
	return file
}

// updateFile 给出某一个版本的安装包在数据目录里的路径。
func (a *App) updateFile(version string, asset UpdateAsset) string {
	return filepath.Join(a.dirs.Root, updateDir, updateFileName(version, asset.Name))
}

// safeName 只留下字母、数字和 . _ -。
func safeName(s string) string {
	return strings.Map(func(r rune) rune {
		switch {
		case r >= 'a' && r <= 'z', r >= 'A' && r <= 'Z', r >= '0' && r <= '9', r == '.', r == '_', r == '-':
			return r
		}
		return -1
	}, s)
}

// checkFile 核对下好的安装包：大小要和发布页上的一样，发布页上给了校验值时还要对得上。
func checkFile(path string, asset *UpdateAsset) error {
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()
	h := sha256.New()
	n, err := io.Copy(h, io.LimitReader(f, updateMaxExe))
	if err != nil {
		return err
	}
	if asset.Size > 0 && n != asset.Size {
		return fmt.Errorf("大小不对（文件是 %d 字节，发布页上是 %d）", n, asset.Size)
	}
	if asset.SHA256 != "" && hex.EncodeToString(h.Sum(nil)) != asset.SHA256 {
		return errors.New("校验值不对")
	}
	return nil
}

// UpdateInstall 把下好的安装包里的程序取出来，交给更新助手去替换（见 update_apply.go），然后退出让新版本启动。
func (a *App) UpdateInstall() error {
	u := a.upd
	st := u.snapshot()
	if !st.CanInstall {
		return errors.New("这个系统上请打开发布页面下载安装包")
	}
	if st.Asset == nil || !st.Ready {
		return errors.New("安装包还没准备好，请先下载")
	}
	// 查状态和占位在同一次加锁里：连点两下只装一次（两个会往同一个 .new 里写）
	started := false
	a.setUpdate(func(info *UpdateInfo) {
		if info.Downloading || info.Busy || info.Asset == nil || !info.Ready {
			return
		}
		info.Busy = true
		started = true
	})
	if !started {
		return errors.New("更新正在进行中")
	}
	fail := func(err error) error {
		a.setUpdate(func(info *UpdateInfo) { info.Busy = false })
		return err
	}
	// 安装以前把包再核对一遍
	file := u.path()
	if err := checkFile(file, st.Asset); err != nil {
		_ = os.Remove(file)
		a.setUpdate(func(info *UpdateInfo) {
			a.upd.file, a.upd.asset = "", nil
			info.Ready = false
		})
		return fail(errors.New("安装包校验没通过，请重新下载"))
	}
	exe, err := os.Executable()
	if err != nil {
		return fail(err)
	}
	newPath := exe + updateNewExt
	if err := extractExe(file, newPath); err != nil {
		if errors.Is(err, fs.ErrPermission) {
			return fail(errors.New("程序所在的目录没有写权限，请打开发布页面手动更新"))
		}
		return fail(err)
	}
	// 更新助手接着这里的环境变量启动，数据目录的位置和这里一样
	cmd := exec.Command(newPath, "apply-update", strconv.Itoa(os.Getpid()))
	cmd.Dir = filepath.Dir(exe)
	if err := cmd.Start(); err != nil {
		_ = os.Remove(newPath)
		return fail(fmt.Errorf("启动更新助手失败: %w", err))
	}
	_ = cmd.Process.Release()
	go func() {
		// 让更新助手先起来，再退出
		time.Sleep(updateQuitDelay)
		if a.host != nil {
			a.host.Quit()
		}
	}()
	return nil
}

// extractExe 从安装包（zip）里取出程序写到 dest：顶层的那一个优先，同一层里有几个就取最大的。
// 解出来的文件名由这里定，不按压缩包里写的路径写。
func extractExe(zipPath, dest string) error {
	zr, err := zip.OpenReader(zipPath)
	if err != nil {
		return err
	}
	defer zr.Close()
	var best *zip.File
	for _, f := range zr.File {
		if f.FileInfo().IsDir() || !strings.EqualFold(filepath.Ext(f.Name), ".exe") || f.UncompressedSize64 > uint64(updateMaxExe) {
			continue
		}
		if best == nil || betterExe(f, best) {
			best = f
		}
	}
	if best == nil {
		return errors.New("安装包里没有找到程序文件")
	}
	rc, err := best.Open()
	if err != nil {
		return err
	}
	defer rc.Close()
	tmp := dest + updatePartExt
	f, err := os.Create(tmp)
	if err != nil {
		return err
	}
	_, err = io.Copy(f, io.LimitReader(rc, updateMaxExe))
	cerr := f.Close()
	if err == nil {
		err = cerr
	}
	if err == nil {
		// 取出来的得是一个 Windows 程序：包里塞的不是程序、或者没解完整，都不拿去换
		err = checkExeFile(tmp, int64(best.UncompressedSize64))
	}
	if err == nil {
		err = os.Rename(tmp, dest)
	}
	if err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return nil
}

// checkExeFile 看从安装包里取出来的文件像不像一个 Windows 程序：开头两个字节是 MZ，大小和包里记的一样。
func checkExeFile(path string, size int64) error {
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()
	var head [2]byte
	if _, err := f.Read(head[:]); err != nil || string(head[:]) != "MZ" {
		return errors.New("安装包里的程序文件不对")
	}
	fi, err := f.Stat()
	if err != nil {
		return err
	}
	if fi.Size() != size {
		return errors.New("程序文件没有解完整")
	}
	return nil
}

// betterExe 说压缩包里的 a 是不是比 b 更像要装的那一个程序：先看是不是在顶层，再看谁大。
func betterExe(a, b *zip.File) bool {
	topA, topB := !strings.Contains(a.Name, "/"), !strings.Contains(b.Name, "/")
	if topA != topB {
		return topA
	}
	return a.UncompressedSize64 > b.UncompressedSize64
}
