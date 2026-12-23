// 翻译规范的应用层：规范库的读写（导入、导出、改名、停用、删除、逐条编辑），详情按主题取翻译，
// 以及给一条连接算出生效的翻译规则、装到它的接入管道上。
//
// 规范是全局的：数据目录 specs 下一个文件一份，按主题匹配。哪条连接用哪几份记在连接配置的 Specs 里，不写就是全部，
// 写 SpecNone 表示一份都不用（2026-12-21 用户：翻译规范支持清空）；
// 消息行尾的说明、录制和导出用的翻译规则，是把这些规范里带取值对照表的字段拆开、按连接装进管道的。
package app

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"github.com/wangli-dev/MsgClient/internal/core"
)

// specFile 是规范库里的一个文件：规范本身，加上导入时的说明。
type specFile struct {
	ID       string         `json:"id"`                 // 规范的编号，也是文件名
	Spec     core.TransSpec `json:"spec"`               // 规范本身
	Imported string         `json:"imported,omitempty"` // 导入时间，只给人看
	From     string         `json:"from,omitempty"`     // 来源说明，例如“导入”“新建”
	Off      bool           `json:"off,omitempty"`      // 停用了：留在库里，但哪条连接都不再用它
	// Added 是进库的时刻（纳秒时间戳），只用来排先后：同一个主题范围、同一个字段在几份规范里都有时，排在后面的那份为准，
	// 所以先后必须是确定的。Imported 只写到分钟，同一分钟导入的好几份分不出先后
	Added int64 `json:"added,omitempty"`
}

// SpecAll 是 Connection.Specs 里的一个记号，表示这条连接用规范库里的全部规范。
const SpecAll = "*"

// SpecNone 是 Connection.Specs 里的一个记号，表示这条连接一份翻译规范都不用（2026-12-21 用户：翻译规范支持清空）。
// 规范编号都是随机十六进制串，不会和这个记号撞上。
const SpecNone = "none"

// isSpecID 判断一个字符串能不能当规范的编号（也就是文件名）：只认字母、数字、下划线和短横线。
// 编号都是自己生成的随机十六进制串，这里挡的是从界面传回来的值。
func isSpecID(id string) bool {
	if len(id) == 0 || len(id) > 64 {
		return false
	}
	for i := 0; i < len(id); i++ {
		c := id[i]
		ok := c >= '0' && c <= '9' || c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c == '_' || c == '-'
		if !ok {
			return false
		}
	}
	return true
}

// specDir 返回规范库的目录（数据目录下的 specs 文件夹）。
func (a *App) specDir() string {
	return filepath.Join(a.dirs.Root, "specs")
}

// specPath 返回一份规范的文件路径。
func (a *App) specPath(id string) string {
	return filepath.Join(a.specDir(), id+".json")
}

// specsLocked 读出规范库里的全部规范，按导入的先后排。调用前要先锁 specMu。
// 读过一次之后用缓存的，规范改动过就作废。有文件读不出来时不中断：能读的照常列出，
// 读不出来的在 specBroken 里记下文件名和原因，由 ListSpecs 告诉界面。
func (a *App) specsLocked() {
	if a.specOK {
		return
	}
	a.specOK = true
	a.specCache, a.specBroken = nil, nil
	entries, err := os.ReadDir(a.specDir())
	if err != nil {
		if !os.IsNotExist(err) {
			a.specBroken = append(a.specBroken, "规范目录读不出来："+err.Error())
		}
		return
	}
	for _, e := range entries {
		name := e.Name()
		// 写文件时先落在 .tmp 上再改名，中途退出留下的半截文件不是 .json 结尾，不会读进来
		if e.IsDir() || !strings.HasSuffix(name, ".json") {
			continue
		}
		raw, err := os.ReadFile(filepath.Join(a.specDir(), name))
		var f specFile
		if err == nil {
			err = json.Unmarshal(raw, &f)
		}
		if err != nil {
			a.specBroken = append(a.specBroken, name+"："+err.Error())
			continue
		}
		// 早期开发中的版本按连接编号存文件、文件里没有编号：编号就是去掉扩展名的文件名
		f.ID = strings.TrimSuffix(name, ".json")
		if f.Added == 0 {
			// 旧文件没有记进库的时刻：拿文件的修改时间当
			if info, err := e.Info(); err == nil {
				f.Added = info.ModTime().UnixNano()
			}
		}
		a.specCache = append(a.specCache, f)
	}
	sort.SliceStable(a.specCache, func(i, j int) bool {
		if a.specCache[i].Added != a.specCache[j].Added {
			return a.specCache[i].Added < a.specCache[j].Added
		}
		return a.specCache[i].ID < a.specCache[j].ID
	})
}

// specs 取规范库里的全部规范。返回的是缓存的那一份，只读，不要改。
func (a *App) specs() []specFile {
	a.specMu.Lock()
	defer a.specMu.Unlock()
	a.specsLocked()
	return a.specCache
}

// writeSpecLocked 把一份规范写进规范库（先写临时文件再改名，中途中断不会留下半截文件），并作废缓存。调用前要先锁 specMu。
func (a *App) writeSpecLocked(f specFile) error {
	if !isSpecID(f.ID) {
		return fmt.Errorf("规范的编号 %q 不能当文件名用", f.ID)
	}
	if err := os.MkdirAll(a.specDir(), 0o755); err != nil {
		return fmt.Errorf("创建翻译规范目录失败: %w", err)
	}
	raw, err := json.MarshalIndent(f, "", "  ")
	if err != nil {
		return err
	}
	path := a.specPath(f.ID)
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, raw, 0o644); err != nil {
		return fmt.Errorf("写翻译规范文件失败: %w", err)
	}
	if err := os.Rename(tmp, path); err != nil {
		_ = os.Remove(tmp)
		return fmt.Errorf("保存翻译规范失败: %w", err)
	}
	a.specOK = false
	return nil
}

// updateSpec 改一份规范：fn 在它上面改，返回错误时什么都不写；改完写回规范库，返回改完的那一份。
func (a *App) updateSpec(id string, fn func(f *specFile) error) (specFile, error) {
	a.specMu.Lock()
	defer a.specMu.Unlock()
	a.specsLocked()
	for _, old := range a.specCache {
		if old.ID != id {
			continue
		}
		f := old
		if err := fn(&f); err != nil {
			return specFile{}, err
		}
		if err := a.writeSpecLocked(f); err != nil {
			return specFile{}, err
		}
		return f, nil
	}
	return specFile{}, fmt.Errorf("这份翻译规范不存在，可能已经被删掉了")
}

// sameSpecName 判断两个规范名是不是同一个：不分大小写，不看首尾空白。
func sameSpecName(a, b string) bool {
	a, b = strings.TrimSpace(a), strings.TrimSpace(b)
	return a != "" && strings.EqualFold(a, b)
}

// specName 返回给用户看的规范名称：起了名字用名字，没起用“未命名规范”。
func specName(spec core.TransSpec) string {
	if name := strings.TrimSpace(spec.Name); name != "" {
		return name
	}
	return "未命名规范"
}

// nowText 返回现在的时间，写成 2006-01-02 15:04。
func nowText() string {
	return time.Now().Format("2006-01-02 15:04")
}

// sortedFieldPaths 把一条规则里的字段路径按字母顺序排出来。规范里字段是一张表，遍历的顺序每次都不一样，
// 拆成一条一条的规则时要有个固定的先后。
func sortedFieldPaths(fields map[string]core.TransField) []string {
	paths := make([]string, 0, len(fields))
	for p := range fields {
		paths = append(paths, p)
	}
	sort.Strings(paths)
	return paths
}

// orderedMappings 把一份规范拆成一条一条的规则，只拆带取值对照表或者带单位的字段（接入管道翻译用得上的只有这些）；
// 一条规则里按字段路径的先后。只起了中文名、一个字段都没有的主题范围也出一条（Field 为空）。
// 逐条编辑用的是 editorMappings（所有字段都给）。
func orderedMappings(spec core.TransSpec) []core.FieldMapping {
	var out []core.FieldMapping
	for _, r := range spec.Rules {
		paths := sortedFieldPaths(r.Fields)
		wrote := false
		for _, p := range paths {
			f := r.Fields[p]
			if len(f.Values) == 0 && f.Unit == "" {
				continue
			}
			out = append(out, core.FieldMapping{Topic: r.Topic, TopicName: r.Name, Field: p, Name: f.Name, Values: f.Values, Unit: f.Unit, Desc: f.Desc})
			wrote = true
		}
		if !wrote && r.Name != "" {
			out = append(out, core.FieldMapping{Topic: r.Topic, TopicName: r.Name, Desc: r.Desc})
		}
	}
	return out
}

// editorMappings 把一份规范摊成“逐条编辑”用的规则：**主题范围下的所有字段各出一条**，带不带取值对照表都给——
// 只配了中文名的字段也要能改名、能删（2026-12-16 用户：这里只展示了有枚举的字段？应该展示主题下所有字段）。
// 只起了中文名、一个字段都没有的主题范围出一条 Field 为空的（第一列要显示它、能改名字，保存时带着 TopicName 回去）。
// 文件里同一个范围写了好几条时并成一个主题范围：同路径的字段以排在后面的那条为准，中文名、说明取写了的最后一条。
// 每条都带着所属主题范围的中文名（TopicName），保存时 MergeMappings 用它。顺序是规范的先后、主题范围里按字段路径。
func editorMappings(spec core.TransSpec) []core.FieldMapping {
	var order []string
	names := make(map[string]string)
	descs := make(map[string]string)
	fields := make(map[string]map[string]core.TransField)
	for _, r := range spec.Rules {
		if _, ok := fields[r.Topic]; !ok {
			fields[r.Topic] = make(map[string]core.TransField)
			order = append(order, r.Topic)
		}
		if r.Name != "" {
			names[r.Topic] = r.Name
		}
		if r.Desc != "" {
			descs[r.Topic] = r.Desc
		}
		for p, f := range r.Fields {
			// 空路径不是字段：以前保存“只有名字的主题范围”时会落下一条，这里不带出去
			if p != "" {
				fields[r.Topic][p] = f
			}
		}
	}
	var out []core.FieldMapping
	for _, t := range order {
		fs := fields[t]
		for _, p := range sortedFieldPaths(fs) {
			f := fs[p]
			out = append(out, core.FieldMapping{Topic: t, TopicName: names[t], Field: p, Name: f.Name, Values: f.Values, Unit: f.Unit, Desc: f.Desc})
		}
		if len(fs) == 0 && names[t] != "" {
			out = append(out, core.FieldMapping{Topic: t, TopicName: names[t], Desc: descs[t]})
		}
	}
	return out
}

// ---------- 连接用哪几份规范 ----------

// usesAllSpecs 判断一条连接是不是用规范库里的全部规范（没有另外挑过）。
// 写着 SpecNone 的明确表示一份都不用，不是“全部”。
func (c *Connection) usesAllSpecs() bool {
	for _, s := range c.Specs {
		if s == SpecAll {
			return true
		}
		if s == SpecNone {
			return false
		}
	}
	return len(c.Specs) == 0
}

// specsFor 返回一条连接用得上的规范：挑了就用挑中的那几份，没挑用全部；停用的不算。顺序是规范库里的顺序。
func specsFor(all []specFile, c *Connection) []specFile {
	out := make([]specFile, 0, len(all))
	for _, f := range all {
		if f.Off {
			continue
		}
		// 规范针对某个协议时，只给那个协议的连接用；没写协议的不限，所有连接都按主题匹配（2026-12-13 用户）
		if f.Spec.Protocol != "" && f.Spec.Protocol != c.Protocol {
			continue
		}
		if c.usesAllSpecs() {
			out = append(out, f)
			continue
		}
		for _, id := range c.Specs {
			if id == f.ID {
				out = append(out, f)
				break
			}
		}
	}
	return out
}

// connRules 给一条连接算出装进接入管道的翻译规则：它用得上的每一份规范里，带取值对照表的字段各拆成一条。
// 同一个主题范围里的同一个字段出现在几份规范（或者一条规范的几条规则）里时并成一条：名字、单位、备注以排在后面的为准，
// 对照表逐项合并，同一个原值以排在后面的为准、前面有而后面没写的取值留着。
// 不能整条替换：后导入的那份规范常常只写了一部分取值，整条盖掉会让前面那份能翻译的取值变成 ?原值
// （2026-12-15 用户：翻译成了 ?CMD_VideoTransferOn）。
func connRules(all []specFile, c *Connection) []core.FieldMapping {
	var out []core.FieldMapping
	index := make(map[string]int)
	for _, f := range specsFor(all, c) {
		for _, m := range orderedMappings(f.Spec) {
			key := m.Topic + "\x00" + m.Field
			at, ok := index[key]
			if !ok {
				index[key] = len(out)
				out = append(out, m)
				continue
			}
			out[at] = mergeMapping(out[at], m)
		}
	}
	return out
}

// mergeMapping 把后到的一条规则并进前面那条：名字、单位、备注和主题中文名写了才换，对照表逐项合并、同一个原值以后到的为准。
func mergeMapping(prev, next core.FieldMapping) core.FieldMapping {
	out := prev
	if next.Name != "" {
		out.Name = next.Name
	}
	if next.Unit != "" {
		out.Unit = next.Unit
	}
	if next.Desc != "" {
		out.Desc = next.Desc
	}
	if next.TopicName != "" {
		out.TopicName = next.TopicName
	}
	if len(next.Values) > 0 {
		values := make(map[string]string, len(prev.Values)+len(next.Values))
		for k, v := range prev.Values {
			values[k] = v
		}
		for k, v := range next.Values {
			values[k] = v
		}
		out.Values = values
	}
	return out
}

// connRulesFor 同 connRules，规范取规范库里现在的。
func (a *App) connRulesFor(c *Connection) []core.FieldMapping {
	return connRules(a.specs(), c)
}

// topicSpecFor 算出一个主题用到的翻译：这条连接用得上的规范里，所有匹配这个主题的规则合并成一张表。
func topicSpecFor(all []specFile, c *Connection, topic string) core.TopicSpec {
	out := core.TopicSpec{Topic: topic, Fields: make(map[string]core.TransField)}
	for _, f := range specsFor(all, c) {
		out.Absorb(specName(f.Spec), f.Spec, topic)
	}
	return out
}

// applySpecs 给一条连接打开着的会话换上按现在的规范库算出来的翻译规则，历史里的消息也跟着重新翻译一遍。
// 导入、删除、停用规范，改连接用哪几份，都走这里；连接没打开时什么都不做，下次打开时按新规则来。
func (a *App) applySpecs(connID string) {
	conn, ok := a.store.Get(connID)
	if !ok {
		return
	}
	rules := a.connRulesFor(&conn)
	s, err := a.session(connID)
	if err != nil {
		return
	}
	s.pipe.SetMappings(rules)
	s.log(LogFilter, LogInfo, fmt.Sprintf("翻译规则已更新，共 %d 条。历史里的消息也已经按新规则补上翻译", len(rules)))
}

// applySpecsAll 给所有打开着的连接换一遍翻译规则。规范库里改动过之后调用。
func (a *App) applySpecsAll() {
	for _, c := range a.store.List() {
		a.applySpecs(c.ID)
	}
}

// tidySpecs 整理一条连接保存的“用哪几份规范”：编号重复的、规范库里已经没有的都去掉；写着“全部”的就只留那一个记号。
// “一份都不用”（SpecNone）也保留成单独一个记号。一个都不剩时仍然按全部算（旧配置里没有这一项就是全部）。
func (a *App) tidySpecs(ids []string) []string {
	all := a.specs()
	var out []string
	none := false
	for _, id := range ids {
		if id == SpecAll {
			return []string{SpecAll}
		}
		if id == SpecNone {
			none = true
			continue
		}
		known, dup := false, false
		for _, f := range all {
			if f.ID == id {
				known = true
				break
			}
		}
		for _, have := range out {
			if have == id {
				dup = true
			}
		}
		if known && !dup {
			out = append(out, id)
		}
	}
	if none {
		return []string{SpecNone}
	}
	return out
}

// absorbLegacyRules 把旧版本里跟着连接保存的字段翻译规则收进规范库，启动时和导入连接之后各做一次。
//
// 0.5.1 及以前，规则存在连接配置的 mappings 里，一条连接一份。之后开发中的版本把规范按连接存成 specs/<连接编号>.json，
// 并且把它拆出来的规则写回 mappings。现在规范是全局的：文件留在原地就是规范库里的一份（编号就是原来的文件名）；
// 连接里的 mappings 清掉。有文件的，mappings 是从文件导出来的，直接清；没有文件的，先转成一份规范（也按连接编号命名）再清。
// 做没做过全看盘上的状态：写了文件还没来得及改连接就退出了，下次启动文件已经在，不会再转出第二份。
func (a *App) absorbLegacyRules() error {
	var first error
	for _, c := range a.store.List() {
		if len(c.Mappings) == 0 {
			continue
		}
		if _, err := os.Stat(a.specPath(c.ID)); err != nil {
			f := specFile{
				ID: c.ID, Spec: core.FromMappings(c.Mappings), Imported: nowText(),
				From: "由这条连接原来的字段翻译规则转成", Added: time.Now().UnixNano(),
			}
			f.Spec.Name = "「" + c.Name + "」的字段翻译"
			a.specMu.Lock()
			err := a.writeSpecLocked(f)
			a.specMu.Unlock()
			if err != nil {
				if first == nil {
					first = err
				}
				continue
			}
		}
		c.Mappings = nil
		if err := a.store.Put(c); err != nil && first == nil {
			first = fmt.Errorf("更新连接“%s”的翻译规则失败: %w", c.Name, err)
		}
	}
	return first
}

// ---------- 发给界面的数据 ----------

// SpecMeta 是一份翻译规范的概况，发给界面。
type SpecMeta struct {
	ID        string         `json:"id"`        // 规范的编号
	Name      string         `json:"name"`      // 规范的名称
	On        bool           `json:"on"`        // 现在用不用得上（没有停用）
	Rules     int            `json:"rules"`     // 规则条数，也就是主题范围的个数
	Fields    int            `json:"fields"`    // 字段总数
	Imported  string         `json:"imported"`  // 导入的时间
	Source    string         `json:"source"`    // 来源说明，例如“导入”“新建”
	Protocol  string         `json:"protocol"`  // 针对的协议（mqtt、ws…），空串表示不限协议
	UsedBy    int            `json:"usedBy"`    // 明确挑了它的连接数（没有挑过“用哪几份”的连接默认用全部，不算在里面）
	RulesList []SpecRuleInfo `json:"rulesList"` // 按主题范围列的清单：一个范围一行（同一个范围在文件里写了几条时并成一行）
	Conflicts []SpecConflict `json:"conflicts"` // 和别的规范撞了的地方：同一个主题范围、同一个原值，两份规范翻成了不一样的中文
}

// SpecConflict 是两份规范之间的取值冲突：同一个主题范围、同一个字段、同一个原值，翻出来的中文不一样。
// 两份都没限定协议、又都开着时，一条 MQTT 连接会同时用上它们，后进库的那份悄悄盖掉前面的——
// 界面上看到的翻译“不对”，其实是另一份规范赢了（2026-12-15 用户：其他 mqtt 翻译协议的相关问题）。
// 列出来让用户自己决定是改译文、给规范限定协议，还是在连接里只挑一份。
type SpecConflict struct {
	Spec   string `json:"spec"`   // 撞的那份规范叫什么
	Topic  string `json:"topic"`  // 主题范围
	Field  string `json:"field"`  // 字段路径
	Raw    string `json:"raw"`    // 原值
	Mine   string `json:"mine"`   // 这份规范翻成什么
	Theirs string `json:"theirs"` // 那份规范翻成什么
	Wins   bool   `json:"wins"`   // 现在实际生效的是不是那份（按进库先后，后面的为准）
}

// specConflicts 找出一份规范和别的开着、协议相容的规范之间的取值冲突。
// 只比同一个主题范围里的同一个字段：范围不同时两份规则本来就不会同时匹配，不构成冲突。
// 两份规范里至少有一份限定了协议、而且协议不同时，它们不会同时生效，也不算冲突。
func specConflicts(f specFile, all []specFile) []SpecConflict {
	var out []SpecConflict
	for _, other := range all {
		if other.ID == f.ID || other.Off {
			continue
		}
		if f.Spec.Protocol != "" && other.Spec.Protocol != "" && f.Spec.Protocol != other.Spec.Protocol {
			continue
		}
		// 谁排在后面谁说了算（Added 小的先进库）
		otherWins := other.Added > f.Added
		for _, mine := range f.Spec.Rules {
			for _, theirs := range other.Spec.Rules {
				if mine.Topic != theirs.Topic {
					continue
				}
				for path, mf := range mine.Fields {
					tf, ok := theirs.Fields[path]
					if !ok {
						continue
					}
					for raw, text := range mf.Values {
						t, ok := tf.Values[raw]
						if !ok || t == text || text == "" || t == "" {
							continue
						}
						out = append(out, SpecConflict{
							Spec: specName(other.Spec), Topic: mine.Topic, Field: path, Raw: raw,
							Mine: text, Theirs: t, Wins: otherWins,
						})
					}
				}
			}
		}
	}
	// 同一处撞了好几个原值时按主题、字段、原值排，界面上一眼看完
	sort.SliceStable(out, func(i, j int) bool {
		if out[i].Topic != out[j].Topic {
			return out[i].Topic < out[j].Topic
		}
		if out[i].Field != out[j].Field {
			return out[i].Field < out[j].Field
		}
		return out[i].Raw < out[j].Raw
	})
	return out
}

// SpecRuleInfo 是规范里一个主题范围的概况。
type SpecRuleInfo struct {
	Topic  string `json:"topic"`  // 主题过滤器，空串表示所有主题
	Name   string `json:"name"`   // 这个主题范围的中文名（topic 翻译），没起时为空
	Desc   string `json:"desc"`   // 这类消息的说明
	Fields int    `json:"fields"` // 字段数（同范围的几条规则加起来）
}

// metaOf 算出一份规范发给界面的概况。conns 是全部连接，用来数有几条明确挑了它；all 是规范库里的全部规范，用来找冲突。
func metaOf(f specFile, conns []Connection, all []specFile) SpecMeta {
	m := SpecMeta{
		ID: f.ID, Name: specName(f.Spec), On: !f.Off, Imported: f.Imported, Source: f.From, Protocol: f.Spec.Protocol,
		Rules: len(f.Spec.Rules), RulesList: []SpecRuleInfo{}, Conflicts: []SpecConflict{},
	}
	// 清单按主题范围列，一个范围一行：规范文件里（尤其是 AI 生成的）同一个范围常常写了好几条，一条一行看着像重复
	// （2026-12-14 用户）。字段数加起来，中文名和说明以排在后面、写了的那条为准
	for _, r := range f.Spec.Rules {
		m.Fields += len(r.Fields)
		at := -1
		for i := range m.RulesList {
			if m.RulesList[i].Topic == r.Topic {
				at = i
				break
			}
		}
		if at < 0 {
			m.RulesList = append(m.RulesList, SpecRuleInfo{Topic: r.Topic})
			at = len(m.RulesList) - 1
		}
		m.RulesList[at].Fields += len(r.Fields)
		if r.Name != "" {
			m.RulesList[at].Name = r.Name
		}
		if r.Desc != "" {
			m.RulesList[at].Desc = r.Desc
		}
	}
	m.Rules = len(m.RulesList)
	for _, c := range conns {
		if c.usesAllSpecs() {
			continue
		}
		for _, id := range c.Specs {
			if id == f.ID {
				m.UsedBy++
			}
		}
	}
	m.Conflicts = specConflicts(f, all)
	return m
}

// SpecResult 是导入一份翻译规范的结果。
type SpecResult struct {
	Problems []core.SpecProblem `json:"problems"` // 导入时发现并已经处理的问题；要用户看一眼的在这里
	Info     SpecMeta           `json:"info"`     // 导入后的规范概况
	Replaced bool               `json:"replaced"` // 是不是替换了一份同名的旧规范
}

// SpecBatch 是一次从文件导入好几份规范的结果：成功的各有一份概况，失败的写出是哪个文件、为什么。
type SpecBatch struct {
	Results []SpecResult `json:"results"`
	Failed  []string     `json:"failed"`
}

// ---------- 规范库的增删改查 ----------

// SpecLibrary 是规范库发给界面的概况：全部规范，加上读不出来的文件的说明（没有时为空串）。
// 读不出来的文件不放在错误里：一放到错误里，桌面端返回的那一份列表界面就拿不到了。
type SpecLibrary struct {
	Specs   []SpecMeta `json:"specs"`
	Problem string     `json:"problem"`
}

// ListSpecs 列出规范库里的全部规范。有文件读不出来时能读的照常列出，读不出来的在 Problem 里说明。
func (a *App) ListSpecs() (SpecLibrary, error) {
	conns := a.store.List()
	a.specMu.Lock()
	defer a.specMu.Unlock()
	a.specsLocked()
	out := SpecLibrary{Specs: make([]SpecMeta, 0, len(a.specCache))}
	for _, f := range a.specCache {
		out.Specs = append(out.Specs, metaOf(f, conns, a.specCache))
	}
	if len(a.specBroken) > 0 {
		out.Problem = fmt.Sprintf("规范库里有 %d 份翻译规范读不出来，已经跳过：%s", len(a.specBroken), strings.Join(a.specBroken, "；"))
	}
	return out, nil
}

// addSpecLocked 把一份规范存进规范库，返回存好的那一份和它是不是替换了旧规范。
// 规范库里已经有同名的规范时当成更新那一份：编号不变，停用的还是停用。replace 不是空时更新编号是它的那一份
// （界面问过用户要不要替换时用）。调用前要先锁 specMu。
func (a *App) addSpecLocked(spec core.TransSpec, from, replace string) (specFile, bool, error) {
	a.specsLocked()
	f := specFile{ID: newID(6), Spec: spec, Imported: nowText(), From: from, Added: time.Now().UnixNano()}
	replaced := false
	for _, old := range a.specCache {
		if old.ID == replace || (replace == "" && sameSpecName(old.Spec.Name, spec.Name)) {
			// 更新已有的一份：编号、开没开着、进库的先后都沿用原来的。先后决定几份规范都写了同一个字段时以谁为准，不能因为更新了一次就变
			f.ID, f.Off, f.Added = old.ID, old.Off, old.Added
			replaced = true
			break
		}
	}
	if err := a.writeSpecLocked(f); err != nil {
		return specFile{}, false, err
	}
	return f, replaced, nil
}

// ImportSpec 导入一份翻译规范（text 是它的 JSON 文本），立即对所有连接生效。
// 规范库里已经有同名的规范时更新那一份，不另存；replace 是要替换的那一份的编号，为空时按名字找。
// 有小毛病（顺手改正的、不会生效的规则）时不报错，在结果里说明；认不出的格式才报错。
func (a *App) ImportSpec(text string, replace string) (SpecResult, error) {
	spec, problems, err := core.ParseSpec(text)
	if err != nil {
		return SpecResult{}, err
	}
	a.specMu.Lock()
	f, replaced, err := a.addSpecLocked(spec, "导入", replace)
	a.specMu.Unlock()
	if err != nil {
		return SpecResult{}, err
	}
	a.applySpecsAll()
	return SpecResult{Problems: append([]core.SpecProblem{}, problems...), Info: metaOf(f, a.store.List(), a.specCache), Replaced: replaced}, nil
}

// ImportSpecFiles 弹出打开文件对话框，让用户选一个或几个翻译规范文件导入。用户取消时返回空的结果。
// 一个文件导入失败不挡着后面的：成功的都在结果里，失败的写出是哪个文件、为什么。
func (a *App) ImportSpecFiles() (SpecBatch, error) {
	paths, err := a.host.OpenDialog("选择翻译规范文件（可以多选）")
	if err != nil {
		return SpecBatch{}, err
	}
	batch := SpecBatch{Results: []SpecResult{}, Failed: []string{}}
	for _, path := range paths {
		raw, err := os.ReadFile(path)
		if err != nil {
			batch.Failed = append(batch.Failed, filepath.Base(path)+"：读取失败："+err.Error())
			continue
		}
		res, err := a.ImportSpec(string(raw), "")
		if err != nil {
			batch.Failed = append(batch.Failed, filepath.Base(path)+"："+err.Error())
			continue
		}
		batch.Results = append(batch.Results, res)
	}
	return batch, nil
}

// CreateSpec 新建一份空白的翻译规范，之后在“逐条编辑”里一条一条加规则。已经有同名的规范时报错。
func (a *App) CreateSpec(name string) (SpecMeta, error) {
	name = strings.TrimSpace(name)
	if name == "" {
		return SpecMeta{}, fmt.Errorf("请填写规范的名称")
	}
	a.specMu.Lock()
	a.specsLocked()
	for _, old := range a.specCache {
		if sameSpecName(old.Spec.Name, name) {
			a.specMu.Unlock()
			return SpecMeta{}, fmt.Errorf("已经有一份叫“%s”的规范了", specName(old.Spec))
		}
	}
	f, _, err := a.addSpecLocked(core.TransSpec{Version: core.SpecVersion, Name: name, Rules: []core.TransRule{}}, "新建", "")
	a.specMu.Unlock()
	if err != nil {
		return SpecMeta{}, err
	}
	return metaOf(f, a.store.List(), a.specCache), nil
}

// RenameSpec 给一份规范改名。名字只给人看，不改规则，打开着的连接不用重新翻译。
func (a *App) RenameSpec(id string, name string) (SpecMeta, error) {
	name = strings.TrimSpace(name)
	if name == "" {
		return SpecMeta{}, fmt.Errorf("请填写规范的名称")
	}
	if !isSpecID(id) {
		return SpecMeta{}, fmt.Errorf("这份翻译规范不存在，可能已经被删掉了")
	}
	a.specMu.Lock()
	a.specsLocked()
	for _, old := range a.specCache {
		if old.ID != id && sameSpecName(old.Spec.Name, name) {
			a.specMu.Unlock()
			return SpecMeta{}, fmt.Errorf("已经有一份叫“%s”的规范了", specName(old.Spec))
		}
	}
	a.specMu.Unlock()
	f, err := a.updateSpec(id, func(f *specFile) error {
		f.Spec.Name = name
		return nil
	})
	if err != nil {
		return SpecMeta{}, err
	}
	return metaOf(f, a.store.List(), a.specCache), nil
}

// SetSpecOn 停用或者重新启用一份规范。停用的规范留在库里，但哪条连接都不再用它。
func (a *App) SetSpecOn(id string, on bool) error {
	if !isSpecID(id) {
		return fmt.Errorf("这份翻译规范不存在，可能已经被删掉了")
	}
	_, err := a.updateSpec(id, func(f *specFile) error {
		f.Off = !on
		return nil
	})
	if err != nil {
		return err
	}
	a.applySpecsAll()
	return nil
}

// SetSpecProtocol 设置一份规范针对的协议（mqtt、ws、kafka…），空串表示不限协议。
// 改了之后按协议重新挑规范，打开着的连接马上换上对应的翻译规则（2026-12-13 用户：规范是针对协议的）。
func (a *App) SetSpecProtocol(id string, protocol string) (SpecMeta, error) {
	if !isSpecID(id) {
		return SpecMeta{}, fmt.Errorf("这份翻译规范不存在，可能已经被删掉了")
	}
	f, err := a.updateSpec(id, func(f *specFile) error {
		f.Spec.Protocol = strings.TrimSpace(protocol)
		return nil
	})
	if err != nil {
		return SpecMeta{}, err
	}
	a.applySpecsAll()
	return metaOf(f, a.store.List(), a.specCache), nil
}

// DeleteSpec 从规范库里删除一份规范。挑过它的连接里把这个编号去掉，正在用它的连接马上不再翻译。
func (a *App) DeleteSpec(id string) error {
	if !isSpecID(id) {
		return fmt.Errorf("这份翻译规范不存在，可能已经被删掉了")
	}
	a.specMu.Lock()
	a.specsLocked()
	found := false
	for _, f := range a.specCache {
		if f.ID == id {
			found = true
		}
	}
	if found {
		if err := os.Remove(a.specPath(id)); err != nil && !os.IsNotExist(err) {
			a.specMu.Unlock()
			return fmt.Errorf("删除翻译规范失败: %w", err)
		}
		a.specOK = false
	}
	a.specMu.Unlock()
	if !found {
		return fmt.Errorf("这份翻译规范不存在，可能已经被删掉了")
	}
	for _, c := range a.store.List() {
		kept := make([]string, 0, len(c.Specs))
		for _, s := range c.Specs {
			if s != id {
				kept = append(kept, s)
			}
		}
		if len(kept) == len(c.Specs) {
			continue
		}
		c.Specs = kept
		if err := a.store.Put(c); err != nil {
			return err
		}
	}
	a.applySpecsAll()
	return nil
}

// ExportSpec 把一份翻译规范导出成 JSON 文本（只有规范本身，没有编号这些程序自己用的项），用户可以存档或者改了再导入。
func (a *App) ExportSpec(id string) (string, error) {
	if !isSpecID(id) {
		return "", fmt.Errorf("这份翻译规范不存在，可能已经被删掉了")
	}
	a.specMu.Lock()
	a.specsLocked()
	var spec *core.TransSpec
	for i := range a.specCache {
		if a.specCache[i].ID == id {
			spec = &a.specCache[i].Spec
		}
	}
	a.specMu.Unlock()
	if spec == nil {
		return "", fmt.Errorf("这份翻译规范不存在，可能已经被删掉了")
	}
	raw, err := json.MarshalIndent(spec, "", "  ")
	if err != nil {
		return "", err
	}
	return string(raw), nil
}

// ExportSpecFile 弹出保存文件对话框，把一份翻译规范存成 JSON 文件。用户取消时返回空串。
func (a *App) ExportSpecFile(id string) (string, error) {
	text, err := a.ExportSpec(id)
	if err != nil {
		return "", err
	}
	a.specMu.Lock()
	name := "msgclient-spec"
	for i := range a.specCache {
		if a.specCache[i].ID == id {
			name = fileSafeName(specName(a.specCache[i].Spec))
		}
	}
	a.specMu.Unlock()
	path, err := a.host.SaveDialog("导出翻译规范", name+".json", "*.json")
	if err != nil || path == "" {
		return "", err
	}
	if err := os.WriteFile(path, []byte(text), 0o644); err != nil {
		return "", fmt.Errorf("写入规范文件失败: %w", err)
	}
	return path, nil
}

// fileSafeName 把一个名字整理成能当文件名用的样子：路径里的分隔符、冒号这些换成下划线，空的名字用“未命名”。
func fileSafeName(name string) string {
	name = strings.TrimSpace(name)
	if name == "" {
		return "未命名规范"
	}
	var b strings.Builder
	for _, r := range name {
		if r < 0x20 || strings.ContainsRune(`\/:*?"<>|`, r) {
			b.WriteRune('_')
			continue
		}
		b.WriteRune(r)
	}
	out := strings.Trim(b.String(), ". ")
	if out == "" {
		return "未命名规范"
	}
	return out
}

// SpecGuideText 返回写给 AI 的规范说明。用户把它和协议文档一起交给 AI，让它生成翻译规范。
func (a *App) SpecGuideText() string {
	return core.SpecGuide
}

// SpecGuideParts 是“规范说明”页分开排的几块：开头、JSON 模板、逐条写法要求。
// 整段文字（SpecGuideText）还是复制给 AI 用的那份，内容一样。
type SpecGuideParts struct {
	Head     string               `json:"head"`
	Template string               `json:"template"`
	Rules    []core.SpecGuideRule `json:"rules"`
}

func (a *App) SpecGuideParts() SpecGuideParts {
	return SpecGuideParts{Head: core.SpecGuideHead, Template: core.SpecGuideTemplate, Rules: core.SpecGuideRules}
}

// ---------- 详情、统计按主题取翻译 ----------

// TopicSpec 返回一个主题用到的翻译：这条连接用得上的规范里，所有匹配这个主题的规则合并成一张表。
// 详情打开某个主题时取，换主题再取；没有匹配的规则时返回空表。
func (a *App) TopicSpec(id string, topic string) (core.TopicSpec, error) {
	conn, ok := a.store.Get(id)
	if !ok {
		return core.TopicSpec{}, errNoConnection
	}
	return topicSpecFor(a.specs(), &conn, topic), nil
}

// nodeSpecLeaves 是 NodeSpec 最多看多少个末级主题。每个主题只要和规范里的规则比对一遍，几千个也在几毫秒之内。
const nodeSpecLeaves = 3000

// NodeSpec 返回一个主题节点名下（含所有下级）用到的翻译：名下有消息的每个主题各算一份合起来。
// 统计页挑字段时给字段标中文名用：那里列的是几类消息的字段，只看其中一个主题会漏。
// node 是节点编号，0 表示整个连接。Fields 是并起来的字段表，Rules 是其中不同的规则有几条，Specs 是用到的规范名。
func (a *App) NodeSpec(id string, node uint64) (core.TopicSpec, error) {
	conn, ok := a.store.Get(id)
	if !ok {
		return core.TopicSpec{}, errNoConnection
	}
	s, err := a.session(id)
	if err != nil {
		return core.TopicSpec{}, err
	}
	all := a.specs()
	used := specsFor(all, &conn)
	out := core.TopicSpec{Fields: make(map[string]core.TransField)}
	if len(used) == 0 {
		return out, nil
	}
	type ruleKey struct {
		spec int
		rule int
	}
	seen := make(map[ruleKey]bool)
	names := make(map[string]bool)
	s.pipe.Read(func(t *core.Tree, _ *core.Store) {
		leaves := t.LeafIDs(node)
		step := 1
		if len(leaves) > nodeSpecLeaves {
			step = (len(leaves) + nodeSpecLeaves - 1) / nodeSpecLeaves
		}
		for i := 0; i < len(leaves); i += step {
			n := t.Node(leaves[i])
			if n == nil {
				continue
			}
			for si, f := range used {
				for ri, r := range f.Spec.Rules {
					if r.Topic != "" && !core.TopicMatch(r.Topic, n.Full) {
						continue
					}
					if !seen[ruleKey{si, ri}] {
						seen[ruleKey{si, ri}] = true
						out.Rules++
						if name := specName(f.Spec); !names[name] {
							names[name] = true
							out.Specs = append(out.Specs, name)
						}
					}
					for path, tf := range r.Fields {
						out.Fields[path] = core.MergeTransField(out.Fields[path], tf)
					}
				}
			}
		}
	})
	return out, nil
}

// SpecTarget 挑一份规范来放“翻译这个字段”的规则，返回它的编号；没有可放的时返回空串。
// 这条连接用得上的规范里，已经有规则管着这个主题、这个字段的那一份最优先（有几份都管着时排在后面的那份为准）；
// 其次是写了这个主题范围的；再不行用它用得上的第一份。
func (a *App) SpecTarget(connId string, topic string, field string) (string, error) {
	conn, ok := a.store.Get(connId)
	if !ok {
		return "", errNoConnection
	}
	var owner, scoped string
	for _, f := range specsFor(a.specs(), &conn) {
		matched := false
		for _, r := range f.Spec.Rules {
			if r.Topic != "" && !core.TopicMatch(r.Topic, topic) {
				continue
			}
			matched = true
			if _, has := r.Fields[field]; has {
				owner = f.ID
			}
		}
		if matched {
			scoped = f.ID
		}
	}
	if owner != "" {
		return owner, nil
	}
	if scoped != "" {
		return scoped, nil
	}
	if used := specsFor(a.specs(), &conn); len(used) > 0 {
		return used[0].ID, nil
	}
	return "", nil
}

// ---------- 逐条编辑 ----------

// SpecRules 把一份规范拆成一条一条的规则，给“逐条编辑”用：主题范围下的所有字段各一条，带不带取值对照表都给
// （editorMappings；2026-12-16 用户：只展示了有枚举的字段，应该展示主题下所有字段）。
// 接入管道用的规则另走 orderedMappings（只拆带对照表或者带单位的）。顺序是规范的先后、主题范围里按字段路径。
func (a *App) SpecRules(id string) ([]core.FieldMapping, error) {
	if !isSpecID(id) {
		return nil, fmt.Errorf("这份翻译规范不存在，可能已经被删掉了")
	}
	a.specMu.Lock()
	defer a.specMu.Unlock()
	a.specsLocked()
	for _, f := range a.specCache {
		if f.ID == id {
			return editorMappings(f.Spec), nil
		}
	}
	return nil, fmt.Errorf("这份翻译规范不存在，可能已经被删掉了")
}

// DeleteSpecTopic 删除一份规范里的一个主题范围（界面“规范库”的主题清单里按行删除，topic 是那一行的主题范围）。
// 文件里同一个范围写了好几条时一起删。其余规则的先后保持不变，立即对所有用它的连接生效。
func (a *App) DeleteSpecTopic(id string, topic string) (SpecMeta, error) {
	if !isSpecID(id) {
		return SpecMeta{}, fmt.Errorf("这份翻译规范不存在，可能已经被删掉了")
	}
	topic = strings.TrimSpace(topic)
	f, err := a.updateSpec(id, func(f *specFile) error {
		rules := make([]core.TransRule, 0, len(f.Spec.Rules))
		for _, r := range f.Spec.Rules {
			if strings.TrimSpace(r.Topic) != topic {
				rules = append(rules, r)
			}
		}
		if len(rules) == len(f.Spec.Rules) {
			return fmt.Errorf("这条主题范围已经不在规范里了，可能刚被删过")
		}
		f.Spec.Rules = rules
		return nil
	})
	if err != nil {
		return SpecMeta{}, err
	}
	a.applySpecsAll()
	return metaOf(f, a.store.List(), a.specCache), nil
}

// SetSpecTopicInfo 给一份规范里的一个主题范围起中文名（topic 翻译）、写说明。规范里还没有这个范围时补一条只有名字的规则。
// 名字和说明只给人看，不进接入管道的翻译规则，所以打开着的连接不用重新翻译历史（界面自己重新取主题的名字）。
func (a *App) SetSpecTopicInfo(id, topic, name, desc string) (SpecMeta, error) {
	if !isSpecID(id) {
		return SpecMeta{}, fmt.Errorf("这份翻译规范不存在，可能已经被删掉了")
	}
	topic, name, desc = strings.TrimSpace(topic), strings.TrimSpace(name), strings.TrimSpace(desc)
	if strings.ContainsAny(topic, "*?") {
		return SpecMeta{}, fmt.Errorf("主题范围里有 * 或 ?。按 MQTT 的写法：+ 匹配一级，# 在末尾匹配剩下的所有级")
	}
	f, err := a.updateSpec(id, func(f *specFile) error {
		found := false
		for i := range f.Spec.Rules {
			if strings.TrimSpace(f.Spec.Rules[i].Topic) != topic {
				continue
			}
			found = true
			f.Spec.Rules[i].Name, f.Spec.Rules[i].Desc = name, desc
		}
		if !found && (name != "" || desc != "") {
			f.Spec.Rules = append(f.Spec.Rules, core.TransRule{Topic: topic, Name: name, Desc: desc})
		}
		return nil
	})
	if err != nil {
		return SpecMeta{}, err
	}
	return metaOf(f, a.store.List(), a.specCache), nil
}

// TopicNames 返回一批主题的中文名（topic 翻译），没起名字的主题不在结果里。
// 这条连接用得上的规范里，匹配这个主题、起了名字的规则中，范围最具体的那条为准；一样具体时排在后面的规范（规则）为准。
// 主题树按看得见的那几十个主题一批来取，取过的主题界面自己记着，规范改动过再重取。
//
// 末尾带 # 的兜底规则（例如 thing/product/+/#，名字叫“全部消息（兜底）”）说的是“这棵子树下的所有消息”，
// 不是一个具体节点的名字：它盖到每个设备节点上时，整棵树每行都写着同一句话（2026-12-15 用户截图）。
// 所以这种规则只在主题正好等于它去掉 # 的那一段时才算数，往下匹配到的节点不给名字。
func (a *App) TopicNames(id string, topics []string) (map[string]string, error) {
	conn, ok := a.store.Get(id)
	if !ok {
		return nil, errNoConnection
	}
	out := make(map[string]string, len(topics))
	if len(topics) == 0 {
		return out, nil
	}
	type pick struct {
		score int
		name  string
	}
	best := make(map[string]pick, len(topics))
	for _, f := range specsFor(a.specs(), &conn) {
		for _, r := range f.Spec.Rules {
			if r.Name == "" {
				continue
			}
			// 兜底规则的名字只给它自己那一段用，不往下盖（见函数说明）
			tail := ""
			if strings.HasSuffix(r.Topic, "/#") {
				tail = strings.TrimSuffix(r.Topic, "/#")
			} else if r.Topic == "#" {
				tail = ""
			}
			// 范围写得多具体：不含通配符的层数
			score := 0
			for _, level := range strings.Split(r.Topic, "/") {
				if level != "+" && level != "#" {
					score++
				}
			}
			for _, t := range topics {
				how := score
				if r.Topic == t {
					// 正好等于这个主题的（一层不差）最优先
					how = score + 1<<20
				} else {
					if tail != "" && t != tail {
						continue
					}
					if r.Topic != "" && !core.TopicMatch(r.Topic, t) {
						continue
					}
					// 空范围（所有主题）最宽，排在带通配符的后面
					if r.Topic == "" {
						how = -1
					}
				}
				// 一样具体时排在后面的规范（规则）为准
				if old, has := best[t]; !has || how >= old.score {
					best[t] = pick{how, r.Name}
				}
			}
		}
	}
	for t, p := range best {
		out[t] = p.name
	}
	return out, nil
}

// SaveSpecRules 用逐条编辑的结果替换一份规范里带取值对照表的规则，立即对所有用它的连接生效。
// 只配了字段名、没有对照表的字段是逐条编辑改不到的，原样留着（说明文字也留着）。规则删光了规范就成了空的一份，不删文件。
func (a *App) SaveSpecRules(id string, rules []core.FieldMapping) (SpecMeta, error) {
	clean, err := cleanMappings(rules)
	if err != nil {
		return SpecMeta{}, err
	}
	if !isSpecID(id) {
		return SpecMeta{}, fmt.Errorf("这份翻译规范不存在，可能已经被删掉了")
	}
	f, err := a.updateSpec(id, func(f *specFile) error {
		f.Spec = core.MergeMappings(f.Spec, clean)
		return nil
	})
	if err != nil {
		return SpecMeta{}, err
	}
	a.applySpecsAll()
	return metaOf(f, a.store.List(), a.specCache), nil
}
