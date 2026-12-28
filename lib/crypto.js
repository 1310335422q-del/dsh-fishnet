import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto'

/** 6 位数字配对码 */
export const makeCode = () => String(randomInt(100000, 1000000))

/** 32 字节会话密钥（hex） */
export const makeKey = () => randomBytes(32).toString('hex')

/** 请求 nonce（16 字节 hex） */
export const makeNonce = () => randomBytes(16).toString('hex')

export const sha256 = (s) => createHash('sha256').update(String(s)).digest('hex')

/** 对 body 原文做 HMAC，返回 hex */
export const sign = (key, body) => createHmac('sha256', key).update(body).digest('hex')

/** v2：时间戳 + nonce + body，一起签，防重放 */
export const signV2 = (key, ts, nonce, body) => createHmac('sha256', key).update(`${ts}\n${nonce}\n${body}`).digest('hex')

/** 常量时间比较 */
export function safeEqual(a, b) {
  const x = Buffer.from(String(a))
  const y = Buffer.from(String(b))
  if (x.length !== y.length) return false
  return timingSafeEqual(x, y)
}
