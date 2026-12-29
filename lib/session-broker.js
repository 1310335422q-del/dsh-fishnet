/**
 * 会话代理（session broker，0.18.0）：Windows 会话大厅的服务端核心。
 *
 * 解决的问题：跨公网的 Windows 客户端无法通过 UDP 发现服务器，凑不齐临时大厅。
 * broker 用「配对码认领席位」的模式把人聚到一起：
 *   1. 管理员建房：生成 6 位房间码（复用大厅码表）+ 一个私有 ZeroTier 网络；
 *   2. 客户端凭码认领席位（claim），凑满 expectedMin（默认 2）人自动激活：
 *      把已入网成员全部授权进 ZT 网络，并在本机以 lib/lobby.js 直连方式
 *      创建一个 fishnet 临时大厅（broker 自己当房主，不跑完整 index.js）；
 *   3. 激活后房间持久运行：不再受 join 窗口（expiresAt）约束，只有 closeRoom()
 *      或房主进程重启才结束；后加入的成员即刻授权 ZT 并 admit 进既有大厅；
 *   4. 成员变化/激活时 bump version，客户端对 wait() 长轮询拿最新 roster 与凭证。
 *
 * 设计要点：
 *  - 内存为主：房间、席位、凭证全在 RAM，符合「临时」哲学；只把房间台账
 *    （room/activate/close 事件）追加写 storeFile（JSONL），供重启后 admin
 *    查历史与 reconcile() 清理孤儿 ZT 网络（进程崩溃没来得及 close 的网络）。
 *  - 依赖全部显式注入：zt（ZeroTier 控制器适配器，只按约定签名调用，测试用
 *    mock 替身）、lobby（createLobby 工厂或现成实例）、selfInfo、audit、
 *    logger、storeFile、adminToken、now（可注入时钟）。
 *  - 限速：claim/wait 按来源 IP 30 次/分；房间码错误 5 次/分（防穷举）。
 *  - 审计：session-create / session-claim / session-activate / session-close。
 */
import fs from 'node:fs'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { safeEqual } from './crypto.js'
import { genCode, normalizeScopes } from './lobby.js'

/** 业务错误：带 HTTP 状态码与稳定错误码，server 层直接映射到响应。 */
export class BrokerError extends Error {
  constructor(status, code, message) {
    super(message || code)
    this.name = 'BrokerError'
    this.status = status
    this.code = code
  }
}
const fail = (status, code, message) => { throw new BrokerError(status, code, message) }

// ---- 常量：与大厅/临时哲学对齐 ----
const MAX_ACTIVE_ROOMS = 8          // 同屏最多 8 个活跃房间（未激活+已激活都算）
const TTL_DEFAULT_MIN = 120         // join 窗口默认 2 小时
const TTL_MIN_MIN = 10
const TTL_MAX_MIN = 720
const EXPECTED_MIN_DEFAULT = 2
const EXPECTED_MIN_MIN = 2
const EXPECTED_MIN_MAX = 64
const LOBBY_TTL_MIN = 720           // fishnet 大厅 TTL 取上限：反正 closeRoom 手动散场
const CLAIM_PER_MIN = 30            // claim/wait 每来源 IP 30 次/分
const WAIT_PER_MIN = 30
const CODE_PER_MIN = 5              // 房间码错误每 IP 5 次/分（防穷举）
const WAIT_DEFAULT_MS = 25000       // 长轮询默认 25s：无变化返回 null（HTTP 204）
const WAIT_MAX_MS = 30000
const EXPIRED_KEEP_MS = 24 * 3600 * 1000 // 过期房间在内存里多留一天供 room_expired 报告
// 常设大厅（无房间码，同一服务器只有这一个）：单人在场只保留 10 分钟，
// 凑到 2 人即激活并持久维持（直到人员全部离开或管理员关闭）。
const HOME_GRACE_MS = 10 * 60 * 1000

const clampNum = (v, lo, hi, dflt) => {
  const n = Math.round(Number(v))
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : dflt
}
const normCode = (code) => String(code || '').trim().toUpperCase()
const isRoomCode = (code) => /^[A-Z0-9]{6}$/.test(code)
const isZtMemberId = (id) => /^[0-9a-f]{10}$/i.test(String(id || '').trim())

/** 限速滑窗：同 key 在 60s 内超过 perMin 次返回 false（成功失败都计数）。 */
function allowHit(table, key, perMin, t) {
  const k = String(key || 'unknown')
  const arr = (table.get(k) || []).filter((x) => t - x < 60000)
  if (arr.length >= perMin) { table.set(k, arr); return false }
  arr.push(t)
  table.set(k, arr)
  return true
}

/**
 * 会话代理工厂。deps：
 *   - zt：ZeroTier 适配器，按约定签名调用（不 import 真实实现，测试注入 mock）：
 *       createNetwork({name, private}) → {nwid}
 *       authorize(nwid, memberId) / deauthorize(nwid, memberId)
 *       deleteNetwork(nwid)
 *       listMembers(nwid) → [{id, authorized, ip?}]
 *   - lobby：createLobby 工厂函数（每个激活的房间一个大厅实例，推荐），
 *     或现成 lobby 实例（多房间共享时，新激活会替代旧大厅——fishnet 大厅单实例）。
 *   - selfInfo：() => { id, name, ... }，作为 fishnet 大厅的房主身份下发。
 *   - audit / logger / storeFile（JSONL 台账）/ adminToken（status 的 admin 视角）/
 *     now（可注入时钟）。
 */
export function createSessionBroker({
  zt, lobby, selfInfo, audit, logger, storeFile, adminToken = '', now = () => Date.now(),
} = {}) {
  const rooms = new Map()      // roomCode → 房间（含过期未清的，供 room_expired 报告）
  const waiters = new Map()    // roomCode → Set<唤醒回调>（wait 长轮询）
  const claimHits = new Map()  // claim 限速：ip → 时间戳数组
  const waitHits = new Map()   // wait 限速
  const codeHits = new Map()   // 房间码错误限速
  const t = () => now()

  /** 台账追加写（JSONL）：写失败不影响运行，只留告警。 */
  function persist(ev) {
    if (!storeFile) return
    try {
      fs.mkdirSync(path.dirname(storeFile), { recursive: true })
      fs.appendFileSync(storeFile, JSON.stringify({ at: t(), ...ev }) + '\n', 'utf8')
    } catch (err) {
      logger?.warn?.(`fishnet-session: 台账落盘失败: ${err?.message || err}`)
    }
  }

  /** 唤醒该房间的所有长轮询等待者（一次性）。 */
  function wakeWaiters(code) {
    const set = waiters.get(code)
    if (!set || !set.size) return
    waiters.delete(code)
    for (const fn of [...set]) { try { fn() } catch { /* 回调永不打断主流程 */ } }
  }
  /** 版本 bump：成员变化/激活都走这里，wait 立即可见。 */
  function bump(room) {
    room.version += 1
    wakeWaiters(room.roomCode)
  }

  /**
   * 房间是否过期：
   *   - 普通房间：未激活时看 join 窗口，激活后永久有效；
   *   - 常设大厅（home）：expiresAt 表示「单人保留截止时间」（0 = 持久不限期）。
   */
  const isExpired = (room, at = t()) => (room.home
    ? Number(room.expiresAt) > 0 && Number(room.expiresAt) <= at
    : !room.activated && Number(room.expiresAt) <= at)

  /** 清理：过期未激活房间标记 expired（保留一天供 room_expired 报告）、限速表修剪。 */
  function sweep() {
    const at = t()
    for (const [code, room] of rooms) {
      if (room.closed) { rooms.delete(code); continue }
      if (isExpired(room, at)) {
        room.expired = true
        // 常设大厅单人过期：异步真正散场（删 ZT 网 + 关 fishnet 大厅）
        if (room.home && !room.closing) {
          room.closing = true
          queueMicrotask(() => {
            void closeRoom(code, { byAdmin: false }).catch((err) => {
              logger?.warn?.(`fishnet-session: 常设大厅过期清理失败（${code}）: ${err?.message || err}`)
            })
          })
        }
      }
      if (room.expired && at - Number(room.expiresAt) > EXPIRED_KEEP_MS) rooms.delete(code)
    }
    for (const table of [claimHits, waitHits, codeHits]) {
      for (const [k, arr] of table) {
        const keep = arr.filter((x) => at - x < 60000)
        if (keep.length) table.set(k, keep)
        else table.delete(k)
      }
    }
  }

  /** 活跃房间数（未关闭且未过期）。 */
  const activeCount = () => [...rooms.values()].filter((r) => !r.closed && !r.expired).length

  /**
   * 建房（admin）：生成 6 位房间码 + 私有 ZT 网络。
   * 返回对外快照 { ok, roomCode, ztNwid, name, expectedMin, ttlMin, scopes, ... }。
   */
  async function createRoom({ expectedMin = EXPECTED_MIN_DEFAULT, ttlMin = TTL_DEFAULT_MIN, scopes, name, home = false } = {}) {
    sweep()
    if (activeCount() >= MAX_ACTIVE_ROOMS) {
      fail(503, 'too_many_rooms', `活跃房间已达上限（${MAX_ACTIVE_ROOMS}），请先关闭旧房间`)
    }
    const ttl = clampNum(ttlMin, TTL_MIN_MIN, TTL_MAX_MIN, TTL_DEFAULT_MIN)
    const min = clampNum(expectedMin, EXPECTED_MIN_MIN, EXPECTED_MIN_MAX, EXPECTED_MIN_DEFAULT)
    let code = ''
    do { code = genCode() } while (rooms.has(code)) // 复用大厅码表；活跃+过期表内去重
    const net = await zt.createNetwork({ name: `fishnet-session-${code}`, private: true })
    const nwid = String(net?.nwid || '')
    if (!nwid) fail(502, 'zt_error', 'ZeroTier 建网失败（未返回 nwid）')
    // 实测 1.14 内嵌控制器会丢弃网络级 ipAssignmentPools，改为授权成员时
    // 直接指配 ipAssignments（成员级实测有效）；cidr 记下用于分配。
    const cidr = String(net?.cidr || '')
    const room = {
      roomCode: code,
      ztNwid: nwid,
      ztCidr: cidr,
      usedIps: new Set(),          // 本房间已指配的 ZT IP（离场释放）
      home: !!home,                // 常设大厅：无房间码，所有连接本服务器的客户端共用
      name: String(name || '').trim().slice(0, 64) || (home ? '局域网大厅' : `会话房间 ${code}`),
      expectedMin: min,
      ttlMin: ttl,
      scopes: normalizeScopes(scopes),
      createdAt: t(),
      // 普通房间：join 窗口；常设大厅：单人保留截止时间（激活/凑满 2 人后清 0 = 持久）
      expiresAt: home ? t() + HOME_GRACE_MS : t() + ttl * 60000,
      activated: false,
      activatedAt: 0,
      expired: false,
      closed: false,
      members: new Map(),          // seatId → { seatId, name, publicKey, ztMemberId, claimedAt, creds }
      authorizedIds: new Set(),    // 已授权过的 ZT member id（防重复 authorize）
      lobbyCode: '',
      lobbyExpiresAt: 0,
      lobbyInstance: null,         // 激活时创建的本机 fishnet 大厅
      version: 1,
    }
    rooms.set(code, room)
    persist({ type: 'room', roomCode: code, ztNwid: nwid, home: !!home, name: room.name, scopes: [...room.scopes], createdAt: room.createdAt, expiresAt: room.expiresAt, expectedMin: min })
    audit?.write?.({ dir: 'local', op: 'session-create', room: code, nwid })
    logger?.info?.(`fishnet-session: ${home ? '常设大厅' : '房间'} ${code} 已创建（ZT ${nwid}，凑满 ${min} 人自动激活，${home ? '单人保留 10 分钟' : `认领窗口 ${ttl} 分钟`}）`)
    return {
      ok: true, roomCode: code, ztNwid: nwid, name: room.name, home: !!home,
      expectedMin: min, ttlMin: ttl, scopes: [...room.scopes],
      createdAt: room.createdAt, expiresAt: room.expiresAt, version: room.version,
    }
  }

  // ---- 常设大厅（home）：每个服务器同时只有这一个，无房间码即可加入 ----
  let homeRoomCode = ''
  let homeCreating = null

  /**
   * 取当前常设大厅；没有（首次使用 / 上一轮已过期散场）就按需创建一个。
   * 并发多个 claim 共用同一个创建 Promise，避免同时建出多个 ZT 网络。
   */
  async function ensureHomeRoom() {
    sweep()
    const cur = homeRoomCode ? rooms.get(homeRoomCode) : null
    if (cur && !cur.closed && !cur.expired) return cur
    if (!homeCreating) {
      homeCreating = (async () => {
        const snap = await createRoom({ home: true, expectedMin: 2, ttlMin: TTL_MIN_MIN, name: '局域网大厅' })
        homeRoomCode = snap.roomCode
        const room = rooms.get(snap.roomCode)
        if (!room) throw new Error('常设大厅创建后丢失')
        return room
      })().finally(() => { homeCreating = null })
    }
    return await homeCreating
  }

  /** 房间的 lobby 实例：工厂模式每房一个；传入现成实例则共享。 */
  function lobbyFor(room) {
    if (room.lobbyInstance) return room.lobbyInstance
    const inst = typeof lobby === 'function' ? lobby(room) : lobby
    room.lobbyInstance = inst
    return inst
  }

  /** 给成员分配一个 ZT IP（10.147.X.10 起顺序取，X 来自房间 cidr；离场释放）。 */
  function allocZtIp(room) {
    const third = String(room.ztCidr || '').split('.')[2]
    if (!/^\d+$/.test(third || '')) return ''
    for (let n = 10; n <= 200; n += 1) {
      const ip = `10.147.${third}.${n}`
      if (!room.usedIps.has(ip)) {
        room.usedIps.add(ip)
        return ip
      }
    }
    return ''
  }

  /** 把一个成员授权进 ZT 网络（跳过已授权的；客户端无 ztMemberId 时兜底扫 listMembers）。
   *  有 ztMemberId 时附带成员级 ipAssignments 指配（控制器不认网络级地址池，实测有效）。 */
  async function ensureAuthorized(room, member) {
    if (member.ztMemberId && !member.ztIp) member.ztIp = allocZtIp(room)
    const ids = []
    if (member.ztMemberId) ids.push(member.ztMemberId)
    try {
      for (const m of (await zt.listMembers(room.ztNwid)) || []) {
        if (!m.authorized) ids.push(String(m.id))
      }
    } catch (err) {
      logger?.warn?.(`fishnet-session: listMembers 失败（${room.roomCode}）: ${err?.message || err}`)
    }
    for (const id of ids) {
      if (!id || room.authorizedIds.has(id)) continue
      try {
        // 与席位同源的 IP：只有 claim 上送 ztMemberId 的席位能拿到指配
        const ip = id === member.ztMemberId ? member.ztIp : ''
        await zt.authorize(room.ztNwid, id, ip || undefined)
        room.authorizedIds.add(id)
      } catch (err) {
        logger?.warn?.(`fishnet-session: authorize ${id} 失败（${room.roomCode}）: ${err?.message || err}`)
      }
    }
  }

  /** 把成员追加进房间的 fishnet 大厅（lobby.admit），凭证存席位记录（重复 claim 原样发回）。 */
  function admitMember(room, member) {
    const lb = lobbyFor(room)
    const ret = lb.admit?.({
      id: member.seatId,
      name: member.name,
      key: member.publicKey,
      scopes: room.scopes,
      expiresAt: room.lobbyExpiresAt || undefined,
    })
    if (!ret || !ret.ok) {
      logger?.warn?.(`fishnet-session: admit 失败（${room.roomCode}/${member.name}），成员暂无大厅凭证`)
      return
    }
    const info = (typeof selfInfo === 'function' && selfInfo()) || {}
    member.creds = {
      id: String(info.id || 'session-host'),
      name: String(info.name || room.name),
      key: String(ret.key || ''),          // 客户端自己的签名密钥（myKey）
      peerKey: String(ret.peerKey || ''),
      scopes: [...(ret.scopes || room.scopes)],
      expiresAt: Number(ret.expiresAt) || 0,
      lobbyCode: room.lobbyCode,
    }
  }

  /** 激活：授权全部成员进 ZT + 创建本机 fishnet 大厅 + 给每个成员发凭证。幂等。 */
  function activate(room) {
    if (room.activatePromise) return room.activatePromise
    room.activatePromise = (async () => {
      for (const member of room.members.values()) await ensureAuthorized(room, member)
      const lb = lobbyFor(room)
      const snap = await lb.create({ name: room.name, ttlMin: LOBBY_TTL_MIN, scopes: room.scopes })
      room.lobbyCode = String(snap?.code || '')
      room.lobbyExpiresAt = Number(snap?.expiresAt) || 0
      room.activated = true
      room.activatedAt = t()
      if (room.home) room.expiresAt = 0 // 常设大厅 >=2 人后被激活：不再计时，持久维持
      for (const member of room.members.values()) if (!member.creds) admitMember(room, member)
      bump(room)
      persist({ type: 'activate', roomCode: room.roomCode, ztNwid: room.ztNwid })
      audit?.write?.({ dir: 'local', op: 'session-activate', room: room.roomCode, nwid: room.ztNwid, members: room.members.size })
      logger?.info?.(`fishnet-session: 房间 ${room.roomCode} 已激活（${room.members.size} 人，大厅码 ${room.lobbyCode}）`)
    })()
    return room.activatePromise
  }

  /**
   * 认领席位：码校验（大小写归一 + safeEqual）→ 过期拒绝 → 同名/同 publicKey
   * 去重（重复 claim 返回原席位）→ 新席位落位 → 凑满即激活 / 已激活即刻授权
   * + admit。返回 { ok, seatId, activated, memberCount, version, credentials, ... }。
   */
  async function claim({ roomCode, name, publicKey, ztMemberId, ip } = {}) {
    const at = t()
    sweep()
    if (!allowHit(claimHits, ip, CLAIM_PER_MIN, at)) fail(429, 'rate_limited', '认领过于频繁')
    const hasCode = String(roomCode || '').trim() !== ''
    let code = hasCode ? normCode(roomCode) : ''
    const seatName = String(name || '').trim().slice(0, 64)
    const pub = String(publicKey || '').trim()
    const ztId = isZtMemberId(ztMemberId) ? String(ztMemberId).trim().toLowerCase() : ''
    if ((hasCode && !isRoomCode(code)) || !seatName || !pub) {
      fail(400, 'bad_request', 'name/publicKey 必填；可选 roomCode 为 6 位房间码（不传则加入常设大厅）')
    }
    let room
    if (hasCode) {
      room = rooms.get(code)
      if (!room || room.closed) {
        // 码错误限速：每 IP 5 次/分，防短码在线穷举
        if (!allowHit(codeHits, ip, CODE_PER_MIN, at)) fail(429, 'rate_limited', '房间码错误次数过多')
        fail(404, 'room_not_found', '房间码不存在或已散场')
      }
    } else {
      // 常设大厅：不传房间码 → 自动加入（没有就创建一个）。这是「每台服务器一个通用包」的入口。
      room = await ensureHomeRoom()
      code = room.roomCode
    }
    if (room.expired || isExpired(room, t())) fail(410, 'room_expired', '房间认领窗口已过期且未激活')

    // 去重：同名或同 publicKey 视为同一席位。同名但换了 key（客户端重启）时
    // 更新密钥并重发大厅凭证，否则旧 key 验签会让重连失败。
    const existing = [...room.members.values()].find((m) => (
      m.name === seatName || m.publicKey === pub || (Array.isArray(m.oldKeys) && m.oldKeys.includes(pub))
    ))
    if (existing) {
      const nameMatches = existing.name === seatName
      if (existing.publicKey !== pub && nameMatches) {
        // 同名（同一台电脑）重启后换了新 key：记住旧 key 兼容查询，再按新 key 重签凭证
        existing.oldKeys = Array.isArray(existing.oldKeys) ? existing.oldKeys : []
        if (!existing.oldKeys.includes(existing.publicKey)) existing.oldKeys.push(existing.publicKey)
        existing.publicKey = pub
        if (ztId) existing.ztMemberId = ztId
        if (room.activated) {
          await ensureAuthorized(room, existing)
          admitMember(room, existing) // 幂等覆盖：按新 key 重签大厅凭证
        }
        bump(room)
      } else if (ztId && existing.ztMemberId !== ztId) {
        existing.ztMemberId = ztId
        if (room.activated) await ensureAuthorized(room, existing)
        bump(room)
      }
      return seatResult(room, existing)
    }

    const member = {
      seatId: randomBytes(8).toString('hex'),
      name: seatName,
      publicKey: pub,
      ztMemberId: ztId,
      claimedAt: at,
      creds: null,
    }
    room.members.set(member.seatId, member)
    audit?.write?.({ dir: 'in', op: 'session-claim', room: code, seat: member.seatId, name: seatName })

    // 凑满即激活；激活副作用（授权/建厅/发凭证）全部完成后才 bump 版本，
    // 保证长轮询方被唤醒时看到的是「激活后的完整状态」而非中间态。
    if (!room.activated && room.members.size >= room.expectedMin) await activate(room)
    if (room.activated) {
      await ensureAuthorized(room, member) // 激活后加入：即刻授权
      if (!member.creds) admitMember(room, member)
    }
    // 常设大厅：2 人及以上持久（expiresAt=0）；仍只有 1 人则重新计 10 分钟保留
    if (room.home) room.expiresAt = room.members.size >= 2 ? 0 : t() + HOME_GRACE_MS
    bump(room)
    return seatResult(room, member)
  }

  /** 席位的对外结果（claim 响应）。 */
  function seatResult(room, member) {
    const creds = member.creds
    // 客户端视角命名：myKey=客户端签名密钥（claim 上送的 publicKey），
    // peerKey=房主生成、客户端用于验签房主请求的密钥。
    const seat = creds ? {
      seatId: member.seatId,
      myKey: String(creds.peerKey || ''),
      peerKey: String(creds.key || ''),
      scopes: [...(creds.scopes || [])],
      expiresAt: Number(creds.expiresAt) || 0,
      lobbyCode: String(creds.lobbyCode || ''),
      zts: [{ nwid: room.ztNwid }],
    } : null
    return {
      ok: true,
      roomCode: room.roomCode,
      ztNwid: room.ztNwid,
      seatId: member.seatId,
      name: member.name,
      activated: room.activated,
      memberCount: room.members.size,
      version: room.version,
      credentials: creds ? { ...creds } : null,
      ...(seat ? { seat, lobby: { hostId: String(creds.id || ''), name: String(creds.name || room.name) } } : {}),
    }
  }

  /** wait 的快照：roster + 激活态 + （带 seatId 时）自己的凭证（客户端视角 seat/lobby + 兼容 me.credentials）。 */
  function snapshotFor(room, seatId) {
    const me = seatId ? room.members.get(String(seatId)) : null
    const creds = me?.creds || null
    const seat = creds ? {
      seatId: me.seatId,
      myKey: String(creds.peerKey || ''),
      peerKey: String(creds.key || ''),
      scopes: [...(creds.scopes || [])],
      expiresAt: Number(creds.expiresAt) || 0,
      lobbyCode: String(creds.lobbyCode || ''),
      zts: [{ nwid: room.ztNwid }],
    } : undefined
    return {
      ok: true,
      roomCode: room.roomCode,
      version: room.version,
      activated: room.activated,
      name: room.name,
      ztNwid: room.ztNwid,
      memberCount: room.members.size,
      members: [...room.members.values()].map((m) => ({ seatId: m.seatId, name: m.name })),
      me: me ? { seatId: me.seatId, credentials: me.creds ? { ...me.creds } : null } : undefined,
      zts: [{ nwid: room.ztNwid }],
      ...(seat ? { seat, lobby: { hostId: String(creds.id || ''), name: String(creds.name || room.name) } } : {}),
    }
  }

  /**
   * 长轮询：version > sinceVersion 立即返回快照；否则挂起等待 bump/散场/超时。
   * 返回 null 表示超时无变化（server 层映射 204）；{gone:true} 表示房间已散场/过期。
   */
  async function wait({ roomCode, seatId, sinceVersion = 0, timeoutMs = WAIT_DEFAULT_MS, ip } = {}) {
    const at = t()
    sweep()
    if (!allowHit(waitHits, ip, WAIT_PER_MIN, at)) fail(429, 'rate_limited', '轮询过于频繁')
    const code = normCode(roomCode)
    if (!isRoomCode(code)) fail(400, 'bad_request', 'roomCode 为 6 位房间码')
    const since = Number(sinceVersion) || 0
    const ms = clampNum(timeoutMs, 50, WAIT_MAX_MS, WAIT_DEFAULT_MS)

    const check = () => {
      const room = rooms.get(code)
      if (!room || room.closed) return { gone: true, reason: 'room_closed' }
      if (isExpired(room, t())) return { gone: true, reason: 'room_expired' }
      if (room.version > since) return snapshotFor(room, seatId)
      return null
    }

    const first = check()
    if (first) return first
    // 常设大厅单人保留到期时主动唤醒（不必等满 25s 长轮询）
    const live = rooms.get(code)
    const untilExpiry = live?.home && Number(live.expiresAt) > 0 ? Math.max(50, Number(live.expiresAt) - t()) : ms
    await new Promise((resolve) => {
      const set = waiters.get(code) || new Set()
      waiters.set(code, set)
      const done = () => { clearTimeout(timer); set.delete(done); resolve() }
      const timer = setTimeout(done, Math.min(ms, untilExpiry))
      timer.unref?.()
      set.add(done)
    })
    const after = check()
    if (after?.gone) sweep() // 触发过期常设大厅的异步清理
    return after
  }

  /**
   * 房间状态查询：公开视角（成员名/人数/激活态/ZT 分配的 IP）；admin 额外看
   * 全部字段（ztNwid/scopes/version/lobbyCode/席位明细）。
   */
  async function roomStatus(roomCode, adminTokenIn) {
    sweep()
    const code = normCode(roomCode)
    const room = rooms.get(code)
    if (!room || room.closed) fail(404, 'room_not_found', '房间不存在或已散场')
    const isAdmin = !!adminToken && typeof adminTokenIn === 'string' && adminTokenIn.length > 0 && safeEqual(adminTokenIn, adminToken)
    // ZT 分配的 IP：从 listMembers 拿，按席位记录的 ztMemberId 对上
    const ztIps = new Map()
    if (room.activated) {
      try {
        for (const m of (await zt.listMembers(room.ztNwid)) || []) ztIps.set(String(m.id), String(m.ip || ''))
      } catch (err) {
        logger?.warn?.(`fishnet-session: listMembers 失败（${code}）: ${err?.message || err}`)
      }
    }
    const members = [...room.members.values()].map((m) => ({
      name: m.name,
      ip: (m.ztMemberId && ztIps.get(m.ztMemberId)) || null,
      ...(isAdmin ? {
        seatId: m.seatId,
        ztMemberId: m.ztMemberId || '',
        claimedAt: m.claimedAt,
        authorized: m.ztMemberId ? room.authorizedIds.has(m.ztMemberId) : null,
      } : {}),
    }))
    const out = {
      ok: true, roomCode: code, name: room.name,
      memberCount: room.members.size, activated: room.activated,
      home: !!room.home,
      expired: !!room.expired, createdAt: room.createdAt, expiresAt: room.expiresAt,
      version: room.version, // 单调计数：客户端长轮询 wait(sinceVersion) 用
      members,
    }
    if (isAdmin) Object.assign(out, {
      ztNwid: room.ztNwid, scopes: [...room.scopes], expectedMin: room.expectedMin,
      version: room.version, lobbyCode: room.lobbyCode, lobbyExpiresAt: room.lobbyExpiresAt,
      activatedAt: room.activatedAt,
    })
    return out
  }

  /**
   * 关闭房间：fishnet 大厅 close()（广播 bye）→ zt.deleteNetwork → 成员清空 →
   * 从活跃表移除。wait 等待者立即收到 {gone:true}。
   */
  async function closeRoom(roomCode, { byAdmin } = {}) {
    sweep()
    const code = normCode(roomCode)
    const room = rooms.get(code)
    if (!room || room.closed) fail(404, 'room_not_found', '房间不存在或已散场')
    room.closed = true
    const n = room.members.size
    bump(room) // 先唤醒长轮询（wait 再查已 gone），再删表
    rooms.delete(code)
    const lb = room.lobbyInstance || (typeof lobby === 'function' ? null : lobby)
    let notified = null
    try { if (lb?.close) notified = await lb.close() } catch (err) { logger?.warn?.(`fishnet-session: 大厅散场失败: ${err?.message || err}`) }
    try { await zt.deleteNetwork(room.ztNwid) } catch (err) { logger?.warn?.(`fishnet-session: 删除 ZT 网络失败: ${err?.message || err}`) }
    room.members.clear()
    persist({ type: 'close', roomCode: code, ztNwid: room.ztNwid, by: byAdmin ? 'admin' : 'host' })
    audit?.write?.({ dir: 'local', op: 'session-close', room: code, byAdmin: !!byAdmin, members: n })
    logger?.info?.(`fishnet-session: 房间 ${code} 已关闭（${n} 名成员，大厅通知 ${notified == null ? '无' : notified} 台）`)
    return { ok: true, roomCode: code, memberCount: n, lobbyNotified: notified }
  }

  /** admin 视角的全量房间表（/v1/session/admin/rooms）。 */
  function adminRooms() {
    sweep()
    return [...rooms.values()].map((room) => ({
      roomCode: room.roomCode, ztNwid: room.ztNwid, name: room.name,
      home: !!room.home,
      createdAt: room.createdAt, expiresAt: room.expiresAt,
      activated: room.activated, activatedAt: room.activatedAt,
      expired: !!room.expired, closed: !!room.closed,
      expectedMin: room.expectedMin, scopes: [...room.scopes],
      lobbyCode: room.lobbyCode, version: room.version,
      memberCount: room.members.size,
      members: [...room.members.values()].map((m) => ({
        seatId: m.seatId, name: m.name, claimedAt: m.claimedAt,
        ztMemberId: m.ztMemberId || '', hasCredentials: !!m.creds,
      })),
    }))
  }

  /** 健康检查统计。 */
  const stats = () => ({ rooms: activeCount(), roomsTotal: rooms.size })

  /**
   * 重启后对账：对比台账（JSONL）里每个 ZT 网络的最后一个事件与本进程活跃房间，
   * 把「无主」网络删掉——进程崩溃没来得及 closeRoom 的孤儿网络。
   * 返回 { deleted: [nwid...], scanned }。
   */
  async function reconcile() {
    sweep()
    const lastType = new Map() // nwid → 最后一个事件的 type
    let scanned = 0
    if (storeFile) {
      try {
        for (const line of fs.readFileSync(storeFile, 'utf8').split('\n')) {
          if (!line.trim()) continue
          try {
            const ev = JSON.parse(line)
            if (ev.ztNwid) { lastType.set(String(ev.ztNwid), String(ev.type || '')); scanned += 1 }
          } catch { /* 坏行跳过 */ }
        }
      } catch { /* 无台账：首启，无事可做 */ }
    }
    const keep = new Set()
    for (const room of rooms.values()) {
      if (!room.closed && !room.expired) keep.add(room.ztNwid) // 过期未激活房间的网络同样视为孤儿
    }
    const deleted = []
    for (const [nwid, type] of lastType) {
      if (type === 'close' || keep.has(nwid)) continue
      try {
        await zt.deleteNetwork(nwid)
        deleted.push(nwid)
        persist({ type: 'close', ztNwid: nwid, reason: 'reconcile' })
      } catch (err) {
        logger?.warn?.(`fishnet-session: 清理孤儿 ZT 网络 ${nwid} 失败: ${err?.message || err}`)
      }
    }
    if (deleted.length) {
      audit?.write?.({ dir: 'local', op: 'session-reconcile', detail: `清理 ${deleted.length} 个孤儿网络` })
      logger?.info?.(`fishnet-session: reconcile 清理了 ${deleted.length} 个孤儿 ZT 网络`)
    }
    return { deleted, scanned }
  }

  /**
   * 成员离场：验证 key（claim 时的 publicKey，roster 里的 seatId 是公开的，
   * 必须凭签名密钥才能释放席位）→ 取消 ZT 授权 → 从大厅 RAM 表移除 → bump 版本。
   * 幂等：房间/席位不存在一律返回 ok（客户端重试无副作用）。
   */
  async function leave({ roomCode, seatId, key, ip } = {}) {
    const at = t()
    if (!allowHit(claimHits, ip, CLAIM_PER_MIN, at)) fail(429, 'rate_limited', '操作过于频繁')
    sweep()
    const code = normCode(roomCode)
    const room = rooms.get(code)
    const member = room && seatId ? room.members.get(String(seatId)) : null
    if (!room || !member) return { ok: true, memberCount: room ? room.members.size : 0 }
    if (String(key || '') !== member.publicKey) return { ok: true, memberCount: room.members.size }
    if (room.activated && member.ztMemberId) {
      try { await zt.deauthorize(room.ztNwid, member.ztMemberId) } catch { /* ZT 不可达不阻塞离场 */ }
    }
    try { room.lobbyInstance?.removeMember?.(member.seatId) } catch { /* 大厅不存在无所谓 */ }
    if (member.ztIp) room.usedIps.delete(member.ztIp) // 释放指配的 ZT IP
    room.members.delete(member.seatId)
    if (room.home) {
      if (room.members.size === 0) {
        // 常设大厅没人了：立即散场（删 ZT 网 + 关大厅 + 清 RAM 凭证）
        try { await closeRoom(code, { byAdmin: false }) } catch { /* 已关闭则忽略 */ }
        return { ok: true, memberCount: 0 }
      }
      // 常设大厅：还剩 1 人 → 进入 10 分钟保留倒计时；>=2 人 → 持续有效
      room.expiresAt = room.members.size >= 2 ? 0 : t() + HOME_GRACE_MS
    }
    bump(room)
    persist({ type: 'leave', roomCode: code, seat: member.seatId })
    audit?.write?.({ dir: 'local', op: 'session-leave', room: code, seat: member.seatId })
    return { ok: true, memberCount: room.members.size }
  }

  /** 周期巡检（server 定时调用）：清理过期常设大厅 / 限速表。 */
  function housekeep() {
    sweep()
  }

  return { createRoom, claim, wait, leave, roomStatus, closeRoom, adminRooms, reconcile, stats, housekeep, rooms }
}
