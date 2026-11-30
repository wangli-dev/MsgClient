package redis

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/wangli-dev/MsgClient/internal/adapter"
	"github.com/wangli-dev/MsgClient/internal/core"
)

// idleWait 是 XREAD 回了空应答之后、发下一次之前的间隔：个别服务器会立刻回空，不停一下会空转。
const idleWait = 100 * time.Millisecond

// streamSub 是一条数据流的订阅。
type streamSub struct {
	name   string             // 数据流名，原生写法
	addr   string             // 主题树里的地址
	cancel context.CancelFunc // 退订或者关闭连接时取消，读取协程跟着退出
	done   chan struct{}      // 读取协程退出时关闭

	readyOnce sync.Once
	ready     chan struct{} // 第一条读取连接把 XREAD 发出去之后关闭：从这以后写入的记录服务器都会留给这条连接
	firstErr  chan error    // 第一条读取连接还没开始读就失败时，把原因放在这里交给订阅的人

	mu     sync.Mutex
	lastID string    // 接下来从哪条记录读：start 时先是 0，end 时先是订阅那一刻最后一条的 ID（没有记录时是 0）；每读一条记一条，重连后从这里接着读
	conn   *respConn // 当前的读取连接，退订时关掉它
}

// isReady 判断第一条读取连接有没有把 XREAD 发出去。
func (sub *streamSub) isReady() bool {
	select {
	case <-sub.ready:
		return true
	default:
		return false
	}
}

// cursor 返回接下来要从哪条记录读。
func (sub *streamSub) cursor() string {
	sub.mu.Lock()
	defer sub.mu.Unlock()
	return sub.lastID
}

// advance 记下刚读到的记录，下一条从它后面读。
func (sub *streamSub) advance(id string) {
	sub.mu.Lock()
	sub.lastID = id
	sub.mu.Unlock()
}

// takeConn 取出当前的读取连接并清空，退订或者关闭时关它用。
func (sub *streamSub) takeConn() *respConn {
	sub.mu.Lock()
	defer sub.mu.Unlock()
	c := sub.conn
	sub.conn = nil
	return c
}

// subscribeStream 订阅一条数据流：先在主连接上确认这个名字确实是数据流，再给它单独开一条连接阻塞读取。
// filter 是数据流的地址写法，不能带通配符。
// 等读取连接把第一条 XREAD 发出去才返回：这之后写入的记录服务器都会留给这条连接，订阅完马上发也不会漏。
// 返回 nil 之后断线重连时会自动恢复这个订阅。qos 没有用处。
func (s *session) subscribeStream(filter string) error {
	name := adapter.FromAddr(strings.TrimSpace(filter), s.sep)
	if name == "" {
		return errors.New("数据流名不能为空，例如 orders:2024")
	}
	if strings.ContainsAny(name, "*?[") {
		return errors.New("数据流不能按通配符订阅，请写完整的数据流名")
	}
	s.subMu.Lock()
	_, exists := s.streams[name]
	closing := s.closing.Load()
	s.subMu.Unlock()
	if closing {
		return fmt.Errorf("%w：连接已经关闭", errClosed)
	}
	if exists {
		return nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), opTimeout)
	defer cancel()
	// XREAD 碰到别的类型的键会一直被拒绝，先问清楚类型，别让用户订阅完才发现什么也收不到
	v, err := s.mainDo(ctx, "TYPE", name)
	if err != nil {
		return fmt.Errorf("订阅数据流失败：%s", describeErr(err))
	}
	if typ := v.Text(); typ != "stream" && typ != "none" {
		return fmt.Errorf("%s 在服务器上是%s，不是数据流，请换一个名字，或者先在服务器上处理掉这个键", name, typeName(typ))
	}
	// 从头读的从 0 开始；只读新记录的从订阅这一刻最后一条的 ID 后面开始。
	// 这里不用 $：$ 要等服务器处理 XREAD 时才换算成 ID，订阅返回到那之间写入的记录会被当成旧的漏掉，断线重连时也会这样
	last := "0"
	if s.info.start != StartStart {
		if last, err = s.lastStreamID(ctx, name); err != nil {
			return err
		}
	}
	sctx, cancelSub := context.WithCancel(s.ctx)
	sub := &streamSub{
		name: name, addr: adapter.ToAddr(name, s.sep), cancel: cancelSub,
		done: make(chan struct{}), ready: make(chan struct{}), firstErr: make(chan error, 1),
		lastID: last,
	}
	s.subMu.Lock()
	if _, dup := s.streams[name]; dup {
		// 两次订阅同时进来，留先登记的那个
		s.subMu.Unlock()
		cancelSub()
		return nil
	}
	s.streams[name] = sub
	s.subMu.Unlock()
	s.wg.Add(1)
	go s.readStream(sctx, sub)
	select {
	case <-sub.ready:
		return nil
	case err := <-sub.firstErr:
		s.dropStream(name, sub)
		return fmt.Errorf("订阅数据流失败：%s", describeErr(err))
	case <-sctx.Done():
		// 读取协程退出了：要么是同时有人退订了它，要么是整条连接在关闭
		s.dropStream(name, sub)
		if s.closing.Load() {
			return fmt.Errorf("%w：连接已经关闭", errClosed)
		}
		return nil
	case <-ctx.Done():
		s.dropStream(name, sub)
		return fmt.Errorf("%w：读取数据流 %s 的连接没有及时建起来", errTimeout, name)
	}
}

// lastStreamID 在主连接上取一条数据流最后一条记录的 ID。数据流还不存在或者一条记录都没有时返回 0。
func (s *session) lastStreamID(ctx context.Context, name string) (string, error) {
	v, err := s.mainDo(ctx, "XREVRANGE", name, "+", "-", "COUNT", "1")
	if err != nil {
		return "", fmt.Errorf("订阅数据流失败：%s", describeErr(err))
	}
	// 应答是 [[记录ID, [字段, 值, ...]]]，最多一条；没有记录时是空数组
	if v.typ == '*' && len(v.arr) > 0 && v.arr[0].typ == '*' && len(v.arr[0].arr) > 0 && v.arr[0].arr[0].typ == '$' {
		if id := v.arr[0].arr[0].Text(); id != "" {
			return id, nil
		}
	}
	return "0", nil
}

// dropStream 撤掉一条还没开始读的订阅：停止读取协程，从记录里去掉。
func (s *session) dropStream(name string, sub *streamSub) {
	sub.cancel()
	s.subMu.Lock()
	if s.streams[name] == sub {
		delete(s.streams, name)
	}
	s.subMu.Unlock()
}

// unsubscribeStream 退订一条数据流：关掉它独占的读取连接，等读取协程退出，之后不会再有这条数据流的消息交上来。
// filter 的写法要和订阅时一样。没有订阅过也算成功。
func (s *session) unsubscribeStream(filter string) error {
	name := adapter.FromAddr(strings.TrimSpace(filter), s.sep)
	s.subMu.Lock()
	sub := s.streams[name]
	delete(s.streams, name)
	s.subMu.Unlock()
	if sub == nil {
		return nil
	}
	sub.cancel()
	if c := sub.takeConn(); c != nil {
		_ = c.Close()
	}
	select {
	case <-sub.done:
	case <-time.After(closeWait):
	}
	return nil
}

// readStream 读一条数据流直到退订或者连接关闭：读不下去时按退避重连，从上次读到的记录接着读。
// 第一条读取连接还没开始读就失败时，把原因交给订阅的人，由它报给用户，这里不再重试。
func (s *session) readStream(ctx context.Context, sub *streamSub) {
	defer s.wg.Done()
	defer close(sub.done)
	backoff := minBackoff
	for {
		start := time.Now()
		err := s.streamOnce(ctx, sub)
		if ctx.Err() != nil {
			return
		}
		if !sub.isReady() {
			select {
			case sub.firstErr <- err:
			default:
			}
			return
		}
		// 连上并且稳了一阵子才断的，退避从头来；一连上就被断开或者被拒绝的，间隔翻倍
		if time.Since(start) >= maxBackoff {
			backoff = minBackoff
		}
		if !sleepCtx(ctx, backoff) {
			return
		}
		backoff = min(backoff*2, maxBackoff)
		// 主连接也断着的话用户已经知道在重连了，不用再说；只有这条数据流读不到时才告诉用户
		if c, _ := s.mainConn(); c != nil {
			s.reportError(fmt.Errorf("读取数据流 %s 中断，正在自动重连（%s）", sub.addr, describeErr(err)))
		}
	}
}

// streamOnce 建一条连接阻塞读取一条数据流，读不下去时带着原因返回，连接已经关掉。
func (s *session) streamOnce(ctx context.Context, sub *streamSub) error {
	c, err := s.info.open(ctx, nil)
	if err != nil {
		return err
	}
	defer func() {
		_ = c.Close()
		<-c.done
	}()
	sub.mu.Lock()
	sub.conn = c
	sub.mu.Unlock()
	defer func() { sub.takeConn() }()
	for {
		// BLOCK 0 是一直等到有新记录。Redis 对阻塞读没有应答，所以写出去就算数：没被拒绝就是服务器接受了
		ch, err := c.send("XREAD", "BLOCK", "0", "STREAMS", sub.name, sub.cursor())
		if err != nil {
			return err
		}
		sub.readyOnce.Do(func() { close(sub.ready) })
		v, err := c.waitItem(ctx, ch)
		if err != nil {
			return err
		}
		if v.nil {
			if !sleepCtx(ctx, idleWait) {
				return errClosed
			}
			continue
		}
		if err := deliverStream(v, sub, s.ev.OnMessage); err != nil {
			return err
		}
	}
}

// deliverStream 把一次 XREAD 的应答里的记录一条条交给上层，每条记下自己的 ID。
// 应答的样子是 [[数据流名, [[记录ID, [字段, 值, ...]], ...]]]。
func deliverStream(v *resp, sub *streamSub, fn func(*core.Envelope)) error {
	if v.typ != '*' || len(v.arr) == 0 {
		return errors.New("XREAD 的应答格式不对")
	}
	for _, item := range v.arr {
		if item.typ != '*' || len(item.arr) != 2 || item.arr[1].typ != '*' {
			return errors.New("XREAD 的应答格式不对")
		}
		for _, entry := range item.arr[1].arr {
			if entry.typ != '*' || len(entry.arr) != 2 || entry.arr[0].typ != '$' || entry.arr[1].typ != '*' {
				return errors.New("XREAD 的应答格式不对")
			}
			id := entry.arr[0].Text()
			sub.advance(id)
			fn(&core.Envelope{Addr: sub.addr, Key: id, Payload: fieldsJSON(entry.arr[1].arr), RecvAt: time.Now()})
		}
	}
	return nil
}

// publishStream 往一条数据流里写入一条记录，等到服务器应答才返回。
// msg.Addr 是数据流的地址写法；msg.Payload 是 JSON 对象时每个顶层字段写成一栏（值转成文本），其余内容整段写成一栏 value。
// 服务器给的记录 ID 记在 Status 里。QoS、Retain、Key、Binary 都用不上。
func (s *session) publishStream(msg adapter.Outgoing) error {
	name := adapter.FromAddr(strings.TrimSpace(msg.Addr), s.sep)
	if name == "" {
		return errors.New("数据流名不能为空，请填写要写入的数据流")
	}
	fields, err := xaddFields(msg.Payload)
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(context.Background(), opTimeout)
	defer cancel()
	v, err := s.mainDo(ctx, append([]string{"XADD", name, "*"}, fields...)...)
	if err != nil {
		return fmt.Errorf("写入数据流失败：%s", describeErr(err))
	}
	s.statusMu.Lock()
	s.status.ServerRef = "上次写入的记录 ID：" + v.Text()
	s.statusMu.Unlock()
	return nil
}

// xaddFields 把要写进数据流的内容拆成 XADD 要的字段和值（交替排列）。
// 内容是 JSON 对象时每个顶层字段一项，值转成文本；不是 JSON 对象、或者是空对象时整段内容写成一项 value。
func xaddFields(payload []byte) ([]string, error) {
	if !isJSONObject(payload) {
		return []string{"value", string(payload)}, nil
	}
	dec := json.NewDecoder(bytes.NewReader(payload))
	dec.UseNumber()
	if _, err := dec.Token(); err != nil {
		return nil, badJSON(err)
	}
	var fields []string
	for dec.More() {
		key, err := dec.Token()
		if err != nil {
			return nil, badJSON(err)
		}
		var val any
		if err := dec.Decode(&val); err != nil {
			return nil, badJSON(err)
		}
		fields = append(fields, key.(string), valueText(val))
	}
	if _, err := dec.Token(); err != nil {
		return nil, badJSON(err)
	}
	if _, err := dec.Token(); !errors.Is(err, io.EOF) {
		return nil, errors.New("内容是以 { 开头的 JSON 对象，但后面还有多余的内容，没法拆成字段；请只填一个 JSON 对象")
	}
	if len(fields) == 0 {
		return []string{"value", string(payload)}, nil
	}
	return fields, nil
}

// badJSON 把解析 JSON 的错误写成给用户看的中文。
func badJSON(err error) error {
	return fmt.Errorf("内容是以 { 开头的 JSON 对象，但格式不对，没法拆成字段：%v", err)
}

// isJSONObject 判断内容是不是一个 JSON 对象：第一个非空白的字符是 {。
func isJSONObject(p []byte) bool {
	for _, c := range p {
		switch c {
		case ' ', '\t', '\r', '\n':
			continue
		case '{':
			return true
		}
		break
	}
	return false
}

// valueText 把 JSON 的值转成文本：字符串原样，数字和真假值是它们的字面写法，空值是空串，数组和对象是紧凑的 JSON。
func valueText(v any) string {
	switch t := v.(type) {
	case string:
		return t
	case json.Number:
		return t.String()
	case bool:
		return strconv.FormatBool(t)
	case nil:
		return ""
	default:
		b, err := json.Marshal(t)
		if err != nil {
			return ""
		}
		return string(b)
	}
}

// fieldsJSON 把一条记录的字段和值写成 JSON 对象，字段保持原来的顺序：{"字段":"值",...}。
// items 是交替排列的字段和值；落单的最后一个字段不写。
func fieldsJSON(items []*resp) []byte {
	out := []byte{'{'}
	for i := 0; i+1 < len(items); i += 2 {
		if i > 0 {
			out = append(out, ',')
		}
		out = appendQuoted(out, items[i].Text())
		out = append(out, ':')
		out = appendQuoted(out, items[i+1].Text())
	}
	return append(out, '}')
}

// appendQuoted 把一个字符串写成 JSON 的字符串字面量，追加到 dst 后面。
// 转义规则和 encoding/json 一样，只是不像它那样把 < > & 也转义成反斜杠 u 的写法，数据流里这种内容很常见，原样保留好读。
func appendQuoted(dst []byte, s string) []byte {
	const hex = "0123456789abcdef"
	dst = append(dst, '"')
	for i := 0; i < len(s); {
		if c := s[i]; c < utf8.RuneSelf {
			i++
			switch {
			case c >= 0x20 && c != '"' && c != '\\':
				dst = append(dst, c)
			case c == '"' || c == '\\':
				dst = append(dst, '\\', c)
			case c == '\n':
				dst = append(dst, '\\', 'n')
			case c == '\r':
				dst = append(dst, '\\', 'r')
			case c == '\t':
				dst = append(dst, '\\', 't')
			default:
				dst = append(dst, '\\', 'u', '0', '0', hex[c>>4], hex[c&0xF])
			}
			continue
		}
		r, size := utf8.DecodeRuneInString(s[i:])
		if r == utf8.RuneError && size == 1 {
			// 不合法的字节，按 encoding/json 的做法换成替换符
			dst = append(dst, "\xef\xbf\xbd"...)
			i++
			continue
		}
		dst = append(dst, s[i:i+size]...)
		i += size
	}
	return append(dst, '"')
}
