/**
 * 输出解码：Windows 的 cmd / 部分 CLI 仍然吐 GBK，而 Node 默认按 UTF-8 解。
 * 这里统一做「auto / utf8 / gbk」三种策略，供 exec、job、日志复用。
 */

let utf8Fatal = null
try {
  utf8Fatal = new TextDecoder('utf-8', { fatal: true })
} catch {
  utf8Fatal = null
}

function decodeGbk(buf) {
  try {
    return new TextDecoder('gbk').decode(buf)
  } catch {
    return Buffer.from(buf).toString('utf8')
  }
}

function looksGbk(buf) {
  // 有高位字节、且 UTF-8 严格解码失败，才考虑 GBK；纯 ASCII 永远走 UTF-8。
  for (const b of buf) if (b > 0x7f) return true
  return false
}

/**
 * @param {Buffer|Uint8Array|string} input
 * @param {'auto'|'utf8'|'gbk'} [encoding]
 * @returns {{ text: string, encoding: 'utf8'|'gbk' }}
 */
export function decodeBuffer(input, encoding = 'auto') {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input)
  const want = String(encoding || 'auto').toLowerCase()
  if (want === 'utf8' || want === 'utf-8') return { text: buf.toString('utf8'), encoding: 'utf8' }
  if (want === 'gbk' || want === 'gb2312' || want === 'gb18030') return { text: decodeGbk(buf), encoding: 'gbk' }

  if (!looksGbk(buf)) return { text: buf.toString('utf8'), encoding: 'utf8' }
  if (utf8Fatal) {
    try {
      return { text: utf8Fatal.decode(buf), encoding: 'utf8' }
    } catch {
      return { text: decodeGbk(buf), encoding: 'gbk' }
    }
  }
  // 没有完整 ICU 时退化：替换字符过多才认为不是 UTF-8。
  const text = buf.toString('utf8')
  const bad = (text.match(/\uFFFD/g) || []).length
  if (bad > 0 && bad / Math.max(1, text.length) > 0.01) return { text: decodeGbk(buf), encoding: 'gbk' }
  return { text, encoding: 'utf8' }
}

/**
 * 流式解码器（用于 job 日志）。只支持 utf8/gbk，auto 按 utf8 处理，
 * 因为流式场景无法在首块就可靠判定编码。
 * @param {'utf8'|'gbk'|'auto'} [encoding]
 */
export function createStreamDecoder(encoding = 'utf8') {
  const want = String(encoding || 'utf8').toLowerCase()
  const label = want === 'gbk' || want === 'gb2312' || want === 'gb18030' ? 'gbk' : 'utf-8'
  const dec = new TextDecoder(label)
  return (buf) => dec.decode(buf, { stream: true })
}

/** 截断长文本，保留头尾，避免工具回执被单行日志撑爆。 */
export function clipText(text, max = 64 * 1024) {
  const s = String(text ?? '')
  if (s.length <= max) return s
  const half = Math.floor(max / 2)
  return `${s.slice(0, half)}\n...[truncated]...\n${s.slice(-half)}`
}
