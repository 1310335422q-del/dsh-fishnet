/**
 * 对端请求鉴权：v2（ts + nonce + body）优先，v1（只签 body）兼容。
 * 角色：admin 全权；operator 只能用 Job 目录 / Stream / File / HTTP 白名单。
 */
import { sign, signV2, safeEqual } from './crypto.js'

const ROLE_ACTIONS = {
  operator: new Set(['status', 'job', 'stream', 'file.read', 'file.write', 'http', 'sync.read', 'sync.write']),
  admin: new Set(['status', 'exec', 'job', 'stream', 'file.read', 'file.write', 'http', 'fs.list', 'fs.read', 'fs.write', 'admin', 'sync.read', 'sync.write']),
}

export function roleOf(rec) {
  return rec && rec.role === 'admin' ? 'admin' : 'operator'
}

export function roleAllows(rec, action) {
  const roleAllowed = ROLE_ACTIONS[roleOf(rec)]?.has(action) || false
  if (!roleAllowed) return false
  // Network controller may narrow a role with explicit scopes. Legacy trust
  // records without scopes retain the existing role semantics.
  // Missing scopes mean a legacy trust record; preserve its role semantics.
  // An explicitly empty array is a deliberate deny-all policy from the
  // network controller, and must never widen back to the role defaults.
  if (!Array.isArray(rec?.scopes)) return true
  if (rec.scopes.includes('*') || rec.scopes.includes(action)) return true
  const prefix = String(action).split('.')[0]
  return rec.scopes.includes(prefix) || rec.scopes.includes(`${prefix}:*`)
}

export function createNonceCache({ windowMs = 120000, maxPerPeer = 5000 } = {}) {
  const peers = new Map()
  let lastSweep = Date.now()
  const sweep = (now) => {
    if (now - lastSweep < 30000) return
    lastSweep = now
    for (const [peer, map] of peers) {
      for (const [nonce, at] of map) if (now - at > windowMs) map.delete(nonce)
      if (map.size === 0) peers.delete(peer)
    }
  }
  return {
    /** @returns {boolean} true 表示重复（应拒绝） */
    seen(peerId, nonce, now = Date.now()) {
      sweep(now)
      let map = peers.get(peerId)
      if (!map) { map = new Map(); peers.set(peerId, map) }
      if (map.has(nonce)) return true
      map.set(nonce, now)
      if (map.size > maxPerPeer) {
        const oldest = [...map.entries()].sort((a, b) => a[1] - b[1]).slice(0, map.size - maxPerPeer)
        for (const [n] of oldest) map.delete(n)
      }
      return false
    },
  }
}

export function createRateLimiter({ perMin = 120, burst = null } = {}) {
  const capacity = Math.max(1, Number(burst) || Number(perMin) || 120)
  const rate = Math.max(1, Number(perMin) || 120) / 60000
  const buckets = new Map()
  return function allow(peerId, now = Date.now()) {
    let b = buckets.get(peerId)
    if (!b) { b = { tokens: capacity, at: now }; buckets.set(peerId, b) }
    b.tokens = Math.min(capacity, b.tokens + (now - b.at) * rate)
    b.at = now
    if (b.tokens < 1) return false
    b.tokens -= 1
    return true
  }
}

/**
 * @param {object} opts
 * @param {object} opts.trust
 * @param {number} [opts.replayWindowMs]
 * @param {boolean} [opts.requireV2ForWrite]
 * @param {object} [opts.nonceCache]
 * @param {(peerId:string, now?:number)=>boolean} [opts.rateAllow]
 * @param {(peerId:string)=>void} [opts.onAuthenticated] 鉴权通过时回调（用于在线状态）
 */
export function createAuth({ trust, replayWindowMs = 120000, requireV2ForWrite = false, nonceCache, rateAllow, onAuthenticated } = {}) {
  const cache = nonceCache || createNonceCache({ windowMs: replayWindowMs })
  // 鉴权通过即证明这条链路现在是通的；面板据此显示"已连接"，不必等 UDP 发现。
  const accepted = (peerId) => {
    try { onAuthenticated?.(peerId) } catch { /* 观测回调不能影响鉴权结果 */ }
  }

  /**
   * @param {object} req 需要 headers / socket
   * @param {string} raw body 原文
   * @param {{mutating?:boolean}} [opts]
   * @returns {{ ok:boolean, rec?:object, v2?:boolean, code?:string, status?:number }}
   */
  function verify(req, raw, { mutating = false } = {}) {
    const senderId = req.headers?.['x-fishnet-id']
    const rec = senderId ? trust.get(senderId) : null
    if (!rec || !rec.peerKey) return { ok: false, code: 'UNTRUSTED_PEER', status: 403 }

    if (rateAllow && !rateAllow(senderId)) return { ok: false, code: 'RATE_LIMITED', status: 429 }

    const v2Sig = req.headers['x-fishnet-key-v2']
    const ts = Number(req.headers['x-fishnet-ts'])
    const nonce = String(req.headers['x-fishnet-nonce'] || '')
    if (v2Sig && ts && nonce) {
      if (!Number.isFinite(ts) || Math.abs(Date.now() - ts) > replayWindowMs) {
        return { ok: false, code: 'STALE_TIMESTAMP', status: 401 }
      }
      if (!safeEqual(v2Sig, signV2(rec.peerKey, ts, nonce, raw))) {
        return { ok: false, code: 'BAD_SIGNATURE', status: 403 }
      }
      if (cache.seen(senderId, nonce)) return { ok: false, code: 'REPLAY', status: 409 }
      accepted(senderId)
      return { ok: true, rec, v2: true }
    }

    if (requireV2ForWrite && mutating) return { ok: false, code: 'V2_REQUIRED', status: 401 }

    const v1Sig = req.headers['x-fishnet-key']
    if (v1Sig && safeEqual(v1Sig, sign(rec.peerKey, raw))) {
      accepted(senderId)
      return { ok: true, rec, v2: false }
    }
    return { ok: false, code: 'BAD_SIGNATURE', status: 403 }
  }

  /** 兼容旧调用：返回 rec 或 null */
  function verifySigned(req, raw) {
    const out = verify(req, raw)
    return out.ok ? out.rec : null
  }

  return { verify, verifySigned, roleOf, roleAllows }
}
