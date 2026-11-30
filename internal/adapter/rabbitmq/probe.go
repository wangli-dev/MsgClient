package rabbitmq

import (
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"net"
	"strings"
	"time"

	amqp "github.com/rabbitmq/amqp091-go"

	"github.com/wangli-dev/MsgClient/internal/adapter"
)

// Probe 做一次只读的连接测试：解析地址 → TCP 连接 →（amqps 时）TLS 握手 → AMQP 握手 → 打开通道 → 关闭，逐步计时。
// 不订阅、不发布，不在服务器上留下任何东西：临时队列和绑定都没有建。
// parent 是调用方的上下文，cfg 是连接参数。
func Probe(parent context.Context, cfg Config) adapter.ProbeReport {
	start := time.Now()
	rep := adapter.ProbeReport{OK: true}
	// done 执行一步并记录结果，返回是否成功
	done := func(name string, fn func() (string, error)) bool {
		t := time.Now()
		detail, err := fn()
		st := adapter.ProbeStep{Name: name, Millis: time.Since(t).Milliseconds(), Detail: detail}
		if err != nil {
			st.Err = err.Error()
			rep.OK = false
			rep.Message = fmt.Sprintf("%s失败：%v", name, err)
		} else {
			st.OK = true
		}
		rep.Steps = append(rep.Steps, st)
		return err == nil
	}
	finish := func() adapter.ProbeReport {
		rep.Millis = time.Since(start).Milliseconds()
		return rep
	}

	t, err := parseTarget(cfg)
	if !done("解析地址", func() (string, error) {
		if err != nil {
			return "", err
		}
		return fmt.Sprintf("%s，虚拟主机 %q", t.addr, t.vhost), nil
	}) {
		return finish()
	}
	ctx, cancel := context.WithTimeout(parent, opTimeout)
	defer cancel()

	var conn net.Conn
	if !done("TCP 连接", func() (string, error) {
		c, err := (&net.Dialer{}).DialContext(ctx, "tcp", t.addr)
		if err != nil {
			return "", errors.New("连不上 " + t.addr + "：" + reason(err))
		}
		conn = c
		return "已连接 " + t.addr, nil
	}) {
		return finish()
	}
	// 中途任何一步失败都把套接字关掉；握手完成以后连接归库管，最后一步单独关
	raw := conn
	defer raw.Close()

	var tlsCfg *tls.Config
	if t.secure {
		if !done("TLS 握手", func() (string, error) {
			tlsCfg, err = cfg.TLS.Build(t.host)
			if err != nil {
				return "", err
			}
			if tlsCfg == nil {
				// TLS 设置全是默认值：和库的做法一样，用系统根证书校验服务器证书，主机名用地址里的
				tlsCfg = &tls.Config{ServerName: t.host, MinVersion: tls.VersionTLS12}
			}
			tc := tls.Client(conn, tlsCfg)
			if err := tc.HandshakeContext(ctx); err != nil {
				return "", errors.New(tlsReason(err))
			}
			conn = tc
			return certSummary(tc.ConnectionState()), nil
		}) {
			return finish()
		}
	}

	// 连接名里带上 probe，在服务器的连接列表里和正式连接区分开
	amqpCfg := amqpConfig(cfg, t, namePrefix+"probe-"+randHex(3), tlsCfg, nil)
	var amqpConn *amqp.Connection
	if !done("AMQP 握手", func() (string, error) {
		c, err := openAMQP(ctx, conn, amqpCfg)
		if err != nil {
			return "", errors.New(handshakeReason(err, t.vhost))
		}
		amqpConn = c
		server := strings.TrimSpace(prop(c.Properties, "product") + " " + prop(c.Properties, "version"))
		if server == "" {
			return "已连上 " + t.addr, nil
		}
		return "已连上 " + t.addr + "，服务器 " + server, nil
	}) {
		return finish()
	}

	var ch *amqp.Channel
	if !done("打开通道", func() (string, error) {
		c, err := channelOf(ctx, amqpConn, raw)
		if err != nil {
			return "", errors.New(reason(err))
		}
		ch = c
		return "通道已打开", nil
	}) {
		return finish()
	}

	done("关闭", func() (string, error) {
		// 先关通道再关连接，每一步最多等 opTimeout；对方不应答就直接关套接字
		closeCtx, cancel := context.WithTimeout(ctx, opTimeout)
		defer cancel()
		abort := func() { _ = raw.Close() }
		if err := await(closeCtx, ch.Close, abort); err != nil {
			return "", errors.New(reason(err))
		}
		err := await(closeCtx, func() error { return amqpConn.CloseDeadline(time.Now().Add(opTimeout)) }, abort)
		if err != nil {
			return "", errors.New(reason(err))
		}
		return "已断开", nil
	})
	if rep.OK {
		rep.Message = "连接正常"
	}
	return finish()
}

// openAMQP 在现成的连接上完成 AMQP 握手，返回库里的连接。库的握手自己没有超时：先给套接字设一个期限
// （握手完成后库会清掉），ctx 先结束就关掉连接，让握手报错返回。conn 是建好的 TCP 或者 TLS 连接，cfg 是握手设置。
func openAMQP(ctx context.Context, conn net.Conn, cfg amqp.Config) (*amqp.Connection, error) {
	if err := conn.SetDeadline(time.Now().Add(opTimeout)); err != nil {
		return nil, err
	}
	var c *amqp.Connection
	err := await(ctx, func() (err error) {
		c, err = amqp.Open(conn, cfg)
		return err
	}, func() { _ = conn.Close() })
	if err != nil {
		// 握手失败或者刚好在我们放弃时才连上：库交回来的连接（可能只建了一半）关掉，不在服务器上留东西
		if c != nil {
			_ = c.CloseDeadline(time.Now())
		}
		return nil, err
	}
	return c, nil
}

// channelOf 打开一个通道，最多等到 ctx 结束；ctx 先结束就关掉连接，让打开通道的调用返回。
// conn 是库里的连接，raw 是它底下的套接字。
func channelOf(ctx context.Context, conn *amqp.Connection, raw net.Conn) (*amqp.Channel, error) {
	var ch *amqp.Channel
	err := await(ctx, func() (err error) {
		ch, err = conn.Channel()
		return err
	}, func() { _ = raw.Close() })
	return ch, err
}

// tlsReason 说明 TLS 握手为什么失败。
func tlsReason(err error) string {
	switch {
	case isCertError(err):
		return reason(err)
	case errors.Is(err, context.DeadlineExceeded):
		return fmt.Sprintf("等了 %d 秒对方也没有完成握手", int(opTimeout/time.Second))
	default:
		return tlsFailed(err)
	}
}

// certSummary 把对端证书的关键信息整理成一句话。
func certSummary(state tls.ConnectionState) string {
	if len(state.PeerCertificates) == 0 {
		return "握手成功，对方没有提供证书"
	}
	c := state.PeerCertificates[0]
	name := c.Subject.CommonName
	if name == "" {
		name = c.Subject.String()
	}
	return fmt.Sprintf("握手成功，对方证书 %s，颁发者 %s，%s 到期", name, c.Issuer.CommonName, c.NotAfter.Format("2006-01-02"))
}

// prop 取服务器在握手里报上来的一个属性（例如 product、version），没有时返回空。
func prop(props amqp.Table, key string) string {
	v, _ := props[key].(string)
	return v
}
