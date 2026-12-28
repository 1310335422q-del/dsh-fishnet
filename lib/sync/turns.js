/**
 * 轮次切分：把会话事件数组切成"思考轮"，并给每轮算一个稳定哈希。
 *
 * 为什么需要它：
 *   DSH 的事件没有全局 id，两端只能比较"第 i 条是否相同"。用轮哈希串做前缀比较，
 *   比逐条 deepEqual 更便宜，也能在日志被压缩/重写位置字段时保持稳定。
 */
import { createHash } from 'node:crypto'

const META = new Set(['session/created', 'session/title', 'session/end-seed'])

/** 归一化：只取 type/data，键排序，保证两端算出的哈希一致。 */
function canon(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return '[' + value.map(canon).join(',') + ']'
  const keys = Object.keys(value).sort()
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + canon(value[k])).join(',') + '}'
}

/**
 * 切轮：`user` 事件开新轮；会话元事件并入当前轮（首个元事件进 preamble 轮）。
 * @param {readonly object[]} events
 * @returns {{ events: object[], hash: string, at: number }[]}
 */
export function splitTurns(events) {
  const turns = []
  let cur = null
  for (const ev of events || []) {
    const isUser = ev?.type === 'user' || ev?.type === 'user/message'
    if (!cur || isUser) {
      cur = { events: [], at: Number(ev?.at) || 0 }
      turns.push(cur)
    }
    cur.events.push(ev)
    if (!cur.at && ev?.at) cur.at = Number(ev.at)
  }
  for (const t of turns) {
    t.hash = createHash('sha256').update(canon(t.events)).digest('hex').slice(0, 16)
  }
  return turns
}

/** 只算哈希串（传输与比较用，省内存）。 */
export function hashChain(events) {
  return splitTurns(events).map((t) => t.hash)
}

/**
 * 公共前缀长度（按轮比对）。
 * @returns {number} 前 n 轮一致
 */
export function commonPrefix(a, b) {
  const n = Math.min(a.length, b.length)
  let i = 0
  while (i < n && a[i] === b[i]) i += 1
  return i
}

/** 前 n 轮一共多少条事件（用于把"轮前缀"换算成"事件下标"）。 */
export function eventIndexAfterTurns(turns, n) {
  let k = 0
  for (let i = 0; i < n && i < turns.length; i += 1) k += turns[i].events.length
  return k
}

/**
 * 判断一份事件是否以另一份为前缀（同轮哈希）。用于 push 时的快速校验。
 */
export function isPrefix(smallHashes, bigHashes) {
  if (smallHashes.length > bigHashes.length) return false
  for (let i = 0; i < smallHashes.length; i += 1) if (smallHashes[i] !== bigHashes[i]) return false
  return true
}

export { META }
