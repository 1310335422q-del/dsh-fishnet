import os from 'node:os'
import fs from 'node:fs'
import net from 'node:net'
import dgram from 'node:dgram'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

/**
 * 网络自检 doctor：只读诊断本机 fishnet 网络环境，输出结构化体检报告。
 * 不写任何文件、不改任何配置；唯一的外部动作是探测性质的 HTTP GET / UDP 广播自环。
 *
 * report = {
 *   generatedAt, durationMs,
 *   summary: { ok, warn, fail, info },   // 各等级计数
 *   checks: [{ id, name, level: 'ok'|'warn'|'fail'|'info', summary, hint, detail? }],
 * }
 * level != ok 时 hint（中文修复建议）必填。
 */

/** 单项探测默认超时（毫秒） */
const CHECK_TIMEOUT_MS = 3000
/** 服务端口顺延试探范围：servicePort .. servicePort+9 */
const SERVICE_PROBE_EXTRA = 9
/** ZeroTier 控制器本地端口（zerotier-one 固定） */
const ZT_STATUS_URL = 'http://127.0.0.1:9993/status'
/** UDP 广播自环探测报文标记（discovery.js 对非 JSON 报文静默忽略，不会打扰正常发现） */
const UDP_PROBE_MARK = 'fishnet-doctor-probe'

/** 带 AbortController 的 fetch 超时封装 */
async function fetchWithTimeout(fetchImpl, url, timeoutMs) {
  const ctl = new AbortController()
  const timer = setTimeout(() => ctl.abort(new Error('探测超时')), timeoutMs)
  try {
    return await fetchImpl(url, { signal: ctl.signal, redirect: 'manual' })
  } finally {
    clearTimeout(timer)
  }
}

/** Promise 超时竞速：超时抛错，底层 promise 挂上空 catch 防止 unhandled rejection */
function withTimeout(promise, ms, label) {
  let timer
  const gate = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label || '探测'}超时（${ms}ms）`)), ms)
  })
  // 底层 promise 无论之后是慢 resolve 还是慢 reject，都不再有人 await，吞掉避免进程级告警
  if (promise && typeof promise.catch === 'function') promise.catch(() => {})
  return Promise.race([promise, gate]).finally(() => clearTimeout(timer))
}

/** 默认 fetch：node 内建 globalThis.fetch */
const defaultFetch = (url, opts) => globalThis.fetch(url, opts)

/** 默认 execImpl：child_process.execFile 封装，只用于只读命令（如读各网卡的 mtu 文件） */
const defaultExec = (file, args, opts = {}) =>
  promisify(execFile)(file, args, { timeout: opts.timeoutMs || CHECK_TIMEOUT_MS, ...opts })

/**
 * 默认 UDP 广播自环：
 * 1. 临时 socket 绑随机端口 P（绝不绑 discoveryPort，生产实例占着它）；
 * 2. 向 255.255.255.255:discoveryPort 发一个 fishnet-doctor-probe 报文（真实路径压测，discovery 会忽略）；
 * 3. 向 255.255.255.255:P 发同款报文做自收验证——内核把广播回环到本机 P 端口，
 *    自己收到即认为「本机 UDP 广播可用」；收不到多半是防火墙/容器网络拦了广播。
 */
function defaultUdpLoopback(discoveryPort, timeoutMs = CHECK_TIMEOUT_MS) {
  return new Promise((resolve) => {
    let settled = false
    let sock = null
    let timer = null
    const finish = (ok, why) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      try { sock?.close() } catch { /* 已关闭 */ }
      resolve({ ok, why: why || '' })
    }
    timer = setTimeout(() => finish(false, '广播自环超时：本机未收到自己发出的广播'), timeoutMs)
    try {
      sock = dgram.createSocket({ type: 'udp4', reuseAddr: false })
    } catch (e) {
      finish(false, `创建 UDP socket 失败：${e.message}`)
      return
    }
    sock.on('error', (e) => finish(false, `UDP socket 错误：${e.message}`))
    sock.on('message', (buf) => {
      if (buf.toString('utf8').includes(UDP_PROBE_MARK)) finish(true, '收到自环广播')
    })
    sock.bind(0, '0.0.0.0', () => {
      let localPort = 0
      try { localPort = sock.address().port } catch (e) { finish(false, `socket 绑定异常：${e.message}`); return }
      try { sock.setBroadcast(true) } catch { /* 某些环境不允许，继续尝试发送 */ }
      const buf = Buffer.from(UDP_PROBE_MARK)
      const send = (port) => new Promise((done) => {
        try {
          sock.send(buf, port, '255.255.255.255', (err) => done(!err))
        } catch { done(false) }
      })
      // 先打真实发现端口（无害：discovery.js 对非 JSON 报文直接忽略），再打自己的端口做自收
      void send(discoveryPort).then(() => send(localPort))
    })
  })
}

/** 默认 TCP 端口监听探测：能建连即认为端口在听（只连一次，立即断开，只读） */
function defaultNetListenProbe(port, host = '127.0.0.1', timeoutMs = 1500) {
  return new Promise((resolve) => {
    const sock = net.connect({ host, port })
    let settled = false
    const finish = (listening) => {
      if (settled) return
      settled = true
      sock.destroy()
      resolve(listening)
    }
    sock.setTimeout(timeoutMs, () => finish(false))
    sock.on('connect', () => finish(true))
    sock.on('error', () => finish(false))
  })
}

/** 从 trust/registry 记录里推断「已配对且在线」 */
const isActivePeer = (p) => p && p.online !== false && (p.trusted === true || p.online === true)

/** 网卡前缀推断：优先 cidr，否则按地址粗判私有网段 */
function inferCidr(addr) {
  if (/^10\./.test(addr)) return `${addr}/8`
  if (/^192\.168\./.test(addr)) return `${addr}/24`
  const m = /^172\.(\d+)\./.exec(addr)
  if (m) {
    const second = Number(m[1])
    return `${addr}/${second >= 16 && second <= 31 ? '/16' : '/16'}`.replace('/16/16', '/16')
  }
  return `${addr}/?`
}

/**
 * 创建 doctor。deps 全部可注入，缺省用 node 内建实现。
 * 任何一项探测抛错只把该项记为 fail，绝不中断整体体检。
 */
export function createDoctor(deps = {}) {
  const {
    config = {},
    id = '',
    registry = { list: () => [] },
    trust = { list: () => [] },
    fetchImpl,
    execImpl,
    udpLoopback,
    netListenProbe,
    osModule = os,
    now = () => Date.now(),
    logger,
  } = deps

  const doFetch = fetchImpl || defaultFetch
  const doExec = execImpl || defaultExec
  const doUdpLoopback = udpLoopback || ((p) => defaultUdpLoopback(p, CHECK_TIMEOUT_MS))
  const doNetListenProbe = netListenProbe || ((p) => defaultNetListenProbe(p))

  const servicePort = Number(config.servicePort) || 39700
  const discoveryPort = Number(config.discoveryPort) || 39700
  const replayWindowMs = Number(config.replayWindowMs) || 120000

  /** 读插件版本号：与 index.js 同款现读现用策略 */
  function readVersion() {
    try {
      return String(JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version || '')
    } catch { return '' }
  }

  /** fishnet 状态目录（DSH_HOME/fishnet，默认 ~/.dsh/fishnet） */
  function statusDir() {
    const home = process.env.DSH_HOME || path.join(osModule.homedir(), '.dsh')
    return path.join(home, 'fishnet')
  }

  /** 规范化一条 check：level!=ok 时 hint 兜底，保证字段齐全 */
  const norm = (c) => ({
    ...c,
    level: c.level,
    hint: c.hint || (c.level === 'ok' ? '' : '详见对应检查项说明；可结合 docs/doctor.md 的 FAIL→修复对照表处理'),
  })

  async function run() {
    const t0 = now()
    const checks = []
    const add = (c) => checks.push(norm(c))
    /** 检查项之间共享的中间产物（peers 探活结果供 clock-skew 复用） */
    const peerProbes = []
    const serviceProbe = { ok: false, port: 0, version: '', id: '', serverTime: 0 }

    const stepNic = async () => {
      const ifs = osModule.networkInterfaces() || {}
      const nics = []
      for (const [name, addrs] of Object.entries(ifs)) {
        for (const a of addrs || []) {
          if (a && a.family === 'IPv4' && !a.internal) {
            nics.push({ name, address: a.address, prefix: a.cidr || inferCidr(a.address) })
          }
        }
      }
      if (nics.length === 0) {
        add({ id: 'nic', name: '网卡枚举', level: 'warn', summary: '没有发现非内部 IPv4 网卡',
          hint: '网卡可能没连上网，或运行在无网络的容器里；fishnet 靠局域网互通，请先确认网络可用' })
        return
      }
      const shown = nics.map((n) => `${n.name} ${n.address}`).join('、')
      if (nics.length === 1) {
        add({ id: 'nic', name: '网卡枚举', level: 'ok', summary: `1 块网卡：${shown}`, detail: { nics } })
      } else {
        add({ id: 'nic', name: '网卡枚举', level: 'info', summary: `多网卡（${nics.length}）：${shown}`,
          hint: 'UDP 广播走系统默认路由，其他网卡所在网段的设备可能互相看不到；必要时配置 staticPeers 静态对端', detail: { nics } })
      }
    }

    const stepService = async () => {
      const candidates = [servicePort]
      for (let i = 1; i <= SERVICE_PROBE_EXTRA; i += 1) candidates.push(servicePort + i)
      let lastErr = null
      // 单项 3s 总预算（真实钟只用来切预算，报告时间戳仍用注入时钟）：
      // 首选端口给满预算，顺延端口快速试探，避免 10 个挂死端口把体检拖长
      const deadline = Date.now() + CHECK_TIMEOUT_MS
      for (let i = 0; i < candidates.length; i += 1) {
        const remaining = deadline - Date.now()
        if (remaining <= 100) break
        const port = candidates[i]
        const timeoutMs = Math.min(remaining, i === 0 ? CHECK_TIMEOUT_MS : 700)
        try {
          const res = await withTimeout(fetchWithTimeout(doFetch, `http://127.0.0.1:${port}/fishnet/healthz`, timeoutMs), timeoutMs, '本机服务探活')
          if (res && res.status === 200 && res.ok) {
            const body = await res.json().catch(() => ({}))
            Object.assign(serviceProbe, {
              ok: true, port, id: body.id || '', version: body.version || '', serverTime: Number(body.serverTime) || 0,
            })
            break
          }
          lastErr = `HTTP ${res?.status ?? '无响应'}`
        } catch (e) {
          lastErr = e.message
        }
      }
      if (serviceProbe.ok) {
        add({ id: 'service', name: '本机服务探活', level: 'ok',
          summary: `fishnet 服务正常：127.0.0.1:${serviceProbe.port}（${serviceProbe.version || '版本未知'}）`,
          detail: { port: serviceProbe.port, version: serviceProbe.version, id: serviceProbe.id || (id || undefined) } })
        return
      }
      const listening = await doNetListenProbe(servicePort).catch(() => false)
      add({ id: 'service', name: '本机服务探活', level: 'fail',
        summary: `本机 ${servicePort}-${servicePort + SERVICE_PROBE_EXTRA} 端口上没有 fishnet healthz（${lastErr || '探测失败'}）`,
        hint: listening
          ? `端口 ${servicePort} 有进程在听但不是 fishnet healthz：可能被其它程序占用，或 fishnet 起在别的端口；请检查端口占用后重启 DSH profile`
          : `端口 ${servicePort} 没有进程监听：fishnet 服务没在跑，请重启 DSH profile（或检查 fishnet 插件是否启用）`,
        detail: { servicePort, listening, lastError: lastErr || '' } })
    }

    const stepUdp = async () => {
      let r = null
      let threw = null
      try {
        r = await withTimeout(
          Promise.resolve().then(() => doUdpLoopback(discoveryPort)),
          CHECK_TIMEOUT_MS, 'UDP 广播自环',
        )
      } catch (e) { threw = e }
      if (threw) {
        // 探测本身抛错：按「记录 fail、不中断整体」规则处理
        add({ id: 'udp-broadcast', name: 'UDP 广播自环', level: 'fail',
          summary: `UDP 广播自环探测异常：${threw.message}`,
          hint: '本机防火墙/容器网络可能拦了广播：同网段设备无法自动发现；可放行 UDP 端口 ' + discoveryPort +
            '，或用 staticPeers 静态对端 / 会话大厅（fishnet_lobby）跨网互联',
          detail: { discoveryPort, error: threw.message } })
        return
      }
      if (r && r.ok) {
        add({ id: 'udp-broadcast', name: 'UDP 广播自环', level: 'ok',
          summary: `本机 UDP 广播可用（255.255.255.255:${discoveryPort} 自环收到）`, detail: { discoveryPort } })
      } else {
        add({ id: 'udp-broadcast', name: 'UDP 广播自环', level: 'warn',
          summary: `本机 UDP 广播未回环：${r?.why || '原因未知'}`,
          hint: '本机防火墙/容器网络可能拦了广播：同网段设备无法自动发现；可放行 UDP 端口 ' + discoveryPort +
            '，或用 staticPeers 静态对端 / 会话大厅（fishnet_lobby）跨网互联',
          detail: { discoveryPort, why: r?.why || '' } })
      }
    }

    const stepPeers = async () => {
      const peers = (registry.list() || []).filter(isActivePeer)
      if (peers.length === 0) {
        add({ id: 'peers-reachable', name: '对端可达性', level: 'info', summary: '当前没有已配对且在线的对端',
          hint: '如需互联：同网段等自动发现，或扫码配对 / 输入 6 位配对码；跨网段用会话大厅' })
        return
      }
      const results = []
      for (const p of peers) {
        const endpoint = `${p.host || '?'}:${p.port || '?'}`
        const entry = { name: p.name || p.id, id: p.id, endpoint, via: p.via || '', rttMs: null, version: '', ok: false }
        const t = now()
        try {
          const res = await withTimeout(
            fetchWithTimeout(doFetch, `http://${p.host}:${p.port}/fishnet/healthz`, CHECK_TIMEOUT_MS),
            CHECK_TIMEOUT_MS, `对端 ${entry.name} 探活`,
          )
          const cost = now() - t
          if (res && res.status === 200 && res.ok) {
            const body = await res.json().catch(() => ({}))
            entry.ok = true
            entry.rttMs = cost
            entry.version = body.version || ''
            if (Number.isFinite(Number(body.serverTime))) entry.serverTime = Number(body.serverTime)
          }
        } catch (e) {
          entry.error = e.message
        }
        results.push(entry)
        peerProbes.push(entry)
      }
      const alive = results.filter((r) => r.ok)
      const lost = results.filter((r) => !r.ok)
      if (lost.length === 0) {
        add({ id: 'peers-reachable', name: '对端可达性', level: 'ok',
          summary: `${alive.length}/${results.length} 个对端可达`, detail: { peers: results } })
        return
      }
      const lostList = lost.map((r) => `${r.name}(${r.endpoint})`).join('、')
      add({ id: 'peers-reachable', name: '对端可达性', level: 'warn',
        summary: `${alive.length}/${results.length} 个对端可达，失联：${lostList}`,
        hint: `失联对端：${lostList}。原因可能是对方离线/防火墙/跨网段，跨网请用会话大厅（fishnet_lobby）；` +
          '若长期失联可重新扫码配对',
        detail: { peers: results } })
    }

    const stepClock = async () => {
      const timed = peerProbes.filter((p) => p.ok && Number.isFinite(p.serverTime) && p.serverTime > 0)
      if (timed.length === 0) {
        add({ id: 'clock-skew', name: '时钟偏移', level: 'info', summary: '对端版本过旧，无法测偏移',
          hint: '可达对端的 healthz 没有 serverTime 字段（旧版本）；升级对端 fishnet 后才能测时钟偏移' })
        return
      }
      let maxAbs = 0
      let worst = ''
      for (const p of timed) {
        const abs = Math.abs(Number(p.serverTime) - now())
        if (abs > maxAbs) { maxAbs = abs; worst = p.name }
      }
      const threshold = Math.max(1, Math.floor(replayWindowMs / 2))
      const skewSec = Math.round(maxAbs / 1000)
      const thrSec = Math.round(threshold / 1000)
      if (maxAbs > threshold) {
        add({ id: 'clock-skew', name: '时钟偏移', level: 'fail',
          summary: `与 ${worst} 时钟差约 ${skewSec} 秒，超过签名容差 ${thrSec} 秒`,
          hint: `两端时钟差 ${skewSec} 秒，签名校验会 401，请对时（NTP）：Linux 用 timedatectl set-ntp true，Windows 开启「自动设置时间」`,
          detail: { skewMs: maxAbs, thresholdMs: threshold, worstPeer: worst } })
        return
      }
      add({ id: 'clock-skew', name: '时钟偏移', level: 'ok',
        summary: `最大时钟偏移 ${skewSec} 秒（容差 ${thrSec} 秒）`, detail: { skewMs: maxAbs, thresholdMs: threshold } })
    }

    const stepTrust = async () => {
      let rows = []
      try { rows = trust.list() || [] } catch (e) {
        add({ id: 'trust-store', name: '信任表抽查', level: 'fail', summary: `信任表读取失败：${e.message}`,
          hint: 'trust.json 可能损坏；备份后删除该文件并重新配对（信任表路径见配置 trustFile）' })
        return
      }
      const bad = rows.filter((r) => !r || typeof r.peerKey !== 'string' || r.peerKey.length < 16)
      if (rows.length === 0) {
        add({ id: 'trust-store', name: '信任表抽查', level: 'info', summary: '信任表为空：还没有已配对设备',
          hint: '需要互联时用 fishnet_pair / 配对码完成配对，信任表会自动写入' })
        return
      }
      if (bad.length > 0) {
        add({ id: 'trust-store', name: '信任表抽查', level: 'warn',
          summary: `${rows.length} 条信任记录，${bad.length} 条字段不完整（缺 peerKey）`,
          hint: '字段不完整的记录无法验签：删除对应条目后与该设备重新配对（fishnet_unpair + fishnet_pair）',
          detail: { total: rows.length, bad: bad.map((r) => r.id) } })
        return
      }
      add({ id: 'trust-store', name: '信任表抽查', level: 'ok', summary: `${rows.length} 条信任记录，字段完整`,
        detail: { total: rows.length } })
    }

    const stepZt = async () => {
      const enabled = !!(config.network && config.network.enabled) || !!process.env.FISHNET_ZT_AUTHTOKEN_FILE
      if (!enabled) {
        add({ id: 'zt-controller', name: 'ZeroTier 控制器', level: 'info', summary: '通用网络层未启用，跳过 ZeroTier 检查',
          hint: '如需跨网组网：启用 config.network.enabled 或设置 FISHNET_ZT_AUTHTOKEN_FILE 后再体检' })
        return
      }
      let status = 0
      let err = ''
      try {
        const res = await withTimeout(fetchWithTimeout(doFetch, ZT_STATUS_URL, CHECK_TIMEOUT_MS), CHECK_TIMEOUT_MS, 'ZeroTier 控制器探活')
        status = res?.status || 0
      } catch (e) { err = e.message }
      if (status === 200 || status === 401) {
        // 200=带/无 token 都行；401=控制器活着只是没带 authtoken，也算存活
        add({ id: 'zt-controller', name: 'ZeroTier 控制器', level: 'ok',
          summary: `zerotier-one 控制器存活（HTTP ${status}，127.0.0.1:9993）`, detail: { status } })
        return
      }
      add({ id: 'zt-controller', name: 'ZeroTier 控制器', level: 'fail',
        summary: `无法连接 ZeroTier 控制器（${err || `HTTP ${status || 0}`}）`,
        hint: 'zerotier-one 未运行：请先启动 ZeroTier 服务（sudo systemctl start zerotier-one / Windows 服务 ZeroTierOneService）',
        detail: { status, error: err } })
    }

    const stepMisc = async () => {
      const dir = statusDir()
      const dirExists = (() => { try { return fs.existsSync(dir) } catch { return false } })()
      let mtuList = []
      if (process.platform === 'linux') {
        try {
          const r = await withTimeout(
            Promise.resolve(doExec('/bin/sh', ['-c', 'cat /sys/class/net/*/mtu 2>/dev/null | head -n 8'])),
            CHECK_TIMEOUT_MS, 'MTU 读取',
          )
          mtuList = String(r?.stdout || '').split('\n').map((s) => s.trim()).filter(Boolean).map(Number).filter(Number.isFinite)
        } catch { /* MTU 属于锦上添花，读不到就算了 */ }
      }
      const version = readVersion()
      const bits = [
        `主机名 ${osModule.hostname()}`,
        `状态目录 ${dir}（${dirExists ? '存在' : '尚未创建'}）`,
        `审计日志 ${config.auditLog ? '开' : '关'}`,
        `插件版本 ${version || '未知'}`,
      ]
      if (mtuList.length) bits.push(`网卡 MTU ${mtuList.join('/')}`)
      add({ id: 'mtu-misc', name: '环境杂项', level: 'info', summary: bits.join('，'),
        hint: '本项仅供参考，无需处理', detail: { hostname: osModule.hostname(), statusDir: dir, dirExists, audit: !!config.auditLog, version, mtuList } })
    }

    const steps = [
      ['nic', stepNic],
      ['service', stepService],
      ['udp-broadcast', stepUdp],
      ['peers-reachable', stepPeers],
      ['clock-skew', stepClock],
      ['trust-store', stepTrust],
      ['zt-controller', stepZt],
      ['mtu-misc', stepMisc],
    ]

    for (const [sid, fn] of steps) {
      const already = checks.find((c) => c.id === sid)
      if (already) continue
      try {
        // 单项独立 3s 超时：卡死的探测只丢这一项，不影响整体
        await withTimeout(Promise.resolve().then(fn), CHECK_TIMEOUT_MS, `检查项 ${sid}`)
      } catch (e) {
        logger?.warn?.(`fishnet doctor: ${sid} ${e.message}`)
        const dup = checks.find((c) => c.id === sid)
        if (!dup) {
          add({ id: sid, name: sid, level: 'fail', summary: `检查执行异常：${e.message}`,
            hint: '该项探测出错，多为环境限制；可单独重跑确认，不影响其它检查项' })
        }
      }
    }

    const summary = { ok: 0, warn: 0, fail: 0, info: 0 }
    for (const c of checks) summary[c.level] = (summary[c.level] || 0) + 1
    return {
      generatedAt: new Date(now()).toISOString(),
      durationMs: now() - t0,
      summary,
      checks,
    }
  }

  return { run }
}

/** 把体检报告渲染成中文终端友好文本，供 fishnet_doctor 工具输出 */
export function formatDoctorText(report) {
  const sym = { ok: '✔', warn: '⚠', fail: '✘', info: 'ℹ' }
  const lines = []
  const at = report?.generatedAt ? new Date(report.generatedAt).toLocaleString('zh-CN', { hour12: false }) : ''
  lines.push(`🔍 fishnet 网络自检${at ? ` · ${at}` : ''}${report?.durationMs != null ? `（耗时 ${report.durationMs}ms）` : ''}`)
  for (const c of report?.checks || []) {
    lines.push(`${sym[c.level] || '·'} ${c.name}: ${c.summary}`)
    if (c.hint && c.level !== 'ok') lines.push(`   └ 提示：${c.hint}`)
  }
  const s = report?.summary || {}
  lines.push(`——`)
  lines.push(`统计：✔ ${s.ok || 0} 正常 · ⚠ ${s.warn || 0} 警告 · ✘ ${s.fail || 0} 失败 · ℹ ${s.info || 0} 提示`)
  return lines.join('\n')
}
