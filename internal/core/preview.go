package core

import (
	"bytes"
	"encoding/hex"
	"strings"
	"unicode/utf8"
)

const (
	PreviewRunes   = 240 // 文本缩略内容最多保留的字符数。消息列表一行里显示多少由设置决定，这里留够用就行
	previewHexByte = 16  // 二进制缩略内容最多保留的字节数
	sniffLen       = 512 // 判断是否为二进制时最多检查的开头字节数
)

// IsBinary 判断载荷是否应按二进制对待：含有 NUL 字节，或者控制字符占比超过两成。
// 只检查开头一小段，避免在大消息上花时间。
func IsBinary(p []byte) bool {
	n := len(p)
	if n > sniffLen {
		n = sniffLen
	}
	ctrl := 0
	for i := 0; i < n; i++ {
		c := p[i]
		if c == 0 {
			return true
		}
		if c < 0x20 && c != '\t' && c != '\n' && c != '\r' {
			ctrl++
		}
	}
	return n > 0 && ctrl*10 > n*2
}

// summarize 一次判断载荷是否为二进制，同时得到缩略内容和格式，是接入管道里每条消息都要走的路径。
func summarize(p []byte) (preview, format string) {
	if len(p) == 0 {
		return "", "text"
	}
	if IsBinary(p) {
		n := len(p)
		if n > previewHexByte {
			n = previewHexByte
		}
		return hex.EncodeToString(p[:n]), "binary"
	}
	return previewText(p), formatOf(p)
}

// Preview 生成一行缩略内容，供主题树和消息列表显示。
// 文本按字符截断，不会切断多字节字符，换行换成空格；二进制显示前若干字节的十六进制。
// 参数 p 是载荷的原始字节，返回值可以直接显示。
func Preview(p []byte) string {
	preview, _ := summarize(p)
	return preview
}

// previewText 生成文本载荷的缩略内容，调用方已经确认载荷不是二进制。
func previewText(p []byte) string {
	if len(p) == 0 {
		return ""
	}
	var b strings.Builder
	// 预留按载荷实际的长度来，上限才是 240 个字符可能占的字节数。
	// 以前一律预留 240×4=960 字节：Builder 的缓冲区会被返回的字符串一直引用着，
	// 一条几十字节的消息也要占掉 960 字节。大量消息时这一项占了堆的四成
	// （2026-12-11 pprof 实测：16 万条消息的缩略内容占 102MB，见设计文档 43.4）。
	n := len(p)
	if n > PreviewRunes*utf8.UTFMax {
		n = PreviewRunes * utf8.UTFMax
	}
	b.Grow(n)
	for i, count := 0, 0; i < len(p) && count < PreviewRunes; count++ {
		r, size := utf8.DecodeRune(p[i:])
		if r == utf8.RuneError && size == 1 {
			// 非法的单个字节，用替换符占位后继续
			b.WriteRune(utf8.RuneError)
			i++
			continue
		}
		if r == '\n' || r == '\r' || r == '\t' {
			r = ' '
		}
		b.WriteRune(r)
		i += size
	}
	return b.String()
}

// Format 粗略判断载荷的格式，返回 json、xml、text、binary 之一。
// 只看开头和字节特征，代价很低；是否为合法 JSON 由界面在格式化时确认。
// 参数 p 是载荷的原始字节。
func Format(p []byte) string {
	if len(p) == 0 {
		return "text"
	}
	if IsBinary(p) {
		return "binary"
	}
	return formatOf(p)
}

// formatOf 判断文本载荷是 JSON、XML 还是普通文本，调用方已经确认载荷不是二进制。
func formatOf(p []byte) string {
	t := bytes.TrimLeft(p, " \t\r\n")
	if len(t) == 0 {
		return "text"
	}
	switch t[0] {
	case '{', '[':
		return "json"
	case '<':
		return "xml"
	}
	return "text"
}
