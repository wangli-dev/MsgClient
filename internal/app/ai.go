package app

// AI 助手的配置（数据目录 config/ai.json）、模型供应商和本地 agent 的管理。
// 对话在 ai_chat.go，能交给模型的工具在 ai_tools.go，外部的 MCP 服务和给别的程序用的工具服务在 ai_mcp.go。

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/wangli-dev/MsgClient/internal/ai"
	"github.com/zalando/go-keyring"
)

const (
	aiConfigFile     = "ai.json"           // AI 助手的配置文件
	aiChatDir        = "ai-chats"          // 对话的记录，一段一个文件
	aiEventName      = "ai:event"          // AI 助手往界面报的事，带着 AIEvent
	aiProviderPrefix = "provider:"         // “用哪个模型”里供应商的前缀
	aiAgentPrefix    = "agent:"            // “用哪个模型”里本地 agent 的前缀
	aiMCPName        = "msgclient"         // 这里的工具在别的程序里登记的名字
	aiMCPCommand     = "mcp-stdio"         // 桥子命令：把这里的工具递给本地 agent
	aiChatEnv        = "MSGCLIENT_AI_CHAT" // 本地 agent 借工具服务时带上对话编号，写操作按这段对话的批准范围确认
	aiChatHeader     = "X-MsgClient-Chat"  // 工具服务从请求头里认对话编号
)

// aiModelPick 把“用哪个模型”的取值拆开：provider:<供应商编号>[:<编码后的模型名>] 或
// agent:<本地 agent 编号>[:<编码后的模型名>]。模型名用 encodeURIComponent 编码（界面上编码）；
// 旧配置只有 provider:<编号> 或 agent:<编号>，用供应商或本地 agent 自己的默认模型。
type aiModelPick struct {
	Kind  string
	ID    string
	Model string
}

// aiParseModel 解析“用哪个模型”的取值。
func aiParseModel(v string) aiModelPick {
	v = strings.TrimSpace(v)
	kind, rest, ok := strings.Cut(v, ":")
	if !ok {
		return aiModelPick{}
	}
	switch kind {
	case "provider":
		id, raw, has := strings.Cut(rest, ":")
		out := aiModelPick{Kind: "provider", ID: id}
		if has && raw != "" {
			if m, err := url.PathUnescape(raw); err == nil {
				out.Model = strings.TrimSpace(m)
			} else {
				out.Model = strings.TrimSpace(raw)
			}
		}
		return out
	case "agent":
		id, raw, has := strings.Cut(rest, ":")
		out := aiModelPick{Kind: "agent", ID: id}
		if has && raw != "" {
			if m, err := url.PathUnescape(raw); err == nil {
				out.Model = strings.TrimSpace(m)
			} else {
				out.Model = strings.TrimSpace(raw)
			}
		}
		return out
	}
	return aiModelPick{}
}

// aiAgentModelValue 给出选本地 agent 的某个模型时保存的取值；模型空时就是 agent:<编号>（用 agent 设置里的默认）。
func aiAgentModelValue(id, model string) string {
	if m := strings.TrimSpace(model); m != "" {
		return "agent:" + id + ":" + url.PathEscape(m)
	}
	return "agent:" + id
}

// aiDefaultModelFor 把设置里的默认模型按“按 agent 记住的模型”展开：
// 默认模型只写了 agent:<编号> 时，上次给这个 agent 选的模型优先。
func aiDefaultModelFor(s AISettings, model string) string {
	pick := aiParseModel(model)
	if pick.Kind == "agent" && pick.Model == "" && s.AgentModels != nil {
		if m := strings.TrimSpace(s.AgentModels[pick.ID]); m != "" {
			return aiAgentModelValue(pick.ID, m)
		}
	}
	return model
}

// aiNewChatDefaults 给出新对话的默认模型和思考水平：模型按默认设置、并套用按 agent 记住的模型；
// 选的是本地 agent 时，再用记住的思考水平。
func aiNewChatDefaults(s AISettings) (string, string) {
	model := aiDefaultModelFor(s, strings.TrimSpace(s.Model))
	reasoning := ""
	if pick := aiParseModel(model); pick.Kind == "agent" && s.AgentReasoning != nil {
		reasoning = strings.TrimSpace(s.AgentReasoning[pick.ID])
	}
	return model, reasoning
}

// KVPair 是一个请求头。值里可以写 ${环境变量名}，发请求时换成环境里的值。
type KVPair struct {
	Key   string `json:"key"`
	Value string `json:"value"`
}

// AIModelMeta 是模型目录里带回来的信息：上下文窗口、是否支持图片输入、显示名。拿不到的字段留空。
type AIModelMeta struct {
	ContextWindow int    `json:"contextWindow,omitempty"`
	Vision        bool   `json:"vision,omitempty"`
	Name          string `json:"name,omitempty"`
}

// AIProvider 是一个模型的供应商：OpenAI 兼容、Anthropic、Gemini 三种接口之一。密钥不在这里，在系统钥匙串里。
type AIProvider struct {
	ID            string                 `json:"id"`
	Name          string                 `json:"name"`
	Kind          string                 `json:"kind"`    // openai | anthropic | gemini
	BaseURL       string                 `json:"baseUrl"` // 接口的地址，不带最后的斜杠
	Headers       []KVPair               `json:"headers"` // 另外的请求头
	HasAPIKey     bool                   `json:"hasApiKey"`
	Model         string                 `json:"model"`
	Models        []string               `json:"models"`                  // 拉回来的模型清单，只给人挑
	ModelMeta     map[string]AIModelMeta `json:"modelMeta,omitempty"`     // 模型清单里的上下文窗口等元数据
	ModelsAt      int64                  `json:"modelsAt,omitempty"`      // 上次拉模型清单的时间（毫秒）
	MaxTokens     int                    `json:"maxTokens"`               // 回答的长度上限，0 不发（用服务商的默认）
	Temperature   *float64               `json:"temperature"`             // 采样温度，空不发
	Extra         string                 `json:"extra"`                   // 另外的请求字段，一个 JSON 对象
	OpenAIAPI     string                 `json:"openaiApi,omitempty"`     // OpenAI 兼容里用哪种接口：空/chat 是 Chat Completions，responses 是 Responses
	SkipTLSVerify bool                   `json:"skipTlsVerify,omitempty"` // 跳过 TLS 证书校验（自签名网关）
	ContextWindow int                    `json:"contextWindow,omitempty"` // 上下文窗口（词元），0 按模型名推断；用于显示占用和自动压缩
	Reasoning     string                 `json:"reasoning,omitempty"`     // 供应商默认的思考水平，对话里没另选时用它
}

// AIAgent 是一个本地 agent：claude、codex、gemini 的命令行，或者用户自己给的一条命令。
type AIAgent struct {
	ID        string   `json:"id"`
	Name      string   `json:"name"`
	Kind      string   `json:"kind"` // claude | codex | gemini | custom
	Program   string   `json:"program"`
	Args      []string `json:"args"`
	Model     string   `json:"model"`
	Models    []string `json:"models,omitempty"`    // 常用模型清单：在面板里选模型时列出来
	Env       []string `json:"env,omitempty"`       // 另外给它的环境变量，一行一个 KEY=VALUE
	ConfigDir string   `json:"configDir,omitempty"` // 配置目录：claude 是 CLAUDE_CONFIG_DIR、codex 是 CODEX_HOME 等
	Strict    bool     `json:"strict"`              // 保留兼容：现在总是只用交给它的工具服务，不用 agent 自己配置里登记的
	Sandbox   string   `json:"sandbox"`             // codex 的沙箱：read-only、workspace-write、danger-full-access
	Disabled  bool     `json:"disabled,omitempty"`  // 停用：不出现在模型菜单里，选到它的对话会提示去设置里启用
}

// AIQuickMessage 是一条快捷消息：在对话输入框输入 /命令 或从 / 菜单里选，就把内容填进输入框。
type AIQuickMessage struct {
	ID      string `json:"id"`
	Slug    string `json:"slug"`
	Name    string `json:"name"`
	Desc    string `json:"desc,omitempty"`
	Content string `json:"content"`
}

// AISkill 是数据目录 ai-skills 下的一个用户技能（一个目录里放 SKILL.md）。
type AISkill struct {
	Slug string `json:"slug"`
	Name string `json:"name"`
	Desc string `json:"desc,omitempty"`
	Path string `json:"path"`
	Body string `json:"body,omitempty"` // 只在按名字展开时给它，清单里不带
}

// AIMcpServer 是一个外部程序提供的 MCP 服务，它的工具交给模型用。地址和命令填一个：填了地址走 Streamable HTTP。
type AIMcpServer struct {
	ID       string   `json:"id"`
	Name     string   `json:"name"`
	URL      string   `json:"url"`
	Command  string   `json:"command"`
	Args     []string `json:"args"`
	Env      []string `json:"env"` // 名字=值，值里可以写 ${环境变量名}
	Headers  []KVPair `json:"headers"`
	Disabled bool     `json:"disabled"`
}

// AISettings 是 AI 助手的通用设置。
type AISettings struct {
	System       string `json:"system"`                 // 接在默认系统提示后面的话
	Model        string `json:"model"`                  // 新对话默认用哪个：provider:<编号>[:<编码后的模型名>] 或 agent:<编号>[:<编码后的模型名>]
	TitleModel   string `json:"titleModel,omitempty"`   // 自动生成会话标题用哪个模型，空＝跟当前对话的模型
	AutoTitleOff bool   `json:"autoTitleOff,omitempty"` // 关掉自动生成会话标题（不写＝开着）
	// 按本地 agent 记住上次选的模型名和思考水平：新对话用 agent:<编号> 时套用
	AgentModels    map[string]string `json:"agentModels,omitempty"`
	AgentReasoning map[string]string `json:"agentReasoning,omitempty"`
	QuickMessages  []AIQuickMessage  `json:"quickMessages,omitempty"`
	// AI 隐私：发给模型前把已知的敏感文本换成占位符，工具调用前再还原
	Redact           bool     `json:"redact,omitempty"`
	RedactPrivateIPs bool     `json:"redactPrivateIps,omitempty"`
	RedactPatterns   []string `json:"redactPatterns,omitempty"`
	McpServer        bool     `json:"mcpServer"` // 让别的程序（本地 agent）用这里的工具
	McpAccess        string   `json:"mcpAccess"` // 别的程序能用到哪一步：read（只读）、write（能发布、订阅）
	McpPort          int      `json:"mcpPort"`
	McpToken         string   `json:"mcpToken"`
}

// autoTitleOn 说自动生成会话标题开没开（没写过＝开）。
func (s AISettings) autoTitleOn() bool { return !s.AutoTitleOff }

// AIConfig 是 AI 助手的整份配置。
type AIConfig struct {
	Providers []AIProvider  `json:"providers"`
	Agents    []AIAgent     `json:"agents"`
	Mcp       []AIMcpServer `json:"mcp"`
	Settings  AISettings    `json:"settings"`
	// Problem 是配置文件读不出来时的说明：这时用的是空的配置，保存一次会把坏文件盖掉
	Problem string `json:"problem"`
}

// AIFound 是本机已经配好的一处模型接口（程序的环境变量里，或者 Claude Code 的设置里）：设置页拿它提示“点一下就能添上”。
// 密钥不在这里给，只说有没有；添加的时候后端自己去取、直接放进系统钥匙串。
type AIFound struct {
	Kind       string `json:"kind"`       // openai | anthropic
	Name       string `json:"name"`       // 建议的名字：按地址起
	BaseURL    string `json:"baseUrl"`    // 接口的地址
	Source     string `json:"source"`     // 在哪里找到的
	HasKey     bool   `json:"hasKey"`     // 找不找得到密钥
	Model      string `json:"model"`      // 那边设的默认模型（去掉了 [1m] 一类的后缀），没有是空
	ProviderID string `json:"providerId"` // 已经添成供应商了：那个供应商的编号，还没添是空
}

// AIAdopted 是把本机接口添成供应商以后的结果。
type AIAdopted struct {
	Provider AIProvider `json:"provider"`
	Note     string     `json:"note"` // 没做成的事（例如模型清单没拉到），原因在这里
}

// AIAgentInfo 是本机装没装某个 agent，以及找到的路径和版本。
type AIAgentInfo struct {
	Kind    string `json:"kind"`
	Found   bool   `json:"found"`
	Version string `json:"version"`
	Path    string `json:"path,omitempty"`
	// Auth/AuthSource 保留给旧调用方：现在不检查登录，一直是空
	Auth       string `json:"auth,omitempty"`
	AuthSource string `json:"authSource,omitempty"`
	Available  bool   `json:"available"`
}

// AIMCPSetup 是把这里的工具登记到别的程序里要用的信息。
type AIMCPSetup struct {
	Enabled bool     `json:"enabled"`
	URL     string   `json:"url"`     // 工具服务的地址，没开时是空
	Token   string   `json:"token"`   // 访问令牌
	Command string   `json:"command"` // 桥的启动命令：<程序> mcp-stdio
	Args    []string `json:"args"`
	Env     string   `json:"env"`  // 要带给桥的环境变量：MSGCLIENT_DATA=<数据目录>
	JSON    string   `json:"json"` // 给通用客户端的登记配置（stdio）
}

// aiHub 管着 AI 助手的配置、对话、等用户点同意的工具调用和工具服务。App 持有它。
type aiHub struct {
	mu          sync.Mutex
	cfg         AIConfig
	problem     string
	chats       map[string]*aiChat
	index       []AIChatSummary // 对话清单，最近用过的在前面
	idxMu       sync.Mutex      // 写清单文件的时候只让一个进：清单的快照和写盘要连在一起，不然旧的一份会后写、把新的盖掉
	gone        map[string]bool // 删掉的对话的编号：从文件里读回来的时候不再放回去
	approvals   map[string]chan bool
	mcp         *aiMcpClients
	mcpMu       sync.Mutex    // 管 mcp、mcpWait 和 closed；握手在后台做、不占着这把锁
	mcpWait     chan struct{} // 正在连的那一批连完时关上；没有在连的是 nil
	closed      bool          // 程序要退出了：后台连上的那批也不留
	server      *aiMcpServer
	serverMu    sync.Mutex
	owner       *App   // 持有它的应用层：工具服务上运行工具要用
	dir         string // 配置目录
	skillsMu    sync.Mutex
	skills      []AISkill // 数据目录 ai-skills 下的用户技能（按文件现状缓存）
	skillsDirty bool      // 技能文件改过或者刚保存过设置：下次用的时候重新扫描
	skillsAt    time.Time
	// wantRelease 界面已经关掉 AI 助手面板：AI 工具用到的概率小，不用的时候不常驻内存。
	// 还在一轮回答里时先记着，等这一轮收尾再放（见 releaseIdle）
	// 外部 MCP 服务的连接挂在 ctx 上：程序退出时才断，不跟着某一轮提问走
	ctx         context.Context
	ctxCancel   context.CancelFunc
	wantRelease atomic.Bool
}

func newAIHub(dir string) *aiHub {
	h := &aiHub{dir: dir, chats: map[string]*aiChat{}, approvals: map[string]chan bool{}}
	h.ctx, h.ctxCancel = context.WithCancel(context.Background())
	data, err := os.ReadFile(filepath.Join(dir, aiConfigFile))
	switch {
	case err == nil:
		if e := json.Unmarshal(data, &h.cfg); e != nil {
			h.problem = aiConfigFile + " 读不出来，现在用的是空的配置（保存一次会把它盖掉）：" + ai.ShortErr(e)
		}
	case !errors.Is(err, os.ErrNotExist):
		h.problem = aiConfigFile + " 读不了：" + ai.ShortErr(err)
	}
	h.loadIndex()
	return h
}

// saveLocked 把配置写进文件。调用方要已经加锁。
func (h *aiHub) saveLocked() error {
	if err := aiWriteJSON(filepath.Join(h.dir, aiConfigFile), h.cfg); err != nil {
		return fmt.Errorf("AI 助手的配置没有保存：%w", err)
	}
	h.problem = ""
	return nil
}

// aiWriteJSON 把一个值写成 JSON 文件：先写临时文件再换名字，半路断了也不会留下半个文件。
func aiWriteJSON(path string, v any) error {
	data, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(filepath.Dir(path), ".ai-*")
	if err != nil {
		return err
	}
	name := tmp.Name()
	_, err = tmp.Write(append(data, '\n'))
	if cerr := tmp.Close(); err == nil {
		err = cerr
	}
	if err == nil {
		err = os.Rename(name, path)
	}
	if err != nil {
		_ = os.Remove(name)
	}
	return err
}

// aiID 生成一个编号（12 位十六进制）。
func aiID() string {
	var b [6]byte
	if _, err := rand.Read(b[:]); err != nil {
		// 取不到随机数就拿时间凑一个：低 48 位，照样是 12 位
		return fmt.Sprintf("%012x", time.Now().UnixNano()&0xFFFFFFFFFFFF)
	}
	return hex.EncodeToString(b[:])
}

func aiKV(in []KVPair) []ai.KV {
	out := make([]ai.KV, 0, len(in))
	for _, h := range in {
		if h.Key = strings.TrimSpace(h.Key); h.Key != "" {
			out = append(out, ai.KV{Key: h.Key, Value: strings.TrimSpace(h.Value)})
		}
	}
	return out
}

// aiKey 存取 AI 供应商的密钥：钥匙串可用走钥匙串，不可用时和连接的密码放在同一份回退文件里。
func aiKeyTag(id string) string { return "ai-provider:" + id }

func (s *Store) aiKey(id string) string {
	if !s.keyringOK {
		return s.passwords[aiKeyTag(id)]
	}
	secret, err := keyring.Get(keyringService, aiKeyTag(id))
	if err != nil {
		return ""
	}
	return secret
}

func (s *Store) setAIKey(id, key string) error {
	if key == "" {
		if !s.keyringOK {
			delete(s.passwords, aiKeyTag(id))
			return s.savePasswords()
		}
		if err := keyring.Delete(keyringService, aiKeyTag(id)); err != nil && !errors.Is(err, keyring.ErrNotFound) {
			return err
		}
		return nil
	}
	if !s.keyringOK {
		s.passwords[aiKeyTag(id)] = key
		return s.savePasswords()
	}
	if err := keyring.Set(keyringService, aiKeyTag(id), key); err != nil {
		return fmt.Errorf("系统钥匙串不可用，密钥没有保存: %w", err)
	}
	return nil
}

// AIConfigGet 返回现在的配置。工具服务的令牌不在这里给，要用它调 AIMCPSetup。
func (a *App) AIConfigGet() AIConfig {
	h := a.ai
	h.mu.Lock()
	defer h.mu.Unlock()
	raw, _ := json.Marshal(h.cfg)
	var cfg AIConfig
	_ = json.Unmarshal(raw, &cfg)
	cfg.Settings.McpToken = ""
	cfg.Problem = h.problem
	return cfg
}

// AIProviderSave 存一个供应商：有编号就改，没有就加。apiKey 不为空时换掉钥匙串里的密钥，clearKey 为真时删掉。
// @return 存下来以后这个供应商的编号（新加的也在这里分配）
func (a *App) AIProviderSave(p AIProvider, apiKey string, clearKey bool) (string, error) {
	p.ID, p.Name = strings.TrimSpace(p.ID), strings.TrimSpace(p.Name)
	p.BaseURL, p.Model = strings.TrimSpace(p.BaseURL), strings.TrimSpace(p.Model)
	kind := p.Kind
	if kind == "" {
		kind = ai.KindOpenAI
	}
	switch kind {
	case ai.KindOpenAI, ai.KindAnthropic, ai.KindGemini:
	default:
		return "", errors.New("不认识的供应商类型：" + kind)
	}
	p.Kind = kind
	if p.BaseURL == "" {
		p.BaseURL = ai.DefaultBase(kind)
	}
	if p.Extra != "" {
		var m map[string]any
		if json.Unmarshal([]byte(p.Extra), &m) != nil || m == nil {
			return "", errors.New("另外的请求字段要写成一个 JSON 对象")
		}
	}
	for i := range p.Headers {
		if strings.TrimSpace(p.Headers[i].Key) == "" {
			return "", errors.New("请求头的名字不能是空的")
		}
	}
	// 接口格式只对 OpenAI 兼容有意义；思考水平只认固定的几档
	p.OpenAIAPI = strings.ToLower(strings.TrimSpace(p.OpenAIAPI))
	if p.OpenAIAPI != "" && p.OpenAIAPI != "chat" && p.OpenAIAPI != "responses" {
		return "", errors.New("不认识的 OpenAI 接口格式：" + p.OpenAIAPI)
	}
	if kind != ai.KindOpenAI {
		p.OpenAIAPI = ""
	}
	p.Reasoning = strings.ToLower(strings.TrimSpace(p.Reasoning))
	switch p.Reasoning {
	case "", "default", "none", "minimal", "low", "medium", "high", "xhigh", "max":
	default:
		return "", errors.New("不认识的思考水平：" + p.Reasoning)
	}
	if p.ContextWindow < 0 {
		p.ContextWindow = 0
	}
	if p.ID == "" {
		p.ID = aiID()
	}
	if apiKey != "" || clearKey {
		if err := a.store.setAIKey(p.ID, apiKey); err != nil {
			return "", err
		}
	}
	p.HasAPIKey = a.store.aiKey(p.ID) != ""
	h := a.ai
	h.mu.Lock()
	defer h.mu.Unlock()
	at := -1
	for i := range h.cfg.Providers {
		if h.cfg.Providers[i].ID == p.ID {
			at = i
		}
	}
	if at >= 0 {
		old := h.cfg.Providers[at]
		// 地址或类型换了，以前的模型清单是另一家的，不能留着当这一家的选项
		if old.Kind != p.Kind || !strings.EqualFold(strings.TrimRight(old.BaseURL, "/"), strings.TrimRight(p.BaseURL, "/")) {
			p.Models, p.ModelMeta, p.ModelsAt = nil, nil, 0
		} else if p.ModelMeta == nil && len(old.ModelMeta) > 0 {
			// 只改了别的字段、没带模型元数据的旧调用方：保留原来的元数据
			p.ModelMeta = old.ModelMeta
		}
		h.cfg.Providers[at] = p
	} else {
		h.cfg.Providers = append(h.cfg.Providers, p)
	}
	return p.ID, h.saveLocked()
}

// AIProviderDelete 删掉一个供应商，连同钥匙串里的密钥。
func (a *App) AIProviderDelete(id string) error {
	_ = a.store.setAIKey(id, "")
	h := a.ai
	h.mu.Lock()
	defer h.mu.Unlock()
	out := h.cfg.Providers[:0]
	for _, p := range h.cfg.Providers {
		if p.ID != id {
			out = append(out, p)
		}
	}
	h.cfg.Providers = out
	if pick := aiParseModel(h.cfg.Settings.Model); pick.Kind == "provider" && pick.ID == id {
		h.cfg.Settings.Model = ""
	}
	return h.saveLocked()
}

// AIModels 拉供应商那边的模型清单（连同上下文窗口等元数据），存进配置里以后给人挑。
func (a *App) AIModels(id string) ([]string, error) {
	ids, mm, err := a.ai.listModels(context.Background(), id)
	if err != nil {
		return nil, err
	}
	var meta map[string]AIModelMeta
	if len(mm) > 0 {
		meta = make(map[string]AIModelMeta, len(mm))
		for k, m := range mm {
			meta[k] = AIModelMeta{ContextWindow: m.ContextWindow, Vision: m.Vision, Name: m.Name}
		}
	}
	h := a.ai
	h.mu.Lock()
	for i := range h.cfg.Providers {
		if h.cfg.Providers[i].ID == id {
			h.cfg.Providers[i].Models = ids
			h.cfg.Providers[i].ModelMeta = meta
			h.cfg.Providers[i].ModelsAt = time.Now().UnixMilli()
		}
	}
	_ = h.saveLocked()
	h.mu.Unlock()
	return ids, nil
}

// AITestProvider 试一下供应商能不能用：拉一次模型清单；选了模型的，再真问一句，确认能答上来
// （有的网关拉清单不校验密钥，只看清单会以为连上了）。
func (a *App) AITestProvider(id string) (string, error) {
	ids, _, err := a.ai.listModels(context.Background(), id)
	if err != nil {
		return "", err
	}
	p := a.ai.provider(id)
	if p.ID == "" {
		return "", errors.New("这个供应商已经删了")
	}
	head := "连上了，服务器没有给出模型清单：把模型名手填进去"
	if len(ids) > 0 {
		head = fmt.Sprintf("连上了，有 %d 个模型", len(ids))
	}
	if strings.TrimSpace(p.Model) == "" {
		if len(ids) > 0 {
			return head + "；还没选模型，选了以后可以再测一次对话", nil
		}
		return head, nil
	}
	// 真问一句：不带工具、问题只有一句，回答的长度给够（推理模型要留思考的余量）
	maxTok := p.MaxTokens
	if maxTok <= 0 || maxTok > 512 {
		maxTok = 512
	}
	client := newProviderHTTPClient(p.SkipTLSVerify)
	key, headers := a.store.aiKey(p.ID), aiKV(p.Headers)
	var backend ai.Backend
	switch p.Kind {
	case ai.KindAnthropic:
		backend = ai.NewAnthropic(client, p.BaseURL, key, headers)
	case ai.KindGemini:
		backend = ai.NewGemini(client, p.BaseURL, key, headers)
	default:
		if p.OpenAIAPI == "responses" {
			backend = ai.NewOpenAIResponses(client, p.BaseURL, key, headers)
		} else {
			backend = ai.NewOpenAI(client, p.BaseURL, key, headers)
		}
	}
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	eng := &ai.Engine{Backend: backend, Model: p.Model, MaxTok: maxTok}
	msgs, _, err := eng.Run(ctx, []ai.Msg{ai.TextMsg(ai.RoleUser, "Reply with exactly: OK")})
	if err != nil {
		return "", fmt.Errorf("%s；但模型 %s 没答上来：%s", head, p.Model, ai.ShortErr(err))
	}
	reply := ""
	for i := len(msgs) - 1; i >= 0; i-- {
		if msgs[i].Role == ai.RoleAssistant {
			m := msgs[i]
			if m.HasUse() {
				continue
			}
			reply = strings.Join(strings.Fields(m.Plain()), " ")
			break
		}
	}
	if reply == "" {
		reply = "（没有文字）"
	}
	return fmt.Sprintf("%s；模型 %s 答上来了：%s", head, p.Model, ai.Clip(reply, 80)), nil
}

// provider 取一个供应商的配置（锁里拷一份出来），没有就给零值。
func (h *aiHub) provider(id string) AIProvider {
	h.mu.Lock()
	defer h.mu.Unlock()
	for _, x := range h.cfg.Providers {
		if x.ID == id {
			return x
		}
	}
	return AIProvider{}
}

// aiStripModelTag 去掉模型名后面的 [1m] 一类的标记：真正的模型名不带它。
func aiStripModelTag(m string) string {
	m = strings.TrimSpace(m)
	if i := strings.LastIndex(m, "["); i > 0 && strings.HasSuffix(m, "]") {
		return strings.TrimSpace(m[:i])
	}
	return m
}

// aiClaudeEnv 读 Claude Code 全局设置（~/.claude/settings.json，或 CLAUDE_CONFIG_DIR 指的目录）里它给自己的环境变量和默认模型。
// 读不到（没装、不是 JSON）就当没有。
func aiClaudeEnv() (env map[string]string, model string) {
	env = map[string]string{}
	dir := os.Getenv("CLAUDE_CONFIG_DIR")
	if dir == "" {
		home, err := os.UserHomeDir()
		if err != nil {
			return env, ""
		}
		dir = filepath.Join(home, ".claude")
	}
	data, err := os.ReadFile(filepath.Join(dir, "settings.json"))
	if err != nil {
		return env, ""
	}
	var v struct {
		Env   map[string]string `json:"env"`
		Model string            `json:"model"`
	}
	if json.Unmarshal(data, &v) != nil {
		return env, ""
	}
	for k, s := range v.Env {
		env[k] = s
	}
	return env, v.Model
}

// aiEndpoint 是找到的一处接口的全部参数。带着密钥，只在后端里用，不往界面给。
type aiEndpoint struct {
	kind, baseURL, key, model, source string
}

// aiEndpoints 找本机上已经配好的模型接口：先看程序自己的环境变量，再看 Claude Code 的设置。
// Anthropic 和 OpenAI 兼容两路，地址或密钥写了任意一个就算一处；密钥为空也算（本地的免鉴权网关）。
func aiEndpoints() []aiEndpoint {
	claudeEnv, claudeModel := aiClaudeEnv()
	// get 取一个变量：程序的环境变量优先（设了空串不算），再看 Claude Code 的设置；顺便告诉是在哪里找到的
	get := func(name string) (string, string) {
		if v, ok := os.LookupEnv(name); ok && strings.TrimSpace(v) != "" {
			return strings.TrimSpace(v), "环境变量"
		}
		if v := strings.TrimSpace(claudeEnv[name]); v != "" {
			return v, "Claude Code 的设置"
		}
		return "", ""
	}
	var out []aiEndpoint
	// Anthropic 协议这一路（Claude Code 走的就是它：ANTHROPIC_BASE_URL + ANTHROPIC_AUTH_TOKEN）
	base, src := get("ANTHROPIC_BASE_URL")
	key, ksrc := get("ANTHROPIC_AUTH_TOKEN")
	if key == "" {
		key, ksrc = get("ANTHROPIC_API_KEY")
	}
	model, _ := get("ANTHROPIC_MODEL")
	if model == "" {
		model, _ = get("ANTHROPIC_DEFAULT_SONNET_MODEL")
	}
	if model == "" {
		model = claudeModel
	}
	if base != "" || key != "" {
		if src == "" {
			src = ksrc
		}
		out = append(out, aiEndpoint{kind: ai.KindAnthropic, baseURL: base, key: key, model: aiStripModelTag(model), source: src})
	}
	// OpenAI 兼容这一路
	obase, osrc := get("OPENAI_BASE_URL")
	if obase == "" {
		obase, osrc = get("OPENAI_API_BASE")
	}
	okey, oksrc := get("OPENAI_API_KEY")
	omodel, _ := get("OPENAI_MODEL")
	if obase != "" || okey != "" {
		if osrc == "" {
			osrc = oksrc
		}
		out = append(out, aiEndpoint{kind: ai.KindOpenAI, baseURL: obase, key: okey, model: aiStripModelTag(omodel), source: osrc})
	}
	// Gemini 这一路（官方 Google AI Studio 的密钥）
	gkey, _ := get("GEMINI_API_KEY")
	if gkey == "" {
		gkey, _ = get("GOOGLE_API_KEY")
	}
	gbase, _ := get("GEMINI_BASE_URL")
	gmodel, _ := get("GEMINI_MODEL")
	if gkey != "" || gbase != "" {
		out = append(out, aiEndpoint{kind: ai.KindGemini, baseURL: gbase, key: gkey, model: aiStripModelTag(gmodel), source: "环境变量"})
	}
	// 常见国内和聚合网关：各家都走 OpenAI 兼容接口，地址是固定的
	for _, e := range []struct {
		names    []string
		base     string
		modelEnv string
	}{
		{[]string{"DEEPSEEK_API_KEY"}, "https://api.deepseek.com", "DEEPSEEK_MODEL"},
		{[]string{"OPENROUTER_API_KEY"}, "https://openrouter.ai/api/v1", "OPENROUTER_MODEL"},
		{[]string{"DASHSCOPE_API_KEY"}, "https://dashscope.aliyuncs.com/compatible-mode/v1", "DASHSCOPE_MODEL"},
		{[]string{"MOONSHOT_API_KEY"}, "https://api.moonshot.cn/v1", "MOONSHOT_MODEL"},
		{[]string{"ZHIPU_API_KEY", "ZHIPUAI_API_KEY"}, "https://open.bigmodel.cn/api/paas/v4", "ZHIPU_MODEL"},
		{[]string{"ARK_API_KEY"}, "https://ark.cn-beijing.volces.com/api/v3", "ARK_MODEL"},
		{[]string{"SILICONFLOW_API_KEY"}, "https://api.siliconflow.cn/v1", "SILICONFLOW_MODEL"},
	} {
		key, ksrc := "", ""
		for _, name := range e.names {
			if key, ksrc = get(name); key != "" {
				break
			}
		}
		if key == "" {
			continue
		}
		model, _ := get(e.modelEnv)
		out = append(out, aiEndpoint{kind: ai.KindOpenAI, baseURL: e.base, key: key, model: aiStripModelTag(model), source: ksrc})
	}
	// 本机 Ollama：设了 OLLAMA_HOST（或者默认的 127.0.0.1:11434）就当作一处不需要密钥的接口
	if host, _ := get("OLLAMA_HOST"); host != "" {
		if !strings.Contains(host, "://") {
			host = "http://" + host
		}
		out = append(out, aiEndpoint{kind: ai.KindOpenAI, baseURL: strings.TrimRight(host, "/") + "/v1", source: "环境变量 OLLAMA_HOST"})
	}
	return out
}

// aiEndpointName 按接口的地址起一个建议的名字：官方的叫产品名，其它用地址（主机和端口）。
func aiEndpointName(base string) string {
	u, err := url.Parse(base)
	if err != nil || u.Host == "" {
		return "本机接口"
	}
	host := strings.ToLower(u.Hostname())
	switch {
	case strings.HasSuffix(host, "anthropic.com"):
		return "Anthropic"
	case strings.HasSuffix(host, "openai.com"):
		return "OpenAI"
	case strings.Contains(host, "googleapis.com"):
		return "Google Gemini"
	case strings.HasSuffix(host, "deepseek.com"):
		return "DeepSeek"
	case strings.HasSuffix(host, "openrouter.ai"):
		return "OpenRouter"
	case strings.Contains(host, "dashscope"):
		return "通义千问"
	case strings.HasSuffix(host, "moonshot.cn") || strings.HasSuffix(host, "moonshot.ai"):
		return "Kimi"
	case strings.Contains(host, "bigmodel.cn"):
		return "智谱 GLM"
	case strings.Contains(host, "volces.com"):
		return "豆包"
	case strings.Contains(host, "siliconflow"):
		return "硅基流动"
	}
	return u.Host
}

// aiSameEndpoint 判断两处接口是不是同一个：地址相同（末尾的斜杠和大小写不算）。
func aiSameEndpoint(a, b string) bool {
	return strings.EqualFold(strings.TrimRight(a, "/"), strings.TrimRight(b, "/"))
}

// AIDiscover 列出本机已经配好的模型接口（程序的环境变量、Claude Code 的设置），设置页拿它提示“点一下就能添上”。
// 密钥不往外给；已经添成供应商的带着那个供应商的编号。
func (a *App) AIDiscover() []AIFound {
	h := a.ai
	h.mu.Lock()
	providers := append([]AIProvider(nil), h.cfg.Providers...)
	h.mu.Unlock()
	out := []AIFound{}
	for _, e := range aiEndpoints() {
		base := e.baseURL
		if base == "" {
			base = ai.DefaultBase(e.kind)
		}
		f := AIFound{Kind: e.kind, BaseURL: base, Source: e.source, HasKey: e.key != "", Model: e.model}
		f.Name = aiEndpointName(base)
		for _, p := range providers {
			if p.Kind == e.kind && aiSameEndpoint(p.BaseURL, base) {
				f.ProviderID = p.ID
				break
			}
		}
		out = append(out, f)
	}
	return out
}

// AIProviderAdopt 把 AIDiscover 找到的一处接口添成供应商：名字用 f.Name（空了按地址起），密钥直接放进系统钥匙串、
// 不经过界面；顺手拉一次模型清单，那边默认的模型在清单里就选上它，本机还没有默认模型时它就是新对话的默认。
// 已经有一模一样的（类型和地址都相同）就接着用它，不重复添。
// @return 添上的供应商（带着拉到的模型清单）和没做成的事（例如模型清单没拉到）
func (a *App) AIProviderAdopt(f AIFound) (AIAdopted, error) {
	var e aiEndpoint
	found := false
	for _, x := range aiEndpoints() {
		base := x.baseURL
		if base == "" {
			base = ai.DefaultBase(x.kind)
		}
		if x.kind == f.Kind && aiSameEndpoint(base, f.BaseURL) {
			e, found = x, true
			break
		}
	}
	if !found {
		return AIAdopted{}, errors.New("这个接口现在找不到了：本机的设置可能改过，刷新一下再试")
	}
	base := e.baseURL
	if base == "" {
		base = ai.DefaultBase(e.kind)
	}
	name := strings.TrimSpace(f.Name)
	if name == "" {
		name = aiEndpointName(base)
	}
	h := a.ai
	id := ""
	h.mu.Lock()
	for _, p := range h.cfg.Providers {
		if p.Kind == e.kind && aiSameEndpoint(p.BaseURL, base) {
			id = p.ID
			break
		}
	}
	h.mu.Unlock()
	if id == "" {
		var err error
		id, err = a.AIProviderSave(AIProvider{Name: name, Kind: e.kind, BaseURL: base, Model: e.model}, e.key, false)
		if err != nil {
			return AIAdopted{}, err
		}
	} else if e.key != "" && a.store.aiKey(id) == "" {
		// 已有的那一份：名字和模型不动它，钥匙串里还没有密钥就补上
		if err := a.store.setAIKey(id, e.key); err != nil {
			return AIAdopted{}, err
		}
		h.mu.Lock()
		for i := range h.cfg.Providers {
			if h.cfg.Providers[i].ID == id {
				h.cfg.Providers[i].HasAPIKey = true
			}
		}
		_ = h.saveLocked()
		h.mu.Unlock()
	}
	out := AIAdopted{}
	ids, err := a.AIModels(id)
	if err != nil {
		out.Note = "模型清单没拉到：" + ai.ShortErr(err) + "。可以点“拉取模型清单”再试"
	}
	p := a.ai.provider(id)
	if p.Model == "" && e.model != "" && (len(ids) == 0 || aiHasString(ids, e.model)) {
		p.Model = e.model
		if _, err := a.AIProviderSave(p, "", false); err == nil {
			p = a.ai.provider(id)
		}
	}
	h.mu.Lock()
	if h.cfg.Settings.Model == "" && p.Model != "" {
		h.cfg.Settings.Model = aiProviderPrefix + id
		_ = h.saveLocked()
	}
	h.mu.Unlock()
	out.Provider = p
	return out, nil
}

// aiHasString 看清单里有没有这个名字。
func aiHasString(list []string, s string) bool {
	for _, x := range list {
		if x == s {
			return true
		}
	}
	return false
}

// listModels 按供应商的类型拉模型清单和能认出来的元数据。
func (h *aiHub) listModels(ctx context.Context, id string) ([]string, map[string]ai.ModelMeta, error) {
	h.mu.Lock()
	var p AIProvider
	for _, x := range h.cfg.Providers {
		if x.ID == id {
			p = x
		}
	}
	h.mu.Unlock()
	if p.ID == "" {
		return nil, nil, errors.New("这个供应商已经删了")
	}
	client := newProviderHTTPClient(p.SkipTLSVerify)
	key := h.owner.store.aiKey(id)
	ctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	var (
		ids  []string
		meta map[string]ai.ModelMeta
		err  error
	)
	switch p.Kind {
	case ai.KindAnthropic:
		ids, meta, err = ai.AnthropicModels(ctx, client, p.BaseURL, key, aiKV(p.Headers))
	case ai.KindGemini:
		ids, meta, err = ai.GeminiModels(ctx, client, p.BaseURL, key, aiKV(p.Headers))
	default:
		ids, meta, err = ai.OpenAIModels(ctx, client, p.BaseURL, key, aiKV(p.Headers))
	}
	if err != nil {
		return nil, nil, fmt.Errorf("连不上「%s」：%s", p.Name, ai.ShortErr(err))
	}
	return ids, meta, nil
}

// AIAgentSave 存一个本地 agent：有编号就改，没有就加。
// @return 存下来以后这个 agent 的编号（新加的也在这里分配）
func (a *App) AIAgentSave(ag AIAgent) (string, error) {
	ag.ID, ag.Name = strings.TrimSpace(ag.ID), strings.TrimSpace(ag.Name)
	ag.Program, ag.Model = strings.TrimSpace(ag.Program), strings.TrimSpace(ag.Model)
	ag.ConfigDir = strings.TrimSpace(ag.ConfigDir)
	ag.Args = aiTrimLines(ag.Args)
	ag.Models = aiTrimLines(ag.Models)
	ag.Env = aiTrimLines(ag.Env)
	for _, kv := range ag.Env {
		name, _, ok := strings.Cut(kv, "=")
		if !ok || strings.TrimSpace(name) == "" {
			return "", errors.New("环境变量要写成 KEY=VALUE：" + kv)
		}
	}
	switch ag.Kind {
	case "claude", "codex", "gemini":
		if ag.Program == "" {
			ag.Program = ag.Kind
		}
	case "custom":
		// 只在参数里写了命令的，把头一个当命令
		if ag.Program == "" && len(ag.Args) > 0 {
			ag.Program, ag.Args = strings.TrimSpace(ag.Args[0]), ag.Args[1:]
		}
		if ag.Program == "" {
			return "", errors.New("自定义 agent 要写上运行的命令")
		}
	default:
		return "", errors.New("不认识的 agent：" + ag.Kind)
	}
	if ag.Kind == "custom" && ag.Name == "" {
		ag.Name = filepath.Base(ag.Program)
	}
	if ag.ID == "" {
		ag.ID = aiID()
	}
	h := a.ai
	h.mu.Lock()
	defer h.mu.Unlock()
	at := -1
	for i := range h.cfg.Agents {
		if h.cfg.Agents[i].ID == ag.ID {
			at = i
		}
	}
	if at < 0 {
		h.cfg.Agents = append(h.cfg.Agents, ag)
	} else {
		old := h.cfg.Agents[at]
		if old.Kind != ag.Kind && ag.Kind != "custom" && strings.TrimSpace(ag.Program) == old.Kind {
			// 换了类型、程序名还是旧类型的默认值：跟着换，不然会拿旧程序跑新类型的参数
			ag.Program = ag.Kind
		}
		h.cfg.Agents[at] = ag
		if old.Kind != ag.Kind {
			// 类型换了，旧类型留下的会话编号不能接着给新类型用
			for _, c := range h.chats {
				c.mu.Lock()
				if pick := aiParseModel(c.Model); pick.Kind == "agent" && pick.ID == ag.ID {
					c.Resume = ""
				}
				c.mu.Unlock()
			}
		}
	}
	return ag.ID, h.saveLocked()
}

// aiTrimLines 把多行清单里空的、两头的空白去掉；全空时返回 nil。
func aiTrimLines(in []string) []string {
	var out []string
	for _, s := range in {
		if s = strings.TrimSpace(s); s != "" {
			out = append(out, s)
		}
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

// aiAgentConfigEnv 按 agent 的类型把“配置目录”换成那个命令行认的环境变量。
// claude 认 CLAUDE_CONFIG_DIR，codex 认 CODEX_HOME；其它类型只用环境变量里写的。
func aiAgentConfigEnv(ag AIAgent) []string {
	dir := strings.TrimSpace(ag.ConfigDir)
	if dir == "" {
		return nil
	}
	switch ag.Kind {
	case "claude":
		return []string{"CLAUDE_CONFIG_DIR=" + dir}
	case "codex":
		return []string{"CODEX_HOME=" + dir}
	}
	return nil
}

// aiAgentEnv 给出跑一个 agent（或者检测它）时要带的环境变量：用户写的 + 配置目录换算出来的。
func aiAgentEnv(ag AIAgent) []string {
	out := append([]string(nil), ag.ConfigDirEnv()...)
	out = append(out, ag.Env...)
	return out
}

// ConfigDirEnv 返回配置目录对应的环境变量（claude/codex 才有）。
func (ag AIAgent) ConfigDirEnv() []string { return aiAgentConfigEnv(ag) }

// agentProgram 给出一个 agent 要运行的第一个程序名。
func agentProgram(ag AIAgent) string {
	if p := strings.TrimSpace(ag.Program); p != "" {
		return p
	}
	return ag.Kind
}

// aiProbeAgent 检查一个本地 agent：找不找得到、版本和路径。
// 不检查登录状态：本地配置（配置目录、环境变量、自定义接口）本来就可以不登录直接用，
// 找到程序就算可用；Auth/AuthSource 只为旧绑定留着，不再填。
// @param ag 要检查的 agent（只用到 kind、program、env、configDir）
// @return 检查结果
func aiProbeAgent(ag AIAgent) AIAgentInfo {
	info := AIAgentInfo{Kind: ag.Kind}
	prog := agentProgram(ag)
	env := aiAgentEnv(ag)
	path, err := ai.Find(prog)
	if err != nil || path == "" {
		return info
	}
	info.Found, info.Path, info.Available = true, path, true
	info.Version, _ = ai.RunEnv(prog, []string{"--version"}, env, 15*time.Second)
	info.Version = strings.TrimSpace(info.Version)
	return info
}

// AIAgentCheck 检查一个本地 agent（不保存）：用于设置页的“检测这个 agent”和面板上提醒没装好。
func (a *App) AIAgentCheck(ag AIAgent) AIAgentInfo {
	if ag.Program == "" {
		ag.Program = ag.Kind
	}
	return aiProbeAgent(ag)
}

// AIAgentDelete 删掉一个本地 agent。
func (a *App) AIAgentDelete(id string) error {
	h := a.ai
	h.mu.Lock()
	defer h.mu.Unlock()
	out := h.cfg.Agents[:0]
	for _, x := range h.cfg.Agents {
		if x.ID != id {
			out = append(out, x)
		}
	}
	h.cfg.Agents = out
	if pick := aiParseModel(h.cfg.Settings.Model); pick.Kind == "agent" && pick.ID == id {
		h.cfg.Settings.Model = ""
	}
	if h.cfg.Settings.AgentModels != nil {
		delete(h.cfg.Settings.AgentModels, id)
	}
	if h.cfg.Settings.AgentReasoning != nil {
		delete(h.cfg.Settings.AgentReasoning, id)
	}
	return h.saveLocked()
}

// AIAgentsDetect 看本机装了哪几个本地 agent（只运行一次 --version，不调模型）。
// 配置里同类型的 agent 填了程序路径或配置目录的，按它的来查；三个并行查，别让一个慢的拖住其它两个。
func (a *App) AIAgentsDetect() []AIAgentInfo {
	h := a.ai
	h.mu.Lock()
	agents := append([]AIAgent(nil), h.cfg.Agents...)
	h.mu.Unlock()
	kinds := []string{"claude", "codex", "gemini"}
	out := make([]AIAgentInfo, len(kinds))
	var wg sync.WaitGroup
	for i, kind := range kinds {
		ag := AIAgent{Kind: kind, Program: kind}
		for _, x := range agents {
			if x.Kind == kind {
				ag = x
				break
			}
		}
		wg.Add(1)
		go func(i int, kind string, ag AIAgent) {
			defer wg.Done()
			info := aiProbeAgent(ag)
			info.Kind = kind
			out[i] = info
		}(i, kind, ag)
	}
	wg.Wait()
	return out
}

// AIMcpSave 存一个外部 MCP 服务：有编号就改，没有就加。
// @return 存下来以后这个服务的编号（新加的也在这里分配）
func (a *App) AIMcpSave(s AIMcpServer) (string, error) {
	s.ID, s.Name = strings.TrimSpace(s.ID), strings.TrimSpace(s.Name)
	s.URL, s.Command = strings.TrimSpace(s.URL), strings.TrimSpace(s.Command)
	if s.URL == "" && s.Command == "" {
		return "", errors.New("地址和命令至少填一个")
	}
	if s.Name == "" {
		s.Name = s.URL
		if s.Name == "" {
			s.Name = filepath.Base(s.Command)
		}
	}
	if s.ID == "" {
		s.ID = aiID()
	}
	h := a.ai
	h.mu.Lock()
	defer h.mu.Unlock()
	at := -1
	for i := range h.cfg.Mcp {
		if h.cfg.Mcp[i].ID == s.ID {
			at = i
		}
	}
	if at < 0 {
		h.cfg.Mcp = append(h.cfg.Mcp, s)
	} else {
		h.cfg.Mcp[at] = s
	}
	return s.ID, h.saveLocked()
}

// AIMcpDelete 删掉一个外部 MCP 服务。
func (a *App) AIMcpDelete(id string) error {
	h := a.ai
	h.mu.Lock()
	defer h.mu.Unlock()
	out := h.cfg.Mcp[:0]
	for _, x := range h.cfg.Mcp {
		if x.ID != id {
			out = append(out, x)
		}
	}
	h.cfg.Mcp = out
	return h.saveLocked()
}

// AIMcpTest 连一下这个 MCP 服务，回来它的工具清单。
func (a *App) AIMcpTest(id string) ([]string, error) {
	h := a.ai
	h.mu.Lock()
	var s AIMcpServer
	for _, x := range h.cfg.Mcp {
		if x.ID == id {
			s = x
		}
	}
	h.mu.Unlock()
	if s.ID == "" {
		return nil, errors.New("这个 MCP 服务已经删了")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	names, err := h.probeMcp(ctx, s)
	if err != nil {
		return nil, fmt.Errorf("连不上「%s」：%s", s.Name, ai.ShortErr(err))
	}
	return names, nil
}

// AISettingsSave 存通用设置，并按它开关工具服务。
func (a *App) AISettingsSave(s AISettings) error {
	s.System, s.Model, s.TitleModel = strings.TrimSpace(s.System), strings.TrimSpace(s.Model), strings.TrimSpace(s.TitleModel)
	if s.McpAccess != "write" {
		s.McpAccess = "read"
	}
	// 快捷消息：命令只能是小写字母、数字和连字符，不能重复
	if len(s.QuickMessages) > 50 {
		return errors.New("快捷消息最多 50 条")
	}
	seen := map[string]bool{}
	qms := make([]AIQuickMessage, 0, len(s.QuickMessages))
	for _, q := range s.QuickMessages {
		q.ID = strings.TrimSpace(q.ID)
		q.Slug = strings.ToLower(strings.TrimSpace(q.Slug))
		q.Name, q.Desc = strings.TrimSpace(q.Name), strings.TrimSpace(q.Desc) // 内容保持原样，不裁首尾空白
		if q.Name == "" && q.Slug == "" && strings.TrimSpace(q.Content) == "" {
			continue
		}
		if q.Name == "" {
			return errors.New("快捷消息要填名称")
		}
		if !aiValidSlug(q.Slug) {
			return errors.New("快捷消息的命令只能是小写字母、数字和连字符：" + q.Slug)
		}
		if strings.TrimSpace(q.Content) == "" {
			return errors.New("快捷消息「" + q.Name + "」要填内容")
		}
		if seen[q.Slug] {
			return errors.New("快捷消息的命令不能重复：/" + q.Slug)
		}
		seen[q.Slug] = true
		if q.ID == "" {
			q.ID = aiID()
		}
		qms = append(qms, q)
	}
	s.QuickMessages = qms
	// 脱敏用的自定义正则要先编译，写错了不能悄悄存进去
	s.RedactPatterns = aiTrimLines(s.RedactPatterns)
	for _, pat := range s.RedactPatterns {
		if _, err := regexp.Compile(pat); err != nil {
			return fmt.Errorf("脱敏用的正则写错了（%s）：%v", pat, err)
		}
	}
	if s.AgentModels != nil {
		clean := map[string]string{}
		for id, m := range s.AgentModels {
			if m = strings.TrimSpace(m); m != "" {
				clean[id] = m
			}
		}
		if len(clean) == 0 {
			clean = nil
		}
		s.AgentModels = clean
	}
	if s.AgentReasoning != nil {
		clean := map[string]string{}
		for id, m := range s.AgentReasoning {
			m = strings.ToLower(strings.TrimSpace(m))
			if m != "" && m != "default" && aiValidReasoning(m) {
				clean[id] = m
			}
		}
		if len(clean) == 0 {
			clean = nil
		}
		s.AgentReasoning = clean
	}
	h := a.ai
	h.mu.Lock()
	// 令牌和端口不是界面填的（AIConfigGet 给界面的时候把令牌抹掉了）：界面没带回来就留着原来的，
	// 不然已经登记到别的程序里的令牌就作废了
	if strings.TrimSpace(s.McpToken) == "" {
		s.McpToken = h.cfg.Settings.McpToken
	}
	if s.McpPort <= 0 {
		s.McpPort = h.cfg.Settings.McpPort
	}
	h.cfg.Settings = s
	h.invalidateSkills()
	err := h.saveLocked()
	h.mu.Unlock()
	if err != nil {
		return err
	}
	if s.McpServer {
		if _, err := h.ensureServer(false); err != nil {
			return err
		}
	} else {
		h.serverUnkeep()
	}
	return nil
}

// aiValidSlug 说一条快捷消息的命令是不是只用小写字母、数字和连字符。
func aiValidSlug(slug string) bool {
	if slug == "" {
		return false
	}
	for _, r := range slug {
		if r >= 'a' && r <= 'z' || r >= '0' && r <= '9' || r == '-' {
			continue
		}
		return false
	}
	return true
}

// aiValidReasoning 说思考水平是不是认得的档位之一。
func aiValidReasoning(v string) bool {
	switch v {
	case "none", "minimal", "low", "medium", "high", "xhigh", "max":
		return true
	}
	return false
}

// aiClampReasoning 把模型不支持的思考档位收到它支持的最高档：xhigh/max 只发给认得的模型
// （Claude、GPT-5/6 这一系；GLM 5.3 以上认 max），o 系列不认 minimal。认不出模型名时按支持算，不动。
func aiClampReasoning(model, effort string) string {
	effort = strings.ToLower(strings.TrimSpace(effort))
	if effort == "" || effort == "default" {
		return effort
	}
	m := strings.ToLower(model)
	if m == "" {
		return effort
	}
	claude := strings.Contains(m, "claude")
	gpt56 := strings.Contains(m, "gpt-5") || strings.Contains(m, "gpt-6")
	isO := regexp.MustCompile(`(?:^|[-_/])o[1-9](?:$|[-_/])`).MatchString(m)
	if effort == "xhigh" && !(claude || gpt56) {
		return "high"
	}
	if effort == "max" && !(claude || regexp.MustCompile(`glm-(?:[6-9]|5\.(?:[3-9]))`).MatchString(m)) {
		return "high"
	}
	if effort == "minimal" && isO {
		return "low"
	}
	return effort
}

// AIRememberAgent 记住某个本地 agent 上次用的模型名和思考水平（空串表示用 agent 自己的默认），
// 之后新对话用这个 agent 时自动套用。
func (a *App) AIRememberAgent(agentID, model, reasoning string) error {
	agentID = strings.TrimSpace(agentID)
	if agentID == "" {
		return nil
	}
	reasoning = strings.ToLower(strings.TrimSpace(reasoning))
	if reasoning == "default" {
		reasoning = ""
	}
	h := a.ai
	h.mu.Lock()
	defer h.mu.Unlock()
	if model = strings.TrimSpace(model); model != "" {
		if h.cfg.Settings.AgentModels == nil {
			h.cfg.Settings.AgentModels = map[string]string{}
		}
		h.cfg.Settings.AgentModels[agentID] = model
	} else if h.cfg.Settings.AgentModels != nil {
		delete(h.cfg.Settings.AgentModels, agentID)
	}
	if reasoning != "" && aiValidReasoning(reasoning) {
		if h.cfg.Settings.AgentReasoning == nil {
			h.cfg.Settings.AgentReasoning = map[string]string{}
		}
		h.cfg.Settings.AgentReasoning[agentID] = reasoning
	} else if h.cfg.Settings.AgentReasoning != nil {
		delete(h.cfg.Settings.AgentReasoning, agentID)
	}
	return h.saveLocked()
}

// ---------- 配置的导出、导入（文件格式在 transfer.go） ----------

// aiOpen 说一个请求头或者环境变量的值里有没有带着密钥：空的、或者整个就是一个 ${环境变量名} 的引用，都没有。
func aiOpen(v string) bool {
	v = strings.TrimSpace(v)
	return v == "" || (strings.HasPrefix(v, "${") && strings.HasSuffix(v, "}") && !strings.Contains(v[2:len(v)-1], "}"))
}

// aiOpenKV 抹掉请求头的值，只留名字；整个是 ${环境变量名} 的那种没有秘密，原样留着。
func aiOpenKV(in []KVPair) []KVPair {
	out := make([]KVPair, 0, len(in))
	for _, h := range in {
		if aiOpen(h.Value) {
			out = append(out, KVPair{Key: h.Key, Value: strings.TrimSpace(h.Value)})
		} else {
			out = append(out, KVPair{Key: h.Key})
		}
	}
	return out
}

// aiOpenEnv 抹掉“名字=值”里环境变量的值，理由同 aiOpenKV。
func aiOpenEnv(in []string) []string {
	out := make([]string, 0, len(in))
	for _, kv := range in {
		name, value, _ := strings.Cut(kv, "=")
		if aiOpen(value) {
			out = append(out, strings.TrimSpace(name)+"="+strings.TrimSpace(value))
		} else {
			out = append(out, strings.TrimSpace(name)+"=")
		}
	}
	return out
}

// aiFreshName 在一组已经用着的名字里给 name 找一个没用过的：没重复就是它自己，重复了加“ (2)”“ (3)”。找到的记进 used。
func aiFreshName(used map[string]bool, name, fallback string) string {
	name = strings.TrimSpace(name)
	if name == "" {
		name = fallback
	}
	out, n := name, 1
	for used[out] {
		n++
		out = fmt.Sprintf("%s (%d)", name, n)
	}
	used[out] = true
	return out
}

// export 整理出 AI 助手配置里能带到别的机器上的部分。withSecrets 为假时不带供应商的密钥（key 按编号取密钥），
// 请求头和环境变量里不是 ${环境变量名} 的值也抹掉，只留名字：这两样的值里常写着令牌。
// 工具服务（让本地 agent 用这里的工具）是本机的事：开没开、端口、权限、令牌都不带走。
func (h *aiHub) export(withSecrets bool, key func(id string) string) *exportAI {
	h.mu.Lock()
	out := &exportAI{Settings: h.cfg.Settings, Providers: []exportProvider{}, Agents: []AIAgent{}, Mcp: []AIMcpServer{}}
	out.Settings.McpServer, out.Settings.McpAccess, out.Settings.McpPort, out.Settings.McpToken = false, "", 0, ""
	var keyed []string // out.Providers 里排在最前面的哪几个要取密钥
	for _, p := range h.cfg.Providers {
		p.HasAPIKey = false
		item := exportProvider{AIProvider: p}
		if withSecrets {
			keyed = append(keyed, p.ID)
		} else {
			item.Headers = aiOpenKV(p.Headers)
		}
		out.Providers = append(out.Providers, item)
	}
	for _, ag := range h.cfg.Agents {
		if !withSecrets {
			ag.Env = aiOpenEnv(ag.Env)
		}
		out.Agents = append(out.Agents, ag)
	}
	for _, s := range h.cfg.Mcp {
		if !withSecrets {
			s.Env, s.Headers = aiOpenEnv(s.Env), aiOpenKV(s.Headers)
		}
		out.Mcp = append(out.Mcp, s)
	}
	h.mu.Unlock()
	// 钥匙串可能很慢（系统弹窗、还没解锁），不在锁里读：读的时候改配置、对话照常能用
	for i, id := range keyed {
		secret := key(id)
		out.Providers[i].APIKey, out.Providers[i].HasAPIKey = &secret, secret != ""
	}
	return out
}

// forgetAIKeys 导入没成时把刚放进钥匙串的密钥拿出来。拿不出来的留下也不妨事：没有谁引用它。
func (a *App) forgetAIKeys(ids []string) {
	for _, id := range ids {
		_ = a.store.setAIKey(id, "")
	}
}

// aiImport 把带回来的 AI 助手配置添进现在这一份。和连接一样只添不覆盖：每一样重新编号，名字和已有的重复了加序号；
// 密钥只有文件里带着才有。默认模型和“另外的要求”只在本机还没有的时候才沿用；工具服务的设置是本机的事，不导。
// 外部 MCP 服务停没停用照文件里的。
// @return 导入了几个供应商、几个本地 agent、几个外部 MCP 服务
func (a *App) aiImport(in exportAI) (int, int, int, error) {
	// 先认类型、给新编号，再把密钥放进钥匙串（这一步慢，不放在锁里）。类型不认得的供应商不导，它的密钥也就不放，
	// 免得留下没有谁引用的密钥
	ids := make([]string, len(in.Providers))
	keys := map[string]string{}
	var written []string // 这次放进钥匙串的，下面哪一步没成要拿出来
	for i, item := range in.Providers {
		p := item.AIProvider
		if p.Kind == "" {
			p.Kind = ai.KindOpenAI
		}
		switch p.Kind {
		case ai.KindOpenAI, ai.KindAnthropic, ai.KindGemini:
		default:
			continue
		}
		ids[i] = aiID()
		if item.APIKey != nil && *item.APIKey != "" {
			if err := a.store.setAIKey(ids[i], *item.APIKey); err != nil {
				a.forgetAIKeys(written)
				return 0, 0, 0, err
			}
			written = append(written, ids[i])
			keys[ids[i]] = *item.APIKey
		}
	}
	h := a.ai
	h.mu.Lock()
	// 记下原来的样子：配置没存下来就退回去（文件里还是原来那一份）
	nP, nA, nM := len(h.cfg.Providers), len(h.cfg.Agents), len(h.cfg.Mcp)
	oldSet := h.cfg.Settings
	oldSet.QuickMessages = append([]AIQuickMessage(nil), h.cfg.Settings.QuickMessages...)
	oldSet.RedactPatterns = append([]string(nil), h.cfg.Settings.RedactPatterns...)
	if h.cfg.Settings.AgentModels != nil {
		oldSet.AgentModels = map[string]string{}
		for k, v := range h.cfg.Settings.AgentModels {
			oldSet.AgentModels[k] = v
		}
	}
	if h.cfg.Settings.AgentReasoning != nil {
		oldSet.AgentReasoning = map[string]string{}
		for k, v := range h.cfg.Settings.AgentReasoning {
			oldSet.AgentReasoning[k] = v
		}
	}
	usedP, usedA, usedM := map[string]bool{}, map[string]bool{}, map[string]bool{}
	for _, p := range h.cfg.Providers {
		usedP[p.Name] = true
	}
	for _, x := range h.cfg.Agents {
		usedA[x.Name] = true
	}
	for _, x := range h.cfg.Mcp {
		usedM[x.Name] = true
	}
	// 文件里的编号 → 这里新给的编号：文件里的默认模型按它换成新的
	renamed := map[string]string{}
	np, na, nm := 0, 0, 0
	for i, item := range in.Providers {
		p := item.AIProvider
		p.ID, p.Name = ids[i], strings.TrimSpace(p.Name)
		p.BaseURL, p.Model = strings.TrimSpace(p.BaseURL), strings.TrimSpace(p.Model)
		if p.Kind == "" {
			p.Kind = ai.KindOpenAI
		}
		switch p.Kind {
		case ai.KindOpenAI, ai.KindAnthropic, ai.KindGemini:
		default:
			continue
		}
		if p.BaseURL == "" {
			p.BaseURL = ai.DefaultBase(p.Kind)
		}
		if p.Extra != "" {
			var m map[string]any
			if json.Unmarshal([]byte(p.Extra), &m) != nil || m == nil {
				p.Extra = ""
			}
		}
		p.Name = aiFreshName(usedP, p.Name, "导入的供应商")
		p.HasAPIKey = keys[p.ID] != ""
		renamed[item.ID] = p.ID
		h.cfg.Providers = append(h.cfg.Providers, p)
		np++
	}
	for _, x := range in.Agents {
		ag := x
		ag.ID, ag.Name, ag.Program, ag.Model = aiID(), strings.TrimSpace(ag.Name), strings.TrimSpace(ag.Program), strings.TrimSpace(ag.Model)
		ag.ConfigDir = strings.TrimSpace(ag.ConfigDir)
		ag.Args, ag.Models, ag.Env = aiTrimLines(ag.Args), aiTrimLines(ag.Models), aiTrimLines(ag.Env)
		switch ag.Kind {
		case "claude", "codex", "gemini":
			if ag.Program == "" {
				ag.Program = ag.Kind
			}
		case "custom":
			if ag.Program == "" && len(ag.Args) > 0 {
				ag.Program, ag.Args = strings.TrimSpace(ag.Args[0]), ag.Args[1:]
			}
			if ag.Program == "" {
				continue
			}
		default:
			continue
		}
		ag.Name = aiFreshName(usedA, ag.Name, filepath.Base(ag.Program))
		renamed[x.ID] = ag.ID
		h.cfg.Agents = append(h.cfg.Agents, ag)
		na++
	}
	for _, x := range in.Mcp {
		s := x
		s.ID, s.Name = aiID(), strings.TrimSpace(s.Name)
		s.URL, s.Command = strings.TrimSpace(s.URL), strings.TrimSpace(s.Command)
		if s.URL == "" && s.Command == "" {
			continue
		}
		if s.Name == "" {
			if s.Name = s.URL; s.Name == "" {
				s.Name = filepath.Base(s.Command)
			}
		}
		s.Name = aiFreshName(usedM, s.Name, "导入的 MCP 服务")
		renamed[x.ID] = s.ID
		h.cfg.Mcp = append(h.cfg.Mcp, s)
		nm++
	}
	if strings.TrimSpace(h.cfg.Settings.System) == "" {
		h.cfg.Settings.System = in.Settings.System
	}
	// 模型取值可能是 kind:编号 或 kind:编号:模型名，编号换成新给的，后面的模型名原样留着
	remapModel := func(v string) string {
		v = strings.TrimSpace(v)
		parts := strings.SplitN(v, ":", 3)
		if len(parts) < 2 {
			return ""
		}
		id := renamed[parts[1]]
		if id == "" {
			return ""
		}
		if len(parts) == 3 && parts[2] != "" {
			return parts[0] + ":" + id + ":" + parts[2]
		}
		return parts[0] + ":" + id
	}
	if h.cfg.Settings.Model == "" && in.Settings.Model != "" {
		h.cfg.Settings.Model = remapModel(in.Settings.Model)
	}
	if h.cfg.Settings.TitleModel == "" && in.Settings.TitleModel != "" {
		h.cfg.Settings.TitleModel = remapModel(in.Settings.TitleModel)
	}
	// 快捷消息和其他偏好只添不覆盖
	if len(in.Settings.QuickMessages) > 0 {
		usedSlug := map[string]bool{}
		for _, q := range h.cfg.Settings.QuickMessages {
			usedSlug[q.Slug] = true
		}
		for _, q := range in.Settings.QuickMessages {
			if len(h.cfg.Settings.QuickMessages) >= 50 {
				break
			}
			q.Slug, q.Name = strings.ToLower(strings.TrimSpace(q.Slug)), strings.TrimSpace(q.Name)
			if !aiValidSlug(q.Slug) || q.Name == "" || strings.TrimSpace(q.Content) == "" || usedSlug[q.Slug] {
				continue
			}
			q.ID = aiID()
			usedSlug[q.Slug] = true
			h.cfg.Settings.QuickMessages = append(h.cfg.Settings.QuickMessages, q)
		}
	}
	for oldID, m := range in.Settings.AgentModels {
		if id := renamed[oldID]; id != "" {
			if m = strings.TrimSpace(m); m != "" {
				if h.cfg.Settings.AgentModels == nil {
					h.cfg.Settings.AgentModels = map[string]string{}
				}
				if h.cfg.Settings.AgentModels[id] == "" {
					h.cfg.Settings.AgentModels[id] = m
				}
			}
		}
	}
	for oldID, r := range in.Settings.AgentReasoning {
		if id := renamed[oldID]; id != "" {
			r = strings.ToLower(strings.TrimSpace(r))
			if r != "" && aiValidReasoning(r) {
				if h.cfg.Settings.AgentReasoning == nil {
					h.cfg.Settings.AgentReasoning = map[string]string{}
				}
				if h.cfg.Settings.AgentReasoning[id] == "" {
					h.cfg.Settings.AgentReasoning[id] = r
				}
			}
		}
	}
	if in.Settings.Redact {
		h.cfg.Settings.Redact = true
	}
	if in.Settings.RedactPrivateIPs {
		h.cfg.Settings.RedactPrivateIPs = true
	}
	if len(in.Settings.RedactPatterns) > 0 {
		seenPat := map[string]bool{}
		for _, pat := range h.cfg.Settings.RedactPatterns {
			seenPat[pat] = true
		}
		for _, pat := range in.Settings.RedactPatterns {
			pat = strings.TrimSpace(pat)
			if pat == "" || seenPat[pat] {
				continue
			}
			if _, err := regexp.Compile(pat); err != nil {
				continue
			}
			seenPat[pat] = true
			h.cfg.Settings.RedactPatterns = append(h.cfg.Settings.RedactPatterns, pat)
		}
	}
	err := h.saveLocked()
	if err != nil {
		// 没存下来就退回原样（文件里还是原来那一份），刚放进钥匙串的密钥也拿出来
		h.cfg.Providers, h.cfg.Agents, h.cfg.Mcp = h.cfg.Providers[:nP], h.cfg.Agents[:nA], h.cfg.Mcp[:nM]
		h.cfg.Settings = oldSet
		h.mu.Unlock()
		a.forgetAIKeys(written)
		return 0, 0, 0, err
	}
	h.mu.Unlock()
	return np, na, nm, nil
}

// startServer 启动时按设置把工具服务开起来：等保存设置或者跑一次本地 agent 才开的话，重启程序以后
// 登记过这里的别的程序就连不上。起不来记在 problem 里，设置页上看得到。
func (h *aiHub) startServer() {
	if !h.setting().McpServer {
		return
	}
	if _, err := h.ensureServer(false); err != nil {
		h.mu.Lock()
		h.problem = "工具服务没有起来：" + ai.ShortErr(err)
		h.mu.Unlock()
	}
}

// AIMCPSetup 给出把这里的工具登记到别的程序里要用的信息。没开工具服务时地址和令牌是空的。
func (a *App) AIMCPSetup() AIMCPSetup {
	h := a.ai
	h.mu.Lock()
	s := h.cfg.Settings
	h.mu.Unlock()
	exe, _ := os.Executable()
	out := AIMCPSetup{Enabled: s.McpServer, Command: exe, Args: []string{aiMCPCommand},
		Env: "MSGCLIENT_DATA=" + a.dirs.Root, Token: s.McpToken}
	if s.McpPort > 0 {
		out.URL = fmt.Sprintf("http://127.0.0.1:%d/mcp", s.McpPort)
	}
	cfg, _ := json.MarshalIndent(map[string]any{"mcpServers": map[string]any{aiMCPName: map[string]any{
		"type": "stdio", "command": exe, "args": out.Args, "env": map[string]string{"MSGCLIENT_DATA": a.dirs.Root},
	}}}, "", "  ")
	out.JSON = string(cfg)
	return out
}

// AIRegisterMCP 把这里的工具登记到一个本地 agent 里（用它自己的 mcp add），target 是 claude 或者 codex。
// 回来它自己打印的那句话。
func (a *App) AIRegisterMCP(target string) (string, error) {
	exe, _ := os.Executable()
	data := "MSGCLIENT_DATA=" + a.dirs.Root
	var args []string
	switch target {
	case "claude":
		args = []string{"mcp", "add", "--scope", "user", aiMCPName, "-e", data, "--", exe, aiMCPCommand}
	case "codex":
		args = []string{"mcp", "add", aiMCPName, "--env", data, "--", exe, aiMCPCommand}
	default:
		return "", errors.New("不认识的程序：" + target)
	}
	if target == "codex" {
		// 已经登记过就先去掉，不然它会说重名
		_, _ = ai.Run(target, []string{"mcp", "remove", aiMCPName}, 15*time.Second)
	}
	return ai.Run(target, args, 30*time.Second)
}
