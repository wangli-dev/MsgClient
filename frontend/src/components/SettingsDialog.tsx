// 全局设置的编辑窗口：外观、刷新频率和新连接的默认存储设置。
import { useState } from 'react'
import { errMsg, svc } from '../api'
import { useStore } from '../store'
import type { Settings } from '../types'
import { Button, FormRow, FormSection, Modal } from './ui'

/** SettingsDialog 编辑外观和默认存储设置。 */
export function SettingsDialog({ onClose }: { onClose: () => void }) {
  const settings = useStore((s) => s.settings)
  const toast = useStore((s) => s.toast)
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
    <Modal title="设置" onClose={onClose} width={620}>
      <FormSection title="外观">
        <FormRow label="主题">
          <select className="input" value={draft.theme} onChange={(e) => set({ theme: e.target.value })}>
            <option value="system">跟随系统</option>
            <option value="light">浅色</option>
            <option value="dark">深色</option>
          </select>
        </FormRow>
        <FormRow label="系统主题">
          <label className="check">
            <input type="checkbox" checked={draft.hideSysTopics} onChange={(e) => set({ hideSysTopics: e.target.checked })} />
            隐藏 $ 开头的系统主题
          </label>
          <span className="form-hint">例如 $SYS/broker/…，是 Broker 自己的状态消息</span>
        </FormRow>
        <FormRow label="界面刷新间隔" hint="消息特别多的时候调大一些，界面占用更低">
          <select className="input" value={draft.uiRefreshMs} onChange={(e) => set({ uiRefreshMs: Number(e.target.value) })}>
            {[150, 250, 500, 1000, 2000].map((ms) => (
              <option key={ms} value={ms}>
                {ms} 毫秒
              </option>
            ))}
          </select>
        </FormRow>
      </FormSection>

      <FormSection title="新连接的默认存储" note="只影响之后新建的连接。已有连接的存储设置在各自的编辑窗口里。">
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
      </FormSection>

      <div className="dialog-foot">
        <Button onClick={onClose}>取消</Button>
        <Button kind="primary" onClick={() => void doSave()}>
          保存
        </Button>
      </div>
    </Modal>
  )
}
