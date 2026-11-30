package app

import (
	"fmt"
	"strings"

	"github.com/wangli-dev/MsgClient/internal/core"
)

// SaveMappings 保存一个连接的字段翻译规则，立即生效：之后进来的消息按新规则翻译，已经在历史里的消息也补上翻译。
// rules 是全部规则，按给出的样子替换原来保存的。
func (a *App) SaveMappings(id string, rules []core.FieldMapping) error {
	conn, ok := a.store.Get(id)
	if !ok {
		return errNoConnection
	}
	clean, err := cleanMappings(rules)
	if err != nil {
		return err
	}
	conn.Mappings = clean
	if err := a.store.Put(conn); err != nil {
		return err
	}
	if s, err := a.session(id); err == nil {
		s.pipe.SetMappings(clean)
		s.log(LogFilter, LogInfo, fmt.Sprintf("字段翻译规则已更新，共 %d 条。历史里的消息也已经按新规则补上翻译", len(clean)))
	}
	return nil
}

// cleanMappings 整理一组翻译规则：去掉首尾空白和空的对照项，写得不完整的报错。第几条是按界面上排列的顺序数的。
func cleanMappings(rules []core.FieldMapping) ([]core.FieldMapping, error) {
	out := make([]core.FieldMapping, 0, len(rules))
	for i, r := range rules {
		r.Topic, r.Field, r.Name = strings.TrimSpace(r.Topic), strings.TrimSpace(r.Field), strings.TrimSpace(r.Name)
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
		if len(values) == 0 {
			return nil, fmt.Errorf("第 %d 条规则还没有填任何一条翻译", i+1)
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
