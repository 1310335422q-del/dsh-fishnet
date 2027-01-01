/**
 * 一次性邀请令牌 + 扫码配对：in-process 双实例端到端。
 * 用真实的 transport（listenWithFallback）各起一个 fishnet 节点，
 * 路由用 lib/invite.js 的 createInviteRoutes（与 index.js 相同的工厂），
 * 信任表用真实的 trust store（临时目录）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID, generateKeyPairSync, sign as cryptoSign } from 'node:crypto'
import { listenWithFallback } from '../lib/transport.js'
import { createInvites, createInviteRoutes, rankLanHosts } from '../lib/invite.js'
import { createTrustStore } from '../lib/trust.js'
import { createAudit } from '../lib/audit.js'
import { makeKey } from '../lib/crypto.js'
import { verifyJoinResponse } from '../lib/bootstrap-protocol.js'
import { httpJson } from '../lib/index.js'

/** 极简 JSON body 读取，行为与 index.js 的 readJson 对齐。 */
const readJson = (req) => new Promise((resolve) => {
  let raw = ''
  req.on('data', (c) => { raw += c })
  req.on('end', () => {
    try { resolve(JSON.parse(raw || '{}')) } catch { resolve({}) }
  })
})

/** 起一个独立的 fishnet 节点：返回端口、路由表、trust、invites 和可注入时钟。 */
async function startNode({ displayName }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fishnet-invite-'))
  const trust = createTrustStore(path.join(dir, 'trust.json'))
  const audit = createAudit(dir, false)
  const id = randomUUID()
  const identityPair = generateKeyPairSync('ed25519')
  const networkIdentity = {
    deviceId: randomUUID(),
    publicKey: identityPair.publicKey.export({ type: 'spki', format: 'pem' }),
    privateKey: identityPair.privateKey,
  }
  const clock = { value: Date.now() } // 测试里手动拨表模拟过期
  const state = { port: 0, transport: null }
  const invites = createInvites({
    id,
    name: displayName,
    getPort: () => state.port,
    makeKey,
    now: () => clock.value,
  })
  const pendingRequests = new Map()
  const prunePairMap = (m) => {
    for (const [k, v] of m) if (!v || clock.value - (v.at || 0) > 600000) m.delete(k)
  }
  // 与 index.js 同形的最小实现：接受/拒绝来自未配对设备的申请
  const acceptRequest = async (peerId) => {
    const info = pendingRequests.get(peerId)
    if (!info) throw new Error('没有来自该设备的待配对申请')
    const myKey = makeKey()
    trust.put(peerId, { name: info.name, peerKey: info.key, myKey, role: 'operator' })
    pendingRequests.delete(peerId)
    return { peerId, name: info.name }
  }
  const declineRequest = async (peerId) => {
    const info = pendingRequests.get(peerId)
    if (!info) throw new Error('没有来自该设备的待配对申请')
    pendingRequests.delete(peerId)
    return { peerId, name: info.name }
  }
  const inviteRoutes = createInviteRoutes({
    invites, id, selfInfo: () => ({ id, name: displayName }), trust, makeKey, audit,
    isLoopback: (req) => ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket?.remoteAddress || ''),
    readJson, httpJson, pendingRequests, prunePairMap, acceptRequest, declineRequest,
    identityInfo: () => ({ deviceId: networkIdentity.deviceId, publicKey: networkIdentity.publicKey }),
    signIdentity: (payload) => cryptoSign(null, Buffer.from(payload), networkIdentity.privateKey).toString('base64'),
    createClientBuild: async (body) => ({ ok: true, role: body.role || 'operator' }),
    getClientDownload: async (buildId, platform) => ({ filename: `fishnet-${buildId}.${platform}`, content: `# ${platform} bootstrap` }),
    now: () => clock.value,
  })
  const routes = {
    ...inviteRoutes.routes,
    // 测试辅助：把申请塞进 pendingRequests（index.js 里是 POST /fishnet/pair/request）
    'POST /fishnet/pair/request': (req, res) => readJson(req).then((body) => {
      pendingRequests.set(body.id, { name: body.name || body.id, key: body.key, at: clock.value })
      res.writeHead(200).end(JSON.stringify({ ok: true }))
    }),
  }
  // 与 index.js 相同：/fishnet/invite/<token> 是动态路径，transport 只做精确
  // 匹配，靠 Proxy 把该前缀的 GET 导向邀请页处理器。
  const routeDispatch = new Proxy(routes, {
    get(target, key) {
      if (typeof key === 'string') {
        const hit = inviteRoutes.match(key)
        if (hit) return hit
      }
      return target[key]
    },
  })
  const transport = await listenWithFallback({ start: 0, range: 1, routes: routeDispatch })
  // transport.port 返回的是请求值（0），实际端口要从 server.address() 里取
  const realPort = transport.server.address().port
  state.port = realPort
  state.transport = transport
  return {
    id, name: displayName, port: realPort, trust, invites, pendingRequests, networkIdentity,
    clock, dir,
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

test('邀请默认地址优先真实局域网网卡，不选 ZeroTier/Tailscale/Docker', () => {
  const hosts = rankLanHosts({
    'ZeroTier One [abc]': [{ family: 'IPv4', address: '26.101.128.7', internal: false }],
    'vEthernet (WSL)': [{ family: 'IPv4', address: '172.20.0.1', internal: false }],
    'WLAN': [{ family: 'IPv4', address: '192.168.1.18', internal: false }],
    'Loopback Pseudo-Interface 1': [{ family: 'IPv4', address: '127.0.0.1', internal: true }],
  })
  assert.equal(hosts[0], '192.168.1.18')
  assert.ok(hosts.includes('26.101.128.7'), '虚拟网卡地址应保留为候选')
})

test('只有半侧密钥的 trust 记录不算已配对', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fishnet-trust-half-'))
  const file = path.join(dir, 'trust.json')
  fs.writeFileSync(file, JSON.stringify({
    peers: {
      half: { name: 'half', myKey: 'only-my-key', pairedAt: 1 },
      full: { name: 'full', peerKey: 'peer-key', myKey: 'my-key', pairedAt: 2 },
    },
  }))
  const store = createTrustStore(file)
  assert.equal(store.get('half'), null)
  assert.deepEqual(store.list().map((p) => p.id), ['full'])
})

test('创建邀请 → 对端 join 成功 → 双方 trust 都有对方', async () => {
  const a = await startNode({ displayName: '发起方A' })
  const b = await startNode({ displayName: '加入方B' })
  try {
    const cr = await post(a.port, '/fishnet/api/invite-create', { host: '127.0.0.1' })
    assert.equal(cr.status, 200)
    assert.equal(cr.json.ok, true)
    const inv = cr.json.invite
    assert.equal(inv.token.length, 32)
    assert.match(inv.token, /^[0-9a-f]{32}$/)
    assert.equal(inv.role, 'operator')
    assert.match(inv.url, /^http:\/\/127\.0\.0\.1:\d+\/fishnet\/invite\/[0-9a-f]{32}$/)
    assert.match(inv.uri, /^fishnet:\/\/join\?host=127\.0\.0\.1&port=\d+&token=[0-9a-f]{32}&/)
    assert.ok(inv.svg.startsWith('<svg') && inv.svg.includes('<path'))
    assert.ok(inv.ascii.includes('█'))

    // B 用自己的 /ui/join 路由通过邀请串加入 A
    const jr = await post(b.port, '/ui/join', { urlOrUri: inv.uri })
    assert.equal(jr.status, 200)
    assert.equal(jr.json.ok, true)
    assert.equal(jr.json.peerId, a.id)
    assert.equal(jr.json.name, '发起方A')

    // 双方 trust 都记录了对方
    const recA = a.trust.get(b.id)
    const recB = b.trust.get(a.id)
    assert.ok(recA, 'A 应记录 B')
    assert.equal(recA.name, '加入方B')
    assert.equal(recA.role, 'operator')
    assert.ok(recB, 'B 应记录 A')
    assert.equal(recB.name, '发起方A')
    assert.equal(recB.role, 'operator')
    assert.ok(recA.peerKey && recB.peerKey, '两边都应有对方公钥')

    // token 单次有效：再次 join 必须失败
    const again = await post(b.port, '/ui/join', { urlOrUri: inv.uri })
    assert.equal(again.json.ok, false)
    assert.match(again.json.error, /invite_not_found/)
  } finally {
    a.close(); b.close()
  }
})

test('面板路由 /fishnet/api/pair-join：与 /ui/join 等价的扫码/粘贴加入入口', async () => {
  const a = await startNode({ displayName: '面板A' })
  const b = await startNode({ displayName: '面板B' })
  try {
    const cr = await post(a.port, '/fishnet/api/invite-create', { host: '127.0.0.1' })
    assert.equal(cr.status, 200)
    assert.equal(cr.json.ok, true)

    // B 的面板粘贴邀请串后走 /fishnet/api/pair-join（panel-api 同源转发的落点）
    const jr = await post(b.port, '/fishnet/api/pair-join', { urlOrUri: cr.json.invite.uri })
    assert.equal(jr.status, 200)
    assert.equal(jr.json.ok, true)
    assert.equal(jr.json.peerId, a.id)
    assert.equal(jr.json.name, '面板A')
    assert.ok(a.trust.get(b.id), 'A 应记录 B')
    assert.ok(b.trust.get(a.id), 'B 应记录 A')
    assert.equal(a.trust.get(b.id).role, 'operator')

    // token 单次有效
    const again = await post(b.port, '/fishnet/api/pair-join', { urlOrUri: cr.json.invite.uri })
    assert.equal(again.json.ok, false)
  } finally {
    a.close(); b.close()
  }
})

test('面板粘贴带尾斜杠的邀请 URL 也能解析并加入', async () => {
  const a = await startNode({ displayName: '尾斜杠A' })
  const b = await startNode({ displayName: '尾斜杠B' })
  try {
    const cr = await post(a.port, '/fishnet/api/invite-create', { host: '127.0.0.1' })
    assert.equal(cr.status, 200)
    const jr = await post(b.port, '/fishnet/api/pair-join', { urlOrUri: `${cr.json.invite.url}/` })
    assert.equal(jr.status, 200)
    assert.equal(jr.json.ok, true)
    assert.equal(jr.json.peerId, a.id)
  } finally {
    a.close(); b.close()
  }
})

test('过期邀请：join 拒绝（invite_expired）', async () => {
  const a = await startNode({ displayName: '过期测试A' })
  const b = await startNode({ displayName: '过期测试B' })
  try {
    const inv = a.invites.create({ minutes: 5, host: '127.0.0.1' })
    a.clock.value += 6 * 60 * 1000 // 拨快 6 分钟
    const r = await post(a.port, '/fishnet/pair/join', { token: inv.token, id: b.id, name: b.name, key: makeKey() })
    assert.equal(r.status, 403)
    assert.equal(r.json.error, 'invite_expired')
    assert.equal(a.trust.get(b.id), null, '不应写入 trust')
  } finally {
    a.close(); b.close()
  }
})

test('GET 邀请页：有效 200 含发起方名字，过期后 410', async () => {
  const a = await startNode({ displayName: '页面测试A' })
  try {
    const inv = a.invites.create({ minutes: 5, host: '127.0.0.1' })
    let r = await fetch(inv.url)
    assert.equal(r.status, 200)
    const body = await r.text()
    assert.ok(body.includes('页面测试A'), '应包含发起方名字')
    // 页面里 & 会被 HTML 转义，按转义后的形态断言
    const escapedUri = inv.uri.replace(/&/g, '&amp;')
    assert.ok(body.includes(escapedUri), '应包含可复制的邀请串')
    assert.ok(body.includes(inv.url), '应包含可复制的链接')
    assert.ok(body.includes('扫码'), '应提示扫码/粘贴用法')

    a.clock.value += 6 * 60 * 1000
    r = await fetch(inv.url)
    assert.equal(r.status, 410)
    const expired = await r.text()
    assert.ok(expired.includes('过期'), '过期页应说明已过期')
  } finally {
    a.close()
  }
})

test('role 传播：admin 邀请配出 admin', async () => {
  const a = await startNode({ displayName: '管理员A' })
  const b = await startNode({ displayName: '管理员B' })
  try {
    const inv = a.invites.create({ minutes: 5, role: 'admin', host: '127.0.0.1' })
    assert.equal(inv.role, 'admin')
    const r = await post(a.port, '/fishnet/pair/join', { token: inv.token, id: b.id, name: b.name, key: makeKey() })
    assert.equal(r.status, 200)
    assert.equal(r.json.ok, true)
    assert.equal(r.json.role, 'admin', 'join 响应应携带邀请的 role')
    assert.equal(a.trust.get(b.id).role, 'admin', 'A 侧 trust 角色为 admin')

    // B 侧经 /ui/join 走完整流程，落库的 role 也应是 admin
    const inv2 = a.invites.create({ minutes: 5, role: 'admin', host: '127.0.0.1' })
    const jr = await post(b.port, '/ui/join', { urlOrUri: inv2.uri })
    assert.equal(jr.json.ok, true)
    assert.equal(b.trust.get(a.id).role, 'admin', 'B 侧 trust 角色为 admin')
  } finally {
    a.close(); b.close()
  }
})

test('邀请表容量与非法参数：role 非法回退 operator，未知 token 报 invite_not_found', async () => {
  const a = await startNode({ displayName: '参数测试A' })
  try {
    const inv = a.invites.create({ minutes: 999, role: 'hacker', host: '127.0.0.1' })
    assert.equal(inv.role, 'operator', '非法 role 回退 operator')
    assert.ok(inv.expiresAt - a.clock.value <= 60 * 60 * 1000, 'TTL 上限 60 分钟')

    const r = await post(a.port, '/fishnet/pair/join', { token: 'deadbeef'.repeat(4), id: 'x', name: 'x', key: makeKey() })
    assert.equal(r.status, 403)
    assert.equal(r.json.error, 'invite_not_found')

    // 缺参数 → 400
    const bad = await post(a.port, '/fishnet/pair/join', { token: inv.token })
    assert.equal(bad.status, 400)
    // token 还在（bad_request 阶段未消费），仍可正常 join
    const ok = await post(a.port, '/fishnet/pair/join', { token: inv.token, id: 'y', name: 'y', key: makeKey() })
    assert.equal(ok.json.ok, true)
  } finally {
    a.close()
  }
})

test('/ui/pending 系列路由：申请、列出、接受', async () => {
  const a = await startNode({ displayName: '管理页A' })
  const b = await startNode({ displayName: '管理页B' })
  try {
    // B 向 A 发配对申请（模拟 index.js 的 pendingRequests 流程）
    await post(a.port, '/fishnet/pair/request', { id: b.id, name: b.name, key: makeKey() })
    const list = await fetch(`http://127.0.0.1:${a.port}/ui/pending`)
    assert.equal(list.status, 200)
    const body = await list.json()
    assert.equal(body.requests.length, 1)
    assert.equal(body.requests[0].id, b.id)
    assert.equal(body.requests[0].name, b.name)

    const acc = await post(a.port, '/ui/pending-accept', { peer: b.id })
    assert.equal(acc.json.ok, true)
    assert.ok(a.trust.get(b.id), '接受后 A 记录 B')

    const after = await fetch(`http://127.0.0.1:${a.port}/ui/pending`)
    assert.equal((await after.json()).requests.length, 0)
  } finally {
    a.close(); b.close()
  }
})

test('bootstrap join 校验预期服务端 ID，返回签名 proof 并记录 provenance', async () => {
  const a = await startNode({ displayName: 'Bootstrap server' })
  const b = await startNode({ displayName: 'Bootstrap client' })
  try {
    const inv = a.invites.create({
      minutes: 5,
      role: 'operator',
      host: '127.0.0.1',
      metadata: { source: 'client-build', bootstrapId: 'build-1', flavor: 'dsh', peerExpiresAt: Date.now() + 7 * 86400000 },
    })
    const key = makeKey()
    const clientNonce = 'nonce-1'
    const bad = await post(a.port, '/fishnet/pair/join', {
      token: inv.token, id: b.id, name: b.name, key, clientNonce,
      expectedServerId: 'wrong-server', expectedNetworkId: 'wrong-network',
    })
    assert.equal(bad.status, 403)
    assert.equal(bad.json.error, 'server_id_mismatch')
    assert.equal(a.trust.get(b.id), null, '身份不匹配时不得写 trust')

    const joined = await post(a.port, '/fishnet/pair/join', {
      token: inv.token, id: b.id, name: b.name, key, clientNonce,
      expectedServerId: a.id, expectedNetworkId: a.networkIdentity.deviceId, bootstrapId: 'build-1',
    })
    assert.equal(joined.status, 200)
    assert.equal(joined.json.ok, true)
    assert.equal(a.trust.get(b.id).source, 'client-build')
    assert.equal(a.trust.get(b.id).bootstrapId, 'build-1')
    assert.ok(a.trust.get(b.id).expiresAt > Date.now(), '可选设备生命周期应持久化到信任条目')
    const verified = verifyJoinResponse(joined.json, {
      serverId: a.id,
      serverNetworkId: a.networkIdentity.deviceId,
      serverPublicKeyPem: a.networkIdentity.publicKey,
      clientId: b.id,
      clientNonce,
      token: inv.token,
      role: 'operator',
    }, { now: joined.json.proof.issuedAt })
    assert.equal(verified.ok, true)
    const retry = await post(a.port, '/fishnet/pair/join', {
      token: inv.token, id: b.id, name: b.name, key, clientNonce,
      expectedServerId: a.id, expectedNetworkId: a.networkIdentity.deviceId, bootstrapId: 'build-1',
    })
    assert.equal(retry.status, 200, '同一 bootstrap 请求可在丢响应后精确重试')
    assert.equal(retry.json.key, joined.json.key, '精确重试必须返回同一对端密钥')
    const replay = await post(a.port, '/fishnet/pair/join', {
      token: inv.token, id: b.id, name: b.name, key: makeKey(), clientNonce,
      expectedServerId: a.id, expectedNetworkId: a.networkIdentity.deviceId, bootstrapId: 'build-1',
    })
    assert.equal(replay.status, 403)
    assert.equal(replay.json.error, 'invite_not_found')
  } finally {
    a.close(); b.close()
  }
})

test('client-build API is loopback-only and serves short-lived platform scripts', async () => {
  const a = await startNode({ displayName: 'Build endpoint' })
  try {
    const made = await post(a.port, '/fishnet/api/client-build', { flavor: 'dsh', role: 'operator' })
    assert.equal(made.status, 200)
    assert.deepEqual(made.json, { ok: true, role: 'operator' })
    const buildId = randomUUID()
    const file = await fetch(`http://127.0.0.1:${a.port}/fishnet/bootstrap/download/${buildId}/linux`)
    assert.equal(file.status, 200)
    assert.match(file.headers.get('content-disposition'), /fishnet-/)
    assert.equal(await file.text(), `# linux bootstrap`)
    const invalid = await fetch(`http://127.0.0.1:${a.port}/fishnet/bootstrap/download/${buildId}/mac`)
    assert.equal(invalid.status, 404)
  } finally {
    a.close()
  }
})
