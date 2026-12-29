/**
 * 临时大厅：in-process 双节点端到端（照 invite.test.mjs 模式）。
 * 用真实的 transport（listenWithFallback）各起一个 fishnet 节点：
 *   - 房主侧路由与 index.js 同语义（hint / join / bye 公开路由 + 鉴权路由）；
 *   - 加入方走 lib/lobby.js 的 createLobbyClient（与 index.js 共用同一实现）；
 *   - 信任表用真实的 trust store（临时目录），时钟可注入以验证 TTL 过期。
 * 核心验收：大厅凭证能按 scopes 收窄访问、散场/TTL 即焚、磁盘 trust 零残留。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { listenWithFallback } from '../lib/transport.js'
import { createLobby, wrapTrust, createLobbyClient, hintOf, CODE_ALPHABET } from '../lib/lobby.js'
import { createTrustStore } from '../lib/trust.js'
import { createRegistry } from '../lib/registry.js'
import { createAudit } from '../lib/audit.js'
import { createAuth, roleAllows } from '../lib/security.js'
import { makeKey, makeNonce, sign, signV2, safeEqual } from '../lib/crypto.js'
import { httpJson, httpRequest } from '../lib/index.js'

/** 极简 body 读取，行为与 index.js 的 readBody/readJson 对齐。 */
const readBody = (req) => new Promise((resolve, reject) => {
  let raw = ''
  req.on('data', (c) => { raw += c })
  req.on('end', () => resolve(raw))
  req.on('error', reject)
})
const readJson = async (req) => {
  const raw = await readBody(req)
  try { return JSON.parse(raw || '{}') } catch { return {} }
}

const json = (res, status, obj) => {
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.writeHead(status).end(JSON.stringify(obj))
}

/**
 * 起一个独立的 fishnet 节点：返回端口、trust、lobby、registry 和可注入时钟。
 * 路由与 index.js 的大厅/鉴权语义一一对应（join/bye/peers/exec/read + 回环管理路由）。
 */
async function startNode({ displayName }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fishnet-lobby-'))
  const trust = createTrustStore(path.join(dir, 'trust.json'))
  const audit = createAudit(dir, false)
  const id = randomUUID()
  const clock = { value: Date.now() } // 测试里手动拨表模拟 TTL 过期
  const state = { port: 0 }
  const registry = createRegistry({ timeoutMs: 30000 })
  const selfInfo = () => ({ id, name: displayName, port: state.port })

  // 大厅链路专用签名（与 index.js 的 lobbySignHeaders 同语义：只认大厅 RAM 凭证）
  const signBye = (peerId, bodyText) => {
    const rec = lobby.peerInfo(peerId)
    if (!rec || !rec.myKey) throw new Error(`大厅里没有 ${peerId} 的临时凭证`)
    const ts = Date.now()
    const nonce = makeNonce()
    return {
      'x-fishnet-id': id,
      'x-fishnet-key': sign(rec.myKey, bodyText),
      'x-fishnet-ts': String(ts),
      'x-fishnet-nonce': nonce,
      'x-fishnet-key-v2': signV2(rec.myKey, ts, nonce, bodyText),
    }
  }
  // 散场广播（与 index.js 的 lobbyNotify 同形）：从发现表找地址；不在线忽略
  const notify = async (memberId, hostRec, reason) => {
    try {
      const peer = registry.get(memberId)
      if (!peer || !(peer.port > 0)) return
      const payload = JSON.stringify({ id, reason: reason || 'closed', name: hostRec?.name || '' })
      await httpJson(`http://${peer.host}:${peer.port}/fishnet/lobby/bye`, payload, signBye(memberId, payload), 4000)
    } catch { /* 对端不在线忽略 */ }
  }
  const lobby = createLobby({ id, selfInfo, makeKey, now: () => clock.value, notify })
  // 入站鉴权走包装后的信任表（磁盘永久信任优先，其次大厅临时记录）
  const auth = createAuth({ trust: wrapTrust(trust, lobby) })
  // 加入方「找房主 + 加入」与 index.js 共用同一实现
  const lobbyClient = createLobbyClient({
    id, selfInfo, registry, lobby, makeKey, signBye, httpRequest, httpJson, audit,
  })

  const statusRoute = (req, res) => {
    lobby.sweep()
    const cur = lobby.snapshot()
    if (cur) return json(res, 200, { ok: true, lobby: cur })
    const j = lobby.joinedRecent()
    if (j) {
      return json(res, 200, {
        ok: true,
        joined: { host: j.id, addr: `${j.host}:${j.port}`, name: j.name, scopes: j.scopes, expiresAt: j.expiresAt, members: j.members || [] },
      })
    }
    json(res, 200, { ok: false })
  }
  const joinerRoute = async (req, res) => {
    const body = await readJson(req)
    json(res, 200, await lobbyClient.join({ code: body?.code, host: body?.host }))
  }
  const closeRoute = async (req, res) => {
    const n = await lobby.close()
    json(res, 200, n == null ? { ok: false, error: '当前没有大厅可散场' } : { ok: true, notified: n })
  }
  const leaveRoute = async (req, res) => {
    lobby.sweep()
    const j = lobby.joinedRecent()
    if (!j) return json(res, 200, { ok: false, error: '当前未加入任何大厅' })
    try {
      const payload = JSON.stringify({ id, reason: 'leave' })
      await httpJson(`http://${j.host}:${j.port}/fishnet/lobby/bye`, payload, signBye(j.id, payload), 5000)
    } catch { /* 房主不在线也照样退 */ }
    lobby.dropJoined(j.id)
    json(res, 200, { ok: true })
  }

  const routes = {
    // ---- 公开大厅路由（与 index.js 同语义；viaRelay 拒绝）----
    'GET /fishnet/lobby/hint': (req, res) => {
      if (req.viaRelay) return json(res, 403, { error: 'relay_route_denied' })
      const cur = lobby.current()
      if (!cur) return json(res, 404, { error: 'no_lobby' })
      json(res, 200, { id, hint: cur.hint, salt: cur.salt, name: cur.name, ttlMin: cur.ttlMin })
    },
    'POST /fishnet/lobby/join': async (req, res) => {
      if (req.viaRelay) return json(res, 403, { error: 'relay_route_denied' })
      const raw = await readBody(req)
      let body
      try { body = JSON.parse(raw || '{}') } catch { return json(res, 400, { error: 'bad_json' }) }
      const code = String(body?.code || '').trim().toUpperCase()
      const joinerId = String(body?.id || '').trim()
      if (!joinerId || joinerId === id || code.length !== 6 || !body?.key) return json(res, 400, { error: 'bad_request' })
      if (!lobby.allowJoin(req.socket?.remoteAddress || 'unknown')) return json(res, 429, { error: 'rate_limited' })
      const cur = lobby.current()
      if (!cur) return json(res, 404, { error: 'no_lobby' })
      if (!safeEqual(hintOf(cur.salt, code), cur.hint)) return json(res, 403, { error: 'code_mismatch' })
      const rec = lobby.addMember(joinerId, {
        name: String(body?.name || joinerId).slice(0, 64),
        peerKey: String(body.key),
        myKey: makeKey(),
        scopes: cur.scopes,
        expiresAt: cur.expiresAt,
      })
      if (!rec) return json(res, 403, { error: 'lobby_full' })
      json(res, 200, { ok: true, id, name: displayName, key: rec.myKey, scopes: cur.scopes, expiresAt: cur.expiresAt, members: lobby.snapshot().members })
    },
    'POST /fishnet/lobby/bye': async (req, res) => {
      if (req.viaRelay) return json(res, 403, { error: 'relay_route_denied' })
      const raw = await readBody(req)
      let body
      try { body = JSON.parse(raw || '{}') } catch { body = {} }
      const who = String(body?.id || '').trim()
      lobby.sweep()
      const m = who ? lobby.memberRec(who) : null
      const j = who ? lobby.joinedInfo(who) : null
      if (!m && !j) return json(res, 200, { ok: true, noop: true })
      // 验签（与 index.js 同语义）：带了签名头就必须能用候选 key 之一验过
      const keys = [m?.peerKey, j?.peerKey, trust.get(who)?.peerKey].filter(Boolean)
      const v2 = req.headers?.['x-fishnet-key-v2']
      const ts = Number(req.headers?.['x-fishnet-ts'])
      const nonce = String(req.headers?.['x-fishnet-nonce'] || '')
      if (keys.length && (v2 || req.headers?.['x-fishnet-key'])) {
        const ok = v2 && ts && nonce
          ? keys.some((k) => safeEqual(v2, signV2(k, ts, nonce, raw)))
          : keys.some((k) => safeEqual(String(req.headers['x-fishnet-key']), sign(k, raw)))
        if (!ok) return json(res, 403, { error: 'bad_signature' })
      }
      if (m) lobby.removeMember(who)
      if (j) lobby.dropJoined(who)
      json(res, 200, { ok: true })
    },

    // ---- 鉴权路由：验证大厅凭证的权限收窄（status 放行、exec/file 永远 403）----
    'GET /fishnet/peers': (req, res) => {
      const a = auth.verify(req, '')
      if (!a.ok) return json(res, a.status || 403, { error: a.code })
      if (!roleAllows(a.rec, 'status')) return json(res, 403, { error: 'SCOPE_DENIED' })
      json(res, 200, { peers: [] })
    },
    'POST /fishnet/exec': async (req, res) => {
      const raw = await readBody(req)
      const a = auth.verify(req, raw, { mutating: true })
      if (!a.ok) return json(res, a.status || 403, { error: a.code })
      if (!roleAllows(a.rec, 'exec')) return json(res, 403, { error: 'SCOPE_DENIED' })
      json(res, 200, { ok: true, code: 0 })
    },
    'POST /fishnet/read': async (req, res) => {
      const raw = await readBody(req)
      const a = auth.verify(req, raw)
      if (!a.ok) return json(res, a.status || 403, { error: a.code })
      if (!roleAllows(a.rec, 'file.read')) return json(res, 403, { error: 'SCOPE_DENIED' })
      json(res, 200, { ok: true, content: '' })
    },

    // ---- 回环管理路由（transport 对 /fishnet/api/* 自带回环门控；测试都从 127.0.0.1 连）----
    'POST /fishnet/api/lobby-create': async (req, res) => {
      const body = await readJson(req)
      json(res, 200, { ok: true, lobby: await lobby.create({ name: body?.name, ttlMin: body?.ttlMin, scopes: body?.scopes }) })
    },
    'POST /fishnet/api/lobby-join': joinerRoute,
    'POST /ui/lobby-join': joinerRoute,
    'GET /fishnet/api/lobby-status': statusRoute,
    'GET /ui/lobby-status': statusRoute,
    'POST /fishnet/api/lobby-close': closeRoute,
    'POST /ui/lobby-close': closeRoute,
    'POST /fishnet/api/lobby-leave': leaveRoute,
    'POST /ui/lobby-leave': leaveRoute,
  }
  const transport = await listenWithFallback({ start: 0, range: 1, routes })
  state.port = transport.server.address().port
  return {
    id, name: displayName, port: state.port, trust, lobby, registry, clock, dir, auth,
    close: () => transport.close(),
  }
}

const post = async (port, pathname, body) => {
  const r = await fetch(`http://127.0.0.1:${port}${pathname}`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  })
  const text = await r.text()
  let json = null
  try { json = JSON.parse(text) } catch { /* 非 JSON 响应 */ }
  return { status: r.status, json, text }
}

const get = async (port, pathname) => {
  const r = await fetch(`http://127.0.0.1:${port}${pathname}`)
  const text = await r.text()
  let json = null
  try { json = JSON.parse(text) } catch { /* 非 JSON 响应 */ }
  return { status: r.status, json, text }
}

/** 用大厅凭证给对端发签名请求（x-fishnet-id=本机 id，myKey=joined 记录里自己的 key）。 */
const signedHeaders = (selfId, myKey, bodyText) => {
  const ts = Date.now()
  const nonce = makeNonce()
  return {
    'content-type': 'application/json',
    'x-fishnet-id': selfId,
    'x-fishnet-ts': String(ts),
    'x-fishnet-nonce': nonce,
    'x-fishnet-key': sign(myKey, bodyText),
    'x-fishnet-key-v2': signV2(myKey, ts, nonce, bodyText),
  }
}
const signedGet = async (port, pathname, selfId, myKey) => {
  const r = await fetch(`http://127.0.0.1:${port}${pathname}`, { headers: signedHeaders(selfId, myKey, '') })
  const text = await r.text()
  let json = null
  try { json = JSON.parse(text) } catch { /* 非 JSON 响应 */ }
  return { status: r.status, json, text }
}
const signedPost = async (port, pathname, selfId, myKey, body) => {
  const payload = JSON.stringify(body ?? {})
  const r = await fetch(`http://127.0.0.1:${port}${pathname}`, {
    method: 'POST', headers: signedHeaders(selfId, myKey, payload), body: payload,
  })
  const text = await r.text()
  let json = null
  try { json = JSON.parse(text) } catch { /* 非 JSON 响应 */ }
  return { status: r.status, json, text }
}

/** 散场通知是房主 await 完成才回话，这里仍留一个轮询兜底，避免时序脆弱。 */
async function waitFor(fn, ms = 2000) {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    if (fn()) return true
    await new Promise((r) => setTimeout(r, 20))
  }
  return fn()
}

test('完整生命周期：建厅 → 输码加入 → 受限访问 → 散场即焚（trust 零残留）', async () => {
  const a = await startNode({ displayName: '房主A' })
  const b = await startNode({ displayName: '朋友B' })
  try {
    // 无大厅：hint 404
    const hint0 = await get(a.port, '/fishnet/lobby/hint')
    assert.equal(hint0.status, 404)
    assert.equal(hint0.json.error, 'no_lobby')

    // A 建厅（默认 scopes）
    const cr = await post(a.port, '/fishnet/api/lobby-create', { name: '周五桌游夜' })
    assert.equal(cr.status, 200)
    assert.equal(cr.json.ok, true)
    const lobby = cr.json.lobby
    assert.match(lobby.code, new RegExp(`^[${CODE_ALPHABET}]{6}$`))
    assert.deepEqual(lobby.scopes, ['status', 'http'])
    assert.equal(lobby.name, '周五桌游夜')
    assert.ok(lobby.expiresAt > lobby.createdAt)

    // 有大厅：hint 返回 8 位 hex，且能用 salt 在本地重算出来
    const hint1 = await get(a.port, '/fishnet/lobby/hint')
    assert.equal(hint1.status, 200)
    assert.equal(hint1.json.hint, lobby.hint)
    assert.match(hint1.json.hint, /^[0-9a-f]{8}$/)
    assert.equal(hintOf(hint1.json.salt, lobby.code), lobby.hint)
    assert.equal(hint1.json.name, '周五桌游夜')

    // 错码 join → 403 code_mismatch，且不产生成员记录
    const wrong = await post(a.port, '/fishnet/lobby/join', { code: 'AAAAAA', id: b.id, name: b.name, key: makeKey() })
    assert.equal(wrong.status, 403)
    assert.equal(wrong.json.error, 'code_mismatch')
    assert.equal(a.lobby.members.size, 0)

    // B 直连加入（host=IP:端口）
    const jr = await post(b.port, '/ui/lobby-join', { code: lobby.code, host: `127.0.0.1:${a.port}` })
    assert.equal(jr.status, 200)
    assert.equal(jr.json.ok, true)
    assert.equal(jr.json.host, a.id, 'join 响应的 host 是房主设备 id')
    assert.equal(jr.json.name, '房主A')
    assert.deepEqual(jr.json.scopes, ['status', 'http'])
    // 双方 RAM 里都有记录；磁盘 trust 不动
    assert.ok(a.lobby.members.has(b.id), '房主 members 里有 B')
    assert.ok(b.lobby.joined.get(a.id), '加入方 joined 里有 A')
    assert.equal(a.lobby.joined.size, 0, '房主侧没有 joined 记录')
    assert.equal(b.lobby.members.size, 0, '加入方侧没有 members 记录')
    assert.equal(a.trust.list().length, 0)
    assert.equal(b.trust.list().length, 0)

    // 房主需要知道 B 的地址才能散场广播：模拟 UDP 已发现
    a.registry.upsert({ id: b.id, name: b.name, port: b.port, caps: [] }, '127.0.0.1')

    // B 以大厅凭证调 A 的 status 路由（scope 允许）→ 200
    const jb = b.lobby.joined.get(a.id)
    assert.ok(jb?.myKey && jb?.peerKey, 'joined 记录应带双向 key')
    const st = await signedGet(a.port, '/fishnet/peers', b.id, jb.myKey)
    assert.equal(st.status, 200)

    // exec → 403 SCOPE_DENIED；读文件 → 403 SCOPE_DENIED（大厅凭证永不可用）
    const ex = await signedPost(a.port, '/fishnet/exec', b.id, jb.myKey, { cmd: 'echo hi' })
    assert.equal(ex.status, 403)
    assert.equal(ex.json.error, 'SCOPE_DENIED')
    const rd = await signedPost(a.port, '/fishnet/read', b.id, jb.myKey, { path: 'secret.txt' })
    assert.equal(rd.status, 403)
    assert.equal(rd.json.error, 'SCOPE_DENIED')

    // 伪造签名 → 403（防局域网伪造凭证）
    const forged = await signedGet(a.port, '/fishnet/peers', b.id, makeKey())
    assert.equal(forged.status, 403)

    // B 的 lobby-status：成员视角
    const bs = await get(b.port, '/ui/lobby-status')
    assert.equal(bs.json.ok, true)
    assert.equal(bs.json.joined.host, a.id)
    assert.equal(bs.json.joined.name, '房主A')

    // A 散场：广播 bye → B 的 joined 记录清除；B 再调 A 任何路由 403 UNTRUSTED
    const cl = await post(a.port, '/ui/lobby-close', {})
    assert.equal(cl.json.ok, true)
    assert.equal(cl.json.notified, 1, '散场应通知到 1 名成员')
    assert.ok(await waitFor(() => !b.lobby.joined.get(a.id)), 'B 的 joined 记录应被散场通知清除')
    assert.equal(a.lobby.members.size, 0)
    assert.equal(a.lobby.current(), null)
    const st2 = await signedGet(a.port, '/fishnet/peers', b.id, jb.myKey)
    assert.equal(st2.status, 403)
    assert.equal(st2.json.error, 'UNTRUSTED_PEER')

    // 散场即焚的核心验收：双方磁盘 trust 无任何新增条目
    // （整个流程从未 put 过，trust.json 甚至根本不会被创建——比"空表"更干净）
    assert.equal(a.trust.list().length, 0)
    assert.equal(b.trust.list().length, 0)
    for (const node of [a, b]) {
      const file = path.join(node.dir, 'trust.json')
      assert.ok(!fs.existsSync(file) || Object.keys(JSON.parse(fs.readFileSync(file, 'utf8')).peers || {}).length === 0,
        `${node.name} 的磁盘 trust 表应零残留`)
    }
  } finally {
    a.close(); b.close()
  }
})

test('扫描模式：不填 host 也能在同网段找到房主；找不到时报中文错误', async () => {
  const a = await startNode({ displayName: '扫描房主A' })
  const decoy = await startNode({ displayName: '无关设备C' })
  const b = await startNode({ displayName: '扫描加入方B' })
  try {
    const cr = await post(a.port, '/fishnet/api/lobby-create', {})
    assert.equal(cr.json.ok, true)
    const code = cr.json.lobby.code

    // B 的发现表里有一台无关设备 + 房主（模拟 UDP 扫到的网段）
    b.registry.upsert({ id: decoy.id, name: decoy.name, port: decoy.port, caps: [] }, '127.0.0.1')
    b.registry.upsert({ id: a.id, name: a.name, port: a.port, caps: [] }, '127.0.0.1')

    // 不填 host：并发 hint 比对，命中房主
    const jr = await post(b.port, '/ui/lobby-join', { code })
    assert.equal(jr.status, 200)
    assert.equal(jr.json.ok, true)
    assert.equal(jr.json.host, a.id)
    assert.ok(b.lobby.joined.get(a.id))

    // B 退场（把 A 的成员表清掉，避免下面的负例占用限速额度）
    assert.equal((await post(b.port, '/ui/lobby-leave', {})).json.ok, true)
    assert.equal(a.lobby.members.size, 0)

    // 负例：码对不上任何一台 → 中文错误、不产生任何记录
    const miss = await post(b.port, '/ui/lobby-join', { code: 'ZZZZZZ' })
    assert.equal(miss.status, 200)
    assert.equal(miss.json.ok, false)
    assert.match(miss.json.error, /局域网未找到该大厅码/)
    assert.equal(a.lobby.members.size, 0)
    assert.equal(decoy.lobby.joined.size, 0)
    assert.equal(b.lobby.joined.size, 0)
  } finally {
    a.close(); b.close(); decoy.close()
  }
})

test('TTL 过期（注入时钟）：成员记录失效、大厅消失', async () => {
  const a = await startNode({ displayName: '到期房主A' })
  const b = await startNode({ displayName: '到期朋友B' })
  try {
    const cr = await post(a.port, '/fishnet/api/lobby-create', {})
    const code = cr.json.lobby.code
    const jr = await post(b.port, '/ui/lobby-join', { code, host: `127.0.0.1:${a.port}` })
    assert.equal(jr.json.ok, true)
    const jb = b.lobby.joined.get(a.id)
    assert.ok(jb)

    // 拨快房主时钟 241 分钟（超过 TTL 上限也不会更久）
    a.clock.value += 241 * 60 * 1000
    // B 再用旧凭证调 A → 403 UNTRUSTED（成员记录已过期）
    const st = await signedGet(a.port, '/fishnet/peers', b.id, jb.myKey)
    assert.equal(st.status, 403)
    assert.equal(st.json.error, 'UNTRUSTED_PEER')
    // 房主侧成员表被 sweep 清空；hint 也 404
    assert.equal(a.lobby.members.size, 0)
    assert.equal((await get(a.port, '/fishnet/lobby/hint')).status, 404)

    // 拨快加入方时钟：本地 joined 记录同样蒸发
    b.clock.value += 241 * 60 * 1000
    const bs = await get(b.port, '/ui/lobby-status')
    assert.equal(bs.json.ok, false)
    assert.equal(b.lobby.joined.size, 0)

    // 磁盘仍然零残留
    assert.equal(a.trust.list().length, 0)
    assert.equal(b.trust.list().length, 0)
  } finally {
    a.close(); b.close()
  }
})

test('scopes 白名单：非法 scope 被剔除，收窄后的凭证 exec 永远 403', async () => {
  const a = await startNode({ displayName: '权限房主A' })
  const b = await startNode({ displayName: '权限朋友B' })
  try {
    // 请求里夹带 exec / file：白名单外的值全部剔除
    const cr = await post(a.port, '/fishnet/api/lobby-create', { scopes: ['status', 'exec', 'stream', 'admin'] })
    assert.equal(cr.json.ok, true)
    assert.deepEqual(cr.json.lobby.scopes, ['status', 'stream'])

    const code = cr.json.lobby.code
    const jr = await post(b.port, '/ui/lobby-join', { code, host: `127.0.0.1:${a.port}` })
    assert.equal(jr.json.ok, true)
    assert.deepEqual(jr.json.scopes, ['status', 'stream'])
    const jb = b.lobby.joined.get(a.id)

    // status 放行（在 scopes 里）；exec 不在 scopes 里 → 永远 403
    assert.equal((await signedGet(a.port, '/fishnet/peers', b.id, jb.myKey)).status, 200)
    const ex = await signedPost(a.port, '/fishnet/exec', b.id, jb.myKey, { cmd: 'id' })
    assert.equal(ex.status, 403)
    assert.equal(ex.json.error, 'SCOPE_DENIED')

    // 全非法 scopes 回退默认（status,http）
    const cr2 = await post(a.port, '/fishnet/api/lobby-create', { scopes: ['exec', 'fs'] })
    assert.deepEqual(cr2.json.lobby.scopes, ['status', 'http'])
  } finally {
    a.close(); b.close()
  }
})

test('join 限速：同来源 IP 每分钟 5 次，第 6 次 429', async () => {
  const a = await startNode({ displayName: '限速房主A' })
  try {
    const cr = await post(a.port, '/fishnet/api/lobby-create', {})
    assert.equal(cr.json.ok, true)
    for (let i = 0; i < 5; i += 1) {
      const r = await post(a.port, '/fishnet/lobby/join', { code: 'WRONGX', id: `joiner-${i}`, name: `j${i}`, key: makeKey() })
      assert.equal(r.status, 403, `第 ${i + 1} 次错码应是 code_mismatch`)
      assert.equal(r.json.error, 'code_mismatch')
    }
    const sixth = await post(a.port, '/fishnet/lobby/join', { code: 'WRONGX', id: 'joiner-6', name: 'j6', key: makeKey() })
    assert.equal(sixth.status, 429)
    assert.equal(sixth.json.error, 'rate_limited')
    // 即使码是对的也被限速挡下
    const real = await post(a.port, '/fishnet/lobby/join', { code: cr.json.lobby.code, id: 'joiner-ok', name: 'ok', key: makeKey() })
    assert.equal(real.status, 429)
  } finally {
    a.close()
  }
})

test('成员退场 / 重复 join 覆盖 / 房主不能加入别人的大厅', async () => {
  const a = await startNode({ displayName: '退场房主A' })
  const b = await startNode({ displayName: '退场朋友B' })
  try {
    const cr = await post(a.port, '/fishnet/api/lobby-create', {})
    const code = cr.json.lobby.code

    // B 加入后退场：房主成员表与本地 joined 都清掉
    const jr = await post(b.port, '/ui/lobby-join', { code, host: `127.0.0.1:${a.port}` })
    assert.equal(jr.json.ok, true)
    const key1 = b.lobby.joined.get(a.id).myKey
    const lv = await post(b.port, '/ui/lobby-leave', {})
    assert.equal(lv.json.ok, true)
    assert.equal(a.lobby.members.size, 0)
    assert.equal(b.lobby.joined.size, 0)

    // 重复 join 覆盖旧凭证：第二次的 key 生效、第一次的作废
    const jr2 = await post(b.port, '/ui/lobby-join', { code, host: `127.0.0.1:${a.port}` })
    assert.equal(jr2.json.ok, true)
    const key2 = b.lobby.joined.get(a.id).myKey
    assert.notEqual(key1, key2)
    assert.equal(a.lobby.members.size, 1)
    assert.equal((await signedGet(a.port, '/fishnet/peers', b.id, key2)).status, 200, '新凭证可用')
    assert.equal((await signedGet(a.port, '/fishnet/peers', b.id, key1)).status, 403, '旧凭证已作废')

    // 房主自己不能再加入别人的大厅
    const c = await startNode({ displayName: '另一房主C' })
    try {
      await post(c.port, '/fishnet/api/lobby-create', {})
      const selfJoin = await post(a.port, '/ui/lobby-join', { code: 'XXXXXX', host: `127.0.0.1:${c.port}` })
      assert.equal(selfJoin.json.ok, false)
      assert.match(selfJoin.json.error, /已是房主/)
      // C 的成员表不应有任何记录（A 根本没发 join）
      assert.equal(c.lobby.members.size, 0)
    } finally {
      c.close()
    }
  } finally {
    a.close(); b.close()
  }
})
