package app

import (
	"fmt"
	"strings"

	"github.com/wangli-dev/MsgClient/internal/adapter"
)

// 这里处理订阅的重叠。MQTT 的 Broker 对一条消息会按每个匹配的订阅各投一份：同一条连接既订了 # 又订了 thing/#，
// thing/ 下的每条消息就会收到两份。所以发给 Broker 的只能是真正需要的那几个订阅——被别的订阅完全覆盖的不再重复发。
// 保存下来的订阅列表不动（那是用户的意图），退订大的那个时，再把被它罩着的小订阅补上。

// subCovers 判断过滤器 a 是不是覆盖了过滤器 b：b 能匹配到的主题，a 都能匹配到。a、b 都是带 + 和 # 的主题过滤器。
// $ 开头的系统主题不被 # 和第一级的 + 匹配。
func subCovers(a, b string) bool {
	as := strings.Split(a, "/")
	bs := strings.Split(b, "/")
	for i := range as {
		if as[i] == "#" {
			// a 到这一级就结束了，匹配剩下的所有级；但 b 是系统主题的话，# 匹配不到它
			return i == len(as)-1 && !(i == 0 && strings.HasPrefix(bs[0], "$"))
		}
		if i >= len(bs) || bs[i] == "#" {
			// b 比 a 短，或者 b 从这一级起更宽：a 覆盖不了 b
			return false
		}
		if i == 0 && strings.HasPrefix(bs[0], "$") {
			// 系统主题的第一级只能原样写
			if as[0] != bs[0] {
				return false
			}
			continue
		}
		if as[i] != "+" && as[i] != bs[i] {
			return false
		}
	}
	return len(as) == len(bs)
}

// effectiveSubs 从一份订阅里挑出真正要发给 Broker 的：被别的订阅完全覆盖、并且那个订阅的服务质量不低于它的，不用再发。
// 第二个返回值是每个不用发的订阅是被谁覆盖的（过滤器 → 覆盖它的过滤器），只用来说明原因。
func effectiveSubs(subs []Subscription) (keep []Subscription, coveredBy map[string]string) {
	for i, s := range subs {
		redundant := false
		for j, t := range subs {
			if i == j {
				continue
			}
			switch {
			case subCovers(t.Filter, s.Filter) && subCovers(s.Filter, t.Filter):
				// 两个过滤器覆盖的范围一样（多半是重复写了同一个）：留服务质量高的那个，一样高留靠前的
				if t.QoS > s.QoS || (t.QoS == s.QoS && j < i) {
					redundant = true
				}
			case t.QoS >= s.QoS && subCovers(t.Filter, s.Filter):
				redundant = true
			}
			if redundant {
				if coveredBy == nil {
					coveredBy = make(map[string]string)
				}
				coveredBy[s.Filter] = t.Filter
				break
			}
		}
		if !redundant {
			keep = append(keep, s)
		}
	}
	return keep, coveredBy
}

// subChange 是同步订阅时对一条订阅做的处理，用来写日志。
type subChange struct {
	Filter string
	QoS    byte
	Action string // subscribed：这次发了订阅；skipped：被别的订阅覆盖着，不用发；unsubscribed：这次退订了
	By     string // skipped 或者因为被覆盖而退订时，是覆盖它的那个订阅
}

// describe 把这次处理写成一句话。
func (c subChange) describe() string {
	switch c.Action {
	case "subscribed":
		if c.QoS > 0 {
			return fmt.Sprintf("已订阅，服务质量 %d", c.QoS)
		}
		return "已订阅"
	case "skipped":
		return "被 " + c.By + " 覆盖着，不重复订阅（Broker 对每个匹配的订阅各投一份，重叠的订阅会让消息重复）"
	case "unsubscribed":
		if c.By != "" {
			return "已退订：" + c.By + " 覆盖了它，不再单独订阅"
		}
		return "已退订"
	}
	return ""
}

// isClientEventFilter 判断一个过滤器是不是监听客户端上下线事件用的那两个主题。
func isClientEventFilter(filter string) bool {
	for _, f := range clientEventFilters {
		if f == filter {
			return true
		}
	}
	return false
}

// subFailure 是一条没订上的订阅：过滤器，和服务器（或者适配器）给的原因。
type subFailure struct {
	Filter string
	Err    error
}

// syncSubs 让适配器上的订阅和想要的保持一致。subs 是这条连接此刻保存着的订阅；
// withEvents 为真时再加上监听客户端上下线事件用的那两个主题。
// 只发真正需要的那几个，不再想要的退掉。先发新的、再退被覆盖的：反过来做的话，中间有一小段收不到消息。
// 被覆盖的订阅如果订不上（例如 Broker 只放行了更窄的主题、不让订 #），会退回到逐个订阅它们，免得一条消息都收不到。
// 单个订阅失败不影响别的。失败的那些按先后列在返回的切片里；返回的错误是其中第一个（带着是哪个订阅），
// 调用方要知道具体是哪几条时看切片，不要去解析错误的文字。换了适配器会话之后要先调 resetSubs。
func (s *session) syncSubs(sess adapter.Session, subs []Subscription, withEvents bool) ([]subChange, []subFailure, error) {
	s.subsMu.Lock()
	defer s.subsMu.Unlock()
	if s.sent == nil {
		s.sent = make(map[string]byte)
	}
	wanted := subs
	if withEvents {
		wanted = make([]Subscription, 0, len(subs)+len(clientEventFilters))
		wanted = append(wanted, subs...)
		for _, f := range clientEventFilters {
			wanted = append(wanted, Subscription{Filter: f})
		}
	}
	keep, coveredBy := effectiveSubs(wanted)
	keepSet := make(map[string]byte, len(keep))
	for _, k := range keep {
		keepSet[k.Filter] = k.QoS
	}
	var changes []subChange
	var failed []subFailure
	var firstErr error
	fail := func(filter string, err error) {
		failed = append(failed, subFailure{Filter: filter, Err: err})
		if firstErr == nil {
			firstErr = fmt.Errorf("%s：%w", filter, err)
		}
	}
	// 先发还缺的（服务质量变了的也在这里重发，新的订阅会替换掉原来的）
	for _, k := range keep {
		if q, ok := s.sent[k.Filter]; ok && q == k.QoS {
			continue
		}
		if err := sess.Subscribe(k.Filter, k.QoS); err != nil {
			fail(k.Filter, err)
			// 这一条订不上：多半是 Broker 的权限只放开了更窄的主题，不让订 # 这种大范围。
			// 不要因为省掉的订阅把消息全丢了，把它覆盖着的那些逐个订上，消息好歹能进来
			for _, sub := range wanted {
				if sub.Filter == k.Filter || coveredBy[sub.Filter] != k.Filter {
					continue
				}
				if _, ok := s.sent[sub.Filter]; ok {
					continue
				}
				if err := sess.Subscribe(sub.Filter, sub.QoS); err != nil {
					fail(sub.Filter, err)
					continue
				}
				s.sent[sub.Filter] = sub.QoS
				// 它现在算真正需要的订阅了，待会儿退掉多余订阅的时候不能把它退掉
				keepSet[sub.Filter] = sub.QoS
				changes = append(changes, subChange{Filter: sub.Filter, QoS: sub.QoS, Action: "subscribed"})
				// 已经单独订上了，不能再算“被覆盖着跳过”
				delete(coveredBy, sub.Filter)
			}
			continue
		}
		s.sent[k.Filter] = k.QoS
		changes = append(changes, subChange{Filter: k.Filter, QoS: k.QoS, Action: "subscribed"})
	}
	// 再退掉不再想要的。退掉的原因多半是现在被别的订阅覆盖了，记下是谁，日志里说得清楚
	for f, q := range s.sent {
		if _, ok := keepSet[f]; ok {
			continue
		}
		if err := sess.Unsubscribe(f); err != nil {
			fail(f, err)
			continue
		}
		delete(s.sent, f)
		changes = append(changes, subChange{Filter: f, QoS: q, Action: "unsubscribed", By: coveredBy[f]})
	}
	// 被覆盖而没发的也列出来，日志里要说清楚为什么没发。同一个过滤器在列表里出现两次时只说一次
	for _, sub := range wanted {
		if by, ok := coveredBy[sub.Filter]; ok {
			changes = append(changes, subChange{Filter: sub.Filter, QoS: sub.QoS, Action: "skipped", By: by})
			delete(coveredBy, sub.Filter)
		}
	}
	return changes, failed, firstErr
}

// resetSubs 记下“适配器上现在没有任何订阅”：换了一个新的适配器会话之后调用。
func (s *session) resetSubs() {
	s.subsMu.Lock()
	s.sent = make(map[string]byte)
	s.subsMu.Unlock()
}

// subWasSent 判断一个过滤器此刻是不是单独发给了 Broker（被别的订阅覆盖着的没有单独发）。
func (s *session) subWasSent(filter string) bool {
	s.subsMu.Lock()
	defer s.subsMu.Unlock()
	_, ok := s.sent[filter]
	return ok
}

// logSubChanges 把同步订阅的结果里属于保存着的订阅的那部分写进操作日志，监听用的那两个主题不算（它们记在“客户端”一类里）。
func (s *session) logSubChanges(changes []subChange) {
	for _, ch := range changes {
		if isClientEventFilter(ch.Filter) {
			continue
		}
		level := LogInfo
		if ch.Action == "subscribed" {
			level = LogOK
		}
		s.logTopic(LogSub, level, ch.Filter, ch.describe())
	}
}
