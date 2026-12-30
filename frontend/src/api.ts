// 调用桌面端服务的小工具，以及载荷编解码。
import { Events } from '@wailsio/runtime'
import * as svc from '../bindings/github.com/wangli-dev/MsgClient/internal/app/app'
import { decodeText } from './format'

export { svc }

/** 把异常整理成可以显示的一句话。 */
export function errMsg(e: unknown): string {
  if (e instanceof Error) return e.message
  return String(e)
}

/** 桌面端的 []byte 传过来是 Base64 文本，这里还原成字节。 */
export function b64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

/** 把字节编码成 Base64。 */
export function bytesToB64(bytes: Uint8Array): string {
  let bin = ''
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk))
  }
  return btoa(bin)
}

/** 文本转字节。 */
export function textToBytes(text: string): Uint8Array {
  return new TextEncoder().encode(text)
}

/** 字节转十六进制文本。 */
export function bytesToHex(bytes: Uint8Array): string {
  let out = ''
  for (const b of bytes) out += b.toString(16).padStart(2, '0')
  return out
}

/** 十六进制文本转字节，不合法时返回 null。 */
export function hexToBytes(text: string): Uint8Array | null {
  const clean = text.replace(/[\s:,]/g, '')
  if (clean.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(clean)) return null
  const out = new Uint8Array(clean.length / 2)
  for (let i = 0; i < out.length; i++) out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16)
  return out
}

/** Base64 文本转字节，不合法时返回 null。 */
export function b64TextToBytes(text: string): Uint8Array | null {
  try {
    return b64ToBytes(text.replace(/\s/g, ''))
  } catch {
    return null
  }
}

/** 监听桌面端发来的事件，返回取消监听的函数。 */
export function onEvent<T>(name: string, handler: (data: T) => void): () => void {
  // 事件名不在已登记的表里，运行时库把数据当成任意类型，这里按调用方给的类型转一下
  return Events.On(name, (ev) => handler(ev.data as T))
}

/** 取回来的载荷，按“连接:流水号”缓存一小会儿。悬浮预览在同一个元素上反复进出时不用再取。
    上限按总字节算（1MB，2026-12-30 内存再收紧一档）：以前只按条数清（128 条），几条大消息就能在界面里攒下几百 MB。 */
const payloadCache = new Map<string, Uint8Array>()
const PAYLOAD_CACHE_BYTES = 1 * 1024 * 1024
let payloadCacheBytes = 0

/** 放进缓存，超了预算就从最早放进去的开始扔；最近取过的排在后面，最后才轮到它。 */
function cachePayload(key: string, bytes: Uint8Array): void {
  if (bytes.byteLength > PAYLOAD_CACHE_BYTES) return
  payloadCache.set(key, bytes)
  payloadCacheBytes += bytes.byteLength
  for (const [k, v] of payloadCache) {
    if (payloadCacheBytes <= PAYLOAD_CACHE_BYTES) break
    payloadCache.delete(k)
    payloadCacheBytes -= v.byteLength
  }
}

/** 取一条消息的原始字节。取不到时抛出异常。 */
export async function loadPayload(connId: string, seq: number): Promise<Uint8Array> {
  const key = `${connId}:${seq}`
  const hit = payloadCache.get(key)
  if (hit) {
    // 重新排到末尾，常用的不容易被挤掉
    payloadCache.delete(key)
    payloadCache.set(key, hit)
    return hit
  }
  const d = await svc.MessagePayload(connId, seq)
  const bytes = b64ToBytes(d.payload ?? '')
  cachePayload(key, bytes)
  return bytes
}

/** 一个连接关掉之后，它的载荷缓存也用不上了。 */
export function dropPayloads(connId: string): void {
  for (const [key, v] of payloadCache) {
    if (key.startsWith(connId + ':')) {
      payloadCache.delete(key)
      payloadCacheBytes -= v.byteLength
    }
  }
  for (const [key, text] of textCache) {
    if (key.startsWith(connId + ':')) {
      textCache.delete(key)
      textCacheBytes -= text.length
    }
  }
}

/** 一批消息的内容文字，按“连接:流水号”缓存。消息列表按字段筛内容时要看完整的文字（列表里带的缩略内容只有前 240 个字符），
 *  一批一次取回来，之后只取还没取过的那些。max 是每条最多取多少字节。 */
const textCache = new Map<string, string>()
const TEXT_CACHE_MAX = 100
const TEXT_CACHE_BYTES = 1 * 1024 * 1024
let textCacheBytes = 0

export async function loadTexts(connId: string, seqs: number[], max = 0): Promise<Map<number, string>> {
  const out = new Map<number, string>()
  const need: number[] = []
  for (const seq of seqs) {
    const key = `${connId}:${seq}`
    const hit = textCache.get(key)
    if (hit !== undefined) {
      // 取过就排到末尾：常看的行不容易被挤掉（和载荷缓存同一套办法）
      textCache.delete(key)
      textCache.set(key, hit)
      out.set(seq, hit)
    } else if (!need.includes(seq)) need.push(seq)
  }
  if (need.length > 0) {
    const got = (await svc.MessageTexts(connId, need, max)) ?? []
    for (let i = 0; i < need.length; i++) {
      let text = got[i] ?? ''
      // 批量接口对超过上限的消息给空串：这种少数几条单独取完整载荷，不能让它永远空白/筛不动
      if (text === '') {
        try {
          text = decodeText(await loadPayload(connId, need[i]), 'utf-8')
        } catch {
          text = ''
        }
      }
      out.set(need[i], text)
      const key = `${connId}:${need[i]}`
      const old = textCache.get(key)
      if (old !== undefined) textCacheBytes -= old.length
      textCache.set(key, text)
      textCacheBytes += text.length
    }
    // 只留最近取回的 100 条，而且总量不超过 1MB：内容可能很长，不能一路攒
    while (textCache.size > TEXT_CACHE_MAX || textCacheBytes > TEXT_CACHE_BYTES) {
      const oldest = textCache.keys().next().value
      if (oldest === undefined) break
      textCacheBytes -= textCache.get(oldest)?.length ?? 0
      textCache.delete(oldest)
    }
  }
  return out
}

/** 发布表单的草稿：抽屉收起来再打开还在，每个连接一份。放在这里是为了关页签时能一起清掉（不引入组件间的循环依赖）。 */
export interface PublishDraft {
  topic: string
  payload: string
  mode: 'text' | 'json' | 'hex'
  qos: number
  retain: boolean
  binary: boolean
  key: string
  editorH?: number
}

const drafts = new Map<string, PublishDraft>()

export function draftOf(connId: string): PublishDraft | undefined {
  return drafts.get(connId)
}

export function setDraft(connId: string, d: PublishDraft): void {
  drafts.set(connId, d)
}

/** 关页签之后这份草稿也没用了。 */
export function dropDraft(connId: string): void {
  drafts.delete(connId)
}

/** 把数字限制在 lo 和 hi 之间。 */
export function clamp(n: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, n))
}
