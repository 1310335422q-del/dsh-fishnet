/**
 * 本机 HTTP 代理：只允许访问 127.0.0.1 上白名单里的端口/路径。
 * 用途：不开 LAN 端口就能访问对端本机服务的 /health、/state、/events。
 * 不是通用代理：不支持 CONNECT / 任意外部 host。
 */
import http from 'node:http'
import { URL } from 'node:url'

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])

function fail(message, status = 403, code = 'HTTP_TARGET_DENIED') {
  const err = new Error(message)
  err.status = status
  err.code = code
  return err
}

export function createHttpProxy({ allow = [], maxResponseBytes = 2 * 1024 * 1024, defaultTimeoutMs = 5000 } = {}) {
  const rules = (Array.isArray(allow) ? allow : [])
    .map((r) => ({ port: Number(r?.port) || 0, prefixes: Array.isArray(r?.prefixes) ? r.prefixes.map(String) : [] }))
    .filter((r) => r.port > 0 && r.port <= 65535)

  function check(urlStr) {
    let u
    try { u = new URL(String(urlStr || '')) } catch { throw fail('bad url', 400, 'BAD_URL') }
    if (u.protocol !== 'http:') throw fail('only http:// allowed', 403, 'HTTP_SCHEME_DENIED')
    if (!LOOPBACK.has(u.hostname)) throw fail(`host not allowed: ${u.hostname}`, 403, 'HTTP_HOST_DENIED')
    const port = Number(u.port) || 80
    const rule = rules.find((r) => r.port === port)
    if (!rule) throw fail(`port not allowed: ${port}`, 403, 'HTTP_PORT_DENIED')
    const p = u.pathname || '/'
    const ok = rule.prefixes.length === 0 || rule.prefixes.some((pre) => {
      const base = pre.endsWith('/') ? pre.slice(0, -1) : pre
      return base === '' || p === base || p.startsWith(`${base}/`)
    })
    if (!ok) throw fail(`path not allowed: ${p}`, 403, 'HTTP_PATH_DENIED')
    return { url: u, port, path: p }
  }

  /**
   * @param {{method?:string,url:string,headers?:object,bodyBase64?:string,timeoutMs?:number}} req
   */
  function call({ method = 'GET', url, headers = {}, bodyBase64 = '', timeoutMs = 0 } = {}) {
    const verb = String(method || 'GET').toUpperCase()
    if (verb !== 'GET' && verb !== 'POST') throw fail('method not allowed', 405, 'HTTP_METHOD_DENIED')
    const target = check(url)
    const body = bodyBase64 ? Buffer.from(String(bodyBase64), 'base64') : null
    if (body && body.length > 1024 * 1024) throw fail('request body too large', 413, 'HTTP_BODY_TOO_LARGE')
    const wait = Math.max(200, Math.min(Number(timeoutMs) || Number(defaultTimeoutMs) || 5000, 60000))

    return new Promise((resolve, reject) => {
      const req = http.request({
        hostname: target.url.hostname.replace(/^\[|\]$/g, ''),
        port: target.port,
        path: target.path + target.url.search,
        method: verb,
        headers: {
          accept: 'application/json, text/plain, */*',
          ...(headers && typeof headers === 'object' && headers['content-type'] ? { 'content-type': String(headers['content-type']) } : {}),
          ...(body ? { 'content-length': body.length } : {}),
        },
      }, (res) => {
        const chunks = []
        let bytes = 0
        let truncated = false
        res.on('data', (c) => {
          if (truncated) return
          bytes += c.length
          if (bytes > maxResponseBytes) {
            truncated = true
            try { res.destroy() } catch { /* ignore */ }
            return
          }
          chunks.push(c)
        })
        const finish = () => {
          const buf = Buffer.concat(chunks)
          const type = String(res.headers['content-type'] || '')
          const textual = /json|text|xml|javascript/i.test(type)
          resolve({
            status: res.statusCode || 0,
            contentType: type,
            bytes: buf.length,
            truncated,
            bodyText: textual ? buf.toString('utf8') : '',
            bodyBase64: textual ? '' : buf.toString('base64'),
          })
        }
        res.on('end', finish)
        res.on('close', finish)
        res.on('error', (err) => {
          if (truncated) return finish()
          reject(Object.assign(new Error(`upstream error: ${err.message}`), { status: 502, code: 'HTTP_UPSTREAM' }))
        })
      })
      req.setTimeout(wait, () => req.destroy(new Error(`timeout after ${wait}ms`)))
      req.on('error', (err) => reject(Object.assign(new Error(err.message), { status: 502, code: 'HTTP_UPSTREAM' })))
      if (body) req.write(body)
      req.end()
    })
  }

  return { call, check, rules }
}
