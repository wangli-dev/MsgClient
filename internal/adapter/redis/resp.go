package redis

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"strconv"
	"sync"
)

// 应答大小的上限，超过就当协议出错并断开连接，免得一个坏应答把内存吃光。前两个和 Redis 服务器默认的上限一致。
const (
	maxBulkLen    = 512 << 20 // 单个字符串最多 512MB
	maxArrayLen   = 1 << 20   // 一个数组最多 1024×1024 个元素
	maxDepth      = 64        // 数组最多嵌套这么多层
	readBufSize   = 64 << 10  // 读缓冲的大小，一行超过它就当协议出错
	maxBlankLines = 16        // 两个应答之间最多容忍多少个空行
)

// errClosed 表示连接断了：命令没发出去，或者没等到应答。
var errClosed = errors.New("连接已断开")

// errTimeout 表示等服务器应答超过了操作时限。
var errTimeout = errors.New("等待服务器应答超时")

// resp 是一个解析好的 RESP 应答。
type resp struct {
	typ byte    // 应答类型：'+' 状态，'-' 错误，':' 整数，'$' 字符串，'*' 数组
	str []byte  // '+'、'-' 的文本，'$' 的内容
	num int64   // ':' 的数值
	arr []*resp // '*' 的元素
	nil bool    // '$'、'*' 的长度是 -1，表示没有内容
}

// Text 返回状态、错误应答的文本和字符串应答的内容。
func (r *resp) Text() string { return string(r.str) }

// redisError 是服务器用 - 开头的错误应答。
type redisError struct {
	text string // 服务器给的原话
}

func (e *redisError) Error() string { return e.text }

// notSent 表示命令还没写进连接就失败了，换一条连接重发是安全的。
type notSent struct {
	err error // 失败的原因
}

func (e *notSent) Error() string { return e.err.Error() }
func (e *notSent) Unwrap() error { return e.err }

// serverReject 是连接刚建立就被服务器拒绝时记下的原因（例如连接数已满）。
// 对外既算连接断了（errClosed），也算服务器拒绝（errRejected）：等应答的请求靠前者失败，自动重连靠后者把原因报给用户。
type serverReject struct {
	err error // 带服务器原话的中文说明
}

func (e *serverReject) Error() string   { return e.err.Error() }
func (e *serverReject) Unwrap() []error { return []error{errClosed, errRejected} }

// result 是一条命令的结果：v 是应答，err 是失败的原因。
type result struct {
	v   *resp
	err error
}

// appendCmd 把一条命令编码成 RESP 数组，追加到 dst 后面。args 是命令和参数，例如 PUBLISH、频道、内容。
func appendCmd(dst []byte, args []string) []byte {
	dst = append(dst, '*')
	dst = strconv.AppendInt(dst, int64(len(args)), 10)
	dst = append(dst, '\r', '\n')
	for _, a := range args {
		dst = append(dst, '$')
		dst = strconv.AppendInt(dst, int64(len(a)), 10)
		dst = append(dst, '\r', '\n')
		dst = append(dst, a...)
		dst = append(dst, '\r', '\n')
	}
	return dst
}

// readLine 从 r 读一行，去掉结尾的 CRLF。返回的内容指向读缓冲，下一次读之前有效。
func readLine(r *bufio.Reader) ([]byte, error) {
	line, err := r.ReadSlice('\n')
	if err != nil {
		if errors.Is(err, bufio.ErrBufferFull) {
			return nil, errors.New("应答格式不对：一行太长")
		}
		return nil, err
	}
	line = line[:len(line)-1]
	if n := len(line); n > 0 && line[n-1] == '\r' {
		line = line[:n-1]
	}
	return line, nil
}

// parseLen 解析 $ 和 * 后面的长度。
func parseLen(body []byte) (int64, error) {
	n, err := strconv.ParseInt(string(body), 10, 64)
	if err != nil {
		return 0, fmt.Errorf("应答格式不对：长度 %s 不是数字", body)
	}
	return n, nil
}

// readResp 从 r 读一个完整的应答，状态、错误、整数、字符串、数组五种都认。depth 是当前数组的嵌套层数。
func readResp(r *bufio.Reader, depth int) (*resp, error) {
	line, err := readLine(r)
	if err != nil {
		return nil, err
	}
	// 两个应答之间多出来的空行跳过（有的代理会多发一个 CRLF）。RESP 的每一项都带长度，跳过空行不会读错位
	for blanks := 0; len(line) == 0; blanks++ {
		if blanks >= maxBlankLines {
			return nil, errors.New("应答格式不对：连续的空行太多")
		}
		if line, err = readLine(r); err != nil {
			return nil, err
		}
	}
	body := line[1:]
	switch line[0] {
	case '+':
		return &resp{typ: '+', str: append([]byte(nil), body...)}, nil
	case '-':
		return &resp{typ: '-', str: append([]byte(nil), body...)}, nil
	case ':':
		n, err := strconv.ParseInt(string(body), 10, 64)
		if err != nil {
			return nil, fmt.Errorf("应答格式不对：%s 不是整数", body)
		}
		return &resp{typ: ':', num: n}, nil
	case '$':
		n, err := parseLen(body)
		if err != nil {
			return nil, err
		}
		if n < 0 {
			return &resp{typ: '$', nil: true}, nil
		}
		if n > maxBulkLen {
			return nil, fmt.Errorf("应答太大：一个字符串有 %d 字节", n)
		}
		buf := make([]byte, n+2)
		if _, err := io.ReadFull(r, buf); err != nil {
			return nil, err
		}
		if buf[n] != '\r' || buf[n+1] != '\n' {
			return nil, errors.New("应答格式不对：字符串结尾不是 CRLF")
		}
		return &resp{typ: '$', str: buf[:n]}, nil
	case '*':
		n, err := parseLen(body)
		if err != nil {
			return nil, err
		}
		if n < 0 {
			return &resp{typ: '*', nil: true}, nil
		}
		if n > maxArrayLen {
			return nil, fmt.Errorf("应答太大：一个数组有 %d 个元素", n)
		}
		if depth >= maxDepth {
			return nil, errors.New("应答格式不对：数组嵌套太深")
		}
		// 不按 n 一次分配：长度是服务器说的，内容没到之前不能信
		out := &resp{typ: '*', arr: make([]*resp, 0, min(n, 16))}
		for i := int64(0); i < n; i++ {
			item, err := readResp(r, depth+1)
			if err != nil {
				return nil, err
			}
			out.arr = append(out.arr, item)
		}
		return out, nil
	}
	return nil, fmt.Errorf("应答格式不对：不认识的类型 %q", line[0])
}

// isPush 判断一个应答是不是订阅模式下服务器主动推来的消息：数组，第一个元素是 message 或 pmessage。
func isPush(v *resp) bool {
	if v.typ != '*' || len(v.arr) == 0 || v.arr[0].typ != '$' {
		return false
	}
	kind := v.arr[0].Text()
	return kind == "message" || kind == "pmessage"
}

// respConn 是一条 RESP 连接。一个读协程把应答按先后交给等待中的请求，服务器主动推来的消息交给 push。
// 同一条连接上的命令必须严格一来一回：读协程按顺序认领，应答错位了只能断开重连。
type respConn struct {
	raw        net.Conn
	rd         *bufio.Reader
	push       func(*resp) // 订阅模式下服务器推来的消息，不订阅的连接为空
	localAddr  string      // 本机这一端的地址
	remoteAddr string      // 服务器那一端的地址
	named      bool        // CLIENT SETNAME 是否设置成功

	wmu     sync.Mutex // 写命令和登记等待要一起做，保证等待的顺序和发出去的顺序一致
	buf     []byte     // 编码命令用的缓冲
	mu      sync.Mutex
	pending []chan result // 等待应答的请求，按发出的先后排
	closed  bool
	err     error         // 断开的原因，第一次记下的算
	done    chan struct{} // 读协程退出时关闭
}

// newRespConn 用一条已经连好的网络连接建 RESP 连接，并开始读协程。
// push 是订阅模式下服务器推来消息时的回调，不订阅的连接传空。
func newRespConn(raw net.Conn, push func(*resp)) *respConn {
	c := &respConn{
		raw:  raw,
		rd:   bufio.NewReaderSize(raw, readBufSize),
		push: push,
		done: make(chan struct{}),
	}
	if a := raw.LocalAddr(); a != nil {
		c.localAddr = a.String()
	}
	if a := raw.RemoteAddr(); a != nil {
		c.remoteAddr = a.String()
	}
	go c.readLoop()
	return c
}

// readLoop 不停地读应答：推送交给 push，其余的按先后交给等待中的请求。读不下去时让所有等待中的请求失败，然后退出。
func (c *respConn) readLoop() {
	defer close(c.done)
	for {
		v, err := readResp(c.rd, 0)
		if err != nil {
			c.fail(fmt.Errorf("%w：%s", errClosed, ioReason(err)))
			return
		}
		if c.push != nil && isPush(v) {
			c.push(v)
			continue
		}
		c.mu.Lock()
		if len(c.pending) == 0 {
			c.mu.Unlock()
			if v.typ == '-' {
				// 还没发命令服务器就回了错误：连接一建立就被拒绝了（连接数已满、正在加载数据），把原因记下来
				c.fail(&serverReject{err: fmt.Errorf("%w：%s", errClosed, describeRedis(v.Text()))})
				return
			}
			// 没有命令在等却来了应答，后面的应答都会错位，只能断开重连
			c.fail(fmt.Errorf("%w：服务器发来了没有命令对应的应答", errClosed))
			return
		}
		ch := c.pending[0]
		c.pending[0] = nil
		c.pending = c.pending[1:]
		c.mu.Unlock()
		// 服务器用 - 开头的应答是拒绝了这条命令，交给请求时就算失败
		if v.typ == '-' {
			ch <- result{err: &redisError{text: v.Text()}}
			continue
		}
		ch <- result{v: v}
	}
}

// fail 关闭连接，让所有等待中的请求带着原因 err 失败。第一次记下的原因算数，可以重复调用。
func (c *respConn) fail(err error) {
	c.mu.Lock()
	if c.closed {
		c.mu.Unlock()
		return
	}
	c.closed, c.err = true, err
	waiting := c.pending
	c.pending = nil
	c.mu.Unlock()
	_ = c.raw.Close()
	for _, ch := range waiting {
		ch <- result{err: err}
	}
}

// send 写出一条命令并登记等待，返回接收它应答的通道。连接已经断了或者没写成功时返回 notSent。
// 阻塞类的命令要等应答又不能让调用方干等时，用 send 加 waitItem 分两步走。
func (c *respConn) send(args ...string) (<-chan result, error) {
	c.wmu.Lock()
	defer c.wmu.Unlock()
	c.mu.Lock()
	if c.closed {
		err := c.err
		c.mu.Unlock()
		return nil, &notSent{err: err}
	}
	ch := make(chan result, 1)
	c.pending = append(c.pending, ch)
	c.mu.Unlock()
	c.buf = appendCmd(c.buf[:0], args)
	if _, err := c.raw.Write(c.buf); err != nil {
		// 没写成功：这条连接已经不可信，关掉它，连同这条在内的等待都失败
		err = fmt.Errorf("%w：%s", errClosed, ioReason(err))
		c.fail(err)
		return nil, &notSent{err: err}
	}
	return ch, nil
}

// waitItem 等一个请求的应答。ctx 结束时不再等，并关掉这条连接：迟到的应答没人认领，会错位到后面的请求上。
func (c *respConn) waitItem(ctx context.Context, ch <-chan result) (*resp, error) {
	select {
	case r := <-ch:
		return r.v, r.err
	case <-ctx.Done():
		// ctx 结束的瞬间应答可能刚好到了：先再看一眼，到了就按收到处理，别把成功的操作报成超时
		select {
		case r := <-ch:
			return r.v, r.err
		default:
		}
		if errors.Is(ctx.Err(), context.DeadlineExceeded) {
			c.fail(fmt.Errorf("%w：%v", errClosed, errTimeout))
			return nil, fmt.Errorf("%w（上限 %s）", errTimeout, opTimeout)
		}
		c.fail(fmt.Errorf("%w：操作被取消", errClosed))
		return nil, fmt.Errorf("%w：操作被取消", errClosed)
	}
}

// Do 执行一条命令并等待应答。服务器用错误应答拒绝时返回 *redisError，连接断了返回 errClosed。
func (c *respConn) Do(ctx context.Context, args ...string) (*resp, error) {
	ch, err := c.send(args...)
	if err != nil {
		return nil, err
	}
	return c.waitItem(ctx, ch)
}

// DoBatch 把一批命令一口气写出去，再按顺序收回应答，省掉逐条往返。
// 结果和命令一一对应；中途连接断了时，没发出去的和没等到应答的命令都带着原因返回。
func (c *respConn) DoBatch(ctx context.Context, cmds [][]string) []result {
	out := make([]result, len(cmds))
	chans := make([]<-chan result, len(cmds))
	var sendErr error
	for i, cmd := range cmds {
		if sendErr == nil {
			chans[i], sendErr = c.send(cmd...)
		}
	}
	for i, ch := range chans {
		if ch == nil {
			out[i] = result{err: sendErr}
			continue
		}
		// 写失败时连接已经关了，前面几条的结果会马上以失败回来
		out[i].v, out[i].err = c.waitItem(ctx, ch)
	}
	return out
}

// Close 关闭连接，正在等待的请求都会以“连接已断开”失败。可以重复调用。
// 读协程随后退出，要等它退干净就收 done；在读协程自己的调用栈里（push 回调里）不能去等，那会卡死。
func (c *respConn) Close() error {
	c.fail(errClosed)
	return nil
}

// isClosed 判断连接是不是已经断了。
func (c *respConn) isClosed() bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.closed
}
