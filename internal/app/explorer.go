package app

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"github.com/wangli-dev/MsgClient/internal/adapter"
	"github.com/wangli-dev/MsgClient/internal/adapter/mqtt"
)

// ExplorerConnection 是从 MQTT Explorer 的配置里读到的一个连接，用来显示在导入窗口里。
// 密码不会发给界面，只告诉界面有没有。
type ExplorerConnection struct {
	SourceID      string            `json:"sourceId"` // 在 MQTT Explorer 里的编号
	Name          string            `json:"name"`
	Broker        string            `json:"broker"` // 规范化后的地址
	Username      string            `json:"username"`
	HasPassword   bool              `json:"hasPassword"` // 配置里有没有密码
	ClientID      string            `json:"clientId"`
	Subscriptions []Subscription    `json:"subscriptions"`
	TLS           adapter.TLSConfig `json:"tls"`
	Exists        bool              `json:"exists"` // MsgClient 里已经有同名同地址的连接
}

// explorerFile 是 MQTT Explorer 的 settings.json 里和连接有关的部分。
type explorerFile struct {
	Connections map[string]explorerConn `json:"ConnectionManager_connections"`
}

// explorerConn 是 MQTT Explorer 保存的一个连接。
type explorerConn struct {
	Name           string      `json:"name"`
	Host           string      `json:"host"`
	Port           json.Number `json:"port"` // 配置里端口有数字和文本两种写法
	Protocol       string      `json:"protocol"`
	Encryption     bool        `json:"encryption"`
	CertValidation *bool       `json:"certValidation"`
	ClientID       string      `json:"clientId"`
	Username       string      `json:"username"`
	Password       string      `json:"password"`
	Subscriptions  []struct {
		Topic string `json:"topic"`
		QoS   byte   `json:"qos"`
	} `json:"subscriptions"`
	ChangeSet map[string]string `json:"changeSet"`
}

// DefaultExplorerSettingsPath 返回 MQTT Explorer 配置文件的默认位置，找不到时返回空串。
func DefaultExplorerSettingsPath() string {
	dir, err := os.UserConfigDir()
	if err != nil {
		return ""
	}
	p := filepath.Join(dir, "mqtt-explorer", "settings.json")
	if _, err := os.Stat(p); err != nil {
		return ""
	}
	return p
}

// ReadExplorerConnections 读取 MQTT Explorer 的配置文件，返回其中的连接和实际读取的路径。
// path 为空时用默认位置；找不到文件时返回的错误里会写明去哪里找。
// 这个操作只读，不会改动 MQTT Explorer 的配置。
func (a *App) ReadExplorerConnections(path string) ([]ExplorerConnection, string, error) {
	if path == "" {
		path = DefaultExplorerSettingsPath()
		if path == "" {
			return nil, "", errors.New("没有找到 MQTT Explorer 的配置文件，请点“选择文件”手动指定 settings.json")
		}
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, path, fmt.Errorf("读取 MQTT Explorer 配置失败: %w", err)
	}
	var f explorerFile
	if err := json.Unmarshal(raw, &f); err != nil || f.Connections == nil {
		return nil, path, errors.New("这个文件不是 MQTT Explorer 的 settings.json")
	}
	existing := a.store.List()
	out := make([]ExplorerConnection, 0, len(f.Connections))
	// 按配置文件里的顺序列出，和 MQTT Explorer 界面上的顺序一致
	for _, id := range explorerOrder(raw) {
		c, ok := f.Connections[id]
		if !ok || strings.TrimSpace(c.Host) == "" {
			continue
		}
		item := ExplorerConnection{
			SourceID: id, Name: strings.TrimSpace(c.Name), Broker: explorerBroker(c),
			Username: explorerValue(c, "username"), HasPassword: explorerValue(c, "password") != "",
			ClientID: c.ClientID, Subscriptions: explorerSubscriptions(c), TLS: explorerTLS(c),
		}
		if item.Name == "" {
			item.Name = item.Broker
		}
		for _, e := range existing {
			if e.Name == item.Name && e.MQTT.Broker == item.Broker {
				item.Exists = true
				break
			}
		}
		out = append(out, item)
	}
	if len(out) == 0 {
		return out, path, errors.New("MQTT Explorer 的配置里没有连接")
	}
	return out, path, nil
}

// ChooseFile 弹出打开文件对话框，让用户手动指定一个配置文件。用户取消时返回空。
func (a *App) ChooseFile(title string) ([]string, error) {
	return a.host.OpenDialog(title)
}

// ExplorerImportResult 是一次 MQTT Explorer 导入的结果。
type ExplorerImportResult struct {
	Added   int `json:"added"`   // 新导入的连接数
	Updated int `json:"updated"` // 更新了订阅列表的已有连接数
}

// ImportExplorerConnections 把 MQTT Explorer 里的连接导入 MsgClient，订阅列表原样带过来。
// path 是配置文件路径，为空时用默认位置；sourceIds 是要导入的连接编号，为空表示全部；
// withPasswords 为 true 时把密码也存进系统钥匙串。
// MsgClient 里已经有同名同地址的连接时不重复导入，只把它的订阅列表换成 MQTT Explorer 里的，其余设置不动。
func (a *App) ImportExplorerConnections(path string, sourceIds []string, withPasswords bool) (ExplorerImportResult, error) {
	var result ExplorerImportResult
	// 导入要读密码，所以这里重新解析一遍文件，而不是用给界面看的那份摘要
	if path == "" {
		path = DefaultExplorerSettingsPath()
		if path == "" {
			return result, errors.New("没有找到 MQTT Explorer 的配置文件")
		}
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		return result, fmt.Errorf("读取 MQTT Explorer 配置失败: %w", err)
	}
	var f explorerFile
	if err := json.Unmarshal(raw, &f); err != nil || f.Connections == nil {
		return result, errors.New("这个文件不是 MQTT Explorer 的 settings.json")
	}
	want := make(map[string]bool, len(sourceIds))
	for _, id := range sourceIds {
		want[id] = true
	}
	all := a.store.List()
	names := make(map[string]bool, len(all))
	for _, c := range all {
		names[c.Name] = true
	}
	for _, id := range explorerOrder(raw) {
		src, ok := f.Connections[id]
		if !ok || (len(want) > 0 && !want[id]) || strings.TrimSpace(src.Host) == "" {
			continue
		}
		name := strings.TrimSpace(src.Name)
		broker := explorerBroker(src)
		if name == "" {
			name = broker
		}
		if old, ok := a.findConnection(name, broker); ok {
			// 已经导入过：只同步订阅列表
			old.Subscriptions = explorerSubscriptions(src)
			if err := a.store.Put(old); err != nil {
				return result, err
			}
			result.Updated++
			continue
		}
		conn := Connection{
			ID: newID(6), Protocol: ProtocolMQTT, Name: name,
			Icon:  "cloud",
			Color: defaultColor(result.Added),
			MQTT: MQTTConfig{
				Broker:    broker,
				ClientID:  "", // 不照搬 MQTT Explorer 的客户端标识，两个程序同时用同一个标识会互相把对方踢下线
				Username:  explorerValue(src, "username"),
				Version:   mqtt.Version311,
				KeepAlive: 30, CleanSession: true,
				TLS: explorerTLS(src),
			},
			WS:            WSConfig{TLS: adapter.TLSConfig{}},
			Subscriptions: explorerSubscriptions(src),
			Store:         a.store.Settings().Store,
		}
		// 名称重复的加序号
		base, n := conn.Name, 1
		for names[conn.Name] {
			n++
			conn.Name = fmt.Sprintf("%s (%d)", base, n)
		}
		names[conn.Name] = true
		if withPasswords {
			if pw := explorerValue(src, "password"); pw != "" {
				if err := a.store.SetPassword(conn.ID, pw); err != nil {
					return result, err
				}
			}
		}
		if err := a.store.Put(conn); err != nil {
			return result, err
		}
		result.Added++
	}
	return result, nil
}

// findConnection 按名称和地址找一个已保存的连接，用来判断 MQTT Explorer 里的连接是不是已经导入过。
func (a *App) findConnection(name, broker string) (Connection, bool) {
	for _, c := range a.store.List() {
		if c.Name == name && c.MQTT.Broker == broker {
			return c, true
		}
	}
	return Connection{}, false
}

// explorerOrder 取出配置文件里连接的出现顺序。Go 解析映射时不保证顺序，这里从原文里再读一遍。
func explorerOrder(raw []byte) []string {
	var top map[string]json.RawMessage
	if err := json.Unmarshal(raw, &top); err != nil {
		return nil
	}
	body, ok := top["ConnectionManager_connections"]
	if !ok {
		return nil
	}
	var order []string
	dec := json.NewDecoder(strings.NewReader(string(body)))
	dec.Token()
	for dec.More() {
		tok, err := dec.Token()
		if err != nil {
			break
		}
		if key, ok := tok.(string); ok {
			order = append(order, key)
		}
		if err := skipValue(dec); err != nil {
			break
		}
	}
	return order
}

// skipValue 在解码器里跳过一个完整的值。
func skipValue(dec *json.Decoder) error {
	var v json.RawMessage
	return dec.Decode(&v)
}

// explorerBroker 把 MQTT Explorer 保存的主机、端口和加密方式拼成规范化后的地址。
func explorerBroker(c explorerConn) string {
	scheme := "tcp"
	switch strings.ToLower(c.Protocol) {
	case "ws":
		scheme = "ws"
	case "wss":
		scheme = "wss"
	}
	if c.Encryption {
		if scheme == "ws" {
			scheme = "wss"
		} else {
			scheme = "ssl"
		}
	}
	addr := scheme + "://" + strings.TrimSpace(c.Host)
	if port := strings.TrimSpace(c.Port.String()); port != "" {
		addr += ":" + port
	}
	if url, _, err := mqtt.ParseBroker(addr); err == nil {
		return url
	}
	return addr
}

// explorerValue 取账号或密码：以保存的值为准，为空时取编辑中尚未保存的值。
// c 是 MQTT Explorer 保存的连接，field 是 username 或 password。
func explorerValue(c explorerConn, field string) string {
	var v string
	switch field {
	case "username":
		v = c.Username
	case "password":
		v = c.Password
	}
	if v == "" {
		v = c.ChangeSet[field]
	}
	return v
}

// explorerSubscriptions 把 MQTT Explorer 保存的订阅整理成导入后的订阅列表：原样带过来，去掉空项和重复项。
// MQTT Explorer 把一个连接用过的订阅都记在这个列表里，其中常有 #，其余过滤器虽然被它覆盖，也一并保留，
// 因为用户切换、取消订阅时要靠这份列表。
func explorerSubscriptions(c explorerConn) []Subscription {
	out := []Subscription{}
	seen := make(map[string]bool)
	for _, s := range c.Subscriptions {
		topic := strings.TrimSpace(s.Topic)
		if topic == "" || seen[topic] {
			continue
		}
		seen[topic] = true
		qos := s.QoS
		if qos > 2 {
			qos = 0
		}
		out = append(out, Subscription{Filter: topic, QoS: qos})
	}
	return out
}

// explorerTLS 把 MQTT Explorer 的证书校验设置换算成 TLS 设置，只在连接加密时才有意义。
func explorerTLS(c explorerConn) adapter.TLSConfig {
	return adapter.TLSConfig{Insecure: c.CertValidation != nil && !*c.CertValidation}
}

// defaultColor 给导入的连接轮换一个图标颜色。都是蓝、青这一族的冷色，不用红、黄这类扎眼的颜色。
func defaultColor(i int) string {
	palette := []string{"#3b82f6", "#06b6d4", "#14b8a6", "#6366f1", "#0ea5e9", "#8b5cf6", "#2dd4bf", "#818cf8"}
	return palette[i%len(palette)]
}
