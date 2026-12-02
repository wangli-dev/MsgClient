// 连接编辑窗口里 Redis、RabbitMQ、RocketMQ、串口、Modbus 的表单。账号密码那一块和别的协议共用，由编辑窗口传进来；串口和 Modbus 没有账号密码。
import { useCallback, useEffect, useState } from 'react'
import { errMsg, svc } from '../api'
import { linesToText, textToLines, withSerialDefaults, type BrokerTopic, type Connection, type ModbusPoint, type SerialConfig, type TLSConfig } from '../types'
import { Button, Field, IconButton } from './ui'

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

/** 串口连接常用的波特率。当前填的值不在里面时，下拉框里照样有它。 */
const BAUDS = [1200, 2400, 4800, 9600, 14400, 19200, 38400, 57600, 115200, 128000, 230400, 256000, 460800, 921600]

/** 校验位的写法和叫法。 */
const PARITIES: [string, string][] = [
  ['N', '不校验'],
  ['E', '偶校验'],
  ['O', '奇校验'],
]

/** Modbus 的四张表：值、叫法、读出来的是不是寄存器（另一类是只有开、关两种值的线圈和离散输入）。 */
const MODBUS_TABLES: [string, string, boolean][] = [
  ['holding', '保持寄存器', true],
  ['input', '输入寄存器', true],
  ['coil', '线圈', false],
  ['discrete', '离散输入', false],
]

/** 寄存器每个值的类型：值、叫法、每个值占几个寄存器。 */
const REG_TYPES: [string, string, number][] = [
  ['u16', '无符号 16 位', 1],
  ['s16', '有符号 16 位', 1],
  ['u32', '无符号 32 位', 2],
  ['s32', '有符号 32 位', 2],
  ['f32', '浮点 32 位', 2],
]

/** 分帧方式：值和叫法。 */
const FRAMES: [string, string][] = [
  ['idle', '按空闲时间'],
  ['delimiter', '按分隔符'],
  ['length', '定长'],
]

/** 把输入框里的文字当成整数，空的和负的都当作 0。 */
const toInt = (s: string) => Math.max(0, Math.trunc(Number(s) || 0))

/** Field 的另一种写法：不用 label 包着内容。里面是按钮时用这个，否则点到标签的文字就等于点了里面的第一个按钮。 */
function PlainField({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  return (
    <div className="field">
      <span className="field-label">
        {label}
        {hint && <span className="field-hint">{hint}</span>}
      </span>
      {children}
    </div>
  )
}

/** SerialPortField 是串口名的输入框。可以直接打字；下面把这台电脑上的串口列出来，点一下就填进输入框。 */
function SerialPortField({ value, onChange }: { value: string; onChange: (port: string) => void }) {
  // 还没取回来时是 null：这期间不说“没有找到串口”
  const [ports, setPorts] = useState<string[] | null>(null)
  /** 向桌面端要一遍串口清单。取不到就当作没有串口，用户还可以自己把串口名打进去。 */
  const load = useCallback(() => {
    svc
      .SerialPorts()
      .then((list) => setPorts(list ?? []))
      .catch(() => setPorts([]))
  }, [])
  useEffect(() => {
    load()
  }, [load])
  const list = ports ?? []
  return (
    <Field label="串口" hint="照设备管理器里写的名字填">
      <div className="input-group">
        <input className="input mono" spellCheck={false} value={value} placeholder="COM3" onChange={(e) => onChange(e.target.value.trim())} />
        <IconButton icon="refresh" title="重新找一遍这台电脑上的串口" onClick={load} />
      </div>
      {ports !== null && list.length === 0 && (
        <div className="muted small">没有找到串口。插好串口线或者 USB 转串口之后点右边的按钮再找一遍，也可以直接把串口名打进去。</div>
      )}
      {list.length > 0 && (
        <div className="port-chips">
          {list.map((p) => (
            <button
              key={p}
              type="button"
              className={'port-chip' + (p.toLowerCase() === value.toLowerCase() ? ' is-on' : '')}
              title={`用 ${p}`}
              onClick={() => onChange(p)}
            >
              {p}
            </button>
          ))}
        </div>
      )}
    </Field>
  )
}

/** SerialParamsFields 是串口的四个参数：波特率、数据位、校验位、停止位，要和设备实际用的一致。value 里已经补好默认值。 */
function SerialParamsFields({ value, onChange }: { value: SerialConfig; onChange: Setter<SerialConfig> }) {
  const baud = value.baud || 115200
  const options = BAUDS.includes(baud) ? BAUDS : [baud, ...BAUDS]
  return (
    <div className="grid-4">
      <Field label="波特率">
        <select className="input" value={baud} onChange={(e) => onChange({ baud: Number(e.target.value) })}>
          {options.map((b) => (
            <option key={b} value={b}>
              {b}
            </option>
          ))}
        </select>
      </Field>
      <Field label="数据位">
        <select className="input" value={value.dataBits || 8} onChange={(e) => onChange({ dataBits: Number(e.target.value) })}>
          {[5, 6, 7, 8].map((n) => (
            <option key={n} value={n}>
              {n}
            </option>
          ))}
        </select>
      </Field>
      <Field label="校验位">
        <select className="input" value={(value.parity || 'N').toUpperCase()} onChange={(e) => onChange({ parity: e.target.value })}>
          {PARITIES.map(([v, label]) => (
            <option key={v} value={v}>
              {label}
            </option>
          ))}
        </select>
      </Field>
      <Field label="停止位">
        <select className="input" value={value.stopBits || 1} onChange={(e) => onChange({ stopBits: Number(e.target.value) })}>
          <option value={1}>1</option>
          <option value={2}>2</option>
        </select>
      </Field>
    </div>
  )
}

/** SerialForm 是串口连接的表单。value 里已经补好默认值。 */
export function SerialForm({ value, onChange }: { value: Connection['serial']; onChange: Setter<Connection['serial']> }) {
  const frame = value.frame || 'idle'
  return (
    <>
      <SerialPortField value={value.port} onChange={(port) => onChange({ port })} />
      <SerialParamsFields value={value} onChange={onChange} />
      <PlainField label="分帧方式" hint="串口是一条连着的字节流，按这里的规则切成一条一条消息">
        <div className="seg">
          {FRAMES.map(([v, label]) => (
            <button key={v} type="button" className={'seg-item' + (frame === v ? ' is-active' : '')} onClick={() => onChange({ frame: v })}>
              {label}
            </button>
          ))}
        </div>
      </PlainField>
      <div className="grid-3">
        {frame !== 'length' && (
          <Field
            label="空闲时间（毫秒）"
            hint={frame === 'delimiter' ? '等不到分隔符的剩下那一点，空闲这么久也交上来' : '上一个字节之后这么久没有新字节，就算一帧结束'}
          >
            <input className="input" type="number" min={0} max={10000} value={value.idleMs || 30} onChange={(e) => onChange({ idleMs: toInt(e.target.value) })} />
          </Field>
        )}
        {frame === 'delimiter' && (
          <Field label="分隔符" hint="十六进制的字节，0D0A 是回车换行">
            <input className="input mono" spellCheck={false} value={value.delimiter ?? ''} placeholder="0D0A" onChange={(e) => onChange({ delimiter: e.target.value.trim() })} />
          </Field>
        )}
        {frame === 'length' && (
          <Field label="每帧字节数" hint="1 到 65536">
            <input
              className="input"
              type="number"
              min={1}
              max={65536}
              value={value.length || ''}
              placeholder="16"
              onChange={(e) => onChange({ length: toInt(e.target.value) })}
            />
          </Field>
        )}
      </div>
      <div className="muted small dialog-note">
        连上之后收到的每一帧是一条消息，在主题树 rx 下面；发出去的内容记在 tx 下面。收到的要是乱码，多半是波特率、校验位和设备实际用的不一致。
      </div>
    </>
  )
}

/** ModbusForm 是 Modbus 连接的表单。value 里串口那一块已经补好默认值。 */
export function ModbusForm({ value, onChange }: { value: Connection['modbus']; onChange: Setter<Connection['modbus']> }) {
  const rtu = value.mode === 'rtu'
  const points = value.points ?? []
  const serial = withSerialDefaults(value.serial, 9600)
  const setSerial = (patch: Partial<SerialConfig>) => onChange({ serial: { ...serial, ...patch } })
  const setPoint = (i: number, patch: Partial<ModbusPoint>) => onChange({ points: points.map((p, k) => (k === i ? { ...p, ...patch } : p)) })
  /** 新的一行从上一行的下一个地址开始，省得每次都从 0 改起。 */
  const addPoint = () =>
    onChange({
      points: [...points, { name: '', unit: 1, table: 'holding', address: (points[points.length - 1]?.address ?? -1) + 1, type: 'u16', count: 1, intervalMs: 1000 }],
    })
  const timeoutField = (
    <Field label="超时（毫秒）" hint="从站这么久不回话，就算这一次读取失败">
      <input className="input" type="number" min={0} value={value.timeout || 1000} onChange={(e) => onChange({ timeout: toInt(e.target.value) })} />
    </Field>
  )
  return (
    <>
      <PlainField label="传输方式" hint={rtu ? '经串口线或者 RS-485 转换器连从站' : '经网线连从站，或者连串口服务器'}>
        <div className="seg">
          <button type="button" className={'seg-item' + (!rtu ? ' is-active' : '')} onClick={() => onChange({ mode: 'tcp' })}>
            Modbus TCP
          </button>
          <button type="button" className={'seg-item' + (rtu ? ' is-active' : '')} onClick={() => onChange({ mode: 'rtu' })}>
            Modbus RTU（串口）
          </button>
        </div>
      </PlainField>
      {rtu ? (
        <>
          <SerialPortField value={serial.port} onChange={(port) => setSerial({ port })} />
          <SerialParamsFields value={serial} onChange={setSerial} />
          <div className="grid-4">{timeoutField}</div>
        </>
      ) : (
        <div className="grid-2">
          <Field label="地址" hint="主机:端口，端口省略时是 502">
            <input className="input mono" spellCheck={false} value={value.address ?? ''} placeholder="192.168.1.10:502" onChange={(e) => onChange({ address: e.target.value })} />
          </Field>
          {timeoutField}
        </div>
      )}
      <PlainField label="采集点" hint="每个采集点按自己的间隔读一次，读到的一组数就是一条消息">
        <div className="point-box">
          <table className="point-table">
            <thead>
              <tr>
                <th>名字</th>
                <th>从站</th>
                <th>表</th>
                <th>地址</th>
                <th>类型</th>
                <th>个数</th>
                <th>间隔（毫秒）</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {points.length === 0 && (
                <tr>
                  <td colSpan={8} className="point-empty">
                    还没有采集点。点下面的“添加采集点”。
                  </td>
                </tr>
              )}
              {points.map((p, i) => {
                const bits = p.table === 'coil' || p.table === 'discrete'
                return (
                  <tr key={i}>
                    <td>
                      <input className="input" value={p.name ?? ''} placeholder="可空" onChange={(e) => setPoint(i, { name: e.target.value })} />
                    </td>
                    <td>
                      <input className="input mono" type="number" min={0} max={247} value={p.unit ?? 0} onChange={(e) => setPoint(i, { unit: toInt(e.target.value) })} />
                    </td>
                    <td>
                      <select
                        className="input"
                        value={p.table || 'holding'}
                        onChange={(e) => {
                          // 线圈和离散输入只有开、关两种值，没有类型可选；换回寄存器时给一个默认类型
                          const toBits = e.target.value === 'coil' || e.target.value === 'discrete'
                          setPoint(i, { table: e.target.value, type: toBits ? '' : 'u16' })
                        }}
                      >
                        {MODBUS_TABLES.map(([v, label]) => (
                          <option key={v} value={v}>
                            {label}
                          </option>
                        ))}
                      </select>
                    </td>
                    <td>
                      <input className="input mono" type="number" min={0} max={65535} value={p.address ?? 0} onChange={(e) => setPoint(i, { address: toInt(e.target.value) })} />
                    </td>
                    <td>
                      {bits ? (
                        // 表格单元格里放一个只读的输入框，和旁边的下拉框一样高，行不至于忽高忽低
                        <input className="input" value="开关量" readOnly title="线圈和离散输入只有开、关两种值" />
                        ) : (
                        <select className="input" value={p.type || 'u16'} onChange={(e) => setPoint(i, { type: e.target.value })}>
                          {REG_TYPES.map(([v, label]) => (
                            <option key={v} value={v}>
                              {label}
                            </option>
                          ))}
                        </select>
                      )}
                    </td>
                    <td>
                      <input className="input mono" type="number" min={0} max={2000} value={p.count || ''} placeholder="1" onChange={(e) => setPoint(i, { count: toInt(e.target.value) })} />
                    </td>
                    <td>
                      <input className="input mono" type="number" min={0} value={p.intervalMs || ''} placeholder="1000" onChange={(e) => setPoint(i, { intervalMs: toInt(e.target.value) })} />
                    </td>
                    <td>
                      <IconButton icon="close" title="删掉这个采集点" onClick={() => onChange({ points: points.filter((_, k) => k !== i) })} />
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
        <div className="row point-actions">
          <Button icon="plus" onClick={addPoint}>
            添加采集点
          </Button>
          <span className="muted small">至少要有一个。保持寄存器和线圈可读可写，输入寄存器和离散输入只读。</span>
        </div>
      </PlainField>
      <div className="muted small dialog-note">
        读到的消息在主题树 modbus/从站/表/地址 下面。要写数据，在发布抽屉里往这个地址发 {"{"}"value":1234{"}"}（写一个）或者 {"{"}"values":[1,2,3]{"}"}（写多个）。
      </div>
    </>
  )
}
