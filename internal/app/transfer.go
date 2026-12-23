package app

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"strconv"
	"strings"
	"time"
)

// ---------- 连接配置的导出、导入和复制 ----------
//
// 导出的文件里是连接；“导出连接和 AI 助手的配置”时再多一块 AI 助手的配置。
// 导入的时候文件里有什么就导什么，所以旧版本导出的文件照样能导入，旧版本读新的文件时只认得连接那一段。
// 复制到剪贴板的是一份精简格式（copyConnection）：只带链接、账号、密码（选了含密码时）和订阅（2026-12-21 用户：
// 复制出来的信息太多）。导入剪贴板时两种格式都认。

// exportFile 是导出文件的格式。
type exportFile struct {
	Schema      int                `json:"schema"`
	App         string             `json:"app"`
	ExportedAt  string             `json:"exportedAt"`
	Connections []exportConnection `json:"connections"`
	// AI 是 AI 助手的配置，只有连它一起导出时才有
	AI *exportAI `json:"ai,omitempty"`
}

// exportConnection 是导出内容里的一个连接，密码单独成字段，默认不导出。
type exportConnection struct {
	Connection
	Password *string `json:"password"`
}

// ExportConnections 把选中的连接导出成一个文件。ids 为空表示全部。
// 默认不导出密码，withPasswords 为 true 时才带上。withAI 为 true 时连 AI 助手的配置一起导出，密钥跟着 withPasswords。
// 返回导出的连接个数，用户取消时返回 0。
func (a *App) ExportConnections(ids []string, withPasswords, withAI bool) (int, error) {
	title, name := "导出连接配置", "msgclient-connections.json"
	if withAI {
		title, name = "导出配置", "msgclient-config.json"
	}
	path, err := a.host.SaveDialog(title, name, "*.json")
	if err != nil || path == "" {
		return 0, err
	}
	raw, n, err := a.connectionsJSON(ids, withPasswords, withAI)
	if err != nil {
		return 0, err
	}
	if err := os.WriteFile(path, raw, 0o600); err != nil {
		return 0, fmt.Errorf("写入导出文件失败: %w", err)
	}
	return n, nil
}

// copyConnection 是“复制配置”写到剪贴板的精简格式：只有链接、账号、密码（withPasswords 为 true 时才有）和订阅。
// 普通 MQTT 不写 protocol，别的协议带上 protocol 方便从剪贴板导入时还原。
type copyConnection struct {
	Protocol      string         `json:"protocol,omitempty"`
	URL           string         `json:"url"`
	Username      string         `json:"username"`
	Password      *string        `json:"password,omitempty"`
	Subscriptions []Subscription `json:"subscriptions"`
}

// copyAccount 取一个连接复制时带的账号。各协议的账号字段不在同一个地方：MQTT、Kafka、Redis、RabbitMQ 是用户名，
// RocketMQ 是 AccessKey；阿里云的签名用户名是算出来的，这里只带连接里存的用户名（通常为空）。
func copyAccount(c Connection) string {
	switch c.Protocol {
	case ProtocolKafka:
		return c.Kafka.Username
	case ProtocolRedis:
		return c.Redis.Username
	case ProtocolRabbitMQ:
		return c.Rabbit.Username
	case ProtocolRocketMQ:
		return c.Rocket.AccessKey
	}
	return c.MQTT.Username
}

// CopyConnections 把选中的连接信息复制到剪贴板。ids 为空表示全部。
// 只复制链接、账号、密码（withPasswords 为 true 时才有）和订阅；普通 MQTT 不写协议，别的协议带上 protocol 方便导入时还原。
// 返回复制的个数。
func (a *App) CopyConnections(ids []string, withPasswords bool) (int, error) {
	want := make(map[string]bool, len(ids))
	for _, id := range ids {
		want[id] = true
	}
	out := make([]copyConnection, 0)
	for _, c := range a.store.List() {
		if len(want) > 0 && !want[c.ID] {
			continue
		}
		item := copyConnection{URL: connAddress(c), Username: copyAccount(c)}
		if c.Protocol != "" && c.Protocol != ProtocolMQTT {
			item.Protocol = c.Protocol
		}
		if withPasswords {
			pw := a.store.Password(c.ID)
			item.Password = &pw
		}
		item.Subscriptions = append([]Subscription{}, c.Subscriptions...)
		if item.Subscriptions == nil {
			item.Subscriptions = []Subscription{}
		}
		out = append(out, item)
	}
	if len(out) == 0 {
		return 0, errors.New("没有可复制的连接")
	}
	raw, err := json.MarshalIndent(out, "", "  ")
	if err != nil {
		return 0, err
	}
	if a.host != nil {
		a.host.ClipboardSetText(string(raw))
	}
	return len(out), nil
}

// ConfigImportResult 是一次导入带回来的东西：导入的连接，和文件里 AI 助手配置导入的个数（文件里没有这一块时都是 0）。
type ConfigImportResult struct {
	Connections []Connection `json:"connections"`
	Providers   int          `json:"providers"`
	Agents      int          `json:"agents"`
	Mcp         int          `json:"mcp"`
}

// ImportConnections 从一个文件导入配置：文件里有的连接和 AI 助手的配置都导进来。连接的名称重复了会加序号，编号一律重新生成。
// 用户取消时返回空的结果。
func (a *App) ImportConnections() (ConfigImportResult, error) {
	paths, err := a.host.OpenDialog("导入配置")
	if err != nil || len(paths) == 0 {
		return ConfigImportResult{Connections: []Connection{}}, err
	}
	raw, err := os.ReadFile(paths[0])
	if err != nil {
		return ConfigImportResult{Connections: []Connection{}}, fmt.Errorf("读取导入文件失败: %w", err)
	}
	return a.importJSON(raw, "这个文件")
}

// ImportFromClipboard 从剪贴板导入配置，剪贴板里应当是导出文件或“复制配置”得到的内容。
func (a *App) ImportFromClipboard() (ConfigImportResult, error) {
	if a.host == nil {
		return ConfigImportResult{Connections: []Connection{}}, errors.New("剪贴板不可用")
	}
	text, ok := a.host.ClipboardText()
	if !ok {
		return ConfigImportResult{Connections: []Connection{}}, errors.New("读取剪贴板失败，或者剪贴板里不是文字")
	}
	if strings.TrimSpace(text) == "" {
		return ConfigImportResult{Connections: []Connection{}}, errors.New("剪贴板里没有内容")
	}
	return a.importJSON([]byte(text), "剪贴板里的内容")
}

// connectionsJSON 把选中的连接整理成导出格式的 JSON。ids 为空表示全部，withPasswords 为 true 时带上密码，
// withAI 为 true 时连 AI 助手的配置一起（密钥跟着 withPasswords）。返回 JSON 和其中连接的个数。
func (a *App) connectionsJSON(ids []string, withPasswords, withAI bool) ([]byte, int, error) {
	want := make(map[string]bool, len(ids))
	for _, id := range ids {
		want[id] = true
	}
	out := exportFile{Schema: configVersion, App: "MsgClient", ExportedAt: time.Now().Format(time.RFC3339)}
	for _, c := range a.store.List() {
		if len(want) > 0 && !want[c.ID] {
			continue
		}
		item := exportConnection{Connection: c}
		if withPasswords {
			pw := a.store.Password(c.ID)
			item.Password = &pw
		}
		out.Connections = append(out.Connections, item)
	}
	if withAI && a.ai != nil {
		out.AI = a.ai.export(withPasswords, a.store.aiKey)
	}
	empty := out.AI == nil || len(out.AI.Providers)+len(out.AI.Agents)+len(out.AI.Mcp) == 0
	if len(out.Connections) == 0 && empty {
		if withAI {
			return nil, 0, errors.New("没有可导出的连接和 AI 助手的配置")
		}
		return nil, 0, errors.New("没有可导出的连接")
	}
	raw, err := json.MarshalIndent(out, "", "  ")
	return raw, len(out.Connections), err
}

// importJSON 解析导出格式（或复制配置的精简格式）的 JSON 并导入其中的连接和 AI 助手的配置（文件里带着才导）。
// source 用来说明内容来自哪里，例如“这个文件”，只用在报错里。
func (a *App) importJSON(raw []byte, source string) (ConfigImportResult, error) {
	res := ConfigImportResult{Connections: []Connection{}}
	trim := bytes.TrimSpace(raw)
	// 导出文件是一个带 schema、app、connections 的对象；复制配置的精简格式是一个数组（或者单个对象，里面没有这些项）
	if len(trim) > 0 && trim[0] == '{' {
		var in exportFile
		if err := json.Unmarshal(trim, &in); err == nil && (in.Schema != 0 || in.App != "" || in.Connections != nil || in.AI != nil) {
			if in.Schema > configVersion {
				return res, fmt.Errorf("格式版本 %d 比当前程序支持的 %d 新，请先升级程序", in.Schema, configVersion)
			}
			names := make(map[string]bool)
			for _, c := range a.store.List() {
				names[c.Name] = true
			}
			for _, item := range in.Connections {
				c, err := a.putImportedConnection(item.Connection, item.Password, names)
				if err != nil {
					return res, err
				}
				res.Connections = append(res.Connections, c)
			}
			// 旧版本导出的连接配置里带着字段翻译规则：收进全局的规范库，不留在连接里
			_ = a.absorbLegacyRules()
			// 外部 MCP 服务和本地 agent 带着要在本机运行的命令：用户自己选的这个文件，照文件里的导，导了几个在结果里告诉他
			if in.AI != nil && a.ai != nil {
				var err error
				res.Providers, res.Agents, res.Mcp, err = a.aiImport(*in.AI)
				if err != nil {
					return res, err
				}
			}
			return res, nil
		}
	}
	items, err := parseCopyConnections(trim)
	if err != nil {
		return res, fmt.Errorf("%s不是 MsgClient 导出的配置", source)
	}
	if len(items) == 0 {
		return res, fmt.Errorf("%s里没有连接", source)
	}
	names := make(map[string]bool)
	for _, c := range a.store.List() {
		names[c.Name] = true
	}
	for _, item := range items {
		c := copyToConnection(item)
		c, err := a.putImportedConnection(c, item.Password, names)
		if err != nil {
			return res, err
		}
		res.Connections = append(res.Connections, c)
	}
	return res, nil
}

// parseCopyConnections 解析“复制配置”的精简格式：一个连接一个对象，整个是数组；也接受单个对象。
func parseCopyConnections(raw []byte) ([]copyConnection, error) {
	if len(raw) == 0 {
		return nil, errors.New("没有内容")
	}
	if raw[0] == '[' {
		var items []copyConnection
		if err := json.Unmarshal(raw, &items); err != nil {
			return nil, err
		}
		return items, nil
	}
	if raw[0] == '{' {
		var one copyConnection
		if err := json.Unmarshal(raw, &one); err != nil {
			return nil, err
		}
		// 一个空对象不算精简格式
		if one.URL == "" && one.Protocol == "" && one.Username == "" && len(one.Subscriptions) == 0 && one.Password == nil {
			return nil, errors.New("不是连接信息")
		}
		return []copyConnection{one}, nil
	}
	return nil, errors.New("不是 JSON")
}

// blankConnection 按协议造一条各项都是默认值的连接，给从剪贴板导入的精简格式补上协议里没带的部分。
func blankConnection(protocol string) Connection {
	c := Connection{
		Protocol: protocol, Icon: "cloud", Color: "#3b82f6",
		MQTT:   MQTTConfig{Version: "3.1.1", KeepAlive: 30, CleanSession: true},
		Kafka:  KafkaConfig{Mechanism: "PLAIN", Start: "end"},
		Redis:  RedisConfig{Mode: "pubsub", Start: "end", Sep: ":"},
		Rabbit: RabbitConfig{Sep: "/"},
		Rocket: RocketConfig{Start: "end"},
	}
	if protocol == ProtocolAliyun {
		c.MQTT.Version = "5"
	}
	return c
}

// copyToConnection 把精简格式的一条还原成连接。链接按协议放回各自的地址字段，账号放回各自的账号字段。
func copyToConnection(item copyConnection) Connection {
	protocol := strings.TrimSpace(item.Protocol)
	if protocol == "" {
		protocol = ProtocolMQTT
	}
	c := blankConnection(protocol)
	url := strings.TrimSpace(item.URL)
	username := item.Username
	switch protocol {
	case ProtocolMQTT, ProtocolAliyun:
		c.MQTT.Broker, c.MQTT.Username = url, username
	case ProtocolWS:
		c.WS.URL = url
	case ProtocolKafka:
		c.Kafka.Brokers = splitAddressList(url)
		c.Kafka.Username = username
	case ProtocolRedis:
		c.Redis.Address, c.Redis.Username = url, username
	case ProtocolRabbitMQ:
		c.Rabbit.URL, c.Rabbit.Username = url, username
	case ProtocolRocketMQ:
		c.Rocket.Namesrv = splitAddressList(url)
		c.Rocket.AccessKey = username
	case ProtocolSerial:
		parseSerialLine(&c.Serial, url)
	case ProtocolModbus:
		if strings.ContainsAny(url, " \t") {
			// 串口参数的写法（例如 COM3 9600 8N1）还原成 RTU；否则按 TCP 的“主机:端口”
			c.Modbus.Mode = "rtu"
			parseSerialLine(&c.Modbus.Serial, url)
		} else {
			c.Modbus.Mode, c.Modbus.Address = "tcp", url
		}
	}
	c.Subscriptions = append([]Subscription{}, item.Subscriptions...)
	return c
}

// splitAddressList 把几个地址拆开：复制时用“、”连在一起，也认逗号、分号和空白分隔。
func splitAddressList(s string) []string {
	out := []string{}
	for _, part := range strings.FieldsFunc(s, func(r rune) bool { return r == '、' || r == ',' || r == ';' || r == ' ' || r == '\t' }) {
		if part = strings.TrimSpace(part); part != "" {
			out = append(out, part)
		}
	}
	return out
}

// parseSerialLine 把“COM3 115200 8N1”这样的一行还原成串口参数，解不出来的项保持默认值。
func parseSerialLine(s *SerialConfig, line string) {
	fields := strings.Fields(line)
	if len(fields) == 0 {
		return
	}
	s.Port = fields[0]
	if len(fields) >= 2 {
		if baud, err := strconv.Atoi(fields[1]); err == nil && baud > 0 {
			s.Baud = baud
		}
	}
	if len(fields) >= 3 {
		f := strings.ToUpper(fields[2])
		if len(f) >= 3 {
			if bits, err := strconv.Atoi(f[:1]); err == nil && bits >= 5 && bits <= 8 {
				s.DataBits = bits
			}
			switch f[1] {
			case 'N', 'E', 'O':
				s.Parity = string(f[1])
			}
			if stop, err := strconv.Atoi(f[2:3]); err == nil && (stop == 1 || stop == 2) {
				s.StopBits = stop
			}
		}
	}
}

// putImportedConnection 给导入的连接重新编号、去重命名、存密码并写进配置。
func (a *App) putImportedConnection(c Connection, password *string, names map[string]bool) (Connection, error) {
	c.ID = newID(6)
	base := strings.TrimSpace(c.Name)
	if base == "" {
		base = "导入的连接"
	}
	name, n := base, 1
	for names[name] {
		n++
		name = fmt.Sprintf("%s (%d)", base, n)
	}
	c.Name, names[name] = name, true
	c.LastTest = nil
	if password != nil && *password != "" {
		if err := a.store.SetPassword(c.ID, *password); err != nil {
			return Connection{}, err
		}
	}
	if err := a.store.Put(c); err != nil {
		return Connection{}, err
	}
	c.HasPassword = password != nil && *password != ""
	return c, nil
}

// exportAI 是导出内容里 AI 助手的配置。供应商的密钥单独成字段，默认不导出；工具服务的设置是本机的事，不在里面。
type exportAI struct {
	Providers []exportProvider `json:"providers"`
	Agents    []AIAgent        `json:"agents"`
	Mcp       []AIMcpServer    `json:"mcp"`
	Settings  AISettings       `json:"settings"`
}

// exportProvider 是导出内容里的一个供应商。
type exportProvider struct {
	AIProvider
	APIKey *string `json:"apiKey,omitempty"`
}
