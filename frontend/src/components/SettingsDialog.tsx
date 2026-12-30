// 全局设置的窗口。左边一列是分类，右边是选中的那一类：外观、主题树、消息列表、消息详情、新连接的默认存储、数据目录、AI 助手、关于与更新。
// 改了先不生效，点了“保存”才存盘；消息列表和消息详情里也有同样几个开关，在那里改是立刻生效的。
// 配色主题和布局密度是例外：选上就先换给用户看，不保存关掉时恢复成原来的样子。
// AI 助手那一页也是例外：它管的是另一份配置（ai.json），每一块各自点“保存”就写盘。
import { useEffect, useRef, useState } from 'react'
import { System } from '@wailsio/runtime'
import { errMsg, svc } from '../api'
import { fmtBytes, fmtDateTime } from '../format'
import { PALETTES } from '../palette'
import { useStore } from '../store'
import { MSG_FIELDS, HIGHLIGHT_NAMES, type DataDirs, type DataUsage, type Settings } from '../types'
import { AiSettingsPage } from './AiSettings'
import { HighlightRules } from './HighlightRules'
import { updateWanted, UpdateActions } from './UpdateButton'
import { Alert, askConfirm, Select, Button, FormRow, FormSection, SideModal, Switch } from './ui'

type Page = 'look' | 'tree' | 'messages' | 'detail' | 'store' | 'data' | 'ai' | 'about'

/** 界面字体的几个预设。“自定义…”不在保存的值里，它只是让输入框出现。 */
const FONT_PRESETS = [
  { value: 'default', label: '系统默认' },
  { value: 'yahei', label: '微软雅黑' },
  { value: 'simhei', label: '黑体' },
  { value: 'kai', label: '楷体' },
  { value: 'Segoe UI', label: 'Segoe UI' },
  { value: 'Consolas', label: 'Consolas' },
  { value: 'Cascadia Mono', label: 'Cascadia Mono' },
]

/** 硬件加速渲染现在生效的值：设置里写过就按写的；没写过时按平台取默认（Windows 上关着，其它平台开着，和桌面端 App.HardwareAccel 一致）。 */
const hwAccelOf = (v: boolean | null | undefined) => v ?? !System.IsWindows()

/** 数据目录里各个顶层文件夹的显示名（认不出的照原名写）。 */
const DATA_PART_NAMES: Record<string, string> = {
  config: '配置与历史（连接、设置、对话）',
  specs: '翻译规范',
  logs: '日志',
  recordings: '录制',
  cache: '界面缓存（WebView2）',
  'ai-work': 'AI 工作目录',
  'ai-skills': 'AI 技能',
  update: '更新包',
}

/** sameDir 比较两个目录路径（忽略末尾斜杠和 Windows 盘符大小写）。 */
const sameDir = (a?: string, b?: string) => {
  if (!a || !b) return false
  const norm = (s: string) => s.replace(/[\\/]+$/, '').replace(/\//g, '\\').toLowerCase()
  return norm(a) === norm(b)
}

/** SettingsDialog 编辑全局设置。 */
export function SettingsDialog({ onClose }: { onClose: () => void }) {
  const settings = useStore((s) => s.settings)
  const theme = useStore((s) => s.theme)
  const toast = useStore((s) => s.toast)
  const update = useStore((s) => s.update)
  // 从 AI 助手里点“设置”打开时直接落在 AI 助手那一页；从消息面板“更多显示设置”打开时落在消息列表页
  const [page, setPage] = useState<Page>(() => {
    const st = useStore.getState()
    if (st.aiSettingsNonce > 0) return 'ai'
    const want = st.settingsOpenPage as Page
    return ['look', 'tree', 'messages', 'detail', 'store', 'data', 'ai', 'about'].includes(want) ? want : 'look'
  })
  // 自定义字体名：保存着的字体不是几种预设之一时填在这里
  const [customFont, setCustomFont] = useState(() => (['default', 'yahei', 'simhei', 'kai'].includes(settings?.uiFont ?? 'default') ? '' : (settings?.uiFont ?? '')))
  const [draft, setDraft] = useState<Settings>(() => structuredClone(settings ?? ({} as Settings)))
  const [dirs, setDirs] = useState<DataDirs | null>(null)
  const [usage, setUsage] = useState<DataUsage | null>(null)
  const [usageBusy, setUsageBusy] = useState(false)
  const [changingDir, setChangingDir] = useState(false)
  const dirsAsked = useRef(false)

  const loadUsage = async () => {
    setUsageBusy(true)
    try {
      const u = await svc.DataUsage()
      setUsage(u ?? null)
    } catch (e) {
      toast(`统计数据目录大小失败：${errMsg(e)}`, 'error')
    } finally {
      setUsageBusy(false)
    }
  }

  useEffect(() => {
    // 翻到“数据目录”这一页时问桌面端一次
    if (page !== 'data' || dirsAsked.current) return
    dirsAsked.current = true
    svc.DataDirs()
      .then((d) => d && setDirs(d))
      .catch((e) => toast(`读取数据目录失败：${errMsg(e)}`, 'error'))
    void loadUsage()
  }, [page, toast])

  const set = (patch: Partial<Settings>) => setDraft((d) => ({ ...d, ...patch }))
  const setStore = (patch: Partial<Settings['store']>) => setDraft((d) => ({ ...d, store: { ...d.store, ...patch } }))
  /** 把输入框里的文字变成不小于 1 的整数。 */
  const num = (s: string) => Math.max(1, Math.floor(Number(s) || 0))
  const MB = 1048576
  const KB = 1024

  // 配色主题和布局密度：选上就先换给用户看
  const pick = (patch: { palette?: string; density?: string; uiFont?: string; uiFontSize?: number }) => {
    set(patch)
    useStore.getState().previewLook(patch)
  }
  // 不保存关掉：恢复成保存着的配色和密度
  const close = () => {
    useStore.getState().applyTheme()
    onClose()
  }

  const doSave = async (keepOpen: boolean) => {
    // 浏览器的启动参数只在程序启动时给一次：硬件加速改了要重新打开程序才生效，保存后提醒一句
    const hwChanged = hwAccelOf(draft.hwAccel) !== hwAccelOf(useStore.getState().settings?.hwAccel)
    try {
      await svc.SaveSettings(draft)
      await useStore.getState().init()
      // 后台刷新的节拍按新设置马上重算（改了“后台自动优化内存 / 后台时”不用等下一次切窗口）
      useStore.getState().setSettings(draft)
      // 保存过的配置和预览里的已经一样了，还原的逻辑跳过；关不关窗口看按的是哪个按钮
      if (hwChanged) toast('“硬件加速渲染”在重新打开程序后生效')
      else if (keepOpen) toast('设置已保存，改了别的接着点“保存”就行')
      if (!keepOpen) onClose()
    } catch (e) {
      toast(`保存设置失败：${errMsg(e)}`, 'error')
    }
  }

  /** 现在查一次新版本。自动检查失败不出声，这里是用户自己点的，要告诉他结果。 */
  const checkUpdate = async () => {
    try {
      const st = await svc.CheckUpdate()
      if (st) useStore.setState({ update: st })
      if (updateWanted(st, useStore.getState().settings?.updateSkip)) toast(`发现新版本 ${st?.latest ?? ''}，可以下载了`)
      else toast('已经是最新版本')
    } catch (e) {
      toast(`检查更新失败：${errMsg(e)}`, 'error')
    }
  }

  const openDir = async () => {
    try {
      await svc.OpenDataDir('root')
    } catch (e) {
      toast(`打不开文件夹：${errMsg(e)}`, 'error')
    }
  }

  /** 把数据转移到 target：确认后桌面端记下新目录并重新打开程序，新进程启动时先把旧目录的数据全部转移过去。 */
  const moveDataDir = async (target: string) => {
    if (!dirs || changingDir || target === '' || target === dirs.root) return
    const ok = await askConfirm({
      title: '更改数据目录',
      body: (
        <>
          把数据从 <span className="mono">{dirs.root}</span> 转移到 <span className="mono">{target}</span>？
          <br />
          连接、设置、发送历史、翻译规范、录制、日志和界面缓存都会跟着过去；密码存在系统钥匙串里，不用搬。转移完成后程序会自动重新打开。
        </>
      ),
      ok: '转移并重新打开',
    })
    if (!ok) return
    setChangingDir(true)
    try {
      await svc.ChangeDataDir(target)
      toast('正在把数据转移到新目录，程序马上重新打开…')
    } catch (e) {
      setChangingDir(false)
      toast(`更改数据目录失败：${errMsg(e)}`, 'error')
    }
  }

  /** 选一个新的数据目录：弹系统文件夹选择框，取消时什么都不做。 */
  const pickDataDir = async () => {
    if (!dirs || changingDir) return
    let picked = ''
    try {
      picked = (await svc.PickDataDir()) ?? ''
    } catch (e) {
      toast(`选不了文件夹：${errMsg(e)}`, 'error')
      return
    }
    await moveDataDir(picked.trim())
  }

  if (!settings) return null
  const st = draft.store
  const palette = draft.palette || 'blue'
  const compact = draft.density === 'compact'

  return (
    <SideModal<Page>
      title="设置"
      nav={[
        { value: 'look', label: '外观', icon: 'sun', tone: 'look' },
        { value: 'tree', label: '主题树', icon: 'tree', tone: 'tree' },
        { value: 'messages', label: '消息列表', icon: 'messages', tone: 'messages' },
        { value: 'detail', label: '消息详情', icon: 'panelRight', tone: 'detail' },
        { value: 'store', label: '默认存储', icon: 'database', tone: 'store' },
        { value: 'data', label: '数据目录', icon: 'folderOpen', tone: 'data' },
        { value: 'ai', label: 'AI 助手', icon: 'sparkles', tone: 'ai' },
        { value: 'about', label: '关于与更新', icon: 'help', tone: 'about' },
      ]}
      value={page}
      onChange={setPage}
      onClose={close}
      width={920}
      sizeKey="settings"
      foot={
        page === 'ai' ? (
          <>
            <span className="muted small">AI 助手的配置存在本机 ai.json，每个页签改完点它自己的“保存”就生效。</span>
            <span className="spacer" />
            <Button kind="primary" onClick={close}>
              关闭
            </Button>
          </>
        ) : (
          <>
            <span className="muted small">“保存”记下设置并保持窗口开着；“保存并关闭”记下后关掉窗口。</span>
            <span className="spacer" />
            <Button onClick={close}>取消</Button>
            <Button kind="primary" onClick={() => void doSave(true)}>
              保存
            </Button>
            <Button kind="primary" onClick={() => void doSave(false)}>
              保存并关闭
            </Button>
          </>
        )
      }
    >
      {page === 'look' && (
        <div className="settings-page">
          <div className="settings-intro">界面的深浅、配色、疏密，和刷新的快慢。配色和疏密选上就能先看到样子，不满意点“取消”恢复。</div>
          <FormRow label="深浅" hint="跟随系统时，系统切换深浅色这里也跟着换">
            <div className="seg">
              {([['system', '跟随系统'], ['light', '浅色'], ['dark', '深色']] as const).map(([v, label]) => (
                <button key={v} type="button" className={'seg-item' + (draft.theme === v ? ' is-active' : '')} onClick={() => set({ theme: v })}>
                  {label}
                </button>
              ))}
            </div>
          </FormRow>
          <FormRow label="界面字体" hint="整个界面正文的字体，选上就能先看到样子。列表最后几项是系统里可能装着的其它字体；都不合适就在“自定义…”里填字体名">
            <div className="ui-font-row">
              <Select value={FONT_PRESETS.some((p) => p.value === (draft.uiFont || 'default')) ? (draft.uiFont || 'default') : 'custom'} onChange={(v) => { if (v !== 'custom') { setCustomFont(''); pick({ uiFont: v }) } }}>
                {FONT_PRESETS.map((p) => (
                  <option key={p.value} value={p.value}>
                    <span className="font-opt-preview" data-font={p.value}>
                      Aa 示例
                    </span>
                    {p.label}
                  </option>
                ))}
                {!FONT_PRESETS.some((p) => p.value === (draft.uiFont || 'default')) && <option value="custom">{draft.uiFont}（自定义）</option>}
                <option value="custom">自定义…</option>
              </Select>
              {(draft.uiFont || 'default') === 'custom' || (customFont.trim() !== '' && !FONT_PRESETS.some((p) => p.value === (draft.uiFont || 'default'))) ? (
                <input
                  className="input input-sm ui-font-input"
                  placeholder="字体名，例如 Consolas"
                  spellCheck={false}
                  autoFocus
                  value={customFont}
                  onChange={(e) => setCustomFont(e.target.value)}
                  onBlur={() => { if (customFont.trim() !== '') pick({ uiFont: customFont.trim() }) }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && customFont.trim() !== '') pick({ uiFont: customFont.trim() })
                    if (e.key === 'Escape') setCustomFont('')
                  }}
                />
              ) : null}
            </div>
          </FormRow>
          <FormRow label="界面字号" hint="整个界面文字的大小，13～20，可以直接输入。样式表里所有文字都按它等比缩放；消息列表不再单独设字号">
            <input
              className="input input-sm ui-size-input"
              type="number"
              min={13}
              max={20}
              value={draft.uiFontSize || 14}
              onChange={(e) => {
                const n = Math.floor(Number(e.target.value) || 0)
                if (n >= 13 && n <= 20) pick({ uiFontSize: n })
              }}
            />
          </FormRow>
          <FormRow label="配色主题" hint="每套按同一个色系换强调色、主题树层级色和内容的语法色；都是压低饱和度和亮度的柔色，适合长时间看，底色和正文不变">
            <div className="palette-picker">
              {PALETTES.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  className={'palette-card' + (palette === p.id ? ' is-on' : '')}
                  title={`强调色、主题树的层级色和内容的语法色换成“${p.name}”这一套`}
                  onClick={() => pick({ palette: p.id })}
                >
                  <span className="palette-dots">
                    {[p.accent[theme], ...p.levels[theme]].map((c, i) => (
                      <i key={i} style={{ background: c }} />
                    ))}
                  </span>
                  <span className="palette-name">{p.name}</span>
                </button>
              ))}
            </div>
          </FormRow>
          <FormRow label="布局密度" hint="紧凑的行更矮、留白更小：同样大的窗口里，主题树能多放一成半的行，别的地方多半成到一成；宽松的看着舒展">
            <div className="seg">
              <button type="button" className={'seg-item' + (compact ? ' is-active' : '')} onClick={() => pick({ density: 'compact' })}>
                紧凑
              </button>
              <button type="button" className={'seg-item' + (!compact ? ' is-active' : '')} onClick={() => pick({ density: 'cozy' })}>
                宽松
              </button>
            </div>
          </FormRow>
          <FormRow label="界面刷新间隔" hint="多久从桌面端取一次新消息。消息特别多的时候调大一些，界面占用更低">
            <Select className="input" value={draft.uiRefreshMs} onChange={(v) => set({ uiRefreshMs: Number(v) })}>
              {[150, 250, 500, 1000, 2000].map((ms) => (
                <option key={ms} value={ms}>
                  {ms} 毫秒
                </option>
              ))}
            </Select>
          </FormRow>
          {/* 关着时画面由处理器画：启动少占三十多 MB、不占显卡，刷新和滚动的流畅度实测不变，只有正在滚动时处理器多用一些（2026-12-14 用户：启动就占 200MB） */}
          <Switch
            checked={hwAccelOf(draft.hwAccel)}
            onChange={(on) => set({ hwAccel: on })}
            label="硬件加速渲染"
            hint="开着用显卡画界面，关着由处理器画。关着时启动少占三十多 MB、不占显卡，消息刷新和滚动一样流畅，只有正在滚动的那几秒处理器多用一些。屏幕很大（4K 或 150% 以上缩放）觉得滚动发卡时再打开。改了要重新打开程序才生效"
          />
          {/* 界面内存的兜底（2026-12-14 用户：内存持续增长，实在不行自动重启）：有流量时界面进程会随时间慢慢涨，
              涨过上限、而且用户有一阵没操作时自动重载界面，打开的页签和选中的主题会恢复 */}
          <FormRow label="界面内存上限" hint="界面各进程的内存加起来超过这个数时自动把界面重载一次，内存回到刚启动时的大小。打开的页签和选中的主题会恢复，正在收的消息不受影响；发布框里的内容本来就记着，也在。窗口在前台时要等 5 分钟没碰鼠标键盘才重载，在后台时不用等">
            <Select className="input input-sm" value={String(draft.memLimit ?? 350)} onChange={(v) => set({ memLimit: Number(v) })}>
              <option value="250">250 MB</option>
              <option value="350">350 MB（默认）</option>
              <option value="500">500 MB</option>
              <option value="800">800 MB</option>
              <option value="0">不自动重载</option>
            </Select>
          </FormRow>
          <Switch
            checked={draft.bgOptimize ?? true}
            onChange={(on) => set({ bgOptimize: on })}
            label="窗口在后台时自动优化内存"
            hint="窗口没有焦点、或者最小化了，就算“在后台”：定时刷新放慢/停掉，界面不干活就不再产生内核垃圾；后台里内存超过上面的上限时直接重载（不用等空闲）。回到前台立刻按正常间隔刷新，停着这段时间的新消息也补回来"
          />
          {draft.bgOptimize !== false && (
            <FormRow label="后台时" hint="放慢：每 2 秒刷新一次，离开 5 分钟还没有回来就停；暂停：一切到别的窗口就停（适合窗口只开一个、不看就切走的用法）">
              <Select className="input input-sm" value={draft.bgMode || 'slow'} onChange={(v) => set({ bgMode: v })}>
                <option value="slow">放慢刷新，离开 5 分钟后暂停（默认）</option>
                <option value="pause">切到别的窗口就暂停</option>
              </Select>
            </FormRow>
          )}
        </div>
      )}

      {page === 'tree' && (
        <div className="settings-page">
          <div className="settings-intro">主题树里显示什么。这几项是以后新打开的连接的默认样子；当前这条连接上，主题抽屉右上角的“显示”里也能改。</div>
          <Switch checked={draft.treeCounts} onChange={(on) => set({ treeCounts: on })} label="消息数" hint="每个主题收到了多少条。数量本来就有，显示出来不花额外的力气" />
          <Switch
            checked={draft.treeTopicCounts ?? false}
            onChange={(on) => set({ treeTopicCounts: on })}
            disabled={!draft.treeCounts}
            label="主题数"
            hint="紧凑模式在消息数前面带上名下有多少个主题（2t·971m）。默认关闭"
          />
          <Switch
            checked={draft.treeDotFlash ?? true}
            onChange={(on) => set({ treeDotFlash: on })}
            label="新消息闪烁"
            hint="有新消息进来时在主题名后面闪一下小圆点（整棵树 2 秒内最多一次）；不闪数字，数字照常更新。默认开着"
          />
          <Switch checked={draft.treeRates} onChange={(on) => set({ treeRates: on })} label="频率" hint="每个主题最近的速率。统计要每秒把活跃的主题都过一遍，主题多、消息密时很占处理器，看完记得关" />
          <Switch checked={draft.treeLast} onChange={(on) => set({ treeLast: on })} label="最新消息" hint="每一行下面显示名下最新的一条消息。关着时一行只有一个主题，更清爽" />
          <Switch
            checked={draft.treeTopicNames}
            onChange={(on) => set({ treeTopicNames: on })}
            label="主题中文名"
            hint="按翻译规范在主题后面显示中文名。只有规范里给这个主题起了名字才显示；开着时桌面端要按看得见的主题查规范，树很大时多花一点"
          />
          <Switch checked={!draft.hideSysTopics} onChange={(on) => set({ hideSysTopics: !on })} label="系统主题" hint="显示 $ 开头的主题，例如 $SYS/broker/…，那是 Broker 自己的状态消息" />
        </div>
      )}

      {page === 'messages' && (
        <div className="settings-page">
          <div className="settings-intro">消息列表怎么排、显示多少。消息抽屉右上角的“显示”里有同样的几项，在那里改是立刻生效的。</div>
          <FormRow label="顺序" hint="时间倒序是最新的排在最上面，来了新消息不用往下翻">
            <div className="seg">
              <button type="button" className={'seg-item' + (draft.msgDesc ? ' is-active' : '')} onClick={() => set({ msgDesc: true })}>
                最新在上
              </button>
              <button type="button" className={'seg-item' + (!draft.msgDesc ? ' is-active' : '')} onClick={() => set({ msgDesc: false })}>
                最新在下
              </button>
            </div>
          </FormRow>
          <FormRow label="显示的字段" hint="每一行上显示哪些：勾上的显示。主题、间隔也在这一组里">
            <div className="field-picks">
              {MSG_FIELDS.map((f) => {
                const on = !(draft.msgFields ?? []).includes(f.id)
                return (
                  <label key={f.id} className="field-pick" title={f.hint}>
                    <input
                      type="checkbox"
                      checked={on}
                      onChange={(e) => {
                        const cur = draft.msgFields ?? []
                        const next = e.target.checked ? cur.filter((x) => x !== f.id) : [...cur, f.id]
                        // 全部取消的话列表就什么都看不到了，至少留着时间
                        const ids = MSG_FIELDS.map((x) => x.id)
                        const safe = next.length === ids.length ? ids.filter((x) => x !== 'time') : next
                        const patch: Partial<Settings> = { msgFields: safe }
                        // 主题、间隔两个勾和旧设置项是同一件事，一起改
                        if (f.id === 'topic') patch.msgTopic = e.target.checked
                        if (f.id === 'gap') patch.msgGap = e.target.checked
                        set(patch)
                      }}
                    />
                    {f.label}
                  </label>
                )
              })}
            </div>
          </FormRow>
          {/* 消息内容和这一页别的项一个样式：名称在左、控件在右（2026-12-11 用户：开关样式不一致） */}
          <FormRow label="消息内容" hint="每一行显示内容的前一段。关掉之后每行只有时间、标签和翻译">
            <div className="seg">
              <button type="button" className={'seg-item' + (draft.msgContent ? ' is-active' : '')} onClick={() => set({ msgContent: true })}>
                显示
              </button>
              <button type="button" className={'seg-item' + (!draft.msgContent ? ' is-active' : '')} onClick={() => set({ msgContent: false })}>
                不显示
              </button>
            </div>
          </FormRow>
          <div className="muted small settings-note">消息列表的文字大小跟着“外观”页里的界面字号走。</div>
          <FormRow label="内容行数" hint="每一行下面最多显示几行内容；选“全部”时把预览里的内容都列出来">
            <Select className="input" value={draft.msgLines} onChange={(v) => set({ msgLines: Number(v) })}>
              {[1, 2, 3, 4, 0].map((n) => (
                <option key={n} value={n}>{n === 0 ? '全部' : n + ' 行'}</option>
              ))}
            </Select>
          </FormRow>
          <Switch checked={draft.msgZebra ?? true} onChange={(on) => set({ msgZebra: on })} label="行间线" hint="每一条消息下面画一条细分隔线，看长列表时不容易串行" />
          <FormRow label="内容的字段（默认值）" hint="没有规则管着的主题怎么过滤内容。一个主题匹配上规则时用那条规则（规则在消息列表的“显示方式 → 管理字段规则…”里管，是全局的、按主题匹配）。只显示和排除可以同时用">
            <div className="settings-inline">
              <Select className="input input-sm" value={draft.msgPickMode === 'pick' || draft.msgPickMode === 'hide' ? 'pick' : 'off'} onChange={(v) => set({ msgPickMode: v })}>
                <option value="off">不过滤</option>
                <option value="pick">过滤字段</option>
              </Select>
              <span className="muted small">{draft.msgPickMode === 'off' ? '不过滤内容里的字段' : '按下面两个清单过滤，可同时使用'}</span>
            </div>
          </FormRow>
          <FormRow label="只显示的字段" hint="只保留这些字段（勾父字段会连下级一起保留）；留空表示不限制显示哪些字段。例如 data.state, items[].id">
            <input
              className="input input-sm mono"
              spellCheck={false}
              disabled={draft.msgPickMode === 'off'}
              placeholder="留空表示全部字段；多个用逗号隔开"
              value={(draft.msgPick ?? []).join(', ')}
              onChange={(e) => set({ msgPick: e.target.value.split(',').map((x) => x.trim()).filter((x) => x !== '') })}
            />
          </FormRow>
          <FormRow label="排除的字段" hint="从结果里去掉这些字段（只显示清单里的字段也会再被排除）；可以留空。例如 timestamp, desc">
            <input
              className="input input-sm mono"
              spellCheck={false}
              disabled={draft.msgPickMode === 'off'}
              placeholder="不排除字段；多个用逗号隔开"
              value={(draft.msgPickExclude ?? []).join(', ')}
              onChange={(e) => set({ msgPickExclude: e.target.value.split(',').map((x) => x.trim()).filter((x) => x !== '') })}
            />
          </FormRow>
        </div>
      )}

      {page === 'detail' && (
        <div className="settings-page">
          <div className="settings-intro">详情里的格式化视图怎么显示。详情右上角的“显示”里有同样的几项，在那里改是立刻生效的。</div>
          <FormRow label="默认展开" hint="前几层按层展开、格式化，更深的层收成一行能换行的文字。看的时候能随时全部展开">
            <Select className="input input-sm settings-depth-select" value={draft.detailDepth} onChange={(v) => set({ detailDepth: Number(v) })}>
              {Array.from({ length: 13 }, (_, n) => (
                <option key={n} value={n}>
                  {n} 层
                </option>
              ))}
            </Select>
          </FormRow>
          <Switch checked={!draft.detailLinesOff} onChange={(on) => set({ detailLinesOff: !on })} label="行号" hint="每一行前面标上它是第几行" />
          <Switch checked={draft.detailZebra} onChange={(on) => set({ detailZebra: on })} label="斑马纹" hint="隔一行铺一层淡底色，看长内容时不容易串行" />
          <Switch checked={draft.detailTs} onChange={(on) => set({ detailTs: on })} label="时间戳格式化" hint="把内容里的时间戳换成年月日时分秒。秒、毫秒、微秒、纳秒的数字，常见写法的时间字符串都认；鼠标停上去能看到原值" />
          <div className="settings-sub-title">着色高亮</div>
          <div className="muted small settings-intro">
            内容里出现下面这些文字的地方就着色，方便在一大段内容里一眼找到，例如某个错误码、某台设备的编号。格式化视图和文本视图里都生效。
            可用的颜色：
            {Object.entries(HIGHLIGHT_NAMES)
              .map(([name, label]) => label)
              .join('、')}
            。
          </div>
          <HighlightRules value={draft.highlights ?? []} onChange={(next) => set({ highlights: next })} />
        </div>
      )}

      {page === 'store' && (
        <div className="settings-page">
          <div className="settings-intro">新连接默认的历史消息存储。只影响之后新建的连接，已有连接的存储设置在各自的编辑窗口里。</div>
          <FormRow label="总预算" hint="超过后淘汰最旧的消息。主题太多放不下时，条数预算会自动上调">
            <input className="input input-num" type="number" min={1} value={Math.max(1, Math.round(st.maxMsgs))} onChange={(e) => setStore({ maxMsgs: num(e.target.value) })} />
            <span className="form-unit">条</span>
            <input className="input input-num" type="number" min={1} value={Math.max(1, Math.round(st.maxBytes / MB))} onChange={(e) => setStore({ maxBytes: num(e.target.value) * MB })} />
            <span className="form-unit">MB</span>
          </FormRow>
          <FormRow label="每个主题保留" hint="保底的历史不会被别的主题挤掉，上限之内按活跃程度共享名额">
            <span className="form-between">至少</span>
            <input className="input input-num" type="number" min={1} value={Math.max(1, Math.round(st.reserve))} onChange={(e) => setStore({ reserve: num(e.target.value) })} />
            <span className="form-unit">条</span>
            <span className="form-between">至多</span>
            <input className="input input-num" type="number" min={1} value={Math.max(1, Math.round(st.perTopicMax))} onChange={(e) => setStore({ perTopicMax: num(e.target.value) })} />
            <span className="form-unit">条</span>
          </FormRow>
          <FormRow label="单条载荷上限" hint="超过上限的载荷只保留前一段">
            <input className="input input-num" type="number" min={1} value={Math.max(1, Math.round(st.maxPayload / KB))} onChange={(e) => setStore({ maxPayload: num(e.target.value) * KB })} />
            <span className="form-unit">KB</span>
          </FormRow>
          <FormRow label="最近消息列表" hint="所有主题混在一起的那个列表的长度">
            <input className="input input-num" type="number" min={1} value={Math.max(1, Math.round(st.recentSize))} onChange={(e) => setStore({ recentSize: num(e.target.value) })} />
            <span className="form-unit">条</span>
          </FormRow>
          <div className="settings-sub-title">日志</div>
          <div className="muted small settings-intro">
            日志页里的操作记录和收发消息按连接分文件夹（按连接编号固定目录，改名不影响日志位置）、按天存成文本文件并自动滚动压缩（数据目录的 logs 文件夹，不保存翻译），可以回看最近几天的历史消息；超过保留天数或总大小上限的旧日志文件会自动删掉（按时间从最旧的开始删）。保留天数和大小上限在日志页里也能改。
          </div>
          <FormRow label="日志保留天数" hint="默认保留最近 7 天（含今天）。改了之后超期的旧日志文件马上清掉，1～365 天；日志页工具行里也能直接改">
            <input
              className="input input-num"
              type="number"
              min={1}
              max={365}
              value={draft.logDays || 7}
              onChange={(e) => set({ logDays: Math.min(365, num(e.target.value)) })}
            />
            <span className="form-unit">天</span>
          </FormRow>
          <FormRow label="日志总大小上限" hint="单位 MB，0 表示不限。超过上限后从最旧的日志文件开始删，直到不超过上限；正在写的当天文件等滚出去以后再清">
            <input
              className="input input-num"
              type="number"
              min={0}
              max={102400}
              value={draft.logMaxMB ?? 0}
              onChange={(e) => set({ logMaxMB: Math.min(102400, Math.max(0, Math.floor(Number(e.target.value) || 0))) })}
            />
            <span className="form-unit">MB</span>
          </FormRow>
        </div>
      )}

      {page === 'data' && (
        <div className="settings-page">
          <div className="settings-intro">
            连接、设置、发送历史、翻译规范、录制下来的文件和出错记录都统一放在下面的数据目录（根目录）里，程序在里面自动分项存放。
            新环境默认放在用户根目录下的 <code>MsgClient</code> 文件夹里（不依赖程序所在的位置，放在只读目录或新环境里也能直接用）；
            旧版本的默认数据（程序旁边的 <code>data</code> 或系统旧目录）升级后会自动搬到这里，自己指定过目录的继续沿用原来的目录。
            在这里改了目录以后，现有数据会自动转移到新的目录并重新打开程序。密码不放在这里，存在系统的钥匙串里。
          </div>
          {dirs && (
            <>
              <FormRow
                label="数据目录"
                hint={
                  dirs.env
                    ? '由环境变量 MSGCLIENT_DATA 指定，要在环境变量里改'
                    : sameDir(dirs.root, dirs.default)
                      ? '默认目录：用户根目录下的 MsgClient'
                      : dirs.custom
                        ? `在设置里改过的目录；默认目录是 ${dirs.default || '用户根目录下的 MsgClient'}`
                        : `正在使用原来的数据目录；默认目录是 ${dirs.default || '用户根目录下的 MsgClient'}`
                }
              >
                <span className="data-path mono ellipsis" title={dirs.root}>
                  {dirs.root}
                </span>
                <span className="data-actions">
                  <Button onClick={() => void openDir()}>打开文件夹</Button>
                  {!dirs.env && (
                    <Button icon="folderOpen" disabled={changingDir} onClick={() => void pickDataDir()}>
                      更改目录…
                    </Button>
                  )}
                  {!dirs.env && dirs.custom && dirs.default && (
                    <Button disabled={changingDir} title={`改回默认目录 ${dirs.default}`} onClick={() => void moveDataDir(dirs.default)}>
                      恢复默认
                    </Button>
                  )}
                </span>
              </FormRow>
              <FormRow label="占用空间" hint="数据目录里各个文件夹占了多少（含界面缓存、日志等）。改了日志设置或清掉东西以后点“刷新”重新统计">
                <span className="data-usage-total mono">{usage ? fmtBytes(usage.total) : usageBusy ? '统计中…' : '-'}</span>
                <span className="data-actions">
                  <Button icon="refresh" disabled={usageBusy} onClick={() => void loadUsage()}>
                    {usageBusy ? '统计中…' : '刷新'}
                  </Button>
                </span>
              </FormRow>
              {usage && usage.items && usage.items.length > 0 && (
                <div className="data-usage-list" title={usage.at ? `统计于 ${fmtDateTime(usage.at)}` : undefined}>
                  {usage.items.map((it) => (
                    <div key={it.path} className="data-usage-row">
                      <span className="data-usage-name">{DATA_PART_NAMES[it.name] ?? it.name}</span>
                      <span className="data-usage-size mono">{fmtBytes(it.size)}</span>
                    </div>
                  ))}
                </div>
              )}
              {dirs.migrated && (
                <div className="muted small">
                  这一次启动已经把{dirs.migratedFrom ? `原来放在 ${dirs.migratedFrom} 的` : '旧位置的'}数据搬到了这里。
                </div>
              )}
              {dirs.moveError && <Alert kind="warn">{dirs.moveError}</Alert>}
            </>
          )}
          <div className="muted small">想固定到某个目录（例如给命令行录制用）：设置环境变量 MSGCLIENT_DATA，值为一个文件夹的路径；设置后界面上不能再改目录。</div>
        </div>
      )}

      {page === 'ai' && <AiSettingsPage />}

      {page === 'about' && (
        <div className="settings-page">
          <div className="settings-intro">现在装的版本，以及有没有新版本。启动以后一会儿自动查一次，之后每隔几小时再查；有新版本时右上角会出现提示，点开就能下载和安装。</div>
          <FormSection title="版本">
            <FormRow label="当前版本" hint="开源软件，Apache-2.0 许可证">
              <span className="mono">{update?.current ?? ''}</span>
            </FormRow>
            <FormRow label="新版本" hint={update?.checkedAt ? `上次检查 ${fmtDateTime(update.checkedAt)}` : ''}>
              <span className={update?.hasUpdate ? '' : 'muted'}>
                {update?.hasUpdate ? `有新版本 ${update.latest}` : update?.checkedAt ? (update.latest ? `已经是最新（最新发布 ${update.latest}）` : '还没有查到') : '还没有检查过'}
              </span>
              <Button icon="refresh" disabled={!update || update.checking} onClick={() => void checkUpdate()}>
                {update?.checking ? '正在检查…' : '检查更新'}
              </Button>
              {update?.error && <div className="update-error">{update.error}</div>}
              {update?.notes && <div className="update-notes">{update.notes}</div>}
            </FormRow>
            {update?.hasUpdate && !!update.latest && (
              <FormRow label="下载与安装" hint={updateWanted(update, useStore.getState().settings?.updateSkip) ? '' : '这个版本已经被忽略，出了更新的版本会重新提示'}>
                <UpdateActions info={update} skipped />
              </FormRow>
            )}
            <Switch checked={draft.autoUpdate ?? true} onChange={(on) => set({ autoUpdate: on })} label="自动检查新版本" hint="关掉以后只在你点了“检查更新”时才查" />
            <FormRow label="发布页面" hint="更新记录、各个系统的安装包">
              <Button icon="link" onClick={() => void svc.UpdateOpenPage().catch((e) => toast(`打不开浏览器：${errMsg(e)}`, 'error'))}>
                打开发布页面
              </Button>
            </FormRow>
          </FormSection>
        </div>
      )}
    </SideModal>
  )
}
