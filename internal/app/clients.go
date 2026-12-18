package app

import (
	"fmt"
	"sort"
	"strings"

	"github.com/wangli-dev/MsgClient/internal/adapter/mqtt"
	"github.com/wangli-dev/MsgClient/internal/core"
)

// ClientInfo 是 Broker 上的一个客户端。本程序自己不在这一类里，见 SelfClient。
type ClientInfo struct {
	ID          string         `json:"id"`          // 客户端标识
	Username    string         `json:"username"`    // 用户名
	IP          string         `json:"ip"`          // 它的地址
	Port        int            `json:"port"`        // 它的端口
	ProtoVer    string         `json:"protoVer"`    // 协议版本，例如 3.1.1、5.0
	KeepAlive   int            `json:"keepalive"`   // 心跳间隔，秒
	ConnectedAt int64          `json:"connectedAt"` // 连上的时间，毫秒时间戳；不知道时为 0
	State       string         `json:"state"`       // connected：在线；disconnected：已断开
	Subs        []Subscription `json:"subs"`        // 它的订阅；只有管理接口能给出来，上下线事件里没有
	Node        string         `json:"node"`        // 它连在 Broker 的哪个节点上
	Source      string         `json:"source"`      // 信息从哪来：event 是上下线事件，api 是管理接口
}

// SelfClient 是本程序自己这个客户端的信息。
type SelfClient struct {
	ID             string         `json:"id"`             // 客户端标识
	Username       string         `json:"username"`       // 用户名
	Protocol       string         `json:"protocol"`       // 协议，例如 MQTT 5.0
	Address        string         `json:"address"`        // 连接的地址
	Local          string         `json:"local"`          // 本机这一端的地址
	KeepAlive      int            `json:"keepalive"`      // 心跳间隔，秒
	CleanSession   bool           `json:"cleanSession"`   // 是不是干净会话
	SessionPresent bool           `json:"sessionPresent"` // 服务器上是不是留着这个客户端上一次的会话
	AssignedID     bool           `json:"assignedId"`     // 客户端标识是不是服务器分配的
	ServerRef      string         `json:"serverRef"`      // 服务器在应答里附带的参考信息
	ConnectedAt    int64          `json:"connectedAt"`    // 最近一次连上的时间，毫秒时间戳
	State          string         `json:"state"`          // 会话状态
	Subs           []Subscription `json:"subs"`           // 这个连接保存的订阅

	// 下面几项是阿里云云消息队列 MQTT 的签名参数，只有阿里云的连接才有：连上去实际用的是哪一组。
	InstanceID  string `json:"instanceId"`  // 实例 ID
	GroupID     string `json:"groupId"`     // Group ID
	DeviceID    string `json:"deviceId"`    // 设备 ID，没填时客户端标识里用的是 svr
	AccessKeyID string `json:"accessKeyId"` // AccessKey ID
}

// ClientList 是客户端面板要的全部数据。
type ClientList struct {
	Self      SelfClient   `json:"self"`
	Clients   []ClientInfo `json:"clients"`   // Broker 上别的客户端
	Listening bool         `json:"listening"` // 是不是在监听上下线事件
	API       *BrokerAPI   `json:"api"`       // 管理接口的设置，没填过时为空
	HasSecret bool         `json:"hasSecret"` // 管理接口的密码是不是已经保存
}

// protocolLabel 返回一个连接的协议给人看的写法。
func protocolLabel(c Connection) string {
	if c.Protocol == ProtocolWS {
		return "WebSocket"
	}
	if c.Protocol == ProtocolKafka {
		return "Kafka"
	}
	if c.Protocol == ProtocolRedis {
		if c.Redis.Mode == "stream" {
			return "Redis 数据流"
		}
		return "Redis 发布订阅"
	}
	if c.Protocol == ProtocolRabbitMQ {
		return "RabbitMQ"
	}
	if c.Protocol == ProtocolRocketMQ {
		return "RocketMQ"
	}
	if c.Protocol == ProtocolAliyun {
		return "阿里云 MQTT"
	}
	if c.Protocol == ProtocolSerial {
		return "串口"
	}
	if c.Protocol == ProtocolModbus {
		if isRTU(c) {
			return "Modbus RTU"
		}
		return "Modbus TCP"
	}
	if c.MQTT.Version == "5" {
		return "MQTT 5.0"
	}
	return "MQTT 3.1.1"
}

// Clients 返回一个连接的客户端信息：本程序自己的，加上目前知道的别的客户端。
// 别的客户端来自两个渠道：监听上下线事件听来的，和从管理接口取回来的，见 ListenClientEvents 和 FetchClients。
func (a *App) Clients(id string) (ClientList, error) {
	s, err := a.session(id)
	if err != nil {
		return ClientList{}, err
	}
	s.mu.Lock()
	conn, state, upAt := s.conn, s.state, s.upAt
	s.mu.Unlock()
	// 订阅和管理接口的账号是连接开着的时候也能改的，改了只写进存储；会话手里那份是建立连接时的。
	// 这两项以存储里最新的为准，其余的（账号、心跳这些）连接期间不会变
	subs, api := conn.Subscriptions, conn.MQTT.API
	if latest, ok := a.store.Get(id); ok {
		subs, api = latest.Subscriptions, latest.MQTT.API
	}
	st := s.status()
	self := SelfClient{
		ID: st.ClientID, Username: connUsername(conn), Protocol: protocolLabel(conn), Address: connAddress(conn),
		Local: st.LocalAddr, KeepAlive: int(conn.MQTT.KeepAlive), CleanSession: conn.MQTT.CleanSession,
		SessionPresent: st.SessionPresent, AssignedID: st.AssignedID, ServerRef: st.ServerRef,
		State: state, Subs: append([]Subscription(nil), subs...),
	}
	if self.ID == "" {
		self.ID = conn.MQTT.ClientID
	}
	if a := conn.MQTT.Aliyun; a != nil {
		// 阿里云的连接把连上去实际用的那一组签名参数一起给出（2026-12-17 用户：aliyunmqtt 的状态展示不全）
		self.InstanceID, self.GroupID, self.AccessKeyID = a.InstanceID, a.GroupID, a.AccessKey
		self.DeviceID = a.DeviceID
		if a.GroupID != "" && a.DeviceID == "" {
			self.DeviceID = "svr"
		}
	}
	if !isMQTT(conn.Protocol) {
		// 通用 WebSocket 和 Kafka 没有这些概念（阿里云 MQTT 也是 MQTT，照常显示）
		self.KeepAlive, self.CleanSession, self.SessionPresent, self.AssignedID = 0, false, false, false
	}
	if !upAt.IsZero() {
		self.ConnectedAt = upAt.UnixMilli()
	}
	s.clientsMu.Lock()
	listening := s.clientEvents
	clients := make([]ClientInfo, 0, len(s.clients))
	for _, c := range s.clients {
		clients = append(clients, *c)
	}
	s.clientsMu.Unlock()
	sort.Slice(clients, func(i, j int) bool {
		// 在线的排前面，其余按客户端标识
		if (clients[i].State == "connected") != (clients[j].State == "connected") {
			return clients[i].State == "connected"
		}
		return clients[i].ID < clients[j].ID
	})
	list := ClientList{Self: self, Clients: clients, Listening: listening, API: api}
	if list.API != nil && list.API.Key != "" {
		list.HasSecret = a.store.APISecret(id) != ""
	}
	return list, nil
}

// connUsername 返回一个连接的账号。密码不在这里，也不发给界面以外的地方。
func connUsername(c Connection) string {
	switch c.Protocol {
	case ProtocolRedis:
		return c.Redis.Username
	case ProtocolRabbitMQ:
		return c.Rabbit.Username
	case ProtocolRocketMQ:
		return c.Rocket.AccessKey
	case ProtocolSerial, ProtocolModbus:
		// 串口和 Modbus 没有账号。从别的协议改过来时连接里可能还留着原来的用户名，不能当成这条连接的
		return ""
	}
	if a := c.MQTT.Aliyun; a != nil && a.AccessKey != "" && a.InstanceID != "" && c.HasPassword {
		// 阿里云签名鉴权的用户名是 Signature|AccessKey ID|实例 ID（写法在适配器里，见 mqtt.AliyunUsername）。
		// 没有 Secret 时适配器不会签名、用户名是空的，这里也不写
		return mqtt.AliyunUsername(a.AccessKey, a.InstanceID)
	}
	return c.MQTT.Username
}

// connAddress 返回一个连接的地址。
func connAddress(c Connection) string {
	if c.Protocol == ProtocolWS {
		return c.WS.URL
	}
	if c.Protocol == ProtocolKafka {
		return strings.Join(c.Kafka.Brokers, "、")
	}
	if c.Protocol == ProtocolRedis {
		return c.Redis.Address
	}
	if c.Protocol == ProtocolRabbitMQ {
		return c.Rabbit.URL
	}
	if c.Protocol == ProtocolRocketMQ {
		return strings.Join(c.Rocket.Namesrv, "、")
	}
	if c.Protocol == ProtocolSerial {
		return serialText(c)
	}
	if c.Protocol == ProtocolModbus {
		return modbusText(c)
	}
	return c.MQTT.Broker
}

// ListenClientEvents 打开或者关闭对一个连接的客户端上下线事件的监听。
// 打开时替用户订阅 $SYS/brokers/+/clients/+/connected 和 disconnected（保存的订阅已经覆盖它们时就不用再订），
// 之后有客户端连上或断开，客户端面板里就能看到。
// 这两个订阅只在这条连接上有效，不会记进连接的配置。Broker 不支持 $SYS 或者不允许订阅时会返回错误。
func (a *App) ListenClientEvents(id string, on bool) error {
	s, err := a.session(id)
	if err != nil {
		return err
	}
	if s.conn.Protocol != ProtocolMQTT {
		return fmt.Errorf("只有 MQTT 的 Broker 才有客户端上下线事件")
	}
	if !on {
		s.setClientEvents(false)
		if sess, ok := s.get(); ok {
			conn, _ := a.store.Get(id)
			changes, _, _ := s.syncSubs(sess, conn.Subscriptions, false)
			for _, ch := range changes {
				if isClientEventFilter(ch.Filter) {
					s.logTopic(LogClient, LogInfo, ch.Filter, ch.describe())
				}
			}
		}
		s.log(LogClient, LogInfo, "停止监听客户端上下线事件")
		return nil
	}
	sess, ok := s.get()
	if !ok {
		return fmt.Errorf("连接还没有建立")
	}
	conn, _ := a.store.Get(id)
	changes, _, err := s.syncSubs(sess, conn.Subscriptions, true)
	if err != nil {
		// 订不上：把刚替用户订上的那两个主题退掉，不留下一份不完整的监听
		_, _, _ = s.syncSubs(sess, conn.Subscriptions, false)
		s.log(LogClient, LogFault, "监听客户端上下线事件失败："+err.Error())
		return fmt.Errorf("Broker 不支持订阅客户端上下线事件: %w", err)
	}
	for _, ch := range changes {
		// 订上的不用逐条说；被保存着的订阅覆盖、没有再订的要说一声，不然看不出监听到底开没开
		if (isClientEventFilter(ch.Filter)) && ch.Action == "skipped" {
			s.logTopic(LogClient, LogInfo, ch.Filter, ch.describe())
		}
	}
	s.setClientEvents(true)
	s.log(LogClient, LogOK, "开始监听客户端上下线事件")
	return nil
}

// SetBrokerAPI 保存一个连接的管理接口设置。secret 是接口的密码，为空表示不改已经保存的密码。
// api 的 Key 清空并且 secret 也为空时，等于不再使用管理接口。
func (a *App) SetBrokerAPI(id string, api BrokerAPI, secret string) error {
	if _, ok := a.store.Get(id); !ok {
		return errNoConnection
	}
	api.URL, api.Key, api.Version = strings.TrimSpace(api.URL), strings.TrimSpace(api.Key), strings.TrimSpace(api.Version)
	switch api.Version {
	case "", "auto", "4", "5":
	default:
		return fmt.Errorf("管理接口的版本只能选自动、4 或 5")
	}
	if api.URL != "" {
		// 直接从浏览器里复制过来的控制台地址也能用：整理成接口的根地址再保存
		normalized, err := NormalizeBrokerAPIURL(api.URL)
		if err != nil {
			return err
		}
		api.URL = normalized
	}
	if api.Key == "" {
		// 没有账号就用不了接口，连同密码一起清掉
		return a.store.ClearBrokerAPI(id)
	}
	if secret != "" {
		if err := a.store.SetAPISecret(id, secret); err != nil {
			return err
		}
	}
	if a.store.APISecret(id) == "" {
		return fmt.Errorf("请填写管理接口的密码")
	}
	return a.store.SetBrokerAPI(id, api)
}

// forgetClients 丢掉一个会话记下的其他客户端。
func (s *session) forgetClients() {
	s.setClientEvents(false)
}

// recordTopics 把录制范围里的主题过滤器整理一遍：去掉首尾空白和空行。
func recordTopics(topics []string) []string {
	out := make([]string, 0, len(topics))
	for _, t := range topics {
		if t = strings.TrimSpace(t); t != "" {
			out = append(out, t)
		}
	}
	return out
}

// recordMatcher 生成判断“一条消息在不在录制范围内”的函数。filters 为空表示整个连接都录。
// 过滤器的写法和 MQTT 的主题过滤器一样：+ 匹配一级，# 在末尾匹配剩下的所有级。
func recordMatcher(filters []string) func(string) bool {
	if len(filters) == 0 {
		return nil
	}
	clean := recordTopics(filters)
	return func(topic string) bool {
		for _, f := range clean {
			if core.TopicMatch(f, topic) {
				return true
			}
		}
		return false
	}
}

// brokerHost 返回一个 MQTT 连接的主机名，地址写得不规范时返回空串。
func brokerHost(c Connection) string {
	_, host, err := mqtt.ParseBroker(c.MQTT.Broker)
	if err != nil {
		return ""
	}
	return host
}
