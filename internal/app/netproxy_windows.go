//go:build windows

package app

import (
	"syscall"
	"unsafe"
)

// systemProxy 读系统设置里的代理服务器（控制面板 → Internet 选项 → 连接 → 局域网设置），返回服务器地址和
// “不使用代理的服务器”那一串，没设置时都是空串。地址怎么解释见 netproxy.go 的 systemProxyFunc。
// 只认“为 LAN 使用代理服务器”这一项；用自动配置脚本（PAC）的读不出来，按没有代理算。
func systemProxy() (server, bypass string) {
	const key = `SOFTWARE\Microsoft\Windows\CurrentVersion\Internet Settings`
	var k syscall.Handle
	if err := syscall.RegOpenKeyEx(syscall.HKEY_CURRENT_USER, syscall.StringToUTF16Ptr(key), 0, syscall.KEY_READ, &k); err != nil {
		return "", ""
	}
	defer syscall.RegCloseKey(k)
	if on, _ := regDWORD(k, "ProxyEnable"); on == 0 {
		return "", ""
	}
	server, _ = regString(k, "ProxyServer")
	bypass, _ = regString(k, "ProxyOverride")
	return server, bypass
}

// regString 读注册表里的一项字符串，读不到时返回空串和 false。
func regString(k syscall.Handle, name string) (string, bool) {
	var buf [2048]uint16
	size := uint32(len(buf) * 2)
	if err := syscall.RegQueryValueEx(k, syscall.StringToUTF16Ptr(name), nil, nil, (*byte)(unsafe.Pointer(&buf[0])), &size); err != nil {
		return "", false
	}
	return syscall.UTF16ToString(buf[:size/2]), true
}

// regDWORD 读注册表里的一项 32 位整数，读不到时返回 0 和 false。
func regDWORD(k syscall.Handle, name string) (uint32, bool) {
	var value uint32
	size := uint32(4)
	if err := syscall.RegQueryValueEx(k, syscall.StringToUTF16Ptr(name), nil, nil, (*byte)(unsafe.Pointer(&value)), &size); err != nil {
		return 0, false
	}
	return value, true
}
