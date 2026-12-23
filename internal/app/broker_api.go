package app

import (
	"bytes"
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
	"sync"
	"time"

	"github.com/wangli-dev/MsgClient/internal/adapter/kafka"
	"github.com/wangli-dev/MsgClient/internal/core"
)

// 管理接口的几个限额。
const (
	brokerAPITimeout = 20 * time.Second // 一次请求的总时限
	brokerAPIPage    = 1000             // 一页最多取多少条
	brokerAPIMaxPage = 200              // 最多取多少页，防止分页停不下来
	brokerAPIBodyMax = 8 << 20          // 一次应答最多读多少字节
	localTopicsMax   = 5000             // 从主题树上最多列出多少个主题
)

// emqxDefaultPort 是 EMQX 的管理接口默认端口，和它自带的控制台是同一个。
const emqxDefaultPort = "18083"

// brokerAPI 是调 Broker 管理接口要用的一组东西。
type brokerAPI struct {
	client *http.Client
	base   string // 接口的根地址，不带结尾的斜杠，例如 http://主机:18083
	ver    string // EMQX 的大版本：4 或 5
	key    string // 账号：API Key，或者控制台的管理员用户名
	secret string // 密码：API Secret，或者控制台的管理员密码
	mu     sync.Mutex
	token  string // EMQX 5/6 用控制台账号登录后拿到的令牌（2026-12-21 用户：控制台账号密码正常，工具却提示账号密码不对）
}

// NormalizeBrokerAPIURL 把用户填的管理接口地址整理成可以直接往后面拼接口路径的根地址。
// 下面几种写法都认：http://主机:端口、https://主机:端口/前缀、主机:端口（默认 http）、主机（默认端口 18083），
// 以及直接从浏览器里复制过来的控制台页面地址（例如 http://主机:18083/#/dashboard、http://主机:18083/dashboard、带 index.html 的）。
func NormalizeBrokerAPIURL(address string) (string, error) {
	address = strings.TrimSpace(address)
	if i := strings.Index(address, "#"); i >= 0 {
		// # 后面是单页应用的路由，和接口没有关系
		address = address[:i]
	}
	address = strings.TrimRight(address, "/")
	if address == "" {
		return "", errors.New("管理接口的地址不能为空")
	}
	if !strings.Contains(address, "://") {
		address = "http://" + address
	}
	u, err := url.Parse(address)
	if err != nil || u.Host == "" || (u.Scheme != "http" && u.Scheme != "https") {
		return "", errors.New("管理接口的地址要写成 http://主机:端口 或者 https://主机:端口，也可以只填主机和端口")
	}
	host := u.Host
	if _, _, err := net.SplitHostPort(host); err != nil {
		// 没写端口：补上 EMQX 的默认端口
		host = net.JoinHostPort(host, emqxDefaultPort)
	}
	// 路径：经过反向代理时接口可能挂在一个前缀下面，要留着；控制台页面的路径要去掉
	path := strings.TrimRight(u.Path, "/")
	if i := strings.Index(path, "/api/"); i >= 0 {
		path = path[:i]
	} else {
		var kept []string
		for _, s := range strings.Split(strings.Trim(path, "/"), "/") {
			// 控制台页面从这里开始：dashboard 是 5.x 的页面路径，login 是 4.x 的
			if s == "" || s == "dashboard" || s == "login" || strings.HasSuffix(strings.ToLower(s), ".html") {
				break
			}
			kept = append(kept, s)
		}
		path = ""
		if len(kept) > 0 {
			path = "/" + strings.Join(kept, "/")
		}
	}
	return u.Scheme + "://" + host + path, nil
}

// brokerAPIBase 返回管理接口的根地址（不带结尾的斜杠）和接口所在的主机名。
// address 填了就用它，写法见 NormalizeBrokerAPIURL；没填时按连接的地址推算：同一台主机，
// 连接是加密的接口就用 https，端口用 EMQX 的默认端口。
func brokerAPIBase(address string, conn Connection) (string, string, error) {
	if strings.TrimSpace(address) != "" {
		base, err := NormalizeBrokerAPIURL(address)
		if err != nil {
			return "", "", err
		}
		u, _ := url.Parse(base)
		return base, u.Hostname(), nil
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

// brokerAPIOf 按连接最新的设置准备好管理接口。管理接口的账号是连接开着的时候也能改的，只写进了存储，所以从存储里取。
// 接口的地址没填时按连接的地址推算，conn 里只要 MQTT 那部分的地址被用到。
func (a *App) brokerAPIOf(conn Connection) (*brokerAPI, error) {
	api := conn.MQTT.API
	if api == nil || api.Key == "" {
		return nil, errors.New("还没有填写管理接口的账号，请在“服务器上的主题”窗口或者“客户端”页的设置里填写")
	}
	secret := a.store.APISecret(conn.ID)
	if secret == "" {
		return nil, errors.New("还没有填写管理接口的密码，请在“服务器上的主题”窗口或者“客户端”页的设置里填写")
	}
	return makeBrokerAPI(conn, *api, secret)
}

// makeBrokerAPI 按给定的账号和密码准备管理接口，连一下确认版本。api.Version 是 auto（或者没填）时先识别 EMQX 的大版本。
func makeBrokerAPI(conn Connection, api BrokerAPI, secret string) (*brokerAPI, error) {
	base, host, err := brokerAPIBase(api.URL, conn)
	if err != nil {
		return nil, err
	}
	tlsCfg, err := conn.MQTT.TLS.Build(host)
	if err != nil {
		return nil, err
	}
	if tlsCfg == nil && strings.HasPrefix(base, "https://") {
		// 连接本身没配证书设置时，加密的接口也要有主机名才能校验证书
		tlsCfg = &tls.Config{ServerName: host, MinVersion: tls.VersionTLS12}
	}
	tr := http.DefaultTransport.(*http.Transport).Clone()
	tr.TLSClientConfig = tlsCfg
	ver := strings.TrimSpace(api.Version)
	if ver == "auto" {
		ver = ""
	}
	b := &brokerAPI{
		client: &http.Client{Timeout: brokerAPITimeout, Transport: tr}, base: base,
		ver: ver, key: strings.TrimSpace(api.Key), secret: secret,
	}
	if b.ver == "" {
		ctx, cancel := context.WithTimeout(context.Background(), brokerAPITimeout)
		defer cancel()
		if b.ver, err = b.detect(ctx); err != nil {
			tr.CloseIdleConnections()
			return nil, err
		}
	}
	return b, nil
}

// close 释放管理接口的连接。用完都要调一次。
func (b *brokerAPI) close() {
	if tr, ok := b.client.Transport.(*http.Transport); ok {
		tr.CloseIdleConnections()
	}
}

// emqxMessage 是 EMQX 拒绝请求时的应答。EMQX 5/6 的 code 是字符串（例如 BAD_API_KEY_OR_SECRET），
// EMQX 4 的 code 是数字，所以这里只取 message，不碰 code 的类型。
type emqxMessage struct {
	Message string `json:"message"`
}

// bearer 取出当前登录令牌。没登录过时返回空串，按 API Key 走 Basic 认证。
func (b *brokerAPI) bearer() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.token
}

// login 用控制台的用户名和密码登录 EMQX 5/6 的管理接口，拿一个令牌（POST /api/v5/login）。
// EMQX 5/6 的 REST 接口用 API Key 走 Basic 认证，控制台账号密码走不通；但控制台账号可以通过登录接口换一个
// Bearer 令牌（2026-12-21 用户：浏览器里 admin 能登录，工具却提示账号或密码不对）。
func (b *brokerAPI) login(ctx context.Context) error {
	body, err := json.Marshal(struct {
		Username string `json:"username"`
		Password string `json:"password"`
	}{b.key, b.secret})
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, b.base+"/api/v5/login", bytes.NewReader(body))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json")
	resp, err := b.client.Do(req)
	if err != nil {
		return fmt.Errorf("连不上管理接口：%w", err)
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, brokerAPIBodyMax))
	if err != nil {
		return err
	}
	if resp.StatusCode != http.StatusOK {
		var m emqxMessage
		text := ""
		if json.Unmarshal(raw, &m) == nil && m.Message != "" {
			text = m.Message
		}
		if resp.StatusCode == http.StatusUnauthorized && text == "" {
			text = "账号或密码不对"
		}
		if text == "" {
			text = "服务器没有说明原因"
		}
		return &emqxError{code: resp.StatusCode, text: text}
	}
	var out struct {
		Token string `json:"token"`
	}
	if err := json.Unmarshal(raw, &out); err != nil || out.Token == "" {
		return errors.New("管理接口的登录应答认不出来，它可能不是 EMQX 5/6 的管理接口")
	}
	b.mu.Lock()
	b.token = out.Token
	b.mu.Unlock()
	return nil
}

// do 发一个带账号密码的请求。path 是 /api/v5 或者 /api/v4 开头的路径，可以带查询参数；
// body 为 nil 时不带请求体。返回应答码和应答的正文。
// 网络出错、应答码不是 200（或者 204）时返回错误，错误里带着服务器说的原因；应答码见 emqxStatus。
// EMQX 5/6 遇到 401 时改用控制台账号登录一次再重试，API Key 照旧走 Basic 认证。
func (b *brokerAPI) do(ctx context.Context, method, path string, body []byte) (int, []byte, error) {
	for attempt := 0; attempt < 2; attempt++ {
		var rd io.Reader
		if body != nil {
			rd = bytes.NewReader(body)
		}
		req, err := http.NewRequestWithContext(ctx, method, b.base+path, rd)
		if err != nil {
			return 0, nil, err
		}
		if tok := b.bearer(); tok != "" {
			req.Header.Set("Authorization", "Bearer "+tok)
		} else {
			req.SetBasicAuth(b.key, b.secret)
		}
		req.Header.Set("Accept", "application/json")
		if body != nil {
			req.Header.Set("Content-Type", "application/json")
		}
		resp, err := b.client.Do(req)
		if err != nil {
			return 0, nil, fmt.Errorf("连不上管理接口：%w", err)
		}
		raw, readErr := io.ReadAll(io.LimitReader(resp.Body, brokerAPIBodyMax))
		resp.Body.Close()
		if readErr != nil {
			return resp.StatusCode, raw, readErr
		}
		// EMQX 5/6 不认控制台账号的 Basic 认证：登录换一个令牌，再把这次请求重发一遍
		if resp.StatusCode == http.StatusUnauthorized && attempt == 0 && (b.ver == "" || b.ver == "5") {
			if err := b.login(ctx); err != nil {
				return resp.StatusCode, raw, err
			}
			continue
		}
		if resp.StatusCode != http.StatusOK && resp.StatusCode != http.StatusNoContent {
			// EMQX 拒绝请求时会在应答里说明原因，例如账号密码不对、接口没开
			var m emqxMessage
			if json.Unmarshal(raw, &m) == nil && m.Message != "" {
				return resp.StatusCode, raw, &emqxError{code: resp.StatusCode, text: m.Message}
			}
			return resp.StatusCode, raw, &emqxError{code: resp.StatusCode, text: "服务器没有说明原因"}
		}
		return resp.StatusCode, raw, nil
	}
	return 0, nil, errors.New("管理接口没有正常应答")
}

// get 发一个读取的请求，把应答的 JSON 解析进 into。
func (b *brokerAPI) get(ctx context.Context, path string, into any) error {
	_, raw, err := b.do(ctx, http.MethodGet, path, nil)
	if err != nil {
		return err
	}
	if err := json.Unmarshal(raw, into); err != nil {
		return errors.New("管理接口的应答不是 JSON，它可能不是 EMQX 的管理接口")
	}
	return nil
}

// getText 发一个读取的请求，原样返回应答的正文。
func (b *brokerAPI) getText(ctx context.Context, path string) ([]byte, error) {
	_, raw, err := b.do(ctx, http.MethodGet, path, nil)
	return raw, err
}

// list 发一个读取的请求，把应答里的一个列表解析进 into（一个切片）。
// 老版本的接口把列表包在 {code, data} 里，这里替调用方拆开。
func (b *brokerAPI) list(ctx context.Context, path string, into any) error {
	raw, err := b.getText(ctx, path)
	if err != nil {
		return err
	}
	data, err := unwrapList(raw)
	if err != nil {
		return err
	}
	if err := json.Unmarshal(data, into); err != nil {
		return errors.New("管理接口的应答认不出来，它可能不是 EMQX 的管理接口")
	}
	return nil
}

// unwrapList 从列表接口的应答里取出列表本身：直接是数组的原样返回，包在 {code, data} 里的把 data 取出来。
// 顺便核对老版本最外层的 code。
func unwrapList(raw []byte) (json.RawMessage, error) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return nil, errors.New("管理接口的应答是空的")
	}
	if trimmed[0] == '[' {
		return trimmed, nil
	}
	var page emqxPage
	if err := json.Unmarshal(trimmed, &page); err != nil {
		return nil, errors.New("管理接口的应答不是 JSON，它可能不是 EMQX 的管理接口")
	}
	if err := emqxCheck(&page); err != nil {
		return nil, err
	}
	return bytes.TrimSpace(page.Data), nil
}

// post 发一个写入的请求，body 编码成 JSON 发出去；into 不为空时把应答解析进去。
func (b *brokerAPI) post(ctx context.Context, path string, body any, into any) error {
	raw, err := json.Marshal(body)
	if err != nil {
		return err
	}
	_, resp, err := b.do(ctx, http.MethodPost, path, raw)
	if err != nil {
		return err
	}
	if into != nil && len(bytes.TrimSpace(resp)) > 0 {
		if err := json.Unmarshal(resp, into); err != nil {
			return errors.New("管理接口的应答不是 JSON")
		}
	}
	return nil
}

// del 发一个删除的请求。
func (b *brokerAPI) del(ctx context.Context, path string) error {
	_, _, err := b.do(ctx, http.MethodDelete, path, nil)
	return err
}

// emqxError 是服务器明确拒绝时返回的错误，带着应答码，调用方按它区分各种情况。
type emqxError struct {
	code int
	text string
}

func (e *emqxError) Error() string {
	return fmt.Sprintf("应答码 %d：%s", e.code, e.text)
}

// emqxStatus 取出错误里的应答码。不是服务器给的错误（例如网络不通）时返回 0。
func emqxStatus(err error) int {
	var e *emqxError
	if errors.As(err, &e) {
		return e.code
	}
	return 0
}

// emqxDetect 试出 EMQX 的大版本：新版的接口在就按新版算，否则按老版本算。
func (b *brokerAPI) detect(ctx context.Context) (string, error) {
	code, _, errV5 := b.do(ctx, http.MethodGet, "/api/v5/clients?limit=1", nil)
	if errV5 == nil {
		return "5", nil
	}
	// 应答码是 0 说明根本没连上，不用再试老版本了
	if code == 0 {
		return "", errV5
	}
	code, _, errV4 := b.do(ctx, http.MethodGet, "/api/v4/clients?_limit=1", nil)
	if errV4 == nil {
		return "4", nil
	}
	if code == 0 {
		return "", errV4
	}
	switch {
	case emqxStatus(errV5) == http.StatusUnauthorized || emqxStatus(errV4) == http.StatusUnauthorized:
		return "", errors.New("管理接口的账号或密码不对")
	case code == http.StatusNotFound:
		// 新版和老版的接口都没有：多半是地址不对
		return "", fmt.Errorf("管理接口没有应答（应答码 %d），请核对接口的地址和端口", emqxStatus(errV5))
	}
	return "", fmt.Errorf("管理接口没有正常应答：%v", errV5)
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

// eachPage 一页一页取完一个分页的列表接口。path 是新版接口的路径，不带查询参数，例如 /api/v5/clients；
// 老版本的路径由它换算出来。每一页的 data 解析成 JSON 数组后交给 fn，fn 返回这一页解析出几项。
// 较早的 5.x 里订阅列表不分页，直接回一个数组，这时只取这一页就算完。
func (b *brokerAPI) eachPage(ctx context.Context, path string, fn func(data json.RawMessage) (int, error)) error {
	query := "limit=" + strconv.Itoa(brokerAPIPage) + "&page="
	if b.ver == "4" {
		path = strings.Replace(path, "/api/v5/", "/api/v4/", 1)
		query = "_limit=" + strconv.Itoa(brokerAPIPage) + "&_page="
	}
	for page := 1; page <= brokerAPIMaxPage; page++ {
		raw, err := b.getText(ctx, path+"?"+query+strconv.Itoa(page))
		if err != nil {
			return fmt.Errorf("读取管理接口失败: %w", err)
		}
		trimmed := bytes.TrimSpace(raw)
		paged := len(trimmed) > 0 && trimmed[0] == '{'
		data, err := unwrapList(trimmed)
		if err != nil {
			return err
		}
		got, err := fn(data)
		if err != nil {
			return err
		}
		if !paged {
			return nil
		}
		var meta emqxPage
		if json.Unmarshal(trimmed, &meta) != nil || !emqxHasNext(&meta, got) {
			return nil
		}
	}
	return nil
}

// clients 一页一页取回 Broker 上全部的客户端。
func (b *brokerAPI) clients(ctx context.Context) ([]ClientInfo, error) {
	out := []ClientInfo{}
	err := b.eachPage(ctx, "/api/v5/clients", func(data json.RawMessage) (int, error) {
		var list []emqxClient
		if err := json.Unmarshal(data, &list); err != nil {
			return 0, fmt.Errorf("管理接口返回的客户端列表认不出来，它可能不是 EMQX %s 的接口", b.ver)
		}
		for _, c := range list {
			out = append(out, ClientInfo{
				ID: firstText(c.ClientID, c.ClientID4), Username: c.Username, IP: firstText(c.IP, c.IP4), Port: c.Port,
				ProtoVer: emqxProto(c.ProtoVer), KeepAlive: c.KeepAlive, ConnectedAt: c.ConnectedAt, Node: c.Node,
				State: emqxOnline(c), Subs: []Subscription{},
			})
		}
		return len(list), nil
	})
	return out, err
}

// subs 一页一页取回全部客户端的订阅，按客户端标识归拢。
func (b *brokerAPI) subs(ctx context.Context) (map[string][]Subscription, error) {
	out := make(map[string][]Subscription)
	err := b.eachPage(ctx, "/api/v5/subscriptions", func(data json.RawMessage) (int, error) {
		var list []emqxSub
		if err := json.Unmarshal(data, &list); err != nil {
			return 0, errors.New("管理接口返回的订阅列表认不出来")
		}
		for _, sub := range list {
			id := firstText(sub.ClientID, sub.ClientID4)
			out[id] = append(out[id], Subscription{Filter: sub.Topic, QoS: sub.QoS})
		}
		return len(list), nil
	})
	if err != nil {
		// 老版本的接口没有订阅列表这一项，404 就是这种情况
		if emqxStatus(err) == http.StatusNotFound {
			return nil, errors.New("这个版本的接口不提供订阅列表")
		}
		return nil, err
	}
	for id, list := range out {
		sort.Slice(list, func(i, j int) bool { return list[i].Filter < list[j].Filter })
		out[id] = list
	}
	return out, nil
}

// topics 一页一页取回 Broker 的路由表，也就是此刻有订阅的全部主题，去重后按名字排序。
// 集群里同一个主题在各个节点上各有一条，取回的条数可能比主题数多。
func (b *brokerAPI) topics(ctx context.Context) ([]string, error) {
	seen := make(map[string]bool)
	var out []string
	err := b.eachPage(ctx, "/api/v5/topics", func(data json.RawMessage) (int, error) {
		var list []struct {
			Topic string `json:"topic"`
		}
		if err := json.Unmarshal(data, &list); err != nil {
			return 0, errors.New("管理接口返回的主题列表认不出来")
		}
		for _, t := range list {
			if t.Topic != "" && !seen[t.Topic] {
				seen[t.Topic] = true
				out = append(out, t.Topic)
			}
		}
		return len(list), nil
	})
	if err != nil && emqxStatus(err) == http.StatusNotFound {
		return nil, errors.New("这个版本的接口不提供主题列表")
	}
	sort.Strings(out)
	return out, err
}

// FetchClients 通过 Broker 的管理接口取回它上面全部的客户端和这些客户端的订阅，替换掉客户端面板里原来的列表。
// 目前支持 EMQX 4 和 5。接口的地址、账号和版本用 SetBrokerAPI 设置，地址没填时按连接的地址推算。
// 接口给的是此刻的全量，所以之前靠上下线事件记下的客户端不再保留。返回取回的个数。
func (a *App) FetchClients(id string) (int, error) {
	s, err := a.session(id)
	if err != nil {
		return 0, err
	}
	conn, ok := a.store.Get(id)
	if !ok {
		conn = s.conn
	}
	if conn.Protocol != ProtocolMQTT {
		return 0, fmt.Errorf("只有 MQTT 的 Broker 有管理接口")
	}
	b, err := a.brokerAPIOf(conn)
	if err != nil {
		return 0, err
	}
	defer b.close()
	ctx, cancel := context.WithTimeout(context.Background(), brokerAPITimeout)
	defer cancel()
	clients, err := b.clients(ctx)
	if err != nil {
		s.log(LogClient, LogFault, "从管理接口取客户端失败："+err.Error())
		return 0, err
	}
	// 订阅单独取。老版本的接口可能没有这一项，取不到时客户端照样列出来，只是订阅是空的
	subs, subErr := b.subs(ctx)
	for i := range clients {
		clients[i].Source, clients[i].Subs = "api", subs[clients[i].ID]
	}
	s.clientsMu.Lock()
	s.clients = make(map[string]*ClientInfo, len(clients))
	for i := range clients {
		s.clients[clients[i].ID] = &clients[i]
	}
	s.clientsMu.Unlock()
	text := fmt.Sprintf("从管理接口取回 %d 个客户端", len(clients))
	if subErr != nil {
		text += "，订阅没有取到：" + subErr.Error()
		s.log(LogClient, LogWarn, text)
		return len(clients), fmt.Errorf("取到了 %d 个客户端，但订阅没有取到：%v", len(clients), subErr)
	}
	s.log(LogClient, LogOK, text)
	return len(clients), nil
}

// BrokerTopic 是服务器上的一个可以订阅的主题。
type BrokerTopic struct {
	Topic      string `json:"topic"`          // 主题，按主题树上的地址写
	Kind       string `json:"kind,omitempty"` // 种类，协议自己定（例如 RabbitMQ 的 queue、exchange）；只有一种时为空
	Count      int64  `json:"count"`          // 相关的数量，例如订阅着它的客户端数；不知道时为 0
	Subscribed bool   `json:"subscribed"`     // 这条连接的订阅已经覆盖它
}

// BrokerTopicList 是服务器上的主题列表。
type BrokerTopicList struct {
	Topics    []BrokerTopic `json:"topics"`
	Source    string        `json:"source"` // api：服务器的接口；local：这条连接收到过消息的主题
	Note      string        `json:"note"`   // 给界面看的说明，没有时为空
	Truncated bool          `json:"truncated"`
}

// BrokerTopics 列出服务器上所有可以订阅的主题，给界面挑着订阅用。
// MQTT 的 Broker 通过管理接口取（目前支持 EMQX 4 和 5）；管理接口没有配置或者用不了时，退回到这条连接收到过消息的主题，并在说明里写明原因。
// Kafka 取全部的主题。
func (a *App) BrokerTopics(id string) (BrokerTopicList, error) {
	s, err := a.session(id)
	if err != nil {
		return BrokerTopicList{}, err
	}
	conn, ok := a.store.Get(id)
	if !ok {
		conn = s.conn
	}
	out := BrokerTopicList{Topics: []BrokerTopic{}}
	switch conn.Protocol {
	case ProtocolKafka:
		got, err := kafka.Metadata(context.Background(), kafkaConfig(conn, a.store.Password(id)))
		if err != nil {
			return out, err
		}
		chosen := make(map[string]bool, len(conn.Kafka.Topics))
		for _, t := range conn.Kafka.Topics {
			chosen[t] = true
		}
		out.Source = "api"
		for _, t := range got {
			out.Topics = append(out.Topics, BrokerTopic{Topic: t.Name, Count: int64(t.Partitions), Subscribed: chosen[t.Name]})
		}
		return out, nil
	}
	switch conn.Protocol {
	case ProtocolRedis, ProtocolRabbitMQ, ProtocolRocketMQ:
		// 这几个协议自己就能列：Redis 列频道和数据流，RabbitMQ 靠管理插件列队列和交换机，RocketMQ 问 NameServer
		list, err := protocolTopics(context.Background(), conn, a.store.Password(id), conn.Subscriptions)
		if err != nil {
			return out, err
		}
		out.Source, out.Topics = "api", list
		return out, nil
	}
	b, apiErr := a.brokerAPIOf(conn)
	if apiErr == nil {
		ctx, cancel := context.WithTimeout(context.Background(), brokerAPITimeout)
		topics, err := b.topics(ctx)
		cancel()
		b.close()
		if err == nil {
			out.Source = "api"
			out.Topics = markSubscribed(topics, conn.Subscriptions, nil)
			return out, nil
		}
		apiErr = err
	}
	// 管理接口用不了：列出这条连接收到过消息的主题
	out.Source = "local"
	out.Note = "管理接口用不了（" + apiErr.Error() + "），列出的是这条连接收到过消息的主题。要全部的主题就在上面填好管理接口的账号再刷新。"
	var seen []string
	s.pipe.Read(func(t *core.Tree, _ *core.Store) { seen, out.Truncated = t.Seen(localTopicsMax) })
	out.Topics = markSubscribed(seen, conn.Subscriptions, nil)
	return out, nil
}

// markSubscribed 给一批主题标上“这条连接是不是已经订阅了它”：有任何一个订阅过滤器覆盖到它就算。
func markSubscribed(topics []string, subs []Subscription, kinds map[string]string) []BrokerTopic {
	out := make([]BrokerTopic, 0, len(topics))
	for _, t := range topics {
		item := BrokerTopic{Topic: t, Kind: kinds[t]}
		for _, sub := range subs {
			if core.TopicMatch(sub.Filter, t) {
				item.Subscribed = true
				break
			}
		}
		out = append(out, item)
	}
	return out
}

// BrokerAPITest 是一次管理接口连通测试的结果。
type BrokerAPITest struct {
	OK      bool   `json:"ok"`
	Version string `json:"version"` // 识别出来的 EMQX 大版本
	Clients int64  `json:"clients"` // 服务器上此刻的客户端数；接口不肯说总数时是取到的那一页的条数
	Message string `json:"message"` // 一句话结论
	Millis  int64  `json:"millis"`  // 总耗时，毫秒
}

// TestBrokerAPI 用界面上填的地址、账号和密码试一下管理接口，告诉用户连没连上、是哪个版本的服务器。
// connID 是它属于的连接，地址没填时按这条连接的地址推算；secret 是这次要试的密码，为空时用这条连接已经保存的。
// 连不上不算调用出错：结果照样返回，原因写在 message 里。
func (a *App) TestBrokerAPI(connID string, api BrokerAPI, secret string) BrokerAPITest {
	start := time.Now()
	rep := BrokerAPITest{}
	fail := func(format string, args ...any) BrokerAPITest {
		rep.Message = fmt.Sprintf(format, args...)
		rep.Millis = time.Since(start).Milliseconds()
		return rep
	}
	var conn Connection
	if connID != "" {
		conn, _ = a.store.Get(connID)
	}
	api.URL, api.Key, api.Version = strings.TrimSpace(api.URL), strings.TrimSpace(api.Key), strings.TrimSpace(api.Version)
	if api.URL == "" && conn.ID == "" {
		return fail("请填写管理接口的地址")
	}
	if api.Key == "" {
		return fail("请填写管理接口的账号。EMQX 5/6 可以填控制台的管理员用户名，也可以填 API Key；EMQX 4 填控制台的用户名")
	}
	if secret == "" {
		secret = a.store.APISecret(connID)
	}
	if secret == "" {
		return fail("请填写管理接口的密码。EMQX 5/6 填控制台用户名对应的密码或者 API Key 的 Secret；EMQX 4 填控制台的密码")
	}
	b, err := makeBrokerAPI(conn, api, secret)
	if err != nil {
		return fail("%v", err)
	}
	defer b.close()
	rep.Version = b.ver
	ctx, cancel := context.WithTimeout(context.Background(), brokerAPITimeout)
	defer cancel()
	var page struct {
		Data []json.RawMessage `json:"data"`
		Meta struct {
			Count *int64 `json:"count"`
		} `json:"meta"`
	}
	path := "/api/v5/clients?limit=1"
	if b.ver == "4" {
		path = "/api/v4/clients?_limit=1"
	}
	if err := b.get(ctx, path, &page); err != nil {
		switch emqxStatus(err) {
		case http.StatusUnauthorized:
			return fail("账号或密码不对")
		case http.StatusForbidden:
			return fail("这个账号没有查看客户端的权限")
		}
		return fail("%v", err)
	}
	if page.Meta.Count != nil {
		rep.Clients = *page.Meta.Count
	} else {
		rep.Clients = int64(len(page.Data))
	}
	rep.OK = true
	if page.Meta.Count != nil {
		rep.Message = fmt.Sprintf("连上了 EMQX %s 的管理接口，服务器上现在有 %d 个客户端", b.ver, rep.Clients)
	} else {
		rep.Message = fmt.Sprintf("连上了 EMQX %s 的管理接口", b.ver)
	}
	rep.Millis = time.Since(start).Milliseconds()
	return rep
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

// ---------- 服务器概况：节点和告警 ----------

// BrokerNode 是 Broker 集群里的一个节点。
type BrokerNode struct {
	Name        string `json:"name"`        // 节点名
	Version     string `json:"version"`     // 版本
	Uptime      int64  `json:"uptime"`      // 已经运行了多久，毫秒；老版本的接口只给一段文字，这时是 0
	Connections int64  `json:"connections"` // 连在这个节点上的客户端数
	Load        string `json:"load"`        // 最近一分钟的处理器负载
	MemoryTotal int64  `json:"memoryTotal"` // 节点所在虚拟机分配到的内存，字节
	MemoryUsed  int64  `json:"memoryUsed"`  // 其中正在使用的，字节
}

// BrokerAlarm 是服务器上的一条告警。
type BrokerAlarm struct {
	Node          string `json:"node"`
	Name          string `json:"name"`          // 告警的名字，例如 high_system_memory_usage
	Message       string `json:"message"`       // 说明
	Severity      string `json:"severity"`      // 级别
	ActivatedAt   int64  `json:"activatedAt"`   // 开始告警的时间，毫秒时间戳
	DeactivatedAt int64  `json:"deactivatedAt"` // 解除的时间，毫秒时间戳；0 表示还在告警中
}

// BrokerOverview 是服务器的概况：有哪些节点、各自的状态，以及正在告警和已经解除的告警。
type BrokerOverview struct {
	Nodes  []BrokerNode  `json:"nodes"`
	Alarms []BrokerAlarm `json:"alarms"`
}

// looseNumber 接住接口里一会儿写成数字、一会儿写成文字的数值字段，空串和认不出的文字按 0 算。
type looseNumber float64

func (n *looseNumber) UnmarshalJSON(b []byte) error {
	s := strings.Trim(string(b), `"`)
	if s == "" || s == "null" {
		*n = 0
		return nil
	}
	f, err := strconv.ParseFloat(s, 64)
	if err != nil {
		// 例如老版本把运行时长写成“2 days, 3 hours”，认不出就当没有这一项
		f = 0
	}
	*n = looseNumber(f)
	return nil
}

// BrokerOverview 取回服务器的概况，目前支持 EMQX 4 和 5。
func (a *App) BrokerOverview(id string) (BrokerOverview, error) {
	s, err := a.session(id)
	if err != nil {
		return BrokerOverview{}, err
	}
	conn, ok := a.store.Get(id)
	if !ok {
		conn = s.conn
	}
	b, err := a.brokerAPIOf(conn)
	if err != nil {
		return BrokerOverview{}, err
	}
	defer b.close()
	ctx, cancel := context.WithTimeout(context.Background(), brokerAPITimeout)
	defer cancel()
	out := BrokerOverview{Nodes: []BrokerNode{}, Alarms: []BrokerAlarm{}}
	var nodes []struct {
		Node         string      `json:"node"`
		Name         string      `json:"name"`
		Version      string      `json:"version"`
		Uptime       looseNumber `json:"uptime"`
		Connections  looseNumber `json:"connections"`
		Connections4 looseNumber `json:"connections_cnt"`
		Load1        looseNumber `json:"load1"`
		MemoryTotal  looseNumber `json:"memory_total"`
		MemoryUsed   looseNumber `json:"memory_used"`
	}
	if err := b.list(ctx, "/api/v"+b.ver+"/nodes", &nodes); err != nil {
		return out, fmt.Errorf("读取节点信息失败: %w", err)
	}
	for _, n := range nodes {
		conns := n.Connections
		if b.ver == "4" {
			// 两个版本里这一项的字段名不一样
			conns = n.Connections4
		}
		load := ""
		if n.Load1 > 0 {
			load = strconv.FormatFloat(float64(n.Load1), 'f', 2, 64)
		}
		out.Nodes = append(out.Nodes, BrokerNode{
			Name: firstText(n.Node, n.Name), Version: n.Version, Uptime: int64(n.Uptime), Connections: int64(conns),
			Load: load, MemoryTotal: int64(n.MemoryTotal), MemoryUsed: int64(n.MemoryUsed),
		})
	}
	// 老版本的接口里运行时长是一段文字，换算不成毫秒，留空
	if b.ver == "4" {
		for i := range out.Nodes {
			out.Nodes[i].Uptime = 0
		}
	}
	alarm := func(active bool) {
		path := "/api/v" + b.ver + "/alarms"
		if b.ver == "5" {
			path += "?activated=" + strconv.FormatBool(active) + "&limit=200"
		}
		raw, err := b.getText(ctx, path)
		if err != nil {
			return
		}
		out.Alarms = append(out.Alarms, parseAlarms(raw, active)...)
	}
	alarm(true)
	if b.ver == "5" {
		alarm(false)
	}
	return out, nil
}

// parseAlarms 解析告警接口的应答。新版本是 {data: [...]}，老版本直接是一个数组；active 说明这份是不是正在告警中的。
func parseAlarms(raw []byte, active bool) []BrokerAlarm {
	var list []struct {
		Node          string `json:"node"`
		ActivatedAt   string `json:"activate_at"`
		DeactivatedAt string `json:"deactivated_at"`
		Alarm         struct {
			Name     string `json:"name"`
			Message  string `json:"message"`
			Severity string `json:"severity"`
		} `json:"alarm"`
	}
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) > 0 && trimmed[0] == '{' {
		var page struct {
			Data json.RawMessage `json:"data"`
		}
		if json.Unmarshal(trimmed, &page) != nil {
			return nil
		}
		trimmed = bytes.TrimSpace(page.Data)
	}
	if json.Unmarshal(trimmed, &list) != nil {
		return nil
	}
	out := make([]BrokerAlarm, 0, len(list))
	for _, a := range list {
		item := BrokerAlarm{Node: a.Node, Name: a.Alarm.Name, Message: a.Alarm.Message, Severity: a.Alarm.Severity}
		item.ActivatedAt = emqxTime(a.ActivatedAt)
		item.DeactivatedAt = emqxTime(a.DeactivatedAt)
		// 新版本分开取正在告警的和已经解除的；已经解除的那份里每条都带着解除的时间
		if item.DeactivatedAt == 0 && !active {
			continue
		}
		out = append(out, item)
	}
	return out
}

// emqxTime 把接口里的时间写成毫秒时间戳，认不出来时返回 0。
func emqxTime(s string) int64 {
	for _, layout := range []string{time.RFC3339Nano, time.RFC3339, "2006-01-02 15:04:05"} {
		if t, err := time.ParseInLocation(layout, s, time.Local); err == nil {
			return t.UnixMilli()
		}
	}
	return 0
}
