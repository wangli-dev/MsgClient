package rocketmq

import (
	"context"
	"errors"
	"fmt"
	"net"
	"runtime"
	"strconv"
	"strings"
	"syscall"

	mqerrors "github.com/apache/rocketmq-client-go/v2/errors"
	"github.com/apache/rocketmq-client-go/v2/primitive"
)

// wsaECONNREFUSED 是 Windows 上“连接被拒绝”的错误码。Windows 的 syscall 包没有把它和通用的 ECONNREFUSED 对应起来，
// errors.Is 认不出来，只能按数值比；比较只在 Windows 上做，别的系统上不会出现这个数值。
const wsaECONNREFUSED = 10061

// brokerCodeText 是 Broker 的应答码里适配器会遇到、并且用户能做点什么的那几个。
var brokerCodeText = map[int16]string{
	1:  "服务器内部错误",
	2:  "服务器忙，稍后再试",
	14: "服务不可用，Broker 可能正在启动或者关闭",
	16: "没有权限；服务器开了 ACL 时请检查 AccessKey 和 SecretKey",
	17: "主题不存在，请先在服务器上建好这个主题",
	25: "消息不合法，检查消息体和标签的写法",
}

// describe 把底层的错误翻译成简短的中文原因。认不出来的原样带上，不丢信息。
func describe(err error) string {
	switch {
	case err == nil:
		return ""
	case errors.Is(err, context.DeadlineExceeded), errors.Is(err, mqerrors.ErrRequestTimeout):
		return "等待应答超时"
	case isRefused(err):
		return "连接被拒绝，这个端口上没有程序在监听"
	case errors.Is(err, mqerrors.ErrService), errors.Is(err, mqerrors.ErrNotRunning):
		return "连接已经关闭"
	}
	var dns *net.DNSError
	if errors.As(err, &dns) {
		return "解析不了主机名"
	}
	var broker primitive.MQBrokerErr
	if errors.As(err, &broker) {
		return brokerText(broker.ResponseCode, broker.ErrorMessage)
	}
	return err.Error()
}

// isRefused 判断是不是“连接被拒绝”。
func isRefused(err error) bool {
	if errors.Is(err, syscall.ECONNREFUSED) {
		return true
	}
	if runtime.GOOS != "windows" {
		return false
	}
	var errno syscall.Errno
	return errors.As(err, &errno) && errno == wsaECONNREFUSED
}

// brokerText 把 Broker 的应答码翻译成中文，认不出的应答码带上原始说明。
func brokerText(code int16, remark string) string {
	text := "服务器拒绝了请求"
	if t, ok := brokerCodeText[code]; ok {
		text = t
	}
	if remark == "" {
		return fmt.Sprintf("%s（返回码 %d）", text, code)
	}
	return fmt.Sprintf("%s（返回码 %d：%s）", text, code, remark)
}

// brokerReject 认出库在 Broker 拒收时给的文字，形如 "CODE: 17, DESC: topic not exist"，取出应答码和说明。
func brokerReject(err error) (int16, string, bool) {
	rest, ok := strings.CutPrefix(err.Error(), "CODE:")
	if !ok {
		return 0, "", false
	}
	codeText, remark, _ := strings.Cut(rest, "DESC:")
	code, e := strconv.Atoi(strings.Trim(codeText, " ,"))
	if e != nil {
		return 0, "", false
	}
	return int16(code), strings.TrimSpace(remark), true
}

// sendError 把发送失败的底层错误翻译成中文，topic 用来说明是哪个主题的问题。
func sendError(topic string, err error) error {
	switch {
	case errors.Is(err, context.Canceled), errors.Is(err, mqerrors.ErrService), errors.Is(err, mqerrors.ErrNotRunning):
		return errors.New("发送失败：连接在 Broker 确认之前已经关闭，这条消息可能没有存上")
	case errors.Is(err, context.DeadlineExceeded):
		return fmt.Errorf("发送失败：Broker 在 %s 内没有确认，主题 %s 的这条消息可能没有存上", opTimeout, topic)
	case errors.Is(err, mqerrors.ErrRequestTimeout):
		return fmt.Errorf("发送失败：Broker 没有应答，主题 %s 的这条消息可能没有存上。请确认 Broker 正在运行", topic)
	case strings.Contains(err.Error(), "route info not found"):
		return fmt.Errorf("发送失败：NameServer 上查不到主题 %s 的路由，主题可能不存在，请先在服务器上建好", topic)
	}
	if code, remark, ok := brokerReject(err); ok {
		return fmt.Errorf("发送失败：Broker 拒收了发往主题 %s 的这条消息，%s", topic, brokerText(code, remark))
	}
	return fmt.Errorf("发送失败：%s", describe(err))
}

// consumerStartError 把消费者启动失败的底层错误翻译成中文，subs 是这次启动要订阅的集合。
func consumerStartError(err error, subs []subscription) error {
	topics := make([]string, 0, len(subs))
	for _, sub := range subs {
		topics = append(topics, sub.topic)
	}
	switch {
	case errors.Is(err, mqerrors.ErrCreated):
		return errors.New("启动消费者失败：同一个客户端上已经有一个同名的消费组在跑，请换一个消费组名")
	case strings.Contains(err.Error(), "route info not found"):
		return fmt.Errorf("启动消费者失败：NameServer 上查不到要消费的主题（%s）的路由。主题可能不存在，或者 Broker 还没在 NameServer 上登记完；请确认主题已经在服务器上建好",
			strings.Join(topics, "、"))
	}
	return fmt.Errorf("启动消费者失败：%s", describe(err))
}
