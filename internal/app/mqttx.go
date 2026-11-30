package app

import (
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"strconv"
	"strings"

	"github.com/wangli-dev/MsgClient/internal/adapter"
	"github.com/wangli-dev/MsgClient/internal/adapter/mqtt"
	"github.com/wangli-dev/MsgClient/internal/sqlite"
)

// MQTTX 把连接和订阅存在本地的一个 SQLite 数据库里：连接在 ConnectionEntity，订阅在 SubscriptionEntity，遗嘱在 WillEntity。
// 这里的几个函数只读地把它读出来，导入成 MsgClient 的连接。MQTTX 开着的时候也能读。
// 密码在它的数据库里是明文，这里只告诉界面有没有，导入时（用户选了带密码）才存进系统钥匙串，不经过界面。

// MQTTXConnection 是从 MQTTX 的数据库里读到的一个连接，用来显示在导入窗口里。密码不会发给界面，只告诉界面有没有。
type MQTTXConnection struct {
	SourceID      string            `json:"sourceId"` // 在 MQTTX 里的编号
	Name          string            `json:"name"`
	Broker        string            `json:"broker"` // 规范化后的地址
	Username      string            `json:"username"`
	HasPassword   bool              `json:"hasPassword"` // MQTTX 里有没有存密码
	Version       string            `json:"version"`     // 3.1.1 或者 5
	CleanSession  bool              `json:"cleanSession"`
	KeepAlive     uint16            `json:"keepAlive"`
	Subscriptions []Subscription    `json:"subscriptions"` // 启用着的订阅
	TLS           adapter.TLSConfig `json:"tls"`
	Notes         []string          `json:"notes"`  // 导入时带不过来的东西
	Exists        bool              `json:"exists"` // MsgClient 里已经有同名同地址的连接
}

// MQTTXImportResult 是一次 MQTTX 导入的结果。
type MQTTXImportResult struct {
	Added   int `json:"added"`   // 新导入的连接数
	Updated int `json:"updated"` // 更新了订阅列表的已有连接数
}

// DefaultMQTTXPath 返回 MQTTX 数据库的默认位置，找不到时返回空串。
func DefaultMQTTXPath() string {
	dir, err := os.UserConfigDir()
	if err != nil {
		return ""
	}
	p := filepath.Join(dir, "MQTTX", "MQTTX.db")
	if _, err := os.Stat(p); err != nil {
		return ""
	}
	return p
}

// mqttxEntry 是 MQTTX 里的一个连接和它的订阅、遗嘱。
type mqttxEntry struct {
	conn mqttxConn
	subs []Subscription
	will string // 遗嘱的主题，没有遗嘱时为空
}

// mqttxConn 是 ConnectionEntity 里的一行。列按名字取，MQTTX 各个版本加列、调顺序都不受影响。
type mqttxConn struct {
	values []any
	index  map[string]int
}

// text 取一列的文本，没有这一列或者是空值时为空串。
func (c mqttxConn) text(col string) string {
	if i, ok := c.index[col]; ok && i < len(c.values) {
		return strings.TrimSpace(sqlite.Text(c.values[i]))
	}
	return ""
}

// num 取一列的整数，没有或者不是数字时为 0。
func (c mqttxConn) num(col string) int {
	if i, ok := c.index[col]; ok && i < len(c.values) {
		if n, ok := sqlite.Int(c.values[i]); ok {
			return n
		}
	}
	return 0
}

// flag 取一列的布尔值，没有这一列时为假。
func (c mqttxConn) flag(col string) bool {
	if i, ok := c.index[col]; ok && i < len(c.values) {
		return sqlite.Bool(c.values[i])
	}
	return false
}

// ReadMQTTXConnections 读取 MQTTX 的数据库，返回其中的连接和实际读取的路径。
// path 为空时用默认位置；找不到文件时返回的错误里会写明去哪里找。这个操作只读，不会改动 MQTTX 的数据。
func (a *App) ReadMQTTXConnections(path string) ([]MQTTXConnection, string, error) {
	path, entries, err := readMQTTX(path)
	if err != nil {
		return nil, path, err
	}
	if len(entries) == 0 {
		return []MQTTXConnection{}, path, errors.New("MQTTX 的数据库里没有连接")
	}
	existing := a.store.List()
	out := make([]MQTTXConnection, 0, len(entries))
	for _, e := range entries {
		out = append(out, mqttxView(e, existing))
	}
	return out, path, nil
}

// ImportMQTTXConnections 把 MQTTX 里的连接导入 MsgClient，启用着的订阅原样带过来。
// path 是数据库的路径，为空时用默认位置；sourceIds 是要导入的连接编号，为空表示全部；withPasswords 为 true 时把密码也存进系统钥匙串。
// MsgClient 里已经有同名同地址的连接时不重复导入，只把它的订阅列表换成 MQTTX 里的，其余设置不动。
func (a *App) ImportMQTTXConnections(path string, sourceIds []string, withPasswords bool) (MQTTXImportResult, error) {
	var result MQTTXImportResult
	_, entries, err := readMQTTX(path)
	if err != nil {
		return result, err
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
	for _, e := range entries {
		src := e.conn
		id := src.text("id")
		if id == "" || (len(want) > 0 && !want[id]) || strings.TrimSpace(src.text("host")) == "" {
			continue
		}
		view := mqttxView(e, nil)
		if old, ok := a.findConnection(view.Name, view.Broker); ok {
			// 已经导入过：只同步订阅列表
			old.Subscriptions = view.Subscriptions
			if err := a.store.Put(old); err != nil {
				return result, err
			}
			result.Updated++
			continue
		}
		keepAlive := view.KeepAlive
		if keepAlive == 0 {
			keepAlive = 30
		}
		conn := Connection{
			ID: newID(6), Protocol: ProtocolMQTT, Name: view.Name,
			Icon:  "cloud",
			Color: defaultColor(result.Added),
			MQTT: MQTTConfig{
				Broker:    view.Broker,
				ClientID:  "", // 不照搬 MQTTX 的客户端标识，两个程序同时用同一个标识会互相把对方踢下线
				Username:  view.Username,
				Version:   view.Version,
				KeepAlive: keepAlive, CleanSession: view.CleanSession,
				TLS: view.TLS,
			},
			WS:            WSConfig{TLS: adapter.TLSConfig{}},
			Subscriptions: view.Subscriptions,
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
			if pw := src.text("password"); pw != "" {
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

// readMQTTX 读出 MQTTX 数据库里的全部连接、各自的订阅和遗嘱。path 为空时用默认位置。返回实际读取的路径。
func readMQTTX(path string) (string, []mqttxEntry, error) {
	if path == "" {
		path = DefaultMQTTXPath()
		if path == "" {
			return "", nil, errors.New("没有找到 MQTTX 的数据库，请点“选择文件”手动指定 MQTTX.db（默认在 %APPDATA%\\MQTTX 目录下）")
		}
	}
	db, err := sqlite.Open(path)
	if errors.Is(err, sqlite.ErrNotDatabase) {
		return path, nil, errors.New("这个文件不是 MQTTX 的数据库（它应该是一个 SQLite 数据库）")
	}
	if errors.Is(err, os.ErrNotExist) {
		return path, nil, errors.New("没有找到这个文件，请核对路径")
	}
	if err != nil {
		return path, nil, fmt.Errorf("读取 MQTTX 的数据库失败: %w", err)
	}
	defer db.Close()
	connNames, err := db.Columns("ConnectionEntity")
	if err != nil {
		return path, nil, errors.New("这个数据库里没有 MQTTX 的连接数据：它可能不是 MQTTX 的数据库，或者 MQTTX 的版本太老")
	}
	subNames, err := db.Columns("SubscriptionEntity")
	if err != nil {
		return path, nil, errors.New("这个数据库里没有 MQTTX 的订阅数据：它可能不是 MQTTX 的数据库，或者 MQTTX 的版本太老")
	}

	// 各列按名字找位置：MQTTX 各个版本会加列、调顺序，按下标取会错位
	connIndex := columnIndex(connNames)
	subIndex := columnIndex(subNames)

	// 订阅按所属连接的编号归拢。停用的订阅不带过来
	subs := make(map[string][]Subscription)
	seen := make(map[string]bool)
	err = db.Rows("SubscriptionEntity", func(_ int64, v []any) bool {
		r := mqttxConn{values: v, index: subIndex}
		topic := r.text("topic")
		key := r.text("connection_id") + "\x00" + topic
		if topic == "" || r.flag("disabled") || seen[key] {
			return true
		}
		seen[key] = true
		qos := r.num("qos")
		if qos < 0 || qos > 2 {
			qos = 0
		}
		owner := r.text("connection_id")
		subs[owner] = append(subs[owner], Subscription{Filter: topic, QoS: byte(qos)})
		return true
	})
	if err != nil {
		return path, nil, fmt.Errorf("读取 MQTTX 的订阅失败: %w", err)
	}

	// 遗嘱的主题按遗嘱的编号记下来，只为在导入窗口里说明一声
	wills := make(map[string]string)
	if willNames, err := db.Columns("WillEntity"); err == nil {
		willIndex := columnIndex(willNames)
		_ = db.Rows("WillEntity", func(_ int64, v []any) bool {
			r := mqttxConn{values: v, index: willIndex}
			wills[r.text("id")] = r.text("lastWillTopic")
			return true
		})
	}

	var out []mqttxEntry
	err = db.Rows("ConnectionEntity", func(_ int64, v []any) bool {
		c := mqttxConn{values: v, index: connIndex}
		out = append(out, mqttxEntry{
			conn: c,
			subs: subs[c.text("id")],
			will: wills[c.text("willId")],
		})
		return true
	})
	if err != nil {
		return path, nil, fmt.Errorf("读取 MQTTX 的连接失败: %w", err)
	}
	return path, out, nil
}

// columnIndex 把一张表的各个列名记成“列名到列的下标”的表，行里的值就按它取。
func columnIndex(cols []string) map[string]int {
	idx := make(map[string]int, len(cols))
	for i, c := range cols {
		idx[c] = i
	}
	return idx
}

// mqttxView 把 MQTTX 的一个连接整理成给界面看的样子。existing 是 MsgClient 里已有的连接，用来标出哪些已经导入过；可以为空。
func mqttxView(e mqttxEntry, existing []Connection) MQTTXConnection {
	c := e.conn
	version := "3.1.1"
	if strings.HasPrefix(c.text("mqttVersion"), "5") {
		version = "5"
	}
	item := MQTTXConnection{
		SourceID: c.text("id"), Name: strings.TrimSpace(c.text("name")), Broker: mqttxBroker(c),
		Username: c.text("username"), HasPassword: c.text("password") != "",
		Version: version, CleanSession: c.flag("clean"), KeepAlive: uint16(max(c.num("keepalive"), 0)),
		Subscriptions: append([]Subscription{}, e.subs...), Notes: []string{},
	}
	if item.Name == "" {
		item.Name = item.Broker
	}
	if c.flag("ssl") {
		item.TLS = adapter.TLSConfig{
			Insecure: !c.flag("rejectUnauthorized"),
			CAFile:   c.text("ca"), CertFile: c.text("cert"), KeyFile: c.text("key"),
		}
	}
	if e.will != "" {
		item.Notes = append(item.Notes, "遗嘱消息带不过来")
	}
	for _, x := range existing {
		if x.Name == item.Name && x.MQTT.Broker == item.Broker {
			item.Exists = true
			break
		}
	}
	return item
}

// mqttxBroker 把 MQTTX 保存的主机、端口、加密方式和 WebSocket 路径拼成 MsgClient 的地址写法。
func mqttxBroker(c mqttxConn) string {
	host := c.text("host")
	if host == "" {
		return ""
	}
	proto := strings.ToLower(c.text("protocol"))
	secure, websocket := c.flag("ssl"), false
	// MQTTX 的连接不分类型：填了 WebSocket 路径的就是经 WebSocket 传输的，加密与否看 ssl
	switch {
	case strings.Contains(proto, "wss"):
		secure, websocket = true, true
	case strings.Contains(proto, "ws"):
		websocket = true
	case strings.Contains(proto, "ssl") || strings.Contains(proto, "mqtts") || strings.Contains(proto, "secure"):
		secure = true
	}
	if path := c.text("path"); path != "" && path != "/" {
		websocket = true
	}
	scheme := "tcp"
	switch {
	case websocket && secure:
		scheme = "wss"
	case websocket:
		scheme = "ws"
	case secure:
		scheme = "ssl"
	}
	port := c.num("port")
	if port == 0 {
		switch {
		case websocket && secure:
			port = 443
		case websocket:
			port = 8083
		case secure:
			port = 8883
		default:
			port = 1883
		}
	}
	addr := scheme + "://" + net.JoinHostPort(host, strconv.Itoa(port))
	if path := c.text("path"); websocket && path != "" && path != "/" {
		addr += path
	}
	if url, _, err := mqtt.ParseBroker(addr); err == nil {
		return url
	}
	return addr
}
