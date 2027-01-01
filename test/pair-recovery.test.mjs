import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRegistry } from '../lib/registry.js'
import { createPeerTransport } from '../lib/peer-transport.js'

const indexSrc = readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8')
const registrySrc = readFileSync(new URL('../lib/registry.js', import.meta.url), 'utf8')
const toolsSrc = readFileSync(new URL('../lib/tools.js', import.meta.url), 'utf8')
const trustSrc = readFileSync(new URL('../lib/trust.js', import.meta.url), 'utf8')
const clientSrc = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')

test('面板 pair-request 携带 requestToken（跨版本 400 修复）', () => {
  const seg = indexSrc.slice(
    indexSrc.indexOf("'POST /fishnet/api/pair-request'"),
    indexSrc.indexOf("'POST /fishnet/api/pair-request-accept'"),
  )
  assert.match(seg, /const requestToken = makeKey\(\)/)
  assert.match(seg, /request: true, requestToken/)
  assert.match(seg, /\{ id, name: selfInfo\(\)\.name, key, requestToken, \.\.\.ownPairEndpoint\(\) \}/)
})

test('配对中间态落盘 pair-state.json 并按 TTL 恢复', () => {
  assert.match(indexSrc, /pair-state\.json/)
  assert.match(indexSrc, /hydratePairState\('pendingRequests'\)/)
  assert.match(indexSrc, /persistPairState/)
})

test('收到 pair/begin 与 pair/request 写入审计', () => {
  assert.match(indexSrc, /op: 'pair-begin'/)
  assert.match(indexSrc, /op: 'pair-request'/)
})

test('启动后实测端口写回 ports.json', () => {
  assert.match(indexSrc, /writePorts\(portFile, \{ servicePort, discoveryPort \}\)/)
})

test('registry 拒绝本机 id 通告（自环防护）', () => {
  const r = createRegistry({ timeoutMs: 60000, selfId: 'self-1' })
  assert.equal(r.upsert({ id: 'self-1', name: 'me', port: 39703 }, '127.0.0.1'), false)
  assert.equal(r.get('self-1'), undefined)
})

test('loopback 源通告不覆盖非 loopback 播种地址', () => {
  const r = createRegistry({ timeoutMs: 60000, selfId: 'self-1' })
  r.upsert({ id: 'p1', name: 'p', port: 4000, manual: true }, '10.0.0.5')
  r.upsert({ id: 'p1', name: 'p', port: 39700 }, '127.0.0.1')
  assert.equal(r.get('p1').host, '10.0.0.5')
  assert.equal(r.get('p1').port, 4000)
  r.upsert({ id: 'p1', name: 'p', port: 4001 }, '10.0.0.6')
  assert.equal(r.get('p1').host, '10.0.0.6')
  assert.equal(r.get('p1').port, 4001)
})

test('registry 源码包含播种保护与自环防护', () => {
  assert.match(registrySrc, /info\.id === selfId/)
  assert.match(registrySrc, /keepAddr/)
})

test('工具提示包含 10 分钟有效期与重发指引', () => {
  assert.match(toolsSrc, /10 分钟内有效/)
  assert.match(toolsSrc, /超时请重发/)
})

test('trust 原子写并保留 .bak 恢复点', () => {
  assert.match(trustSrc, /renameSync/)
  assert.match(trustSrc, /\.bak/)
})

test('pair/* 公开端点在无信任时可无签名直连（工具自锁回归修复）', async () => {
  const calls = []
  const transport = createPeerTransport({
    registry: { get: (id) => (id === 'p1' ? { id } : null) },
    sshPeers: { handles: () => false, request: async () => { throw new Error('no ssh') } },
    relay: { handles: () => false, request: async () => { throw new Error('no relay') } },
    peerUrl: (id, p) => `http://10.0.0.9:39703${p}`,
    signHeaders: () => { throw new Error('未与 p1 配对') },
    httpRequest: async (url, opts) => {
      calls.push({ url, headers: opts.headers })
      return { status: 200, json: { ok: true }, text: '' }
    },
    markPeer: () => {},
    logger: { warn() {} },
  })
  const r1 = await transport.request('p1', '/fishnet/pair/request', { id: 'x', key: 'k' }, 5000)
  assert.equal(r1.status, 200)
  assert.equal(calls[0].headers['content-type'], 'application/json')
  assert.equal(calls[0].headers['x-fishnet-key-v2'], undefined)
  await assert.rejects(
    () => transport.request('p1', '/fishnet/exec', { cmd: 'ls' }, 5000),
    /未与 p1 配对/,
  )
})

test('有信任记录时 pair/* 端点仍照常签名', async () => {
  const calls = []
  const transport = createPeerTransport({
    registry: { get: (id) => (id === 'p1' ? { id } : null) },
    sshPeers: { handles: () => false, request: async () => { throw new Error('no ssh') } },
    relay: { handles: () => false, request: async () => { throw new Error('no relay') } },
    peerUrl: (id, p) => `http://10.0.0.9:39703${p}`,
    signHeaders: () => ({ 'x-fishnet-key-v2': 'signed' }),
    httpRequest: async (url, opts) => {
      calls.push({ headers: opts.headers })
      return { status: 200, json: { ok: true }, text: '' }
    },
    markPeer: () => {},
    logger: { warn() {} },
  })
  await transport.request('p1', '/fishnet/pair/request', { id: 'x' }, 5000)
  assert.equal(calls[0].headers['x-fishnet-key-v2'], 'signed')
})

test('pair/confirm 回写落 dir:in 审计', () => {
  assert.match(indexSrc, /op: 'pair-confirm'/)
})

test('配对申请携带申请方服务端口，接收方用它回调确认', () => {
  assert.match(indexSrc, /ownPairEndpoint\(\)/)
  assert.match(indexSrc, /pairEndpoint\(req, body\)/)
  assert.match(indexSrc, /pairPeerUrl\(peerId, info, '\/fishnet\/pair\/confirm'\)/)
  // 申请阶段不能再把只有 myKey 的记录写进 trust，否则会显示“已配对”但验签失败
  assert.doesNotMatch(indexSrc, /trust\.put\(peerId, \{ myKey: key, name/)
  assert.doesNotMatch(indexSrc, /trust\.put\(peerId, \{ myKey: key2, name/)
})

test('pair/confirm 从 outgoing 回填 myKey', () => {
  const confirm = indexSrc.slice(
    indexSrc.indexOf("'POST /fishnet/pair/confirm'"),
    indexSrc.indexOf("'POST /fishnet/exec'"),
  )
  assert.match(confirm, /myKey: rec\.myKey/)
})

test('工具层配对申请带服务端口且不提前写 trust', () => {
  assert.match(toolsSrc, /\.\.\.endpoint/)
  assert.doesNotMatch(toolsSrc, /trust\.put\(args\.peer, \{ myKey/)
})

test('面板摄像头检查安全上下文并提供拍照扫码兜底', () => {
  assert.match(clientSrc, /photoScannerButton/)
  assert.match(clientSrc, /capture: 'environment'/)
  assert.match(clientSrc, /window\.isSecureContext === false/)
})
