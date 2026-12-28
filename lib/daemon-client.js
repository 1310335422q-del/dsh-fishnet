/**
 * 常驻守护进程（fishnetd）的客户端：探活、拉起、转发工具调用。
 *
 * 关键：ctl 调用要按工具给超时，不能所有调用都 20s —— fishnet_exec 允许 900s。
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

let defineTool
try {
  ({ defineTool } = await import('@deepseek-ai/dsh-tools'))
} catch {
  defineTool = (def) => def
}

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ENTRY = path.join(HERE, 'daemon', 'main.js')

const textOut = {
  schema: { type: 'object', additionalProperties: false, properties: { text: { type: 'string', required: true } } },
  render: (_a, v) => [{ type: 'text', text: v.text }],
}

const readCtl = (stateDir) => {
  try {
    return JSON.parse(fs.readFileSync(path.join(stateDir, 'daemon.json'), 'utf8'))
  } catch {
    return null
  }
}

async function ping(ctlPort) {
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), 900)
  try {
    const res = await fetch(`http://127.0.0.1:${ctlPort}/ctl/ping`, { signal: ac.signal })
    if (!res.ok) return null
    const body = await res.json()
    return body?.ok ? body : null
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

async function ctlFetch(d, pathname, { method = 'GET', body, timeoutMs = 20000 } = {}, allowRetry = true) {
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), timeoutMs)
  try {
    const res = await fetch(`http://127.0.0.1:${d.ctlPort}${pathname}`, {
      method,
      headers: {
        'x-fishnet-ctl': d.token,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: ac.signal,
    })
    const text = await res.text()
    if ((res.status === 401 || res.status === 403) && allowRetry) {
      const fresh = readCtl(d.stateDir)
      if (fresh?.token) {
        Object.assign(d, fresh)
        return ctlFetch(d, pathname, { method, body, timeoutMs }, false)
      }
    }
    if (!res.ok) throw new Error(`daemon ${pathname} → ${res.status} ${text.slice(0, 200)}`)
    return text ? JSON.parse(text) : null
  } finally {
    clearTimeout(timer)
  }
}

const CONFIG_KEYS = [
  'servicePort', 'servicePortRange', 'discoveryPort', 'discoveryIntervalMs', 'peerTimeoutMs',
  'displayName', 'trustMode', 'root', 'auditLog', 'trustFile', 'defaultRole',
  'requireV2ForWrite', 'replayWindowMs', 'ratePerMin', 'maxJobs', 'jobLogBytes',
  'streamBytes', 'fileBytes', 'maxBodyBytes', 'streamAllow', 'httpAllow', 'jobs',
]

function writeDaemonConfig(stateDir, config) {
  if (!config) return
  const picked = {}
  for (const k of CONFIG_KEYS) if (config[k] !== undefined) picked[k] = config[k]
  try {
    fs.mkdirSync(stateDir, { recursive: true })
    fs.writeFileSync(path.join(stateDir, 'daemon-config.json'), JSON.stringify(picked, null, 2), 'utf8')
  } catch { /* 配置写不进去不阻塞启动 */ }
}

export async function ensureDaemon({ stateDir, logger, waitMs = 8000, config = null } = {}) {
  writeDaemonConfig(stateDir, config)
  const seen = readCtl(stateDir)
  if (seen?.ctlPort) {
    const alive = await ping(seen.ctlPort)
    if (alive) return { ...seen, pid: alive.pid ?? seen.pid, reused: true }
  }

  if (!fs.existsSync(ENTRY)) {
    logger?.warn?.(`fishnet: 没有找到守护进程入口 ${ENTRY}`)
    return null
  }

  const child = spawn(process.execPath, [ENTRY], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env: { ...process.env, DSH_HOME: process.env.DSH_HOME || '' },
  })
  child.unref()
  logger?.info?.(`fishnet: 拉起守护进程 pid=${child.pid}`)

  const deadline = Date.now() + waitMs
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 250))
    const ctl = readCtl(stateDir)
    if (!ctl?.ctlPort) continue
    const alive = await ping(ctl.ctlPort)
    if (alive) return { ...ctl, pid: alive.pid ?? ctl.pid, reused: false }
  }
  logger?.warn?.('fishnet: 守护进程没有在超时内就绪')
  return null
}

export async function daemonTools(d) {
  const out = await ctlFetch(d, '/ctl/tools', { timeoutMs: 10000 })
  return Array.isArray(out?.tools) ? out.tools : []
}

export async function daemonCall(d, name, args, timeoutMs = 30000) {
  const out = await ctlFetch(d, '/ctl/call', { method: 'POST', body: { name, args }, timeoutMs })
  if (!out?.ok) {
    const err = new Error(out?.error || `工具 ${name} 调用失败`)
    if (out?.code) err.code = out.code
    throw err
  }
  return out.result
}

const timeoutForTool = (name) => {
  if (name === 'fishnet_exec') return 910000
  if (name === 'fishnet_stream_read') return 33000
  if (name === 'fishnet_run') return 60000
  return 30000
}

/** 把 daemon 的工具定义包一层，本地注册同名工具，执行时转发过去。 */
export function makeProxyTool(def, d, stateDir) {
  if (stateDir && !d.stateDir) d.stateDir = stateDir
  return defineTool({
    name: def.name,
    description: def.description || '',
    parameters: def.parameters || {},
    output: textOut,
    async execute(args) {
      const out = await daemonCall(d, def.name, args || {}, timeoutForTool(def.name))
      if (out && typeof out === 'object' && typeof out.text === 'string') return out
      return { text: JSON.stringify(out ?? null) }
    },
  })
}
