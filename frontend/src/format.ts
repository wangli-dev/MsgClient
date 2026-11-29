// 载荷的解码、格式化和显示上用到的小工具。

/** 把字节按指定编码解码成文本。编码名不被浏览器支持时退回 UTF-8。 */
export function decodeText(bytes: Uint8Array, encoding: string): string {
  try {
    return new TextDecoder(encoding).decode(bytes)
  } catch {
    return new TextDecoder().decode(bytes)
  }
}

/** 生成十六进制查看器用的文本：偏移、十六进制、可打印字符。limit 是最多显示的字节数。 */
export function hexDump(bytes: Uint8Array, limit: number = 65536): string {
  const n = Math.min(bytes.length, limit)
  const lines: string[] = []
  for (let off = 0; off < n; off += 16) {
    const end = Math.min(off + 16, n)
    let hex = ''
    let ascii = ''
    for (let i = off; i < end; i++) {
      hex += bytes[i].toString(16).padStart(2, '0') + (i - off === 7 ? '  ' : ' ')
      const c = bytes[i]
      ascii += c >= 0x20 && c < 0x7f ? String.fromCharCode(c) : '·'
    }
    lines.push(off.toString(16).padStart(8, '0') + '  ' + hex.padEnd(49) + ' ' + ascii)
  }
  if (bytes.length > n) lines.push(`… 共 ${bytes.length} 字节，只显示前 ${n} 字节`)
  return lines.join('\n')
}

/** 文本如果是 JSON 就解析出来，不是返回 undefined。 */
export function tryJson(text: string): unknown {
  const t = text.trim()
  if (t === '' || (t[0] !== '{' && t[0] !== '[')) return undefined
  try {
    return JSON.parse(t)
  } catch {
    return undefined
  }
}

/** 文本如果是 JSON 就返回缩进美化后的结果，不是返回 null。 */
export function prettyJson(text: string): string | null {
  const v = tryJson(text)
  return v === undefined ? null : JSON.stringify(v, null, 2)
}

/** 字节数的简写。 */
export function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`
}

/** 速率的简写，r 是每秒的条数。 */
export function fmtRate(r: number): string {
  if (r >= 1000000) return `${(r / 1000000).toFixed(1)}M/s`
  if (r >= 1000) return `${(r / 1000).toFixed(1)}k/s`
  if (r >= 10) return `${Math.round(r)}/s`
  return `${r.toFixed(1)}/s`
}

/** 毫秒时间戳转本地时刻，带毫秒。 */
export function fmtTime(ms: number, withMs = false): string {
  if (!ms) return '-'
  const d = new Date(ms)
  const p = (n: number, w = 2) => String(n).padStart(w, '0')
  const base = `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
  return withMs ? `${base}.${p(d.getMilliseconds(), 3)}` : base
}

/** 毫秒时间戳转本地日期时间，用在连接列表上。 */
export function fmtDateTime(ms: number): string {
  if (!ms) return '-'
  const d = new Date(ms)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}

export type DiffLine = { kind: 'same' | 'add' | 'del'; text: string }

/** 按行对比两段文本，标出新增和删除的行。很长的文本先截断，避免对比耗时太久。 */
export function diffLines(a: string, b: string): DiffLine[] {
  const MAX = 1500
  const x = a.split('\n').slice(0, MAX)
  const y = b.split('\n').slice(0, MAX)
  // lcs[i][j] 是 x 的后 i 行和 y 的后 j 行的最长公共子序列长度
  const lcs: Int32Array[] = Array.from({ length: x.length + 1 }, () => new Int32Array(y.length + 1))
  for (let i = x.length - 1; i >= 0; i--) {
    for (let j = y.length - 1; j >= 0; j--) {
      lcs[i][j] = x[i] === y[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1])
    }
  }
  const out: DiffLine[] = []
  let i = 0
  let j = 0
  while (i < x.length && j < y.length) {
    if (x[i] === y[j]) {
      out.push({ kind: 'same', text: x[i] })
      i++
      j++
    } else if (lcs[i + 1][j] >= lcs[i][j + 1]) {
      out.push({ kind: 'del', text: x[i] })
      i++
    } else {
      out.push({ kind: 'add', text: y[j] })
      j++
    }
  }
  for (; i < x.length; i++) out.push({ kind: 'del', text: x[i] })
  for (; j < y.length; j++) out.push({ kind: 'add', text: y[j] })
  return out
}

/** 延迟的显示形式。毫秒数是 -1 表示算不出来，显示短横；比 -1 还小说明发送方的时钟比本机快，照实标出来。
 * short 为 true 时用列表里省地方的写法，例如 12ms、1.2s。 */
export function fmtLatency(ms: number, short = false): string {
  if (ms === -1) return short ? '–' : '无法计算'
  if (ms < 0) return `${short ? '快' : '发送方时钟快 '}${fmtLatency(-ms, short)}`
  if (ms < 1000) return short ? `${ms}ms` : `${ms} 毫秒`
  if (ms < 60000) return short ? `${(ms / 1000).toFixed(1)}s` : `${(ms / 1000).toFixed(1)} 秒`
  return short ? `${Math.round(ms / 1000)}s` : `${Math.floor(ms / 60000)} 分 ${Math.round((ms % 60000) / 1000)} 秒`
}

/** 数字转千分位。 */
export function fmtNum(n: number): string {
  return n.toLocaleString('en-US')
}

/** 毫秒时间戳离现在多久，写成“刚刚”“12 秒前”这种简短的说法。now 是现在的毫秒时间戳。 */
export function fmtAgo(ms: number, now: number = Date.now()): string {
  if (!ms) return '还没有消息'
  const diff = Math.max(0, now - ms)
  if (diff < 5000) return '刚刚'
  if (diff < 60000) return `${Math.floor(diff / 1000)} 秒前`
  if (diff < 3600000) return `${Math.floor(diff / 60000)} 分钟前`
  if (diff < 86400000) return `${Math.floor(diff / 3600000)} 小时前`
  return fmtDateTime(ms)
}

/** 一段经过的时间写成 12:34 或者 1:02:03，用来显示录制了多久、连了多久。ms 是经过的毫秒数。 */
export function fmtElapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  const p = (n: number) => String(n).padStart(2, '0')
  const h = Math.floor(s / 3600)
  return h > 0 ? `${h}:${p(Math.floor((s % 3600) / 60))}:${p(s % 60)}` : `${p(Math.floor(s / 60))}:${p(s % 60)}`
}
