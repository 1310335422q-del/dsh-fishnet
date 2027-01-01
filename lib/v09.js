/**
 * v0.9 路由：Job / Stream / File / HTTP。
 * 只挂路由，不碰配对与发现；鉴权/角色统一走 security.createAuth。
 */
import { roleAllows } from './security.js'
import { FILE_COPY_ROUTE } from './file-copy.js'

const fail = (code, status = 400, message = code) => {
  const err = new Error(message)
  err.code = code
  err.status = status
  return err
}

const json = (res, status, body) => {
  if (!res.headersSent) res.writeHead(status)
  res.end(JSON.stringify(body))
}

const queryOf = (req) => new URL(req.url || '/', 'http://localhost').searchParams

export function mountV09(routes, { auth, jobs, streams, binary, httpProxy, config, audit, readBody, limits, wsSync, fileCopy, resolveDirAlias }) {
  const requirePeer = (req, raw, action, mutating = false) => {
    const out = auth.verify(req, raw, { mutating })
    if (!out.ok) throw fail(out.code || 'UNAUTHORIZED', out.status || 403, out.code || 'UNAUTHORIZED')
    if (action && !roleAllows(out.rec, action)) throw fail('SCOPE_DENIED', 403, `role=${out.rec.role || 'admin'} cannot ${action}`)
    return out.rec
  }
  const readJson = async (req) => {
    const raw = await readBody(req)
    let body = {}
    try { body = JSON.parse(raw || '{}') } catch { throw fail('BAD_JSON', 400) }
    return { raw, body }
  }

  routes['POST /fishnet/job/start'] = async (req, res) => {
    const { raw, body } = await readJson(req)
    const rec = requirePeer(req, raw, 'job', true)
    if (String(body.cmd || '').trim() && !roleAllows(rec, 'exec')) throw fail('SCOPE_DENIED', 403, 'operator must use jobs catalog')
    let cmd = String(body.cmd || '').trim()
    const name = String(body.name || '').trim()
    let cwd = String(body.cwd || '')
    let timeoutSec = Math.max(0, Number(body.timeoutSec) || 0)
    let encoding = String(body.encoding || 'utf8')
    if (!cmd && name) {
      const cat = config.jobs && typeof config.jobs === 'object' ? config.jobs[name] : null
      if (!cat || !cat.cmd) throw fail('JOB_UNKNOWN', 404, `jobs.${name} 不存在`)
      cmd = String(cat.cmd)
      cwd = cwd || String(cat.cwd || '')
      timeoutSec = timeoutSec || Math.max(0, Number(cat.timeoutSec) || 0)
      encoding = encoding || String(cat.encoding || 'utf8')
    }
    if (!cmd) throw fail('CMD_REQUIRED', 400)
    // 目录台账：job 的 cwd 同样支持 ~别名/ @别名（老对端不带这参数则原样透传，行为不变）
    if (cwd && typeof resolveDirAlias === 'function') {
      const exp = resolveDirAlias(cwd)
      if (!exp.ok) {
        const err = fail('alias_unknown', 404, exp.reason)
        err.candidates = exp.candidates || []
        throw err
      }
      cwd = exp.value
    }
    const job = jobs.start({ cmd, cwd, name: name || cmd.slice(0, 32), timeoutSec, encoding })
    audit?.write?.({ dir: 'in', peer: req.headers['x-fishnet-id'], op: 'job.start', jobId: job.jobId, cmd: cmd.slice(0, 200), cwd })
    json(res, 200, { ok: true, job })
  }

  routes['GET /fishnet/job/status'] = async (req, res) => {
    requirePeer(req, '', 'job', false)
    const q = queryOf(req)
    const jobId = String(q.get('jobId') || '')
    if (!jobId) throw fail('JOB_ID_REQUIRED', 400)
    json(res, 200, { ok: true, ...jobs.status(jobId) })
  }

  routes['GET /fishnet/job/logs'] = async (req, res) => {
    requirePeer(req, '', 'job', false)
    const q = queryOf(req)
    const jobId = String(q.get('jobId') || '')
    if (!jobId) throw fail('JOB_ID_REQUIRED', 400)
    const out = jobs.logs(jobId, {
      cursor: Number(q.get('cursor')) || 0,
      maxBytes: Number(q.get('maxBytes')) || 32768,
      stream: q.get('stream') === 'err' ? 'err' : 'out',
    })
    json(res, 200, { ok: true, ...out })
  }

  routes['POST /fishnet/job/stop'] = async (req, res) => {
    const { raw, body } = await readJson(req)
    requirePeer(req, raw, 'job', true)
    const jobId = String(body.jobId || '')
    if (!jobId) throw fail('JOB_ID_REQUIRED', 400)
    const out = jobs.stop(jobId, body.tree !== false)
    audit?.write?.({ dir: 'in', peer: req.headers['x-fishnet-id'], op: 'job.stop', jobId })
    json(res, 200, { ok: true, ...out })
  }

  routes['GET /fishnet/job/list'] = async (req, res) => {
    requirePeer(req, '', 'job', false)
    json(res, 200, { ok: true, jobs: jobs.list() })
  }

  routes['POST /fishnet/stream/append'] = async (req, res) => {
    const { raw, body } = await readJson(req)
    requirePeer(req, raw, 'stream', true)
    const stream = String(body.stream || '')
    const events = Array.isArray(body.events) ? body.events : [body.events]
    const out = streams.append(stream, events)
    json(res, 200, { ok: true, ...out })
  }

  routes['GET /fishnet/stream/read'] = async (req, res) => {
    requirePeer(req, '', 'stream', false)
    const q = queryOf(req)
    const stream = String(q.get('stream') || '')
    const cursor = Number(q.get('cursor')) || 0
    const limit = Number(q.get('limit')) || 50
    const waitMs = Math.max(0, Math.min(Number(q.get('waitMs')) || 0, 25000))
    const out = await streams.read(stream, { cursor, limit, waitMs })
    json(res, 200, { ok: true, ...out })
  }

  routes['GET /fishnet/file/stat'] = async (req, res) => {
    requirePeer(req, '', 'file.read', false)
    const q = queryOf(req)
    const out = await binary.stat(String(q.get('path') || ''))
    json(res, 200, { ok: true, ...out })
  }

  routes['GET /fishnet/file/get'] = async (req, res) => {
    requirePeer(req, '', 'file.read', false)
    const q = queryOf(req)
    const out = await binary.get(String(q.get('path') || ''), Number(q.get('offset')) || 0, Number(q.get('len')) || 65536)
    json(res, 200, { ok: true, ...out })
  }

  routes['POST /fishnet/file/put'] = async (req, res) => {
    const { raw, body } = await readJson(req)
    requirePeer(req, raw, 'file.write', true)
    if (!body.path) throw fail('PATH_REQUIRED', 400)
    const out = await binary.put(body)
    json(res, 200, { ok: true, ...out })
  }

  if (fileCopy) {
    // 相同回执格式用于直连与 relay；不把系统错误里的路径或请求体返回给对端。
    const copyHandler = (handler) => async (req, res) => {
      try {
        json(res, 200, { ok: true, ...await handler(req) })
      } catch (err) {
        const status = err.status ?? ({ ENOENT: 404, ENOTDIR: 400, EACCES: 403, EPERM: 403 })[err.code] ?? 500
        json(res, status, { error: err.code || 'COPY_FAILED' })
      }
    }
    routes[`GET ${FILE_COPY_ROUTE}`] = copyHandler(async (req) => {
      requirePeer(req, '', 'file.read', false)
      const q = queryOf(req)
      return fileCopy.read({ path: q.get('path'), offset: q.has('offset') ? Number(q.get('offset')) : undefined })
    })
    routes[`POST ${FILE_COPY_ROUTE}`] = copyHandler(async (req) => {
      const { raw, body } = await readJson(req)
      requirePeer(req, raw, 'file.write', true)
      return fileCopy.receive(req.headers['x-fishnet-id'], body)
    })
  }

  routes['POST /fishnet/http'] = async (req, res) => {
    const { raw, body } = await readJson(req)
    requirePeer(req, raw, 'http', true)
    if (!body.url) throw fail('URL_REQUIRED', 400)
    const out = await httpProxy.call({
      method: body.method || 'GET',
      url: body.url,
      headers: body.headers || {},
      bodyBase64: body.bodyBase64 || '',
      timeoutMs: Number(body.timeoutMs) || 5000,
    })
    json(res, 200, { ok: true, ...out })
  }

  // ---- 工作区同步的对端原语（0.11.0）----
  // manifest 一次给整棵树 + sha256，发起端据此算差异，避免逐文件 stat 的往返风暴。
  if (wsSync) {
    routes['GET /fishnet/ws/manifest'] = async (req, res) => {
      requirePeer(req, '', 'file.read', false)
      const q = queryOf(req)
      const out = await wsSync.manifest(String(q.get('path') || ''), {
        maxFiles: Number(q.get('maxFiles')) || 20000,
        skipDirs: q.get('skip') ? String(q.get('skip')).split(',').filter(Boolean) : undefined,
      })
      json(res, 200, { ok: true, ...out })
    }

    // 只在 deleteMissing 时由发起端调用；role 需要 file.write。
    routes['POST /fishnet/ws/remove'] = async (req, res) => {
      const { raw, body } = await readJson(req)
      requirePeer(req, raw, 'file.write', true)
      if (!body.path) throw fail('PATH_REQUIRED', 400)
      const out = await wsSync.remove(String(body.path))
      audit?.write?.({ dir: 'in', peer: req.headers['x-fishnet-id'], op: 'ws.remove', path: body.path })
      json(res, 200, { ok: true, ...out })
    }
  }

  return { limits }
}
