// 连接的编辑窗口：新建或修改一个连接，可以先用填好的参数做一次连接测试。
import { useEffect, useState, type ReactNode } from 'react'
import { errMsg, svc } from '../api'
import { useStore } from '../store'
import {
  COLORS, ICONS, SPEC_ALL, canSubscribe, emptyModbus, kvToText, linesToText, splitProtocols, textToKv, textToLines, tidyWsHeaders, withSerialDefaults,
  type Connection, type KafkaTopic, type KV, type ProbeReport, type Subscription,
} from '../types'
import { Icon } from './Icon'
import { ModbusForm, RabbitForm, RedisForm, RocketForm, SerialForm } from './ProtocolForms'
import { Select, Button, Field, IconButton, KvEditor, Modal, SegTabs, StateBadge } from './ui'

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

/** “测试连接”按钮旁边的那句说明：测试到底做了什么、没做什么。 */
function testHint(protocol: string): string {
  switch (protocol) {
    case 'serial':
      return '只把串口打开再关上，不收发数据，也不保存上面填的内容。打开串口时有些板子（例如 Arduino）会复位一下。'
    case 'modbus':
      return '只连一次从站、读第一个采集点，不写任何数据，也不保存上面填的内容。'
    case 'mqtt':
      return '逐步连上去握手，最后把“订阅”页里填的过滤器真的发给服务器核对一遍（服务器会拒绝权限不够的订阅），不发布、不消费，也不保存上面填的内容。测试用的是干净会话，断开即销毁。'
    default:
      return '只做连接和握手（Kafka、RocketMQ 再取一次主题清单），不发布、不消费，也不保存上面填的内容。'
  }
}

/** 打开编辑窗口时整理过通用 WebSocket 的请求头，就说一声整理了什么。 */
function wsTidyNote(t: { moved: number; dropped: number }): string {
  const parts: string[] = []
  if (t.moved > 0) parts.push(`请求头里的 ${t.moved} 行 Sec-WebSocket-Protocol 已经填到上面的“子协议”一栏`)
  if (t.dropped > 0) parts.push(`去掉了 ${t.dropped} 个握手专用的请求头（Sec-WebSocket-Key 这一类，它们由程序生成）`)
  return parts.join('；') + '。'
}

/** 同上，MQTT 的：子协议固定是 mqtt，请求头里的 Sec-WebSocket-Protocol 不用填，一并去掉。 */
function mqttTidyNote(t: { moved: number; dropped: number }): string {
  return `去掉了 ${t.moved + t.dropped} 个握手专用的请求头（Sec-WebSocket-Key、Sec-WebSocket-Protocol 这一类，它们由程序生成）。`
}

/** ConnectionDialog 编辑一个连接。conn 是编辑开始时的内容，编号为空表示新建。 */
export function ConnectionDialog({ conn, onClose }: { conn: Connection; onClose: () => void }) {
  const refresh = useStore((s) => s.refreshConnections)
  const bumpSpec = useStore((s) => s.bumpSpec)
  const toast = useStore((s) => s.toast)
  const [draft, setDraft] = useState<Connection>(() => {
    const d = structuredClone(conn)
    // 旧的连接配置里还没有 Kafka 这一块，补上默认值
    if (!d.kafka) d.kafka = { brokers: [], secure: false, tls: null, username: '', mechanism: 'PLAIN', group: '', start: 'end', topics: [] }
    // 第五轮之前存的配置里还没有 Redis、RabbitMQ、RocketMQ 这几块，补上默认值
    if (!d.redis) d.redis = { address: '', db: 0, secure: false, mode: 'pubsub', start: 'end', sep: ':', username: '', tls: null }
    if (!d.rabbitmq) d.rabbitmq = { url: '', vhost: '', sep: '/', username: '', manageUrl: '', tls: null }
    if (!d.rocketmq) d.rocketmq = { namesrv: [], group: '', start: 'end', topics: [], accessKey: '' }
    // 第六轮之前存的配置里没有串口、Modbus 这两块，补上默认值。串口参数里为 0 的项也按默认值补齐，下拉框里才对得上
    d.serial = withSerialDefaults(d.serial)
    d.modbus = { ...emptyModbus(), ...d.modbus, mode: d.modbus?.mode || 'tcp', serial: withSerialDefaults(d.modbus?.serial, 9600), points: d.modbus?.points ?? [] }
    return d
  })
  const [password, setPassword] = useState('')
  // 密码框里显示的是不是明文；编辑已有的连接时，保存过的密码会填进框里，点眼睛才能看见
  const [showPassword, setShowPassword] = useState(false)
  const [passwordLoaded, setPasswordLoaded] = useState(false)
  const [groups, setGroups] = useState<string[]>([])
  const [tab, setTab] = useState<Tab>('basic')
  const [subsText, setSubsText] = useState((conn.subscriptions ?? []).map((s) => `${s.filter} | ${s.qos}`).join('\n'))
  // 打开时就把 WebSocket 的额外请求头整理好（见 tidyWsHeaders）：请求头里的 Sec-WebSocket-Protocol 挪进“子协议”一栏，
  // 握手专用的其他头去掉。整理过什么记下来，在窗口里说一声，免得用户发现请求头少了几行不知道怎么回事
  const wsTidy = tidyWsHeaders(conn.ws.headers, conn.ws.subprotocols)
  const mqttTidy = tidyWsHeaders(conn.mqtt.headers)
  const [mqttHeaders, setMqttHeaders] = useState(mqttTidy.headers)
  // Kafka 的参数。Broker 地址一行一个；topics 是从 Broker 取回的主题清单，给“选主题”用
  const [kafkaBrokersText, setKafkaBrokersText] = useState(linesToText(conn.kafka?.brokers ?? []))
  const [kafkaTopics, setKafkaTopics] = useState<KafkaTopic[] | null>(null)
  const [kafkaTopicsBusy, setKafkaTopicsBusy] = useState(false)
  const [kafkaTopicsErr, setKafkaTopicsErr] = useState('')
  const [wsHeaders, setWsHeaders] = useState(wsTidy.headers)
  // 多个子协议用逗号分隔，和下面提示里写的一致
  const [subprotocols, setSubprotocols] = useState(wsTidy.subs.join(', '))
  // 请求头自动整理之后的一句说明：打开窗口时整理过、或者用户填完之后挪过，都说一声整理了什么
  const [wsNote, setWsNote] = useState(wsTidy.moved > 0 || wsTidy.dropped > 0 ? `打开时已自动整理：${wsTidyNote(wsTidy)}` : '')
  const [mqttNote, setMqttNote] = useState(mqttTidy.moved > 0 || mqttTidy.dropped > 0 ? `打开时已自动整理：${mqttTidyNote(mqttTidy)}` : '')
  const [includeText, setIncludeText] = useState(linesToText(conn.filter.include))
  const [excludeText, setExcludeText] = useState(linesToText(conn.filter.exclude))
  const [containsText, setContainsText] = useState(linesToText(conn.filter.containsAny))
  const [report, setReport] = useState<ProbeReport | null>(null)
  const [busy, setBusy] = useState(false)
  // 这条连接正开着时它实际在用的客户端标识（留空自动生成时和配置里的不一样），问一次桌面端；连接没开着就为空
  const [actualClientId, setActualClientId] = useState('')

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

  // 只在编辑已有连接时问一次：连接开着才拿得到实际在用的客户端标识，没开着、或者请求失败都保持空
  useEffect(() => {
    if (!conn.id || conn.protocol !== 'mqtt') return
    let cancelled = false
    svc.Clients(conn.id)
      .then((list) => {
        if (!cancelled && list?.self?.id) setActualClientId(list.self.id)
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [conn.id, conn.protocol])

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
  const setKafka = (patch: Partial<Connection['kafka']>) => setDraft((d) => ({ ...d, kafka: { ...d.kafka, ...patch } }))
  const setRedis = (patch: Partial<Connection['redis']>) => setDraft((d) => ({ ...d, redis: { ...d.redis, ...patch } }))
  const setRabbit = (patch: Partial<Connection['rabbitmq']>) => setDraft((d) => ({ ...d, rabbitmq: { ...d.rabbitmq, ...patch } }))
  const setRocket = (patch: Partial<Connection['rocketmq']>) => setDraft((d) => ({ ...d, rocketmq: { ...d.rocketmq, ...patch } }))
  const setSerial = (patch: Partial<Connection['serial']>) => setDraft((d) => ({ ...d, serial: { ...d.serial, ...patch } }))
  const setModbus = (patch: Partial<Connection['modbus']>) => setDraft((d) => ({ ...d, modbus: { ...d.modbus, ...patch } }))
  const setKafkaTls = (patch: Partial<Exclude<Connection['kafka']['tls'], null>>) =>
    setDraft((d) => ({
      ...d,
      kafka: { ...d.kafka, tls: { insecure: false, caFile: '', certFile: '', keyFile: '', ...d.kafka.tls, ...patch } },
    }))

  /** 通用 WebSocket 的请求头里某一格填完、离开输入框时：填好的 Sec-WebSocket-Protocol 当场挪到“子协议”一栏，握手专用的其他头去掉。
   *  等到离开输入框才挪，是因为输入到一半就把那一行拿走的话，输入框会跟着消失、焦点丢失。 */
  const commitWsHeaders = (list: KV[]) => {
    const t = tidyWsHeaders(list, splitProtocols(subprotocols))
    if (t.moved === 0 && t.dropped === 0) return
    if (t.moved > 0) setSubprotocols(t.subs.join(', '))
    setWsNote(`请求头一栏里填好的内容已自动整理：${wsTidyNote(t)}`)
    setWsHeaders(t.headers)
  }

  /** MQTT 的请求头填完时：握手专用的头去掉（MQTT 的子协议固定是 mqtt）。 */
  const commitMqttHeaders = (list: KV[]) => {
    const t = tidyWsHeaders(list)
    if (t.moved === 0 && t.dropped === 0) return
    setMqttNote(`请求头一栏里填好的内容已自动整理：${mqttTidyNote(t)}`)
    setMqttHeaders(t.headers)
  }

  /** 把窗口上的内容整理成一个连接对象。 */
  const build = (): Connection => {
    // 保存前把请求头再整理一遍：这一次编辑里新填进请求头的 Sec-WebSocket-Protocol 也挪进子协议
    const ws = tidyWsHeaders(textToKv(kvToText(wsHeaders)), splitProtocols(subprotocols))
    return {
      ...draft,
      mqtt: { ...draft.mqtt, broker: draft.mqtt.broker.trim(), headers: tidyWsHeaders(textToKv(kvToText(mqttHeaders))).headers },
      ws: { ...draft.ws, url: draft.ws.url.trim(), headers: ws.headers, subprotocols: ws.subs },
      kafka: { ...draft.kafka, brokers: textToLines(kafkaBrokersText) },
      serial: { ...draft.serial, port: draft.serial.port.trim() },
      modbus: { ...draft.modbus, address: (draft.modbus.address ?? '').trim(), serial: { ...draft.modbus.serial, port: draft.modbus.serial.port.trim() } },
      // 用不着订阅的协议不带上原来的订阅列表：从别的协议改过来时，原来填的订阅留着也没有用，连上时还会报“恢复订阅失败”
      subscriptions: canSubscribe(draft.protocol) ? parseSubs(subsText) : [],
      filter: { ...draft.filter, include: textToLines(includeText), exclude: textToLines(excludeText), containsAny: textToLines(containsText) },
    }
  }

  /** 从 Broker 取回主题清单，给“选主题”用。只读，不加入任何消费组。 */
  const loadKafkaTopics = async () => {
    setKafkaTopicsBusy(true)
    setKafkaTopicsErr('')
    try {
      const list = await svc.KafkaTopics(build(), password)
      setKafkaTopics(list ?? [])
      if ((list ?? []).length === 0) setKafkaTopicsErr('Broker 上一个主题也没有')
    } catch (e) {
      setKafkaTopics(null)
      setKafkaTopicsErr(errMsg(e))
    } finally {
      setKafkaTopicsBusy(false)
    }
  }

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
      // 这条连接正开着、用的规范和原来不一样时，桌面端已经按新规范重新翻译了历史消息：让详情和消息列表重新取
      await bumpSpec([draft.id])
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

  const tlsFields = (which: 'mqtt' | 'ws' | 'kafka'): ReactNode => {
    // Kafka 的证书设置可能是空的（没有开加密），这里给它一份默认的
    const tls = draft[which].tls ?? { insecure: false, caFile: '', certFile: '', keyFile: '' }
    const setTls = which === 'ws' ? setWsTls : which === 'kafka' ? setKafkaTls : setMqttTls
    return (
      <div className="tls-box">
        <label className="check">
          <input type="checkbox" checked={tls.insecure} onChange={(e) => setTls({ insecure: e.target.checked })} />
          不校验服务器证书（自签证书时使用）
        </label>
        <Field label="CA 证书文件" hint="PEM 格式，可空">
          <input className="input" value={tls.caFile} placeholder="留空用系统内置的根证书" onChange={(e) => setTls({ caFile: e.target.value.trim() })} />
        </Field>
        <div className="grid-2">
          <Field label="客户端证书" hint="PEM，双向认证时用">
            <input className="input" value={tls.certFile} onChange={(e) => setTls({ certFile: e.target.value.trim() })} />
          </Field>
          <Field label="客户端私钥" hint="PEM">
            <input className="input" value={tls.keyFile} onChange={(e) => setTls({ keyFile: e.target.value.trim() })} />
          </Field>
        </div>
      </div>
    )
  }

  /** 账号、密码和清除密码的那几项，各协议都用，密码放在同一个状态里。labels 是这两个框的名字，默认是“用户名”“密码”。 */
  const authFields = (username: string, onUser: (v: string) => void, labels: [string, string] = ['用户名', '密码']): ReactNode => (
    <>
      <div className="grid-2">
        <Field label={labels[0]} hint="可空">
          <input className="input" autoComplete="off" value={username} onChange={(e) => onUser(e.target.value)} />
        </Field>
        <Field
          label={labels[1]}
          hint={!draft.hasPassword ? undefined : passwordLoaded ? (password === '' ? '已清空，保存后不再保存密码' : '已保存，可以直接改') : '已保存，留空则不修改'}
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
            <IconButton icon={showPassword ? 'eyeOff' : 'eye'} title={showPassword ? '隐藏密码' : '显示密码'} disabled={password === ''} onClick={() => setShowPassword((v) => !v)} />
          </div>
        </Field>
      </div>
      {draft.hasPassword && (
        <div className="row">
          <Button icon="broom" onClick={() => void doClearPassword()}>
            清除已保存的密码
          </Button>
        </div>
      )}
    </>
  )

  // 存储设置里留空表示用默认值
  const storeNum = (v: number) => (v > 0 ? String(v) : '')
  const setStore = (patch: Partial<Connection['store']>) => setDraft((d) => ({ ...d, store: { ...d.store, ...patch } }))
  const numOrNull = (s: string) => {
    const n = Number(s)
    return Number.isFinite(n) && n > 0 ? n : 0
  }

  // 这条连接用哪几份翻译规范。没有另外挑过（列表是空的，或者写着“全部”）就是全部规范都生效
  const specList = useStore((s) => s.specList)
  const pickedSpecs = draft.specs ?? []
  const specAll = pickedSpecs.length === 0 || pickedSpecs.includes(SPEC_ALL)
  /** 勾上或者取消一份规范。处于“全部”时所有规范都算勾着的：取消其中一份，就从全部里去掉它、变成只用勾着的这几份。 */
  const toggleSpec = (id: string, on: boolean) => {
    const cur = specAll ? specList.map((s) => s.id) : pickedSpecs.filter((x) => x !== SPEC_ALL)
    const next = on ? [...cur, id] : cur.filter((x) => x !== id)
    if (next.length === 0) {
      toast('至少留一份翻译规范。要让所有连接都不用它，到“翻译规范”里把那份规范停用', 'error')
      return
    }
    // 全都勾上就回到“全部”，以后新导入的规范也自动用上
    set({ specs: next.length === specList.length ? [SPEC_ALL] : next })
  }

  return (
    <Modal title={conn.id ? `编辑连接：${conn.name}` : '新建连接'} onClose={onClose} sizeKey="connection" width={draft.protocol === 'modbus' ? 860 : 720}>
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
                <Select className="input" value={draft.protocol} onChange={(v) => set({ protocol: v })}>
                  <option value="mqtt">MQTT</option>
                  <option value="ws">通用 WebSocket</option>
                  <option value="kafka">Kafka</option>
                  <option value="redis">Redis</option>
                  <option value="rabbitmq">RabbitMQ</option>
                  <option value="rocketmq">RocketMQ</option>
                  <option value="serial">串口</option>
                  <option value="modbus">Modbus</option>
                </Select>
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
              <span className="color-select">
                <i className="color-dot" style={{ background: draft.color }} />
                <Select className="input input-sm" value={draft.color} onChange={(v) => set({ color: v })}>
                  {COLORS.map((c) => (
                    <option key={c.value} value={c.value}>
                      {c.name}
                    </option>
                  ))}
                </Select>
              </span>
            </div>

            {draft.protocol === 'redis' ? (
              <RedisForm value={draft.redis} onChange={setRedis} auth={authFields} />
            ) : draft.protocol === 'rabbitmq' ? (
              <RabbitForm value={draft.rabbitmq} onChange={setRabbit} auth={authFields} />
            ) : draft.protocol === 'rocketmq' ? (
              <RocketForm value={draft.rocketmq} onChange={setRocket} auth={authFields} conn={build()} password={password} />
            ) : draft.protocol === 'serial' ? (
              <SerialForm value={draft.serial} onChange={setSerial} />
            ) : draft.protocol === 'modbus' ? (
              <ModbusForm value={draft.modbus} onChange={setModbus} />
            ) : draft.protocol === 'kafka' ? (
              <>
                <Field label="Broker 地址" hint="一行一个，只写主机名时用 9092 端口">
                  <textarea
                    className="input textarea mono"
                    rows={3}
                    value={kafkaBrokersText}
                    placeholder={'10.0.0.1:9092\nkafka2.example.com'}
                    onChange={(e) => setKafkaBrokersText(e.target.value)}
                  />
                </Field>
                <div className="grid-2">
                  <Field label="认证方式">
                    <Select className="input" value={draft.kafka.mechanism || 'PLAIN'} onChange={(v) => setKafka({ mechanism: v })}>
                      <option value="PLAIN">PLAIN</option>
                      <option value="SCRAM-SHA-256">SCRAM-SHA-256</option>
                      <option value="SCRAM-SHA-512">SCRAM-SHA-512</option>
                    </Select>
                  </Field>
                  <Field label="起始位置" hint="消费组还没有提交过位点时从哪里开始">
                    <Select className="input" value={draft.kafka.start || 'end'} onChange={(v) => setKafka({ start: v })}>
                      <option value="end">最新：只看以后的消息</option>
                      <option value="start">最早：把已有的消息也收进来</option>
                    </Select>
                  </Field>
                </div>
                {authFields(draft.kafka.username, (v) => setKafka({ username: v }))}
                <label className="check">
                  <input
                    type="checkbox"
                    checked={draft.kafka.secure}
                    onChange={(e) => {
                      const base = draft.kafka.tls ?? { insecure: false, caFile: '', certFile: '', keyFile: '' }
                      setKafka({ secure: e.target.checked, tls: e.target.checked ? { ...base } : null })
                    }}
                  />
                  加密连接（TLS）
                </label>
                {draft.kafka.secure && tlsFields('kafka')}

                <Field label="要消费的主题" hint="至少选一个；主题名就是 Broker 上的原名，带斜杠的也照写">
                  <div className="kafka-topics">
                    <div className="row">
                      <Button icon="refresh" disabled={kafkaTopicsBusy || textToLines(kafkaBrokersText).length === 0} onClick={() => void loadKafkaTopics()} title="连上 Broker 看一眼有哪些主题。只读，不加入消费组">
                        {kafkaTopicsBusy ? '正在取…' : kafkaTopics ? '重新取' : '从 Broker 取主题'}
                      </Button>
                      {(draft.kafka.topics ?? []).length > 0 && <span className="muted small">已选 {(draft.kafka.topics ?? []).length} 个</span>}
                      {kafkaTopicsErr && <span className="err-text small">{kafkaTopicsErr}</span>}
                    </div>
                    {kafkaTopics && (
                      <div className="kafka-topic-list">
                        {kafkaTopics.map((t) => {
                          const on = (draft.kafka.topics ?? []).includes(t.name)
                          return (
                            <label key={t.name} className={'kafka-topic' + (on ? ' is-on' : '')} title={`${t.name}\n${t.partitions} 个分区${on ? '，点一下去掉' : ''}`}>
                              <input
                                type="checkbox"
                                checked={on}
                                onChange={() => {
                                  const cur = draft.kafka.topics ?? []
                                  setKafka({ topics: on ? cur.filter((x) => x !== t.name) : [...cur, t.name] })
                                }}
                              />
                              <span className="mono ellipsis">{t.name}</span>
                              <span className="muted small nowrap">{t.partitions} 分区</span>
                            </label>
                          )
                        })}
                      </div>
                    )}
                    {(draft.kafka.topics ?? []).length > 0 && (
                      <div className="muted small mono ellipsis" title={(draft.kafka.topics ?? []).join('、')}>
                        {(draft.kafka.topics ?? []).join('、')}
                      </div>
                    )}
                    <div className="muted small">取主题要连得上 Broker。每次打开连接用自己的临时消费组，不和线上的程序抢消息；消费组填了名字就和同名的组一起分摊消息。</div>
                  </div>
                </Field>
              </>
            ) : draft.protocol === 'ws' ? (
              <>
                <Field label="地址" hint="以 ws:// 或 wss:// 开头">
                  <input className="input" value={draft.ws.url} placeholder="wss://example.com/ws" onChange={(e) => setWs({ url: e.target.value })} />
                </Field>
                <Field label="子协议" hint="握手时声明给服务器的子协议，例如 auth.xxx；多个用逗号分隔，可空。签名一类的内容填在这里">
                  <input className="input" value={subprotocols} onChange={(e) => setSubprotocols(e.target.value)} />
                </Field>
                <label className="check">
                  <input type="checkbox" checked={draft.ws.binary} onChange={(e) => setWs({ binary: e.target.checked })} />
                  默认按二进制帧发送
                </label>
                <div className="section-title">额外请求头（WebSocket）</div>
                <div className="muted small">
                  握手时随请求一起发送，云厂商常把签名放在这里。Sec-WebSocket-Protocol 填在这里也会自动挪到上面的“子协议”一栏。
                </div>
                <KvEditor value={wsHeaders} onChange={setWsHeaders} onCommit={commitWsHeaders} />
                {wsNote && (
                  <div className="tidy-note small" role="status">
                    {wsNote}
                  </div>
                )}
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
                  <Field label="MQTT 版本" hint="不知道就选 3.1.1：它是用得最多的版本，几乎每台服务器都支持；5.0 是新版，多了一些功能（会话过期、原因码等），只有确定服务器支持才选它">
                    <Select className="input" value={draft.mqtt.version} onChange={(v) => setMqtt({ version: v })}>
                      <option value="3.1.1">3.1.1</option>
                      <option value="5">5.0</option>
                    </Select>
                  </Field>
                  <Field label="客户端标识" hint={`服务器用来认这台设备的名字，同一标识重复连接会互踢。留空自动生成；连上后在“客户端”页能看到实际用的标识${actualClientId ? `，现在是 ${actualClientId}` : ''}`}>
                    <input className="input" value={draft.mqtt.clientId} placeholder="留空自动生成" onChange={(e) => setMqtt({ clientId: e.target.value.trim() })} />
                  </Field>
                  <Field label="心跳（秒）">
                    <input className="input" type="number" min={0} value={draft.mqtt.keepAlive} onChange={(e) => setMqtt({ keepAlive: Number(e.target.value) })} />
                  </Field>
                </div>
                {authFields(draft.mqtt.username, (v) => setMqtt({ username: v }))}
                <div className="row">
                  <label className="check" title="勾上：断开后服务器丢弃这个会话，订阅和没送达的消息都没了。不勾：服务器保留会话，下次连上订阅还在，离线期间别人发给订阅主题的消息会补发给你。工具调试一般勾着就行">
                    <input type="checkbox" checked={draft.mqtt.cleanSession} onChange={(e) => setMqtt({ cleanSession: e.target.checked })} />
                    干净会话
                  </label>
                </div>
                <div className="section-title">额外请求头（WebSocket）</div>
                <div className="muted small">地址用 ws:// 或 wss:// 时随握手请求一起发送，其它协议忽略。握手专用的 Sec-WebSocket-* 头由程序生成，填了会被丢掉。</div>
                <KvEditor value={mqttHeaders} onChange={setMqttHeaders} onCommit={commitMqttHeaders} />
                {mqttNote && (
                  <div className="tidy-note small" role="status">
                    {mqttNote}
                  </div>
                )}
              </>
            )}

            <div className="grid-2">
              <Field label="分组" hint="连接列表按自定义分组显示时用">
                <Select className="input" value={draft.group ?? ''} onChange={(v) => set({ group: v })}>
                  <option value="">不分组</option>
                  {groups.map((g) => (
                    <option key={g} value={g}>
                      {g}
                    </option>
                  ))}
                  {/* 这个连接所在的分组已经被删掉了，选项里也要有它，否则下拉框显示不出来 */}
                  {draft.group && !groups.includes(draft.group) && <option value={draft.group}>{draft.group}</option>}
                </Select>
              </Field>
            </div>
            <div className="muted small dialog-note">分组可以在连接列表里用拖动或者右键来调整。</div>

            {/* 翻译规范是全局的，按主题匹配：默认全部规范都生效；也可以只给这条连接挑其中几份（2026-12-10 用户：一个连接可以同时用多种规范） */}
            <Field label="翻译规范" hint="全局的规范库，按主题匹配：消息的主题落在哪份规范的范围里，就用哪份翻译。默认全部生效，也可以只给这条连接挑几份">
              <div className="field-picks spec-picks">
                <label className="field-pick" title="这条连接用规范库里的全部规范。取消其中一份，就变成只用勾着的这几份">
                  <input type="checkbox" checked={specAll} onChange={(e) => e.target.checked && set({ specs: [SPEC_ALL] })} />
                  全部规范{specList.length > 0 ? `（${specList.length} 份）` : ''}
                </label>
                {specList.map((s) => (
                  <label
                    key={s.id}
                    className={'field-pick' + (s.on ? '' : ' is-off')}
                    title={s.on ? `${s.rules} 条规则 · ${s.fields} 个字段${s.imported ? ` · ${s.imported} 导入` : ''}` : '这份规范已经停用，哪条连接都不用它。要用它，先到“翻译规范”里把它启用'}
                  >
                    <input type="checkbox" checked={specAll || pickedSpecs.includes(s.id)} disabled={!s.on} onChange={(e) => toggleSpec(s.id, e.target.checked)} />
                    <span className="ellipsis">{s.name}</span>
                  </label>
                ))}
              </div>
              {specList.length === 0 && <div className="muted small">还没有导入翻译规范。顶栏的“翻译规范”按钮可以导入：把协议文档交给 AI 生成规范，所有连接都生效。</div>}
            </Field>

            <div className="test-box">
              <div className="row">
                <Button icon="bolt" disabled={busy} onClick={() => void doTest()}>
                  测试连接
                </Button>
                <span className="muted">{testHint(draft.protocol)}</span>
              </div>
              {report && (
                <div className={`test-report ${report.ok ? 'ok' : 'bad'}`}>
                  {/* 图标在左，右边一列放说明和耗时：说明再长也是在它自己那一列里折行，不会把图标和耗时挤到别的行去 */}
                  <div className="test-summary">
                    <span className="test-summary-icon">{report.ok ? <StateBadge state="connected" /> : <Icon name="close" size={14} />}</span>
                    <div className="test-summary-text">
                      <b>{report.message}</b>
                      <span className="muted">共 {report.millis} 毫秒</span>
                    </div>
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
          ) : draft.protocol === 'serial' ? (
            <div className="empty">串口没有订阅的概念，收到什么由对端决定。连上后收到的每一帧都是一条消息，记在 rx 下面。</div>
          ) : draft.protocol === 'modbus' ? (
            <div className="empty">要读的采集点在“基本”页里填，这里不用填。</div>
          ) : draft.protocol === 'kafka' || draft.protocol === 'rocketmq' ? (
            <div className="empty">要消费的主题在“基本”页里选，这里不用填。</div>
          ) : (
            <>
              <Field
                label="连接后自动订阅"
                hint={
                  draft.protocol === 'redis'
                    ? '一行一条：频道或者模式，例如 sensor:*；读取数据流时一行一个数据流的名字'
                    : draft.protocol === 'rabbitmq'
                      ? '一行一条：交换机/路由键，例如 amq.topic/device.#；已有的队列写成 @队列名'
                      : '一行一条，写成“主题过滤器 | 服务质量”，服务质量省略时为 0'
                }
              >
                <textarea
                  className="input textarea mono"
                  rows={6}
                  value={subsText}
                  placeholder={
                    draft.protocol === 'redis' ? 'sensor:*\nchat:room1' : draft.protocol === 'rabbitmq' ? 'amq.topic/device.#\n@orders' : 'thing/# | 0\n$SYS/broker/uptime | 0'
                  }
                  onChange={(e) => setSubsText(e.target.value)}
                />
              </Field>
              <div className="muted small">
                {subsText.trim() === ''
                  ? '没有订阅就收不到消息。生产环境的服务器上建议用较窄的过滤器，不要直接订阅全部。'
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
            {draft.protocol === 'ws' || draft.protocol === 'mqtt' ? (
              <>
                <div className="section-title">TLS</div>
                {draft.protocol === 'ws' ? tlsFields('ws') : tlsFields('mqtt')}
              </>
            ) : draft.protocol === 'serial' || draft.protocol === 'modbus' ? (
              <div className="empty">串口和 Modbus 没有要在这里设置的东西。</div>
            ) : (
              <div className="empty">证书设置在“基本”页的加密连接里。</div>
            )}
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
