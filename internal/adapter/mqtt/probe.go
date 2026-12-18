package mqtt

import (
	"context"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"encoding/hex"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/coder/websocket"
	"github.com/eclipse/paho.golang/paho"
	pahov3 "github.com/eclipse/paho.mqtt.golang"
	pktopackets "github.com/eclipse/paho.mqtt.golang/packets"

	"github.com/wangli-dev/MsgClient/internal/adapter"
)

// ProbeTimeout 是一次连接测试的总时限。
const ProbeTimeout = 10 * time.Second

// Step 是连接测试中的一步，类型定义在 adapter 包，和通用 WebSocket 的测试结果共用。
type Step = adapter.ProbeStep

// Report 是一次连接测试的结果。
type Report = adapter.ProbeReport

// Probe 做一次只读的连接测试：域名解析 → TCP → TLS → WebSocket → MQTT 握手 → 订阅确认 → 断开，逐步计时。
// 全程不发布，使用带随机后缀的客户端标识和干净会话，不会踢掉正在使用同一标识的连接；
// 订阅确认真的会在服务器上建立订阅，但干净会话断开即销毁，不会留下会话或订阅。
// parent 是调用方的上下文，cfg 是连接参数。
func Probe(parent context.Context, cfg Config) Report {
	ctx, cancel := context.WithTimeout(parent, ProbeTimeout)
	defer cancel()
	start := time.Now()
	rep := Report{OK: true}
	// done 执行一步并记录结果，返回是否成功
	done := func(name string, fn func() (string, error)) bool {
		t := time.Now()
		detail, err := fn()
		st := Step{Name: name, Millis: time.Since(t).Milliseconds(), Detail: detail}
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
	finish := func() Report {
		rep.Millis = time.Since(start).Milliseconds()
		return rep
	}

	u, err := url.Parse(cfg.URL)
	if err != nil {
		rep.OK = false
		rep.Message = "地址格式不对"
		return finish()
	}
	host := u.Hostname()
	probe := cfg
	probe.ClientID = cfg.ClientID + "-probe-" + randHex(4)
	tlsCfg, err := cfg.TLS.Build(host)
	if err != nil {
		rep.OK = false
		rep.Message = err.Error()
		return finish()
	}
	if tlsCfg == nil {
		tlsCfg = &tls.Config{ServerName: host, MinVersion: tls.VersionTLS12}
	}

	if net.ParseIP(host) == nil {
		if !done("域名解析", func() (string, error) {
			addrs, err := net.DefaultResolver.LookupHost(ctx, host)
			if err != nil {
				return "", fmt.Errorf("解析不了 %s", host)
			}
			return fmt.Sprintf("解析到 %d 个地址，首个 %s", len(addrs), addrs[0]), nil
		}) {
			return finish()
		}
	}

	var conn net.Conn
	if !done("TCP 连接", func() (string, error) {
		c, err := (&net.Dialer{}).DialContext(ctx, "tcp", u.Host)
		if err != nil {
			return "", fmt.Errorf("连不上 %s", u.Host)
		}
		conn = c
		return fmt.Sprintf("已连接 %s", u.Host), nil
	}) {
		return finish()
	}
	defer conn.Close()

	if isTLS(cfg.URL) {
		if !done("TLS 握手", func() (string, error) {
			tc := tls.Client(conn, tlsCfg)
			if err := tc.HandshakeContext(ctx); err != nil {
				return "", fmt.Errorf("握手失败: %w", err)
			}
			conn = tc
			return certSummary(tc.ConnectionState().PeerCertificates), nil
		}) {
			return finish()
		}
	}

	if isWebSocket(cfg.URL) {
		if !done("WebSocket 握手", func() (string, error) {
			// TCP 和 TLS 已经建好，把现成的连接交给拨号器，不再重复建连。
			// 加密连接要走 DialTLSContext，否则传输层会在现成的加密连接上再套一层 TLS。
			c := conn
			same := func(context.Context, string, string) (net.Conn, error) { return c, nil }
			tr := &http.Transport{}
			if isTLS(cfg.URL) {
				tr.DialTLSContext = same
			} else {
				tr.DialContext = same
			}
			defer tr.CloseIdleConnections()
			wsURL := *u
			if isTLS(cfg.URL) {
				wsURL.Scheme = "wss"
			} else {
				wsURL.Scheme = "ws"
			}
			wc, _, err := websocket.Dial(ctx, wsURL.String(), &websocket.DialOptions{
				HTTPClient:   &http.Client{Transport: tr},
				HTTPHeader:   toHeader(cfg.Headers),
				Subprotocols: cfg.Subprotocols,
			})
			if err != nil {
				return "", fmt.Errorf("握手失败: %w", err)
			}
			// 把 WebSocket 连接包装成普通连接：写入按二进制帧发出，读取按帧的内容顺序读出
			conn = websocket.NetConn(ctx, wc, websocket.MessageBinary)
			return "握手成功", nil
		}) {
			return finish()
		}
	}

	var v5c *paho.Client
	done("MQTT 握手", func() (string, error) {
		if cfg.Version == Version5 {
			var detail string
			var err error
			v5c, detail, err = handshakeV5(ctx, conn, probe)
			return detail, err
		}
		return handshakeV3(conn, probe)
	})
	if rep.OK && len(probe.Subs) > 0 {
		done("订阅确认", func() (string, error) {
			if cfg.Version == Version5 {
				return subConfirmV5(ctx, v5c, probe.Subs)
			}
			return subConfirmV3(conn, probe.Subs)
		})
	}
	// 收尾断开：干净会话断开即销毁，测试期间留下的订阅会跟着会话一起消失
	if v5c != nil {
		_ = v5c.Disconnect(&paho.Disconnect{ReasonCode: 0})
	} else if rep.OK {
		_ = (&pktopackets.DisconnectPacket{FixedHeader: pktopackets.FixedHeader{MessageType: pktopackets.Disconnect}}).Write(conn)
	}
	if rep.OK {
		if len(probe.Subs) > 0 {
			rep.Message = "连接正常，订阅也确认了"
		} else {
			rep.Message = "连接正常"
		}
	}
	return finish()
}

// subConfirmV5 把测试订阅发给服务器，核对 SUBACK 里每个过滤器的应答码，v5 走 paho 的客户端。
func subConfirmV5(ctx context.Context, c *paho.Client, subs []SubProbe) (string, error) {
	opts := make([]paho.SubscribeOptions, 0, len(subs))
	for _, t := range subs {
		opts = append(opts, paho.SubscribeOptions{Topic: t.Filter, QoS: t.QoS})
	}
	ack, err := c.Subscribe(ctx, &paho.Subscribe{Subscriptions: opts})
	if err != nil && ack == nil {
		return "", fmt.Errorf("订阅失败: %w", err)
	}
	// 库在应答码不小于 0x80 时也会返回错误，但应答本身在 ack 里：这时照样把是哪个过滤器、应答码多少写出来，
	// 只写“订阅失败”看不出是被拒了还是没收到应答（2026-12-16 用户：阿里云连不上，握手成功、订阅被拒）
	var granted []string
	for i, r := range ack.Reasons {
		name := "?"
		if i < len(subs) {
			name = subs[i].Filter
		}
		if r > 127 {
			return "", fmt.Errorf("服务器拒绝了订阅 %s（%s，应答码 0x%02X），正式连接也订不上", name, connackText5(r), r)
		}
		granted = append(granted, fmt.Sprintf("%s→QoS %d", name, r))
	}
	return "确认了 " + strings.Join(granted, "、"), nil
}

// subConfirmV3 把测试订阅发给服务器，核对 SUBACK 里每个过滤器的应答码，v3 直接在连接上读写报文。
func subConfirmV3(conn net.Conn, subs []SubProbe) (string, error) {
	sp := pktopackets.NewControlPacket(pktopackets.Subscribe).(*pktopackets.SubscribePacket)
	sp.MessageID = 1
	for _, t := range subs {
		sp.Topics = append(sp.Topics, t.Filter)
		sp.Qoss = append(sp.Qoss, t.QoS)
	}
	if err := sp.Write(conn); err != nil {
		return "", fmt.Errorf("发不出订阅: %w", err)
	}
	pk, err := pktopackets.ReadPacket(conn)
	if err != nil {
		return "", fmt.Errorf("服务器没有回应订阅确认: %w", err)
	}
	sa, ok := pk.(*pktopackets.SubackPacket)
	if !ok {
		return "", fmt.Errorf("服务器回的不是订阅确认（%s），可能没接受这次订阅", strings.TrimSpace(pk.String()))
	}
	var granted []string
	for i, code := range sa.ReturnCodes {
		name := "?"
		if i < len(subs) {
			name = subs[i].Filter
		}
		if code >= 0x80 {
			return "", fmt.Errorf("服务器拒绝了订阅 %s，正式连接也订不上", name)
		}
		granted = append(granted, fmt.Sprintf("%s→QoS %d", name, code))
	}
	return "确认了 " + strings.Join(granted, "、"), nil
}

// handshakeV5 在现成的连接上完成一次 MQTT 5.0 握手，成功时返回连着的客户端，由调用方断开。
func handshakeV5(ctx context.Context, conn net.Conn, cfg Config) (*paho.Client, string, error) {
	c := paho.NewClient(paho.ClientConfig{Conn: conn, Router: paho.NewStandardRouter()})
	// cfg.ClientID 是测试实际用的标识（可能带随机后缀）：阿里云的密码要按它算（见 auth）
	authUser, authPass := auth(cfg, cfg.ClientID)
	ack, err := c.Connect(ctx, &paho.Connect{
		ClientID: cfg.ClientID, KeepAlive: 30, CleanStart: true,
		Username: authUser, Password: authPass,
		UsernameFlag: authUser != "", PasswordFlag: len(authPass) > 0,
	})
	if err != nil && ack == nil {
		return nil, "", fmt.Errorf("服务器没有正常应答: %w", err)
	}
	if ack.ReasonCode != 0 {
		// 服务器拒绝了连接，用中文说明应答码的含义
		return nil, "", errors.New(connackText5(ack.ReasonCode))
	}
	return c, "应答码 0，成功", nil
}

// handshakeV3 在现成的连接上完成一次 MQTT 3.1.1 握手，由调用方断开。
func handshakeV3(conn net.Conn, cfg Config) (string, error) {
	// cfg.ClientID 是测试实际用的标识（可能带随机后缀）：阿里云的密码要按它算（见 auth）
	authUser, authPass := auth(cfg, cfg.ClientID)
	cp := &pktopackets.ConnectPacket{
		FixedHeader:  pktopackets.FixedHeader{MessageType: pktopackets.Connect},
		ProtocolName: "MQTT", ProtocolVersion: 4, CleanSession: true, Keepalive: 30,
		ClientIdentifier: cfg.ClientID, Username: authUser, Password: authPass,
		UsernameFlag: authUser != "", PasswordFlag: len(authPass) > 0,
	}
	rc, _ := pahov3.ConnectMQTT(conn, cp, 4)
	if rc != 0 {
		return "", errors.New(connackText3(rc))
	}
	return "应答码 0，成功", nil
}

// certSummary 把对端证书的关键信息整理成一句话。
func certSummary(certs []*x509.Certificate) string {
	if len(certs) == 0 {
		return "握手成功，对端没有提供证书"
	}
	c := certs[0]
	name := c.Subject.CommonName
	if name == "" {
		name = c.Subject.String()
	}
	return fmt.Sprintf("证书 %s，颁发者 %s，到期 %s", name, c.Issuer.CommonName, c.NotAfter.Format("2006-01-02"))
}

// randHex 返回 n 字节的随机十六进制串。
func randHex(n int) string {
	b := make([]byte, n)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

// connackText3 把 MQTT 3.1.1 的连接应答码翻译成中文。
func connackText3(rc byte) string {
	switch rc {
	case 1:
		return "服务器不接受 MQTT 3.1.1 协议版本"
	case 2:
		return "客户端标识不被接受"
	case 3:
		return "服务器不可用"
	case 4:
		return "用户名或密码错误"
	case 5:
		return "未授权连接"
	}
	return fmt.Sprintf("连接被拒绝，应答码 %d", rc)
}

// connackText5 把 MQTT 5.0 的连接应答码翻译成中文。
func connackText5(rc byte) string {
	switch rc {
	case 0x80:
		return "未说明的错误"
	case 0x81:
		return "报文格式错误"
	case 0x82:
		return "协议错误"
	case 0x83:
		return "服务器内部错误"
	case 0x84:
		return "服务器不支持 MQTT 5.0 协议版本"
	case 0x85:
		return "客户端标识无效"
	case 0x86:
		return "用户名或密码错误"
	case 0x87:
		return "未授权连接"
	case 0x88:
		return "服务器不可用"
	case 0x89:
		return "服务器忙"
	case 0x8A:
		return "该客户端已被封禁"
	case 0x8C:
		return "不支持所请求的认证方式"
	case 0x95:
		return "报文过大"
	case 0x97:
		return "超出配额"
	case 0x99:
		return "载荷格式无效"
	case 0x9A:
		return "服务器不支持保留消息"
	case 0x9B:
		return "服务器不支持所请求的服务质量等级"
	case 0x9C:
		return "请改用其他服务器"
	case 0x9D:
		return "服务器已迁移"
	case 0x9F:
		return "连接过于频繁"
	}
	return fmt.Sprintf("连接被拒绝，应答码 0x%02X", rc)
}
