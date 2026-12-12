package app

import (
	"fmt"
	"strings"

	"github.com/wangli-dev/MsgClient/internal/core"
)

// cleanMappings 整理一组逐条编辑出来的翻译规则：去掉首尾空白和空的对照项，写得不完整的报错。
// 第几条是按界面上排列的顺序数的。保存一份规范的逐条编辑结果（SaveSpecRules）时用。
func cleanMappings(rules []core.FieldMapping) ([]core.FieldMapping, error) {
	out := make([]core.FieldMapping, 0, len(rules))
	for i, r := range rules {
		r.Topic, r.Field, r.Name = strings.TrimSpace(r.Topic), strings.TrimSpace(r.Field), strings.TrimSpace(r.Name)
		r.Unit, r.Desc = strings.TrimSpace(r.Unit), strings.TrimSpace(r.Desc)
		if r.Field == "" {
			return nil, fmt.Errorf("第 %d 条规则还没有填字段", i+1)
		}
		if r.Topic != "" && strings.ContainsAny(r.Topic, "*?") {
			// 习惯写通配符 * 的人不少，提醒一下这里的写法
			return nil, fmt.Errorf("第 %d 条规则的主题范围里有 * 或 ?。主题范围按 MQTT 的写法：+ 匹配一级，# 在末尾匹配剩下的所有级", i+1)
		}
		values := make(map[string]string, len(r.Values))
		for k, v := range r.Values {
			if k = strings.TrimSpace(k); k != "" {
				values[k] = strings.TrimSpace(v)
			}
		}
		// 只写了单位、没有对照表的也算一条规则：数值本身就能看懂，翻译时原值后面带上单位
		if len(values) == 0 && r.Unit == "" {
			return nil, fmt.Errorf("第 %d 条规则还没有填任何一条翻译，也没有填单位", i+1)
		}
		r.Values = values
		out = append(out, r)
	}
	return out, nil
}

// FieldValues 列出最近的消息里某个字段出现过的取值和各出现的次数，给用户填写翻译对照表时参考。
// node 是主题树里选中的节点，0 表示整个连接；看的是它名下最近的一批消息。第二个值表示取值太多、没有列全。
func (a *App) FieldValues(id string, node uint64, field string) ([]core.FieldValue, bool, error) {
	s, err := a.session(id)
	if err != nil {
		return nil, false, err
	}
	field = strings.TrimSpace(field)
	if field == "" {
		return []core.FieldValue{}, false, nil
	}
	var msgs []*core.Stored
	s.pipe.Read(func(t *core.Tree, st *core.Store) { msgs = st.Newest(t.LeafIDs(node), core.SchemaSampleMessages) })
	if len(msgs) == 0 {
		return []core.FieldValue{}, false, nil
	}
	values, tooMany := core.CountField(msgs, field, 200)
	return values, tooMany, nil
}
