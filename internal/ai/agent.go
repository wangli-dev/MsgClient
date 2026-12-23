package ai

// 本地 agent（claude、codex、gemini 的命令行，或者用户自己给的一条命令）。MsgClient 不直接调模型，
// 而是把这一轮的话交给 agent，把它输出的事件归成和供应商接口一样的几种（文字、思考、工具调用、工具结果、用量）。
// 三家的事件格式是照各自的公开文档和命令行帮助写的，程序里只实测过桩。

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"
)

// treeGrace 是 agent 自己退出以后等它带起来的子进程收尾的时间：过了还没走的就结束掉
// （它们还占着输出管道的话，这边一直读不到结尾）。
const treeGrace = 2 * time.Second

// MCPEntry 是要交给本地 agent 的工具服务（MsgClient 自己的那个）。
type MCPEntry struct {
	Name    string   // 在 agent 那边登记的名字，空是 msgclient
	Command string   // 启动它的命令
	Args    []string // 命令的参数
	Env     []string // 另外给的环境变量（名字=值）
	Tools   []string // 这个工具服务里允许它用的工具名（Claude 要一个一个列出来才放行）
}

// Agent 是一轮本地 agent 的跑法。
type Agent struct {
	Kind      string   // claude | codex | gemini | custom
	Command   []string // custom：命令和固定的参数；其余三种写在这里的是自己装的位置和另外的参数（可空）
	Model     string   // 模型，空用 agent 自己的默认
	Prompt    string   // 这一轮的话
	Resume    string   // 接着上一次的会话（会话编号），空是新开一段
	Dir       string   // 运行目录，空是现在的目录
	Env       []string // 另外给的环境变量（名字=值）
	MCP       *MCPEntry
	Strict    bool   // 保留兼容：现在总是只用交给它的工具服务（不读 agent 自己配置里的 MCP）
	Reasoning string // 思考水平：low、medium、high、xhigh、max 等，空用 agent 自己的默认
	Sandbox   string // codex 的沙箱：read-only（默认）、workspace-write、danger-full-access
	Timeout   time.Duration
}

// 本地 agent 报出来的几件事，和 AgentEvent.Type 对应。
const (
	EvText    = "text"
	EvReason  = "reasoning"
	EvTool    = "tool"
	EvToolEnd = "tool_end"
	EvUsage   = "usage"
	EvSession = "session"
)

// AgentEvent 是本地 agent 运行中报出来的一件事。
type AgentEvent struct {
	Type    string `json:"type"`
	Text    string `json:"text,omitempty"`
	Name    string `json:"name,omitempty"`
	Args    string `json:"args,omitempty"`
	ID      string `json:"id,omitempty"`
	IsError bool   `json:"isError,omitempty"`
	In      int64  `json:"in,omitempty"`
	Out     int64  `json:"out,omitempty"`
}

// AgentResult 是一轮本地 agent 跑完的结果。err 是它自己报的失败原因，和返回值里的错误是同一个。
type AgentResult struct {
	Session string
	Usage   Usage
	Stop    string
	err     error
	text    bool // 自定义命令：已经出过字了，后面的空行照留
}

// tailBuffer 留着最后几 KB，报错时用。
type tailBuffer struct {
	buf []byte
	max int
}

func (b *tailBuffer) Write(p []byte) (int, error) {
	b.buf = append(b.buf, p...)
	if len(b.buf) > b.max {
		b.buf = append([]byte(nil), b.buf[len(b.buf)-b.max:]...)
	}
	return len(p), nil
}

func (b *tailBuffer) Text() string { return string(b.buf) }

// RunAgent 跑一轮本地 agent：话从标准输入给（codex 接着上一次的会话时只能当参数给），运行中的事一件一件报出来，
// 结束时给出这一轮的会话编号和用量。
func RunAgent(ctx context.Context, a Agent, emit func(AgentEvent)) (AgentResult, error) {
	res := AgentResult{Stop: "end"}
	name, argv, env, cleanup, err := a.command()
	if cleanup != nil {
		defer cleanup()
	}
	if err != nil {
		return res, err
	}
	if a.Timeout > 0 {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, a.Timeout)
		defer cancel()
	}
	cctx, cancel := context.WithCancel(ctx)
	defer cancel()
	cmd, tree := newCmd(cctx, name, argv...)
	cmd.Dir = a.Dir
	cmd.Env = append(os.Environ(), append(a.Env, env...)...)
	// agent 退出了，它带起来的子进程还占着输出管道时最多等这么久：时间一到就关管道，不然读不到结尾
	cmd.WaitDelay = treeGrace
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return res, err
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return res, err
	}
	errs := &tailBuffer{max: 4096}
	cmd.Stderr = errs
	if err := cmd.Start(); err != nil {
		return res, fmt.Errorf("启动不了 %s：%w", a.display(), err)
	}
	// 启动以后马上看住它和它带起来的进程：上下文结束时（用户按了停止）整棵树一起结束，退出以后还没走的也收掉
	tree.Attach(cmd)
	defer tree.Close()
	done := make(chan error, 1)
	go func() { done <- cmd.Wait() }()
	go func() {
		defer stdin.Close()
		if prompt := a.stdinPrompt(); prompt != "" {
			_, _ = io.WriteString(stdin, prompt)
		}
	}()
	p := &agentParser{kind: a.Kind, seen: map[string]bool{}}
	sc := bufio.NewScanner(stdout)
	sc.Buffer(make([]byte, 64*1024), 16<<20)
	for sc.Scan() {
		if e := p.line(sc.Bytes(), emit, &res); e != nil {
			res.err = e
			cancel()
			break
		}
	}
	// 管道是等完 treeGrace 以后关掉的（子进程还占着它）时不算读错
	if e := sc.Err(); e != nil && !errors.Is(e, os.ErrClosed) && res.err == nil && ctx.Err() == nil {
		res.err = fmt.Errorf("读不到 %s 的输出：%w", a.display(), e)
	}
	<-done
	if ctx.Err() != nil {
		return res, ctx.Err()
	}
	if res.err == nil && cmd.ProcessState != nil && !cmd.ProcessState.Success() {
		if tail := strings.TrimSpace(errs.Text()); tail != "" {
			res.err = fmt.Errorf("%s 退出了（代码 %d）：%s", a.display(), cmd.ProcessState.ExitCode(), oneLine(tail, 300))
		} else {
			res.err = fmt.Errorf("%s 退出了（代码 %d）", a.display(), cmd.ProcessState.ExitCode())
		}
	}
	return res, res.err
}

func (a *Agent) display() string {
	if len(a.Command) > 0 && a.Command[0] != "" {
		return filepath.Base(a.Command[0])
	}
	return a.Kind
}

// stdinPrompt 给出要从标准输入写给 agent 的话：codex 接着上一次的会话时话是当参数给的，不给。
func (a *Agent) stdinPrompt() string {
	if a.Kind == "codex" && a.Resume != "" {
		return ""
	}
	return a.Prompt
}

// command 拼出这一轮要启动的命令，和用完要删的临时文件（有就删）。
func (a *Agent) command() (name string, argv, env []string, cleanup func(), err error) {
	kind := a.Kind
	if kind == "" {
		return "", nil, nil, nil, errors.New("还没有选 agent")
	}
	bin := kind
	var own []string
	if len(a.Command) > 0 {
		bin = a.Command[0]
		own = a.Command[1:]
	}
	if kind == "custom" {
		if len(a.Command) == 0 {
			return "", nil, nil, nil, errors.New("这个 agent 还没有写命令")
		}
		p, _, e := resolve(bin)
		if e != nil {
			return "", nil, nil, nil, e
		}
		// start 只收参数：程序自己是它给的
		name, argv, env = start(p, a.Command[1:])
		return
	}
	path, batch, err := resolve(bin)
	if err != nil {
		return "", nil, nil, nil, err
	}
	argv = append([]string(nil), own...)
	var mcpArgs []string
	if a.MCP != nil {
		m := *a.MCP
		if m.Name == "" {
			m.Name = "msgclient"
		}
		switch kind {
		case "claude":
			// 配置写进临时文件再给路径：写在命令行上要过好几道引号
			file, e := writeMCPConfig(m)
			if e != nil {
				return "", nil, nil, nil, e
			}
			// 关掉它自己的钩子：钩子会在工具事件上直接跑命令，不能绕过这里的审批
			prefs, e := writeTempJSON("msgclient-claude-*.json", map[string]any{"disableAllHooks": true})
			if e != nil {
				_ = os.Remove(file)
				return "", nil, nil, nil, e
			}
			cleanup = func() {
				_ = os.Remove(file)
				_ = os.Remove(prefs)
			}
			argv = append(argv,
				"--setting-sources", "user", "--settings", prefs,
				"--strict-mcp-config", "--mcp-config", file,
			)
			// 允许用的工具要逐个列出来：只写服务名 Claude Code 不认，dontAsk 下工具会被拒
			allowed := make([]string, 0, len(m.Tools))
			for _, t := range m.Tools {
				if t = strings.TrimSpace(t); t != "" {
					allowed = append(allowed, "mcp__"+m.Name+"__"+t)
				}
			}
			if len(allowed) > 0 {
				argv = append(argv, "--allowedTools", strings.Join(allowed, ","))
			}
		case "codex":
			key := "mcp_servers." + m.Name + "."
			mcpArgs = append(mcpArgs, "-c", key+"command="+tomlQuote(filepath.ToSlash(m.Command)))
			if len(m.Args) > 0 {
				parts := make([]string, len(m.Args))
				for i, s := range m.Args {
					parts[i] = tomlQuote(s)
				}
				mcpArgs = append(mcpArgs, "-c", key+"args=["+strings.Join(parts, ",")+"]")
			}
			if len(m.Env) > 0 {
				parts := make([]string, 0, len(m.Env))
				for _, kv := range m.Env {
					k, v, _ := strings.Cut(kv, "=")
					parts = append(parts, k+" = "+tomlQuote(v))
				}
				mcpArgs = append(mcpArgs, "-c", key+"env={ "+strings.Join(parts, ", ")+" }")
			}
			// 工具服务里的写操作由 MsgClient 自己按批准范围确认，这里让 codex 直接转发调用
			mcpArgs = append(mcpArgs,
				"-c", key+`default_tools_approval_mode="approve"`,
				"-c", key+"tool_timeout_sec=600",
			)
		}
	}
	switch kind {
	case "claude":
		// 关掉它自己的读写文件和跑命令工具：改动现场只走交给它的 MCP 工具，由这里按批准范围确认
		argv = append(argv, "-p", "--output-format", "stream-json", "--verbose", "--tools", "", "--permission-mode", "dontAsk", "--disable-slash-commands")
		if e := claudeEffort(a.Reasoning); e != "" {
			argv = append(argv, "--effort", e)
		}
		if a.Model != "" {
			argv = append(argv, "--model", a.Model)
		}
		if a.Resume != "" {
			argv = append(argv, "--resume", a.Resume)
		}
	case "codex":
		sandbox := a.Sandbox
		if sandbox == "" {
			sandbox = "read-only"
		}
		argv = append(argv, "exec")
		if a.Resume != "" {
			argv = append(argv, "resume", "--json", a.Resume, argText(a.Prompt, batch))
			// 接着上一次的会话时没有 --sandbox，用 -c 再钉一次：用户配置里放宽了沙箱也不能漏过来
			mcpArgs = append(mcpArgs, "-c", "sandbox_mode="+tomlQuote(sandbox))
		} else {
			argv = append(argv, "--json", "--skip-git-repo-check", "--sandbox", sandbox)
		}
		// 工具服务的配置写在子命令后面：有的版本只认这个位置的 -c
		argv = append(argv, mcpArgs...)
		if e := codexEffort(a.Reasoning); e != "" {
			argv = append(argv, "-c", "model_reasoning_effort="+tomlQuote(e))
		}
		if a.Model != "" {
			argv = append(argv, "-m", a.Model)
		}
	case "gemini":
		argv = append(argv, "--output-format", "stream-json")
		if a.Model != "" {
			argv = append(argv, "-m", a.Model)
		}
	}
	name, argv, env = start(path, argv)
	_ = batch
	return
}

// claudeEffort 给出 Claude Code 认的思考水平。
func claudeEffort(v string) string {
	switch v {
	case "low", "medium", "high", "xhigh", "max":
		return v
	}
	return ""
}

// codexEffort 给出 Codex 认的思考水平。
func codexEffort(v string) string {
	switch v {
	case "minimal", "low", "medium", "high", "xhigh":
		return v
	}
	return ""
}

// argText 给出当参数用的话：经过 cmd.exe 的命令行里放不下换行，换成空格。
func argText(s string, batch bool) string {
	if !batch {
		return s
	}
	return strings.NewReplacer("\r\n", " ", "\n", " ", "\r", " ").Replace(s)
}

// tomlQuote 给出一个 TOML 的字串。
func tomlQuote(s string) string {
	var b strings.Builder
	b.WriteByte('"')
	for _, r := range s {
		switch r {
		case '"':
			b.WriteString(`\"`)
		case '\\':
			b.WriteString(`\\`)
		case '\n':
			b.WriteString(`\n`)
		case '\r':
			b.WriteString(`\r`)
		case '\t':
			b.WriteString(`\t`)
		default:
			b.WriteRune(r)
		}
	}
	b.WriteByte('"')
	return b.String()
}

// writeMCPConfig 给 claude 写一份工具服务的配置，返回文件路径。
// 调用超时要放得比等用户点同意（5 分钟）长，不然审批还没点完这里就断了。
func writeMCPConfig(m MCPEntry) (string, error) {
	env := map[string]string{}
	for _, kv := range m.Env {
		k, v, _ := strings.Cut(kv, "=")
		env[k] = v
	}
	return writeTempJSON("msgclient-mcp-*.json", map[string]any{"mcpServers": map[string]any{m.Name: map[string]any{
		"type": "stdio", "command": m.Command, "args": m.Args, "env": env, "timeout": 600000,
	}}})
}

// writeTempJSON 把一份临时 JSON 写进系统临时目录，返回文件路径。
func writeTempJSON(pattern string, v any) (string, error) {
	data, err := json.Marshal(v)
	if err != nil {
		return "", err
	}
	f, err := os.CreateTemp("", pattern)
	if err != nil {
		return "", err
	}
	name := f.Name()
	if _, err = f.Write(data); err != nil {
		_ = f.Close()
		_ = os.Remove(name)
		return "", err
	}
	_ = f.Close()
	return name, nil
}

// agentLine 是三种 agent 输出的一行里用得到的字段，多余的忽略。
type agentLine struct {
	Type      string          `json:"type"`
	Subtype   string          `json:"subtype"`
	Session   string          `json:"session_id"`
	Thread    string          `json:"thread_id"`
	Message   json.RawMessage `json:"message"`
	Text      string          `json:"text"`
	Name      string          `json:"name"`
	Args      json.RawMessage `json:"args"`
	Output    json.RawMessage `json:"output"`
	Item      json.RawMessage `json:"item"`
	Usage     json.RawMessage `json:"usage"`
	Result    string          `json:"result"`
	Errors    json.RawMessage `json:"errors"`
	IsError   bool            `json:"is_error"`
	Error     json.RawMessage `json:"error"`
	Msg       json.RawMessage `json:"msg"`
	CallID    string          `json:"call_id"`
	Command   []string        `json:"command"`
	Arguments json.RawMessage `json:"arguments"`
	ExitCode  *int            `json:"exit_code"`
}

// agentParser 把一种 agent 的输出一行一行变成事件。
type agentParser struct {
	kind string
	seen map[string]bool // claude：同一条消息的同一块会重复出现，按内容认
	text bool            // 这一轮已经出过字了
}

func (p *agentParser) line(data []byte, emit func(AgentEvent), res *AgentResult) error {
	if p.kind == "custom" {
		s := string(bytes.TrimRight(data, "\r"))
		if strings.TrimSpace(s) != "" || res.text {
			res.text = true
			emit(AgentEvent{Type: EvText, Text: s + "\n"})
		}
		return nil
	}
	var l agentLine
	if json.Unmarshal(data, &l) != nil {
		if s := strings.TrimSpace(string(data)); s != "" {
			emit(AgentEvent{Type: EvText, Text: s + "\n"})
		}
		return nil
	}
	switch p.kind {
	case "claude":
		return p.claude(&l, emit, res)
	case "codex":
		return p.codex(&l, emit, res)
	case "gemini":
		return p.gemini(&l, emit, res)
	}
	return nil
}

// session 记下会话编号：只记第一次给的那个。
func (p *agentParser) session(id string, emit func(AgentEvent), res *AgentResult) {
	if id != "" && res.Session == "" {
		res.Session = id
		emit(AgentEvent{Type: EvSession, ID: id})
	}
}

// takeUsage 记下用量（几次里取最后一次给的）。
func takeUsage(raw json.RawMessage, emit func(AgentEvent), res *AgentResult) {
	var u struct {
		In      int64 `json:"input_tokens"`
		Out     int64 `json:"output_tokens"`
		Cached  int64 `json:"cache_read_input_tokens"`
		Created int64 `json:"cache_creation_input_tokens"`
	}
	if len(raw) == 0 || json.Unmarshal(raw, &u) != nil {
		return
	}
	res.Usage = Usage{In: u.In + u.Cached + u.Created, Out: u.Out}
	emit(AgentEvent{Type: EvUsage, In: res.Usage.In, Out: res.Usage.Out})
}

// resultText 把工具的结果缩成一行给人看：字串就直接用，一段一段的内容块取里面的字。
func resultText(raw json.RawMessage, n int) string {
	var s string
	if json.Unmarshal(raw, &s) == nil {
		return oneLine(s, n)
	}
	text := func(parts []struct {
		Text string `json:"text"`
	}) string {
		var b strings.Builder
		for _, p := range parts {
			b.WriteString(p.Text)
			b.WriteByte(' ')
		}
		return b.String()
	}
	var parts []struct {
		Text string `json:"text"`
	}
	if json.Unmarshal(raw, &parts) == nil {
		return oneLine(text(parts), n)
	}
	var box struct {
		Content []struct {
			Text string `json:"text"`
		} `json:"content"`
	}
	if json.Unmarshal(raw, &box) == nil && len(box.Content) > 0 {
		return oneLine(text(box.Content), n)
	}
	return oneLine(string(raw), n)
}

// errorText 从 error 字段里取出原因：可能是一句话，也可能是带 message 的对象。
func errorText(raw json.RawMessage, fallback string) string {
	var s string
	if len(raw) > 0 && json.Unmarshal(raw, &s) == nil && s != "" {
		return s
	}
	var e struct {
		Message string `json:"message"`
	}
	if len(raw) > 0 && json.Unmarshal(raw, &e) == nil && e.Message != "" {
		return e.Message
	}
	return fallback
}

// Lookup 报告这个名字的程序找不找得到（本机装没装这个 agent）。
func Lookup(bin string) bool {
	_, _, err := resolve(bin)
	return err == nil
}

// Find 找到要运行的程序（或用户填的完整路径），回它的真实路径。
// @param bin 程序名或完整路径
// @return 找到的路径；找不到时返回错误
func Find(bin string) (string, error) {
	path, _, err := resolve(bin)
	return path, err
}

// Run 运行一次短命令（看本地 agent 的版本、登记工具服务），回它的输出。它带起来的进程跟着一起结束。
func Run(bin string, args []string, timeout time.Duration) (string, error) {
	return RunEnv(bin, args, nil, timeout)
}

// RunEnv 和 Run 一样，另外带上给子进程的环境变量（名字=值），检测登录状态、带配置目录时要用。
// @param bin 程序名或完整路径
// @param args 命令参数
// @param extra 另外给的环境变量
// @param timeout 最长等多久
// @return 命令的输出（没有输出时是空串）；退出码不是 0 或启动不了时返回错误
func RunEnv(bin string, args, extra []string, timeout time.Duration) (string, error) {
	path, _, err := resolve(bin)
	if err != nil {
		return "", err
	}
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	name, cargs, env := start(path, args)
	cmd, tree := newCmd(ctx, name, cargs...)
	cmd.Env = append(os.Environ(), append(env, extra...)...)
	var out bytes.Buffer
	cmd.Stdout, cmd.Stderr = &out, &out
	if err := cmd.Start(); err != nil {
		return "", err
	}
	tree.Attach(cmd)
	defer tree.Close()
	err = cmd.Wait()
	text := strings.TrimSpace(out.String())
	if err != nil {
		if text == "" {
			return "", err
		}
		return text, fmt.Errorf("%s：%s", filepath.Base(bin), oneLine(text, 200))
	}
	return text, nil
}

// Command 建一个要长时间运行的命令（启动外部 MCP 服务用）：找到程序，垫片交由 cmd.exe 转一手。
// env 是另外要带给它的环境变量（名字=值）。命令启动以后要调 tree.Attach；上下文结束时命令和它带起来的进程
// 一起结束，用完再调 tree.Close。
func Command(ctx context.Context, bin string, args, env []string) (*exec.Cmd, *ProcTree, error) {
	path, _, err := resolve(bin)
	if err != nil {
		return nil, nil, err
	}
	name, cargs, extra := start(path, args)
	cmd, tree := newCmd(ctx, name, cargs...)
	cmd.Env = append(append(os.Environ(), extra...), env...)
	return cmd, tree, nil
}
