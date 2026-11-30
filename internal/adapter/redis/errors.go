package redis

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"fmt"
	"io"
	"net"
	"strings"
)

// errRejected 表示服务器在认证、选库时拒绝了这条连接，和单纯连不上区分开：重连时遇到它要告诉用户。
var errRejected = errors.New("服务器拒绝了连接")

// hasText 判断错误的文本里有没有英文 en 或者中文 zh 这几个字。
// 系统的网络错误在各语言的本机上文字不一样，这里两种都认；实在认不出来时原样把错误的文本带给用户。
func hasText(err error, en, zh string) bool {
	msg := err.Error()
	return strings.Contains(msg, en) || strings.Contains(msg, zh)
}

// dialReason 把建连失败的错误整理成一句中文：原因和怎么改。
func dialReason(err error) string {
	var verifyErr *tls.CertificateVerificationError
	var authorityErr x509.UnknownAuthorityError
	var netErr net.Error
	switch {
	case errors.Is(err, context.DeadlineExceeded) || (errors.As(err, &netErr) && netErr.Timeout()):
		return "连接超时，请检查地址、端口、网络和防火墙"
	case hasText(err, "refused", "积极拒绝"):
		return "对方拒绝了连接，请确认 Redis 已经启动，地址和端口没有写错"
	case errors.Is(err, io.EOF), errors.Is(err, io.ErrUnexpectedEOF):
		// 多半是一边加密一边明文：对方读不懂发过去的内容，直接把连接关了
		return "对方一连上就断开了连接，请确认这是 Redis 的端口，并且 TLS 设置和服务器一致（明文端口不开，加密端口要开）"
	case hasText(err, "no such host", "这样的主机"), hasText(err, "server unknown", "找不到主机"):
		return "主机名解析不到，请检查地址里的主机名"
	case errors.As(err, &verifyErr), errors.As(err, &authorityErr):
		return "TLS 证书校验没通过：用的是自签证书时请打开“跳过证书校验”，或者填写签发它的 CA 证书"
	case hasText(err, "tls:", "tls:"):
		return "TLS 握手失败，请确认这个端口是不是加密端口、TLS 设置有没有填对"
	}
	return "请检查地址、端口、网络和防火墙"
}

// ioReason 把读写连接时的系统错误整理成一句中文。
func ioReason(err error) string {
	var netErr net.Error
	switch {
	case errors.Is(err, io.EOF):
		return "服务器关闭了连接"
	case errors.Is(err, io.ErrUnexpectedEOF):
		return "应答没传完连接就断了"
	case hasText(err, "forcibly closed", "强迫关闭"), hasText(err, "connection reset", "连接被重置"):
		return "连接被对方或者网络中断"
	case errors.Is(err, context.Canceled), errors.Is(err, context.DeadlineExceeded):
		return "操作被取消"
	case errors.As(err, &netErr) && netErr.Timeout():
		return "读写超时"
	}
	return err.Error()
}

// describeErr 把一次操作失败的错误写成给用户看的中文。
// 服务器的错误应答按常见原因翻译，认不出来或者本来就不是服务器给的错误原样返回。
func describeErr(err error) string {
	var re *redisError
	if !errors.As(err, &re) {
		return err.Error()
	}
	return describeRedis(re.text)
}

// describeRedis 把服务器的错误应答翻译成中文：原因和怎么改。认不出来的原样带上。
func describeRedis(text string) string {
	lower := strings.ToLower(text)
	has := func(keys ...string) bool {
		for _, k := range keys {
			if strings.Contains(lower, k) {
				return true
			}
		}
		return false
	}
	var reason string
	switch {
	case has("wrongpass", "invalid password", "invalid username"):
		reason = "用户名或密码不对，请检查连接设置里的用户名和密码"
	case has("without any password configured"):
		reason = "服务器没有设置密码，请把连接设置里的密码清空"
	case has("noauth"):
		reason = "服务器要求认证，请在连接设置里填写密码"
	case has("noperm"):
		reason = "这个账号没有权限做这个操作，请让管理员给它加上相应的权限"
	case has("wrongtype"):
		reason = "这个键的类型不对（它不是数据流），请换一个名字，或者先在服务器上处理掉这个键"
	case has("db index is out of range"):
		reason = "库编号超出了服务器的范围，Redis 默认只有 0 到 15 号库，请改小一些"
	case has("unknown command", "unknown subcommand", "wrong number of arguments", "syntax error", "noprot"):
		reason = "服务器不支持这个命令，可能是 Redis 的版本太低，请升级服务器或者换一种方式"
	case has("loading"):
		reason = "服务器正在加载数据，请稍后再试"
	case has("readonly"):
		reason = "服务器是只读的副本，不能写入，请连接主服务器"
	case has("misconf"):
		reason = "服务器因为配置问题拒绝写入（例如持久化出错），请联系管理员"
	case has("busy"):
		reason = "服务器正忙（例如正在执行脚本），请稍后再试"
	case has("max number of clients"):
		reason = "服务器的连接数已满，请联系管理员"
	case has("oombadoperation", "oom command not allowed"):
		reason = "服务器内存不够，拒绝了这个操作"
	}
	if reason == "" {
		return "服务器拒绝了这次操作：" + text
	}
	return fmt.Sprintf("%s（服务器应答：%s）", reason, text)
}

// isAuthErr 判断一个错误是不是认证没通过：密码不对，或者服务器要求认证。连接断了这类不算。
func isAuthErr(err error) bool {
	var re *redisError
	if !errors.As(err, &re) {
		return false
	}
	return hasPrefixFold(re.text, "wrongpass") || hasPrefixFold(re.text, "noauth") || hasPrefixFold(re.text, "invalid password")
}

// hasPrefixFold 判断 s 是不是以 prefix 开头，不区分英文字母大小写。
func hasPrefixFold(s, prefix string) bool {
	return len(s) >= len(prefix) && strings.EqualFold(s[:len(prefix)], prefix)
}

// typeName 把 TYPE 命令给的键类型名换成中文。
func typeName(typ string) string {
	switch typ {
	case "string":
		return "字符串"
	case "list":
		return "列表"
	case "set":
		return "集合"
	case "zset":
		return "有序集合"
	case "hash":
		return "哈希"
	case "stream":
		return "数据流"
	case "none":
		return "不存在"
	}
	return typ
}
