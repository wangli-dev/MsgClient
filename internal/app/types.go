// Package app 是应用层：管理连接配置、会话（页签）、主题树查询、发送历史，以及导入导出。
// 它不依赖具体的桌面框架，需要桌面能力的地方通过 Host 接口由程序入口提供。
package app

import (
	"github.com/wangli-dev/MsgClient/internal/adapter"
	"github.com/wangli-dev/MsgClient/internal/core"
)

// 协议常量，对应 Connection.Protocol。
const (
	ProtocolMQTT = "mqtt" // MQTT，含经 WebSocket 传输
	ProtocolWS   = "ws"   // 通用 WebSocket 收发
)

// KV 是一对键值，用于请求头这类需要保持顺序、可以增删的列表。
type KV struct {
	Key   string `json:"key"`
	Value string `json:"value"`
}

// Subscription 是一条订阅。
type Subscription struct {
	Filter string `json:"filter"` // 主题过滤器
	QoS    byte   `json:"qos"`    // 期望的服务质量等级
}

// MQTTConfig 是 MQTT 连接的参数。
type MQTTConfig struct {
	Broker       string            `json:"broker"`       // 地址，可以带协议头 tcp、ssl、ws、wss
	ClientID     string            `json:"clientId"`     // 客户端标识，为空时自动生成
	Username     string            `json:"username"`     // 用户名
	Version      string            `json:"version"`      // "3.1.1" 或 "5"
	KeepAlive    uint16            `json:"keepAlive"`    // 心跳间隔，秒，0 表示用默认值
	CleanSession bool              `json:"cleanSession"` // 是否使用干净会话
	TLS          adapter.TLSConfig `json:"tls"`          // TLS 设置
	Headers      []KV              `json:"headers"`      // WebSocket 的额外请求头
}

// WSConfig 是通用 WebSocket 连接的参数。
type WSConfig struct {
	URL          string            `json:"url"`     // 地址，以 ws:// 或 wss:// 开头
	Headers      []KV              `json:"headers"` // 额外请求头
	Subprotocols []string          `json:"subprotocols"`
	TLS          adapter.TLSConfig `json:"tls"`
	Binary       bool              `json:"binary"` // 发送时默认按二进制帧
}

// TestRecord 是一次连接测试的结果摘要，显示在连接列表上。
type TestRecord struct {
	OK      bool   `json:"ok"`
	Message string `json:"message"`
	At      int64  `json:"at"`     // 测试时间，毫秒时间戳
	Millis  int64  `json:"millis"` // 总耗时，毫秒
}

// Connection 是一个保存下来的连接。
type Connection struct {
	ID            string             `json:"id"`
	Name          string             `json:"name"`
	Protocol      string             `json:"protocol"` // mqtt 或 ws
	Icon          string             `json:"icon"`     // 图标名
	Color         string             `json:"color"`    // 图标颜色，#RRGGBB
	MQTT          MQTTConfig         `json:"mqtt"`
	WS            WSConfig           `json:"ws"`
	Subscriptions []Subscription     `json:"subscriptions"` // 连接后自动订阅
	Store         core.StoreConfig   `json:"store"`         // 历史消息存储设置，零值表示用默认
	Filter        core.CaptureFilter `json:"filter"`        // 采集过滤条件
	HasPassword   bool               `json:"hasPassword"`   // 是否已保存密码，只读
	LatencyField  string             `json:"latencyField"`  // 载荷里哪个字段是发送时间，用来算延迟，例如 data.timestamp；为空不算
	Group         string             `json:"group"`         // 所属的自定义分组，为空表示没有分组
	LastTest      *TestRecord        `json:"lastTest,omitempty"`
}

// Settings 是全局设置。
type Settings struct {
	Theme         string           `json:"theme"`         // system、light 或 dark
	Language      string           `json:"language"`      // zh 或 en
	Store         core.StoreConfig `json:"store"`         // 新连接的默认存储设置
	HideSysTopics bool             `json:"hideSysTopics"` // 主题树里隐藏 $ 开头的系统主题
	UiRefreshMs   int              `json:"uiRefreshMs"`   // 界面刷新间隔，毫秒
	TreeStats     bool             `json:"treeStats"`     // 新打开的连接是否统计各主题的频率和数量
	Layout        Layout           `json:"layout"`        // 上次关闭时窗口和各个面板的大小
	ConnGrouping  string           `json:"connGrouping"`  // 连接列表的分组方式：none 不分组，type 按类型，custom 自定义分组
}

// Layout 是界面上各个部分的大小和位置。关闭程序时记下来，下次打开时恢复；为零值的项用默认值。
type Layout struct {
	WindowW   int  `json:"windowW"` // 窗口宽
	WindowH   int  `json:"windowH"` // 窗口高
	WindowX   int  `json:"windowX"` // 窗口左上角在屏幕上的位置
	WindowY   int  `json:"windowY"`
	Maximized bool `json:"maximized"` // 关闭时窗口是不是最大化着
	Sidebar   int  `json:"sidebar"`   // 连接列表的宽度
	Tree      int  `json:"tree"`      // 主题树的宽度
	Messages  int  `json:"messages"`  // 消息列表的宽度
	Publish   int  `json:"publish"`   // 发布表单展开时的高度
}

// DefaultSettings 返回默认的全局设置。
func DefaultSettings() Settings {
	return Settings{Theme: "system", Language: "zh", Store: core.DefaultStoreConfig(), HideSysTopics: false, UiRefreshMs: 250}
}

// Host 是应用层需要的桌面能力，由程序入口用桌面框架实现。
type Host interface {
	// Emit 向界面发一个事件。
	Emit(name string, data any)
	// SaveDialog 弹出保存文件对话框，返回用户选的路径；用户取消时返回空串。
	// pattern 是文件类型过滤，例如 *.json。
	SaveDialog(title, filename, pattern string) (string, error)
	// OpenDialog 弹出打开文件对话框，返回用户选的路径列表。
	OpenDialog(title string) ([]string, error)
	// ClipboardSetText 把文字放进剪贴板。
	ClipboardSetText(text string)
	// ClipboardText 取出剪贴板里的文字。剪贴板里不是文字或者读不到时返回 false。
	ClipboardText() (string, bool)
}
