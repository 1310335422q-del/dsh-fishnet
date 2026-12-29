/**
 * 临时大厅（0.18.0）：临时、短码、散场即焚的受限联机会话（Jackbox 房间码模式）。
 *
 * 设计要点：
 *  - 码即授权：6 位短码（31 字符表，无 0O1Il），输对码即入，无需房主逐个确认；
 *    线上只暴露 sha256(salt + code) 的前 8 位 hex（hint）与 salt，加入方先在本地
 *    重算 hint 找到房主，再把码发给「哈希对得上」的那一台——码不广播给局域网其它设备。
 *  - RAM 即焚：大厅、成员、加入记录全在内存，绝不写磁盘 trust 表；散场（close /
 *    TTL 到期 / 换厅 / 进程重启）后凭证全部蒸发，对端回到陌生人状态。
 *  - 最小权限：scopes 白名单只接受 status/http/stream 的子集（默认 status,http），
 *    exec/文件/Job 永不可用——wrapTrust 把大厅记录接进入站鉴权后天然生效。
 *  - 限速：join 每来源 IP 5 次/分钟，防短码在线穷举。
 *  - 时钟可注入（now），测试可拨表验证 TTL 过期；HTTP 依赖全部显式注入，
 *    加入方「找房主 + 加入」逻辑在 createLobbyClient，index.js 与测试共用同一实现。
 */
import { createHash, randomBytes, randomInt } from 'node:crypto'
import { safeEqual, makeKey as defaultMakeKey } from './crypto.js'

/** 大厅码字母表：去掉 0/O、1/I/l 等易混字符，共 31 个字符。 */
export const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'

/** 6 位大厅码。 */
export function genCode() {
  let out = ''
  for (let i = 0; i < 6; i += 1) out += CODE_ALPHABET[randomInt(0, CODE_ALPHABET.length)]
  return out
}

/** hint = sha256(salt + code) 前 8 位 hex；code 先归一成大写，比对大小写不敏感。 */
export function hintOf(salt, code) {
  return createHash('sha256')
    .update(String(salt || '') + String(code || '').trim().toUpperCase())
    .digest('hex')
    .slice(0, 8)
}

/** scopes 白名单：大厅凭证只可能是这三个的子集；exec/文件/Job 永不可用。 */
export const LOBBY_SCOPES = ['status', 'http', 'stream']
const DEFAULT_SCOPES = ['status', 'http']

/** 归一 scopes：只留白名单内的值；空/非法输入回退默认（status,http）。 */
export function normalizeScopes(scopes) {
  if (!Array.isArray(scopes)) return [...DEFAULT_SCOPES]
  const out = []
  for (const raw of scopes) {
    const v = String(raw || '').trim().toLowerCase()
    if (LOBBY_SCOPES.includes(v) && !out.includes(v)) out.push(v)
  }
  return out.length ? out : [...DEFAULT_SCOPES]
}

const TTL_DEFAULT_MIN = 240
const TTL_MIN_MIN = 10
const TTL_MAX_MIN = 720
const JOIN_PER_MIN = 5
const MAX_MEMBERS = 128

const clampTtl = (ttlMin) => {
  const n = Math.round(Number(ttlMin))
  if (!Number.isFinite(n)) return TTL_DEFAULT_MIN
  return Math.min(TTL_MAX_MIN, Math.max(TTL_MIN_MIN, n))
}

/**
 * 大厅状态机（单实例既可当房主也可当加入方，两侧数据互不干扰）：
 *   - 房主侧：lobby（当前大厅）+ members（joinerId → 成员记录）
 *   - 加入方侧：joined（hostId → 已加入大厅记录）
 * deps 全部显式注入：id / selfInfo / makeKey / now（可注入时钟）/ logger /
 * notify（散场广播回调，由 index.js 提供真实的 HTTP 通知，测试注入替身）。
 */
export function createLobby({ id, selfInfo, makeKey, now = () => Date.now(), logger, notify } = {}) {
  // 密钥生成：join 路由侧自备；admit（session broker 追加成员）在这里当场生成
  // 成员凭证——优先用注入的 makeKey，未注入时退回 crypto.js 默认实现（32B hex）。
  const genKey = typeof makeKey === 'function' ? makeKey : defaultMakeKey
  let lobby = null            // 房主侧当前大厅（RAM）
  const members = new Map()   // 房主侧成员表：joinerId → { name, peerKey, myKey, scopes, joinedAt, expiresAt }
  const joined = new Map()    // 加入方侧：hostId → { id, host, port, name, peerKey, myKey, scopes, members, joinedAt, expiresAt }
  const joinHits = new Map()  // join 限速：来源 IP → 60s 窗口内的尝试时间戳

  const alive = (rec, t) => (rec && Number(rec.expiresAt) > t ? rec : null)

  /** 清过期：成员/加入记录/整个大厅（TTL 到期）/限速表，谁被问到谁顺手清。 */
  function sweep(t = now()) {
    for (const [mid, m] of members) if (!(Number(m.expiresAt) > t)) members.delete(mid)
    for (const [hid, j] of joined) if (!(Number(j.expiresAt) > t)) joined.delete(hid)
    if (lobby && !(Number(lobby.expiresAt) > t)) { lobby = null; members.clear() }
    for (const [ip, arr] of joinHits) {
      const keep = arr.filter((x) => t - x < 60000)
      if (keep.length) joinHits.set(ip, keep)
      else joinHits.delete(ip)
    }
  }

  /** 房主侧成员的对外列表（面板/工具/加入响应共用）。 */
  function memberList() {
    return [...members.entries()].map(([mid, m]) => ({
      id: mid, name: m.name, joinedAt: m.joinedAt, expiresAt: m.expiresAt,
    }))
  }

  /** 房主侧当前大厅的内部记录（先 sweep，TTL 到期返回 null）。 */
  function current() {
    sweep()
    return lobby
  }

  /** 面板/工具用的对外快照（含 code，只经回环接口返回）。 */
  function snapshot() {
    const cur = current()
    if (!cur) return null
    return {
      id, code: cur.code, hint: cur.hint, name: cur.name, scopes: [...cur.scopes],
      ttlMin: cur.ttlMin, createdAt: cur.createdAt, expiresAt: cur.expiresAt,
      members: memberList(),
    }
  }

  /** 散场：尽力通知所有成员（对端不在线忽略）后清房主侧状态。返回成员数；无大厅返回 null。 */
  async function dissolve(reason) {
    const cur = current()
    if (!cur) return null
    const ids = [...members.keys()]
    if (ids.length) {
      // 先通知再清表：通知的签名用的是成员记录里的 myKey，清早了就签不出来
      const results = await Promise.allSettled(ids.map((mid) => notify?.(mid, cur, reason)))
      const okCount = results.filter((r) => r.status === 'fulfilled').length
      logger?.info?.(`fishnet: 大厅「${cur.name}」已散场（${reason}），成员 ${ids.length}，通知送达 ${okCount} 台`)
    } else {
      logger?.info?.(`fishnet: 大厅「${cur.name}」已散场（${reason}），暂无成员`)
    }
    lobby = null
    members.clear()
    return ids.length
  }

  /**
   * 创建大厅：同一时刻最多 1 个，新开先散旧的（逐个通知旧成员）。
   * 返回对外快照 { id, code, hint, name, scopes, ttlMin, expiresAt, members }。
   */
  async function create({ name, ttlMin, scopes } = {}) {
    sweep()
    if (lobby) await dissolve('replaced')
    const ttl = clampTtl(ttlMin)
    const salt = randomBytes(8).toString('hex')
    const code = genCode()
    const t = now()
    lobby = {
      code, salt, hint: hintOf(salt, code),
      name: String(name || '').trim().slice(0, 64) || '临时大厅',
      scopes: normalizeScopes(scopes),
      ttlMin: ttl,
      createdAt: t,
      expiresAt: t + ttl * 60000,
    }
    logger?.info?.(`fishnet: 临时大厅「${lobby.name}」已创建 code=${code} 有效期 ${ttl} 分钟 scopes=${lobby.scopes.join(',')}`)
    return snapshot()
  }

  const close = () => dissolve('closed')

  /** 成员入厅（房主侧）：满员返回 null；同一 id 重复 join 覆盖旧凭证（换 key 重进是正常操作）。 */
  function addMember(joinerId, rec) {
    sweep()
    if (!members.has(joinerId) && members.size >= MAX_MEMBERS) return null
    const t = now()
    members.set(joinerId, {
      name: rec.name || joinerId,
      peerKey: rec.peerKey,
      myKey: rec.myKey,
      scopes: [...(rec.scopes || DEFAULT_SCOPES)],
      joinedAt: rec.joinedAt || t,
      expiresAt: rec.expiresAt || (lobby ? lobby.expiresAt : t + TTL_DEFAULT_MIN * 60000),
    })
    return members.get(joinerId)
  }

  const removeMember = (joinerId) => members.delete(joinerId)
  /** 成员记录（带过期校验）；已过期视同不存在。 */
  const memberRec = (joinerId) => alive(members.get(joinerId), now())

  /**
   * 追加成员进当前大厅（session broker 专用）：与 join 路由同语义，但由房主侧
   * （broker）代为落位——跨公网 Windows 客户端无法 UDP 发现房主，broker 凭
   * 会话席位记录把人追加进来并当场发凭证（返回的 key 即客户端的 myKey）。
   * 无大厅返回 null；满员返回 null；同一 joinerId 幂等覆盖（换 key 重进是正常操作）。
   */
  function admit({ id: joinerId, name, key, scopes, expiresAt, joinedAt } = {}) {
    sweep()
    const cur = lobby
    if (!cur) return null
    const rec = addMember(String(joinerId || ''), {
      name,
      peerKey: String(key || ''),
      myKey: genKey(),
      scopes: scopes || cur.scopes,
      expiresAt: expiresAt || cur.expiresAt,
      joinedAt,
    })
    if (!rec) return null
    return {
      ok: true,
      id,
      name: cur.name,
      key: rec.myKey,
      peerKey: rec.peerKey,
      scopes: [...rec.scopes],
      expiresAt: rec.expiresAt,
      members: memberList(),
    }
  }

  /** 加入方记录落位（join 成功后调用；绝不落盘）。 */
  function setJoined(hostId, rec) {
    sweep()
    const t = now()
    joined.set(hostId, {
      id: hostId,
      host: rec.host,
      port: rec.port,
      name: rec.name || hostId,
      peerKey: rec.peerKey,
      myKey: rec.myKey,
      scopes: [...(rec.scopes || DEFAULT_SCOPES)],
      members: Array.isArray(rec.members) ? rec.members : [],
      joinedAt: rec.joinedAt || t,
      expiresAt: rec.expiresAt || t + TTL_DEFAULT_MIN * 60000,
    })
    return joined.get(hostId)
  }

  const dropJoined = (hostId) => joined.delete(hostId)
  const joinedInfo = (hostId) => alive(joined.get(hostId), now())

  /** 最近加入的大厅（UI 单厅视角）。 */
  function joinedRecent() {
    sweep()
    let best = null
    for (const j of joined.values()) {
      if (!best || (Number(j.joinedAt) || 0) > (Number(best.joinedAt) || 0)) best = j
    }
    return best
  }

  /**
   * 出站视角：给 signHeaders/peerUrl 的大厅兜底用（只影响出站寻址与签名）。
   * 房主侧返回成员记录（host/port 未知，出站寻址靠发现表）；加入方侧返回带 host/port 的完整记录。
   */
  function peerInfo(peerId) {
    sweep()
    const m = alive(members.get(peerId), now())
    if (m) {
      return { id: peerId, name: m.name, peerKey: m.peerKey, myKey: m.myKey, scopes: m.scopes, role: 'operator', expiresAt: m.expiresAt, lobby: true }
    }
    const j = alive(joined.get(peerId), now())
    if (j) {
      return { id: peerId, name: j.name, host: j.host, port: j.port, peerKey: j.peerKey, myKey: j.myKey, scopes: j.scopes, role: 'operator', expiresAt: j.expiresAt, lobby: true }
    }
    return null
  }

  /** join 限速：每来源 IP 5 次/分钟（成功失败都计数），防短码穷举。 */
  function allowJoin(ip, t = now()) {
    const key = String(ip || 'unknown')
    const arr = (joinHits.get(key) || []).filter((x) => t - x < 60000)
    if (arr.length >= JOIN_PER_MIN) { joinHits.set(key, arr); return false }
    arr.push(t)
    joinHits.set(key, arr)
    return true
  }

  return {
    now, sweep, create, close, current, snapshot,
    members, joined,
    addMember, removeMember, memberRec, admit,
    setJoined, dropJoined, joinedInfo, joinedRecent,
    peerInfo, allowJoin,
  }
}

/**
 * 双端信任包装：只给 createAuth 的入站鉴权用（出站寻址/签名走 lobby.peerInfo）。
 * 先查磁盘永久信任（权限按其记录），再查大厅 members/joined（带 expiresAt 校验，
 * 过期视同不存在）。返回对象只实现 get——createAuth 只通过它取凭证记录。
 */
export function wrapTrust(baseTrust, lobby) {
  const nowFn = () => (lobby && typeof lobby.now === 'function' ? lobby.now() : Date.now())
  return {
    get(peerId) {
      // 顺手清过期：鉴权是最高频的大厅入口，保证过期凭证/成员记录及时蒸发
      lobby?.sweep?.()
      const base = baseTrust?.get?.(peerId)
      if (base) return base
      const t = nowFn()
      const m = lobby?.members?.get(peerId)
      if (m && Number(m.expiresAt) > t) {
        return { name: m.name, peerKey: m.peerKey, myKey: m.myKey, role: 'operator', scopes: m.scopes, lobby: true, expiresAt: m.expiresAt }
      }
      const j = lobby?.joined?.get(peerId)
      if (j && Number(j.expiresAt) > t) {
        return { name: j.name, peerKey: j.peerKey, myKey: j.myKey, role: 'operator', scopes: j.scopes, lobby: true, expiresAt: j.expiresAt }
      }
      return null
    },
  }
}

/**
 * 加入方客户端：用 6 位码找到房主并加入。deps 显式注入（index.js 与测试共用同一实现）：
 *   registry（发现表）/ signBye（退旧大厅的 bye 签名，必须是大厅专用签名）/ httpRequest /
 *   httpJson / audit / logger。
 * 定位策略：显式 host（IP:端口 或发现表设备 id）直连；否则并发 8、每台 2s 超时地
 * GET /fishnet/lobby/hint，本地比对 hintOf(salt, code)——码只发给「哈希对得上」的主机。
 */
export function createLobbyClient({ id, selfInfo, registry, lobby, makeKey, signBye, httpRequest, httpJson, audit, logger } = {}) {
  const step = (onStep, msg) => { try { onStep?.(msg) } catch { /* 进度回调不影响主流程 */ } }

  async function join({ code, host, onStep } = {}) {
    const norm = String(code || '').trim().toUpperCase()
    if (!/^[A-Z0-9]{6}$/.test(norm)) return { ok: false, error: '请输入 6 位大厅码' }
    if (lobby.current()) return { ok: false, error: '本机已是房主；先散场（lobby-close）再加入别人的大厅' }
    lobby.sweep()

    // —— 第一步：定位房主 ——
    let direct = null
    let candidates = []
    const hostRaw = String(host || '').trim()
    if (hostRaw) {
      const reg = registry?.get?.(hostRaw)
      if (reg && reg.port > 0) {
        direct = { host: reg.host, port: reg.port }
        step(onStep, `直连 ${reg.host}:${reg.port}（设备 ${reg.name || hostRaw}）`)
      } else {
        const m = hostRaw.match(/^([^\s/]+):(\d+)$/)
        if (!m) return { ok: false, error: 'host 需形如 IP:端口（如 192.168.1.18:39700），或发现列表里的设备 id' }
        direct = { host: m[1], port: Number(m[2]) }
        step(onStep, `直连 ${direct.host}:${direct.port}`)
      }
    } else {
      candidates = (registry?.list?.() || []).filter((p) => p.host && p.port > 0 && p.id !== id)
      if (!candidates.length) {
        return { ok: false, error: '局域网未发现任何设备（确认房主已创建大厅、与本机同一网段，或手动填 host）' }
      }
      step(onStep, `扫描发现表 ${candidates.length} 台设备（并发 8、每台 2s 超时）`)
    }

    /** GET 对端的 hint 路由并在本地重算比对；任何失败都视同「不是这台」。 */
    const probe = async (cand) => {
      const hostStr = direct ? direct.host : cand.host
      const port = direct ? direct.port : cand.port
      try {
        const r = await httpRequest(`http://${hostStr}:${port}/fishnet/lobby/hint`, { method: 'GET', timeoutMs: 2000 })
        const j = r.json
        if (r.status !== 200 || !j || !j.hint || !j.salt) return null
        if (!safeEqual(hintOf(j.salt, norm), String(j.hint).toLowerCase())) return null
        return { host: hostStr, port, hostId: String(j.id || (cand && cand.id) || ''), name: String(j.name || '') }
      } catch { return null }
    }

    let found = null
    if (direct) {
      found = await probe(null)
    } else {
      // 并发 8 的简单工作池：任一路命中即停派新任务，已发出的探测照常收尾
      let idx = 0
      const worker = async () => {
        while (!found) {
          const i = idx
          idx += 1
          if (i >= candidates.length) return
          const hit = await probe(candidates[i])
          if (hit && !found) found = hit
        }
      }
      await Promise.all(Array.from({ length: Math.min(8, candidates.length) }, () => worker()))
    }
    if (!found) {
      return { ok: false, error: '局域网未找到该大厅码（确认房主已创建且同一网段；跨网段请手动填 host）' }
    }
    step(onStep, `已锁定房主 ${found.host}:${found.port}，发送加入请求…`)

    // —— 第二步：退出旧大厅（一机同时只在一个大厅里，与面板单厅视角一致）——
    for (const oldId of [...lobby.joined.keys()]) {
      try {
        const old = lobby.joined.get(oldId)
        const payload = JSON.stringify({ id, reason: 'switch' })
        await httpJson(`http://${old.host}:${old.port}/fishnet/lobby/bye`, payload, signBye?.(oldId, payload) || {}, 5000)
      } catch { /* 旧房主不在线无所谓 */ }
      lobby.dropJoined(oldId)
    }

    // —— 第三步：把码发给房主（join 是公开路由，无签名；错码/限速由房主裁决）——
    const myKey = makeKey()
    const r = await httpJson(`http://${found.host}:${found.port}/fishnet/lobby/join`,
      { code: norm, id, name: selfInfo?.().name || id, key: myKey }, {}, 8000)
    if (r.status !== 200 || !r.json?.ok) {
      const detail = r.json?.error || `${r.status}`
      return { ok: false, error: `房主拒绝加入: ${detail}` }
    }
    const hostId = String(r.json.id || found.hostId || `${found.host}:${found.port}`)
    lobby.setJoined(hostId, {
      host: found.host,
      port: found.port,
      name: r.json.name || found.name || hostId,
      peerKey: String(r.json.key || ''),
      myKey,
      scopes: Array.isArray(r.json.scopes) ? r.json.scopes : undefined,
      expiresAt: Number(r.json.expiresAt) || undefined,
      members: Array.isArray(r.json.members) ? r.json.members : [],
    })
    audit?.write?.({ dir: 'out', op: 'lobby-join', peer: hostId })
    logger?.info?.(`fishnet: 已加入临时大厅「${r.json.name || hostId}」（主机 ${found.host}:${found.port}）`)
    step(onStep, `已加入「${r.json.name || hostId}」`)
    return {
      ok: true,
      host: hostId,
      addr: `${found.host}:${found.port}`,
      name: r.json.name || hostId,
      scopes: r.json.scopes || ['status', 'http'],
      expiresAt: r.json.expiresAt,
      members: r.json.members || [],
    }
  }

  return { join }
}
