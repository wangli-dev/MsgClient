package rabbitmq

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"sort"
	"strings"

	"github.com/wangli-dev/MsgClient/internal/adapter"
)

const (
	managePort    = "15672"  // RabbitMQ 管理插件默认的端口
	maxManageBody = 64 << 20 // 读管理接口应答的上限，防止异常的服务器把内存吃光

	kindQueue    = "queue"    // ListTopics 里队列的种类
	kindExchange = "exchange" // ListTopics 里交换机的种类
)

// queueInfo 是管理接口列出的一个队列里本程序用得到的字段。
type queueInfo struct {
	Name     string      `json:"name"`
	Messages json.Number `json:"messages"` // 队列里积压的消息数；统计没开时可能没有
}

// exchangeInfo 是管理接口列出的一个交换机里本程序用得到的字段。
type exchangeInfo struct {
	Name string `json:"name"`
}

// count 返回队列里积压的消息数，读不出来按 0 算。
func (q queueInfo) count() int64 {
	if n, err := q.Messages.Int64(); err == nil {
		return n
	}
	if f, err := q.Messages.Float64(); err == nil {
		return int64(f)
	}
	return 0
}

// ListTopics 通过 RabbitMQ 管理插件的 HTTP 接口列出这个虚拟主机里的队列和交换机，给界面挑订阅目标用。只读。
// 队列的名字写成 @队列名（可以直接当订阅过滤器），种类是 queue，数量是队列里积压的消息数；
// 交换机种类是 exchange，名字为空的默认交换机不列。先列队列再列交换机，各按名字排好。
// 管理接口用和主连接相同的账号密码，地址是 Config.ManageURL，没填时按主机和 15672 端口推算。
// ctx 是调用方的上下文，cfg 是连接参数。管理插件没启用、连不上或者账号不对时返回中文说明。
func ListTopics(ctx context.Context, cfg Config) ([]adapter.TopicInfo, error) {
	t, err := parseTarget(cfg)
	if err != nil {
		return nil, err
	}
	base, host, secure, err := manageBase(cfg.ManageURL, t)
	if err != nil {
		return nil, err
	}
	var tlsCfg *tls.Config
	if secure {
		if tlsCfg, err = cfg.TLS.Build(host); err != nil {
			return nil, err
		}
	}
	ctx, cancel := context.WithTimeout(ctx, opTimeout)
	defer cancel()
	// 用完就把空闲连接关掉，不在后台留协程
	tr := &http.Transport{Proxy: http.ProxyFromEnvironment, TLSClientConfig: tlsCfg}
	defer tr.CloseIdleConnections()
	client := &http.Client{Transport: tr}
	user, pass := t.auth(cfg)
	// 虚拟主机里的 / 要转义，不然会被当成路径的分隔符
	vhost := url.PathEscape(t.vhost)

	var queues []queueInfo
	if err := getJSON(ctx, client, base+"/api/queues/"+vhost, user, pass, &queues); err != nil {
		return nil, err
	}
	var exchanges []exchangeInfo
	if err := getJSON(ctx, client, base+"/api/exchanges/"+vhost, user, pass, &exchanges); err != nil {
		return nil, err
	}
	sort.Slice(queues, func(i, j int) bool { return queues[i].Name < queues[j].Name })
	sort.Slice(exchanges, func(i, j int) bool { return exchanges[i].Name < exchanges[j].Name })
	out := make([]adapter.TopicInfo, 0, len(queues)+len(exchanges))
	for _, q := range queues {
		out = append(out, adapter.TopicInfo{Name: "@" + q.Name, Kind: kindQueue, Count: q.count()})
	}
	for _, e := range exchanges {
		if e.Name != "" {
			out = append(out, adapter.TopicInfo{Name: e.Name, Kind: kindExchange})
		}
	}
	return out, nil
}

// manageBase 定出管理接口的根地址：配置里填了就用它，没写协议头时主连接加密按 https、否则按 http；
// 没填就按主连接的主机和 15672 端口推算，主连接加密时用 https。
// 返回根地址（结尾不带 /）、它的主机名和是否加密。raw 是配置里填的管理地址，t 是主连接的目标。
func manageBase(raw string, t target) (base, host string, secure bool, err error) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		secure = t.secure
		return manageScheme(secure) + "://" + net.JoinHostPort(t.host, managePort), t.host, secure, nil
	}
	if !strings.Contains(raw, "://") {
		raw = manageScheme(t.secure) + "://" + raw
	}
	u, err := url.Parse(raw)
	if err != nil {
		return "", "", false, fmt.Errorf("管理地址格式不对: %v", err)
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme != "http" && scheme != "https" {
		return "", "", false, fmt.Errorf("管理地址要以 http:// 或者 https:// 开头，现在写的是 %q", u.Scheme)
	}
	host = u.Hostname()
	if host == "" {
		return "", "", false, errors.New("管理地址里缺少主机名")
	}
	u.Scheme = scheme
	u.User, u.RawQuery, u.Fragment = nil, "", ""
	u.Path, u.RawPath = strings.TrimSuffix(u.Path, "/"), ""
	return u.String(), host, scheme == "https", nil
}

// manageScheme 返回管理接口该用的协议头：加密时是 https，否则是 http。
func manageScheme(secure bool) string {
	if secure {
		return "https"
	}
	return "http"
}

// getJSON 向管理接口发一个 GET 请求，把 JSON 应答解到 out 里（传指针）。
// client、user、pass 是发请求用的，rawURL 是完整的接口地址。失败时返回中文说明：是管理插件没开、连不上，还是账号不对。
func getJSON(ctx context.Context, client *http.Client, rawURL, user, pass string, out any) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, rawURL, nil)
	if err != nil {
		return fmt.Errorf("管理地址 %s 不对：%v", rawURL, err)
	}
	req.Header.Set("Accept", "application/json")
	if user != "" {
		req.SetBasicAuth(user, pass)
	}
	resp, err := client.Do(req)
	if err != nil {
		return fmt.Errorf("连不上管理接口：%s。请在服务器上启用管理插件（rabbitmq_plugins enable rabbitmq_management），"+
			"插件用的不是默认端口 15672 时，请在连接里填写管理地址", reason(err))
	}
	defer resp.Body.Close()
	switch {
	case resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden:
		return fmt.Errorf("管理接口不接收账号 %q（应答 %s），请核对账号密码，以及这个账号有没有访问这个虚拟主机的权限", user, resp.Status)
	case resp.StatusCode == http.StatusNotFound:
		return fmt.Errorf("管理接口返回了 404：服务器上可能没有启用管理插件（rabbitmq_plugins enable rabbitmq_management），"+
			"或者管理地址不对（现在用的是 %s）", rawURL)
	case resp.StatusCode != http.StatusOK:
		return fmt.Errorf("管理接口返回了意料之外的状态 %s，请确认管理地址指向的是 RabbitMQ 的管理界面", resp.Status)
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxManageBody))
	if err != nil {
		return fmt.Errorf("读取管理接口的应答失败：%s", reason(err))
	}
	if err := json.Unmarshal(body, out); err != nil {
		return fmt.Errorf("管理接口的应答不是预期的格式（%v），请确认管理地址指向的是 RabbitMQ 的管理界面", err)
	}
	return nil
}
