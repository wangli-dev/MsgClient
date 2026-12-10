package app

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"strings"
	"time"
)

// ---------- 连接配置的导出、导入和复制 ----------

// exportFile 是导出文件（也是复制到剪贴板的内容）的格式。
type exportFile struct {
	Schema      int                `json:"schema"`
	App         string             `json:"app"`
	ExportedAt  string             `json:"exportedAt"`
	Connections []exportConnection `json:"connections"`
}

// exportConnection 是导出内容里的一个连接，密码单独成字段，默认不导出。
type exportConnection struct {
	Connection
	Password *string `json:"password"`
}

// ExportConnections 把选中的连接导出成一个文件。ids 为空表示全部。
// 默认不导出密码，withPasswords 为 true 时才带上。返回导出的个数，用户取消时返回 0。
func (a *App) ExportConnections(ids []string, withPasswords bool) (int, error) {
	path, err := a.host.SaveDialog("导出连接配置", "msgclient-connections.json", "*.json")
	if err != nil || path == "" {
		return 0, err
	}
	raw, n, err := a.connectionsJSON(ids, withPasswords)
	if err != nil {
		return 0, err
	}
	if err := os.WriteFile(path, raw, 0o600); err != nil {
		return 0, fmt.Errorf("写入导出文件失败: %w", err)
	}
	return n, nil
}

// CopyConnections 把选中的连接配置复制到剪贴板。ids 为空表示全部。
// withPasswords 为 true 时连密码一起复制，剪贴板里会有明文密码。
// 复制出来的内容和导出的文件是同一种格式，在另一台机器上用“从剪贴板导入”就能粘贴进去。返回复制的个数。
func (a *App) CopyConnections(ids []string, withPasswords bool) (int, error) {
	raw, n, err := a.connectionsJSON(ids, withPasswords)
	if err != nil {
		return 0, err
	}
	if a.host != nil {
		a.host.ClipboardSetText(string(raw))
	}
	return n, nil
}

// ImportConnections 从一个文件导入连接，返回导入的连接。名称重复的会加序号，编号一律重新生成。用户取消时返回空。
func (a *App) ImportConnections() ([]Connection, error) {
	paths, err := a.host.OpenDialog("导入连接配置")
	if err != nil || len(paths) == 0 {
		return nil, err
	}
	raw, err := os.ReadFile(paths[0])
	if err != nil {
		return nil, fmt.Errorf("读取导入文件失败: %w", err)
	}
	return a.importJSON(raw, "这个文件")
}

// ImportFromClipboard 从剪贴板导入连接，返回导入的连接。剪贴板里应当是导出文件或“复制配置”得到的内容。
func (a *App) ImportFromClipboard() ([]Connection, error) {
	if a.host == nil {
		return nil, errors.New("剪贴板不可用")
	}
	text, ok := a.host.ClipboardText()
	if !ok {
		return nil, errors.New("读取剪贴板失败，或者剪贴板里不是文字")
	}
	if strings.TrimSpace(text) == "" {
		return nil, errors.New("剪贴板里没有内容")
	}
	return a.importJSON([]byte(text), "剪贴板里的内容")
}

// connectionsJSON 把选中的连接整理成导出格式的 JSON。ids 为空表示全部，withPasswords 为 true 时带上密码。
// 返回 JSON 和其中连接的个数。
func (a *App) connectionsJSON(ids []string, withPasswords bool) ([]byte, int, error) {
	want := make(map[string]bool, len(ids))
	for _, id := range ids {
		want[id] = true
	}
	out := exportFile{Schema: configVersion, App: "MsgClient", ExportedAt: time.Now().Format(time.RFC3339)}
	for _, c := range a.store.List() {
		if len(want) > 0 && !want[c.ID] {
			continue
		}
		item := exportConnection{Connection: c}
		if withPasswords {
			pw := a.store.Password(c.ID)
			item.Password = &pw
		}
		out.Connections = append(out.Connections, item)
	}
	if len(out.Connections) == 0 {
		return nil, 0, errors.New("没有可导出的连接")
	}
	raw, err := json.MarshalIndent(out, "", "  ")
	return raw, len(out.Connections), err
}

// importJSON 解析导出格式的 JSON 并导入其中的连接。source 用来说明内容来自哪里，例如“这个文件”，只用在报错里。
func (a *App) importJSON(raw []byte, source string) ([]Connection, error) {
	var in exportFile
	if err := json.Unmarshal(raw, &in); err != nil {
		return nil, fmt.Errorf("%s不是 MsgClient 导出的连接配置", source)
	}
	if in.Schema > configVersion {
		return nil, fmt.Errorf("格式版本 %d 比当前程序支持的 %d 新，请先升级程序", in.Schema, configVersion)
	}
	names := make(map[string]bool)
	for _, c := range a.store.List() {
		names[c.Name] = true
	}
	var imported []Connection
	for _, item := range in.Connections {
		c := item.Connection
		c.ID = newID(6)
		base := strings.TrimSpace(c.Name)
		if base == "" {
			base = "导入的连接"
		}
		name, n := base, 1
		for names[name] {
			n++
			name = fmt.Sprintf("%s (%d)", base, n)
		}
		c.Name, names[name] = name, true
		c.LastTest = nil
		if item.Password != nil && *item.Password != "" {
			if err := a.store.SetPassword(c.ID, *item.Password); err != nil {
				return imported, err
			}
		}
		if err := a.store.Put(c); err != nil {
			return imported, err
		}
		c.HasPassword = item.Password != nil && *item.Password != ""
		imported = append(imported, c)
	}
	// 旧版本导出的连接配置里带着字段翻译规则：收进全局的规范库，不留在连接里
	_ = a.absorbLegacyRules()
	return imported, nil
}
