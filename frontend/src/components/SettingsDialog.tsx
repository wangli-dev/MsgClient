// 全局设置的窗口。左边一列是分类，右边是选中的那一类：外观、主题树、消息列表、消息详情、新连接的默认存储。
// 改了先不生效，点了“保存”才存盘；消息列表和消息详情里也有同样几个开关，在那里改是立刻生效的。
import { useState } from 'react'
import { errMsg, svc } from '../api'
import { useStore } from '../store'
import { HIGHLIGHT_NAMES, type Settings } from '../types'
import { HighlightRules } from './HighlightRules'
import { Button, FormRow, SideModal, Switch } from './ui'

type Page = 'look' | 'tree' | 'messages' | 'detail' | 'store'

/** SettingsDialog 编辑全局设置。 */
export function SettingsDialog({ onClose }: { onClose: () => void }) {
  const settings = useStore((s) => s.settings)
  const toast = useStore((s) => s.toast)
  const [page, setPage] = useState<Page>('look')
  const [draft, setDraft] = useState<Settings>(() => structuredClone(settings ?? ({} as Settings)))

  const set = (patch: Partial<Settings>) => setDraft((d) => ({ ...d, ...patch }))
  const setStore = (patch: Partial<Settings['store']>) => setDraft((d) => ({ ...d, store: { ...d.store, ...patch } }))
  /** 把输入框里的文字变成不小于 1 的整数。 */
  const num = (s: string) => Math.max(1, Math.floor(Number(s) || 0))
  const MB = 1048576
  const KB = 1024

  const doSave = async () => {
    try {
      await svc.SaveSettings(draft)
      await useStore.getState().init()
      onClose()
    } catch (e) {
      toast(`保存设置失败：${errMsg(e)}`, 'error')
    }
  }

  if (!settings) return null
  const st = draft.store

  return (
    <SideModal<Page>
      title="设置"
      nav={[
        { value: 'look', label: '外观', icon: 'sun' },
        { value: 'tree', label: '主题树', icon: 'tree' },
        { value: 'messages', label: '消息列表', icon: 'messages' },
        { value: 'detail', label: '消息详情', icon: 'panelRight' },
        { value: 'store', label: '默认存储', icon: 'database' },
      ]}
      value={page}
      onChange={setPage}
      onClose={onClose}
      width={880}
      foot={
        <>
          <span className="muted small">点了“保存”才生效，并且记下来。主题树、消息列表和消息详情里同样的开关，在那几个抽屉里改是立刻生效的。</span>
          <span className="spacer" />
          <Button onClick={onClose}>取消</Button>
          <Button kind="primary" onClick={() => void doSave()}>
            保存
          </Button>
        </>
      }
    >
      {page === 'look' && (
        <div className="settings-page">
          <div className="settings-intro">界面的配色和刷新的快慢。</div>
          <FormRow label="主题" hint="跟随系统时，系统切换深浅色这里也跟着换">
            <select className="input" value={draft.theme} onChange={(e) => set({ theme: e.target.value })}>
              <option value="system">跟随系统</option>
              <option value="light">浅色</option>
              <option value="dark">深色</option>
            </select>
          </FormRow>
          <FormRow label="界面刷新间隔" hint="多久从桌面端取一次新消息。消息特别多的时候调大一些，界面占用更低">
            <select className="input" value={draft.uiRefreshMs} onChange={(e) => set({ uiRefreshMs: Number(e.target.value) })}>
              {[150, 250, 500, 1000, 2000].map((ms) => (
                <option key={ms} value={ms}>
                  {ms} 毫秒
                </option>
              ))}
            </select>
          </FormRow>
        </div>
      )}

      {page === 'tree' && (
        <div className="settings-page">
          <div className="settings-intro">主题树里显示什么。这几项是以后新打开的连接的默认样子；当前这条连接上，主题抽屉右上角的“显示”里也能改。</div>
          <Switch checked={draft.treeCounts} onChange={(on) => set({ treeCounts: on })} label="消息数" hint="每个主题收到了多少条。数量本来就有，显示出来不花额外的力气" />
          <Switch checked={draft.treeRates} onChange={(on) => set({ treeRates: on })} label="频率" hint="每个主题最近的速率。统计要每秒把活跃的主题都过一遍，主题多、消息密时很占处理器，看完记得关" />
          <Switch checked={draft.treeLast} onChange={(on) => set({ treeLast: on })} label="最新消息" hint="每一行下面显示名下最新的一条消息和它相对上一条的变化。关着时一行只有一个主题，更清爽" />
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
          <Switch checked={draft.msgTopic} onChange={(on) => set({ msgTopic: on })} label="主题" hint="每一行标出这条消息属于哪个主题。选的是父主题、或者不显示内容时一定会标" />
          <Switch checked={draft.msgContent} onChange={(on) => set({ msgContent: on })} label="消息内容" hint="每一行显示内容的前一段和它相对上一条的变化。关掉之后每行只有时间、标签和翻译" />
          <Switch checked={draft.msgHover} onChange={(on) => set({ msgHover: on })} label="悬浮预览" hint="鼠标停在一行上时浮出这条消息的完整内容。嫌它挡东西就关掉" />
          <FormRow label="字号" hint="消息列表里文字的大小，11 到 16">
            <select className="input" value={draft.msgFont} onChange={(e) => set({ msgFont: Number(e.target.value) })}>
              {[11, 12, 13, 14, 15, 16].map((n) => (
                <option key={n} value={n}>
                  {n}
                </option>
              ))}
            </select>
          </FormRow>
          <FormRow label="内容长度" hint="一行里最多显示多少个字符的内容，超出的截掉。完整内容在悬浮预览和详情里">
            <select className="input" value={draft.msgLen} onChange={(e) => set({ msgLen: Number(e.target.value) })}>
              {[40, 80, 120, 200, 240].map((n) => (
                <option key={n} value={n}>
                  最多 {n} 个字符
                </option>
              ))}
            </select>
          </FormRow>
        </div>
      )}

      {page === 'detail' && (
        <div className="settings-page">
          <div className="settings-intro">详情里的格式化视图怎么显示。详情右上角的“显示”里有同样的几项，在那里改是立刻生效的。</div>
          <FormRow label="默认展开" hint="前几层按层展开、格式化，更深的层收成一行能换行的文字。看的时候能随时全部展开">
            <div className="depth-step">
              <select className="input input-sm" value={draft.detailDepth} onChange={(e) => set({ detailDepth: Number(e.target.value) })}>
                {Array.from({ length: 13 }, (_, n) => (
                  <option key={n} value={n}>
                    {n} 层
                  </option>
                ))}
              </select>
            </div>
          </FormRow>
          <Switch checked={!draft.detailLinesOff} onChange={(on) => set({ detailLinesOff: !on })} label="行号" hint="每一行前面标上它是第几行" />
          <Switch checked={draft.detailZebra} onChange={(on) => set({ detailZebra: on })} label="斑马纹" hint="隔一行铺一层淡底色，看长内容时不容易串行" />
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
        </div>
      )}
    </SideModal>
  )
}
