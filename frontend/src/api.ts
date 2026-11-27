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
