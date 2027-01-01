#!/usr/bin/env node
/**
 * fishnetd —— 把 fishnet 的「连接层」从 DSH 插件里拆出来的常驻进程。
 *
 * 职责边界：
 *   - 这里拥有：设备身份、信任表、发现(UDP)、HTTP 服务、配对、exec/文件、审计、端口。
 *   - 这里不碰：DSH 的会话存储、投影、工作区（那些只能在插件进程里做）。
 *
 * 插件侧只做两件事：注册工具（转发 /ctl/call）、注册同源面板路由（转发 /fishnet/api）。
 * 于是插件重载不再打断连接，对端看到的在线状态也不会抖。
 *
 * 复用方式：直接跑 plugin/lib/index.js 的 apply()，但给它一个「无 DSH」的 ctx 垫片。
 * 这样协议处理只有一份实现，不会出现 daemon 和插件两套代码走偏。
 */
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { randomBytes, randomUUID } from 'node:crypto'
import { apply } from '../index.js'
import { makeKey, makeNonce } from '../crypto.js'
import { verifyJoinResponse } from '../bootstrap-protocol.js'

const HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
const STATE = path.join(HOME, 'fishnet')
const CTL_FILE = path.join(STATE, 'daemon.json')
const LOG_FILE = path.join(STATE, 'daemon.log')
const CTL_PORT = Number(process.env.FISHNET_CTL_PORT || 39799)

fs.mkdirSync(STATE, { recursive: true })

const logFile = fs.createWriteStream(LOG_FILE, { flags: 'a' })
const logger = {
  info: (m) => logFile.write(`${new Date().toISOString()} INFO  ${m}\n`),
  warn: (m) => logFile.write(`${new Date().toISOString()} WARN  ${m}\n`),
  error: (m) => logFile.write(`${new Date().toISOString()} ERROR ${m}\n`),
  debug: () => {},
}

/** 收集 apply() 注册的东西：工具表、同源路由、effect 清理器。 */
const tools = new Map()
const routes = []
const disposers = []

const shim = {
  logger,
  effect(fn) {
    try {
      const d = fn()
      if (typeof d === 'function') disposers.push(d)
      return d
    } catch (err) {
      logger.warn(`effect 失败: ${err.message}`)
      return undefined
    }
  },
  // daemon 里没有 DSH 服务；sync 走 config.syncEnabled=false 直接跳过。
  get() { return undefined },
  tools: {
    register(def) {
      if (def && typeof def.name === 'string') tools.set(def.name, def)
    },
  },
  webServer: {
    register(route) {
      routes.push(route)
      return () => {
        const i = routes.indexOf(route)
        if (i >= 0) routes.splice(i, 1)
      }
    },
  },
}

let savedConfig = {}
try {
  savedConfig = JSON.parse(fs.readFileSync(path.join(STATE, 'daemon-config.json'), 'utf8'))
} catch { /* 首次启动没有配置 */ }

const CONFIG = {
  enabled: true,
  servicePort: 39700,
  servicePortRange: 100,
  discoveryPort: 39700,
  discoveryIntervalMs: 5000,
  peerTimeoutMs: 15000,
  displayName: '',
  trustMode: 'code',
  root: process.env.FISHNET_ROOT || os.homedir(),
  auditLog: true,
  trustFile: '',
  // 关键：daemon 不做会话同步（那需要 DSH 的 sessionPersistence/workspace/projection）。
  syncEnabled: false,
  // 关键：daemon 自己不能再拉起 daemon。
  daemonMode: false,
  syncRoot: '',
  syncLeaseMs: 120000,
  syncScanMs: 3000,
  ...savedConfig,
  syncEnabled: false,
  daemonMode: false,
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (c) => {
      size += c.length
      if (size > 8 * 1024 * 1024) { reject(new Error('body too large')); req.destroy(); return }
      chunks.push(c)
    })
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8')
      if (!text) return resolve({})
      try { resolve(JSON.parse(text)) } catch (err) { reject(err) }
    })
    req.on('error', reject)
  })
}

const json = (res, code, body) => {
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(body))
}

const TOKEN = randomBytes(16).toString('hex')

// ====================================================================
// standalone 一键入网（--join-stdin）
//
// 用法：`node lib/daemon/main.js --join-stdin < bootstrap.json`（或 npx dsh-fishnet-node --join-stdin）。
// 启动清单只经 stdin 进入本进程（不走 argv/env/文件，避免进 shell history 或落盘明文）：
//   { version:1, serverUrl, serverId, serverNetworkId, serverPublicKeyPem,
//     token, role, expiresAt, packageVersion, packageSha256?, flavor:'standalone' }
// 流程：校验清单 → 向 serverUrl/fishnet/pair/join 发 join → 用 lib/bootstrap-protocol.js
// verifyJoinResponse 验 Ed25519 回执 → 原子写 本机设备 id / trust.json / manual-peers.json
// → 正常起 daemon。重复运行（replay）时若信任表已有该服务端则跳过网络请求，幂等进入 daemon。
// ====================================================================
const WANT_JOIN = process.argv.some((a) => a === '--join-stdin')

/** 原子写文件（tmp + rename），显式 0600。 */
function writeAtomic(file, data, mode = 0o600) {
  const tmp = `${file}.tmp-${process.pid}`
  fs.writeFileSync(tmp, data, { mode })
  fs.renameSync(tmp, file)
  try { fs.chmodSync(file, mode) } catch { /* Windows 上 chmod 粒度有限，忽略 */ }
}

/** 确保目录存在且 0700。 */
function ensureDirPrivate(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  try { fs.chmodSync(dir, 0o700) } catch { /* ignore */ }
}

/** 本机设备 id：与 lib/index.js loadDeviceId 同语义（存在则复用，否则新建并落盘 0600）。 */
function loadOrCreateDeviceId(dir) {
  const file = path.join(dir, 'id')
  try {
    const saved = fs.readFileSync(file, 'utf8').trim()
    if (/^[0-9a-fA-F-]{36}$/.test(saved)) return saved
  } catch { /* 首次运行，下面新建 */ }
  const created = randomUUID()
  writeAtomic(file, created)
  return created
}

/** 校验启动清单；任何不合法都以抛错结束（错误信息不含 token）。 */
function validateManifest(m) {
  if (!m || typeof m !== 'object') throw new Error('bootstrap 清单不是 JSON 对象')
  if (m.version !== 1) throw new Error('不支持的 bootstrap 清单版本')
  if (m.flavor !== 'standalone') throw new Error('flavor 不是 standalone')
  // expiresAt 在下面单独校验（接受 epoch 毫秒数字或 ISO 字符串）
  for (const k of ['serverUrl', 'serverId', 'serverNetworkId', 'serverPublicKeyPem', 'token', 'role']) {
    if (typeof m[k] !== 'string' || !m[k]) throw new Error(`bootstrap 清单缺少 ${k}`)
  }
  let u
  try { u = new URL(m.serverUrl) } catch { throw new Error('serverUrl 无法解析') }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('serverUrl 协议不合法')
  // expiresAt 接受 epoch 毫秒数字或 ISO 字符串
  const expMs = typeof m.expiresAt === 'number' ? m.expiresAt : Date.parse(m.expiresAt)
  if (Number.isFinite(expMs) === false || Date.now() > expMs) {
    throw new Error('bootstrap 已过期，请向服务器重新索取入网清单')
  }
  return u
}

/** 读 stdin 上的 bootstrap 清单（上限 64KB / 20 秒）。 */
function readStdinJson() {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    const timer = setTimeout(() => reject(new Error('等待 stdin 上的 bootstrap 清单超时')), 20_000)
    process.stdin.on('data', (c) => {
      size += c.length
      if (size > 64 * 1024) { clearTimeout(timer); reject(new Error('bootstrap 清单过大')); process.stdin.destroy(); return }
      chunks.push(c)
    })
    process.stdin.on('end', () => {
      clearTimeout(timer)
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))) }
      catch (err) { reject(new Error(`bootstrap 清单不是合法 JSON: ${err.message}`)) }
    })
    process.stdin.on('error', (err) => { clearTimeout(timer); reject(err) })
  })
}

/** manual-peers.json 直连兜底条目：正常 join 与幂等重放路径都要保证它存在/更新。 */
function upsertManualPeer(STATE, manifest, serverUrl) {
  const manualFile = path.join(STATE, 'manual-peers.json')
  let manualList = []
  try {
    const parsed = JSON.parse(fs.readFileSync(manualFile, 'utf8'))
    if (Array.isArray(parsed)) manualList = parsed
  } catch { /* 无播种文件 */ }
  const entry = {
    id: manifest.serverId,
    host: serverUrl.hostname,
    port: Number(serverUrl.port) || (serverUrl.protocol === 'https:' ? 443 : 80),
    name: manifest.serverId,
  }
  const idx = manualList.findIndex((p) => p?.id === manifest.serverId)
  if (idx >= 0) manualList[idx] = { ...manualList[idx], ...entry }
  else manualList.push(entry)
  writeAtomic(manualFile, JSON.stringify(manualList, null, 2))
}

/** 一键入网主流程：成功返回 void，失败抛错（不把 token/proof.key 打进日志，也不回显服务端响应原文）。 */
async function standaloneJoin() {
  ensureDirPrivate(STATE)
  const manifest = await readStdinJson()
  const serverUrl = validateManifest(manifest)

  const trustFile = path.join(STATE, 'trust.json')
  let trustData = { peers: {} }
  try {
    const parsed = JSON.parse(fs.readFileSync(trustFile, 'utf8'))
    if (parsed && typeof parsed === 'object' && parsed.peers && typeof parsed.peers === 'object') trustData = parsed
  } catch { /* 无信任表，从零开始 */ }

  const clientId = loadOrCreateDeviceId(STATE)

  // 幂等：已配过这台服务端且信任仍有效时，不再发网络请求直接启动 daemon，
  // 但 manual-peers 兜底条目仍要修复/更新（可能被误删或 host/port 变了）。
  // expiresAt 已过期的条目视为未配对：清掉并继续走 join（daemon 启动侧同样会剪枝）。
  const existing = trustData.peers?.[manifest.serverId]
  if (existing?.peerKey) {
    const exp = Number(existing.expiresAt)
    const expired = Number.isFinite(exp) && exp > 0 && exp <= Date.now()
    if (expired) delete trustData.peers[manifest.serverId]
    else {
      upsertManualPeer(STATE, manifest, serverUrl)
      console.log(`[fishnet] 已与 ${manifest.serverId} 配对，跳过重复 join，直接启动。`)
      return
    }
  }

  // 本地 pending 记录（绝不写 token）：POST 前先落盘 key/nonce/bootstrapId，
  // 响应丢失后可凭 bootstrapId 向后端精确重试同一请求。
  const pendingFile = path.join(STATE, 'pair-bootstrap.json')
  let pending = null
  try { pending = JSON.parse(fs.readFileSync(pendingFile, 'utf8')) } catch { /* 无 pending */ }
  const retryable = pending
    && pending.serverId === manifest.serverId
    && (!manifest.buildId || pending.bootstrapId === manifest.buildId)
    && pending.key && pending.nonce
  const myKey = retryable ? pending.key : makeKey()
  const clientNonce = retryable ? pending.nonce : makeNonce()
  if (!retryable) {
    writeAtomic(pendingFile, JSON.stringify({
      version: 1,
      serverId: manifest.serverId,
      bootstrapId: manifest.buildId || '',
      id: clientId,
      key: myKey,
      nonce: clientNonce,
      at: Date.now(),
    }, null, 2))
  }

  let resp
  try {
    resp = await fetch(new URL('/fishnet/pair/join', serverUrl), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        token: manifest.token,
        id: clientId,
        name: process.env.FISHNET_NODE_NAME || os.hostname(),
        key: myKey,
        clientNonce,
        expectedServerId: manifest.serverId,
        expectedNetworkId: manifest.serverNetworkId,
        ...(manifest.buildId ? { bootstrapId: manifest.buildId } : {}),
      }),
      signal: AbortSignal.timeout(15_000),
    })
  } catch (err) {
    // pending 保留：下次重跑可凭 bootstrapId 精确重试同一 join
    throw new Error(`join 请求发送失败: ${err?.cause?.message || err?.message || err}`)
  }
  const text = await resp.text()
  if (resp.status !== 200) throw new Error(`服务端拒绝 join: HTTP ${resp.status}`) // 不回显响应原文，防 token 经服务端泄漏
  let body
  try { body = JSON.parse(text) } catch { throw new Error('join 回执不是 JSON') }
  if (!body?.ok) throw new Error('服务端拒绝 join: server_rejected') // 不回显服务端 error 原文（可能内嵌 token），只发白名单外的通用码
  const verdict = verifyJoinResponse(body, {
    serverId: manifest.serverId,
    serverNetworkId: manifest.serverNetworkId,
    serverPublicKeyPem: manifest.serverPublicKeyPem,
    clientId,
    clientNonce,
    token: manifest.token,
    role: manifest.role,
  })
  if (!verdict.ok) throw new Error(`join 回执校验失败: ${verdict.reason}`)

  // 落盘三件套：id 已写；trust.json（保留既有 peer）；manual-peers.json（UDP 不可达时的直连兜底）。
  try { if (fs.existsSync(trustFile)) fs.copyFileSync(trustFile, `${trustFile}.bak`) } catch { /* 备份失败不阻断 */ }
  // peerExpiresAt：0 / 缺省 = 永久；其他为 epoch 毫秒，落到 trust 条目 expiresAt
  const peerExpRaw = Number(manifest.peerExpiresAt)
  const peerExpiresAt = Number.isFinite(peerExpRaw) && peerExpRaw > 0 ? peerExpRaw : null
  trustData.peers[manifest.serverId] = {
    name: manifest.serverId,
    peerKey: verdict.proof.key,
    myKey,
    role: verdict.proof.role || manifest.role,
    pairedAt: Date.now(),
    source: 'client-bootstrap',
    ...(manifest.buildId ? { bootstrapId: manifest.buildId } : {}),
    ...(peerExpiresAt ? { expiresAt: peerExpiresAt } : {}),
  }
  writeAtomic(trustFile, JSON.stringify(trustData, null, 2))
  upsertManualPeer(STATE, manifest, serverUrl)

  // 全部落盘成功后才清 pending（之后无需再重试）
  try { fs.rmSync(pendingFile, { force: true }) } catch { /* 清不掉也不影响入网 */ }

  console.log(`[fishnet] 已加入 ${manifest.serverId}（网络 ${manifest.serverNetworkId}），角色 ${verdict.proof.role}。`)
}

async function ctl(req, res, pathname) {
  // 所有 ctl 接口都要 token（除 ping，方便插件探活）。
  if (pathname === '/ctl/ping') return json(res, 200, { ok: true, pid: process.pid, token: TOKEN })

  const given = req.headers['x-fishnet-ctl'] || ''
  if (given !== TOKEN) return json(res, 403, { error: 'ctl token required' })

  if (pathname === '/ctl/status') {
    return json(res, 200, {
      ok: true,
      pid: process.pid,
      tools: [...tools.keys()],
      routes: routes.map((r) => `${r.kind || 'exact'} ${r.path}`),
      servicePort: state.servicePort,
      discoveryPort: state.discoveryPort,
    })
  }
  if (pathname === '/ctl/tools') {
    return json(res, 200, {
      ok: true,
      tools: [...tools.values()].map((t) => ({
        name: t.name,
        description: t.description,
        parameters: t.parameters,
      })),
    })
  }
  if (pathname === '/ctl/call' && req.method === 'POST') {
    let body
    try { body = await readJson(req) } catch (err) { return json(res, 400, { error: `bad json: ${err.message}` }) }
    const def = tools.get(String(body.name || ''))
    if (!def) return json(res, 404, { error: `no such tool: ${body.name}` })
    try {
      const out = await def.execute(body.args || {}, undefined)
      return json(res, 200, { ok: true, result: out })
    } catch (err) {
      return json(res, 200, { ok: false, error: String(err?.message || err), code: err?.code })
    }
  }
  if (pathname === '/ctl/shutdown' && req.method === 'POST') {
    json(res, 200, { ok: true })
    shutdown()
    return undefined
  }
  return json(res, 404, { error: 'not_found' })
}

function matchRoute(pathname) {
  for (const r of routes) {
    if ((r.kind || 'exact') === 'exact' && r.path === pathname) return r
  }
  let best = null
  for (const r of routes) {
    if (r.kind !== 'prefix') continue
    if (pathname === r.path || pathname.startsWith(r.path.endsWith('/') ? r.path : r.path + '/')) {
      if (!best || r.path.length > best.path.length) best = r
    }
  }
  return best
}

const state = { servicePort: 0, discoveryPort: 0 }

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', 'http://127.0.0.1')
  const pathname = url.pathname
  try {
    if (pathname.startsWith('/ctl/')) return await ctl(req, res, pathname)
    const route = matchRoute(pathname)
    if (!route) return json(res, 404, { error: 'not_found' })
    // 面板路由由 panel-api 自己按方法判 405，这里不再区分。
    await route.handler(req, res)
    return undefined
  } catch (err) {
    logger.warn(`daemon ${req.method} ${pathname}: ${err.message}`)
    if (!res.headersSent) json(res, 500, { error: String(err.message || err) })
    return undefined
  }
})

let closing = false
function shutdown() {
  if (closing) return
  closing = true
  logger.info('fishnetd 退出')
  for (const d of disposers) { try { d() } catch { /* ignore */ } }
  try { fs.rmSync(CTL_FILE, { force: true }) } catch { /* ignore */ }
  server.close(() => process.exit(0))
  setTimeout(() => process.exit(0), 1500).unref()
}

process.on('SIGTERM', shutdown)
process.on('SIGINT', shutdown)
process.on('uncaughtException', (err) => logger.error(`未捕获异常: ${err.stack || err.message}`))
process.on('unhandledRejection', (err) => logger.error(`未处理拒绝: ${err?.stack || err}`))

async function boot() {
  // 一键入网先行：join 失败则整个进程退出（退出码 1），绝不带病启动 daemon。
  if (WANT_JOIN) {
    try {
      await standaloneJoin()
    } catch (err) {
      console.error(`[fishnet] 一键入网失败: ${err?.message || err}`)
      logger.error(`standalone join 失败: ${err?.message || err}`)
      process.exit(1)
    }
  }
  server.listen(CTL_PORT, '127.0.0.1', () => {
    // apply() 会自己起 LAN 服务（监听 0.0.0.0）并把端口写进 ports.json。
    apply(shim, CONFIG)
    setTimeout(() => {
      try {
        const ports = JSON.parse(fs.readFileSync(path.join(STATE, 'ports.json'), 'utf8'))
        state.servicePort = ports.servicePort || 0
        state.discoveryPort = ports.discoveryPort || 0
      } catch { /* 还没写出来 */ }
      fs.writeFileSync(CTL_FILE, JSON.stringify({
        version: 1,
        pid: process.pid,
        ctlPort: CTL_PORT,
        token: TOKEN,
        servicePort: state.servicePort,
        discoveryPort: state.discoveryPort,
        startedAt: Date.now(),
      }, null, 2))
      logger.info(`fishnetd 就绪 ctl=${CTL_PORT} service=${state.servicePort}`)
    }, 600)
  })
}

boot()
