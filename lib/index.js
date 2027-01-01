import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import os from 'node:os'
import path from 'node:path'
// 静态 import 会让「独立进程形态」直接崩：DSH 里裸包名由宿主的模块加载器解析，
// 而 fishnetd 是普通 node 进程，走的是 node_modules 查找，找不到 @deepseek-ai/dsh-tools。
// 改成动态 import + 兜底替身：宿主里照常拿到真 defineTool，daemon 里拿到直通替身
// （daemon 只用 name/description/parameters/execute，不需要 codec）。
let defineTool
try {
  ({ defineTool } = await import('@deepseek-ai/dsh-tools'))
} catch (err) {
  defineTool = (def) => def
  void err
}
import { Config } from './config.js'
import { createRegistry } from './registry.js'
import { startDiscovery } from './discovery.js'
import { startProbe } from './probe.js'
import { listenWithFallback } from './transport.js'
import { createTrustStore } from './trust.js'
import { runCommand } from './exec.js'
import { readText, writeText, listDir } from './files.js'
import { createAudit } from './audit.js'
import { UI_HTML } from './ui.js'
import { makeCode, makeKey, makeNonce, sha256, sign, signV2, safeEqual } from './crypto.js'
import { mountPanelApi } from './panel-api.js'
import { validPort, portFree, readPorts, writePorts } from './ports.js'
import { mountSync } from './sync/index.js'
import { registerTools } from './tools.js'
import { createMetrics } from './metrics.js'
import { ensureDaemon, daemonTools, makeProxyTool } from './daemon-client.js'
import { createAuth, createRateLimiter, roleAllows } from './security.js'
import { createJobManager } from './jobs.js'
import { createStreamStore } from './streams.js'
import { statBinary, readBinaryChunk, writeBinaryChunk } from './binary.js'
import { createInstall } from './install.js'
import { createHttpProxy } from './http-proxy.js'
import { PROTO, capsWithFeatures, limitsFromConfig } from './features.js'
import { mountV09 } from './v09.js'
import { createWsSync } from './ws-sync.js'
import { createFileCopy } from './file-copy.js'
import { createTunnelWatch } from './tunnel.js'
import { createSshProvider } from './ssh-peer.js'
import { createReleaseManager } from './release.js'
import { createPeerTransport } from './peer-transport.js'
import { createNetworkRuntime } from './network-runtime.js'
import { createInvites, createInviteRoutes } from './invite.js'
import { createLobby, wrapTrust, createLobbyClient, hintOf } from './lobby.js'
import { normalizeShares, sharesManifest } from './shares.js'
import { collectDeclaredDirs, dirsManifest, expandAlias, createLedger } from './peer-dirs.js'
import { createDoctor } from './doctor.js'
import { createClientBuildService } from './client-build.js'

export const name = 'fishnet'
export const inject = ['tools', 'webServer']
export { Config }

// 版本号只留一处：直接读 package.json，免得代码里写死后和发包版本对不上。
// 用 readFileSync 而不是 createRequire：require 会缓存 JSON 模块，插件热重载后
// 版本号会一直停在第一次读到的值（表现为“升级了但状态里还是旧版本”）。
// 版本号要“现读现用”：ESM 模块在这个 App 进程里只求值一次，插件热重载不会重跑本文件，
// 早先缓存成常量会让盘上 0.8.1、界面仍报 0.8.0。这里按 mtime 失效，成本可以忽略。
let versionCache = { stamp: -1, value: '0.0.0' }
function currentVersion() {
  try {
    const file = new URL('../package.json', import.meta.url)
    const { mtimeMs } = fs.statSync(file)
    if (mtimeMs !== versionCache.stamp) {
      versionCache = { stamp: mtimeMs, value: JSON.parse(fs.readFileSync(file, 'utf8')).version }
    }
  } catch {}
  return versionCache.value
}
const textOut = {
  schema: { type: 'object', additionalProperties: false, properties: { text: { type: 'string', required: true } } },
  render: (_a, v) => [{ type: 'text', text: v.text }],
}

// 对端 HTTP 客户端：共享 keep-alive agent。
// 之前用全局 fetch（undici）时，默认 4s 空闲回收，而 sync 扫描 3s 一轮 ——
// 正好卡在边界，几乎每次都要重握手；实测对端新连接 15-50ms，占用连接只要 12-25ms。
const HTTP_AGENT = new http.Agent({ keepAlive: true, keepAliveMsecs: 30000, maxSockets: 32, maxFreeSockets: 8 })
const HTTPS_AGENT = new https.Agent({ keepAlive: true, keepAliveMsecs: 30000, maxSockets: 32, maxFreeSockets: 8 })
const httpStats = { requests: 0, reused: 0, created: 0 }

// 发现层的运行计数（回播次数、见过的对端数），由 startAll 挂上、stopAll 摘掉。
let discoveryStats = () => null

export function httpMetrics() {
  return { ...httpStats }
}

async function httpJsonFetch(url, body, headers, timeoutMs) {
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), timeoutMs)
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: typeof body === 'string' ? body : JSON.stringify(body),
      signal: ac.signal,
    })
    const text = await res.text()
    let json = null
    try { json = JSON.parse(text) } catch {}
    return { status: res.status, json, text }
  } finally {
    clearTimeout(timer)
  }
}

export function httpJson(url, body, headers = {}, timeoutMs = 15000) {
  if (process.env.FISHNET_HTTP_FETCH === '1') return httpJsonFetch(url, body, headers, timeoutMs)
  return new Promise((resolve, reject) => {
    let u
    try { u = new URL(url) } catch (err) { reject(err); return }
    const secure = u.protocol === 'https:'
    const lib = secure ? https : http
    const payload = typeof body === 'string' ? body : JSON.stringify(body ?? {})
    const req = lib.request({
      protocol: u.protocol,
      hostname: u.hostname,
      port: u.port || (secure ? 443 : 80),
      path: u.pathname + u.search,
      method: 'POST',
      agent: secure ? HTTPS_AGENT : HTTP_AGENT,
      headers: {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(payload),
        ...headers,
      },
    }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        let json = null
        try { json = JSON.parse(text) } catch {}
        resolve({ status: res.statusCode || 0, json, text })
      })
      res.on('error', reject)
    })
    req.on('socket', () => {
      httpStats.requests += 1
      if (req.reusedSocket) httpStats.reused += 1
      else httpStats.created += 1
    })
    req.setTimeout(timeoutMs, () => req.destroy(new Error(`timeout after ${timeoutMs}ms`)))
    req.on('error', reject)
    req.end(payload)
  })
}

export function httpRequest(url, { method = 'POST', body = '', headers = {}, timeoutMs = 15000 } = {}) {
  return new Promise((resolve, reject) => {
    let u
    try { u = new URL(url) } catch (err) { reject(err); return }
    const secure = u.protocol === 'https:'
    const lib = secure ? https : http
    const payload = body == null ? '' : String(body)
    const req = lib.request({
      protocol: u.protocol,
      hostname: u.hostname,
      port: u.port || (secure ? 443 : 80),
      path: u.pathname + u.search,
      method,
      agent: secure ? HTTPS_AGENT : HTTP_AGENT,
      headers: {
        ...(payload ? { 'content-length': Buffer.byteLength(payload) } : {}),
        ...headers,
      },
    }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        let json = null
        try { json = JSON.parse(text) } catch {}
        resolve({ status: res.statusCode || 0, json, text })
      })
      res.on('error', reject)
    })
    req.on('socket', () => {
      httpStats.requests += 1
      if (req.reusedSocket) httpStats.reused += 1
      else httpStats.created += 1
    })
    req.setTimeout(timeoutMs, () => req.destroy(new Error(`timeout after ${timeoutMs}ms`)))
    req.on('error', reject)
    if (payload) req.write(payload)
    req.end()
  })
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = ''
    let done = false
    req.on('data', (c) => {
      if (done) return
      raw += c
      if (raw.length > 4 * 1024 * 1024) {
        done = true
        raw = ''
        reject(new Error('body too large'))
        try { req.destroy() } catch { /* ignore */ }
      }
    })
    req.on('end', () => { if (!done) { done = true; resolve(raw) } })
    req.on('error', (err) => { if (!done) { done = true; reject(err) } })
  })
}

async function readJson(req) {
  const raw = await readBody(req)
  try { return JSON.parse(raw || '{}') } catch { return {} }
}

/**
 * 本机身份只生成一次：id 存在 stateDir/id 里，重启后还是同一个。
 * 每次启动重新 randomUUID 会让对端的信任记录全部对不上，配对白做。
 */
function loadDeviceId(dir) {
  const file = path.join(dir, 'id')
  try {
    const saved = fs.readFileSync(file, 'utf8').trim()
    if (/^[0-9a-fA-F-]{36}$/.test(saved)) return saved
  } catch {
    // 首次运行，下面新建
  }
  const created = randomUUID()
  try {
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(file, created)
  } catch {
    // 写不进去就用这次生成的 id，至少本次会话是自洽的
  }
  return created
}

let activeTunnelWatch = null

export function apply(ctx, config) {
  if (!config.enabled) return
  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  const { dir: stateDir, fallback, error: stateError } = resolveStateDir(home)
  if (fallback) ctx.logger?.warn?.(`fishnet: 状态目录不可用，已临时改用 ${stateDir}（${stateError}）；配对/审计等会随进程消失`)
  // 公网隧道看护：与连接层形态（daemon/内嵌）无关，挂 effect 由插件生命周期管停。
  if (config.tunnelEnabled) {
    ctx.effect(() => {
      const tw = createTunnelWatch({ config, logger: ctx.logger })
      activeTunnelWatch = tw
      tw.start()
      return () => {
        if (activeTunnelWatch === tw) activeTunnelWatch = null
        tw.stop()
      }
    }, 'fishnet: tunnel watch')
  }
  void boot(ctx, config, { home, stateDir }).catch((err) => {
    ctx.logger?.warn?.(`fishnet: 启动失败: ${err?.message || err}`)
  })
}

/**
 * 状态目录解析：能用就用，不能用就退到系统临时目录。
 * 目的很直接——DSH_HOME 指向不存在/只读/被占的路径时，插件不该整块消失。
 */
function resolveStateDir(home) {
  const dir = path.join(home, 'fishnet')
  try {
    fs.mkdirSync(dir, { recursive: true })
    fs.accessSync(dir, fs.constants.W_OK)
    return { dir, fallback: false }
  } catch (err) {
    const alt = path.join(os.tmpdir(), `fishnet-${process.pid}`)
    try { fs.mkdirSync(alt, { recursive: true }) } catch { /* 临时目录也不行就直接抛给上层 */ }
    return { dir: alt, fallback: true, error: String(err?.message || err) }
  }
}

/** 手动播种的对端落盘：重启后不用再 seed 一次。 */
function readManualPeers(stateDir) {
  try { return JSON.parse(fs.readFileSync(path.join(stateDir, 'manual-peers.json'), 'utf8')) || [] } catch { return [] }
}
function writeManualPeers(stateDir, list) {
  try {
    const file = path.join(stateDir, 'manual-peers.json')
    fs.mkdirSync(stateDir, { recursive: true })
    const tmp = file + '.tmp'
    fs.writeFileSync(tmp, JSON.stringify(list, null, 2))
    fs.renameSync(tmp, file)
  } catch { /* 落盘失败不影响本次运行 */ }
}

/** 面板上报的浏览器时区等偏好，落盘后工具输出也能用本地时间。 */
/**
 * 隧道守护：config.tunnels 里的长驻进程，由 fishnet 的 Job 管理器托管
 * （有 jobId/pid/日志/stop；引擎重启后按 pid 判活、不重复起）。
 */
function ensureSupervisorTunnels(config, logger, jobs) {
  const list = Array.isArray(config?.tunnels) ? config.tunnels : []
  for (const t of list) {
    try {
      const script = String(t?.script || '').trim()
      if (!script) continue
      const args = Array.isArray(t?.args) ? t.args.map(String) : []
      const jobName = `tunnel:${path.basename(script)}${args.length ? ' ' + args.join(' ') : ''}`.slice(0, 64)
      if (jobs) {
        const alive = jobs.list().find((j) => j.name === jobName && !['exited', 'killed', 'failed'].includes(String(j.state)))
        if (alive) continue
        const quoted = args.map((a) => `"${String(a).replace(/"/g, '\\"')}"`).join(' ')
        const cmd = process.platform === 'win32'
          ? `powershell -NoProfile -ExecutionPolicy Bypass -File "${script}" ${quoted}`.trim()
          : ['sh', script, ...args].join(' ')
        const job = jobs.start({ cmd, name: jobName })
        logger?.info?.(`fishnet: 以 Job 拉起隧道守护 ${job.jobId} ${jobName}`)
        continue
      }
      if (process.platform === 'win32') continue
      const pattern = [script, ...args].join(' ').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      const seen = spawnSync('pgrep', ['-f', pattern], { encoding: 'utf8' })
      if ((seen.stdout || '').trim()) continue
      const child = spawn('setsid', ['nohup', 'sh', script, ...args], { detached: true, stdio: 'ignore' })
      child.unref()
      logger?.info?.(`fishnet: 拉起隧道守护 ${script} ${args.join(' ')}`)
    } catch (err) {
      logger?.warn?.(`fishnet: 隧道守护拉起失败: ${err?.message || err}`)
    }
  }
}

function readClientPrefs(stateDir) {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(stateDir, 'client-prefs.json'), 'utf8'))
    return j && typeof j === 'object' ? j : {}
  } catch { return {} }
}
function writeClientPrefs(stateDir, patch) {
  try {
    const file = path.join(stateDir, 'client-prefs.json')
    const next = { ...readClientPrefs(stateDir), ...patch }
    fs.mkdirSync(stateDir, { recursive: true })
    const tmp = file + '.tmp'
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2))
    fs.renameSync(tmp, file)
  } catch { /* 落盘失败不影响本次运行 */ }
}
/** IANA 时区名必须是 Intl 能认的；非法值直接忽略，绝不把异常带到面板/工具里。 */
function normalizeTimeZone(tz) {
  const value = String(tz || '').trim()
  if (!value || value.length > 64 || !/^[A-Za-z][A-Za-z0-9_+\-/]*$/.test(value)) return ''
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value })
    return value
  } catch {
    return ''
  }
}
function systemTimeZone() {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || '' } catch { return '' }
}

/**
 * 两种形态二选一：
 *   - daemon：连接层（身份/信任/发现/HTTP/配对/exec/文件）跑在常驻 fishnetd 里，
 *     插件只注册工具和同源面板路由，重载插件不会再掐断对端连接。
 *   - 内嵌：守护进程起不来时退回原做法，功能不受影响，只是生命周期跟插件绑在一起。
 */
async function boot(ctx, config, { home, stateDir }) {
  if (config.daemonMode !== false) {
    try {
      const d = await ensureDaemon({ stateDir, logger: ctx.logger, config })
      if (d) {
        const list = await daemonTools(d)
        for (const t of list) ctx.tools.register(makeProxyTool(t, d, stateDir))
        // 必须挂在 effect 里：否则插件卸载时这条转发不会被摘掉，下次切回内嵌模式
        // 还会有个僵尸路由指着一个已经死掉的 ctl 端口（本次调试就踩过）。
        ctx.effect(() => mountPanelApi(ctx, () => d.ctlPort, ctx.logger), 'fishnet: panel api (daemon)')
        ctx.logger?.info?.(`fishnet: 连接层在常驻进程里（ctl ${d.ctlPort}），本进程只做转发`)
        return
      }
    } catch (err) {
      ctx.logger?.warn?.(`fishnet: 守护进程不可用，退回内嵌模式: ${err.message}`)
    }
  }
  try {
    await startLocal(ctx, config, home, stateDir)
  } catch (err) {
    ctx.logger?.warn?.(`fishnet: 内嵌启动失败（插件已降级为空）: ${err?.message || err}`)
  }
}

async function startLocal(ctx, config, home, stateDir) {
  // 启动阶段表：每段独立记录 {ok,ms,error}。启动期最容易出问题的不是"抛不抛"，
  // 而是"抛了之后别人还以为自己活着"——所以失败必须留下可查的状态。
  const bootStatus = {}
  async function mark(name, fn) {
    const t0 = Date.now()
    try {
      const value = await fn()
      bootStatus[name] = { ok: true, ms: Date.now() - t0 }
      return value
    } catch (err) {
      bootStatus[name] = { ok: false, ms: Date.now() - t0, error: String(err?.message || err) }
      throw err
    }
  }
  const ready = () => {
    const st = bootStatus.service
    if (st && st.ok) return { ok: true }
    return { ok: false, reason: st ? `服务端口未监听：${st.error}` : '服务端口未监听（正在启动或启动失败）' }
  }

  const id = loadDeviceId(stateDir)
  const trustPath = config.trustFile || path.join(stateDir, 'trust.json')
  const trust = await mark('trust', async () => createTrustStore(trustPath, ctx.logger))
  const audit = createAudit(stateDir, config.auditLog)
  const sshPeers = createSshProvider({ peers: config.staticPeers || [], logger: ctx.logger })
  const registry = createRegistry({ timeoutMs: config.peerTimeoutMs, selfId: id })
  // 只有一个已配对设备时，调用方不带 peer 也能用（避免面板裸请求 peer_required）。
  const defaultPeerId = () => {
    try { const list = trust.list(); if (list.length === 1) return String(list[0]?.id || list[0] || '') } catch {}
    return ''
  }
  // 回放上次手动播种的对端：UDP 广播不可靠时，这是"配对过的设备还能连"的兜底。
  // 必须在 registry 创建之后：0.10.3 把这段放在 const registry 之前，manual-peers.json
  // 一旦存在就会踩 TDZ，startLocal 整体抛错、插件降级为空——表现为"插件启不了"。
  for (const p of readManualPeers(stateDir)) {
    if (p && p.id && p.host && p.port) registry.upsert({ ...p, manual: true }, p.host)
  }
  const metrics = createMetrics()
  // 配对中间态跨重启恢复（0.21.0）：三张临时表落盘 <stateDir>/pair-state.json，
  // 启动时按 TTL 恢复——DSH 重启不再静默丢掉待处理的配对申请（0.18-0.20 的主根因）。
  const pairStateFile = path.join(stateDir, 'pair-state.json')
  let savedPairState = null
  try { savedPairState = JSON.parse(fs.readFileSync(pairStateFile, 'utf8')) } catch { /* 无文件/损坏：从零开始 */ }
  const hydratePairState = (key) => (Array.isArray(savedPairState?.[key]) ? savedPairState[key] : [])
  const outgoing = new Map(hydratePairState('outgoing'))
  const pending = new Map(hydratePairState('pending'))
  const pendingRequests = new Map(hydratePairState('pendingRequests'))
  const logger = ctx.logger
  const root = config.root || process.cwd()
  // ---- 设备目录台账（0.22）----
  // 声明层每次现算（跟 normalizeShares 一样，改配置不用重启）；坏文件只记 warning 不致命。
  const declaredDirs = () => {
    try { return collectDeclaredDirs(config, { root, fsMod: fs }) } catch (err) {
      return { dirs: [], warnings: [`目录声明计算失败：${err?.message || err}`] }
    }
  }
  // 学习层：控制端被动收割"已经回流的绝对路径"（exec 的 cwd、read/write/list 的 path）。
  // 未配对 peer（含临时大厅）不落盘——大厅语义是散场即焚、磁盘零残留。
  const dirLedger = createLedger({
    file: path.join(stateDir, 'peer-dirs.json'),
    fsMod: fs,
    enabled: config.dirLedger || 'learn',
    maxPerPeer: Number(config.dirLedgerMax) || 64,
    expireMs: (Number(config.dirLedgerExpireDays) || 7) * 86400000,
    purgeMs: (Number(config.dirLedgerPurgeDays) || 30) * 86400000,
    trusted: () => trust.list(),
    audit,
  })
  // 把 alias 解析成本机真实路径；非 alias 输入原样返回（向后兼容）。
  const resolveDirAlias = (value) => expandAlias(declaredDirs().dirs, value, { root })
  // 路由层统一处理：先尝试别名展开；未命中时回 404 alias_unknown + 候选别名（绝不含绝对路径）。
  const expandReqPath = (value, res, op, peer) => {
    const exp = resolveDirAlias(value)
    if (exp.ok) return exp.value
    audit.write({ dir: 'in', peer, op, path: String(value || ''), error: 'alias_unknown' })
    res.writeHead(404).end(JSON.stringify({ error: 'alias_unknown', reason: exp.reason, candidates: exp.candidates || [] }))
    return null
  }
  // 本机网卡快照：供面板「总览」显示网络环境（只读，仅非内部 IPv4）。
  const nicsList = () => {
    try {
      const out = []
      for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
        for (const a of addrs || []) if (a.family === 'IPv4' && !a.internal) out.push({ name, address: a.address })
      }
      return out
    } catch { return [] }
  }
  const limits = limitsFromConfig(config)
  // 最近一次双向通信时间：UDP 发现被路由器/休眠吃掉时，仍能据此判断"这台配对设备其实是通的"。
  const activity = new Map()
  // 配对/请求临时表：来自未配对设备的 LAN 请求可直接写入，必须有 TTL 与容量上限，
  // 否则长期运行或被扫网时 Map 只增不减（内存泄漏 + 列表接口越来越慢）。
  const PAIR_TTL_MS = 10 * 60 * 1000
  const PAIR_MAX = 64
  const prunePairMap = (map) => {
    const now = Date.now()
    for (const [k, v] of map) {
      if (!v || now - (Number(v.at) || 0) > PAIR_TTL_MS) map.delete(k)
    }
    if (map.size > PAIR_MAX) {
      const rows = [...map.entries()].sort((a, b) => (Number(a[1]?.at) || 0) - (Number(b[1]?.at) || 0))
      for (let i = 0; i < rows.length - PAIR_MAX; i += 1) map.delete(rows[i][0])
    }
  }
  // 三张表任何增删都触发防抖落盘（tmp + rename），进程随时被杀也不丢最近状态。
  let pairStateTimer = null
  const persistPairState = () => {
    if (pairStateTimer) return
    pairStateTimer = setTimeout(() => {
      pairStateTimer = null
      try {
        const tmp = `${pairStateFile}.tmp`
        fs.mkdirSync(stateDir, { recursive: true })
        fs.writeFileSync(tmp, JSON.stringify({
          pending: [...pending.entries()],
          pendingRequests: [...pendingRequests.entries()],
          outgoing: [...outgoing.entries()],
        }), { mode: 0o600 })
        fs.renameSync(tmp, pairStateFile)
      } catch (e) {
        logger?.warn?.(`fishnet: pair-state 写盘失败: ${e.message}`)
      }
    }, 250)
    if (pairStateTimer.unref) pairStateTimer.unref()
  }
  for (const m of [outgoing, pending, pendingRequests]) {
    const origSet = m.set.bind(m)
    const origDelete = m.delete.bind(m)
    m.set = (k, v) => { origSet(k, v); persistPairState(); return m }
    m.delete = (k) => { const r = origDelete(k); persistPairState(); return r }
  }
  for (const m of [outgoing, pending, pendingRequests]) prunePairMap(m)
  persistPairState()
  const markPeer = (peerId, dir) => {
    if (typeof peerId === 'string' && peerId) activity.set(peerId, { at: Date.now(), dir })
  }
  // 已有在线已配对对端 → 发现进入省电模式（广播降频、停网段扫描）。
  const anyPairedOnline = () => {
    try {
      const now = Date.now()
      const pairedIds = new Set(trust.list().map((p) => (p && (p.id || p)) || '').filter(Boolean))
      if (!pairedIds.size) return false
      const fresh = Math.max(5000, Number(config.peerTimeoutMs) || 15000)
      for (const p of registry.list()) {
        if (pairedIds.has(p.id) && p.ageMs <= fresh) return true
      }
      for (const id of pairedIds) {
        const act = activity.get(id)
        if (act && now - act.at <= 120000) return true
      }
    } catch { /* ignore */ }
    return false
  }
  // 面板所在浏览器上报的时区：服务端容器通常是 UTC，用它把工具里的时间换成本地时间。
  let clientTimeZone = config.timeZone || readClientPrefs(stateDir).timeZone || ''
  const setClientTimeZone = (tz) => {
    const next = normalizeTimeZone(tz)
    if (!next || next === clientTimeZone) return
    clientTimeZone = next
    writeClientPrefs(stateDir, { timeZone: next })
  }
  // ---- 临时大厅（0.18.0）：临时短码联机；RAM 信任，与磁盘 trust 完全隔离 ----
  // 散场广播：从发现表找成员地址发 bye（签名走大厅专用凭证）；发现不到（不在线）
  // 就忽略——临时凭证反正会随 TTL 蒸发。
  const lobbyNotify = async (memberId, hostRec, reason) => {
    try {
      const peer = registry.get(memberId)
      if (!peer || !(peer.port > 0)) return
      const payload = JSON.stringify({ id, reason: reason || 'closed', name: hostRec?.name || '' })
      await httpJson(`http://${peer.host}:${peer.port}/fishnet/lobby/bye`, payload, lobbySignHeaders(memberId, payload), 5000)
    } catch { /* 对端不在线忽略 */ }
  }
  const lobby = createLobby({
    id,
    selfInfo: () => selfInfo(),
    makeKey,
    now: () => Date.now(),
    logger,
    notify: lobbyNotify,
  })
  // 大厅链路专用签名：只用大厅 RAM 凭证，绝不借用磁盘永久配对的 key，
  // 保证「大厅临时信任」和「正式配对」两条链路互不污染。
  const lobbySignHeaders = (peerId, bodyText) => {
    const rec = lobby.peerInfo(peerId)
    if (!rec || !rec.myKey) throw new Error(`大厅里没有 ${peerId} 的临时凭证`)
    const ts = Date.now()
    const nonce = makeNonce()
    return {
      'x-fishnet-id': id,
      'x-fishnet-key': sign(rec.myKey, bodyText),
      'x-fishnet-ts': String(ts),
      'x-fishnet-nonce': nonce,
      'x-fishnet-key-v2': signV2(rec.myKey, ts, nonce, bodyText),
    }
  }
  // 入站鉴权用包装后的信任表：磁盘永久信任优先，其次大厅临时记录（scopes 收窄）。
  const lobbyTrust = wrapTrust(trust, lobby)
  const auth = createAuth({
    trust: lobbyTrust,
    replayWindowMs: config.replayWindowMs,
    requireV2ForWrite: config.requireV2ForWrite || config.network?.enabled === true,
    rateAllow: createRateLimiter({ perMin: config.ratePerMin }),
    onAuthenticated: (peerId) => markPeer(peerId, 'in'),
  })
  const jobs = createJobManager({ stateDir, root, maxJobs: limits.maxJobs, logBytes: limits.jobLogBytes, logger })
  ensureSupervisorTunnels(config, logger, jobs)
  const streams = createStreamStore({ stateDir, maxBytes: limits.streamBytes, allowed: config.streamAllow })
  const binary = {
    stat: (p) => statBinary(root, p),
    get: (p, offset, len) => readBinaryChunk(root, p, { offset, len }),
    put: (b) => writeBinaryChunk(root, b.path, {
      offset: b.offset, base64: b.base64, final: b.final, sha256: b.sha256, maxBytes: limits.fileBytes,
    }),
  }
  const httpProxy = createHttpProxy({ allow: config.httpAllow, maxResponseBytes: 2 * 1024 * 1024 })
  let servicePort = 0
  // 端口的"期望值"：优先用面板里改过并落盘的 <stateDir>/ports.json，其次配置文件默认值。
  const portFile = path.join(stateDir, 'ports.json')
  const wantPorts = readPorts(portFile, config.servicePort, config.discoveryPort)
  let discoveryPort = wantPorts.discoveryPort
  /** 由 ctx.effect 里的启动闭包填充：查询 / 热切换监听端口。 */
  let portCtl = null

  const selfInfo = () => ({ id, name: config.displayName || os.hostname(), host: config.network?.advertiseHost || '', port: servicePort, version: currentVersion(), proto: PROTO, caps: capsWithFeatures(['exec', 'fs', 'sync']) })
  const networkRuntime = createNetworkRuntime({
    config,
    stateDir,
    logger: ctx.logger,
    registry,
    selfInfo,
    version: currentVersion(),
  })
  const peerUrl = (peerId, p = '/fishnet/hello') => {
    const peer = registry.get(peerId)
    if (peer) return `http://${peer.host}:${peer.port}${p}`
    // 大厅出站兜底：加入方视角的大厅记录里存了房主 host/port（正式配对/发现表优先）
    const lp = lobby.peerInfo(peerId)
    if (lp && lp.host && lp.port) return `http://${lp.host}:${lp.port}${p}`
    throw new Error(`peer 不存在或已离线: ${peerId}`)
  }
  const signHeaders = (peerId, bodyText) => {
    let rec = trust.get(peerId)
    if (!rec || !rec.myKey) rec = lobby.peerInfo(peerId) // 大厅临时凭证兜底（磁盘永久配对优先）
    if (!rec || !rec.myKey) throw new Error(`未与 ${peerId} 配对`)
    const ts = Date.now()
    const nonce = makeNonce()
    return {
      'x-fishnet-id': id,
      'x-fishnet-key': sign(rec.myKey, bodyText),
      'x-fishnet-ts': String(ts),
      'x-fishnet-nonce': nonce,
      'x-fishnet-key-v2': signV2(rec.myKey, ts, nonce, bodyText),
    }
  }

  // 所有工具共享这个传输抽象。第一阶段只有 direct + SSH，后续 relay
  // provider 可以注入而无需修改 fishnet_exec/file/job/ws-sync 等调用方。
  const peerTransport = createPeerTransport({
    registry,
    sshPeers,
    relay: networkRuntime.relay,
    peerUrl,
    signHeaders,
    httpRequest,
    markPeer,
    logger: ctx.logger,
  })
  const peerRequest = (peerId, pathname, body, timeoutMs = 30000, method = 'POST') => (
    peerTransport.request(peerId, pathname, body, timeoutMs, method, {
      preferDirect: config.network?.preferDirect !== false,
      fallback: method === 'GET' || pathname === '/fishnet/hello',
    })
  )

  // 版本发布/自更新：服务器放 manifest + tgz，各端按需拉取。
  const release = createReleaseManager({
    config, stateDir, currentVersion, peerRequest,
    profile: process.env.DSH_PROFILE || 'web', logger: ctx.logger,
  })

  /**
   * 把本机的一个插件包推到对端并装好：
   *   1) base64 写过去（走 /fishnet/write，1MB 上限内够用）
   *   2) 在对端 base64 -d 还原
   *   3) 在 profile 目录里 pnpm add 装它，再把包名补进 dsh.profile.bundles
   * 对端跑的是 Linux（Termux / App 的 Ubuntu），所以用 sh 而不是 PowerShell。
   */
  const pushPlugin = async (peerId, file, profile = 'web') => {
    const abs = path.resolve(file)
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) throw new Error(`文件不存在: ${abs}`)
    const buf = fs.readFileSync(abs)
    if (buf.length > 700 * 1024) throw new Error(`包太大（${buf.length} 字节），base64 后超过对端 1MB 请求上限`)
    // 从包里读名字，避免把包名硬编码成 dsh-fishnet
    let pkg = {}
    try {
      pkg = JSON.parse(execFileSync('tar', ['-xOzf', abs, 'package/package.json'], { encoding: 'utf8' }))
    } catch (err) {
      throw new Error(`读不出包名（tar -xOzf 失败）: ${err.message}`)
    }
    const name = String(pkg.name || '')
    if (!name) throw new Error('包里没有 name 字段')
    const base = path.basename(abs).replace(/[^\w.@+-]/g, '_')
    const b64Path = `fishnet-inbox/${base}.b64`
    const tgzPath = `fishnet-inbox/${base}`
    const out = { name, version: pkg.version || '' }
    const w = await callPeer(peerId, '/fishnet/write', { path: b64Path, content: buf.toString('base64') }, 60000)
    out.written = w.bytes || buf.length
    const script = [
      'mkdir -p "$HOME/fishnet-inbox"',
      `cd "$HOME" && base64 -d "${b64Path}" > "${tgzPath}" && rm -f "${b64Path}"`,
      `ls -l "$HOME/${tgzPath}"`,
    ].join(' && ')
    const dec = await callPeer(peerId, '/fishnet/exec', { cmd: script, cwd: '', timeout: 120 }, 180000)
    if (dec.code !== 0) throw new Error(`解包失败 exit=${dec.code}: ${(dec.stderr || dec.stdout || '').slice(0, 300)}`)
    out.reconstituted = `$HOME/${tgzPath}`
    const prof = `$HOME/.dsh/profiles/${profile}`
    // 注意：整条命令外面是双引号，这里必须用单引号包名字。
    // 之前用 JSON.stringify(name) 会拼出 "dsh-fishnet"，把外层双引号提前闭掉，
    // node -e 收到的是裸标识符 dsh-fishnet，直接语法错误（远端 exit=1）。
    const nameLit = `'${String(name).replace(/'/g, '')}'`
    const bundleScript = `node -e "const fs=require('fs'),p='package.json',d=JSON.parse(fs.readFileSync(p,'utf8'));d.dsh=d.dsh||{},d.dsh.profile=d.dsh.profile||{};const b=d.dsh.profile.bundles=d.dsh.profile.bundles||[];const n=${nameLit};if(!b.includes(n))b.push(n);fs.writeFileSync(p,JSON.stringify(d,null,2));console.log('bundles:',b.length,'has',n)"`
    const install = [
      `cd "${prof}"`,
      `pnpm add "file:$HOME/${tgzPath}" --registry=https://registry.npmmirror.com 2>&1 | tail -4`,
      bundleScript,
      `node -e "console.log('installed:',require('./node_modules/${name}/package.json').version)"`,
    ].join(' && ')
    const ins = await callPeer(peerId, '/fishnet/exec', { cmd: install, cwd: '', timeout: 300 }, 330000)
    out.installExit = ins.code
    out.installOut = ((ins.stdout || '') + (ins.stderr ? '\n[stderr] ' + ins.stderr : '')).slice(-1800)
    if (ins.code !== 0) throw new Error(`安装失败 exit=${ins.code}: ${out.installOut.slice(0, 400)}`)
    audit.write({ dir: 'out', op: 'push', peer: peerId, path: abs, bytes: buf.length })
    return out
  }

  // callPeer 是 pushPlugin / installPlugin 共用的签名请求入口，必须在它们之前定义；
  // 0.10 抽 tools.js 时把这段删了、却还从 registerTools() 解构，导致 TDZ 直接抛。
  async function callPeer(peerId, pathname, body, timeoutMs = 30000) {
    const payload = JSON.stringify(body)
    const r = await httpJson(peerUrl(peerId, pathname), payload, signHeaders(peerId, payload), timeoutMs)
    if (r.status !== 200) throw new Error(`远端拒绝: ${r.status} ${String(r.text || '').slice(0, 160)}`)
    markPeer(peerId, 'out')
    return r.json || {}
  }

  const installPlugin = createInstall({ callPeer, audit })

  // 工作区同步：服务端给 /fishnet/ws/manifest，发起端在本机执行 runSync。
  // 依赖 peerRequest（签名 + keep-alive agent），所以必须放在它之后。
  const wsSync = createWsSync({ root, peerRequest, audit, logger })
  const fileCopy = createFileCopy({ root, peerRequest, audit })

  const isLoopback = (req) => {
    if (req?.viaRelay) return false
    const a = req.socket.remoteAddress || ''
    return a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1'
  }

  // 配对申请是未信任设备发来的，对端确认（callback）必须知道申请方真正能从
  // 局域网访问的地址。旧协议只带 id/name/key，接收方若没通过 UDP 发现申请方，
  // 就只能报“peer 不存在”，表现为用户点了允许但毫无反应。
  const pairRemoteHost = (req) => {
    const raw = String(req?.socket?.remoteAddress || '').replace(/^::ffff:/, '')
    if (!raw || raw === '127.0.0.1' || raw === '::1' || raw.includes(':')) return ''
    return raw
  }
  const pairEndpoint = (req, body) => {
    const host = String(body?.host || '').trim() || pairRemoteHost(req)
    const port = Number(body?.port) || 0
    return {
      ...(host ? { host } : {}),
      ...(port > 0 && port < 65536 ? { port } : {}),
    }
  }
  const ownPairEndpoint = () => {
    const host = selfInfo().host || ''
    return {
      ...(host ? { host } : {}),
      ...(servicePort > 0 ? { port: servicePort } : {}),
    }
  }
  const pairPeerUrl = (peerId, info, pathname) => {
    if (info?.host && info?.port) return `http://${info.host}:${info.port}${pathname}`
    return peerUrl(peerId, pathname)
  }

  const acceptCode = async (code) => {
    prunePairMap(pending)
    const hit = [...pending.entries()].find(([, v]) => safeEqual(sha256(code), v.codeHash))
    if (!hit) throw new Error('没有匹配的待配对请求（配对码错误或已过期）')
    const [peerId, info] = hit
    const myKey = makeKey()
    trust.put(peerId, { name: info.name, peerKey: info.key, myKey, role: config.defaultRole || 'operator' })
    pending.delete(peerId)
    const r = await httpJson(pairPeerUrl(peerId, info, '/fishnet/pair/confirm'), {
      id, name: selfInfo().name, key: myKey, codeHash: info.codeHash,
    })
    if (r.status !== 200) throw new Error(`确认失败: ${r.status} ${r.text.slice(0, 120)}`)
    audit.write({ dir: 'local', op: 'pair', peer: peerId })
    return { peerId, name: info.name }
  }

  const acceptRequest = async (peerId) => {
    prunePairMap(pendingRequests)
    const info = pendingRequests.get(peerId)
    if (!info) throw new Error('没有来自该设备的待配对申请')
    const myKey = makeKey()
    trust.put(peerId, { name: info.name, peerKey: info.key, myKey, role: config.defaultRole || 'operator' })
    pendingRequests.delete(peerId)
    try {
      const r = await httpJson(pairPeerUrl(peerId, info, '/fishnet/pair/confirm'), {
        id, name: selfInfo().name, key: myKey, request: true, requestToken: info.requestToken,
      })
      if (r.status !== 200) throw new Error(`确认失败: ${r.status} ${r.text.slice(0, 120)}`)
    } catch (err) {
      trust.remove(peerId)
      pendingRequests.set(peerId, info)
      throw err
    }
    audit.write({ dir: 'local', op: 'pair', peer: peerId })
    return { peerId, name: info.name }
  }

  const declineRequest = async (peerId) => {
    prunePairMap(pendingRequests)
    const info = pendingRequests.get(peerId)
    if (!info) throw new Error('没有来自该设备的待配对申请')
    pendingRequests.delete(peerId)
    try {
      await httpJson(peerUrl(peerId, '/fishnet/pair/decline'), { id })
    } catch { /* 对端可能已下线 */ }
    audit.write({ dir: 'local', op: 'unpair', peer: peerId })
    return { peerId, name: info.name }
  }

  const verifySigned = auth.verifySigned

  // 一次性邀请令牌 + 扫码配对：invite 表（默认 5 分钟 TTL、单次有效）与路由集合。
  // acceptRequest/declineRequest 供 /ui/pending-* 复用，所以放在它们之后。
  const invites = createInvites({
    id,
    name: () => config.displayName || os.hostname(),
    getPort: () => servicePort,
    makeKey,
    logger,
  })
  const clientBuildService = createClientBuildService({
    root,
    stateDir,
    config,
    currentVersion,
    id,
    identity: networkRuntime.identity,
    invites,
    audit,
  })
  const { createClientBuild, getClientDownload, consumeClientBuild } = clientBuildService
  const inviteRoutes = createInviteRoutes({
    invites, id, selfInfo, trust, makeKey, audit, isLoopback, readJson, httpJson,
    pendingRequests, prunePairMap, acceptRequest, declineRequest, now: () => Date.now(),
    identityInfo: () => networkRuntime.publicIdentity(),
    signIdentity: (payload) => networkRuntime.signIdentity(payload),
    createClientBuild,
    getClientDownload,
    onClientBuildConsumed: consumeClientBuild,
  })

  // ---- 临时大厅：路由处理器（加入方逻辑在 lib/lobby.js 的 createLobbyClient）----
  const lobbyClient = createLobbyClient({
    id, selfInfo: () => selfInfo(), registry, lobby, makeKey,
    signBye: lobbySignHeaders, httpRequest, httpJson, audit, logger,
  })
  const lobbyJoin = (args) => lobbyClient.join(args)
  const lobbyStatus = () => {
    lobby.sweep()
    const cur = lobby.snapshot()
    if (cur) return { ok: true, lobby: cur }
    const j = lobby.joinedRecent()
    if (j) {
      return {
        ok: true,
        joined: {
          host: j.id, addr: `${j.host}:${j.port}`, name: j.name, scopes: j.scopes,
          expiresAt: j.expiresAt, members: j.members || [],
        },
      }
    }
    return { ok: false }
  }
  const lobbyClose = async () => {
    const n = await lobby.close()
    if (n == null) return { ok: false, error: '当前没有大厅可散场' }
    audit.write({ dir: 'local', op: 'lobby-close', detail: `${n} 名成员已通知` })
    return { ok: true, notified: n }
  }
  const lobbyLeave = async () => {
    lobby.sweep()
    const j = lobby.joinedRecent()
    if (!j) return { ok: false, error: '当前未加入任何大厅（若你是房主，请用 lobby-close 散场）' }
    // 通知房主 bye（大厅专用签名；房主不在线也照样删本地记录）
    try {
      const payload = JSON.stringify({ id, reason: 'leave' })
      await httpJson(`http://${j.host}:${j.port}/fishnet/lobby/bye`, payload, lobbySignHeaders(j.id, payload), 5000)
    } catch { /* 房主不在线无所谓 */ }
    lobby.dropJoined(j.id)
    audit.write({ dir: 'out', op: 'lobby-leave', peer: j.id })
    return { ok: true }
  }
  const loopbackLobby = (fn) => async (req, res) => {
    if (typeof isLoopback === 'function' && !isLoopback(req)) {
      return res.writeHead(403).end(JSON.stringify({ error: 'loopback_only' }))
    }
    return fn(req, res)
  }
  const lobbyCreateRoute = async (req, res) => {
    try {
      const body = await readJson(req)
      const cur = await lobby.create({ name: body?.name, ttlMin: body?.ttlMin, scopes: body?.scopes })
      audit.write({ dir: 'local', op: 'lobby-create', detail: `scopes=${cur.scopes.join(',')} ttl=${cur.ttlMin}min` })
      res.writeHead(200).end(JSON.stringify({ ok: true, lobby: cur }))
    } catch (err) {
      res.writeHead(200).end(JSON.stringify({ ok: false, error: String(err?.message || err) }))
    }
  }
  const lobbyJoinRoute = async (req, res) => {
    try {
      const body = await readJson(req)
      const out = await lobbyJoin({ code: body?.code, host: body?.host })
      res.writeHead(200).end(JSON.stringify(out))
    } catch (err) {
      res.writeHead(200).end(JSON.stringify({ ok: false, error: String(err?.message || err) }))
    }
  }
  const lobbyStatusRoute = (req, res) => {
    res.writeHead(200).end(JSON.stringify(lobbyStatus()))
  }
  const lobbyCloseRoute = async (req, res) => {
    res.writeHead(200).end(JSON.stringify(await lobbyClose()))
  }
  const lobbyLeaveRoute = async (req, res) => {
    res.writeHead(200).end(JSON.stringify(await lobbyLeave()))
  }
  /**
   * 会话模式：服务器下发凭证直接采纳，不经网络扫描（session-broker 已把席位登记到
   * 房主侧大厅，客户端只把 wait 下发的席位凭证采纳进本机 RAM joined 表，
   * 行为与 lobby-join 成功后一致；仅内存、绝不写 trust.json）。
   */
  const lobbyAdoptRoute = async (req, res) => {
    try {
      const body = await readJson(req)
      const hostId = String(body?.hostId || '').trim()
      if (!hostId || !body?.peerKey || !body?.myKey) {
        return res.writeHead(200).end(JSON.stringify({ ok: false, error: '采纳需要 hostId、peerKey、myKey 字段' }))
      }
      lobby.setJoined(hostId, {
        host: String(body?.host || hostId),
        port: Number(body?.port) || 0,
        name: body?.name,
        peerKey: String(body.peerKey),
        myKey: String(body.myKey),
        scopes: Array.isArray(body?.scopes) ? body.scopes : undefined,
        expiresAt: Number(body?.expiresAt) || undefined,
        members: Array.isArray(body?.members) ? body.members : [],
      })
      const joined = lobby.joinedInfo(hostId)
      audit.write({ dir: 'local', op: 'lobby-adopt', peer: hostId })
      const memberCount = (joined?.members?.length) || lobby.current()?.members.size || lobby.joined.size
      res.writeHead(200).end(JSON.stringify({ ok: true, memberCount }))
    } catch (err) {
      res.writeHead(200).end(JSON.stringify({ ok: false, error: String(err?.message || err) }))
    }
  }
  // 网络自检 doctor 实例：工具（fishnet_doctor）与回环路由（/ui/doctor）共用同一实例
  const doctor = createDoctor({ config, id, registry, trust, logger })
  /**
   * 网络邻居聚合（回环）：拉取每个已配对设备的共享目录声明，面板/管理页一次拿全。
   * 逐台独立成功/失败（对端离线/拒绝不阻塞其他台），并发 4；仅回环可访问。
   */
  const neighborSharesRoute = async (req, res) => {
    if (typeof isLoopback === 'function' && !isLoopback(req)) {
      return res.writeHead(403).end(JSON.stringify({ error: 'loopback_only' }))
    }
    const peers = trust.list().filter((p) => p.id !== id)
    const results = []
    let idx = 0
    const worker = async () => {
      while (idx < peers.length) {
        const i = idx; idx += 1
        const p = peers[i]
        try {
          const r = await peerRequest(p.id, '/fishnet/shares', undefined, 8000, 'GET')
          if (r.status === 200 && r.json?.ok) {
            results.push({ id: p.id, name: p.name || p.id, shares: Array.isArray(r.json.shares) ? r.json.shares : [] })
          } else {
            results.push({ id: p.id, name: p.name || p.id, error: r.json?.error || `HTTP ${r.status}` })
          }
        } catch (err) {
          results.push({ id: p.id, name: p.name || p.id, error: String(err?.message || err) })
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(4, peers.length) }, () => worker()))
    audit.write({ dir: 'local', op: 'shares-browse', peers: peers.length })
    res.writeHead(200).end(JSON.stringify({ ok: true, peers: results }))
  }
  /**
   * 目录台账聚合（回环）：把本机学习层台账与每台已配对设备的声明层拼在一起，供面板一次拿全。
   * 逐台独立成功/失败（对端离线/未支持 dirs 不阻塞其他台），并发 4；仅回环可访问。
   */
  const neighborDirsRoute = async (req, res) => {
    if (typeof isLoopback === 'function' && !isLoopback(req)) {
      return res.writeHead(403).end(JSON.stringify({ error: 'loopback_only' }))
    }
    const peers = trust.list().filter((p) => p.id !== id)
    const nameOf = new Map(peers.map((p) => [p.id, p.name || p.id]))
    const results = []
    let idx = 0
    const worker = async () => {
      while (idx < peers.length) {
        const i = idx; idx += 1
        const p = peers[i]
        const learned = dirLedger.list(p.id)
        const row = {
          id: p.id, name: p.name || p.id,
          root: learned.root || '', os: learned.os || '',
          declared: [], learned: learned.dirs.map((d) => ({ alias: d.alias, kind: d.kind, path: d.path, hits: d.hits, score: d.score, state: d.state, pinned: d.pinned })),
        }
        try {
          const r = await peerRequest(p.id, '/fishnet/dirs', undefined, 8000, 'GET')
          if (r.status === 200 && r.json?.ok) {
            row.declared = Array.isArray(r.json.dirs) ? r.json.dirs : []
            row.root = r.json.root || row.root
            row.os = r.json.os || row.os
            try { dirLedger.mergeDeclared(p.id, r.json) } catch { /* 并入失败不影响展示 */ }
          } else if (r.status === 404) {
            row.error = '对端版本不支持目录声明（<0.22），仅本机学习台账可用'
          } else {
            row.error = r.json?.error || `HTTP ${r.status}`
          }
        } catch (err) {
          row.error = String(err?.message || err)
        }
        results.push(row)
      }
    }
    await Promise.all(Array.from({ length: Math.min(4, peers.length) }, () => worker()))
    audit.write({ dir: 'local', op: 'dirs-browse', peers: peers.length })
    res.writeHead(200).end(JSON.stringify({ ok: true, self: { id, name: config.displayName || os.hostname(), root, dirs: declaredDirs().dirs }, peers: results }))
  }

  /**
   * bye 验签（尽力而为）：带了签名头就必须能用候选 key 之一验过，防止局域网伪造
   * bye 踢人；没带签名头按公开路由规格放行（最多把人踢出临时大厅，可幂等重进）。
   */
  const lobbyByeSigOk = (req, raw, peerKeys) => {
    if (!peerKeys.length) return true
    const v2 = req.headers?.['x-fishnet-key-v2']
    const ts = Number(req.headers?.['x-fishnet-ts'])
    const nonce = String(req.headers?.['x-fishnet-nonce'] || '')
    if (v2 && ts && nonce) {
      if (!(Math.abs(Date.now() - ts) <= (config.replayWindowMs || 120000))) return false
      return peerKeys.some((k) => safeEqual(v2, signV2(k, ts, nonce, raw)))
    }
    const v1 = req.headers?.['x-fishnet-key']
    if (v1) return peerKeys.some((k) => safeEqual(v1, sign(k, raw)))
    return true
  }

  const routes = {
    'GET /fishnet/healthz': (req, res) => res.writeHead(200).end(JSON.stringify({ ok: true, id, port: servicePort, version: currentVersion() })),
    'GET /fishnet/hello': (req, res) => res.writeHead(200).end(JSON.stringify(selfInfo())),
    'GET /fishnet/peers': (req, res) => {
      const result = auth.verify(req, '')
      if (!result.ok) return res.writeHead(result.status || 403).end(JSON.stringify({ error: result.code || 'untrusted_peer' }))
      if (!roleAllows(result.rec, 'status')) return res.writeHead(403).end(JSON.stringify({ error: 'SCOPE_DENIED' }))
      return res.writeHead(200).end(JSON.stringify({ peers: [...registry.list(), ...sshPeers.list()] }))
    },

    'POST /fishnet/pair/begin': async (req, res) => {
      const body = await readJson(req)
      if (!body?.id || !body?.codeHash || !body?.key) return res.writeHead(400).end(JSON.stringify({ error: 'bad_request' }))
      prunePairMap(pending)
      pending.set(body.id, { name: body.name || body.id, codeHash: body.codeHash, key: body.key, ...pairEndpoint(req, body), at: Date.now() })
      // 收到配对/申请落审计（0.21.0）：此前只在 accept 成功时留痕，事后无法追溯对端是否发过。
      audit.write({ dir: 'in', op: 'pair-begin', peer: String(body.id).slice(0, 80), name: String(body.name || '').slice(0, 64) })
      res.writeHead(200).end(JSON.stringify({ ok: true }))
    },

    'POST /fishnet/pair/request': async (req, res) => {
      const body = await readJson(req)
      if (!body?.id || !body?.key || !body?.requestToken) return res.writeHead(400).end(JSON.stringify({ error: 'bad_request' }))
      prunePairMap(pendingRequests)
      pendingRequests.set(body.id, { name: body.name || body.id, key: body.key, requestToken: body.requestToken, ...pairEndpoint(req, body), at: Date.now() })
      audit.write({ dir: 'in', op: 'pair-request', peer: String(body.id).slice(0, 80), name: String(body.name || '').slice(0, 64) })
      res.writeHead(200).end(JSON.stringify({ ok: true }))
    },

    'POST /fishnet/pair/decline': async (req, res) => {
      const body = await readJson(req)
      if (body?.id) {
        const rec = outgoing.get(body.id)
        if (rec && rec.request) { outgoing.delete(body.id); trust.remove(body.id) }
      }
      res.writeHead(200).end(JSON.stringify({ ok: true }))
    },

    'POST /fishnet/pair/accept': async (req, res) => {
      const body = await readJson(req)
      const code = String(body?.code || '')
      const hit = [...pending.entries()].find(([, v]) => safeEqual(sha256(code), v.codeHash))
      if (!hit) return res.writeHead(403).end(JSON.stringify({ error: 'code_mismatch' }))
      const [peerId, info] = hit
      trust.put(peerId, { name: info.name, peerKey: info.key, role: config.defaultRole || 'operator' })
      pending.delete(peerId)
      res.writeHead(200).end(JSON.stringify({ ok: true, peer: peerId }))
    },

    'POST /fishnet/pair/confirm': async (req, res) => {
      const body = await readJson(req)
      const rec = outgoing.get(body?.id)
      if (!rec || (rec.request && !safeEqual(String(body?.requestToken || ''), rec.requestToken)) || (!rec.request && !safeEqual(String(body?.codeHash || ''), rec.codeHash))) {
        return res.writeHead(403).end(JSON.stringify({ error: 'unknown_pairing' }))
      }
      trust.put(body.id, { name: body.name || body.id, peerKey: body.key, myKey: rec.myKey, role: rec.role || config.defaultRole || 'operator' })
      outgoing.delete(body.id)
      // 对端 confirm 回写也落审计（0.21.1）：与 pair-request 的 dir:in 对齐，
      // 手机侧排障时能追溯"云端何时确认了这条配对"。
      audit.write({ dir: 'in', op: 'pair-confirm', peer: String(body.id).slice(0, 80) })
      res.writeHead(200).end(JSON.stringify({ ok: true }))
    },

    'POST /fishnet/exec': async (req, res) => {
      const raw = await readBody(req)
      const a = auth.verify(req, raw, { mutating: true })
      if (!a.ok) return res.writeHead(a.status || 403).end(JSON.stringify({ error: a.code || 'untrusted_peer' }))
      if (!roleAllows(a.rec, 'exec')) return res.writeHead(403).end(JSON.stringify({ error: 'SCOPE_DENIED' }))
      let body
      try { body = JSON.parse(raw) } catch { return res.writeHead(400).end(JSON.stringify({ error: 'bad_json' })) }
      // 目录台账：cwd 允许写 ~alias/... 或 @alias/...，由本机把自己声明的短名换算成真实路径
      // （rsync module / Syncthing folder id 同构：对端不必知道本机绝对路径）。
      const exp = resolveDirAlias(body.cwd)
      if (!exp.ok) {
        audit.write({ dir: 'in', peer: req.headers['x-fishnet-id'], op: 'exec', cwd: String(body.cwd || ''), error: 'alias_unknown' })
        return res.writeHead(404).end(JSON.stringify({ error: 'alias_unknown', reason: exp.reason, candidates: exp.candidates || [] }))
      }
      const out = await runCommand({ cmd: String(body.cmd || ''), cwd: exp.value, timeout: body.timeout, root, encoding: body.encoding || 'auto' })
      audit.write({ dir: 'in', peer: req.headers['x-fishnet-id'], op: 'exec', cmd: String(body.cmd || '').slice(0, 200), cwd: exp.value || '', exit: out.code })
      res.writeHead(200).end(JSON.stringify({ ok: true, ...out }))
    },

    'GET /ui': (req, res) => {
      if (!isLoopback(req)) return res.writeHead(403).end(JSON.stringify({ error: 'loopback_only' }))
      res.setHeader('content-type', 'text/html; charset=utf-8')
      res.writeHead(200).end(UI_HTML)
    },

    'POST /ui/unpair': async (req, res) => {
      if (!isLoopback(req)) return res.writeHead(403).end(JSON.stringify({ error: 'loopback_only' }))
      const body = await readJson(req)
      trust.remove(String(body.peer || ''))
      audit.write({ dir: 'local', op: 'unpair', peer: body.peer })
      res.writeHead(200).end(JSON.stringify({ ok: true }))
    },

    'POST /ui/accept': async (req, res) => {
      if (!isLoopback(req)) return res.writeHead(403).end(JSON.stringify({ error: 'loopback_only' }))
      const body = await readJson(req)
      try {
        const r = await acceptCode(String(body.code || '').trim())
        res.writeHead(200).end(JSON.stringify({ ok: true, ...r }))
      } catch (e) {
        res.writeHead(400).end(JSON.stringify({ ok: false, error: e.message }))
      }
    },

    'POST /fishnet/read': async (req, res) => {
      const raw = await readBody(req)
      const authResult = auth.verify(req, raw)
      if (!authResult.ok) return res.writeHead(authResult.status || 403).end(JSON.stringify({ error: authResult.code || 'untrusted_peer' }))
      if (!roleAllows(authResult.rec, 'file.read')) return res.writeHead(403).end(JSON.stringify({ error: 'SCOPE_DENIED' }))
      const body = JSON.parse(raw || '{}')
      const rdPath = expandReqPath(body.path, res, 'read', req.headers['x-fishnet-id'])
      if (rdPath === null) return
      try {
        const out = await readText(root, rdPath, body.maxBytes)
        audit.write({ dir: 'in', op: 'read', path: body.path, size: out.size })
        res.writeHead(200).end(JSON.stringify({ ok: true, ...out }))
      } catch (e) {
        audit.write({ dir: 'in', op: 'read', path: body.path, error: e.message })
        throw e
      }
    },

    'POST /fishnet/write': async (req, res) => {
      const raw = await readBody(req)
      const authResult = auth.verify(req, raw, { mutating: true })
      if (!authResult.ok) return res.writeHead(authResult.status || 403).end(JSON.stringify({ error: authResult.code || 'untrusted_peer' }))
      if (!roleAllows(authResult.rec, 'file.write')) return res.writeHead(403).end(JSON.stringify({ error: 'SCOPE_DENIED' }))
      const body = JSON.parse(raw || '{}')
      const wrPath = expandReqPath(body.path, res, 'write', req.headers['x-fishnet-id'])
      if (wrPath === null) return
      try {
        const out = await writeText(root, wrPath, body.content)
        audit.write({ dir: 'in', op: 'write', path: body.path, bytes: out.bytes })
        res.writeHead(200).end(JSON.stringify({ ok: true, ...out }))
      } catch (e) {
        audit.write({ dir: 'in', op: 'write', path: body.path, error: e.message })
        throw e
      }
    },

    'POST /fishnet/list': async (req, res) => {
      const raw = await readBody(req)
      const authResult = auth.verify(req, raw)
      if (!authResult.ok) return res.writeHead(authResult.status || 403).end(JSON.stringify({ error: authResult.code || 'untrusted_peer' }))
      if (!roleAllows(authResult.rec, 'file.read')) return res.writeHead(403).end(JSON.stringify({ error: 'SCOPE_DENIED' }))
      const body = JSON.parse(raw || '{}')
      const lsPath = expandReqPath(body.path, res, 'list', req.headers['x-fishnet-id'])
      if (lsPath === null) return
      try {
        const out = await listDir(root, lsPath, body.limit)
        audit.write({ dir: 'in', op: 'list', path: body.path, count: out.entries.length })
        res.writeHead(200).end(JSON.stringify({ ok: true, ...out }))
      } catch (e) {
        audit.write({ dir: 'in', op: 'list', path: body.path, error: e.message })
        throw e
      }
    },
    // 共享目录声明（网络邻居入口）：已配对且具备 file.read 权限才可查询；
    // 只是"愿意被看见"的清单，实际浏览/读取仍由 /fishnet/list、/fishnet/read 的
    // 角色/scope + root 沙箱把关（shares 不改变权限执行，见 lib/shares.js）。
    'GET /fishnet/shares': async (req, res) => {
      const raw = await readBody(req)
      const authResult = auth.verify(req, raw)
      if (!authResult.ok) return res.writeHead(authResult.status || 403).end(JSON.stringify({ error: authResult.code || 'untrusted_peer' }))
      if (!roleAllows(authResult.rec, 'file.read')) return res.writeHead(403).end(JSON.stringify({ error: 'SCOPE_DENIED' }))
      const { shares } = await normalizeShares(config, { root, fs })
      audit.write({ dir: 'in', op: 'shares', peer: String(authResult.rec?.name || authResult.id || '') })
      res.writeHead(200).end(JSON.stringify({ ok: true, shares: sharesManifest(shares) }))
    },
    // 设备目录声明（0.22）：已配对且具备 file.read 才可查询。这是"本机愿意让对方知道的入口清单"，
    // 与实际读写权限无关（仍由 roleAllows + resolveInRoot 把关）。默认不外泄绝对路径：
    // dirsExposePath=false 时只回 alias/kind/rel，别名由本机换算（Syncthing "path 不发给对端"同构）。
    'GET /fishnet/dirs': async (req, res) => {
      const raw = await readBody(req)
      const authResult = auth.verify(req, raw)
      if (!authResult.ok) return res.writeHead(authResult.status || 403).end(JSON.stringify({ error: authResult.code || 'untrusted_peer' }))
      if (!roleAllows(authResult.rec, 'file.read')) return res.writeHead(403).end(JSON.stringify({ error: 'SCOPE_DENIED' }))
      const { dirs, warnings } = declaredDirs()
      audit.write({ dir: 'in', op: 'dirs', peer: String(authResult.rec?.name || authResult.id || '') })
      res.writeHead(200).end(JSON.stringify({
        ...dirsManifest(dirs, { exposePath: Boolean(config.dirsExposePath), root, home: os.homedir(), osName: process.platform }),
        ...(warnings.length ? { warnings } : {}),
      }))
    },
    'GET /fishnet/api/status': (req, res) => {
      const now = Date.now()
      // 面板在浏览器里跑，知道用户真正的时区；顺手记下来，工具输出也能用本地时间。
      try { setClientTimeZone(new URL(req.url, 'http://x').searchParams.get('tz')) } catch { /* 没带或格式不对就保持原样 */ }
      const paired = trust.list()
      const discovered = registry.list()
      const byId = new Map(discovered.map((p) => [p.id, p]))
      // 发现心跳与"最近通信"分开算：前者看 UDP 广播/probe，后者看双向请求。
      // 手动播种的设备 probe 每 5 秒刷新一次；只靠入站通信的设备给 2 分钟宽限，
      // 避免"刚同步完、下一秒面板就说离线"。
      const discoveryFreshMs = Math.max(5000, Number(config.peerTimeoutMs) || 15000)
      const trafficFreshMs = Math.max(discoveryFreshMs, 120000)
      const statusOf = (peerId) => {
        const p = byId.get(peerId)
        const act = activity.get(peerId)
        const discoveryFresh = !!p && p.ageMs <= discoveryFreshMs
        const trafficFresh = !!act && now - act.at <= trafficFreshMs
        const lastSeenAt = Math.max(p ? now - p.ageMs : 0, act ? act.at : 0) || null
        return {
          online: discoveryFresh || trafficFresh,
          via: discoveryFresh ? 'discovery' : trafficFresh ? 'traffic' : '',
          lastSeenAt,
        }
      }
      const peersOut = discovered.map((p) => {
        const s = statusOf(p.id)
        return {
          id: p.id, name: p.name, host: p.host, port: p.port, caps: p.caps,
          ageMs: p.ageMs, rttMs: p.rttMs ?? null, paired: !!trust.get(p.id),
          online: s.online, via: s.via, lastSeenAt: s.lastSeenAt,
        }
      })
      // 配对过、最近有通信但没被发现的设备也列出来：这才是"连着但面板说离线"的修复点。
      const known = new Set(peersOut.map((p) => p.id))
      for (const p of paired) {
        if (known.has(p.id)) continue
        const s = statusOf(p.id)
        if (!s.online) continue
        peersOut.push({
          id: p.id, name: p.name || p.id, host: '', port: 0, caps: [],
          ageMs: Math.max(0, now - (s.lastSeenAt || now)), rttMs: null,
          paired: true, online: true, via: s.via, lastSeenAt: s.lastSeenAt,
        })
      }
      // 静态 SSH 对端（staticPeers）常驻在线，不依赖 UDP 发现。
      for (const sp of sshPeers.list()) {
        if (known.has(sp.id)) continue
        const peerCfg = sshPeers.get(sp.id)
        const allow = peerCfg?.allow || ['read', 'write', 'list', 'file']
        const caps = ['fs']
        if (allow.includes('exec')) caps.push('exec')
        if (allow.includes('file')) caps.push('file')
        if (allow.includes('job') || allow.includes('exec')) caps.push('job')
        peersOut.push({
          ...sp, caps, online: true, via: 'ssh', paired: true,
          ageMs: 0, rttMs: null, lastSeenAt: null,
        })
      }
      res.writeHead(200).end(JSON.stringify({
        id,
        name: config.displayName || os.hostname(),
        port: servicePort,
        discoveryPort,
        portRange: config.servicePortRange,
        version: currentVersion(),
        online: peersOut.filter((p) => p.online).length,
        paired: paired.length + sshPeers.list().length,
        audit: !!config.auditLog,
        peers: peersOut,
        pairedList: paired.map((p) => ({ id: p.id, name: p.name, pairedAt: p.pairedAt, ...statusOf(p.id) })),
        jobs: jobs.list(),
        pendingRequests: [...pendingRequests.entries()].map(([pid, v]) => ({ id: pid, name: v.name, at: v.at })),
        tunnels: Array.isArray(config.tunnels) ? config.tunnels : [],
        timeZone: clientTimeZone || systemTimeZone(),
        serverTime: now,
        nics: nicsList(),
        boot: bootStatus,
        builtinTunnel: config.tunnelEnabled && activeTunnelWatch && typeof activeTunnelWatch.state === 'function'
          ? activeTunnelWatch.state()
          : null,
      }))
    },

    'POST /fishnet/api/tunnels/restart': async (req, res) => {
      try {
        const body = await readJson(req)
        const target = typeof body?.name === 'string' ? body.name : ''
        for (const j of jobs.list()) {
          if (!String(j.name || '').startsWith('tunnel:')) continue
          if (target && j.name !== target) continue
          try { jobs.stop(j.jobId, true) } catch { /* 已结束 */ }
        }
        setTimeout(() => { try { ensureSupervisorTunnels(config, logger, jobs) } catch { /* 兜底 */ } }, 800)
        res.writeHead(200).end(JSON.stringify({ ok: true }))
      } catch (err) {
        res.writeHead(500).end(JSON.stringify({ ok: false, error: String(err?.message || err) }))
      }
    },

    'POST /fishnet/api/job/stop': async (req, res) => {
      try {
        const body = await readJson(req)
        const jobId = String(body?.jobId || '')
        if (!jobId) return res.writeHead(400).end(JSON.stringify({ ok: false, error: 'jobId 必填' }))
        const out = jobs.stop(jobId, true)
        res.writeHead(200).end(JSON.stringify({ ok: true, ...out }))
      } catch (err) {
        res.writeHead(err?.status || 500).end(JSON.stringify({ ok: false, error: String(err?.message || err) }))
      }
    },

    // 运行指标：扫描次数/跳过次数/扫描与推送耗时（EWMA 平滑），排障时先看这里。
    'GET /fishnet/api/metrics': (req, res) => {
      const snap = metrics.snapshot()
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }).end(JSON.stringify({
        ok: true,
        ...snap,
        http: httpMetrics(),
        discovery: discoveryStats(),
        peers: registry.list().map((p) => ({ id: p.id, rttMs: p.rttMs ?? null, ageMs: p.ageMs })),
      }))
    },

    // 手动播种对端：UDP 广播被休眠/路由器吃掉时，用它的 HTTP 端口把它捞回 registry。
    // 只用于已配对设备的"重新发现"，不做任何信任决定。
    'POST /fishnet/api/peers/seed': async (req, res) => {
      try {
        const body = await readJson(req)
        const host = String(body?.host || '').trim()
        const port = Number(body?.port)
        if (!host || !(port > 0 && port < 65536)) {
          return res.writeHead(400).end(JSON.stringify({ ok: false, error: 'host/port 必填' }))
        }
        const r = await httpRequest(`http://${host}:${port}/fishnet/hello`, { method: 'GET', timeoutMs: 4000 })
        const info = r.json
        if (r.status !== 200 || !info || !info.id) {
          return res.writeHead(502).end(JSON.stringify({ ok: false, error: `hello 失败: ${r.status}` }))
        }
        // Seed host/port is the actual reachable endpoint.  A remote node may
        // advertise its own servicePort (for example 39700) while this entry
        // reaches it through an SSH local-forward (for example 13970).
        // Never replace the caller-supplied reachable port with hello.port.
        registry.upsert({ ...info, port, manual: true }, host)
        const seeded = registry.get(info.id)
        const list = readManualPeers(stateDir).filter((x) => x.id !== info.id)
        list.push({ id: seeded.id, name: seeded.name, host: seeded.host, port: seeded.port, version: seeded.version, proto: seeded.proto, caps: seeded.caps })
        writeManualPeers(stateDir, list)
        res.writeHead(200).end(JSON.stringify({ ok: true, peer: registry.get(info.id) }))
      } catch (err) {
        res.writeHead(500).end(JSON.stringify({ ok: false, error: String(err?.message || err) }))
      }
    },

    'GET /fishnet/api/peers': (req, res) => {
      const lan = registry.list().map((p) => ({ ...p, paired: !!trust.get(p.id) }))
      res.writeHead(200).end(JSON.stringify({ peers: [...lan, ...sshPeers.list()] }))
    },

    // 端口管理：看当前监听、看对端从哪个端口连过来的、改端口并热重启。
    'GET /fishnet/api/ports': (req, res) => {
      if (!portCtl) return res.writeHead(503).end(JSON.stringify({ error: '服务尚未启动' }))
      res.writeHead(200).end(JSON.stringify(portCtl.status()))
    },

    'POST /fishnet/api/ports': async (req, res) => {
      if (!portCtl) return res.writeHead(503).end(JSON.stringify({ error: '服务尚未启动' }))
      const body = await readJson(req)
      let plan
      try {
        plan = await portCtl.precheck({ servicePort: body.servicePort, discoveryPort: body.discoveryPort })
      } catch (err) {
        return res.writeHead(err.status || 400).end(JSON.stringify({ error: String(err.message || err) }))
      }
      // 先回话再动手：这次请求就挂在旧监听上，先关服务器会把响应吞掉。
      res.writeHead(200).end(JSON.stringify({ ok: true, pending: true, servicePort: plan.servicePort, discoveryPort: plan.discoveryPort }))
      setTimeout(() => {
        portCtl.apply(plan).catch((err) => logger?.warn?.(`fishnet 切端口失败: ${err.message}`))
      }, 80)
    },

    'GET /fishnet/api/audit': (req, res) => {
      const url = new URL(req.url || '/', 'http://localhost')
      const limit = Math.max(1, Math.min(Number(url.searchParams.get('limit')) || 40, 200))
      res.writeHead(200).end(JSON.stringify({ rows: audit.tail(limit) }))
    },

    'POST /fishnet/api/exec': async (req, res) => {
      const body = await readJson(req)
      const peerId = String(body?.peer || '') || defaultPeerId()
      if (!peerId) return res.writeHead(400).end(JSON.stringify({ ok: false, error: 'peer_required' }))
      const payload = JSON.stringify({ cmd: String(body.cmd || ''), cwd: body.cwd || '', timeout: Number(body.timeout) || 60 })
      const r = await httpJson(peerUrl(peerId, '/fishnet/exec'), payload, signHeaders(peerId, payload), ((Number(body.timeout) || 60) + 10) * 1000)
      res.writeHead(200).end(JSON.stringify({ ok: r.status === 200, status: r.status, result: r.json, text: r.text.slice(0, 4000) }))
    },

    // ---- 网络邻居的浏览/预览：把本机面板请求代理到对端 /fishnet/list|read ----
    // 仅回环（transport 层统一门控）；实际权限仍由对端的配对 + file.read scope + root 把关。
    'POST /fishnet/api/list': async (req, res) => {
      const body = await readJson(req)
      const peerId = String(body?.peer || '') || defaultPeerId()
      if (!peerId) return res.writeHead(400).end(JSON.stringify({ ok: false, error: 'peer_required' }))
      const payload = JSON.stringify({ path: String(body.path || ''), limit: Number(body.limit) || 500 })
      const r = await httpJson(peerUrl(peerId, '/fishnet/list'), payload, signHeaders(peerId, payload), 20000)
      res.writeHead(200).end(JSON.stringify({ ok: r.status === 200, status: r.status, ...(r.json || {}), error: r.json?.error || (r.status !== 200 ? `HTTP ${r.status}` : undefined) }))
    },
    'POST /fishnet/api/read': async (req, res) => {
      const body = await readJson(req)
      const peerId = String(body?.peer || '') || defaultPeerId()
      if (!peerId) return res.writeHead(400).end(JSON.stringify({ ok: false, error: 'peer_required' }))
      const payload = JSON.stringify({ path: String(body.path || ''), maxBytes: Number(body.maxBytes) || 65536 })
      const r = await httpJson(peerUrl(peerId, '/fishnet/read'), payload, signHeaders(peerId, payload), 30000)
      res.writeHead(200).end(JSON.stringify({ ok: r.status === 200, status: r.status, ...(r.json || {}), error: r.json?.error || (r.status !== 200 ? `HTTP ${r.status}` : undefined) }))
    },

    'POST /fishnet/api/pair': async (req, res) => {
      const body = await readJson(req)
      const peerId = String(body?.peer || '') || defaultPeerId()
      if (!peerId) return res.writeHead(400).end(JSON.stringify({ ok: false, error: 'peer_required' }))
      const code = makeCode()
      const key = makeKey()
      prunePairMap(outgoing)
      outgoing.set(peerId, { codeHash: sha256(code), at: Date.now(), myKey: key })
      const peer = registry.get(peerId)
      const name = peer?.name || peerId
      try {
        const r = await httpJson(peerUrl(peerId, '/fishnet/pair/begin'), { id, name: selfInfo().name, codeHash: sha256(code), key, ...ownPairEndpoint() })
        if (r.status !== 200) return res.writeHead(200).end(JSON.stringify({ ok: false, error: `对端拒绝配对 ${r.status}`, text: r.text.slice(0, 200) }))
        res.writeHead(200).end(JSON.stringify({ ok: true, code, peer: peerId, name }))
      } catch (err) {
        res.writeHead(200).end(JSON.stringify({ ok: false, error: String(err && err.message ? err.message : err) }))
      }
    },

    'POST /fishnet/api/pair-request': async (req, res) => {
      const body = await readJson(req)
      const peerId = String(body?.peer || '')
      if (!peerId) return res.writeHead(400).end(JSON.stringify({ ok: false, error: 'peer_required' }))
      const key = makeKey()
      // 面板发起的申请必须带 requestToken（0.21.0 修复）：0.17+ 接收端必填该字段，
      // 缺失会被 400 拒绝，confirm 阶段也校验它——与 tools.js 的 fishnet_pair 对齐。
      const requestToken = makeKey()
      const peer = registry.get(peerId)
      const name = peer?.name || peerId
      prunePairMap(outgoing)
      outgoing.set(peerId, { at: Date.now(), myKey: key, request: true, requestToken })
      try {
        const r = await httpJson(peerUrl(peerId, '/fishnet/pair/request'), { id, name: selfInfo().name, key, requestToken, ...ownPairEndpoint() })
        if (r.status === 404) {
          // 对端是旧版本，退回 6 位配对码流程
          outgoing.delete(peerId)
          const code = makeCode()
          const key2 = makeKey()
          prunePairMap(outgoing)
          outgoing.set(peerId, { codeHash: sha256(code), at: Date.now(), myKey: key2 })
          const r2 = await httpJson(peerUrl(peerId, '/fishnet/pair/begin'), { id, name: selfInfo().name, codeHash: sha256(code), key: key2, ...ownPairEndpoint() })
          if (r2.status !== 200) {
            outgoing.delete(peerId)
            return res.writeHead(200).end(JSON.stringify({ ok: false, error: `对端拒绝配对 ${r2.status}`, text: r2.text.slice(0, 200) }))
          }
          return res.writeHead(200).end(JSON.stringify({ ok: true, code, fallback: true, peer: peerId, name }))
        }
        if (r.status !== 200) {
          outgoing.delete(peerId)
          return res.writeHead(200).end(JSON.stringify({ ok: false, error: `对端拒绝配对申请 ${r.status}`, text: r.text.slice(0, 200) }))
        }
        res.writeHead(200).end(JSON.stringify({ ok: true, requested: true, peer: peerId, name }))
      } catch (err) {
        outgoing.delete(peerId)
        res.writeHead(200).end(JSON.stringify({ ok: false, error: String(err && err.message ? err.message : err) }))
      }
    },

    'POST /fishnet/api/pair-request-accept': async (req, res) => {
      const body = await readJson(req)
      try {
        const r = await acceptRequest(String(body?.peer || ''))
        res.writeHead(200).end(JSON.stringify({ ok: true, ...r }))
      } catch (err) {
        res.writeHead(200).end(JSON.stringify({ ok: false, error: String(err && err.message ? err.message : err) }))
      }
    },

    'POST /fishnet/api/pair-request-decline': async (req, res) => {
      const body = await readJson(req)
      try {
        const r = await declineRequest(String(body?.peer || ''))
        res.writeHead(200).end(JSON.stringify({ ok: true, ...r }))
      } catch (err) {
        res.writeHead(200).end(JSON.stringify({ ok: false, error: String(err && err.message ? err.message : err) }))
      }
    },

    'POST /fishnet/api/accept': async (req, res) => {
      const body = await readJson(req)
      try {
        const r = await acceptCode(String(body?.code || '').trim())
        res.writeHead(200).end(JSON.stringify({ ok: true, ...r }))
      } catch (err) {
        res.writeHead(200).end(JSON.stringify({ ok: false, error: String(err && err.message ? err.message : err) }))
      }
    },

    'POST /fishnet/api/unpair': async (req, res) => {
      const body = await readJson(req)
      const peerId = String(body?.peer || '') || defaultPeerId()
      if (!peerId) return res.writeHead(400).end(JSON.stringify({ ok: false, error: 'peer_required' }))
      trust.remove(peerId)
      outgoing.delete(peerId)
      audit.write({ dir: 'local', op: 'unpair', peer: peerId })
      res.writeHead(200).end(JSON.stringify({ ok: true, peer: peerId }))
    },

    'POST /fishnet/api/push': async (req, res) => {
      const body = await readJson(req)
      const peerId = String(body?.peer || '') || defaultPeerId()
      const file = String(body?.file || '')
      if (!peerId || !file) return res.writeHead(400).end(JSON.stringify({ ok: false, error: 'peer_and_file_required' }))
      try {
        const out = await pushPlugin(peerId, file, body?.profile || 'web')
        res.writeHead(200).end(JSON.stringify({ ok: true, ...out }))
      } catch (err) {
        res.writeHead(200).end(JSON.stringify({ ok: false, error: String(err && err.message ? err.message : err), stack: String(err && err.stack || '').split('\n').slice(0, 4).join(' | ') }))
      }
    },

    // ---- 工作区同步（0.11.0）：脚本/面板都能直接调，不用另起监听端口 ----
    'GET /fishnet/api/ws/manifest': async (req, res) => {
      const url = new URL(req.url || '/', 'http://localhost')
      try {
        const out = await wsSync.manifest(url.searchParams.get('path') || '', {
          maxFiles: Number(url.searchParams.get('maxFiles')) || 20000,
          skipDirs: String(url.searchParams.get('skipDirs') || '').split(',').filter(Boolean),
        })
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }).end(JSON.stringify({ ok: true, ...out }))
      } catch (err) {
        res.writeHead(err.status || 500).end(JSON.stringify({ ok: false, error: String(err?.message || err) }))
      }
    },

    'POST /fishnet/api/ws/sync': async (req, res) => {
      const body = await readJson(req)
      try {
        const out = await wsSync.runSync({
          peer: body?.peer,
          localRoot: body?.localRoot || body?.localDir,
          remoteDir: body?.remoteDir || body?.remoteRoot,
          direction: ['both', 'push', 'pull'].includes(body?.direction) ? body.direction : 'both',
          dry: !!body?.dry,
          deleteMissing: !!body?.deleteMissing,
          skipDirs: body?.skipDirs,
          maxFiles: body?.maxFiles,
        })
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }).end(JSON.stringify(out))
      } catch (err) {
        res.writeHead(err.status || 500, { 'content-type': 'application/json; charset=utf-8' }).end(JSON.stringify({ ok: false, error: String(err?.message || err) }))
      }
    },

    // ---- 事件流 SSE（0.17.0）：长轮询 /fishnet/stream/read 之外的推式通道 ----
    // 对端入口：与 stream/read 同一签名方式（auth.verify + stream 角色），GET 签空 body。
    'GET /fishnet/stream/events': (req, res) => {
      const a = auth.verify(req, '')
      if (!a.ok) return res.writeHead(a.status || 403).end(JSON.stringify({ error: a.code || 'untrusted_peer' }))
      if (!roleAllows(a.rec, 'stream')) return res.writeHead(403).end(JSON.stringify({ error: 'SCOPE_DENIED' }))
      return streams.sse(req, res)
    },

    // 面板入口：回环专用（/fishnet/api/* 的回环限制由 transport 统一挡），
    // 走 panel-api 同源转发给浏览器 EventSource，不要求签名。
    'GET /fishnet/api/stream/events': (req, res) => streams.sse(req, res),

    // ---- 临时大厅：公开路由（无签名，与 pair/join 同模式；拒绝经 relay 转发）----
    'GET /fishnet/lobby/hint': (req, res) => {
      if (req?.viaRelay) return res.writeHead(403).end(JSON.stringify({ error: 'relay_route_denied' }))
      const cur = lobby.current()
      if (!cur) return res.writeHead(404).end(JSON.stringify({ error: 'no_lobby' }))
      // salt 一并返回：加入方在本地重算 sha256(salt+code) 与 hint 比对，命中才把码发过来
      res.writeHead(200).end(JSON.stringify({ id, hint: cur.hint, salt: cur.salt, name: cur.name, ttlMin: cur.ttlMin }))
    },

    'POST /fishnet/lobby/join': async (req, res) => {
      if (req?.viaRelay) return res.writeHead(403).end(JSON.stringify({ error: 'relay_route_denied' }))
      const raw = await readBody(req)
      let body
      try { body = JSON.parse(raw || '{}') } catch { return res.writeHead(400).end(JSON.stringify({ error: 'bad_json' })) }
      const code = String(body?.code || '').trim().toUpperCase()
      const joinerId = String(body?.id || '').trim()
      if (!joinerId || joinerId === id || code.length !== 6 || !body?.key) {
        return res.writeHead(400).end(JSON.stringify({ error: 'bad_request' }))
      }
      const ip = req.socket?.remoteAddress || 'unknown'
      if (!lobby.allowJoin(ip)) {
        audit.write({ dir: 'in', op: 'lobby-join', peer: joinerId, error: 'rate_limited' })
        return res.writeHead(429).end(JSON.stringify({ error: 'rate_limited' }))
      }
      const cur = lobby.current()
      if (!cur) return res.writeHead(404).end(JSON.stringify({ error: 'no_lobby' }))
      if (!safeEqual(hintOf(cur.salt, code), cur.hint)) {
        audit.write({ dir: 'in', op: 'lobby-join', peer: joinerId, error: 'code_mismatch' })
        return res.writeHead(403).end(JSON.stringify({ error: 'code_mismatch' }))
      }
      // 同一 id 重复 join：覆盖旧凭证（换 key 重进是正常操作）
      const rec = lobby.addMember(joinerId, {
        name: String(body?.name || joinerId).slice(0, 64),
        peerKey: String(body.key),
        myKey: makeKey(),
        scopes: cur.scopes,
        expiresAt: cur.expiresAt,
      })
      if (!rec) return res.writeHead(403).end(JSON.stringify({ error: 'lobby_full' }))
      audit.write({ dir: 'in', op: 'lobby-join', peer: joinerId, name: rec.name })
      res.writeHead(200).end(JSON.stringify({
        ok: true, id, name: selfInfo().name, key: rec.myKey,
        scopes: cur.scopes, expiresAt: cur.expiresAt, members: cur.members,
      }))
    },

    // 成员退场 / 房主散场广播共用一条路由，按双方记录命中哪边决定语义
    'POST /fishnet/lobby/bye': async (req, res) => {
      if (req?.viaRelay) return res.writeHead(403).end(JSON.stringify({ error: 'relay_route_denied' }))
      const raw = await readBody(req)
      let body
      try { body = JSON.parse(raw || '{}') } catch { body = {} }
      const who = String(body?.id || '').trim()
      lobby.sweep()
      // 房主视角：成员退场（或散场通知波及自己成员表的那条）→ 删成员记录
      const m = who ? lobby.memberRec(who) : null
      // 成员视角：房主散场通知 → 清 joined 记录
      const j = who ? lobby.joinedInfo(who) : null
      if (!m && !j) return res.writeHead(200).end(JSON.stringify({ ok: true, noop: true }))
      const base = who ? trust.get(who) : null
      if (!lobbyByeSigOk(req, raw, [m?.peerKey, j?.peerKey, base?.peerKey].filter(Boolean))) {
        audit.write({ dir: 'in', op: 'lobby-bye', peer: who, error: 'bad_signature' })
        return res.writeHead(403).end(JSON.stringify({ error: 'bad_signature' }))
      }
      if (m) { lobby.removeMember(who); audit.write({ dir: 'in', op: 'lobby-bye', peer: who }) }
      if (j) { lobby.dropJoined(who); audit.write({ dir: 'local', op: 'lobby-bye', peer: who }) }
      res.writeHead(200).end(JSON.stringify({ ok: true }))
    },

    // ---- 临时大厅：本机回环管理路由（/fishnet/api/* 由统一回环门控包一层；/ui/* 自带校验）----
    'POST /fishnet/api/lobby-create': lobbyCreateRoute,
    'POST /ui/lobby-create': loopbackLobby(lobbyCreateRoute),
    'POST /fishnet/api/lobby-join': lobbyJoinRoute,
    'POST /ui/lobby-join': loopbackLobby(lobbyJoinRoute),
    'GET /fishnet/api/lobby-status': lobbyStatusRoute,
    'GET /ui/lobby-status': loopbackLobby(lobbyStatusRoute),
    'POST /fishnet/api/lobby-close': lobbyCloseRoute,
    'POST /ui/lobby-close': loopbackLobby(lobbyCloseRoute),
    'POST /fishnet/api/lobby-leave': lobbyLeaveRoute,
    'POST /ui/lobby-leave': loopbackLobby(lobbyLeaveRoute),
    // ---- 会话模式：服务器下发凭证直接采纳，不经网络扫描 ----
    'POST /fishnet/api/lobby-adopt': lobbyAdoptRoute,
    'POST /ui/lobby-adopt': loopbackLobby(lobbyAdoptRoute),
    // ---- 网络邻居（人类视图）：聚合已配对设备的共享目录声明 ----
    'GET /fishnet/api/shares': neighborSharesRoute,
    // 网络邻居的"目录台账"聚合：本机台账（学习层）+ 逐台声明层，仅回环可见
    'GET /fishnet/api/dirs': neighborDirsRoute,
    'GET /ui/shares': loopbackLobby(neighborSharesRoute),
    'GET /ui/dirs': loopbackLobby(neighborDirsRoute),
    // ---- 网络自检（人类视图）：只读体检报告 ----
    'GET /fishnet/api/doctor': loopbackLobby(async (req, res) => {
      try {
        const report = await doctor.run()
        res.writeHead(200).end(JSON.stringify({ ok: true, report }))
      } catch (err) {
        res.writeHead(500).end(JSON.stringify({ ok: false, error: String(err?.message || err) }))
      }
    }),
    'GET /ui/doctor': loopbackLobby(async (req, res) => {
      try {
        const report = await doctor.run()
        res.writeHead(200).end(JSON.stringify({ ok: true, report }))
      } catch (err) {
        res.writeHead(500).end(JSON.stringify({ ok: false, error: String(err?.message || err) }))
      }
    }),

    ...inviteRoutes.routes,
  }

  // /fishnet/invite/<token> 是带 token 的动态路径，而 transport 层只做精确匹配：
  // 用 Proxy 把该前缀的 GET 全部导向邀请页处理器（其余路由照旧走 target）。
  // 注意 relay 转发器查的是原对象，天然查不到动态邀请页，不会经 relay 泄露。
  const routeDispatch = new Proxy(routes, {
    get(target, key) {
      if (typeof key === 'string') {
        const hit = inviteRoutes.match(key)
        if (hit) return hit
      }
      return target[key]
    },
  })

  // Relay frames are converted back into the same local fishnet route shape as
  // direct HTTP requests. The destination still verifies the original HMAC
  // headers, so the relay remains a dumb frame forwarder.
  networkRuntime.relay.setRequestHandler?.(async (frame) => {
    const pathname = new URL(frame.route || '/', 'http://fishnet-relay').pathname
    const method = String(frame.method || 'POST').toUpperCase()
    const route = routes[`${method} ${pathname}`]
    if (!route) return { status: 404, text: JSON.stringify({ error: 'not_found' }) }
    if (!pathname.startsWith('/fishnet/') || pathname.startsWith('/fishnet/api/') || pathname.startsWith('/fishnet/pair/')) {
      return { status: 403, text: JSON.stringify({ error: 'relay_route_denied' }) }
    }
    let output = ''
    let status = 200
    const res = {
      headers: {},
      setHeader(name, value) { this.headers[String(name).toLowerCase()] = String(value) },
      writeHead(value) { status = Number(value) || 200; return this },
      write(value) { output += Buffer.isBuffer(value) ? value.toString() : String(value); return true },
      end(value = '') { if (value) output += Buffer.isBuffer(value) ? value.toString() : String(value) },
    }
    const raw = frame.body === undefined ? '' : String(frame.body)
    const req = {
      method,
      url: frame.route || '/',
      viaRelay: true,
      headers: frame.headers || {},
      body: Buffer.from(raw),
      socket: { remoteAddress: '127.0.0.1' },
      on(event, callback) {
        if (event === 'data' && raw) queueMicrotask(() => callback(this.body))
        if (event === 'end') queueMicrotask(() => callback())
        return this
      },
    }
    await route(req, res)
    return { status, headers: res.headers, text: output }
  })

  mountV09(routes, { auth, jobs, streams, binary, httpProxy, config, audit, readBody, limits, wsSync, fileCopy, resolveDirAlias })

  // 会话同步子系统：账本 + 路由 + 增量扫描。挂得比 transport 早，但真正收发要等端口起来。
  // 同步子系统绝不能把整个宿主带崩：它挂载失败时降级成"没有同步功能"，
  // 其余 fishnet 能力（配对/执行/端口）照常可用。
  let sync = { dispose() {}, engine: null }
  if (config.syncEnabled !== false) {
    try {
      sync = await mark('sync', async () => mountSync(ctx, {
      metrics,
        config,
        logger,
        stateDir,
        routes,
        verifySigned,
        verifyPeer: (req, raw, action, mutating = false) => {
          const authResult = auth.verify(req, raw, { mutating })
          if (!authResult.ok) return { ok: false, status: authResult.status || 403, code: authResult.code || 'UNAUTHORIZED' }
          if (action && !roleAllows(authResult.rec, action)) return { ok: false, status: 403, code: 'SCOPE_DENIED' }
          return { ok: true, peer: authResult.rec }
        },
        readBody,
        isLoopback,
        audit,
        fishnet: { id, trust, registry, httpJson, signHeaders, peerUrl, logger },
      }))
    } catch (err) {
      logger?.error?.(`fishnet sync: 挂载失败，已降级为不同步: ${err && err.stack ? err.stack : err}`)
    }
  }

  // 面板 API 仅限本机回环（面板走 DSH 同源代理 -> 127.0.0.1）；远端 peer 只能用签名路由。
  for (const key of Object.keys(routes)) {
    if (!/^[A-Z]+ \/fishnet\/api\//.test(key)) continue
    const orig = routes[key]
    if (typeof orig !== 'function' || orig.__loopbackGuarded) continue
    const wrapped = async (req, res) => {
      if (!isLoopback(req)) {
        res.writeHead(403, { 'content-type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ error: 'loopback_only' }))
        return
      }
      return orig(req, res)
    }
    wrapped.__loopbackGuarded = true
    routes[key] = wrapped
  }

  // 面板路由单独挂：它依赖 webServer（可能不存在），失败只影响面板，不该拖累监听。
  let unmountPanel = () => {}
  ctx.effect(() => {
    let discovery = null
    let probe = null
    let transport = null
    let cancelled = false

    const startAll = async (svcPort, discPort) => {
      transport = await mark('service', () => listenWithFallback({ start: svcPort, range: config.servicePortRange, routes: routeDispatch, logger }))
      servicePort = transport.port
      discoveryPort = discPort
      // 实测端口落盘（0.21.0）：tx-tunnel 等转发/运维脚本读它，防 dsh web --port 0 重启后端口漂移。
      try { writePorts(portFile, { servicePort, discoveryPort }) } catch { /* 写盘失败不阻断启动 */ }
      if (cancelled) return
      discovery = await mark('discovery', async () => startDiscovery({
        selfInfo,
        port: discoveryPort,
        intervalMs: config.discoveryIntervalMs,
        sweepIntervalMs: config.discoverySweepMs,
        idleIntervalMs: config.discoveryIdleIntervalMs,
        isConnected: anyPairedOnline,
        onPeer: (info, host) => {
          const isNew = registry.upsert(info, host)
          if (isNew) logger?.info?.(`fishnet: 发现 ${info.name || info.id} @ ${host}:${info.port}`)
        },
        logger,
      }))
      probe = await mark('probe', async () => startProbe({ registry, trust, intervalMs: config.discoveryIntervalMs, logger }))
      discoveryStats = () => (discovery && typeof discovery.stats === 'function' ? discovery.stats() : null)
      logger?.info?.(`fishnet: 端口 ${servicePort}，发现 ${discoveryPort}，id ${id.slice(0, 8)}`)
    }

    const stopAll = async () => {
      try { probe?.close() } catch { /* ignore */ }
      probe = null
      try { discovery?.close() } catch { /* ignore */ }
      discovery = null
      discoveryStats = () => null
      const t = transport
      transport = null
      try { await t?.close?.() } catch { /* ignore */ }
    }

    portCtl = {
      status() {
        return {
          servicePort,
          discoveryPort,
          portRange: config.servicePortRange,
          panel: 'same-origin /fishnet/api',
          peers: registry.list().map((p) => ({ id: p.id, name: p.name, host: p.host, port: p.port, paired: !!trust.get(p.id) })),
          saved: readPorts(portFile, config.servicePort, config.discoveryPort),
        }
      },
      /**
       * 预检：校验 + 探占用，返回规整后的 {servicePort, discoveryPort}。
       * 路由先 precheck 再回话，避免"关掉正在处理请求的服务器"导致响应被吞。
       */
      async precheck(next) {
        const svc = next.servicePort === undefined || next.servicePort === '' ? servicePort : Number(next.servicePort)
        const disc = next.discoveryPort === undefined || next.discoveryPort === '' ? discoveryPort : Number(next.discoveryPort)
        if (!validPort(svc)) throw Object.assign(new Error(`服务端口不合法：${next.servicePort}`), { status: 400 })
        if (!validPort(disc)) throw Object.assign(new Error(`发现端口不合法：${next.discoveryPort}`), { status: 400 })
        if (svc !== servicePort && !(await portFree(svc))) {
          throw Object.assign(new Error(`${svc} 已被占用，换一个`), { status: 409 })
        }
        // UDP 发现端口没法可靠探测，占用时只提醒不拦截
        if (disc !== discoveryPort) logger?.info?.(`fishnet: 发现端口将改为 ${disc}（两端必须一致才互相可见）`)
        return { servicePort: svc, discoveryPort: disc }
      },
      /**
       * 热切换监听端口：先停旧的，再起新的；新端口起不来就回滚到旧端口并抛错。
       */
      async apply(plan) {
        const { servicePort: svc, discoveryPort: disc } = plan
        if (svc === servicePort && disc === discoveryPort) return this.status()
        const prev = { servicePort, discoveryPort }
        await stopAll()
        try {
          await startAll(svc, disc)
          writePorts(portFile, { servicePort, discoveryPort })
          audit.write({ dir: 'local', op: 'port', detail: `${prev.servicePort}->${servicePort},${prev.discoveryPort}->${discoveryPort}` })
          logger?.info?.(`fishnet: 端口已切换 服务 ${servicePort} / 发现 ${discoveryPort}`)
          return this.status()
        } catch (err) {
          logger?.warn?.(`fishnet: 切端口失败，回滚到 ${prev.servicePort}: ${err.message}`)
          await stopAll()
          await startAll(prev.servicePort, prev.discoveryPort).catch((e2) => logger?.warn?.(`fishnet: 回滚失败 ${e2.message}`))
          throw Object.assign(new Error(`切端口失败：${err.message}（已回滚）`), { status: 409 })
        }
      },
    }

    const boot = async () => startAll(wantPorts.servicePort, wantPorts.discoveryPort)
    boot().catch((err) => logger?.warn?.(`fishnet 启动失败: ${err.message}`))
    return () => {
      cancelled = true
      portCtl = null
      unmountPanel()
      try { jobs.dispose() } catch {}
      try { streams.dispose() } catch {}
      fileCopy.dispose()
      discovery?.close()
      transport?.close()
      sync.dispose()
      networkRuntime.dispose()
    }
  })

  try {
    unmountPanel = await mark('panel', async () => mountPanelApi(ctx, () => servicePort, logger))
  } catch { /* 没有 webServer 时面板不可用，属预期降级 */ }

  await mark('tools', async () => registerTools(ctx, {
    defineTool, textOut, registry, trust, id, selfInfo, config, VERSION: currentVersion, audit,
    // 网络自检：工具与回环路由共用同一 doctor 实例
    doctor,
    httpJson, peerUrl, signHeaders, peerRequest, makeCode, makeKey, sha256, outgoing,
    acceptCode, acceptRequest, declineRequest, pendingRequests, pushPlugin, installPlugin,
    fileCopy,
    wsSync,
    // 设备目录台账（0.22）：学习层实例 + 本机声明层（面板与工具共用同一份）
    dirLedger, declaredDirs, resolveDirAlias,
    invites, createClientBuild,
    // 临时大厅：四个 agent 工具与回环路由共用同一套核心动作
    lobbyCreate: (opts) => lobby.create(opts),
    lobbyJoin,
    lobbyStatus,
    lobbyClose,
    lobbyLeave,
    sshPeers,
    peerTransport,
    networkRuntime,
    release,
    jobs,
    servicePort: () => servicePort,
    timeZone: () => clientTimeZone || config.timeZone || systemTimeZone(),
    ready,
    bootStatus,
  }))
}
