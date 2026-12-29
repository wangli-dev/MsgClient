// 界面用到的数据类型都来自桌面端生成的绑定代码，这里统一转出来，组件只认这里的名字。
import type {
  Connection, MQTTConfig, WSConfig, BrokerAPI, KafkaConfig, KafkaTopic, Subscription, Settings, SessionInfo, SessionStats,
  MessageInfo, MessagePage, MessageDetail, PublishRequest, PublishRecord, KV, TestRecord, TreeSummary, ExplorerConnection, ExportRequest,
  Layout, BranchLevel, RecordOptions, RecordState, ClientInfo, SelfClient, ClientList, DataDirs, DataUsage, DataUsageItem,
  Highlight, BrokerTopic, BrokerTopicList, BrokerAPITest, BrokerOverview, BrokerNode, BrokerAlarm, LogEntry, LogPage, TraceState, MsgFieldRule,
  MQTTXConnection, MQTTXImportResult, SerialConfig, ModbusConfig, ModbusPoint, HistoryInfo, HistoryTotals,
  SpecMeta, SpecRuleInfo, SpecResult, SpecBatch, SpecLibrary, SpecGuideParts, UpdateInfo, ConfigImportResult,
  KVPair, AIProvider, AIModelMeta, AIAgent, AIMcpServer, AISettings, AIConfig, AIAgentInfo, AIMCPSetup, AIChatSummary, AIChat, AIMessage, AIBlock, AIAttach,
  AIFound, AIAdopted, AIQuickMessage, AISkill, ResumeState,
} from '../bindings/github.com/wangli-dev/MsgClient/internal/app/models'
import type { NodeInfo, CaptureFilter, StoreConfig, TopicStats, FieldStat, FieldPoint, ValueCount, FieldInfo, FieldMapping, FieldValue, TopicSpec, TransField } from '../bindings/github.com/wangli-dev/MsgClient/internal/core/models'
import type { ProbeReport, ProbeStep, TLSConfig } from '../bindings/github.com/wangli-dev/MsgClient/internal/adapter/models'

export type {
  Connection, MQTTConfig, WSConfig, BrokerAPI, KafkaConfig, KafkaTopic, Subscription, Settings, SessionInfo, SessionStats,
  MessageInfo, MessagePage, MessageDetail, PublishRequest, PublishRecord, KV, TestRecord, TreeSummary,
  NodeInfo, CaptureFilter, StoreConfig, ProbeReport, ProbeStep, TLSConfig, ExplorerConnection,
  TopicStats, FieldStat, FieldPoint, ValueCount, FieldInfo, ExportRequest, Layout, BranchLevel,
  RecordOptions, RecordState, ClientInfo, SelfClient, ClientList, DataDirs, DataUsage, DataUsageItem,
  Highlight, BrokerTopic, BrokerTopicList, BrokerAPITest, BrokerOverview, BrokerNode, BrokerAlarm, LogEntry, LogPage, TraceState, MsgFieldRule,
  MQTTXConnection, MQTTXImportResult, SerialConfig, ModbusConfig, ModbusPoint, HistoryInfo, HistoryTotals,
  SpecMeta, SpecRuleInfo, SpecResult, SpecBatch, SpecLibrary, SpecGuideParts,
  FieldMapping, FieldValue, TopicSpec, TransField, UpdateInfo, ConfigImportResult,
  KVPair, AIProvider, AIModelMeta, AIAgent, AIMcpServer, AISettings, AIConfig, AIAgentInfo, AIMCPSetup, AIChatSummary, AIChat, AIMessage, AIBlock, AIAttach,
  AIFound, AIAdopted, AIQuickMessage, AISkill, ResumeState,
}

/** AIEvent 是 AI 助手往界面报的一件事（事件 ai:event，桌面端的 AIEvent）。它只走事件、不走绑定的方法，
 *  生成的代码里没有它，这里照桌面端的结构写一份。kind 是哪一种：start、text、reasoning、sync、tool、tool_end、
 *  approval、approval_end、notice、usage、done；其余几项只在用到的那种里带着。 */
export interface AIEvent {
  chat: string
  kind: string
  /** 对话里看得见的第几条消息 */
  msg?: number
  /** 块在这条消息里的序号 */
  index?: number
  /** 新到的几个字，或者提醒、失败原因、要点同意的事 */
  text?: string
  block?: AIBlock | null
  message?: AIMessage | null
  in?: number
  out?: number
  /** 等用户点同意的那件事的编号 */
  approval?: string
  /** approval_end 里：同意了 */
  ok?: boolean
  /** done 里：用户按了停止 */
  stopped?: boolean
}

/** 连接的 specs 里用到的记号：这条连接用规范库里的全部规范（和桌面端的 SpecAll 一致）。 */
export const SPEC_ALL = '*'
/** 连接的 specs 里的记号：这条连接一份翻译规范都不用（和桌面端的 SpecNone 一致，2026-12-21 用户：翻译规范支持清空）。 */
export const SPEC_NONE = 'none'

/** 这条连接的 specs 是不是表示“全部规范”：没挑过（空）或者写着“全部”都是；写着“不用”的不算。 */
export function specsAreAll(specs: readonly string[] | null | undefined): boolean {
  const picked = specs ?? []
  return !picked.includes(SPEC_NONE) && (picked.length === 0 || picked.includes(SPEC_ALL))
}

/** 这条连接用哪几份翻译规范，写成一句话。specs 是规范库里的全部规范。 */
export function specTextOf(c: Pick<Connection, 'specs'>, specs: readonly Pick<SpecMeta, 'id' | 'name'>[]): string {
  const picked = c.specs ?? []
  if (picked.includes(SPEC_NONE) && !picked.includes(SPEC_ALL)) return '不使用翻译规范'
  if (specsAreAll(picked)) return specs.length === 0 ? '全部（规范库是空的）' : `全部规范（${specs.length} 份）`
  const names = picked.map((id) => specs.find((s) => s.id === id)?.name).filter((n): n is string => !!n)
  return names.length > 0 ? names.join('、') : '（挑的规范已经删掉了）'
}

/** 各个抽屉的默认大小，单位是像素。上次的大小没有记住，或者记住的不合理时用这些值。
 *  连接、主题、消息三个抽屉从左往右排在一起，右边还要给详情留地方，所以默认都不宽。 */
export const LAYOUT_DEFAULTS = { sidebar: 240, tree: 320, messages: 380, publish: 270 }
/** 抽屉大小的上下限，单位是像素。发布抽屉的下限是标题栏、主题那一行、两行高的内容框和操作栏加起来的高度，再矮“发送”就被挤出抽屉了。 */
export const LAYOUT_LIMITS = {
  sidebar: [200, 480],
  tree: [230, 640],
  messages: [280, 760],
  publish: [180, 1400],
} as const

/** 把一个面板的大小限制在 lo 和 hi 之间；没有记住大小时用 LAYOUT_DEFAULTS 里的值。 */
export function panelSize(saved: number | undefined | null, fallback: number, lo: number, hi: number): number {
  const v = saved && saved > 0 ? saved : fallback
  return Math.min(hi, Math.max(lo, v))
}

/** 消息列表一行上能单独显示或隐藏的几个界面元素。id 存在设置项 msgFields 里（存的是“不显示哪些”）。 */
export const MSG_FIELDS = [
  { id: 'time', label: '时间', hint: '收到这条消息的时刻，写到毫秒' },
  { id: 'gap', label: '间隔', hint: '时间前面括号里和同一个主题上一条消息隔了多久' },
  { id: 'topic', label: '主题', hint: '每一行标出这条消息属于哪个主题' },
  { id: 'tags', label: '标签', hint: 'QoS、retain（R）、本机发出（发出）这几个小标签' },
  { id: 'trans', label: '翻译', hint: '配了字段翻译时，翻译出来的说明' },
] as const

/** 连接图标可选的颜色。冷色排在前面，红、橙、黄这类告警色排在后面，免得一上来就挑到刺眼的。 */
export const COLORS = [
  { name: '蓝', value: '#3b82f6' },
  { name: '青', value: '#06b6d4' },
  { name: '绿青', value: '#14b8a6' },
  { name: '靛', value: '#6366f1' },
  { name: '紫', value: '#a855f7' },
  { name: '天蓝', value: '#0ea5e9' },
  { name: '绿', value: '#22c55e' },
  { name: '黄', value: '#eab308' },
  { name: '橙', value: '#f97316' },
  { name: '红', value: '#ef4444' },
  { name: '粉', value: '#ec4899' },
  { name: '棕', value: '#a16207' },
  { name: '灰', value: '#6b7280' },
  { name: '黑', value: '#111827' },
] as const

/** 连接图标可选的图标名。 */
export const ICONS = ['cloud', 'server', 'factory', 'chip', 'router', 'database', 'bolt', 'home'] as const
/** 图标的中文名，图标下拉框里显示（2026-12-16 用户：图标颜色改成下拉）。 */
export const ICON_NAMES: Record<string, string> = { cloud: '云', server: '服务器', factory: '工厂', chip: '芯片', router: '路由', database: '数据库', bolt: '闪电', home: '房子' }

/** 详情里高亮规则能选的颜色，和桌面端的 HighlightColorList 一致。都是蓝、青、靛这一族的冷色。 */
export const HIGHLIGHT_COLORS = ['blue', 'cyan', 'teal', 'indigo', 'violet', 'sky'] as const
/** 高亮颜色的中文名。 */
export const HIGHLIGHT_NAMES: Record<string, string> = { blue: '蓝', cyan: '青', teal: '绿青', indigo: '靛', violet: '紫', sky: '天蓝' }

const emptyTls = (): TLSConfig => ({ insecure: false, caFile: '', certFile: '', keyFile: '' })

/** 新建一个空白的 Kafka 参数。 */
const emptyKafka = (): KafkaConfig => ({ brokers: [], secure: false, tls: null, username: '', mechanism: 'PLAIN', group: '', start: 'end', topics: [] })

/** 新建一组空白的串口参数：波特率 115200、8 位数据、不校验、1 位停止位，按空闲时间分帧。 */
export function emptySerial(): SerialConfig {
  return { port: '', baud: 115200, dataBits: 8, parity: 'N', stopBits: 1, frame: 'idle', delimiter: '0D0A', idleMs: 30, length: 0 }
}

/**
 * 把一组串口参数里为 0 或者空的项补成默认值。桌面端对为 0 的项也是按这些默认值算的，界面上照同一个口径显示。
 * 第六轮之前存的连接里没有串口这一块，读出来各项都是 0。defaultBaud 是这个场合默认的波特率：串口连接是 115200，Modbus RTU 是 9600。
 */
export function withSerialDefaults(s: Partial<SerialConfig> | null | undefined, defaultBaud = 115200): SerialConfig {
  const src = s ?? {}
  return {
    port: src.port ?? '',
    baud: src.baud || defaultBaud,
    dataBits: src.dataBits || 8,
    parity: (src.parity || 'N').toUpperCase(),
    stopBits: src.stopBits || 1,
    frame: src.frame || 'idle',
    delimiter: src.delimiter || '0D0A',
    idleMs: src.idleMs || 30,
    length: src.length || 0,
  }
}

/** 串口参数写成一行，例如 COM3 115200 8N1，显示在连接列表和页签上。 */
export function serialText(s: Partial<SerialConfig> | null | undefined, defaultBaud = 115200): string {
  const c = withSerialDefaults(s, defaultBaud)
  return `${c.port.trim()} ${c.baud} ${c.dataBits}${c.parity}${c.stopBits}`.trim()
}

/** 新建一个空白的 Modbus 参数：Modbus TCP、没有采集点。RTU 用的串口默认 9600 8N1。 */
export function emptyModbus(): ModbusConfig {
  return { mode: 'tcp', address: '', serial: { ...emptySerial(), baud: 9600 }, timeout: 1000, points: [] }
}

/** Modbus 连接的地址写成一行：TCP 是地址，RTU 是串口参数，例如 COM3 9600 8N1。 */
export function modbusText(m: Partial<ModbusConfig> | null | undefined): string {
  if (m?.mode !== 'rtu') return (m?.address ?? '').trim()
  return serialText(m.serial, 9600)
}

/** 新建一个空白的连接，字段都填好默认值。protocol 见 PROTOCOLS。 */
export function newConnection(protocol: string = 'mqtt'): Connection {
  return {
    kafka: emptyKafka(),
    id: '',
    name: '',
    protocol,
    icon: 'cloud',
    color: COLORS[0].value,
    mqtt: {
      broker: '',
      clientId: '',
      username: '',
      version: '3.1.1',
      keepAlive: 30,
      cleanSession: true,
      tls: emptyTls(),
      headers: [],
    },
    ws: { url: '', headers: [], subprotocols: [], tls: emptyTls(), binary: false },
    redis: { address: '', db: 0, secure: false, mode: 'pubsub', start: 'end', sep: ':', username: '', tls: null },
    rabbitmq: { url: '', vhost: '', sep: '/', username: '', manageUrl: '', tls: null },
    rocketmq: { namesrv: [], group: '', start: 'end', topics: [], accessKey: '' },
    serial: emptySerial(),
    modbus: emptyModbus(),
    // MQTT 预填两个常用订阅：# 收所有普通主题，$SYS/# 收 Broker 自己的状态。
    // 别的协议没有“订阅”的概念（Kafka 看主题、串口按分帧收），保持空着
    subscriptions:
      protocol === 'mqtt'
        ? [
            { filter: '#', qos: 0 },
            { filter: '$SYS/#', qos: 0 },
          ]
        : [],
    // 存储设置全填 0，表示用默认值，保存时由桌面端补齐
    store: { maxMsgs: 0, hardMaxMsgs: 0, maxBytes: 0, reserve: 0, perTopicMax: 0, maxPayload: 0, recentSize: 0, maxTopics: 0 },
    filter: { include: [], exclude: [], containsAny: [], regex: '', minSize: 0, maxSize: 0, expr: '' },
    hasPassword: false,
    group: '',
    pins: [],
    mappings: [],
    // 翻译规范默认用规范库里的全部（规范是全局的，按主题匹配）；要只用其中几份，在编辑连接里挑
    specs: [SPEC_ALL],
  }
}

/** 协议在列表、页签和悬浮卡片上的叫法。 */
const TYPE_NAMES: Record<string, string> = {
  aliyun: '阿里云 MQTT',
  ws: 'WebSocket',
  kafka: 'Kafka',
  redis: 'Redis',
  rabbitmq: 'RabbitMQ',
  rocketmq: 'RocketMQ',
  serial: '串口',
  modbus: 'Modbus',
}

/** 连接的类型，显示在列表、页签和悬浮卡片上。 */
export function typeOf(c: Connection): string {
  const name = TYPE_NAMES[c.protocol]
  if (name) return name
  return c.mqtt.version === '5' ? 'MQTT 5.0' : 'MQTT 3.1.1'
}

/** 按类型分组时用的名字：只写协议，不带版本（分组标题里“MQTT 3.1.1”和“MQTT 5.0”分成两组没有意义）。 */
export function groupOf(c: Connection): string {
  return TYPE_NAMES[c.protocol] ?? 'MQTT'
}

/** 主题最后一段的名称；主题本身就是一段时原样返回。 */
export function leafOf(topic: string): string {
  const i = topic.lastIndexOf('/')
  return i < 0 ? topic : topic.slice(i + 1)
}

/** 连接地址的一行摘要，显示在列表和页签上。 */
export function addressOf(c: Connection): string {
  if (c.protocol === 'ws') return c.ws.url
  if (c.protocol === 'kafka') return (c.kafka.brokers ?? []).join('、')
  if (c.protocol === 'redis') return c.redis?.address ?? ''
  if (c.protocol === 'rabbitmq') return c.rabbitmq?.url ?? ''
  if (c.protocol === 'rocketmq') return (c.rocketmq?.namesrv ?? []).join('、')
  if (c.protocol === 'serial') return serialText(c.serial)
  if (c.protocol === 'modbus') return modbusText(c.modbus)
  return c.mqtt.broker
}

/** 名称留空时用的默认连接名称（和桌面端 defaultName 一致，2026-12-16 用户：没填名称不让保存）。 */
export function defaultName(protocol: string): string {
  if (protocol === 'aliyun') return '阿里云 MQTT'
  return TYPE_NAMES[protocol] ?? 'MQTT'
}

/** 连接地址给人看的写法：MQTT 默认的协议头 tcp:// 省掉，列表里省地方。 */
export function addressText(c: Connection): string {
  return addressOf(c).replace(/^tcp:\/\//, '')
}

/** 这个协议能不能在连上之后随时加订阅、退订。Kafka、RocketMQ、Modbus 要读的东西在连接的设置里定，串口和通用 WebSocket 收什么由对端决定。 */
export function canSubscribe(protocol: string): boolean {
  return isMqttProtocol(protocol) || protocol === 'redis' || protocol === 'rabbitmq' || protocol === 'rocketmq'
}

/** 这条连接是不是走 MQTT 的（含阿里云云消息队列 MQTT）。阿里云只是在 MQTT 上多了一层 AccessKey 签名。 */
export function isMqttProtocol(protocol: string): boolean {
  return protocol === 'mqtt' || protocol === 'aliyun'
}

/** 阿里云连接在握手时实际用的客户端标识：Group ID@@@设备 ID（设备 ID 没填时是 svr，和桌面端 mqttConfig 一致）。
 *  Group ID 没填时不走签名，按普通 MQTT 的规则自动生成标识，这里返回空串。 */
export function aliyunClientId(c: Connection): string {
  const a = c.mqtt?.aliyun
  if (!a?.groupId) return ''
  return `${a.groupId}@@@${a.deviceId || 'svr'}`
}

/** 阿里云签名鉴权在握手时实际用的用户名：Signature|AccessKey ID|实例 ID（写法和适配器里的 AliyunUsername 一致）。
 *  AccessKey ID、实例 ID、Secret 没填齐时适配器不签名、用户名是空的，这里也返回空串。 */
export function aliyunUser(c: Connection): string {
  const a = c.mqtt?.aliyun
  if (!a?.accessKey || !a.instanceId || !c.hasPassword) return ''
  return `Signature|${a.accessKey}|${a.instanceId}`
}

/** 这个协议能不能列出服务器上全部可订阅的主题。 */
export function canListTopics(protocol: string): boolean {
  return isMqttProtocol(protocol) || protocol === 'redis' || protocol === 'rabbitmq' || protocol === 'rocketmq'
}

/** 订阅输入框里的提示，按协议各给一个例子。 */
export function subPlaceholder(protocol: string): string {
  switch (protocol) {
    case 'redis':
      return '频道或模式，例如 sensor:*'
    case 'rabbitmq':
      return '交换机/路由键，例如 amq.topic/device.#；已有队列写 @队列名'
    case 'rocketmq':
      return '主题，或者 主题/标签，例如 order/create'
    default:
      return '输入主题过滤器，回车订阅，例如 thing/#'
  }
}

/**
 * 把“订阅这一整个分支”换算成这个协议的过滤器写法。full 是分支的地址。
 * MQTT 用 #；Redis 用 glob 的 *；RabbitMQ 的路由键也认 #（交换机写在第一个斜杠前面）；RocketMQ 只能按主题订，标签不参与。
 */
export function branchFilter(protocol: string, full: string): string {
  switch (protocol) {
    case 'redis':
      return full + '/*'
    case 'rabbitmq':
      return full + '/#'
    case 'rocketmq':
      return full.split('/')[0]
    default:
      return full + '/#'
  }
}

/** 把键值列表整理成一行一行“键: 值”的文本，供多行输入框使用。 */
export function kvToText(list: KV[] | null | undefined): string {
  return (list ?? []).filter((kv) => kv.key !== '' || kv.value !== '').map((kv) => `${kv.key}: ${kv.value}`).join('\n')
}

/** 把一行一行“键: 值”的文本还原成键值列表。第一个冒号前面是键。 */
export function textToKv(text: string): KV[] {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')
    .map((line) => {
      const i = line.indexOf(':')
      if (i < 0) return { key: line, value: '' }
      return { key: line.slice(0, i).trim(), value: line.slice(i + 1).trim() }
    })
}

/** 把字符串数组整理成一行一个的文本。 */
export function linesToText(list: string[] | null | undefined): string {
  return (list ?? []).join('\n')
}

/** 把一行一个的文本还原成字符串数组，去掉空行和首尾空白。 */
export function textToLines(text: string): string[] {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')
}

/** 子协议一栏里多个用逗号分隔，换行也认。 */
export function splitProtocols(text: string): string[] {
  return text
    .split(/[\n,]/)
    .map((s) => s.trim())
    .filter((s) => s !== '')
}

/** WebSocket 握手里由程序自己生成的请求头。用户填了不生效，还会和程序生成的冲突，保存前直接去掉。 */
const WS_RESERVED_HEADERS = new Set(['connection', 'upgrade', 'host', 'sec-websocket-key', 'sec-websocket-version', 'sec-websocket-extensions', 'sec-websocket-accept'])

/** 整理 WebSocket 的额外请求头，打开编辑窗口、请求头填完和保存时都用它，和桌面端的规则一致。
 *  Sec-WebSocket-Protocol 是握手时协商子协议用的，不是普通请求头：填在额外请求头里客户端就没有声明子协议，
 *  服务器回什么都会报协议违规。这里把它的值并进子协议（原有的在前、并进来的在后，重复的只留一个），
 *  握手专用的其他头去掉。headers 保持原来的顺序。
 *  这两类行还没填值的先原样留着：用户常常先写名称再写值，刚写完名称就把那一行拿走，输入框会跟着消失。
 *  空值的行留着也没有影响，保存时桌面端会去掉。 */
export function tidyWsHeaders(headers: KV[] | null | undefined, subs: readonly string[] | null | undefined = []): { headers: KV[]; subs: string[]; moved: number; dropped: number } {
  const kept: KV[] = []
  const out: string[] = []
  let moved = 0
  let dropped = 0
  const push = (s: string) => {
    const v = s.trim()
    if (v !== '' && !out.includes(v)) out.push(v)
  }
  for (const s of subs ?? []) push(s)
  for (const kv of headers ?? []) {
    const key = kv.key.trim().toLowerCase()
    if (key === 'sec-websocket-protocol') {
      if (kv.value.trim() === '') {
        kept.push(kv)
        continue
      }
      for (const part of kv.value.split(',')) push(part)
      moved++
    } else if (key !== '' && WS_RESERVED_HEADERS.has(key)) {
      if (kv.value.trim() === '') {
        kept.push(kv)
        continue
      }
      dropped++
    } else {
      kept.push(kv)
    }
  }
  return { headers: kept, subs: out, moved, dropped }
}
