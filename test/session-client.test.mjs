/**
 * 会话模式客户端测试（test 脚本由 Lead 挂载，node --test 直接可跑）：
 *   1) claimSeat：网络错按退避重试直到成功；业务错一次就中文失败；
 *   2) joinZeroTier：注入 execImpl，join 命令序列 + listnetworks 轮询确认 OK；
 *   3) runSession 全流程：mock 会话服务器（204 → 激活）+ 真实 daemon 子进程
 *      （隔离 ctl 端口）——adopt 回环路由写入后 GET /ui/lobby-status 能看到 joined，
 *      凭证不落盘（stateDir 全文件 grep 无 peerKey/myKey），退出时 leave 席位且
 *      本机 RAM 记录清掉。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { claimSeat, joinZeroTier, runSession } from '../lib/client/session-client.js'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const randPort = (base) => base + Math.floor(Math.random() * 500)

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

async function post(port, pathname, body) {
  const r = await fetch(`http://127.0.0.1:${port}${pathname}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  })
  const text = await r.text()
  let json = null
  try { json = JSON.parse(text) } catch { /* 非 JSON 响应 */ }
  return { status: r.status, json, text }
}

async function getJson(port, pathname) {
  const r = await fetch(`http://127.0.0.1:${port}${pathname}`)
  const text = await r.text()
  let json = null
  try { json = JSON.parse(text) } catch { /* 非 JSON 响应 */ }
  return { status: r.status, json }
}

/** 拉起一个隔离的 fishnet daemon：返回 servicePort / ctlPort / 关停函数。 */
function startDaemon({ displayName }) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fishnet-session-'))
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
    try {
      await post(ctlPort, '/ctl/shutdown', null).catch(() => {})
      await poll(() => (child.exitCode !== null ? true : null), { timeoutMs: 4000 })
    } catch { /* daemon.json 没出来就硬杀 */ }
    if (child.exitCode === null) child.kill('SIGKILL')
    fs.rmSync(home, { recursive: true, force: true })
  }
  const failMsg = () => `\n--- ${displayName} stderr ---\n${stderr.join('').slice(-1500)}`
  return { home, stateDir, ctlPort, config: cfg, waitReady, stop, failMsg }
}

/** stateDir 里所有文件的内容拼接（供「凭证不落盘」断言）。 */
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
  walk(dir)
  return out
}

test('claimSeat：网络错退避重试到成功；业务错一次即中文失败', async () => {
  // —— 网络错两次 + 成功：共 3 次调用，退避间隔生效 ——
  const steps = []
  let calls = 0
  const ok = await claimSeat({
    fetchImpl: async () => {
      calls += 1
      if (calls <= 2) throw new TypeError('fetch failed')
      return { status: 200, json: async () => ({ ok: true, seatId: 'seat-1', activated: false, memberCount: 1 }) }
    },
    serverUrl: 'https://session.test',
    roomCode: 'ABC123',
    name: '测试机',
    retries: [10, 10, 10],
    onStep: (m) => steps.push(m),
  })
  assert.equal(ok.ok, true)
  assert.equal(ok.seatId, 'seat-1')
  assert.equal(calls, 3, '网络错应重试（2 次失败 + 1 次成功）')
  assert.ok(steps.some((m) => m.includes('重试')), '应有中文重试提示')

  // —— 业务错（ok:false）：不重试，直接中文报错 ——
  let bizCalls = 0
  const bad = await claimSeat({
    fetchImpl: async () => {
      bizCalls += 1
      return { status: 200, json: async () => ({ ok: false, error: 'room_not_found' }) }
    },
    serverUrl: 'https://session.test',
    roomCode: 'ABC123',
    name: '测试机',
    retries: [10, 10, 10],
  })
  assert.equal(bad.ok, false)
  assert.equal(bizCalls, 1, '业务错不应重试')
  assert.match(bad.error, /房间码不存在或已过期/)

  // —— HTTP 500：按网络错重试 ——
  let serverCalls = 0
  const recovered = await claimSeat({
    fetchImpl: async () => {
      serverCalls += 1
      if (serverCalls === 1) return { status: 503, json: async () => null }
      return { status: 200, json: async () => ({ ok: true, seatId: 'seat-2', memberCount: 0 }) }
    },
    serverUrl: 'https://session.test',
    roomCode: 'ABC123',
    name: '测试机',
    retries: [5, 5, 5],
  })
  assert.equal(recovered.ok, true)
  assert.equal(serverCalls, 2, 'HTTP>=500 应重试')
})

test('joinZeroTier：注入 execImpl，join + 轮询 listnetworks 直到 OK', async () => {
  const cmds = []
  let polls = 0
  const execImpl = async (file, args) => {
    cmds.push(`${file} ${args.join(' ')}`)
    if (args[0] === 'join') return { ok: true, code: 0, stdout: '200 join OK', stderr: '' }
    polls += 1
    // 第一次轮询尚未授权，第二次才 OK
    const line = polls >= 2 ? `8056c2e21c000001 2001:abcd::x/24 OK` : `8056c2e21c000001 2001:abcd::x/24 ACCESS_DENIED`
    return { ok: true, code: 0, stdout: `200 listnetworks OK\n${line}`, stderr: '' }
  }
  const steps = []
  const zt = await joinZeroTier({
    zts: [{ nwid: '8056c2e21c000001', ip: '2001:abcd::x' }],
    execImpl,
    onStep: (m) => steps.push(m),
    waitMs: 5000,
    pollMs: 5,
  })
  assert.equal(zt.skipped, false)
  assert.deepEqual(zt.joined, ['8056c2e21c000001'])
  assert.deepEqual(zt.confirmed, ['8056c2e21c000001'])
  assert.equal(cmds[0], 'zerotier-cli listnetworks', '应先探测 zerotier-cli')
  assert.equal(cmds[1], 'zerotier-cli join 8056c2e21c000001')
  assert.ok(cmds.some((c) => c === 'zerotier-cli listnetworks'), '应轮询 listnetworks')
  assert.ok(steps.some((m) => m.includes('已授权入网')))

  // —— cli 不可用：警告跳过，不抛错 ——
  const skipped = await joinZeroTier({
    zts: [{ nwid: 'nw1' }],
    execImpl: async () => ({ ok: false, code: -1, stdout: '', stderr: 'not found' }),
    waitMs: 500,
    pollMs: 5,
  })
  assert.equal(skipped.skipped, true)
  assert.deepEqual(skipped.joined, [])

  // —— 服务器未下发 nwid：直接跳过 ——
  const none = await joinZeroTier({ zts: [], execImpl, waitMs: 500, pollMs: 5 })
  assert.equal(none.skipped, true)
})

test('runSession 全流程：204 → 激活 → adopt 真实 daemon → 凭证不落盘 → 退出即焚', async () => {
  const node = startDaemon({ displayName: '会话客户端节点' })
  const FAKE = 'https://session.test'
  const PEER_KEY = 'pk-test-peerkey-deadbeef0123'
  const MY_KEY = 'mk-test-mykey-cafebabef456'
  const seatPayload = {
    peerKey: PEER_KEY,
    myKey: MY_KEY,
    scopes: ['status', 'http'],
    expiresAt: Date.now() + 3600_000,
    zts: [],
  }
  const members = [
    { seatId: 'seat-host', name: '房主机' },
    { seatId: 'seat-b', name: '测试机' },
  ]
  // 会话服务器响应脚本：claim → wait(204) → wait(激活) → 在线轮询
  const script = [
    { status: 200, json: { ok: true, seatId: 'seat-b', activated: false, memberCount: 1 } },
    { status: 204 },
    { status: 200, json: { version: 1, activated: true, members, seat: seatPayload, lobby: { hostId: 'host-xyz', name: '周五会话' } } },
    { status: 200, json: { version: 2, activated: true, members } },
    { status: 200, json: { version: 2, activated: true, members } }, // 兜底（防多余轮询）
  ]
  const serverCalls = []
  let preLeaveStatus = null
  const fetchImpl = async (url, init = {}) => {
    const u = String(url)
    if (u.startsWith(FAKE)) {
      const entry = script.length ? script.shift() : { status: 204 }
      serverCalls.push(u)
      if (entry.throw) throw entry.throw
      return {
        status: entry.status ?? 200,
        ok: (entry.status ?? 200) === 200,
        text: async () => JSON.stringify(entry.json ?? {}),
        json: async () => entry.json ?? {},
      }
    }
    // 本机回环：在发 /ui/lobby-leave 前抓一份 lobby-status（验证 adopt 已写入、且退出前仍在）
    if (u.endsWith('/ui/lobby-leave')) {
      preLeaveStatus = await getJson(node.config.servicePort, '/ui/lobby-status').catch(() => null)
    }
    return fetch(u, init)
  }

  const { servicePort } = await node.waitReady
  assert.ok(servicePort, `daemon 未就绪${node.failMsg()}`)

  const steps = []
  const out = await runSession({
    serverUrl: FAKE,
    roomCode: 'XYZ789',
    name: '测试机',
    ctlPort: node.ctlPort,
    stateDir: node.stateDir,
    fetchImpl,
    intervals: { claimBackoffMs: [5, 5, 5], waitIdleMs: 5, netRetryMs: 5, onlineMs: 5, ztPollMs: 5 },
    onlineLoops: 1,
    onStep: (m) => steps.push(m),
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  })

  // —— 流程结果与步骤 ——
  assert.equal(out.ok, true, `runSession 应成功: ${JSON.stringify(out)}`)
  assert.equal(out.aborted, false)
  assert.equal(out.seatId, 'seat-b')
  assert.equal(out.hostId, 'host-xyz')
  assert.equal(out.name, '周五会话')
  assert.ok(out.memberCount >= 1, 'adopt 应带回 memberCount')
  assert.ok(steps.some((m) => m.includes('等待队友加入')), '应有等待进度')
  assert.ok(steps.some((m) => m.includes('激活成功')), '应有激活进度')
  assert.ok(steps.some((m) => m.includes('已采纳')), '应有采纳进度')
  assert.ok(steps.some((m) => m.includes('在线成员')), '应有在线成员显示')

  // —— 会话服务器调用序：claim → wait(version=0) → wait(version=0) → wait(version=1) → leave ——
  assert.ok(serverCalls[0].includes('/v1/session/claim'))
  assert.ok(serverCalls[1].includes('/v1/session/wait') && serverCalls[1].includes('version=0'), '首个 wait 应带 version=0')
  assert.ok(serverCalls[2].includes('version=0'), '204 后 version 不应增长')
  assert.ok(serverCalls[3].includes('version=1'), '激活后在线轮询 version 应为 1')
  const leaveCall = serverCalls.find((u) => u.includes('/v1/session/leave'))
  assert.ok(leaveCall, '退出时应 POST /v1/session/leave')

  // —— adopt 已写入本机 daemon RAM（退出前仍可见）——
  assert.ok(preLeaveStatus, '退出前应抓到 lobby-status')
  assert.equal(preLeaveStatus.json?.ok, true, `adopt 后 lobby-status 应有 joined: ${JSON.stringify(preLeaveStatus?.json)}`)
  assert.equal(preLeaveStatus.json?.joined?.host, 'host-xyz')
  assert.equal(preLeaveStatus.json?.joined?.name, '周五会话')
  assert.deepEqual(preLeaveStatus.json?.joined?.scopes, ['status', 'http'])

  // —— 凭证不落盘：stateDir 所有文件无 peerKey/myKey 字样 ——
  const disk = dumpStateDir(node.stateDir)
  assert.ok(!disk.includes(PEER_KEY), 'peerKey 绝不能出现在磁盘')
  assert.ok(!disk.includes(MY_KEY), 'myKey 绝不能出现在磁盘')

  // —— 退出后本机 RAM 记录已清（lobby-leave 生效）——
  const after = await getJson(servicePort, '/ui/lobby-status')
  assert.equal(after.json?.ok, false, '退出后 joined 记录应清空')

  // —— 两条 adopt 回环路由都可用（/fishnet/api 与 /ui 各验一次）——
  const ad1 = await post(servicePort, '/fishnet/api/lobby-adopt', {
    hostId: 'host-xyz', name: '周五会话', peerKey: PEER_KEY, myKey: MY_KEY,
    scopes: ['status', 'http'], expiresAt: Date.now() + 60000, members,
  })
  assert.equal(ad1.json?.ok, true, `api 路由应可用: ${JSON.stringify(ad1.json)}`)
  assert.ok(Number(ad1.json?.memberCount) >= 1)
  const st1 = await getJson(servicePort, '/ui/lobby-status')
  assert.equal(st1.json?.joined?.host, 'host-xyz')

  const ad2 = await post(servicePort, '/ui/lobby-adopt', {
    hostId: 'host-abc', name: '另一会话', peerKey: PEER_KEY, myKey: MY_KEY, members: [],
  })
  assert.equal(ad2.json?.ok, true, `ui 路由应可用: ${JSON.stringify(ad2.json)}`)
  const st2 = await getJson(servicePort, '/ui/lobby-status')
  assert.equal(st2.json?.joined?.host, 'host-abc')

  // —— 缺字段应被拒 ——
  const bad = await post(servicePort, '/ui/lobby-adopt', { hostId: 'host-1', peerKey: PEER_KEY })
  assert.equal(bad.json?.ok, false)
  assert.match(bad.json?.error || '', /myKey/)

  // —— 清理 RAM 记录，不留测试残留 ——
  await post(servicePort, '/ui/lobby-leave', {})
  await post(servicePort, '/ui/lobby-leave', {})
  await node.stop()
})
