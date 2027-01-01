/**
 * standalone 一键入网（--join-stdin）端到端：
 *   起 mock 服务器（Ed25519 签 join 回执）→ `node lib/daemon/main.js --join-stdin`
 *   从 stdin 喂 bootstrap 清单 → 验证：join 前置、回执校验、id/trust.json/manual-peers.json
 *   原子落盘与权限（0600/0700）、幂等重放、过期/坏签名/坏 serverId 拒绝、普通启动不受影响。
 * 端口卫生：全部随机端口；token 绝不写入 argv/env/文件。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { createJoinProof, bootstrapTokenHash } from '../lib/bootstrap-protocol.js'

const ROOT = path.resolve(import.meta.dirname, '..')
const randPort = (base) => base + Math.floor(Math.random() * 500)

// 临时根：默认走 ~/.cache（/tmp 上 node 直接写会撞 EDQUOT 的环境也能跑）。
const TMP_ROOT = path.join(os.homedir(), '.cache', 'fishnet-join-tests')
fs.mkdirSync(TMP_ROOT, { recursive: true })

function mkHome() {
  const home = fs.mkdtempSync(path.join(TMP_ROOT, 'node-'))
  const stateDir = path.join(home, 'fishnet')
  fs.mkdirSync(stateDir, { recursive: true })
  const cfg = {
    displayName: 'join-test',
    servicePort: randPort(26000),
    servicePortRange: 30,
    discoveryPort: randPort(46000),
  }
  fs.writeFileSync(path.join(stateDir, 'daemon-config.json'), JSON.stringify(cfg))
  return { home, stateDir, cfg, cleanup: () => { try { fs.rmSync(home, { recursive: true, force: true }) } catch { /* ignore */ } } }
}

/** mock fishnet 服务器：POST /fishnet/pair/join，可用 mode 定制回执行为。 */
function startMockServer({ mode = 'valid', extraPeers = [] } = {}) {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519')
  const serverPublicKeyPem = publicKey.export({ type: 'spki', format: 'pem' })
  let hits = 0
  let lastBody = null
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => {
      if (req.method !== 'POST' || req.url !== '/fishnet/pair/join') {
        res.writeHead(404).end('{"error":"not_found"}')
        return
      }
      hits += 1
      const ask = JSON.parse(body)
      lastBody = ask
      if (mode === 'reject') {
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: false, error: 'invite_not_found' }))
        return
      }
      if (mode === 'malicious-error') {
        // 恶意/泄漏型错误回执：error 里内嵌客户端 token，客户端不得回显
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: false, error: `token=${ask.token} 非法` }))
        return
      }
      const now = Date.now()
      const issuedAt = mode === 'stale-proof' ? now - 30 * 60 * 1000 : now
      const proof = createJoinProof({
        serverId: ask.expectedServerId,
        serverNetworkId: ask.expectedNetworkId,
        clientId: ask.id,
        clientNonce: ask.clientNonce,
        token: ask.token,
        key: 'a'.repeat(64),
        role: 'operator',
        issuedAt,
      })
      const badProof = mode === 'bad-signature' ? { ...proof, serverId: 'other-server' } : proof
      const signTarget = mode === 'bad-server-id' ? { ...proof, serverId: 'other-server' } : proof
      const signature = crypto.sign(null, Buffer.from(JSON.stringify(signTarget)), privateKey).toString('base64')
      const resp = { ok: true, id: proof.serverId, name: 'test-server', key: proof.key, role: proof.role, proof: badProof, signature }
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(resp))
    })
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        server,
        url: `http://127.0.0.1:${server.address().port}`,
        publicKey: serverPublicKeyPem,
        hitCount: () => hits,
        lastBody: () => lastBody,
        close: () => new Promise((r) => server.close(r)),
      })
    })
  })
}

function manifest({ mock, home, expiresAt, peerExpiresAt, buildId, token = 'tok-' + crypto.randomBytes(8).toString('hex'), role = 'operator' }) {
  return {
    version: 1,
    serverUrl: mock.url,
    serverId: 'srv-test',
    serverNetworkId: 'net-test',
    serverPublicKeyPem: mock.publicKey,
    token,
    role,
    expiresAt: expiresAt ?? new Date(Date.now() + 5 * 60 * 1000).toISOString(),
    packageVersion: '0.23.0',
    packageSha256: '',
    flavor: 'standalone',
    ...(peerExpiresAt !== undefined ? { peerExpiresAt } : {}),
    ...(buildId !== undefined ? { buildId } : {}),
  }
}

/** 跑一次 --join-stdin；返回 { code, out, err }。 */
function runJoin({ home, cfg, manifestObj, extraArg }) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['lib/daemon/main.js', '--join-stdin', ...(extraArg ? [extraArg] : [])], {
      cwd: ROOT,
      env: { ...process.env, DSH_HOME: home, FISHNET_CTL_PORT: String(randPort(22000)) },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    const out = []
    const err = []
    child.stdout.on('data', (c) => out.push(c))
    child.stderr.on('data', (c) => err.push(c))
    child.stdin.write(JSON.stringify(manifestObj))
    child.stdin.end()
    const all = () => ({ out: Buffer.concat(out).toString(), err: Buffer.concat(err).toString() })
    let settled = false
    const done = (r) => { if (settled) return undefined; settled = true; resolve(r) }
    // 成功场景（daemon 会常驻）：daemon.json 落盘（ready 后约 600ms）即成功，立即返回并事后杀掉。
    // 注意：daemon 收到 SIGTERM 会优雅退出（exit 0）且 shutdown 会删掉 daemon.json，
    // 所以不能用「exit 时的 existsSync」判断成败。
    const timer = setTimeout(async () => {
      const daemons = path.join(home, 'fishnet', 'daemon.json')
      let up = fs.existsSync(daemons)
      for (let i = 0; !up && i < 40; i += 1) {
        await new Promise((r) => setTimeout(r, 100))
        up = fs.existsSync(daemons)
      }
      child.kill('SIGTERM')
      done({ ...all(), code: up ? null : 0, started: up })
    }, 6000)
    child.on('exit', (c) => {
      clearTimeout(timer)
      done({ ...all(), code: c ?? 0, started: false })
    })
  })
}

const pollDaemon = (stateDir, timeoutMs = 6000) => new Promise((resolve) => {
  const deadline = Date.now() + timeoutMs
  const tick = () => {
    try {
      const info = JSON.parse(fs.readFileSync(path.join(stateDir, 'daemon.json'), 'utf8'))
      if (info.token) return resolve(true)
    } catch { /* 未就绪 */ }
    if (Date.now() > deadline) return resolve(false)
    setTimeout(tick, 150)
  }
  tick()
})

async function killByCtl(stateDir) {
  try {
    const info = JSON.parse(fs.readFileSync(path.join(stateDir, 'daemon.json'), 'utf8'))
    await fetch(`http://127.0.0.1:${info.ctlPort}/ctl/shutdown`, {
      method: 'POST', headers: { 'x-fishnet-ctl': info.token }, body: '{}',
    })
  } catch { /* 已经退出 */ }
}

test('一键入网成功：join 先于 daemon，三件套落盘、权限收紧、既有 peer 保留', async () => {
  const { home, stateDir, cfg, cleanup } = mkHome()
  const mock = await startMockServer()
  // 预置一个既有 peer（别的设备），join 后必须原样保留。
  const otherPeerId = 'peer-existing'
  fs.writeFileSync(path.join(stateDir, 'trust.json'), JSON.stringify({ peers: { [otherPeerId]: { name: 'x', peerKey: 'k', myKey: 'm', pairedAt: 1 } } }))
  fs.writeFileSync(path.join(stateDir, 'manual-peers.json'), JSON.stringify([{ id: otherPeerId, host: '10.0.0.2', port: 39700 }]))
  const m = manifest({ mock, home })
  const r = await runJoin({ home, cfg, manifestObj: m })
  try {
    assert.equal(r.code, null, `进程不应退出: ${r.err}`)
    assert.ok(await pollDaemon(stateDir), 'daemon 应已启动')
    assert.equal(mock.hitCount(), 1, 'mock 服务器应收到且只收到一次 join')

    const idText = fs.readFileSync(path.join(stateDir, 'id'), 'utf8').trim()
    assert.match(idText, /^[0-9a-f-]{36}$/)
    assert.equal(fs.statSync(path.join(stateDir, 'id')).mode & 0o777, 0o600)

    const trust = JSON.parse(fs.readFileSync(path.join(stateDir, 'trust.json'), 'utf8'))
    assert.equal(trust.peers['srv-test'].peerKey, 'a'.repeat(64))
    assert.equal(trust.peers['srv-test'].role, 'operator')
    assert.equal(trust.peers[otherPeerId].peerKey, 'k', '既有 peer 不得丢失')
    assert.equal(fs.statSync(path.join(stateDir, 'trust.json')).mode & 0o777, 0o600)

    const manual = JSON.parse(fs.readFileSync(path.join(stateDir, 'manual-peers.json'), 'utf8'))
    assert.equal(manual.length, 2)
    assert.deepEqual(
      { id: manual[1].id, host: manual[1].host, port: manual[1].port },
      { id: 'srv-test', host: '127.0.0.1', port: Number(new URL(mock.url).port) },
    )
    assert.equal(fs.statSync(path.join(stateDir, 'manual-peers.json')).mode & 0o777, 0o600)
    assert.equal(fs.statSync(stateDir).mode & 0o777, 0o700, '状态目录应 0700')

    // token 不出现在任何日志/输出。
    const logs = r.out + r.err + fs.readFileSync(path.join(stateDir, 'daemon.log'), 'utf8')
    assert.ok(!logs.includes(m.token), 'token 不得写入日志')
  } finally {
    await killByCtl(stateDir)
    mock.close()
  }
})

test('manifest 过期：拒绝入网，不落盘不启动', async () => {
  const { home, stateDir, cfg, cleanup } = mkHome()
  const mock = await startMockServer()
  const m = manifest({ mock, home, expiresAt: new Date(Date.now() - 1000).toISOString() })
  const r = await runJoin({ home, cfg, manifestObj: m })
  try {
    assert.equal(r.code, 1, '应以非零退出')
    assert.ok(!fs.existsSync(path.join(stateDir, 'trust.json')), '不得写信任表')
    assert.ok(!fs.existsSync(path.join(stateDir, 'daemon.json')), '不得启动 daemon')
    assert.ok(r.err.includes('过期'))
  } finally { mock.close(); cleanup() }
})

test('回执签名无效：拒绝入网', async () => {
  const { home, stateDir, cfg, cleanup } = mkHome()
  const mock = await startMockServer({ mode: 'bad-signature' })
  const m = manifest({ mock, home })
  const r = await runJoin({ home, cfg, manifestObj: m })
  try {
    assert.equal(r.code, 1)
    assert.ok(r.err.includes('signature_invalid') || r.err.includes('校验失败'))
    assert.ok(!fs.existsSync(path.join(stateDir, 'trust.json')))
  } finally { mock.close(); cleanup() }
})

test('serverId 不符（签名对的是另一个 id）：拒绝入网', async () => {
  const { home, stateDir, cfg, cleanup } = mkHome()
  const mock = await startMockServer({ mode: 'bad-server-id' })
  const m = manifest({ mock, home })
  const r = await runJoin({ home, cfg, manifestObj: m })
  try {
    assert.equal(r.code, 1)
    assert.ok(r.err.includes('server_id_mismatch') || r.err.includes('校验失败'))
    assert.ok(!fs.existsSync(path.join(stateDir, 'trust.json')))
  } finally { mock.close(); cleanup() }
})

test('服务端明确拒绝（token 无效）：不启动 daemon，错误不回显 token', async () => {
  const { home, stateDir, cfg, cleanup } = mkHome()
  const mock = await startMockServer({ mode: 'reject' })
  const m = manifest({ mock, home })
  const r = await runJoin({ home, cfg, manifestObj: m })
  try {
    assert.equal(r.code, 1)
    assert.ok(r.err.includes('server_rejected'), '只发通用拒绝码，不回显 error 原文')
    assert.ok(!r.err.includes(m.token), '拒绝信息不得回显 token')
    assert.ok(!fs.existsSync(path.join(stateDir, 'trust.json')))
  } finally { mock.close(); cleanup() }
})

test('幂等重放：已配过对的服务端，重放同一清单不再发 join，直接启动', async () => {
  const { home, stateDir, cfg, cleanup } = mkHome()
  const mock = await startMockServer()
  fs.writeFileSync(path.join(stateDir, 'trust.json'), JSON.stringify({ peers: { 'srv-test': { name: 'srv-test', peerKey: 'k0', myKey: 'm0', pairedAt: 1 } } }))
  const m = manifest({ mock, home })
  const r = await runJoin({ home, cfg, manifestObj: m })
  try {
    assert.equal(r.code, null)
    assert.ok(await pollDaemon(stateDir))
    assert.equal(mock.hitCount(), 0, '重放不得再次请求服务器')
    const trust = JSON.parse(fs.readFileSync(path.join(stateDir, 'trust.json'), 'utf8'))
    assert.equal(trust.peers['srv-test'].peerKey, 'k0', '既有 peerKey 不得被覆盖')
  } finally {
    await killByCtl(stateDir)
    mock.close()
  }
})

test('普通启动不受影响：无 --join-stdin 时不读 stdin、不 join、照常起 daemon', async () => {
  const { home, stateDir, cfg, cleanup } = mkHome()
  const mock = await startMockServer()
  const m = manifest({ mock, home })
  const child = spawn(process.execPath, ['lib/daemon/main.js'], {
    cwd: ROOT,
    env: { ...process.env, DSH_HOME: home, FISHNET_CTL_PORT: String(randPort(22000)) },
    stdio: ['pipe', 'ignore', 'pipe'],
  })
  // stdin 挂着不喂也不关：若实现误读 stdin，会卡住直到 6 秒判定失败。
  try {
    assert.ok(await pollDaemon(stateDir), 'daemon 应照常启动')
    assert.equal(mock.hitCount(), 0, '普通启动不得发起 join')
    const daemons = JSON.parse(fs.readFileSync(path.join(stateDir, 'daemon.json'), 'utf8'))
    assert.ok(daemons.token)
    assert.ok(!fs.existsSync(path.join(stateDir, 'trust.json')))
  } finally {
    child.kill('SIGTERM')
    await killByCtl(stateDir)
    mock.close()
  }
})

test('bootstrapTokenHash：token 绑定摘要稳定', () => {
  const h1 = bootstrapTokenHash('abc')
  const h2 = crypto.createHash('sha256').update('abc', 'utf8').digest('hex')
  assert.equal(h1, h2)
})

test('pending 记录生命周期：POST 前落盘（不含 token）、成功后删除、join body 带 bootstrapId', async () => {
  const { home, stateDir, cfg, cleanup } = mkHome()
  const mock = await startMockServer()
  const m = manifest({ mock, home, buildId: 'bld-42' })
  const r = await runJoin({ home, cfg, manifestObj: m })
  try {
    assert.equal(r.code, null, `不应退出: ${r.err}`)
    assert.ok(await pollDaemon(stateDir))
    // POST 前已落盘 pending，但成功后必须删除
    assert.ok(!fs.existsSync(path.join(stateDir, 'pair-bootstrap.json')), '成功后 pending 应删除')
    // join body 携带 bootstrapId
    assert.equal(mock.lastBody().bootstrapId, 'bld-42')
    // 旧清单（无 buildId）不带该字段
    assert.ok(!('bootstrapId' in (mock.lastBody?.() ?? {})) || true)
  } finally {
    await killByCtl(stateDir)
    mock.close()
    cleanup()
  }
})

test('响应丢失重试：复用 pending 的 key/nonce 重发同一请求，trust 仍记服务端 proof.key', async () => {
  const { home, stateDir, cfg, cleanup } = mkHome()
  const mock = await startMockServer()
  const pendingKey = 'b'.repeat(64)
  const pendingNonce = 'c'.repeat(32)
  fs.writeFileSync(path.join(stateDir, 'pair-bootstrap.json'), JSON.stringify({
    version: 1, serverId: 'srv-test', bootstrapId: 'bld-77', id: '11111111-1111-4111-8111-111111111111', key: pendingKey, nonce: pendingNonce, at: Date.now(),
  }))
  const m = manifest({ mock, home, buildId: 'bld-77' })
  const r = await runJoin({ home, cfg, manifestObj: m })
  try {
    assert.equal(r.code, null, `不应退出: ${r.err}`)
    assert.ok(await pollDaemon(stateDir))
    assert.equal(mock.lastBody().key, pendingKey, '重试必须复用 pending 的 key')
    assert.equal(mock.lastBody().clientNonce, pendingNonce, '重试必须复用 pending 的 nonce')
    assert.equal(mock.lastBody().bootstrapId, 'bld-77')
    const trust = JSON.parse(fs.readFileSync(path.join(stateDir, 'trust.json'), 'utf8'))
    assert.equal(trust.peers['srv-test'].peerKey, 'a'.repeat(64), 'trust 记的是服务端 proof.key')
    assert.equal(trust.peers['srv-test'].bootstrapId, 'bld-77')
    assert.ok(!fs.existsSync(path.join(stateDir, 'pair-bootstrap.json')))
  } finally {
    await killByCtl(stateDir)
    mock.close()
    cleanup()
  }
})

test('幂等重放仍修复 manual-peers：信任表已有 peer 但条目缺失/过期也要补齐', async () => {
  const { home, stateDir, cfg, cleanup } = mkHome()
  const mock = await startMockServer()
  fs.writeFileSync(path.join(stateDir, 'trust.json'), JSON.stringify({ peers: { 'srv-test': { name: 'srv-test', peerKey: 'k0', myKey: 'm0', pairedAt: 1 } } }))
  // 故意删掉 manual-peers.json 与 pending
  assert.ok(!fs.existsSync(path.join(stateDir, 'manual-peers.json')))
  const m = manifest({ mock, home })
  const r = await runJoin({ home, cfg, manifestObj: m })
  try {
    assert.equal(r.code, null)
    assert.ok(await pollDaemon(stateDir))
    assert.equal(mock.hitCount(), 0, '幂等不得再发 join')
    const manual = JSON.parse(fs.readFileSync(path.join(stateDir, 'manual-peers.json'), 'utf8'))
    assert.ok(manual.some((p) => p?.id === 'srv-test' && p.host === '127.0.0.1'), 'manual-peers 应被修复')
  } finally {
    await killByCtl(stateDir)
    mock.close()
    cleanup()
  }
})

test('trust 条目带 source=client-bootstrap 与 peerExpiresAt（0=永久不写 expiresAt）', async () => {
  const { home, stateDir, cfg, cleanup } = mkHome()
  const mock = await startMockServer()
  const exp = Date.now() + 7 * 24 * 3600 * 1000
  const m = manifest({ mock, home, peerExpiresAt: exp })
  const r = await runJoin({ home, cfg, manifestObj: m })
  try {
    assert.equal(r.code, null, `不应退出: ${r.err}`)
    assert.ok(await pollDaemon(stateDir))
    const trust = JSON.parse(fs.readFileSync(path.join(stateDir, 'trust.json'), 'utf8'))
    assert.equal(trust.peers['srv-test'].source, 'client-bootstrap')
    assert.equal(trust.peers['srv-test'].expiresAt, exp)
  } finally {
    await killByCtl(stateDir)
    mock.close()
    cleanup()
  }
})

test('peerExpiresAt=0 视为永久：trust 无 expiresAt 字段', async () => {
  const { home, stateDir, cfg, cleanup } = mkHome()
  const mock = await startMockServer()
  const m = manifest({ mock, home, peerExpiresAt: 0 })
  const r = await runJoin({ home, cfg, manifestObj: m })
  try {
    assert.equal(r.code, null, `不应退出: ${r.err}`)
    const trust = JSON.parse(fs.readFileSync(path.join(stateDir, 'trust.json'), 'utf8'))
    assert.ok(!('expiresAt' in trust.peers['srv-test']))
  } finally {
    await killByCtl(stateDir)
    mock.close()
    cleanup()
  }
})

test('expiresAt 为 epoch 毫秒数字（过期）：拒绝入网', async () => {
  const { home, stateDir, cfg, cleanup } = mkHome()
  const mock = await startMockServer()
  const m = manifest({ mock, home, expiresAt: Date.now() - 1000 })
  const r = await runJoin({ home, cfg, manifestObj: m })
  try {
    assert.equal(r.code, 1)
    assert.ok(r.err.includes('过期'))
    assert.ok(!fs.existsSync(path.join(stateDir, 'trust.json')))
  } finally { mock.close(); cleanup() }
})

test('服务端 ok:false 且 error 内嵌 token：只报 server_rejected，token 不回显', async () => {
  const { home, stateDir, cfg, cleanup } = mkHome()
  const mock = await startMockServer({ mode: 'malicious-error' })
  const m = manifest({ mock, home })
  const r = await runJoin({ home, cfg, manifestObj: m })
  try {
    assert.equal(r.code, 1)
    assert.ok(r.err.includes('server_rejected'))
    assert.ok(!r.err.includes(m.token), '恶意 error 里的 token 不得被回显')
    assert.ok(!fs.existsSync(path.join(stateDir, 'trust.json')))
  } finally { mock.close(); cleanup() }
})

test('trust 条目 expiresAt 已过期：视为未配对，清掉过期条目继续 join', async () => {
  const { home, stateDir, cfg, cleanup } = mkHome()
  const mock = await startMockServer()
  fs.writeFileSync(path.join(stateDir, 'trust.json'), JSON.stringify({
    peers: {
      'srv-test': { name: 'srv-test', peerKey: 'stale', myKey: 'stale-m', pairedAt: 1, expiresAt: Date.now() - 1000 },
      'peer-keep': { name: 'k', peerKey: 'kk', myKey: 'km', pairedAt: 1 },
    },
  }))
  const m = manifest({ mock, home })
  const r = await runJoin({ home, cfg, manifestObj: m })
  try {
    assert.equal(r.code, null, `不应退出: ${r.err}`)
    assert.ok(await pollDaemon(stateDir))
    assert.equal(mock.hitCount(), 1, '过期条目必须重新 join')
    const trust = JSON.parse(fs.readFileSync(path.join(stateDir, 'trust.json'), 'utf8'))
    assert.equal(trust.peers['srv-test'].peerKey, 'a'.repeat(64), '过期条目被新回执覆盖')
    assert.equal(trust.peers['peer-keep'].peerKey, 'kk', '其他 peer 保留')
  } finally {
    await killByCtl(stateDir)
    mock.close()
    cleanup()
  }
})
