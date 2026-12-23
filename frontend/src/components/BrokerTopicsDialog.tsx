// 服务器上的主题列表：把 Broker 上此刻能订阅的主题列出来，勾选几个就订阅上。
// MQTT 的 Broker 通过管理接口取（EMQX 的路由表，也就是此刻有订阅的全部主题）；管理接口没配时退回到这条连接收到过消息的主题。
// 管理接口的地址、账号、密码可以就在这个窗口里填、测试、保存（存进这条连接，密码进系统钥匙串），也能回看已经保存的。
// Kafka 取全部的主题，勾选之后加进这条连接要消费的主题里。
import { useEffect, useMemo, useState } from 'react'
import { errMsg, svc } from '../api'
import { fmtNum } from '../format'
import { useStore } from '../store'
import type { BrokerAPI, BrokerAPITest, BrokerTopic } from '../types'
import { Icon } from './Icon'
import { Select, Button, CopyButton, IconButton, Modal, askConfirm } from './ui'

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
  // 管理接口的设置：地址、版本、账号和密码。密码存在系统钥匙串里，读不回来，这里只记新填的
  // （连接里这一项叫 brokerApi）
  const [api, setApi] = useState<BrokerAPI>(() => ({ url: conn?.mqtt?.brokerApi?.url ?? '', version: conn?.mqtt?.brokerApi?.version ?? '', key: conn?.mqtt?.brokerApi?.key ?? '' }))
  const [secret, setSecret] = useState('')
  const [showSecret, setShowSecret] = useState(false)
  // 管理接口那一栏平时收成一行，点开才展开表单；还没配过账号时默认展开
  const [apiOpen, setApiOpen] = useState(!conn?.mqtt?.brokerApi?.key)
  const [apiBusy, setApiBusy] = useState(false)
  const [test, setTest] = useState<BrokerAPITest | null>(null)
  // 这条连接是不是已经保存过管理接口的密码。看的是钥匙串里有没有，不是账号填没填
  const [hasSecret, setHasSecret] = useState(false)
  useEffect(() => {
    if (protocol !== 'mqtt') return
    svc
      .Clients(connId)
      .then((l) => setHasSecret(!!l?.hasSecret))
      .catch(() => undefined)
  }, [connId, protocol])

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

  /** 先试一下管理接口连不连得上，连得上才保存，然后重新读一遍主题。 */
  const saveAPI = async () => {
    setApiBusy(true)
    try {
      const res = await svc.TestBrokerAPI(connId, api, secret)
      setTest(res)
      if (!res.ok) return
      // 版本选的是“自动识别”时，把认出来的版本记下来：以后不用每次先识别，收着的那一行也写明是 EMQX 几
      const toSave = api.version === '' || api.version === 'auto' ? { ...api, version: res.version } : api
      await svc.SetBrokerAPI(connId, toSave, secret)
      setApi(toSave)
      setSecret('')
      setHasSecret(true)
      await refresh()
      toast('管理接口的设置已经保存')
      void load()
    } catch (e) {
      setTest({ ok: false, message: errMsg(e), version: '', clients: 0, millis: 0 })
    } finally {
      setApiBusy(false)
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
        const cur = useStore.getState().connections.find((c) => c.id === connId)
        if (!cur) return
        const topics = [...new Set([...(cur.kafka?.topics ?? []), ...picked.map((t) => t.topic)])]
        await svc.SaveConnection({ ...cur, kafka: { ...cur.kafka, topics } }, '')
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
    <Modal title="服务器上的主题" onClose={onClose} width={760} sizeKey="broker-topics">
      <div className="dialog-page topics-page">
      {/* 说明分条列出，每条带缩进的小圆点：一大段灰字挤在一起看不清（用户 2026-12-09 的截图） */}
      <div className="muted small dialog-intro topics-intro">
        {protocol === 'kafka' ? (
          <div className="topics-intro-item">Broker 上的全部主题，勾选的加进这条连接要消费的主题里，重新连接后生效。</div>
        ) : (
          <>
            <div className="topics-intro-item">服务器上此刻能订阅的主题，勾选的订阅上，随连接保存。</div>
            <div className="topics-intro-item">要服务器上全部的主题，在“管理接口”里填 EMQX 的管理账号再刷新；没填时列的是这条连接自己收到过的。</div>
          </>
        )}
        {source === 'local' && <div className="topics-intro-item warn-text">{note}</div>}
        {source === 'api' && note && <div className="topics-intro-item">{note}</div>}
      </div>
      {protocol === 'mqtt' && (
        <div className={'topics-api' + (apiOpen ? ' is-open' : '')}>
          {/* 收着的一行：点一下展开表单，能回看保存过的地址、版本和账号 */}
          <button type="button" className="topics-api-head" title={apiOpen ? '收起管理接口的设置' : '展开管理接口的设置'} onClick={() => setApiOpen((o) => !o)}>
            <Icon name={apiOpen ? 'chevronDown' : 'chevronRight'} size={12} />
            <span className="topics-api-title">管理接口</span>
            <span className="muted small ellipsis">
              {api.key
                ? `${api.version === '4' || api.version === '5' ? `EMQX ${api.version} · ` : ''}账号 ${api.key} · ${hasSecret ? '密码已保存' : '密码还没填'}`
                : '还没填账号，现在只列出这条连接自己收到过消息的主题'}
            </span>
          </button>
          {apiOpen && (
            <>
              <div className="topics-api-row">
                <input
                  className="input grow"
                  placeholder="接口地址，例如 http://主机:18083；留空按连接的地址推算"
                  spellCheck={false}
                  value={api.url}
                  onChange={(e) => {
                    setApi({ ...api, url: e.target.value })
                    setTest(null)
                  }}
                />
                <Select className="input input-sm" title="EMQX 的大版本" value={api.version} onChange={(v) => { setApi({ ...api, version: v }); setTest(null) }}>
                  <option value="">自动识别版本</option>
                  <option value="4">EMQX 4</option>
                  <option value="5">EMQX 5</option>
                </Select>
              </div>
              <div className="topics-api-row">
                <input
                  className="input grow"
                  placeholder="账号：控制台用户名（EMQX 5/6 也可以填 API Key）"
                  autoComplete="off"
                  spellCheck={false}
                  value={api.key}
                  onChange={(e) => {
                    setApi({ ...api, key: e.target.value })
                    setTest(null)
                  }}
                />
                <input
                  className="input grow"
                  type={showSecret ? 'text' : 'password'}
                  placeholder={hasSecret ? '密码已保存，留空不改' : '密码：控制台密码或 API Secret'}
                  autoComplete="new-password"
                  spellCheck={false}
                  value={secret}
                  onChange={(e) => {
                    setSecret(e.target.value)
                    setTest(null)
                  }}
                />
                <IconButton icon={showSecret ? 'eyeOff' : 'eye'} title={showSecret ? '隐藏密码' : '显示刚输入的密码'} onClick={() => setShowSecret((v) => !v)} />
                <Button kind="primary" disabled={apiBusy || api.key.trim() === ''} onClick={() => void saveAPI()}>
                  {apiBusy ? '测试中…' : '测试并保存'}
                </Button>
              </div>
              {test && (
                <div className={'api-test-result small ' + (test.ok ? 'is-ok' : 'is-bad')}>
                  {test.message}
                  {test.millis > 0 && `（${test.millis} 毫秒）`}
                </div>
              )}
            </>
          )}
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
        {shown.map((t) => {
          // 按主题的层级缩进，每行只写最后一段，看得出层次；公共的前缀不用每行写全（MQTT Explorer 也是这么排的）。
          // 没有分隔符的主题（Redis 的频道、RabbitMQ 的队列名）就整名一行、不缩进
          const segs = t.topic.split('/')
          const depth = segs.length - 1
          return (
            <label key={t.topic + (t.kind ?? '')} className={'topics-row' + (t.subscribed ? ' is-done' : '')} style={{ paddingLeft: 10 + depth * 16 }}>
              <input type="checkbox" checked={!!checked[t.topic]} disabled={busy} onChange={(e) => setChecked((c) => ({ ...c, [t.topic]: e.target.checked }))} />
              <span className="mono ellipsis selectable grow" title={t.topic}>
                {segs[depth]}
              </span>
              <CopyButton text={t.topic} />
              {t.kind && <span className="tag">{KIND_NAMES[t.kind] ?? t.kind}</span>}
              {t.count > 0 && <span className="muted small nowrap">{fmtNum(t.count)}</span>}
              {t.subscribed && <span className="tag tag-on">已订阅</span>}
            </label>
          )
        })}
        {matched.length > MAX_ROWS && <div className="muted small topics-more">只列出了前 {MAX_ROWS} 个，一共 {fmtNum(matched.length)} 个。在上面的框里输入关键字缩小范围。</div>}
        {truncated && <div className="muted small topics-more">主题太多，没有列全。</div>}
      </div>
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
