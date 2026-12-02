package serial

import (
	"context"
	"fmt"
	"strings"
	"time"

	"go.bug.st/serial"

	"github.com/wangli-dev/MsgClient/internal/adapter"
)

// Probe 做一次只读的连接测试：检查参数 → 列出串口 → 打开串口，做完就关，不往串口里写任何数据。
// 打开串口会让 DTR、RTS 这几根控制线动一下，有些设备（例如 Arduino 一类的板子）会因此复位，这是打开串口本身带来的。
func Probe(parent context.Context, cfg Config) adapter.ProbeReport {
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
	// 打开串口本身没有可以中途取消的办法（系统调用很快就返回），只在开始前看一眼测试是不是已经被取消了
	if parent.Err() != nil {
		rep.OK = false
		rep.Message = "测试已取消"
		return finish()
	}

	cfg.Port = strings.TrimSpace(cfg.Port)
	if err := Check(cfg); err != nil {
		rep.OK = false
		rep.Message = err.Error()
		return finish()
	}
	if !done("列出串口", func() (string, error) {
		ports := Ports()
		detail := fmt.Sprintf("看到 %d 个串口", len(ports))
		if len(ports) > 0 && len(ports) <= 12 {
			detail += "：" + strings.Join(ports, "、")
		}
		seen := false
		for _, p := range ports {
			if strings.EqualFold(p, cfg.Port) {
				seen = true
			}
		}
		if !seen {
			// 列表里没有不算失败：有些 USB 转串口、虚拟串口列不出来
			detail += fmt.Sprintf("；要打开的 %s 不在列表里（有些虚拟串口列不出来），照样试一下", cfg.Port)
		}
		return detail, nil
	}) {
		return finish()
	}
	done("打开串口", func() (string, error) {
		port, err := serial.Open(cfg.Port, mode(cfg))
		if err != nil {
			return "", openError(cfg.Port, err)
		}
		defer port.Close()
		return Describe(cfg), nil
	})
	return finish()
}
