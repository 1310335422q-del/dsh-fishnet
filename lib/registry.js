/** 在线对端表：id -> peer。只做内存态，进程退出即清空。 */
export function createRegistry({ timeoutMs }) {
  const peers = new Map()
  const trusted = new Map()

  function upsert(info, host) {
    if (!info || typeof info.id !== 'string') return false
    const prev = peers.get(info.id)
    peers.set(info.id, {
      id: info.id,
      name: String(info.name || info.id).slice(0, 64),
      host,
      port: Number(info.port) || 0,
      version: String(info.version || ''),
      proto: Number(info.proto) || 0,
      caps: Array.isArray(info.caps) ? info.caps.slice(0, 16) : [],
      lastSeen: Date.now(),
      firstSeen: prev?.firstSeen || Date.now(),
      // 真实往返时延（由 probe.js 测 TCP 建连得到），跟 lastSeen 的"心跳年龄"不是一回事。
      rttMs: prev?.rttMs ?? null,
      // manual: 由 seed 接口手动播种的对端。UDP 广播被路由器/休眠吃掉时它是唯一线索，
      // 所以不能被 sweep 清掉；probe 会持续探活并刷新 lastSeen。
      manual: Boolean(prev?.manual || info.manual),
    })
    return !prev
  }

  /** EWMA 平滑，避免单次抖动把显示值带偏 */
  function setRtt(id, ms) {
    const p = peers.get(id)
    if (!p || !Number.isFinite(ms) || ms < 0) return
    p.rttMs = p.rttMs == null ? Math.round(ms) : Math.round(p.rttMs * 0.6 + ms * 0.4)
  }

  function sweep() {
    const now = Date.now()
    for (const [id, p] of peers) {
      if (p.manual) continue
      if (now - p.lastSeen > timeoutMs) peers.delete(id)
    }
  }

  /** probe 探活成功时调用：手动播种的对端靠这个续命。 */
  function touch(id) {
    const p = peers.get(id)
    if (p) p.lastSeen = Date.now()
  }

  function list() {
    sweep()
    return [...peers.values()].map((p) => ({
      ...p,
      trusted: trusted.has(p.id),
      ageMs: Date.now() - p.lastSeen,
    }))
  }

  const get = (id) => peers.get(id)
  const markTrusted = (id, key) => trusted.set(id, { key, pairedAt: Date.now() })
  const isTrusted = (id) => trusted.has(id)
  const trustKey = (id) => trusted.get(id)?.key || null

  return { upsert, sweep, list, get, markTrusted, isTrusted, trustKey, setRtt, touch }
}
