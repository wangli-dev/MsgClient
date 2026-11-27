// 连接的编辑窗口：新建或修改一个连接，可以先用填好的参数做一次连接测试。
import { useEffect, useState, type ReactNode } from 'react'
import { errMsg, svc } from '../api'
import { useStore } from '../store'
import { COLORS, ICONS, kvToText, linesToText, textToKv, textToLines, type Connection, type ProbeReport, type Subscription } from '../types'
import { Icon } from './Icon'
import { Button, Field, IconButton, KvEditor, Modal, SegTabs, StateBadge } from './ui'

type Tab = 'basic' | 'subs' | 'store' | 'advanced'

/** 解析订阅列表的文本，一行一条，写成“主题过滤器 | 服务质量”，服务质量省略时为 0。 */
function parseSubs(text: string): Subscription[] {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')
    .map((line) => {
      const [filter, qos] = line.split('|').map((s) => s.trim())
      const q = Number(qos)
      return { filter, qos: q === 1 || q === 2 ? q : 0 }
    })
}

/** ConnectionDialog 编辑一个连接。conn 是编辑开始时的内容，编号为空表示新建。 */
export function ConnectionDialog({ conn, onClose }: { conn: Connection; onClose: () => void }) {
  const refresh = useStore((s) => s.refreshConnections)
  const toast = useStore((s) => s.toast)
  const [draft, setDraft] = useState<Connection>(() => structuredClone(conn))
  const [password, setPassword] = useState('')
  // 密码框里显示的是不是明文；编辑已有的连接时，保存过的密码会填进框里，点眼睛才能看见
  const [showPassword, setShowPassword] = useState(false)
  const [passwordLoaded, setPasswordLoaded] = useState(false)
  const [groups, setGroups] = useState<string[]>([])
  const [tab, setTab] = useState<Tab>('basic')
  const [subsText, setSubsText] = useState((conn.subscriptions ?? []).map((s) => `${s.filter} | ${s.qos}`).join('\n'))
  const [mqttHeaders, setMqttHeaders] = useState(conn.mqtt.headers ?? [])
  const [wsHeaders, setWsHeaders] = useState(conn.ws.headers ?? [])
  const [subprotocols, setSubprotocols] = useState(linesToText(conn.ws.subprotocols))
  const [includeText, setIncludeText] = useState(linesToText(conn.filter.include))
  const [excludeText, setExcludeText] = useState(linesToText(conn.filter.exclude))
  const [containsText, setContainsText] = useState(linesToText(conn.filter.containsAny))
  const [report, setReport] = useState<ProbeReport | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    let cancelled = false
    svc.ListGroups()
      .then((list) => {
        if (!cancelled) setGroups(list ?? [])
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [])

  // 编辑已有的连接时把保存的密码取出来填进框里，默认还是遮着的，用户想看的时候点一下眼睛
  useEffect(() => {
    if (!conn.id || !conn.hasPassword) return
    let cancelled = false
    svc.ConnectionPassword(conn.id)
      .then((pw) => {
        if (!cancelled && pw) {
          setPassword(pw)
          setPasswordLoaded(true)
        }
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [conn.id, conn.hasPassword])

  const set = (patch: Partial<Connection>) => setDraft((d) => ({ ...d, ...patch }))
  const setMqtt = (patch: Partial<Connection['mqtt']>) => setDraft((d) => ({ ...d, mqtt: { ...d.mqtt, ...patch } }))
  const setWs = (patch: Partial<Connection['ws']>) => setDraft((d) => ({ ...d, ws: { ...d.ws, ...patch } }))
  const setMqttTls = (patch: Partial<Connection['mqtt']['tls']>) =>
    setDraft((d) => ({ ...d, mqtt: { ...d.mqtt, tls: { ...d.mqtt.tls, ...patch } } }))
  const setWsTls = (patch: Partial<Connection['ws']['tls']>) =>
    setDraft((d) => ({ ...d, ws: { ...d.ws, tls: { ...d.ws.tls, ...patch } } }))

  /** 把窗口上的内容整理成一个连接对象。 */
  const build = (): Connection => ({
    ...draft,
    mqtt: { ...draft.mqtt, broker: draft.mqtt.broker.trim(), headers: textToKv(kvToText(mqttHeaders)) },
    ws: { ...draft.ws, url: draft.ws.url.trim(), headers: textToKv(kvToText(wsHeaders)), subprotocols: textToLines(subprotocols) },
    subscriptions: parseSubs(subsText),
    filter: { ...draft.filter, include: textToLines(includeText), exclude: textToLines(excludeText), containsAny: textToLines(containsText) },
  })

  const doTest = async () => {
    setBusy(true)
    setReport(null)
    try {
      setReport(await svc.TestConnection(build(), password))
    } catch (e) {
      toast(`测试失败：${errMsg(e)}`, 'error')
    } finally {
      setBusy(false)
    }
  }

  const doSave = async () => {
    setBusy(true)
    try {
      await svc.SaveConnection(build(), password)
      // 把填出来的密码删光再保存，就是不要密码了。没取到已保存的密码时，空框表示不修改
      if (passwordLoaded && password === '' && draft.hasPassword) await svc.ClearPassword(draft.id)
      await refresh()
      toast(conn.id ? '连接已保存，重新连接后新的设置才会生效' : '连接已保存')
      onClose()
    } catch (e) {
      toast(errMsg(e), 'error')
    } finally {
      setBusy(false)
    }
  }

  const doClearPassword = async () => {
    try {
      await svc.ClearPassword(draft.id)
      set({ hasPassword: false })
      setPassword('')
      setPasswordLoaded(false)
      toast('已清除保存的密码')
    } catch (e) {
      toast(errMsg(e), 'error')
    }
  }

  const tlsFields = (which: 'mqtt' | 'ws'): ReactNode => {
    const tls = draft[which].tls
    return (
      <div className="tls-box">
        <label className="check">
          <input type="checkbox" checked={tls.insecure} onChange={(e) => (which === 'ws' ? setWsTls : setMqttTls)({ insecure: e.target.checked })} />
          不校验服务器证书（自签证书时使用）
        </label>
        <Field label="CA 证书文件" hint="PEM 格式，可空">
          <input className="input" value={tls.caFile} placeholder="留空用系统内置的根证书" onChange={(e) => (which === 'ws' ? setWsTls : setMqttTls)({ caFile: e.target.value.trim() })} />
        </Field>
        <div className="grid-2">
          <Field label="客户端证书" hint="PEM，双向认证时用">
            <input className="input" value={tls.certFile} onChange={(e) => (which === 'ws' ? setWsTls : setMqttTls)({ certFile: e.target.value.trim() })} />
          </Field>
          <Field label="客户端私钥" hint="PEM">
            <input className="input" value={tls.keyFile} onChange={(e) => (which === 'ws' ? setWsTls : setMqttTls)({ keyFile: e.target.value.trim() })} />
          </Field>
        </div>
      </div>
    )
  }

  // 存储设置里留空表示用默认值
  const storeNum = (v: number) => (v > 0 ? String(v) : '')
  const setStore = (patch: Partial<Connection['store']>) => setDraft((d) => ({ ...d, store: { ...d.store, ...patch } }))
  const numOrNull = (s: string) => {
    const n = Number(s)
    return Number.isFinite(n) && n > 0 ? n : 0
  }

  return (
    <Modal title={conn.id ? `编辑连接：${conn.name}` : '新建连接'} onClose={onClose} width={720}>
      <div className="dialog-tabs">
        <SegTabs<Tab>
          value={tab}
          onChange={setTab}
          items={[
            { value: 'basic', label: '基本' },
            { value: 'subs', label: '订阅' },
            { value: 'store', label: '存储与过滤' },
            { value: 'advanced', label: '高级' },
          ]}
        />
      </div>

      <div className="dialog-page">
        {tab === 'basic' && (
          <>
            <div className="grid-2">
              <Field label="名称">
                <input className="input" autoFocus value={draft.name} placeholder="例如：测试环境" onChange={(e) => set({ name: e.target.value })} />
              </Field>
              <Field label="类型">
                <select className="input" value={draft.protocol} onChange={(e) => set({ protocol: e.target.value })}>
                  <option value="mqtt">MQTT</option>
                  <option value="ws">通用 WebSocket</option>
                </select>
              </Field>
            </div>
            <div className="icon-row">
              <span className="field-label">图标</span>
              <span className="icon-picker">
                {ICONS.map((ic) => (
                  <button key={ic} type="button" className={`icon-opt${draft.icon === ic ? ' is-active' : ''}`} title={ic} onClick={() => set({ icon: ic })}>
                    <Icon name={ic} size={17} />
                  </button>
                ))}
              </span>
              <span className="field-label">颜色</span>
              <span className="color-picker">
                {COLORS.map((c) => (
                  <button
                    key={c.value}
                    type="button"
                    title={c.name}
                    className={`color-opt${draft.color === c.value ? ' is-active' : ''}`}
                    style={{ background: c.value }}
                    onClick={() => set({ color: c.value })}
                  />
                ))}
              </span>
            </div>

            {draft.protocol === 'ws' ? (
              <>
                <Field label="地址" hint="以 ws:// 或 wss:// 开头">
                  <input className="input" value={draft.ws.url} placeholder="wss://example.com/ws" onChange={(e) => setWs({ url: e.target.value })} />
                </Field>
                <Field label="子协议" hint="多个用逗号分隔，可空">
                  <input className="input" value={subprotocols} onChange={(e) => setSubprotocols(e.target.value)} />
                </Field>
                <label className="check">
                  <input type="checkbox" checked={draft.ws.binary} onChange={(e) => setWs({ binary: e.target.checked })} />
                  默认按二进制帧发送
                </label>
              </>
            ) : (
              <>
                <Field label="Broker 地址" hint="可以带协议头：tcp、ssl、ws、wss">
                  <input
                    className="input"
                    value={draft.mqtt.broker}
                    placeholder={draft.mqtt.version === '5' ? 'ssl://example.com:8883 或 wss://example.com/mqtt' : '192.168.1.10:1883'}
                    onChange={(e) => setMqtt({ broker: e.target.value })}
                  />
                </Field>
                <div className="grid-3">
                  <Field label="MQTT 版本">
                    <select className="input" value={draft.mqtt.version} onChange={(e) => setMqtt({ version: e.target.value })}>
                      <option value="3.1.1">3.1.1</option>
                      <option value="5">5.0</option>
                    </select>
                  </Field>
                  <Field label="客户端标识" hint="可空">
                    <input className="input" value={draft.mqtt.clientId} placeholder="留空自动生成" onChange={(e) => setMqtt({ clientId: e.target.value.trim() })} />
                  </Field>
                  <Field label="心跳（秒）">
                    <input className="input" type="number" min={0} value={draft.mqtt.keepAlive} onChange={(e) => setMqtt({ keepAlive: Number(e.target.value) })} />
                  </Field>
                </div>
                <div className="grid-2">
                  <Field label="用户名">
                    <input className="input" autoComplete="off" value={draft.mqtt.username} onChange={(e) => setMqtt({ username: e.target.value })} />
                  </Field>
                  <Field
                    label="密码"
                    hint={
                      !draft.hasPassword
                        ? undefined
                        : passwordLoaded
                          ? password === ''
                            ? '已清空，保存后不再保存密码'
                            : '已保存，可以直接改'
                          : '已保存，留空则不修改'
                    }
                  >
                    <div className="input-group">
                      <input
                        className="input"
                        type={showPassword ? 'text' : 'password'}
                        autoComplete="new-password"
                        spellCheck={false}
                        value={password}
                        onChange={(e) => setPassword(e.target.value)}
                      />
                      <IconButton
                        icon={showPassword ? 'eyeOff' : 'eye'}
                        title={showPassword ? '隐藏密码' : '显示密码'}
                        disabled={password === ''}
                        onClick={() => setShowPassword((v) => !v)}
                      />
                    </div>
                  </Field>
                </div>
                <div className="row">
                  <label className="check">
                    <input type="checkbox" checked={draft.mqtt.cleanSession} onChange={(e) => setMqtt({ cleanSession: e.target.checked })} />
                    干净会话
                  </label>
                  {draft.hasPassword && (
                    <Button icon="close" onClick={() => void doClearPassword()}>
                      清除已保存的密码
                    </Button>
                  )}
                </div>
              </>
            )}

            <div className="grid-2">
              <Field label="延迟字段" hint="可空">
                <input
                  className="input mono"
                  value={draft.latencyField ?? ''}
                  placeholder="例如 timestamp 或 data.ts"
                  onChange={(e) => set({ latencyField: e.target.value.trim() })}
                />
              </Field>
              <Field label="分组" hint="连接列表按自定义分组显示时用">
                <select className="input" value={draft.group ?? ''} onChange={(e) => set({ group: e.target.value })}>
                  <option value="">不分组</option>
                  {groups.map((g) => (
                    <option key={g} value={g}>
                      {g}
                    </option>
                  ))}
                  {/* 这个连接所在的分组已经被删掉了，选项里也要有它，否则下拉框显示不出来 */}
                  {draft.group && !groups.includes(draft.group) && <option value={draft.group}>{draft.group}</option>}
                </select>
              </Field>
            </div>
            <div className="muted small dialog-note">延迟按载荷里这个字段的发送时间计算，秒和毫秒的时间戳、日期文字都认，结果显示在消息列表里。分组可以在连接列表里用拖动或者右键来调整。</div>

            <div className="test-box">
              <div className="row">
                <Button icon="bolt" disabled={busy} onClick={() => void doTest()}>
                  测试连接
                </Button>
                <span className="muted">只做连接和握手，不发布、不订阅，也不保存上面填的内容。</span>
              </div>
              {report && (
                <div className={`test-report ${report.ok ? 'ok' : 'bad'}`}>
                  <div className="test-summary">
                    {report.ok ? <StateBadge state="connected" /> : <Icon name="close" size={14} />}
                    <b>{report.message}</b>
                    <span className="muted">共 {report.millis} 毫秒</span>
                  </div>
                  <table className="test-steps">
                    <tbody>
                      {(report.steps ?? []).map((s) => (
                        <tr key={s.name} className={s.ok ? '' : 'bad'}>
                          <td className="step-name">{s.name}</td>
                          <td className="step-ms">{s.ok ? `${s.millis} ms` : '失败'}</td>
                          <td className={s.ok ? 'muted' : 'err-text'}>{s.ok ? s.detail : s.err}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </>
        )}

        {tab === 'subs' && (
          draft.protocol === 'ws' ? (
            <div className="empty">通用 WebSocket 没有订阅的概念，连上后会收到服务端发来的每一帧。</div>
          ) : (
            <>
              <Field label="连接后自动订阅" hint="一行一条，写成“主题过滤器 | 服务质量”，服务质量省略时为 0">
                <textarea
                  className="input textarea mono"
                  rows={6}
                  value={subsText}
                  placeholder={'thing/# | 0\n$SYS/broker/uptime | 0'}
                  onChange={(e) => setSubsText(e.target.value)}
                />
              </Field>
              <div className="muted small">
                {subsText.trim() === ''
                  ? '没有订阅就收不到消息。生产环境的 Broker 上建议用较窄的过滤器，不要直接订阅 #。'
                  : `共 ${parseSubs(subsText).length} 条订阅。`}
              </div>
            </>
          )
        )}

        {tab === 'store' && (
          <>
            <div className="section-title">历史消息存储</div>
            <div className="muted small">留空用默认值。低频主题的历史不会被高频主题挤掉：每个主题有保底条数，其余名额由活跃主题共享。</div>
            <div className="grid-3">
              <Field label="总预算（条）">
                <input className="input" type="number" min={0} value={storeNum(draft.store.maxMsgs)} placeholder="20000" onChange={(e) => setStore({ maxMsgs: numOrNull(e.target.value) })} />
              </Field>
              <Field label="总预算（MB）">
                <input
                  className="input"
                  type="number"
                  min={0}
                  value={draft.store.maxBytes > 0 ? String(draft.store.maxBytes / 1048576) : ''}
                  placeholder="64"
                  onChange={(e) => setStore({ maxBytes: numOrNull(e.target.value) ? numOrNull(e.target.value) * 1048576 : 0 })}
                />
              </Field>
              <Field label="最近消息列表（条）">
                <input className="input" type="number" min={0} value={storeNum(draft.store.recentSize)} placeholder="2000" onChange={(e) => setStore({ recentSize: numOrNull(e.target.value) })} />
              </Field>
              <Field label="每主题保底（条）">
                <input className="input" type="number" min={0} value={storeNum(draft.store.reserve)} placeholder="20" onChange={(e) => setStore({ reserve: numOrNull(e.target.value) })} />
              </Field>
              <Field label="每主题上限（条）">
                <input className="input" type="number" min={0} value={storeNum(draft.store.perTopicMax)} placeholder="2000" onChange={(e) => setStore({ perTopicMax: numOrNull(e.target.value) })} />
              </Field>
              <Field label="单条载荷上限（KB）">
                <input
                  className="input"
                  type="number"
                  min={0}
                  value={draft.store.maxPayload > 0 ? String(draft.store.maxPayload / 1024) : ''}
                  placeholder="256"
                  onChange={(e) => setStore({ maxPayload: numOrNull(e.target.value) ? numOrNull(e.target.value) * 1024 : 0 })}
                />
              </Field>
            </div>
            <div className="section-title">采集过滤</div>
            <div className="muted small">匹配的消息在计数和存储之前就被丢弃，用来压掉噪声。各项之间是与的关系。</div>
            <div className="grid-2">
              <Field label="只保留这些主题" hint="一行一个，支持 + 和 #">
                <textarea className="input textarea mono" rows={3} value={includeText} placeholder="thing/#" onChange={(e) => setIncludeText(e.target.value)} />
              </Field>
              <Field label="丢弃这些主题">
                <textarea className="input textarea mono" rows={3} value={excludeText} placeholder="$SYS/#" onChange={(e) => setExcludeText(e.target.value)} />
              </Field>
            </div>
            <Field label="载荷包含任一关键字才保留" hint="一行一个">
              <textarea className="input textarea mono" rows={2} value={containsText} onChange={(e) => setContainsText(e.target.value)} />
            </Field>
            <div className="grid-3">
              <Field label="载荷正则">
                <input className="input mono" value={draft.filter.regex} onChange={(e) => set({ filter: { ...draft.filter, regex: e.target.value } })} />
              </Field>
              <Field label="最小字节数">
                <input className="input" type="number" min={0} value={storeNum(draft.filter.minSize)} onChange={(e) => set({ filter: { ...draft.filter, minSize: numOrNull(e.target.value) } })} />
              </Field>
              <Field label="最大字节数">
                <input className="input" type="number" min={0} value={storeNum(draft.filter.maxSize)} onChange={(e) => set({ filter: { ...draft.filter, maxSize: numOrNull(e.target.value) } })} />
              </Field>
            </div>
            <Field label="条件表达式" hint="结果为真才保留">
              <input
                className="input mono"
                value={draft.filter.expr ?? ''}
                placeholder="JSON.battery.capacity < 20"
                onChange={(e) => set({ filter: { ...draft.filter, expr: e.target.value } })}
              />
            </Field>
            <div className="muted small">
              可以用 Topic、Payload（内容文本）、Size（字节数）、QoS、Retain，内容是 JSON 时还可以用 JSON。没有这个字段、内容不是 JSON 或者结果不为真的消息都会被丢弃。
            </div>
          </>
        )}

        {tab === 'advanced' && (
          <>
            <div className="section-title">TLS</div>
            {draft.protocol === 'ws' ? tlsFields('ws') : tlsFields('mqtt')}
            <div className="section-title">额外请求头（WebSocket）</div>
            <div className="muted small">只在地址用 ws:// 或 wss:// 时发送。云厂商常把签名放在这里。</div>
            <KvEditor value={draft.protocol === 'ws' ? wsHeaders : mqttHeaders} onChange={draft.protocol === 'ws' ? setWsHeaders : setMqttHeaders} />
          </>
        )}
      </div>

      <div className="dialog-foot">
        <Button onClick={onClose}>取消</Button>
        <Button kind="primary" disabled={busy || draft.name.trim() === ''} onClick={() => void doSave()}>
          保存
        </Button>
      </div>
    </Modal>
  )
}
