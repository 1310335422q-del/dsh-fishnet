/**
 * 会话同步协议（fishnet sync 子系统）
 *
 * 设计前提（见 docs 计划）：
 *   1. 一个"思考链"（chain）在任何时刻只有一个 writer —— 只有它调用模型。
 *   2. reader 侧没有 DSH 会话，只有一份只读镜像，渲染在 fishnet 面板里。
 *   3. 换手 = 显式接管：新 writer 拉全量 → 建本地会话 → 通告对方降级。
 */

export const PROTO = 1

/** 单次 push 的事件上限，防止一把推 10MB。分片由调用方负责。 */
export const MAX_PUSH_EVENTS = 2000

/** 租约默认时长（毫秒）：writer 掉线后多久别人可以接管。 */
export const DEFAULT_LEASE_MS = 120_000

/** 协议错误码（HTTP 409/403 之外的业务码）。 */
export const ERR = {
  PROTO: 'E_PROTO',
  NOT_PAIRED: 'E_NOT_PAIRED',
  BUSY: 'E_BUSY',
  NOT_WRITER: 'E_NOT_WRITER',
  NO_CHAIN: 'E_NO_CHAIN',
  BAD_REQUEST: 'E_BAD_REQUEST',
  MIRROR_LOSSY: 'E_MIRROR_LOSSY',
}

export class SyncError extends Error {
  constructor(code, message, status = 400) {
    super(message || code)
    this.code = code
    this.status = status
  }
}

/** 事件数组的稳定序列化：只保留 type/data，去掉 undefined 与顺序敏感字段。 */
export function stableEvent(ev) {
  const out = { type: ev?.type }
  if (ev?.data !== undefined) out.data = ev.data
  if (ev?.seq !== undefined) out.seq = ev.seq
  if (ev?.at !== undefined) out.at = ev.at
  return out
}

/**
 * 展示用裁剪：reader 面板只渲染"内容"，不展示工具大参数/大结果。
 * 注意：只用于渲染，不用于落盘 —— 镜像必须存全量，接管时才能续写。
 */
export function contentView(events, { maxText = 4000 } = {}) {
  const rows = []
  const clip = (text) => (text.length > maxText ? text.slice(0, maxText) : text)
  for (const ev of events) {
    const type = ev?.type
    // 真实会话行：user/message 与 assistant/message，正文在 content 数组里。
    if (type === 'user/message' || type === 'user') {
      const parts = type === 'user' ? null : ev?.data?.content
      const text = Array.isArray(parts)
        ? parts.filter((p) => p && p.type === 'text').map((p) => String(p.text || '')).join('')
        : String(ev?.data?.text || '')
      rows.push({ type: 'user', text: clip(text), at: ev?.time || ev?.at })
      continue
    }
    if (type === 'assistant/message' || type === 'assistant') {
      const content = ev?.data?.message?.content ?? ev?.data?.content
      if (Array.isArray(content)) {
        const text = content.filter((p) => p && p.type === 'text').map((p) => String(p.text || '')).join('')
        if (text !== '') rows.push({ type: 'assistant', text: clip(text), at: ev?.time || ev?.at })
        for (const call of content) {
          if (call && call.type === 'tool-call') rows.push({ type: 'tool', name: String(call.name || ''), state: 'call' })
        }
        continue
      }
      const text = typeof ev?.data?.text === 'string' ? ev.data.text : ''
      rows.push({ type: 'assistant', text: clip(text), at: ev?.time || ev?.at })
      continue
    }
    if (type === 'tool/call' || type === 'tool' || type === 'tool/result') {
      rows.push({ type: 'tool', name: ev?.data?.name || ev?.data?.tool || '', state: ev?.data?.state || ev?.data?.status || (type === 'tool/result' ? 'completed' : 'call') })
    }
  }
  return rows
}

/** 会话标题：取最后一个 session/title 事件，退回 header.title，再退回 id。 */
export function titleOf(events, header) {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    if (events[i]?.type === 'session/title') {
      const t = events[i]?.data?.title
      if (typeof t === 'string' && t.trim()) return t.trim()
    }
  }
  const t = header?.title
  if (typeof t === 'string' && t.trim()) return t.trim()
  // 没有标题事件也没有 header.title 时返回 null：调用方应保留自己已有的名字，
  // 而不是把裸 session id 写回账本（否则用户起的名字会被扫描覆盖掉）。
  return null
}
