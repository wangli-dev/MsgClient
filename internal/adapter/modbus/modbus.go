// Package modbus 用 Modbus 协议采集数据，也能往从站里写数据。支持 TCP 和 RTU（串口）两种传输。
// 采集点在连接的设置里选：每个点按自己的间隔去读，读到的一组数就是一条消息，记在 modbus/<从站>/<表>/<地址> 下，
// 例如 modbus/1/holding/0。发消息就是写数据：地址写成同样的样子，内容是 {"value":1234} 或者 {"values":[1,2,3]}。
package modbus

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/goburrow/modbus"

	"github.com/wangli-dev/MsgClient/internal/adapter"
	"github.com/wangli-dev/MsgClient/internal/core"
)

// 操作的等待上限和轮询的几个限额。
const (
	opTimeout       = 10 * time.Second // 建立连接的总时限
	defaultTimeout  = time.Second      // 单次请求的超时
	defaultInterval = 1000             // 采集点默认多久读一次，毫秒
	minInterval     = 100              // 采集点间隔的最小值，毫秒
	defaultPort     = "502"            // TCP 没写端口时用的
	// DefaultRtuBaud 是 RTU 没填波特率时用的值。串口连接默认 115200，RS-485 上的 Modbus 设备多用 9600。
	DefaultRtuBaud   = 9600
	maxRegisterRead  = 125  // 一次最多读多少个寄存器（协议规定）
	maxCoilRead      = 2000 // 一次最多读多少个线圈（协议规定）
	maxRegisterWrite = 123  // 一次最多写多少个寄存器
	maxCoilWrite     = 1968 // 一次最多写多少个线圈
	downAfter        = 2    // 连着失败这么多个请求、中间没有一个成功的，才算连不上从站
)

// Config.Mode 的取值。
const (
	ModeTCP = "tcp" // Modbus TCP
	ModeRTU = "rtu" // Modbus RTU，走串口
)

// Point.Table 的取值。
const (
	TableHolding  = "holding"  // 保持寄存器（可读可写）
	TableInput    = "input"    // 输入寄存器（只读）
	TableCoil     = "coil"     // 线圈（可读可写）
	TableDiscrete = "discrete" // 离散输入（只读）
)

// 消息地址的前缀和各级之间的分隔。
const topicPrefix = "modbus/"

// Point 是一个采集点：从哪个从站的哪张表、哪个地址开始，读几个什么样的值，多久读一次。
type Point struct {
	Name       string // 名字，只用在界面上和消息内容里，可以为空
	Unit       uint8  // 从站地址
	Table      string // holding、input、coil、discrete
	Address    uint16 // 起始地址
	Type       string // u16、s16、u32、s32、f32；线圈和离散量只有布尔值，留空即可
	Count      uint16 // 读几个值，0 当作 1；32 位的类型每个值占 2 个寄存器
	IntervalMs int    // 多久读一次，毫秒，0 当作 1000，最小 100
}

// Config 是一条 Modbus 连接的参数。
type Config struct {
	Mode    string        // tcp（默认）或 rtu
	Address string        // tcp 的地址 host:502，只写主机名时默认 502
	Timeout time.Duration // 单次请求的超时，0 当作 1 秒
	Points  []Point       // 采集点，至少一个

	// 以下只在 rtu 模式下用
	RtuAddress string // 串口名，例如 COM3
	BaudRate   int    // 0 当作 DefaultRtuBaud
	DataBits   int    // 0 当作 8
	Parity     string // N、E、O，空当作 N
	StopBits   int    // 0 当作 1
}

// ParseAddress 整理 TCP 地址：去掉 tcp://、modbus:// 这些协议头，没写端口时补上 502。
func ParseAddress(raw string) (string, error) {
	raw = strings.TrimSpace(raw)
	raw = strings.TrimPrefix(strings.TrimPrefix(raw, "modbus://"), "tcp://")
	raw = strings.TrimRight(raw, "/")
	if raw == "" {
		return "", errors.New("请填写 Modbus TCP 的地址，例如 192.168.1.10:502")
	}
	if !strings.Contains(raw, ":") {
		raw += ":" + defaultPort
	}
	_, port, err := net.SplitHostPort(raw)
	if err != nil {
		return "", errors.New("Modbus TCP 的地址要写成 主机:端口，例如 192.168.1.10:502")
	}
	if p, err := strconv.Atoi(port); err != nil || p <= 0 || p > 65535 {
		return "", errors.New("Modbus TCP 的端口不对，默认是 502")
	}
	return raw, nil
}

// Check 在保存之前检查参数和每个采集点填得对不对，写错了返回中文说明。
// pointsRequired 为真时至少要有一个采集点（建立连接之前要读一个点来确认连得上）。
func Check(cfg Config, pointsRequired bool) error {
	switch cfg.Mode {
	case "", ModeTCP:
		if _, err := ParseAddress(cfg.Address); err != nil {
			return err
		}
	case ModeRTU:
		if strings.TrimSpace(cfg.RtuAddress) == "" {
			return errors.New("请填写 RTU 用的串口名，例如 COM3")
		}
	default:
		return errors.New("Modbus 的传输方式只能是 TCP 或者 RTU（串口）")
	}
	if pointsRequired && len(cfg.Points) == 0 {
		return errors.New("请先添加采集点")
	}
	seen := make(map[string]bool, len(cfg.Points))
	for i, p := range cfg.Points {
		what := fmt.Sprintf("第 %d 个采集点", i+1)
		if p.Name != "" {
			what += "（" + p.Name + "）"
		}
		if err := checkPoint(p); err != nil {
			return fmt.Errorf("%s%v", what, err)
		}
		key := fmt.Sprintf("%d/%s/%d", p.Unit, p.Table, p.Address)
		if seen[key] {
			return fmt.Errorf("%s和前面的某个采集点读的是同一个地方", what)
		}
		seen[key] = true
	}
	return nil
}

// checkPoint 检查一个采集点的表、类型、数量。
func checkPoint(p Point) error {
	switch p.Table {
	case TableCoil, TableDiscrete:
		if p.Type != "" && p.Type != "bool" && p.Type != "bit" {
			return errors.New("：线圈和离散量只有开、关两种值，类型留空就行")
		}
		n := countOf(p)
		if n > maxCoilRead {
			return fmt.Errorf("：一次最多读 %d 个", maxCoilRead)
		}
	case TableHolding, TableInput:
		switch p.Type {
		case "", "u16", "s16", "u32", "s32", "f32":
		default:
			return errors.New("：类型只能是 u16、s16、u32、s32 或 f32")
		}
		if regsOf(p) > maxRegisterRead {
			return fmt.Errorf("：一次最多读 %d 个寄存器，把要读的个数改少一些", maxRegisterRead)
		}
	default:
		return errors.New("：表只能是 holding（保持寄存器）、input（输入寄存器）、coil（线圈）或 discrete（离散输入）")
	}
	if p.IntervalMs < 0 {
		return errors.New("：间隔不能是负数")
	}
	return nil
}

// countOf 返回一个采集点读几个值。
func countOf(p Point) uint16 {
	if p.Count == 0 {
		return 1
	}
	return p.Count
}

// regsOf 返回一个采集点要读几个寄存器。
func regsOf(p Point) uint16 {
	if p.Type == "u32" || p.Type == "s32" || p.Type == "f32" {
		return countOf(p) * 2
	}
	return countOf(p)
}

// intervalOf 返回一个采集点的读取间隔。
func intervalOf(p Point) time.Duration {
	ms := p.IntervalMs
	if ms <= 0 {
		ms = defaultInterval
	}
	return time.Duration(max(ms, minInterval)) * time.Millisecond
}

// TopicAddr 是一个采集点在主题树上的地址：modbus/<从站>/<表>/<地址>。
func TopicAddr(unit uint8, table string, address uint16) string {
	return topicPrefix + strconv.Itoa(int(unit)) + "/" + table + "/" + strconv.Itoa(int(address))
}

// ParseTopic 把写入目标的地址拆开：modbus/<从站>/<表>/<地址>，地址是十进制的起始地址。
func ParseTopic(addr string) (unit uint8, table string, address uint16, err error) {
	addr = strings.TrimPrefix(strings.TrimSpace(addr), "/")
	if !strings.HasPrefix(addr, topicPrefix) {
		return 0, "", 0, errors.New("写入的目标要写成 modbus/<从站>/<表>/<地址>，例如 modbus/1/holding/100")
	}
	parts := strings.Split(strings.TrimPrefix(addr, topicPrefix), "/")
	if len(parts) != 3 {
		return 0, "", 0, errors.New("写入的目标要写成 modbus/<从站>/<表>/<地址>，例如 modbus/1/holding/100")
	}
	u, err := strconv.Atoi(parts[0])
	if err != nil || u < 0 || u > 255 {
		return 0, "", 0, errors.New("写入目标里的从站地址要是 0 到 255 的整数")
	}
	switch parts[1] {
	case TableHolding, TableInput, TableCoil, TableDiscrete:
	default:
		return 0, "", 0, errors.New("写入目标里的表只能是 holding、input、coil 或 discrete")
	}
	a, err := strconv.Atoi(parts[2])
	if err != nil || a < 0 || a > 65535 {
		return 0, "", 0, errors.New("写入目标里的地址要是 0 到 65535 的整数（十进制）")
	}
	return uint8(u), parts[1], uint16(a), nil
}

// reading 是一条采集消息的内容。
type reading struct {
	Name   string `json:"name"`   // 采集点的名字，没有名字时为空
	Values []any  `json:"values"` // 读到的值：寄存器是数字，线圈和离散量是开、关
	Time   string `json:"time"`   // 读到的时间，带时区
	CostMs int64  `json:"costMs"` // 这次读用了几毫秒
}

// link 是和从站通信要用的东西：Modbus 客户端、怎么连、怎么关、设从站地址的办法、地址的说明。
type link struct {
	client  modbus.Client
	connect func() error
	handler interface{ Close() error }
	slave   func(unit uint8)
	where   string
}

// newLink 按传输方式建一个客户端，不连接。
func newLink(cfg Config) (*link, error) {
	timeout := cfg.Timeout
	if timeout <= 0 {
		timeout = defaultTimeout
	}
	switch cfg.Mode {
	case ModeRTU:
		h := modbus.NewRTUClientHandler(strings.TrimSpace(cfg.RtuAddress))
		h.BaudRate = cfg.BaudRate
		h.DataBits = cfg.DataBits
		h.Parity = cfg.Parity
		h.StopBits = cfg.StopBits
		if h.BaudRate <= 0 {
			h.BaudRate = DefaultRtuBaud
		}
		if h.DataBits <= 0 {
			h.DataBits = 8
		}
		if strings.TrimSpace(h.Parity) == "" {
			h.Parity = "N"
		}
		if h.StopBits <= 0 {
			h.StopBits = 1
		}
		h.Timeout = timeout // 串口读的超时：从站不应答时到这个时间就返回超时，不会一直等
		return &link{
			client: modbus.NewClient(h), connect: h.Connect, handler: h,
			slave: func(unit uint8) { h.SlaveId = unit },
			where: fmt.Sprintf("%s %d %d%s%d", h.Address, h.BaudRate, h.DataBits, h.Parity, h.StopBits),
		}, nil
	default:
		addr, err := ParseAddress(cfg.Address)
		if err != nil {
			return nil, err
		}
		h := modbus.NewTCPClientHandler(addr)
		h.Timeout = timeout
		return &link{
			client: modbus.NewClient(h), connect: h.Connect, handler: h,
			slave: func(unit uint8) { h.SlaveId = unit },
			where: addr,
		}, nil
	}
}

// read 读一个采集点。调用方负责串行化（Modbus 一次只能有一个请求在途）。
func (l *link) read(p Point) ([]any, error) {
	l.slave(p.Unit)
	var raw []byte
	var err error
	n := countOf(p)
	switch p.Table {
	case TableCoil:
		raw, err = l.client.ReadCoils(p.Address, n)
	case TableDiscrete:
		raw, err = l.client.ReadDiscreteInputs(p.Address, n)
	case TableInput:
		raw, err = l.client.ReadInputRegisters(p.Address, regsOf(p))
	default:
		raw, err = l.client.ReadHoldingRegisters(p.Address, regsOf(p))
	}
	if err != nil {
		return nil, err
	}
	if p.Table == TableCoil || p.Table == TableDiscrete {
		return decodeBits(raw, n), nil
	}
	return decodeRegisters(raw, p.Type, n), nil
}

// decodeBits 把线圈、离散量的应答解成布尔值：一个字节 8 个，低位在前。
func decodeBits(raw []byte, n uint16) []any {
	out := make([]any, 0, n)
	for i := uint16(0); i < n; i++ {
		v := false
		if int(i/8) < len(raw) {
			v = raw[i/8]&(1<<(i%8)) != 0
		}
		out = append(out, v)
	}
	return out
}

// decodeRegisters 把寄存器的应答按类型解成数值：两个字节一个寄存器，高字节在前；32 位的值高字在前。
func decodeRegisters(raw []byte, typ string, n uint16) []any {
	regs := make([]uint16, len(raw)/2)
	for i := range regs {
		regs[i] = uint16(raw[2*i])<<8 | uint16(raw[2*i+1])
	}
	out := make([]any, 0, n)
	for i := uint16(0); i < n; i++ {
		switch typ {
		case "s16":
			if int(i) < len(regs) {
				out = append(out, int16(regs[i]))
			}
		case "u32":
			if int(i*2+1) < len(regs) {
				out = append(out, uint32(regs[i*2])<<16|uint32(regs[i*2+1]))
			}
		case "s32":
			if int(i*2+1) < len(regs) {
				out = append(out, int32(regs[i*2])<<16|int32(regs[i*2+1]))
			}
		case "f32":
			if int(i*2+1) < len(regs) {
				out = append(out, float32of(uint32(regs[i*2])<<16|uint32(regs[i*2+1])))
			}
		default:
			if int(i) < len(regs) {
				out = append(out, regs[i])
			}
		}
	}
	return out
}

// session 是一条打开着的 Modbus 连接。
type session struct {
	cfg  Config
	ev   adapter.Events
	link *link

	done      chan struct{}
	closeOnce sync.Once
	wg        sync.WaitGroup

	mu        sync.Mutex        // Modbus 一次只能有一个请求在途：轮询和写入都排这把锁
	down      bool              // 现在是不是连不上从站
	connFails int               // 连着失败了几个请求，中间没有成功的
	failing   map[string]string // 此刻读不出来的采集点和各自的原因
	lastSig   string            // 上一次报给上层的原因汇总，没变就不重复报
}

var _ adapter.Session = (*session)(nil)
var _ adapter.Reporter = (*session)(nil)
var _ adapter.Seeder = (*session)(nil)

// Dial 连上从站并开始按采集点轮询。ctx 控制整条连接的寿命，取消它会关掉连接；ev 是事件回调。
// 连接的时候先读第一个采集点确认连得上，读不到直接返回错误；之后断线会自动重连（下一次请求时重新建连），直到 ctx 取消。
func Dial(ctx context.Context, cfg Config, ev adapter.Events) (adapter.Session, error) {
	if cfg.Mode == "" {
		cfg.Mode = ModeTCP
	}
	if err := Check(cfg, true); err != nil {
		return nil, err
	}
	l, err := newLink(cfg)
	if err != nil {
		return nil, err
	}
	s := &session{cfg: cfg, ev: ev, link: l, done: make(chan struct{})}
	if _, err := l.read(cfg.Points[0]); err != nil {
		_ = l.handler.Close()
		// 原因直接交出去，上层会自己加上“连接失败”几个字
		return nil, connectError(cfg, err)
	}
	for _, p := range cfg.Points {
		s.wg.Add(1)
		go s.poll(ctx, p)
	}
	ev.OnUp()
	return s, nil
}

// poll 按间隔读一个采集点，每读到一组就交给上层。
func (s *session) poll(ctx context.Context, p Point) {
	defer s.wg.Done()
	// 各个点错开起点，不要都挤在同一毫秒发出请求
	stagger := time.Duration(p.Address%100) * 10 * time.Millisecond
	ticker := time.NewTicker(intervalOf(p))
	defer ticker.Stop()
	timer := time.NewTimer(stagger)
	defer timer.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-s.done:
			return
		case <-timer.C:
		case <-ticker.C:
		}
		start := time.Now()
		key := TopicAddr(p.Unit, p.Table, p.Address)
		s.mu.Lock()
		values, err := s.link.read(p)
		if err != nil {
			s.failed(err, key)
			s.mu.Unlock()
			continue
		}
		s.recovered(key)
		s.mu.Unlock()
		body, _ := json.Marshal(reading{Name: p.Name, Values: values, Time: start.Format(time.RFC3339Nano), CostMs: time.Since(start).Milliseconds()})
		s.ev.OnMessage(&core.Envelope{Addr: TopicAddr(p.Unit, p.Table, p.Address), Payload: body, RecvAt: time.Now()})
	}
}

// failed 处理一次失败的请求。key 是读不出来的采集点，写入失败时为空。
// 失败分三种：从站返回异常码、等不到应答（超时）都说明到从站的连接是通的，只是这个从站或这个采集点有问题，记到它的名下就行；
// 别的原因（断开、拒绝连接）多半是连接坏了，关掉它，下一次请求时重新建连，连着几个都失败才算连不上。
// 调用方要已经拿着请求锁。
func (s *session) failed(err error, key string) {
	if !isException(err) && !isTimeout(err) {
		_ = s.link.handler.Close()
		s.connFails++
		if !s.down && s.connFails >= downAfter {
			// 一个请求失败不算断线（也许只是这一个从站没开）；连着几个都失败、中间没有一个成功的，才算连不上了
			s.down = true
			if s.ev.OnDown != nil {
				s.ev.OnDown(errors.New(explainAs(s.cfg.Mode == ModeRTU, err).Error()))
			}
		}
	}
	if key != "" {
		if s.failing == nil {
			s.failing = make(map[string]string)
		}
		s.failing[key] = explainAs(s.cfg.Mode == ModeRTU, err).Error()
	}
	s.report()
}

// recovered 在一次成功的请求之后清掉失败计数和这个采集点的失败记录；之前算断线的，现在告诉上层连上了。
// 调用方要已经拿着请求锁。
func (s *session) recovered(key string) {
	delete(s.failing, key)
	s.connFails = 0
	if s.down {
		s.down = false
		s.ev.OnUp()
	}
	s.report()
}

// report 把此刻读不出来的采集点和原因汇总成一句话，和上次报过的不一样才告诉上层；全都好了时发一条空的，把提示清掉。
// 这样连续失败不刷屏，原因变了或者恢复了才说一声。调用方要已经拿着请求锁。
func (s *session) report() {
	keys := make([]string, 0, len(s.failing))
	for k := range s.failing {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	parts := make([]string, 0, len(keys))
	for _, k := range keys {
		parts = append(parts, strings.TrimPrefix(k, topicPrefix)+"："+s.failing[k])
	}
	sig := strings.Join(parts, "；")
	if len(sig) > 600 {
		sig = sig[:600] + "…"
	}
	if sig == s.lastSig {
		return
	}
	s.lastSig = sig
	if s.ev.OnError != nil {
		s.ev.OnError(errors.New(sig))
	}
}

// Seeds 返回每个采集点的地址，让它们在没有数据时也出现在主题树上。
func (s *session) Seeds() []string {
	out := make([]string, 0, len(s.cfg.Points))
	for _, p := range s.cfg.Points {
		out = append(out, TopicAddr(p.Unit, p.Table, p.Address))
	}
	sort.Strings(out)
	return out
}

// Subscribe Modbus 的采集点在连接的设置里选，连上之后不能加减。
func (s *session) Subscribe(string, byte) error {
	return errors.New("Modbus 的采集点在连接的设置里选，改了之后重新连接")
}

// Unsubscribe Modbus 的采集点在连接的设置里选，见 Subscribe。
func (s *session) Unsubscribe(string) error {
	return errors.New("Modbus 的采集点在连接的设置里选，改了之后重新连接")
}

// Close 停止轮询并关掉连接。可以重复调用。
func (s *session) Close() error {
	s.closeOnce.Do(func() {
		close(s.done)
		s.wg.Wait()
		s.mu.Lock()
		_ = s.link.handler.Close()
		s.mu.Unlock()
	})
	return nil
}

// Status 返回这条连接的信息。
func (s *session) Status() adapter.Status {
	return adapter.Status{ClientID: "modbus", RemoteAddr: s.link.where}
}
