package app

import (
	"context"
	"fmt"
	"strings"

	"github.com/wangli-dev/MsgClient/internal/adapter"
	"github.com/wangli-dev/MsgClient/internal/adapter/rabbitmq"
	"github.com/wangli-dev/MsgClient/internal/adapter/redis"
	"github.com/wangli-dev/MsgClient/internal/adapter/rocketmq"
	"github.com/wangli-dev/MsgClient/internal/core"
)

// 这里把 Redis、RabbitMQ、RocketMQ 三个适配器接进应用层：连接参数的换算和检查、连接测试、列出服务器上的目标。
// 密码都从系统钥匙串里取出来，由调用方传进来。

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

// checkProtocol 检查一条连接里这几个协议的参数填得对不对，保存之前调用。写错了返回中文说明。
func checkProtocol(c Connection) error {
	switch c.Protocol {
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
