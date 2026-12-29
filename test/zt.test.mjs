/**
 * zt.test.mjs —— lib/lan/zt.js 的单测（node:test，注入 fetchImpl 假对象）。
 *
 * 覆盖：
 *   - createNetwork 的两次调用序列（POST 创建 + PUT 完整配置）
 *   - authorize 的 member PUT/POST body（带 IP / 不带 IP 走池分配）
 *   - listMembers 解析 {member:{}} → 数组
 *   - deleteNetwork 对 404 幂等
 *   - 401 → zt_auth_failed；网络错误/超时 → zt_unreachable(retryable)
 *   - nwid 冲突重试、cidr 自动选择
 *   - authtoken 懒读 + mtime 变化重读
 * 真机冒烟（可选）：控制器可达时创建临时网络→列成员→删除，失败不影响本测试绿。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { createZt } from '../lib/lan/zt.js'

/**
 * 构造一个可编程的 Response-like：{ ok, status, json(), text() }。
 */
const resLike = (status, json) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => json,
  text: async () => JSON.stringify(json),
})

/**
 * 假 fetch：按 method+url 路由到 handlers（正则或函数），并记录全部调用。
 * handlers: [{ match: RegExp|fn, reply: (m,url,body)=>{status,json} }]
 */
function makeFetch(handlers) {
  const calls = []
  const fetchImpl = async (url, init = {}) => {
    const body = init.body === undefined ? null : JSON.parse(init.body)
    const rec = { method: init.method, url, body, headers: init.headers, signal: init.signal }
    calls.push(rec)
    for (const h of handlers) {
      const hit = typeof h.match === 'function' ? h.match(rec) : h.match.test(rec.url)
      if (hit) return resLike(...h.reply(rec))
    }
    return resLike(404, { error: 'no handler' })
  }
  fetchImpl.calls = calls
  return fetchImpl
}

/** 临时 authtoken 文件：返回 { file, read(), write(content) }。 */
function makeTokenFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fishnet-zt-'))
  const file = path.join(dir, 'authtoken.secret')
  let tick = 0
  return {
    file,
    read: () => fs.readFileSync(file, 'utf8'),
    write: (content) => {
      fs.writeFileSync(file, content)
      // 拨到必然不同的 mtime（同一毫秒内的两次 write 可能 mtime 相同），触发缓存失效
      tick += 1
      fs.utimesSync(file, new Date(tick * 2000), new Date(tick * 2000 + 1))
    },
  }
}

test('createNetwork：POST 创建 + PUT 完整配置的两次调用序列', async () => {
  const token = makeTokenFile()
  token.write('tok-create')
  const nwid = 'fce5d942ab012345'
  const fetchImpl = makeFetch([
    { match: (r) => r.method === 'GET' && r.url.endsWith('/status'), reply: () => [200, { address: 'fce5d942ab' }] },
    { match: (r) => r.method === 'GET' && r.url.endsWith('/controller/network'), reply: () => [200, []] },
    { match: (r) => r.method === 'POST' && r.url.endsWith(`/controller/network/${nwid}`), reply: () => [200, { id: nwid }] },
    { match: (r) => r.method === 'PUT' && r.url.endsWith(`/controller/network/${nwid}`), reply: (r) => [200, { id: nwid, ...r.body }] },
  ])
  const zt = createZt({
    authtokenFile: token.file,
    fetchImpl,
    randomBytesImpl: () => Buffer.from('012345', 'hex'), // nwid = fce5d942ab012345（控制器地址+6位）
  })
  const out = await zt.createNetwork({ name: 'sess-a', cidr: '10.147.42.0/24' })

  assert.equal(out.nwid, nwid)
  assert.match(out.nwid, /^fce5d942ab[0-9a-f]{6}$/)
  assert.equal(out.cidr, '10.147.42.0/24')
  // 四次调用：GET 查重 → GET /status 读控制器地址 → POST 创建（`{}` body）→ PUT 配置
  assert.deepEqual(fetchImpl.calls.map((c) => `${c.method} ${c.url.replace(/^https?:\/\/[^/]+/, '')}`), [
    'GET /controller/network',
    'GET /status',
    `POST /controller/network/${nwid}`,
    `PUT /controller/network/${nwid}`,
  ])
  assert.deepEqual(fetchImpl.calls[2].body, {}) // 创建 body 传 `{}`（零长度 POST 控制器会挂）
  const put = fetchImpl.calls[3].body
  assert.equal(put.name, 'sess-a')
  assert.equal(put.private, true)
  assert.deepEqual(put.v4AssignMode, { zt: true })
  assert.deepEqual(put.ipAssignmentPools, [{ rangeStart: '10.147.42.10', rangeEnd: '10.147.42.200' }])
  assert.deepEqual(put.routes, [{ target: '10.147.42.0/24', via: null }])
  assert.equal(put.multicastRecipientLimit, undefined) // 不覆盖默认，广播保持可用
  // 鉴权头 X-ZT1-Auth 来自 token 文件
  assert.equal(fetchImpl.calls[0].headers['X-ZT1-Auth'], 'tok-create')
})

test('authorize：member 配置 body（带 IP 与不带 IP 走池分配）', async () => {
  const token = makeTokenFile()
  token.write('tok-auth')
  const nwid = 'ffaaaaaaaaaaaaaa'
  const seen = []
  const fetchImpl = makeFetch([
    {
      match: (r) => r.method === 'POST' && r.url.includes(`/member/${r.url.split('/').pop()}`),
      reply: (r) => {
        seen.push(r.body)
        return [200, { ...r.body }]
      },
    },
  ])
  const zt = createZt({ authtokenFile: token.file, fetchImpl, randomBytesImpl: () => Buffer.alloc(7, 0xaa) })
  await zt.authorize(nwid, 'member-1', '10.147.42.33')
  await zt.authorize(nwid, 'member-2')
  assert.deepEqual(seen[0], { authorized: true, ipAssignments: ['10.147.42.33'] })
  assert.deepEqual(seen[1], { authorized: true }) // 不带 ipAssignments → 控制器池自动分配
  // deauthorize 用同一个端点，body authorized:false
  await zt.deauthorize(nwid, 'member-1')
  assert.deepEqual(seen[2], { authorized: false })
})

test('listMembers：{member:{}} 映射解析成数组；getMemberIp 取第一个 IP', async () => {
  const token = makeTokenFile()
  token.write('tok-list')
  const nwid = 'ffbbbbbbbbbbbbbb'
  const fetchImpl = makeFetch([
    { match: (r) => r.method === 'GET' && r.url.endsWith(`/controller/network/${nwid}/member`), reply: () => [200, {
      'member-a': { authorized: true, ipAssignments: ['10.147.42.11'] },
      'member-b': { authorized: false, ipAssignments: [] },
    }] },
    { match: (r) => r.method === 'GET' && r.url.endsWith('/member/member-a'), reply: () => [200, { authorized: true, ipAssignments: ['10.147.42.11', '10.147.42.12'] }] },
    { match: (r) => r.method === 'GET' && r.url.endsWith('/member/member-b'), reply: () => [200, { authorized: false, ipAssignments: [] }] },
  ])
  const zt = createZt({ authtokenFile: token.file, fetchImpl })
  const members = await zt.listMembers(nwid)
  assert.equal(members.length, 2)
  const a = members.find((m) => m.id === 'member-a')
  assert.equal(a.authorized, true)
  assert.deepEqual(a.ipAssignments, ['10.147.42.11'])
  const b = members.find((m) => m.id === 'member-b')
  assert.equal(b.authorized, false)
  assert.deepEqual(b.ipAssignments, [])

  const ip = await zt.getMemberIp(nwid, 'member-a')
  assert.equal(ip, '10.147.42.11')
  const none = await zt.getMemberIp(nwid, 'member-b')
  assert.equal(none, null)
})

test('deleteNetwork：404 幂等不报错', async () => {
  const token = makeTokenFile()
  token.write('tok-del')
  const nwid = 'ffcccccccccccccc'
  let status = 200
  const fetchImpl = makeFetch([
    { match: (r) => r.method === 'DELETE' && r.url.endsWith(`/controller/network/${nwid}`), reply: () => [status, {}] },
  ])
  const zt = createZt({ authtokenFile: token.file, fetchImpl })
  await zt.deleteNetwork(nwid) // 200 正常删除
  status = 404
  await zt.deleteNetwork(nwid) // 二次删除 404 → 幂等
  assert.equal(fetchImpl.calls.length, 2)
})

test('401/403 → zt_auth_failed；非404其它状态 → zt_http_<status>', async () => {
  const token = makeTokenFile()
  token.write('tok-bad')
  for (const status of [401, 403]) {
    const fetchImpl = makeFetch([{ match: () => true, reply: () => [status, { error: 'denied' }] }])
    const zt = createZt({ authtokenFile: token.file, fetchImpl })
    await assert.rejects(zt.listNetworks(), (err) => {
      assert.equal(err.code, 'zt_auth_failed')
      assert.equal(err.status, status)
      return true
    })
  }
  const fetchImpl = makeFetch([{ match: () => true, reply: () => [404, {}] }])
  const zt = createZt({ authtokenFile: token.file, fetchImpl })
  await assert.rejects(zt.listNetworks(), (err) => {
    assert.equal(err.code, 'zt_http_404')
    return true
  })
})

test('网络错误 → zt_unreachable(retryable)；超时 → zt_unreachable(retryable)', async () => {
  const token = makeTokenFile()
  token.write('tok-net')
  // 1) ECONNREFUSED 类硬错
  await assert.rejects(
    createZt({ authtokenFile: token.file, fetchImpl: async () => { const e = new Error('connect ECONNREFUSED'); e.code = 'ECONNREFUSED'; throw e } }).listNetworks(),
    (err) => {
      assert.equal(err.code, 'zt_unreachable')
      assert.equal(err.retryable, true)
      return true
    },
  )
  // 2) 超时：注入的 fetch 观察 abort 信号，被 abort 时抛 AbortError
  const hang = async (url, init = {}) => new Promise((resolve, reject) => {
    init.signal?.addEventListener('abort', () => {
      const e = new Error('The operation was aborted')
      e.name = 'AbortError'
      reject(e)
    })
  })
  const zt = createZt({ authtokenFile: token.file, fetchImpl: hang, timeoutMs: 120 })
  const t0 = Date.now()
  await assert.rejects(zt.listNetworks(), (err) => {
    assert.equal(err.code, 'zt_unreachable')
    assert.equal(err.retryable, true)
    return true
  })
  assert.ok(Date.now() - t0 < 3000, '超时应按时触发而不是挂死')
})

test('nwid 冲突重试：生成的 id 撞上既有网络时重新生成', async () => {
  const token = makeTokenFile()
  token.write('tok-conflict')
  const conflictId = 'fce5d942ab012345'
  const freshId = 'fce5d942ababcdef'
  const created = []
  const fetchImpl = makeFetch([
    { match: (r) => r.method === 'GET' && r.url.endsWith('/status'), reply: () => [200, { address: 'fce5d942ab' }] },
    { match: (r) => r.method === 'GET' && r.url.endsWith('/controller/network'), reply: () => [200, [conflictId]] },
    { match: (r) => r.method === 'GET' && r.url.endsWith(`/controller/network/${conflictId}`), reply: () => [200, { name: '已占用', routes: [{ target: '10.147.20.0/24', via: null }] }] },
    { match: (r) => r.method === 'POST' && r.url.includes('/controller/network/'), reply: (r) => {
      created.push(r.url)
      return [200, {}]
    } },
    { match: (r) => r.method === 'PUT' && r.url.includes('/controller/network/'), reply: () => [200, {}] },
  ])
  // 第一次随机返回冲突 id（6 位撞车），之后返回新 id
  let flip = false
  const zt = createZt({
    authtokenFile: token.file,
    fetchImpl,
    randomBytesImpl: () => {
      if (flip) return Buffer.from('abcdef', 'hex')
      flip = true
      return Buffer.from('012345', 'hex')
    },
  })
  const out = await zt.createNetwork({ name: 'sess-b' })
  assert.equal(out.nwid, freshId)
  // 只对最终 nwid 做了一次创建，且配置的 cidr 避开了已占用的 10.147.20.0/24
  assert.deepEqual(created, [`http://127.0.0.1:9993/controller/network/${freshId}`])
  assert.match(out.cidr, /^10\.147\.(?!20\.)\d+\.0\/24$/)
  assert.notEqual(out.cidr, '10.147.20.0/24')
})

test('cidr 自动选择：跳过已占用的 10.147.X.0/24（X 从 20 起随机）', async () => {
  const token = makeTokenFile()
  token.write('tok-cidr')
  const fetchImpl = makeFetch([
    { match: (r) => r.method === 'GET' && r.url.endsWith('/status'), reply: () => [200, { address: 'fce5d942ab' }] },
    { match: (r) => r.method === 'GET' && r.url.endsWith('/controller/network'), reply: () => [200, ['n1', 'n2']] },
    { match: (r) => r.method === 'GET' && r.url.endsWith('/controller/network/n1'), reply: () => [200, { routes: [{ target: '10.147.30.0/24', via: null }] }] }, // routes 里的占用
    { match: (r) => r.method === 'GET' && r.url.endsWith('/controller/network/n2'), reply: () => [200, { ipAssignmentPools: [{ rangeStart: '10.147.55.10', rangeEnd: '10.147.55.200' }] }] }, // 池里的占用
    { match: (r) => r.method === 'POST' && r.url.includes('/controller/network/'), reply: () => [200, {}] },
    { match: (r) => r.method === 'PUT' && r.url.includes('/controller/network/'), reply: () => [200, {}] },
  ])
  // 第一个随机字节映射到 30（撞 n1），第二个映射到 55（撞 n2），第三个映射到 77（可用）
  const picks = [30, 55, 77]
  const zt = createZt({
    authtokenFile: token.file,
    fetchImpl,
    randomBytesImpl: () => Buffer.from([Math.max(0, (picks.shift() ?? 20) - 20)]),
  })
  const out = await zt.createNetwork({ name: 'sess-c' })
  assert.equal(out.cidr, '10.147.77.0/24')
  // PUT body 里的地址池与路由与 cidr 一致
  const put = fetchImpl.calls.find((c) => c.method === 'PUT')
  assert.deepEqual(put.body.ipAssignmentPools, [{ rangeStart: '10.147.77.10', rangeEnd: '10.147.77.200' }])
  assert.deepEqual(put.body.routes, [{ target: '10.147.77.0/24', via: null }])
})

test('authtoken 懒读 + mtime 变化后重读', async () => {
  const token = makeTokenFile()
  token.write('tok-v1')
  const seen = []
  const fetchImpl = makeFetch([
    { match: (r) => r.method === 'GET' && r.url.endsWith('/controller/network'), reply: (r) => {
      seen.push(r.headers['X-ZT1-Auth'])
      return [200, {}]
    } },
  ])
  const zt = createZt({ authtokenFile: token.file, fetchImpl })
  await zt.listNetworks()
  await zt.listNetworks() // 缓存命中，仍是 tok-v1
  token.write('tok-v2') // mtime 变化 → 下一请求重读
  await zt.listNetworks()
  assert.deepEqual(seen, ['tok-v1', 'tok-v1', 'tok-v2'])
})

// ---------- 真机冒烟（可选加分）：控制器可达才跑，失败不影响其它用例绿 ----------
test('真机冒烟：本地 ZeroTier 控制器 建网→列成员→删网', async (t) => {
  // 可达性探测（3s）
  let alive = false
  try {
    const probe = await fetch('http://127.0.0.1:9993/', { signal: AbortSignal.timeout(3000) })
    alive = [401, 403, 200].includes(probe.status)
  } catch { alive = false }
  if (!alive) return t.skip('本机 127.0.0.1:9993 不可达，跳过冒烟')

  // authtoken 读取：直接读不到时用 sudo -n cat 兜底（root 0600）
  let tokenContent = null
  const tokenPath = '/var/lib/zerotier-one/authtoken.secret'
  try {
    tokenContent = fs.readFileSync(tokenPath, 'utf8').trim()
  } catch {
    try {
      tokenContent = execFileSync('sudo', ['-n', 'cat', tokenPath], { encoding: 'utf8', timeout: 5000 }).trim()
    } catch {
      return t.skip('authtoken.secret 读不到（需要 root），跳过冒烟')
    }
  }

  // 把 token 放进临时文件（测试进程无 root，避免直接依赖系统路径）
  const token = makeTokenFile()
  token.write(tokenContent)
  const zt = createZt({ authtokenFile: token.file, timeoutMs: 10000 })
  const net = await zt.createNetwork({ name: `fishnet-smoke-${Date.now()}` })
  assert.match(net.nwid, /^[0-9a-f]{16}$/) // 控制器地址前缀 + 6 位随机（见 zt.js nwid 约束注释）
  assert.match(net.cidr, /^10\.147\.\d+\.0\/24$/)
  const conf = await zt.network(net.nwid) // 诊断读回
  assert.equal(conf.private, true)
  assert.deepEqual(conf.v4AssignMode, { zt: true })
  const members = await zt.listMembers(net.nwid)
  assert.equal(members.length, 0)
  const networks = await zt.listNetworks()
  assert.ok(Array.isArray(networks) && networks.includes(net.nwid))
  await zt.deleteNetwork(net.nwid)
  const after = await zt.listNetworks()
  assert.ok(!after.includes(net.nwid), '删除后网络应消失')
  console.log(`[冒烟] 通过：临时网络 ${net.nwid}（${net.cidr}）已创建→列成员(0)→删除`)
})
