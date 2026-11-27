package core

import (
	"bytes"
	"encoding/json"
	"fmt"
	"regexp"
	"strings"
	"sync/atomic"

	"github.com/expr-lang/expr"
	"github.com/expr-lang/expr/ast"
	"github.com/expr-lang/expr/parser"
	"github.com/expr-lang/expr/vm"
)

// contentSniffLen 是内容过滤最多检查的载荷字节数。
const contentSniffLen = 4096

// CaptureFilter 是采集过滤的条件。匹配的消息在计数和存储之前就被丢弃，用来压掉噪声。
// 各项之间是与的关系；数组为空、数值为 0、文本为空表示不限。
type CaptureFilter struct {
	Include     []string `json:"include"`     // 只保留匹配这些主题模式的消息
	Exclude     []string `json:"exclude"`     // 丢弃匹配这些主题模式的消息
	ContainsAny []string `json:"containsAny"` // 载荷包含其中任一关键字才保留
	Regex       string   `json:"regex"`       // 载荷必须匹配的正则表达式，只检查前 4096 字节
	MinSize     int      `json:"minSize"`     // 载荷最小字节数
	MaxSize     int      `json:"maxSize"`     // 载荷最大字节数
	Expr        string   `json:"expr"`        // 条件表达式，结果为真才保留，可以用的变量见 Drop
}

// compiledFilter 是编译后的采集过滤条件，可以并发使用。
type compiledFilter struct {
	minSize      int
	maxSize      int
	include      []string
	exclude      []string
	containsAny  [][]byte
	re           *regexp.Regexp
	regexBroken  bool
	prog         *vm.Program            // 条件表达式编译后的程序
	exprUsesJSON bool                   // 条件表达式里用到了 JSON，用不到的消息就不必解析载荷
	exprErr      error                  // 条件表达式的编译错误
	runtimeErr   atomic.Pointer[string] // 条件表达式第一次在消息上算不出来的原因，只记第一次
}

// IsEmpty 判断过滤条件是否为空。为空时不需要编译，也不会丢弃任何消息。
func (f *CaptureFilter) IsEmpty() bool {
	return f == nil || (len(f.Include) == 0 && len(f.Exclude) == 0 && len(f.ContainsAny) == 0 &&
		f.Regex == "" && f.MinSize == 0 && f.MaxSize == 0 && strings.TrimSpace(f.Expr) == "")
}

// Compile 编译过滤条件，关键字、正则和表达式只处理一次。
// 正则或表达式写错时不报错，只是让这一项不生效，避免一处笔误让连接收不到消息；用 Problem 可以查到。
// 返回的过滤条件可以并发使用，条件为空时返回 nil。
func (f *CaptureFilter) Compile() *compiledFilter {
	if f.IsEmpty() {
		return nil
	}
	cf := &compiledFilter{minSize: f.MinSize, maxSize: f.MaxSize}
	for _, p := range f.Include {
		if p = strings.TrimSpace(p); p != "" {
			cf.include = append(cf.include, p)
		}
	}
	for _, p := range f.Exclude {
		if p = strings.TrimSpace(p); p != "" {
			cf.exclude = append(cf.exclude, p)
		}
	}
	for _, s := range f.ContainsAny {
		if s != "" {
			cf.containsAny = append(cf.containsAny, []byte(s))
		}
	}
	if f.Regex != "" {
		if re, err := regexp.Compile(f.Regex); err == nil {
			cf.re = re
		} else {
			cf.regexBroken = true
		}
	}
	if code := strings.TrimSpace(f.Expr); code != "" {
		// 不事先声明变量类型，表达式里的变量在运行时从消息里取，所以结果是不是真假值也到运行时才检查
		prog, err := expr.Compile(code, expr.AllowUndefinedVariables())
		if err != nil {
			cf.exprErr = err
		} else {
			cf.prog, cf.exprUsesJSON = prog, usesJSON(code)
		}
	}
	return cf
}

// usesJSON 判断条件表达式里有没有用到 JSON。写错了当作用到，反正这种情况下表达式不会运行。
func usesJSON(code string) bool {
	tree, err := parser.Parse(code)
	if err != nil {
		return true
	}
	found := false
	ast.Walk(&tree.Node, &jsonFinder{found: &found})
	return found
}

// jsonFinder 在表达式的语法树里找 JSON 这个变量。
type jsonFinder struct {
	found *bool
}

// Visit 访问语法树的一个节点。
func (f *jsonFinder) Visit(node *ast.Node) {
	if id, ok := (*node).(*ast.IdentifierNode); ok && id.Value == "JSON" {
		*f.found = true
	}
}

// Problem 返回过滤条件里的问题，没有问题时返回空串。
// 写错的正则或表达式不生效，其余条件照常工作；表达式在消息上算不出来时，算不出来的消息会被丢弃。
func (c *compiledFilter) Problem() string {
	if c == nil {
		return ""
	}
	if c.regexBroken {
		return "正则表达式写错了"
	}
	if c.exprErr != nil {
		return "条件表达式写错了：" + errorReason(c.exprErr)
	}
	if msg := c.runtimeErr.Load(); msg != nil {
		return "条件表达式在一些消息上算不出来，这些消息被丢弃了：" + *msg
	}
	return ""
}

// Drop 判断一条消息是否应当被丢弃。
// 参数 env 是待检查的消息。
//
// 条件表达式里可以用的变量：Topic 是主题，Payload 是载荷文本，Size 是载荷字节数，QoS 是服务质量等级，
// Retain 是保留标志，JSON 是载荷解析后的内容（载荷不是 JSON 时取不到）。
func (c *compiledFilter) Drop(env *Envelope) bool {
	if c == nil {
		return false
	}
	if len(c.include) > 0 {
		keep := false
		for _, p := range c.include {
			if TopicMatch(p, env.Addr) {
				keep = true
				break
			}
		}
		if !keep {
			return true
		}
	}
	for _, p := range c.exclude {
		if TopicMatch(p, env.Addr) {
			return true
		}
	}
	size := len(env.Payload)
	if c.minSize > 0 && size < c.minSize {
		return true
	}
	if c.maxSize > 0 && size > c.maxSize {
		return true
	}
	if len(c.containsAny) == 0 && c.re == nil && c.prog == nil {
		return false
	}
	text := env.Payload
	if size > contentSniffLen {
		text = text[:contentSniffLen]
	}
	if len(c.containsAny) > 0 {
		hit := false
		for _, s := range c.containsAny {
			if bytes.Contains(text, s) {
				hit = true
				break
			}
		}
		if !hit {
			return true
		}
	}
	if c.re != nil && !c.re.Match(text) {
		return true
	}
	return c.prog != nil && !c.exprKeep(env)
}

// exprKeep 计算条件表达式。算不出来（载荷不是 JSON、没有这个字段、类型对不上、结果不是真假值）按不保留处理。
// 消息里本来就没有某个字段是常有的事，不算问题；其余算不出来的原因记下第一次，界面据此提示。
func (c *compiledFilter) exprKeep(env *Envelope) bool {
	vars := map[string]any{
		"Topic": env.Addr, "Payload": string(env.Payload), "Size": len(env.Payload),
		"QoS": int(env.QoS), "Retain": env.Retain,
	}
	if c.exprUsesJSON {
		var doc any
		if err := json.Unmarshal(env.Payload, &doc); err != nil {
			return false
		}
		vars["JSON"] = doc
	}
	ok, err := expr.Run(c.prog, vars)
	if err != nil {
		if msg := errorReason(err); msg != "" && !strings.HasPrefix(msg, "cannot fetch") {
			c.noteError(msg)
		}
		return false
	}
	keep, isBool := ok.(bool)
	if !isBool {
		c.noteError(fmt.Sprintf("结果是 %v，不是真假值", ok))
		return false
	}
	return keep
}

// errorReason 把表达式库的报错整理成一句话：它的报错是第一行的原因加后面的表达式原文和位置标记，只留原因。
// 消息里没有这个字段是常有的事，算不出来是正常的，这种情况返回空串，表示不算问题。
// 库对取不到字段有两种报错：上级不是对象或数组时是 cannot fetch，字段不存在时取到的是空值，原因里带着 <nil>。
func errorReason(err error) string {
	msg := err.Error()
	if i := strings.IndexByte(msg, '\n'); i >= 0 {
		msg = msg[:i]
	}
	if strings.HasPrefix(msg, "cannot fetch") || strings.Contains(msg, "<nil>") {
		return ""
	}
	return msg
}

// noteError 记下条件表达式第一次算不出来的原因。接入协程写、界面协程读，所以用原子指针。
func (c *compiledFilter) noteError(msg string) {
	c.runtimeErr.CompareAndSwap(nil, &msg)
}

// TopicMatch 判断一条具体地址是否匹配主题过滤器。过滤器支持两级通配符：
// + 匹配恰好一级，# 必须在末尾并匹配剩余所有级；父级/# 同时也匹配父级本身。
// 参数 filter 是主题过滤器，topic 是不含通配符的具体地址。
func TopicMatch(filter, topic string) bool {
	for {
		fi := strings.IndexByte(filter, '/')
		ti := strings.IndexByte(topic, '/')
		var fs, ts string
		if fi < 0 {
			fs = filter
		} else {
			fs = filter[:fi]
		}
		if ti < 0 {
			ts = topic
		} else {
			ts = topic[:ti]
		}
		if fs == "#" {
			return true
		}
		if fs != "+" && fs != ts {
			return false
		}
		if ti < 0 {
			// 地址已经比完：过滤器也结束，或者只剩一个 #，都算匹配
			return fi < 0 || filter[fi+1:] == "#"
		}
		if fi < 0 {
			return false
		}
		filter = filter[fi+1:]
		topic = topic[ti+1:]
	}
}
