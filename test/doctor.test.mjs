/**
 * doctor 体检模块单测：全部注入假 deps，不发真实网络请求、不开真实端口。
 * 覆盖：检查项齐全、单项探测抛错不中断整体、时钟偏移超限记 fail、
 * 全绿场景 summary.fail=0、formatDoctorText 渲染、总耗时 < 5s。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createDoctor, formatDoctorText } from '../lib/doctor.js'

/** 8 个检查项的固定顺序，与 lib/doctor.js 的 steps 对齐 */
const EXPECTED_IDS = [
  'nic', 'service', 'udp-broadcast', 'peers-reachable', 'clock-skew', 'trust-store', 'zt-controller', 'mtu-misc',
]

/** 假 os：两块非内部网卡（eth0 / eth1）+ 回环 */
const fakeOs = {
  hostname: () => 'doctor-test-host',
  homedir: () => '/tmp/fake-home',
  networkInterfaces: () => ({
    lo: [{ family: 'IPv4', internal: true, address: '127.0.0.1', cidr: '127.0.0.1/8' }],
    eth0: [{ family: 'IPv4', internal: false, address: '192.168.1.10', cidr: '192.168.1.10/24' }],
    eth1: [{ family: 'IPv4', internal: false, address: '10.0.0.5', cidr: '10.0.0.5/16' }],
  }),
}

/** 最小 Response 形状：doctor 只用 status/ok/json() */
const fakeRes = (status, body) => ({
  status,
  ok: status >= 200 && status < 300,
  json: async () => body,
})

/** 本机固定基准时钟，方便时钟偏移测试做确定性断言 */
const BASE_NOW = 1_700_000_000_000

/** 假 registry：一个在线可达、一个在线失联 */
const makeRegistry = () => ({
  list: () => ([
    { id: 'p-reachable', name: '可达机', host: '192.168.1.20', port: 39700, online: true, trusted: true, ageMs: 1200, rttMs: 3, via: 'udp', lastSeenAt: BASE_NOW },
    { id: 'p-lost', name: '失联机', host: '10.0.0.99', port: 39700, online: true, trusted: true, ageMs: 9000, rttMs: null, via: 'udp', lastSeenAt: BASE_NOW - 9000 },
  ]),
})

/** 假 trust：一条字段完整 */
const makeTrust = () => ({ list: () => ([{ id: 'p-reachable', name: '可达机', peerKey: 'x'.repeat(32), myKey: 'y'.repeat(32), role: 'operator' }]) })

const baseConfig = {
  servicePort: 39700,
  discoveryPort: 39700,
  replayWindowMs: 120000,
  auditLog: true,
  network: { enabled: false },
}

/**
 * 组装按 URL 分发的假 fetch：
 * - 127.0.0.1:39700/fishnet/healthz → 200 {ok,id,port,version,serverTime}
 * - 192.168.1.20:39700/fishnet/healthz → 200 + serverTime（可达对端）
 * - 10.0.0.99:39700/fishnet/healthz → 抛错（失联对端）
 * - 127.0.0.1:9993/status → 默认走 network.enabled=false，不会用到
 */
function makeFetch({ serviceBody, peerBody, serviceStatus = 200, peerLostThrows = true } = {}) {
  return async (url) => {
    const u = new URL(url)
    if (u.hostname === '127.0.0.1' && u.port === '39700' && u.pathname === '/fishnet/healthz') {
      if (serviceStatus !== 200) return fakeRes(serviceStatus, {})
      return fakeRes(200, serviceBody || { ok: true, id: 'self-id', port: 39700, version: '0.21.0-test', serverTime: BASE_NOW })
    }
    if (u.hostname === '192.168.1.20' && u.pathname === '/fishnet/healthz') {
      return fakeRes(200, peerBody || { ok: true, id: 'p-reachable', port: 39700, version: '0.20.1', serverTime: BASE_NOW })
    }
    if (u.hostname === '10.0.0.99') {
      if (peerLostThrows) throw new Error('connect EHOSTUNREACH 10.0.0.99')
      return fakeRes(200, peerBody || {})
    }
    throw new Error(`假 fetch 未覆盖的 URL：${url}`)
  }
}

/** 常用注入：假 os / 假 fetch / 假广播 / 假探活 / 假时钟 / 静默 logger */
function makeDeps(overrides = {}) {
  return {
    config: baseConfig,
    id: 'self-id',
    registry: makeRegistry(),
    trust: makeTrust(),
    fetchImpl: makeFetch({ peerLostThrows: false }), // 默认全绿：两个对端都可达
    udpLoopback: async () => ({ ok: true, why: '测试自环成功' }),
    netListenProbe: async () => false,
    osModule: fakeOs,
    now: () => BASE_NOW,
    logger: { warn: () => {}, info: () => {} },
    ...overrides,
  }
}

test('全绿场景：8 项齐全、顺序正确、fail=0、耗时 < 5s', async () => {
  const doctor = createDoctor(makeDeps())
  const t0 = Date.now()
  const report = await doctor.run()
  const wallMs = Date.now() - t0
  assert.deepEqual(report.checks.map((c) => c.id), EXPECTED_IDS)
  assert.equal(report.summary.fail, 0)
  assert.equal(report.checks.find((c) => c.id === 'service').level, 'ok')
  assert.equal(report.checks.find((c) => c.id === 'peers-reachable').level, 'ok')
  assert.equal(report.checks.find((c) => c.id === 'clock-skew').level, 'ok')
  assert.equal(report.checks.find((c) => c.id === 'nic').level, 'info') // 两块网卡 → info
  assert.equal(report.checks.find((c) => c.id === 'zt-controller').level, 'info') // 未启用网络层 → info
  assert.equal(typeof report.generatedAt, 'string')
  assert.ok(report.durationMs < 5000, `report.durationMs=${report.durationMs}`)
  assert.ok(wallMs < 5000, `真实耗时 ${wallMs}ms`)
  // service 检查应记录版本与端口
  assert.equal(report.checks.find((c) => c.id === 'service').detail.port, 39700)
  assert.equal(report.checks.find((c) => c.id === 'service').detail.version, '0.21.0-test')
})

test('service 探测三场景：200 正常 / 404 顺延命中 / 超时全挂记 fail', async () => {
  // 404 顺延命中：基础端口 404，+2 端口 200
  const shifted = createDoctor(makeDeps({
    fetchImpl: async (url) => {
      const u = new URL(url)
      if (u.pathname === '/fishnet/healthz' && (u.port === '39702' || (u.port === '39700' && false))) {
        return fakeRes(200, { ok: true, id: 'self-id', port: 39702, version: '0.21.0-test', serverTime: BASE_NOW })
      }
      if (u.port === '39700' && u.pathname === '/fishnet/healthz') return fakeRes(404, {})
      if (u.port === '39701' && u.pathname === '/fishnet/healthz') return fakeRes(404, {})
      if (u.port === '39702' && u.pathname === '/fishnet/healthz') {
        return fakeRes(200, { ok: true, id: 'self-id', port: 39702, version: '0.21.0-test', serverTime: BASE_NOW })
      }
      throw new Error(`uncovered ${url}`)
    },
  }))
  let report = await shifted.run()
  const svc = report.checks.find((c) => c.id === 'service')
  assert.equal(svc.level, 'ok')
  assert.equal(svc.detail.port, 39702, '顺延端口命中')

  // 全挂 + 端口也没人监听：fail + hint
  const dead = createDoctor(makeDeps({
    fetchImpl: async () => { throw new Error('connect ECONNREFUSED') },
    netListenProbe: async () => false,
  }))
  report = await dead.run()
  const deadSvc = report.checks.find((c) => c.id === 'service')
  assert.equal(deadSvc.level, 'fail')
  assert.ok(deadSvc.hint.includes('重启 DSH profile'), deadSvc.hint)
  assert.equal(report.summary.fail >= 1, true)

  // 挂死不返回（超时场景）：withTimeout 兜底，整体仍要出来且 < 5s
  // 只让本机服务探活挂死；对端探活仍走正常分发，避免把每个对端的 3s 独立超时叠加进来
  const t0 = Date.now()
  const hanging = createDoctor(makeDeps({
    fetchImpl: async (url) => {
      const u = new URL(url)
      if (u.hostname === '127.0.0.1' && u.port !== '9993') return new Promise(() => {})
      const inner = makeFetch()
      return inner(url)
    },
    netListenProbe: async () => true, // 端口在听但 HTTP 卡死 → 提示端口被占
  }))
  report = await hanging.run()
  assert.ok(Date.now() - t0 < 5000, '挂死 fetch 不应拖过 5s')
  assert.equal(report.checks.find((c) => c.id === 'service').level, 'fail')
})

test('单项抛错不中断整体：udpLoopback / fetchImpl / trust.list 抛错，其余检查照常出结果', async () => {
  const doctor = createDoctor(makeDeps({
    udpLoopback: async () => { throw new Error('boom-udp') },
    fetchImpl: async (url) => {
      const u = new URL(url)
      if (u.hostname === '10.0.0.99') throw new Error('EHOSTUNREACH')
      if (u.hostname === '127.0.0.1' && u.port === '39700') throw new Error('ECONNREFUSED-self')
      throw new Error(`uncovered ${url}`)
    },
    trust: { list: () => { throw new Error('trust-boom') } },
  }))
  const report = await doctor.run()
  assert.deepEqual(report.checks.map((c) => c.id), EXPECTED_IDS, '抛错后其余检查项必须齐全')
  const byId = Object.fromEntries(report.checks.map((c) => [c.id, c]))
  assert.equal(byId['udp-broadcast'].level, 'fail')
  assert.ok(byId['udp-broadcast'].summary.includes('boom-udp'))
  assert.equal(byId['trust-store'].level, 'fail')
  assert.equal(byId['mtu-misc'].level, 'info', '最后一项仍要执行')
  assert.equal(byId['nic'].level, 'info')
  // 各项失败均有中文 hint
  for (const c of report.checks) {
    if (c.level !== 'ok') assert.ok(c.hint && c.hint.length > 0, `${c.id} 缺 hint`)
  }
})

test('时钟偏移超限 → clock-skew fail，hint 提示对时；未超限 → ok', async () => {
  // 偏移 300s > replayWindowMs/2=60s
  const skewed = createDoctor(makeDeps({
    fetchImpl: makeFetch({ peerBody: { ok: true, id: 'p-reachable', port: 39700, version: '0.20.1', serverTime: BASE_NOW + 300000 } }),
  }))
  let report = await skewed.run()
  let skew = report.checks.find((c) => c.id === 'clock-skew')
  assert.equal(skew.level, 'fail')
  assert.ok(skew.hint.includes('NTP'), skew.hint)
  assert.ok(skew.summary.includes('300'), skew.summary)

  // 偏移 5s 在容差内
  const fine = createDoctor(makeDeps({
    fetchImpl: makeFetch({ peerBody: { ok: true, id: 'p-reachable', port: 39700, version: '0.20.1', serverTime: BASE_NOW + 5000 } }),
  }))
  report = await fine.run()
  skew = report.checks.find((c) => c.id === 'clock-skew')
  assert.equal(skew.level, 'ok')

  // 对端 healthz 无 serverTime → info
  const old = createDoctor(makeDeps({
    fetchImpl: makeFetch({ peerBody: { ok: true, id: 'p-reachable', port: 39700, version: '0.19.0' } }),
  }))
  report = await old.run()
  skew = report.checks.find((c) => c.id === 'clock-skew')
  assert.equal(skew.level, 'info')
  assert.ok(skew.summary.includes('版本过旧'))
})

test('失联对端 → peers-reachable warn，hint 列出失联名单；registry 为空 → info', async () => {
  // 默认场景里 10.0.0.99 抛错（失联），192.168.1.20 可达
  const report = await createDoctor(makeDeps({ fetchImpl: makeFetch() })).run()
  const peers = report.checks.find((c) => c.id === 'peers-reachable')
  assert.equal(peers.level, 'warn')
  assert.ok(peers.summary.includes('1/2'), peers.summary)
  assert.ok(peers.hint.includes('失联机') && peers.hint.includes('会话大厅'), peers.hint)
  const detail = peers.detail.peers.find((p) => p.name === '可达机')
  assert.equal(detail.ok, true)
  assert.ok(detail.rttMs != null, '可达对端应记录 rtt')

  const empty = await createDoctor(makeDeps({ registry: { list: () => [] } })).run()
  assert.equal(empty.checks.find((c) => c.id === 'peers-reachable').level, 'info')
})

test('udp 广播自环失败 → warn；ZeroTier 启用且控制器存活 401 → ok，拒连 → fail', async () => {
  let report = await createDoctor(makeDeps({ udpLoopback: async () => ({ ok: false, why: '测试自环失败' }) })).run()
  const udp = report.checks.find((c) => c.id === 'udp-broadcast')
  assert.equal(udp.level, 'warn')
  assert.ok(udp.hint.includes('防火墙') || udp.hint.includes('容器'), udp.hint)

  const ztOn = { ...baseConfig, network: { enabled: true } }
  report = await createDoctor(makeDeps({
    config: ztOn,
    fetchImpl: async (url) => {
      if (url === 'http://127.0.0.1:9993/status') return fakeRes(401, {})
      const u = new URL(url)
      if (u.hostname === '127.0.0.1' && u.port === '39700' && u.pathname === '/fishnet/healthz') return fakeRes(200, { ok: true, id: 'self-id', port: 39700, version: '0.21.0-test' })
      if (u.hostname === '192.168.1.20' && u.pathname === '/fishnet/healthz') return fakeRes(200, { ok: true, id: 'p-reachable', version: '0.20.1', serverTime: BASE_NOW })
      if (u.hostname === '10.0.0.99') throw new Error('EHOSTUNREACH')
      throw new Error(`uncovered ${url}`)
    },
  })).run()
  const zt = report.checks.find((c) => c.id === 'zt-controller')
  assert.equal(zt.level, 'ok')
  assert.ok(zt.summary.includes('401'))

  report = await createDoctor(makeDeps({
    config: ztOn,
    fetchImpl: async () => { throw new Error('connect ECONNREFUSED 127.0.0.1:9993') },
  })).run()
  const ztFail = report.checks.find((c) => c.id === 'zt-controller')
  assert.equal(ztFail.level, 'fail')
  assert.ok(ztFail.hint.includes('zerotier-one 未运行'), ztFail.hint)
})

test('信任表抽查：字段不完整 → warn；为空 → info；完整 → ok', async () => {
  const bad = await createDoctor(makeDeps({ trust: { list: () => ([{ id: 'a', name: 'a', peerKey: 'short' }]) } })).run()
  const c = bad.checks.find((x) => x.id === 'trust-store')
  assert.equal(c.level, 'warn')
  assert.ok(c.hint.includes('配对'), c.hint)

  const empty = await createDoctor(makeDeps({ trust: { list: () => [] } })).run()
  assert.equal(empty.checks.find((x) => x.id === 'trust-store').level, 'info')

  const good = await createDoctor(makeDeps()).run()
  assert.equal(good.checks.find((x) => x.id === 'trust-store').level, 'ok')
})

test('formatDoctorText：含 ✔/⚠/✘ 符号、fail/warn 缩进提示、统计行', async () => {
  const doctor = createDoctor(makeDeps({ udpLoopback: async () => ({ ok: false, why: '测试' }) }))
  const report = await doctor.run()
  const text = formatDoctorText(report)
  assert.ok(text.includes('✔'), '应含正常符号')
  assert.ok(text.includes('⚠'), '应含警告符号')
  assert.ok(text.includes('统计：'), '应含统计行')
  assert.ok(text.includes('fishnet 网络自检'), '应含标题')
  // warn 项的下一行应有缩进的提示
  const udpIdx = text.split('\n').findIndex((l) => l.includes('UDP 广播自环'))
  assert.ok(udpIdx >= 0)
  assert.ok(text.split('\n')[udpIdx + 1].startsWith('   └ 提示：'))
  // 全绿报告也应能渲染
  const green = formatDoctorText(await createDoctor(makeDeps()).run())
  assert.ok(green.includes('✔'))
})
