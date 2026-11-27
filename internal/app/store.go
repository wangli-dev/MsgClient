package app

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"sync"

	"github.com/zalando/go-keyring"
)

const (
	configVersion  = 1             // 配置文件的格式版本
	keyringService = "MsgClient"   // 系统钥匙串里的服务名
	configFile     = "config.json" // 连接和设置的保存位置
)

// fileData 是配置文件的内容。
type fileData struct {
	Version     int          `json:"version"`
	Connections []Connection `json:"connections"`
	Settings    Settings     `json:"settings"`
	Groups      []string     `json:"groups"` // 自定义分组的名字，按出现的先后
}

// Store 把连接列表和设置保存到本地文件，密码存系统钥匙串。
// 所有方法可以并发调用。
type Store struct {
	mu   sync.Mutex
	path string
	data fileData
}

// OpenStore 打开数据目录里的配置。目录或文件不存在时创建，文件损坏时先备份再用默认值。
// dir 是数据目录。
func OpenStore(dir string) (*Store, error) {
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return nil, fmt.Errorf("创建数据目录失败: %w", err)
	}
	s := &Store{path: filepath.Join(dir, configFile), data: fileData{Version: configVersion, Settings: DefaultSettings()}}
	raw, err := os.ReadFile(s.path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return s, nil
		}
		return nil, fmt.Errorf("读取配置失败: %w", err)
	}
	var data fileData
	if err := json.Unmarshal(raw, &data); err != nil {
		// 文件坏了不覆盖，改名留档后从默认值开始
		_ = os.Rename(s.path, s.path+".broken")
		return s, nil
	}
	if data.Settings == (Settings{}) {
		data.Settings = DefaultSettings()
	}
	if data.Settings.UiRefreshMs <= 0 {
		data.Settings.UiRefreshMs = DefaultSettings().UiRefreshMs
	}
	data.Settings.Store.Normalize()
	for i := range data.Connections {
		normalize(&data.Connections[i])
	}
	s.data = data
	return s, nil
}

// normalize 补齐一个连接里的默认值。
func normalize(c *Connection) {
	if c.MQTT.Version == "" {
		c.MQTT.Version = "3.1.1"
	}
	if c.MQTT.KeepAlive == 0 {
		c.MQTT.KeepAlive = 30
	}
	c.Store.Normalize()
	if c.Subscriptions == nil {
		c.Subscriptions = []Subscription{}
	}
}

// List 返回全部连接的副本，已保存密码的连接会标出来。
func (s *Store) List() []Connection {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]Connection, len(s.data.Connections))
	for i, c := range s.data.Connections {
		out[i] = c
		out[i].HasPassword = s.hasPassword(c.ID)
	}
	return out
}

// Get 按编号取一个连接的副本。
func (s *Store) Get(id string) (Connection, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, c := range s.data.Connections {
		if c.ID == id {
			out := c
			out.HasPassword = s.hasPassword(id)
			return out, true
		}
	}
	return Connection{}, false
}

// Put 保存一个连接，有同编号的就替换，没有就追加。
func (s *Store) Put(c Connection) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	normalize(&c)
	c.HasPassword = false
	replaced := false
	for i := range s.data.Connections {
		if s.data.Connections[i].ID == c.ID {
			s.data.Connections[i] = c
			replaced = true
			break
		}
	}
	if !replaced {
		s.data.Connections = append(s.data.Connections, c)
	}
	return s.saveLocked()
}

// Remove 删除一个连接，连同它保存的密码。
func (s *Store) Remove(id string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	kept := s.data.Connections[:0]
	for _, c := range s.data.Connections {
		if c.ID != id {
			kept = append(kept, c)
		}
	}
	s.data.Connections = kept
	_ = keyring.Delete(keyringService, passwordKey(id))
	return s.saveLocked()
}

// Reorder 按给定的编号顺序重新排列连接，用来让用户手动排序。
// 没出现在 ids 里的连接按原来的相对顺序排在后面。
func (s *Store) Reorder(ids []string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	order := make(map[string]int, len(ids))
	for i, id := range ids {
		if _, dup := order[id]; !dup {
			order[id] = i
		}
	}
	kept := append([]Connection(nil), s.data.Connections...)
	sort.SliceStable(kept, func(i, j int) bool {
		return order[kept[i].ID] < order[kept[j].ID]
	})
	// 没给位置的连接排在最后
	sorted := make([]Connection, 0, len(kept))
	var rest []Connection
	for _, c := range kept {
		if _, ok := order[c.ID]; ok {
			sorted = append(sorted, c)
		} else {
			rest = append(rest, c)
		}
	}
	s.data.Connections = append(sorted, rest...)
	return s.saveLocked()
}

// Groups 返回自定义分组的名字，按创建的先后。
func (s *Store) Groups() []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]string(nil), s.data.Groups...)
}

// CreateGroup 新建一个自定义分组。重名时返回错误。
func (s *Store) CreateGroup(name string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, g := range s.data.Groups {
		if g == name {
			return fmt.Errorf("已经有叫“%s”的分组", name)
		}
	}
	s.data.Groups = append(s.data.Groups, name)
	return s.saveLocked()
}

// RenameGroup 给一个自定义分组改名，属于它的连接跟着改。
func (s *Store) RenameGroup(old, name string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	found := false
	for i, g := range s.data.Groups {
		if g == old {
			s.data.Groups[i] = name
			found = true
		} else if g == name {
			return fmt.Errorf("已经有叫“%s”的分组", name)
		}
	}
	if !found {
		return fmt.Errorf("没有叫“%s”的分组", old)
	}
	for i := range s.data.Connections {
		if s.data.Connections[i].Group == old {
			s.data.Connections[i].Group = name
		}
	}
	return s.saveLocked()
}

// DeleteGroup 删除一个自定义分组。分组本身只是一个名字，删掉之后里面的连接变成未分组，别的不变。
func (s *Store) DeleteGroup(name string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	kept := s.data.Groups[:0]
	for _, g := range s.data.Groups {
		if g != name {
			kept = append(kept, g)
		}
	}
	s.data.Groups = kept
	for i := range s.data.Connections {
		if s.data.Connections[i].Group == name {
			s.data.Connections[i].Group = ""
		}
	}
	return s.saveLocked()
}

// SetGroup 把一个连接放进某个自定义分组，name 为空表示移出分组。
func (s *Store) SetGroup(id, name string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	for i := range s.data.Connections {
		if s.data.Connections[i].ID == id {
			s.data.Connections[i].Group = name
			return s.saveLocked()
		}
	}
	return fmt.Errorf("连接不存在")
}

// Settings 返回当前的全局设置。
func (s *Store) Settings() Settings {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.data.Settings
}

// SaveSettings 保存全局设置。
func (s *Store) SaveSettings(st Settings) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if st.UiRefreshMs <= 0 {
		st.UiRefreshMs = DefaultSettings().UiRefreshMs
	}
	st.Store.Normalize()
	s.data.Settings = st
	return s.saveLocked()
}

// Password 取出一个连接保存的密码，没有或取不到时返回空串。
func (s *Store) Password(id string) string {
	secret, err := keyring.Get(keyringService, passwordKey(id))
	if err != nil {
		return ""
	}
	return secret
}

// SetPassword 把密码存进系统钥匙串。密码为空时删除已保存的密码。
func (s *Store) SetPassword(id, password string) error {
	if password == "" {
		// 没保存过密码时删除会报“找不到”，这种情况不算错
		if err := keyring.Delete(keyringService, passwordKey(id)); err != nil && !errors.Is(err, keyring.ErrNotFound) {
			return err
		}
		return nil
	}
	if err := keyring.Set(keyringService, passwordKey(id), password); err != nil {
		return fmt.Errorf("系统钥匙串不可用，密码没有保存: %w", err)
	}
	return nil
}

// hasPassword 判断一个连接是否保存了密码。调用方要已经加锁。
func (s *Store) hasPassword(id string) bool {
	_, err := keyring.Get(keyringService, passwordKey(id))
	return err == nil
}

// passwordKey 生成一个连接在钥匙串里的条目名。
func passwordKey(id string) string {
	return "connection:" + id
}

// saveLocked 把配置写回文件。调用方要已经加锁。
// 先写临时文件再改名，避免写到一半时退出留下坏文件。
func (s *Store) saveLocked() error {
	raw, err := json.MarshalIndent(s.data, "", "  ")
	if err != nil {
		return err
	}
	tmp := s.path + ".tmp"
	if err := os.WriteFile(tmp, raw, 0o600); err != nil {
		return fmt.Errorf("写入配置失败: %w", err)
	}
	if err := os.Rename(tmp, s.path); err != nil {
		_ = os.Remove(tmp)
		return fmt.Errorf("替换配置文件失败: %w", err)
	}
	return nil
}
