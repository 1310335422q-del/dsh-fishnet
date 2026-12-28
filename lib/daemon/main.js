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
import { randomBytes } from 'node:crypto'
import { apply } from '../index.js'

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
