package app

import (
	"crypto/tls"
	"net"
	"net/http"
	"net/url"
	"os"
	"strings"
	"time"
)

// newHTTPClient 建一个访问外网用的 HTTP 客户端（新版本的检查、AI 供应商用它）。
// 代理的取法：环境变量里设了 HTTP(S)_PROXY 就按环境变量；没设时用系统设置里的代理服务器
// （Windows 上“Internet 选项 → 连接 → 局域网设置”）。Go 的网络库只认环境变量，而系统代理是更常见的写法，
// 不读它的话浏览器打得开的站点这里连不上。两处都没有就直连。
// 不给整个请求设总时限：下载安装包、模型一段一段往外吐回答，都要按需长时间连着，时限交给调用方的 context。
// 每次新建一个客户端：闲着的连接 30 秒就收掉，不然一轮回答一个连接池，用过的都挂着不放手。
func newHTTPClient() *http.Client {
	return &http.Client{Transport: &http.Transport{Proxy: proxyFunc(), IdleConnTimeout: 30 * time.Second}}
}

// newProviderHTTPClient 建一个给模型供应商用的客户端。skipTLS 为真时不校验证书（自签名网关要用），
// 其它取代理、超时的规则和 newHTTPClient 一样。
// @param skipTLS 是否跳过 TLS 证书校验
// @return 新的 HTTP 客户端
func newProviderHTTPClient(skipTLS bool) *http.Client {
	tr := &http.Transport{Proxy: proxyFunc(), IdleConnTimeout: 30 * time.Second}
	if skipTLS {
		tr.TLSClientConfig = &tls.Config{InsecureSkipVerify: true}
	}
	return &http.Client{Transport: tr}
}

// proxyFunc 返回网络请求挑代理的规则，取法见 newHTTPClient。
func proxyFunc() func(*http.Request) (*url.URL, error) {
	if !envProxySet() {
		if server, bypass := systemProxy(); server != "" {
			return systemProxyFunc(server, bypass)
		}
	}
	return http.ProxyFromEnvironment
}

// envProxySet 判断环境变量里设没设 Go 认的代理。只看 HTTP(S)_PROXY：它和后面用的 http.ProxyFromEnvironment 认的是同一组，
// ALL_PROXY 它不认——把 ALL_PROXY 算进来会在只有它的时候跳过系统代理、实际却是直连。
func envProxySet() bool {
	for _, k := range []string{"HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"} {
		if os.Getenv(k) != "" {
			return true
		}
	}
	return false
}

// systemProxyFunc 按系统设置里的代理服务器挑代理。server 可能只写了一个地址（什么协议都用它），
// 也可能按协议写了几条（http=…;https=…;socks=…）；bypass 是“不使用代理的服务器”那一串，命中的地址直连。
func systemProxyFunc(server, bypass string) func(*http.Request) (*url.URL, error) {
	one := map[string]*url.URL{}
	for _, item := range strings.Split(server, ";") {
		item = strings.TrimSpace(item)
		if item == "" {
			continue
		}
		scheme, addr := "", item
		if i := strings.IndexByte(item, '='); i > 0 {
			scheme, addr = strings.ToLower(item[:i]), item[i+1:]
		}
		if u := parseProxy(addr, scheme); u != nil {
			if one[scheme] == nil {
				one[scheme] = u
			}
			if one[""] == nil {
				one[""] = u
			}
		}
	}
	return func(req *http.Request) (*url.URL, error) {
		if bypassHost(req.URL.Hostname(), bypass) {
			return nil, nil
		}
		if u := one[strings.ToLower(req.URL.Scheme)]; u != nil {
			return u, nil
		}
		// 没给这个协议单写一条的，用 socks= 那一条（它是系统给没写到的协议兜底的），再没有就用那一条什么协议都用的
		if u := one["socks"]; u != nil {
			return u, nil
		}
		return one[""], nil
	}
}

// parseProxy 把代理服务器的地址写成 URL；没写协议的按 HTTP 代理算，socks 按 socks5 算。写得不认得时返回空。
// @param addr 代理服务器的地址
// @param kind 系统里这一条前面写的协议（http、https、socks…），只写了一个地址时是空的
func parseProxy(addr, kind string) *url.URL {
	if !strings.Contains(addr, "://") {
		addr = "http://" + addr
		if kind == "socks" || kind == "socks5" {
			// 写成 socks=… 的按 socks5 用（Go 的网络库只认 socks5://）；照 HTTP 代理去连它的端口是连不上的
			addr = "socks5://" + addr
		}
	}
	u, err := url.Parse(addr)
	if err != nil || u.Host == "" {
		return nil
	}
	if u.Scheme == "socks" {
		u.Scheme = "socks5"
	}
	return u
}

// bypassHost 说访问 host 要不要绕开代理。回环地址永远直连；其余的看系统里“不使用代理的服务器”那一串：
// 分号隔开，可以写 localhost、127.*、10.*、192.168.*、*.corp.com，<local> 指不带点的计算机名。
func bypassHost(host, override string) bool {
	host = strings.ToLower(host)
	if host == "localhost" {
		return true
	}
	if ip := net.ParseIP(host); ip != nil {
		return ip.IsLoopback()
	}
	for _, item := range strings.Split(override, ";") {
		item = strings.ToLower(strings.TrimSpace(item))
		switch {
		case item == "":
		case item == "<local>":
			if !strings.Contains(host, ".") {
				return true
			}
		case wildMatch(host, item):
			return true
		}
	}
	return false
}

// wildMatch 是只有 * 和 ? 的通配匹配：* 对上任意一段，? 对上一个字符。
func wildMatch(s, p string) bool {
	for len(p) > 0 {
		switch p[0] {
		case '*':
			rest := strings.TrimLeft(p, "*")
			for i := 0; i <= len(s); i++ {
				if wildMatch(s[i:], rest) {
					return true
				}
			}
			return false
		case '?':
			if s == "" {
				return false
			}
			s, p = s[1:], p[1:]
		default:
			if s == "" || s[0] != p[0] {
				return false
			}
			s, p = s[1:], p[1:]
		}
	}
	return s == ""
}
