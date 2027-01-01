import net from 'node:net'

/**
 * 极简 HTTP/1.1 服务端（基于 net.Server，不用 node:http）。
 *
 * 为什么不用 http：DSH Mobile 注入的鉴权钩子改写了 http.Server.prototype.emit，
 * 进程内任何 http.createServer 都会被强制 Basic 认证。fishnet 的对等协议有自己的
 * HMAC 校验，不应被 Web UI 的鉴权门拦住，所以这里绕开 http.Server。
 *
 * 支持的子集：
 *   - 请求：请求行 + 头 + Content-Length body（≤ 4MB）
 *   - 响应：普通响应（Content-Length + Connection: close）
 *   - 流式响应（res.write，用于 SSE）：首帧发头、不带 Content-Length、以连接关闭收尾
 *   - 请求事件：data / end / close / error（close 在 socket 断开时触发）
 */

const STATUS = {
  200: 'OK', 204: 'No Content', 400: 'Bad Request', 401: 'Unauthorized',
  403: 'Forbidden', 404: 'Not Found', 405: 'Method Not Allowed',
  413: 'Payload Too Large', 500: 'Internal Server Error', 502: 'Bad Gateway',
  503: 'Service Unavailable', 409: 'Conflict',
}
const MAX_HEADER = 32 * 1024
const MAX_BODY = 4 * 1024 * 1024
// keep-alive 空闲回收：对端每 3 s 扫一轮，30 s 足够覆盖，但不会让死连接堆积。
const KEEP_ALIVE_MS = 30 * 1000

function isLoopbackAddress(address) {
  const a = String(address || '')
  return a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1'
}

class Req {
  constructor(method, url, headers, sock, body) {
    this.method = method
    this.url = url
    this.headers = headers
    this.socket = sock
    this.body = body
    this.closed = false
    this._handlers = { data: [], end: [], close: [], error: [] }
    this._scheduled = false
    this._flushed = false
  }

  on(event, cb) {
    const list = this._handlers[event]
    if (list) list.push(cb)
    if (!this._scheduled) {
      this._scheduled = true
      queueMicrotask(() => this._flush())
    }
    if (event === 'close' && this.closed) queueMicrotask(() => cb())
    return this
  }

  once(event, cb) { return this.on(event, cb) }

  _flush() {
    if (this._flushed) return
    this._flushed = true
    if (this.body && this.body.length) for (const cb of this._handlers.data) cb(this.body)
    for (const cb of this._handlers.end) cb()
  }

  _close() {
    if (this.closed) return
    this.closed = true
    for (const cb of this._handlers.close) cb()
  }

  _error(err) {
    for (const cb of this._handlers.error) cb(err)
  }
}

class Res {
  constructor(sock, keepAlive = false) {
    this.sock = sock
    this.keepAlive = keepAlive
    this.status = 200
    this.headers = {}
    this.headersSent = false
    this.finished = false
  }

  setHeader(name, value) {
    this.headers[String(name).toLowerCase()] = String(value)
    return this
  }

  writeHead(status, headers) {
    this.status = status
    if (headers && typeof headers === 'object') {
      for (const [k, v] of Object.entries(headers)) this.setHeader(k, v)
    }
    return this
  }

  _emitHead(streaming) {
    if (this.headersSent) return
    this.headersSent = true
    // 流式（SSE）必须独占连接；其余按请求头决定是否复用。
    const headers = { ...this.headers, connection: streaming || !this.keepAlive ? 'close' : 'keep-alive' }
    let head = `HTTP/1.1 ${this.status} ${STATUS[this.status] || 'OK'}\r\n`
    for (const [k, v] of Object.entries(headers)) head += `${k}: ${v}\r\n`
    head += '\r\n'
    try { this.sock.write(head, 'latin1') } catch { /* 连接已断 */ }
    return streaming
  }

  /** 流式写：首帧自动发头（不带 Content-Length），用于 SSE。 */
  write(chunk) {
    if (this.finished) return false
    this._emitHead(true)
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))
    try { return this.sock.write(buf) } catch { return false }
  }

  end(body = '') {
    if (this.finished) return
    const payload = Buffer.isBuffer(body) ? body : Buffer.from(String(body))
    if (this.headersSent) {
      // 流式响应：只写尾巴，连接由下面关闭
      if (payload.length) { try { this.sock.write(payload) } catch { /* ignore */ } }
    } else {
      this.setHeader('content-length', String(payload.length))
      this._emitHead(false)
      if (payload.length) { try { this.sock.write(payload) } catch { /* ignore */ } }
    }
    this.finished = true
    if (!this.keepAlive) { try { this.sock.end() } catch { /* ignore */ } }
  }
}

function parseHead(text) {
  const lines = text.split('\r\n')
  const [method, url] = (lines.shift() || '').split(' ')
  const headers = {}
  for (const line of lines) {
    const i = line.indexOf(':')
    if (i > 0) headers[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim()
  }
  return { method: method || 'GET', url: url || '/', headers }
}

async function dispatch(route, req, res) {
  try {
    await route(req, res)
  } catch (err) {
    if (!res.headersSent) {
      res.writeHead(err.status || 500)
      // 目录台账的 alias 未命中要带回候选别名（不含绝对路径），否则调用方只能看到一句报错
      res.end(JSON.stringify({
        error: String(err.message || err),
        ...(err.code ? { code: String(err.code) } : {}),
        ...(Array.isArray(err.candidates) ? { candidates: err.candidates } : {}),
      }))
    } else if (!res.finished) {
      res.end()
    }
  }
}

export async function listenWithFallback({ start, range, routes, logger }) {
  const onConnection = (sock) => {
    let buf = Buffer.alloc(0)
    let head = null
    let bodyNeeded = 0
    let body = Buffer.alloc(0)
    let currentReq = null
    let busy = false
    let keepAliveNow = false

    try { sock.setNoDelay(true) } catch { /* ignore */ }
    sock.setTimeout(KEEP_ALIVE_MS, () => { try { sock.destroy() } catch { /* ignore */ } })

    const reset = () => { head = null; bodyNeeded = 0; body = Buffer.alloc(0); busy = false }

    function finish() {
      currentReq = null
      if (sock.destroyed) return
      if (!keepAliveNow) { try { sock.end() } catch { /* ignore */ } ; return }
      reset()
      pump()
    }

    function handle() {
      const pathname = new URL(head.url, 'http://x').pathname
      const key = `${head.method} ${pathname}`
      const route = routes[key]
      keepAliveNow = String(head.headers.connection || '').toLowerCase() !== 'close'
      const res = new Res(sock, keepAliveNow)
      const req = new Req(head.method, head.url, head.headers, sock, body)
      currentReq = req
      busy = true
      // 面板 API 走 DSH 同源代理，上游永远来自回环。对端协议走签名，
      // 但 /fishnet/api/* 没有签名，暴露到局域网等于把配对/推包/改端口送人。
      if (pathname.startsWith('/fishnet/api/') && !isLoopbackAddress(sock.remoteAddress)) {
        res.setHeader('content-type', 'application/json; charset=utf-8')
        res.writeHead(403).end(JSON.stringify({ error: 'loopback_only' }))
        finish()
        return
      }
      if (!route) {
        res.setHeader('content-type', 'application/json; charset=utf-8')
        res.writeHead(404).end(JSON.stringify({ error: 'not_found' }))
        finish()
        return
      }
      if (!res.headers['content-type']) res.setHeader('content-type', 'application/json; charset=utf-8')
      Promise.resolve(dispatch(route, req, res)).then(finish, finish)
    }

    function pump() {
      if (busy || sock.destroyed) return
      if (head === null) {
        const idx = buf.indexOf('\r\n\r\n')
        if (idx < 0) {
          if (buf.length > MAX_HEADER) { try { sock.destroy() } catch { /* ignore */ } }
          return
        }
        head = parseHead(buf.subarray(0, idx).toString('latin1'))
        buf = buf.subarray(idx + 4)
        bodyNeeded = Math.min(Number(head.headers['content-length'] || 0) || 0, MAX_BODY)
        body = Buffer.alloc(0)
      }
      if (body.length < bodyNeeded) {
        const need = bodyNeeded - body.length
        const take = buf.subarray(0, need)
        if (take.length) { body = Buffer.concat([body, take]); buf = buf.subarray(take.length) }
        if (body.length < bodyNeeded) return
      }
      handle()
    }

    sock.on('error', (err) => { currentReq?._error(err); try { sock.destroy() } catch { /* ignore */ } })
    sock.on('close', () => { currentReq?._close() })
    sock.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk])
      if (buf.length > MAX_HEADER + MAX_BODY) { try { sock.destroy() } catch { /* ignore */ } ; return }
      pump()
    })
  }

  let lastErr = null
  for (let i = 0; i < range; i += 1) {
    const port = start + i
    const server = net.createServer(onConnection)
    const ok = await new Promise((resolve) => {
      server.once('error', (err) => { lastErr = err; resolve(false) })
      server.listen(port, '0.0.0.0', () => resolve(true))
    })
    if (ok) {
      return { server, port, close: () => new Promise((r) => server.close(r)) }
    }
    server.close()
  }
  throw new Error(`fishnet: no free port in ${start}..${start + range - 1} (${lastErr?.code || 'unknown'})`)
}
