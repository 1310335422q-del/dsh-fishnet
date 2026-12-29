#!/usr/bin/env node
/**
 * Windows 会话大厅（session broker）独立 HTTP 入口。
 *
 * 与 controller/server.mjs 同风格：env 配置 → 组装依赖 → http.createServer →
 * 路由分发。部署在 nginx 之后，只暴露本文件的 /v1/session/* 路由。
 *
 * 环境变量：
 *   FISHNET_SESSION_PORT          监听端口（默认 39752）
 *   FISHNET_SESSION_HOST          监听地址（默认 127.0.0.1，经 nginx 反代对外）
 *   FISHNET_SESSION_ADMIN_TOKEN   管理员令牌（生产必填且 ≥32 字符）
 *   FISHNET_ZT_AUTHTOKEN_FILE     ZeroTier 控制器 authtoken.secret 路径（必填）
 *   FISHNET_ZT_API_BASE           ZeroTier 控制器 API 基址（默认 http://127.0.0.1:9993）
 *   FISHNET_SESSION_STORE         房间台账 JSONL 路径（默认 ./data/fishnet-session.jsonl；
 *                                 systemd 部署时指向 StateDirectory 下的文件）
 *   FISHNET_SESSION_LOBBY         =1（默认）由 broker 在本机起 fishnet 大厅 host
 *                                 （lib/lobby.js 直连，不跑完整 index.js）
 *
 * ZeroTier HTTP API 是唯一外部交互：原生 fetch，无任何 npm 依赖。
 */
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { randomBytes, randomUUID } from 'node:crypto'
import { pathToFileURL } from 'node:url'
import { createSessionBroker, BrokerError } from '../lib/session-broker.js'
import { createZt } from '../lib/lan/zt.js'
import { createLobby } from '../lib/lobby.js'
import { makeKey, safeEqual } from '../lib/crypto.js'
import { createAudit } from '../lib/audit.js'

/**
 * 真实 ZeroTier 控制器适配器（原生 fetch）。签名与 lib/session-broker.js 的
 * 调用约定一致；默认按本机控制器（zerotier-one 自带 controller 模块）的
 * /controller/* 路径族实现，鉴权用 X-ZT1-Auth 头（authtoken.secret 内容）。
 */
export function createZtHttp({ authtokenFile, apiBase, logger } = {}) {
  // 统一走 lib/lan/zt.js（零依赖封装，nwid 用控制器实测接受的 ff+14hex，
  // 建网=查重+POST+PUT 完整配置，404 幂等删除）。这里只做 broker 约定的
  // 字段归一：listMembers → [{id, authorized, ip}]。
  const zt = createZt({ authtokenFile, apiBase, logger })
  return {
    createNetwork: (args) => zt.createNetwork(args),
    authorize: (nwid, memberId) => zt.authorize(nwid, memberId),
    deauthorize: (nwid, memberId) => zt.deauthorize(nwid, memberId),
    deleteNetwork: (nwid) => zt.deleteNetwork(nwid),
    async listMembers(nwid) {
      const rows = await zt.listMembers(nwid)
      return rows.map((m) => ({
        id: m.id,
        authorized: !!m.authorized,
        ip: (m.ipAssignments || [])[0] || null,
      }))
    },
  }
}

/**
 * 路由应用层（与 broker 解耦，便于测试注入 mock broker）。
 * 返回 { handler, isAdmin }；handler(req,res) 处理全部路由，错误统一映射：
 *   BrokerError → 其 status/code；其它 → 500 internal_error。
 */
export function createSessionApp({ broker, adminToken = '', logger = console } = {}) {
  const json = (res, status, obj) => {
    res.setHeader('content-type', 'application/json; charset=utf-8')
    res.writeHead(status, { 'cache-control': 'no-store' })
    res.end(status === 204 ? '' : JSON.stringify(obj))
  }
  const readBody = (req) => new Promise((resolve, reject) => {
    let raw = ''
    let done = false
    req.on('data', (c) => {
      if (done) return
      raw += c
      if (raw.length > 64 * 1024) {
        done = true
        raw = ''
        reject(new BrokerError(413, 'body_too_large'))
        try { req.destroy() } catch { /* ignore */ }
      }
    })
    req.on('end', () => { if (!done) { done = true; resolve(raw) } })
    req.on('error', (err) => { if (!done) { done = true; reject(err) } })
  })
  const readJson = async (req) => {
    const raw = await readBody(req)
    try { return JSON.parse(raw || '{}') } catch { throw new BrokerError(400, 'bad_json', '请求体不是合法 JSON') }
  }
  // 真实来源 IP：nginx 之后优先 X-Forwarded-For 第一跳，否则取 socket 地址
  const clientIp = (req) => {
    const xff = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim()
    return xff || req.socket?.remoteAddress || 'unknown'
  }
  const bearerOf = (req) => {
    const h = String(req.headers['authorization'] || '')
    return h.startsWith('Bearer ') ? h.slice(7).trim() : ''
  }
  const isAdmin = (req) => {
    if (!adminToken) return false
    const token = bearerOf(req) || String(req.headers['x-admin-token'] || '').trim()
    return !!token && safeEqual(token, adminToken)
  }
  const requireAdmin = (req) => {
    if (!isAdmin(req)) throw new BrokerError(403, 'admin_required', '需要管理员令牌（Authorization: Bearer <token> 或 x-admin-token 头）')
  }

  async function handler(req, res) {
    const u = new URL(req.url || '/', 'http://local')
    const p = u.pathname.replace(/\/+$/, '') || '/'
    const method = (req.method || 'GET').toUpperCase()
    try {
      if (p === '/healthz' && method === 'GET') {
        return json(res, 200, { ok: true, service: 'fishnet-session', ...broker.stats() })
      }
      if (p === '/v1/session/room' && method === 'POST') {
        requireAdmin(req)
        const body = await readJson(req)
        return json(res, 200, await broker.createRoom(body))
      }
      if (p === '/v1/session/claim' && method === 'POST') {
        const body = await readJson(req)
        return json(res, 200, await broker.claim({
          roomCode: body?.code || body?.roomCode, // 客户端习惯用 code，归一到 roomCode
          name: body?.name,
          publicKey: body?.publicKey,
          ztMemberId: body?.ztMemberId,
          ip: clientIp(req),
        }))
      }
      if (p === '/v1/session/leave' && method === 'POST') {
        const body = await readJson(req)
        // key=客户端 claim 时的签名密钥：凭它才能释放席位（seatId 在 roster 里是公开的）
        const out = await broker.leave({
          roomCode: body?.code || body?.roomCode,
          seatId: body?.seatId,
          key: body?.key,
          ip: clientIp(req),
        })
        return json(res, out && out.ok ? 200 : 400, out)
      }
      if (p === '/v1/session/wait' && (method === 'GET' || method === 'POST')) {
        const q = method === 'POST' ? await readJson(req) : Object.fromEntries(u.searchParams)
        const out = await broker.wait({
          roomCode: q.code || q.roomCode,
          seatId: q.seatId || q.seat, // 兼容旧客户端的 seat= 参数名
          sinceVersion: q.sinceVersion ?? q.version ?? 0,
          timeoutMs: q.timeoutMs,
          ip: clientIp(req),
        })
        if (out === null) { res.writeHead(204, { 'cache-control': 'no-store' }); return res.end() }
        if (out && out.gone) return json(res, 410, { ok: false, error: out.reason || 'room_gone' })
        return json(res, 200, out)
      }
      if (p === '/v1/session/status' && method === 'GET') {
        const adminHeader = bearerOf(req) || String(req.headers['x-admin-token'] || '').trim()
        return json(res, 200, await broker.roomStatus(u.searchParams.get('code'), adminHeader))
      }
      if (p === '/v1/session/close' && method === 'POST') {
        requireAdmin(req)
        const body = await readJson(req)
        return json(res, 200, await broker.closeRoom(String(body?.code || body?.roomCode || ''), { byAdmin: true }))
      }
      if (p === '/v1/session/admin/rooms' && method === 'GET') {
        requireAdmin(req)
        return json(res, 200, { ok: true, rooms: broker.adminRooms() })
      }
      return json(res, 404, { error: 'not_found' })
    } catch (err) {
      if (err instanceof BrokerError) {
        return json(res, err.status || 400, { error: err.code, message: err.message })
      }
      logger?.error?.(`fishnet-session: ${err?.stack || err}`)
      return json(res, 500, { error: 'internal_error', message: String(err?.message || err) })
    }
  }
  return { handler, isAdmin }
}

/** 本机身份只生成一次：id 存在台账同目录的 id 文件里，重启后不变。 */
function loadDeviceId(dir) {
  const file = path.join(dir, 'id')
  try {
    const saved = fs.readFileSync(file, 'utf8').trim()
    if (/^[0-9a-fA-F-]{36}$/.test(saved)) return saved
  } catch { /* 首次运行 */ }
  const created = randomUUID()
  try {
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(file, created)
  } catch { /* 写不进就用本次生成的，本次会话自洽 */ }
  return created
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href

if (isMain) {
  const port = Number(process.env.FISHNET_SESSION_PORT || 39752)
  const host = process.env.FISHNET_SESSION_HOST || '127.0.0.1'
  const adminToken = process.env.FISHNET_SESSION_ADMIN_TOKEN || ''
  const storeFile = process.env.FISHNET_SESSION_STORE || './data/fishnet-session.jsonl'
  const stateDir = path.dirname(path.resolve(storeFile))

  // 生产硬校验：强管理员令牌 + ZeroTier authtoken 必须显式提供
  if (process.env.NODE_ENV === 'production' && adminToken.length < 32) {
    throw new Error('生产环境必须配置 FISHNET_SESSION_ADMIN_TOKEN（≥32 字符）')
  }
  const ztAuthtokenFile = process.env.FISHNET_ZT_AUTHTOKEN_FILE
  if (!ztAuthtokenFile) throw new Error('必须配置 FISHNET_ZT_AUTHTOKEN_FILE（ZeroTier 控制器 authtoken.secret 路径）')

  const zt = createZtHttp({
    authtokenFile: ztAuthtokenFile,
    apiBase: process.env.FISHNET_ZT_API_BASE,
    logger: console,
  })
  const deviceId = loadDeviceId(stateDir)
  const audit = createAudit(stateDir, true)
  const selfInfo = () => ({ id: deviceId, name: os.hostname(), port, proto: 'fishnet-session' })

  // fishnet 大厅 host：每个激活的房间一个 lobby 实例（工厂模式）。
  // 散场广播置空：Windows 客户端在 ZT 网内直连，地址此刻未知——成员靠 wait()
  // 长轮询立刻感知房间散场，比 HTTP bye 更可靠。
  const wantLobby = process.env.FISHNET_SESSION_LOBBY !== '0'
  const lobbyFactory = wantLobby
    ? () => createLobby({
        id: deviceId, selfInfo, makeKey, now: () => Date.now(), logger: console,
        notify: async () => { /* 大厅 bye 广播在纯会话形态下不投递（见上） */ },
      })
    : () => ({
        // FISHNET_SESSION_LOBBY=0：不承载 fishnet 大厅（只做 ZT 虚拟局域网）
        create: async () => { throw new Error('FISHNET_SESSION_LOBBY=0：本进程不承载 fishnet 大厅') },
        admit: () => null,
        close: async () => null,
      })

  const broker = createSessionBroker({
    zt, lobby: lobbyFactory, selfInfo, audit, logger: console, storeFile, adminToken,
  })

  const app = createSessionApp({ broker, adminToken, logger: console })
  // 启动即对账：清理上次进程遗留的孤儿 ZeroTier 网络（幂等）
  try { await broker.reconcile?.() } catch (err) { console.warn('[fishnet-session] reconcile 失败:', err?.message || err) }
  // 长轮询最长 30s：请求超时必须比它宽松
  const server = http.createServer({ requestTimeout: 35000, headersTimeout: 10000 }, (req, res) => {
    app.handler(req, res).catch((err) => {
      console.error('[fishnet-session] handler crash', err)
      try { res.writeHead(500).end(JSON.stringify({ error: 'internal_error' })) } catch { /* 已回话 */ }
    })
  })

  server.listen(port, host, () => {
    console.log(`fishnet session broker listening on http://${host}:${port}`)
    console.log(`store=${storeFile} device=${deviceId} lobbyHost=${wantLobby ? 'on' : 'off'}`)
  })

  // 周期巡检：常设大厅「单人保留 10 分钟」到期后自动散场（删 ZT 网 + 关大厅）
  const housekeeping = setInterval(() => {
    try { broker.housekeep?.() } catch (err) { console.warn('[fishnet-session] housekeep 失败:', err?.message || err) }
  }, 30000)
  housekeeping.unref?.()

  function shutdown(signal) {
    console.log(`fishnet session broker shutting down (${signal})`)
    clearInterval(housekeeping)
    server.close(() => process.exit(0))
    setTimeout(() => process.exit(1), 5000).unref()
  }
  process.on('SIGTERM', () => shutdown('SIGTERM'))
  process.on('SIGINT', () => shutdown('SIGINT'))
}
