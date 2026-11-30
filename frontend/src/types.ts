// 界面用到的数据类型都来自桌面端生成的绑定代码，这里统一转出来，组件只认这里的名字。
import type {
  Connection, MQTTConfig, WSConfig, BrokerAPI, KafkaConfig, KafkaTopic, Subscription, Settings, SessionInfo, SessionStats,
  MessageInfo, MessagePage, MessageDetail, PublishRequest, PublishRecord, KV, TestRecord, TreeSummary, ExplorerConnection, ExportRequest,
  Layout, BranchLevel, MessageDigest, RecordOptions, RecordState, ClientInfo, SelfClient, ClientList,
  Highlight, BrokerTopic, BrokerTopicList, BrokerAPITest, BrokerOverview, BrokerNode, BrokerAlarm, LogEntry, LogPage, TraceState,
  MQTTXConnection, MQTTXImportResult,
} from '../bindings/github.com/wangli-dev/MsgClient/internal/app/models'
import type { NodeInfo, CaptureFilter, StoreConfig, TopicStats, FieldStat, FieldPoint, ValueCount, FieldInfo, FieldMapping, FieldValue } from '../bindings/github.com/wangli-dev/MsgClient/internal/core/models'
import type { ProbeReport, ProbeStep, TLSConfig } from '../bindings/github.com/wangli-dev/MsgClient/internal/adapter/models'

export type {
  Connection, MQTTConfig, WSConfig, BrokerAPI, KafkaConfig, KafkaTopic, Subscription, Settings, SessionInfo, SessionStats,
  MessageInfo, MessagePage, MessageDetail, PublishRequest, PublishRecord, KV, TestRecord, TreeSummary,
  NodeInfo, CaptureFilter, StoreConfig, ProbeReport, ProbeStep, TLSConfig, ExplorerConnection,
  TopicStats, FieldStat, FieldPoint, ValueCount, FieldInfo, ExportRequest, Layout, BranchLevel, MessageDigest,
  RecordOptions, RecordState, ClientInfo, SelfClient, ClientList,
  Highlight, BrokerTopic, BrokerTopicList, BrokerAPITest, BrokerOverview, BrokerNode, BrokerAlarm, LogEntry, LogPage, TraceState,
  MQTTXConnection, MQTTXImportResult,
  FieldMapping, FieldValue,
}

/** 各个抽屉的默认大小，单位是像素。上次的大小没有记住，或者记住的不合理时用这些值。
 *  连接、主题、消息三个抽屉从左往右排在一起，右边还要给详情留地方，所以默认都不宽。 */
export const LAYOUT_DEFAULTS = { sidebar: 240, tree: 320, messages: 380, publish: 270 }
/** 抽屉大小的上下限，单位是像素。 */
export const LAYOUT_LIMITS = {
  sidebar: [200, 480],
  tree: [230, 640],
  messages: [280, 760],
  publish: [150, 1400],
} as const

/** 把一个面板的大小限制在 lo 和 hi 之间；没有记住大小时用 LAYOUT_DEFAULTS 里的值。 */
export function panelSize(saved: number | undefined | null, fallback: number, lo: number, hi: number): number {
  const v = saved && saved > 0 ? saved : fallback
  return Math.min(hi, Math.max(lo, v))
}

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

/** 详情里高亮规则能选的颜色，和桌面端的 HighlightColorList 一致。都是蓝、青、靛这一族的冷色。 */
export const HIGHLIGHT_COLORS = ['blue', 'cyan', 'teal', 'indigo', 'violet', 'sky'] as const
/** 高亮颜色的中文名。 */
export const HIGHLIGHT_NAMES: Record<string, string> = { blue: '蓝', cyan: '青', teal: '绿青', indigo: '靛', violet: '紫', sky: '天蓝' }

const emptyTls = (): TLSConfig => ({ insecure: false, caFile: '', certFile: '', keyFile: '' })

/** 新建一个空白的 Kafka 参数。 */
const emptyKafka = (): KafkaConfig => ({ brokers: [], secure: false, tls: null, username: '', mechanism: 'PLAIN', group: '', start: 'end', topics: [] })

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
    subscriptions: [],
    // 存储设置全填 0，表示用默认值，保存时由桌面端补齐
    store: { maxMsgs: 0, hardMaxMsgs: 0, maxBytes: 0, reserve: 0, perTopicMax: 0, maxPayload: 0, recentSize: 0 },
    filter: { include: [], exclude: [], containsAny: [], regex: '', minSize: 0, maxSize: 0, expr: '' },
    hasPassword: false,
    latencyField: '',
    group: '',
    pins: [],
    mappings: [],
  }
}

/** 协议在列表、页签和悬浮卡片上的叫法。 */
const TYPE_NAMES: Record<string, string> = {
  ws: 'WebSocket',
  kafka: 'Kafka',
  redis: 'Redis',
  rabbitmq: 'RabbitMQ',
  rocketmq: 'RocketMQ',
}

/** 连接的类型，显示在列表、页签和悬浮卡片上。 */
export function typeOf(c: Connection): string {
  const name = TYPE_NAMES[c.protocol]
  if (name) return name
  return c.mqtt.version === '5' ? 'MQTT 5.0' : 'MQTT 3.1.1'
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
  return c.mqtt.broker
}

/** 连接地址给人看的写法：MQTT 默认的协议头 tcp:// 省掉，列表里省地方。 */
export function addressText(c: Connection): string {
  return addressOf(c).replace(/^tcp:\/\//, '')
}

/** 这个协议能不能在连上之后随时加订阅、退订。Kafka 要消费的主题在连接的设置里选，通用 WebSocket 收什么由服务器决定。 */
export function canSubscribe(protocol: string): boolean {
  return protocol === 'mqtt' || protocol === 'redis' || protocol === 'rabbitmq' || protocol === 'rocketmq'
}

/** 这个协议能不能列出服务器上全部可订阅的主题。 */
export function canListTopics(protocol: string): boolean {
  return protocol === 'mqtt' || protocol === 'redis' || protocol === 'rabbitmq' || protocol === 'rocketmq'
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
      return '主题过滤器，例如 thing/#'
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
