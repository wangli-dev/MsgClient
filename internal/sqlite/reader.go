// Package sqlite 是一个只读的最小 SQLite 数据库读取器，用来读别的程序（例如 MQTTX）存在本地数据库里的配置。
//
// 只做一件事：按行号顺序把一张表的每一行读出来。不解 SQL、不建索引、不写任何东西，也不带第三方依赖，
// 免得为一个导入功能把程序的体积撑大。文件以只读方式打开，正被别的程序用着的数据库也能读；
// 预写日志（WAL）里已经提交、还没并回主文件的那部分也会读进来，所以看到的是此刻最新的数据。
// 格式依据是 SQLite 官方的文件格式说明（https://www.sqlite.org/fileformat2.html）。
package sqlite

import (
	"bytes"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"math"
	"os"
	"strconv"
	"strings"
	"unicode/utf16"
)

const (
	pageTypeInterior = 0x05 // 表的中间层页：下面还有页
	pageTypeLeaf     = 0x0d // 表的末层页：行在这里
	magicWALLe       = 0x377f0682
	magicWALBe       = 0x377f0683
)

// ErrNotDatabase 表示这个文件不是 SQLite 的数据库文件，或者读不了。
var ErrNotDatabase = errors.New("这个文件不是 SQLite 数据库")

// DB 是一个打开着的数据库，只读。
type DB struct {
	f        *os.File
	pageSize int
	usable   int            // 一页里实际能用的字节数（扣掉保留区）
	enc      byte           // 文本的编码：1 是 UTF-8，2、3 是 UTF-16
	pages    int            // 主文件的页数
	wal      map[int][]byte // 预写日志里各页的最新内容，读页时优先用它
	schema   []byte         // 第 1 页，系统表所在的页，反复要用，留一份
}

// Open 以只读方式打开 path 上的数据库。同目录下有预写日志文件时一并读进来。
func Open(path string) (*DB, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	hdr := make([]byte, 100)
	if _, err := io.ReadFull(f, hdr); err != nil || !bytes.Equal(hdr[:16], []byte("SQLite format 3\x00")) {
		f.Close()
		return nil, ErrNotDatabase
	}
	ps := int(binary.BigEndian.Uint16(hdr[16:18]))
	if ps == 1 {
		ps = 65536
	}
	// 页大小只能是 512 到 65536 之间的 2 的整数次方
	if ps < 512 || ps > 65536 || ps&(ps-1) != 0 {
		f.Close()
		return nil, ErrNotDatabase
	}
	st, err := f.Stat()
	if err != nil {
		f.Close()
		return nil, err
	}
	db := &DB{
		f: f, pageSize: ps, usable: ps - int(hdr[20]), enc: hdr[56],
		pages: int(st.Size()) / ps, wal: make(map[int][]byte),
	}
	// 头里第 18、19 字节是文件的读写格式：2 表示用了预写日志
	if hdr[18] == 2 || hdr[19] == 2 {
		db.loadWAL(path + "-wal")
	}
	// 系统表在第 1 页。数据库只读，它的结构在打开期间不会变，这一页留一份省得反复读
	db.schema = make([]byte, ps)
	if d, ok := db.wal[1]; ok {
		copy(db.schema, d)
	} else if _, err := f.ReadAt(db.schema, 0); err != nil {
		f.Close()
		return nil, fmt.Errorf("读取数据库文件失败: %w", err)
	}
	return db, nil
}

// Close 关闭数据库。
func (db *DB) Close() error {
	return db.f.Close()
}

// loadWAL 读入预写日志里已经提交的那部分。日志坏了一半（例如写到一半断电）时只认前面完好的那些帧。
func (db *DB) loadWAL(path string) {
	raw, err := os.ReadFile(path)
	if err != nil || len(raw) < 32 {
		return
	}
	magic := binary.BigEndian.Uint32(raw[0:4])
	if magic != magicWALLe && magic != magicWALBe {
		return
	}
	big := magic == magicWALBe
	if int(binary.BigEndian.Uint32(raw[8:12])) != db.pageSize {
		return
	}
	salt1, salt2 := raw[16:20], raw[20:24]
	// 每一帧都带着截至它的累计校验和，一环扣一环：哪一环对不上，它和它后面的都不可信
	s0, s1 := walChecksum(raw[:24], 0, 0, big)
	if s0 != binary.BigEndian.Uint32(raw[24:28]) || s1 != binary.BigEndian.Uint32(raw[28:32]) {
		return
	}
	frame := 24 + db.pageSize
	pending := make(map[int][]byte)
	for off := 32; off+frame <= len(raw); off += frame {
		h := raw[off : off+24]
		if !bytes.Equal(h[8:12], salt1) || !bytes.Equal(h[12:16], salt2) {
			break
		}
		s0, s1 = walChecksum(h[:8], s0, s1, big)
		s0, s1 = walChecksum(raw[off+24:off+frame], s0, s1, big)
		if s0 != binary.BigEndian.Uint32(h[16:20]) || s1 != binary.BigEndian.Uint32(h[20:24]) {
			break
		}
		pending[int(binary.BigEndian.Uint32(h[0:4]))] = raw[off+24 : off+frame]
		// 这一帧是一次提交的最后一帧（里面带着提交后数据库的页数）：它前面的各帧到这时才算数
		if commit := binary.BigEndian.Uint32(h[4:8]); commit > 0 {
			for p, data := range pending {
				db.wal[p] = data
			}
			db.pages = int(commit)
			clear(pending)
		}
	}
}

// walChecksum 是预写日志用的累计校验和。big 为真时按大端的 32 位字算，否则按小端。
func walChecksum(b []byte, s0, s1 uint32, big bool) (uint32, uint32) {
	for i := 0; i+8 <= len(b); i += 8 {
		var x0, x1 uint32
		if big {
			x0, x1 = binary.BigEndian.Uint32(b[i:]), binary.BigEndian.Uint32(b[i+4:])
		} else {
			x0, x1 = binary.LittleEndian.Uint32(b[i:]), binary.LittleEndian.Uint32(b[i+4:])
		}
		s0 += x0 + s1
		s1 += x1 + s0
	}
	return s0, s1
}

// page 取第 n 页的内容（下标从 1 起），预写日志里有的以它为准。第 1 页是打开时读好的那一份。
func (db *DB) page(n int) ([]byte, error) {
	if n == 1 {
		return db.schema, nil
	}
	if n < 1 || n > db.pages {
		return nil, fmt.Errorf("第 %d 页超出了文件的范围", n)
	}
	if d, ok := db.wal[n]; ok {
		return d, nil
	}
	buf := make([]byte, db.pageSize)
	if _, err := db.f.ReadAt(buf, int64(n-1)*int64(db.pageSize)); err != nil {
		return nil, fmt.Errorf("读取数据库文件失败: %w", err)
	}
	return buf, nil
}

// Columns 返回一张表各列的名字，按建表时的顺序。表不存在时返回错误。
func (db *DB) Columns(table string) ([]string, error) {
	_, cols, _, err := db.table(table)
	if err != nil {
		return nil, err
	}
	return cols, nil
}

// table 在系统表里找出一张表的根页页号、各列的名字，以及哪一列的值就是行号。表名不分大小写。
// alias 是“值等于行号”的那一列的下标，没有时是 -1：建表时写成 INTEGER PRIMARY KEY 的列，记录里存的是空，真正的值是行号。
func (db *DB) table(name string) (root int, cols []string, alias int, err error) {
	found := false
	_, err = db.walk(1, func(_ int64, record []byte) bool {
		values, e := decodeRecord(record, db.enc)
		// 系统表的列依次是：类型、名字、所属表、根页、建表语句
		if e != nil || len(values) < 5 || Text(values[0]) != "table" || !strings.EqualFold(Text(values[1]), name) {
			return true
		}
		found = true
		root = int(intOf(values[3]))
		cols, alias = parseColumns(Text(values[4]))
		return false
	})
	if err != nil {
		return 0, nil, -1, err
	}
	if !found || root == 0 {
		return 0, nil, -1, fmt.Errorf("数据库里没有 %s 这张表", name)
	}
	return root, cols, alias, nil
}

// Rows 按行号从小到大依次访问一张表的每一行。cols 是这一行各列的值，顺序同 Columns：
// 值是 nil（空）、int64、float64、string 或者 []byte 中的一种，用 Text、Int、Bool 取用最省事。
// fn 返回 false 时不再往下读。表不存在时返回错误。
func (db *DB) Rows(table string, fn func(rowid int64, cols []any) bool) error {
	root, cols, alias, err := db.table(table)
	if err != nil {
		return err
	}
	_, err = db.walk(root, func(rowid int64, record []byte) bool {
		values, err := decodeRecord(record, db.enc)
		if err != nil || len(values) < len(cols) {
			// 一行坏了不影响别的行
			return true
		}
		if alias >= 0 && values[alias] == nil {
			values[alias] = rowid
		}
		return fn(rowid, values)
	})
	return err
}

// walk 按行号的顺序走完一棵表的结构树，每走到一行就调用 visit（参数是行号和这一行的记录）。
// visit 返回 false 时停下，walk 也返回 false。
func (db *DB) walk(pageNo int, visit func(rowid int64, record []byte) bool) (bool, error) {
	page, err := db.page(pageNo)
	if err != nil {
		return false, err
	}
	off := 0
	if pageNo == 1 {
		// 第 1 页的开头是数据库的文件头
		off = 100
	}
	if len(page) < off+8 {
		return false, errors.New("数据页被截断了")
	}
	kind, cells := page[off], int(binary.BigEndian.Uint16(page[off+3:]))
	if kind == pageTypeInterior || kind == pageTypeLeaf {
		return db.walkTablePage(pageNo, page, off, kind, cells, visit)
	}
	if kind == 0x02 || kind == 0x0a {
		return false, errors.New("这张表的数据存在索引里（WITHOUT ROWID 的表），这个读取器不支持")
	}
	return false, fmt.Errorf("第 %d 页的类型（%#x）不是数据页", pageNo, kind)
}

// walkTablePage 走过一个数据页。kind 是页的类型，off 是页头在页里的位置，cells 是这一页有几格。
func (db *DB) walkTablePage(pageNo int, page []byte, off int, kind byte, cells int, visit func(rowid int64, record []byte) bool) (bool, error) {
	if kind == pageTypeInterior {
		// 中间层页：每一格是一个子页的页号，页头里另有最右边那个子页，它的行号最大，排在最后
		ptrs := off + 12
		for i := 0; i < cells; i++ {
			if ptrs+i*2+2 > len(page) {
				return false, errors.New("数据页被截断了")
			}
			cell := int(binary.BigEndian.Uint16(page[ptrs+i*2:]))
			if cell+4 > len(page) {
				return false, errors.New("数据页被截断了")
			}
			more, err := db.walk(int(binary.BigEndian.Uint32(page[cell:])), visit)
			if err != nil || !more {
				return more, err
			}
		}
		return db.walk(int(binary.BigEndian.Uint32(page[off+8:])), visit)
	}
	// 末层页：每一格是一行——记录的长度、行号、记录本身
	ptrs := off + 8
	for i := 0; i < cells; i++ {
		if ptrs+i*2+2 > len(page) {
			return false, errors.New("数据页被截断了")
		}
		cell := int(binary.BigEndian.Uint16(page[ptrs+i*2:]))
		size, p := varint(page[cell:])
		rowid, p2 := varint(page[cell+p:])
		record, err := db.record(page[cell+p+p2:], int(size))
		if err != nil {
			return false, err
		}
		if !visit(rowid, record) {
			return false, nil
		}
	}
	return true, nil
}

// record 取出一个单元格里存的记录，cell 是去掉长度和行号之后的部分，size 是记录的总长度。
// 记录太长时前面一段在这个单元格里，其余的挂在后面的溢出页上，一页接一页串成一条链。
func (db *DB) record(cell []byte, size int) ([]byte, error) {
	u := db.usable
	x := u - 35
	local := size
	if size > x {
		// 这是 SQLite 定下来的分界：留在这个单元格里的字节数
		m := (u-12)*32/255 - 23
		k := m + (size-m)%(u-4)
		local = m
		if k <= x {
			local = k
		}
	}
	if len(cell) < local {
		return nil, errors.New("数据页被截断了")
	}
	out := make([]byte, 0, size)
	out = append(out, cell[:local]...)
	if size <= local {
		return out, nil
	}
	if len(cell) < local+4 {
		return nil, errors.New("数据页被截断了")
	}
	next := int(binary.BigEndian.Uint32(cell[local:]))
	for need := size - local; need > 0; {
		// 溢出页的头 4 字节是下一页的页号，后面是内容
		page, err := db.page(next)
		if err != nil {
			return nil, err
		}
		n := min(need, u-4)
		out = append(out, page[4:4+n]...)
		need -= n
		next = int(binary.BigEndian.Uint32(page))
	}
	return out, nil
}

// decodeRecord 解开一条记录：开头是各个值的类型，后面是各个值本身。
func decodeRecord(record []byte, enc byte) ([]any, error) {
	headerSize, p := varint(record)
	if headerSize <= 0 || int(headerSize) > len(record) {
		return nil, errors.New("记录的头超出了记录的范围")
	}
	var types []int64
	for p < int(headerSize) {
		t, n := varint(record[p:])
		if n == 0 {
			return nil, errors.New("记录的头认不出来")
		}
		types = append(types, t)
		p += n
	}
	out := make([]any, 0, len(types))
	for _, t := range types {
		need := 0
		switch {
		case t == 0, t == 8, t == 9:
		case t >= 1 && t <= 4:
			need = int(t)
		case t == 5:
			need = 6
		case t == 6, t == 7:
			need = 8
		case t >= 12:
			need = int((t - 12) / 2)
		default:
			return nil, fmt.Errorf("记录里有不认识的类型 %d", t)
		}
		if p+need > len(record) {
			return nil, errors.New("记录的内容不全")
		}
		body := record[p : p+need]
		p += need
		switch {
		case t == 0:
			out = append(out, nil)
		case t == 8:
			out = append(out, int64(0))
		case t == 9:
			out = append(out, int64(1))
		case t == 7:
			out = append(out, math.Float64frombits(binary.BigEndian.Uint64(body)))
		case t >= 1 && t <= 6:
			out = append(out, signedInt(body))
		case t%2 == 0:
			out = append(out, append([]byte(nil), body...))
		default:
			out = append(out, decodeText(body, enc))
		}
	}
	return out, nil
}

// decodeText 按数据库的编码把一段字节解成文字。
func decodeText(b []byte, enc byte) string {
	switch enc {
	case 2:
		return string(utf16.Decode(utf16Words(b, false)))
	case 3:
		return string(utf16.Decode(utf16Words(b, true)))
	}
	return string(b)
}

// utf16Words 把 UTF-16 的字节两两拼成码元，big 为真时按大端。
func utf16Words(b []byte, big bool) []uint16 {
	out := make([]uint16, 0, len(b)/2)
	for i := 0; i+1 < len(b); i += 2 {
		if big {
			out = append(out, uint16(b[i])<<8|uint16(b[i+1]))
		} else {
			out = append(out, uint16(b[i])|uint16(b[i+1])<<8)
		}
	}
	return out
}

// signedInt 把 1、2、3、4、6、8 个字节的大端补码解成整数。
func signedInt(b []byte) int64 {
	var v int64
	if b[0]&0x80 != 0 {
		// 负数：先按位取反当成正数读出来，再取反加一还原
		for _, c := range b {
			v = v<<8 | int64(^c)
		}
		return -v - 1
	}
	for _, c := range b {
		v = v<<8 | int64(c)
	}
	return v
}

// parseColumns 从建表语句里取出各个列的名字，只要列，表级的约束（PRIMARY KEY (a, b) 这类）不算。
// 另外找出值等于行号的那一列：建表时写成 INTEGER PRIMARY KEY 的列（写在列上，或者用表级的 PRIMARY KEY 只约束这一列），
// 它的值就是行号，记录里不另存。没有这样的列时返回 -1。
func parseColumns(sql string) ([]string, int) {
	open := strings.Index(sql, "(")
	if open < 0 {
		return nil, -1
	}
	body := sql[open+1 : strings.LastIndex(sql, ")")]
	var names, defs, keys []string
	depth, start := 0, 0
	cut := func(end int) {
		def := strings.TrimSpace(body[start:end])
		start = end + 1
		if def == "" {
			return
		}
		if !isTableConstraint(def) {
			names = append(names, firstToken(def))
			defs = append(defs, def)
		} else if strings.HasPrefix(strings.ToUpper(def), "PRIMARY KEY") {
			keys = primaryKeyColumns(def)
		}
	}
	for i := 0; i < len(body); i++ {
		switch body[i] {
		case '\'', '"', '`', '[':
			// 引号里的逗号和括号不算
			i = closeQuote(body, i)
		case '(':
			depth++
		case ')':
			depth--
		case ',':
			if depth == 0 {
				cut(i)
			}
		}
	}
	cut(len(body))
	alias := -1
	for i, def := range defs {
		if isIntegerType(def) && strings.Contains(strings.ToUpper(def), "PRIMARY KEY") {
			alias = i
		}
	}
	if alias < 0 && len(keys) == 1 {
		for i, name := range names {
			if strings.EqualFold(name, keys[0]) && isIntegerType(defs[i]) {
				alias = i
			}
		}
	}
	return names, alias
}

// primaryKeyColumns 取出表级 PRIMARY KEY 约束括号里的各个列名。
func primaryKeyColumns(def string) []string {
	open := strings.Index(def, "(")
	if open < 0 {
		return nil
	}
	var out []string
	for _, part := range strings.Split(def[open+1:strings.LastIndex(def, ")")], ",") {
		if name := firstToken(part); name != "" {
			out = append(out, name)
		}
	}
	return out
}

// isIntegerType 判断一列的类型是不是整数。SQLite 只把类型名正好是 INTEGER 的主键列当成行号的别名，这里也只认它。
// 列名带不带引号都对。
func isIntegerType(def string) bool {
	rest := ""
	switch {
	case def == "":
		return false
	case strings.ContainsRune("'\"`[", rune(def[0])):
		// 列名带引号：跳过整个带引号的部分
		rest = def[closeQuote(def, 0)+1:]
	default:
		i := strings.IndexAny(def, " \t\r\n")
		if i < 0 {
			return false
		}
		rest = def[i:]
	}
	fields := strings.Fields(rest)
	return len(fields) > 0 && strings.EqualFold(fields[0], "INTEGER")
}

// closeQuote 找到 b[i] 处引号的配对位置（那个引号自己的下标），找不到时当作到结尾。
func closeQuote(b string, i int) int {
	closing := b[i]
	if closing == '[' {
		closing = ']'
	}
	for j := i + 1; j < len(b); j++ {
		if b[j] != closing {
			continue
		}
		// 连写的两个引号表示引号本身
		if j+1 < len(b) && b[j+1] == closing && closing != ']' {
			j++
			continue
		}
		return j
	}
	return len(b) - 1
}

// isTableConstraint 判断括号里的一项是不是表级的约束（不是列）。
func isTableConstraint(def string) bool {
	switch strings.ToUpper(firstToken(def)) {
	case "PRIMARY", "UNIQUE", "CHECK", "FOREIGN", "CONSTRAINT":
		return true
	}
	return false
}

// firstToken 取出一段定义里的第一个词，也就是列名。带引号的去掉引号。
func firstToken(def string) string {
	def = strings.TrimSpace(def)
	if def == "" {
		return ""
	}
	if q := def[0]; q == '\'' || q == '"' || q == '`' || q == '[' {
		closing := string(q)
		if q == '[' {
			closing = "]"
		}
		name := def[1:closeQuote(def, 0)]
		return strings.ReplaceAll(name, closing+closing, closing)
	}
	if i := strings.IndexAny(def, " \t\r\n("); i >= 0 {
		return def[:i]
	}
	return def
}

// varint 是 SQLite 的变长整数：每个字节贡献 7 位，最高位是 1 表示后面还有；最多 9 个字节，第 9 个贡献 8 位。
// 返回值和它占了几个字节。
func varint(b []byte) (int64, int) {
	var v uint64
	for i := 0; i < len(b); i++ {
		if i == 8 {
			return int64(v<<8 | uint64(b[i])), 9
		}
		v = v<<7 | uint64(b[i]&0x7f)
		if b[i]&0x80 == 0 {
			return int64(v), i + 1
		}
	}
	return int64(v), len(b)
}

// Text 把一列的值写成文字：文本原样，整数和小数写成数字，空值是空串。
func Text(v any) string {
	switch x := v.(type) {
	case string:
		return x
	case []byte:
		return string(x)
	case int64:
		return strconv.FormatInt(x, 10)
	case float64:
		return strconv.FormatFloat(x, 'f', -1, 64)
	}
	return ""
}

// intOf 把一列的值写成整数，取不出时是 0。
func intOf(v any) int64 {
	switch x := v.(type) {
	case int64:
		return x
	case float64:
		return int64(x)
	case string:
		n, _ := strconv.Atoi(strings.TrimSpace(x))
		return int64(n)
	}
	return 0
}

// Int 把一列的值写成整数：整数直接用，文本按十进制解析，其余情况返回 false。
func Int(v any) (int, bool) {
	switch x := v.(type) {
	case int64:
		return int(x), true
	case float64:
		return int(x), true
	case string:
		n, err := strconv.Atoi(strings.TrimSpace(x))
		return n, err == nil
	}
	return 0, false
}

// Bool 把一列的值写成布尔值：SQLite 用 0 和 1 存，也有程序直接存 true、false 这样的文字。
func Bool(v any) bool {
	switch x := v.(type) {
	case int64:
		return x != 0
	case float64:
		return x != 0
	case string:
		s := strings.TrimSpace(x)
		return s == "1" || strings.EqualFold(s, "true")
	case []byte:
		return len(x) > 0 && x[0] == '1'
	}
	return false
}
