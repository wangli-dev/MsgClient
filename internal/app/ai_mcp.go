package app

// MCP（Model Context Protocol）的两头：
//   - 外部的 MCP 服务（ai.json 里的 mcp）：这里当客户端连上它们，把它们的工具交给模型，名字是 mcp__<服务>__<工具>；
//   - 这里自己的工具也能交给别的程序（本地 agent、别的 AI 工具）：这里起一个只听本机地址的 HTTP 服务，
//     `MsgClient.exe mcp-stdio` 是它的桥——那头的程序用标准输入输出和桥说话，桥把每个请求转给这个服务。

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/modelcontextprotocol/go-sdk/mcp"
	"github.com/wangli-dev/MsgClient/internal/ai"
)

// aiHeaderTransport 每个请求都带上另加的请求头。
type aiHeaderTransport struct {
	base    http.RoundTripper
	headers []ai.KV
}

func (t *aiHeaderTransport) RoundTrip(r *http.Request) (*http.Response, error) {
	for _, h := range t.headers {
		r.Header.Set(h.Key, ai.Expand(h.Value))
	}
	base := t.base
	if base == nil {
		base = http.DefaultTransport
	}
	return base.RoundTrip(r)
}

// aiMcpConn 是连着的一个外部 MCP 服务。
type aiMcpConn struct {
	cs     *mcp.ClientSession
	cancel context.CancelFunc
	tree   *ai.ProcTree // 用命令启动的那一个：收摊时把它带起来的进程一起结束
}

func (c *aiMcpConn) close() {
	if c.cs != nil {
		_ = c.cs.Close()
	}
	c.cancel()
	if c.tree != nil {
		c.tree.Close()
	}
}

// aiMcpClients 是现在连着的全部外部 MCP 服务和它们的工具。配置变了整批重连。
type aiMcpClients struct {
	stamp  string                // 连上时配置的样子，变了就要重连
	conns  []*aiMcpConn          // 还连着的
	tools  []ai.Tool             // 交给模型的工具
	owner  map[string]*aiMcpConn // 工具名 → 哪个服务
	remote map[string]string     // 工具名 → 它在那个服务里的原名
	ro     map[string]bool       // 工具名 → 是不是标了“只读”（没标的调用前要用户点同意）
	notes  []string              // 连不上的服务和原因
}

func (c *aiMcpClients) close() {
	for _, x := range c.conns {
		x.close()
	}
	c.conns = nil
}

// aiConnect 和一个 MCP 服务握手，最多等 wait。ctx 是这条连接活多久用的（不是这一次请求的），所以到点了自己 cancel 它：
// 握手不一定跟着 ctx 及时回来，所以它在另一个协程里等，这里到时间就走，晚了握上手的那一半由那个协程关掉。
// @param cancel 断开这条连接用的（ctx 的）
// @return 连上的会话
func aiConnect(ctx context.Context, cancel context.CancelFunc, client *mcp.Client, tr mcp.Transport, wait time.Duration) (*mcp.ClientSession, error) {
	type outcome struct {
		cs  *mcp.ClientSession
		err error
	}
	// 出错时 SDK 可能连会话一起给回来，关掉它
	finish := func(o outcome) (*mcp.ClientSession, error) {
		if o.err != nil {
			if o.cs != nil {
				_ = o.cs.Close()
				o.cs = nil
			}
			return nil, o.err
		}
		return o.cs, nil
	}
	var mu sync.Mutex // 管 left 和往 got 里放结果：两边谁先到谁定
	left := false     // 等的人已经按超时走了
	got := make(chan outcome, 1)
	go func() {
		cs, err := client.Connect(ctx, tr, nil)
		mu.Lock()
		defer mu.Unlock()
		if left {
			cancel()
			if cs != nil {
				_ = cs.Close()
			}
			return
		}
		got <- outcome{cs, err}
	}()
	timer := time.NewTimer(wait)
	defer timer.Stop()
	select {
	case o := <-got:
		return finish(o)
	case <-timer.C:
		var o outcome
		var ok bool
		mu.Lock()
		select {
		case o = <-got:
			ok = true
		default:
			left = true
		}
		mu.Unlock()
		if !ok {
			cancel()
			return nil, fmt.Errorf("%d 秒里没有握上手", int(wait/time.Second))
		}
		return finish(o)
	}
}

// dialMcp 连上一个外部 MCP 服务。握手最多等 25 秒。ctx 是这条连接活多久用的（不是这一轮提问的），
// 所以连上以后要到 shutdown 才断：一轮提问中途按了停止，不能把外部服务也带走。
func (h *aiHub) dialMcp(ctx context.Context, s AIMcpServer) (*aiMcpConn, error) {
	ctx, cancel := context.WithCancel(ctx)
	c := &aiMcpConn{cancel: cancel}
	var tr mcp.Transport
	var cmd *exec.Cmd
	if s.URL != "" {
		hc := *newHTTPClient()
		hc.Transport = &aiHeaderTransport{base: hc.Transport, headers: aiKV(s.Headers)}
		tr = &mcp.StreamableClientTransport{Endpoint: s.URL, HTTPClient: &hc}
	} else {
		env := make([]string, 0, len(s.Env))
		for _, e := range s.Env {
			env = append(env, ai.Expand(e))
		}
		var tree *ai.ProcTree
		var err error
		if cmd, tree, err = ai.Command(ctx, s.Command, s.Args, env); err != nil {
			cancel()
			return nil, err
		}
		c.tree = tree
		tr = &mcp.CommandTransport{Command: cmd}
	}
	client := mcp.NewClient(&mcp.Implementation{Name: "MsgClient", Version: Version}, nil)
	cs, err := aiConnect(ctx, cancel, client, tr, 25*time.Second)
	if err != nil {
		// 没握上手：进程可能已经起来了，把它和它带起来的进程结束掉
		if c.tree != nil {
			c.tree.Attach(cmd)
			c.tree.Close()
		}
		cancel()
		return nil, err
	}
	if c.tree != nil {
		// 进程起来了：看住它带起来的进程（npx 一类的垫片底下还有 node）
		c.tree.Attach(cmd)
	}
	c.cs = cs
	return c, nil
}

// aiMcpList 取一个服务上的全部工具（翻完每一页）。
func aiMcpList(ctx context.Context, cs *mcp.ClientSession) ([]*mcp.Tool, error) {
	// 最多等 30 秒：服务握上手了却一直不回清单时，不能让后面的对话和退出程序都卡在这里
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	var out []*mcp.Tool
	var cursor string
	for range 50 {
		res, err := cs.ListTools(ctx, &mcp.ListToolsParams{Cursor: cursor})
		if err != nil {
			return nil, err
		}
		out = append(out, res.Tools...)
		if res.NextCursor == "" {
			return out, nil
		}
		cursor = res.NextCursor
	}
	return out, nil
}

// probeMcp 连一下一个外部 MCP 服务、取它的工具清单就断开（试连、列出工具用）。
func (h *aiHub) probeMcp(ctx context.Context, s AIMcpServer) ([]string, error) {
	c, err := h.dialMcp(ctx, s)
	if err != nil {
		return nil, err
	}
	defer c.close()
	tools, err := aiMcpList(ctx, c.cs)
	if err != nil {
		return nil, err
	}
	names := make([]string, 0, len(tools))
	for _, t := range tools {
		names = append(names, t.Name)
	}
	return names, nil
}

// aiMcpSafe 把服务的名字变成能放进工具名里的样子。
func aiMcpSafe(s string) string {
	var b strings.Builder
	for _, r := range s {
		switch {
		case r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' || r == '_' || r == '-':
			b.WriteRune(r)
		default:
			b.WriteByte('_')
		}
	}
	if b.Len() == 0 {
		return "mcp"
	}
	return b.String()
}

// mcpTools 给出外部 MCP 服务的工具。配置和上一次连的时候一样就复用那次的连接，变了就整批重连。
// 连不上的服务写在 notes 里，不挡着别的。连接挂在 aiHub 的 ctx 上（见 dialMcp）；重连放在后台协程里、不占着锁：
// 有服务卡住时握手要等到超时，这一段时间里别的对话和“停止”都只是等一会儿（等的途中被停下了就不等了），
// 连上的那一批留给后面的对话用。同一时间只连一批。
func (h *aiHub) mcpTools(ctx context.Context) ([]ai.Tool, map[string]bool, []string) {
	h.mu.Lock()
	var list []AIMcpServer
	for _, s := range h.cfg.Mcp {
		if !s.Disabled && (s.URL != "" || s.Command != "") {
			list = append(list, s)
		}
	}
	h.mu.Unlock()
	raw, _ := json.Marshal(list)
	stamp := string(raw)
	for {
		if !h.lockMcp(ctx) {
			return nil, nil, nil
		}
		if h.closed {
			h.mcpMu.Unlock()
			return nil, nil, nil
		}
		if h.mcp != nil && h.mcp.stamp == stamp {
			break
		}
		if h.mcp != nil {
			h.mcp.close()
			h.mcp = nil
		}
		wait := h.mcpWait
		if wait == nil {
			wait = make(chan struct{})
			h.mcpWait = wait
			go h.connectMcpLater(list, stamp, wait)
		}
		h.mcpMu.Unlock()
		select {
		case <-wait:
		case <-ctx.Done():
			return nil, nil, nil
		}
	}
	out := h.mcp
	h.mcpMu.Unlock()
	return out.tools, out.ro, out.notes
}

// lockMcp 拿管外部 MCP 连接的锁，拿不到就每 50 毫秒再看一次；等的途中这一轮被停下了就不等了。
// @return 拿到了没有
func (h *aiHub) lockMcp(ctx context.Context) bool {
	tick := time.NewTicker(50 * time.Millisecond)
	defer tick.Stop()
	for !h.mcpMu.TryLock() {
		select {
		case <-ctx.Done():
			return false
		case <-tick.C:
		}
	}
	return true
}

// connectMcpLater 在后台连一批外部 MCP 服务，连完放进 mcp、关上 wait 让等着的对话接着走。程序已经要退出了，连上的也关掉。
// @param wait 等这一批的对话看的通道，连完关上
func (h *aiHub) connectMcpLater(list []AIMcpServer, stamp string, wait chan struct{}) {
	batch := h.connectMcp(h.ctx, list, stamp)
	h.mcpMu.Lock()
	if h.closed {
		batch.close()
	} else {
		h.mcp = batch
	}
	h.mcpWait = nil
	h.mcpMu.Unlock()
	close(wait)
}

// connectMcp 并行连上每一个外部 MCP 服务，汇总它们的工具。在后台协程里跑（connectMcpLater），不占 mcpMu。
func (h *aiHub) connectMcp(ctx context.Context, list []AIMcpServer, stamp string) *aiMcpClients {
	out := &aiMcpClients{stamp: stamp, owner: map[string]*aiMcpConn{}, remote: map[string]string{}, ro: map[string]bool{}}
	type result struct {
		conn  *aiMcpConn
		tools []*mcp.Tool
		err   error
	}
	results := make([]result, len(list))
	var wg sync.WaitGroup
	for i, s := range list {
		wg.Add(1)
		go func(i int, s AIMcpServer) {
			defer wg.Done()
			c, err := h.dialMcp(h.ctx, s)
			if err != nil {
				results[i] = result{err: err}
				return
			}
			tools, err := aiMcpList(ctx, c.cs)
			if err != nil {
				c.close()
				results[i] = result{err: err}
				return
			}
			results[i] = result{conn: c, tools: tools}
		}(i, s)
	}
	wg.Wait()
	used := map[string]bool{}
	for i, s := range list {
		r := results[i]
		if r.err != nil {
			out.notes = append(out.notes, fmt.Sprintf("MCP 服务「%s」连不上：%s", s.Name, ai.ShortErr(r.err)))
			continue
		}
		out.conns = append(out.conns, r.conn)
		// 模型按名字认工具：服务的名字里一个字母、数字都没有（整个是中文）时用序号，不然全变成下划线分不出来
		base := aiMcpSafe(s.Name)
		if strings.Trim(base, "_") == "" {
			base = "mcp" + strconv.Itoa(i+1)
		}
		prefix := "mcp__" + base + "__"
		for n := 2; used[prefix]; n++ {
			// 两个服务起了同一个名字：后一个的工具名后面加序号，免得撞在一起
			prefix = "mcp__" + base + "_" + strconv.Itoa(n) + "__"
		}
		used[prefix] = true
		for _, t := range r.tools {
			if t.Name == "" {
				continue
			}
			name := aiToolName(prefix, t.Name, used)
			var schema []byte
			if t.InputSchema != nil {
				schema, _ = json.Marshal(t.InputSchema)
			}
			if len(schema) == 0 || string(schema) == "null" {
				schema = []byte(`{"type":"object"}`)
			}
			out.tools = append(out.tools, ai.Tool{Name: name, Description: t.Description, InputSchema: schema})
			out.owner[name] = r.conn
			out.remote[name] = t.Name
			out.ro[name] = t.Annotations != nil && t.Annotations.ReadOnlyHint
		}
	}
	return out
}

// aiToolName 把“服务的开头＋工具名”变成能交给各家模型的工具名：只用字母、数字和下划线（Gemini 不认横线），
// 最长 64 个字符；used 里已经有这个名字（换过字的、截过的会撞）就在后面加序号，结果记进 used。
func aiToolName(prefix, name string, used map[string]bool) string {
	var b strings.Builder
	for _, r := range prefix + name {
		switch {
		case r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' || r == '_':
			b.WriteRune(r)
		default:
			b.WriteByte('_')
		}
	}
	base := b.String()
	if len(base) > 60 {
		base = base[:60]
	}
	out := base
	for n := 2; used[out]; n++ {
		out = base + "_" + strconv.Itoa(n)
	}
	used[out] = true
	return out
}

// callMcp 在外部 MCP 服务上运行一个工具，回来它的文字。服务自己报的错误（IsError）当失败交回去。
func (h *aiHub) callMcp(ctx context.Context, name string, args json.RawMessage) (string, error) {
	h.mcpMu.Lock()
	c := h.mcp
	h.mcpMu.Unlock()
	if c == nil {
		return "", errors.New("外部 MCP 服务现在没有连着")
	}
	conn, ok := c.owner[name]
	if !ok {
		return "", errors.New("这个工具不在外部 MCP 服务里：" + name)
	}
	if len(strings.TrimSpace(string(args))) == 0 {
		args = json.RawMessage("{}")
	}
	ctx, cancel := context.WithTimeout(ctx, 90*time.Second)
	defer cancel()
	res, err := conn.cs.CallTool(ctx, &mcp.CallToolParams{Name: c.remote[name], Arguments: args})
	if err != nil {
		// 那头的服务可能已经退了（stdio 的是它的进程没了）：这一批连接作废，下一轮按配置重新连。
		// 别的对话要是正好也在用这批里的工具，那一次会跟着失败，重发就好
		h.mcpMu.Lock()
		if h.mcp == c {
			h.mcp = nil
		}
		h.mcpMu.Unlock()
		c.close()
		return "", fmt.Errorf("%s 没有运行成功：%s", name, ai.ShortErr(err))
	}
	text := aiMcpText(res)
	if res.IsError {
		if text == "" {
			text = "工具报了错，没有说是什么"
		}
		return "", errors.New(ai.Clip(text, 2000))
	}
	if text == "" {
		return "(没有内容)", nil
	}
	return text, nil
}

// aiMcpText 把一个工具结果拼成文字：文字块原样给，别的块（图片、资源等）变成 JSON。
func aiMcpText(res *mcp.CallToolResult) string {
	var parts []string
	for _, c := range res.Content {
		if t, ok := c.(*mcp.TextContent); ok {
			parts = append(parts, t.Text)
			continue
		}
		if b, err := json.Marshal(c); err == nil {
			parts = append(parts, ai.Clip(string(b), 4000))
		}
	}
	if res.StructuredContent != nil {
		if b, err := json.Marshal(res.StructuredContent); err == nil {
			parts = append(parts, string(b))
		}
	}
	return strings.Join(parts, "\n")
}

// ---------- 这里的工具交给别的程序 ----------

// aiMcpServer 是给别的程序用的工具服务：只听本机地址，带着令牌才让用。
type aiMcpServer struct {
	srv    *mcp.Server
	http   *http.Server
	port   int
	token  string
	access string // read：只给只读的工具；write：发布、订阅、打开连接也给
	users  int    // 有几处本地 agent 在借用（设置里开着不算，那是 keep）
	keep   bool   // 设置里开着：没人借用时也不停
}

func (s *aiMcpServer) stop() {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	_ = s.http.Shutdown(ctx)
	cancel()
}

// aiToken 生成工具服务的访问令牌。
func aiToken() string {
	var b [24]byte
	if _, err := rand.Read(b[:]); err != nil {
		return strconv.FormatInt(time.Now().UnixNano(), 36) + strconv.FormatInt(time.Now().UnixNano(), 16)
	}
	return hex.EncodeToString(b[:])
}

// ensureServer 起工具服务（已经在跑、端口、令牌和权限都没变就复用），并记上一处使用，用完调 releaseServer(false)。
// keep 为真是设置里打开了它：没人借用时也不停。
func (h *aiHub) ensureServer(keep bool) (*aiMcpServer, error) {
	h.serverMu.Lock()
	defer h.serverMu.Unlock()
	h.mu.Lock()
	set := h.cfg.Settings
	h.mu.Unlock()
	keep = keep || set.McpServer
	if s := h.server; s != nil && s.access == set.McpAccess && (set.McpPort == 0 || s.port == set.McpPort) &&
		(set.McpToken == "" || s.token == set.McpToken) {
		// 设置里开着算一直留着（keep），不计进借用的人数，不然每存一次设置就多欠一次放开；只有本地 agent 跑着的时候才算借用
		if !keep {
			s.users++
		}
		s.keep = s.keep || keep
		return s, nil
	}
	if h.server != nil {
		h.server.stop()
		h.server = nil
	}
	if set.McpAccess != "write" {
		set.McpAccess = "read"
	}
	s := &aiMcpServer{token: set.McpToken, access: set.McpAccess, keep: keep}
	if s.token == "" {
		s.token = aiToken()
	}
	ln, err := net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", set.McpPort))
	if err != nil && !set.McpServer {
		// 设置里没开着工具服务时，记着的端口只是上一回借给它用的，被别的程序占了就换一个
		// （只有开着的时候端口才是登记到别的程序里的，换不得）
		ln, err = net.Listen("tcp", "127.0.0.1:0")
	}
	if err != nil {
		return nil, fmt.Errorf("工具服务起不来（本机的 %d 端口用不了）：%w", set.McpPort, err)
	}
	s.port = ln.Addr().(*net.TCPAddr).Port
	s.srv = mcp.NewServer(&mcp.Implementation{Name: aiMCPName, Version: Version}, nil)
	h.addMcpTools(s)
	handler := mcp.NewStreamableHTTPHandler(func(*http.Request) *mcp.Server { return s.srv }, &mcp.StreamableHTTPOptions{Stateless: true})
	mux := http.NewServeMux()
	mux.HandleFunc("/mcp", func(w http.ResponseWriter, r *http.Request) {
		if subtle.ConstantTimeCompare([]byte(r.Header.Get("Authorization")), []byte("Bearer "+s.token)) != 1 {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusUnauthorized)
			_, _ = w.Write([]byte(`{"error":"unauthorized"}`))
			return
		}
		handler.ServeHTTP(w, r)
	})
	s.http = &http.Server{Handler: mux, ReadHeaderTimeout: 15 * time.Second}
	go func() { _ = s.http.Serve(ln) }()
	h.server = s
	// 端口和令牌记进设置：别的程序按它来连。没记下来就别让它跑着（mcp-stdio 读的是文件里那一份，对不上就白跑）
	h.mu.Lock()
	oldPort, oldToken := h.cfg.Settings.McpPort, h.cfg.Settings.McpToken
	h.cfg.Settings.McpPort, h.cfg.Settings.McpToken = s.port, s.token
	err = h.saveLocked()
	if err != nil {
		h.cfg.Settings.McpPort, h.cfg.Settings.McpToken = oldPort, oldToken
	}
	h.mu.Unlock()
	if err != nil {
		s.stop()
		h.server = nil
		return nil, fmt.Errorf("工具服务起来了，但端口和令牌没有记进设置：%w", err)
	}
	return s, nil
}

// releaseServer 用完工具服务以后放开：没人用了、设置里也没开着，就停掉。force 为真是不管几处在用都停。
func (h *aiHub) releaseServer(force bool) {
	h.serverMu.Lock()
	defer h.serverMu.Unlock()
	s := h.server
	if s == nil {
		return
	}
	if force {
		s.keep, s.users = false, 0
	} else if s.users > 0 {
		s.users--
	}
	if s.users == 0 && !s.keep {
		s.stop()
		h.server = nil
	}
}

// serverUnkeep 是设置里把工具服务关掉了：不再一直留着它，也不替它记着借用——留着的那一处本来就不是借用。
// 还有本地 agent 在借用的不硬停（它正用着），等它们用完（releaseServer）再停。
func (h *aiHub) serverUnkeep() {
	h.serverMu.Lock()
	defer h.serverMu.Unlock()
	if s := h.server; s != nil {
		s.keep = false
		if s.users == 0 {
			s.stop()
			h.server = nil
		}
	}
}

// addMcpTools 把内置工具登到工具服务上。
// 请求头带着对话编号时（MsgClient 的本地 agent 借工具服务），写操作按那段对话的批准范围走审批；
// 别的程序连上来没有对话编号，能用到哪一步由设置里的权限定，只读时写工具直接拒绝。
func (h *aiHub) addMcpTools(s *aiMcpServer) {
	for _, t := range aiBuiltinTools(true) {
		var schema any
		_ = json.Unmarshal(t.InputSchema, &schema)
		tool := &mcp.Tool{Name: t.Name, Description: t.Description, InputSchema: schema}
		writes := false
		for i := range aiTools {
			if aiTools[i].Name == t.Name {
				writes = aiTools[i].Writes
				tool.Annotations = &mcp.ToolAnnotations{ReadOnlyHint: !writes}
			}
		}
		name := t.Name
		s.srv.AddTool(tool, func(ctx context.Context, req *mcp.CallToolRequest) (*mcp.CallToolResult, error) {
			chatID := ""
			if req.Extra != nil && req.Extra.Header != nil {
				chatID = strings.TrimSpace(req.Extra.Header.Get(aiChatHeader))
			}
			// 等用户点同意最多要 5 分钟，这里的超时要放在它后面
			wait := 60 * time.Second
			if chatID != "" {
				wait = aiApprovalWait + time.Minute
			}
			cctx, cancel := context.WithTimeout(ctx, wait)
			defer cancel()
			res := &mcp.CallToolResult{}
			turn := &aiTurn{app: h.owner, ctx: cctx}
			var text string
			var err error
			if chatID != "" {
				c, cerr := h.owner.ai.chat(chatID)
				if cerr != nil {
					err = cerr
				} else {
					turn.chat = c
					text, err = h.owner.aiCallBuiltin(turn, ai.Block{Name: name, Input: req.Params.Arguments})
				}
			} else if writes && s.access != "write" {
				err = errors.New("工具服务是只读权限：不能改动连接、订阅或发消息")
			} else {
				text, err = h.owner.runBuiltin(turn, name, req.Params.Arguments)
			}
			if err != nil {
				res.IsError = true
				text = err.Error()
			}
			res.Content = []mcp.Content{&mcp.TextContent{Text: text}}
			return res, nil
		})
	}
}

// aiConfigDir 只读地找出 AI 助手配置所在的目录（mcp-stdio 桥用）：规矩和 ResolveDataDirs 一样，
// 但不建目录、不搬旧数据——桥不是主程序，不能动用户的数据目录。
func aiConfigDir(exePath, suffix string) string {
	if d := strings.TrimSpace(os.Getenv("MSGCLIENT_DATA")); d != "" {
		return locate(filepath.Clean(d), true).Config
	}
	if homeRoot, err := defaultRoot(suffix); err == nil {
		if ch, ok := readDirChoice(homeRoot); ok {
			if from := strings.TrimSpace(ch.From); from != "" && hasConfig(from) {
				return locate(filepath.Clean(from), true).Config
			}
			if root := strings.TrimSpace(ch.Root); root != "" && hasConfig(root) {
				return locate(filepath.Clean(root), true).Config
			}
		}
		if hasConfig(homeRoot) {
			return locate(homeRoot, true).Config
		}
	}
	if old := oldExeDataRoot(exePath, suffix); old != "" && hasConfig(old) {
		return locate(old, true).Config
	}
	if legacy, err := legacyRoot(suffix); err == nil && hasConfig(legacy) {
		return locate(legacy, false).Config
	}
	if homeRoot, err := defaultRoot(suffix); err == nil {
		return locate(homeRoot, true).Config
	}
	if legacy, err := legacyRoot(suffix); err == nil {
		return locate(legacy, false).Config
	}
	return ""
}

// RunMCPStdio 是 mcp-stdio 子命令：给别的程序当桥。它用标准输入输出说 MCP，把每个请求转给正在运行的 MsgClient
// 的工具服务（本机地址，带着令牌）。回来是给 main 的退出码。exePath 是程序自己的路径，suffix 是验证实例的后缀。
func RunMCPStdio(exePath, suffix string) int {
	var cfg struct {
		Settings AISettings `json:"settings"`
	}
	if dir := aiConfigDir(exePath, suffix); dir != "" {
		if data, err := os.ReadFile(filepath.Join(dir, aiConfigFile)); err == nil {
			_ = json.Unmarshal(data, &cfg)
		}
	}
	if cfg.Settings.McpPort == 0 || cfg.Settings.McpToken == "" {
		fmt.Fprintln(os.Stderr, "MsgClient 的工具服务没有打开：在 MsgClient 的 AI 助手设置里勾上“让别的程序用这里的工具”")
		return 2
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	client := mcp.NewClient(&mcp.Implementation{Name: aiMCPName + "-bridge", Version: Version}, nil)
	headers := []ai.KV{{Key: "Authorization", Value: "Bearer " + cfg.Settings.McpToken}}
	chatID := strings.TrimSpace(os.Getenv(aiChatEnv))
	if chatID != "" {
		headers = append(headers, ai.KV{Key: aiChatHeader, Value: chatID})
	}
	hc := &http.Client{Transport: &aiHeaderTransport{headers: headers}}
	// 握手也要有时限：记着的端口被别的程序占着、它又不回话时，等着这个桥的本地 agent 不能一直挂着
	cs, err := aiConnect(ctx, cancel, client, &mcp.StreamableClientTransport{
		Endpoint: fmt.Sprintf("http://127.0.0.1:%d/mcp", cfg.Settings.McpPort), HTTPClient: hc,
	}, 15*time.Second)
	if err != nil {
		fmt.Fprintln(os.Stderr, "连不上 MsgClient 的工具服务（MsgClient 没有在运行，或者它用的不是这份数据）："+ai.ShortErr(err))
		return 2
	}
	defer cs.Close()
	tools, err := aiMcpList(ctx, cs)
	if err != nil {
		fmt.Fprintln(os.Stderr, "取不到 MsgClient 的工具清单："+ai.ShortErr(err))
		return 2
	}
	srv := mcp.NewServer(&mcp.Implementation{Name: aiMCPName, Version: Version}, nil)
	for _, t := range tools {
		tool := *t
		srv.AddTool(&tool, func(ctx context.Context, req *mcp.CallToolRequest) (*mcp.CallToolResult, error) {
			args := req.Params.Arguments
			if len(strings.TrimSpace(string(args))) == 0 {
				args = json.RawMessage("{}")
			}
			// 本地 agent 借工具服务时，写操作可能要等用户点同意（最多 5 分钟）
			wait := 90 * time.Second
			if chatID != "" {
				wait = aiApprovalWait + 2*time.Minute
			}
			cctx, cancel := context.WithTimeout(ctx, wait)
			defer cancel()
			return cs.CallTool(cctx, &mcp.CallToolParams{Name: tool.Name, Arguments: args})
		})
	}
	// 那头的程序退出时会把标准输入关上，这里就跟着结束
	if err := srv.Run(ctx, &mcp.StdioTransport{}); err != nil && !errors.Is(err, io.EOF) {
		fmt.Fprintln(os.Stderr, "MsgClient 的工具服务桥结束了："+ai.ShortErr(err))
		return 1
	}
	return 0
}
