/**
 * dsh-fishnet 的 stdio MCP server（零依赖，ESM）。
 *
 * 目标：让任意 MCP 客户端（Claude Code / Cursor 等）通过标准的 MCP stdio 协议
 * 接入本机 fishnet 面板 API（127.0.0.1:39700 的 /fishnet/api/*），
 * 从而操控已配对的局域网设备（exec / 文件读写 / 目录列表 / 配对管理）。
 *
 * 传输格式：换行分隔的 JSON-RPC 2.0 —— 每行一条消息，从 stdin 读、往 stdout 写。
 * stdout 只允许出现 JSON-RPC 帧，任何日志都走 stderr。
 *
 * 核心是纯函数 handleMessage(msg)：给它一条已解析的 JSON-RPC 消息，
 * 返回应答消息；通知（无 id）返回 null 表示不回。
 */
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/** MCP 协议版本（与本实现支持的工具能力对齐）。 */
const PROTOCOL_VERSION = '2024-11-05'
/** 单次 API 调用的默认超时（毫秒）。 */
const DEFAULT_TIMEOUT_MS = 60000

/** 从 package.json 读版本号，读不到就兜底，绝不让握手失败。 */
const PKG_VERSION = (() => {
  try {
    const here = path.dirname(fileURLToPath(import.meta.url)) // lib/mcp
    const pkg = JSON.parse(readFileSync(path.join(here, '..', '..', 'package.json'), 'utf8'))
    return String(pkg.version || '0.0.0')
  } catch {
    return '0.0.0'
  }
})()

/* ------------------------------------------------------------------ *
 * 工具定义：9 个工具，与 lib/panel-api.js 的 ROUTES 一一对应。
 * ------------------------------------------------------------------ */

/**
 * 构造 JSON Schema 的简写。
 * @param {Record<string, {type: string, description: string}>} props
 * @param {string[]} [required]
 */
const schema = (props, required = []) => ({
  type: 'object',
  properties: props,
  ...(required.length ? { required } : {}),
})

/** 工具清单：name / description(中文) / inputSchema / 落地的 HTTP 路由。 */
export const TOOL_DEFS = [
  {
    name: 'fishnet_status',
    description: '查看本机 fishnet 服务状态（版本、端口、能力、审计开关等）。',
    inputSchema: schema({}),
    http: { method: 'GET', path: '/status' },
  },
  {
    name: 'fishnet_peers',
    description: '列出已配对的 fishnet 设备（id、名称、地址、端口、能力）。',
    inputSchema: schema({}),
    http: { method: 'GET', path: '/peers' },
  },
  {
    name: 'fishnet_exec',
    description: '在已配对设备上执行一条短命令，返回 stdout/stderr/exit code。长任务请改用 DSH 的 Job 能力。',
    inputSchema: schema({
      peer: { type: 'string', description: '已配对设备 id' },
      cmd: { type: 'string', description: '要执行的命令行' },
      cwd: { type: 'string', description: '可选，工作目录（相对对方沙箱根）' },
      timeout: { type: 'number', description: '可选，超时秒数（默认 60，上限 900）' },
    }, ['peer', 'cmd']),
    http: { method: 'POST', path: '/exec' },
    // exec 显式给了 timeout 就放宽 HTTP 超时：命令耗时 + 5s 余量，但至少 60s
    computeTimeoutMs: (args) => {
      const t = Number(args && args.timeout)
      return Number.isFinite(t) && t > 0 ? Math.max(t * 1000 + 5000, DEFAULT_TIMEOUT_MS) : DEFAULT_TIMEOUT_MS
    },
  },
  {
    name: 'fishnet_read_file',
    description: '读取已配对设备上的文本文件（限制在对方沙箱根内），默认最多 200000 字节。',
    inputSchema: schema({
      peer: { type: 'string', description: '已配对设备 id' },
      path: { type: 'string', description: '相对对方沙箱根的文件路径' },
      maxBytes: { type: 'number', description: '可选，最多读取字节数' },
    }, ['peer', 'path']),
    http: { method: 'POST', path: '/read' },
  },
  {
    name: 'fishnet_write_file',
    description: '在已配对设备上写文本文件（自动建目录，限制在对方沙箱根内）。',
    inputSchema: schema({
      peer: { type: 'string', description: '已配对设备 id' },
      path: { type: 'string', description: '相对对方沙箱根的文件路径' },
      content: { type: 'string', description: '要写入的文本内容' },
    }, ['peer', 'path', 'content']),
    http: { method: 'POST', path: '/write' },
  },
  {
    name: 'fishnet_list_dir',
    description: '列出已配对设备上某个目录的内容（限制在对方沙箱根内，默认根目录）。',
    inputSchema: schema({
      peer: { type: 'string', description: '已配对设备 id' },
      path: { type: 'string', description: '可选，相对对方沙箱根的目录' },
    }, ['peer']),
    http: { method: 'POST', path: '/list' },
  },
  {
    name: 'fishnet_unpair',
    description: '解除与某台设备的配对（删除本机信任记录），影响所有依赖该配对的客户端。',
    inputSchema: schema({
      peer: { type: 'string', description: '要解除配对的设备 id' },
    }, ['peer']),
    http: { method: 'POST', path: '/unpair' },
  },
  {
    name: 'fishnet_create_invite',
    description: '生成本机的一次性扫码配对邀请（默认 5 分钟有效），返回含 QR 码的 svg 与 ascii 字段，可直接贴给对端设备扫码。',
    inputSchema: schema({
      minutes: { type: 'number', description: '可选，有效期分钟数（默认 5，上限 60）' },
      role: { type: 'string', description: '可选，对端获得的角色：operator（默认）或 admin' },
      host: { type: 'string', description: '可选，邀请里的主机地址，默认取本机第一个局域网 IPv4' },
    }),
    http: { method: 'POST', path: '/invite-create' },
  },
  {
    name: 'fishnet_join_invite',
    description: '用邀请串加入对方的 fishnet 网络：接受完整邀请页 URL（http://...）或 fishnet:// 协议串。',
    inputSchema: schema({
      urlOrUri: { type: 'string', description: '邀请链接或 fishnet:// 邀请串' },
    }, ['urlOrUri']),
    http: { method: 'POST', path: '/pair-join' },
  },
]

const TOOL_MAP = new Map(TOOL_DEFS.map((t) => [t.name, t]))

/** MCP tools/list 需要的对外形态（去掉内部 http 路由等字段）。 */
const TOOL_LIST = TOOL_DEFS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema }))

/* ------------------------------------------------------------------ *
 * JSON-RPC 帧构造
 * ------------------------------------------------------------------ */

const reply = (id, result) => ({ jsonrpc: '2.0', id, result })
const errorReply = (id, code, message) => ({ jsonrpc: '2.0', id, error: { code, message } })
const textContent = (text) => [{ type: 'text', text }]

/* ------------------------------------------------------------------ *
 * 面板 API 调用封装
 * ------------------------------------------------------------------ */

/**
 * 调用 fishnet 面板 API。永不抛异常：失败统一折叠成 { ok:false, error }。
 * @param {object} o
 * @param {(...a:any[]) => Promise<any>} o.fetchImpl
 * @param {string} o.apiBase 形如 http://127.0.0.1:39700/fishnet/api
 * @param {{method: string, path: string}} o.route
 * @param {object|undefined} o.body POST body（GET 为 undefined）
 * @param {number} o.timeoutMs
 */
async function apiCall({ fetchImpl, apiBase, route, body, timeoutMs }) {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(new Error(`fishnet 请求超时（${Math.round(timeoutMs / 1000)}s）`)), timeoutMs)
  try {
    const res = await fetchImpl(apiBase + route.path, {
      method: route.method,
      headers: body === undefined
        ? { accept: 'application/json' }
        : { 'content-type': 'application/json', accept: 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: ctrl.signal,
    })
    const text = await res.text()
    let json = null
    try { json = text ? JSON.parse(text) : null } catch { /* 非 JSON 响应，保留原文在 error 里 */ }
    if (!res.ok) {
      const apiError = json && (json.error || json.reason)
      return {
        ok: false,
        status: res.status,
        json,
        error: apiError ? String(apiError) : (text ? `HTTP ${res.status}: ${text.slice(0, 200)}` : `HTTP ${res.status}`),
      }
    }
    return { ok: true, status: res.status, json: json === null ? { ok: true } : json }
  } catch (err) {
    return { ok: false, status: 0, json: null, error: String(err && err.message ? err.message : err) }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 工具调用：必填参数先在本侧校验（缺了直接回 isError，不打 API），
 * 通过后按工具定义组装 body 调面板 API。
 */
async function invokeTool(tool, args, { fetchImpl, apiBase }) {
  const given = args && typeof args === 'object' ? args : {}
  const required = tool.inputSchema.required || []
  const missing = required.filter((k) => given[k] === undefined || given[k] === null || given[k] === '')
  if (missing.length) {
    return { ok: false, status: 0, json: null, error: `缺少必填参数：${missing.join(', ')}` }
  }
  // 只透传 schema 里声明过的字段，避免把客户端塞进来的杂货发给 fishnet
  const props = tool.inputSchema.properties || {}
  const body = {}
  for (const key of Object.keys(props)) {
    if (given[key] !== undefined) body[key] = given[key]
  }
  const timeoutMs = tool.computeTimeoutMs
    ? tool.computeTimeoutMs(given)
    : DEFAULT_TIMEOUT_MS
  return apiCall({ fetchImpl, apiBase, route: tool.http, body: tool.http.method === 'GET' ? undefined : body, timeoutMs })
}

/* ------------------------------------------------------------------ *
 * 消息处理核心（纯函数，便于测试）
 * ------------------------------------------------------------------ */

/**
 * 处理一条 JSON-RPC 消息。
 * @param {any} msg 已解析的消息对象
 * @returns {Promise<object|null>} 应答消息；通知或无法处理的帧返回 null
 */
export function createMcpServer({ apiBase, fetchImpl, logger } = {}) {
  const doFetch = fetchImpl
    || (typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : null)

  async function handleMessage(msg) {
    // 连消息形状都不对的帧：带 id 回协议错误（-32600），否则静默丢弃
    if (!msg || typeof msg !== 'object' || Array.isArray(msg) || typeof msg.method !== 'string') {
      if (msg && typeof msg === 'object' && !Array.isArray(msg) && msg.id !== undefined && msg.id !== null) {
        return errorReply(msg.id, -32600, 'Invalid Request')
      }
      return null
    }
    const { method, id, params } = msg
    const isNotification = id === undefined || id === null

    // 所有通知（notifications/* 等）一律不回
    if (isNotification) return null

    try {
      if (method === 'initialize') {
        return reply(id, {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: 'dsh-fishnet-mcp', version: PKG_VERSION },
        })
      }
      if (method === 'ping') return reply(id, {})
      if (method === 'tools/list') return reply(id, { tools: TOOL_LIST })
      if (method === 'tools/call') {
        const name = params && params.name
        const tool = typeof name === 'string' ? TOOL_MAP.get(name) : null
        if (!tool) {
          // 未知工具按 MCP 约定回结果级错误，不抛 JSON-RPC error
          return reply(id, { isError: true, content: textContent(`未知工具：${String(name)}`) })
        }
        if (!doFetch) {
          return reply(id, { isError: true, content: textContent('当前运行环境没有可用的 fetch 实现') })
        }
        const r = await invokeTool(tool, params && params.arguments, { fetchImpl: doFetch, apiBase: apiBase || '' })
        if (r.ok) return reply(id, { content: textContent(JSON.stringify(r.json)) })
        return reply(id, {
          isError: true,
          content: textContent(JSON.stringify({ ok: false, status: r.status, error: r.error })),
        })
      }
      // 未知方法：带 id 回标准 -32601
      return errorReply(id, -32601, 'Method not found')
    } catch (err) {
      // 理论上不该到这：tools/call 的所有失败都已在内部折叠，这里兜底防崩
      logger?.error?.('fishnet-mcp: 处理消息出错', err)
      return reply(id, { isError: true, content: textContent(String(err && err.message ? err.message : err)) })
    }
  }

  /* ---------------------------------------------------------------- *
   * stdio 传输：换行分隔 JSON-RPC，逐行读入、按序写出
   * ---------------------------------------------------------------- */

  /** 处理一行文本并返回应答帧（或 null）。 */
  async function handleLine(line) {
    let msg = null
    try { msg = JSON.parse(line) } catch { /* 不是 JSON */ }
    if (msg === null) return errorReply(null, -32700, 'Parse error')
    return handleMessage(msg)
  }

  /**
   * 接管一对流跑 stdio 循环。默认接 process.stdin/stdout；
   * 测试可注入 PassThrough。stdin 结束（客户端关闭）后 resolve。
   */
  async function run({ input = process.stdin, output = process.stdout } = {}) {
    if (!doFetch) throw new Error('当前运行环境没有可用的 fetch 实现（Node >= 18 才内置 fetch）')
    let buf = ''
    // 用 promise 链保证异步 handleMessage 的应答按行序写出
    let queue = Promise.resolve()
    // 客户端提前关闭 stdout（EPIPE 等）时优雅收尾，而不是抛未捕获异常
    let broken = false
    return new Promise((resolve, reject) => {
      const writeReply = async (line) => {
        const out = await handleLine(line)
        if (broken || !out) return
        try {
          await new Promise((done) => {
            const ok = output.write(JSON.stringify(out) + '\n')
            if (ok) done()
            else output.once('drain', done)
          })
        } catch (err) {
          // 写不出去（管道已断）：停止写、正常结束，日志走 stderr
          logger?.error?.('fishnet-mcp: 输出写入失败，停止输出', err)
          broken = true
        }
      }
      const onData = (chunk) => {
        buf += chunk
        let idx
        while ((idx = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, idx).replace(/\r$/, '').trim()
          buf = buf.slice(idx + 1)
          if (!line) continue
          queue = queue.then(() => writeReply(line)).catch((err) => {
            logger?.error?.('fishnet-mcp: 处理一行失败', err)
          })
        }
      }
      const finish = () => {
        // 等 in-flight 的应答写完再结束
        queue.then(() => resolve()).catch(() => resolve())
      }
      if (typeof input.setEncoding === 'function') input.setEncoding('utf8')
      input.on('data', onData)
      input.on('end', finish)
      input.on('error', (err) => { logger?.error?.('fishnet-mcp: 输入流出错', err); finish() })
      if (typeof output.on === 'function') {
        output.on('error', (err) => { broken = true; logger?.error?.('fishnet-mcp: 输出流出错', err) })
      }
    })
  }

  return { handleMessage, run, tools: TOOL_LIST, apiBase, version: PKG_VERSION }
}

export default createMcpServer
