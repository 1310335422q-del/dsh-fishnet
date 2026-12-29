/**
 * 会话代理（session broker）单元测试：zt / lobby 全部注入 mock 替身，
 * 时钟可注入（过期能拨表），不依赖真实 ZeroTier。
 * 覆盖：建房 → 2 人认领自动激活 → 已激活后第 3 人即刻授权 + admit →
 * wait 长轮询激活即返回 → closeRoom 清理 → 过期房间拒绝 → 限速 429 →
 * 重名/同 key 去重 → reconcile 孤儿网络清理 → session/server.mjs 路由冒烟。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { createSessionBroker, BrokerError } from '../lib/session-broker.js'
import { CODE_ALPHABET } from '../lib/lobby.js'
import { createSessionApp } from '../session/server.mjs'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** mock ZeroTier：记录每次调用，网络/成员存内存，可手动塞「客户端已自行入网」的成员。 */
function mockZt() {
  const calls = { created: [], authorize: [], deauthorize: [], deleteNetwork: [] }
  const networks = new Map() // nwid → { name, members: Map(id → {authorized, ip}) }
  let seq = 0 // nwid 生成用独立计数：删网后不复用序号，避免撞码干扰断言
  return {
    calls,
    networks,
    async createNetwork({ name }) {
      const nwid = `net${String(++seq).padStart(4, '0')}`
      networks.set(nwid, { name, members: new Map() })
      calls.created.push(nwid)
      return { nwid }
    },
    async authorize(nwid, memberId) {
      calls.authorize.push([nwid, memberId])
      const net = networks.get(nwid)
      if (net) {
        const cur = net.members.get(memberId) || {}
        net.members.set(memberId, { authorized: true, ip: cur.ip || `10.147.17.${net.members.size + 10}` })
      }
    },
    async deauthorize(nwid, memberId) { calls.deauthorize.push([nwid, memberId]) },
    async deleteNetwork(nwid) { calls.deleteNetwork.push(nwid); networks.delete(nwid) },
    async listMembers(nwid) {
      const net = networks.get(nwid)
      return net ? [...net.members.entries()].map(([id, m]) => ({ id, authorized: !!m.authorized, ip: m.ip || null })) : []
    },
  }
}

/** mock lobby 工厂：每个房间一个大厅实例，记录 create/close/admit 调用。 */
function mockLobbyFactory() {
  const created = []
  const admitted = []
  const closed = []
  const factory = () => {
    let snap = null
    const members = new Map()
    const lb = {
      async create({ name, ttlMin, scopes }) {
        snap = { code: `LB${created.length + 1}`, name, scopes, expiresAt: Date.now() + ttlMin * 60000 }
        created.push({ name, ttlMin, scopes, snap })
        return snap
      },
      admit({ id, name, key, scopes, expiresAt }) {
        admitted.push({ id, name })
        members.set(id, { name, key })
        return {
          ok: true, id: 'host-id', name: snap?.name || '', key: `mykey-${id}`,
          peerKey: key, scopes: [...(scopes || [])], expiresAt,
          members: [...members.keys()].map((mid) => ({ id: mid, name: members.get(mid).name })),
        }
      },
      async close() { closed.push(snap?.code || null); const had = snap; snap = null; return had ? members.size : null },
      snapshot: () => snap,
      members,
    }
    return lb
  }
  factory.created = created
  factory.admitted = admitted
  factory.closed = closed
  return factory
}

/** 组装一个被测 broker（mock 依赖 + 可注入时钟 + 独立台账文件）。 */
function makeBroker({ storeFile } = {}) {
  const zt = mockZt()
  const lobby = mockLobbyFactory()
  const clock = { value: 1_700_000_000_000 }
  const ops = []
  const audit = { write: (e) => ops.push(e.op) }
  const broker = createSessionBroker({
    zt,
    lobby,
    selfInfo: () => ({ id: 'host-id', name: '会话主机' }),
    audit,
    logger: null,
    storeFile: storeFile ?? path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'fishnet-session-')), 'rooms.jsonl'),
    adminToken: 'T'.repeat(32),
    now: () => clock.value,
  })
  return { broker, zt, lobby, clock, ops }
}

const claim = (broker, args) => broker.claim({ ip: '9.9.9.9', ...args })
const expectErr = async (fn, status, code) => {
  await assert.rejects(fn, (err) => err instanceof BrokerError && err.status === status && err.code === code)
}

test('建房 → 2 人认领自动激活：ZT 全员授权、fishnet 大厅创建、凭证下发、IP 可查', async () => {
  const { broker, zt, lobby, ops } = makeBroker()
  const room = await broker.createRoom({ name: '周五联机', ttlMin: 60 })
  assert.match(room.roomCode, new RegExp(`^[${CODE_ALPHABET}]{6}$`))
  assert.ok(room.ztNwid)
  assert.equal(zt.calls.created.length, 1)
  assert.deepEqual(room.scopes, ['status', 'http'])

  // 第 1 人：未激活，无凭证
  const a = await claim(broker, { roomCode: room.roomCode, name: 'Alice', publicKey: 'pub-a', ztMemberId: 'aaaaaaaaaa' })
  assert.equal(a.activated, false)
  assert.equal(a.memberCount, 1)
  assert.equal(a.credentials, null)
  assert.ok(a.seatId)

  // 第 2 人：凑满 2 人 → 自动激活
  const b = await claim(broker, { roomCode: room.roomCode, name: 'Bob', publicKey: 'pub-b', ztMemberId: 'bbbbbbbbbb' })
  assert.equal(b.activated, true)
  assert.equal(b.memberCount, 2)
  assert.equal(b.credentials.id, 'host-id')
  assert.equal(b.credentials.name, '会话主机')
  assert.ok(b.credentials.key, '激活后应有大厅签名密钥')
  assert.ok(b.credentials.expiresAt > 0)

  // ZT：两个成员都被 authorize（各一次）
  assert.deepEqual(zt.calls.authorize, [[room.ztNwid, 'aaaaaaaaaa'], [room.ztNwid, 'bbbbbbbbbb']])
  // fishnet 大厅：恰好创建一次，名字与 scopes 透传
  assert.equal(lobby.created.length, 1)
  assert.equal(lobby.created[0].name, '周五联机')
  assert.deepEqual(lobby.created[0].scopes, ['status', 'http'])
  // 审计与台账
  assert.ok(ops.includes('session-create') && ops.includes('session-claim') && ops.includes('session-activate'))

  // admin 状态：能看到 ZT 分配的 IP 与全部字段
  const st = await broker.roomStatus(room.roomCode, 'T'.repeat(32))
  assert.equal(st.activated, true)
  assert.equal(st.memberCount, 2)
  assert.equal(st.ztNwid, room.ztNwid)
  const ipA = st.members.find((m) => m.name === 'Alice').ip
  const ipB = st.members.find((m) => m.name === 'Bob').ip
  assert.match(ipA, /^10\.147\.17\./)
  assert.match(ipB, /^10\.147\.17\./)
  assert.notEqual(ipA, ipB)

  // 公开视角：无 admin 字段，但 IP 仍然公开给已激活成员
  const pub = await broker.roomStatus(room.roomCode)
  assert.equal(pub.activated, true)
  assert.equal(pub.ztNwid, undefined)
  assert.ok(pub.members.every((m) => m.seatId === undefined))
})

test('已激活后第 3 人 join：即刻 authorize + admit 进既有大厅（不再新建）', async () => {
  const { broker, zt, lobby } = makeBroker()
  const room = await broker.createRoom({})
  await claim(broker, { roomCode: room.roomCode, name: 'A', publicKey: 'pa', ztMemberId: '1111111111' })
  await claim(broker, { roomCode: room.roomCode, name: 'B', publicKey: 'pb', ztMemberId: '2222222222' })
  const c = await claim(broker, { roomCode: room.roomCode, name: 'C', publicKey: 'pc', ztMemberId: '3333333333' })
  assert.equal(c.activated, true)
  assert.equal(c.memberCount, 3)
  assert.ok(c.credentials.key)
  // 第 3 人即刻被 authorize
  assert.ok(zt.calls.authorize.some(([nwid, id]) => nwid === room.ztNwid && id === '3333333333'))
  // 大厅不新建；C 被 admit 进既有大厅
  assert.equal(lobby.created.length, 1)
  assert.equal(lobby.admitted.length, 3)
  assert.ok(lobby.admitted.some((x) => x.name === 'C'))
})

test('wait 长轮询：激活即唤醒返回新版本；带 seatId 拿到自己的凭证；无变化超时返回 null', async () => {
  const { broker } = makeBroker()
  const room = await broker.createRoom({})
  const a = await claim(broker, { roomCode: room.roomCode, name: 'A', publicKey: 'pa' })
  assert.equal(a.version, 2)

  // A 挂起长轮询（sinceVersion=2），B 认领触发激活 → 立即被唤醒
  let woken = false
  const p = broker.wait({ roomCode: room.roomCode, sinceVersion: 2, timeoutMs: 3000, ip: '8.8.8.8' })
    .then((r) => { woken = true; return r })
  await sleep(80)
  assert.equal(woken, false, '激活前不应被唤醒')
  const b = await claim(broker, { roomCode: room.roomCode, name: 'B', publicKey: 'pb', ip: '8.8.8.9' })
  const w = await p
  assert.equal(w.activated, true)
  assert.equal(w.version, 3)
  assert.deepEqual(w.members.map((m) => m.name).sort(), ['A', 'B'])

  // 带 seatId 的 wait：立即返回且 me.credentials 有大厅凭证
  const me = await broker.wait({ roomCode: room.roomCode, seatId: a.seatId, sinceVersion: 0, timeoutMs: 1000 })
  assert.equal(me.me.seatId, a.seatId)
  assert.ok(me.me.credentials.key)
  assert.equal(me.me.credentials.id, 'host-id')

  // 无变化 → 超时返回 null（server 层映射 204）
  const st = await broker.roomStatus(room.roomCode)
  const quiet = await broker.wait({ roomCode: room.roomCode, sinceVersion: st.version, timeoutMs: 100 })
  assert.equal(quiet, null)
})

test('closeRoom 清理：大厅散场 + ZT 删网 + 活跃表移除 + wait 收到 gone', async () => {
  const { broker, zt, lobby, ops } = makeBroker()
  const room = await broker.createRoom({})
  await claim(broker, { roomCode: room.roomCode, name: 'A', publicKey: 'pa' })
  const b = await claim(broker, { roomCode: room.roomCode, name: 'B', publicKey: 'pb' })
  const st = await broker.roomStatus(room.roomCode)

  // 挂起一个长轮询：close 后应立即收到 gone
  const p = broker.wait({ roomCode: room.roomCode, seatId: b.seatId, sinceVersion: st.version, timeoutMs: 3000, ip: '7.7.7.7' })
  await sleep(60)
  const closed = await broker.closeRoom(room.roomCode, { byAdmin: true })
  assert.equal(closed.ok, true)
  assert.equal(closed.memberCount, 2)
  const w = await p
  assert.equal(w.gone, true)

  // 清理动作：大厅 close、ZT 网络删除、房间不可再查/认领
  assert.equal(lobby.closed.length, 1)
  assert.deepEqual(zt.calls.deleteNetwork, [room.ztNwid])
  await expectErr(() => claim(broker, { roomCode: room.roomCode, name: 'X', publicKey: 'px' }), 404, 'room_not_found')
  await expectErr(() => broker.roomStatus(room.roomCode), 404, 'room_not_found')
  assert.ok(ops.includes('session-close'))
})

test('过期房间拒绝 room_expired；激活后不受 join 窗口约束', async () => {
  const { broker, clock } = makeBroker()
  const room = await broker.createRoom({ ttlMin: 60 })
  // 窗口过了还没凑满 → 过期
  clock.value += 61 * 60 * 1000
  await expectErr(() => claim(broker, { roomCode: room.roomCode, name: 'Late', publicKey: 'pl' }), 410, 'room_expired')
  const st = await broker.roomStatus(room.roomCode)
  assert.equal(st.expired, true)

  // 对照组：激活后的房间拨表很久也不散（持久运行到 close）
  const { broker: b2, clock: c2 } = makeBroker()
  const r2 = await b2.createRoom({ ttlMin: 60 })
  await claim(b2, { roomCode: r2.roomCode, name: 'A', publicKey: 'pa', ip: '6.6.6.1' })
  await claim(b2, { roomCode: r2.roomCode, name: 'B', publicKey: 'pb', ip: '6.6.6.2' })
  c2.value += 400 * 24 * 3600 * 1000
  const c = await claim(b2, { roomCode: r2.roomCode, name: 'C', publicKey: 'pc', ip: '6.6.6.3' })
  assert.equal(c.activated, true)
})

test('限速：房间码错误每 IP 5 次/分；claim/wait 每 IP 30 次/分', async () => {
  const { broker } = makeBroker()
  for (let i = 0; i < 5; i += 1) {
    await expectErr(() => broker.claim({ roomCode: 'ZZZZZZ', name: `j${i}`, publicKey: `p${i}`, ip: '10.0.0.1' }), 404, 'room_not_found')
  }
  await expectErr(() => broker.claim({ roomCode: 'ZZZZZZ', name: 'j6', publicKey: 'p6', ip: '10.0.0.1' }), 429, 'rate_limited')

  // wait 限速：同一 IP 第 31 次 429
  for (let i = 0; i < 30; i += 1) {
    await broker.wait({ roomCode: 'AAAAAA', sinceVersion: 0, timeoutMs: 50, ip: '10.0.0.2' })
  }
  await expectErr(() => broker.wait({ roomCode: 'AAAAAA', sinceVersion: 0, timeoutMs: 50, ip: '10.0.0.2' }), 429, 'rate_limited')
})

test('重名 / 同 publicKey 去重：重复 claim 返回原席位，不新增成员', async () => {
  const { broker, zt } = makeBroker()
  const room = await broker.createRoom({})
  const a1 = await claim(broker, { roomCode: room.roomCode, name: 'Alice', publicKey: 'p1', ztMemberId: '1111111111' })
  const a2 = await claim(broker, { roomCode: room.roomCode, name: 'Alice', publicKey: 'p2' })
  const a3 = await claim(broker, { roomCode: room.roomCode, name: 'Bobby', publicKey: 'p1' })
  assert.equal(a2.seatId, a1.seatId)
  assert.equal(a3.seatId, a1.seatId)
  const st = await broker.roomStatus(room.roomCode)
  assert.equal(st.memberCount, 1)
  // 没凑满 2 人：不应激活、不应 authorize
  assert.equal(st.activated, false)
  assert.equal(zt.calls.authorize.length, 0)
})

test('活跃房间上限 8 个，第 9 个 503 too_many_rooms', async () => {
  const { broker } = makeBroker()
  for (let i = 0; i < 8; i += 1) await broker.createRoom({})
  await expectErr(() => broker.createRoom({}), 503, 'too_many_rooms')
})

test('reconcile：重启后清理孤儿 ZT 网络（已正常 close 的不清理）', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fishnet-session-'))
  const storeFile = path.join(dir, 'rooms.jsonl')
  const first = makeBroker({ storeFile })
  const r1 = await first.broker.createRoom({ name: '正常收摊' })
  await claim(first.broker, { roomCode: r1.roomCode, name: 'A', publicKey: 'pa' })
  await claim(first.broker, { roomCode: r1.roomCode, name: 'B', publicKey: 'pb' })
  await first.broker.closeRoom(r1.roomCode, {})
  const r2 = await first.broker.createRoom({ name: '进程崩了' })
  await claim(first.broker, { roomCode: r2.roomCode, name: 'A', publicKey: 'pa' })
  await claim(first.broker, { roomCode: r2.roomCode, name: 'B', publicKey: 'pb' })
  // 模拟崩溃：r2 没走 closeRoom，台账最后一条是 activate

  // 重启：全新 broker + 全新 zt（网络的真身在前一个进程的 ZT 里）
  const second = makeBroker({ storeFile })
  const out = await second.broker.reconcile()
  assert.deepEqual(out.deleted, [r2.ztNwid], '孤儿网络应被删除')
  assert.ok(!out.deleted.includes(r1.ztNwid), '已正常 close 的网络不再清理')
  assert.equal(second.zt.calls.deleteNetwork.length, 1)
  // 清理动作本身写回台账，二次 reconcile 幂等
  const again = await second.broker.reconcile()
  assert.deepEqual(again.deleted, [])
})

test('session/server.mjs 路由冒烟：admin 门控、claim/wait/status/close/admin 表', async () => {
  const { broker } = makeBroker()
  const adminToken = 'S'.repeat(32)
  const app = createSessionApp({ broker, adminToken, logger: null })
  const server = http.createServer((req, res) => app.handler(req, res))
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const port = server.address().port
  const call = async (method, p, body, headers = {}) => {
    const r = await fetch(`http://127.0.0.1:${port}${p}`, {
      method, headers: { 'content-type': 'application/json', ...headers },
      body: body ? JSON.stringify(body) : undefined,
    })
    const text = await r.text()
    let json = null
    try { json = text ? JSON.parse(text) : null } catch { /* 非 JSON */ }
    return { status: r.status, json }
  }
  const admin = { authorization: `Bearer ${adminToken}` }
  try {
    // healthz
    assert.equal((await call('GET', '/healthz')).status, 200)
    // admin 门控：无令牌 403，有令牌 200
    assert.equal((await call('POST', '/v1/session/room', {})).status, 403)
    const room = await call('POST', '/v1/session/room', { name: '冒烟房', ttlMin: 60 }, admin)
    assert.equal(room.status, 200)
    assert.match(room.json.roomCode, /^[A-Z0-9]{6}$/)
    // claim 公开路由
    const cl = await call('POST', '/v1/session/claim', { code: room.json.roomCode, name: 'Win1', publicKey: 'pub-w1' })
    assert.equal(cl.status, 200)
    assert.equal(cl.json.ok, true)
    assert.equal(cl.json.activated, false)
    // wait 无变化 → 204；房间不存在 → 410
    const w204 = await call('GET', `/v1/session/wait?code=${room.json.roomCode}&sinceVersion=${cl.json.version}&timeoutMs=100`)
    assert.equal(w204.status, 204)
    const w410 = await call('GET', '/v1/session/wait?code=ZZZZZZ&timeoutMs=50')
    assert.equal(w410.status, 410)
    // status
    const st = await call('GET', `/v1/session/status?code=${room.json.roomCode}`)
    assert.equal(st.status, 200)
    assert.equal(st.json.memberCount, 1)
    // close：无令牌 403，有令牌散场
    assert.equal((await call('POST', '/v1/session/close', { code: room.json.roomCode })).status, 403)
    const closeRes = await call('POST', '/v1/session/close', { code: room.json.roomCode }, admin)
    assert.equal(closeRes.status, 200)
    assert.equal(closeRes.json.ok, true)
    // admin/rooms
    const rooms = await call('GET', '/v1/session/admin/rooms', null, admin)
    assert.equal(rooms.status, 200)
    assert.equal(rooms.json.ok, true)
    // 未知路由 404
    assert.equal((await call('GET', '/v1/nope')).status, 404)
  } finally {
    server.close()
  }
})

test('常设大厅：无码自动创建，单人保留 10 分钟；第 2 人起激活并持久，晚到者直接加入', async () => {
  const { broker, zt, lobby, clock } = makeBroker()
  // 不传房间码：自动进入（按需创建）服务器的常设大厅
  const a = await claim(broker, { name: 'Alice', publicKey: 'home-pa', ztMemberId: 'aaaaaaaaaa' })
  assert.equal(a.ok, true)
  assert.match(a.roomCode, /^[A-Z0-9]{6}$/)
  const homeCode = a.roomCode
  assert.equal(a.activated, false)
  const st1 = await broker.roomStatus(homeCode, 'T'.repeat(32))
  assert.equal(st1.home, true)
  assert.equal(st1.expiresAt, clock.value + 10 * 60000, '单人只保留 10 分钟')

  // 第二个人用同一个包（无码）连接 → 进入同一个常设大厅并激活
  const b = await claim(broker, { name: 'Bob', publicKey: 'home-pb', ztMemberId: 'bbbbbbbbbb' })
  assert.equal(b.roomCode, homeCode)
  assert.equal(b.activated, true)
  assert.equal(b.memberCount, 2)
  assert.equal(zt.calls.created.length, 1, '整个服务器只有一个常设大厅网络')
  assert.equal(lobby.created.length, 1)

  // 2 人以上：不再计时，过 2 小时仍有效
  const st2 = await broker.roomStatus(homeCode)
  assert.equal(st2.expiresAt, 0)
  clock.value += 2 * 3600 * 1000
  const st3 = await broker.roomStatus(homeCode)
  assert.equal(st3.ok, true)
  assert.equal(st3.activated, true)
  assert.equal(st3.memberCount, 2)

  // 第三个人随时（窗口内）连接 → 直接进这个既有大厅，不新建网络/大厅
  const c = await claim(broker, { name: 'Carol', publicKey: 'home-pc', ztMemberId: 'cccccccccc' })
  assert.equal(c.roomCode, homeCode)
  assert.equal(c.activated, true)
  assert.equal(c.memberCount, 3)
  assert.equal(zt.calls.created.length, 1)
  assert.equal(lobby.created.length, 1)
})

test('常设大厅：单人 10 分钟到期自动散场（删 ZT 网），之后再来开新的常设大厅', async () => {
  const { broker, zt, clock } = makeBroker()
  const a = await claim(broker, { name: 'Alice', publicKey: 'solo-pa', ztMemberId: 'aaaaaaaaaa' })
  const oldCode = a.roomCode
  clock.value += 10 * 60000 + 1000
  const gone = await broker.wait({ roomCode: oldCode, sinceVersion: 0, timeoutMs: 100, ip: '3.3.3.3' })
  assert.equal(gone?.gone, true)
  assert.equal(gone.reason, 'room_expired')
  await sleep(30)
  assert.ok(zt.calls.deleteNetwork.includes(a.ztNwid), '过期常设大厅应删掉 ZT 网络')
  const st = await (async () => { try { return await broker.roomStatus(oldCode) } catch (e) { return e } })()
  assert.equal(st?.status ?? 404, 404)
  // 下一个人连进来（无码）→ 创建新的常设大厅
  const b = await claim(broker, { name: 'Bob', publicKey: 'solo-pb', ztMemberId: 'bbbbbbbbbb' })
  assert.notEqual(b.roomCode, oldCode)
  assert.equal(b.activated, false)
})

test('常设大厅：激活后只剩 1 人 → 重新计 10 分钟；补人回来恢复持久；全离开立即散场', async () => {
  const { broker, zt, lobby, clock } = makeBroker()
  const a = await claim(broker, { name: 'Alice', publicKey: 'g-pa', ztMemberId: 'aaaaaaaaaa' })
  const b = await claim(broker, { name: 'Bob', publicKey: 'g-pb', ztMemberId: 'bbbbbbbbbb' })
  const code = a.roomCode
  assert.equal(b.activated, true)

  // 一人离开 → 剩 1 人，进入 10 分钟保留
  const lv = await broker.leave({ roomCode: code, seatId: b.seatId, key: 'g-pb', ip: '4.4.4.4' })
  assert.equal(lv.ok, true)
  assert.equal(lv.memberCount, 1)
  const st = await broker.roomStatus(code, 'T'.repeat(32))
  assert.equal(st.expiresAt, clock.value + 10 * 60000)

  // 保留期内又来人 → 回到 2 人，恢复持久
  const c = await claim(broker, { name: 'Carol', publicKey: 'g-pc', ztMemberId: 'cccccccccc' })
  assert.equal(c.roomCode, code)
  assert.equal(c.memberCount, 2)
  const st2 = await broker.roomStatus(code)
  assert.equal(st2.expiresAt, 0)

  // 再降到 1 人后拖过 10 分钟 → 自动散场
  await broker.leave({ roomCode: code, seatId: c.seatId, key: 'g-pc', ip: '4.4.4.5' })
  clock.value += 10 * 60000 + 1000
  const gone = await broker.wait({ roomCode: code, sinceVersion: 0, timeoutMs: 100, ip: '4.4.4.6' })
  assert.equal(gone?.gone, true)
  await sleep(30)
  assert.ok(zt.calls.deleteNetwork.includes(a.ztNwid))
  assert.ok(lobby.closed.length >= 1)

  // 全新一轮：2 人后全部退出 → 立即散场
  const d = await claim(broker, { name: 'Dave', publicKey: 'g-pd', ztMemberId: 'dddddddddd' })
  const e = await claim(broker, { name: 'Eve', publicKey: 'g-pe', ztMemberId: 'eeeeeeeeee' })
  await broker.leave({ roomCode: d.roomCode, seatId: d.seatId, key: 'g-pd', ip: '4.4.4.7' })
  await broker.leave({ roomCode: d.roomCode, seatId: e.seatId, key: 'g-pe', ip: '4.4.4.8' })
  await assert.rejects(() => broker.roomStatus(d.roomCode), (err) => err.status === 404)
})
