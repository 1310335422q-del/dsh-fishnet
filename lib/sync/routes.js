/**
 * 同步子系统的路由：5 条对端协议 + 4 条面板 API。
 *
 * 对端协议全部要求 HMAC 签名（复用 fishnet 的 x-fishnet-id / x-fishnet-key），
 * 面板 API 只允许本机回环（panel-api 转发进来时 remoteAddress 是 127.0.0.1）。
 */
import { PROTO, ERR, SyncError } from './protocol.js'

export function registerSyncRoutes(routes, { engine, ctx, verifySigned, verifyPeer, readBody, isLoopback, audit }) {
  const json = (res, status, body) => {
    if (!res.headersSent) res.writeHead(status)
    res.end(JSON.stringify(body))
  }
  const fail = (res, err) => {
    const status = err instanceof SyncError ? err.status : 400
    json(res, status, { ok: false, error: String(err?.message || err), code: err?.code || 'E_UNKNOWN' })
  }
  const safeJson = (t) => { try { return JSON.parse(t) } catch { return null } }
  const signed = async (req, action = 'sync', mutating = false) => {
    const raw = await readBody(req)
    if (verifyPeer) {
      const result = verifyPeer(req, raw, action, mutating)
      if (!result.ok) throw new SyncError(ERR.NOT_PAIRED, result.code || 'SCOPE_DENIED', result.status || 403)
    } else if (!verifySigned(req, raw)) {
      throw new SyncError(ERR.NOT_PAIRED, '签名校验失败（未配对或密钥不符）', 403)
    }
    let body
    try { body = JSON.parse(raw || '{}') } catch { throw new SyncError(ERR.BAD_REQUEST, 'bad json') }
    return { body, sender: req.headers['x-fishnet-id'] }
  }

  // ---------- 对端协议 ----------
  routes['POST /fishnet/sync/hello'] = async (req, res) => {
    try {
      const { body } = await signed(req, 'sync.read', false)
      if (Number(body?.proto) !== PROTO) throw new SyncError(ERR.PROTO, `协议版本不匹配: ${body?.proto}`, 409)
      json(res, 200, { ok: true, proto: PROTO, deviceId: engine.me, chains: engine.summary() })
    } catch (err) { fail(res, err) }
  }

  routes['POST /fishnet/sync/pull'] = async (req, res) => {
    try {
      const { body } = await signed(req, 'sync.read', false)
      const chainId = String(body?.chainId || '')
      const snap = engine.readMirror(chainId)
      if (!snap) throw new SyncError(ERR.NO_CHAIN, '没有这条链', 404)
      audit?.write?.({ dir: 'in', op: 'sync.pull', chain: chainId, events: snap.events.length })
      json(res, 200, { ok: true, proto: PROTO, chainId, header: snap.header, cut: snap.cut || 0, events: snap.events })
    } catch (err) { fail(res, err) }
  }

  routes['POST /fishnet/sync/push'] = async (req, res) => {
    try {
      const { body, sender } = await signed(req, 'sync.write', true)
      const out = await engine.acceptPush(sender, body)
      audit?.write?.({ dir: 'in', op: 'sync.push', chain: body?.chainId, events: (body?.events || []).length })
      json(res, 200, { ok: true, ...out })
    } catch (err) { fail(res, err) }
  }

  routes['POST /fishnet/sync/claim'] = async (req, res) => {
    try {
      const { body, sender } = await signed(req, 'sync.write', true)
      const out = await engine.acceptClaim(sender, body)
      audit?.write?.({ dir: 'in', op: 'sync.claim', chain: body?.chainId, peer: sender })
      json(res, 200, { ok: true, ...out })
    } catch (err) { fail(res, err) }
  }

  routes['POST /fishnet/sync/frames'] = async (req, res) => {
    try {
      const { body, sender } = await signed(req, 'sync.write', true)
      const row = engine.acceptFrame(sender, String(body?.chainId || ''), body?.frame)
      json(res, 200, { ok: true, accepted: !!row, index: row?.index ?? 0 })
    } catch (err) { fail(res, err) }
  }

  routes['POST /fishnet/sync/release'] = async (req, res) => {
    try {
      const { body, sender } = await signed(req, 'sync.write', true)
      const chainId = String(body?.chainId || '')
      json(res, 200, { ok: true, chainId, released: sender })
    } catch (err) { fail(res, err) }
  }

  // ---------- 面板 API（本机回环） ----------
  const panel = (fn) => async (req, res) => {
    if (!isLoopback(req)) return json(res, 403, { ok: false, error: 'loopback_only' })
    try {
      const out = await fn(req, res)
      if (!res.headersSent) json(res, 200, out)
    } catch (err) { fail(res, err) }
  }

  routes['GET /fishnet/api/sync/services'] = async (req, res) => {
    if (!isLoopback(req)) return json(res, 403, { error: 'loopback only' })
    const names = ['sessions', 'sessionProjections', 'sessionProjectionCache', 'sessionPersistence',
      'workspaceRegistry', 'workspaces', 'tools', 'webServer', 'agents', 'agent', 'storageDomain', 'sessionQuery']
    const out = {}
    for (const name of names) {
      try {
        const svc = ctx.get(name)
        if (svc === undefined) { out[name] = 'absent'; continue }
        if (typeof svc !== 'object' || svc === null) { out[name] = typeof svc; continue }
        const proto = Object.getPrototypeOf(svc)
        const methods = proto ? Object.getOwnPropertyNames(proto).filter((k) => k !== 'constructor' && typeof svc[k] === 'function') : []
        out[name] = { own: Object.keys(svc).slice(0, 8), methods: methods.slice(0, 40) }
      } catch (err) {
        out[name] = 'error:' + err.message
      }
    }
    json(res, 200, { ok: true, services: out })
  }

  routes['GET /fishnet/api/sync/probe'] = async (req, res) => {
    if (!isLoopback(req)) return json(res, 403, { error: 'loopback only' })
    json(res, 200, { ok: true, ...engine.probe() })
  }

  routes['POST /fishnet/api/sync/reproject'] = async (req, res) => {
    if (!isLoopback(req)) return json(res, 403, { error: 'loopback only' })
    try {
      const body = safeJson(await readBody(req)) || {}
      const out = await engine.reproject(String(body.chainId || ''))
      json(res, 200, { ok: true, ...out })
    } catch (err) {
      fail(res, err)
    }
  }

  routes['GET /fishnet/api/sync/debug'] = async (req, res, _url) => {
    if (!isLoopback(req)) return json(res, 403, { error: 'loopback only' })
    try {
      const rows = await engine.store.listSessions()
      const mine = rows.filter((r) => /fishnet[\\/]sync-workspace/i.test(String(r.cwd || '')))
      json(res, 200, {
        total: rows.length,
        matched: mine.map((r) => ({ id: r.id, cwd: r.cwd, version: r.header?.version, preset: r.header?.agentPreset })),
        sampleCwd: rows.slice(0, 3).map((r) => r.cwd),
      })
    } catch (err) {
      json(res, 500, { error: err.message })
    }
  }
  routes['GET /fishnet/api/sync'] = panel(async () => ({
    ok: true,
    deviceId: engine.me,
    chains: engine.summary(),
    candidates: await engine.candidates(),
  }))

  /**
   * SSE：链有任何变化就往面板推一条，前端据此刷新列表 / 聊天视图。
   * 这是"像 QQ 一样实时"的唯一推送通道；断了浏览器 EventSource 会自动重连。
   */
  routes['GET /fishnet/api/sync/stream'] = async (req, res) => {
    if (!isLoopback(req)) return json(res, 403, { ok: false, error: 'loopback_only' })
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    })
    res.write('retry: 3000\n\n')
    res.write('event: ready\ndata: {"ok":true}\n\n')
    const off = engine.onChange((ev) => {
      try { res.write('event: change\ndata: ' + JSON.stringify(ev) + '\n\n') } catch { /* 连接已断 */ }
    })
    const offFrame = typeof engine.frames?.subscribe === 'function'
      ? engine.frames.subscribe((row, kind) => {
        try { res.write('event: frame\ndata: ' + JSON.stringify({ ...row, kind }) + '\n\n') } catch { /* 连接已断 */ }
      })
      : () => {}
    const ping = setInterval(() => {
      try { res.write(': ping\n\n') } catch { /* ignore */ }
    }, 15000)
    ping.unref?.()
    const bye = () => { clearInterval(ping); off(); offFrame() }
    req.on('close', bye)
    req.on('error', bye)
  }

  routes['POST /fishnet/api/sync/push'] = panel(async () => {
    const out = await engine.pushNow()
    audit?.write?.({ dir: 'local', op: 'sync.push', detail: `peers=${out.peers.length} chains=${out.results.length}` })
    return { ok: true, ...out }
  })

  routes['POST /fishnet/api/sync/repush'] = panel(async (req) => {
    const body = JSON.parse((await readBody(req)) || '{}')
    const out = await engine.repush(String(body.chainId || ''))
    audit?.write?.({ dir: 'local', op: 'sync.repush', chain: out.chainId, detail: `pushed=${out.pushed} ok=${out.ok}` })
    return out
  })

  routes['POST /fishnet/api/sync/drop'] = panel(async (req) => {
    const body = JSON.parse((await readBody(req)) || '{}')
    const out = engine.drop(String(body.chainId || ''))
    audit?.write?.({ dir: 'local', op: 'sync.drop', chain: out.chainId })
    return { ok: true, ...out }
  })

  routes['POST /fishnet/api/sync/new'] = panel(async (req) => {
    const body = JSON.parse((await readBody(req)) || '{}')
    const out = await engine.startChain(String(body.title || ''))
    audit?.write?.({ dir: 'local', op: 'sync.new', chain: out.chainId })
    return { ok: true, ...out }
  })

  routes['POST /fishnet/api/sync/adopt'] = panel(async (req) => {
    const body = JSON.parse((await readBody(req)) || '{}')
    const rec = await engine.adopt(String(body.sessionId || ''))
    return { ok: true, chain: { chainId: rec.chainId, title: rec.title, writer: rec.writer } }
  })

  routes['POST /fishnet/api/sync/takeover'] = panel(async (req) => {
    const body = JSON.parse((await readBody(req)) || '{}')
    const out = await engine.takeover(String(body.peer || ''), String(body.chainId || ''), { force: body.force === true })
    return { ok: true, ...out }
  })

  routes['POST /fishnet/api/sync/preview'] = panel(async (req) => {
    const body = JSON.parse((await readBody(req)) || '{}')
    const out = engine.preview(String(body.chainId || ''), Number(body.limit) || 80)
    if (!out) throw new SyncError(ERR.NO_CHAIN, '没有这条链', 404)
    return { ok: true, ...out, live: engine.frameView(String(body.chainId || '')) }
  })

  // 只给本机用：往自己执笔的链里补一段对话，用来验证会话在工作区里可见。
  routes['GET /fishnet/api/sync/model'] = async (req, res) => {
    const out = await engine.modelHint()
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify(out))
  }

  routes['POST /fishnet/api/sync/rename'] = panel(async (req) => {
    const body = JSON.parse((await readBody(req)) || '{}')
    const out = await engine.rename(String(body.sessionId || ''), String(body.title || ''))
    audit?.write?.({ dir: 'local', op: 'sync.rename', detail: out.title })
    return { ok: true, ...out }
  })

  routes['POST /fishnet/api/sync/seed'] = panel(async (req) => {
    const body = JSON.parse((await readBody(req)) || '{}')
    const out = await engine.seed(String(body.chainId || ''), body.turns)
    return { ok: true, ...out }
  })

  /** writer 本机的面板把逐字帧推给引擎：/sync/stream 会把它转成 event: frame。 */
  routes['POST /fishnet/api/sync/frames'] = panel(async (req) => {
    const body = JSON.parse((await readBody(req)) || '{}')
    const row = engine.publishFrame(String(body.chainId || ''), body.frame)
    return { ok: true, index: row?.index ?? 0 }
  })
}
