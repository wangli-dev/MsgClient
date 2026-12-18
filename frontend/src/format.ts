// 载荷的解码、格式化和显示上用到的小工具。

/** 把字节按指定编码解码成文本。编码名不被浏览器支持时退回 UTF-8。 */
// 解码器按编码缓存：每条消息都 new 一个 TextDecoder 会不停分配原生转换器，
// 垃圾把 V8 堆撑大（2026-12-12 实测界面进程内存一直涨的来源之一）
const decoders = new Map<string, TextDecoder>()

export function decodeText(bytes: Uint8Array, encoding: string): string {
  let d = decoders.get(encoding)
  if (!d) {
    try {
      d = new TextDecoder(encoding)
    } catch {
      d = new TextDecoder()
    }
    decoders.set(encoding, d)
  }
  return d.decode(bytes)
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

/** 消息列表里的时刻：当天的只写时分秒（可带毫秒），不是当天的前面补上日期，跨年的再补上年份。
 *  这样一屏里今天的消息不被冗长的日期占地方，隔夜的又能一眼看出是哪天。 */
export function fmtClock(ms: number, withMs = false): string {
  if (!ms) return '-'
  const d = new Date(ms)
  const now = new Date()
  const p = (n: number, w = 2) => String(n).padStart(w, '0')
  const base = `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
  const clock = withMs ? `${base}.${p(d.getMilliseconds(), 3)}` : base
  const sameDay = d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate()
  if (sameDay) return clock
  const day = `${p(d.getMonth() + 1)}-${p(d.getDate())}`
  return d.getFullYear() === now.getFullYear() ? `${day} ${clock}` : `${d.getFullYear()}-${day} ${clock}`
}

/** 毫秒时间戳转本地日期时间，用在连接列表上。 */
export function fmtDateTime(ms: number): string {
  if (!ms) return '-'
  const d = new Date(ms)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}

/** 毫秒时间戳转本地日期时间，带毫秒。msPart 为 true 时才有小数部分（原来是秒的时间戳不硬凑三位）。 */
export function fmtTimestamp(ms: number, msPart: boolean): string {
  const p = (n: number, w = 2) => String(n).padStart(w, '0')
  const d = new Date(ms)
  const base = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
  return msPart ? `${base}.${p(d.getMilliseconds(), 3)}` : base
}

/** 纯数字的时间戳：按位数认，10 位是秒、13 位是毫秒、16 位是微秒、19 位是纳秒。返回毫秒时间戳和它有没有秒以下的部分；不是这样的数字返回 null。 */
function numericTimestamp(digits: string): { ms: number; msPart: boolean } | null {
  const len = digits.length
  if (len !== 10 && len !== 13 && len !== 16 && len !== 19) return null
  // 19 位的纳秒超出了双精度能精确表示的整数，只取前 16 位（微秒）来算
  const n = Number(digits.slice(0, 16))
  const ms = len === 10 ? n * 1000 : len === 13 ? n : Math.floor(n / 1000)
  return Number.isSafeInteger(ms) && ms > 0 ? { ms, msPart: len !== 10 } : null
}

// 2026-12-08T10:58:40.179+08:00：分隔符是 - 或 /，日期和时间之间是 T 或空格，秒和小数秒可以没有，时区可以没有
const TS_TEXT = /^(\d{4})([/-])(\d{2})\2(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:[.,](\d{1,9}))?)?(Z|[+-]\d{2}:?\d{2})?$/
// 20261208104304、20261208104304.177，和连小数点也没有的 20261208104304177：前 14 位是年月日时分秒，后面是可选的小数秒
const TS_COMPACT = /^(\d{14})(?:[.,](\d{1,9}))?$/
const TS_PACKED = /^(\d{14})(\d{1,9})$/


/** 年、月、日、时、分、秒和小数秒、时区拼成一个毫秒时间戳。哪一位不在合理的范围里（包括 2 月 30 日这种）返回 null。 */
function timestampParts(y: string, mo: string, day: string, hh: string, mi: string, ss: string | undefined, frac: string | undefined, zone?: string): { ms: number; msPart: boolean } | null {
  const inRange = (v: number, lo: number, hi: number) => v >= lo && v <= hi
  const sec = Number(ss ?? '0')
  if (!inRange(Number(mo), 1, 12) || !inRange(Number(day), 1, 31) || !inRange(Number(hh), 0, 23) || !inRange(Number(mi), 0, 59) || !inRange(sec, 0, 59)) return null
  // 小数秒补齐到 9 位当纳秒，换成毫秒
  const sub = frac ? Math.round(Number(frac.padEnd(9, '0')) / 1e6) : 0
  let d: Date
  if (zone) {
    // 带时区的先按 UTC 拼出来，减去它离 UTC 的偏移，显示时自然是这台电脑的时区
    const off = zone === 'Z' ? 0 : (Number(zone.slice(1, 3)) * 60 + Number(zone.slice(-2))) * 60000 * (zone[0] === '-' ? -1 : 1)
    d = new Date(Date.UTC(Number(y), Number(mo) - 1, Number(day), Number(hh), Number(mi), sec, sub) - off)
    if (d.getUTCMonth() !== Number(mo) - 1 || d.getUTCDate() !== Number(day)) return null
  } else {
    d = new Date(Number(y), Number(mo) - 1, Number(day), Number(hh), Number(mi), sec, sub)
    if (d.getMonth() !== Number(mo) - 1 || d.getDate() !== Number(day)) return null
  }
  const ms = d.getTime()
  return Number.isFinite(ms) ? { ms, msPart: frac !== undefined } : null
}

/** 认一个值是不是时间戳，是的话换算成毫秒时间戳。认的写法：
 *  数字（和纯数字的字符串）按位数是秒、毫秒、微秒、纳秒；字符串还有 2026-12-08T10:58:40Z（带时区偏移、不带时区的也算）、
 *  2026-12-08 10:58:40、2026/12/08 10:58:40、20261208105840 这几种，小数秒用点或逗号都认。
 *  带时区的换成这台电脑的时区，不带的当作就是本地时间。只有日期、没有时刻的不算（它本来就是给人看的）。认不出来返回 null。 */
export function parseTimestamp(v: unknown): { ms: number; msPart: boolean } | null {
  if (typeof v === 'number') return Number.isInteger(v) && v > 0 ? numericTimestamp(String(v)) : null
  if (typeof v !== 'string') return null
  const s = v.trim()
  if (s === '') return null
  const m = TS_TEXT.exec(s)
  if (m) return timestampParts(m[1], m[3], m[4], m[5], m[6], m[7], m[8], m[9])
  // 纯数字的先按位数认成秒、毫秒、微秒、纳秒；位数对不上的再看是不是年月日时分秒挤在一起的
  const n = /^[0-9]+$/.test(s) ? numericTimestamp(s) : null
  if (n) return n
  const c = TS_COMPACT.exec(s) ?? TS_PACKED.exec(s)
  if (!c) return null
  // 前 14 位是年月日时分秒，后面跟着的是小数秒
  const b = c[1]
  return timestampParts(b.slice(0, 4), b.slice(4, 6), b.slice(6, 8), b.slice(8, 10), b.slice(10, 12), b.slice(12, 14), c[2])
}

/** 把时间戳写成 年-月-日 时:分:秒（原来带小数秒的再写上毫秒）。不是时间戳返回 null。 */
export function fmtTimestampValue(v: unknown): string | null {
  const t = parseTimestamp(v)
  return t ? fmtTimestamp(t.ms, t.msPart) : null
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

/** 千分位数字的格式化器。每调一次 toLocaleString() 都会新建一个 Intl.NumberFormat（ICU 那边要分配），
 *  而状态栏、计数每秒要格式化好几次，统一用这一个（2026-12-14：界面内存的垃圾主要来自这类每次新建的格式化对象）。 */
const NUM_FMT = new Intl.NumberFormat('en-US')

/** 数字转千分位。 */
export function fmtNum(n: number): string {
  return NUM_FMT.format(n)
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
