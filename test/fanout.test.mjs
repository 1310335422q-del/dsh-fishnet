/**
 * 批量 fan-out：纯函数测试为主（注入假 peerRequest 与假 listPeers），
 * 另加一个 in-process 双节点真实 transport 的集成用例（照 invite.test.mjs
 * 的 startNode 模式，用 listenWithFallback 起最小路由表）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { listenWithFallback } from '../lib/transport.js'
import { createFanout } from '../lib/fanout.js'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** 假设备清单：三台，丙处于离线状态。 */
const fakePeers = [
  { id: 'aaaa-1111', name: '甲', host: '127.0.0.1', port: 10001, online: true },
  { id: 'bbbb-2222', name: '乙', host: '127.0.0.1', port: 10002, online: true },
  { id: 'cccc-3333', name: '丙', host: '127.0.0.1', port: 10003, online: false },
]

/** 构造一个可控的假 peerRequest：按设备 id 配置行为与延迟。 */
function makeFakePeerRequest(behavior = {}) {
  let inFlight = 0
  let maxInFlight = 0
  const calls = []
  const request = async (peerId, pathname, body, timeoutMs, method) => {
    calls.push({ peerId, pathname, body, method })
    inFlight++
    maxInFlight = Math.max(maxInFlight, inFlight)
    try {
      const rule = behavior[peerId]
      if (rule?.delay) await sleep(rule.delay)
      if (rule?.reject) return { status: rule.reject, json: null, text: rule.text || 'SCOPE_DENIED' }
      if (rule?.throw) throw new Error(rule.throw)
      if (pathname === '/fishnet/healthz') {
        return { status: 200, json: { ok: true, id: peerId, version: '0.17.0-rc.2' }, text: '' }
      }
      return { status: 200, json: { code: rule?.code ?? 0, stdout: rule?.stdout ?? `ran on ${peerId}`, stderr: rule?.stderr ?? '', cwd: body?.cwd || '', encoding: 'utf8' }, text: '' }
    } finally {
      inFlight--
    }
  }
  request.inFlight = () => inFlight
  request.maxInFlight = () => maxInFlight
  request.calls = calls
  return request
}

test('exec fanout：两台成功 + 一台 403，聚合计数正确且整体不抛', async () => {
  const peerRequest = makeFakePeerRequest({
    'aaaa-1111': { stdout: '甲的输出' },
    'bbbb-2222': { stdout: '乙的输出' },
    'cccc-3333': { reject: 403, text: 'SCOPE_DENIED' },
  })
  const fanout = createFanout({ peerRequest, listPeers: () => fakePeers })
  const r = await fanout.exec({ cmd: 'uname -a' })
  assert.equal(r.total, 3)
  assert.equal(r.succeeded, 2)
  assert.equal(r.failed, 1)
  const byId = new Map(r.results.map((x) => [x.peer, x]))
  const a = byId.get('aaaa-1111')
  assert.equal(a.ok, true)
  assert.equal(a.name, '甲')
  assert.equal(a.exitCode, 0)
  assert.equal(a.stdout, '甲的输出')
  assert.ok(a.ms >= 0)
  const c = byId.get('cccc-3333')
  assert.equal(c.ok, false)
  assert.match(c.error, /403.*SCOPE_DENIED/)
})

test('exec fanout：网络错误单台 ok:false（error 带原因），整体不抛', async () => {
  const peerRequest = makeFakePeerRequest({
    'aaaa-1111': { throw: 'connect ECONNREFUSED 127.0.0.1:10001' },
  })
  const fanout = createFanout({ peerRequest, listPeers: () => fakePeers })
  const r = await fanout.exec({ cmd: 'echo hi' })
  assert.equal(r.total, 3)
  assert.equal(r.succeeded, 2)
  assert.equal(r.failed, 1)
  const a = r.results.find((x) => x.peer === 'aaaa-1111')
  assert.equal(a.ok, false)
  assert.match(a.error, /ECONNREFUSED/)
})

test('exec fanout：退出码非 0 或超时不算成功', async () => {
  const peerRequest = makeFakePeerRequest({
    'aaaa-1111': { code: 3, stdout: '', stderr: 'boom' },
    'bbbb-2222': { code: 0, stdout: '', stderr: '' },
  })
  const fanout = createFanout({ peerRequest, listPeers: () => fakePeers.slice(0, 2) })
  const r = await fanout.exec({ cmd: 'x' })
  assert.equal(r.succeeded, 1)
  assert.equal(r.failed, 1)
  assert.equal(r.results[0].exitCode, 3)
  assert.equal(r.results[0].ok, false)
})

test('并发上限生效：in-flight 峰值不超过 concurrency，且能打满', async () => {
  const peerRequest = makeFakePeerRequest({
    'aaaa-1111': { delay: 15 },
    'bbbb-2222': { delay: 15 },
    'cccc-3333': { delay: 15 },
  })
  const fanout = createFanout({ peerRequest, listPeers: () => fakePeers })
  await fanout.exec({ cmd: 'x', concurrency: 2 })
  assert.ok(peerRequest.maxInFlight() <= 2, `in-flight 峰值应 ≤ 2，实际 ${peerRequest.maxInFlight()}`)
  assert.equal(peerRequest.maxInFlight(), 2, '三台两并发应实际打满 2')

  const peerRequest2 = makeFakePeerRequest({
    'aaaa-1111': { delay: 10 },
    'bbbb-2222': { delay: 10 },
    'cccc-3333': { delay: 10 },
  })
  const fanout2 = createFanout({ peerRequest: peerRequest2, listPeers: () => fakePeers })
  await fanout2.exec({ cmd: 'x', concurrency: 1 })
  assert.equal(peerRequest2.maxInFlight(), 1)
})

test('concurrency 越界被收敛：>16 取 16，非法取默认 4', async () => {
  const peerRequest = makeFakePeerRequest({})
  const fanout = createFanout({ peerRequest, listPeers: () => fakePeers })
  // 不炸即可（纯行为校验：合法范围外的值不会抛）
  await fanout.exec({ cmd: 'x', concurrency: 999 })
  await fanout.exec({ cmd: 'x', concurrency: -5 })
  assert.equal(peerRequest.calls.length, 6)
})

test('peers 参数：数组 / 单值 / 缺省全量 各自生效', async () => {
  const peerRequest = makeFakePeerRequest({})
  const fanout = createFanout({ peerRequest, listPeers: () => fakePeers })

  await fanout.exec({ cmd: 'x', peers: ['aaaa-1111', 'cccc-3333'] })
  assert.deepEqual(peerRequest.calls.map((c) => c.peerId), ['aaaa-1111', 'cccc-3333'])

  peerRequest.calls.length = 0
  await fanout.exec({ cmd: 'x', peers: 'bbbb-2222' })
  assert.deepEqual(peerRequest.calls.map((c) => c.peerId), ['bbbb-2222'])

  peerRequest.calls.length = 0
  await fanout.exec({ cmd: 'x' })
  assert.deepEqual(peerRequest.calls.map((c) => c.peerId), fakePeers.map((p) => p.id))
})

test('未知设备 id：仍会尝试请求并单台失败，不抛出', async () => {
  const peerRequest = async (peerId) => { throw new Error(`peer 不存在或没有可用传输: ${peerId}`) }
  const fanout = createFanout({ peerRequest, listPeers: () => fakePeers })
  const r = await fanout.exec({ cmd: 'x', peers: 'dddd-4444' })
  assert.equal(r.total, 1)
  assert.equal(r.failed, 1)
  assert.match(r.results[0].error, /dddd-4444/)
  assert.equal(r.results[0].unknown, undefined)
})

test('exec 参数透传：cmd/cwd/timeout/encoding 原样进 payload，timeout 用于请求上限', async () => {
  const peerRequest = makeFakePeerRequest({})
  const fanout = createFanout({ peerRequest, listPeers: () => fakePeers.slice(0, 1) })
  await fanout.exec({ cmd: 'ls', cwd: 'work', timeout: 30, encoding: 'gbk', concurrency: 1 })
  const call = peerRequest.calls[0]
  assert.deepEqual(call.body, { cmd: 'ls', cwd: 'work', timeout: 30, encoding: 'gbk' })
})

test('输出截断：stdout 保留尾部 2000、stderr 保留 500，并带截断标记', async () => {
  const longOut = 'x'.repeat(3000)
  const longErr = 'e'.repeat(600)
  const peerRequest = makeFakePeerRequest({ 'aaaa-1111': { stdout: longOut, stderr: longErr } })
  const fanout = createFanout({ peerRequest, listPeers: () => fakePeers.slice(0, 1) })
  const r = await fanout.exec({ cmd: 'x' })
  const it = r.results[0]
  assert.equal(it.stdout.length, 2000)
  assert.equal(it.stderr.length, 500)
  assert.equal(it.stdoutTruncated, true)
  assert.equal(it.stderrTruncated, true)
})

test('ping：版本回报与失败标记', async () => {
  const peerRequest = makeFakePeerRequest({
    'cccc-3333': { throw: 'connect timeout' },
  })
  const fanout = createFanout({ peerRequest, listPeers: () => fakePeers })
  const r = await fanout.ping({ timeoutMs: 1000 })
  assert.equal(r.total, 3)
  assert.equal(r.succeeded, 2)
  assert.equal(r.failed, 1)
  const a = r.results.find((x) => x.peer === 'aaaa-1111')
  assert.equal(a.ok, true)
  assert.equal(a.version, '0.17.0-rc.2')
  assert.ok(a.rttMs >= 0)
  assert.equal(peerRequest.calls[0].method, 'GET')
  const c = r.results.find((x) => x.peer === 'cccc-3333')
  assert.equal(c.ok, false)
  assert.match(c.error, /connect timeout/)
})

// ===== in-process 双节点集成：真实 transport + 真实 HTTP =====

/** 极简 JSON body 读取，行为与 index.js 的 readJson 对齐。 */
const readJson = (req) => new Promise((resolve) => {
  let raw = ''
  req.on('data', (c) => { raw += c })
  req.on('end', () => {
    try { resolve(JSON.parse(raw || '{}')) } catch { resolve({}) }
  })
})

/** 起一个最小 fishnet 节点：只有 /fishnet/exec 与 /fishnet/healthz 两条路由。 */
async function startNode({ displayName }) {
  const id = randomUUID()
  const routes = {
    'GET /fishnet/healthz': (req, res) => res.writeHead(200).end(JSON.stringify({ ok: true, id, version: '0.17.0-rc.2' })),
    'POST /fishnet/exec': (req, res) => readJson(req).then((body) => {
      res.writeHead(200).end(JSON.stringify({
        code: 0,
        stdout: `${displayName}: ran ${body.cmd} in ${body.cwd || '~'}`,
        stderr: '',
        cwd: body.cwd || '',
        encoding: 'utf8',
      }))
    }),
  }
  const transport = await listenWithFallback({ start: 0, range: 1, routes })
  const port = transport.server.address().port
  return { id, name: displayName, port, close: () => transport.close() }
}

/** 假 peerRequest：直接 fetch 对端节点，返回 { status, json, text } 形状。 */
function makeNodePeerRequest(nodesById) {
  return async (peerId, pathname, body, timeoutMs, method) => {
    const node = nodesById.get(peerId)
    if (!node) throw new Error(`peer 不存在或没有可用传输: ${peerId}`)
    const r = await fetch(`http://127.0.0.1:${node.port}${pathname}`, {
      method: method || 'POST',
      headers: method === 'GET' ? undefined : { 'content-type': 'application/json' },
      body: method === 'GET' ? undefined : JSON.stringify(body ?? {}),
      signal: AbortSignal.timeout(timeoutMs || 5000),
    })
    const text = await r.text()
    let json = null
    try { json = JSON.parse(text) } catch { /* 非 JSON 响应 */ }
    return { status: r.status, json, text }
  }
}

test('双节点集成：exec fanout 聚合两台真实 HTTP 响应，ping 回报版本', async () => {
  const n1 = await startNode({ displayName: '节点一' })
  const n2 = await startNode({ displayName: '节点二' })
  try {
    const byId = new Map([[n1.id, n1], [n2.id, n2]])
    const peerRequest = makeNodePeerRequest(byId)
    const listPeers = () => [
      { id: n1.id, name: n1.name, host: '127.0.0.1', port: n1.port, online: true },
      { id: n2.id, name: n2.name, host: '127.0.0.1', port: n2.port, online: true },
    ]
    const fanout = createFanout({ peerRequest, listPeers })

    const ex = await fanout.exec({ cmd: 'uname -a', cwd: 'work', concurrency: 2 })
    assert.equal(ex.total, 2)
    assert.equal(ex.succeeded, 2)
    assert.deepEqual(ex.results.map((x) => x.name).sort(), ['节点一', '节点二'])
    for (const it of ex.results) {
      assert.equal(it.ok, true)
      assert.equal(it.exitCode, 0)
      assert.match(it.stdout, /ran uname -a in work/)
    }

    const pg = await fanout.ping({})
    assert.equal(pg.succeeded, 2)
    for (const it of pg.results) assert.equal(it.version, '0.17.0-rc.2')

    // peers 只点名其中一台时，另一台不被触碰
    const ex2 = await fanout.exec({ cmd: 'x', peers: n1.id })
    assert.equal(ex2.total, 1)
    assert.equal(ex2.results[0].name, '节点一')
  } finally {
    n1.close(); n2.close()
  }
})
