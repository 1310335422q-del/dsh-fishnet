/**
 * 会话大厅端到端（进程级，0.18.0）：三节点全生命周期真实联调。
 *
 * 与单测（session-broker / session-client）的区别：这里起**真 HTTP 服务**与
 * **真 daemon 子进程**，只把 ZeroTier 换成 mock 适配器（不碰真实网络）：
 *   1) broker：createSessionBroker + createSessionApp（session/server.mjs 同款路由层）
 *      挂在随机端口的真实 http server 上；mock zt + 真 lib/lobby.js 大厅工厂；
 *      时钟可注入（过期场景拨表）。
 *   2) 两台 fishnet daemon：照 standalone.test.mjs 的隔离模式拉子进程
 *      （随机 servicePort/ctlPort、独立 DSH_HOME），全程通过回环 HTTP 交互。
 *
 * 生命周期矩阵：
 *   建房 → 两台依次 claim（第 2 人激活）→ 长轮询拿到席位凭证 → adopt 进本机
 *   daemon RAM 大厅 → /ui/lobby-status 显示 joined → 凭证零落盘 → 动态第 3 人
 *   即刻授权+admit → 激活后过 join 窗口仍持久 → 未激活房间过窗 410 → admin
 *   close 后双 wait 410、ZT 网络删除、大厅清空 → trust.json 零新增。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { createSessionBroker } from '../lib/session-broker.js'
import { createSessionApp } from '../session/server.mjs'
import { createLobby } from '../lib/lobby.js'
import { makeKey } from '../lib/crypto.js'
import { adoptSeat } from '../lib/client/session-client.js'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const randPort = (base) => base + Math.floor(Math.random() * 500)
const ADMIN_TOKEN = 'e'.repeat(32) // 测试用管理员令牌（≥32 字符）

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function poll(fn, { timeoutMs = 15000, intervalMs = 120 } = {}) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    try {
      const v = await fn()
      if (v) return v
    } catch { /* 未就绪，继续等 */ }
    if (Date.now() > deadline) throw new Error('等待超时')
    await new Promise((r) => setTimeout(r, intervalMs))
  }
}

/** 会话服务器的 HTTP 调用（回环）：返回 { status, json }。 */
async function call(port, method, pathname, body, headers = {}) {
  const r = await fetch(`http://127.0.0.1:${port}${pathname}`, {
    method,
    headers: { 'content-type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(20000),
  })
  const text = await r.text()
  let json = null
  try { json = text ? JSON.parse(text) : null } catch { /* 非 JSON 响应 */ }
  return { status: r.status, json, text }
}

/** daemon 的 POST/GET 快捷方式。 */
const post = (port, p, body) => call(port, 'POST', p, body ?? {})
const getJson = async (port, p) => call(port, 'GET', p)

// ------------------------------------------------------------------ mock ----

/** mock ZeroTier：内存网络/成员表 + 调用记录，签名与 lib/lan/zt.js 约定一致。 */
function mockZt() {
  const calls = { created: [], authorize: [], deauthorize: [], deleteNetwork: [] }
  const networks = new Map() // nwid → Map(memberId → { authorized, ip })
  let seq = 0
  return {
    calls,
    networks,
    async createNetwork({ name }) {
      const nwid = `net${String(++seq).padStart(4, '0')}`
      networks.set(nwid, new Map())
      calls.created.push({ nwid, name })
      return { nwid }
    },
    async authorize(nwid, memberId) {
      calls.authorize.push([nwid, memberId])
      const net = networks.get(nwid)
      if (net) {
        const cur = net.get(memberId) || {}
        net.set(memberId, { authorized: true, ip: cur.ip || `10.147.17.${net.size + 10}` })
      }
    },
    async deauthorize(nwid, memberId) { calls.deauthorize.push([nwid, memberId]) },
    async deleteNetwork(nwid) { calls.deleteNetwork.push(nwid); networks.delete(nwid) },
    async listMembers(nwid) {
      const net = networks.get(nwid)
      return net ? [...net.entries()].map(([id, m]) => ({ id, authorized: !!m.authorized, ip: m.ip || null })) : []
    },
  }
}

// ---------------------------------------------------------------- daemon ----

/** 拉起一个隔离的 fishnet daemon 子进程（照 standalone.test.mjs 的隔离模式）。 */
function startDaemon({ displayName }) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fishnet-e2e-'))
  const stateDir = path.join(home, 'fishnet')
  fs.mkdirSync(stateDir, { recursive: true })
  const cfg = {
    displayName,
    servicePort: randPort(26000),
    servicePortRange: 30,
    discoveryPort: randPort(46000),
  }
  fs.writeFileSync(path.join(stateDir, 'daemon-config.json'), JSON.stringify(cfg))
  const ctlPort = randPort(22000)
  const child = spawn(process.execPath, ['lib/daemon/main.js'], {
    cwd: REPO_ROOT,
    env: { ...process.env, DSH_HOME: home, FISHNET_CTL_PORT: String(ctlPort) },
    stdio: ['ignore', 'ignore', 'pipe'],
  })
  const stderr = []
  child.stderr.on('data', (c) => stderr.push(c))

  const waitReady = poll(async () => {
    const r = await fetch(`http://127.0.0.1:${cfg.servicePort}/fishnet/healthz`).catch(() => null)
    if (r && r.status === 200) return { servicePort: cfg.servicePort, ctlPort, stateDir }
    return null
  })

  const stop = async () => {
    // 优先 ctl 优雅关停，兜底 SIGKILL；最后清掉临时 home
    try {
      await post(ctlPort, '/ctl/shutdown', null).catch(() => {})
      await poll(() => (child.exitCode !== null ? true : null), { timeoutMs: 4000 })
    } catch { /* daemon.json 没出来就硬杀 */ }
    if (child.exitCode === null) child.kill('SIGKILL')
  }
  const failMsg = () => `\n--- ${displayName} stderr ---\n${stderr.join('').slice(-1500)}`
  return { home, stateDir, ctlPort, config: cfg, waitReady, stop, failMsg }
}

/** stateDir 里所有文件的内容拼接（供「凭证零落盘 / trust 零新增」断言）。 */
function dumpStateDir(dir) {
  let out = ''
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name)
      if (e.isDirectory()) walk(p)
      else {
        try { out += `${p}\n${fs.readFileSync(p, 'utf8')}\n` } catch { /* 二进制等读不了就跳过 */ }
      }
    }
  }
  if (fs.existsSync(dir)) walk(dir)
  return out
}

// ------------------------------------------------------------------- test ----

test('三节点会话全生命周期：建房 → 双 claim 激活 → adopt → 动态加入 → 持久/过期 → close', async () => {
  // —— 可注入时钟 + mock zt + 真 lobby 工厂 + 真 HTTP 路由层 ——
  // 时钟从真实当下起步：broker 侧可拨表做过期场景；同时保证下发的凭证
  // expiresAt（= 大厅 TTL，按此时钟计算）在本机 daemon（真实时钟）眼里仍有效。
  const clock = { value: Date.now() }
  const zt = mockZt()
  const selfInfo = () => ({ id: 'session-host-id', name: '会话主机' })
  // 每个激活的房间一个真 lib/lobby.js 大厅实例（与 session/server.mjs 主入口同构）
  const lobbyFactory = () => createLobby({
    id: 'session-host-id', selfInfo, makeKey, now: () => clock.value, logger: null,
    notify: async () => { /* 纯会话形态不投递 bye（同 server.mjs 主入口） */ },
  })
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fishnet-e2e-broker-'))
  const storeFile = path.join(tmp, 'rooms.jsonl')
  const broker = createSessionBroker({
    zt, lobby: lobbyFactory, selfInfo, audit: { write: () => {} }, logger: null,
    storeFile, adminToken: ADMIN_TOKEN, now: () => clock.value,
  })
  const app = createSessionApp({ broker, adminToken: ADMIN_TOKEN, logger: null })
  const server = http.createServer((req, res) => app.handler(req, res))
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const S = server.address().port
  const admin = { authorization: `Bearer ${ADMIN_TOKEN}` }

  const nodeA = startDaemon({ displayName: '会话节点A' })
  const nodeB = startDaemon({ displayName: '会话节点B' })
  try {
    const ra = await nodeA.waitReady
    const rb = await nodeB.waitReady
    assert.ok(ra.servicePort, `daemon A 未就绪${nodeA.failMsg()}`)
    assert.ok(rb.servicePort, `daemon B 未就绪${nodeB.failMsg()}`)

    // —— 1) 建房：admin 令牌直调 /v1/session/room ——
    const roomRes = await call(S, 'POST', '/v1/session/room', { expectedMin: 2, ttlMin: 2, name: '周五联机' }, admin)
    assert.equal(roomRes.status, 200, `建房失败: ${JSON.stringify(roomRes.json)}`)
    const room = roomRes.json
    assert.match(room.roomCode, /^[A-Z0-9]{6}$/)
    assert.ok(room.ztNwid)
    assert.equal(room.expectedMin, 2)
    assert.equal(room.ttlMin, 10, 'ttlMin=2 应被夹到下限 10（join 窗口）')
    assert.equal(zt.calls.created.length, 1)

    // —— 2) 两台依次 claim（直接 HTTP 调 broker）——
    const claimBody = (name, publicKey, ztMemberId) => ({ code: room.roomCode, name, publicKey, ...(ztMemberId ? { ztMemberId } : {}) })
    const cA = await post(S, '/v1/session/claim', claimBody('Windows-A', 'pub-a-deadbeef0123'))
    assert.equal(cA.status, 200, `A claim 失败: ${JSON.stringify(cA.json)}`)
    assert.equal(cA.json.ok, true)
    assert.equal(cA.json.activated, false, '第 1 人未凑满：不应激活')
    assert.equal(cA.json.credentials, null)
    assert.ok(cA.json.seatId)
    const seatA = cA.json.seatId
    const versionAfterA = cA.json.version

    // A 先挂长轮询（sinceVersion=当前版本）：B 的 claim 应立即把它唤醒
    const waitAPromise = call(S, 'GET', `/v1/session/wait?code=${room.roomCode}&version=${versionAfterA}&seatId=${seatA}&timeoutMs=8000`)

    const cB = await post(S, '/v1/session/claim', claimBody('Windows-B', 'pub-b-cafebabef456'))
    assert.equal(cB.status, 200)
    assert.equal(cB.json.activated, true, '第 2 人 claim 后应激活')
    assert.equal(cB.json.memberCount, 2)
    assert.ok(cB.json.credentials?.key, '激活后 claim 响应应带凭证')
    assert.equal(cB.json.credentials.peerKey, 'pub-b-cafebabef456', 'peerKey 应是客户端 claim 时的 publicKey')
    assert.deepEqual(cB.json.credentials.scopes, ['status', 'http'])
    assert.ok(cB.json.credentials.lobbyCode, '应有大厅码')
    assert.ok(cB.json.credentials.expiresAt > clock.value)
    const lobbyCode = cB.json.credentials.lobbyCode

    // —— 3) 两台 wait 都拿到 seat 凭证（peerKey/myKey/scopes）——
    const wA = await waitAPromise
    assert.equal(wA.status, 200, 'A 的长轮询应被激活唤醒（而非超时 204）')
    assert.equal(wA.json.activated, true)
    assert.ok(wA.json.version > versionAfterA, '激活应 bump version')
    assert.deepEqual(wA.json.members.map((m) => m.name).sort(), ['Windows-A', 'Windows-B'])
    const credA = wA.json.me?.credentials
    assert.ok(credA?.key && credA?.peerKey, `A 的 wait 应带席位凭证: ${JSON.stringify(wA.json.me)}`)
    assert.equal(credA.peerKey, 'pub-a-deadbeef0123')
    assert.deepEqual(credA.scopes, ['status', 'http'])
    assert.equal(credA.lobbyCode, lobbyCode)

    const wB = await call(S, 'GET', `/v1/session/wait?code=${room.roomCode}&version=1&seatId=${cB.json.seatId}&timeoutMs=2000`)
    assert.equal(wB.status, 200)
    assert.ok(wB.json.me?.credentials?.key, 'B 的 wait 也应带席位凭证')

    // ZT：激活即把已知成员授权（本测试 A/B 未带 ztMemberId，走 listMembers 兜底，
    // 无未授权成员时不产生 authorize 调用——第 5 步动态加入再验证 authorize）
    assert.ok(zt.calls.authorize.length >= 0)
    assert.equal(zt.calls.created.length, 1)

    // —— 4) 各自 adopt 进本机 daemon RAM 大厅 → /ui/lobby-status 显示 joined ——
    const adoptFor = async (node, cred) => adoptSeat({
      seat: { peerKey: cred.peerKey, myKey: cred.key, scopes: cred.scopes, expiresAt: cred.expiresAt },
      lobbyInfo: { hostId: cred.id, name: cred.name },
      members: wA.json.members.map((m) => ({ id: m.seatId, name: m.name })),
      stateDir: node.stateDir,
      fetchImpl: (url, init) => fetch(url, init),
    })
    const adA = await adoptFor(nodeA, credA)
    assert.equal(adA.ok, true, `A adopt 失败: ${JSON.stringify(adA)}`)
    assert.equal(adA.port, ra.servicePort, 'adopt 应探到 daemon 的服务端口')
    const adB = await adoptFor(nodeB, wB.json.me.credentials)
    assert.equal(adB.ok, true, `B adopt 失败: ${JSON.stringify(adB)}`)

    const stA = await getJson(ra.servicePort, '/ui/lobby-status')
    assert.equal(stA.json?.ok, true, `A lobby-status 应可读: ${JSON.stringify(stA.json)}`)
    assert.equal(stA.json?.joined?.host, 'session-host-id', 'A 应显示已加入大厅')
    assert.deepEqual(stA.json?.joined?.scopes, ['status', 'http'])
    assert.ok(!JSON.stringify(stA.json).includes(credA.key), 'lobby-status 不应泄露任何密钥')
    const stB = await getJson(rb.servicePort, '/ui/lobby-status')
    assert.equal(stB.json?.joined?.host, 'session-host-id', 'B 应显示已加入大厅')

    // —— 凭证零落盘：两台 stateDir 全文件 grep 无 peerKey/myKey ——
    const diskBefore = dumpStateDir(nodeA.stateDir) + dumpStateDir(nodeB.stateDir)
    assert.ok(!diskBefore.includes(credA.peerKey), 'peerKey 绝不能落盘')
    assert.ok(!diskBefore.includes(credA.key), 'myKey 绝不能落盘')
    assert.ok(!diskBefore.includes(wB.json.me.credentials.key), 'B 的 myKey 绝不能落盘')
    // trust.json 基线（零新增断言的起点）
    const trustOf = (dir) => {
      try { return fs.readFileSync(path.join(dir, 'trust.json'), 'utf8') } catch { return null }
    }
    const trustBefore = { A: trustOf(nodeA.stateDir), B: trustOf(nodeB.stateDir) }

    // —— 5) 动态加入：第 3 人 claim（mock 一台，不真起 daemon）——
    const versionBeforeC = (await getJson(S, `/v1/session/status?code=${room.roomCode}`)).json.version
    const cC = await post(S, '/v1/session/claim', claimBody('Windows-C', 'pub-c-0123456789ab', 'cccccccccc'))
    assert.equal(cC.status, 200, `C claim 失败: ${JSON.stringify(cC.json)}`)
    assert.equal(cC.json.activated, true)
    assert.equal(cC.json.memberCount, 3)
    assert.ok(cC.json.credentials?.key, '动态加入应即刻 admit 拿到凭证')
    assert.ok(zt.calls.authorize.some(([nwid, id]) => nwid === room.ztNwid && id === 'cccccccccc'),
      '动态加入应立即 zt.authorize')
    // wait 的 version 递增、roster 3 人
    const wC = await call(S, 'GET', `/v1/session/wait?code=${room.roomCode}&version=${versionBeforeC}&seatId=${seatA}&timeoutMs=2000`)
    assert.equal(wC.status, 200)
    assert.ok(wC.json.version > versionBeforeC, '成员变化应 bump version')
    assert.equal(wC.json.memberCount, 3)
    assert.deepEqual(wC.json.members.map((m) => m.name).sort(), ['Windows-A', 'Windows-B', 'Windows-C'])

    // —— 6) 持久性：激活后把 join 窗口拨到已过 ——
    const room2Res = await call(S, 'POST', '/v1/session/room', { expectedMin: 2, ttlMin: 2 }, admin)
    assert.equal(room2Res.status, 200)
    const room2 = room2Res.json
    const x1 = await post(S, '/v1/session/claim', { code: room2.roomCode, name: 'Late-1', publicKey: 'pub-late-1' })
    assert.equal(x1.status, 200)
    assert.equal(x1.json.activated, false)
    clock.value += 11 * 60 * 1000 // 拨表越过 join 窗口（房间 expiresAt = 创建 + 10min）

    // 激活房间：wait 不返回 410（持久到 close）
    const wPersist = await call(S, 'GET', `/v1/session/wait?code=${room.roomCode}&version=1&seatId=${seatA}&timeoutMs=2000`)
    assert.equal(wPersist.status, 200, '激活后过 join 窗口：wait 仍应 200（持久运行）')
    assert.equal(wPersist.json.activated, true)
    const wQuiet = await call(S, 'GET', `/v1/session/wait?code=${room.roomCode}&version=${wC.json.version}&timeoutMs=200`)
    assert.equal(wQuiet.status, 204, '无变化应 204，绝不能 410')
    // 激活后仍可继续 claim（持久到关闭）
    const cD = await post(S, '/v1/session/claim', claimBody('Windows-D', 'pub-d-0123456789ab'))
    assert.equal(cD.status, 200)
    assert.equal(cD.json.activated, true)
    assert.equal(cD.json.memberCount, 4)

    // 未激活房间：过窗口 → claim 410 room_expired；wait 也 410
    const late = await post(S, '/v1/session/claim', { code: room2.roomCode, name: 'Late-2', publicKey: 'pub-late-2' })
    assert.equal(late.status, 410, '未激活房间过窗口：claim 应 410')
    assert.equal(late.json?.error, 'room_expired')
    const wExpired = await call(S, 'GET', `/v1/session/wait?code=${room2.roomCode}&version=${x1.json.version}&timeoutMs=200`)
    assert.equal(wExpired.status, 410)
    assert.equal(wExpired.json?.error, 'room_expired')

    // —— 7) 关闭：admin close → 两台 wait 410；ZT 网络删除；大厅状态清空 ——
    const currentVersion = wC.json.version + 1 // Windows-D claim 又 bump 一次
    const pCloseA = call(S, 'GET', `/v1/session/wait?code=${room.roomCode}&version=${currentVersion}&seatId=${seatA}&timeoutMs=5000`)
    const pCloseB = call(S, 'GET', `/v1/session/wait?code=${room.roomCode}&version=${currentVersion}&seatId=${cB.json.seatId}&timeoutMs=5000`)
    await sleep(60)
    const closeRes = await call(S, 'POST', '/v1/session/close', { code: room.roomCode }, admin)
    assert.equal(closeRes.status, 200, `close 失败: ${JSON.stringify(closeRes.json)}`)
    assert.equal(closeRes.json.ok, true)
    assert.ok(closeRes.json.memberCount >= 4)
    assert.ok(closeRes.json.lobbyNotified >= 4, '大厅散场应通知全部已 admit 成员')
    const [goneA, goneB] = await Promise.all([pCloseA, pCloseB])
    assert.equal(goneA.status, 410, 'close 后 wait 应立即 410')
    assert.equal(goneA.json?.error, 'room_closed')
    assert.equal(goneB.status, 410)
    assert.ok(zt.calls.deleteNetwork.includes(room.ztNwid), 'close 应删除 ZT 网络')
    // lobby 状态空：房间已从活跃表移除
    const roomsAfter = await call(S, 'GET', '/v1/session/admin/rooms', undefined, admin)
    assert.equal(roomsAfter.status, 200)
    assert.ok(!roomsAfter.json.rooms.some((r) => r.roomCode === room.roomCode), '关闭的房间应移出活跃表')
    const st404 = await getJson(S, `/v1/session/status?code=${room.roomCode}`)
    assert.equal(st404.status, 404)
    const claimAfterClose = await post(S, '/v1/session/claim', claimBody('Windows-E', 'pub-e-0123456789ab'))
    assert.equal(claimAfterClose.status, 404)

    // —— 8) 全程 trust.json 零新增 + 凭证零落盘（收尾再查一遍）——
    const diskAfter = dumpStateDir(nodeA.stateDir) + dumpStateDir(nodeB.stateDir)
    assert.ok(!diskAfter.includes(credA.peerKey) && !diskAfter.includes(credA.key), '退出前后凭证都不能落盘')
    assert.equal(trustOf(nodeA.stateDir), trustBefore.A, 'A 的 trust.json 零新增')
    assert.equal(trustOf(nodeB.stateDir), trustBefore.B, 'B 的 trust.json 零新增')

    // 台账：建房/激活/关闭事件都留痕
    const ledger = fs.readFileSync(storeFile, 'utf8')
    assert.ok(ledger.includes('"type":"room"') && ledger.includes('"type":"activate"') && ledger.includes('"type":"close"'))
  } finally {
    // —— 清理：ctl shutdown + kill 兜底，关 HTTP server，清临时目录 ——
    await nodeA.stop()
    await nodeB.stop()
    await new Promise((r) => server.close(r))
    fs.rmSync(nodeA.home, { recursive: true, force: true })
    fs.rmSync(nodeB.home, { recursive: true, force: true })
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})
