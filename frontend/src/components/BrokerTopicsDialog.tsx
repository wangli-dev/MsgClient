// 服务器上的主题列表：把 Broker 上此刻能订阅的主题列出来，勾选几个就订阅上。
// MQTT 的 Broker 通过管理接口取（EMQX 的路由表，也就是此刻有订阅的全部主题）；管理接口没配时退回到这条连接收到过消息的主题。
// Kafka 取全部的主题，勾选之后加进这条连接要消费的主题里。
import { useEffect, useMemo, useState } from 'react'
import { errMsg, svc } from '../api'
import { fmtNum } from '../format'
import { useStore } from '../store'
import type { BrokerAPI, BrokerTopic } from '../types'
import { Icon } from './Icon'
import { Button, CopyButton, IconButton, Modal, askConfirm } from './ui'

interface Props {
  connId: string
  onClose: () => void
}

/** 一次最多画多少行。主题有几万个时请用上面的框筛一下。 */
const MAX_ROWS = 600

const KIND_NAMES: Record<string, string> = { queue: '队列', exchange: '交换机', stream: '数据流', channel: '频道' }

/** BrokerTopicsDialog 列出服务器上的主题，让用户挑着订阅。 */
export function BrokerTopicsDialog({ connId, onClose }: Props) {
  const conn = useStore((s) => s.connections.find((c) => c.id === connId))
  const protocol = conn?.protocol ?? 'mqtt'
  const refresh = useStore((s) => s.refreshConnections)
  const toast = useStore((s) => s.toast)
  const [list, setList] = useState<BrokerTopic[] | null>(null)
  const [source, setSource] = useState('')
  const [note, setNote] = useState('')
  const [truncated, setTruncated] = useState(false)
  const [error, setError] = useState('')
  const [query, setQuery] = useState('')
  // 默认只看还没订阅的：已经订过的不用再挑
  const [onlyNew, setOnlyNew] = useState(true)
  const [checked, setChecked] = useState<Record<string, boolean>>({})
  const [busy, setBusy] = useState(false)
  // 管理接口的设置：地址、版本、账号和密码。密码留在系统钥匙串里，这里只记新填的
  const [api, setApi] = useState<BrokerAPI>(() => ({ url: conn?.mqtt?.api?.url ?? '', version: conn?.mqtt?.api?.version ?? '', key: conn?.mqtt?.api?.key ?? '' }))
  const [secret, setSecret] = useState('')
  const [showSecret, setShowSecret] = useState(false)
  const [hasSecret, setHasSecret] = useState(!!conn?.mqtt?.api?.key)
  const saveAPI = async () => {
    try {
      await svc.SetBrokerAPI(connId, api, secret)
      setSecret('')
      setHasSecret(true)
      await refresh()
      toast('管理接口的设置已经保存')
      void load()
    } catch (e) {
      toast(errMsg(e), 'error')
    }
  }

  const load = async () => {
    setBusy(true)
    setError('')
    try {
      const got = await svc.BrokerTopics(connId)
      setList(got?.topics ?? [])
      setSource(got?.source ?? '')
      setNote(got?.note ?? '')
      setTruncated(!!got?.truncated)
    } catch (e) {
      setList(null)
      setError(errMsg(e))
    } finally {
      setBusy(false)
    }
  }

  useEffect(() => {
    void load()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connId])

  const q = query.trim().toLowerCase()
  const matched = useMemo(
    () => (list ?? []).filter((t) => (!onlyNew || !t.subscribed) && (q === '' || t.topic.toLowerCase().includes(q) || (t.kind ?? '').toLowerCase().includes(q))),
    [list, onlyNew, q],
  )
  const shown = matched.slice(0, MAX_ROWS)

  /** 把当前筛出来的这些全部勾上（或者全部取消）。 */
  const checkAll = (on: boolean) => {
    setChecked((old) => {
      const next = { ...old }
      for (const t of matched) next[t.topic] = on
      return next
    })
  }
  const pickedCount = Object.values(checked).filter(Boolean).length
  const allOn = matched.length > 0 && matched.every((t) => checked[t.topic])

  /** 订阅勾选的主题。一条失败不影响其余的，最后把失败的报出来。 */
  const subscribe = async () => {
    const picked = matched.filter((t) => checked[t.topic])
    // RabbitMQ 里订阅已有的队列会把消息取走、和线上的消费者抢，先说清楚
    if (protocol === 'rabbitmq' && picked.some((t) => t.topic.startsWith('@'))) {
      const ok = await askConfirm({
        title: '订阅已有的队列',
        body: '订阅已有的队列之后，队列里的消息会被这个工具取走并确认，线上正在消费这个队列的程序就收不到了。只想看发到某个交换机的消息，请按“交换机/路由键”来订阅。',
        ok: '仍然订阅',
        danger: true,
      })
      if (!ok) return
    }
    setBusy(true)
    try {
      if (protocol === 'kafka') {
        // Kafka 要消费的主题在连接的设置里：加进去，重新连接之后生效
        const conn = useStore.getState().connections.find((c) => c.id === connId)
        if (!conn) return
        const topics = [...new Set([...(conn.kafka?.topics ?? []), ...picked.map((t) => t.topic)])]
        await svc.SaveConnection({ ...conn, kafka: { ...conn.kafka, topics } }, '')
        await refresh()
        toast(`已经加进要消费的主题，重新连接之后生效（一共 ${topics.length} 个）`)
        onClose()
        return
      }
      const failed: string[] = []
      for (const t of picked) {
        try {
          await svc.Subscribe(connId, t.topic, 0)
        } catch (e) {
          failed.push(`${t.topic}：${errMsg(e)}`)
        }
      }
      await refresh()
      if (failed.length === 0) toast(`已经订阅 ${picked.length} 个主题`)
      else toast(`订阅了 ${picked.length - failed.length} 个，${failed.length} 个失败：\n${failed.join('\n')}`, 'error')
      onClose()
    } catch (e) {
      toast(errMsg(e), 'error')
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal title="服务器上的主题" onClose={onClose} width={760}>
      <div className="muted small dialog-intro">
        {protocol === 'kafka'
          ? 'Broker 上全部的主题。勾选几个加进这条连接要消费的主题里，重新连接之后生效。'
          : '服务器上此刻能订阅的主题。勾选几个就订阅上，订阅随连接保存。'}
        {source === 'local' && (
          <div className="warn-text">{note}</div>
        )}
        {source === 'api' && note && <div className="muted small">{note}</div>}
      </div>
      {protocol === 'mqtt' && (
        <div className="topics-api">
          <div className="topics-api-title">
            <Icon name="gear" size={13} />
            管理接口（用来看服务器上的全部客户端和主题）
          </div>
          <div className="topics-api-row">
            <input className="input grow" placeholder="接口地址，留空按连接地址推算，例如 http://主机:18083" value={api.url} onChange={(e) => setApi({ ...api, url: e.target.value })} />
            <select className="input input-sm" title="EMQX 版本" value={api.version} onChange={(e) => setApi({ ...api, version: e.target.value })}>
              <option value="">自动识别</option>
              <option value="4">EMQX 4</option>
              <option value="5">EMQX 5</option>
            </select>
          </div>
          <div className="topics-api-row">
            <input className="input grow" placeholder="账号 / API 密钥" value={api.key} onChange={(e) => setApi({ ...api, key: e.target.value })} />
            <input className="input grow" type={showSecret ? 'text' : 'password'} placeholder={hasSecret ? '密码已保存，留空不改' : '密码 / API 密钥的密码'} autoComplete="new-password" value={secret} onChange={(e) => setSecret(e.target.value)} />
            <IconButton icon={showSecret ? 'eyeOff' : 'eye'} title={showSecret ? '隐藏密码' : '显示密码'} onClick={() => setShowSecret((v) => !v)} />
            <Button kind="primary" onClick={() => void saveAPI()}>保存设置</Button>
          </div>
        </div>
      )}
      {error && <div className="err-text small">{error}</div>}
      <div className="topics-bar">
        <div className="inline-filter grow">
          <Icon name="search" size={13} />
          <input className="input" placeholder="筛选主题…" value={query} onChange={(e) => setQuery(e.target.value)} />
          {query && <IconButton icon="close" title="清除" onClick={() => setQuery('')} />}
        </div>
        <label className="check">
          <input type="checkbox" checked={onlyNew} onChange={(e) => setOnlyNew(e.target.checked)} />
          只看还没订阅的
        </label>
        <span className="muted small nowrap">已选 {pickedCount} 个</span>
        <Button disabled={busy || matched.length === 0} onClick={() => checkAll(!allOn)}>
          {allOn ? '全部取消' : '全选筛出来的'}
        </Button>
        <Button icon="refresh" disabled={busy} onClick={() => void load()}>
          刷新
        </Button>
      </div>
      <div className="topics-list">
        {list === null && busy && <div className="empty small">正在读取服务器上的主题…</div>}
        {list && shown.length === 0 && <div className="empty small">{q ? '没有匹配的主题' : onlyNew ? '能订阅的都已经订阅了' : '服务器上没有可订阅的主题'}</div>}
        {shown.map((t) => (
          <label key={t.topic + (t.kind ?? '')} className={'topics-row' + (t.subscribed ? ' is-done' : '')}>
            <input type="checkbox" checked={!!checked[t.topic]} disabled={busy} onChange={(e) => setChecked((c) => ({ ...c, [t.topic]: e.target.checked }))} />
            <span className="mono ellipsis selectable" title={t.topic}>
              {t.topic}
            </span>
            <CopyButton text={t.topic} />
            {t.kind && <span className="tag">{KIND_NAMES[t.kind] ?? t.kind}</span>}
            {t.count > 0 && <span className="muted small nowrap">{fmtNum(t.count)}</span>}
            {t.subscribed && <span className="tag tag-on">已订阅</span>}
          </label>
        ))}
        {matched.length > MAX_ROWS && <div className="muted small topics-more">只列出了前 {MAX_ROWS} 个，一共 {fmtNum(matched.length)} 个。在上面的框里输入关键字缩小范围。</div>}
        {truncated && <div className="muted small topics-more">主题太多，没有列全。</div>}
      </div>
      <div className="dialog-foot">
        <span className="muted small">
          {list ? `筛出 ${fmtNum(matched.length)} 个，已选 ${fmtNum(pickedCount)} 个，一共 ${fmtNum(list.length)} 个` : busy ? '正在读取…' : ''}
        </span>
        <span className="spacer" />
        <Button onClick={onClose}>取消</Button>
        <Button kind="primary" disabled={busy || pickedCount === 0} onClick={() => void subscribe()}>
          {protocol === 'kafka' ? `加入消费（${pickedCount}）` : `订阅选中的（${pickedCount}）`}
        </Button>
      </div>
    </Modal>
  )
}
