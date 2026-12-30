// Package app 是应用层：管理连接配置、会话（页签）、主题树查询、发送历史，以及导入导出。
// 它不依赖具体的桌面框架，需要桌面能力的地方通过 Host 接口由程序入口提供。
package app

import (
	"github.com/wangli-dev/MsgClient/internal/adapter"
	"github.com/wangli-dev/MsgClient/internal/core"
)

// 协议常量，对应 Connection.Protocol。
const (
	ProtocolMQTT     = "mqtt"     // MQTT，含经 WebSocket 传输
	ProtocolWS       = "ws"       // 通用 WebSocket 收发
	ProtocolKafka    = "kafka"    // Kafka：按消费组消费选定的主题
	ProtocolRedis    = "redis"    // Redis：订阅发布订阅的频道，或者读取数据流
	ProtocolRabbitMQ = "rabbitmq" // RabbitMQ：用临时队列绑定交换机，或者消费已有的队列
	ProtocolRocketMQ = "rocketmq" // RocketMQ：按消费组消费选定的主题
	ProtocolSerial   = "serial"   // 串口：把收到的字节按规则切成一帧一帧的消息
	ProtocolModbus   = "modbus"   // Modbus：按采集点轮询从站，也能往从站里写
	ProtocolAliyun   = "aliyun"   // 阿里云云消息队列 MQTT：按 AccessKey 签名鉴权，走 MQTT 5.0（2026-12-16 用户：单独做一个协议页面）
)

// isMQTT 判断一个协议是不是走 MQTT 的（含阿里云云消息队列 MQTT）。阿里云那一种只是在 MQTT 上多了一层
// AccessKey 签名鉴权，连接、订阅、发布都和 MQTT 一样，所以凡是“MQTT 才有”的能力（随时加订阅、退订后补回被覆盖的
// 订阅、显示心跳和干净会话）都要把它算上。日志追踪和管理接口（EMQX 的）不算，阿里云没有。
func isMQTT(protocol string) bool {
	return protocol == ProtocolMQTT || protocol == ProtocolAliyun
}

// defaultName 按协议给一个默认的连接名称：名称留空也能保存（2026-12-16 用户：没填名称不让保存，可以给一个默认名称）。
func defaultName(protocol string) string {
	switch protocol {
	case ProtocolAliyun:
		return "阿里云 MQTT"
	case ProtocolWS:
		return "WebSocket"
	case ProtocolKafka:
		return "Kafka"
	case ProtocolRedis:
		return "Redis"
	case ProtocolRabbitMQ:
		return "RabbitMQ"
	case ProtocolRocketMQ:
		return "RocketMQ"
	case ProtocolSerial:
		return "串口"
	case ProtocolModbus:
		return "Modbus"
	}
	return "MQTT"
}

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

// BrokerAPI 是 Broker 管理接口的设置，用来列出 Broker 上所有的客户端和它们的订阅。目前支持 EMQX。
// 接口的密码不在这里，和连接的密码一样存在系统钥匙串里。
type BrokerAPI struct {
	URL     string `json:"url"`     // 接口地址，为空时按连接地址推算
	Version string `json:"version"` // EMQX 的大版本：4、5，或者 auto 自动识别
	Key     string `json:"key"`     // 接口的账号。EMQX 5 是 API Key，EMQX 4 是控制台的用户名
}

// MQTTConfig 是 MQTT 连接的参数。
type MQTTConfig struct {
	Broker       string            `json:"broker"`              // 地址，可以带协议头 tcp、ssl、ws、wss
	ClientID     string            `json:"clientId"`            // 客户端标识，为空时自动生成
	Username     string            `json:"username"`            // 用户名
	Version      string            `json:"version"`             // "3.1.1" 或 "5"
	KeepAlive    uint16            `json:"keepAlive"`           // 心跳间隔，秒，0 表示用默认值
	CleanSession bool              `json:"cleanSession"`        // 是否使用干净会话
	TLS          adapter.TLSConfig `json:"tls"`                 // TLS 设置
	Headers      []KV              `json:"headers"`             // WebSocket 的额外请求头
	API          *BrokerAPI        `json:"brokerApi,omitempty"` // 管理接口的设置，没填过时没有这一项
	// 阿里云云消息队列 MQTT 的签名鉴权（2026-12-16 用户：有阿里云的连接信息，工具连不上）。
	// 填了 AK 和 SK 就由程序按阿里云的新版（Token 模式）规则算用户名和密码，界面上不用手算：
	// 用户名 = Signature|AccessKey|实例ID，密码 = Base64(HMAC-SHA1(SecretKey, 完整 clientId))，
	// 完整 clientId 要写成 GroupID@@@设备ID。AccessKey Secret 存在系统钥匙串里，这里只有 ID。
	Aliyun *AliyunAuth `json:"aliyun,omitempty"`
}

// AliyunAuth 是阿里云 MQTT 的签名参数。AK/SK 一起填才生效；SK 不在配置里（钥匙串）。
type AliyunAuth struct {
	AccessKey  string `json:"accessKey"`  // AccessKey ID
	InstanceID string `json:"instanceId"` // 实例 ID，例如 post-cn-xxx
	GroupID    string `json:"groupId"`    // 服务端自己的 GroupID，例如 GID_xxx
	DeviceID   string `json:"deviceId"`   // 设备 ID（clientId 里 @@@ 后面那一段），例如 svr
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

// KafkaConfig 是 Kafka 连接的参数。密码和别的协议一样，存在系统钥匙串里，这里不出现。
type KafkaConfig struct {
	Brokers   []string           `json:"brokers"`   // 种子地址，host:port；只写主机名时默认端口 9092
	Secure    bool               `json:"secure"`    // 是不是加密连接
	TLS       *adapter.TLSConfig `json:"tls"`       // 加密连接的证书设置
	Username  string             `json:"username"`  // SASL 的账号，为空表示不认证
	Mechanism string             `json:"mechanism"` // SASL 的方式：PLAIN、SCRAM-SHA-256、SCRAM-SHA-512
	Group     string             `json:"group"`     // 消费组，为空时每次打开自动生成一个新的
	Start     string             `json:"start"`     // 这个消费组还没有已提交位点时从哪里开始：end 最新（默认），start 最早
	Topics    []string           `json:"topics"`    // 要消费的主题
}

// KafkaTopic 是 Broker 上的一个主题，给界面挑选要消费的主题用。
type KafkaTopic struct {
	Name       string `json:"name"`
	Partitions int32  `json:"partitions"` // 分区数
}

// RedisConfig 是 Redis 连接的参数。密码存在系统钥匙串里，这里不出现。
type RedisConfig struct {
	Address  string             `json:"address"`  // 地址，host:port；只写主机名时默认端口 6379；也可以写 redis://host:port/库编号
	DB       int                `json:"db"`       // 库的编号；地址里写了库编号时以地址为准
	Secure   bool               `json:"secure"`   // 是不是加密连接
	Mode     string             `json:"mode"`     // pubsub：订阅频道（默认）；stream：读取数据流
	Start    string             `json:"start"`    // 数据流从哪里开始读：end 只读订阅之后新写入的（默认），start 从头读
	Sep      string             `json:"sep"`      // 频道名、数据流名里的层级分隔符，界面上换成 / 分级显示；默认 :
	Username string             `json:"username"` // 用户名，可为空
	TLS      *adapter.TLSConfig `json:"tls"`      // 加密连接的证书设置
}

// RabbitConfig 是 RabbitMQ 连接的参数。密码存在系统钥匙串里，这里不出现。
type RabbitConfig struct {
	URL       string             `json:"url"`       // 地址，amqp://host:5672 或 amqps://host:5671；只写 host:5672 时按 amqp 算
	Vhost     string             `json:"vhost"`     // 虚拟主机；为空时用地址路径里的，再没有就是默认的 /
	Sep       string             `json:"sep"`       // 路由键里的层级分隔符，界面上换成 / 分级显示；默认 .
	ManageURL string             `json:"manageUrl"` // 管理插件的地址，列出队列和交换机时用；为空时按主机和 15672 端口推算
	Username  string             `json:"username"`  // 账号
	TLS       *adapter.TLSConfig `json:"tls"`       // 加密连接（amqps）的证书设置
}

// RocketConfig 是 RocketMQ 连接的参数。ACL 的 SecretKey 和别的协议的密码一样存在系统钥匙串里，这里不出现。
type RocketConfig struct {
	Namesrv   []string `json:"namesrv"`   // NameServer 的地址，host:9876；只写主机名时默认端口 9876
	Group     string   `json:"group"`     // 消费组，为空时每次打开自动生成一个新的
	Start     string   `json:"start"`     // 消费组还没有位点时从哪里开始：start 从最早的消息读起，其余（默认）只看建连之后到达的
	Topics    []string `json:"topics"`    // 要消费的主题，每一项写成 主题 或者 主题/标签
	AccessKey string   `json:"accessKey"` // ACL 的 AccessKey，为空表示不认证
}

// SerialConfig 是串口连接的参数。为 0 或者空的项按默认值算。
type SerialConfig struct {
	Port      string `json:"port"`      // 串口名，例如 COM3
	Baud      int    `json:"baud"`      // 波特率，0 当作 115200
	DataBits  int    `json:"dataBits"`  // 数据位 5 到 8，0 当作 8
	Parity    string `json:"parity"`    // 校验位：N 不校验（默认）、E 偶校验、O 奇校验
	StopBits  int    `json:"stopBits"`  // 停止位，1（默认）或 2
	Frame     string `json:"frame"`     // 分帧方式：idle 按空闲时间（默认）、delimiter 按分隔符、length 定长
	Delimiter string `json:"delimiter"` // 分隔符的十六进制写法，例如 0D0A；按分隔符分帧时用
	IdleMs    int    `json:"idleMs"`    // 空闲多少毫秒算一帧结束，0 当作 30
	Length    int    `json:"length"`    // 定长分帧时每帧的字节数
}

// ModbusPoint 是 Modbus 的一个采集点：从哪个从站的哪张表、哪个地址开始读，读几个什么类型的值，多久读一次。
// Count 和 IntervalMs 为 0 时当作 1 和 1000。
type ModbusPoint struct {
	Name       string `json:"name"`       // 名字，只用来在界面上区分，可以为空
	Unit       int    `json:"unit"`       // 从站地址，0 到 247
	Table      string `json:"table"`      // 读哪张表：holding 保持寄存器、input 输入寄存器、coil 线圈、discrete 离散输入
	Address    int    `json:"address"`    // 起始地址，0 到 65535，十进制
	Type       string `json:"type"`       // 寄存器每个值的类型：u16（默认）、s16、u32、s32、f32；线圈和离散量留空
	Count      int    `json:"count"`      // 读几个值，0 当作 1；32 位的类型每个值占 2 个寄存器
	IntervalMs int    `json:"intervalMs"` // 多久读一次，毫秒；0 当作 1000，最小 100
}

// ModbusConfig 是 Modbus 连接的参数。
type ModbusConfig struct {
	Mode    string        `json:"mode"`    // tcp（默认）走网线，Modbus TCP；rtu 走串口，Modbus RTU
	Address string        `json:"address"` // tcp：从站的地址，主机:端口，端口省略时是 502
	Serial  SerialConfig  `json:"serial"`  // rtu：用的串口和参数。只看串口名、波特率、数据位、校验位、停止位，波特率没填时是 9600
	Timeout int           `json:"timeout"` // 等从站应答的时间，毫秒，0 当作 1000
	Points  []ModbusPoint `json:"points"`  // 采集点，至少一个
}

// Connection 是一条连接的配置。
type Connection struct {
	ID            string           `json:"id"`
	Name          string           `json:"name"`
	Protocol      string           `json:"protocol"` // mqtt、aliyun、ws、kafka、redis、rabbitmq、rocketmq、serial 或 modbus
	Icon          string           `json:"icon"`     // 图标名
	Color         string           `json:"color"`    // 图标颜色，#RRGGBB
	MQTT          MQTTConfig       `json:"mqtt"`
	WS            WSConfig         `json:"ws"`
	Kafka         KafkaConfig      `json:"kafka"`
	Redis         RedisConfig      `json:"redis"`
	Rabbit        RabbitConfig     `json:"rabbitmq"`
	Rocket        RocketConfig     `json:"rocketmq"`
	Serial        SerialConfig     `json:"serial"`
	Modbus        ModbusConfig     `json:"modbus"`
	Subscriptions []Subscription   `json:"subscriptions"` // 连接后自动订阅
	Store         core.StoreConfig `json:"store"`         // 历史消息存储设置，零值表示用默认
	// KeepHistory 是“把收到的消息保存到本地”：开着时收到的消息写进数据目录，下次打开这条连接自动加载回来。
	// 为空表示还没有存过这一项，按关着算（2026-12-11 用户：本地保存默认关闭；旧配置里的在加载时一次性清掉）。
	KeepHistory *bool               `json:"keepHistory,omitempty"`
	Filter      core.CaptureFilter  `json:"filter"`      // 采集过滤条件
	HasPassword bool                `json:"hasPassword"` // 是否已保存密码，只读
	Group       string              `json:"group"`       // 所属的自定义分组，为空表示没有分组
	Pins        []string            `json:"pins"`        // 收藏的主题，显示在主题树的最上面
	Mappings    []core.FieldMapping `json:"mappings"`    // 旧版本跟着连接保存的字段翻译规则。现在规则都在全局的规范库里，这一项只在把旧规则收进规范库时读（见 absorbLegacyRules），不再往里写
	// Specs 是这条连接用哪几份翻译规范的编号。规范是全局的、按主题匹配：不含 SpecAll、也不是空的时只用列出来的这几份；
	// 空的或者含 SpecAll（“全部”）时规范库里的每一份都生效；只含 SpecNone 时一份都不用
	Specs    []string    `json:"specs,omitempty"`
	LastTest *TestRecord `json:"lastTest,omitempty"`
}

// Highlight 是详情里的一条高亮规则：内容里出现 Text 的地方用 Color 着色，方便在一大段内容里一眼找到。
type Highlight struct {
	Text       string `json:"text"`       // 要找的文字
	IgnoreCase bool   `json:"ignoreCase"` // 不区分英文字母的大小写
	Color      string `json:"color"`      // 着色的类名，是 HighlightColorList 里的一个
}

// HighlightColorList 是高亮规则能选的颜色。都是蓝、青、靛这一族的冷色，和界面其它地方的用色一致。
var HighlightColorList = []string{"blue", "cyan", "teal", "indigo", "violet", "sky"}

// HighlightColors 是 HighlightColorList 的集合，用来核对设置里填的颜色。
var HighlightColors = func() map[string]bool {
	m := make(map[string]bool, len(HighlightColorList))
	for _, c := range HighlightColorList {
		m[c] = true
	}
	return m
}()

// Settings 是全局设置。
type Settings struct {
	Theme           string           `json:"theme"`                // system、light 或 dark
	Language        string           `json:"language"`             // zh 或 en
	Store           core.StoreConfig `json:"store"`                // 新连接的默认存储设置
	HideSysTopics   bool             `json:"hideSysTopics"`        // 主题树里隐藏 $ 开头的系统主题
	UiRefreshMs     int              `json:"uiRefreshMs"`          // 界面刷新间隔，毫秒
	HwAccel         *bool            `json:"hwAccel"`              // 界面要不要用显卡画（硬件加速渲染）。没设置过时按平台取默认，见 App.HardwareAccel；改了要重新打开程序才生效（2026-12-14 用户：启动就占 200MB）
	MemLimit        *int             `json:"memLimit"`             // 界面各进程（WebView2）的内存上限，单位 MB：超过它、而且用户有一阵没操作时自动重载界面（打开的页签和选中的主题会恢复）。没设置过是 mem.go 里的默认值，0 是不自动重载（2026-12-14 用户）
	BgMode          string           `json:"bgMode,omitempty"`     // 窗口在后台（没有焦点）时界面怎么刷新：留空（默认）放慢刷新、离开 5 分钟后暂停；pause 一切到别的窗口就暂停。后台自动优化内存开着时才起作用（2026-12-15 用户：页面不聚焦时不处理前端渲染）
	BgOptimize      *bool            `json:"bgOptimize"`           // 窗口在后台（没有焦点）时自动优化内存：界面放慢/停掉定时刷新，后台里界面内存超过上限时直接重载。没设置过是开
	TreeCounts      bool             `json:"treeCounts"`           // 新打开的连接是否显示各主题的消息数
	TreeTopicCounts bool             `json:"treeTopicCounts"`      // 主题树的消息数里是否带上主题个数（紧凑模式显示成“(N topic, M msg)”）。默认关着（2026-12-30 用户：主题数给个开关，默认关闭）
	TreeDotFlash    bool             `json:"treeDotFlash"`         // 主题树有新消息时在数量旁边闪一下小圆点（不闪数字）。默认开着，做成开关（2026-12-30 用户）
	TreeRates       bool             `json:"treeRates"`            // 新打开的连接是否统计各主题的频率
	TreeLast        bool             `json:"treeLast"`             // 主题树的每一行下面是否显示名下最新的一条消息。默认关着，关着时一行只有一个主题
	TreeTopicNames  bool             `json:"treeTopicNames"`       // 主题树里是否在主题后面显示中文名（来自翻译规范的 topic 翻译）。默认关着：名字只对起了名字的主题有用，开着时整棵树每行都多一段（2026-12-15 用户：主题树中的主题翻译需要开关，默认关闭）
	DetailDepth     int              `json:"detailDepth"`          // 消息详情里的 JSON 默认展开到第几层，更深的层不格式化
	DetailLinesOff  bool             `json:"detailLinesOff"`       // 消息详情的格式化视图里不显示行号。行号默认是显示的，所以这一项记“不显示”
	DetailZebra     bool             `json:"detailZebra"`          // 消息详情的格式化视图里是否隔行加深底色
	DetailTs        bool             `json:"detailTs"`             // 消息详情里把时间戳换成年月日时分秒：秒、毫秒、微秒、纳秒的数字，以及常见写法的时间字符串
	DetailTransOn   bool             `json:"detailTransOn"`        // 消息详情的格式化视图里显示实时翻译（每行内容后面跟着中文名和含义）。默认关着：每条消息都要解析一遍内容并逐行生成翻译，消息量大时多占 CPU 和内存，用户想用再打开（2026-12-12 用户）
	TransStyle      string           `json:"transStyle,omitempty"` // 实时翻译的样式（2026-12-15 用户：翻译可选、翻译样式优化）：line 每行后面的注释（默认）、tag 只在有翻译的行后面跟一个小标签（悬停看全部）
	Highlights      []Highlight      `json:"highlights"`           // 消息详情里要着色高亮的文字
	// 消息列表的显示方式
	MsgDesc    bool  `json:"msgDesc"`    // 最新的排在最上面（时间倒序）；关着时最新的在下面
	MsgContent bool  `json:"msgContent"` // 每一行是否显示消息内容
	MsgTopic   bool  `json:"msgTopic"`   // 每一行是否标出主题。选的是父主题、或者不显示内容时一定要标，不看这一项
	MsgGap     *bool `json:"msgGap"`     // 消息列表里是否显示和同一个主题上一条消息的间隔。指针是为了区分“没填”（显示）和“填了 false”（不显示），旧配置里没有这一项

	// 消息列表的字段显示。列表一行能拆出来的“字段”有两类：界面上画的那些格子（时间、间隔、主题、标签、摘要、翻译），
	// 以及内容是 JSON 时里面的字段。Fields 记界面上不显示哪些，Pick/Hide 记内容只展示或者要排除哪些（mode 是 pick 时只显示 Pick 里的，
	// mode 是 hide 时把 Hide 里的去掉），都是字段路径的列表，例如 BatteryInfo.cellTemp。
	MsgFields      []string `json:"msgFields"`                // 界面上不显示的字段：time、gap、topic、tags、digest、trans 的一个子集
	MsgPickMode    string   `json:"msgPickMode"`              // 内容字段是否过滤：off 不过滤（默认）、pick 过滤（只显示 MsgPick 里的字段，再排除 MsgPickExclude 里的字段）
	MsgPick        []string `json:"msgPick"`                  // 只显示的字段路径（为空表示不限制显示哪些字段）
	MsgPickExclude []string `json:"msgPickExclude,omitempty"` // 排除的字段路径（在只显示的结果里再去掉）
	// 内容字段的过滤按“连接 + 主题”另外记一份（2026-12-12 用户：加了要自动保存，下次打开这条连接还看得到）。上面两项是没记过的主题用的默认值
	MsgRules     []MsgFieldRule `json:"msgRules,omitempty"`
	MsgFont      int            `json:"msgFont"`      // 消息列表的字号，磅
	MsgLen       int            `json:"msgLen"`       // 旧的内容长度设置，保留读取，不再使用
	MsgLines     int            `json:"msgLines"`     // 每一行显示几行内容；0 表示全部（最多列出的预览文字）
	MsgZebra     *bool          `json:"msgZebra"`     // 消息列表是否隔行铺底色。指针区分“没填”（铺）和“填了 false”（不铺），旧配置里没有这一项（2026-12-13 用户：斑马纹开关）
	MsgHover     bool           `json:"msgHover"`     // 鼠标停在一行上时是否浮出完整内容
	Layout       Layout         `json:"layout"`       // 上次关闭时窗口和各个面板的大小
	ConnGrouping string         `json:"connGrouping"` // 连接列表的分组方式：none 不分组，type 按类型，custom 自定义分组
	Density      string         `json:"density"`      // 布局密度：cozy 宽松（默认），compact 紧凑（行更矮、字和留白更小，一屏放下更多内容）
	UiFont       string         `json:"uiFont"`       // 界面正文的字体：default 系统默认、yahei 微软雅黑、simhei 黑体、kai 楷体，或直接填一个字体名
	UiFontSize   int            `json:"uiFontSize"`   // 界面正文的基准字号，13～20 磅；样式表里所有文字都按它等比缩放
	Palette      string         `json:"palette"`      // 配色主题：只换强调色和主题树的层级色，底色、文字色不变。blue 靛蓝（默认）、teal 青碧、violet 紫罗兰、green 松绿
	AutoUpdate   *bool          `json:"autoUpdate"`   // 启动后和之后每隔几小时自动检查新版本，有新版本时在右上角提示。没设置过是开
	UpdateSkip   string         `json:"updateSkip"`   // 界面上点了“忽略此版本”记下的版本号，这个版本不再提示；出了更新的版本会重新提示
	LogDays      int            `json:"logDays"`      // 日志保留最近多少天（默认 7）：操作日志和收发消息日志按天存在数据目录的 logs 里，更早的自动删掉（2026-12-28 用户）
	LogMaxMB     int            `json:"logMaxMB"`     // 日志总大小上限（MB，0 表示不限）：超过后从最旧的日志文件开始删（2026-12-29 用户：日志要支持天数和总大小上限）
}

// MsgFieldRule 是消息列表里“内容里的字段”的一条过滤规则：mode 是 pick 时按 Paths（只显示）和 Exclude（排除）
// 两个清单一起过滤（只显示留空表示不限制，排除再从结果里去掉；两者可以同时用）；off 是明确不过滤。
// 规则是全局的（2026-12-14 用户：一处添加，所有连接都能用），按主题匹配：Topic 是主题范围，写法同订阅的过滤器（+、#），
// 留空表示所有主题；Protocol 限定协议，留空表示不限。一个主题匹配上几条时用最具体的那条（见前端 FieldsDialog.tsx 的 ruleForTopic）。
// off 是明确不过滤：盖住范围更宽的规则和全局默认值。改了立刻存盘。
type MsgFieldRule struct {
	Conn     string   `json:"conn,omitempty"`     // 旧版本按连接记规则时留下的连接编号。读到就清掉，规则现在是全局的
	Topic    string   `json:"topic"`              // 主题范围，可以写通配符；空串表示所有主题
	Protocol string   `json:"protocol,omitempty"` // 协议（mqtt、ws…），空串表示不限
	Mode     string   `json:"mode"`               // pick（过滤字段）或 off（不过滤）；旧配置的 hide 读入时迁成 pick + Exclude
	Paths    []string `json:"paths,omitempty"`    // 只显示的字段路径（为空表示不限制）
	Exclude  []string `json:"exclude,omitempty"`  // 排除的字段路径
}

// Layout 是界面上各个部分的大小和位置。关闭程序时记下来，下次打开时恢复；为零值的项用默认值。
// 抽屉关没关也记在这里：默认开着的抽屉记“关着”，默认关着的记“开着”，这样从没记过的旧配置读出来就是默认的样子。
type Layout struct {
	WindowW       int    `json:"windowW"` // 窗口宽
	WindowH       int    `json:"windowH"` // 窗口高
	WindowX       int    `json:"windowX"` // 窗口左上角在屏幕上的位置
	WindowY       int    `json:"windowY"`
	Maximized     bool   `json:"maximized"`     // 关闭时窗口是不是最大化着
	MaxCenterX    int    `json:"maxCenterX"`    // 上次最大化时窗口中心所在的点，横坐标；下次打开时窗口开在这个点所在的屏幕上。没记过时为 0
	MaxCenterY    int    `json:"maxCenterY"`    // 同上，纵坐标
	Sidebar       int    `json:"sidebar"`       // 连接抽屉的宽度
	Tree          int    `json:"tree"`          // 主题抽屉的宽度
	Messages      int    `json:"messages"`      // 消息抽屉的宽度
	Publish       int    `json:"publish"`       // 发布抽屉展开时的高度
	ConnClosed    bool   `json:"connClosed"`    // 连接抽屉是不是关着的
	TreeClosed    bool   `json:"treeClosed"`    // 主题抽屉是不是关着的
	MessagesOpen  bool   `json:"messagesOpen"`  // 消息抽屉是不是开着的。它耗性能，默认关着，所以这一项记“开着”而不是“关着”
	DetailClosed  bool   `json:"detailClosed"`  // 右边一列（详情、统计、客户端、录制、日志）是不是关着的
	PublishClosed bool   `json:"publishClosed"` // 发布抽屉是不是关着的
	Pane          string `json:"pane"`          // 右边一列最后显示的是哪一页：detail、stats、clients、record、log；为空按 detail
}

// boolPtr 返回一个指向 b 的指针。设置里几个旧版没有的开关用指针存：nil 表示旧配置里没有这一项，按显示算。
func boolPtr(b bool) *bool {
	return &b
}

// intPtr 返回一个整数的指针（设置里用指针区分“没填”和“填了 0”）。
func intPtr(n int) *int {
	return &n
}

// DefaultSettings 返回默认的全局设置。
func DefaultSettings() Settings {
	return Settings{
		Theme: "system", Language: "zh", Store: core.DefaultStoreConfig(), HideSysTopics: false, UiRefreshMs: 250,
		// 各主题的消息数本来就有，显示出来不额外花力气；频率要每秒扫一遍活跃节点，默认关着
		TreeCounts: true, TreeTopicCounts: false, TreeDotFlash: true, TreeRates: false, TreeLast: false, TreeTopicNames: false, DetailDepth: 3,
		// 消息列表默认最新的在上面、显示内容、标出主题；悬浮卡片也开着，嫌它挡东西可以在消息抽屉里关掉。
		// 桌面端的缩略内容最多留 240 个字符，所以内容的长度最多也设到 240
		MsgDesc: true, MsgContent: true, MsgTopic: true, MsgFont: 13, MsgLen: 120, MsgLines: 2, MsgHover: true, MsgGap: boolPtr(true),
		// 界面字号默认 14 磅。不写进默认值的话新数据目录第一次存盘是 0，前端按它算出来 --font-scale 是 0，整个界面的文字都没了
		UiFontSize: 14,
		Highlights: []Highlight{},
		Density:    "cozy",
		Palette:    "blue",
		LogDays:    defaultLogDays,
	}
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
	// PickDirectory 弹出选择文件夹对话框，返回用户选的目录；用户取消时返回空串。
	PickDirectory(title string) (string, error)
	// ClipboardSetText 把文字放进剪贴板。
	ClipboardSetText(text string)
	// ClipboardText 取出剪贴板里的文字。剪贴板里不是文字或者读不到时返回 false。
	ClipboardText() (string, bool)
	// ShowInFolder 在系统的文件管理器里打开 path 所在的文件夹。
	ShowInFolder(path string) error
	// OpenURL 用系统默认的浏览器打开一个网址。
	OpenURL(url string) error
	// Quit 退出程序。更新功能装好新版本后用它关掉自己，让新的进程接上。
	Quit()
}

// HeadlessHost 是不带界面的运行方式（命令行的 record 子命令）在 Host 之外实现的标记：
// 这种进程不查新版本，也不开 AI 助手的工具服务。
type HeadlessHost interface {
	Headless() bool
}
