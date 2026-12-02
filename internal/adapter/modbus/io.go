package modbus

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"strconv"
	"strings"
	"time"

	"github.com/goburrow/modbus"

	"github.com/wangli-dev/MsgClient/internal/adapter"
)

// opError 是带中文说明的 Modbus 错误。
type opError struct {
	msg string
	err error // 底层的错误
}

func (e *opError) Error() string { return e.msg }
func (e *opError) Unwrap() error { return e.err }

// isException 判断错误是不是从站返回的异常应答（连接是通的，只是从站拒绝了这次请求）。
func isException(err error) bool {
	var me *modbus.ModbusError
	return errors.As(err, &me)
}

// isTimeout 判断错误是不是等不到应答（连接没有断，只是这个从站没有回话）。
func isTimeout(err error) bool {
	return strings.Contains(strings.ToLower(err.Error()), "timeout")
}

// explainAs 把 Modbus 库的错误翻译成中文，同时保留底层错误。rtu 为真表示走的是串口，等不到应答时按串口的排查思路来说。
func explainAs(rtu bool, err error) error {
	var me *modbus.ModbusError
	if errors.As(err, &me) {
		names := map[byte]string{
			1: "非法的功能码", 2: "非法的数据地址", 3: "非法的数据值", 4: "从站设备故障",
			5: "已确认，处理需要时间", 6: "从站设备忙", 8: "存储奇偶校验错", 10: "网关路径不可用", 11: "网关目标设备没有应答",
		}
		name := names[me.ExceptionCode]
		if name == "" {
			name = "协议里没有说明的异常"
		}
		return &opError{msg: fmt.Sprintf("从站返回了异常码 %d（%s）", me.ExceptionCode, name), err: err}
	}
	msg := strings.ToLower(err.Error())
	text := ""
	switch {
	case strings.Contains(msg, "timeout"):
		if rtu {
			text = "等待从站应答超时：核对从站地址、波特率这些串口参数和接线"
		} else {
			text = "等待从站应答超时：核对这个从站在不在线、从站地址和要读的地址范围对不对"
		}
	case strings.Contains(msg, "refused"):
		text = "对方拒绝了连接：核对地址和端口，确认从站的 Modbus 服务已经启动"
	case strings.Contains(msg, "broken pipe"), strings.Contains(msg, "reset"), strings.Contains(msg, "eof"):
		text = "连接被断开了，正在自动重连"
	case strings.Contains(msg, "no such host"):
		text = "主机名解析不出来，核对地址"
	}
	if text != "" {
		return &opError{msg: text, err: err}
	}
	return &opError{msg: fmt.Sprintf("和从站通信失败：%v", err), err: err}
}

// float32of 把 32 位的位表示还原成浮点数。
func float32of(bits uint32) float32 { return math.Float32frombits(bits) }

// Publish 往从站里写数据，等到从站应答才返回。发出去的这条由上层记在同一个地址下，这里不交给 OnMessage。
// msg.Addr 写成 modbus/<从站>/<表>/<地址>；线圈写单个用功能码 5、多个用 15，保持寄存器写单个用 6、多个用 16。
// 输入寄存器和离散输入是只读的。写入和轮询共用一把锁，不会撞车。
func (s *session) Publish(msg adapter.Outgoing) error {
	unit, table, address, err := ParseTopic(msg.Addr)
	if err != nil {
		return err
	}
	values, err := parseWrite(msg.Payload)
	if err != nil {
		return err
	}
	var do func() error
	switch table {
	case TableCoil:
		bits, err := toBits(values)
		if err != nil {
			return err
		}
		if len(bits) > maxCoilWrite {
			return fmt.Errorf("一次最多写 %d 个线圈", maxCoilWrite)
		}
		do = func() error {
			if len(bits) == 1 {
				_, err := s.link.client.WriteSingleCoil(address, boolWord(bits[0]))
				return err
			}
			_, err := s.link.client.WriteMultipleCoils(address, uint16(len(bits)), packBits(bits))
			return err
		}
	case TableHolding:
		regs, err := toRegisters(values)
		if err != nil {
			return err
		}
		if len(regs) > maxRegisterWrite {
			return fmt.Errorf("一次最多写 %d 个寄存器", maxRegisterWrite)
		}
		do = func() error {
			if len(regs) == 1 {
				_, err := s.link.client.WriteSingleRegister(address, regs[0])
				return err
			}
			_, err := s.link.client.WriteMultipleRegisters(address, uint16(len(regs)), packRegisters(regs))
			return err
		}
	default:
		return fmt.Errorf("%s 是只读的，不能写；要写请用 holding（保持寄存器）或 coil（线圈）", tableName(table))
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.link.slave(unit)
	if err := do(); err != nil {
		// 写失败的原因返回给调用方；这里只负责连接坏了的话关掉它，以及连接断了、又恢复了的时候告诉上层
		s.failed(err, "")
		return explainAs(s.cfg.Mode == ModeRTU, err)
	}
	s.recovered("")
	return nil
}

// connectError 把建连阶段的错误翻译成中文：RTU 打不开串口时，串口库给的是系统调用的原文。
func connectError(cfg Config, err error) error {
	if cfg.Mode == ModeRTU {
		msg := strings.ToLower(err.Error())
		name := strings.TrimSpace(cfg.RtuAddress)
		switch {
		case strings.Contains(msg, "cannot find the file"), strings.Contains(msg, "no such file"), strings.Contains(msg, "not found"):
			return &opError{msg: fmt.Sprintf("找不到串口 %s，拔插一下数据线，或者核对串口名", name), err: err}
		case strings.Contains(msg, "access is denied"), strings.Contains(msg, "permission"):
			return &opError{msg: fmt.Sprintf("串口 %s 被别的程序占着，或者没有权限打开", name), err: err}
		}
	}
	return explainAs(cfg.Mode == ModeRTU, err)
}

// Probe 做一次只读的连接测试：解析地址 → 连接从站 → 读第一个采集点，不写任何数据。
func Probe(parent context.Context, cfg Config) adapter.ProbeReport {
	ctx, cancel := context.WithTimeout(parent, opTimeout)
	defer cancel()
	start := time.Now()
	rep := adapter.ProbeReport{OK: true}
	// done 执行一步并记录结果，返回是否成功
	done := func(name string, fn func() (string, error)) bool {
		t := time.Now()
		detail, err := fn()
		st := adapter.ProbeStep{Name: name, Millis: time.Since(t).Milliseconds(), Detail: detail}
		if err != nil {
			st.Err = err.Error()
			rep.OK = false
			rep.Message = fmt.Sprintf("%s失败：%v", name, err)
		} else {
			st.OK = true
		}
		rep.Steps = append(rep.Steps, st)
		return err == nil
	}
	finish := func() adapter.ProbeReport {
		rep.Millis = time.Since(start).Milliseconds()
		return rep
	}

	if cfg.Mode == "" {
		cfg.Mode = ModeTCP
	}
	var l *link
	if !done("解析地址", func() (string, error) {
		if err := Check(cfg, false); err != nil {
			return "", err
		}
		var err error
		if l, err = newLink(cfg); err != nil {
			return "", err
		}
		return l.where, nil
	}) {
		return finish()
	}
	defer l.handler.Close()
	if !done("连接从站", func() (string, error) {
		if err := ctx.Err(); err != nil {
			return "", errors.New("测试已取消或者超时")
		}
		if err := l.connect(); err != nil {
			return "", connectError(cfg, err)
		}
		return l.where, nil
	}) {
		return finish()
	}
	if len(cfg.Points) > 0 {
		p := cfg.Points[0]
		what := TopicAddr(p.Unit, p.Table, p.Address)
		if p.Name != "" {
			what += "（" + p.Name + "）"
		}
		done("读取采集点 "+what, func() (string, error) {
			values, err := l.read(p)
			if err != nil {
				return "", explainAs(cfg.Mode == ModeRTU, err)
			}
			return "读到 " + valuesText(values), nil
		})
	}
	return finish()
}

// valuesText 把一组值写成一句话，最多列前 8 个。
func valuesText(values []any) string {
	n := len(values)
	if n > 8 {
		values = values[:8]
	}
	parts := make([]string, 0, len(values))
	for _, v := range values {
		parts = append(parts, fmt.Sprint(v))
	}
	text := strings.Join(parts, "、")
	if n > 8 {
		text += fmt.Sprintf(" 等 %d 个", n)
	}
	return text
}

// tableName 是表给人看的叫法。
func tableName(table string) string {
	switch table {
	case TableInput:
		return "输入寄存器"
	case TableDiscrete:
		return "离散输入"
	case TableCoil:
		return "线圈"
	}
	return "保持寄存器"
}

// parseWrite 解析写入的内容：{"value":1234} 是一个值，{"values":[1,2,3]} 是多个值。
func parseWrite(payload []byte) ([]json.RawMessage, error) {
	var body struct {
		Value  json.RawMessage   `json:"value"`
		Values []json.RawMessage `json:"values"`
	}
	if err := json.Unmarshal(payload, &body); err != nil || (len(body.Value) == 0 && len(body.Values) == 0) {
		return nil, errors.New("写入的内容要写成 JSON：{\"value\":1234} 写一个值，或者 {\"values\":[1,2,3]} 写多个值")
	}
	if len(body.Values) > 0 {
		return body.Values, nil
	}
	return []json.RawMessage{body.Value}, nil
}

// toBits 把要写的值解成开、关。
func toBits(values []json.RawMessage) ([]bool, error) {
	out := make([]bool, 0, len(values))
	for _, raw := range values {
		var b bool
		if json.Unmarshal(raw, &b) == nil {
			out = append(out, b)
			continue
		}
		var n float64
		if json.Unmarshal(raw, &n) == nil {
			out = append(out, n != 0)
			continue
		}
		var s string
		if json.Unmarshal(raw, &s) == nil {
			switch strings.ToLower(strings.TrimSpace(s)) {
			case "true", "1", "on", "开":
				out = append(out, true)
				continue
			case "false", "0", "off", "关", "":
				out = append(out, false)
				continue
			}
		}
		return nil, errors.New("线圈的值只能写成 true、false、1、0")
	}
	return out, nil
}

// toRegisters 把要写的值解成 16 位的寄存器：整数按无符号 16 位写，负数按补码写。
func toRegisters(values []json.RawMessage) ([]uint16, error) {
	out := make([]uint16, 0, len(values))
	for _, raw := range values {
		var n float64
		if json.Unmarshal(raw, &n) == nil {
			if n != math.Trunc(n) || n < -32768 || n > 65535 {
				return nil, errors.New("寄存器的值只能是 −32768 到 65535 的整数")
			}
			out = append(out, uint16(int32(n)))
			continue
		}
		var b bool
		if json.Unmarshal(raw, &b) == nil {
			if b {
				out = append(out, 1)
			} else {
				out = append(out, 0)
			}
			continue
		}
		var s string
		if json.Unmarshal(raw, &s) == nil {
			if n, err := strconv.ParseInt(strings.TrimSpace(s), 0, 32); err == nil && n >= -32768 && n <= 65535 {
				out = append(out, uint16(int32(n)))
				continue
			}
		}
		return nil, errors.New("寄存器的值只能是 −32768 到 65535 的整数")
	}
	return out, nil
}

// boolWord 是写单个线圈时用的值：协议规定 0xFF00 是开、0x0000 是关。
func boolWord(on bool) uint16 {
	if on {
		return 0xFF00
	}
	return 0
}

// packBits 把一组开、关压成字节：一个字节 8 个，低位在前。
func packBits(bits []bool) []byte {
	out := make([]byte, (len(bits)+7)/8)
	for i, b := range bits {
		if b {
			out[i/8] |= 1 << (i % 8)
		}
	}
	return out
}

// packRegisters 把一组寄存器压成字节：高字节在前。
func packRegisters(regs []uint16) []byte {
	out := make([]byte, 0, len(regs)*2)
	for _, r := range regs {
		out = append(out, byte(r>>8), byte(r))
	}
	return out
}
