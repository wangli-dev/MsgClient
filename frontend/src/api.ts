// 调用桌面端服务的小工具，以及载荷编解码。
import { Events } from '@wailsio/runtime'
import * as svc from '../bindings/github.com/wangli-dev/MsgClient/internal/app/app'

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

/** 取回来的载荷，按“连接:流水号”缓存一小会儿。悬浮预览在同一个元素上反复进出时不用再取。 */
const payloadCache = new Map<string, Uint8Array>()

/** 取一条消息的原始字节。取不到时抛出异常。 */
export async function loadPayload(connId: string, seq: number): Promise<Uint8Array> {
  const key = `${connId}:${seq}`
  const hit = payloadCache.get(key)
  if (hit) return hit
  const d = await svc.MessagePayload(connId, seq)
  const bytes = b64ToBytes(d.payload ?? '')
  // 只留最近的一百多条，大消息不会在界面里越攒越多
  if (payloadCache.size > 128) payloadCache.clear()
  payloadCache.set(key, bytes)
  return bytes
}

/** 一个连接关掉之后，它的载荷缓存也用不上了。 */
export function dropPayloads(connId: string): void {
  for (const key of payloadCache.keys()) if (key.startsWith(connId + ':')) payloadCache.delete(key)
}

/** 把数字限制在 lo 和 hi 之间。 */
export function clamp(n: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, n))
}
