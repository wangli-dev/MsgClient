package app

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/wangli-dev/MsgClient/internal/adapter"
	"github.com/wangli-dev/MsgClient/internal/adapter/modbus"
	"github.com/wangli-dev/MsgClient/internal/adapter/rabbitmq"
	"github.com/wangli-dev/MsgClient/internal/adapter/redis"
	"github.com/wangli-dev/MsgClient/internal/adapter/rocketmq"
	"github.com/wangli-dev/MsgClient/internal/adapter/serial"
	"github.com/wangli-dev/MsgClient/internal/core"
)

// 这里把 Redis、RabbitMQ、RocketMQ、串口、Modbus 接进应用层：连接参数的换算和检查、连接测试、列出服务器上的目标。
// 前三个协议的密码从系统钥匙串里取出来，由调用方传进来；串口和 Modbus 没有账号密码。

// redisConfig 把连接里的 Redis 参数整理成适配器要的形式。password 是从钥匙串里取出来的密码。
func redisConfig(c Connection, password string) (redis.Config, error) {
	r := c.Redis
	addr, dbInAddr, err := redis.ParseAddr(r.Address)
	if err != nil {
		return redis.Config{}, err
	}
	db := r.DB
	if dbInAddr > 0 {
		// 地址里写了库编号的，以地址为准
		db = dbInAddr
	}
	// 没勾“加密”就不加密；勾了但没填证书设置时用系统默认设置
	var tls *adapter.TLSConfig
	if r.Secure {
		tls = r.TLS
		if tls == nil {
			tls = &adapter.TLSConfig{}
		}
	}
	return redis.Config{
		Addr: addr, Username: r.Username, Password: []byte(password), DB: db,
		Mode: r.Mode, Start: r.Start, Sep: r.Sep, TLS: tls,
	}, nil
}

// rabbitConfig 把连接里的 RabbitMQ 参数整理成适配器要的形式。password 是从钥匙串里取出来的密码。
func rabbitConfig(c Connection, password string) (rabbitmq.Config, error) {
	b := c.Rabbit
	url, err := rabbitmq.ParseURL(b.URL, b.Vhost)
	if err != nil {
		return rabbitmq.Config{}, err
	}
	// 层级分隔符默认不转换：交换机的名字里常带点（amq.topic），路由键里的点如果也换成 /，
	// 从主题树上拿一个分支去订阅时就分不清哪一段是交换机了。想要路由键按点分级显示的，自己在连接里选“.”
	sep := b.Sep
	if sep == "" {
		sep = "/"
	}
	return rabbitmq.Config{
		URL: url, Vhost: b.Vhost, Username: b.Username, Password: []byte(password),
		TLS: b.TLS, ManageURL: b.ManageURL, Sep: sep,
	}, nil
}

// rocketConfig 把连接里的 RocketMQ 参数整理成适配器要的形式。password 是从钥匙串里取出来的 ACL SecretKey。
func rocketConfig(c Connection, password string) rocketmq.Config {
	r := c.Rocket
	return rocketmq.Config{
		Namesrv: r.Namesrv, Topics: r.Topics, Group: r.Group, Start: r.Start,
		AccessKey: r.AccessKey, SecretKey: []byte(password),
	}
}

// serialOf 把一组串口参数整理成适配器要的形式。为 0 或者空的项由适配器按默认值处理。
func serialOf(s SerialConfig) serial.Config {
	return serial.Config{
		Port: s.Port, Baud: s.Baud, DataBits: s.DataBits, Parity: s.Parity, StopBits: s.StopBits,
		Frame: s.Frame, Delimiter: s.Delimiter, IdleMs: s.IdleMs, Length: s.Length,
	}
}

// serialConfig 把串口连接里的参数整理成适配器要的形式。
func serialConfig(c Connection) serial.Config {
	return serialOf(c.Serial)
}

// serialText 把串口连接的参数写成一行，例如 COM3 115200 8N1，显示在连接列表和页签上。
func serialText(c Connection) string {
	return serial.Describe(serialConfig(c))
}

// SerialPorts 列出这台电脑上的串口，给连接编辑窗口挑选用。
func (a *App) SerialPorts() []string {
	return serial.Ports()
}

// modbusConfig 把连接里的 Modbus 参数整理成适配器要的形式。从站地址、寄存器地址、个数的范围由 checkModbus 核对。
func modbusConfig(c Connection) modbus.Config {
	m := c.Modbus
	rtu := serialOf(m.Serial)
	cfg := modbus.Config{
		Mode: m.Mode, Address: m.Address, Timeout: time.Duration(m.Timeout) * time.Millisecond,
		RtuAddress: rtu.Port, BaudRate: rtu.Baud, DataBits: rtu.DataBits, Parity: rtu.Parity, StopBits: rtu.StopBits,
		Points: make([]modbus.Point, 0, len(m.Points)),
	}
	for _, p := range m.Points {
		cfg.Points = append(cfg.Points, modbus.Point{
			Name: p.Name, Unit: uint8(p.Unit), Table: p.Table, Address: uint16(p.Address), Type: p.Type, Count: uint16(p.Count), IntervalMs: p.IntervalMs,
		})
	}
	return cfg
}

// isRTU 判断一条 Modbus 连接是不是走串口的 RTU 方式。
func isRTU(c Connection) bool {
	return c.Modbus.Mode == modbus.ModeRTU
}

// modbusText 把 Modbus 连接的地址写成一行，显示在连接列表和页签上：TCP 是地址，RTU 是串口参数，例如 COM3 9600 8E1。
func modbusText(c Connection) string {
	if !isRTU(c) {
		return strings.TrimSpace(c.Modbus.Address)
	}
	// RTU 的波特率没填时是 9600，不是串口连接默认的 115200
	rtu := serialOf(c.Modbus.Serial)
	if rtu.Baud <= 0 {
		rtu.Baud = modbus.DefaultRtuBaud
	}
	return serial.Describe(rtu)
}

// checkModbusValues 核对界面上填的数值：等从站应答的时间，以及每个采集点的从站地址、寄存器地址、个数有没有超出范围。
// 这几项换成适配器用的定长整数时超了会被悄悄截掉，所以换算之前先查一遍。测试连接和保存之前都要过这一道。
func checkModbusValues(c Connection) error {
	if c.Modbus.Timeout < 0 {
		return errors.New("等从站应答的时间不能是负数")
	}
	for i, p := range c.Modbus.Points {
		what := fmt.Sprintf("第 %d 个采集点", i+1)
		if p.Name != "" {
			what += "（" + p.Name + "）"
		}
		switch {
		case p.Unit < 0 || p.Unit > 247:
			return fmt.Errorf("%s的从站地址要在 0 到 247 之间", what)
		case p.Address < 0 || p.Address > 65535:
			return fmt.Errorf("%s的地址要在 0 到 65535 之间", what)
		case p.Count < 0 || p.Count > 2000:
			return fmt.Errorf("%s的个数要在 1 到 2000 之间", what)
		}
	}
	return nil
}

// checkModbus 在保存之前检查 Modbus 的参数：数值的范围，加上适配器对传输方式和每个采集点的检查（至少要有一个采集点）。
func checkModbus(c Connection) error {
	if err := checkModbusValues(c); err != nil {
		return err
	}
	return modbus.Check(modbusConfig(c), true)
}

// checkProtocol 检查一条连接里这几个协议的参数填得对不对，保存之前调用。写错了返回中文说明。
func checkProtocol(c Connection) error {
	switch c.Protocol {
	case ProtocolSerial:
		return serial.Check(serialConfig(c))
	case ProtocolModbus:
		return checkModbus(c)
	case ProtocolRedis:
		cfg, err := redisConfig(c, "")
		if err != nil {
			return err
		}
		switch cfg.Mode {
		case "", redis.ModePubsub, redis.ModeStream:
		default:
			return fmt.Errorf("Redis 的订阅方式只能是订阅频道或者读取数据流")
		}
		return nil
	case ProtocolRabbitMQ:
		_, err := rabbitConfig(c, "")
		return err
	case ProtocolRocketMQ:
		cfg := rocketConfig(c, "")
		if _, err := rocketmq.ParseNamesrv(cfg.Namesrv); err != nil {
			return err
		}
		for _, t := range cfg.Topics {
			if _, _, _, err := rocketmq.ParseTopic(t); err != nil {
				return err
			}
		}
		return nil
	}
	return fmt.Errorf("未知的协议 %q", c.Protocol)
}

// ProtocolTopics 列出服务器上可以订阅的目标，给界面挑选用：Redis 列出频道和数据流，RabbitMQ 列出队列和交换机，
// RocketMQ 列出主题。只读。conn 里只要这个协议的参数填好，密码是这次要用的。
func (a *App) ProtocolTopics(conn Connection, password string) ([]BrokerTopic, error) {
	return protocolTopics(context.Background(), conn, password, nil)
}

// protocolTopics 是 ProtocolTopics 的实现。subs 是这条连接现有的订阅，不为空时给每个目标标上是不是已经订阅了。
func protocolTopics(ctx context.Context, conn Connection, password string, subs []Subscription) ([]BrokerTopic, error) {
	out := []BrokerTopic{}
	add := func(topic, kind string, count int64) {
		out = append(out, BrokerTopic{Topic: topic, Kind: kind, Count: count, Subscribed: covers(subs, conn.Protocol, topic)})
	}
	switch conn.Protocol {
	case ProtocolRedis:
		cfg, err := redisConfig(conn, password)
		if err != nil {
			return nil, err
		}
		list, err := redis.ListTopics(ctx, cfg)
		if err != nil {
			return nil, err
		}
		for _, t := range list {
			add(redis.TopicAddr(t.Name, cfg.Sep), t.Kind, t.Count)
		}
	case ProtocolRabbitMQ:
		cfg, err := rabbitConfig(conn, password)
		if err != nil {
			return nil, err
		}
		list, err := rabbitmq.ListTopics(ctx, cfg)
		if err != nil {
			return nil, err
		}
		for _, t := range list {
			if t.Kind == "queue" {
				// 已有的队列写成 @队列名
				add("@"+t.Name, t.Kind, t.Count)
			} else {
				// 交换机：订它下面全部路由键
				add(t.Name+"/#", t.Kind, t.Count)
			}
		}
	case ProtocolRocketMQ:
		list, err := rocketmq.ListTopics(ctx, rocketConfig(conn, password))
		if err != nil {
			return nil, err
		}
		for _, t := range list {
			add(t.Name, "", 0)
		}
	default:
		return nil, fmt.Errorf("这个协议不支持列出服务器上的目标")
	}
	return out, nil
}

// covers 判断一条连接的订阅里有没有已经覆盖某个目标的。topic 是目标在主题树上的地址写法。
func covers(subs []Subscription, protocol, topic string) bool {
	for _, s := range subs {
		f := s.Filter
		switch protocol {
		case ProtocolRedis:
			// 订阅是地址写法的 glob 模式，频道名是它的前缀就算覆盖了
			i := strings.IndexAny(f, "*?[")
			if i < 0 {
				if f == topic {
					return true
				}
				continue
			}
			if strings.HasPrefix(topic, f[:i]) {
				return true
			}
		case ProtocolRabbitMQ:
			// 交换机/路由键：是同一个交换机就算；@队列名：名字一样才算
			if strings.HasPrefix(topic, "@") {
				if f == topic {
					return true
				}
				continue
			}
			if fe, _, ok := strings.Cut(f, "/"); ok && strings.SplitN(topic, "/", 2)[0] == fe {
				return true
			}
		default:
			if core.TopicMatch(f, topic) {
				return true
			}
		}
	}
	return false
}
