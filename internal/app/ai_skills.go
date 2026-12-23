package app

// 用户技能（ai-skills 目录）和快捷消息的提示词拼装。
// 技能目录里每个子目录放一个 SKILL.md（也可以在根目录直接放 .md 文件），开头可以用 --- 的几行写
// name: 和 description:。给模型的提示里只放一份轻量索引（/名字 和一句说明）；用户这句话里真的写到
// /技能名 时，才把这个技能的正文展开给它。

import (
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"
)

// skillsDir 返回用户技能目录（数据目录下的 ai-skills）。
func (h *aiHub) skillsDir() string {
	if h.owner != nil && h.owner.dirs.Root != "" {
		return filepath.Join(h.owner.dirs.Root, "ai-skills")
	}
	return filepath.Join(filepath.Dir(h.dir), "ai-skills")
}

// parseSkillFile 读一个 SKILL.md：开头的 --- 之间是 name/description，其余是正文。
func parseSkillFile(slug, path, content string) AISkill {
	sk := AISkill{Slug: slug, Name: slug, Path: path}
	body := content
	if strings.HasPrefix(content, "---") {
		rest := content[3:]
		if i := strings.Index(rest, "\n"); i >= 0 {
			rest = rest[i+1:]
			if j := strings.Index(rest, "\n---"); j >= 0 {
				meta := rest[:j]
				body = strings.TrimLeft(rest[j+4:], "\r\n")
				for _, line := range strings.Split(meta, "\n") {
					line = strings.TrimSpace(line)
					k, v, ok := strings.Cut(line, ":")
					if !ok {
						continue
					}
					v = strings.Trim(strings.TrimSpace(v), `"'`)
					switch strings.ToLower(strings.TrimSpace(k)) {
					case "name":
						if v != "" {
							sk.Name = v
						}
					case "description":
						sk.Desc = v
					}
				}
			}
		}
	}
	sk.Body = strings.TrimSpace(body)
	if sk.Desc == "" {
		for _, line := range strings.Split(sk.Body, "\n") {
			line = strings.TrimSpace(strings.TrimLeft(line, "#"))
			if line != "" {
				sk.Desc = line
				break
			}
		}
		if len(sk.Desc) > 160 {
			sk.Desc = sk.Desc[:160] + "…"
		}
	}
	return sk
}

// scanSkills 扫一遍技能目录。
func (h *aiHub) scanSkills() []AISkill {
	dir := h.skillsDir()
	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil
	}
	var out []AISkill
	for _, e := range entries {
		name := e.Name()
		if strings.HasPrefix(name, ".") {
			continue
		}
		if e.IsDir() {
			file := filepath.Join(dir, name, "SKILL.md")
			data, err := os.ReadFile(file)
			if err != nil {
				continue
			}
			out = append(out, parseSkillFile(name, file, string(data)))
			continue
		}
		if strings.EqualFold(filepath.Ext(name), ".md") {
			data, err := os.ReadFile(filepath.Join(dir, name))
			if err != nil {
				continue
			}
			slug := strings.TrimSuffix(name, filepath.Ext(name))
			out = append(out, parseSkillFile(slug, filepath.Join(dir, name), string(data)))
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Slug < out[j].Slug })
	return out
}

// loadSkills 取技能清单（带一小会儿缓存；设置保存过或手工重新加载时强制重扫）。
func (h *aiHub) loadSkills(force bool) []AISkill {
	h.skillsMu.Lock()
	defer h.skillsMu.Unlock()
	if !force && !h.skillsDirty && time.Since(h.skillsAt) < 5*time.Second {
		return append([]AISkill(nil), h.skills...)
	}
	h.skills = h.scanSkills()
	h.skillsAt = time.Now()
	h.skillsDirty = false
	return append([]AISkill(nil), h.skills...)
}

// invalidateSkills 下次用到时重新扫技能目录。
func (h *aiHub) invalidateSkills() {
	h.skillsMu.Lock()
	h.skillsDirty = true
	h.skillsMu.Unlock()
}

// AISkills 列出用户技能（不带正文）。
func (a *App) AISkills() []AISkill {
	list := a.ai.loadSkills(false)
	for i := range list {
		list[i].Body = ""
	}
	return list
}

// AISkillsReload 重新扫描用户技能目录再列一遍。
func (a *App) AISkillsReload() []AISkill {
	list := a.ai.loadSkills(true)
	for i := range list {
		list[i].Body = ""
	}
	return list
}

// AISkillsOpen 在系统的文件管理器里打开用户技能目录（没有这一层就自动建出来）。
func (a *App) AISkillsOpen() error {
	dir := a.ai.skillsDir()
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	if a.host != nil {
		return a.host.ShowInFolder(dir)
	}
	return nil
}

// skillsIndexText 给出技能索引，拼进给模型的话里；没有技能时是空串。
func (h *aiHub) skillsIndexText() string {
	list := h.loadSkills(false)
	if len(list) == 0 {
		return ""
	}
	var b strings.Builder
	b.WriteString("\n可用技能（用户写了 /技能名 时可以从下面的说明知道该用哪个）：\n")
	for _, sk := range list {
		b.WriteString("- /" + sk.Slug + "：" + sk.Name)
		if sk.Desc != "" {
			b.WriteString(" —— " + sk.Desc)
		}
		b.WriteByte('\n')
	}
	return b.String()
}

// skillsMatchedText 在这句话里找用户写到的 /技能名（或 skill:技能名），把对应技能正文展开；没有命中时是空串。
// 一个技能正文最多带 12000 字节，几个技能加起来最多带 30000 字节。
func (h *aiHub) skillsMatchedText(text string) string {
	list := h.loadSkills(false)
	if len(list) == 0 || text == "" {
		return ""
	}
	var b strings.Builder
	total := 0
	for _, sk := range list {
		if !skillMentioned(text, sk.Slug) {
			continue
		}
		body := sk.Body
		if len(body) > 12000 {
			body = body[:12000] + "\n…"
		}
		if total+len(body) > 30000 {
			break
		}
		total += len(body)
		b.WriteString("\n技能 /" + sk.Slug + " 的正文（" + sk.Name + "）：\n" + body + "\n")
	}
	return b.String()
}

// skillMentioned 说 text 里有没有写 /slug（后面不是字母数字连字符，免得 /foo 命中 /foobar），或者 skill:slug。
func skillMentioned(text, slug string) bool {
	if slug == "" {
		return false
	}
	for _, mark := range []string{"/" + slug, "skill:" + slug} {
		from := 0
		for {
			i := strings.Index(text[from:], mark)
			if i < 0 {
				break
			}
			end := from + i + len(mark)
			if end >= len(text) || !isSlugByte(text[end]) {
				return true
			}
			from = end
		}
	}
	return false
}

// isSlugByte 说一个字节是不是快捷命令/技能名里会用的字符。
func isSlugByte(b byte) bool {
	return b >= 'a' && b <= 'z' || b >= 'A' && b <= 'Z' || b >= '0' && b <= '9' || b == '-' || b == '_'
}
