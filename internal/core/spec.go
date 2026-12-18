// 翻译规范：把一份 MQTT 通讯协议文档变成 MsgClient 能用的翻译规则。规范是一个 JSON 文件，格式是公开的：
// 用户把协议文档和“规范说明”（见 SpecGuide）一起交给 AI，让 AI 生成这个文件，再导入进来。
//
// 规范是全局的：都放在规范库里，按主题匹配，哪条连接收到了匹配的主题就用得上（一条连接用哪几份见 app 层的 Connection.Specs）。
// 规范按主题范围组织，一个范围内有一组字段：每个字段有给人看的名字（字段名翻译）和一张取值对照表（字段值翻译）。
// 详情的“翻译”页签里，原始内容和翻译后的内容并排着看：字段名换成中文名，取值换成含义。
package core

import (
	"encoding/json"
	"fmt"
	"sort"
	"strings"
)

// SpecVersion 是翻译规范现在的版本号。格式有变化时加一，旧的文件照旧能导入。
const SpecVersion = 1

// TransSpec 是一份翻译规范：一组按主题范围分开的翻译规则。
type TransSpec struct {
	Version  int         `json:"version"`            // 规范的版本，现在是 1
	Name     string      `json:"name"`               // 这份规范的名字，例如协议的名称；可以不填
	Protocol string      `json:"protocol,omitempty"` // 这份规范针对的协议（mqtt、ws、kafka…）；为空表示不限协议，所有连接都按主题匹配（2026-12-13 用户：规范是针对协议的）
	Rules    []TransRule `json:"rules"`              // 翻译规则，一条管一个主题范围
}

// TransRule 是一个主题范围的翻译规则：这个范围里的消息按 Fields 翻译。
type TransRule struct {
	Topic  string                `json:"topic"`          // 主题过滤器，写法同 MQTT 的主题过滤器（+、#），为空表示所有主题
	Name   string                `json:"name,omitempty"` // 这个主题范围的中文名（topic 翻译），例如“设备属性上报”。界面上主题树、会话工具栏上跟着主题显示（2026-12-14 用户）
	Desc   string                `json:"desc,omitempty"` // 这类消息的说明，例如“设备状态上报”；只给人看
	Fields map[string]TransField `json:"fields"`         // 字段路径 → 这个字段的翻译。路径的写法同 FieldMapping.Field
}

// TransField 是一个字段的翻译：字段名的中文名，和取值的对照表。
type TransField struct {
	Name   string            `json:"name"`             // 字段给人看的名字，例如“设备状态”；可以不填
	Desc   string            `json:"desc,omitempty"`   // 这个字段的说明，只给人看
	Values map[string]string `json:"values,omitempty"` // 原值 → 含义，例如 {"1": "运行", "2": "停机"}
	Unit   string            `json:"unit,omitempty"`   // 数值的单位，例如 ℃、V、m/s。写了单位的字段，翻译里原值后面跟着单位（2026-12-12 用户：规范要能带备注、单位）
}

// SpecProblem 是导入规范时发现的一处问题，告诉用户错在哪。
type SpecProblem struct {
	Where string `json:"where"` // 出问题的位置，例如“第 2 条规则的字段 data.state”
	Text  string `json:"text"`  // 问题的说明
}

// ParseSpec 解析一份翻译规范（JSON 文本）。能认出来的小毛病顺手改正并在 problems 里说明，认不出的报错。
// 旧版的字段翻译规则（一组 FieldMapping）也能导入：按主题范围合并成规范。
func ParseSpec(text string) (spec TransSpec, problems []SpecProblem, err error) {
	text = strings.TrimSpace(text)
	if text == "" {
		return spec, nil, fmt.Errorf("内容是空的")
	}
	// 兼容两种写法：整个文件就是一组规则（数组），或者是一个带 version 的对象
	if text[0] == '[' {
		var rules []TransRule
		if e := json.Unmarshal([]byte(text), &rules); e != nil {
			return spec, nil, fmt.Errorf("不是合法的 JSON：%v", e)
		}
		spec = TransSpec{Version: SpecVersion, Rules: rules}
	} else {
		if e := json.Unmarshal([]byte(text), &spec); e != nil {
			return spec, nil, fmt.Errorf("不是合法的 JSON：%v", e)
		}
		if spec.Version == 0 {
			// 没写版本号：看看像不像旧版的字段翻译规则
			var old []FieldMapping
			if e := json.Unmarshal([]byte(text), &old); e == nil && len(old) > 0 && looksLikeMapping(old) {
				return FromMappings(old), nil, nil
			}
			problems = append(problems, SpecProblem{Where: "version", Text: "没有写版本号，按现在的版本处理"})
			spec.Version = SpecVersion
		}
	}
	spec, more := tidySpec(spec)
	problems = append(problems, more...)
	if len(spec.Rules) == 0 {
		return spec, problems, fmt.Errorf("规范里没有一条规则")
	}
	return spec, problems, nil
}

// looksLikeMapping 判断一组值是不是旧版的字段翻译规则（每条都有 field 和 values）。
func looksLikeMapping(items []FieldMapping) bool {
	for _, m := range items {
		if m.Field == "" || len(m.Values) == 0 {
			return false
		}
	}
	return true
}

// FromMappings 把一组旧版的字段翻译规则合并成一份规范：同一个主题范围的字段放进同一条规则。
func FromMappings(rules []FieldMapping) TransSpec {
	spec := TransSpec{Version: SpecVersion}
	index := make(map[string]int)
	for _, r := range rules {
		topic := strings.TrimSpace(r.Topic)
		i, ok := index[topic]
		if !ok {
			i = len(spec.Rules)
			index[topic] = i
			spec.Rules = append(spec.Rules, TransRule{Topic: topic, Fields: make(map[string]TransField)})
		}
		field := strings.TrimSpace(r.Field)
		spec.Rules[i].Fields[field] = TransField{Name: strings.TrimSpace(r.Name), Values: r.Values, Unit: strings.TrimSpace(r.Unit), Desc: strings.TrimSpace(r.Desc)}
	}
	return spec
}

// ToMappings 把一份规范拆成旧版的字段翻译规则（一个字段一条），只有取值对照表的字段才算。
// 接入管道用的翻译器还是按这种一条一条的规则编译的，所以给管道装规则之前先这样拆开。
func (s TransSpec) ToMappings() []FieldMapping {
	var out []FieldMapping
	for _, r := range s.Rules {
		for path, f := range r.Fields {
			out = append(out, FieldMapping{Topic: r.Topic, Field: path, Name: f.Name, Values: f.Values, Unit: f.Unit, Desc: f.Desc})
		}
	}
	return out
}

// tidySpec 整理一份规范：去掉首尾空白，丢掉空字段，检查主题过滤器和字段路径。
// 顺手改正的地方在返回值里说明。主题过滤器写错的直接报在 problems 里（导入后这类规则不生效，要提醒用户）。
func tidySpec(spec TransSpec) (TransSpec, []SpecProblem) {
	var problems []SpecProblem
	out := TransSpec{Version: SpecVersion, Name: strings.TrimSpace(spec.Name), Protocol: strings.TrimSpace(spec.Protocol)}
	if spec.Version > SpecVersion {
		problems = append(problems, SpecProblem{Where: "version", Text: fmt.Sprintf("这份规范是给更新版本的 MsgClient 写的（版本 %d），现在按版本 %d 读，新增的内容可能不生效", spec.Version, SpecVersion)})
	}
	for i, r := range spec.Rules {
		where := fmt.Sprintf("第 %d 条规则", i+1)
		rule := TransRule{Topic: strings.TrimSpace(r.Topic), Name: strings.TrimSpace(r.Name), Desc: strings.TrimSpace(r.Desc), Fields: make(map[string]TransField)}
		if r.Topic != "" && strings.ContainsAny(r.Topic, "*?") {
			// AI 和用户都可能按别的习惯写通配符，提醒一下
			problems = append(problems, SpecProblem{Where: where, Text: fmt.Sprintf("主题范围 %q 里有 * 或 ?，这里按 MQTT 的写法：+ 匹配一级，# 在末尾匹配剩下的所有级。这条规则不会生效", r.Topic)})
		}
		add := func(path string, f TransField) {
			path = strings.TrimSpace(path)
			if path == "" {
				problems = append(problems, SpecProblem{Where: where, Text: "有一个字段没有写路径，已经忽略"})
				return
			}
			field := TransField{Name: strings.TrimSpace(f.Name), Desc: strings.TrimSpace(f.Desc), Unit: strings.TrimSpace(f.Unit), Values: make(map[string]string)}
			for k, v := range f.Values {
				if k = strings.TrimSpace(k); k != "" {
					field.Values[k] = strings.TrimSpace(v)
				}
			}
			if field.Name == "" && len(field.Values) == 0 && field.Unit == "" {
				return
			}
			rule.Fields[path] = field
		}
		paths := make([]string, 0, len(r.Fields))
		for p := range r.Fields {
			paths = append(paths, p)
		}
		sort.Strings(paths)
		for _, p := range paths {
			add(p, r.Fields[p])
		}
		// 只给主题起了中文名、没有字段的规则也留着：主题树上要显示这个名字
		if len(rule.Fields) == 0 && rule.Name == "" {
			problems = append(problems, SpecProblem{Where: where, Text: "这条规则里没有有用的字段（没有名字、没有取值对照、也没有单位），也没有给主题起名字，已经忽略"})
			continue
		}
		if len(rule.Fields) == 0 {
			rule.Fields = nil
		}
		out.Rules = append(out.Rules, rule)
	}
	return out, problems
}

// SpecGuide 是写给 AI 看的规范说明：把它和协议文档一起交给 AI，让它照着生成翻译规范。
// 界面上“复制给 AI 的说明”拿的就是这段文字。
// SpecGuideHead 是说明的开头：告诉 AI 要产出什么。
const SpecGuideHead = `你要把一份 MQTT 通讯协议整理成 MsgClient 的“翻译规范”。规范是一个 JSON 文件，模板见下；只输出 JSON 本身，不要输出 Markdown 代码块以外的说明文字。`

// SpecGuideTemplate 是规范文件的 JSON 模板。界面上单独展示它，复制给 AI 的说明里也带它。
const SpecGuideTemplate = `{
  "version": 1,
  "name": "协议的名称",
  "rules": [
    {
      "topic": "主题过滤器，例如 farm/+/status；+ 匹配一级，# 只能放在末尾匹配剩下的所有级；留空字符串表示所有主题",
      "name": "这类消息的中文名（topic 翻译），例如 设备属性上报",
      "desc": "这类消息的说明（可以省略）",
      "fields": {
        "字段的路径": {
          "name": "这个字段给人看的名字，例如 设备状态",
          "desc": "这个字段的说明、备注（可以省略）",
          "unit": "数值的单位，例如 ℃、V、m/s（可以省略；只给数值型的字段写）",
          "values": { "原值": "含义", "1": "运行", "2": "停机" }
        }
      }
    }
  ]
}`

// SpecGuideRule 是说明里的一条写法要求：左边是词条，右边是解释（解释里用反引号包例子）。
type SpecGuideRule struct {
	Term string `json:"term"`
	Text string `json:"text"`
}

// SpecGuideRules 是写法要求，界面上逐条排出来，比一大段文字好读。
var SpecGuideRules = []SpecGuideRule{
	{"字段的路径", "从消息内容（JSON）的顶层往下写，每一级用点连接，例如 `data.state`、`data.body.temperature`。数组统一写成 `[]`，例如 `items[].id` 表示 items 数组里每个元素的 id。"},
	{"values", "“原值 → 含义”的对照表，只给取值是代码、枚举、缩写这类不好懂的字段写；数值、文本这类本身就能看懂的字段不用写 values，只写 name。"},
	{"unit", "数值的单位：协议文档里写了单位的数值字段都要写（电压 V、温度 ℃、速度 m/s、时间 ms 等），界面上会在数值后面带上单位。单位写符号或者常用的中文都可以，不要带空格。"},
	{"desc", "字段的备注：协议文档里对这个字段的补充说明（取值范围、精度、什么时候更新、和别的字段的关系）写在这里，一句话，不要重复 name。"},
	{"原值的写法", "写成消息里出现的样子：数字直接写数字（1，不是 \"1\" 或者 \"01\"），字符串不带引号。位域（例如 bit0~bit3 各表示一种状态）请拆成多个字段，用路径分别指出每一位所在的字段，并在 name 里写明是哪一位；含义要写清楚，用中文，不要只写代码。"},
	{"name", "主题范围的中文名（topic 翻译）：协议里每一种消息的名字写在这里，例如“设备属性上报”“机场告警事件”，界面上主题树里跟着主题显示。每条规则都要写。"},
	{"一种消息一条规则", "协议里有的每一种消息都要有一条规则；同一种消息的字段放在同一条规则里，不要拆成多条。"},
	{"字段很多时", "同一个主题范围里字段很多时，优先保证字段名（name）齐全，values 只给需要翻译的字段写。"},
	{"输出前自查", "JSON 能被解析、没有注释、没有多余的逗号、每个字段都有路径。"},
}

// SpecGuide 是复制给 AI 的完整说明：开头 + 模板 + 逐条写法要求。
var SpecGuide = func() string {
	var b strings.Builder
	b.WriteString(SpecGuideHead)
	b.WriteString("\n\n")
	b.WriteString(SpecGuideTemplate)
	for _, r := range SpecGuideRules {
		b.WriteString("\n")
		b.WriteString(r.Term)
		b.WriteString("：")
		b.WriteString(strings.ReplaceAll(r.Text, "`", ""))
	}
	return b.String()
}()

// TopicSpec 是一个主题实际用到的翻译：所有匹配这个主题的规则合并成一张“字段路径 → 翻译”的表。
// 详情打开某个主题时只取这一份，换主题再取，不用把整份规范发给界面。
type TopicSpec struct {
	Topic  string                `json:"topic"`  // 查的是哪个主题
	Rules  int                   `json:"rules"`  // 有几条规则匹配这个主题
	Fields map[string]TransField `json:"fields"` // 字段路径 → 这个字段的翻译
	// Specs 是用到的规范各叫什么（按先后）。同一个字段在几份规范里都有时并成一份，同一个原值以排在后面的为准
	Specs []string `json:"specs,omitempty"`
	// TopicName 是这个主题的中文名（topic 翻译）：匹配的规则里起了名字的，排在后面的为准；都没有起名字时为空
	TopicName string `json:"topicName,omitempty"`
}

// Absorb 把一份规范里匹配 topic 的规则并进来。name 是这份规范的名字，有用到的规则时记进 Specs。
// 几条规则都匹配时，字段路径相同的并成一份：名字、单位、备注和对照表逐项合并，同一个原值以排在后面的为准
// （所以范围更具体的规则要写在后面）；几份规范都匹配时也是这样，排在后面的规范为准。
// 对照表不能整张替换：几份规范管着同一个主题范围时，后导入的那份常常只写了一部分取值，
// 整张盖掉会让前面那份能翻译的取值变成 ?原值（2026-12-15 用户：翻译成了 ?CMD_VideoTransferOn）。
func (ts *TopicSpec) Absorb(name string, spec TransSpec, topic string) {
	used := false
	for _, r := range spec.Rules {
		if r.Topic != "" && !TopicMatch(r.Topic, topic) {
			continue
		}
		ts.Rules++
		used = true
		if r.Name != "" {
			ts.TopicName = r.Name
		}
		for path, f := range r.Fields {
			ts.Fields[path] = MergeTransField(ts.Fields[path], f)
		}
	}
	if used && name != "" {
		ts.Specs = append(ts.Specs, name)
	}
}

// MergeTransField 把后到的同名字段并进前面那份：名字、单位、备注用后到的（写了才换），对照表逐项合并，
// 同一个原值以后到的为准，前面有、后面没写的取值留着。
// 这样几份规范管着同一个主题范围时，各自的对照表都能用上，重叠的取值以排在后面的规范为准。
func MergeTransField(prev, next TransField) TransField {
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

// SpecFor 挑出匹配 topic 的规则并合并。topic 是一条完整主题（不是过滤器）。
// 没有规则匹配时返回的 Fields 是空表。
func (s TransSpec) SpecFor(topic string) TopicSpec {
	out := TopicSpec{Topic: topic, Fields: make(map[string]TransField)}
	out.Absorb("", s, topic)
	return out
}

// MergeMappings 用一组逐条编辑出来的规则（一个字段一条）替换规范里的那部分。
// **界面上来的 rules 现在带着主题范围下的所有字段**（editorMappings，带不带对照表都给——2026-12-16 用户：
// 逐条编辑只显示有枚举的字段、删不掉别的字段）：所以某个主题范围、某个字段**不在 rules 里就是用户删掉了**，
// 不再保留（以前“只配了字段名、没有对照表的字段”被当成改不到的原样留着，删不掉）。
// 新加的主题范围整条补进去；一条规则里的字段一个都不剩了、也没有中文名，这个主题范围就不留。
// rules 为空时返回的规范里一条规则都没有。
// 主题范围的中文名（topic 翻译）以规则里带的 TopicName 为准：逐条编辑第一列改了名字，保存后不能丢
// （2026-12-15 用户：主题翻译还是没有——原来这里只认规范里旧的名字，新建的主题范围名字被冲成空）。
func MergeMappings(spec TransSpec, rules []FieldMapping) TransSpec {
	byTopic := make(map[string]map[string]FieldMapping)
	var newTopics []string
	for _, m := range rules {
		topic := strings.TrimSpace(m.Topic)
		if byTopic[topic] == nil {
			byTopic[topic] = make(map[string]FieldMapping)
			newTopics = append(newTopics, topic)
		}
		byTopic[topic][strings.TrimSpace(m.Field)] = m
	}
	merged := TransSpec{Version: SpecVersion, Name: spec.Name, Protocol: spec.Protocol}
	// 只起了中文名、一个字段都没有的主题范围也留着（主题树上要显示这个名字）
	keep := func(topic, name, desc string, fields map[string]TransField) {
		// 界面的 rules 里完全没有这个主题范围 = 用户在逐条编辑里把它删掉了（或者改了名字、搬到新范围去了），
		// 不能因为规范里还留着它的中文名就把它留下来——否则改一次名字，旧范围会剩一条只有名字的空规则
		// （2026-12-16 用户：主题也要能修改）
		if _, ok := byTopic[topic]; !ok {
			return
		}
		// 规则里带了这个主题范围的中文名就用它（同一范围下每条规则都带着同一个名字）
		for _, m := range byTopic[topic] {
			if n := strings.TrimSpace(m.TopicName); n != "" {
				name = n
				break
			}
		}
		if len(fields) == 0 && name == "" {
			return
		}
		rule := TransRule{Topic: topic, Name: name, Desc: desc, Fields: make(map[string]TransField, len(fields))}
		for path, f := range fields {
			// 界面的 rules 带着所有字段（editorMappings）：没有它就是用户在逐条编辑里删掉了，不再保留。
			// 有它就换成规则里的新名字、新对照表、新单位、新说明（对照表可能是刚加的，原来的留不留都由 rules 说了算）
			m, ok := byTopic[topic][path]
			if !ok {
				continue
			}
			f.Name, f.Values = strings.TrimSpace(m.Name), m.Values
			f.Unit, f.Desc = strings.TrimSpace(m.Unit), strings.TrimSpace(m.Desc)
			if f.Name == "" && len(f.Values) == 0 && f.Unit == "" && f.Desc == "" {
				// 名字、对照表、单位、说明都被清空了：等于没配，不写进规范
				continue
			}
			rule.Fields[path] = f
		}
		for path, m := range byTopic[topic] {
			if _, ok := rule.Fields[path]; ok {
				continue
			}
			// 规范里没有、rules 里新加的字段（含只起了名字没填对照表的：后面填上再保存）
			if path == "" {
				continue
			}
			rule.Fields[path] = TransField{Name: strings.TrimSpace(m.Name), Values: m.Values, Unit: strings.TrimSpace(m.Unit), Desc: strings.TrimSpace(m.Desc)}
		}
		// 只有中文名、没有字段的主题范围也留着：主题树靠它显示名字（见函数说明）
		if len(rule.Fields) > 0 || rule.Name != "" {
			merged.Rules = append(merged.Rules, rule)
		}
	}
	// 同一个主题范围在规范里写了两条时并成一条：排在后面的规则里的字段覆盖前面的
	type combo struct {
		name, desc string
		fields     map[string]TransField
	}
	combos := make(map[string]*combo)
	var order []string
	for _, r := range spec.Rules {
		topic := strings.TrimSpace(r.Topic)
		c := combos[topic]
		if c == nil {
			c = &combo{name: r.Name, desc: r.Desc, fields: make(map[string]TransField)}
			combos[topic] = c
			order = append(order, topic)
		}
		// 同一个主题范围写了几条时，中文名以排在后面、起了名字的那条为准
		if r.Name != "" {
			c.name = r.Name
		}
		for path, f := range r.Fields {
			c.fields[path] = f
		}
	}
	for _, topic := range order {
		keep(topic, combos[topic].name, combos[topic].desc, combos[topic].fields)
	}
	for _, topic := range newTopics {
		if combos[topic] == nil {
			keep(topic, "", "", nil)
		}
	}
	return merged
}

// SpecPath 把内容树里的路径换成规范里的写法：带数组下标的路径（items[0].id）对应规范里的 items[].id。
// 详情里每一行的路径是带下标的，查表前要用这个函数换成规范里的写法。
func SpecPath(path string) string {
	var b strings.Builder
	for i := 0; i < len(path); {
		if path[i] == '[' {
			// 方括号里只能是下标；规范里的写法是 []（walkField 也按这个认）
			b.WriteString("[]")
			for i < len(path) && path[i] != ']' {
				i++
			}
			i++
			continue
		}
		b.WriteByte(path[i])
		i++
	}
	return b.String()
}

// TranslatePayload 按一个主题用到的翻译把一条消息的内容翻一遍，给导出文件和别的需要整条翻译的地方用。
// 返回的每一项是一个字段：原路径、字段名、原值的文字、翻译后的文字。规范里没有的字段不在结果里。
func (ts TopicSpec) TranslatePayload(payload []byte) []TranslatedField {
	if len(ts.Fields) == 0 || len(payload) == 0 {
		return nil
	}
	var root any
	if json.Unmarshal(payload, &root) != nil {
		return nil
	}
	paths := make([]string, 0, len(ts.Fields))
	for p := range ts.Fields {
		paths = append(paths, p)
	}
	sort.Strings(paths)
	var out []TranslatedField
	for _, p := range paths {
		f := ts.Fields[p]
		if texts := fieldTexts(root, splitPath(strings.TrimPrefix(p, "$."))); len(texts) > 0 {
			out = append(out, TranslatedField{Path: p, Name: f.Name, Raw: strings.Join(texts, transValueGap), Text: f.translate(texts)})
		}
	}
	return out
}

// TranslatedField 是翻译后的一个字段。
type TranslatedField struct {
	Path string `json:"path"` // 字段路径，规范里的写法
	Name string `json:"name"` // 字段给人看的名字；规范里没起名字时为空
	Raw  string `json:"raw"`  // 原值的文字
	Text string `json:"text"` // 翻译后的文字；这个字段没有取值对照时为空
}

// translate 把一个字段在一组基本值上的文字按对照表翻译，各个值用顿号连起来。
func (f TransField) translate(texts []string) string {
	if len(f.Values) == 0 {
		return ""
	}
	out := make([]string, len(texts))
	for i, t := range texts {
		if s, ok := f.Values[t]; ok && s != "" {
			out[i] = s
			continue
		}
		if n := numberForm(t); n != "" {
			if s, ok := f.Values[n]; ok && s != "" {
				out[i] = s
				continue
			}
		}
		out[i] = "?" + t
	}
	return strings.Join(out, transValueGap)
}
