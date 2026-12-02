// Package serial 用串口收发数据。串口收到什么由对端决定，没有“订阅”的概念。
// 收到的字节按规则切成一帧一帧的消息，记在地址 rx 下；发出去的内容由上层记在 tx 下。
// 分帧有三种方式：空闲（这么久没有新字节就算一帧，默认）、分隔符（遇到指定的字节序列算一帧）、定长（攒够多少字节算一帧）。
package serial

import (
	"bytes"
	"context"
	"encoding/hex"
	"errors"
	"fmt"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"go.bug.st/serial"

	"github.com/wangli-dev/MsgClient/internal/adapter"
	"github.com/wangli-dev/MsgClient/internal/core"
)

// 操作的等待上限：打开串口、写数据都是这个时限。
const opTimeout = 10 * time.Second

// 断线后重连的间隔：从 minBackoff 开始每次翻倍，到 maxBackoff 为止。
const (
	minBackoff = time.Second
	maxBackoff = 10 * time.Second
)

const (
	defaultBaud   = 115200   // 没填波特率时用的
	defaultIdleMs = 30       // 没填空闲时间时用的
	maxFrame      = 64 << 10 // 攒着的字节最多这么多，再多的先交出去
)

// Config.Frame 的取值。
const (
	FrameIdle      = "idle"      // 空闲分帧
	FrameDelimiter = "delimiter" // 分隔符分帧
	FrameLength    = "length"    // 定长分帧
)

// 收到的帧和发出去的内容记在这两个地址下。
const (
	Inbound  = "rx"
	Outbound = "tx"
)

// Config 是一条串口连接的参数。
type Config struct {
	Port      string // 串口名，例如 COM3
	Baud      int    // 波特率，0 当作 115200
	DataBits  int    // 数据位 5～8，0 当作 8
	Parity    string // 校验：N、E、O（也认 none、even、odd，不分大小写），空当作 N
	StopBits  int    // 停止位 1 或 2，0 当作 1
	Frame     string // 分帧方式：idle（默认）、delimiter、length
	Delimiter string // 分隔符的十六进制，例如 0D0A；Frame 为 delimiter 时用
	IdleMs    int    // 空闲多少毫秒算一帧结束，0 当作 30；分隔符和定长模式下，剩下不满一帧的内容等这么久也交上来
	Length    int    // 定长模式每帧的字节数
}

// Check 在保存之前检查串口参数填得对不对，写错了返回中文说明。
func Check(cfg Config) error {
	cfg.Port = strings.TrimSpace(cfg.Port)
	if cfg.Port == "" {
		return errors.New("请填写串口名，例如 COM3")
	}
	if cfg.Baud < 0 {
		return errors.New("波特率不能是负数")
	}
	switch cfg.DataBits {
	case 0, 5, 6, 7, 8:
	default:
		return errors.New("数据位只能是 5、6、7 或 8")
	}
	if _, err := parityOf(cfg.Parity); err != nil {
		return err
	}
	switch cfg.StopBits {
	case 0, 1, 2:
	default:
		return errors.New("停止位只能是 1 或 2")
	}
	if cfg.IdleMs < 0 || cfg.IdleMs > 10000 {
		return errors.New("空闲时间填 0 到 10000 毫秒")
	}
	switch cfg.Frame {
	case "", FrameIdle:
	case FrameDelimiter:
		d, err := delimiterOf(cfg.Delimiter)
		if err != nil {
			return err
		}
		if len(d) == 0 {
			return errors.New("用分隔符分帧时要填分隔符，写成十六进制，例如 0D0A")
		}
	case FrameLength:
		if cfg.Length <= 0 || cfg.Length > maxFrame {
			return fmt.Errorf("定长分帧时每帧的长度要在 1 到 %d 个字节之间", maxFrame)
		}
	default:
		return errors.New("分帧方式只能是空闲分帧、分隔符分帧或定长分帧")
	}
	return nil
}

// Ports 列出系统里的串口名，按名字排序（COM2 排在 COM10 前面）。列不到时返回空切片。
func Ports() []string {
	list, err := serial.GetPortsList()
	if err != nil {
		return []string{}
	}
	out := make([]string, 0, len(list))
	for _, p := range list {
		if p = strings.TrimSpace(p); p != "" {
			out = append(out, p)
		}
	}
	sort.Slice(out, func(i, j int) bool { return portLess(out[i], out[j]) })
	return out
}

// portLess 按人的习惯排串口名：COM2 在 COM10 前面。
func portLess(a, b string) bool {
	na, ia := trailingNumber(a)
	nb, ib := trailingNumber(b)
	if ia && ib && strings.ToUpper(a[:na]) == strings.ToUpper(b[:nb]) {
		pa, _ := strconv.Atoi(a[na:])
		pb, _ := strconv.Atoi(b[nb:])
		return pa < pb
	}
	return strings.ToUpper(a) < strings.ToUpper(b)
}

// trailingNumber 返回名字里数字部分开始的位置；结尾不是数字时返回 false。
func trailingNumber(s string) (int, bool) {
	i := len(s)
	for i > 0 && s[i-1] >= '0' && s[i-1] <= '9' {
		i--
	}
	return i, i < len(s)
}

// parityOf 把校验位的写法规范化。
func parityOf(p string) (serial.Parity, error) {
	switch strings.ToLower(strings.TrimSpace(p)) {
	case "", "n", "none":
		return serial.NoParity, nil
	case "e", "even":
		return serial.EvenParity, nil
	case "o", "odd":
		return serial.OddParity, nil
	}
	return serial.NoParity, errors.New("校验位只能是不校验（N）、偶校验（E）或奇校验（O）")
}

// delimiterOf 解析分隔符的十六进制写法：空格、逗号、0x 前缀可有可无。
func delimiterOf(s string) ([]byte, error) {
	s = strings.TrimSpace(s)
	s = strings.ReplaceAll(s, "0x", "")
	s = strings.Map(func(r rune) rune {
		if r == ' ' || r == ',' || r == ':' || r == '-' {
			return -1
		}
		return r
	}, s)
	if s == "" {
		return nil, nil
	}
	b, err := hex.DecodeString(s)
	if err != nil || len(b) == 0 {
		return nil, errors.New("分隔符要写成十六进制的字节，例如 0D0A")
	}
	if len(b) > 16 {
		return nil, errors.New("分隔符最多 16 个字节")
	}
	return b, nil
}

// idleOf 返回空闲时间。
func idleOf(cfg Config) time.Duration {
	ms := cfg.IdleMs
	if ms <= 0 {
		ms = defaultIdleMs
	}
	return time.Duration(ms) * time.Millisecond
}

// Describe 把串口参数写成一行，例如 COM3 115200 8N1。没填的项按默认值算：波特率 115200、8 位数据、不校验、1 位停止位。
func Describe(cfg Config) string {
	baud := cfg.Baud
	if baud <= 0 {
		baud = defaultBaud
	}
	bits := cfg.DataBits
	if bits <= 0 {
		bits = 8
	}
	stop := cfg.StopBits
	if stop <= 0 {
		stop = 1
	}
	parity, _ := parityOf(cfg.Parity)
	var p byte = 'N'
	switch parity {
	case serial.EvenParity:
		p = 'E'
	case serial.OddParity:
		p = 'O'
	}
	return fmt.Sprintf("%s %d %d%c%d", strings.TrimSpace(cfg.Port), baud, bits, p, stop)
}

// mode 生成串口库要的参数。
func mode(cfg Config) *serial.Mode {
	parity, _ := parityOf(cfg.Parity)
	bits := cfg.DataBits
	if bits <= 0 {
		bits = 8
	}
	stop := serial.OneStopBit
	if cfg.StopBits == 2 {
		stop = serial.TwoStopBits
	}
	baud := cfg.Baud
	if baud <= 0 {
		baud = defaultBaud
	}
	return &serial.Mode{BaudRate: baud, DataBits: bits, Parity: parity, StopBits: stop}
}

// link 是串口用到的最小接口：真实的串口和验证用的假串口都实现它。
type link interface {
	Read(p []byte) (n int, err error)
	Write(p []byte) (n int, err error)
	SetReadTimeout(t time.Duration) error
	Close() error
}

// openLink 打开一个真实的串口并设好读超时。包内的验证可以把它换成别的实现。
var openLink = func(cfg Config) (link, error) {
	name := strings.TrimSpace(cfg.Port)
	port, err := serial.Open(name, mode(cfg))
	if err != nil {
		return nil, openError(name, err)
	}
	if err := port.SetReadTimeout(idleOf(cfg)); err != nil {
		_ = port.Close()
		return nil, fmt.Errorf("串口 %s 不支持空闲分帧要用的读超时：%v", name, err)
	}
	return port, nil
}

// openError 把打开串口的错误翻译成中文。
func openError(name string, err error) error {
	var pe *serial.PortError
	if errors.As(err, &pe) {
		switch pe.Code() {
		case serial.PortBusy:
			return fmt.Errorf("串口 %s 被别的程序占着，关掉那个程序（串口调试工具、上位机软件）再试", name)
		case serial.PortNotFound:
			return fmt.Errorf("找不到串口 %s，拔插一下数据线，或者核对串口名", name)
		case serial.PermissionDenied:
			return fmt.Errorf("没有权限打开串口 %s，换一个串口，或者用管理员身份运行", name)
		case serial.InvalidSpeed, serial.InvalidDataBits, serial.InvalidParity, serial.InvalidStopBits:
			return fmt.Errorf("串口 %s 不支持这组参数（波特率、数据位、校验位、停止位），改成设备实际用的那组", name)
		}
	}
	return fmt.Errorf("打开串口 %s 失败：%v", name, err)
}

// readError 把读串口时出的错翻译成中文。
func readError(err error) error {
	if err == nil {
		return errors.New("串口断开了")
	}
	var pe *serial.PortError
	if errors.As(err, &pe) {
		switch pe.Code() {
		case serial.PortClosed:
			return errors.New("串口被关闭了")
		case serial.PortNotFound:
			return errors.New("串口不见了，设备可能被拔掉了")
		}
	}
	return fmt.Errorf("读串口出错：%v", err)
}

// session 是一条打开着的串口。
type session struct {
	cfg  Config
	ev   adapter.Events
	open func(Config) (link, error) // 打开串口的办法，验证时可以换掉

	done      chan struct{}
	closeOnce sync.Once
	wg        sync.WaitGroup

	mu   sync.Mutex
	port link // 现在用的串口；断线重连期间为空
}

var _ adapter.Session = (*session)(nil)
var _ adapter.Reporter = (*session)(nil)

// Dial 打开串口并开始收数据。ctx 控制整条连接的寿命，取消它会关掉串口；ev 是事件回调。
// 打开失败直接返回错误；之后串口出错（设备被拔了、句柄失效）会自动重连，直到 ctx 取消。
func Dial(ctx context.Context, cfg Config, ev adapter.Events) (adapter.Session, error) {
	if err := Check(cfg); err != nil {
		return nil, err
	}
	cfg.Port = strings.TrimSpace(cfg.Port)
	port, err := openLink(cfg)
	if err != nil {
		return nil, err
	}
	s := &session{cfg: cfg, ev: ev, open: openLink, done: make(chan struct{}), port: port}
	s.wg.Add(1)
	go s.readLoop(ctx)
	ev.OnUp()
	return s, nil
}

// current 取现在用的串口；正在重连时返回空。
func (s *session) current() (link, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	select {
	case <-s.done:
		return nil, errors.New("连接已经关闭")
	default:
	}
	return s.port, nil
}

// readLoop 不停地从串口读数据、切成帧交给上层；串口读不下去时重连，直到连接被关掉。
func (s *session) readLoop(ctx context.Context) {
	defer s.wg.Done()
	for {
		if ctx.Err() != nil {
			return
		}
		port, err := s.current()
		if err != nil {
			return
		}
		if port == nil {
			if !s.reconnect(ctx) {
				return
			}
			continue
		}
		reason := s.readFrom(port)
		if ctx.Err() != nil {
			return
		}
		s.linkLost(port, reason)
	}
}

// readFrom 从一个串口里读数据，直到读不下去；返回读不下去的原因。
func (s *session) readFrom(port link) error {
	f := newFramer(s.cfg)
	buf := make([]byte, 4096)
	for {
		n, err := port.Read(buf)
		if n > 0 {
			for _, frame := range f.feed(buf[:n]) {
				s.emit(frame)
			}
		}
		if err != nil {
			// 读不下去之前，把攒着的半帧也交上去，免得丢
			for _, frame := range f.flush() {
				s.emit(frame)
			}
			return readError(err)
		}
		if n == 0 {
			// 读超时就是空闲：攒着的字节算一帧
			for _, frame := range f.flush() {
				s.emit(frame)
			}
		}
	}
}

// emit 把一帧交给上层。
func (s *session) emit(frame []byte) {
	s.ev.OnMessage(&core.Envelope{Addr: Inbound, Payload: frame, Binary: core.IsBinary(frame), RecvAt: time.Now()})
}

// linkLost 把一个读不下去的串口摘掉、关掉，并告诉上层连接断了。
func (s *session) linkLost(port link, reason error) {
	s.mu.Lock()
	if s.port == port {
		s.port = nil
	}
	s.mu.Unlock()
	_ = port.Close()
	if s.ev.OnDown != nil {
		s.ev.OnDown(reason)
	}
}

// reconnect 等一会儿再重新打开串口，打开了就告诉上层；连接被关掉时返回 false。
func (s *session) reconnect(ctx context.Context) bool {
	wait := minBackoff
	for {
		timer := time.NewTimer(wait)
		select {
		case <-s.done:
			timer.Stop()
			return false
		case <-ctx.Done():
			timer.Stop()
			return false
		case <-timer.C:
		}
		port, err := s.open(s.cfg)
		if err == nil {
			s.mu.Lock()
			select {
			case <-s.done:
				s.mu.Unlock()
				_ = port.Close()
				return false
			default:
			}
			s.port = port
			s.mu.Unlock()
			ev := s.ev
			ev.OnUp()
			return true
		}
		if wait *= 2; wait > maxBackoff {
			wait = maxBackoff
		}
	}
}

// Subscribe 串口没有订阅的概念：收到什么由对端决定。
func (s *session) Subscribe(string, byte) error {
	return errors.New("串口收到什么由对端决定，不用订阅")
}

// Unsubscribe 串口没有订阅的概念，见 Subscribe。
func (s *session) Unsubscribe(string) error {
	return errors.New("串口收到什么由对端决定，不用订阅")
}

// Publish 把内容写进串口。发出去的这条由上层记在 tx 下，这里不交给 OnMessage。
func (s *session) Publish(msg adapter.Outgoing) error {
	port, err := s.current()
	if err != nil {
		return err
	}
	if port == nil {
		return errors.New("串口断开了，正在自动重连，稍等一下再发")
	}
	if _, err := port.Write(msg.Payload); err != nil {
		return fmt.Errorf("写串口失败：%v", err)
	}
	return nil
}

// Close 关闭串口，重连也停下。可以重复调用。
func (s *session) Close() error {
	s.closeOnce.Do(func() {
		close(s.done)
		s.mu.Lock()
		port := s.port
		s.port = nil
		s.mu.Unlock()
		if port != nil {
			_ = port.Close()
		}
		s.wg.Wait()
	})
	return nil
}

// Status 返回这条连接的信息。
func (s *session) Status() adapter.Status {
	return adapter.Status{ClientID: s.cfg.Port, RemoteAddr: Describe(s.cfg)}
}

// framer 把字节流切成帧。
type framer struct {
	kind   string
	delim  []byte
	length int
	buf    []byte
}

// newFramer 按分帧方式建一个分帧器。
func newFramer(cfg Config) *framer {
	f := &framer{kind: cfg.Frame}
	if f.kind == "" {
		f.kind = FrameIdle
	}
	if f.kind == FrameDelimiter {
		f.delim, _ = delimiterOf(cfg.Delimiter)
	}
	f.length = cfg.Length
	return f
}

// feed 收进一批字节，返回这样切出来的帧。返回的切片各是一份拷贝，调用方可以放心留着。
func (f *framer) feed(data []byte) [][]byte {
	var out [][]byte
	f.buf = append(f.buf, data...)
	for len(f.buf) > 0 {
		n := 0 // 这一帧有多长；0 表示还切不出来
		switch f.kind {
		case FrameDelimiter:
			if i := bytes.Index(f.buf, f.delim); i >= 0 {
				n = i + len(f.delim)
			} else if len(f.buf) >= maxFrame {
				n = len(f.buf) // 等不到分隔符还一直来数据：攒到上限先交出去，不能让内存一直涨
			}
		case FrameLength:
			if len(f.buf) >= f.length {
				n = f.length
			}
		default:
			// 空闲分帧靠读超时发现一帧的结束；只有攒到上限时才先交出去
			if len(f.buf) >= maxFrame {
				n = len(f.buf)
			}
		}
		if n == 0 {
			break
		}
		out = append(out, f.take(n))
	}
	return out
}

// flush 把攒着的字节当成一帧交出去，没攒下时返回空。
func (f *framer) flush() [][]byte {
	if len(f.buf) == 0 {
		return nil
	}
	return [][]byte{f.take(len(f.buf))}
}

// take 从攒着的字节里取出前 n 个字节作为一帧（拷贝一份），剩下的留着。
func (f *framer) take(n int) []byte {
	frame := make([]byte, n)
	copy(frame, f.buf[:n])
	rest := len(f.buf) - n
	if rest == 0 {
		f.buf = f.buf[:0]
		return frame
	}
	// 挪到开头去，不让前面那一大段被白白占着
	copy(f.buf, f.buf[n:])
	f.buf = f.buf[:rest]
	return frame
}
