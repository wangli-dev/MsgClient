package app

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
	"strconv"
	"strings"
	"time"
)

// 管理接口的几个限额。
const (
	brokerAPITimeout = 20 * time.Second // 一次请求的总时限
	brokerAPIPage    = 1000             // 一页最多取多少条
	brokerAPIMaxPage = 200              // 最多取多少页，防止分页停不下来
)

// emqxDefaultPort 是 EMQX 的管理接口默认端口，和它自带的控制台是同一个。
const emqxDefaultPort = "18083"

// FetchClients 通过 Broker 的管理接口取回它上面全部的客户端和这些客户端的订阅，替换掉客户端面板里原来的列表。
// 目前支持 EMQX 4 和 5。接口的地址、账号和版本用 SetBrokerAPI 设置，地址没填时按连接的地址推算。
// 接口给的是此刻的全量，所以之前靠上下线事件记下的客户端不再保留。返回取回的个数。
func (a *App) FetchClients(id string) (int, error) {
	s, err := a.session(id)
	if err != nil {
		return 0, err
	}
	conn := s.conn
	if conn.Protocol != ProtocolMQTT {
		return 0, fmt.Errorf("只有 MQTT 的 Broker 有管理接口")
	}
	// 管理接口的账号是连接开着的时候填的，只写进了存储；会话手里那份是建立连接时的。用存储里最新的
	if latest, ok := a.store.Get(id); ok {
		conn = latest
	}
	api := conn.MQTT.API
	if api == nil || api.Key == "" {
		return 0, fmt.Errorf("还没有填写管理接口的账号，请先在旁边的设置里填写")
	}
	secret := a.store.APISecret(id)
	if secret == "" {
		return 0, fmt.Errorf("还没有填写管理接口的密码，请先在旁边的设置里填写")
	}
	base, host, err := brokerAPIBase(api.URL, conn)
	if err != nil {
		return 0, err
	}
	tlsCfg, err := conn.MQTT.TLS.Build(host)
	if err != nil {
		return 0, err
	}
	if tlsCfg == nil && strings.HasPrefix(base, "https://") {
		// 连接本身没配证书设置时，加密的接口也要有主机名才能校验证书
		tlsCfg = &tls.Config{ServerName: host, MinVersion: tls.VersionTLS12}
	}
	tr := http.DefaultTransport.(*http.Transport).Clone()
	tr.TLSClientConfig = tlsCfg
	defer tr.CloseIdleConnections()
	client := &http.Client{Timeout: brokerAPITimeout, Transport: tr}
	ctx, cancel := context.WithTimeout(context.Background(), brokerAPITimeout)
	defer cancel()

	ver := api.Version
	if ver == "" || ver == "auto" {
		if ver, err = emqxDetect(ctx, client, base, api.Key, secret); err != nil {
			return 0, err
		}
	}
	clients, err := emqxClients(ctx, client, base, ver, api.Key, secret)
	if err != nil {
		return 0, err
	}
	// 订阅单独取。老版本的接口可能没有这一项，取不到时客户端照样列出来，只是订阅是空的
	subs, subErr := emqxSubs(ctx, client, base, ver, api.Key, secret)
	for i := range clients {
		clients[i].Source, clients[i].Subs = "api", subs[clients[i].ID]
	}
	s.clientsMu.Lock()
	s.clients = make(map[string]*ClientInfo, len(clients))
	for i := range clients {
		s.clients[clients[i].ID] = &clients[i]
	}
	s.clientsMu.Unlock()
	if subErr != nil {
		return len(clients), fmt.Errorf("取到了 %d 个客户端，但订阅没有取到：%v", len(clients), subErr)
	}
	return len(clients), nil
}

// brokerAPIBase 返回管理接口的地址（不带结尾的斜杠）和接口所在的主机名。
// address 填了就用它；没填时按连接的地址推算：同一台主机，连接是加密的接口就用 https，端口用 EMQX 的默认端口。
func brokerAPIBase(address string, conn Connection) (string, string, error) {
	if address != "" {
		u, err := url.Parse(strings.TrimRight(address, "/"))
		if err != nil || u.Host == "" || (u.Scheme != "http" && u.Scheme != "https") {
			return "", "", fmt.Errorf("管理接口的地址 %q 不对，要写成 http://主机:端口 或者 https://主机:端口", address)
		}
		u.Path = strings.TrimRight(u.Path, "/")
		return strings.TrimRight(u.String(), "/"), u.Hostname(), nil
	}
	broker := conn.MQTT.Broker
	if !strings.Contains(broker, "://") {
		broker = "tcp://" + broker
	}
	u, err := url.Parse(broker)
	if err != nil || u.Hostname() == "" {
		return "", "", errors.New("按连接的地址推算不出管理接口的地址，请手动填写")
	}
	scheme := "http"
	switch strings.ToLower(u.Scheme) {
	case "ssl", "tls", "mqtts", "tcps", "wss":
		scheme = "https"
	}
	return scheme + "://" + net.JoinHostPort(u.Hostname(), emqxDefaultPort), u.Hostname(), nil
}

// emqxDetect 试出 EMQX 的大版本：新版的接口在就按新版算，否则按老版本算。
func emqxDetect(ctx context.Context, client *http.Client, base, key, secret string) (string, error) {
	code, err := emqxGet(ctx, client, base+"/api/v5/clients?limit=1", key, secret, new(json.RawMessage))
	if code == http.StatusOK {
		return "5", nil
	}
	// 应答码是 0 说明根本没连上，不用再试老版本了
	if code == 0 {
		return "", err
	}
	lastCode, lastErr := code, err
	code, err = emqxGet(ctx, client, base+"/api/v4/clients?_limit=1", key, secret, new(json.RawMessage))
	if code == http.StatusOK {
		return "4", nil
	}
	if code == 0 {
		return "", err
	}
	if code == http.StatusNotFound {
		// 新版和老版的接口都没有：多半是地址不对
		return "", fmt.Errorf("管理接口没有应答（应答码 %d），请核对接口的地址和端口", lastCode)
	}
	return "", fmt.Errorf("管理接口没有正常应答：%v", lastErr)
}

// emqxClient 是管理接口返回的一个客户端。4 和 5 两个版本的字段名不一样，两套都接住。
type emqxClient struct {
	ClientID    string `json:"clientid"`
	ClientID4   string `json:"client_id"`
	Username    string `json:"username"`
	IP          string `json:"ip_address"`
	IP4         string `json:"ipaddress"`
	Port        int    `json:"port"`
	ProtoVer    int    `json:"proto_ver"`
	KeepAlive   int    `json:"keepalive"`
	ConnectedAt int64  `json:"connected_at"`
	Connected   *bool  `json:"connected"` // 新版本才有的在线标志
	Node        string `json:"node"`
}

// emqxSub 是管理接口返回的一条订阅。
type emqxSub struct {
	ClientID  string `json:"clientid"`
	ClientID4 string `json:"client_id"`
	Topic     string `json:"topic"`
	QoS       byte   `json:"qos"`
}

// emqxPage 是管理接口分页返回的外壳。老版本在最外面还有一层 code 表示成没成功。
type emqxPage struct {
	Code    *int            `json:"code"` // 只有老版本有，0 表示成功
	Message string          `json:"message"`
	Data    json.RawMessage `json:"data"`
	Meta    struct {
		HasNext *bool `json:"hasnext"`
		HasMore *bool `json:"hasmore"`
	} `json:"meta"`
}

// emqxClients 一页一页取回 Broker 上全部的客户端。ver 是 EMQX 的大版本，4 或 5。
func emqxClients(ctx context.Context, client *http.Client, base, ver, key, secret string) ([]ClientInfo, error) {
	path, query, prefix := "/api/v5/clients", "limit="+strconv.Itoa(brokerAPIPage)+"&page=", "5"
	if ver == "4" {
		path, query, prefix = "/api/v4/clients", "_limit="+strconv.Itoa(brokerAPIPage)+"&_page=", "4"
	}
	var out []ClientInfo
	for page := 1; page <= brokerAPIMaxPage; page++ {
		var raw emqxPage
		_, err := emqxGet(ctx, client, base+path+"?"+query+strconv.Itoa(page), key, secret, &raw)
		if err != nil {
			return nil, fmt.Errorf("读取管理接口失败: %w", err)
		}
		if err := emqxCheck(&raw); err != nil {
			return nil, err
		}
		var list []emqxClient
		if err := json.Unmarshal(raw.Data, &list); err != nil {
			return nil, fmt.Errorf("管理接口返回的客户端列表认不出来，它可能不是 EMQX %s 的接口", prefix)
		}
		for _, c := range list {
			out = append(out, ClientInfo{
				ID: firstText(c.ClientID, c.ClientID4), Username: c.Username, IP: firstText(c.IP, c.IP4), Port: c.Port,
				ProtoVer: emqxProto(c.ProtoVer), KeepAlive: c.KeepAlive, ConnectedAt: c.ConnectedAt, Node: c.Node,
				State: emqxOnline(c), Subs: []Subscription{},
			})
		}
		if !emqxHasNext(&raw, len(list)) {
			break
		}
	}
	return out, nil
}

// emqxSubs 一页一页取回全部客户端的订阅，按客户端标识归拢。接口没有这一项时返回错误。
func emqxSubs(ctx context.Context, client *http.Client, base, ver, key, secret string) (map[string][]Subscription, error) {
	path, query := "/api/v5/subscriptions", "limit="+strconv.Itoa(brokerAPIPage)+"&page="
	if ver == "4" {
		path, query = "/api/v4/subscriptions", "_limit="+strconv.Itoa(brokerAPIPage)+"&_page="
	}
	out := make(map[string][]Subscription)
	for page := 1; page <= brokerAPIMaxPage; page++ {
		var raw emqxPage
		code, err := emqxGet(ctx, client, base+path+"?"+query+strconv.Itoa(page), key, secret, &raw)
		// 老版本的接口没有订阅列表这一项，404 就是这种情况
		if code == http.StatusNotFound {
			return nil, errors.New("这个版本的接口不提供订阅列表")
		}
		if err != nil {
			return nil, fmt.Errorf("读取管理接口失败: %w", err)
		}
		if err := emqxCheck(&raw); err != nil {
			return nil, err
		}
		var list []emqxSub
		if err := json.Unmarshal(raw.Data, &list); err != nil {
			return nil, errors.New("订阅列表的内容认不出来")
		}
		for _, sub := range list {
			id := firstText(sub.ClientID, sub.ClientID4)
			out[id] = append(out[id], Subscription{Filter: sub.Topic, QoS: sub.QoS})
		}
		if !emqxHasNext(&raw, len(list)) {
			break
		}
	}
	for id, list := range out {
		sort.Slice(list, func(i, j int) bool { return list[i].Filter < list[j].Filter })
		out[id] = list
	}
	return out, nil
}

// emqxGet 发一个带账号密码的请求，把应答的 JSON 解析进 into，返回应答码。
// 网络出错、应答不是 JSON，或者应答码不是 200 时返回错误，错误里尽量带上服务器说的原因。
func emqxGet(ctx context.Context, client *http.Client, url, key, secret string, into any) (int, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return 0, err
	}
	req.SetBasicAuth(key, secret)
	req.Header.Set("Accept", "application/json")
	resp, err := client.Do(req)
	if err != nil {
		return 0, err
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(io.LimitReader(resp.Body, 8<<20))
	if err != nil {
		return resp.StatusCode, err
	}
	if resp.StatusCode != http.StatusOK {
		// EMQX 拒绝请求时会在应答里说明原因，例如账号密码不对、接口没开
		var e emqxPage
		if json.Unmarshal(body, &e) == nil && e.Message != "" {
			return resp.StatusCode, fmt.Errorf("应答码 %d：%s", resp.StatusCode, e.Message)
		}
		return resp.StatusCode, fmt.Errorf("应答码 %d", resp.StatusCode)
	}
	if err := json.Unmarshal(body, into); err != nil {
		return resp.StatusCode, errors.New("应答的内容不是 JSON")
	}
	return resp.StatusCode, nil
}

// emqxCheck 看一次成功应答里，老版本最外层的 code 是不是 0。
func emqxCheck(raw *emqxPage) error {
	if raw.Code != nil && *raw.Code != 0 {
		return fmt.Errorf("管理接口报错：%s", raw.Message)
	}
	return nil
}

// emqxHasNext 判断还有没有下一页。分页信息的字段名在各版本里改过：较早的 5 用 hasnext，很新的版本改成了 hasmore。
// 都没有时，这一页没取满就当取完了。
func emqxHasNext(raw *emqxPage, got int) bool {
	switch {
	case raw.Meta.HasNext != nil:
		return *raw.Meta.HasNext
	case raw.Meta.HasMore != nil:
		return *raw.Meta.HasMore
	}
	return got >= brokerAPIPage
}

// emqxOnline 判断一个客户端此刻是不是在线。新版本的接口直接给了标志；老版本里没连上的客户端，连上的时间是 0。
func emqxOnline(c emqxClient) string {
	if c.Connected != nil {
		if *c.Connected {
			return "connected"
		}
		return "disconnected"
	}
	if c.ConnectedAt == 0 {
		return "disconnected"
	}
	return "connected"
}

// emqxProto 把接口里的协议版本号写成用户熟悉的样子。
func emqxProto(v int) string {
	switch v {
	case 3:
		return "3.1"
	case 4:
		return "3.1.1"
	case 5:
		return "5.0"
	case 0:
		return ""
	}
	return strconv.Itoa(v)
}

// firstText 返回第一个不为空的文本。
func firstText(a, b string) string {
	if a != "" {
		return a
	}
	return b
}
