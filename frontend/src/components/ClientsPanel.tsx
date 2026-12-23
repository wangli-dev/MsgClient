// 客户端抽屉：这个连接自己这个客户端的信息，加上 Broker 上别的客户端——客户端标识、用户名、地址、协议版本、订阅的主题。
// 别的客户端有两个来源：监听 Broker 报告的上下线事件（EMQX 一类的 Broker 支持），或者通过 Broker 的管理接口一次取回全部。
import { useEffect, useMemo, useState } from 'react'
import { errMsg, svc } from '../api'
import { fmtAgo, fmtDateTime, fmtElapsed, fmtNum } from '../format'
import { useStore, useUiInterval } from '../store'
import type { BrokerAPI, BrokerAPITest, ClientInfo, ClientList } from '../types'
import { isMqttProtocol } from '../types'
import { Icon } from './Icon'
import { Select, Button, Field, IconButton, Modal } from './ui'

interface Props {
  connId: string
}

/** ClientsPanel 显示一个连接的客户端信息。 */
export function ClientsPanel({ connId }: Props) {
  const toast = useStore((s) => s.toast)
  const protocol = useStore((s) => s.connections.find((c) => c.id === connId)?.protocol ?? 'mqtt')
  const [list, setList] = useState<ClientList | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [query, setQuery] = useState('')
  // 展开看订阅的那个客户端
  const [openId, setOpenId] = useState<string | null>(null)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [settings, setSettings] = useState<BrokerAPI>({ url: '', key: '', version: '' })
  const [secret, setSecret] = useState('')
  // 密码框里显示的是不是明文
  const [showSecret, setShowSecret] = useState(false)
  // “测试并识别”的结果；没测过，或者改了上面的输入框之后为空
  const [test, setTest] = useState<BrokerAPITest | null>(null)
  // 面板开着的时候界面上的时间要跟着走（面板只在打开时才挂载，关了不跑定时器）
  const [now, setNow] = useState(Date.now())

  const load = async () => {
    try {
      setList(await svc.Clients(connId))
    } catch {
      // 连接关了
    }
  }

  // 界面刷新的节拍：窗口在后台时放慢，最小化或者离开久了就停（见 store 的 UiCadence）
  const pollMs = useUiInterval(2000)
  const clockMs = useUiInterval(1000)
  useEffect(() => {
    void load()
    if (pollMs === 0) return
    const timer = window.setInterval(() => {
      void load()
      setNow(Date.now())
    }, pollMs)
    // 取进度和时钟同一个节拍时不另起定时器
    const clock = clockMs !== pollMs ? window.setInterval(() => setNow(Date.now()), clockMs) : 0
    return () => {
      window.clearInterval(timer)
      window.clearInterval(clock)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connId, pollMs, clockMs])

  /** 打开或者关闭对上下线事件的监听。 */
  const toggleListen = async () => {
    setBusy(true)
    setError('')
    try {
      await svc.ListenClientEvents(connId, !list?.listening)
      await load()
    } catch (e) {
      setError(errMsg(e))
    } finally {
      setBusy(false)
    }
  }

  /** 通过管理接口取回全部客户端。 */
  const fetchAll = async () => {
    setBusy(true)
    setError('')
    try {
      const n = await svc.FetchClients(connId)
      toast(`从管理接口取到了 ${n} 个客户端`)
    } catch (e) {
      setError(errMsg(e))
    } finally {
      setBusy(false)
      await load()
    }
  }

  /** 打开管理接口的设置窗口，把已经保存的填进去。 */
  const openSettings = () => {
    setSettings({ url: list?.api?.url ?? '', key: list?.api?.key ?? '', version: list?.api?.version ?? '' })
    setSecret('')
    setTest(null)
    setSettingsOpen(true)
  }

  const saveSettings = async () => {
    setBusy(true)
    try {
      await svc.SetBrokerAPI(connId, { url: settings.url ?? '', key: settings.key ?? '', version: settings.version ?? '' }, secret)
      setSettingsOpen(false)
      await load()
    } catch (e) {
      toast(errMsg(e), 'error')
    } finally {
      setBusy(false)
    }
  }

  const clearSettings = async () => {
    setBusy(true)
    try {
      await svc.SetBrokerAPI(connId, { url: '', key: '', version: '' }, '')
      setSettingsOpen(false)
      await load()
    } catch (e) {
      toast(errMsg(e), 'error')
    } finally {
      setBusy(false)
    }
  }

  const q = query.trim().toLowerCase()
  const shown = useMemo(() => (list?.clients ?? []).filter((c) => q === '' || `${c.id} ${c.username} ${c.ip}`.toLowerCase().includes(q)), [list, q])
  const online = (list?.clients ?? []).filter((c) => c.state === 'connected').length

  const copy = (text: string) => {
    void svc.ClipboardSetText(text)
    toast('已复制')
  }

  const self = list?.self

  return (
    <div className="clients-panel">
      <div className="clients-body">
        <div className="card">
          <div className="card-title">本机的这个客户端</div>
          {self && (
            <div className="kv-grid">
              <span className="kv-k">客户端标识</span>
              <span className="kv-v mono selectable" title="点击复制" onClick={() => copy(self.id)}>
                {self.id || '–'}
                {self.assignedId && <span className="tag">服务器分配</span>}
              </span>
              <span className="kv-k">用户名</span>
              <span className="kv-v selectable">{self.username || '–'}</span>
              <span className="kv-k">协议</span>
              <span className="kv-v">{self.protocol}</span>
              {/* 阿里云的连接把签名的这几项也列出来：用户名是算出来的，客户端标识是 Group ID@@@设备 ID（2026-12-17 用户：状态展示不全） */}
              {!!self.instanceId && (
                <>
                  <span className="kv-k">实例 ID</span>
                  <span className="kv-v mono selectable" title="点击复制" onClick={() => copy(self.instanceId)}>
                    {self.instanceId}
                  </span>
                  <span className="kv-k">Group ID</span>
                  <span className="kv-v mono selectable" title="点击复制" onClick={() => copy(self.groupId)}>
                    {self.groupId}
                  </span>
                  <span className="kv-k">设备 ID</span>
                  <span className="kv-v mono selectable" title="点击复制" onClick={() => copy(self.deviceId)}>
                    {self.deviceId}
                  </span>
                  <span className="kv-k">AccessKey ID</span>
                  <span className="kv-v mono selectable" title="点击复制" onClick={() => copy(self.accessKeyId)}>
                    {self.accessKeyId}
                  </span>
                </>
              )}
              <span className="kv-k">连接地址</span>
              <span className="kv-v mono selectable" title="点击复制" onClick={() => copy(self.address)}>
                {self.address}
              </span>
              <span className="kv-k">本机地址</span>
              <span className="kv-v mono selectable">{self.local || '–'}</span>
              {/* 阿里云也是 MQTT，这三项照常显示（原来只认 mqtt，阿里云的连接上少三行，2026-12-17 用户） */}
              {isMqttProtocol(protocol) && (
                <>
                  <span className="kv-k">心跳</span>
                  <span className="kv-v">{self.keepalive > 0 ? `${self.keepalive} 秒` : '–'}</span>
                  <span className="kv-k">干净会话</span>
                  <span className="kv-v">{self.cleanSession ? '是' : '否'}</span>
                  <span className="kv-k">上次的会话</span>
                  <span className="kv-v" title="服务器上留没留着这个客户端上一次的会话。用了干净会话，或者第一次连，就是没留">
                    {self.state === 'connected' ? (self.sessionPresent ? '还在' : '没有') : '–'}
                  </span>
                </>
              )}
              <span className="kv-k">连接时间</span>
              <span className="kv-v" title={self.connectedAt ? fmtDateTime(self.connectedAt) : undefined}>
                {self.connectedAt ? `${fmtDateTime(self.connectedAt)}（已连 ${fmtElapsed(now - self.connectedAt)}）` : '–'}
              </span>
              <span className="kv-k">状态</span>
              <span className={'kv-v state-' + self.state}>{STATE_TEXT[self.state] ?? self.state}</span>
              <span className="kv-k">订阅</span>
              <span className="kv-v">
                {self.subs && self.subs.length > 0 ? (
                  <span className="sub-chips">
                    {self.subs.map((s) => (
                      <button key={s.filter} type="button" className="sub-chip mono" title={`${s.filter}${s.qos > 0 ? `　服务质量 ${s.qos}` : ''}\n点击复制`} onClick={() => copy(s.filter)}>
                        {s.filter}
                        {s.qos > 0 && <span className="muted"> q{s.qos}</span>}
                      </button>
                    ))}
                  </span>
                ) : (
                  <span className="muted">没有订阅</span>
                )}
              </span>
            </div>
          )}
        </div>

        {isMqttProtocol(protocol) && (
          <div className="card">
            <div className="card-title">
              Broker 上的其他客户端
              <span className="muted small">{list?.clients ? `共 ${fmtNum(list.clients.length)} 个，在线 ${online} 个` : ''}</span>
            </div>
            {protocol === 'aliyun' ? (
              // 阿里云的实例不允许订阅 Broker 的系统主题（$SYS），管理接口也只支持 EMQX，这两种方式都用不上。
              // 原来整张卡不显示，看上去像少了一块；现在写明原因
              <div className="muted small card-note">
                阿里云的实例不允许订阅 Broker 的系统主题，也没有这里能用的管理接口，所以列不出别的客户端和它们的订阅。哪个客户端在线、订阅了什么，请到阿里云控制台这个实例的页面里看。
              </div>
            ) : (
              <>
            <div className="muted small card-note">
              列出别的客户端要 Broker 配合，各家的做法不一样，下面两种方式都是能用到哪种用哪种：
              <b>监听上下线事件</b>
              替你订阅 Broker 的 $SYS 上下线主题。只要这条连接收到了这种消息（主题树里照样看得到），有客户端连上或断开就记到下面，
              适合盯着看，但看不到订阅了什么；
              <b>管理接口</b>
              一次取回全部客户端和它们的订阅，目前支持 EMQX。账号可以直接填控制台的管理员账号和密码，也可以填控制台里建的 API 密钥。
            </div>
            {error && <div className="err-text small">{error}</div>}
            <div className="clients-bar">
              <button type="button" className={'chip-btn' + (list?.listening ? ' is-on is-live' : '')} disabled={busy || !self || self.state !== 'connected'} title="向 Broker 订阅客户端上下线事件。Broker 不支持或者不允许订阅 $SYS 主题时会提示" onClick={() => void toggleListen()}>
                <i className="live-dot" />
                {list?.listening ? '正在监听上下线' : '监听上下线事件'}
              </button>
              <Button icon="refresh" disabled={busy} title="通过 Broker 的管理接口取回全部客户端和订阅" onClick={() => void fetchAll()}>
                从管理接口刷新
              </Button>
              <IconButton icon="gear" title="管理接口的设置：地址、版本、账号和密码" onClick={openSettings} />
              <span className="spacer" />
              <div className="inline-filter">
                <Icon name="search" size={13} />
                <input className="input" placeholder="筛选客户端…" value={query} onChange={(e) => setQuery(e.target.value)} />
              </div>
            </div>
            {shown.length === 0 ? (
              <div className="empty small">{q ? '没有匹配的客户端' : list?.listening ? '还没收到上下线事件。开着监听之后，有客户端连上或断开就会出现在这里。' : '点上面的按钮开始。'}</div>
            ) : (
              <div className="clients-table">
                <div className="clients-row clients-row-head">
                  <span>客户端标识</span>
                  <span>用户名</span>
                  <span>地址</span>
                  <span>版本</span>
                  <span>订阅</span>
                  <span>连上时间</span>
                </div>
                {shown.map((c) => (
                  <ClientRows key={c.id} c={c} open={openId === c.id} now={now} onToggle={() => setOpenId(openId === c.id ? null : c.id)} onCopy={copy} />
                ))}
              </div>
            )}
              </>
            )}
          </div>
        )}
      </div>

      {settingsOpen && (
        <Modal title="Broker 的管理接口" onClose={() => setSettingsOpen(false)} width={600} sizeKey="broker-api">
          <div className="dialog-page">
          <div className="muted small dialog-intro">
            用来列出 Broker 上全部的客户端和它们的订阅、服务器上全部的主题，以及在服务器上追踪日志。目前支持 EMQX 4、5、6：
            EMQX 5/6 可以填控制台的管理员账号和密码（和浏览器登录控制台用的一样），也可以填在控制台里建的 API 密钥；EMQX 4 填控制台的用户名和密码。密码存在系统钥匙串里，不进配置文件。
          </div>
          <Field label="接口地址" hint="留空时按连接的地址推算，同一台主机的 18083 端口">
            <input
              className="input mono"
              value={settings.url ?? ''}
              placeholder="http://192.168.1.10:18083"
              spellCheck={false}
              onChange={(e) => {
                setSettings({ ...settings, url: e.target.value })
                setTest(null)
              }}
            />
            <span className="field-hint">也可以直接把浏览器里控制台页面的地址粘贴进来，或者只填“主机:端口”。</span>
          </Field>
          <div className="grid-2">
            <Field label="EMQX 版本">
              <Select
                className="input"
                value={settings.version ?? ''}
                onChange={(v) => {
                  setSettings({ ...settings, version: v })
                  setTest(null)
                }}
              >
                <option value="">自动识别</option>
                <option value="5">5.x</option>
                <option value="4">4.x</option>
              </Select>
            </Field>
            <Field label="账号" hint="控制台的管理员用户名，或者 API Key">
              <input
                className="input mono"
                autoComplete="off"
                value={settings.key ?? ''}
                onChange={(e) => {
                  setSettings({ ...settings, key: e.target.value })
                  setTest(null)
                }}
              />
            </Field>
          </div>
          <Field label="密码" hint={list?.hasSecret ? (secret === '' ? '已保存，留空则不修改' : '已保存，可以直接改') : '控制台账号的密码，或者 API Secret'}>
            <div className="row">
              <input
                className="input grow"
                type={showSecret ? 'text' : 'password'}
                autoComplete="new-password"
                spellCheck={false}
                value={secret}
                onChange={(e) => {
                  setSecret(e.target.value)
                  setTest(null)
                }}
              />
              <IconButton icon={showSecret ? 'eyeOff' : 'eye'} title={showSecret ? '隐藏密码' : '显示密码'} onClick={() => setShowSecret((v) => !v)} />
            </div>
          </Field>
          {/* 先试一下再保存：连没连上、是哪个版本的服务器、上面有多少个客户端 */}
          <div className="api-test">
            <Button
              disabled={busy}
              onClick={async () => {
                setBusy(true)
                try {
                  setTest(await svc.TestBrokerAPI(connId, { url: settings.url ?? '', key: settings.key ?? '', version: settings.version ?? '' }, secret))
                } catch (e) {
                  setTest({ ok: false, message: errMsg(e), version: '', clients: 0, millis: 0 })
                } finally {
                  setBusy(false)
                }
              }}
            >
              测试并识别
            </Button>
            {test && (
              <span className={'api-test-result ' + (test.ok ? 'is-ok' : 'is-bad')} title={test.ok && test.clients > 0 ? `服务器上现在有 ${test.clients} 个客户端` : undefined}>
                {test.message}
                {test.millis > 0 && `（${test.millis} 毫秒）`}
              </span>
            )}
          </div>
          </div>
          <div className="dialog-foot">
            {list?.api && (
              <Button disabled={busy} onClick={() => void clearSettings()}>
                不再使用
              </Button>
            )}
            <span className="spacer" />
            <Button onClick={() => setSettingsOpen(false)}>取消</Button>
            <Button kind="primary" disabled={busy} onClick={() => void saveSettings()}>
              保存
            </Button>
          </div>
        </Modal>
      )}
    </div>
  )
}

/** 会话状态的中文说法。 */
const STATE_TEXT: Record<string, string> = { connecting: '连接中', connected: '已连接', reconnecting: '重连中', disconnected: '已断开' }

interface RowProps {
  c: ClientInfo
  open: boolean
  now: number
  onToggle: () => void
  onCopy: (text: string) => void
}

/** ClientRows 是表里的一个客户端：一行摘要，展开后是它订阅的主题。 */
function ClientRows({ c, open, now, onToggle, onCopy }: RowProps) {
  return (
    <>
      <div className={'clients-row' + (c.state === 'connected' ? '' : ' is-off') + (open ? ' is-open' : '')} onClick={onToggle} title="点击展开或者收起它的订阅">
        <span className="mono ellipsis" title={c.id}>
          <i className={'live-dot' + (c.state === 'connected' ? '' : ' is-off')} />
          {c.id}
        </span>
        <span className="ellipsis">{c.username || '–'}</span>
        <span className="mono ellipsis">{c.ip ? (c.port ? `${c.ip}:${c.port}` : c.ip) : '–'}</span>
        <span className="nowrap">{c.protoVer || '–'}</span>
        <span className="nowrap">{c.subs && c.subs.length > 0 ? `${c.subs.length} 个` : c.source === 'api' ? '没有' : '–'}</span>
        <span className="nowrap" title={c.connectedAt ? fmtDateTime(c.connectedAt) : '不知道'}>
          {c.connectedAt ? fmtAgo(c.connectedAt, now) : '–'}
        </span>
      </div>
      {open && (
        <div className="clients-detail">
          <div className="kv-grid">
            <span className="kv-k">状态</span>
            <span className={'kv-v state-' + (c.state === 'connected' ? 'connected' : 'disconnected')}>{c.state === 'connected' ? '在线' : '已断开'}</span>
            {c.keepalive > 0 && (
              <>
                <span className="kv-k">心跳</span>
                <span className="kv-v">{c.keepalive} 秒</span>
              </>
            )}
            {c.node && (
              <>
                <span className="kv-k">节点</span>
                <span className="kv-v mono">{c.node}</span>
              </>
            )}
            {c.connectedAt > 0 && (
              <>
                <span className="kv-k">连上时间</span>
                <span className="kv-v">{fmtDateTime(c.connectedAt)}</span>
              </>
            )}
            <span className="kv-k">信息来源</span>
            <span className="kv-v">{c.source === 'api' ? '管理接口' : '上下线事件'}</span>
            <span className="kv-k">订阅的主题</span>
            <span className="kv-v">
              {c.subs && c.subs.length > 0 ? (
                <span className="sub-chips">
                  {c.subs.map((s, i) => (
                    <button key={i} type="button" className="sub-chip mono" title={`${s.filter}${s.qos > 0 ? `　服务质量 ${s.qos}` : ''}\n点击复制`} onClick={() => onCopy(s.filter)}>
                      {s.filter}
                      {s.qos > 0 && <span className="muted"> q{s.qos}</span>}
                    </button>
                  ))}
                </span>
              ) : (
                <span className="muted">{c.source === 'api' ? '没有订阅' : '上下线事件里没有订阅信息，可以从管理接口取'}</span>
              )}
            </span>
          </div>
        </div>
      )}
    </>
  )
}
