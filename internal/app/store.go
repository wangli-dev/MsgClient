package app

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"sort"
	"strings"
	"sync"

	"github.com/zalando/go-keyring"

	"github.com/wangli-dev/MsgClient/internal/core"
)

const (
	configVersion  = 1                // 配置文件的格式版本
	keyringService = "MsgClient"      // 系统钥匙串里的服务名
	configFile     = "config.json"    // 连接和设置的保存位置
	passwordFile   = "passwords.json" // 钥匙串不可用时密码的回退保存位置，0600 权限
	maxHighlights  = 50               // 详情里最多配多少条高亮规则
)

// fileData 是配置文件的内容。
type fileData struct {
	Version     int          `json:"version"`
	Connections []Connection `json:"connections"`
	Settings    Settings     `json:"settings"`
	Groups      []string     `json:"groups"` // 自定义分组的名字，按出现的先后
	// LocalSaveOff 是不是已经做过“本地保存默认关闭”的迁移：2 是做过。旧版本里这个功能默认开着，连接存下来的都是“开”，
	// 分不清哪些是用户自己打开的；升级后第一次启动把所有连接的开关清掉（按关着算），需要的再手动打开
	LocalSaveOff int `json:"localSaveOff,omitempty"`
	// StoreRev 历史消息存储默认值的迁移版本：1 是已把旧的每主题 2000 条、总量 10000/30000 条升到新默认值
	StoreRev int `json:"storeRev,omitempty"`
	// LastSession 上次关闭程序时打开的连接页签（连接编号和每个页签选中的主题）：重新打开程序时提示要不要恢复
	LastSession *ResumeState `json:"lastSession,omitempty"`
}

// upgradeStoreDefaults 把配置里还写着旧默认值的存储预算升到现在的默认值（2026-12-28 用户：每主题历史消息太少）。
// 只改恰好等于旧默认值的那几项，用户自己调过的数值保持不动；零值交给 Normalize 补新默认值。
func upgradeStoreDefaults(c *core.StoreConfig) {
	if c.MaxMsgs == 10000 {
		c.MaxMsgs = 20000
	}
	if c.HardMaxMsgs == 30000 {
		c.HardMaxMsgs = 60000
	}
	if c.PerTopicMax == 2000 {
		c.PerTopicMax = 10000
	}
}

// settingsV1 是第四轮之前的设置里和主题树统计有关的项，只用来把旧配置迁移过来。
// 旧版只有一个 treeStats 开关，管数量和频率两样；新版拆成了 treeCounts 和 treeRates 两个。
type settingsV1 struct {
	Settings struct {
		TreeStats  *bool `json:"treeStats"`  // 旧的统计开关
		TreeCounts *bool `json:"treeCounts"` // 新的数量开关，旧配置里没有这一项
	} `json:"settings"`
}

// settingsV2 是第五轮之前的设置里没有、后来新加的几项。旧配置里没有它们，解出来是指针为空，要补上默认值：
// 其中有几项默认是开着的，不补的话从旧版本升上来会被当成关着。
type settingsV2 struct {
	Settings struct {
		TreeLast     *bool `json:"treeLast"`
		MsgDesc      *bool `json:"msgDesc"`
		MsgContent   *bool `json:"msgContent"`
		MsgTopic     *bool `json:"msgTopic"`
		MsgHover     *bool `json:"msgHover"`
		MsgFont      *int  `json:"msgFont"`
		MsgLen       *int  `json:"msgLen"`
		MsgLines     *int  `json:"msgLines"`
		DetailZebra  *bool `json:"detailZebra"`
		TreeDotFlash *bool `json:"treeDotFlash"`
	} `json:"settings"`
}

// migrateSettings 把旧配置里的设置迁移到现在的写法。raw 是配置文件的原始内容。
func migrateSettings(raw []byte, st *Settings) {
	var old settingsV1
	if json.Unmarshal(raw, &old) != nil {
		return
	}
	oldSt := old.Settings
	// 从没记过数量开关（旧配置）：数量默认显示；旧版开着统计的话频率也跟着开
	if oldSt.TreeCounts == nil {
		st.TreeCounts = DefaultSettings().TreeCounts
	}
	if oldSt.TreeStats != nil && *oldSt.TreeStats {
		st.TreeRates = true
	}
	// 后来新加的项：旧配置里没有的按默认值来
	var v2 settingsV2
	if json.Unmarshal(raw, &v2) != nil {
		return
	}
	d := DefaultSettings()
	if v2.Settings.TreeLast == nil {
		st.TreeLast = d.TreeLast
	}
	if v2.Settings.MsgDesc == nil {
		st.MsgDesc = d.MsgDesc
	}
	if v2.Settings.MsgContent == nil {
		st.MsgContent = d.MsgContent
	}
	if v2.Settings.MsgTopic == nil {
		st.MsgTopic = d.MsgTopic
	}
	if v2.Settings.MsgHover == nil {
		st.MsgHover = d.MsgHover
	}
	if v2.Settings.MsgFont == nil {
		st.MsgFont = d.MsgFont
	}
	if v2.Settings.MsgLen == nil {
		st.MsgLen = d.MsgLen
	}
	if v2.Settings.MsgLines == nil {
		st.MsgLines = d.MsgLines
	}
	if v2.Settings.DetailZebra == nil {
		st.DetailZebra = d.DetailZebra
	}
	if v2.Settings.TreeDotFlash == nil {
		st.TreeDotFlash = d.TreeDotFlash
	}
}

// normalizeSettings 把设置里不合法的取值修正为默认值。
func normalizeSettings(st *Settings) {
	d := DefaultSettings()
	if st.UiRefreshMs <= 0 {
		st.UiRefreshMs = d.UiRefreshMs
	}
	if st.DetailDepth <= 0 || st.DetailDepth > 20 {
		st.DetailDepth = d.DetailDepth
	}
	if st.MsgFont < 11 || st.MsgFont > 18 {
		st.MsgFont = d.MsgFont
	}
	if st.MsgLen < 30 || st.MsgLen > core.PreviewRunes {
		st.MsgLen = d.MsgLen
	}
	if st.MsgLines < 0 || st.MsgLines > 6 {
		st.MsgLines = d.MsgLines
	}
	st.Highlights = cleanHighlights(st.Highlights)
	// 内容字段的过滤规则是全局的、按主题匹配的（2026-12-14 用户：一处添加，所有连接都能用）：模式只认 pick/hide/off，路径去掉空的；
	// 主题范围和协议都相同的多条只留最后一条（后记的为准），位置留在原来那条的地方；旧版本按连接记的连接编号清掉。
	// 主题范围留空表示所有主题，是合法写法，不丢；off 是明确不过滤，要盖住范围更宽的规则和全局默认值，没有字段也留。
	// 最多留最近 200 条，免得设置文件越攒越大
	rules := make([]MsgFieldRule, 0, len(st.MsgRules))
	for _, r := range st.MsgRules {
		if r.Mode != "pick" && r.Mode != "hide" && r.Mode != "off" {
			continue
		}
		paths := cleanPaths(r.Paths, 200)
		exclude := cleanPaths(r.Exclude, 200)
		// 旧配置的 hide（排除选中的）迁成新写法：Paths 清空，原来的 Paths 并进 Exclude，模式变 pick
		if r.Mode == "hide" {
			exclude = cleanPaths(append(exclude, paths...), 200)
			paths = nil
			r.Mode = "pick"
		}
		// 一个字段都没选的规则也留着：规则库里刚新建、还没来得及勾字段的规则不能一存盘就没了。
		// 它不起过滤作用（界面上匹配时跳过两个清单都空的规则，见前端 ruleForTopic）
		r.Conn = ""
		r.Topic = strings.TrimSpace(r.Topic)
		r.Protocol = strings.ToLower(strings.TrimSpace(r.Protocol))
		r.Paths = paths
		r.Exclude = exclude
		replaced := false
		for i := range rules {
			if rules[i].Topic == r.Topic && rules[i].Protocol == r.Protocol {
				rules[i] = r
				replaced = true
				break
			}
		}
		if !replaced {
			rules = append(rules, r)
		}
	}
	if len(rules) > 200 {
		rules = rules[len(rules)-200:]
	}
	st.MsgRules = rules
	if st.MsgGap == nil {
		st.MsgGap = boolPtr(true)
	}
	// 窗口在后台时怎么刷新，只认三个值；别的（含旧配置里的空值）当成默认的放慢
	// 实时翻译的样式：只认 tag，别的（含旧配置里的空值）都是默认的行尾注释
	if st.TransStyle != "tag" {
		st.TransStyle = ""
	}
	switch st.BgMode {
	case "pause":
	default:
		st.BgMode = ""
	}
	// 界面内存上限：负数当成没设置；最大 8GB（再大就没有意义了，32 位下的换算也会溢出）
	if st.MemLimit != nil {
		if *st.MemLimit < 0 {
			st.MemLimit = nil
		} else if *st.MemLimit > 8192 {
			st.MemLimit = intPtr(8192)
		}
	}
	if st.Density != "compact" {
		st.Density = "cozy"
	}
	// 日志保留天数：没填或者不合法的按默认 7 天，最大一年
	if st.LogDays <= 0 {
		st.LogDays = defaultLogDays
	}
	if st.LogDays > maxLogDays {
		st.LogDays = maxLogDays
	}
	// 日志总大小上限（MB）：0 表示不限，最大 100GB
	if st.LogMaxMB < 0 {
		st.LogMaxMB = 0
	}
	if st.LogMaxMB > maxLogMaxMB {
		st.LogMaxMB = maxLogMaxMB
	}
	// 界面字体：认识的几种预设直接给完整的字体族；其它值当作用户自己填的字体名（引号包起来交给浏览器）。空串是系统默认
	switch st.UiFont {
	case "", "default", "yahei", "simhei", "kai":
	default:
		st.UiFont = strings.TrimSpace(st.UiFont)
	}
	if st.UiFontSize < 13 || st.UiFontSize > 20 {
		st.UiFontSize = 14
	}
	switch st.Palette {
	case "teal", "violet", "green", "idea", "vsc", "one", "github":
	default:
		st.Palette = "blue"
	}
	switch st.Layout.Pane {
	case "", "detail", "stats", "clients", "record", "log":
	default:
		st.Layout.Pane = ""
	}
	st.Store.Normalize()
	// 消息列表的字段显示：只认认识的名字，列表太长截掉
	st.MsgFields = cleanNames(st.MsgFields, []string{"time", "gap", "topic", "tags", "trans"}, 6)
	// 主题、间隔原来各有一个开关（msgTopic、msgGap），后来并进了字段清单。这里以字段清单为准，
	// 再把两个开关写成和它一致的样子：旧配置读到的是当时的开关状态，新配置读到的是勾选状态，两处永远一样
	for _, f := range []struct {
		name string
		on   bool
	}{{"topic", st.MsgTopic}, {"gap", st.MsgGap == nil || *st.MsgGap}} {
		if slices.Contains(st.MsgFields, f.name) {
			// 已经在“不显示”的名单里：这个字段就是不显示的
		} else if f.on {
			// 不在名单里、开关也是开着的：两边一致，都显示
		} else {
			// 开关关着、名单里却没有（旧配置只动过开关）：补进名单
			st.MsgFields = append(st.MsgFields, f.name)
		}
	}
	st.MsgTopic = !slices.Contains(st.MsgFields, "topic")
	st.MsgGap = boolPtr(!slices.Contains(st.MsgFields, "gap"))
	if st.MsgPickMode != "pick" && st.MsgPickMode != "hide" {
		st.MsgPickMode = "off"
	}
	// 选了过滤但一个字段都没勾时，模式照留（用户正要开始勾），只是没有字段可过滤、不起作用
	st.MsgPick = cleanPaths(st.MsgPick, 100)
	st.MsgPickExclude = cleanPaths(st.MsgPickExclude, 100)
	// 旧配置的 hide（排除）迁成新写法：原来的 MsgPick 并进排除清单，模式变 pick
	if st.MsgPickMode == "hide" {
		st.MsgPickExclude = cleanPaths(append(st.MsgPickExclude, st.MsgPick...), 100)
		st.MsgPick = nil
		st.MsgPickMode = "pick"
	}
	if st.MsgPickMode == "off" {
		st.MsgPick = nil
		st.MsgPickExclude = nil
	}

}

// cleanNames 把 names 里不在 allowed 里的去掉，去重，最多留 max 个。
func cleanNames(names []string, allowed []string, max int) []string {
	if len(names) == 0 {
		return nil
	}
	ok := make(map[string]bool, len(allowed))
	for _, n := range allowed {
		ok[n] = true
	}
	out := make([]string, 0, len(names))
	seen := make(map[string]bool, len(names))
	for _, n := range names {
		n = strings.TrimSpace(n)
		if n == "" || !ok[n] || seen[n] {
			continue
		}
		seen[n] = true
		out = append(out, n)
		if len(out) >= max {
			break
		}
	}
	return out
}

// cleanPaths 把字段路径整理干净：去空白、去重复，最多留 max 个，单个最长 120 字符。
func cleanPaths(paths []string, max int) []string {
	out := make([]string, 0, len(paths))
	seen := make(map[string]bool, len(paths))
	for _, p := range paths {
		p = strings.TrimSpace(p)
		if p == "" || len(p) > 120 || seen[p] {
			continue
		}
		seen[p] = true
		out = append(out, p)
		if len(out) >= max {
			break
		}
	}
	return out
}

// cleanHighlights 整理高亮规则：去掉没填文字的和重复的，最多留 50 条，没选颜色的按第一种算。总是返回一个非空的切片，界面上用起来省事。
func cleanHighlights(rules []Highlight) []Highlight {
	out := make([]Highlight, 0, len(rules))
	seen := make(map[string]bool, len(rules))
	for _, r := range rules {
		r.Text = strings.TrimSpace(r.Text)
		if r.Text == "" || len(out) >= maxHighlights {
			continue
		}
		key := strings.ToLower(r.Text)
		if r.IgnoreCase {
			key = "i:" + key
		}
		if seen[key] {
			continue
		}
		seen[key] = true
		if !HighlightColors[r.Color] {
			r.Color = HighlightColorList[0]
		}
		out = append(out, r)
	}
	return out
}

// settingsBlank 判断一组设置是不是全是零值，也就是配置文件里根本没有设置这一项。
// 设置里带着切片，不能整体比较，只能一项一项看。
func settingsBlank(st *Settings) bool {
	if len(st.Highlights) > 0 {
		return false
	}
	v := reflect.ValueOf(*st)
	for i := 0; i < v.NumField(); i++ {
		if v.Type().Field(i).Name != "Highlights" && !v.Field(i).IsZero() {
			return false
		}
	}
	return true
}

// Store 把连接列表和设置保存到本地文件，密码存系统钥匙串。
// 所有方法可以并发调用。
type Store struct {
	mu   sync.Mutex
	path string
	data fileData
	// 钥匙串不可用时的密码回退：没有桌面环境的 Linux 服务器没有 secrets 服务，密码存数据目录的 passwords.json
	keyringOK bool
	passwords map[string]string
}

// OpenStore 打开数据目录里的配置。目录或文件不存在时创建，文件损坏时先备份再用默认值。
// dir 是数据目录。
func OpenStore(dir string) (*Store, error) {
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return nil, fmt.Errorf("创建数据目录失败: %w", err)
	}
	s := &Store{path: filepath.Join(dir, configFile), data: fileData{Version: configVersion, Settings: DefaultSettings(), LocalSaveOff: 2, StoreRev: 1}, passwords: map[string]string{}}
	// 探测钥匙串。返回 ErrNotFound 说明钥匙串在、只是没有这个条目，可用；别的错误多半是
	// 没有桌面环境（没有 secrets 服务），密码改存 passwords.json，不然命令行录制没法保存密码
	s.keyringOK = isKeyringAvailable()
	if !s.keyringOK {
		if raw, err := os.ReadFile(filepath.Join(dir, passwordFile)); err == nil {
			_ = json.Unmarshal(raw, &s.passwords)
		}
	}
	raw, err := os.ReadFile(s.path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return s, nil
		}
		return nil, fmt.Errorf("读取配置失败: %w", err)
	}
	var data fileData
	if err := json.Unmarshal(raw, &data); err != nil {
		// 文件坏了不覆盖，改名留档后从默认值开始
		_ = os.Rename(s.path, s.path+".broken")
		return s, nil
	}
	if settingsBlank(&data.Settings) {
		data.Settings = DefaultSettings()
	} else {
		migrateSettings(raw, &data.Settings)
	}
	needSave := false
	if data.StoreRev < 1 {
		// 旧配置里的存储预算还写着旧默认值：一次性升到新默认值并记下来
		upgradeStoreDefaults(&data.Settings.Store)
		for i := range data.Connections {
			upgradeStoreDefaults(&data.Connections[i].Store)
		}
		data.StoreRev = 1
		needSave = true
	}
	normalizeSettings(&data.Settings)
	for i := range data.Connections {
		normalize(&data.Connections[i])
	}
	if data.LocalSaveOff < 2 {
		// 旧版本里“本地保存”默认开着（见 LocalSaveOff 的说明）：2026-12-11 用户要求默认关闭，这里一次性关掉并记下来
		data.LocalSaveOff = 2
		for i := range data.Connections {
			data.Connections[i].KeepHistory = nil
		}
		needSave = true
	}
	if needSave {
		s.data = data
		s.mu.Lock()
		err := s.saveLocked()
		s.mu.Unlock()
		if err != nil {
			return nil, fmt.Errorf("更新配置失败: %w", err)
		}
	}
	s.data = data
	return s, nil
}

// Dir 返回数据目录。
func (s *Store) Dir() string {
	return filepath.Dir(s.path)
}

// normalize 补齐一个连接里的默认值。
func normalize(c *Connection) {
	if c.MQTT.Version == "" {
		c.MQTT.Version = "3.1.1"
	}
	if c.MQTT.KeepAlive == 0 {
		c.MQTT.KeepAlive = 30
	}
	c.Store.Normalize()
	if c.Subscriptions == nil {
		c.Subscriptions = []Subscription{}
	}
	if c.Pins == nil {
		c.Pins = []string{}
	}
	if c.Mappings == nil {
		c.Mappings = []core.FieldMapping{}
	}
}

// TogglePin 收藏或者取消收藏一个连接的主题。topic 是完整的主题。返回收藏之后的状态，true 表示已收藏。
func (s *Store) TogglePin(id, topic string) (bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	pinned := false
	for i := range s.data.Connections {
		c := &s.data.Connections[i]
		if c.ID != id {
			continue
		}
		kept := make([]string, 0, len(c.Pins)+1)
		for _, p := range c.Pins {
			if p != topic {
				kept = append(kept, p)
			}
		}
		if len(kept) == len(c.Pins) {
			kept = append(kept, topic)
			pinned = true
		}
		c.Pins = kept
		return pinned, s.saveLocked()
	}
	return false, fmt.Errorf("连接不存在")
}

// SetBrokerAPI 保存一个连接的管理接口设置。
func (s *Store) SetBrokerAPI(id string, api BrokerAPI) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	for i := range s.data.Connections {
		if s.data.Connections[i].ID == id {
			s.data.Connections[i].MQTT.API = &api
			return s.saveLocked()
		}
	}
	return fmt.Errorf("连接不存在")
}

// ClearBrokerAPI 删除一个连接的管理接口设置和它保存的密码。
func (s *Store) ClearBrokerAPI(id string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	for i := range s.data.Connections {
		if s.data.Connections[i].ID == id {
			s.data.Connections[i].MQTT.API = nil
		}
	}
	if err := keyring.Delete(keyringService, brokerAPIKey(id)); err != nil && !errors.Is(err, keyring.ErrNotFound) {
		return err
	}
	return s.saveLocked()
}

// List 返回全部连接的副本，已保存密码的连接会标出来。
func (s *Store) List() []Connection {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]Connection, len(s.data.Connections))
	for i, c := range s.data.Connections {
		out[i] = c
		out[i].HasPassword = s.hasPassword(c.ID)
	}
	return out
}

// Get 按编号取一个连接的副本。
func (s *Store) Get(id string) (Connection, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, c := range s.data.Connections {
		if c.ID == id {
			out := c
			out.HasPassword = s.hasPassword(id)
			return out, true
		}
	}
	return Connection{}, false
}

// Put 保存一个连接，有同编号的就替换，没有就追加。
func (s *Store) Put(c Connection) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	normalize(&c)
	c.HasPassword = false
	replaced := false
	for i := range s.data.Connections {
		if s.data.Connections[i].ID == c.ID {
			s.data.Connections[i] = c
			replaced = true
			break
		}
	}
	if !replaced {
		s.data.Connections = append(s.data.Connections, c)
	}
	return s.saveLocked()
}

// Remove 删除一个连接，连同它保存的密码。
func (s *Store) Remove(id string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	kept := s.data.Connections[:0]
	for _, c := range s.data.Connections {
		if c.ID != id {
			kept = append(kept, c)
		}
	}
	s.data.Connections = kept
	_ = keyring.Delete(keyringService, passwordKey(id))
	_ = keyring.Delete(keyringService, brokerAPIKey(id))
	// 钥匙串不可用时清掉回退文件里的密码
	if !s.keyringOK {
		delete(s.passwords, id)
		_ = s.savePasswords()
	}
	return s.saveLocked()
}

// Reorder 按给定的编号顺序重新排列连接，用来让用户手动排序。
// 没出现在 ids 里的连接按原来的相对顺序排在后面。
func (s *Store) Reorder(ids []string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	order := make(map[string]int, len(ids))
	for i, id := range ids {
		if _, dup := order[id]; !dup {
			order[id] = i
		}
	}
	kept := append([]Connection(nil), s.data.Connections...)
	sort.SliceStable(kept, func(i, j int) bool {
		return order[kept[i].ID] < order[kept[j].ID]
	})
	// 没给位置的连接排在最后
	sorted := make([]Connection, 0, len(kept))
	var rest []Connection
	for _, c := range kept {
		if _, ok := order[c.ID]; ok {
			sorted = append(sorted, c)
		} else {
			rest = append(rest, c)
		}
	}
	s.data.Connections = append(sorted, rest...)
	return s.saveLocked()
}

// Groups 返回自定义分组的名字，按创建的先后。
func (s *Store) Groups() []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]string(nil), s.data.Groups...)
}

// CreateGroup 新建一个自定义分组。重名时返回错误。
func (s *Store) CreateGroup(name string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, g := range s.data.Groups {
		if g == name {
			return fmt.Errorf("已经有叫“%s”的分组", name)
		}
	}
	s.data.Groups = append(s.data.Groups, name)
	return s.saveLocked()
}

// RenameGroup 给一个自定义分组改名，属于它的连接跟着改。
func (s *Store) RenameGroup(old, name string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	found := false
	for i, g := range s.data.Groups {
		if g == old {
			s.data.Groups[i] = name
			found = true
		} else if g == name {
			return fmt.Errorf("已经有叫“%s”的分组", name)
		}
	}
	if !found {
		return fmt.Errorf("没有叫“%s”的分组", old)
	}
	for i := range s.data.Connections {
		if s.data.Connections[i].Group == old {
			s.data.Connections[i].Group = name
		}
	}
	return s.saveLocked()
}

// DeleteGroup 删除一个自定义分组。分组本身只是一个名字，删掉之后里面的连接变成未分组，别的不变。
func (s *Store) DeleteGroup(name string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	kept := s.data.Groups[:0]
	for _, g := range s.data.Groups {
		if g != name {
			kept = append(kept, g)
		}
	}
	s.data.Groups = kept
	for i := range s.data.Connections {
		if s.data.Connections[i].Group == name {
			s.data.Connections[i].Group = ""
		}
	}
	return s.saveLocked()
}

// SetGroup 把一个连接放进某个自定义分组，name 为空表示移出分组。
func (s *Store) SetGroup(id, name string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	for i := range s.data.Connections {
		if s.data.Connections[i].ID == id {
			s.data.Connections[i].Group = name
			return s.saveLocked()
		}
	}
	return fmt.Errorf("连接不存在")
}

// SetLastSession 把上次关闭时的会话现场写进配置（落盘）。没有页签时清掉这一项。
// state 已经按还存在的连接过滤过；调用方传进来的 SavedAt 会原样保留。
func (s *Store) SetLastSession(state ResumeState) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if len(state.Tabs) == 0 {
		if s.data.LastSession == nil {
			return nil
		}
		s.data.LastSession = nil
		return s.saveLocked()
	}
	cp := state
	cp.Tabs = append([]ResumeTab(nil), state.Tabs...)
	s.data.LastSession = &cp
	return s.saveLocked()
}

// LastSession 返回上次关闭时落盘的会话现场；没记过时返回零值。调用方拿到的是一份副本。
func (s *Store) LastSession() ResumeState {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.data.LastSession == nil || len(s.data.LastSession.Tabs) == 0 {
		return ResumeState{}
	}
	st := *s.data.LastSession
	st.Tabs = append([]ResumeTab(nil), st.Tabs...)
	return st
}

// Settings 返回当前的全局设置。
func (s *Store) Settings() Settings {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.data.Settings
}

// SaveSettings 保存全局设置。
func (s *Store) SaveSettings(st Settings) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	normalizeSettings(&st)
	s.data.Settings = st
	return s.saveLocked()
}

// Password 取出一个连接保存的密码，没有或取不到时返回空串。
func (s *Store) Password(id string) string {
	if !s.keyringOK {
		return s.passwords[id]
	}
	secret, err := keyring.Get(keyringService, passwordKey(id))
	if err != nil {
		return ""
	}
	return secret
}

// SetPassword 存一个连接的密码。钥匙串可用走钥匙串，不可用（无桌面环境的服务器）写 passwords.json。密码为空时删除已保存的密码。
func (s *Store) SetPassword(id, password string) error {
	if password == "" {
		if !s.keyringOK {
			delete(s.passwords, id)
			return s.savePasswords()
		}
		// 没保存过密码时删除会报“找不到”，这种情况不算错
		if err := keyring.Delete(keyringService, passwordKey(id)); err != nil && !errors.Is(err, keyring.ErrNotFound) {
			return err
		}
		return nil
	}
	if !s.keyringOK {
		s.passwords[id] = password
		return s.savePasswords()
	}
	if err := keyring.Set(keyringService, passwordKey(id), password); err != nil {
		return fmt.Errorf("系统钥匙串不可用，密码没有保存: %w", err)
	}
	return nil
}

// hasPassword 判断一个连接是否保存了密码。调用方要已经加锁。
func (s *Store) hasPassword(id string) bool {
	if !s.keyringOK {
		_, ok := s.passwords[id]
		return ok
	}
	_, err := keyring.Get(keyringService, passwordKey(id))
	return err == nil
}

// savePasswords 把回退密码写进数据目录，0600 权限。只在钥匙串不可用时用。
func (s *Store) savePasswords() error {
	raw, err := json.Marshal(s.passwords)
	if err != nil {
		return err
	}
	return os.WriteFile(filepath.Join(filepath.Dir(s.path), passwordFile), raw, 0o600)
}

// isKeyringAvailable 探测系统钥匙串能不能用。
func isKeyringAvailable() bool {
	_, err := keyring.Get(keyringService, "probe")
	return errors.Is(err, keyring.ErrNotFound)
}

// passwordKey 生成一个连接在钥匙串里的条目名。
func passwordKey(id string) string {
	return "connection:" + id
}

// brokerAPIKey 生成一个连接的管理接口密码在钥匙串里的条目名。
func brokerAPIKey(id string) string {
	return "brokerapi:" + id
}

// APISecret 取出一个连接保存的管理接口密码，没有或取不到时返回空串。
func (s *Store) APISecret(id string) string {
	secret, err := keyring.Get(keyringService, brokerAPIKey(id))
	if err != nil {
		return ""
	}
	return secret
}

// SetAPISecret 把管理接口的密码存进系统钥匙串。密码为空时删除已保存的。
func (s *Store) SetAPISecret(id, secret string) error {
	if secret == "" {
		if err := keyring.Delete(keyringService, brokerAPIKey(id)); err != nil && !errors.Is(err, keyring.ErrNotFound) {
			return err
		}
		return nil
	}
	if err := keyring.Set(keyringService, brokerAPIKey(id), secret); err != nil {
		return fmt.Errorf("系统钥匙串不可用，密码没有保存: %w", err)
	}
	return nil
}

// saveLocked 把配置写回文件。调用方要已经加锁。
// 先写临时文件再改名，避免写到一半时退出留下坏文件。
func (s *Store) saveLocked() error {
	raw, err := json.MarshalIndent(s.data, "", "  ")
	if err != nil {
		return err
	}
	tmp := s.path + ".tmp"
	if err := os.WriteFile(tmp, raw, 0o600); err != nil {
		return fmt.Errorf("写入配置失败: %w", err)
	}
	if err := os.Rename(tmp, s.path); err != nil {
		_ = os.Remove(tmp)
		return fmt.Errorf("替换配置文件失败: %w", err)
	}
	return nil
}
