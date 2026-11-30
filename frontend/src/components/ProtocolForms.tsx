// 连接编辑窗口里 Redis、RabbitMQ、RocketMQ 三种协议的表单。账号密码那一块和别的协议共用，由编辑窗口传进来。
import { useState } from 'react'
import { errMsg, svc } from '../api'
import { linesToText, textToLines, type BrokerTopic, type Connection, type TLSConfig } from '../types'
import { Button, Field } from './ui'

type Setter<T> = (patch: Partial<T>) => void

/** 账号和密码那几项：userLabel、secretLabel 是这两个框的名字，密码用的是连接的密码。 */
export interface AuthProps {
  auth: (username: string, onUser: (v: string) => void, labels?: [string, string]) => React.ReactNode
}

const emptyTls = (): TLSConfig => ({ insecure: false, caFile: '', certFile: '', keyFile: '' })

/** 加密连接的开关和证书设置。tls 为空表示没开加密。 */
function TlsFields({ secure, onSecure, tls, onTls, label }: { secure: boolean; onSecure: (on: boolean) => void; tls: TLSConfig | null; onTls: (patch: Partial<TLSConfig>) => void; label: string }) {
  const cur = tls ?? emptyTls()
  return (
    <>
      <label className="check">
        <input type="checkbox" checked={secure} onChange={(e) => onSecure(e.target.checked)} />
        {label}
      </label>
      {secure && (
        <div className="tls-box">
          <label className="check">
            <input type="checkbox" checked={cur.insecure} onChange={(e) => onTls({ insecure: e.target.checked })} />
            不校验服务器证书（自签证书时使用）
          </label>
          <Field label="CA 证书文件" hint="PEM 格式，可空">
            <input className="input" value={cur.caFile} placeholder="留空用系统内置的根证书" onChange={(e) => onTls({ caFile: e.target.value.trim() })} />
          </Field>
          <div className="grid-2">
            <Field label="客户端证书" hint="PEM，双向认证时用">
              <input className="input" value={cur.certFile} onChange={(e) => onTls({ certFile: e.target.value.trim() })} />
            </Field>
            <Field label="客户端私钥" hint="PEM">
              <input className="input" value={cur.keyFile} onChange={(e) => onTls({ keyFile: e.target.value.trim() })} />
            </Field>
          </div>
        </div>
      )}
    </>
  )
}

/** 层级分隔符的选择：名字里的这个符号在主题树里换成 / 分级显示；选斜杠就是不转换。 */
function SepField({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  return (
    <Field label="层级分隔符" hint="名字里的这个符号在主题树里按层级显示">
      <select className="input" value={value} onChange={(e) => onChange(e.target.value)}>
        {([[':', '冒号 :'], ['.', '点 .'], ['-', '横线 -'], ['_', '下划线 _'], ['/', '斜杠 /（不转换）']] as [string, string][]).map(([v, label]) => (
          <option key={v} value={v}>
            {label}
          </option>
        ))}
      </select>
    </Field>
  )
}

/** RedisForm 是 Redis 连接的表单。 */
export function RedisForm({ value, onChange, auth }: { value: Connection['redis']; onChange: Setter<Connection['redis']>; auth: AuthProps['auth'] }) {
  const stream = value.mode === 'stream'
  return (
    <>
      <div className="grid-3">
        <Field label="地址" hint="只写主机名时用 6379 端口；也可以写 redis://主机:端口/库编号">
          <input className="input mono" value={value.address} placeholder="127.0.0.1:6379" onChange={(e) => onChange({ address: e.target.value })} />
        </Field>
        <Field label="库" hint="0 到 15">
          <input className="input" type="number" min={0} max={15} value={value.db} onChange={(e) => onChange({ db: Math.max(0, Number(e.target.value) || 0) })} />
        </Field>
        <SepField value={value.sep || ':'} onChange={(v) => onChange({ sep: v })} />
      </div>
      <div className="grid-2">
        <Field label="订阅方式" hint="发布订阅收不到连线之前发的消息；数据流能从头读">
          <div className="seg">
            <button type="button" className={'seg-item' + (!stream ? ' is-active' : '')} onClick={() => onChange({ mode: 'pubsub' })}>
              发布订阅频道
            </button>
            <button type="button" className={'seg-item' + (stream ? ' is-active' : '')} onClick={() => onChange({ mode: 'stream' })}>
              读取数据流
            </button>
          </div>
        </Field>
        {stream && (
          <Field label="起始位置" hint="从订阅那一刻算起">
            <select className="input" value={value.start || 'end'} onChange={(e) => onChange({ start: e.target.value })}>
              <option value="end">最新：只看之后写入的</option>
              <option value="start">最早：把已有的记录也读进来</option>
            </select>
          </Field>
        )}
      </div>
      {auth(value.username ?? '', (v) => onChange({ username: v }))}
      <TlsFields
        secure={value.secure}
        onSecure={(on) => onChange({ secure: on, tls: on ? { ...(value.tls ?? emptyTls()) } : null })}
        tls={value.tls}
        onTls={(patch) => onChange({ tls: { ...emptyTls(), ...(value.tls ?? {}), ...patch } })}
        label="加密连接（TLS）"
      />
    </>
  )
}

/** RabbitForm 是 RabbitMQ 连接的表单。 */
export function RabbitForm({ value, onChange, auth }: { value: Connection['rabbitmq']; onChange: Setter<Connection['rabbitmq']>; auth: AuthProps['auth'] }) {
  const secure = /^amqps:\/\//i.test(value.url.trim())
  return (
    <>
      <Field label="地址" hint="amqp://主机:5672；加密的写 amqps://主机:5671；只写主机:端口时按 amqp:// 算">
        <input className="input mono" value={value.url} placeholder="amqp://127.0.0.1:5672" onChange={(e) => onChange({ url: e.target.value })} />
      </Field>
      <div className="grid-2">
        <Field label="虚拟主机" hint="留空用默认的 /；地址的路径里写了就用路径里的">
          <input className="input mono" value={value.vhost ?? ''} placeholder="/" onChange={(e) => onChange({ vhost: e.target.value.trim() })} />
        </Field>
        <SepField value={value.sep || '/'} onChange={(v) => onChange({ sep: v })} />
      </div>
      {auth(value.username ?? '', (v) => onChange({ username: v }))}
      <Field label="管理插件地址" hint="可空。列出服务器上的队列和交换机时用，要用 RabbitMQ 的管理插件">
        <input className="input mono" value={value.manageUrl ?? ''} placeholder="http://主机:15672，留空时按连接的地址推算" onChange={(e) => onChange({ manageUrl: e.target.value.trim() })} />
      </Field>
      {secure && (
        <TlsFields
          secure
          onSecure={() => undefined}
          tls={value.tls}
          onTls={(patch) => onChange({ tls: { ...emptyTls(), ...(value.tls ?? {}), ...patch } })}
          label="加密连接的证书设置"
        />
      )}
      <div className="muted small dialog-note">
        订阅写成“交换机/路由键”：工具会建一条临时的独占队列绑到交换机上，断开就没了，不动服务器上已有的东西。已有的队列写成 @队列名，
        但订阅它会把队列里的消息取走、和线上的消费者抢，只看消息时请用前一种写法。
      </div>
    </>
  )
}

/** RocketForm 是 RocketMQ 连接的表单。password 是这次要用的 SecretKey，取主题清单时带上。 */
export function RocketForm({ value, onChange, auth, conn, password }: { value: Connection['rocketmq']; onChange: Setter<Connection['rocketmq']>; auth: AuthProps['auth']; conn: Connection; password: string }) {
  const [namesrvText, setNamesrvText] = useState(linesToText(value.namesrv ?? []))
  const [topicsText, setTopicsText] = useState(linesToText(value.topics ?? []))
  // 文本框里的内容每次改动都同步回连接对象
  const sync = (patch: Partial<Connection['rocketmq']>) => onChange(patch)
  const onNamesrv = (text: string) => {
    setNamesrvText(text)
    sync({ namesrv: textToLines(text) })
  }
  const onTopics = (text: string) => {
    setTopicsText(text)
    sync({ topics: textToLines(text) })
  }
  const [list, setList] = useState<BrokerTopic[] | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  /** 连上 NameServer 看一眼有哪些主题。只读。 */
  const load = async () => {
    setBusy(true)
    setError('')
    try {
      const got = await svc.ProtocolTopics({ ...conn, rocketmq: { ...value, namesrv: textToLines(namesrvText), topics: [] } }, password)
      setList(got ?? [])
      if ((got ?? []).length === 0) setError('服务器上一个主题也没有')
    } catch (e) {
      setList(null)
      setError(errMsg(e))
    } finally {
      setBusy(false)
    }
  }
  const chosen = textToLines(topicsText).map((t) => t.split('/')[0])
  return (
    <>
      <Field label="NameServer 地址" hint="一行一个，只写主机名时用 9876 端口">
        <textarea className="input textarea mono" rows={2} value={namesrvText} placeholder={'127.0.0.1:9876'} onChange={(e) => onNamesrv(e.target.value)} />
      </Field>
      <div className="grid-2">
        <Field label="消费组" hint="可空，空着每次打开生成一个新的">
          <input className="input mono" value={value.group ?? ''} placeholder="留空自动生成" onChange={(e) => sync({ group: e.target.value.trim() })} />
        </Field>
        <Field label="起始位置" hint="消费组还没有位点时从哪里开始">
          <select className="input" value={value.start || 'end'} onChange={(e) => sync({ start: e.target.value })}>
            <option value="end">最新：只看建连之后到达的</option>
            <option value="start">最早：把已有的消息也收进来</option>
          </select>
        </Field>
      </div>
      {auth(value.accessKey ?? '', (v) => sync({ accessKey: v }), ['AccessKey', 'SecretKey'])}
      <Field label="要消费的主题" hint="一行一个，写成 主题 或者 主题/标签，标签支持 a||b">
        <div className="kafka-topics">
          <div className="row">
            <Button icon="refresh" disabled={busy || textToLines(namesrvText).length === 0} title="连上 NameServer 看一眼有哪些主题。只读" onClick={() => void load()}>
              {busy ? '正在取…' : list ? '重新取' : '从服务器取主题'}
            </Button>
            {error && <span className="err-text small">{error}</span>}
          </div>
          <textarea className="input textarea mono" rows={3} value={topicsText} placeholder={'order/create\ndevice/status||device/alarm'} onChange={(e) => onTopics(e.target.value)} />
          {list && (
            <div className="kafka-topic-list">
              {list.map((t) => {
                const on = chosen.includes(t.topic)
                return (
                  <label key={t.topic} className={'kafka-topic' + (on ? ' is-on' : '')} title={t.topic}>
                    <input
                      type="checkbox"
                      checked={on}
                      onChange={() => {
                        const cur = textToLines(topicsText)
                        onTopics(linesToText(on ? cur.filter((x) => x.split('/')[0] !== t.topic) : [...cur, t.topic]))
                      }}
                    />
                    <span className="mono ellipsis">{t.topic}</span>
                  </label>
                )
              })}
            </div>
          )}
          <div className="muted small">不填消费组时用自己的临时消费组，不和线上的程序抢消息；填了名字就和同名的组一起分摊消息。</div>
        </div>
      </Field>
    </>
  )
}
