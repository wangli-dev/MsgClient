package rabbitmq

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"fmt"
	"net"
	"os"
	"strings"
	"syscall"
	"time"

	amqp "github.com/rabbitmq/amqp091-go"
)

// codeName 是服务器应答码对应的英文名，放在中文说明后面，方便对照服务器日志。
func codeName(code int) string {
	switch code {
	case amqp.ContentTooLarge:
		return "CONTENT_TOO_LARGE"
	case amqp.NoRoute:
		return "NO_ROUTE"
	case amqp.NoConsumers:
		return "NO_CONSUMERS"
	case amqp.ConnectionForced:
		return "CONNECTION_FORCED"
	case amqp.InvalidPath:
		return "INVALID_PATH"
	case amqp.AccessRefused:
		return "ACCESS_REFUSED"
	case amqp.NotFound:
		return "NOT_FOUND"
	case amqp.ResourceLocked:
		return "RESOURCE_LOCKED"
	case amqp.PreconditionFailed:
		return "PRECONDITION_FAILED"
	case amqp.FrameError:
		return "FRAME_ERROR"
	case amqp.SyntaxError:
		return "SYNTAX_ERROR"
	case amqp.ChannelError:
		return "CHANNEL_ERROR"
	case amqp.NotAllowed:
		return "NOT_ALLOWED"
	case amqp.NotImplemented:
		return "NOT_IMPLEMENTED"
	case amqp.InternalError:
		return "INTERNAL_ERROR"
	}
	return "未知应答码"
}

// wsaECONNREFUSED 是 Windows 上“连接被拒绝”的错误码；Unix 上对应 syscall.ECONNREFUSED。
const wsaECONNREFUSED syscall.Errno = 10061

// reason 把库里和网络层返回的错误说成中文：先讲最可能的原因和怎么改，必要的话附上原始信息。
// 认不出来的错误原样返回它的文字。握手阶段的错误另见 handshakeReason。
func reason(err error) string {
	switch {
	case err == nil:
		return ""
	case errors.Is(err, context.DeadlineExceeded), errors.Is(err, os.ErrDeadlineExceeded):
		return fmt.Sprintf("等了 %d 秒对方也没有应答", int(opTimeout/time.Second))
	case errors.Is(err, context.Canceled):
		return "连接已经关闭"
	}
	var amqpErr *amqp.Error
	if errors.As(err, &amqpErr) {
		return amqpReason(amqpErr)
	}
	if isCertError(err) {
		return fmt.Sprintf("证书校验失败（%v）；用了自签证书时，请在 TLS 设置里填写 CA 证书文件，或者勾选跳过证书校验", err)
	}
	var dnsErr *net.DNSError
	if errors.As(err, &dnsErr) {
		return fmt.Sprintf("域名解析不了（%v），请核对地址里的主机名", err)
	}
	var opErr *net.OpError
	if errors.As(err, &opErr) && opErr.Op == "dial" {
		switch {
		case timedOut(err):
			return fmt.Sprintf("等了 %d 秒对方没有响应，请核对主机和端口，检查防火墙或者网络（%v）", int(opTimeout/time.Second), err)
		case refused(err):
			return fmt.Sprintf("对方拒绝了连接，请核对主机和端口，确认 RabbitMQ 已经启动并且监听这个端口（%v）", err)
		default:
			return fmt.Sprintf("网络不通或者地址不对，请核对主机和端口，检查防火墙或者网络（%v）", err)
		}
	}
	return err.Error()
}

// refused 判断拨号错误是不是“对方拒绝了连接”，也就是这个端口上没有程序在监听。
func refused(err error) bool {
	var errno syscall.Errno
	return errors.As(err, &errno) && (errno == syscall.ECONNREFUSED || errno == wsaECONNREFUSED)
}

// handshakeReason 说明建连握手阶段的错误，vhost 是这次要打开的虚拟主机，用在提示里。
// 握手时服务器只用两种应答码拒绝：403 是账号密码不对，530（个别版本是 404）是虚拟主机打不开。
func handshakeReason(err error, vhost string) string {
	var own *opError
	if errors.As(err, &own) {
		return own.Error() // 已经是中文说明的错误（例如 TLS 设置有误），原样带出去
	}
	var e *amqp.Error
	if errors.As(err, &e) {
		switch {
		case e == amqp.ErrCredentials || (e.Server && e.Code == amqp.AccessRefused):
			return "账号或密码不对，服务器拒绝了登录" + serverDetail(e)
		case e == amqp.ErrVhost || (e.Server && (e.Code == amqp.NotAllowed || e.Code == amqp.NotFound)):
			return fmt.Sprintf("打不开虚拟主机 %q：账号没有访问它的权限，或者它不存在（默认的虚拟主机写作 /，其他的直接写名字，前面不要加 /）%s",
				vhost, serverDetail(e))
		case !e.Server && e.Code == amqp.FrameError && isTimeoutText(e.Reason):
			return handshakeStalled()
		case !e.Server && e.Code == amqp.FrameError && strings.Contains(e.Reason, "EOF"):
			return "对方收到协议头就断开了连接：如果这个端口只收加密连接（TLS），地址要以 amqps:// 开头"
		}
		return reason(err)
	}
	if isCertError(err) {
		return reason(err)
	}
	var opErr *net.OpError
	if errors.As(err, &opErr) && opErr.Op == "dial" {
		return reason(err)
	}
	if errors.Is(err, context.Canceled) {
		return reason(err)
	}
	if errors.Is(err, context.DeadlineExceeded) || errors.Is(err, os.ErrDeadlineExceeded) {
		// TCP 连上了却一直等不到握手的应答
		return handshakeStalled()
	}
	// 建连时 TCP 之后、握手开始之前只在跑 TLS：不是库的错、不是拨号的错，就是 TLS 握手没成
	return tlsFailed(err)
}

// handshakeStalled 是对方接下了 TCP 却一直不说话时的说明：端口上多半不是 RabbitMQ，或者它只收加密连接。
func handshakeStalled() string {
	return fmt.Sprintf("等了 %d 秒对方也没有应答：请确认这个端口上是 RabbitMQ（明文默认 5672，加密默认 5671），服务器只收加密连接时地址要写 amqps://",
		int(opTimeout/time.Second))
}

// tlsFailed 是 TLS 握手没成时的说明，err 是握手返回的错误。
func tlsFailed(err error) string {
	return fmt.Sprintf("TLS 握手失败（%v），请确认地址写的是 amqps://，端口是 RabbitMQ 的 TLS 端口（默认 5671）", err)
}

// amqpReason 说明库返回的一个错误。e 是库里 *amqp.Error 的值。
func amqpReason(e *amqp.Error) string {
	if e.Server {
		hint := ""
		switch e.Code {
		case amqp.NotFound:
			hint = "，服务器上没有这个东西"
		case amqp.AccessRefused:
			hint = "，账号没有权限"
		case amqp.ResourceLocked:
			hint = "，它正被别的连接独占"
		case amqp.PreconditionFailed:
			hint = "，参数和服务器上已有的不一致"
		case amqp.NotAllowed:
			hint = "，不允许这样做"
		case amqp.ConnectionForced:
			hint = "，服务器主动断开了连接（可能在重启，或者被管理员关闭）"
		case amqp.ContentTooLarge:
			hint = "，消息太大"
		}
		return fmt.Sprintf("服务器拒绝了（%d %s%s）：%s", e.Code, codeName(e.Code), hint, e.Reason)
	}
	switch e {
	case amqp.ErrClosed:
		return "连接已经断开"
	case amqp.ErrSASL:
		return "服务器不支持 PLAIN 认证方式，请确认服务器开启了 PLAIN 认证"
	case amqp.ErrCredentials:
		// 握手时服务器没有给出说明就断了，库用这个错误兜底
		return "账号或密码不对，服务器拒绝了登录"
	case amqp.ErrVhost:
		return "没有权限访问这个虚拟主机，或者它不存在"
	}
	switch e.Code {
	case amqp.FrameError, amqp.SyntaxError, amqp.UnexpectedFrame, amqp.CommandInvalid:
		// 这几个是库在读连接时自己生成的，Reason 里是底层读写或解析错误的原文
		if isTimeoutText(e.Reason) {
			return "连接中断：服务器长时间没有应答（心跳超时），可能是网络不通或者服务器卡住了"
		}
		if e.Code != amqp.FrameError || isProtocolText(e.Reason) {
			return fmt.Sprintf("对方的应答不是 AMQP 协议（%s），请确认地址和端口是 RabbitMQ 的 AMQP 端口（明文默认 5672，加密默认 5671），而不是管理界面或者其他服务", e.Reason)
		}
		return "和服务器的连接中断了（" + e.Reason + "）"
	}
	return fmt.Sprintf("客户端出错（%d %s）：%s，请把这个信息反馈给开发者", e.Code, codeName(e.Code), e.Reason)
}

// serverDetail 把服务器的原话附在中文说明后面；不是服务器给的错误就没有这一段。
func serverDetail(e *amqp.Error) string {
	if e.Server {
		return "（服务器说明：" + e.Reason + "）"
	}
	return ""
}

// subReason 说明一次订阅为什么建不起来。filter 是用户的订阅过滤器，vhost 是虚拟主机，
// err 是库返回的错误；step 和 args 拼成失败的是哪一步、操作的是什么，例如“交换机 "logs"”。
func subReason(filter, vhost string, err error, step string, args ...any) error {
	what := fmt.Sprintf(step, args...)
	var e *amqp.Error
	if errors.As(err, &e) && e.Server {
		switch e.Code {
		case amqp.NotFound:
			return fmt.Errorf("订阅 %q 失败：服务器上没有%s（虚拟主机 %q）。订阅用的交换机和队列要事先在服务器上建好，本程序不会替你创建，请核对名字（%s）",
				filter, what, vhost, e.Reason)
		case amqp.AccessRefused:
			return fmt.Errorf("订阅 %q 失败：账号没有权限操作%s（虚拟主机 %q），请给这个账号加上对应的权限（%s）",
				filter, what, vhost, e.Reason)
		case amqp.ResourceLocked:
			return fmt.Errorf("订阅 %q 失败：%s正被别的连接独占着，这个连接不能消费它（%s）", filter, what, e.Reason)
		}
	}
	return &opError{msg: fmt.Sprintf("订阅 %q 失败：%s：%s", filter, what, reason(err)), err: err}
}

// isCertError 判断一个错误是不是 TLS 证书校验没通过（CA 不认识、主机名对不上、证书无效或过期）。
func isCertError(err error) bool {
	var verify *tls.CertificateVerificationError
	var authority x509.UnknownAuthorityError
	var hostname x509.HostnameError
	var invalid x509.CertificateInvalidError
	return errors.As(err, &verify) || errors.As(err, &authority) || errors.As(err, &hostname) || errors.As(err, &invalid)
}

// isTimeoutText 根据读写错误的原文判断是不是超时。
func isTimeoutText(s string) bool {
	return strings.Contains(s, "i/o timeout") || strings.Contains(s, "timed out") || strings.Contains(s, "deadline")
}

// isProtocolText 根据错误的原文判断是不是对方讲的不是 AMQP 协议。
func isProtocolText(s string) bool {
	for _, mark := range []string{"frame could not be parsed", "Bad method frame", "malformed frame", "unknown protocol"} {
		if strings.Contains(s, mark) {
			return true
		}
	}
	return false
}

// timedOut 判断一个网络错误是不是超时。
func timedOut(err error) bool {
	if errors.Is(err, os.ErrDeadlineExceeded) {
		return true
	}
	var ne net.Error
	return errors.As(err, &ne) && ne.Timeout()
}
